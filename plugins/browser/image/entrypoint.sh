#!/bin/sh
# Start Xvfb and a headful Chromium whose DevTools endpoint listens on the
# container's loopback only. Extra arguments are appended to Chromium's argv.
set -e

: "${SCREEN_WIDTH:=1440}"
: "${SCREEN_HEIGHT:=900}"
: "${BROWSER_LOCALE:=en-US}"
: "${CDP_PORT:=9222}"
# Unpacked extension ids derive from the load path, so this one is fixed by
# /opt/extensions/stagehand. Only the Stagehand engine may open CDP sockets
# with an Origin header; host clients (via the gateway) send none.
: "${STAGEHAND_EXTENSION_ID:=bfblecmobljdkdgcacaknjddhcajojcc}"

mkdir -p "${HOME}"

# A profile copied between containers keeps the old container's lock files;
# Chromium then refuses it as "in use by another computer". One container
# owns one profile, so stale locks are safe to drop.
rm -f /profile/SingletonLock /profile/SingletonSocket /profile/SingletonCookie
rm -f /tmp/.X99-lock

Xvfb :99 -screen 0 "${SCREEN_WIDTH}x${SCREEN_HEIGHT}x24" -nolisten tcp &
export DISPLAY=:99

attempts=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
    attempts=$((attempts + 1))
    if [ "${attempts}" -gt 100 ]; then
        echo "familiar-browser: Xvfb did not come up within 10 s" >&2
        exit 1
    fi
    sleep 0.1
done

sandbox_flag=""
if [ "${BROWSER_NO_SANDBOX:-0}" = "1" ]; then
    sandbox_flag="--no-sandbox"
fi

# shellcheck disable=SC2086 # sandbox_flag is intentionally unquoted (empty → no arg)
exec chromium \
    --user-data-dir=/profile \
    --remote-debugging-address=127.0.0.1 \
    --remote-debugging-port="${CDP_PORT}" \
    --remote-allow-origins="chrome-extension://${STAGEHAND_EXTENSION_ID}" \
    --enable-unsafe-extension-debugging \
    --disable-features=DisableLoadExtensionCommandLineSwitch,Translate,OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication \
    --disable-background-networking \
    --disable-component-update \
    --disable-domain-reliability \
    --disable-sync \
    --no-pings \
    --load-extension=/opt/extensions/stagehand,/opt/extensions/consent-o-matic \
    --no-first-run \
    --no-default-browser-check \
    --password-store=basic \
    --disable-dev-shm-usage \
    --window-position=0,0 \
    --window-size="${SCREEN_WIDTH},${SCREEN_HEIGHT}" \
    --lang="${BROWSER_LOCALE}" \
    --accept-lang="${BROWSER_LOCALE},${BROWSER_LOCALE%%-*}" \
    --use-angle=swiftshader \
    --enable-unsafe-swiftshader \
    --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
    ${sandbox_flag} \
    "$@" \
    about:blank
