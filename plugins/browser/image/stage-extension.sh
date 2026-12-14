#!/usr/bin/env bash
# Stage the Stagehand engine extension into the image build context
# (image/.build/stagehand-extension) for CI builds without node_modules.
# Uses exactly the @browserbasehq/stagehand version pinned in
# plugins/browser/package.json: the SDK refuses an extension whose build
# fingerprint differs. (In dev, the plugin stages it from node_modules.)
set -e

IMAGE_DIR="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(node -p "require('${IMAGE_DIR}/../package.json').dependencies['@browserbasehq/stagehand']")"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

(cd "${WORK}" && npm pack --silent "@browserbasehq/stagehand@${VERSION}" >/dev/null && tar xzf ./*.tgz)
rm -rf "${IMAGE_DIR}/.build/stagehand-extension"
mkdir -p "${IMAGE_DIR}/.build"
cp -R "${WORK}/package/dist/extension" "${IMAGE_DIR}/.build/stagehand-extension"
echo "staged Stagehand extension ${VERSION}"
