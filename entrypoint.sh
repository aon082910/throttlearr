#!/bin/sh
set -e
# Runs as root only long enough to make /config writable for the chosen user, then drops privileges.
# With arguments it runs a command instead of the server: `docker exec <container> throttlearr reset-password`
# (/usr/local/bin/throttlearr links here), still as PUID:PGID so the database files keep their owner.
PUID="${PUID:-99}"
PGID="${PGID:-100}"
MAIN=/app/src/index.js
# Called as `throttlearr` (even with no arguments) or with arguments: the command line, never a second server.
if [ "$#" -gt 0 ] || [ "$(basename "$0")" = "throttlearr" ]; then MAIN=/app/src/cli.js; fi
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$CONFIG_DIR"
  # Recursive chown only when the owner is wrong, so a normal restart stays instant.
  if [ "$(stat -c '%u:%g' "$CONFIG_DIR")" != "${PUID}:${PGID}" ]; then
    chown -R "${PUID}:${PGID}" "$CONFIG_DIR"
  fi
  exec su-exec "${PUID}:${PGID}" node "$MAIN" "$@"
fi
exec node "$MAIN" "$@"
