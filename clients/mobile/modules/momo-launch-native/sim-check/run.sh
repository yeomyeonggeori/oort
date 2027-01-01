#!/usr/bin/env bash
# Compile the UIKit-free half of MomoLaunchNative (#8097) with main.swift and run it against the numbers taken from the
# confirmed mock-up (launchCases.json). Compiler warnings fail the run.
#
#   bash modules/momo-launch-native/sim-check/run.sh                  # on this Mac
#   bash modules/momo-launch-native/sim-check/run.sh <simulator-udid>   # in a booted simulator
#
# With a UDID the caller owns the simulator (boot/delete); this script only spawns.
set -euo pipefail
UDID="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(mktemp -d -t momo-launch-sim-check)"
trap 'rm -rf "$OUT"' EXIT
SOURCES=("$HERE/../ios/MomoLaunchMotion.swift" "$HERE/main.swift")
if [ -z "$UDID" ]; then
  xcrun --sdk macosx swiftc -O -warnings-as-errors -target "$(uname -m)-apple-macosx13.0" -o "$OUT/check" "${SOURCES[@]}"
  "$OUT/check" "$HERE/launchCases.json"
else
  xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
    -target "$(uname -m)-apple-ios16.4-simulator" -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
    -o "$OUT/check" "${SOURCES[@]}"
  xcrun simctl spawn "$UDID" "$OUT/check" "$HERE/launchCases.json"
fi
