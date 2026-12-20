# Throttlearr: no build step and no npm dependencies, so one small stage is enough.
# node:24-alpine ships node:sqlite and argon2 (node:crypto, Node 24.7+) built in, which is why there is nothing to compile.
FROM node:24-alpine

# tzdata makes the TZ variable work (the SCHEDULE uses local time). su-exec drops root to the PUID/PGID Unraid expects (99:100 = nobody:users) after fixing /config ownership. ffmpeg brings ffprobe for MEDIA_CHECK.
RUN apk add --no-cache su-exec tzdata ffmpeg

ARG VERSION=dev
ARG GIT_COMMIT=unknown
LABEL org.opencontainers.image.title="Throttlearr" \
      org.opencontainers.image.description="A gate between Sonarr/Radarr and SABnzbd: holds grabs and feeds the download client a few at a time." \
      org.opencontainers.image.source="https://github.com/aon082910/throttlearr" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}"

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
COPY entrypoint.sh /entrypoint.sh
# `docker exec <container> throttlearr reset-password` runs through the entrypoint, which drops root to PUID:PGID.
RUN chmod +x /entrypoint.sh && ln -s /entrypoint.sh /usr/local/bin/throttlearr && mkdir -p /config

ENV NODE_ENV=production \
    NODE_OPTIONS=--no-warnings \
    CONFIG_DIR=/config \
    PORT=8085 \
    PUID=99 \
    PGID=100
VOLUME /config
EXPOSE 8085

# /health stays "ok" even when SABnzbd is down (that is shown in the body), so Docker never restarts the gate for
# a problem it cannot fix.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

ENTRYPOINT ["/entrypoint.sh"]
