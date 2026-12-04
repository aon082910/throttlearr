// A tiny pretend SABnzbd for the tests: it keeps a queue, accepts addfile/addurl, and a test "finishes" jobs by hand.
import http from "node:http";

export async function startFakeSab({ apiKey = "upkey" } = {}) {
  const state = { queue: [], history: [], seq: 0, maxSeen: 0, down: false, paused: false, adds: [] };
  const server = http.createServer(async (req, res) => {
    if (state.down) return req.destroy();
    const url = new URL(req.url, "http://x");
    const q = Object.fromEntries(url.searchParams);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (q.apikey !== apiKey) return reply({ status: false, error: "API Key Incorrect" });
    if (q.mode === "addfile" || q.mode === "addurl") {
      const id = `SABnzbd_nzo_real${++state.seq}`;
      state.queue.push({ nzo_id: id, filename: q.nzbname, status: "Downloading", cat: q.cat ?? "*", mbleft: "1000.00", mb: "1000.00", priority: "Normal" });
      state.adds.push({ mode: q.mode, q });
      state.maxSeen = Math.max(state.maxSeen, state.queue.length);
      return reply({ status: true, nzo_ids: [id] });
    }
    if (q.mode === "queue" && q.name === "delete") { state.queue = state.queue.filter((s) => !q.value.split(",").includes(s.nzo_id)); return reply({ status: true }); }
    if (q.mode === "queue") {
      state.queueCalls = [...(state.queueCalls ?? []), q];
      let slots = state.queue;
      if (q.nzo_ids) slots = slots.filter((s) => q.nzo_ids.split(",").includes(s.nzo_id));
      if (q.search) slots = slots.filter((s) => s.filename.toLowerCase().includes(q.search.toLowerCase()));
      if (q.status) slots = slots.filter((s) => s.status === q.status);
      if (q.cat) slots = slots.filter((s) => s.cat === q.cat); // like SABnzbd 5: narrows the slots, not noofslots
      const start = Number(q.start ?? 0), limit = Number(q.limit ?? 0);
      const page = limit > 0 ? slots.slice(start, start + limit) : slots.slice(start);
      const mbleft = state.queue.reduce((t, s) => t + Number(s.mbleft), 0);
      // Like SABnzbd 5: noofslots counts the jobs that match, noofslots_total the whole queue; mb/mbleft are whole-queue.
      return reply({ queue: { status: "Downloading", paused: state.paused, mb: String(mbleft), mbleft: String(mbleft), noofslots: q.cat ? state.queue.length : slots.length, noofslots_total: state.queue.length, slots: page } });
    }
    if (q.mode === "history" && q.name === "delete") { state.history = state.history.filter((s) => !q.value.split(",").includes(s.nzo_id)); return reply({ status: true }); }
    if (q.mode === "history") {
      state.historyCalls = [...(state.historyCalls ?? []), q];
      let slots = state.history;
      if (q.search) slots = slots.filter((s) => s.name.toLowerCase().includes(q.search.toLowerCase()));
      const start = Number(q.start ?? 0), limit = Number(q.limit ?? 0);
      return reply({ history: { noofslots: slots.length, slots: limit > 0 ? slots.slice(start, start + limit) : slots.slice(start) } });
    }
    if (q.mode === "retry") {
      const h = state.history.find((s) => s.nzo_id === q.value && s.status === "Failed");
      if (!h) return reply({ status: false, error: "not found" });
      state.history = state.history.filter((s) => s !== h);
      const id = `SABnzbd_nzo_real${++state.seq}`; // SABnzbd may give the retried job a new id
      state.queue.push({ nzo_id: id, filename: h.name, status: "Downloading", cat: h.category, mbleft: "1000.00", mb: "1000.00", priority: "Normal" });
      state.retries = [...(state.retries ?? []), { q, file: chunks.length > 0 }];
      return reply({ status: true, nzo_id: id });
    }
    if (q.mode === "version") return reply({ version: "4.3.3" });
    if (q.mode === "get_config") return reply({ config: { misc: { complete_dir: "/downloads/complete" } } });
    reply({ status: false, error: "unsupported in fake" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    apiKey,
    /** Pretend the oldest job finished downloading. */
    finishOne() {
      const s = state.queue.shift();
      if (s) state.history.unshift({ nzo_id: s.nzo_id, name: s.filename, status: "Completed", category: s.cat });
      return s;
    },
    /** Pretend the oldest job failed in the client. */
    failOne() {
      const s = state.queue.shift();
      if (s) state.history.unshift({ nzo_id: s.nzo_id, name: s.filename, status: "Failed", category: s.cat, fail_message: "Out of retention" });
      return s;
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/** A minimal valid NZB with one video file of `bytes`. */
export function makeNzb(name, { bytes = 1_500_000_000, extra = [] } = {}) {
  const file = (n, b) => `<file poster="p" date="1" subject="&quot;${n}&quot; yEnc (1/1)"><groups><group>alt.binaries.x</group></groups><segments><segment bytes="${b}" number="1">id@x</segment></segments></file>`;
  return Buffer.from(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${file(`${name}.mkv`, bytes)}${extra.map(([n, b]) => file(n, b)).join("")}</nzb>`);
}
