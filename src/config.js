// All settings come from environment variables: that is how Unraid templates and docker-compose pass them in.
// This file only reads and validates them, so a typo fails at start-up instead of silently doing nothing.

const DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** "mon-fri 21:00-07:00; sat,sun 00:00-00:00" -> [{days:[1..5], from:"21:00", to:"07:00"}, ...]. Empty = always. */
export function parseSchedule(text) {
  const windows = [];
  for (const part of String(text ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(?:([a-z,\- ]+?)\s+)?(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/i.exec(part);
    if (!m) throw new Error(`SCHEDULE: cannot read "${part}" (example: "mon-fri 21:00-07:00")`);
    const days = new Set();
    for (const tok of (m[1] ?? "sun-sat").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean)) {
      const [a, b] = tok.split("-").map((s) => s.trim().slice(0, 3));
      if (!(a in DAYS) || (b !== undefined && !(b in DAYS))) throw new Error(`SCHEDULE: unknown day in "${tok}"`);
      if (b === undefined) days.add(DAYS[a]);
      else for (let d = DAYS[a]; ; d = (d + 1) % 7) { days.add(d); if (d === DAYS[b]) break; }
    }
    const pad = (t) => t.padStart(5, "0");
    windows.push({ days: [...days].sort(), from: pad(m[2]), to: pad(m[3]) });
  }
  return windows;
}

/** "tv=10, movies=5" -> {tv: 10, movies: 5}. 0 means no limit for that category. Empty = no category limits. */
export function parseCategoryLimits(text) {
  const out = {};
  for (const part of String(text ?? "").split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([^=\s*][^=]*?)\s*=\s*(\d+)$/.exec(part);
    if (!m) throw new Error(`CATEGORY_LIMITS: cannot read "${part}" (example: "tv=10, movies=5")`);
    if (Number(m[2]) > 0) out[m[1].toLowerCase()] = Number(m[2]);
  }
  return out;
}

/** Settings the web page may change. Saved values sit on top of the environment, so a reset brings the env back. */
export const EDITABLE = ["COUNT_MODE", "SEND_PRIORITY", "MAX_ACTIVE", "MAX_ACTIVE_GB", "ADDS_PER_HOUR", "MIN_FREE_GB", "SCHEDULE", "CATEGORY_LIMITS", "MAX_HELD_HOURS", "MIN_NZB_MB", "ALERT_HELD", "NAME_CHECK", "LANGUAGE_CHECK", "WEEKLY_SUMMARY", "ARTICLE_CHECK", "BACKLOG_AUTO", "SPEED_ALERT_MIN", "SPEED_ALERT_MBS", "FAIR_SHARE", "SIZE_CHECK", "STUCK_HOURS", "DROP_SUPERSEDED", "REPLACE_REFUSED", "MEDIA_CHECK"];

/** The settings the page shows, in the same text form as the environment variables. */
export function editableValues(cfg) {
  const n = (v, scale = 1) => String(v === null ? 0 : v / scale);
  return {
    COUNT_MODE: cfg.countMode,
    SEND_PRIORITY: cfg.sendPriority === null ? "" : { "-1": "low", 0: "normal", 1: "high" }[cfg.sendPriority],
    MAX_ACTIVE: n(cfg.maxActive),
    MAX_ACTIVE_GB: n(cfg.maxActiveBytes, 1e9),
    ADDS_PER_HOUR: n(cfg.addsPerHour),
    MIN_FREE_GB: n(cfg.minFreeBytes, 1e9),
    SCHEDULE: cfg.windows.map((w) => `${w.days.map((d) => Object.keys(DAYS)[d]).join(",")} ${w.from}-${w.to}`).join("; "),
    CATEGORY_LIMITS: Object.entries(cfg.categoryLimits).map(([k, v]) => `${k}=${v}`).join(", "),
    MAX_HELD_HOURS: String(cfg.maxHeldMs / 3_600_000),
    MIN_NZB_MB: String(cfg.minPayloadBytes / 1e6),
    ALERT_HELD: n(cfg.alertHeld),
    NAME_CHECK: cfg.nameCheck,
    LANGUAGE_CHECK: cfg.languageCheck ? "on" : "off",
    WEEKLY_SUMMARY: cfg.weeklySummary ? "on" : "off",
    ARTICLE_CHECK: cfg.articleCheck,
    BACKLOG_AUTO: cfg.backlogAuto,
    SPEED_ALERT_MIN: String(cfg.speedAlertMin),
    SPEED_ALERT_MBS: String(cfg.speedAlertMBs),
    FAIR_SHARE: cfg.fairShare ? "on" : "off",
    SIZE_CHECK: cfg.sizeCheck,
    STUCK_HOURS: String(cfg.stuckHours),
    DROP_SUPERSEDED: cfg.dropSuperseded ? "on" : "off",
    REPLACE_REFUSED: cfg.replaceRefused ? "on" : "off",
    MEDIA_CHECK: cfg.mediaCheck,
  };
}

export function loadConfig(env = process.env) {
  const num = (key, def) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a number of 0 or more (got "${raw}")`);
    return n;
  };
  const oneOf = (key, allowed, def) => {
    const v = (env[key] ?? "").trim().toLowerCase();
    if (!v) return def;
    if (!allowed.includes(v)) throw new Error(`${key} must be one of ${allowed.join(", ")} (got "${env[key]}")`);
    return v;
  };
  const bool = (key, def) => (env[key] === undefined || env[key] === "" ? def : /^(1|true|yes|on)$/i.test(env[key]));
  // 0 means "no limit" for every numeric limit.
  const limit = (key, def, scale = 1) => {
    const n = num(key, def);
    return n === 0 ? null : n * scale;
  };
  const upstreamUrl = (env.UPSTREAM_URL ?? "").replace(/\/+$/, "");
  const webhookUrl = (env.WEBHOOK_URL ?? "").trim();
  if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) throw new Error(`WEBHOOK_URL must start with http:// or https://`);
  // The *arr apps, for the name check (Radarr) and for replacing refused grabs (all of them).
  const apps = {};
  for (const name of ["radarr", "sonarr", "lidarr", "whisparr"]) {
    const K = name.toUpperCase();
    const url = (env[`${K}_URL`] ?? "").trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\//i.test(url)) throw new Error(`${K}_URL must start with http:// or https://`);
    apps[name] = { url, key: env[`${K}_API_KEY`] ?? "" };
  }
  const radarrUrl = apps.radarr.url;
  // The torrent client behind the qBittorrent front (/api/v2). Empty: no torrent front at all.
  const torrentUrl = (env.TORRENT_UPSTREAM_URL ?? "").trim().replace(/\/+$/, "");
  if (torrentUrl && !/^https?:\/\//i.test(torrentUrl)) throw new Error("TORRENT_UPSTREAM_URL must start with http:// or https://");
  // A second download client for when the first cannot be reached (failover.js). Empty: no failover.
  const failoverUrl = (env.FAILOVER_URL ?? "").trim().replace(/\/+$/, "");
  if (failoverUrl && !/^https?:\/\//i.test(failoverUrl)) throw new Error("FAILOVER_URL must start with http:// or https://");
  // Seerr (Overseerr, Jellyseerr): jobs for requested titles are sent first. Empty: off.
  const seerrUrl = (env.SEERR_URL ?? "").trim().replace(/\/+$/, "");
  if (seerrUrl && !/^https?:\/\//i.test(seerrUrl)) throw new Error("SEERR_URL must start with http:// or https://");
  const cfg = {
    port: num("PORT", 8085),
    seerrUrl,
    seerrKey: env.SEERR_API_KEY ?? "",
    // The news server for the article check (ARTICLE_CHECK): one short connection at a time.
    nntpHost: (env.NNTP_HOST ?? "").trim(),
    nntpPort: num("NNTP_PORT", 563),
    nntpSsl: oneOf("NNTP_SSL", ["on", "off"], "on") === "on",
    nntpUser: env.NNTP_USER ?? "",
    nntpPassword: env.NNTP_PASSWORD ?? "",
    articleSample: Math.max(3, num("ARTICLE_SAMPLE", 20)),
    configDir: env.CONFIG_DIR ?? "/config",
    upstreamUrl,
    upstreamKey: env.UPSTREAM_API_KEY ?? "",
    // sabnzbd (API key) or nzbget (JSON-RPC with UPSTREAM_USER / UPSTREAM_PASSWORD, its ControlUsername/Password).
    upstreamType: oneOf("UPSTREAM_TYPE", ["sabnzbd", "nzbget"], "sabnzbd"),
    upstreamUser: env.UPSTREAM_USER ?? "",
    upstreamPassword: env.UPSTREAM_PASSWORD ?? "",
    failoverUrl,
    failoverType: oneOf("FAILOVER_TYPE", ["sabnzbd", "nzbget"], "sabnzbd"),
    failoverKey: env.FAILOVER_API_KEY ?? "",
    failoverUser: env.FAILOVER_USER ?? "",
    failoverPassword: env.FAILOVER_PASSWORD ?? "",
    failoverAfterMs: num("FAILOVER_AFTER_MIN", 5) * 60_000,
    torrentUrl,
    torrentUser: env.TORRENT_UPSTREAM_USER ?? "",
    torrentPassword: env.TORRENT_UPSTREAM_PASSWORD ?? "",
    // Torrents still downloading in the torrent client before new ones are held (0 = never hold). A debrid plan caps
    // active torrents: set this at or under that cap.
    torrentMaxActive: limit("TORRENT_MAX_ACTIVE", 0),
    apiKey: env.API_KEY ?? "", // empty: generated on first start and kept in the database
    // Web page sign-in (AoN sign-in). AUTH_USERNAME names a new account (default aon0829); TRUSTED_PROXIES lists the
    // reverse proxies whose forwarding headers are believed. UI_USER and UI_PASSWORD are read once, to keep the old login.
    authUsername: env.AUTH_USERNAME ?? "",
    trustedProxies: env.TRUSTED_PROXIES ?? "",
    uiUser: env.UI_USER ?? "",
    uiPassword: env.UI_PASSWORD ?? "",
    maxActive: limit("MAX_ACTIVE", 3),
    // all: every job in the client counts toward the limits; own: only jobs that went through Throttlearr.
    countMode: oneOf("COUNT_MODE", ["all", "own"], "all"),
    // The SABnzbd priority every job Throttlearr sends gets, whatever the app asked for. Empty keeps the app's. "high"
    // puts our jobs ahead of a backlog already in SABnzbd, which COUNT_MODE=own needs or its slots never free up.
    sendPriority: { "": null, low: -1, normal: 0, high: 1 }[oneOf("SEND_PRIORITY", ["low", "normal", "high"], "")],
    maxActiveBytes: limit("MAX_ACTIVE_GB", 0, 1e9),
    addsPerHour: limit("ADDS_PER_HOUR", 0),
    minFreeBytes: limit("MIN_FREE_GB", 0, 1e9),
    downloadPath: env.DOWNLOAD_PATH ?? "/downloads",
    windows: parseSchedule(env.SCHEDULE),
    // 0 (the default) keeps held jobs until they are sent. An expired job is reported as failed, so the app
    // blocklists a release that was fine; with a long backlog that would throw away good grabs.
    maxHeldMs: num("MAX_HELD_HOURS", 0) * 3_600_000,
    categoryLimits: parseCategoryLimits(env.CATEGORY_LIMITS),
    bypassForce: bool("BYPASS_FORCE", true), // a job added with SAB "Force" priority skips the hold
    minPayloadBytes: num("MIN_NZB_MB", 0) * 1e6,
    rejectPassworded: bool("REJECT_PASSWORDED", false),
    inspect: bool("INSPECT", true),
    dryRun: bool("DRY_RUN", false),
    failOpen: bool("FAIL_OPEN", false),
    tickMs: num("TICK_SECONDS", 30) * 1000,
    maxNzbBytes: num("MAX_NZB_MB", 100) * 1e6,
    inspectUrls: bool("INSPECT_URLS", true), // fetch an NZB given by URL, so it is checked and sized like an upload
    webhookUrl,
    alertHeld: limit("ALERT_HELD", 0),
    // Name check (movies): compare a held grab's name with the movie Radarr grabbed it for. warn = note it on the web
    // page and alert; reject = refuse it (Radarr blocklists it and searches again); off. Needs RADARR_URL and key.
    nameCheck: oneOf("NAME_CHECK", ["off", "warn", "reject"], "warn"),
    // Language check (movies and TV, with NAME_CHECK warn or reject): a held grab passes when the app reads English or
    // the title's original language in its name ("GERMAN.DL" = German + English passes; "GERMAN" alone does not).
    languageCheck: oneOf("LANGUAGE_CHECK", ["on", "off"], "on") === "on",
    // `on` = every Sunday at 09:00 a summary of the week (sent, refused, replaced, the worst indexers) goes to the event log and `WEBHOOK_URL`
    weeklySummary: oneOf("WEEKLY_SUMMARY", ["on", "off"], "on") === "on",
    // Before a held NZB is sent, look up a sample of its posts on the news server (`NNTP_HOST`, one connection). `reject` refuses a release whose sample is a quarter or more gone, and the app grabs another; `warn` only notes it
    articleCheck: oneOf("ARTICLE_CHECK", ["off","warn","reject"], "off"),
    // `safe` = every night at 04:00 the backlog is scanned and the jobs in no English or original language, with missing articles, and duplicates are removed through the apps. Bad names and already-have-file jobs are never removed automatically
    backlogAuto: oneOf("BACKLOG_AUTO", ["off","safe"], "off"),
    // Minutes SABnzbd must stay under `SPEED_ALERT_MBS` before the alert
    speedAlertMin: num("SPEED_ALERT_MIN", 15),
    // Alert when SABnzbd downloads slower than this many MB/s for `SPEED_ALERT_MIN` minutes while it has work and is not paused (0 = off). Goes to the event log and `WEBHOOK_URL`
    speedAlertMBs: num("SPEED_ALERT_MBS", 0),
    // `on` = among held jobs of the same priority, the categories (movies, tv, ...) take turns, so a big backlog in one category does not hold up the others
    fairShare: oneOf("FAIR_SHARE", ["on", "off"], "on") === "on",
    // With the name check lookup: a held grab whose NZB holds less than half the size the indexer listed for it (an incomplete NZB) is refused (`reject`, replaced like other refusals) or noted (`warn`). Real grabs hold 83-100% (the rest is repair data)
    sizeCheck: oneOf("SIZE_CHECK", ["off","warn","reject"], "reject"),
    // A job sent to SABnzbd with no progress for this many hours, while SABnzbd downloaded at least 1 GB of other jobs meanwhile, is deleted there and reported failed to the app (it blocklists it and searches again). `0` = off
    stuckHours: num("STUCK_HOURS", 0),
    // `on`: when the app grabs the same movie or episode again while an older grab of it is still held here (the app picked a better release), the older one is dropped. Needs the app set (name check lookup)
    dropSuperseded: oneOf("DROP_SUPERSEDED", ["on", "off"], "on") === "on",
    radarrUrl,
    radarrKey: apps.radarr.key,
    apps,
    // on: a refused grab (NZB checks or name check) is replaced: the app that grabbed it is asked for its search
    // results, the first release it accepts that Throttlearr would not refuse is grabbed through the app, then the
    // refused one is reported failed. Needs the app's URL and key.
    replaceRefused: oneOf("REPLACE_REFUSED", ["on", "off"], "on") === "on",
    // Look inside a finished download (audio languages, length) before the app imports it. Needs an app and the
    // downloads folder at DOWNLOAD_PATH. warn: only report; reject: tell the app it failed.
    mediaCheck: oneOf("MEDIA_CHECK", ["off", "warn", "reject"], "warn"),
  };
  // Kept (not enumerable, never sent anywhere) so saved web-page settings can be laid over the same environment.
  Object.defineProperty(cfg, "env", { value: env, enumerable: false });
  return cfg;
}

const EDIT_FIELDS = ["countMode", "sendPriority", "maxActive", "maxActiveBytes", "addsPerHour", "minFreeBytes", "windows", "categoryLimits", "maxHeldMs", "minPayloadBytes", "alertHeld", "nameCheck", "languageCheck", "weeklySummary", "articleCheck", "backlogAuto", "speedAlertMin", "speedAlertMBs", "fairShare", "sizeCheck", "stuckHours", "dropSuperseded", "replaceRefused", "mediaCheck"];

/**
 * Lay saved web-page settings (env-style text, e.g. {MAX_ACTIVE: "5"}) over the environment and update cfg in place,
 * so the engine sees the change at once. Throws, changing nothing, if a value is invalid.
 */
export function applySettings(cfg, overrides) {
  for (const k of Object.keys(overrides)) if (!EDITABLE.includes(k)) throw new Error(`${k} cannot be changed on the web page`);
  const next = loadConfig({ ...cfg.env, ...overrides });
  for (const f of EDIT_FIELDS) cfg[f] = next[f];
  return cfg;
}

/**
 * Only the values that differ from the environment are saved, so a later env change still shows through. A setting
 * not sent keeps its saved value: a save of one setting must not drop the others (0.3.2: one setting sent on its own
 * wiped COUNT_MODE, and the gate went back to counting SABnzbd's whole backlog).
 */
export function settingsOverrides(cfg, values, current = {}) {
  const fromEnv = editableValues(loadConfig(cfg.env));
  const out = Object.fromEntries(Object.entries(current).filter(([k]) => EDITABLE.includes(k)));
  for (const k of EDITABLE) {
    if (values[k] === undefined) continue;
    const v = String(values[k]).trim();
    const canon = editableValues(loadConfig({ ...cfg.env, [k]: v }))[k]; // also validates
    if (canon !== fromEnv[k]) out[k] = v;
    else delete out[k];
  }
  return out;
}
