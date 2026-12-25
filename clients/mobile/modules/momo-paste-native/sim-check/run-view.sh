#!/usr/bin/env bash
# Compile the real MomoPasteInputView.swift + MomoPasteClassifier.swift with a small ExpoModulesCore stub for Mac
# Catalyst and run view/main.swift against UIKit. No Xcode build, no simulator, nobody's clipboard.
#
#   bash modules/momo-paste-native/sim-check/run-view.sh [ios folder]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="${1:-$HERE/../ios}"
OUT="$(TMPDIR=/tmp mktemp -d -t momo-paste-view-check)"
CACHE="/tmp/momo-paste-view-module-cache-${UID}"
mkdir -p "$CACHE" "$OUT/home/Library/Caches"
trap 'rm -rf "$OUT"' EXIT
SDK="$(xcrun --sdk macosx --show-sdk-path)"
FLAGS=(
  -sdk "$SDK" -target "$(uname -m)-apple-ios17.0-macabi" -swift-version 5 -O
  -Fsystem "$SDK/System/iOSSupport/System/Library/Frameworks" -L "$SDK/System/iOSSupport/usr/lib"
  -module-cache-path "$CACHE"
)
xcrun --sdk macosx swiftc "${FLAGS[@]}" -emit-module -emit-library -static -module-name ExpoModulesCore \
  -emit-module-path "$OUT/ExpoModulesCore.swiftmodule" -o "$OUT/libExpoModulesCore.a" "$HERE/view/ExpoStub.swift"
xcrun --sdk macosx swiftc "${FLAGS[@]}" -I "$OUT" -L "$OUT" -lExpoModulesCore -module-name PasteViewCheck \
  -o "$OUT/view-check" "$HERE/view/main.swift" "$IOS/MomoPasteInputView.swift" "$IOS/MomoPasteClassifier.swift"
CFFIXED_USER_HOME="$OUT/home" HOME="$OUT/home" perl -e 'alarm 120; exec @ARGV' "$OUT/view-check"
