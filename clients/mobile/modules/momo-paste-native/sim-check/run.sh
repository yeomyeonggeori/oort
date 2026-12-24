#!/usr/bin/env bash
# Compile `MomoPasteClassifier.swift` verbatim with `sim-check/main.swift` and run it.
# Compiler warnings fail the run (`-warnings-as-errors`).
#
#   bash modules/momo-paste-native/sim-check/run.sh                    # on this Mac
#   bash modules/momo-paste-native/sim-check/run.sh <simulator-udid>   # in a booted simulator
set -euo pipefail
UDID="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(TMPDIR=/tmp mktemp -d -t momo-paste-sim-check)"
CACHE="/tmp/momo-paste-swift-module-cache-${UID}"
mkdir -p "$CACHE"
trap 'rm -rf "$OUT"' EXIT
SOURCES=(
  "$HERE/../ios/MomoPasteClassifier.swift"
  "$HERE/main.swift"
)
if [ -z "$UDID" ]; then
  xcrun --sdk macosx swiftc -O -warnings-as-errors \
    -module-cache-path "$CACHE" \
    -o "$OUT/paste-sim-check" "${SOURCES[@]}"
  [ -x "$OUT/paste-sim-check" ] || { echo "error: compile failed" >&2; exit 1; }
  "$OUT/paste-sim-check"
else
  SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
  ARCH="$(uname -m)"
  xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
    -module-cache-path "$CACHE" \
    -target "${ARCH}-apple-ios16.4-simulator" -sdk "$SDK" \
    -o "$OUT/paste-sim-check" "${SOURCES[@]}"
  [ -x "$OUT/paste-sim-check" ] || { echo "error: compile failed" >&2; exit 1; }
  xcrun simctl spawn "$UDID" "$OUT/paste-sim-check"
fi
