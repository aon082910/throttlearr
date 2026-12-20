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
import { uiHeaders } from "./signin-helper.js";

/** A pretend torrent client with the qBittorrent API and a cookie login (as rdt-client does it). */
async function startFakeQbit({ user = "rdt", password = "rdt-pass" } = {}) {
  const state = { calls: [], cookie: "RDT=c1", logins: 0, torrents: [{ hash: "abc123", name: "Some.Torrent", state: "downloading", category: "radarr" }], adds: [], other: [] };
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
    if (path === "/api/v2/torrents/add") {
      if (state.refuse && body.includes(state.refuse)) return res.end("Fails.");
      state.adds.push({ type: req.headers["content-type"], body });
      return res.end("Ok.");
    }
    if (path === "/api/v2/app/preferences") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ save_path: "/data/downloads" })); }
    if (path.startsWith("/api/v2/torrents/")) { state.other.push({ path, body: body.toString() }); return res.end(""); }
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function boot(env = {}) {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-qb-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", UI_USER: "u", ...env });
  const store = new Store(dir);
  store.kvSet("uiPassword", "p"); // a password 0.15 generated, imported as the account's at the first start
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 }) });
  const server = createServer({ cfg, store, engine, upstream: engine.upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, cfg, store, engine, gate: server.torrentGate, async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); await sab.close(); } };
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
  const ui = await uiHeaders(g.base);
  const text = (await (await fetch(`${g.base}/_/settings/export`, { headers: ui })).text()) + (await (await fetch(`${g.base}/_/state`, { headers: ui })).text());
  assert.ok(!text.includes("rdt-secret"));
  assert.throws(() => loadConfig({ TORRENT_UPSTREAM_URL: "rdtclient:6500" }), /TORRENT_UPSTREAM_URL/);
});

const MAGNET = "magnet:?xt=urn:btih:C12FE1C06BBA254A9DC9F519B335AA7C1367A88A&dn=Film.2020.1080p";
const HASH = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
const tfile = (name) => Buffer.from(`d4:infod6:lengthi1000e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaaee`, "latin1");

test("held while the torrent client is full: listed as queued, answered for, then released in order", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", TORRENT_MAX_ACTIVE: "1" });
  t.after(async () => { await g.close(); await qb.close(); });
  const auth = { authorization: "Bearer front" };

  // The client has one downloading: a magnet is held, the client never sees it.
  assert.equal(await (await fetch(`${g.base}/api/v2/torrents/add`, { ...form({ urls: MAGNET, category: "radarr", stopped: "false" }), headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } })).text(), "Ok.");
  // A .torrent file behind it.
  const fd = new FormData();
  fd.append("torrents", new Blob([tfile("Show.S01.1080p")]), "show.torrent");
  fd.append("category", "sonarr");
  assert.equal(await (await fetch(`${g.base}/api/v2/torrents/add`, { method: "POST", headers: auth, body: fd })).text(), "Ok.");
  assert.equal(qb.state.adds.length, 0);
  assert.equal(g.store.heldTorrents().length, 2);

  // The app lists its category: the client's torrent and the held one, queued, under the hash it worked out.
  const list = await (await fetch(`${g.base}/api/v2/torrents/info?category=radarr`, { headers: auth })).json();
  const held = list.find((x) => x.hash === HASH);
  assert.equal(held.state, "queuedDL");
  assert.equal(held.save_path, "/data/downloads");
  assert.equal(held.name, "Film.2020.1080p");
  assert.ok(list.some((x) => x.hash === "abc123"));
  assert.ok(!list.some((x) => x.category === "sonarr"), "category filter kept");
  // Right after the add the app waits for properties, then sets limits and priority: answered here.
  assert.equal((await (await fetch(`${g.base}/api/v2/torrents/properties?hash=${HASH}`, { headers: auth })).json()).hash, HASH);
  assert.equal((await fetch(`${g.base}/api/v2/torrents/topPrio`, { ...form({ hashes: HASH }), headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } })).status, 200);
  assert.equal(qb.state.other.length, 0, "nothing about a held torrent reaches the client");
  const sh = g.store.heldTorrents().find((x) => x.cat === "sonarr");
  const files = await (await fetch(`${g.base}/api/v2/torrents/files?hash=${sh.hash}`, { headers: auth })).json();
  assert.deepEqual(files.map((f) => [f.name, f.size]), [["Show.S01.1080p", 1000]]);

  // Still full: nothing goes. Then the client's torrent finishes: both go, oldest first, as they came.
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 0);
  qb.state.torrents[0].state = "uploading";
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 1, "one slot: the magnet only");
  const first = qb.state.adds[0].body.toString();
  assert.ok(first.includes(MAGNET) && first.includes("radarr") && first.includes('name="stopped"'));
  qb.state.torrents.push({ hash: HASH, state: "uploading", category: "radarr" });
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 2);
  assert.ok(qb.state.adds[1].body.includes(tfile("Show.S01.1080p")), "the .torrent file as it came");
  assert.ok(qb.state.adds[1].body.toString().includes('filename="show.torrent"'));
  assert.equal(g.store.heldTorrents().length, 0);
});

test("a held torrent the app deletes is dropped here; other hashes go on; no limit holds nothing", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", TORRENT_MAX_ACTIVE: "1" });
  t.after(async () => { await g.close(); await qb.close(); });
  const post = (p, o) => fetch(`${g.base}/api/v2/${p}`, { ...form(o), headers: { authorization: "Bearer front", "content-type": "application/x-www-form-urlencoded" } });
  await post("torrents/add", { urls: MAGNET, category: "radarr" });
  assert.equal((await post("torrents/delete", { hashes: `${HASH}|abc123`, deleteFiles: "true" })).status, 200);
  assert.equal(g.store.torrent(HASH).state, "removed");
  assert.deepEqual(qb.state.other.map((x) => [x.path, new URLSearchParams(x.body).get("hashes")]), [["/api/v2/torrents/delete", "abc123"]]);

  g.cfg.torrentMaxActive = null;
  await post("torrents/add", { urls: MAGNET, category: "radarr" });
  assert.equal(qb.state.adds.length, 1, "no limit: passed straight on");
});

test("info-hash: magnet in hex or base32, and the SHA-1 of a .torrent file's info dictionary", async () => {
  const { magnetInfo, torrentInfo } = await import("../src/torrent.js");
  const { createHash } = await import("node:crypto");
  const hex = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
  const b32 = (h) => { const bits = [...Buffer.from(h, "hex")].map((b) => b.toString(2).padStart(8, "0")).join(""); return bits.match(/.{5}/g).map((x) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(x, 2)]).join(""); };
  assert.equal(magnetInfo(`magnet:?xt=urn:btih:${hex.toUpperCase()}`).hash, hex);
  assert.equal(magnetInfo(`magnet:?dn=x&xt=urn:btih:${b32(hex)}`).hash, hex);
  assert.equal(magnetInfo("https://indexer/download/1"), null);
  const info = "d6:lengthi5e4:name1:a12:piece lengthi16384e6:pieces20:bbbbbbbbbbbbbbbbbbbbe";
  const file = Buffer.from(`d7:comment3:hey4:info${info}e`, "latin1");
  assert.equal(torrentInfo(file).hash, createHash("sha1").update(Buffer.from(info, "latin1")).digest("hex"));
  assert.throws(() => torrentInfo(Buffer.from("d4:infoi1e")), /bad torrent file/);
  assert.throws(() => torrentInfo(Buffer.from("l".repeat(100000))), /bad torrent file/, "deep nesting is refused, not a stack overflow");
});

test("a torrent the client refuses is dropped and does not block the ones behind it; one already in the client passes", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", TORRENT_MAX_ACTIVE: "1" });
  t.after(async () => { await g.close(); await qb.close(); });
  const auth = { authorization: "Bearer front" };
  await fetch(`${g.base}/api/v2/torrents/add`, { ...form({ urls: MAGNET, category: "radarr" }), headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } });
  const fd = new FormData();
  fd.append("torrents", new Blob([tfile("Show.S01.1080p")]), "show.torrent");
  await fetch(`${g.base}/api/v2/torrents/add`, { method: "POST", headers: auth, body: fd });
  assert.equal(g.store.heldTorrents().length, 2);

  qb.state.refuse = MAGNET; // the client will not take the first one
  qb.state.torrents[0].state = "uploading";
  await g.gate.tick();
  assert.equal(g.store.torrent(HASH).state, "removed");
  assert.match(g.store.torrent(HASH).reason, /refused/);
  assert.equal(qb.state.adds.length, 1, "the one behind it went");
  assert.equal(g.store.heldTorrents().length, 0);

  // Full again, but a magnet whose hash the client already has is passed on, not held.
  qb.state.refuse = null;
  qb.state.torrents.push({ hash: HASH, state: "downloading", category: "radarr" });
  await g.gate.tick();
  const r = await fetch(`${g.base}/api/v2/torrents/add`, { ...form({ urls: MAGNET, category: "radarr" }), headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(await r.text(), "Ok.");
  assert.equal(qb.state.adds.length, 2, "passed straight on");
  assert.equal(g.store.heldTorrents().length, 0);
});

/** A pretend Radarr for torrents: history by download id (the upper-case hash), its queue, and removals. */
function fakeRadarrT(grabs) {
  const calls = [];
  const json = (b) => ({ ok: true, status: 200, json: async () => b });
  const fn = async (url, opts = {}) => {
    if (!String(url).startsWith("http://radarr.test")) return fetch(url, opts);
    const u = new URL(url);
    calls.push({ method: opts.method ?? "GET", path: u.pathname, search: u.search, body: opts.body ?? null });
    if (u.pathname.endsWith("/history")) {
      const id = u.searchParams.get("downloadId");
      const r = grabs.get(id);
      return json({ records: r ? [{ eventType: "grabbed", downloadId: id, movieId: 1, ...r }] : [] });
    }
    if (u.pathname.endsWith("/queue")) return u.searchParams.get("protocol") !== "torrent" ? json({ records: [] }) : json({ records: [...grabs.keys()].map((id, i) => ({ id: 100 + i, downloadId: id })) });
    if (u.pathname.endsWith("/queue/bulk")) return { ok: true, status: 200, json: async () => { throw new Error("empty"); } };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fn, calls };
}

test("torrents: with NAME_CHECK=reject each is held for its check; a mismatch is removed through the app, a match goes on", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", NAME_CHECK: "reject", RADARR_URL: "http://radarr.test", RADARR_API_KEY: "rk" });
  t.after(async () => { await g.close(); await qb.close(); });
  const auth = { authorization: "Bearer front" };
  const bad = tfile("Primer.2004.1080p");
  const { torrentInfo } = await import("../src/torrent.js");
  const badHash = torrentInfo(bad).hash;
  const radarr = fakeRadarrT(new Map([
    [HASH.toUpperCase(), { movie: { title: "Film", year: 2020, originalLanguage: { name: "English" } }, languages: [{ name: "English" }] }],
    [badHash.toUpperCase(), { movie: { title: "50 First Dates", year: 2004, originalLanguage: { name: "English" } }, languages: [{ name: "English" }] }],
  ]));
  g.engine.fetchFn = radarr.fn;

  // No torrent limit, but both are held: a torrent cannot be taken back once the client has it.
  await fetch(`${g.base}/api/v2/torrents/add`, { ...form({ urls: MAGNET, category: "radarr" }), headers: { ...auth, "content-type": "application/x-www-form-urlencoded" } });
  const fd = new FormData();
  fd.append("torrents", new Blob([bad]), "primer.torrent");
  await fetch(`${g.base}/api/v2/torrents/add`, { method: "POST", headers: auth, body: fd });
  assert.equal(qb.state.adds.length, 0);
  assert.deepEqual(g.store.heldTorrents().map((x) => x.reason), ["Waiting for the name check", "Waiting for the name check"]);

  await g.gate.tick();
  assert.ok(radarr.calls.some((c) => c.search.includes(`downloadId=${HASH.toUpperCase()}`)), "looked up by the upper-case hash");
  assert.equal(qb.state.adds.length, 1, "the match goes on");
  assert.ok(qb.state.adds[0].body.toString().includes(MAGNET));
  const del = radarr.calls.find((c) => c.method === "DELETE");
  assert.ok(del && del.search.includes("blocklist=true") && del.search.includes("removeFromClient=true"));
  assert.deepEqual(JSON.parse(del.body).ids, [101]);
  const gone = g.store.torrent(badHash);
  assert.equal(gone.state, "removed");
  assert.match(gone.reason, /Name check: .*50 First Dates.*radarr blocklisted it/);
  assert.equal(g.store.heldTorrents().length, 0);
  // The web page lists it under the torrents refused by the checks.
  const st = await (await fetch(`${g.base}/_/state`, { headers: await uiHeaders(g.base) })).json();
  assert.equal(st.torrents.held.length, 0);
  assert.deepEqual(st.torrents.refused.map((x) => x.name), ["Primer.2004.1080p"]);
});

test("torrents: name check off holds nothing without a limit; an unknown torrent goes after a few lookups", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", NAME_CHECK: "reject", RADARR_URL: "http://radarr.test", RADARR_API_KEY: "rk" });
  t.after(async () => { await g.close(); await qb.close(); });
  const radarr = fakeRadarrT(new Map());
  g.engine.fetchFn = radarr.fn;
  const post = (o) => fetch(`${g.base}/api/v2/torrents/add`, { ...form(o), headers: { authorization: "Bearer front", "content-type": "application/x-www-form-urlencoded" } });
  await post({ urls: MAGNET, category: "radarr" });
  await g.gate.tick();
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 0, "still waiting for the app's record");
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 1, "no record after 3 lookups: let go unchecked");
  assert.equal(g.store.torrent(HASH).state, "released");

  g.cfg.nameCheck = "off";
  qb.state.torrents = [];
  await post({ urls: MAGNET.replace("C12F", "D12F"), category: "radarr" });
  assert.equal(qb.state.adds.length, 2, "check off, no limit: passed straight on");
});

test("torrents: a .torrent with a program inside is never sent; it is removed through the app", async (t) => {
  const qb = await startFakeQbit();
  const g = await boot({ TORRENT_UPSTREAM_URL: qb.url, TORRENT_UPSTREAM_USER: "rdt", TORRENT_UPSTREAM_PASSWORD: "rdt-pass", RADARR_URL: "http://radarr.test", RADARR_API_KEY: "rk" });
  t.after(async () => { await g.close(); await qb.close(); });
  const evil = Buffer.from("d4:infod5:filesld6:lengthi5000e4:pathl9:setup.exeeed6:lengthi900e4:pathl10:readme.txteee4:name9:Film.20206:pieces20:aaaaaaaaaaaaaaaaaaaa12:piece lengthi16384eee", "latin1");
  const { torrentInfo } = await import("../src/torrent.js");
  const hash = torrentInfo(evil).hash;
  const radarr = fakeRadarrT(new Map([[hash.toUpperCase(), { movie: { title: "Film", year: 2020 } }]]));
  g.engine.fetchFn = radarr.fn;
  const fd = new FormData();
  fd.append("torrents", new Blob([evil]), "film.torrent");
  assert.equal(await (await fetch(`${g.base}/api/v2/torrents/add`, { method: "POST", headers: { authorization: "Bearer front" }, body: fd })).text(), "Ok.");
  assert.equal(qb.state.adds.length, 0);
  assert.match(g.store.torrent(hash).refused, /program \(setup\.exe\)/);
  await g.gate.tick();
  assert.equal(qb.state.adds.length, 0, "never sent");
  assert.equal(g.store.torrent(hash).state, "removed");
  assert.ok(radarr.calls.some((c) => c.method === "DELETE" && c.search.includes("blocklist=true")));
});
