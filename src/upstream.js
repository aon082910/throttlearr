// A thin client for the REAL SABnzbd. Only the calls Throttlearr needs. Node 22 has fetch and FormData built in, so
// there are no dependencies at all.

export class Upstream {
  constructor({ url, apiKey, timeoutMs = 15_000 }) {
    this.url = url;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  #endpoint(params) {
    const q = new URLSearchParams({ output: "json", ...params, apikey: this.apiKey });
    return `${this.url}/api?${q}`;
  }

  async #json(res) {
    if (!res.ok) throw new Error(`SABnzbd answered HTTP ${res.status}`);
    const body = await res.json();
    if (body && body.status === false && body.error) {
      // SABnzbd answered and said no: not a connection problem. The handler passes its words to the app as they are.
      const err = new Error(`SABnzbd: ${body.error}`);
      err.sabError = body.error;
      throw err;
    }
    return body;
  }

  /** timeoutMs: a delete in a queue of thousands of jobs takes SABnzbd far longer than a status call. */
  async call(params, { timeoutMs = this.timeoutMs } = {}) {
    return this.#json(await fetch(this.#endpoint(params), { signal: AbortSignal.timeout(timeoutMs) }));
  }

  /** Forward a request unchanged (apart from the API key) and hand back status, type and body. */
  async raw(params) {
    const res = await fetch(this.#endpoint(params), { signal: AbortSignal.timeout(this.timeoutMs) });
    return { status: res.status, type: res.headers.get("content-type") ?? "application/json", body: Buffer.from(await res.arrayBuffer()) };
  }

  /** The real queue. Without a limit SABnzbd returns every job; the engine asks for small pages and reads the totals. */
  async queue(params = {}) {
    return (await this.call({ mode: "queue", ...params })).queue;
  }
  async history(params = {}) {
    return (await this.call({ mode: "history", ...params })).history;
  }

  async addFile({ nzb, name, nzbname, cat, priority, pp, script }) {
    const form = new FormData();
    form.append("name", new Blob([nzb], { type: "application/x-nzb" }), `${name}.nzb`);
    const params = { mode: "addfile", nzbname, cat, priority, pp, script };
    for (const k of Object.keys(params)) if (params[k] === undefined || params[k] === null || params[k] === "") delete params[k];
    return this.#json(await fetch(this.#endpoint(params), { method: "POST", body: form, signal: AbortSignal.timeout(60_000) }));
  }

  /** mode=retry on a failed history job. SABnzbd answers {status, nzo_id}; the id may be a new one. */
  async retry({ value, password, nzb }) {
    const params = { mode: "retry", value, ...(password ? { password } : {}) };
    if (!nzb) return this.call(params);
    const form = new FormData();
    form.append("nzbfile", new Blob([nzb], { type: "application/x-nzb" }), "retry.nzb");
    return this.#json(await fetch(this.#endpoint(params), { method: "POST", body: form, signal: AbortSignal.timeout(60_000) }));
  }

  async addUrl({ url, nzbname, cat, priority, pp, script }) {
    const params = { mode: "addurl", name: url, nzbname, cat, priority, pp, script };
    for (const k of Object.keys(params)) if (params[k] === undefined || params[k] === null || params[k] === "") delete params[k];
    return this.#json(await fetch(this.#endpoint(params), { signal: AbortSignal.timeout(60_000) }));
  }
}
