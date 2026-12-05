// The rules, as pure functions: no database, no clock, no network. Everything they need is passed in, so the unit
// tests can cover midnight, limits and ordering without starting anything. The engine calls these.

const minutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** Is `now` (server local time) inside the window? to < from means it runs past midnight; to == from is all day. */
export function inWindow(w, now) {
  const day = now.getDay();
  const prev = (day + 6) % 7;
  const m = now.getHours() * 60 + now.getMinutes();
  const from = minutes(w.from);
  const to = minutes(w.to);
  if (from === to) return w.days.includes(day);
  if (from < to) return w.days.includes(day) && m >= from && m < to;
  return (w.days.includes(day) && m >= from) || (w.days.includes(prev) && m < to);
}

export const inAnyWindow = (windows, now) => windows.length === 0 || windows.some((w) => inWindow(w, now));

const gb = (b) => `${(b / 1e9).toFixed(b >= 1e11 ? 0 : 1)} GB`;

/**
 * May one more job go to the download client now? The first rule that says no is the reason shown in the UI.
 * limits: {maxActive, maxActiveBytes, addsPerHour, minFreeBytes, windows, categoryLimits?} (null = no limit)
 * state:  {active, bytesLeft, addsLastHour, freeBytes, byCat?} (null = unknown, never blocks)
 * size:   bytes of the candidate, or null; cat: its category, or null
 */
export const catKey = (cat) => (cat ? String(cat).toLowerCase() : null);

// Far more jobs in the client than the limit, all counted: most likely a backlog added outside Throttlearr, which then
// holds everything until it is gone. COUNT_MODE=own counts only the jobs that went through Throttlearr.
const backlogHint = (limits, state) =>
  limits.countMode === "all" && state.active >= Math.max(3 * limits.maxActive, limits.maxActive + 10) ? " (most are not from Throttlearr: COUNT_MODE=own counts only its own jobs)" : "";

export function admit({ limits, state, size, now, cat = null }) {
  const sz = size > 0 ? size : 0;
  if (!inAnyWindow(limits.windows, now)) return { ok: false, kind: "window", reason: "Outside the allowed hours" };
  if (limits.maxActive !== null && state.active >= limits.maxActive)
    return { ok: false, kind: "count", reason: `Download client has ${state.active} of ${limits.maxActive} jobs${backlogHint(limits, state)}` };
  // A category limit only stops its own category: other jobs may still go (see selectReleases).
  const k = catKey(cat);
  const catMax = k ? limits.categoryLimits?.[k] : undefined;
  if (catMax !== undefined && (state.byCat?.[k] ?? 0) >= catMax)
    return { ok: false, kind: "cat", reason: `Category ${k} has ${state.byCat?.[k] ?? 0} of ${catMax} jobs` };
  // An idle client takes one job whatever its size, or a job bigger than the limit would wait for ever.
  if (limits.maxActiveBytes !== null && state.active > 0 && (state.bytesLeft ?? 0) + sz > limits.maxActiveBytes)
    return { ok: false, kind: "bytes", reason: `Download client has ${gb(state.bytesLeft ?? 0)} left of ${gb(limits.maxActiveBytes)}` };
  if (limits.addsPerHour !== null && state.addsLastHour >= limits.addsPerHour)
    return { ok: false, kind: "adds", reason: `${state.addsLastHour} of ${limits.addsPerHour} adds used this hour` };
  // Same idle rule: the disk is measured where Throttlearr sees it, which may not be where the client writes.
  if (limits.minFreeBytes !== null && state.freeBytes !== null && state.active > 0 && state.freeBytes - (state.bytesLeft ?? 0) - sz < limits.minFreeBytes)
    return { ok: false, kind: "disk", reason: `Free disk would drop under ${gb(limits.minFreeBytes)}` };
  return { ok: true };
}

/** The state after one more job was sent, so a pass can send several without asking the client again. */
export function afterSend(state, size, cat = null) {
  const k = catKey(cat);
  const byCat = state.byCat && k && k in state.byCat ? { ...state.byCat, [k]: state.byCat[k] + 1 } : state.byCat;
  return { ...state, active: state.active + 1, bytesLeft: (state.bytesLeft ?? 0) + (size > 0 ? size : 0), addsLastHour: state.addsLastHour + 1, byCat };
}

/** Release order: manual boost first, then requested in Seerr, then SABnzbd priority, then oldest first. */
export function releaseOrder(a, b) {
  return b.boost - a.boost || (b.requested ? 1 : 0) - (a.requested ? 1 : 0) || b.priority - a.priority || a.heldAt - b.heldAt;
}

const tier = (j) => `${j.boost}|${j.requested ? 1 : 0}|${j.priority}`;

/**
 * Held jobs in the order they will be sent. fairShare: among jobs of the same boost, request and priority, the
 * categories take turns (one movie, one tv, one movie, ...), each category oldest first, so a big backlog in one
 * category does not hold up the others. The category whose oldest job waits longest goes first.
 */
export function orderHeld(list, { fairShare = false } = {}) {
  const sorted = [...list].sort(releaseOrder);
  if (!fairShare) return sorted;
  const out = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j < sorted.length && tier(sorted[j]) === tier(sorted[i])) j++;
    const byCat = new Map();
    for (const x of sorted.slice(i, j)) {
      const k = catKey(x.cat) ?? "";
      if (!byCat.has(k)) byCat.set(k, []);
      byCat.get(k).push(x);
    }
    const lines = [...byCat.values()];
    const longest = Math.max(...lines.map((l) => l.length));
    for (let n = 0; n < longest; n++) for (const l of lines) if (n < l.length) out.push(l[n]);
    i = j;
  }
  return out;
}

/**
 * Which held jobs may go now. The rules about the client as a whole end the pass at the first "no": later jobs would
 * wait for the same reason, and skipping a big job for a small one would starve it. A full category only holds back
 * its own jobs; the pass goes on with the others.
 */
export function selectReleases(held, { limits, state, now, fairShare = false }) {
  const sorted = orderHeld(held, { fairShare });
  const selected = [];
  const waiting = new Map();
  let s = state;
  for (let i = 0; i < sorted.length; i++) {
    const v = admit({ limits, state: s, size: sorted[i].size, now, cat: sorted[i].cat });
    if (v.ok) {
      selected.push(sorted[i]);
      s = afterSend(s, sorted[i].size, sorted[i].cat);
      continue;
    }
    if (v.kind === "cat") {
      waiting.set(sorted[i].id, v.reason);
      continue;
    }
    for (let j = i; j < sorted.length; j++) waiting.set(sorted[j].id, v.reason);
    break;
  }
  return { selected, waiting };
}
