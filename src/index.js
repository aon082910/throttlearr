import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { Store } from "./store.js";
import { Upstream } from "./upstream.js";
import { Engine } from "./engine.js";
import { createServer } from "./server.js";
import { Notifier } from "./notify.js";
import { writeLoginFile, LOGIN_FILE } from "./login.js";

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
const notify = new Notifier({ url: cfg.webhookUrl, log });
const engine = new Engine({ cfg, store, upstream, log, notify });
const server = createServer({ cfg, store, engine, upstream, version, log });

server.listen(cfg.port, () => {
  log(`Throttlearr ${version} listening on :${cfg.port}, upstream ${cfg.upstreamUrl}`);
  if (notify.enabled) log("Alerts go to the webhook in WEBHOOK_URL (collected, sent at most once a minute).");
  log(`Limits: maxActive=${cfg.maxActive ?? "none"} maxGB=${cfg.maxActiveBytes ? cfg.maxActiveBytes / 1e9 : "none"} addsPerHour=${cfg.addsPerHour ?? "none"} windows=${cfg.windows.length || "always"} categories=${Object.entries(cfg.categoryLimits).map(([k, v]) => `${k}:${v}`).join(",") || "none"}`);
  if (cfg.nameCheck !== "off") log(Object.values(cfg.apps).some((a) => a.url && a.key) ? `Name check (${cfg.nameCheck}): held movie grabs are compared with the movie the app grabbed them for${cfg.languageCheck ? "; movie and TV grabs need English or the original language" : ""}.` : "Name check is off: set RADARR_URL and RADARR_API_KEY (and SONARR_URL...) to turn it on.");
  const apps = Object.entries(cfg.apps).filter(([, a]) => a.url && a.key).map(([n]) => n);
  log(apps.length ? `Apps: ${apps.join(", ")}. Refused grabs are ${cfg.replaceRefused ? "replaced through the app that grabbed them" : "reported failed (REPLACE_REFUSED=off)"}.` : "No *arr app set (RADARR_URL, SONARR_URL, LIDARR_URL, WHISPARR_URL and their _API_KEY): refused grabs are reported failed.");
  log("Open the web page to see the API key your apps must use.");
  try {
    if (writeLoginFile(cfg.configDir, server.ui)) log(`Web page login: user "${server.ui.user}", generated password in ${LOGIN_FILE} in the config folder (set UI_USER and UI_PASSWORD to choose your own).`);
  } catch (err) {
    log(`Web page login: could not write ${LOGIN_FILE} (${err.message}). Set UI_USER and UI_PASSWORD to choose your own login.`);
  }
  engine.start();
  if (server.torrentGate) {
    log(`Torrents: qBittorrent API in front of ${cfg.torrentUrl}; ${cfg.torrentMaxActive ? `held while ${cfg.torrentMaxActive} are downloading` : "nothing held (TORRENT_MAX_ACTIVE=0)"}.`);
    setInterval(() => server.torrentGate.tick().catch((err) => log("torrents", err.message)), cfg.tickMs).unref();
  }
});

// Docker sends SIGTERM on stop. Held jobs are in SQLite already, so there is nothing to flush; just close cleanly.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    engine.stop();
    notify.flush().catch(() => {});
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
