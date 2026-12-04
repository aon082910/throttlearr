# Throttlearr

A gate between your *arr apps and SABnzbd. Sonarr, Radarr, Lidarr and Readarr talk to Throttlearr as if it were SABnzbd. It holds the grabs in its own queue and hands them to the real SABnzbd only when your rules say there's room.

Why you'd want it:

- **No more queue floods.** One "search all missing" can dump thousands of jobs into SABnzbd. Throttlearr releases them gradually, oldest first, so the apps don't time out or re-grab.
- **Bad releases get caught early.** It looks inside the NZB first, and anything that's only a program, repair data or a sample clip is reported back as failed, so your app blocklists it and tries another.
- **Easy to step around.** One switch (fail open) passes everything straight through.

It doesn't download, search for or provide any content. It only controls the pace of work between your apps and your download client.

Image: [allornothing/throttlearr](https://hub.docker.com/r/allornothing/throttlearr) · Source: [aon082910/throttlearr](https://github.com/aon082910/throttlearr)

## Install

**Unraid:** search **Throttlearr** in Apps. **Anywhere else:** use `docker-compose.example.yml`.

Then:

1. Set `UPSTREAM_URL` and `UPSTREAM_API_KEY` to your real SABnzbd.
2. Open `http://<server>:8085/` and log in as `admin` with the password printed in the container log (or set `UI_USER`/`UI_PASSWORD`). Copy the API key under *Connect your apps*.
3. In Sonarr/Radarr, edit your SABnzbd download client to use Throttlearr's host, port and that key.

Tip: turn on **Dry run** first. Nothing is held, but the log shows what would have been.

## Main settings

All settings are environment variables (template fields on Unraid). `0` means no limit.

| Variable | Default | What it does |
|---|---|---|
| `UPSTREAM_URL`, `UPSTREAM_API_KEY` | required | Your real SABnzbd |
| `MAX_ACTIVE` | `3` | Most jobs SABnzbd may hold at once |
| `COUNT_MODE` | `all` | `own` = count only jobs sent through Throttlearr (use when SABnzbd already has a backlog) |
| `SEND_PRIORITY` | app's | `high` makes Throttlearr's jobs download before a backlog (use with `COUNT_MODE=own`) |
| `MAX_ACTIVE_GB` | `0` | Cap on total GB still to download |
| `ADDS_PER_HOUR` | `0` | Cap on jobs sent per hour |
| `SCHEDULE` | any time | Allowed hours, e.g. `mon-fri 21:00-07:00` |
| `MIN_FREE_GB` | `0` | Stop releasing when free space gets low |
| `CATEGORY_LIMITS` | none | Jobs per category, e.g. `tv=10, movies=5` |
| `WEBHOOK_URL` | none | Discord (or any JSON) webhook for alerts |
| `ALERT_HELD` | `0` | Alert once when this many jobs are held |
| `RADARR_URL`, `RADARR_API_KEY` | none | Turns on the name check for held movie grabs |
| `NAME_CHECK` | `warn` | `warn` marks a held grab whose name does not match the movie Radarr grabbed it for; `reject` refuses it (Radarr blocklists it and searches again); `off` |
| `PORT` | `8085` | Web page and API |
| `PUID` / `PGID` | `99` / `100` | File ownership |

The name check reads the "grabbed" record Radarr keeps for each held job and compares the release name (title and year) with the movie's title and original title. It catches another film with the same name, a remake from another year, and releases named in another language. It only sees jobs that are held: a grab sent straight to SABnzbd is not checked. If Radarr cannot be reached, nothing waits for it.

The limits can also be changed on the web page; those changes apply at once, survive restarts, can be reset to the variables, and can be exported and imported as a file. More options (NZB checks, checking NZBs sent as links, UI login, held-job timeout) are in the template. Health and Prometheus metrics are at `/health` and `/metrics`.

## Help

[Open an issue](https://github.com/aon082910/throttlearr/issues). MIT licensed.
