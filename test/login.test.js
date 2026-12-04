// The generated web page password goes to a file in the config folder, never to the log.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeLoginFile, LOGIN_FILE } from "../src/login.js";

test("a generated password is written to web-login.txt; a set UI_PASSWORD removes the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "thr-login-"));
  const path = writeLoginFile(dir, { user: "admin", password: "abc123" });
  assert.equal(path, join(dir, LOGIN_FILE));
  assert.match(readFileSync(path, "utf8"), /user: admin\npassword: abc123\n/);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(writeLoginFile(dir, { user: "me", password: null }), null);
  assert.equal(existsSync(path), false);
});

test("the startup code never logs the password", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(!/log\([^)]*ui\.password/.test(src), "index.js must not log server.ui.password");
});
