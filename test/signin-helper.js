// Signs a test in to the web page the way the browser does: POST /_/auth/signin, then send the session cookie.
// The tests set UI_USER=u and UI_PASSWORD=p, which the first start imports as the account (the 0.15 login).
const cache = new Map();

/** Headers for a signed-in JSON request to the web page's API (one sign-in per server). */
export async function uiHeaders(base, user = "u", password = "p") {
  const key = `${base}|${user}`;
  if (!cache.has(key)) {
    const r = await fetch(`${base}/_/auth/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: user, password }) });
    if (r.status !== 200) throw new Error(`sign-in failed: ${r.status} ${await r.text()}`);
    cache.set(key, r.headers.get("set-cookie").split(";")[0]);
  }
  return { cookie: cache.get(key), "content-type": "application/json" };
}
