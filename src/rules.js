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
 * limits: {maxActive, maxActiveBytes, addsPerHour, minFreeBytes, windows} (null = no limit)
 * state:  {active, bytesLeft, addsLastHour, freeBytes} (null = unknown, never blocks)
 * size:   bytes of the candidate, or null
 */
export function admit({ limits, state, size, now }) {
  const sz = size > 0 ? size : 0;
  if (!inAnyWindow(limits.windows, now)) return { ok: false, kind: "window", reason: "Outside the allowed hours" };
  if (limits.maxActive !== null && state.active >= limits.maxActive)
    return { ok: false, kind: "count", reason: `Download client has ${state.active} of ${limits.maxActive} jobs` };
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
export function afterSend(state, size) {
  return { ...state, active: state.active + 1, bytesLeft: (state.bytesLeft ?? 0) + (size > 0 ? size : 0), addsLastHour: state.addsLastHour + 1 };
}

/** Release order: manual boost first, then SABnzbd priority, then oldest first. */
export function releaseOrder(a, b) {
  return b.boost - a.boost || b.priority - a.priority || a.heldAt - b.heldAt;
}

/**
 * Which held jobs may go now. Every rule here is about the client as a whole, so the first "no" ends the pass:
 * later jobs would wait for the same reason, and skipping a big job for a small one would starve it.
 */
export function selectReleases(held, { limits, state, now }) {
  const sorted = [...held].sort(releaseOrder);
  const selected = [];
  const waiting = new Map();
  let s = state;
  for (let i = 0; i < sorted.length; i++) {
    const v = admit({ limits, state: s, size: sorted[i].size, now });
    if (v.ok) {
      selected.push(sorted[i]);
      s = afterSend(s, sorted[i].size);
      continue;
    }
    for (let j = i; j < sorted.length; j++) waiting.set(sorted[j].id, v.reason);
    break;
  }
  return { selected, waiting };
}
