// The generated web page password is never printed in the container log (anyone who can read Docker logs would see
// it). It is written to a file in the config folder, readable by the container user and its group (on Unraid: the share users), for the owner to look up.
import { writeFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";

export const LOGIN_FILE = "web-login.txt";

/** Writes the login file when the password was generated; removes a stale one when UI_PASSWORD is set. Returns its path or null. */
export function writeLoginFile(dir, ui) {
  const path = join(dir, LOGIN_FILE);
  if (!ui.password) {
    rmSync(path, { force: true });
    return null;
  }
  writeFileSync(path, `Throttlearr web page login (generated; set UI_USER and UI_PASSWORD to choose your own)\nuser: ${ui.user}\npassword: ${ui.password}\n`, { mode: 0o640 });
  chmodSync(path, 0o640); // the mode above only applies to a new file
  return path;
}
