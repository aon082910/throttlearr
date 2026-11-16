#!/bin/sh
set -e
# Runs as root only long enough to make /config writable for the chosen user, then drops privileges.
PUID="${PUID:-99}"
PGID="${PGID:-100}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$CONFIG_DIR"
  # Recursive chown only when the owner is wrong, so a normal restart stays instant.
  if [ "$(stat -c '%u:%g' "$CONFIG_DIR")" != "${PUID}:${PGID}" ]; then
    chown -R "${PUID}:${PGID}" "$CONFIG_DIR"
  fi
  exec su-exec "${PUID}:${PGID}" node /app/src/index.js
fi
exec node /app/src/index.js
