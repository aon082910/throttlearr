// Features around the core gate: NZBs given by URL, category limits, alerts, settings from the web page, metrics.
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
import { Notifier } from "../src/notify.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";
import { uiHeaders } from "./signin-helper.js";

async function boot(fake, { env = {}, dir = mkdtempSync(join(tmpdir(), "thr-")), notify } = {}) {
  const cfg = loadConfig({ UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "3", TICK_SECONDS: "3600", UI_USER: "u", UI_PASSWORD: "p", ...env });
  const store = new Store(dir);
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const engine = new Engine({ cfg, store, upstream, notify });
  const server = createServer({ cfg, store, engine, upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, engine, store, dir, cfg, async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); } };
}
const api = async (base, params) => (await fetch(`${base}/api?${new URLSearchParams({ output: "json", apikey: "front", ...params })}`)).json();
const uiPost = async (base, path, body) => { const r = await fetch(base + path, { method: "POST", headers: await uiHeaders(base), body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

/** A pretend indexer: /good gives an NZB with a file name, /exe a bad NZB, /html a login page. */
async function startIndexer() {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/good")) { res.writeHead(200, { "content-disposition": 'attachment; filename="Real.Name.2024.nzb"' }); return res.end(makeNzb("Real.Name.2024", { bytes: 2_000_000_000 })); }
    if (req.url.startsWith("/exe")) { res.writeHead(200); return res.end(makeNzb("Bad", { extra: [["setup.exe", 1000]] })); }
    res.writeHead(200, { "content-type": "text/html" }); res.end("<html>login</html>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test("an NZB given by URL is fetched, named, sized and checked like an upload; a fetch that fails falls back to the URL", async (t) => {
  const fake = await startFakeSab();
  const idx = await startIndexer();
  const g = await boot(fake, { env: { MAX_ACTIVE: "0" } });
  t.after(async () => { await g.close(); await fake.close(); await idx.close(); });

  const ok = await api(g.base, { mode: "addurl", name: `${idx.url}/good?id=1&apikey=x`, cat: "movies" });
  assert.equal(ok.status, true);
  assert.equal(fake.state.adds.at(-1).mode, "addfile", "the client got the file, not the URL");
  assert.equal(fake.state.adds.at(-1).q.nzbname, "Real.Name.2024", "the indexer's file name replaces the guess");

  const bad = await api(g.base, { mode: "addurl", name: `${idx.url}/exe`, nzbname: "Bad.One" });
  assert.equal(g.store.get(bad.nzo_ids[0]).state, "rejected");
  assert.match(g.store.get(bad.nzo_ids[0]).reason, /program/);

  await api(g.base, { mode: "addurl", name: `${idx.url}/html`, nzbname: "Login.Page" });
  assert.equal(fake.state.adds.at(-1).mode, "addurl", "not an NZB: the client gets the URL as before");
  assert.equal(fake.state.adds.length, 2);
  assert.equal(g.engine.counters.urlFetchFailed, 1);
});

test("a category at its limit holds its own grabs while other categories still go", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "10", CATEGORY_LIMITS: "tv=2" } });
  t.after(async () => { await g.close(); await fake.close(); });
  const form = (name, cat) => { const f = new FormData(); f.append("name", new Blob([makeNzb(name)]), `${name}.nzb`); return fetch(`${g.base}/api?${new URLSearchParams({ mode: "addfile", nzbname: name, cat, output: "json", apikey: "front" })}`, { method: "POST", body: f }).then((r) => r.json()); };
  for (let i = 0; i < 3; i++) await form(`Show.${i}`, "tv");
  await form("Film", "movies");
  assert.deepEqual(fake.state.queue.map((s) => s.filename).sort(), ["Film", "Show.0", "Show.1"]);
  assert.match(g.store.inState("held")[0].reason, /Category tv has 2 of 2 jobs/);
  fake.finishOne(); // a tv job finishes
  await g.engine.tick();
  assert.equal(g.store.heldCount(), 0);
});

test("alerts are collected and sent as one message; Discord gets only the text it accepts", async () => {
  const calls = [];
  const fetchFn = async (url, opt) => { calls.push({ url, body: JSON.parse(opt.body) }); return { ok: true }; };
  const n = new Notifier({ url: "https://discord.com/api/webhooks/1/abc", flushMs: 10, fetchFn });
  for (let i = 0; i < 25; i++) n.push("rejected", `Refused ${i}`);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].body), ["content"]);
  assert.match(calls[0].body.content, /and 5 more/);

  const other = new Notifier({ url: "http://hook.local/x", flushMs: 10, fetchFn });
  other.push("upstream-down", "SABnzbd cannot be reached");
  await other.flush();
  assert.equal(calls.at(-1).body.events[0].kind, "upstream-down");
  const off = new Notifier({ url: "" , fetchFn });
  off.push("rejected", "x");
  await off.flush();
  assert.equal(calls.length, 2, "no URL, no alerts");
});

test("the engine alerts once when SABnzbd goes down, once when it is back, and once when too many are held", async (t) => {
  const fake = await startFakeSab();
  const pushed = [];
  const g = await boot(fake, { env: { MAX_ACTIVE: "1", ALERT_HELD: "2" }, notify: { push: (kind) => pushed.push(kind) } });
  t.after(async () => { await g.close(); await fake.close(); });
  await g.engine.tick();
  fake.state.down = true;
  await g.engine.tick();
  await g.engine.tick();
  fake.state.down = false;
  await g.engine.tick();
  assert.deepEqual(pushed, ["upstream-down", "upstream-up"]);
  for (const n of ["A", "B", "C", "D"]) await api(g.base, { mode: "addurl", name: `http://127.0.0.1:1/${n}`, nzbname: n });
  await g.engine.tick();
  await g.engine.tick();
  assert.equal(pushed.filter((k) => k === "held-high").length, 1);
});

test("limits changed on the web page apply at once, survive a restart, refuse bad values, and reset to the environment", async (t) => {
  const fake = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-"));
  let g = await boot(fake, { dir });
  t.after(async () => { await g.close(); await fake.close(); });
  const bad = await uiPost(g.base, "/_/settings", { values: { MAX_ACTIVE: "lots" } });
  assert.equal(bad.status, 400);
  assert.equal(g.cfg.maxActive, 3, "nothing changed");
  const r = await uiPost(g.base, "/_/settings", { values: { MAX_ACTIVE: "7", CATEGORY_LIMITS: "tv=4", SCHEDULE: "", MIN_FREE_GB: "0" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.settings.saved.sort(), ["CATEGORY_LIMITS", "MAX_ACTIVE"], "only values that differ from the environment are saved");
  assert.equal(g.cfg.maxActive, 7);
  assert.deepEqual(g.engine.limits().categoryLimits, { tv: 4 });
  const refused = await fetch(g.base + "/_/settings", { method: "POST", headers: { ...(await uiHeaders(g.base)), "sec-fetch-site": "same-site", origin: "https://other.example" }, body: "{}" });
  assert.equal(refused.status, 403);

  await g.close();
  // Restart without UI_PASSWORD: with it still set to the imported password, the start would clear that password
  // (AoN Sign-In S-ACCT-5, test/signin.test.js).
  g = await boot(fake, { dir, env: { UI_PASSWORD: "" } });
  assert.equal(g.cfg.maxActive, 7, "kept across a restart");
  // One setting sent on its own keeps the others (found live: it used to drop COUNT_MODE).
  const one = await uiPost(g.base, "/_/settings", { values: { COUNT_MODE: "own" } });
  assert.deepEqual(one.body.settings.saved.sort(), ["CATEGORY_LIMITS", "COUNT_MODE", "MAX_ACTIVE"]);
  assert.equal(g.cfg.maxActive, 7);
  // A value sent equal to the environment removes only that override.
  const back = await uiPost(g.base, "/_/settings", { values: { MAX_ACTIVE: "3" } });
  assert.deepEqual(back.body.settings.saved.sort(), ["CATEGORY_LIMITS", "COUNT_MODE"]);
  assert.equal(g.cfg.countMode, "own");
  await uiPost(g.base, "/_/settings", { reset: true });
  assert.equal(g.cfg.maxActive, 3);
  assert.deepEqual(g.cfg.categoryLimits, {});
});

test("metrics show counters and the oldest held job", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await api(g.base, { mode: "addurl", name: "http://127.0.0.1:1/a", nzbname: "A" });
  await api(g.base, { mode: "addurl", name: "http://127.0.0.1:1/b", nzbname: "B" });
  const m = await (await fetch(`${g.base}/metrics`)).text();
  assert.match(m, /throttlearr_sent_total 1/);
  assert.match(m, /throttlearr_held_jobs 1/);
  assert.match(m, /throttlearr_oldest_held_seconds \d+/);
  assert.match(m, /throttlearr_url_fetch_failed_total 2/);
});

test("held jobs never expire by default, and old refused jobs are pruned after a week", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  assert.equal(g.cfg.maxHeldMs, 0);
  g.store.insert({ id: "SABnzbd_nzo_old", kind: "file", name: "Old", state: "rejected", reason: "x" }, Date.now() - 8 * 86_400_000);
  g.store.insert({ id: "SABnzbd_nzo_new", kind: "file", name: "New", state: "rejected", reason: "x" });
  g.store.prune();
  assert.equal(g.store.get("SABnzbd_nzo_old"), null);
  assert.ok(g.store.get("SABnzbd_nzo_new"));
});

test("settings export as a file without secrets, and the file loads back", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  await uiPost(g.base, "/_/settings", { values: { MAX_ACTIVE: "9", COUNT_MODE: "own" } });
  const r = await fetch(g.base + "/_/settings/export", { headers: await uiHeaders(g.base) });
  assert.match(r.headers.get("content-disposition"), /throttlearr-settings\.json/);
  const text = await r.text();
  assert.ok(!text.includes(fake.apiKey) && !text.includes("front") && !text.includes('"p"'), "no keys or passwords");
  const file = JSON.parse(text);
  assert.equal(file.values.MAX_ACTIVE, "9");
  await uiPost(g.base, "/_/settings", { reset: true });
  assert.equal(g.cfg.maxActive, 3);
  await uiPost(g.base, "/_/settings", { values: file.values });
  assert.equal(g.cfg.maxActive, 9);
  assert.equal(g.cfg.countMode, "own");
});

test("SEND_PRIORITY overrides the app's priority on every job sent, held or not", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1", SEND_PRIORITY: "high", INSPECT_URLS: "false" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await api(g.base, { mode: "addurl", name: "http://x/1", nzbname: "One", priority: "-1" });
  await api(g.base, { mode: "addurl", name: "http://x/2", nzbname: "Two", priority: "0" });
  fake.finishOne();
  await g.engine.tick();
  assert.deepEqual(fake.state.adds.map((a) => a.q.priority), ["1", "1"]);
  const { loadConfig } = await import("../src/config.js");
  assert.equal(loadConfig({}).sendPriority, null);
  assert.throws(() => loadConfig({ SEND_PRIORITY: "force" }), /SEND_PRIORITY must be one of/);
});
