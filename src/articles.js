// Article check (ARTICLE_CHECK): before a held NZB is sent, ask the news server whether its posts still exist. A
// sample of message ids, spread over the release, is looked up with NNTP STAT (no download). A release whose sample
// is mostly gone (expired, or taken down) would fail in the download client after hours in line: it is refused
// instead, and the app grabs another release.
// One short connection at a time: news providers cap connections per account, and SABnzbd uses them all.

import net from "node:net";
import tls from "node:tls";

const COMPANION = /\.(?:par2|nfo|sfv|srr|srs|txt|jpe?g|png|gif|nzb|url|diz|db|idx|sub|srt|ass|md5|sha1|log|cue|m3u|xml)$/i;
export const DEAD_SHARE = 0.25; // this share of the sample gone = the release cannot finish

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&");

/** Message ids of the release's own files (no par2, nfo or the like), in NZB order. */
export function messageIds(xml) {
  const out = [];
  const fileRe = /<file\b([^>]{0,4096})>([\s\S]*?)<\/file>/g;
  for (const f of String(xml).matchAll(fileRe)) {
    const subject = decode(/\bsubject="([^"]*)"/.exec(f[1])?.[1] ?? "");
    const name = /"([^"]+)"/.exec(subject)?.[1] ?? subject;
    if (COMPANION.test(name.trim())) continue;
    for (const s of f[2].matchAll(/<segment\b[^>]{0,512}>([^<]{1,512})<\/segment>/g)) out.push(decode(s[1].trim()));
  }
  return out;
}

/** n ids spread evenly over the list (first and last included). */
export function pickSample(ids, n) {
  if (ids.length <= n) return [...ids];
  const out = [];
  for (let i = 0; i < n; i++) out.push(ids[Math.round((i * (ids.length - 1)) / (n - 1))]);
  return [...new Set(out)];
}

/** A small NNTP client: connect, log in, STAT, QUIT. Lines in, status codes out. */
export class NntpClient {
  constructor({ host, port = 563, ssl = true, user = "", password = "", timeoutMs = 20_000 }) {
    Object.assign(this, { host, port, ssl, user, password, timeoutMs });
    this.buf = "";
    this.waiters = [];
    this.socket = null;
  }

  #onData(chunk) {
    this.buf += chunk.toString("latin1");
    for (let i = this.buf.indexOf("\r\n"); i >= 0 && this.waiters.length; i = this.buf.indexOf("\r\n")) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      this.waiters.shift().ok(line);
    }
  }

  #line() {
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("news server did not answer")), this.timeoutMs);
      this.waiters.push({ ok: (l) => (clearTimeout(timer), ok(l)), fail: (e) => (clearTimeout(timer), fail(e)) });
      this.#onData(Buffer.alloc(0));
    });
  }

  async #cmd(text) {
    this.socket.write(`${text}\r\n`);
    const line = await this.#line();
    return { code: Number(line.slice(0, 3)), line };
  }

  async connect() {
    this.socket = await new Promise((ok, fail) => {
      const opts = { host: this.host, port: this.port, servername: this.host };
      const s = this.ssl ? tls.connect(opts, () => ok(s)) : net.connect(opts, () => ok(s));
      s.setTimeout(this.timeoutMs, () => s.destroy(new Error("news server timed out")));
      s.once("error", fail);
    });
    this.socket.on("data", (c) => this.#onData(c));
    this.socket.on("error", (err) => this.waiters.splice(0).forEach((w) => w.fail(err)));
    this.socket.on("close", () => this.waiters.splice(0).forEach((w) => w.fail(new Error("news server closed the connection"))));
    const hello = Number((await this.#line()).slice(0, 3));
    if (hello !== 200 && hello !== 201) throw new Error(`news server said ${hello}`);
    if (this.user) {
      const u = await this.#cmd(`AUTHINFO USER ${this.user}`);
      if (u.code === 381) {
        const p = await this.#cmd(`AUTHINFO PASS ${this.password}`);
        if (p.code !== 281) throw new Error(`news server login failed (${p.code})`);
      } else if (u.code !== 281) throw new Error(`news server login failed (${u.code})`);
    }
  }

  /** true = the article exists, false = it is gone (430). Anything else is an error. */
  async stat(id) {
    const r = await this.#cmd(`STAT <${id.replace(/^<|>$/g, "")}>`);
    if (r.code === 223) return true;
    if (r.code === 430 || r.code === 423) return false;
    throw new Error(`news server answered STAT with ${r.line.slice(0, 60)}`);
  }

  /** QUIT, then wait (2 s at most) for the server to close, so the connection is free again at the provider. */
  async close() {
    const s = this.socket;
    if (!s) return;
    this.socket = null;
    await new Promise((done) => {
      const timer = setTimeout(() => (s.destroy(), done()), 2000);
      timer.unref?.();
      s.once("close", () => (clearTimeout(timer), done()));
      try {
        s.end("QUIT\r\n");
      } catch {
        s.destroy();
      }
    });
  }
}

/** Look up a sample of the NZB's articles. Returns {checked, missing} or null when the NZB lists none. */
export async function sampleNzb(xml, client, n = 20) {
  const ids = pickSample(messageIds(xml), n);
  if (!ids.length) return null;
  let missing = 0;
  for (const id of ids) if (!(await client.stat(id))) missing++;
  return { checked: ids.length, missing };
}

/** null = fine, else {kind: "articles", reason}. */
export function articleVerdict(r) {
  if (!r || !r.checked || r.missing / r.checked < DEAD_SHARE) return null;
  return { kind: "articles", reason: `Articles: ${r.missing} of ${r.checked} sampled posts are gone from the news server` };
}
