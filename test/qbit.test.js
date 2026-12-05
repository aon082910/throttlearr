// The qBittorrent front (stage 1: pass-through to the torrent client).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { startFakeSab } from "./fakeSab.js";

/** A pretend torrent client with the qBittorrent API and a cookie login (as rdt-client does it). */
async function startFakeQbit({ user = "rdt", password = "rdt-pass" } = {}) {
  const state = { calls: [], cookie: "RDT=c1", logins: 0, torrents: [{ hash: "abc123", name: "Some.Torrent", state: "downloading", category: "radarr" }], adds: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const path = new URL(req.url, "http://x").pathname;
    state.calls.push({ method: req.method, path, cookie: req.headers.cookie ?? null, type: req.headers["content-type"] ?? null });
    if (path === "/api/v2/auth/login") {
      const f = new URLSearchParams(body.toString());
      if (f.get("username") !== user || f.get("password") !== password) return res.end("Fails.");
      state.logins++;
      res.writeHead(200, { "set-cookie": `${state.cookie}; path=/; HttpOnly` });
      return res.end("Ok.");
    }
    if (path === "/api/v2/app/webapiVersion") return res.end("2.9.3");
    if (req.headers.cookie !== state.cookie) { res.writeHead(403); return res.end("Forbidden"); }
    if (path === "/api/v2/torrents/info") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(state.torrents)); }
    if (path === "/api/v2/torrents/add") { state.adds.push({ type: req.headers["content-type"], body }); return res.end("Ok."); }
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function boot(env = {}) {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-qb-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", UI_USER: "u", UI_PASSWORD: "p", ...env });
  const store = new Store(dir);
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 }) });
  const server = createServer({ cfg, store, engine, upstream: engine.upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, cfg, async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); await sab.close(); } };
}

const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });

test("no TORRENT_UPSTREAM_URL: there is no qBittorrent API", async (t) => {
  const g = await boot();
  t.after(() => g.close());
  assert.equal((await fetch(`${g.base}/api/v2/app/webapiVersion`)).status, 404);
});

test("the apps log in with the API key and reach the torrent client through Throttlearr's own login", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url + "/", TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass" });
  t.after(async () => { await g.close(); await qb.close(); });

  assert.equal(await (await fetch(`${g.base}/api/v2/app/webapiVersion`)).text(), "2.9.3", "the version needs no login");
  assert.equal((await fetch(`${g.base}/api/v2/torrents/info`)).status, 403, "everything else does");
  assert.equal(await (await fetch(`${g.base}/api/v2/auth/login`, form({ username: "radarr", password: "wrong" }))).text(), "Fails.");
  const ok = await fetch(`${g.base}/api/v2/auth/login`, form({ username: "radarr", password: "front" }));
  assert.equal(await ok.text(), "Ok.");
  const sid = ok.headers.get("set-cookie").split(";")[0];
  assert.match(sid, /^SID=[0-9a-f]{48}$/);

  const info = await fetch(`${g.base}/api/v2/torrents/info?category=radarr`, { headers: { cookie: sid } });
  assert.equal(info.status, 200);
  assert.deepEqual((await info.json()).map((x) => x.hash), ["abc123"]);
  const call = qb.state.calls.find((c) => c.path === "/api/v2/torrents/info");
  assert.equal(call.cookie, "RDT=c1", "Throttlearr's own login, never the app's SID");
  assert.equal(qb.state.logins, 1);

  // A torrent file passes through as it came (multipart), with the API key as a Bearer token this time.
  const fd = new FormData();
  fd.append("torrents", new Blob([Buffer.from("d4:infod4:name4:testee")]), "x.torrent");
  fd.append("category", "radarr");
  const add = await fetch(`${g.base}/api/v2/torrents/add`, { method: "POST", headers: { authorization: "Bearer front" }, body: fd });
  assert.equal(await add.text(), "Ok.");
  assert.match(qb.state.adds[0].type, /^multipart\/form-data; boundary=/);
  assert.ok(qb.state.adds[0].body.includes("d4:infod4:name4:testee"));

  // The torrent client's session ran out: Throttlearr logs in again once and repeats the call.
  qb.state.cookie = "RDT=c2";
  assert.equal((await fetch(`${g.base}/api/v2/torrents/info`, { headers: { cookie: sid } })).status, 200);
  assert.equal(qb.state.logins, 2);
});

test("a torrent client that is down answers 502; its login is never exported", async (t) => {
  const g = await boot({ TORRENT_UPSTREAM_URL: "http://127.0.0.1:9", TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-secret" });
  t.after(() => g.close());
  const r = await fetch(`${g.base}/api/v2/torrents/info`, { headers: { authorization: "Bearer front" } });
  assert.equal(r.status, 502);
  const ui = { authorization: `Basic ${Buffer.from("u:p").toString("base64")}` };
  const text = (await (await fetch(`${g.base}/_/settings/export`, { headers: ui })).text()) + (await (await fetch(`${g.base}/_/state`, { headers: ui })).text());
  assert.ok(!text.includes("rdt-secret"));
  assert.throws(() => loadConfig({ TORRENT_UPSTREAM_URL: "rdtclient:6500" }), /TORRENT_UPSTREAM_URL/);
});
