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
      const g = grabs.get(u.searchParams.get("downloadId"));
      return json({ records: g && g.app === app ? g.records : [] });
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
    UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "10", TICK_SECONDS: "3600", UI_USER: "u", UI_PASSWORD: "p",
    RADARR_URL: "http://radarr:7878", RADARR_API_KEY: "rk", SONARR_URL: "http://sonarr:8989", SONARR_API_KEY: "sk", NAME_CHECK: "reject", ...env,
  });
  const store = new Store(dir);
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
  assert.equal(fake.state.adds.length, 1, "a refused job does not hold back new grabs");
  assert.ok(other);
  g.apps.grabs.set(bad, { app: "sonarr", records: [{ eventType: "grabbed", episodeId: 5, seriesId: 9, episode: { seasonNumber: 1 } }] });
  await g.engine.replaceRefused();
  assert.deepEqual(g.apps.searches, ["sonarr?episodeId=5"]);
  assert.equal(g.store.get(bad).state, "rejected");
  assert.match(g.store.get(bad).reason, /no replacement: sonarr found no other release that passes/);
});

test("replacements stop after 3 a day for the same target, and REPLACE_REFUSED=off refuses at once", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.apps.releases.set("radarr?movieId=7", [rel("Film.2001.1080p.BluRay-NEW")]);
  for (let i = 0; i < 4; i++) {
    const id = await g.add(`Film.2001.1080p.BluRay-BAD${i}`, "movies", makeNzb(`Bad${i}`, { extra: [["setup.exe", 1000]] }));
    g.apps.grabs.set(id, { app: "radarr", records: [{ eventType: "grabbed", movieId: 7, movie: { title: "Film", year: 2001 } }] });
    await g.engine.replaceRefused();
  }
  assert.equal(g.apps.posts.length, 3, "three replacements, then the cap");
  const last = g.store.inState("rejected").at(-1);
  assert.match(last.reason, /no replacement/);

  g.cfg.replaceRefused = false;
  const now = await g.add("Film.2001.1080p.BluRay-BAD9", "movies", makeNzb("Bad9", { extra: [["setup.exe", 1000]] }));
  assert.equal(g.store.get(now).state, "rejected");
});

test("what to search for: movie, album, episode, or the season for a season pack", () => {
  assert.equal(searchFor([{ movieId: 3 }]).query, "movieId=3");
  assert.equal(searchFor([{ albumId: 4 }]).query, "albumId=4");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 } }]).query, "episodeId=5");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 } }, { episodeId: 6, seriesId: 9, episode: { seasonNumber: 2 } }]).query, "seriesId=9&seasonNumber=2");
  assert.equal(searchFor([{ episodeId: 5, seriesId: 9, episode: { seasonNumber: 2 }, data: { releaseType: "SeasonPack" } }]).key, "season:9:2");
  assert.equal(pickRelease([rel("A", { rejected: true, rejections: ["Release in queue already meets cutoff", "Not enough seeders"] })]), null);
});
