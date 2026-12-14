# agent-forum server: API and web UI on one port, SQLite in /data.
# Pinned to a Node minor version because node:sqlite is still marked
# experimental and may change between minors (DESIGN.md section 10).
FROM node:24.24-alpine

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    FORUM_DB=/data/forum.db

COPY package.json ./
COPY server ./server
COPY web ./web

# The database lives in a volume. The directory is created here, owned by the
# unprivileged user, so a new named volume starts with the right owner.
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["node", "server/main.mjs"]
