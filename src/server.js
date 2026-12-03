// HTTP server: the SABnzbd-style /api for the apps, a small JSON API + page for people, /health and /metrics.
import http from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createSabHandler } from "./sab.js";

const page = readFileSync(fileURLToPath(new URL("../web/index.html", import.meta.url)));

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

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

export function createServer({ cfg, store, engine, upstream, version }) {
  let apiKey = cfg.apiKey || store.kvGet("apiKey");
  if (!apiKey) {
    apiKey = randomBytes(16).toString("hex");
    store.kvSet("apiKey", apiKey);
  }
  // The web page shows the API key, so it is never open: with no UI_PASSWORD a random one is made once and kept in the database.
  const uiUser = cfg.uiUser || "admin";
  let uiPassword = cfg.uiPassword || store.kvGet("uiPassword");
  const uiGenerated = !cfg.uiPassword;
  if (!uiPassword) {
    uiPassword = randomBytes(12).toString("hex");
    store.kvSet("uiPassword", uiPassword);
  }
  const sab = createSabHandler({ engine, store, upstream, cfg, getApiKey: () => apiKey });

  const send = (res, status, type, body) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  const sendJson = (res, obj, status = 200) => send(res, status, "application/json", JSON.stringify(obj));

  const uiAllowed = (req) => {
    const m = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
    const [u, ...p] = m ? Buffer.from(m[1], "base64").toString().split(":") : [""];
    return safeEq(u, uiUser) && safeEq(p.join(":"), uiPassword);
  };

  const state = () => {
    const flags = engine.flags();
    return {
      version,
      apiKey,
      flags,
      limits: engine.limits(),
      upstream: { url: cfg.upstreamUrl, ...engine.last },
      held: store.inState("held").map((j) => ({ id: j.id, name: j.name, cat: j.cat, size: j.size, priority: j.priority, boost: j.boost, since: j.held_at, reason: j.reason })),
      rejected: store.inState("rejected", "expired").slice(-20).reverse().map((j) => ({ id: j.id, name: j.name, reason: j.reason, at: j.created })),
      events: store.recentEvents(40),
      serverTime: Date.now(),
    };
  };

  const metrics = () => {
    const held = store.heldCount();
    const l = engine.last;
    return [
      "# TYPE throttlearr_held_jobs gauge", `throttlearr_held_jobs ${held}`,
      "# TYPE throttlearr_upstream_up gauge", `throttlearr_upstream_up ${l.ok ? 1 : 0}`,
      "# TYPE throttlearr_upstream_active_jobs gauge", `throttlearr_upstream_active_jobs ${l.active}`,
      "# TYPE throttlearr_upstream_bytes_left gauge", `throttlearr_upstream_bytes_left ${l.bytesLeft ?? 0}`,
      "# TYPE throttlearr_adds_last_hour gauge", `throttlearr_adds_last_hour ${store.addsSince(Date.now() - 3_600_000)}`,
      "",
    ].join("\n");
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      const path = url.pathname;

      if (path === "/health") {
        // Healthy means "the gate itself works". An upstream outage shows in the body but does not fail the check,
        // or Docker would restart the gate and lose nothing but time while the client is the thing that is down.
        return sendJson(res, { status: "ok", upstream: engine.last.ok, held: store.heldCount(), version });
      }
      if (path === "/metrics") return send(res, 200, "text/plain; version=0.0.4", metrics());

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

      // Everything below is for people, behind optional Basic auth.
      if (!uiAllowed(req)) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="Throttlearr"' });
        return res.end("Login required");
      }
      if (path === "/" && req.method === "GET") return send(res, 200, "text/html; charset=utf-8", page);
      if (path === "/_/state") return sendJson(res, state());
      if (req.method === "POST" && path.startsWith("/_/")) {
        // CSRF guard: the page sends this header; a cross-site form post cannot.
        if (req.headers["x-requested-with"] !== "throttlearr") return sendJson(res, { error: "forbidden" }, 403);
        const body = JSON.parse((await readBody(req, 10_000)).toString() || "{}");
        const m = /^\/_\/jobs\/([^/]+)\/(release|boost|remove)$/.exec(path);
        if (m) {
          const ok = m[2] === "release" ? await engine.releaseNow(m[1]) : m[2] === "boost" ? engine.boost(m[1]) : engine.remove(m[1]);
          return sendJson(res, { ok });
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
  server.ui = { user: uiUser, password: uiGenerated ? uiPassword : null };
  return server;
}
