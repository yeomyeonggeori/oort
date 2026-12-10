#!/usr/bin/env bash
# Compile MomoFilePreviewLogic.swift + main.swift for the iOS simulator and
# run it inside a booted simulator (#6675). Compiler warnings fail the run.
#
#   bash modules/momo-file-preview-native/sim-check/run.sh <simulator-udid>
set -euo pipefail
UDID="${1:?usage: run.sh <booted-simulator-udid>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(mktemp -d -t momo-file-preview-sim-check)"
trap 'rm -rf "$OUT"' EXIT
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
ARCH="$(uname -m)"
xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
  -target "${ARCH}-apple-ios16.4-simulator" -sdk "$SDK" \
  -o "$OUT/file-preview-sim-check" \
  "$HERE/../ios/MomoFilePreviewLogic.swift" "$HERE/main.swift"
[ -x "$OUT/file-preview-sim-check" ] || { echo "error: compile failed" >&2; exit 1; }
xcrun simctl spawn "$UDID" "$OUT/file-preview-sim-check"
