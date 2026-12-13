#!/bin/sh
# Build the Mac app (Apple Silicon) → desktop/dist/*.dmg
set -e
cd "$(dirname "$0")/desktop"
npm install
npm run dist:arm64
