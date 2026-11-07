# CodeLens sandbox image: runs student projects (install + run), never anything trusted.
#   docker build --build-arg NODE_VERSION=20 -t codelens/sandbox-node:20 -f node.Dockerfile .
ARG NODE_VERSION=20
FROM node:${NODE_VERSION}-bookworm-slim
ARG NODE_VERSION

# Corepack on Node 16 can't fetch yarn/pnpm through the (plain http) npm proxy, so Node 16 skips
# corepack: it keeps the yarn 1 bundled with the image and gets pnpm 8 (the last for Node 16).
RUN if [ "$NODE_VERSION" = "16" ]; then npm install -g pnpm@8.15.9 && npm cache clean --force; fi

# Build tools so native modules (bcrypt, sharp fallbacks) can compile without network:
# node-gyp uses the headers already in the image (npm_config_nodedir) instead of downloading them.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && if [ "$NODE_VERSION" != "16" ]; then corepack enable; fi

# Watcher preloaded into every Node process: logs network and file access outside the project.
COPY watch.cjs /opt/codelens/watch.cjs

# /work becomes a per-evaluation volume. Docker copies this ownership into the new volume,
# so the unprivileged `node` user (uid 1000) can write there and nowhere else.
RUN mkdir -p /work/src /work/.home /work/.npm && chown -R node:node /work

ENV HOME=/work/.home \
    npm_config_cache=/work/.npm \
    npm_config_nodedir=/usr/local \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    npm_config_audit=false \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NEXT_TELEMETRY_DISABLED=1

USER node
WORKDIR /work/src
CMD ["sleep", "infinity"]
