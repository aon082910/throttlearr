// Web page sign-in (AoN Sign-In Spec 2.0.1): first sign-in with the setup code, the 0.15 login kept, sessions,
// rate limit, reset-password, and the apps' API untouched by any of it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, argon2Sync, randomBytes } from "node:crypto";
import { execFileSync, execFile } from "node:child_process";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { startFakeSab } from "./fakeSab.js";

const CODE = /setup code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/;
const GOOD = "a long enough password";

async function boot(t, env = {}, dir = mkdtempSync(join(tmpdir(), "thr-auth-"))) {
  const fake = await startFakeSab();
  const lines = [];
  const cfg = loadConfig({ UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", ...env });
  const store = new Store(dir);
  if (env.GENERATED) store.kvSet("uiPassword", env.GENERATED); // a password 0.15 generated, imported at the first start
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const engine = new Engine({ cfg, store, upstream });
  const server = createServer({ cfg, store, engine, upstream, version: "test", log: (...a) => lines.push(a.join(" ")) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await server.auth.ready;
  const base = `http://127.0.0.1:${server.address().port}`;
  const g = {
    base, store, dir, lines, server,
    codes: () => lines.map((l) => CODE.exec(l)?.[1]).filter(Boolean),
    post: (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
    closed: false,
    async close() {
      if (this.closed) return;
      this.closed = true;
      engine.stop();
      await new Promise((r) => { server.closeAllConnections(); server.close(r); });
      store.close();
      await fake.close();
    },
  };
  t.after(() => g.close());
  return g;
}

const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];

test("a new install has user aon0829, no password, and a setup code in the log only", async (t) => {
  const g = await boot(t);
  assert.equal(g.server.auth.user, "aon0829");
  assert.equal(g.store.kvGet("authHash"), null);
  assert.equal(g.codes().length, 1, "one code logged at start");
  const code = g.codes()[0];
  const status = await (await fetch(g.base + "/_/auth/status")).text();
  const page = await (await fetch(g.base + "/signin")).text();
  assert.deepEqual(JSON.parse(status), { claimed: false, local: true, signedIn: false });
  for (const body of [status, page]) assert.ok(!body.includes(code) && !body.includes(code.replaceAll("-", "")), "never on a page (S-SETUP-3)");
  // Signing in before a password exists fails like a wrong password.
  assert.equal((await g.post("/_/auth/signin", { username: "aon0829", password: GOOD })).status, 401);
});

test("first sign-in: a wrong code counts, a bad new password keeps the code, the right one claims and signs in", async (t) => {
  const g = await boot(t);
  const code = g.codes()[0];
  assert.equal((await g.post("/_/auth/setup", { code: "0000-0000-0000-0000", password: GOOD, repeat: GOOD })).status, 400);
  assert.equal((await g.post("/_/auth/setup", { code, password: "short", repeat: "short" })).status, 400);
  assert.equal((await g.post("/_/auth/setup", { code, password: GOOD, repeat: "something else!" })).status, 400);
  const r = await g.post("/_/auth/setup", { code: code.toLowerCase().replaceAll("-", " "), password: GOOD, repeat: GOOD });
  assert.equal(r.status, 200);
  const setCookie = r.headers.get("set-cookie");
  assert.match(setCookie, /^throttlearr_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/, "no Secure over plain HTTP");
  assert.match(g.store.kvGet("authHash"), /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  // Only the SHA-256 of the token is stored (S-SESS-3).
  const token = cookieOf(r).split("=")[1];
  assert.ok(g.store.sessionGet(createHash("sha256").update(token).digest("hex")));
  assert.equal(g.store.db.prepare("SELECT COUNT(*) n FROM sessions WHERE hash = ?").get(token).n, 0);
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: cookieOf(r) } })).status, 200);
  // The code is used up; signing in now works with the new password.
  assert.equal((await g.post("/_/auth/setup", { code, password: GOOD, repeat: GOOD })).status, 409);
  assert.equal((await g.post("/_/auth/signin", { username: "aon0829", password: GOOD })).status, 200);
});

test("five wrong codes make and log a new one", async (t) => {
  const g = await boot(t);
  for (let i = 0; i < 5; i++) await g.post("/_/auth/setup", { code: "0000-0000-0000-0000", password: GOOD, repeat: GOOD });
  assert.equal(g.codes().length, 2);
  assert.equal((await g.post("/_/auth/setup", { code: g.codes()[0], password: GOOD, repeat: GOOD })).status, 400, "the old code is gone");
  assert.equal((await g.post("/_/auth/setup", { code: g.codes()[1], password: GOOD, repeat: GOOD })).status, 200);
});

test("a request through cloudflared (127.0.0.1 with forwarding headers) is not local and cannot claim", async (t) => {
  const g = await boot(t);
  const code = g.codes()[0];
  const tunnel = { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" };
  assert.equal((await (await fetch(g.base + "/_/auth/status", { headers: tunnel })).json()).local, false);
  const r = await g.post("/_/auth/setup", { code, password: GOOD, repeat: GOOD }, tunnel);
  assert.equal(r.status, 403);
  assert.equal(g.store.kvGet("authHash"), null);
  assert.ok(g.lines.some((l) => /first sign-in refused .* not on the local network/.test(l)));
  // From the LAN the same code still works.
  assert.equal((await g.post("/_/auth/setup", { code, password: GOOD, repeat: GOOD })).status, 200);
});

test("ten wrong passwords block that address and user for 15 minutes, even the right password", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p" });
  for (let i = 0; i < 10; i++) assert.equal((await g.post("/_/auth/signin", { username: "u", password: "wrong" })).status, 401);
  assert.equal((await g.post("/_/auth/signin", { username: "u", password: "p" })).status, 429);
  assert.ok(g.lines.some((l) => /sign-in failed for "u" from 127\.0\.0\.1/.test(l)), "S-LOG-1");
  assert.ok(!g.lines.some((l) => l.includes("wrong\"") || l.includes(" p ")), "passwords never logged");
});

test("sign-in from another site is refused (S-CSRF-4); same-origin forms and JSON pass", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p" });
  const host = new URL(g.base).host;
  assert.equal((await g.post("/_/auth/signin", { username: "u", password: "p" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status, 403);
  assert.equal((await g.post("/_/auth/signin", { username: "u", password: "p" }, { "sec-fetch-site": "same-site", origin: "https://other.aonserver.com" })).status, 403);
  assert.equal((await g.post("/_/auth/signin", { username: "u", password: "p" }, { "sec-fetch-site": "same-origin", origin: `http://${host}` })).status, 200);
});

test("the apps' API keeps its own key and needs no sign-in; the web page's API needs one", async (t) => {
  const g = await boot(t);
  assert.equal((await (await fetch(g.base + "/api?mode=version&apikey=front")).json()).version !== undefined, true);
  assert.equal((await fetch(g.base + "/sabnzbd/api?mode=queue&output=json&apikey=front")).status, 200);
  assert.match(await (await fetch(g.base + "/api?mode=queue&output=json&apikey=wrong")).text(), /API Key Incorrect/);
  assert.equal((await fetch(g.base + "/health")).status, 200);
  assert.equal((await fetch(g.base + "/metrics")).status, 200);
  assert.equal((await fetch(g.base + "/api/v2/app/version")).status, 404, "no torrent client set: unchanged answer");
  for (const p of ["/_/state", "/_/apikey", "/_/settings/export", "/_/backlog.json"]) assert.equal((await fetch(g.base + p)).status, 401, p);
  assert.equal((await g.post("/_/switch", { name: "paused", value: true })).status, 401);
});

test("UI_PASSWORD is never made into a password: the account is claimed with the setup code (S-ACCT-5)", async (t) => {
  const g = await boot(t, { UI_USER: "joe", UI_PASSWORD: "old-password" });
  assert.equal(g.server.auth.claimed(), false);
  assert.equal(g.server.auth.user, "aon0829", "an unclaimed account follows AUTH_USERNAME");
  assert.equal(g.codes().length, 1);
  assert.equal((await g.post("/_/auth/signin", { username: "joe", password: "old-password" })).status, 401);
  assert.ok(g.lines.some((l) => /UI_PASSWORD is no longer read: claim the account with the setup code/.test(l)));
  assert.ok(!g.lines.some((l) => l.includes("old-password")), "the value is never logged");
  const r = await g.post("/_/auth/setup", { code: g.codes()[0], password: "old-password", repeat: "old-password" });
  assert.equal(r.status, 400, "the UI_PASSWORD value is refused as the new password");
});

test("a generated 0.15 password is imported once; UI_PASSWORD edits and a new AUTH_USERNAME do not change the login", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "thr-auth-"));
  const g = await boot(t, { UI_USER: "joe", GENERATED: "old-password" }, dir);
  assert.equal(g.codes().length, 0, "an install that keeps its login logs no setup code");
  assert.equal((await g.post("/_/auth/signin", { username: "joe", password: "old-password" })).status, 200);
  await g.close();
  // The template update adds AUTH_USERNAME=aon0829, and someone edits UI_PASSWORD: the stored login wins.
  const g2 = await boot({ after() {} }, { UI_USER: "joe", UI_PASSWORD: "edited", AUTH_USERNAME: "aon0829" }, dir);
  assert.equal(g2.server.auth.user, "joe");
  assert.equal((await g2.post("/_/auth/signin", { username: "joe", password: "edited" })).status, 401);
  assert.equal((await g2.post("/_/auth/signin", { username: "joe", password: "old-password" })).status, 200);
  assert.ok(g2.lines.some((l) => /UI_PASSWORD is no longer read/.test(l)));
  assert.equal(g2.codes().length, 0, "a changed password is kept");
  await g2.close();
  // S-ACCT-5: while UI_PASSWORD is set and still opens the account (0.16.0 to 0.17.0 imported it), every start
  // clears that password.
  const g3 = await boot({ after() {} }, { UI_USER: "joe", UI_PASSWORD: "old-password" }, dir);
  t.after(() => g3.close());
  assert.ok(g3.lines.some((l) => /still the UI_PASSWORD value, so it is cleared/.test(l)));
  assert.ok(!g3.lines.some((l) => l.includes("old-password")), "the value is never logged");
  assert.equal((await g3.post("/_/auth/signin", { username: "joe", password: "old-password" })).status, 401);
  assert.equal(g3.codes().length, 1, "a setup code claims the account again");
  const r = await g3.post("/_/auth/setup", { code: g3.codes()[0], password: "old-password", repeat: "old-password" });
  assert.equal(r.status, 400, "the UI_PASSWORD value is refused as the new password");
  assert.equal((await g3.post("/_/auth/setup", { code: g3.codes()[0], password: GOOD, repeat: GOOD })).status, 200);
});

test("older or weaker hashes are checked and replaced by current argon2id at sign-in (S-PASS-3)", async (t) => {
  const g = await boot(t);
  const salt = randomBytes(16);
  const key = argon2Sync("argon2id", { message: GOOD, nonce: salt, memory: 8192, passes: 2, parallelism: 1, tagLength: 32 });
  const b = (x) => x.toString("base64").replace(/=+$/, "");
  g.store.kvSet("authHash", `$argon2id$v=19$m=8192,t=2,p=1$${b(salt)}$${b(key)}`);
  assert.equal((await g.post("/_/auth/signin", { username: "aon0829", password: GOOD })).status, 200);
  assert.match(g.store.kvGet("authHash"), /m=19456,t=2,p=1/);
  // A bcrypt hash (from the shared cases) works too and is replaced.
  g.store.kvSet("authHash", "$2b$12$2q/cEjUjhBtcID8SW2ZrSuQ3DoLOEoqjlWxlTHYCRiQftTg34S0Qm");
  assert.equal((await g.post("/_/auth/signin", { username: "aon0829", password: "correct horse battery staple" })).status, 200);
  assert.match(g.store.kvGet("authHash"), /^\$argon2id\$/);
});

test("a password change ends other sessions but keeps this one; sign-out ends the session", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p" });
  const a = cookieOf(await g.post("/_/auth/signin", { username: "u", password: "p" }));
  const b = cookieOf(await g.post("/_/auth/signin", { username: "u", password: "p" }));
  assert.notEqual(a, b, "a new token at every sign-in");
  assert.equal((await g.post("/_/auth/password", { current: "wrong", password: GOOD, repeat: GOOD }, { cookie: a })).status, 400);
  assert.equal((await g.post("/_/auth/password", { current: "p", password: "short", repeat: "short" }, { cookie: a })).status, 400);
  assert.equal((await g.post("/_/auth/password", { current: "p", password: GOOD, repeat: GOOD }, { cookie: a })).status, 200);
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: a } })).status, 200);
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: b } })).status, 401);
  const out = await g.post("/_/auth/signout", {}, { cookie: a });
  assert.match(out.headers.get("set-cookie"), /^throttlearr_session=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax$/);
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: a } })).status, 401);
  assert.equal((await g.post("/_/auth/signin", { username: "u", password: GOOD })).status, 200);
});

test("reset-password (another process) clears the password, ends sessions, and the next health check logs a code", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p", AUTH_USERNAME: "aon0829" });
  const c = cookieOf(await g.post("/_/auth/signin", { username: "u", password: "p" }));
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const out = execFileSync(process.execPath, ["--no-warnings", cli, "reset-password"], { env: { ...process.env, CONFIG_DIR: g.dir, AUTH_USERNAME: "aon0829" }, encoding: "utf8" });
  assert.match(out, /server log shows a new setup code/);
  assert.ok(!CODE.test(out), "the command prints no code (S-SETUP-7)");
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: c } })).status, 401);
  assert.equal(g.codes().length, 0);
  await fetch(g.base + "/health");
  assert.equal(g.codes().length, 1, "the health check noticed the reset");
  assert.equal(g.server.auth.user, "aon0829", "the account takes AUTH_USERNAME after a reset");
  assert.equal((await g.post("/_/auth/setup", { code: g.codes()[0], password: GOOD, repeat: GOOD })).status, 200);
  assert.equal((await g.post("/_/auth/signin", { username: "aon0829", password: GOOD })).status, 200);
});

test("the cookie is Secure only when a trusted proxy says the request came over HTTPS (S-SESS-2)", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p", TRUSTED_PROXIES: "127.0.0.1" });
  const https = await g.post("/_/auth/signin", { username: "u", password: "p" }, { "x-forwarded-proto": "https", "x-forwarded-for": "192.168.1.50" });
  assert.match(https.headers.get("set-cookie"), /; Secure$/);
  // A trusted proxy with an outside client: not local, so it cannot claim; its address is what the limiter counts.
  assert.equal((await (await fetch(g.base + "/_/auth/status", { headers: { "x-forwarded-for": "203.0.113.9" } })).json()).local, false);
  const plain = await g.post("/_/auth/signin", { username: "u", password: "p" });
  assert.doesNotMatch(plain.headers.get("set-cookie"), /Secure/);
});

/** A request with any Host header (fetch cannot set Host), as cloudflared sends it. */
function raw(base, { method = "GET", path, headers = {}, body }) {
  const u = new URL(base);
  return new Promise((ok, no) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", no);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test("through the Cloudflare tunnel (channelhub host name): sign-in and saves work, the claim does not", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p" });
  // cloudflared keeps the public Host; its own address (here 127.0.0.1) is not in TRUSTED_PROXIES.
  const tunnel = { host: "throttle.example.com", origin: "https://throttle.example.com", "sec-fetch-site": "same-origin", "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
  const signin = await raw(g.base, { method: "POST", path: "/_/auth/signin", headers: tunnel, body: { username: "u", password: "p" } });
  assert.equal(signin.status, 200);
  const setCookie = signin.headers["set-cookie"][0];
  assert.doesNotMatch(setCookie, /Secure/, "the proxy is not trusted, so its X-Forwarded-Proto is not believed");
  const cookie = setCookie.split(";")[0];
  assert.equal((await raw(g.base, { path: "/_/state", headers: { ...tunnel, cookie } })).status, 200);
  assert.equal((await raw(g.base, { method: "POST", path: "/_/settings", headers: { ...tunnel, cookie }, body: { values: { MAX_ACTIVE: "4" } } })).status, 200);
  assert.equal(JSON.parse((await raw(g.base, { path: "/_/auth/status", headers: tunnel })).text).local, false);
  // A proxy that rewrites Host (an "HTTP Host Header" override) makes every browser write fail (S-CSRF-5).
  assert.equal((await raw(g.base, { method: "POST", path: "/_/auth/signin", headers: { ...tunnel, host: "throttlearr:8085" }, body: { username: "u", password: "p" } })).status, 403);
  // And no first sign-in through the tunnel.
  const fresh = await boot(t);
  const claim = await raw(fresh.base, { method: "POST", path: "/_/auth/setup", headers: { ...tunnel, host: new URL(fresh.base).host, origin: fresh.base }, body: { code: fresh.codes()[0], password: GOOD, repeat: GOOD } });
  assert.equal(claim.status, 403);
});

test("reset-password waits for a lock held by the running server instead of failing half-way", async (t) => {
  const g = await boot(t, { UI_USER: "u", GENERATED: "p" });
  const c = cookieOf(await g.post("/_/auth/signin", { username: "u", password: "p" }));
  const other = new DatabaseSync(join(g.dir, "throttlearr.db"));
  other.exec("BEGIN IMMEDIATE");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = new Promise((ok, no) => execFile(process.execPath, ["--no-warnings", cli, "reset-password"], { env: { ...process.env, CONFIG_DIR: g.dir } }, (err, out) => (err ? no(err) : ok(out))));
  await new Promise((r) => setTimeout(r, 1000));
  other.exec("COMMIT");
  other.close();
  assert.match(await run, /password cleared/);
  assert.equal(g.store.kvGet("authHash"), null);
  assert.equal((await fetch(g.base + "/_/state", { headers: { cookie: c } })).status, 401);
});
