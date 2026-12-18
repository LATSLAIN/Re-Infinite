#!/bin/sh
# Re:Zero INFINITY Story Viewer — macOS / Linux launcher wrapper.
# Usage: ./play.sh [path-to-game.apk]
cd "$(dirname "$0")" || exit 1
exec python3 play.py "$@"
