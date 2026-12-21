#!/usr/bin/env bash
# One-time harness setup: npm packages, Playwright Chromium, and the oha load generator binary.
set -euo pipefail
cd "$(dirname "$0")"
npm ci
npx playwright install chromium
mkdir -p bin
# SHA-256 of the release asset, as GitHub publishes it for oha v1.16.0 oha-linux-amd64.
OHA_SHA256=620bb9e16fb53eabc9a3fc45f88bdb41fefa3fee5c05e75892011ce320391716
if [[ ! -x bin/oha ]] || ! echo "$OHA_SHA256  bin/oha" | sha256sum -c --quiet - 2>/dev/null; then
  curl -fsSL -o bin/oha.download https://github.com/hatoo/oha/releases/download/v1.16.0/oha-linux-amd64
  echo "$OHA_SHA256  bin/oha.download" | sha256sum -c --quiet -
  mv bin/oha.download bin/oha
  chmod 755 bin/oha
fi
bin/oha --version
