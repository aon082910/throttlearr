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
2. Open `http://<server>:8085/` from your local network. The first time, it asks for a setup code: it is in the container log (Unraid: Docker, Throttlearr, Logs; elsewhere `docker logs throttlearr`). Enter it with a password of at least 12 characters; the user is `aon0829` (or `AUTH_USERNAME`). Copy the API key under *Connect your apps*. See [Web page sign-in](#web-page-sign-in).
3. In Sonarr/Radarr, edit your SABnzbd download client to use Throttlearr's host, port and that key.

Tip: turn on **Dry run** first. Nothing is held, but the log shows what would have been.

## Main settings

All settings are environment variables (template fields on Unraid). `0` means no limit.

| Variable | Default | What it does |
|---|---|---|
| `UPSTREAM_URL`, `UPSTREAM_API_KEY` | required | Your real SABnzbd |
| `UPSTREAM_TYPE` | `sabnzbd` | `nzbget` puts NZBGet behind Throttlearr instead (the apps still add a *SABnzbd* client pointing at Throttlearr). NZBGet logs in with `UPSTREAM_USER` and `UPSTREAM_PASSWORD`; no API key needed |
| `FAILOVER_URL` | off | A second download client. When the first has been unreachable for `FAILOVER_AFTER_MIN` (default 5) minutes, new jobs go to this one; its jobs show in the same queue and history |
| `FAILOVER_TYPE`, `FAILOVER_API_KEY`, `FAILOVER_USER`, `FAILOVER_PASSWORD` | `sabnzbd` | Type and login of the second client, as for the first |
| `NNTP_HOST`, `NNTP_PORT`, `NNTP_SSL`, `NNTP_USER`, `NNTP_PASSWORD` | off, `563`, `on` | The news server for `ARTICLE_CHECK` (the same account SABnzbd uses). Throttlearr opens one connection at a time, for a few seconds, so leave one free under the account's limit |
| `ARTICLE_SAMPLE` | `20` | Posts looked up per NZB for the article check |
| `SEERR_URL`, `SEERR_API_KEY` | off | Seerr (Overseerr, Jellyseerr): held jobs for titles someone requested there go first. Needs the apps set, to know what each job is for |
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
| `RADARR_URL`, `RADARR_API_KEY` | none | Radarr: name check for held movie grabs, and replacing refused grabs |
| `SONARR_URL`, `LIDARR_URL`, `WHISPARR_URL` (each with `_API_KEY`) | none | Replacing refused grabs for that app |
| `REPLACE_REFUSED` | `on` | A refused grab is replaced: the app that grabbed it is asked for its search results and the first release it accepts that Throttlearr would not refuse is grabbed through the app |
| `TORRENT_UPSTREAM_URL` | (empty) | A torrent client with the qBittorrent API (rdt-client, qBittorrent). Set: Throttlearr answers the qBittorrent API on `/api/v2` too; in the app, add a qBittorrent client pointed at Throttlearr with Throttlearr's API key as the password. With `TORRENT_MAX_ACTIVE` set, new torrents are held while the client is full. With `NAME_CHECK=reject` every new torrent is held for the name and language check first; a refused one is removed through the app (blocklisted, searched again) and never reaches the client. See `docs/torrent-gate.md` |
| `TORRENT_MAX_ACTIVE` | `0` | Torrents still downloading in the torrent client before new ones are held (as queued, in order). `0` holds nothing. A debrid plan caps active torrents: set this at or under that cap |
| `TORRENT_UPSTREAM_USER` / `TORRENT_UPSTREAM_PASSWORD` | (empty) | Login for that torrent client. Never shown or exported |
| `LANGUAGE_CHECK` | `on` | With `NAME_CHECK` on: a held movie or TV grab must have English or the title's original language, as the app reads it from the name (`GERMAN.DL` passes, `GERMAN` or `ITA` alone does not). `off` turns this part off |
| `MEDIA_CHECK` | `warn` | Probes a finished SABnzbd download before the app imports it: one audio track must be English, the original language, or untagged; an untagged TV episode must not be far longer than listed. `warn` reports, `reject` reports the download failed (at most 3 times a day for one title), `off` turns it off. Needs an app set and SABnzbd's completed folder mapped read only to `DOWNLOAD_PATH` (`/downloads`) |
| `WEEKLY_SUMMARY` | `on` | `on` = every Sunday at 09:00 a summary of the week (sent, refused, replaced, the worst indexers) goes to the event log and `WEBHOOK_URL` |
| `ARTICLE_CHECK` | `off` | Before a held NZB is sent, look up a sample of its posts on the news server (`NNTP_HOST`, one connection). `reject` refuses a release whose sample is a quarter or more gone, and the app grabs another; `warn` only notes it |
| `BACKLOG_AUTO` | `off` | `safe` = every night at 04:00 the backlog is scanned and the jobs in no English or original language, with missing articles, and duplicates are removed through the apps. Bad names and already-have-file jobs are never removed automatically |
| `SPEED_ALERT_MIN` | `15` | Minutes SABnzbd must stay under `SPEED_ALERT_MBS` before the alert |
| `SPEED_ALERT_MBS` | `0` | Alert when SABnzbd downloads slower than this many MB/s for `SPEED_ALERT_MIN` minutes while it has work and is not paused (0 = off). Goes to the event log and `WEBHOOK_URL` |
| `FAIR_SHARE` | `on` | `on` = among held jobs of the same priority, the categories (movies, tv, ...) take turns, so a big backlog in one category does not hold up the others |
| `SIZE_CHECK` | `reject` | With the name check lookup: a held grab whose NZB holds less than half the size the indexer listed for it (an incomplete NZB) is refused (`reject`, replaced like other refusals) or noted (`warn`). Real grabs hold 83-100% (the rest is repair data) |
| `STUCK_HOURS` | `0` | A job sent to SABnzbd with no progress for this many hours, while SABnzbd downloaded at least 1 GB of other jobs meanwhile, is deleted there and reported failed to the app (it blocklists it and searches again). `0` = off |
| `DROP_SUPERSEDED` | `on` | `on`: when the app grabs the same movie or episode again while an older grab of it is still held here (the app picked a better release), the older one is dropped. Needs the app set (name check lookup) |
| `NAME_CHECK` | `warn` | `warn` marks a held grab whose name does not match the movie Radarr grabbed it for (or fails the language check); `reject` refuses it (Radarr blocklists it and searches again); `off` |
| `PORT` | `8085` | Web page and API |
| `PUID` / `PGID` | `99` / `100` | File ownership |

The name check reads the "grabbed" record Radarr keeps for each held job and compares the release name (title and year) with the movie's title and original title. It catches another film with the same name, a remake from another year, and releases named in another language. It only sees jobs that are held: a grab sent straight to SABnzbd is not checked. If Radarr cannot be reached, nothing waits for it.

When a grab is refused (NZB checks or name check) and the app that grabbed it is set, Throttlearr keeps the refused job (it is never sent) and asks that app for its own search results for the same movie, episode, season or album. The first release the app accepts, that is usenet, is not a name refused before, and passes the name check, is grabbed through the app, so the app tracks and imports it as usual. Only then is the refused job reported failed, so the app blocklists it. At most 3 replacements a day per movie, episode, season or album. If no app knows the grab or nothing passes, the refused job is reported failed as before and the app's own "redownload failed" search takes over.

The limits can also be changed on the web page; those changes apply at once, survive restarts, can be reset to the variables, and can be exported and imported as a file. More options (NZB checks, checking NZBs sent as links, sign-in, held-job timeout) are in the template. Health and Prometheus metrics are at `/health` and `/metrics`.

## Web page sign-in

The web page (and its `/_/` API) needs a signed-in session. The apps' API is not affected: `/api`, `/sabnzbd/api` and
the qBittorrent front `/api/v2` keep using Throttlearr's API key, and `/health` and `/metrics` stay open. Sign-in follows
the AoN Sign-In Spec 2.0.1 (vendored in `src/lib/aon-signin`): argon2id password hash, a random session token in an
`HttpOnly`, `SameSite=Lax` cookie (only its SHA-256 is stored), 10 failed tries per address and user block that pair
for 15 minutes, and writes from another site are refused. Answers send `Referrer-Policy: same-origin`, so saves also
work from a plain `http://<LAN address>`. The second step with an authenticator app and single sign-on of Spec 2.0 are
not part of Throttlearr (one account).

| Variable | Default | What it does |
|---|---|---|
| `AUTH_USERNAME` | `aon0829` | The user name of a new account (and of the account after `reset-password`). Once a password is set, the name is kept in the database: changing this variable later does not rename it |
| `TRUSTED_PROXIES` | (empty) | Comma list of IPs or CIDRs of reverse proxies whose `X-Forwarded-For` / `X-Forwarded-Proto` headers are believed. Empty trusts nobody. Add your proxy's or cloudflared's container address here if you want the cookie marked `Secure` behind HTTPS and the real client address in the log. Do not guess it: read it from `docker network inspect` |

**First sign-in.** With no password set, Throttlearr logs a one-time setup code at start (and again after 5 wrong
tries, a restart or `reset-password`). It is never shown on a web page. The first sign-in works only from your local
network: a request that arrives with forwarding headers from a proxy that is not in `TRUSTED_PROXIES` (a Cloudflare
tunnel, a reverse proxy on the same host) is never local, even though it comes from 127.0.0.1 or 172.17.x.

**Forgot the password.** Run `docker exec <container> throttlearr reset-password` (Unraid: the container's console,
then `throttlearr reset-password`). It clears the password, signs every browser out and gives the account the name in
`AUTH_USERNAME`. Within 30 seconds the container log shows a new setup code. The command runs as `PUID:PGID`, so the
database keeps its owner.

**Behind a tunnel or proxy.** Keep the public host name: cloudflared does this by default (do not set an "HTTP Host
Header" override). Otherwise every sign-in and save fails with 403.

**Set `TRUSTED_PROXIES` behind a tunnel or reverse proxy.** Put the proxy's address (for example the cloudflared
container's) in `TRUSTED_PROXIES`; the default is empty, which trusts no proxy. Without it, every visitor shares the
proxy's address. Since AoN Sign-In 2.1.0 (rule S-RATE-4), 50 failed sign-ins from one address within 15 minutes block
that address for every user name, the owner included, for up to 15 minutes. Behind an untrusted proxy that means 50
failures by anyone lock everybody out. With `TRUSTED_PROXIES` set, each visitor is counted by their own address.

**Upgrading from 0.15 or older.** A password Throttlearr generated (the one in `web-login.txt`) keeps working: on the
first start it is stored as an argon2id hash for the same user (`UI_USER`, or `admin`) and the plain-text copies are
deleted. A password you set with `UI_PASSWORD` is not carried over, because it sits in plain text in the container
settings: the log shows a setup code instead, and you choose a new password from your local network (the account is
then named `AUTH_USERNAME`, `aon0829`). Remove `UI_USER` and `UI_PASSWORD` from the container settings. While
`UI_PASSWORD` is still set, every start checks it: if it still opens the account (0.16.0 to 0.17.0 carried it over),
that password is cleared and the log shows a setup code. A password you changed on the web page is kept. The first
sign-in refuses the `UI_PASSWORD` value as the new password. Browser Basic auth is gone, so scripts that called `/_/...` with Basic auth must sign in first
(`POST /_/auth/signin` with JSON `{"username","password"}`, then send the cookie). To move to `aon0829`, run
`reset-password` and claim with the setup code. Going back to 0.15 after that start: 0.15 cannot read the new hash and
makes a new generated password in `web-login.txt` (the old one is gone); copy `throttlearr.db`, `throttlearr.db-wal`
and `throttlearr.db-shm` first if you may want to go back.

## Send order

Held jobs go out in this order: a manual **Move up** first, then titles requested in Seerr (`SEERR_URL`), then the
priority the app gave the grab, then the oldest. New releases already go first through the apps' own setting: in
Radarr and Sonarr, the SABnzbd client's "Recent Priority" (High) and "Older Priority" (Low). With `FAIR_SHARE=on`
(the default) the categories take turns among jobs of the same priority, so a big TV backlog does not hold up movies.

## Indexer report

With the apps set (`RADARR_URL` and the like), the web page's **Indexers and release groups** card shows, for the
last 30 days of the apps' own history, how many grabs each indexer and release group gave, how many failed in the
download client, and how many Throttlearr refused (name, language, size, bad NZB). A high "bad" share is worth a
lower indexer priority or a block in Prowlarr. It is read-only, runs a few minutes after start and then twice a day
(**Refresh now** runs it at once), and the full result is at `/_/report.json`.

## SABnzbd backlog scan

The web page's **SABnzbd backlog** card looks over every job in SABnzbd, also the ones that never went through
Throttlearr, and sorts out the ones not worth downloading:

- **No app tracks it**: no app has it in its queue, so nothing would import it (only in categories an app tracks).
- **No English or original language**: the language check refuses it.
- **Name is for another title or year**: the name check refuses it. Look first: a title in another language can be the same film.
- **Missing articles**: started, but 10% or more of it is gone from the news servers, so it cannot finish.
- **Same movie or episode as another job**: the job furthest along is kept.
- **App already has a file**: may be an upgrade the app wants.

The scan changes nothing. Each kind is removed only when you press its button: through the app (so it forgets it
too; bad names, languages and missing articles are blocklisted) or, for untracked jobs, in SABnzbd. Only for
missing articles does the app search again. The full result is at `/_/backlog.json`.

With `BACKLOG_AUTO=safe` this runs by itself every night at 04:00: a scan, then the language, missing-articles and
duplicate jobs are removed. Bad names and already-have-file jobs always wait for you.

## Help

[Open an issue](https://github.com/aon082910/throttlearr/issues). MIT licensed.
