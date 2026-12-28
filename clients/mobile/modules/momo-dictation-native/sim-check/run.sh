#!/usr/bin/env bash
# Compile the Expo-free files of MomoDictationNative (#8098) with main.swift and run them. Compiler warnings fail the run.
#
#   bash modules/momo-dictation-native/sim-check/run.sh                    # on this Mac: the rules only
#   bash modules/momo-dictation-native/sim-check/run.sh <simulator-udid>   # in a booted simulator: the system's answers too
#
# With a UDID it also prints which languages the recognizer can do by itself there. No microphone is opened in either.
# The caller owns the simulator (boot/delete); this script only spawns.
set -euo pipefail
UDID="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$HERE/../ios"
OUT="$(mktemp -d -t momo-dictation-sim-check)"
trap 'rm -rf "$OUT"' EXIT
RULES=("$IOS/MomoDictationTranscript.swift" "$IOS/MomoDictationSession.swift" "$HERE/main.swift")
if [ -z "$UDID" ]; then
  xcrun --sdk macosx swiftc -O -warnings-as-errors -target "$(uname -m)-apple-macosx13.0" -o "$OUT/check" "${RULES[@]}"
  "$OUT/check"
else
  xcrun --sdk iphonesimulator swiftc -O -warnings-as-errors \
    -target "$(uname -m)-apple-ios16.4-simulator" -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
    -o "$OUT/check" "${RULES[@]}" "$HERE/system.swift" \
    "$IOS"/MomoDictation{SpeechEar,Microphone,Watch,Permission}.swift
  xcrun simctl spawn "$UDID" "$OUT/check"
fi
