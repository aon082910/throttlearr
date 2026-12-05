// Article check: STAT a sample of the NZB's posts on the news server before sending it.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageIds, pickSample, NntpClient, sampleNzb, articleVerdict } from "../src/articles.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { startFakeSab } from "./fakeSab.js";

/** A fake news server: articles in `have` exist; logs every command; counts connections. */
async function startFakeNntp({ have = new Set(), user = "u", password = "p" } = {}) {
  const state = { commands: [], connections: 0, open: 0, maxOpen: 0 };
  const server = net.createServer((s) => {
    state.connections++;
    state.open++;
    state.maxOpen = Math.max(state.maxOpen, state.open);
    s.on("close", () => state.open--);
    s.on("error", () => {});
    let authed = false;
    let buf = "";
    s.write("200 fake news ready\r\n");
    s.on("data", (c) => {
      buf += c.toString();
      for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        state.commands.push(line);
        const [cmd, ...rest] = line.split(" ");
        const arg = rest.join(" ");
        if (cmd === "AUTHINFO" && rest[0] === "USER") s.write(rest[1] === user ? "381 password\r\n" : "481 no\r\n");
        else if (cmd === "AUTHINFO" && rest[0] === "PASS") { authed = rest[1] === password; s.write(authed ? "281 ok\r\n" : "481 no\r\n"); }
        else if (cmd === "STAT") s.write(!authed ? "480 auth\r\n" : have.has(arg.replace(/^<|>$/g, "")) ? `223 0 ${arg}\r\n` : "430 no such article\r\n");
        else if (cmd === "QUIT") { s.write("205 bye\r\n"); s.end(); }
        else s.write("500 what\r\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, state, close: () => new Promise((r) => server.close(r)) };
}

const nzbWith = (name, ids, { par = [] } = {}) => {
  const file = (n, list) => `<file poster="p" date="1" subject="&quot;${n}&quot; yEnc (1/${list.length})"><groups><group>a.b.x</group></groups><segments>${list.map((id, i) => `<segment bytes="750000" number="${i + 1}">${id}</segment>`).join("")}</segments></file>`;
  return Buffer.from(`<?xml version="1.0"?><nzb>${file(`${name}.part01.rar`, ids.slice(0, ids.length / 2))}${file(`${name}.part02.rar`, ids.slice(ids.length / 2))}${par.length ? file(`${name}.vol00+01.par2`, par) : ""}</nzb>`);
};

test("message ids: the release's files only, spread evenly", () => {
  const ids = Array.from({ length: 100 }, (_, i) => `a${i}@x`);
  const xml = nzbWith("Heat", ids, { par: ["p1@x"] }).toString();
  const all = messageIds(xml);
  assert.equal(all.length, 100, "par2 left out");
  assert.equal(all[0], "a0@x");
  const s = pickSample(all, 5);
  assert.deepEqual(s, ["a0@x", "a25@x", "a50@x", "a74@x", "a99@x"]);
  assert.deepEqual(pickSample(["x"], 5), ["x"]);
});

test("NNTP client: login, STAT found and gone, then QUIT", async (t) => {
  const srv = await startFakeNntp({ have: new Set(["a1@x"]) });
  t.after(() => srv.close());
  const c = new NntpClient({ host: "127.0.0.1", port: srv.port, ssl: false, user: "u", password: "p" });
  await c.connect();
  assert.equal(await c.stat("a1@x"), true);
  assert.equal(await c.stat("<a2@x>"), false);
  await c.close();
  assert.deepEqual(srv.state.commands.slice(0, 4), ["AUTHINFO USER u", "AUTHINFO PASS p", "STAT <a1@x>", "STAT <a2@x>"]);
  const bad = new NntpClient({ host: "127.0.0.1", port: srv.port, ssl: false, user: "u", password: "wrong" });
  await assert.rejects(bad.connect(), /login failed/);
  await bad.close();
});

test("verdict: a quarter or more of the sample gone is a dead release", async (t) => {
  const ids = Array.from({ length: 40 }, (_, i) => `a${i}@x`);
  const srv = await startFakeNntp({ have: new Set(ids.slice(0, 10)) });
  t.after(() => srv.close());
  const c = new NntpClient({ host: "127.0.0.1", port: srv.port, ssl: false, user: "u", password: "p" });
  await c.connect();
  const r = await sampleNzb(nzbWith("Heat", ids).toString(), c, 20);
  await c.close();
  assert.equal(r.checked, 20);
  assert.ok(r.missing >= 14);
  assert.match(articleVerdict(r).reason, /of 20 sampled posts are gone/);
  assert.equal(articleVerdict({ checked: 20, missing: 4 }), null);
});

test("ARTICLE_CHECK=reject: new NZBs wait, a dead one is refused, a good one goes; one connection at a time", async (t) => {
  const good = Array.from({ length: 20 }, (_, i) => `g${i}@x`);
  const dead = Array.from({ length: 20 }, (_, i) => `d${i}@x`);
  const srv = await startFakeNntp({ have: new Set(good) });
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-art-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", MAX_ACTIVE: "5", ARTICLE_CHECK: "reject", NNTP_HOST: "127.0.0.1", NNTP_PORT: String(srv.port), NNTP_SSL: "off", NNTP_USER: "u", NNTP_PASSWORD: "p", REPLACE_REFUSED: "off" });
  const store = new Store(dir);
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey }) });
  t.after(async () => { engine.stop(); store.close(); await sab.close(); await srv.close(); });
  const a = await engine.add({ name: "Good.Movie.2020", cat: "movies", priority: 0 }, { nzb: nzbWith("Good.Movie.2020", good) });
  const b = await engine.add({ name: "Dead.Movie.2020", cat: "movies", priority: 0 }, { nzb: nzbWith("Dead.Movie.2020", dead) });
  assert.equal(sab.state.queue.length, 0, "both wait");
  assert.equal(store.get(a.nzo_ids[0]).reason, "Waiting for the article check");
  await engine.tick();
  assert.equal(sab.state.queue.length, 1, "the good one went");
  assert.equal(sab.state.queue[0].filename, "Good.Movie.2020");
  const d = store.get(b.nzo_ids[0]);
  assert.equal(d.state, "rejected");
  assert.match(d.reason, /Articles: 20 of 20 sampled posts are gone/);
  assert.equal(srv.state.maxOpen, 1, "one connection");
  assert.equal(srv.state.connections, 1);
});

test("ARTICLE_CHECK: a news server that cannot be reached lets jobs go after 3 tries", async (t) => {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-art2-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", MAX_ACTIVE: "5", ARTICLE_CHECK: "reject", NNTP_HOST: "127.0.0.1", NNTP_PORT: "1", NNTP_SSL: "off" });
  const store = new Store(dir);
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey }) });
  t.after(async () => { engine.stop(); store.close(); await sab.close(); });
  await engine.add({ name: "Some.Movie.2020", cat: "movies", priority: 0 }, { nzb: nzbWith("Some.Movie.2020", ["x1@x", "x2@x"]) });
  await engine.tick();
  await engine.tick();
  assert.equal(sab.state.queue.length, 0);
  await engine.tick();
  assert.equal(sab.state.queue.length, 1, "sent unchecked after 3 failed tries");
});
