# Tools image for the auto-deploy on the server (pd-auto-deploy-tools):
# everything check.sh, the tests and the deploy need besides git and docker,
# so the host needs only git, docker (with compose) and systemd.
#   php 8.5 (same base as the app, src/Dockerfile), node 24 (same major as
#   the bank worker), jq, curl, rsync, git, shellcheck, and the docker CLI (the smoke
#   tests start containers through the host's docker socket).
# Built by auto-deploy from the commit being deployed (cached, so cheap).
FROM docker:28-cli AS docker-cli
FROM node:24-slim AS node

FROM php:8.5-cli
RUN apt-get update \
    && apt-get install -y --no-install-recommends git jq curl rsync shellcheck libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
