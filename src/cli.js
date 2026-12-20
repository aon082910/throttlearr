// Commands run on the machine, next to the running server: `throttlearr reset-password`.
// Docker: `docker exec <container> throttlearr reset-password` (the entrypoint drops root to PUID:PGID first, so the
// database files keep their owner). Only CONFIG_DIR is read: no UPSTREAM_URL needed, no server started.
import { Store } from "./store.js";
import { loadConfig } from "./config.js";
import { resetPassword, newAccountName } from "./auth.js";

const [cmd] = process.argv.slice(2);
if (cmd !== "reset-password") {
  console.error(`Usage: throttlearr reset-password\n  Clears the web page password and ends every signed-in session (S-SETUP-7).`);
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 2);
}
const cfg = loadConfig();
const store = new Store(cfg.configDir);
resetPassword(store, cfg);
store.close();
console.log(`Web page password cleared and every session ended. The user is now "${newAccountName(cfg)}" (AUTH_USERNAME).`);
console.log("Within 30 seconds the server log shows a new setup code (Docker: the container's log). Open the web page from your local network and enter it with a new password.");
