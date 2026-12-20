# aon-signin (vendored)

Copy of the Node module from the private repo `aon082910/aon-signin`, AoN Sign-In Spec 1.0.1
(tag `v1.0.1`, commit `92eb229`). Files: `node/*.js` (not `package.json`) and
`conformance/cases.json` (as `testdata/cases.json`). Copy the module and `cases.json` in again
together: the tests fail on a `cases.json` from another version.

The first commit that added these files (`Vendor aon-signin v1.0.1 ...`) changed only the
two-line header. Throttlearr then changed two files, because it has no npm dependencies:

| File | Change | Why |
|---|---|---|
| `hash.js` | argon2id from `node:crypto` (`crypto.argon2`, Node 24.7+) instead of `@node-rs/argon2`; bcrypt from `./bcrypt.js` instead of the `bcryptjs` package | No native module and no `npm ci` in the image or CI. Same PHC strings: every `cases.json` hash case passes, including the Authelia argon2id vectors. |
| `signin.test.js` | The weak-hash test builds its `m=8192` argon2id hash with `node:crypto` | It imported `@node-rs/argon2` directly. |
| `bcrypt.js` (new) | `bcryptjs` 3.0.3 `index.js`, unchanged under a header (BSD-3-Clause licence kept in the file) | Pure JavaScript; only for bcrypt hashes (`$2a$`, `$2b$`, `$2y$`, S-PASS-2). Throttlearr never stored any, but the shared cases test them. |

All other files are byte-for-byte the tag plus the header. `npm test` runs `signin.test.js`
(all shared cases plus the module's unit tests) with the app's tests.

Node floor: `crypto.argon2` arrived in Node 24.7.0 (checked: `node:24.6-alpine` has no
`crypto.argon2`, `node:24.7-alpine` has it). It prints no experimental warning there.
