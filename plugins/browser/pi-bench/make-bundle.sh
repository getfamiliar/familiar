#!/usr/bin/env bash
# Build the E7 bundle on the dev machine: arm64 browser image + scripts.
# Usage: plugins/browser/pi-bench/make-bundle.sh [out-dir]
# Then copy the out dir to the Pi and run ./pi-bench.sh there.
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-${DIR}/../../../tmp/browser-spike/pi-bench}"
IMAGE="familiar-browser:spike-arm64"

mkdir -p "${OUT}"
docker image inspect "${IMAGE}" >/dev/null
docker save "${IMAGE}" | gzip -1 > "${OUT}/familiar-browser-arm64.tar.gz"
cp "${DIR}/pi-bench.sh" "${DIR}/bench.mjs" "${OUT}/"
cp "${DIR}/../image/seccomp-chromium.json" "${OUT}/"
chmod +x "${OUT}/pi-bench.sh"
ls -la "${OUT}"
