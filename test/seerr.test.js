import { test } from "node:test";
import assert from "node:assert/strict";
import { Seerr, requestKeys, grabKeys } from "../src/seerr.js";

test("request and grab keys meet on TMDB/TVDB ids", () => {
  assert.deepEqual(requestKeys({ mediaType: "movie", tmdbId: 12 }), ["movie:tmdb:12"]);
  assert.deepEqual(requestKeys({ mediaType: "tv", tmdbId: 7, tvdbId: 262954 }), ["tv:tmdb:7", "tv:tvdb:262954"]);
  assert.equal(grabKeys({ movie: { tmdbId: 12 } }), "movie:tmdb:12");
  assert.equal(grabKeys({ series: { tvdbId: 262954 } }), "tv:tvdb:262954");
  assert.equal(grabKeys({ album: {} }), null);
});

test("Seerr: approved requests are read in pages, cached, and a failure keeps the last list", async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const fetchFn = async (url) => {
    calls++;
    if (fail) throw new Error("down");
    assert.match(url, /^http:\/\/seerr:5055\/api\/v1\/request\?take=100&skip=0&filter=processing/);
    return { ok: true, json: async () => ({ results: [{ media: { mediaType: "movie", tmdbId: 12 } }, { media: { mediaType: "tv", tvdbId: 3 } }] }) };
  };
  const s = new Seerr({ url: "http://seerr:5055/", key: "k", fetchFn, now: () => t });
  t = 1e9;
  await s.refresh();
  assert.equal(s.has("movie:tmdb:12"), true);
  assert.equal(s.has("tv:tmdb:9 tv:tvdb:3"), true);
  assert.equal(s.has("movie:tmdb:13"), false);
  assert.equal(s.has(null), false);
  await s.refresh();
  assert.equal(calls, 1, "cached for 10 minutes");
  t += 11 * 60_000;
  fail = true;
  await s.refresh();
  assert.equal(s.has("movie:tmdb:12"), true, "kept");
  assert.equal(s.status().error, "down");
});
