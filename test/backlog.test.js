// Backlog scan: judge every SABnzbd job against the apps' queues; remove one kind at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeBacklog, Backlog } from "../src/backlog.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { startFakeSab } from "./fakeSab.js";

const radarr = { name: "radarr", url: "http://radarr.test", key: "rk", api: "http://radarr.test/api/v3" };
const movie = (id, title, year, extra = {}) => ({ id, title, year, originalLanguage: { name: "English" }, movieFileId: 0, ...extra });
const qi = (id, downloadId, title, m, langs = ["English"]) => ({ id, downloadId: downloadId.toUpperCase(), title, movieId: m.id, movie: m, languages: langs.map((name) => ({ name })) });
const slot = (nzo, filename, percentage = "0", mb = "1000") => ({ nzo_id: nzo, filename, percentage, mb, cat: "movies" });

test("judgeBacklog: orphans, bad names, duplicates (furthest along kept), and items the app already has", () => {
  const heat = movie(1, "Heat", 1995);
  const owned = movie(2, "Alien", 1979, { movieFileId: 55 });
  const fargo = movie(3, "Fargo", 1996);
  const slots = [
    slot("n1", "Heat.1995.1080p", "0"),
    slot("n2", "Heat.1995.720p", "40"),
    slot("n3", "Alien.1979.2160p"),
    slot("n4", "Fargo.1996.GERMAN.1080p"),
    slot("n5", "Lost.Job.2001"),
  ];
  const items = [qi(11, "n1", "Heat.1995.1080p", heat), qi(12, "n2", "Heat.1995.720p", heat), qi(13, "n3", "Alien.1979.2160p", owned), qi(14, "n4", "Fargo.1996.GERMAN.1080p", fargo, ["German"])];
  const r = judgeBacklog(slots, [{ app: radarr, items }]);
  assert.deepEqual(r.counts, { orphan: 1, language: 1, badName: 0, missing: 0, duplicate: 1, haveFile: 1 });
  assert.equal(r.jobs.orphan[0].nzo, "n5");
  assert.equal(r.jobs.language[0].nzo, "n4");
  assert.equal(r.jobs.duplicate[0].nzo, "n1", "the 720p at 40% is kept");
  assert.match(r.jobs.duplicate[0].reason, /Heat\.1995\.720p/);
  assert.deepEqual(r.jobs.haveFile[0].queueIds, [13]);
  assert.equal(r.bytes.orphan, 1e9);
});

test("Backlog: scan pages SABnzbd and the app; remove deletes orphans in SABnzbd and the rest through the app", async (t) => {
  const sab = await startFakeSab();
  const dir = mkdtempSync(join(tmpdir(), "thr-bl-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await sab.close(); });
  sab.state.queue.push({ ...slot("n1", "Heat.1995.1080p"), status: "Downloading", mbleft: "1000" }, { ...slot("n4", "Fargo.1996.GERMAN.1080p"), status: "Downloading", mbleft: "1000" }, { ...slot("n5", "Lost.Job.2001"), status: "Downloading", mbleft: "1000" });
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ method: opts.method ?? "GET", path: u.pathname, search: u.search, body: opts.body ?? null });
    if (u.pathname.endsWith("/queue")) return { ok: true, status: 200, json: async () => ({ totalRecords: 2, records: [qi(11, "n1", "Heat.1995.1080p", movie(1, "Heat", 1995)), qi(14, "n4", "Fargo.1996.GERMAN.1080p", movie(3, "Fargo", 1996), ["German"])] }) };
    return { ok: true, status: 200, json: async () => null };
  };
  const bl = new Backlog({ cfg: { languageCheck: true }, store, upstream: new Upstream({ url: sab.url, apiKey: sab.apiKey }), apps: () => [radarr], fetchFn });
  await assert.rejects(bl.remove("orphan"), /scan first/);
  await bl.scan();
  const s = bl.summary();
  assert.equal(s.total, 3);
  assert.deepEqual(s.counts, { orphan: 1, language: 1, badName: 0, missing: 0, duplicate: 0, haveFile: 0 });
  assert.ok(calls[0].search.includes("protocol=usenet") && calls[0].search.includes("includeMovie=true"));

  await bl.remove("orphan");
  assert.deepEqual(sab.state.queue.map((x) => x.nzo_id), ["n1", "n4"], "orphan deleted in SABnzbd");
  await bl.remove("language");
  const del = calls.find((c) => c.method === "DELETE");
  assert.ok(del.search.includes("blocklist=true") && del.search.includes("skipRedownload=true"));
  assert.deepEqual(JSON.parse(del.body).ids, [14]);
  assert.deepEqual(bl.summary().removed, { orphan: 1, language: 1 });
  assert.equal(bl.summary().counts.language, 0);
});

test("judgeBacklog: Throttlearr's own jobs are found by its id; a category no app tracks has no orphans; MULTi keeps the original", () => {
  const heat = movie(1, "Heat", 1995);
  const slots = [{ ...slot("SAB_1", "Heat.1995.1080p") }, { ...slot("n9", "Some.Album-FLAC"), cat: "music" }, slot("n2", "Fargo.1996.MULTi.VFF.1080p")];
  const items = [qi(11, "thr_abc", "Heat.1995.1080p", heat), qi(12, "n2", "Fargo.1996.MULTi.VFF.1080p", movie(3, "Fargo", 1996), ["French"])];
  const r = judgeBacklog(slots, [{ app: radarr, items }], { ownIds: new Map([["SAB_1", "thr_abc"]]) });
  assert.deepEqual(r.counts, { orphan: 0, language: 0, badName: 0, missing: 0, duplicate: 0, haveFile: 0 });
});

test("Backlog remove: small batches; a batch that fails stops the run and only confirmed jobs count", async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "thr-bl2-")));
  const m = movie(1, "Heat", 1995, { movieFileId: 9 });
  const jobs = Array.from({ length: 60 }, (_, i) => ({ nzo: `n${i}`, name: `Heat.1995.${i}`, bytes: 1, app: "radarr", queueIds: [i] }));
  store.kvSet("backlogScan", JSON.stringify({ at: Date.now(), total: 60, counts: { orphan: 0, language: 0, badName: 0, missing: 0, duplicate: 0, haveFile: 60 }, bytes: {}, jobs: { orphan: [], language: [], badName: [], missing: [], duplicate: [], haveFile: jobs } }));
  let n = 0;
  const fetchFn = async (url, opts) => {
    n++;
    if (n === 2) return { ok: false, status: 500, json: async () => null };
    assert.equal(JSON.parse(opts.body).ids.length, 25);
    return { ok: true, status: 200, json: async () => null };
  };
  const bl = new Backlog({ cfg: {}, store, upstream: null, apps: () => [radarr], fetchFn });
  await assert.rejects(bl.remove("haveFile"), /500/);
  const s = bl.summary();
  assert.equal(s.removed.haveFile, 25);
  assert.equal(s.counts.haveFile, 35);
  assert.match(store.recentEvents(1)[0].msg, /Removed 25 of 60 haveFile jobs.*stopped/);
  void m;
  store.close();
});

test("judgeBacklog: a started job that lost 10% or more to missing articles is its own kind", () => {
  const heat = movie(1, "Heat", 1995);
  const fargo = movie(3, "Fargo", 1996);
  const slots = [{ ...slot("n1", "Heat.1995.1080p", "30", "4000"), mbmissing: "600.00" }, { ...slot("n2", "Fargo.1996.1080p", "10", "4000"), mbmissing: "3.50" }];
  const items = [qi(11, "n1", "Heat.1995.1080p", heat), qi(12, "n2", "Fargo.1996.1080p", fargo)];
  const r = judgeBacklog(slots, [{ app: radarr, items }]);
  assert.equal(r.counts.missing, 1);
  assert.equal(r.jobs.missing[0].nzo, "n1");
  assert.match(r.jobs.missing[0].reason, /600 of 4000 MB missing/);
});

test("BACKLOG_AUTO=safe: in the 04:00 hour, once: scan, then remove the safe kinds only", async (t) => {
  const sab = await startFakeSab();
  const store = new Store(mkdtempSync(join(tmpdir(), "thr-bl3-")));
  t.after(async () => { store.close(); await sab.close(); });
  const heat = movie(1, "Heat", 1995);
  const owned = movie(2, "Alien", 1979, { movieFileId: 55 });
  sab.state.queue.push(
    { ...slot("n1", "Heat.1995.1080p"), status: "Downloading", mbleft: "1000" },
    { ...slot("n2", "Heat.1995.720p", "40"), status: "Downloading", mbleft: "600" },
    { ...slot("n3", "Alien.1979.2160p"), status: "Downloading", mbleft: "1000" },
    { ...slot("n4", "Fargo.1996.GERMAN.1080p"), status: "Downloading", mbleft: "1000" },
  );
  const items = [qi(11, "n1", "Heat.1995.1080p", heat), qi(12, "n2", "Heat.1995.720p", heat), qi(13, "n3", "Alien.1979.2160p", owned), qi(14, "n4", "Fargo.1996.GERMAN.1080p", movie(3, "Fargo", 1996), ["German"])];
  const deleted = [];
  const fetchFn = async (url, opts = {}) => {
    if (opts.method === "DELETE") deleted.push(...JSON.parse(opts.body).ids);
    return { ok: true, status: 200, json: async () => (opts.method === "DELETE" ? null : { totalRecords: items.length, records: items }) };
  };
  const cfg = { languageCheck: true, backlogAuto: "safe" };
  const bl = new Backlog({ cfg, store, upstream: new Upstream({ url: sab.url, apiKey: sab.apiKey }), apps: () => [radarr], fetchFn });
  assert.equal(await bl.autoClean(new Date(2026, 11, 5, 3, 50)), null, "not its hour");
  const done = await bl.autoClean(new Date(2026, 11, 5, 4, 10));
  assert.deepEqual(done, { language: 1, duplicate: 1 });
  assert.deepEqual(deleted.sort(), [11, 14], "the language job and the duplicate; the job with a file stays");
  assert.equal(await bl.autoClean(new Date(2026, 11, 5, 4, 40)), null, "once a night");
  cfg.backlogAuto = "off";
  assert.equal(await bl.autoClean(new Date(2026, 11, 6, 4, 10)), null);
});
