# Throttlearr

A gate between your *arr apps and SABnzbd. Sonarr, Radarr, Lidarr and Readarr think they are talking to SABnzbd; Throttlearr keeps every grab in its own queue and hands them to the real SABnzbd only when your rules say there is room.

```
Sonarr / Radarr / Lidarr / Readarr
              │   (SABnzbd API)
              ▼
        ┌─────────────┐   rules: max jobs, GB left, adds/hour,
        │ Throttlearr │   hours, free disk · NZB checks
        └─────────────┘
              │   (SABnzbd API, a few jobs at a time)
              ▼
           SABnzbd
```

## Why

Sonarr and Radarr have no limit on how many jobs they push into a download client. One "search all missing" can put thousands of jobs in SABnzbd (one real queue hit 4,103 jobs and crawled at about 16 KB/s). Nothing checks a release before it starts either, so junk is found only after the download.

Throttlearr fixes both:

- **Holds and releases.** New grabs go straight through while SABnzbd has room. When it does not, they wait here and are released oldest first as space opens up. Held jobs appear in your app as *Queued*, so the app does not time out, re-grab or blocklist them.
- **Checks the NZB first.** A release that holds a program, only repair data and text, or only a sample clip never reaches SABnzbd. The app is told the download *failed* with the reason, so it blocklists that release and searches for another.
- **Stays out of the way.** One switch (*fail open*) sends everything straight through. If Throttlearr or SABnzbd is down, grabs are kept and sent when it is back.

It does not download, search for or provide any content. It only controls the order and pace in which your existing apps hand work to your existing download client.

## Quick start

1. Install it (Unraid: search **Throttlearr** in Apps; anywhere else use [`docker-compose.example.yml`](docker-compose.example.yml)).
2. Set **SABnzbd URL** and **SABnzbd API Key**. Start the container.
3. Open `http://<server>:8085/`. Copy the **API key** shown under *Connect your apps*.
4. In Sonarr/Radarr, add (or edit) a **SABnzbd** download client: host and port of Throttlearr, that API key, your usual category. Do not point it at SABnzbd any more.
5. Try a "search all missing" on something small. SABnzbd should never hold more than your limit; the rest shows as *Held* on the web page.

Tip: turn on **Dry run** first. Nothing is held, but the event log shows what would have been.

## Settings

All settings are environment variables (on Unraid they are fields in the template). Limits are read at start-up; the three switches on the web page are saved and survive restarts. `0` means "no limit".

| Variable | Default | What it does |
|---|---|---|
| `UPSTREAM_URL` | required | Your real SABnzbd, e.g. `http://192.168.1.10:8080` |
| `UPSTREAM_API_KEY` | required | SABnzbd's API key |
| `API_KEY` | generated | The key your apps use with Throttlearr. Blank: one is generated and shown on the web page |
| `MAX_ACTIVE` | `3` | Most jobs SABnzbd may hold. Counts jobs Throttlearr did not add too, which is what fills SABnzbd |
| `MAX_ACTIVE_GB` | `0` | Cap on total GB still to download. An empty SABnzbd always takes one job, so a huge release is never stuck for ever |
| `ADDS_PER_HOUR` | `0` | Cap on jobs sent per hour (some providers limit adds) |
| `SCHEDULE` | any time | Allowed hours, server local time: `mon-fri 21:00-07:00; sat,sun 00:00-00:00`. An end before the start runs past midnight; `00:00-00:00` is the whole day |
| `MIN_FREE_GB` | `0` | Stop releasing when free space would drop below this. Mount SABnzbd's download folder read-only at `/downloads` (or set `DOWNLOAD_PATH`) |
| `MAX_HELD_HOURS` | `72` | A job held longer is dropped and reported as failed so the app searches again. `0` = never |
| `BYPASS_FORCE` | `true` | Jobs sent with SABnzbd's *Force* priority are never held |
| `INSPECT` | `true` | Look inside NZB files before release |
| `MIN_NZB_MB` | `0` | Refuse NZBs whose video/archives add up to less than this |
| `REJECT_PASSWORDED` | `false` | Refuse NZBs that say they are password protected |
| `UI_USER` / `UI_PASSWORD` | off | Put the web page behind a login (the apps' API is not affected) |
| `DRY_RUN` | `false` | Never hold; only log what would have been held |
| `FAIL_OPEN` | `false` | Start in pass-through mode |
| `PORT` | `8085` | Listen port |
| `TICK_SECONDS` | `30` | How often held jobs are checked for release |
| `PUID` / `PGID` / `TZ` | `99` / `100` / – | User, group and time zone |

Held jobs go in order: moved up by hand, then SABnzbd priority (High before Normal), then oldest first. Throttlearr does not know what a job is *for*, so it cannot put a film ahead of an old episode on its own; use SABnzbd priorities in the app if you want that.

## Web page, health and metrics

- `/` shows SABnzbd's state, what is held and why, what was refused, and the event log. Buttons: **Release now**, **Move up**, **Remove**. Anyone on your network who can reach the page can use them, so use `UI_USER`/`UI_PASSWORD` or keep it off the internet. Do not expose it publicly.
- `/health` returns `{"status":"ok", ...}` while Throttlearr itself works. A SABnzbd outage shows in the body and does not fail the check, so Docker does not restart a gate for a problem it cannot fix.
- `/metrics` is Prometheus text: held jobs, SABnzbd up/down, active jobs, bytes left, adds in the last hour.

## What works today (0.1)

- SABnzbd in front (what the apps see) and behind (the real client). Calls handled: `addfile`, `addurl`, `queue` (list, delete, pause, resume, priority), `history` (list, delete). `version`, `get_config`, `get_cats`, `fullstatus` and anything else pass straight through to SABnzbd.
- The same id from start to finish: a held job gets an id from Throttlearr; after release SABnzbd gives it another; Throttlearr swaps them in both directions, so the app sees one id for the whole life of the job.

Not yet:

- **qBittorrent / rdt-client** emulation (planned for 0.2).
- Asking Sonarr/Radarr what a grab was *for* (name matching), the news-server availability check, and per-title limits.
- It has been tested against a pretend SABnzbd in the automated tests. Run it on your own stack for a week before relying on it, with fail-open as your safety net.

## How it is built (and why)

- **Node 22, zero dependencies.** `fetch`, `FormData`, `http` and SQLite (`node:sqlite`) are all built in, so there is nothing to compile, nothing to keep patched and the image is tiny.
- **`src/rules.js` is pure.** No database, no clock, no network: everything is passed in. That is why the midnight and limit cases are cheap to test.
- **The queue lives in SQLite.** A held job's NZB is a file beside the database. A restart loses nothing. A job moves `held → releasing → released` with a compare-and-set, so it can never be sent twice, and a crash mid-release is sorted out by checking SABnzbd's queue on the next pass.
- **One decision at a time.** New grabs and the release pass go through a single queue, so two grabs arriving together cannot both see the same free slot.
- **Held jobs report as `Queued`**, never `Paused` or `Failed`, because that is what keeps the apps patient.
- **`/src/nzb.js`** is the NZB inspector from AoNarr's built-in Throttlearr, so both behave the same.

```
src/config.js    environment -> settings, schedule parser
src/rules.js     the rules (pure)
src/nzb.js       NZB parsing and verdicts
src/store.js     SQLite state
src/upstream.js  client for the real SABnzbd
src/engine.js    hold / release decisions
src/sab.js       the SABnzbd API the apps see
src/server.js    HTTP: /api, web page, /health, /metrics
web/index.html   the page
test/            unit tests + end-to-end tests against a fake SABnzbd
```

## Develop

```bash
npm test          # Node 22.13 or newer; no install step
UPSTREAM_URL=http://localhost:8080 UPSTREAM_API_KEY=xxx CONFIG_DIR=./config node src/index.js
docker build -t throttlearr .
```

## License

MIT. See [LICENSE](LICENSE).
