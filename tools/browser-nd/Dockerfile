# Browser tools for llmlynx agents (see docker-compose.yml): one real Chromium
# per chat, headed on an Xvfb display of its own, driven through nodriver over
# CDP (no WebDriver or Playwright layer, which sites detect), with uBlock
# Origin Lite installed through Chromium's managed policy. Also the direct
# download for web_fetch, which needs no browser.
#
# Debian's Chromium runs on linux/amd64 and linux/arm64 (the Raspberry Pi)
# alike; Google builds Chrome for amd64 only, so it is not used. Chromium is
# pinned by CHROMIUM_VERSION; the weekly browser-update workflow bumps it
# together with nodriver (requirements.txt) and rebuilds the template profile.
FROM python:3.13-slim-bookworm AS base
ARG CHROMIUM_VERSION=156.0.8078.114-1~deb12u1
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    CHROME_PATH=/usr/bin/chromium
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates xvfb xauth \
        fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
        "chromium=${CHROMIUM_VERSION}" \
    && rm -rf /var/lib/apt/lists/* \
    && chromium --version
# Every Chromium runs with this policy: uBlock Origin Lite force-installed, third-party cookies
# blocked, no sync, password manager, notifications, metrics or sign-in
COPY policies/llmlynx.json /etc/chromium/policies/managed/llmlynx.json
WORKDIR /app
COPY requirements.txt ./
RUN pip install --root-user-action=ignore -r requirements.txt

# The template profile: Chromium installs uBlock Origin Lite from the Chrome
# Web Store once, here; the profile is then stripped of cookies, history and
# identifiers, and a copy of it is verified to run the extension without any
# network. Sessions start from copies of it and never contact the store.
FROM base AS template
COPY build/make_template.py /build/make_template.py
RUN python /build/make_template.py /opt/template

FROM base
COPY --from=template /opt/template /opt/template
COPY src ./src
# Chromium runs as an unprivileged user, with its sandbox (see the seccomp profile in docker-compose.yml)
RUN useradd --uid 10001 --create-home --home-dir /home/browser --shell /usr/sbin/nologin browser \
    && chown -R browser:browser /opt/template \
    && mkdir -p /profiles && chown browser:browser /profiles
USER browser
WORKDIR /app/src
EXPOSE 8080
CMD ["python", "server.py"]
