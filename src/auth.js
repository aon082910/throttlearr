// Web page sign-in on the AoN Sign-In Spec 2.0.1 (vendored in lib/aon-signin; rule IDs such as S-SETUP-2 point at it).
// One account. Its user name and argon2id hash live in the kv table (authUser, authHash); browser sessions live in the
// sessions table as SHA-256 of the cookie token, so `throttlearr reset-password` (another process) can end them.
// The apps' API (/api, /sabnzbd/api, /api/v2) is not affected: it keeps its own API key.
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  hashPassword, verify, verifyDummy, checkPolicy, SetupCode, SetupBusyError, Proxies, fromNode,
  newToken, hashToken, sessionCookie, SESSION_MAX_AGE, Limiter, limitKey,
} from "./lib/aon-signin/index.js";

export const COOKIE = "throttlearr_session"; // app-specific: cookies are shared by every port on one host
export const DEFAULT_USER = "aon0829";
const LEGACY_LOGIN_FILE = "web-login.txt"; // 0.3.3 to 0.15.x wrote the generated password here

const fail = (status, error) => Object.assign(new Error(error), { status });

/** The name a new (or reset) account gets: AUTH_USERNAME, else aon0829 (S-ACCT-1). */
export const newAccountName = (cfg) => (cfg.authUsername || "").trim() || DEFAULT_USER;

/**
 * Clears the password and ends every session (S-SETUP-7). Used by `throttlearr reset-password`. The account gets the
 * name in AUTH_USERNAME again. The running server notices on its next request (the Docker health check runs every
 * 30 s) and logs a new setup code.
 */
export function resetPassword(store, cfg) {
  // One transaction: the running server never sees the password gone but the sessions still there.
  store.db.exec("BEGIN IMMEDIATE");
  try {
    store.kvDelete("authHash");
    store.kvDelete("uiPassword");
    store.kvSet("authUser", newAccountName(cfg));
    store.kvSet("authVersion", "1"); // never import UI_PASSWORD again after a reset
    store.sessionsClear();
    store.db.exec("COMMIT");
  } catch (err) {
    store.db.exec("ROLLBACK");
    throw err;
  }
}

export class Auth {
  constructor({ cfg, store, log = () => {} }) {
    this.cfg = cfg;
    this.store = store;
    this.log = log;
    const { proxies, bad } = Proxies.parse(cfg.trustedProxies);
    this.proxies = proxies;
    if (bad.length) log("signin", `TRUSTED_PROXIES entries ignored (not an IP or CIDR): ${bad.join(", ")}`);
    this.limiter = new Limiter();
    // The code goes to the log only (S-SETUP-3); no method returns it (S-SETUP-8).
    this.setup = new SetupCode((code) => log("signin", `First sign-in: setup code ${code} for user "${this.user}". Open the web page from your local network and enter it with a new password. A restart makes a new code.`), { start: false });
    this.ready = this.#init();
    this.ready.catch(() => {}); // seen where it is awaited (requests, the start-up log); a store closed early is not a crash
  }

  /** The account's user name, read from storage each time (reset-password may change it). */
  get user() {
    return this.store.kvGet("authUser") ?? newAccountName(this.cfg);
  }

  /** Reports whether the account has a password (read from storage, never cached: S-SETUP-7). */
  claimed() {
    return this.store.kvGet("authHash") != null;
  }

  /** Makes and logs a setup code if the account has no password and none is waiting (S-SETUP-7). */
  ensure() {
    if (this.#ready && !this.claimed()) this.setup.ensure();
  }

  #ready = false; // set once the old login is imported, so no code is logged for an install that keeps its password

  async #init() {
    const { cfg, store } = this;
    if (store.kvGet("authVersion") == null) {
      // First start after 0.15: before, the web page used Basic auth with UI_USER (default admin) and UI_PASSWORD, or
      // a password Throttlearr generated and kept in plain text in kv uiPassword and web-login.txt. The generated one
      // is kept: it is hashed with argon2id once and the plain copies are deleted. UI_PASSWORD is never made into a
      // password (AoN Sign-In S-ACCT-5: it sits in plain text in the container settings); without a generated
      // password the account is claimed with the setup code. 0.16.0 to 0.17.0 still imported UI_PASSWORD; the check
      // below clears such a password while the variable is still set.
      const legacy = store.kvGet("uiPassword");
      if (legacy && !this.claimed()) {
        store.kvSet("authHash", await hashPassword(legacy)); // no policy check: it is an existing password (S-PASS-4 is for new ones)
        store.kvSet("authUser", (cfg.uiUser || "").trim() || "admin");
        this.log("signin", `Web page login moved to the AoN sign-in: user "${this.user}" keeps its generated password, now stored as an argon2id hash. Remove UI_USER from the container settings.`);
      }
      store.kvDelete("uiPassword");
      try {
        if (cfg.configDir && cfg.configDir !== ":memory:") rmSync(join(cfg.configDir, LEGACY_LOGIN_FILE), { force: true });
      } catch (err) {
        this.log("signin", `could not delete the old ${LEGACY_LOGIN_FILE} (${err.code}); delete it by hand, its password is no longer used`);
      }
      if (store.kvGet("authUser") == null) store.kvSet("authUser", newAccountName(cfg));
      store.kvSet("authVersion", "1");
    }
    if (cfg.uiPassword) {
      // S-ACCT-5: UI_PASSWORD sits in plain text in the container settings. While it is set and still opens the
      // account, the password is cleared at every start (the setup code in the log claims the account again) and
      // sessions end. A password changed since then is kept. A new password is never made from it.
      const stored = store.kvGet("authHash");
      if (stored != null && (await verify(cfg.uiPassword, stored)).ok) {
        store.db.exec("BEGIN IMMEDIATE");
        try {
          if (store.kvGet("authHash") === stored) {
            store.kvDelete("authHash");
            store.sessionsClear();
          }
          store.db.exec("COMMIT");
        } catch (err) {
          store.db.exec("ROLLBACK");
          throw err;
        }
        this.log("signin", `The password of "${this.user}" is still the UI_PASSWORD value, so it is cleared: anyone who can read the container settings could sign in. Claim the account with the setup code below, and remove UI_PASSWORD from the container settings.`);
      } else {
        this.log("signin", this.claimed()
          ? "UI_PASSWORD is no longer read. Sign in with the account's password, and remove UI_PASSWORD from the container settings."
          : "UI_PASSWORD is no longer read: claim the account with the setup code below, and remove UI_PASSWORD from the container settings.");
      }
    }
    // While nobody has claimed the account, its name follows AUTH_USERNAME.
    if (!this.claimed()) store.kvSet("authUser", newAccountName(cfg));
    this.#ready = true;
    this.ensure();
  }

  /** Client address and "local" for a request (section 5 of the spec). */
  client(req) {
    return this.proxies.clientOf(fromNode(req));
  }

  /** Applies S-CSRF-4, 1, 2 to a cookie-authenticated write. */
  checkWrite(req) {
    return this.proxies.checkWrite(fromNode(req));
  }

  #token(req) {
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
    }
    return "";
  }

  /** The signed-in session of a request, or null. */
  session(req) {
    const token = this.#token(req);
    if (!token || !this.claimed()) return null;
    const hash = hashToken(token);
    const s = this.store.sessionGet(hash);
    if (!s || s.expires <= Date.now() || s.user !== this.user) return null;
    return { user: s.user, hash };
  }

  #start(req) {
    const token = newToken(); // a new token at every sign-in (S-SESS-5)
    const now = Date.now();
    this.store.sessionsPrune(now);
    this.store.sessionAdd(hashToken(token), this.user, now, now + SESSION_MAX_AGE * 1000);
    return sessionCookie(COOKIE, token, this.proxies.isHttps(fromNode(req)), SESSION_MAX_AGE);
  }

  /** Clears the cookie in the browser. */
  clearCookie(req) {
    return sessionCookie(COOKIE, "", this.proxies.isHttps(fromNode(req)), 0);
  }

  /** Sign-in with user name and password. Resolves to a Set-Cookie value; throws an Error with .status on failure. */
  async signIn(req, username, password) {
    username = String(username ?? "").trim();
    password = String(password ?? "");
    const { client } = this.client(req);
    const key = limitKey(client, username);
    if (this.limiter.blocked(key)) {
      this.log("signin", `sign-in refused for "${username}" from ${client}: too many tries`);
      throw fail(429, "Too many tries. Wait 15 minutes.");
    }
    const stored = this.store.kvGet("authHash");
    let ok = false;
    let needsRehash = false;
    if (stored && username === this.user) ({ ok, needsRehash } = await verify(password, stored));
    else await verifyDummy(password); // same time for an unknown user (S-PASS-5)
    if (!ok) {
      this.limiter.fail(key);
      this.log("signin", `sign-in failed for "${username}" from ${client}: ${stored ? "wrong user or password" : "no password set yet"}`);
      throw fail(401, "Wrong user name or password."); // never says which (S-RATE-3)
    }
    // Older format or weaker settings: hash again with the current ones (S-PASS-3), unless it changed meanwhile.
    if (needsRehash && this.store.kvGet("authHash") === stored) this.store.kvSet("authHash", await hashPassword(password));
    this.limiter.success(key);
    this.log("signin", `signed in: "${username}" from ${client}`);
    return this.#start(req);
  }

  /** First sign-in with the setup code (S-SETUP-*). Resolves to a Set-Cookie value; throws an Error with .status. */
  async claim(req, code, password, repeat) {
    this.ensure();
    const { client, local } = this.client(req);
    const user = this.user;
    if (this.claimed()) throw fail(409, "The account already has a password. Sign in instead.");
    // Local is required but never enough on its own (S-SETUP-6): the code is checked too.
    if (!local) {
      this.log("signin", `first sign-in refused for "${user}" from ${client}: not on the local network`);
      throw fail(403, "The first sign-in works only from your local network.");
    }
    const key = limitKey(client, user);
    if (this.limiter.blocked(key)) throw fail(429, "Too many tries. Wait 15 minutes.");
    password = String(password ?? "");
    let ok;
    try {
      ok = await this.setup.use(String(code ?? ""), async () => {
        if (password !== String(repeat ?? "")) throw fail(400, "The two passwords are not the same.");
        const bad = checkPolicy(password);
        if (bad) throw fail(400, `Password: ${bad.message}.`);
        if (this.cfg.uiPassword && password === this.cfg.uiPassword) {
          throw fail(400, "Choose a password other than the UI_PASSWORD value, and remove UI_PASSWORD from the container settings."); // S-ACCT-5
        }
        const hash = await hashPassword(password);
        if (this.claimed()) throw fail(409, "The account already has a password. Sign in instead.");
        this.store.kvSet("authHash", hash);
      });
    } catch (err) {
      if (err instanceof SetupBusyError) throw fail(409, "Another first sign-in is running. Try again.");
      throw err; // a bad new password keeps the code and is not a wrong try (S-SETUP-9)
    }
    if (!ok) {
      this.limiter.fail(key);
      this.log("signin", `first sign-in failed for "${user}" from ${client}: wrong setup code`);
      throw fail(400, "Wrong setup code. It is in the container log; after 5 wrong tries a new one is logged.");
    }
    this.limiter.success(key);
    this.log("signin", `first sign-in: "${user}" set a password from ${client}`);
    return this.#start(req);
  }

  /** Ends the request's session. */
  signOut(req) {
    const s = this.session(req);
    if (s) this.store.sessionDelete(s.hash);
  }

  /** Changes the password; ends every other session of the user (S-SESS-4). */
  async changePassword(req, s, current, password, repeat) {
    const { client } = this.client(req);
    const key = limitKey(client, s.user);
    if (this.limiter.blocked(key)) throw fail(429, "Too many tries. Wait 15 minutes.");
    const stored = this.store.kvGet("authHash");
    const { ok } = await verify(String(current ?? ""), stored ?? "");
    if (!ok) {
      this.limiter.fail(key);
      this.log("signin", `password change failed for "${s.user}" from ${client}: wrong current password`);
      throw fail(400, "The current password is wrong.");
    }
    password = String(password ?? "");
    if (password !== String(repeat ?? "")) throw fail(400, "The two new passwords are not the same.");
    const bad = checkPolicy(password);
    if (bad) throw fail(400, `New password: ${bad.message}.`);
    this.store.kvSet("authHash", await hashPassword(password));
    this.store.sessionsClear(s.hash);
    this.limiter.success(key);
    this.log("signin", `password changed for "${s.user}" from ${client}; other sessions ended`);
  }
}
