# Torrent gate (qBittorrent front)

Throttlearr answers the qBittorrent Web API (v2) on `/api/v2/...`, in front of a torrent client that speaks it
(rdt-client for TorBox or Real-Debrid, or qBittorrent itself). Off unless `TORRENT_UPSTREAM_URL` is set.

## What the apps call (read from Radarr `develop`, `Download/Clients/QBittorrent`)

- `auth/login` (form `username`, `password`; cookie `SID`), or `Authorization: Bearer <key>` when an API key is set.
- `app/webapiVersion`, `app/version`, `app/preferences`.
- `torrents/info?category=X`, `torrents/properties?hash=`, `torrents/files?hash=`.
- `torrents/add`: `urls=` for a magnet link, or a `torrents` file upload. Radarr works the info-hash out itself
  before the add, and uses it (upper case) as the download id. Calls after the add use the lower-case hash.
- Right after an add, Radarr waits up to 500 ms for `torrents/properties?hash=` to answer, then calls
  `setShareLimits`, `topPrio` and `setForceStart`.
- `torrents/delete` (`hashes`, `deleteFiles`), `setCategory`, `createCategory`, `categories`.

How Radarr reads states: `queuedDL`, `checking*` = Queued. `stoppedDL`/`pausedDL` = Paused. `stalledDL`,
`missingFiles` and `error` = Warning. `*UP` = Completed. **There is no failed state.** Radarr maps `error` to a
warning so failed-download handling never runs. A refused torrent cannot be reported "failed" through this API.

rdt-client (`QBittorrentController.cs`) answers all of the calls above. Its login is form based, with a cookie.

## Stages

1. **Pass-through (done, 0.5.0).** Every call goes to the torrent client as it came, with
   Throttlearr's own login there (`TORRENT_UPSTREAM_USER` / `_PASSWORD`). The apps log in with Throttlearr's API key.
2. **Hold and release (done, 0.5.0).** `src/torrent.js` (hash), `src/torrentgate.js`, table `torrents`.
   - `torrents/add`: work out the hash. A magnet has `xt=urn:btih:` (40 hex, or 32 base32). A `.torrent` file
     needs a bencode parser and the SHA-1 of its `info` dict. An `http` link (rare: Radarr fetches those itself
     and uploads the file) is passed through unheld.
   - Hold it when the torrent limit (`TORRENT_MAX_ACTIVE`: torrents in the client not finished) is reached, or
     older ones are held. Keep the add form (fields and file) to send later as it came.
   - `torrents/info`: the client's list plus held ones as `queuedDL`, progress 0, with that hash and category.
   - `properties`, `files`, `setShareLimits`, `topPrio`, `setForceStart`, `setCategory` on a held hash are answered
     here. `delete` of a held hash drops it here; any other hash goes on to the client.
   - Store: a separate `torrents` table (not `jobs`), so the SABnzbd loop never sees torrents.
   - A torrent the client refuses (`Fails.` or a 4xx) is dropped and the next one goes; a 5xx or an unreachable
     client stops the pass and keeps the order. An add whose hash the client already has is passed on.
   - Cleanuparr: check which client it reads before going live. A held torrent at `queuedDL` with 0 progress must
     not trip its stalled or slow rules.
3. **Checks and refusal.** Radarr's history `downloadId` for a torrent is its hash, so the name and language checks
   can find it. A refusal goes through the app instead of the client: `DELETE /api/v3/queue/{id}?blocklist=true`
   (and `removeFromClient=true`), which blocklists the release and lets the app search again. A `.torrent`
   file list can also run the NZB file checks (a program inside).

## Going live (needs Joseph's yes)

- Start `rdtclient` (TorBox), and set `TORRENT_UPSTREAM_URL=http://rdtclient:6500` with its login in the template.
- In Radarr and Sonarr, enable "TorBox Torrents" pointed at `Throttlearr:8085` (qBittorrent client, password =
  Throttlearr's API key). Real-Debrid (`rdtclient-rd`) can follow by category later.
