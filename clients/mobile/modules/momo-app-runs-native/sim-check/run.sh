#!/usr/bin/env bash
# Compile the UIKit-free half of MomoAppRunsNative (#8174) with main.swift and run it. The day rules are checked against
# the table the core's own test reads, so the two cannot drift apart. Compiler warnings fail the run.
#
#   bash modules/momo-app-runs-native/sim-check/run.sh                  # on this Mac
#   bash modules/momo-app-runs-native/sim-check/run.sh <simulator-udid>   # in a booted simulator
#
# With a UDID the caller owns the simulator (boot/delete); this script only spawns.
set -euo pipefail
UDID="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
CASES="$(cd "$HERE/../../../../.." && pwd)/packages/momo-core/src/features/appRuns/__fixtures__/runCases.json"
OUT="$(mktemp -d -t momo-app-runs-sim-check)"
trap 'rm -rf "$OUT"' EXIT
SOURCES=("$HERE/../ios/MomoAppRunLedger.swift" "$HERE/main.swift")
if [ -z "$UDID" ]; then
  xcrun --sdk macosx swiftc -O -warnings-as-errors -target "$(uname -m)-apple-macosx13.0" -o "$OUT/check" "${SOURCES[@]}"
  "$OUT/check" "$CASES"
else
  xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
    -target "$(uname -m)-apple-ios16.4-simulator" -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
    -o "$OUT/check" "${SOURCES[@]}"
  xcrun simctl spawn "$UDID" "$OUT/check" "$CASES"
fi
