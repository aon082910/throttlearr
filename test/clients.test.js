// NZBGet behind Throttlearr, and failover to a second download client.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Upstream } from "../src/upstream.js";
import { NzbgetUpstream } from "../src/nzbget.js";
import { FailoverUpstream } from "../src/failover.js";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";
import { startFakeSab, makeNzb } from "./fakeSab.js";

/** A pretend NZBGet: JSON-RPC with basic auth, a queue, a history and a config. */
async function startFakeNzbget() {
  const state = { groups: [], history: [], seq: 100, calls: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== `Basic ${Buffer.from("nzbget:tegbzn").toString("base64")}`) { res.writeHead(401); return res.end(); }
    const { method, params } = JSON.parse(Buffer.concat(chunks).toString());
    state.calls.push({ method, params });
    const reply = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ result })); };
    if (method === "append") {
      const id = ++state.seq;
      state.groups.push({ NZBID: id, NZBName: params[0].replace(/\.nzb$/, ""), Category: params[2], FileSizeMB: 1500, RemainingSizeMB: 1500, Status: params[5] ? "PAUSED" : "QUEUED", MaxPriority: params[3], content: params[1] });
      return reply(id);
    }
    if (method === "listgroups") return reply(state.groups);
    if (method === "history") return reply(state.history);
    if (method === "status") return reply({ DownloadPaused: false, DownloadRate: 10485760, FreeDiskSpaceMB: 500000 });
    if (method === "config") return reply([{ Name: "DestDir", Value: "/downloads/completed" }, { Name: "Category1.Name", Value: "movies" }, { Name: "Category2.Name", Value: "tv" }]);
    if (method === "editqueue") {
      const [cmd, , ids] = params;
      if (cmd === "GroupFinalDelete") state.groups = state.groups.filter((g) => !ids.includes(g.NZBID));
      if (cmd === "HistoryRedownload") { const h = state.history.find((x) => ids.includes(x.NZBID)); if (!h) return reply(false); state.history = state.history.filter((x) => x !== h); state.groups.push({ NZBID: h.NZBID, NZBName: h.Name, Category: h.Category, FileSizeMB: 1500, RemainingSizeMB: 1500, Status: "QUEUED", MaxPriority: 0 }); }
      return reply(true);
    }
    reply(null);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function boot({ engineUp, frontUp, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "thr-cl-"));
  const cfg = loadConfig({ UPSTREAM_URL: "http://unused", API_KEY: "front", CONFIG_DIR: dir, TICK_SECONDS: "3600", MAX_ACTIVE: "5", UI_USER: "u", ...env });
  const store = new Store(dir);
  store.kvSet("uiPassword", "p"); // a password 0.15 generated, imported as the account's at the first start
  const engine = new Engine({ cfg, store, upstream: engineUp });
  const server = createServer({ cfg, store, engine, upstream: frontUp, version: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (q) => fetch(`${base}/api?${new URLSearchParams({ output: "json", apikey: "front", ...q })}`).then((r) => r.json());
  const add = (name, cat = "movies") => { const f = new FormData(); f.append("name", new Blob([makeNzb(name)]), `${name}.nzb`); return fetch(`${base}/api?${new URLSearchParams({ mode: "addfile", nzbname: name, cat, output: "json", apikey: "front" })}`, { method: "POST", body: f }).then((r) => r.json()); };
  return { cfg, store, engine, api, add, async close() { engine.stop(); await new Promise((r) => { server.closeAllConnections(); server.close(r); }); store.close(); } };
}

test("NZBGet: the apps add, list, finish and delete through the SABnzbd API as usual", async (t) => {
  const nz = await startFakeNzbget();
  const up = new NzbgetUpstream({ url: nz.url, user: "nzbget", password: "tegbzn" });
  const g = await boot({ engineUp: up, frontUp: up });
  t.after(async () => { await g.close(); await nz.close(); });
  const added = await g.add("Heat.1995.1080p");
  const id = added.nzo_ids[0];
  const append = nz.state.calls.find((c) => c.method === "append");
  assert.equal(append.params[0], "Heat.1995.1080p.nzb");
  assert.equal(append.params[2], "movies");
  assert.ok(Buffer.from(append.params[1], "base64").toString().includes("<nzb"), "the NZB, base64");
  const q = (await g.api({ mode: "queue" })).queue;
  assert.equal(q.slots.length, 1);
  assert.equal(q.slots[0].nzo_id, id, "the app sees its own id");
  assert.equal(q.slots[0].status, "Queued");
  // Finished in NZBGet: the app finds it in history under its id, with the folder.
  const gr = nz.state.groups.shift();
  nz.state.history.push({ NZBID: gr.NZBID, Name: gr.NZBName, Category: "movies", Status: "SUCCESS/ALL", FileSizeMB: 1500, FinalDir: "/downloads/completed/movies/Heat", HistoryTime: 1 });
  nz.state.history.push({ NZBID: 999, Name: "Gone", Category: "movies", Status: "DELETED/MANUAL", FileSizeMB: 1 });
  const h = (await g.api({ mode: "history" })).history;
  const mine = h.slots.find((s) => s.nzo_id === id);
  assert.equal(mine.status, "Completed");
  assert.equal(mine.storage, "/downloads/completed/movies/Heat");
  assert.ok(!h.slots.some((s) => s.name === "Gone"), "deleted by hand: left out, as SABnzbd forgets them");
  const conf = await g.api({ mode: "get_config" });
  assert.equal(conf.config.misc.complete_dir, "/downloads/completed");
  assert.deepEqual(conf.config.categories.map((c) => c.name), ["*", "movies", "tv"]);
  // The app deletes a queued job: NZBGet deletes it.
  const second = (await g.add("Fargo.1996.1080p")).nzo_ids[0];
  await g.api({ mode: "queue", name: "delete", value: second, del_files: "1" });
  assert.equal(nz.state.groups.length, 0);
  assert.ok(nz.state.calls.some((c) => c.method === "editqueue" && c.params[0] === "GroupFinalDelete"));
});

test("failover: with the first client down, new jobs go to the second; the apps' view waits for the first", async (t) => {
  const a = await startFakeSab();
  const b = await startFakeSab({ apiKey: "bkey" });
  const fo = new FailoverUpstream({ primary: new Upstream({ url: a.url, apiKey: a.apiKey, timeoutMs: 1000 }), backup: new Upstream({ url: b.url, apiKey: "bkey", timeoutMs: 1000 }), afterMs: 0 });
  const g = await boot({ engineUp: fo.view(false), frontUp: fo.view(true), env: { COUNT_MODE: "own" } });
  t.after(async () => { await g.close(); await a.close(); await b.close(); });

  const one = (await g.add("Heat.1995.1080p")).nzo_ids[0];
  assert.equal(a.state.queue.length, 1, "first client up: it gets the job");
  a.state.down = true;
  const two = (await g.add("Fargo.1996.1080p")).nzo_ids[0];
  await g.engine.tick();
  assert.equal(b.state.queue.length, 1, "first client down: the second gets it");
  assert.match(g.store.get(two).upstream_id, /^fo-/);
  await g.engine.tick();
  assert.equal(g.store.get(one).in_client, 1, "the first client's job is unknown while it is down, not gone");
  const front = await g.api({ mode: "queue" });
  assert.equal(front.status, false, "the apps see the outage, not vanished jobs");

  a.state.down = false;
  const q = (await g.api({ mode: "queue" })).queue;
  assert.deepEqual(q.slots.map((s) => s.nzo_id).sort(), [one, two].sort(), "both clients' jobs, under the apps' ids");
  assert.equal(q.noofslots_total, 2);
  // A delete reaches the client that has the job.
  await g.api({ mode: "queue", name: "delete", value: two, del_files: "1" });
  assert.equal(b.state.queue.length, 0);
  assert.equal(a.state.queue.length, 1);
});
