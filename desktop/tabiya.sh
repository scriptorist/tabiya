#!/usr/bin/env bash
# Launch Tabiya. This is what the .desktop entry in
# ~/.local/share/applications runs.
#
# It rebuilds the web bundle first, because a menu launcher should never start
# yesterday's code after a sync-frontend.mjs — the build is ~200 ms, so the cost is
# invisible. ⚠️ But a FAILED build must not take away an app that was working: if the
# build fails and a dist is already there, the old one is launched and the failure is
# left in the log. Only a failed build with no dist at all is fatal.
#
# Nothing here is interactive, so everything goes to a log rather than a terminal that
# does not exist: launched from the menu, stderr has nowhere to go.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

LOG="${XDG_CACHE_HOME:-$HOME/.cache}/tabiya-desktop.log"
mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1
echo "=== $(date -Iseconds) launching ==="

ELECTRON="$HERE/node_modules/electron/dist/electron"
if [ ! -x "$ELECTRON" ]; then
  echo "No Electron binary. Run ./setup.sh in $HERE first."
  command -v zenity >/dev/null &&
    zenity --error --text="Tabiya is not set up yet.\n\nRun ./setup.sh in\n$HERE" 2>/dev/null
  exit 1
fi

if ! npm run build; then
  if [ -f "$HERE/dist/index.html" ]; then
    echo "Build FAILED — starting the previous build instead. See above."
  else
    echo "Build failed and there is no previous build to fall back on."
    command -v zenity >/dev/null &&
      zenity --error --text="Tabiya could not build.\n\nSee $LOG" 2>/dev/null
    exit 1
  fi
fi

# The window draws its own title bar (electron/main.js, titleBarOverlay), and with no
# display at all Electron can crash on it. So: if a start dies of a crash within 20 seconds, start
# again with the system title bar, and say so in the log. TABIYA_SYSTEM_TITLEBAR=1 forces it.
START=$(date +%s)
"$ELECTRON" "$HERE" "$@"
CODE=$?
if [ $CODE -ge 128 ] && [ $(( $(date +%s) - START )) -lt 20 ] && [ -z "${TABIYA_SYSTEM_TITLEBAR:-}" ]; then
  echo "Electron crashed at start (exit $CODE) — starting again with the system title bar."
  TABIYA_SYSTEM_TITLEBAR=1 exec "$ELECTRON" "$HERE" "$@"
fi
exit $CODE
