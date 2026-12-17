# bank-chrome: Chromium headful in Xvfb, one process + profile per bank
# connection (start.sh), noVNC for takeover. Everything from Debian apt;
# the base image is pinned by digest (see ../DEPENDENCIES.json).
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

# curl and procps are for the isolation test (curl without/with the proxy,
# ps for the sandbox check); python3 comes with websockify anyway and
# start.sh uses it to read config.json.
# Chromium is pinned (keep in sync with ../DEPENDENCIES.json) so a rebuild
# never moves it silently. When Debian drops this version from the archive
# (a security update replaced it), the build fails: upgrade deliberately.
ARG CHROMIUM_VERSION=156.0.8078.79-1~deb13u1
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium=${CHROMIUM_VERSION} chromium-common=${CHROMIUM_VERSION} \
        xvfb x11vnc novnc websockify socat \
        python3 curl procps fonts-dejavu-core ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Managed policy: Chrome never offers to save passwords or autofill data,
# so nothing typed for the bank lands in the profile that way.
COPY policies/pd.json /etc/chromium/policies/managed/pd.json
COPY start.sh /start.sh
CMD ["/start.sh"]
