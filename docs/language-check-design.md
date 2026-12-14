# Media check: rejecting releases without English audio

Status: built in 0.15.0 on 2026-12-14 (`src/mediacheck.js`), with `MEDIA_CHECK=warn` as the default. Pushed (tag v0.15.0) and deployed to Unraid the same day.

As built: a job is held as `Verifying` for at most 10 minutes, then passes unchecked. After 3 refusals in a day for one movie or episode, the check only warns. The sections below are the proposal it was built from.

## Recommendation

Add a check that runs after the download finishes and before Sonarr or Radarr import it.

1. SABnzbd finishes the job.
2. Throttlearr does not report it as `Completed` yet. It reports `Verifying`, which Sonarr and Radarr treat as still downloading.
3. Throttlearr reads the video file with `ffprobe`: audio track languages and duration.
4. Good file: Throttlearr reports `Completed`, and the app imports it.
5. Bad file: Throttlearr reports `Failed` with the reason. Sonarr and Radarr blocklist the release and search again. The wrong file never reaches the library.

Ship it like the other checks: `MEDIA_CHECK=off|warn|reject`, with `warn` first.

## Why the name check cannot catch these

`LANGUAGE_CHECK` uses the language the app recorded at grab time. That value comes from the release name, and an untagged name is recorded as English.

| Case | At grab | At import |
|---|---|---|
| `Iron.Man.E07.720p.HDTV.x264.Film.iVTC.AAC-SODiHD` | English | Korean |
| `SpongeBob.SquarePants.S08E07/22/24/25` (SHAHID, forFun) | English | Arabic |

The quality profile already scores "Language: Not English" at -10000. It is also name-based, so it passes the same releases.

## Options

| Option | Catches Arabic SpongeBob | Catches Korean Iron Man | Verdict |
|---|---|---|---|
| Language from Sonarr/Radarr at grab | No | No | Ruled out: records English |
| Language from the indexer | No | No | Ruled out: NinjaCentral and DOGnzb send no language fields for these releases; NZBgeek returned no items and NZBFinder was rate-limited |
| Release group or source rules | Partly | Partly | Too blunt: in SpongeBob season 8, SHAHID gave 15 English files (MZABI) and 7 Arabic files (forFun) |
| Indexer ID mismatch | No | No | DOGnzb tags the Korean release with the cartoon's own TVDB id (76278) |
| **Probe before import (recommended)** | Yes | Yes, by duration | Best result; needs `ffprobe` and read access to the downloads folder |
| Check after import, then mark failed | Yes | Yes, by duration | Fallback: no file access needed, but the bad file sits in the library and may have replaced a good one |
| Sonarr import script | Yes | Yes, by duration | Splits the logic out of Throttlearr and needs a script in the Sonarr container |

## The rule

**Audio.** Pass if any audio track is English. Track order does not matter. Also pass if:

- a track is in the title's original language (foreign films keep working);
- the language is `und`, `unknown`, blank, `zxx`, `mis` or `mul`;
- the tag is an English variant (`en`, `en-us`, `english`, `enm`, `cpe`).

Passing unlabelled audio is required: 650 of 9,856 movie files and about 1,500 of 27,480 episode files are `und` or blank. It also means audio alone cannot catch an unlabelled foreign file.

**Duration, TV.** Use it only when the audio is not labelled (`und`, `unknown` or blank). Refuse when the file is both more than 2.2 times the listed runtime and more than 20 minutes longer. The Iron Man file was 59:45 against 25 minutes (2.4 times, 35 minutes longer).

This threshold flags no existing file, but it rests on one reported case. The bad files are gone, so it was never run against them. A wrong file at about twice the length (45 minutes for a 22-minute show) would pass.

A plain duration rule is not usable for TV. Listed runtimes are unreliable for cartoons (two-segment files, one-minute runtimes): a 0.6 to 1.8 band would flag 996 of 27,461 existing episode files. Never refuse TV files for being short.

**Duration, movies.** Warn only, when outside 0.6 to 1.5 times the listed runtime (30 of 9,828 existing files).

Apply the duration rule to movies and single-episode grabs. For season packs, apply only the audio rule to each video file. Skip sample files.

**When the probe cannot run** (file not found, `ffprobe` error, unknown runtime): pass the job and log a warning. A broken mount must never blocklist good releases.

**Loop guard.** After a few refusals for the same episode (same idea as `REPLACE_PER_DAY`), switch that episode to warn only.

## What the rule would flag in the current library

Read-only run over Sonarr and Radarr media info on 2026-12-14. Season 0 is excluded.

| Library | Files | Flagged by the audio rule | Notes |
|---|---|---|---|
| TV | 27,480 | 136 | Pokémon 103 (102 Hebrew, 1 Norwegian), Mechamato 23 (Malay), SpongeBob 7 (Arabic), 3 Spanish |
| Movies | 9,863 | 45 | Mostly single foreign-audio files on English titles; one looks like a wrong tag (`chr`) |

The TV duration rule (2.2 times and 20 minutes, unlabelled audio only) flags no existing file. The TV flags look like real non-English audio; no file was played to confirm it.

## What has to change

- `Dockerfile`: add `ffmpeg` for `ffprobe`. This makes the image bigger: 433 MB for the local build, against 123 MB for the published `latest`. The alternative is a small MKV/MP4 header reader in JavaScript: smaller image, but more code and fewer formats.
- `src/sab.js`, `history()`: hold `Completed` slots until probed, rewrite refused ones to `Failed`.
- New probe module; results cached in the store so each job is probed once.
- `src/config.js`, template and web page: `MEDIA_CHECK` setting.
- The template already has a read-only `/downloads` folder. **Not verified:** that the live container maps it to the same host folder SABnzbd writes to (`/downloads`). If it does not, the mapping has to be added.

## Limits

- Container formats: 25,656 of the episode files are MKV and 1,732 are MP4, so a header reader would need both formats.
- Files of refused jobs: SABnzbd does not delete completed files when a history entry is deleted (checked in `api.py`, `_api_history_delete`). Sonarr or Radarr may delete them when they remove the failed download. **Not verified.** Look at the download folder after the first real refusal, before relying on either behaviour.
- A wrong programme with the right length and English audio still passes.
- A mislabelled audio track passes.
- SABnzbd only at first. NZBGet and torrents are not covered.

## Existing files

This check only stops new downloads. The 7 Arabic SpongeBob season 8 episodes are still there and wait for your decision, as do the other flagged files above. The long Iron Man files from the TV run are no longer in the library: only S01E05 remains.

## Evidence

Sonarr and Radarr source (`Sabnzbd.cs`, `GetHistory`): history statuses other than `Completed`, `Failed` and `Deleted` become "Downloading". Both apps have automatic redownload of failed jobs turned on (Radarr setting read live; Sonarr `autoRedownloadFailed` true).
