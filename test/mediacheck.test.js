// The media check: a finished download is probed (ffprobe, faked here) before the app sees it as finished.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { judgeMedia, localPath, findVideos, trackLanguage, HOLD_MS } from "../src/mediacheck.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";
import { uiHeaders } from "./signin-helper.js";

const tv = (over = {}) => ({ original: "English", tv: true, pack: false, minutes: 22, ...over });
const file = (audio, minutes = 22) => ({ name: "e.mkv", seconds: minutes * 60, audio });

test("language tags", () => {
  assert.equal(trackLanguage("eng"), "English");
  assert.equal(trackLanguage("en-US"), "English");
  assert.equal(trackLanguage("ara"), "Arabic");
  for (const none of ["und", "", undefined, "zxx", "qqq", "not a tag"]) assert.equal(trackLanguage(none), null, String(none));
});

test("audio rule: English, the original language or an untagged track passes", () => {
  for (const audio of [["eng"], ["ara", "eng"], ["und"], ["ara", "und"], [""]]) assert.equal(judgeMedia([file(audio)], tv()), null, audio.join());
  assert.match(judgeMedia([file(["ara"])], tv()).reason, /Arabic only, needs English/);
  assert.equal(judgeMedia([file(["jpn"])], tv({ original: "Japanese" })), null);
  assert.equal(judgeMedia([file(["chi"])], tv({ original: "Cantonese" })), null);
  assert.equal(judgeMedia([file(["may"])], tv({ original: "Malay" })), null);
  assert.equal(judgeMedia([file(["dut"])], tv({ original: "Flemish" })), null);
  assert.equal(judgeMedia([file(["nob"])], tv({ original: "Norwegian" })), null);
  assert.match(judgeMedia([file(["ger"])], tv({ original: "French" })).reason, /needs English or French/);
});

test("length: only a TV episode with untagged audio, far too long", () => {
  assert.equal(judgeMedia([file(["und"], 60)], tv()).refuse, true); // 60 > 2.2 x 22 and 38 minutes longer
  assert.equal(judgeMedia([file(["eng"], 60)], tv()), null); // tagged audio already answered
  assert.equal(judgeMedia([file(["und"], 44)], tv()), null); // double episode
  assert.equal(judgeMedia([file(["und"], 25)], tv({ minutes: 7 })), null); // short cartoons: under 20 minutes more
  assert.equal(judgeMedia([file(["und"], 200)], tv({ minutes: 0 })), null); // no listed runtime
  assert.equal(judgeMedia([file(["und"], 200), file(["und"], 200)], tv({ pack: true })), null);
  assert.equal(judgeMedia([file(["und"], 200)], tv({ tv: false, minutes: 100 })).refuse, false); // movies: warn only
  assert.equal(judgeMedia([file(["und"], 120)], tv({ tv: false, minutes: 100 })), null);
});

test("a season pack fails when one file has the wrong audio", () => {
  const bad = judgeMedia([file(["eng"]), { name: "S01E02.mkv", seconds: 1300, audio: ["ara"] }], tv({ pack: true }));
  assert.match(bad.reason, /S01E02\.mkv/);
});

test("paths stay inside the downloads folder", () => {
  const root = join(tmpdir(), "dl");
  assert.equal(localPath("/data/complete/TV/Show", "/data/complete", root), join(root, "TV", "Show"));
  assert.equal(localPath(join(root, "a"), "/data/complete", root), join(root, "a"));
  assert.equal(localPath("/data/complete/../../etc", "/data/complete", root), null);
  assert.equal(localPath("/data/complete/", "/data/complete", root), null);
  assert.equal(localPath("/etc/passwd", "/data/complete", root), null);
  assert.equal(localPath("", "/data/complete", root), null);
});

test("videos: largest first, samples and other files left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "thr-vid-"));
  mkdirSync(join(dir, "Sample"));
  writeFileSync(join(dir, "Sample", "x.mkv"), "xxxxxxxxxx");
  writeFileSync(join(dir, "show-sample.mkv"), "xxxxxxxxxx");
  writeFileSync(join(dir, "show.nfo"), "x");
  writeFileSync(join(dir, "small.mp4"), "x");
  writeFileSync(join(dir, "Sampled.Life.mkv"), "xxxxx");
  assert.deepEqual(findVideos(dir), [join(dir, "Sampled.Life.mkv"), join(dir, "small.mp4")]);
});

/** One Sonarr that knows every grab: downloadId -> records. */
function fakeSonarr() {
  const grabs = new Map();
  const fn = async (url) => {
    const u = new URL(url);
    const id = u.searchParams.get("downloadId");
    const records = u.hostname === "sonarr" && u.pathname.endsWith("/history") ? (grabs.get(id) ?? []).map((r) => ({ downloadId: id, eventType: "grabbed", ...r })) : [];
    return { ok: true, status: 200, json: async () => ({ records }) };
  };
  return { fn, grabs };
}

const episode = (id = 7, over = {}) => ({ episodeId: id, seriesId: 3, series: { originalLanguage: { name: "English" }, runtime: 22 }, episode: { seasonNumber: 1, runtime: 22 }, ...over });

async function boot(env = {}) {
  const fake = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-mc-"));
  const downloads = join(dir, "downloads");
  mkdirSync(downloads);
  const cfg = loadConfig({
    UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "10", TICK_SECONDS: "3600", UI_USER: "u",
    SONARR_URL: "http://sonarr:8989", SONARR_API_KEY: "sk", DOWNLOAD_PATH: downloads, ...env,
  });
  const store = new Store(dir);
  store.kvSet("uiPassword", "p"); // a password 0.15 generated, imported as the account's at the first start
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const sonarr = fakeSonarr();
  const engine = new Engine({ cfg, store, upstream, fetchFn: sonarr.fn });
  const audio = new Map(); // file name -> audio tags; a missing name is a probe error
  const probed = [];
  engine.probeFile = async (path) => {
    probed.push(path);
    const name = path.split(/[\\/]/).pop();
    if (!audio.has(name)) throw new Error("ffprobe failed: bad file");
    return { seconds: 1320, audio: audio.get(name) };
  };
  const server = createServer({ cfg, store, engine, upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (params) => (await fetch(`${base}/api?${new URLSearchParams({ output: "json", apikey: "front", ...params })}`)).json();
  /** Grab, download and finish one job with these files in its folder. */
  const download = async (name, files, records = [episode()]) => {
    const f = new FormData();
    f.append("name", new Blob([makeNzb(name)]), `${name}.nzb`);
    const id = (await (await fetch(`${base}/api?${new URLSearchParams({ mode: "addfile", nzbname: name, cat: "tv", output: "json", apikey: "front" })}`, { method: "POST", body: f })).json()).nzo_ids[0];
    sonarr.grabs.set(id, records);
    mkdirSync(join(downloads, name), { recursive: true });
    for (const [file, tags] of Object.entries(files)) {
      writeFileSync(join(downloads, name, file), "x");
      if (tags) audio.set(file, tags);
    }
    fake.finishOne();
    Object.assign(fake.state.history[0], { storage: `/downloads/complete/${name}`, completed: Math.floor(Date.now() / 1000) });
    return id;
  };
  const slot = async () => (await api({ mode: "history" })).history.slots[0];
  return { api, download, slot, engine, server, store, probed, audio, fake, async close() { await server.media.idle(); engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); await fake.close(); } };
}

test("reject: Verifying while probed, then Failed with the reason", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  await t.download("Show.S01E01", { "a.mkv": ["ara"] });
  assert.equal((await t.slot()).status, "Verifying");
  await t.server.media.idle();
  const s = await t.slot();
  assert.equal(s.status, "Failed");
  assert.match(s.fail_message, /Media check: audio is Arabic only/);
  assert.equal(t.engine.counters.mediaRefused, 1);
  await t.slot();
  assert.equal(t.probed.length, 1); // judged once
  await t.close();
});

test("warn (the default): the job is Completed, the finding is an event", async () => {
  const t = await boot();
  await t.download("Show.S01E02", { "b.mkv": ["ara"] });
  assert.equal((await t.slot()).status, "Verifying");
  await t.server.media.idle();
  assert.equal((await t.slot()).status, "Completed");
  assert.equal(t.engine.counters.mediaWarned, 1);
  assert.ok(t.store.recentEvents(20).some((e) => e.kind === "media-warn" && /Arabic/.test(e.msg)));
  await t.close();
});

test("good audio passes", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  await t.download("Show.S01E03", { "c.mkv": ["ara", "eng"] });
  await t.slot();
  await t.server.media.idle();
  assert.equal((await t.slot()).status, "Completed");
  assert.ok(t.store.recentEvents(20).some((e) => e.kind === "media-ok"));
  await t.close();
});

test("off: nothing is probed", async () => {
  const t = await boot({ MEDIA_CHECK: "off" });
  await t.download("Show.S01E04", { "d.mkv": ["ara"] });
  assert.equal((await t.slot()).status, "Completed");
  assert.equal(t.probed.length, 0);
  await t.close();
});

test("a probe that cannot run passes the job and says why", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  await t.download("Show.S01E05", { "broken.mkv": null });
  await t.slot();
  await t.server.media.idle();
  assert.equal((await t.slot()).status, "Completed");
  assert.equal(t.engine.counters.mediaSkipped, 1);
  await t.close();
});

test("a job not judged in time passes, and a late answer changes nothing", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  let release;
  const gate = new Promise((r) => { release = r; });
  t.engine.probeFile = async () => { await gate; return { seconds: 1320, audio: ["ara"] }; };
  const id = await t.download("Show.S01E06", { "e.mkv": ["ara"] });
  assert.equal((await t.slot()).status, "Verifying");
  t.store.update(id, { media_seen: Date.now() - HOLD_MS - 1 });
  assert.equal((await t.slot()).status, "Completed");
  release();
  await t.server.media.idle();
  assert.equal((await t.slot()).status, "Completed");
  await t.close();
});

test("jobs Throttlearr did not send, and unfinished statuses, are left alone", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  t.fake.state.history.push({ nzo_id: "SABnzbd_nzo_other", name: "Manual", status: "Completed", category: "tv", storage: "/downloads/complete/Manual" });
  t.fake.state.history.push({ nzo_id: "SABnzbd_nzo_busy", name: "Busy", status: "Extracting", category: "tv" });
  assert.deepEqual((await t.api({ mode: "history" })).history.slots.map((s) => s.status), ["Completed", "Extracting"]);
  assert.equal(t.probed.length, 0);
  await t.close();
});

test("after 3 refusals a day for one episode it only warns", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  for (let i = 1; i <= 4; i++) {
    await t.download(`Show.S01E07.take${i}`, { [`t${i}.mkv`]: ["ara"] });
    await t.slot();
    await t.server.media.idle();
  }
  assert.equal(t.engine.counters.mediaRefused, 3);
  assert.equal(t.engine.counters.mediaWarned, 1);
  assert.equal((await t.slot()).status, "Completed");
  await t.close();
});

test("a refusal goes to the webhook alerts", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  const alerts = [];
  t.engine.notify.push = (kind, text) => alerts.push({ kind, text });
  await t.download("Show.S01E08", { "f.mkv": ["ara"] });
  await t.slot();
  await t.server.media.idle();
  assert.deepEqual(alerts.map((a) => a.kind), ["media-check"]);
  assert.match(alerts[0].text, /^Refused: .*Arabic/);
  await t.close();
});

test("the setting changes on the web page, and only to off, warn or reject", async () => {
  const t = await boot({ MEDIA_CHECK: "reject" });
  const headers = await uiHeaders(`http://127.0.0.1:${t.server.address().port}`);
  const save = async (value) => (await fetch(`http://127.0.0.1:${t.server.address().port}/_/settings`, { method: "POST", headers, body: JSON.stringify({ values: { MEDIA_CHECK: value } }) })).status;
  assert.equal(await save("maybe"), 400);
  assert.equal(await save("off"), 200);
  await t.download("Show.S01E09", { "g.mkv": ["ara"] });
  assert.equal((await t.slot()).status, "Completed");
  assert.equal(t.probed.length, 0);
  await t.close();
});
