// End-to-end: a real Throttlearr talking to a pretend SABnzbd, driven the way Sonarr drives it (multipart addfile).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";

async function boot(fake, { env = {}, dir = mkdtempSync(join(tmpdir(), "thr-")) } = {}) {
  const cfg = loadConfig({ UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "3", TICK_SECONDS: "3600", ...env });
  const store = new Store(dir);
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const engine = new Engine({ cfg, store, upstream });
  const server = createServer({ cfg, store, engine, upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, engine, store, dir, cfg,
    async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); },
  };
}

/** What Sonarr does: POST the NZB as multipart to /api?mode=addfile&... */
async function grab(base, name, { bytes, extra, priority = -100, key = "front", cat = "tv" } = {}) {
  const form = new FormData();
  form.append("name", new Blob([makeNzb(name, { bytes, extra })]), `${name}.nzb`);
  const q = new URLSearchParams({ mode: "addfile", nzbname: name, cat, priority: String(priority), pp: "3", output: "json", apikey: key });
  return (await fetch(`${base}/api?${q}`, { method: "POST", body: form })).json();
}
const api = async (base, params) => (await fetch(`${base}/api?${new URLSearchParams({ output: "json", apikey: "front", ...params })}`)).json();

test("acceptance: 50 grabs with a limit of 5 never put more than 5 in the client, and all 50 finish once", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "5" } });
  t.after(async () => { await g.close(); await fake.close(); rmSync(g.dir, { recursive: true, force: true }); });

  for (let i = 0; i < 50; i++) assert.equal((await grab(g.base, `Show.S01E${String(i).padStart(2, "0")}`)).status, true);
  assert.equal(fake.state.queue.length, 5, "only five reached SABnzbd");
  assert.equal(g.store.heldCount(), 45);

  // The app sees all 50 as queued: nothing looks missing, so it does not re-grab.
  const q = await api(g.base, { mode: "queue" });
  assert.equal(q.queue.noofslots, 50);
  assert.equal(q.queue.slots.filter((s) => s.status === "Queued" && s.labels?.includes("THROTTLED")).length, 45);

  let finished = 0;
  while (finished < 50) {
    assert.ok(fake.finishOne());
    finished++;
    await g.engine.tick();
    assert.ok(fake.state.queue.length <= 5);
  }
  assert.equal(fake.state.maxSeen, 5);
  assert.equal(fake.state.adds.length, 50);
  assert.equal(new Set(fake.state.adds.map((a) => a.q.nzbname)).size, 50, "no job was sent twice");
  assert.equal(g.store.heldCount(), 0);
});

test("a job under the limit goes straight through, with the client's own id", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const r = await grab(g.base, "Direct.One");
  assert.match(r.nzo_ids[0], /^SABnzbd_nzo_real/);
  assert.equal(g.store.heldCount(), 0);
  assert.equal(fake.state.adds[0].q.cat, "tv");
});

test("a held job keeps the same id in the queue and the history after it is released", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "First");
  const held = (await grab(g.base, "Second")).nzo_ids[0];
  assert.match(held, /^SABnzbd_nzo_[0-9a-f]{20}$/);
  fake.finishOne();
  await g.engine.tick();
  const q = await api(g.base, { mode: "queue" });
  const slot = q.queue.slots.find((s) => s.filename === "Second");
  assert.equal(slot.nzo_id, held, "the app still sees the id it was given");
  assert.equal(slot.status, "Downloading");
  fake.finishOne();
  const h = await api(g.base, { mode: "history" });
  assert.ok(h.history.slots.find((s) => s.nzo_id === held && s.status === "Completed"));
});

test("a bad NZB is refused and shows in history as Failed, never reaching the client", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const r = await grab(g.base, "Evil.Release", { extra: [["install.exe", 1e6]] });
  assert.equal(r.status, true);
  assert.equal(fake.state.adds.length, 0);
  const h = await api(g.base, { mode: "history" });
  const slot = h.history.slots.find((s) => s.nzo_id === r.nzo_ids[0]);
  assert.equal(slot.status, "Failed");
  assert.match(slot.fail_message, /program/);
});

test("when SABnzbd is down, grabs are kept and sent when it is back", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  fake.state.down = true;
  const r = await grab(g.base, "While.Down");
  assert.equal(r.status, true, "the app is not told it failed");
  assert.equal(g.store.heldCount(), 1);
  assert.match(g.store.inState("held")[0].reason, /unreachable/);
  fake.state.down = false;
  await g.engine.tick();
  assert.equal(g.store.heldCount(), 0);
  assert.equal(fake.state.adds.length, 1);
});

test("held jobs survive a restart", async (t) => {
  const fake = await startFakeSab();
  const first = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  await grab(first.base, "A");
  await grab(first.base, "B");
  const dir = first.dir;
  await first.close();
  const second = await boot(fake, { env: { MAX_ACTIVE: "1" }, dir });
  t.after(async () => { await second.close(); await fake.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(second.store.heldCount(), 1);
  fake.finishOne();
  await second.engine.tick();
  assert.equal(fake.state.adds.length, 2);
  assert.equal(second.store.heldCount(), 0);
});

test("a job stuck 'releasing' after a crash is matched to the client's queue, not sent twice", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Already.Sent"); // goes through
  g.store.insert({ id: "SABnzbd_nzo_aaaaaaaaaaaaaaaaaaaa", kind: "file", name: "Already.Sent", state: "releasing", size: 1 });
  await g.engine.tick();
  assert.equal(g.store.get("SABnzbd_nzo_aaaaaaaaaaaaaaaaaaaa").state, "released");
  assert.equal(fake.state.adds.length, 1);
});

test("fail-open releases everything and stops holding", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  for (let i = 0; i < 4; i++) await grab(g.base, `J${i}`);
  assert.equal(g.store.heldCount(), 3);
  g.engine.setFlag("failOpen", true);
  await g.engine.tick();
  assert.equal(g.store.heldCount(), 0);
  await grab(g.base, "After");
  assert.equal(fake.state.adds.length, 5);
});

test("removing a held job from the app never calls SABnzbd and the job is gone", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Keep");
  const id = (await grab(g.base, "Drop")).nzo_ids[0];
  const r = await api(g.base, { mode: "queue", name: "delete", value: id });
  assert.equal(r.status, true);
  assert.equal(g.store.heldCount(), 0);
  fake.finishOne();
  await g.engine.tick();
  assert.equal(fake.state.adds.length, 1);
});

test("Force priority skips the hold; pause holds the rest", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Normal");
  await grab(g.base, "Forced", { priority: 2 });
  assert.equal(fake.state.adds.length, 2);
  g.engine.setFlag("paused", true);
  fake.finishOne(); fake.finishOne();
  await grab(g.base, "Paused.Out");
  assert.equal(g.store.heldCount(), 1);
  assert.equal(g.store.inState("held")[0].reason, "Releases are paused");
});

test("wrong API key is refused like SABnzbd does; version is open; other calls reach the client", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const bad = await (await fetch(`${g.base}/api?mode=queue&output=json&apikey=nope`)).json();
  assert.equal(bad.status, false);
  assert.match(bad.error, /API Key/);
  assert.equal((await (await fetch(`${g.base}/api?mode=version&output=json`)).json()).version, "4.3.3");
  assert.equal((await api(g.base, { mode: "get_config" })).config.misc.complete_dir, "/downloads/complete");
});

test("addurl is held and released like a file", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "File.First");
  const r = await api(g.base, { mode: "addurl", name: "https://indexer.example/get/abc.nzb", nzbname: "From.Url", cat: "movies" });
  assert.equal(r.status, true);
  assert.equal(g.store.heldCount(), 1);
  fake.finishOne();
  await g.engine.tick();
  assert.equal(fake.state.adds[1].mode, "addurl");
  assert.equal(fake.state.adds[1].q.name, "https://indexer.example/get/abc.nzb");
});

test("old held jobs expire and show as Failed so the app can search again", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1", MAX_HELD_HOURS: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Fills.Slot");
  const id = (await grab(g.base, "Too.Old")).nzo_ids[0];
  g.store.update(id, { held_at: Date.now() - 2 * 3_600_000 });
  await g.engine.tick();
  const h = await api(g.base, { mode: "history" });
  assert.equal(h.history.slots.find((s) => s.nzo_id === id).status, "Failed");
});

test("the web API refuses cross-site posts and /health stays up when SABnzbd is down", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { UI_USER: "u", UI_PASSWORD: "p" } });
  t.after(async () => { await g.close(); await fake.close(); });
  const auth = { authorization: `Basic ${Buffer.from("u:p").toString("base64")}` };
  const r = await fetch(`${g.base}/_/switch`, { headers: auth, method: "POST", body: JSON.stringify({ name: "paused", value: true }) });
  assert.equal(r.status, 403);
  fake.state.down = true;
  await g.engine.tick();
  const h = await (await fetch(`${g.base}/health`)).json();
  assert.equal(h.status, "ok");
  assert.equal(h.upstream, false);
});

test("the web page is never open: no UI_PASSWORD means a generated login, and the API key needs it", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  assert.equal((await fetch(`${g.base}/_/state`)).status, 401);
  assert.equal((await fetch(`${g.base}/`)).status, 401);
  const pw = g.store.kvGet("uiPassword");
  assert.ok(pw && pw.length >= 16);
  const ok = await fetch(`${g.base}/_/state`, { headers: { authorization: `Basic ${Buffer.from(`admin:${pw}`).toString("base64")}` } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).apiKey, "front");
});

test("unknown modes are refused, not passed to the real SABnzbd", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  for (const mode of ["shutdown", "set_config", "restart", "addlocalfile", "config"]) {
    const r = await (await fetch(`${g.base}/api?mode=${mode}&output=json&apikey=front`)).json();
    assert.equal(r.status, false, mode);
  }
  assert.equal((await (await fetch(`${g.base}/api?mode=get_config&output=json&apikey=front`)).json()).config.misc.complete_dir, "/downloads/complete");
});

test("a held job whose NZB file is missing fails alone and does not stall the others", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Fills.Slot");
  const a = (await grab(g.base, "Lost.File")).nzo_ids[0];
  const b = (await grab(g.base, "Fine.File")).nzo_ids[0];
  rmSync(join(g.dir, "held", `${a}.nzb`), { force: true });
  fake.finishOne();
  await g.engine.tick();
  assert.equal(g.store.get(a).state, "rejected");
  await g.engine.tick();
  assert.equal(g.store.get(b).state, "released");
});

test("retry: a released job the client failed is retried there and keeps the id the app knows", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "First");
  const id = (await grab(g.base, "Second")).nzo_ids[0];
  fake.finishOne();
  await g.engine.tick(); // Second is released now
  const realBefore = g.store.get(id).upstream_id;
  fake.failOne();
  const failed = (await api(g.base, { mode: "history" })).history.slots.find((s) => s.nzo_id === id);
  assert.equal(failed.status, "Failed");

  const r = await api(g.base, { mode: "retry", value: id });
  assert.equal(r.status, true);
  assert.equal(r.nzo_id, id, "the app gets back the id it knows");
  assert.equal(fake.state.retries[0].q.value, realBefore, "the client was asked with its own id");
  assert.notEqual(g.store.get(id).upstream_id, realBefore, "the new client id is remembered");
  const q = await api(g.base, { mode: "queue" });
  assert.ok(q.queue.slots.some((s) => s.nzo_id === id && s.status === "Downloading"));
});

test("retry: a job that went straight through is passed to the client unchanged", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const real = (await grab(g.base, "Direct")).nzo_ids[0];
  fake.failOne();
  const r = await api(g.base, { mode: "retry", value: real });
  assert.equal(r.status, true);
  assert.match(r.nzo_id, /^SABnzbd_nzo_real/);
  assert.equal(fake.state.retries.length, 1);
});

test("retry: an expired job goes back to the hold; a rejected one is refused; a wrong key is refused", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1", MAX_HELD_HOURS: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Fills.Slot");
  const id = (await api(g.base, { mode: "addurl", name: "https://indexer.example/get/x.nzb", nzbname: "Url.Old", cat: "tv" })).nzo_ids[0];
  g.store.update(id, { held_at: Date.now() - 2 * 3_600_000 });
  await g.engine.tick();
  assert.equal(g.store.get(id).state, "expired");

  const r = await api(g.base, { mode: "retry", value: id });
  assert.deepEqual(r, { status: true, nzo_id: id });
  assert.equal(g.store.get(id).state, "held");
  assert.equal(fake.state.retries, undefined, "the client was not asked");
  fake.finishOne();
  await g.engine.tick();
  assert.equal(g.store.get(id).state, "released");
  assert.equal(fake.state.adds.at(-1).q.name, "https://indexer.example/get/x.nzb");

  const bad = (await grab(g.base, "Evil", { extra: [["install.exe", 1e6]] })).nzo_ids[0];
  assert.equal(g.store.get(bad).state, "rejected");
  const r2 = await api(g.base, { mode: "retry", value: bad });
  assert.equal(r2.status, false);
  assert.match(r2.error, /Rejected by Throttlearr/);

  const r3 = await api(g.base, { mode: "retry", value: id, apikey: "wrong" });
  assert.equal(r3.error, "API Key Incorrect");
});

test("the app sees the whole client queue, not a capped page, and the limit counts every job", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "8" } });
  t.after(async () => { await g.close(); await fake.close(); });
  for (let i = 0; i < 7; i++) fake.state.queue.push({ nzo_id: `SABnzbd_nzo_old${i}`, filename: `Old.${i}`, status: "Downloading", cat: "tv", mbleft: "10.00", mb: "10.00" });
  await grab(g.base, "Eighth");                       // 7 + 1 = 8: still fits
  const held = (await grab(g.base, "Ninth")).nzo_ids[0]; // over the limit: held
  assert.equal(g.store.get(held).state, "held");
  const q = await api(g.base, { mode: "queue", start: "0", limit: "0" });
  assert.equal(q.queue.slots.length, 9);
  assert.equal(q.queue.noofslots_total, 9);
  assert.equal(fake.state.queueCalls.at(-1).limit, "0", "the app's limit reaches the client");
  const page2 = await api(g.base, { mode: "queue", start: "5", limit: "5" });
  assert.equal(page2.queue.slots.length, 3, "held jobs are not repeated on later pages");
  const one = await api(g.base, { mode: "queue", nzo_ids: held });
  assert.deepEqual(one.queue.slots.map((s) => s.nzo_id), [held]);
});

test("an error SABnzbd itself gives is passed on as it is, not as 'could not reach'", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const r = await api(g.base, { mode: "retry", value: "SABnzbd_nzo_unknown" });
  assert.deepEqual(r, { status: false, error: "not found" });
  fake.state.down = true;
  const r2 = await api(g.base, { mode: "retry", value: "SABnzbd_nzo_unknown" });
  assert.match(r2.error, /could not reach the download client/);
});

test("when SABnzbd is down, the queue and history calls give an error instead of a list without the released jobs", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "Sent");
  await grab(g.base, "Held");
  fake.state.down = true;
  for (const mode of ["queue", "history"]) {
    const r = await api(g.base, { mode });
    assert.equal(r.status, false, mode);
    assert.match(r.error, /could not reach the download client/);
  }
  fake.state.down = false;
  assert.equal((await api(g.base, { mode: "queue" })).queue.noofslots, 2);
});

test("a released job keeps its id link past a week while the client still has it, and loses it once the app deletes it", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { env: { MAX_ACTIVE: "1" } });
  t.after(async () => { await g.close(); await fake.close(); });
  await grab(g.base, "First");
  const held = (await grab(g.base, "Second")).nzo_ids[0];
  fake.finishOne();
  await g.engine.tick();
  assert.equal(g.store.get(held).state, "released");

  // Thirty days on, the job is still in the client: the app must still see the id it was given.
  g.store.prune(Date.now() + 30 * 86_400_000);
  const q = await api(g.base, { mode: "queue" });
  assert.ok(q.queue.slots.some((s) => s.nzo_id === held), "the app still sees its own id");

  // The app deletes it after import: the link is let go and pruned later.
  fake.finishOne();
  assert.equal((await api(g.base, { mode: "history", name: "delete", value: held })).status, true);
  assert.equal(g.store.get(held).state, "removed");
  g.store.prune(Date.now() + 8 * 86_400_000);
  assert.equal(g.store.get(held), null);
});
