#!/usr/bin/env bash
# Build the frontend and open Tabiya.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
[ -d node_modules/electron/dist ] || { echo "run: no Electron binary — run ./setup.sh first" >&2; exit 1; }
npm run build
exec ./node_modules/.bin/electron . "$@"
