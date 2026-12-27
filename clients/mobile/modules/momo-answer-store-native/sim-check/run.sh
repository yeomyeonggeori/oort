#!/usr/bin/env bash
# Compile the answer store (#4253) with main.swift and run it against a small HTTP server inside the same process, so what
# is checked is what the system's networking really hands to the store. The notification extension's reader is compiled
# too. Compiler warnings fail the run.
#
#   bash modules/momo-answer-store-native/sim-check/run.sh                  # on this Mac
#   bash modules/momo-answer-store-native/sim-check/run.sh <simulator-udid>   # in a booted simulator
#
# With a UDID the caller owns the simulator (boot/delete); this script only spawns. Everything is written under a
# temporary home that is removed at the end.
set -euo pipefail
UDID="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(mktemp -d -t momo-answer-store-sim-check)"
trap 'rm -rf "$OUT"' EXIT
SOURCES=(
  "$HERE/../ios/MomoAnswerStore.swift"
  "$HERE/../ios/MomoFormerAnswers.swift"
  "$HERE/../../../ios/MomoPushKit/PushNotification.swift"
  "$HERE/main.swift"
)
mkdir "$OUT/home"
HOME_DIR="$(cd "$OUT/home" && pwd -P)"
if [ -z "$UDID" ]; then
  xcrun --sdk macosx swiftc -O -warnings-as-errors -target "$(uname -m)-apple-macosx13.0" -o "$OUT/check" "${SOURCES[@]}"
  CFFIXED_USER_HOME="$HOME_DIR" "$OUT/check" "$HOME_DIR"
else
  xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
    -target "$(uname -m)-apple-ios16.4-simulator" -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
    -o "$OUT/check" "${SOURCES[@]}"
  SIMCTL_CHILD_CFFIXED_USER_HOME="$HOME_DIR" xcrun simctl spawn "$UDID" "$OUT/check" "$HOME_DIR"
fi
