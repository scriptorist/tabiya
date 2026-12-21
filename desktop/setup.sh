#!/usr/bin/env bash
# One-time (or after-a-clean) setup: dependencies, the Electron binary, the frontend.
#
# ⚠️ The Electron binary needs its own step. electron@44 publishes NO postinstall
# script — checked against the registry, not guessed — so `npm install` leaves you
# with node_modules/electron and no dist/, and the only symptom is `electron .`
# failing later. install.js is therefore run here explicitly.
#
# ⚠️ And it reads the cache location from a BARE `electron_config_cache`, not from
# npm's `npm_config_` form — so .npmrc alone does not place it. If you keep the
# download elsewhere, set electron_config_cache yourself, or put an
# `electron_config_cache=` line in a local (untracked) .npmrc and it is read below.
# Otherwise the ~120 MB download lands in ~/.cache, Electron's default.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [ -z "${electron_config_cache:-}" ] && [ -f .npmrc ]; then
  electron_config_cache="$(sed -n 's/^electron_config_cache=//p' .npmrc | tail -1)"
fi
[ -n "${electron_config_cache:-}" ] && export electron_config_cache

npm install
[ -d node_modules/electron/dist ] || node node_modules/electron/install.js
[ -d node_modules/electron/dist ] || { echo "setup: the Electron binary did not install" >&2; exit 1; }

npm run build
echo
echo "Ready. Run ./run.sh"
