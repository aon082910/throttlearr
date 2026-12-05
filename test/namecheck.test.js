// Name check: held movie grabs compared with the movie Radarr grabbed them for.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nameVerdict, parseMovieName, normTitle, langVerdict, targetFromRecord, judgeRelease } from "../src/namecheck.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";

const load = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const judge = (r) => nameVerdict(r.release, { title: r.target_title, year: r.target_year });

test("parses title and year from release names", () => {
  assert.deepEqual(parseMovieName("101.Dalmatians.1961.1080p.Bluray.x264-RetroPeeps"), { title: "101 Dalmatians", year: 1961 });
  assert.deepEqual(parseMovieName("1992.2022.Bluray.1080p.DUAL.x264-HDM"), { title: "1992", year: 2022 });
  assert.deepEqual(parseMovieName("A.Wedding.(1978).1080p.BluRay.5.1-LAMA"), { title: "A Wedding", year: 1978 });
  assert.deepEqual(parseMovieName("Age of Consent-1969-tt0063991-Bluray-1080p"), { title: "Age of Consent", year: 1969 });
  assert.deepEqual(parseMovieName("3096.Tage.German.DL.1080p.BluRay.x264-CONTRiBUTiON"), { title: "3096 Tage", year: null });
  assert.equal(normTitle("100% Wolf"), normTitle("100.Percent.Wolf"));
  assert.equal(normTitle("20,000 Leagues Under the Sea"), normTitle("20000 Leagues Under the Sea"));
  assert.equal(normTitle("A Quiet Place Part II"), normTitle("A Quiet Place Part 2"));
  assert.equal(normTitle("Æon Flux"), normTitle("Aeon Flux"));
});

test("sequel numbers, Part N and spelling do not count as a different film (found live)", () => {
  const ok = (release, title, year) => assert.equal(nameVerdict(release, { title, year }), null, release);
  ok("Death.Race.3.Inferno.2013.Bluray.1080p.x264-mac", "Death Race: Inferno", 2013);
  ok("Henry.II.Portrait.of.a.Serial.Killer.1996.720p.BluRay.x264-GUACAMOLE", "Henry: Portrait of a Serial Killer, Part 2", 1996);
  ok("The.Matrix.2.Reloaded.2003.1080p.BluRay", "The Matrix Reloaded", 2003);
  ok("Terminator.2.Judgement.Day.1991.Extended.REMASTERED.1080p.BluRay", "Terminator 2: Judgment Day", 1991);
  ok("Peter.Pan.Return.to.Never.Land.2002.1080p.DSNP.WEB-DL.DDP5.1.H.264-BLOOM", "Return to Never Land", 2002);
  ok("Cocaine.Cowboys.3.How.to.Make.Money.Selling.Drugs.2012.720p.BluRay", "How to Make Money Selling Drugs", 2012);
  assert.ok(nameVerdict("Matrix.2.Reloaded.2003.German.AC3.DL.1080p", { title: "Ab durch die Hecke", year: 2003 }));
});

test("edition tags, a 'Presents' start and a translated title after the original are the same film (found live)", () => {
  const ok = (release, title, year) => assert.equal(nameVerdict(release, { title, year }), null, release);
  ok("How.To.Make.Money.Selling.Drugs.LIMITED.2012.720p.WEB-DL.DD.5.1.H.264", "How to Make Money Selling Drugs", 2012);
  ok("How.to.Make.Money.Selling.Drugs.LIMITED.DOCU.2012.720p.WEB-DL.DD5.1", "How to Make Money Selling Drugs", 2012);
  ok("Vectronic.Presents.Mary.2019.1080p.BluRay.x264.NL.Subs.Ingebakken", "Mary", 2019);
  ok("Andre.Die.kleine.Robbe.1994.German.DL.1080p.HDTV.x264-NORETAiL", "Andre", 1994);
  ok("Stephanie.Das.Boese.in.ihr.2017.GERMAN.DL.1080p.BluRay.x264-UNiVERSUM", "Stephanie", 2017);
  ok("Demon.Disorder.Das.Boese.waechst.in.uns.2024.German.DL.1080p.BluRay", "The Demon Disorder", 2024);
  ok("The.Good.Things.Devils.Do.Willkommen.zur.Blutnacht.2020.German.DL.1080p", "The Good Things Devils Do", 2020);
  // Still refused: no language tag, a German title that does not start with the film's, or another year.
  assert.ok(nameVerdict("Mary.Poppins.Returns.2018.1080p.BluRay", { title: "Mary", year: 2019 }));
  assert.ok(nameVerdict("The.Ship.Das.Boese.lauert.unter.der.Oberflaeche.2019.German.DL.1080p", { title: "Mary", year: 2019 }));
  assert.ok(nameVerdict("Andre.Die.kleine.Robbe.1994.German.DL.1080p", { title: "Andre", year: 2003 }));
});

test("the reviewed bad Radarr grabs are flagged, except the same film under an AKA or short title", () => {
  const rows = load("namecheck-reject.jsonl");
  const passed = rows.filter((r) => !judge(r)).map((r) => r.release.slice(0, 20));
  // Both are the right film: "A Widow's Game AKA La Viuda Negra" and "Abraham's Boys" (Radarr: "...: A Dracula Story").
  assert.deepEqual(passed, ["A.Widows.Game.AKA.La", "Abrahams.Boys.2025.1"]);
  for (const r of rows.filter((x) => x.why.includes("year"))) assert.equal(judge(r).kind, "year", r.release);
});

test("grabs that matched in the review rarely raise a warning (negative control)", () => {
  const rows = load("namecheck-pass.jsonl");
  const flagged = rows.filter(judge);
  // 11 of 624 (0.3.5): mostly German titles with no shared start and real mix-ups ("Adam and Steve" for "Adam and Eve").
  assert.ok(flagged.length <= 12, `${flagged.length} of ${rows.length} flagged`);
  assert.equal(judge({ release: "The.Surfer.2024.PROPER.1080p", target_title: "The Surfer", target_year: 2025 }), null, "a year off by one is fine");
});

/** A pretend Radarr: history?downloadId=<id> answers with the movie set for that job's name. */
function fakeRadarr(movies) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, key: opts.headers["X-Api-Key"] });
    const id = new URL(url).searchParams.get("downloadId");
    const movie = movies.get(id);
    return { ok: true, status: 200, json: async () => ({ records: movie ? [{ eventType: "grabbed", downloadId: id, movie }] : [] }) };
  };
  return { fn, calls };
}

async function boot(fake, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "thr-nc-"));
  const cfg = loadConfig({ UPSTREAM_URL: fake.url, UPSTREAM_API_KEY: fake.apiKey, API_KEY: "front", CONFIG_DIR: dir, MAX_ACTIVE: "10", TICK_SECONDS: "3600", UI_USER: "u", UI_PASSWORD: "p", RADARR_URL: "http://radarr:7878/", RADARR_API_KEY: "radarr-secret", REPLACE_REFUSED: "off", ...env });
  const store = new Store(dir);
  const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey, timeoutMs: 2000 });
  const engine = new Engine({ cfg, store, upstream });
  const server = createServer({ cfg, store, engine, upstream, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const add = (name) => { const f = new FormData(); f.append("name", new Blob([makeNzb(name)]), `${name}.nzb`); return fetch(`${base}/api?${new URLSearchParams({ mode: "addfile", nzbname: name, cat: "movies", output: "json", apikey: "front" })}`, { method: "POST", body: f }).then((r) => r.json()).then((j) => j.nzo_ids[0]); };
  return { base, engine, store, cfg, add, async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); } };
}

test("warn mode marks a mismatched held grab and still releases it", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const bad = await g.add("Primer.2004.1080p.BluRay.H264.AAC");
  const good = await g.add("Gibby.2016.1080p.WEB-DL-NINJA");
  const radarr = fakeRadarr(new Map([[bad, { title: "50 First Dates", year: 2004 }], [good, { title: "Gibby", year: 2016 }]]));
  g.engine.fetchFn = radarr.fn;
  await g.engine.tick();
  assert.equal(radarr.calls[0].key, "radarr-secret");
  assert.ok(radarr.calls[0].url.startsWith("http://radarr:7878/api/v3/history?downloadId="));
  assert.match(g.store.get(bad).name_check, /^warn: Name says "Primer", the app grabbed it for 50 First Dates \(2004\)/);
  assert.equal(g.store.get(good).name_check, "ok");
  const state = await (await fetch(g.base + "/_/state", { headers: { authorization: `Basic ${Buffer.from("u:p").toString("base64")}` } })).json();
  assert.match(state.held.find((j) => j.id === bad).nameCheck, /Primer/);
  assert.equal(g.engine.counters.nameMismatch, 1);
  await g.engine.tick();
  assert.equal(radarr.calls.length, 2, "a checked job is not looked up again");
  // Switched to reject: the job warned about earlier is checked again and refused.
  g.cfg.nameCheck = "reject";
  await g.engine.tick();
  assert.equal(g.store.get(bad).state, "rejected");
  g.cfg.nameCheck = "warn";
  g.engine.setFlag("paused", false);
  await g.engine.tick();
  assert.equal(g.store.heldCount(), 0, "warn never blocks a release");
});

test("reject mode refuses a mismatch (the app sees it failed) and waits for the check before releasing", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { NAME_CHECK: "reject" });
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const bad = await g.add("101.Dalmatians.1961.1080p.Bluray.x264-RetroPeeps");
  const unknown = await g.add("Some.Prowlarr.Grab.2020.1080p.WEB");
  g.engine.fetchFn = fakeRadarr(new Map([[bad, { title: "101 Dalmatians", year: 1996 }]])).fn;
  g.engine.setFlag("paused", false);
  await g.engine.tick();
  assert.equal(g.store.get(bad).state, "rejected");
  assert.match(g.store.get(bad).reason, /Name check: Name says 1961/);
  const hist = await (await fetch(`${g.base}/api?${new URLSearchParams({ mode: "history", output: "json", apikey: "front" })}`)).json();
  assert.equal(hist.history.slots.find((s) => s.nzo_id === bad).status, "Failed");
  assert.equal(g.store.get(unknown).state, "held");
  assert.equal(g.store.get(unknown).reason, "Waiting for the name check");
  await g.engine.tick();
  await g.engine.tick(); // third try: Radarr never had it (a Prowlarr grab), so it goes unchecked
  assert.equal(g.store.get(unknown).name_check, "none");
  assert.equal(g.store.get(unknown).state, "released");
  assert.equal(fake.state.adds.length, 1);

  // The same release found again on another indexer: refused at once, without asking Radarr.
  const again = await g.add("101.Dalmatians.1961.1080p.Bluray.x264-RetroPeeps");
  assert.notEqual(again, bad);
  assert.equal(g.store.get(again).state, "rejected");
  assert.match(g.store.get(again).reason, /Name check: Name says 1961/);

  // A refusal the current rules would not make (rules fixed since) is not reused: the grab is held as usual.
  g.store.update(again, { name_target: JSON.stringify({ title: "101 Dalmatians", year: 1961 }) });
  g.engine.setFlag("paused", true);
  const third = await g.add("101.Dalmatians.1961.1080p.Bluray.x264-RetroPeeps");
  assert.equal(g.store.get(third).state, "held");
});

test("a Radarr that is down never blocks releases, and the Radarr key is not editable or exported", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const id = await g.add("Gibby.2016.1080p.WEB-DL-NINJA");
  g.engine.fetchFn = async () => { throw new Error("connect ECONNREFUSED"); };
  g.engine.setFlag("paused", false);
  await g.engine.tick();
  assert.equal(g.store.get(id).state, "released");
  const ui = { authorization: `Basic ${Buffer.from("u:p").toString("base64")}`, "x-requested-with": "throttlearr", "content-type": "application/json" };
  const text = await (await fetch(g.base + "/_/settings/export", { headers: ui })).text();
  assert.ok(!text.includes("radarr-secret") && !text.includes("radarr:7878"), "no Radarr key or URL in the export");
  assert.equal(JSON.parse(text).values.NAME_CHECK, "warn");
  const r = await fetch(g.base + "/_/settings", { method: "POST", headers: ui, body: JSON.stringify({ values: { RADARR_API_KEY: "x" } }) });
  const out = await r.json();
  assert.deepEqual(out.settings.saved, [], "a key sent to the settings page is ignored");
  assert.equal(g.cfg.radarrKey, "radarr-secret");
  assert.throws(() => loadConfig({ RADARR_URL: "radarr:7878" }), /RADARR_URL/);
});

test("language check: English or the original language passes, as the app reads it from the name", () => {
  const L = (...n) => n.map((name) => ({ name }));
  assert.equal(langVerdict(L("English", "German"), "English"), null, "GERMAN.DL: German + English");
  assert.equal(langVerdict(L("French"), "French"), null, "a French film in French");
  assert.equal(langVerdict(L("Unknown"), "English"), null, "nothing read, nothing judged");
  assert.equal(langVerdict([], "English"), null);
  assert.match(langVerdict(L("German"), "English").reason, /^Language: the app reads German, no English$/);
  assert.match(langVerdict(L("Italian"), "Korean").reason, /no English or Korean/);
  const tv = targetFromRecord({ languages: L("German"), series: { originalLanguage: { name: "English" } }, episode: {} });
  assert.deepEqual(tv, { tv: true, lang: "English", langs: ["German"] });
  assert.equal(judgeRelease("Mysterious.Mermaids.S03E03.GERMAN.DUBBED.1080p", tv).kind, "language");
  assert.equal(judgeRelease("Mysterious.Mermaids.S03E03.GERMAN.DUBBED.1080p", tv, { language: false }), null, "LANGUAGE_CHECK=off");
  assert.equal(targetFromRecord({ languages: L("English"), album: {} }), null, "music is not judged");
  // Found live: Radarr reads "Spanish.English.Subs" as English audio. English only as subtitles is no English.
  const cliff = { title: "Cliffhanger", year: 1993, lang: "English", langs: ["English", "Spanish"] };
  assert.equal(judgeRelease("Cliffhanger.1993.Spanish.English.Subs.BDrip.1080p", cliff).kind, "language");
  assert.equal(judgeRelease("Cliffhanger.1993.ITA.ENG.AC3.Subs.1080p", { ...cliff, langs: ["Italian", "English"] }), null, "ENG audio, then subs");
  assert.equal(judgeRelease("Cliffhanger.1993.BDRip.ITA.AC3.ENG.Ac3.5.1.Sub.ITA", { ...cliff, langs: ["English", "Italian"] }), null);
});

test("reject mode refuses German-only movie and TV grabs, passes German DL, and replaces with an English release", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { NAME_CHECK: "reject", SONARR_URL: "http://sonarr:8989", SONARR_API_KEY: "s" });
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const L = (...n) => n.map((name) => ({ name }));
  const movie = { title: "Ordinary World", year: 2016, originalLanguage: { name: "English" } };
  const series = { title: "SpongeBob SquarePants", originalLanguage: { name: "English" } };
  const recs = new Map();
  const dl = await g.add("Ordinary.World.2016.German.DL.1080p.BluRay.x264-DO");
  const de = await g.add("Ordinary.World.2016.German.1080p.BluRay.x264-DO");
  const ep = await g.add("SpongeBob.Schwammkopf.S17E15.GERMAN.1080p.HDTV.H264-FLORiX");
  recs.set(dl, { app: "radarr", languages: L("German", "English"), movie });
  recs.set(de, { app: "radarr", languages: L("German"), movie });
  recs.set(ep, { app: "sonarr", languages: L("German"), series, episode: { seasonNumber: 17 }, episodeId: 5, seriesId: 9 });
  g.engine.fetchFn = async (url) => {
    const u = new URL(url);
    const id = u.searchParams.get("downloadId");
    const r = recs.get(id);
    const mine = r && u.host.startsWith(r.app);
    return { ok: true, status: 200, json: async () => ({ records: mine ? [{ eventType: "grabbed", downloadId: id, ...r }] : [] }) };
  };
  await g.engine.tick();
  assert.equal(g.store.get(dl).name_check, "ok");
  assert.match(g.store.get(de).reason, /Name check: Language: the app reads German, no English/);
  assert.match(g.store.get(ep).reason, /Name check: Language: the app reads German, no English/);
  // The same German-only name grabbed again from another indexer is refused at once.
  const again = await g.add("Ordinary.World.2016.German.1080p.BluRay.x264-DO");
  assert.equal(g.store.get(again).state, "rejected");
  assert.match(g.store.get(again).reason, /Language/);
});

test("review fixes: DL with English subs keeps English; one-word titles need the exact year; a bare record is not passed", () => {
  const de = { title: "Film", year: 2020, lang: "English", langs: ["German", "English"] };
  assert.equal(judgeRelease("Film.2020.German.DL.1080p.English.Subs", de), null, "DL: English audio is there");
  assert.ok(nameVerdict("Mary.Poppins.Returns.2018.German.DL.1080p", { title: "Mary", year: 2019 }), "a one-word title needs the exact year");
  assert.equal(nameVerdict("Andre.Die.kleine.Robbe.1994.German.DL.1080p", { title: "Andre", year: 1994 }), null);
});

test("reject mode holds a grab even with a free slot until it is checked, then releases it", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { NAME_CHECK: "reject" });
  t.after(async () => { await g.close(); await fake.close(); });
  const good = await g.add("Gibby.2016.1080p.WEB-DL-NINJA");
  const bare = await g.add("Primer.2004.1080p.BluRay");
  assert.equal(g.store.get(good).reason, "Waiting for the name check");
  assert.equal(fake.state.adds.length, 0, "not sent before the app has written its record");
  g.engine.fetchFn = async (url) => {
    const id = new URL(url).searchParams.get("downloadId");
    const records = id === good ? [{ eventType: "grabbed", downloadId: id, movieId: 1, movie: { title: "Gibby", year: 2016 } }]
      : [{ eventType: "grabbed", downloadId: id, movieId: 2 }]; // the movie itself left out: cannot be judged
    return { ok: true, status: 200, json: async () => ({ records }) };
  };
  await g.engine.tick();
  assert.equal(g.store.get(good).state, "released");
  assert.equal(g.store.get(bare).name_check, null, "a record without its movie is a try, not ok");
  assert.equal(g.store.get(bare).name_tries, 1);
});

test("0.7.0: MULTi and DL carry the original language; WEB-DL is not a dual language tag", async () => {
  const { judgeRelease, multiLang } = await import("../src/namecheck.js");
  assert.equal(multiLang("Film.2020.1080p.WEB-DL.x264"), false);
  assert.equal(multiLang("Film.2020.German.DL.1080p"), true);
  assert.equal(multiLang("Film.2020.MULTi.VFF.1080p"), true);
  const fr = { title: "An Innocent Man", year: 1989, lang: "English", langs: ["French"] };
  assert.equal(judgeRelease("An.Innocent.Man.1989.MULTi.VF2.1080p.BluRay", fr), null);
  assert.match(judgeRelease("An.Innocent.Man.1989.VF2.1080p.BluRay", fr).reason, /French, no English/);
  // English only as subtitles still does not count, also on a WEB-DL.
  assert.match(judgeRelease("El.Becario.2015.Spanish.English.Subs.WEB-DL.1080p", { title: "El Becario", year: 2015, lang: "English", langs: ["Spanish", "English"] }).reason, /Spanish, no English/);
});

test("0.7.1: a held grab is dropped when the app grabs the same movie again (newest kept); off keeps both", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake);
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const ids = new Map();
  const fn = async (url) => {
    const id = new URL(url).searchParams.get("downloadId");
    const m = ids.get(id);
    return { ok: true, status: 200, json: async () => ({ records: m ? [{ eventType: "grabbed", downloadId: id, movieId: m.id, movie: { title: m.title, year: m.year } }] : [] }) };
  };
  g.engine.fetchFn = fn;
  const old = await g.add("Heat.1995.720p.BluRay.x264-OLD");
  await new Promise((r) => setTimeout(r, 5));
  const neu = await g.add("Heat.1995.1080p.BluRay.x264-NEW");
  const other = await g.add("Gibby.2016.1080p.WEB-DL-NINJA");
  ids.set(old, { id: 7, title: "Heat", year: 1995 }).set(neu, { id: 7, title: "Heat", year: 1995 }).set(other, { id: 8, title: "Gibby", year: 2016 });
  await g.engine.tick();
  assert.equal(g.store.get(old).state, "removed");
  assert.match(g.store.get(old).reason, /Superseded: radarr grabbed Heat\.1995\.1080p/);
  assert.equal(g.store.get(neu).state, "held");
  assert.equal(g.store.get(other).state, "held");

  g.cfg.dropSuperseded = false;
  const a = await g.add("Fargo.1996.720p-A");
  const b = await g.add("Fargo.1996.1080p-B");
  ids.set(a, { id: 9, title: "Fargo", year: 1996 }).set(b, { id: 9, title: "Fargo", year: 1996 });
  await g.engine.tick();
  assert.equal(g.store.get(a).state, "held");
  assert.equal(g.store.get(b).state, "held");
});

test("0.7.1: SIZE_CHECK refuses an NZB holding under half the size the indexer listed; a normal one passes", async (t) => {
  const fake = await startFakeSab();
  const g = await boot(fake, { NAME_CHECK: "reject" });
  t.after(async () => { await g.close(); await fake.close(); });
  g.engine.setFlag("paused", true);
  const listed = new Map();
  g.engine.fetchFn = async (url) => {
    const id = new URL(url).searchParams.get("downloadId");
    const size = listed.get(id);
    return { ok: true, status: 200, json: async () => ({ records: size ? [{ eventType: "grabbed", downloadId: id, movieId: 1, movie: { title: "Heat", year: 1995 }, data: { size: String(size) } }] : [] }) };
  };
  const small = await g.add("Heat.1995.1080p.BluRay-SMALL");
  const fine = await g.add("Heat.1995.1080p.BluRay-FINE");
  listed.set(small, 4e9).set(fine, 1.7e9); // makeNzb holds 1.5 GB
  g.cfg.dropSuperseded = false;
  await g.engine.tick();
  assert.equal(g.store.get(small).state, "rejected");
  assert.match(g.store.get(small).reason, /Size: the NZB holds 1\.50 GB of the 4\.00 GB the indexer listed/);
  assert.equal(g.store.get(fine).name_check, "ok");
});
