import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { Store } from "./store.js";
import { Upstream } from "./upstream.js";
import { Engine } from "./engine.js";
import { createServer } from "./server.js";

const version = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
const log = (...a) => console.log(new Date().toISOString(), ...a);

let cfg;
try {
  cfg = loadConfig();
  if (!cfg.upstreamUrl) throw new Error("UPSTREAM_URL is required, e.g. http://192.168.1.10:8080");
} catch (err) {
  console.error(`Throttlearr cannot start: ${err.message}`);
  process.exit(1);
}

const store = new Store(cfg.configDir);
const upstream = new Upstream({ url: cfg.upstreamUrl, apiKey: cfg.upstreamKey });
const engine = new Engine({ cfg, store, upstream, log });
const server = createServer({ cfg, store, engine, upstream, version });

server.listen(cfg.port, () => {
  log(`Throttlearr ${version} listening on :${cfg.port}, upstream ${cfg.upstreamUrl}`);
  log(`Limits: maxActive=${cfg.maxActive ?? "none"} maxGB=${cfg.maxActiveBytes ? cfg.maxActiveBytes / 1e9 : "none"} addsPerHour=${cfg.addsPerHour ?? "none"} windows=${cfg.windows.length || "always"}`);
  log("Open the web page to see the API key your apps must use.");
  if (server.ui.password) log(`Web page login: user "${server.ui.user}", password "${server.ui.password}" (generated; set UI_USER and UI_PASSWORD to choose your own)`);
  engine.start();
});

// Docker sends SIGTERM on stop. Held jobs are in SQLite already, so there is nothing to flush; just close cleanly.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    engine.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
