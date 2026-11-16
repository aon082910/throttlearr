import test from "node:test";
import assert from "node:assert/strict";
import { parseNzb, nzbVerdict } from "../src/nzb.js";
import { makeNzb } from "./fakeSab.js";

const verdict = (buf, o) => nzbVerdict(parseNzb(buf.toString()), o);

test("a normal release passes", () => {
  assert.equal(verdict(makeNzb("Movie.2024.1080p", { extra: [["Movie.2024.par2", 1e6], ["Movie.2024.nfo", 2000]] })), null);
});
test("a program inside the NZB is refused", () => {
  assert.equal(verdict(makeNzb("Movie", { extra: [["setup.exe", 5e6]] })).code, "executable");
});
test("only repair data and text is refused", () => {
  const nzb = Buffer.from(makeNzb("x").toString().replace(/x\.mkv/, "x.nfo"));
  assert.equal(verdict(nzb).code, "no-payload");
});
test("a sample clip does not count as the release", () => {
  const nzb = Buffer.from(makeNzb("Movie-sample", { bytes: 20e6 }).toString());
  assert.equal(verdict(nzb).code, "no-payload");
});
test("size floor", () => {
  assert.equal(verdict(makeNzb("Movie", { bytes: 300e6 }), { minPayloadBytes: 700e6 }).code, "too-small");
  assert.equal(verdict(makeNzb("Movie", { bytes: 900e6 }), { minPayloadBytes: 700e6 }), null);
});
test("obfuscated names are not held against a release", () => {
  const nzb = Buffer.from(makeNzb("x").toString().replace("x.mkv", "9f3c1a77be"));
  assert.equal(verdict(nzb), null);
});
test("password is only refused when asked", () => {
  const xml = makeNzb("Movie").toString().replace("<nzb ", '<nzb ').replace("</nzb>", "").replace(/(<file )/, '<head><meta type="password">secret</meta></head>$1') + "</nzb>";
  assert.equal(verdict(Buffer.from(xml)), null);
  assert.equal(verdict(Buffer.from(xml), { rejectPassworded: true }).code, "password");
});
test("a hostile file with thousands of unclosed tags is parsed quickly", () => {
  const t = Date.now();
  parseNzb("<file ".repeat(50_000));
  assert.ok(Date.now() - t < 1000);
});
