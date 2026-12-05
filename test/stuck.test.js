// STUCK_HOURS: a sent job with no progress while SABnzbd moved other work is failed back to the app.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";

test("STUCK_HOURS: no progress for that long while the queue moved: deleted in SABnzbd and failed to the app", async (t) => {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-st-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", COUNT_MODE: "own", STUCK_HOURS: "2", MAX_ACTIVE: "5" });
  const store = new Store(dir);
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey }) });
  t.after(async () => { engine.stop(); store.close(); await sab.close(); });
  await engine.add({ name: "Stuck.Job", cat: "movies", priority: 0 }, { kind: "file", nzb: makeNzb("Stuck.Job") });
  const job = store.inClient()[0];
  assert.ok(job, "sent");
  sab.state.queue.push({ nzo_id: "other", filename: "Other", status: "Downloading", cat: "tv", mbleft: "5000", mb: "5000", priority: "Normal" });
  const H = 3_600_000, t0 = Date.now();
  await engine.watchStuck(t0);
  // Three hours on, nothing else moved: not stuck (SABnzbd may just be slow or idle).
  await engine.watchStuck(t0 + 3 * H);
  assert.equal(store.get(job.id).state, "released");
  // Other work moved 2 GB, this job did not: stuck.
  sab.state.queue.find((x) => x.nzo_id === "other").mbleft = "3000";
  await engine.watchStuck(t0 + 3.5 * H);
  const j = store.get(job.id);
  assert.equal(j.state, "rejected");
  assert.match(j.reason, /Stuck in SABnzbd: no progress in 2 h/);
  assert.ok(!sab.state.queue.some((x) => x.nzo_id === job.upstream_id), "deleted in SABnzbd");
  assert.equal(store.inClient().length, 0);
});

test("STUCK_HOURS=0 looks at nothing", async (t) => {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-st-"));
  const cfg = loadConfig({ UPSTREAM_URL: sab.url, UPSTREAM_API_KEY: sab.apiKey, API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600" });
  const store = new Store(dir);
  const engine = new Engine({ cfg, store, upstream: new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey }) });
  t.after(async () => { engine.stop(); store.close(); await sab.close(); });
  sab.state.queueCalls = [];
  await engine.watchStuck();
  assert.equal(sab.state.queueCalls.length, 0);
});

test("SPEED_ALERT_MBS: slow for the whole wait gives one alert; a fast reading resets; idle never counts", async () => {
  const { Engine } = await import("../src/engine.js");
  const events = [];
  const pushed = [];
  const store = { event: (id, kind, msg) => events.push({ kind, msg }) };
  const e = new Engine({ cfg: { speedAlertMBs: 10, speedAlertMin: 15 }, store, upstream: null, notify: { push: (k, t) => pushed.push(t) } });
  const q = (mbs, mbleft = "5000") => ({ kbpersec: String(mbs * 1024), mbleft });
  const m = 60_000;
  e.watchSpeed(q(2), false, 0);
  e.watchSpeed(q(20), false, 10 * m); // fast once: the wait starts again
  e.watchSpeed(q(2), false, 11 * m);
  e.watchSpeed(q(2), false, 20 * m);
  assert.equal(events.length, 0);
  e.watchSpeed(q(2), false, 26 * m);
  e.watchSpeed(q(1), false, 40 * m);
  assert.equal(events.length, 1, "one alert");
  assert.match(events[0].msg, /under 10 MB\/s for 15 min/);
  e.watchSpeed(q(0, "0"), false, 50 * m); // idle: not slow, no "fast again"
  assert.equal(events.length, 1);
  e.watchSpeed(q(2), true, 60 * m); // paused
  e.watchSpeed(q(2), false, 61 * m);
  e.watchSpeed(q(2), false, 77 * m);
  e.watchSpeed(q(30), false, 78 * m);
  assert.deepEqual(events.map((x) => x.kind), ["speed", "speed", "speed"]);
  assert.match(events[2].msg, /fast again/);
  assert.equal(pushed.length, 3);
});
