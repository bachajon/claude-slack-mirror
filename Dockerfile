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

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /build/dist ./dist

# The agent's tools execute in this container, so the image is the blast
# radius for anything approved through Slack. Keep it lean deliberately.
ENV NODE_ENV=production

CMD ["node", "/app/dist/index.js"]
