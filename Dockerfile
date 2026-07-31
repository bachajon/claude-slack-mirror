# The Agent SDK ships a per-platform native binary as an optional dependency
# (claude-agent-sdk-{darwin,linux,win32}-{arm64,x64}[-musl]). Dependencies are
# therefore installed inside the image rather than copied from the host, so the
# Linux binary is selected. A glibc base is used deliberately: on Alpine npm
# resolves the -musl variants, which is a second axis of things to get wrong.
FROM node:24-slim AS build

WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

FROM node:24-slim AS runtime

# git is needed for the agent's own use (status, diff, commit) inside the
# container; ca-certificates for outbound TLS to Slack and the model API.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Run as the host's uid/gid so files the agent writes into the mounted project
# and session store are owned by you, not root. Pass real values at build time:
#   docker compose build --build-arg UID=$(id -u) --build-arg GID=$(id -g)
#
# The ids are looked up before being created because the base image already
# ships a `node` user at 1000:1000, and a macOS host's primary group (20) also
# collides with an existing Debian group.
ARG UID=1000
ARG GID=1000
RUN set -eux; \
    if ! getent group "${GID}" >/dev/null; then groupadd -g "${GID}" agent; fi; \
    if ! getent passwd "${UID}" >/dev/null; then \
      useradd -u "${UID}" -g "${GID}" -M -d /home/agent -s /bin/bash agent; \
    fi; \
    mkdir -p /home/agent; \
    chown "${UID}:${GID}" /home/agent

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /build/dist ./dist

# The agent's tools execute in this container, so the image is the blast
# radius for anything approved through Slack. Keep it lean deliberately.
ENV NODE_ENV=production
# HOME decides where the SDK looks for .claude, so it must match the mount.
ENV HOME=/home/agent

USER ${UID}:${GID}

CMD ["node", "/app/dist/index.js"]
