// The qBittorrent Web API (v2) for the apps, in front of a real torrent client that speaks it (rdt-client, qBittorrent).
// Calls are sent on to the torrent client as they came and the answer is handed back, so the apps see the real
// client, except where a held torrent is concerned (see torrentgate.js): adds that must wait are held, and held
// torrents are added to the list and answered for here.
//
// The apps log in here with any user name and Throttlearr's API key as the password (or send the key as a Bearer
// token); Throttlearr logs in to the torrent client with its own login (TORRENT_UPSTREAM_USER / _PASSWORD).
import { randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_MS = 24 * 3_600_000;
const TIMEOUT_MS = 30_000;
// Answered without a login, as qBittorrent and rdt-client do: the apps read the version before they log in.
const OPEN = new Set(["app/version", "app/webapiVersion", "app/buildInfo"]);
// Request headers passed on to the torrent client. Cookies and auth are Throttlearr's own, never the app's.
const PASS_HEADERS = ["content-type", "accept"];

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A POST body as a form (multipart or urlencoded); anything else as an empty one. */
async function readForm(type = "", body) {
  if (/multipart\/form-data|x-www-form-urlencoded/i.test(type)) return new Response(body, { headers: { "content-type": type } }).formData();
  return new URLSearchParams();
}

/** The torrent client behind Throttlearr, logged in with a cookie that is renewed when it answers 403. */
export class QbitUpstream {
  constructor({ url, user = "", password = "", fetchFn = fetch, timeoutMs = TIMEOUT_MS }) {
    this.url = url;
    this.user = user;
    this.password = password;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.cookie = null;
  }

  async login() {
    const body = new URLSearchParams({ username: this.user, password: this.password });
    const res = await this.fetchFn(`${this.url}/api/v2/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", referer: this.url },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok || text.trim() === "Fails.") throw new Error(`torrent client login refused (${res.status})`);
    const set = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
    this.cookie = set.map((c) => c.split(";")[0]).join("; ") || null;
  }

  /** One call to the torrent client: {status, type, body}. Logs in first if needed, and again once on a 403. */
  async call(method, path, search, headers, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.cookie && (this.user || this.password)) await this.login();
      const res = await this.fetchFn(`${this.url}/api/v2/${path}${search}`, {
        method,
        headers: { ...headers, ...(this.cookie ? { cookie: this.cookie } : {}), referer: this.url },
        body: method === "GET" || method === "HEAD" ? undefined : body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 403 && attempt === 0 && (this.user || this.password)) {
        this.cookie = null;
        continue;
      }
      return { status: res.status, type: res.headers.get("content-type") ?? "text/plain", body: Buffer.from(await res.arrayBuffer()) };
    }
  }
}

/**
 * The /api/v2 handler. getApiKey() is Throttlearr's API key, the password the apps use.
 * Returns async (req, path, search, body) => {status, type, body, headers?}; path is the part after /api/v2/.
 */
export function createQbitHandler({ upstream, getApiKey, gate = null, now = () => Date.now() }) {
  const sessions = new Map(); // SID -> expiry

  const sidOf = (req) => /(?:^|;\s*)SID=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? null;
  const authorized = (req) => {
    const key = getApiKey();
    const auth = req.headers.authorization ?? "";
    if (auth.startsWith("Bearer ") && safeEq(auth.slice(7), key)) return true;
    if (auth.startsWith("Basic ")) {
      const [, ...p] = Buffer.from(auth.slice(6), "base64").toString().split(":");
      if (safeEq(p.join(":"), key)) return true;
    }
    const sid = sidOf(req);
    const until = sid && sessions.get(sid);
    if (until && until > now()) return true;
    if (sid) sessions.delete(sid);
    return false;
  };
  const text = (status, s, headers) => ({ status, type: "text/plain; charset=UTF-8", body: Buffer.from(s), headers });

  return async function handle(req, path, search, body) {
    if (path === "auth/login") {
      const form = new URLSearchParams(req.method === "POST" ? body.toString() : search.replace(/^\?/, ""));
      if (!safeEq(form.get("password") ?? "", getApiKey())) return text(200, "Fails.");
      for (const [sid, until] of sessions) if (until <= now()) sessions.delete(sid);
      const sid = randomBytes(24).toString("hex");
      sessions.set(sid, now() + SESSION_MS);
      return text(200, "Ok.", { "set-cookie": `SID=${sid}; HttpOnly; SameSite=Strict; path=/` });
    }
    if (path === "auth/logout") {
      sessions.delete(sidOf(req));
      return text(200, "");
    }
    if (!OPEN.has(path) && !authorized(req)) return text(403, "Forbidden");
    const headers = {};
    for (const h of PASS_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
    const json = (v) => ({ status: 200, type: "application/json", body: Buffer.from(JSON.stringify(v)) });
    try {
      if (gate) {
        const op = path.startsWith("torrents/") ? path.slice("torrents/".length) : null;
        const form = req.method === "POST" && body.length ? await readForm(headers["content-type"], body) : new URLSearchParams(search);
        if (op === "add" && req.method === "POST") {
          const held = await gate.add(form);
          if (held) return held;
        } else if (op === "info") {
          const r = await upstream.call(req.method, path, search, headers, body);
          if (r.status !== 200) return r;
          return json(await gate.list(JSON.parse(r.body.toString() || "[]"), search));
        } else if (op === "properties" || op === "files") {
          const t = gate.heldOne(form.get("hash") ?? new URLSearchParams(search).get("hash"));
          if (t) return json(op === "properties" ? await gate.properties(t) : gate.files(t));
        } else if (op && form.has("hashes")) {
          const { rest } = gate.perHash(op, form);
          if (rest === null) return text(200, "");
          if (rest !== form.get("hashes")) {
            const f = new URLSearchParams();
            for (const [k, v] of form) if (typeof v === "string") f.append(k, k === "hashes" ? rest : v);
            return await upstream.call(req.method, path, req.method === "POST" ? search : `?${f}`, { ...headers, "content-type": "application/x-www-form-urlencoded" }, Buffer.from(f.toString()));
          }
        }
      }
      return await upstream.call(req.method, path, search, headers, body);
    } catch (err) {
      return text(502, `Torrent client unreachable: ${err.message}`);
    }
  };
}
