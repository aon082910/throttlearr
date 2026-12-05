import test from "node:test";
import assert from "node:assert/strict";
import { inWindow, admit, selectReleases } from "../src/rules.js";
import { parseSchedule } from "../src/config.js";

const at = (iso) => new Date(iso); // local time, no Z
const limits = (o = {}) => ({ maxActive: null, maxActiveBytes: null, addsPerHour: null, minFreeBytes: null, windows: [], ...o });
const state = (o = {}) => ({ active: 0, bytesLeft: 0, addsLastHour: 0, freeBytes: null, ...o });

test("schedule parser reads days and times", () => {
  assert.deepEqual(parseSchedule("mon-fri 21:00-07:00"), [{ days: [1, 2, 3, 4, 5], from: "21:00", to: "07:00" }]);
  assert.deepEqual(parseSchedule("sat,sun 0:00-0:00")[0], { days: [0, 6], from: "00:00", to: "00:00" });
  assert.equal(parseSchedule("").length, 0);
  assert.throws(() => parseSchedule("noon-night"));
});

test("a window that crosses midnight belongs to the day it starts on", () => {
  const w = { days: [5], from: "21:00", to: "07:00" }; // Friday night
  assert.equal(inWindow(w, at("2026-11-13T22:00:00")), true); // Fri 22:00
  assert.equal(inWindow(w, at("2026-11-14T03:00:00")), true); // Sat 03:00, still Friday's window
  assert.equal(inWindow(w, at("2026-11-14T08:00:00")), false); // Sat 08:00
  assert.equal(inWindow(w, at("2026-11-13T12:00:00")), false); // Fri noon
  assert.equal(inWindow(w, at("2026-11-15T03:00:00")), false); // Sun 03:00 is Saturday's window, not listed
});

test("from == to means the whole day", () => {
  assert.equal(inWindow({ days: [1], from: "00:00", to: "00:00" }, at("2026-11-16T15:00:00")), true); // a Monday
  assert.equal(inWindow({ days: [2], from: "00:00", to: "00:00" }, at("2026-11-16T15:00:00")), false);
});

test("job count limit", () => {
  const l = limits({ maxActive: 3 });
  assert.equal(admit({ limits: l, state: state({ active: 2 }), size: 1, now: new Date() }).ok, true);
  const v = admit({ limits: l, state: state({ active: 3 }), size: 1, now: new Date() });
  assert.equal(v.ok, false);
  assert.equal(v.kind, "count");
});

test("byte limit lets an idle client take one big job, but not two", () => {
  const l = limits({ maxActiveBytes: 10e9 });
  assert.equal(admit({ limits: l, state: state({ active: 0 }), size: 50e9, now: new Date() }).ok, true);
  assert.equal(admit({ limits: l, state: state({ active: 1, bytesLeft: 8e9 }), size: 5e9, now: new Date() }).kind, "bytes");
});

test("adds per hour and disk floor", () => {
  assert.equal(admit({ limits: limits({ addsPerHour: 5 }), state: state({ addsLastHour: 5 }), size: 1, now: new Date() }).kind, "adds");
  const l = limits({ minFreeBytes: 100e9 });
  assert.equal(admit({ limits: l, state: state({ active: 1, freeBytes: 120e9, bytesLeft: 10e9 }), size: 15e9, now: new Date() }).kind, "disk");
  assert.equal(admit({ limits: l, state: state({ active: 0, freeBytes: 50e9 }), size: 15e9, now: new Date() }).ok, true); // idle rule
  assert.equal(admit({ limits: l, state: state({ active: 1, freeBytes: null }), size: 15e9, now: new Date() }).ok, true); // unknown never blocks
});

test("selectReleases fills free slots in order: boost, priority, oldest", () => {
  const held = [
    { id: "old", size: 1, boost: 0, priority: 0, heldAt: 1 },
    { id: "new", size: 1, boost: 0, priority: 0, heldAt: 9 },
    { id: "high", size: 1, boost: 0, priority: 1, heldAt: 5 },
    { id: "boosted", size: 1, boost: 1, priority: 0, heldAt: 8 },
  ];
  const { selected, waiting } = selectReleases(held, { limits: limits({ maxActive: 3 }), state: state({ active: 1 }), now: new Date() });
  assert.deepEqual(selected.map((j) => j.id), ["boosted", "high"]);
  assert.deepEqual([...waiting.keys()].sort(), ["new", "old"]);
});

test("a full category holds only its own jobs; the others still go", () => {
  const l = limits({ maxActive: 10, categoryLimits: { tv: 1 } });
  const held = [
    { id: "a", cat: "tv", size: 1, boost: 0, priority: 0, heldAt: 1 },
    { id: "b", cat: "TV", size: 1, boost: 0, priority: 0, heldAt: 2 },
    { id: "c", cat: "movies", size: 1, boost: 0, priority: 0, heldAt: 3 },
  ];
  const { selected, waiting } = selectReleases(held, { limits: l, state: state({ byCat: { tv: 0 } }), now: at("2026-11-13T12:00:00") });
  assert.deepEqual(selected.map((j) => j.id), ["a", "c"]);
  assert.match(waiting.get("b"), /Category tv has 1 of 1 jobs/);
  assert.equal(admit({ limits: l, state: state({ byCat: { tv: 1 } }), size: 1, now: at("2026-11-13T12:00:00"), cat: "movies" }).ok, true);
});

test("category limits are read from text", async () => {
  const { parseCategoryLimits } = await import("../src/config.js");
  assert.deepEqual(parseCategoryLimits("TV=10, movies = 5; music=0"), { tv: 10, movies: 5 });
  assert.deepEqual(parseCategoryLimits(""), {});
  assert.throws(() => parseCategoryLimits("tv"));
  assert.throws(() => parseCategoryLimits("*=3"));
});

test("a client far over the limit with COUNT_MODE=all says why (found live: 11,747 jobs held everything)", () => {
  const limits = { countMode: "all", maxActive: 20, maxActiveBytes: null, addsPerHour: null, minFreeBytes: null, windows: [] };
  const st = (active) => ({ active, bytesLeft: 0, addsLastHour: 0, freeBytes: null });
  assert.match(admit({ limits, state: st(11747), size: 1, now: new Date() }).reason, /^Download client has 11747 of 20 jobs \(most are not from Throttlearr: COUNT_MODE=own/);
  assert.equal(admit({ limits, state: st(20), size: 1, now: new Date() }).reason, "Download client has 20 of 20 jobs");
  assert.equal(admit({ limits: { ...limits, countMode: "own" }, state: st(500), size: 1, now: new Date() }).reason, "Download client has 500 of 20 jobs");
});

test("fair share: same priority, the categories take turns, each oldest first", async () => {
  const { orderHeld } = await import("../src/rules.js");
  const j = (id, cat, heldAt, extra = {}) => ({ id, cat, heldAt, boost: 0, priority: -1, ...extra });
  const held = [j("tv1", "tv", 1), j("tv2", "tv", 2), j("tv3", "tv", 3), j("mv1", "movies", 4), j("mv2", "movies", 5), j("new", "tv", 9, { priority: 1 })];
  assert.deepEqual(orderHeld(held).map((x) => x.id), ["new", "tv1", "tv2", "tv3", "mv1", "mv2"], "off: priority, then oldest");
  assert.deepEqual(orderHeld(held, { fairShare: true }).map((x) => x.id), ["new", "tv1", "mv1", "tv2", "mv2", "tv3"], "on: turns within a priority");
});

test("a Seerr request goes ahead of priority, after a manual boost", async () => {
  const { orderHeld } = await import("../src/rules.js");
  const held = [
    { id: "high", cat: "tv", heldAt: 1, boost: 0, priority: 1 },
    { id: "asked", cat: "movies", heldAt: 5, boost: 0, priority: -1, requested: true },
    { id: "boosted", cat: "tv", heldAt: 9, boost: 1, priority: -1 },
  ];
  assert.deepEqual(orderHeld(held, { fairShare: true }).map((x) => x.id), ["boosted", "asked", "high"]);
});
