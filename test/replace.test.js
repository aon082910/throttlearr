// Replacing refused grabs: Throttlearr asks the app that grabbed a refused release for its search results, grabs the
// first acceptable one through the app, then reports the refused one failed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { searchFor, pickRelease } from "../src/apps.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";
import { uiHeaders } from "./signin-helper.js";

/** Pretend *arr apps. grabs: downloadId -> {app, records}; releases: query -> list; posts records POST /release. */
function fakeApps() {
  const grabs = new Map();
  const releases = new Map();
  const posts = [];
  const searches = [];
  const fn = async (url, opts = {}) => {
    const u = new URL(url);
    const app = u.hostname;
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname.endsWith("/history")) {
      const id = u.searchParams.get("downloadId");
      const g = grabs.get(id);
      return json({ records: g && g.app === app ? g.records.map((r) => ({ downloadId: id, ...r })) : [] });
    }
    if (u.pathname.endsWith("/release") && opts.method === "POST") {
      posts.push({ app, ...JSON.parse(opts.body) });
      return json({});
    }
    if (u.pathname.endsWith("/release")) {
      searches.push(`${app}?${u.search.slice(1)}`);
      return json(releases.get(`${app}?${u.search.slice(1)}`) ?? []);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fn, grabs, releases, posts, searches };
}

async function boot(fake, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "thr-rp-"));
  const cfg = loadConfig({
    UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "10", TICK_SECONDS: "3600", UI_USER: "u",
    RADARR_URL: "http://radarr:7878", RADARR_API_KEY: "rk", SONARR_URL: "http://sonarr:8989", SONARR_API_KEY: "sk", NAME_CHECK: "reject", ...env,
  });
  const store = new Store(dir);
  store.kvSet("uiPassword", "p"); // a password 0.15 generated, imported as the account's at the first start
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const apps = fakeApps();
  const engine = new Engine({ cfg, store, upstream, fetchFn: apps.fn });
  const server = createServer({ cfg, store, engine, upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const add = (name, cat = "movies", nzb = makeNzb(name)) => { const f = new FormData(); f.append("name", new Blob([nzb]), `${name}.nzb`); return fetch(`${base}/api?${new URLSearchParams({ mode: "addfile", nzbname: name, cat, output: "json", apikey: "front" })}`, { method: "POST", body: f }).then((r) => r.json()).then((j) => j.nzo_ids[0]); };
  const history = async () => (await (await fetch(`${base}/api?${new URLSearchParams({ mode: "history", output: "json", apikey: "front" })}`)).json()).history.slots;
  return { base, engine, store, cfg, apps, add, history, async close() { engine.stop(); await engine.replacing; await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); } };
}

const rel = (title, extra = {}) => ({ title, guid: `guid-${title}`, indexerId: 7, protocol: "usenet", rejected: false, downloadAllowed: true, ...extra });

test("a refused movie grab is replaced through Radarr by the first release that passes, then reported failed", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const bad = await g.add("Ab.durch.die.Hecke.2006.German.DL.1080p.BluRay.x264-RWP");
  g.apps.grabs.set(bad, { app: "radarr", records: [{ eventType: "grabbed", movieId: 42, movie: { title: "Over the Hedge", year: 2006 } }] });
  g.apps.releases.set("radarr?movieId=42", [
    rel("Ab.durch.die.Hecke.2006.German.DL.1080p.BluRay.x264-RWP"), // the refused one itself
    rel("Ab.durch.die.Hecke.2006.German.DL.720p.BluRay.x264-OTHER"), // the app accepts it, the name check does not
    rel("Over.the.Hedge.2006.2160p.UHD.BluRay", { rejected: true, rejections: ["7.6 GB is larger than maximum allowed 7.1 GB"] }),
    rel("Over.the.Hedge.2006.1080p.BluRay.x264-TORRENT", { protocol: "torrent" }),
    rel("Over.the.Hedge.2006.1080p.BluRay.x264-GOOD", { rejected: true, rejections: ["Release in queue already meets cutoff: Bluray-1080p"] }),
    rel("Over.the.Hedge.2006.720p.BluRay.x264-LATER"),
  ]);
  g.engine.setFlag("paused", false);
  await g.engine.tick(); // name check refuses it; the replacement starts in the background
  await g.engine.replaceRefused();
  assert.deepEqual(g.apps.posts, [{ app: "radarr", guid: "guid-Over.the.Hedge.2006.1080p.BluRay.x264-GOOD", indexerId: 7 }]);
  const j = g.store.get(bad);
  assert.equal(j.state, "rejected");
  assert.equal(j.replace, "replaced");
  assert.match(j.reason, /^Name check: .*\(radarr grabbed Over\.the\.Hedge\.2006\.1080p\.BluRay\.x264-GOOD instead\)$/);
  assert.equal((await g.history()).find((s) => s.nzo_id === bad).status, "Failed", "Radarr then blocklists the refused one");
  assert.equal(fake.state.adds.length, 0, "the refused one was never sent");
  assert.equal(g.engine.counters.replaced, 1);
});

test("a refused grab waits (not sent, not failed) until its app knows it; Sonarr is asked for that episode", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const bad = await g.add("Show.S01E02.1080p.WEB", "tv", makeNzb("Show.S01E02", { extra: [["setup.exe", 1000]] }));
  assert.equal(g.store.get(bad).state, "held");
  assert.match(g.store.get(bad).reason, /Looking for another release/);
  assert.ok(!(await g.history()).some((s) => s.nzo_id === bad), "not failed yet");
  await g.engine.replaceRefused(); // Sonarr has not written its history yet
  assert.equal(g.store.get(bad).replace_tries, 1);
  const other = await g.add("Other.Movie.2020.1080p.WEB");
  // A refused job does not hold back new grabs: this one waits only for its own name check.
  assert.equal(g.store.get(other).reason, "Waiting for the name check");
  assert.ok(other);
  g.apps.grabs.set(bad, { app: "sonarr", records: [{ eventType: "grabbed", episodeId: 5, seriesId: 9, episode: { seasonNumber: 1 } }] });
  await g.engine.replaceRefused();
  assert.deepEqual(g.apps.searches, ["sonarr?episodeId=5"]);
  assert.equal(g.store.get(bad).state, "rejected");
  assert.match(g.store.get(bad).reason, /no replacement: sonarr found no other release that passes/);
});

test("one replacement at a time per target, a new one only if it was refused too, at most 3 a day", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const exe = (n) => makeNzb(n, { extra: [["setup.exe", 1000]] });
  const film = { app: "radarr", records: [{ eventType: "grabbed", movieId: 7, movie: { title: "Film", year: 2001 } }] };
  const refuse = async (name) => { const id = await g.add(name, "movies", exe(name)); g.apps.grabs.set(id, film); await g.engine.replaceRefused(); return g.store.get(id); };
  g.apps.releases.set("radarr?movieId=7", ["A", "B", "C", "D"].map((x) => rel(`Film.2001.1080p.BluRay-${x}`)));

  await refuse("Film.2001.1080p.BluRay-BAD0");
  assert.deepEqual(g.apps.posts.map((p) => p.guid), ["guid-Film.2001.1080p.BluRay-A"]);
  const second = await refuse("Film.2001.1080p.BluRay-BAD1"); // another bad copy while A is on its way
  assert.match(second.reason, /no new search: Film\.2001\.1080p\.BluRay-A is already on its way/);
  assert.equal(g.apps.searches.length, 1);

  await refuse("Film.2001.1080p.BluRay-A"); // the replacement itself is refused: the next one is grabbed
  await refuse("Film.2001.1080p.BluRay-B");
  assert.deepEqual(g.apps.posts.map((p) => p.guid.slice(-1)), ["A", "B", "C"]);
  const capped = await refuse("Film.2001.1080p.BluRay-C");
  assert.match(capped.reason, /already replaced 3 times today/);
  assert.equal(g.apps.posts.length, 3);

  g.cfg.replaceRefused = false;
  const off = await g.add("Film.2001.1080p.BluRay-BAD9", "movies", exe("Bad9"));
  assert.equal(g.store.get(off).state, "rejected");
});

test("a target whose search found nothing is not searched again for a few hours", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  const film = { app: "radarr", records: [{ eventType: "grabbed", movieId: 8, movie: { title: "Rare", year: 1990 } }] };
  for (const n of ["Rare.1990.German.DL.1080p-X", "Rare.1990.German.DL.720p-Y"]) {
    const id = await g.add(n, "movies", makeNzb(n, { extra: [["setup.exe", 1000]] }));
    g.apps.grabs.set(id, film);
    await g.engine.replaceRefused();
  }
  assert.equal(g.apps.searches.length, 1);
  assert.match(g.store.inState("rejected").at(-1).reason, /nothing passed a few hours ago/);
});

test("app keys are never in the settings export or the state", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { LIDARR_URL: "http://lidarr:8686", LIDARR_API_KEY: "lidarr-secret", WHISPARR_URL: "http://whisparr:6969", WHISPARR_API_KEY: "whisparr-secret" });
  t.after(async () => { await g.close(); await fake.close(); });
  const ui = await uiHeaders(g.base);
  const text = (await (await fetch(g.base + "/_/settings/export", { headers: ui })).text()) + (await (await fetch(g.base + "/_/state", { headers: ui })).text());
  for (const k of ["rk", "sk", "lidarr-secret", "whisparr-secret"]) assert.ok(!text.includes(`"${k}"`) && !text.includes(k + '"'), k);
});

test("what to search for: movie, album, episode, or the season for a season pack", () => {
  assert.equal(searchFor([{ movieId: 3 }]).query, "movieId=3");
  assert.equal(searchFor([{ albumId: 4 }]).query, "albumId=4");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 } }]).query, "episodeId=5");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 } }, { episodeId: 6, seriesId: 9, episode: { seasonNumber: 2 } }]).query, "seriesId=9&seasonNumber=2");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 }, data: { releaseType: "SeasonPack" } }]).key, "season:9:2");
  const multi = [5, 6].map((e) => ({ episodeId: e, seriesId: 9, episode: { seasonNumber: 2 }, data: { releaseType: "MultiEpisode" } }));
  assert.equal(searchFor(multi).query, "episodeId=5", "a 2-episode release is not replaced by a whole season");
  assert.equal(pickRelease([rel("A", { rejected: true, rejections: ["Release in queue already meets cutoff", "Not enough seeders"] })]), null);
  assert.equal(pickRelease([rel("Second", { releaseWeight: 5 }), rel("First", { releaseWeight: 2 })]).title, "First", "in the app's order of preference");
});

test("a German-only grab is replaced by a release the app reads as English (language check)", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const L = (...n) => n.map((name) => ({ name }));
  const movie = { title: "Maximum Risk", year: 1996, originalLanguage: { name: "English" } };
  const bad = await g.add("Maximum.Risk.1996.BDRip.1080p.H264.ITA.AC3");
  g.apps.grabs.set(bad, { app: "radarr", records: [{ eventType: "grabbed", movieId: 9, languages: L("Italian"), movie }] });
  g.apps.releases.set("radarr?movieId=9", [
    rel("Maximum.Risk.1996.German.1080p.BluRay.x264-DE", { languages: L("German") }),
    rel("Maximum.Risk.1996.German.DL.1080p.BluRay.x264-DL", { languages: L("German", "English") }),
    rel("Maximum.Risk.1996.1080p.BluRay.x264-EN", { languages: L("English") }),
  ]);
  g.engine.setFlag("paused", false);
  await g.engine.tick();
  await g.engine.replaceRefused();
  assert.match(g.store.get(bad).reason, /^Name check: Language: the app reads Italian, no English/);
  assert.deepEqual(g.apps.posts.map((p) => p.guid), ["guid-Maximum.Risk.1996.German.DL.1080p.BluRay.x264-DL"], "German-only skipped; German + English taken");
});
