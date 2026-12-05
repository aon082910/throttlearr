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
