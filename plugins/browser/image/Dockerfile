# syntax=docker/dockerfile:1.7
# Familiar browser runtime: Debian Chromium under Xvfb (headful), with the
# Stagehand engine extension (copied from the installed npm package by
# prepare-context, so its build fingerprint matches the SDK) and
# Consent-O-Matic preinstalled. CDP listens on the container's loopback only.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium xvfb socat tini unzip ca-certificates locales \
        fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
    && sed -i -e 's/^# *de_DE.UTF-8/de_DE.UTF-8/' -e 's/^# *en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen \
    && locale-gen \
    && rm -rf /var/lib/apt/lists/*

ADD --checksum=sha256:37cec881fc5f53c84419e39d6a01cb79ff0b06b8df556219ac5c74887ba1473a \
    https://github.com/cavi-au/Consent-O-Matic/releases/download/v1.1.5/consent-o-matic-v1.1.5-unpacked-release-chromium.zip \
    /tmp/consent-o-matic.zip
RUN mkdir -p /opt/extensions/consent-o-matic \
    && unzip -q /tmp/consent-o-matic.zip -d /opt/extensions/consent-o-matic \
    && rm /tmp/consent-o-matic.zip

COPY .build/stagehand-extension/ /opt/extensions/stagehand/
COPY entrypoint.sh /usr/local/bin/familiar-browser
COPY cdp-ready.sh /usr/local/bin/cdp-ready
# Managed policy: no Google sign-in/sync/updates/telemetry (keeps the egress
# log limited to sites the automation visits), no password manager (secrets
# live in Familiar's secret store, never in the profile), fixed download dir.
COPY policies.json /etc/chromium/policies/managed/familiar.json

RUN useradd --create-home --uid 1000 browser \
    && mkdir -p /profile /downloads /tmp/.X11-unix \
    && chmod 1777 /tmp/.X11-unix \
    && chown browser /profile /downloads \
    && chmod 0755 /usr/local/bin/familiar-browser /usr/local/bin/cdp-ready

ENV HOME=/tmp/home LANG=en_US.UTF-8
USER browser
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/familiar-browser"]
