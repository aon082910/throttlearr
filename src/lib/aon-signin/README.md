# aon-signin (vendored)

Copy of the Node module from the private repo `aon082910/aon-signin`, AoN Sign-In Spec 2.1.0
(tag `v2.1.0`, commit `b038548`). Files: `node/*.js` (not `package.json`) and
`conformance/cases.json` (as `testdata/cases.json`). Copy the module and `cases.json` in again
together: the tests fail on a `cases.json` from another version.

Since 1.0.2 the module itself takes argon2id from `node:crypto` on Node 24.7+ and loads its packages
lazily, so Throttlearr's own `crypto.argon2` change from 1.0.1 is no longer needed. One change from
the tag remains, because Throttlearr has no npm dependencies:

| File | Change | Why |
|---|---|---|
| `hash.js` | bcrypt loads from `./bcrypt.js` (`import('./bcrypt.js')`) instead of the `bcryptjs` package; header comment says so | No `npm ci` in the image or CI. |
| `bcrypt.js` (Throttlearr's own) | `bcryptjs` 3.0.3 `index.js`, unchanged under a header (BSD-3-Clause licence kept in the file) | Pure JavaScript; only for bcrypt hashes (`$2a$`, `$2b$`, `$2y$`, S-PASS-2). Throttlearr never stored any, but the shared cases test them. |

All other files are byte-for-byte the tag plus the header. `npm test` runs `signin.test.js`
(all shared cases plus the module's unit tests) with the app's tests.

Node floor: `crypto.argon2` arrived in Node 24.7.0 (checked: `node:24.6-alpine` has no
`crypto.argon2`, `node:24.7-alpine` has it). It prints no experimental warning there.

Not vendored from 2.1.0: `sso.js`, `seal.js`, `sso.test.js` (Throttlearr has one account, no single sign-on and no
second step). The one change a copy gets from 2.1.0 is the address cap in `limit.js` (S-RATE-4): 50 failed sign-ins
from one address in 15 minutes block that address. Behind a proxy, set `TRUSTED_PROXIES` (see the root README).
