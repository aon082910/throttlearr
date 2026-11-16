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

export function loadConfig(env = process.env) {
  const num = (key, def) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a number of 0 or more (got "${raw}")`);
    return n;
  };
  const bool = (key, def) => (env[key] === undefined || env[key] === "" ? def : /^(1|true|yes|on)$/i.test(env[key]));
  // 0 means "no limit" for every numeric limit.
  const limit = (key, def, scale = 1) => {
    const n = num(key, def);
    return n === 0 ? null : n * scale;
  };
  const upstreamUrl = (env.UPSTREAM_URL ?? "").replace(/\/+$/, "");
  return {
    port: num("PORT", 8085),
    configDir: env.CONFIG_DIR ?? "/config",
    upstreamUrl,
    upstreamKey: env.UPSTREAM_API_KEY ?? "",
    apiKey: env.API_KEY ?? "", // empty: generated on first start and kept in the database
    uiUser: env.UI_USER ?? "",
    uiPassword: env.UI_PASSWORD ?? "",
    maxActive: limit("MAX_ACTIVE", 3),
    maxActiveBytes: limit("MAX_ACTIVE_GB", 0, 1e9),
    addsPerHour: limit("ADDS_PER_HOUR", 0),
    minFreeBytes: limit("MIN_FREE_GB", 0, 1e9),
    downloadPath: env.DOWNLOAD_PATH ?? "/downloads",
    windows: parseSchedule(env.SCHEDULE),
    maxHeldMs: num("MAX_HELD_HOURS", 72) * 3_600_000,
    bypassForce: bool("BYPASS_FORCE", true), // a job added with SAB "Force" priority skips the hold
    minPayloadBytes: num("MIN_NZB_MB", 0) * 1e6,
    rejectPassworded: bool("REJECT_PASSWORDED", false),
    inspect: bool("INSPECT", true),
    dryRun: bool("DRY_RUN", false),
    failOpen: bool("FAIL_OPEN", false),
    tickMs: num("TICK_SECONDS", 30) * 1000,
    maxNzbBytes: num("MAX_NZB_MB", 100) * 1e6,
  };
}
