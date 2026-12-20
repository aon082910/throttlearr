// HTTP server: the SABnzbd-style /api for the apps, a small JSON API + page for people, /health and /metrics.
import http from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createSabHandler } from "./sab.js";
import { createQbitHandler, QbitUpstream } from "./qbit.js";
import { TorrentGate } from "./torrentgate.js";
import { applySettings, settingsOverrides, editableValues } from "./config.js";
import { orderHeld } from "./rules.js";
import { Backlog } from "./backlog.js";
import { IndexerReport } from "./report.js";
import { weeklySummary } from "./summary.js";
import { appsFromConfig } from "./apps.js";
import { Auth } from "./auth.js";

const page = readFileSync(fileURLToPath(new URL("../web/index.html", import.meta.url)));
const signInPage = readFileSync(fileURLToPath(new URL("../web/signin.html", import.meta.url)));

async function readBody(req, limit) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw Object.assign(new Error("Request too large"), { code: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function createServer({ cfg, store, engine, upstream, version, log = () => {} }) {
  // Settings saved from the web page sit on top of the environment. A saved value the current version rejects is
  // dropped with a log line rather than stopping the gate.
  let overrides = {};
  try {
    overrides = JSON.parse(store.kvGet("settings") ?? "{}");
    applySettings(cfg, overrides);
  } catch (err) {
    log("settings", `saved web-page settings ignored: ${err.message}`);
    overrides = {};
    applySettings(cfg, {});
  }
  const saveSettings = (next) => {
    applySettings(cfg, next); // throws on a bad value, before anything is saved
    overrides = next;
    store.kvSet("settings", JSON.stringify(next));
    engine.measured = null;
    engine.kick();
  };

  let apiKey = cfg.apiKey || store.kvGet("apiKey");
  if (!apiKey) {
    apiKey = randomBytes(16).toString("hex");
    store.kvSet("apiKey", apiKey);
  }
  // The web page shows the API key, so it is never open: it needs a signed-in session (AoN sign-in, see auth.js).
  const auth = new Auth({ cfg, store, log });
  const sab = createSabHandler({ engine, store, upstream, cfg, getApiKey: () => apiKey });
  // engine.fetchFn is used so tests can stand in for the torrent client the same way they do for the apps.
  const qbUp = cfg.torrentUrl ? new QbitUpstream({ url: cfg.torrentUrl, user: cfg.torrentUser, password: cfg.torrentPassword, fetchFn: (...a) => engine.fetchFn(...a) }) : null;
  const torrentGate = qbUp ? new TorrentGate({ cfg, store, upstream: qbUp, log, fetchFn: (...a) => engine.fetchFn(...a) }) : null;
  const backlog = new Backlog({ cfg, store, upstream, apps: () => appsFromConfig(cfg), fetchFn: (...a) => engine.fetchFn(...a), log });
  const report = new IndexerReport({ apps: () => appsFromConfig(cfg), store, fetchFn: (...a) => engine.fetchFn(...a), log });
  // A new report twice a day; the first a few minutes after start, so a restart does not load the apps at once.
  const REPORT_EVERY_MS = 12 * 3_600_000;
  const reportTimer = setInterval(() => report.refreshIfOld(REPORT_EVERY_MS), 3_600_000);
  const reportFirst = setTimeout(() => report.refreshIfOld(REPORT_EVERY_MS), 5 * 60_000);
  reportTimer.unref?.();
  reportFirst.unref?.();
  // BACKLOG_AUTO=safe: the nightly cleanup looks every 10 minutes whether its hour has come.
  const autoTimer = setInterval(() => {
    backlog.autoClean().catch((err) => log("backlog", err.message));
    try {
      weeklySummary({ cfg, store, notify: engine.notify, report, backlog });
    } catch (err) {
      log("summary", err.message);
    }
  }, 10 * 60_000);
  autoTimer.unref?.();
  const qbit = qbUp ? createQbitHandler({ upstream: qbUp, getApiKey: () => apiKey, gate: torrentGate }) : null;

  const send = (res, status, type, body) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  const sendJson = (res, obj, status = 200) => send(res, status, "application/json", JSON.stringify(obj));

  const readJson = async (req) => {
    try {
      return JSON.parse((await readBody(req, 10_000)).toString() || "{}");
    } catch (err) {
      if (err.code === 413) throw err;
      return {};
    }
  };

  const state = () => {
    const flags = engine.flags();
    return {
      version,
      flags,
      // The last 24 hours, from the event log: what went out and what the checks stopped.
      day: store.eventCounts(Date.now() - 24 * 3_600_000),
      limits: engine.limits(),
      settings: { values: editableValues(cfg), saved: Object.keys(overrides) },
      alerts: Boolean(cfg.webhookUrl),
      upstream: { url: cfg.upstreamUrl, ...engine.last },
      // In the order they will be released, so the position shown is the real place in line.
      held: orderHeld(
        store.inState("held").map((j) => ({ id: j.id, name: j.name, cat: j.cat, size: j.size, priority: j.priority === -100 ? 0 : j.priority, boost: j.boost, requested: engine.requested(j), heldAt: j.held_at, since: j.held_at, reason: j.reason, nameCheck: j.name_check?.startsWith("warn") ? j.name_check.slice(6) : null })),
        { fairShare: cfg.fairShare },
      ).map((j, i) => ({ ...j, position: i + 1 })),
      seerr: engine.seerr?.status() ?? null,
      countMode: cfg.countMode,
      rejected: store.inState("rejected", "expired").slice(-20).reverse().map((j) => ({ id: j.id, name: j.name, reason: j.reason, at: j.created })),
      // The torrent front (null when TORRENT_UPSTREAM_URL is not set): held torrents in line, and recent refusals.
      torrents: torrentGate
        ? {
            client: cfg.torrentUrl,
            maxActive: cfg.torrentMaxActive,
            active: torrentGate.measured?.n ?? null,
            held: store.heldTorrents().map((t, i) => ({ position: i + 1, hash: t.hash, name: t.name, cat: t.cat, size: t.size, since: t.created, reason: t.reason, nameCheck: t.name_check?.startsWith("warn") ? t.name_check.slice(6) : t.name_check })),
            refused: store.refusedTorrents(20).map((t) => ({ name: t.name, reason: t.reason, at: t.released_at })),
          }
        : null,
      backlog: backlog.summary(),
      events: store.recentEvents(40),
      serverTime: Date.now(),
    };
  };

  const metrics = () => {
    const held = store.heldCount();
    const l = engine.last;
    const rows = store.inState("held");
    const oldest = rows.reduce((m, j) => Math.min(m, j.held_at ?? Infinity), Infinity);
    const counter = (name, help, value) => [`# HELP throttlearr_${name} ${help}`, `# TYPE throttlearr_${name} counter`, `throttlearr_${name} ${value}`];
    const c = engine.counters;
    return [
      ...counter("sent_total", "Grabs sent straight to the client since start", c.sent),
      ...counter("released_total", "Held jobs released since start", c.released),
      ...counter("rejected_total", "NZBs refused by the checks since start", c.rejected),
      ...counter("expired_total", "Held jobs given up on since start", c.expired),
      ...counter("duplicates_total", "Grabs answered with an already held job since start", c.duplicates),
      ...counter("name_mismatch_total", "Held movie grabs whose name did not match the movie in Radarr since start", c.nameMismatch),
      ...counter("replaced_total", "Refused grabs replaced by another release through the app since start", c.replaced),
      ...counter("media_refused_total", "Finished downloads reported failed by the media check since start", c.mediaRefused),
      ...counter("media_warned_total", "Finished downloads the media check would refuse (warn only) since start", c.mediaWarned),
      ...counter("media_skipped_total", "Finished downloads the media check could not judge since start", c.mediaSkipped),
      ...counter("url_fetch_failed_total", "NZB URLs that could not be fetched for checking since start", c.urlFetchFailed),
      "# TYPE throttlearr_held_bytes gauge", `throttlearr_held_bytes ${rows.reduce((t, j) => t + (j.size ?? 0), 0)}`,
      "# TYPE throttlearr_oldest_held_seconds gauge", `throttlearr_oldest_held_seconds ${oldest === Infinity ? 0 : Math.round((Date.now() - oldest) / 1000)}`,
      "# TYPE throttlearr_held_jobs gauge", `throttlearr_held_jobs ${held}`,
      "# HELP throttlearr_held_torrents Torrents held by the qBittorrent front",
      "# TYPE throttlearr_held_torrents gauge", `throttlearr_held_torrents ${store.heldTorrents().length}`,
      "# TYPE throttlearr_upstream_up gauge", `throttlearr_upstream_up ${l.ok ? 1 : 0}`,
      "# TYPE throttlearr_upstream_active_jobs gauge", `throttlearr_upstream_active_jobs ${l.active}`,
      "# TYPE throttlearr_upstream_bytes_left gauge", `throttlearr_upstream_bytes_left ${l.bytesLeft ?? 0}`,
      "# TYPE throttlearr_adds_last_hour gauge", `throttlearr_adds_last_hour ${store.addsSince(Date.now() - 3_600_000)}`,
      "",
    ].join("\n");
  };

  const server = http.createServer(async (req, res) => {
    // AoN Sign-In S-CSRF-6: same-origin, never no-referrer, so a browser on a plain-HTTP LAN address (it sends no
    // Sec-Fetch-Site) still sends a real Origin with the web page's writes. writeHead keeps headers set here.
    res.setHeader("referrer-policy", "same-origin");
    try {
      const url = new URL(req.url, "http://x");
      const path = url.pathname;

      if (path === "/health") {
        // While the account has no password, each health check (Docker: every 30 s) makes sure a setup code is in the
        // log, so one shows up soon after `throttlearr reset-password` (S-SETUP-7).
        auth.ensure();
        // Healthy means "the gate itself works". An upstream outage shows in the body but does not fail the check,
        // or Docker would restart the gate and lose nothing but time while the client is the thing that is down.
        return sendJson(res, { status: "ok", upstream: engine.last.ok, held: store.heldCount(), ...(torrentGate ? { torrentsHeld: store.heldTorrents().length } : {}), version });
      }
      if (path === "/metrics") return send(res, 200, "text/plain; version=0.0.4", metrics());

      // The qBittorrent front for torrent clients (TORRENT_UPSTREAM_URL). Not set: no such API here.
      if (path.startsWith("/api/v2/")) {
        if (!qbit) return send(res, 404, "text/plain", "No torrent client is set (TORRENT_UPSTREAM_URL)");
        const body = req.method === "POST" ? await readBody(req, cfg.maxNzbBytes + 1_000_000) : Buffer.alloc(0);
        const r = await qbit(req, path.slice("/api/v2/".length), url.search, body);
        res.writeHead(r.status, { "content-type": r.type, ...(r.headers ?? {}) });
        return res.end(r.body);
      }

      if (path === "/api" || path === "/sabnzbd/api") {
        const q = Object.fromEntries(url.searchParams);
        let nzb = null;
        if (req.method === "POST") {
          const body = await readBody(req, cfg.maxNzbBytes + 1_000_000);
          const type = req.headers["content-type"] ?? "";
          if (/multipart\/form-data/i.test(type)) {
            const form = await new Response(body, { headers: { "content-type": type } }).formData();
            for (const [k, v] of form) {
              if (typeof v === "string") q[k] ??= v;
              else if (!nzb) {
                nzb = Buffer.from(await v.arrayBuffer());
                q.filename ??= v.name;
              }
            }
          } else if (/x-www-form-urlencoded/i.test(type)) {
            for (const [k, v] of new URLSearchParams(body.toString())) q[k] ??= v;
          } else if (body.length) nzb = body;
        }
        const r = await sab(q, nzb);
        return send(res, r.status, r.type, r.body);
      }

      // Everything below is for people: the sign-in page, and the web page behind a signed-in session.
      await auth.ready;
      // Cookie-authenticated writes must come from this site (S-CSRF-4, 1, 2), sign-in included.
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !auth.checkWrite(req)) return sendJson(res, { error: "forbidden" }, 403);
      if (path === "/signin" && req.method === "GET") {
        auth.ensure();
        if (auth.session(req)) {
          res.writeHead(303, { location: "/" });
          return res.end();
        }
        return send(res, 200, "text/html; charset=utf-8", signInPage);
      }
      if (path === "/_/auth/status" && req.method === "GET") {
        auth.ensure();
        // No user name: answers never say which names exist (S-RATE-3). Never the setup code (S-SETUP-3).
        return sendJson(res, { claimed: auth.claimed(), local: auth.client(req).local, signedIn: Boolean(auth.session(req)) });
      }
      if (req.method === "POST" && (path === "/_/auth/signin" || path === "/_/auth/setup")) {
        const body = await readJson(req);
        try {
          const cookie = path === "/_/auth/signin" ? await auth.signIn(req, body.username, body.password) : await auth.claim(req, body.code, body.password, body.repeat);
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "set-cookie": cookie });
          return res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          if (!err.status) throw err;
          return sendJson(res, { ok: false, error: err.message }, err.status);
        }
      }
      const session = auth.session(req);
      if (!session) {
        if (path === "/" && req.method === "GET") {
          res.writeHead(303, { location: "/signin", "cache-control": "no-store" });
          return res.end();
        }
        return sendJson(res, { error: "sign in first" }, 401);
      }
      if (req.method === "POST" && path === "/_/auth/signout") {
        auth.signOut(req);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "set-cookie": auth.clearCookie(req) });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.method === "POST" && path === "/_/auth/password") {
        const body = await readJson(req);
        try {
          await auth.changePassword(req, session, body.current, body.password, body.repeat);
          return sendJson(res, { ok: true });
        } catch (err) {
          if (!err.status) throw err;
          return sendJson(res, { ok: false, error: err.message }, err.status);
        }
      }
      if (path === "/" && req.method === "GET") return send(res, 200, "text/html; charset=utf-8", page);
      if (path === "/_/state") return sendJson(res, state());
      // Only on request (the page's Show button), not in every 5-second state read.
      if (path === "/_/apikey") return sendJson(res, { apiKey });
      if (path === "/_/backlog.json") return sendJson(res, backlog.last() ?? {});
      if (path === "/_/report.json") return sendJson(res, { running: !!report.running, ...(report.last() ?? {}) });
      if (path === "/_/settings/export") {
        // The limits as a file, to keep or to load into another Throttlearr. No keys or passwords are in it.
        const body = JSON.stringify({ throttlearr: version, exportedAt: new Date().toISOString(), values: editableValues(cfg), saved: overrides }, null, 2);
        res.writeHead(200, { "content-type": "application/json", "content-disposition": 'attachment; filename="throttlearr-settings.json"', "cache-control": "no-store" });
        return res.end(body);
      }
      if (req.method === "POST" && path.startsWith("/_/")) {
        // Cross-site writes were refused above (checkWrite).
        const body = JSON.parse((await readBody(req, 10_000)).toString() || "{}");
        const m = /^\/_\/jobs\/([^/]+)\/(release|boost|remove)$/.exec(path);
        if (m) {
          const ok = m[2] === "release" ? await engine.releaseNow(m[1]) : m[2] === "boost" ? engine.boost(m[1]) : engine.remove(m[1]);
          return sendJson(res, { ok });
        }
        if (path === "/_/jobs/bulk") {
          // Several held jobs at once: release (ignores the limits, like Release now), boost, or remove.
          const ids = Array.isArray(body.ids) ? body.ids.slice(0, 1000).map(String) : [];
          if (!["release", "boost", "remove"].includes(body.action)) return sendJson(res, { error: "unknown action" }, 400);
          let done = 0;
          for (const id of ids) {
            const ok = body.action === "release" ? await engine.releaseNow(id).catch(() => false) : body.action === "boost" ? engine.boost(id) : engine.remove(id);
            if (ok) done++;
          }
          store.event(null, "bulk", `${body.action} ${done} of ${ids.length} held jobs from the web page`);
          return sendJson(res, { ok: true, done });
        }
        if (path === "/_/settings") {
          try {
            saveSettings(body.reset ? {} : settingsOverrides(cfg, body.values ?? {}, overrides));
          } catch (err) {
            return sendJson(res, { ok: false, error: err.message }, 400);
          }
          store.event(null, "settings", body.reset ? "settings reset to the environment" : `settings saved: ${Object.keys(overrides).join(", ") || "same as the environment"}`);
          return sendJson(res, { ok: true, settings: { values: editableValues(cfg), saved: Object.keys(overrides) } });
        }
        if (path === "/_/report/refresh") return sendJson(res, { ok: report.refresh() || !!report.running });
        if (path === "/_/backlog/scan") {
          backlog.scan();
          return sendJson(res, { ok: true });
        }
        if (path === "/_/backlog/remove") {
          // Thousands of jobs take minutes: answer after 3 s at most and let it run on (the page shows "Removing").
          const run = backlog.remove(String(body.kind));
          run.catch((err) => log("backlog", err.message));
          const r = await Promise.race([run.then((x) => ({ ok: true, ...x }), (err) => ({ ok: false, error: err.message })), new Promise((ok) => setTimeout(() => ok({ ok: true, started: true }), 3000))]);
          return sendJson(res, r, r.ok ? 200 : 400);
        }
        if (path === "/_/switch") {
          engine.setFlag(body.name, !!body.value);
          return sendJson(res, { ok: true });
        }
      }
      send(res, 404, "application/json", JSON.stringify({ error: "not found" }));
    } catch (err) {
      sendJson(res, { status: false, error: err.message }, err.code === 413 ? 413 : 500);
    }
  });
  server.torrentGate = torrentGate;
  server.media = sab.media;
  server.backlog = backlog;
  server.report = report;
  server.on("close", () => {
    torrentGate?.stop();
    clearInterval(reportTimer);
    clearInterval(autoTimer);
    clearTimeout(reportFirst);
  });
  server.auth = auth;
  return server;
}
