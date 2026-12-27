#!/bin/sh
# The `oort` command-line tool as a helper bundle of the desktop app
# (ADR-0190 D3-o, ADR-0216 D11, #8080).
#
#   build_oort_cli_helper.sh                build and place the helper
#   build_oort_cli_helper.sh --verify-bundle <oort.app> [--require-signed]
#                                           read-only checks on a built bundle
#
# Build: `cargo tauri build` runs this after build_workd_sidecar.sh
# (tauri.conf.json beforeBuildCommand). It builds `oort` (server-rust/bins/oort-cli)
# for the Tauri target triple and wraps it in
# clients/desktop/src-tauri/binaries/oort-cli.app, which `bundle.macOS.files`
# copies to oort.app/Contents/Helpers/oort-cli.app.
#
# The path and the identifier are promises. The path is written into people's
# coding-tool settings, and a keychain item is bound to the signature of the
# program that wrote it: change either and every attached folder has to be
# attached again.
#
# No entitlements and no provisioning profile: `oort` uses the login keychain.
# Sealed here ad-hoc with the hardened runtime, so an unsigned build is already
# held to it; Developer ID signing happens only in the owner-approved release
# path (publish_next_build.sh, inside out: workd, oort, then the app; M7).
set -eu

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
TAURI_DIR="$ROOT/clients/desktop/src-tauri"
APP_ID="app.momo.desktop"
HELPER_ID="app.momo.desktop.cli"
HELPER_REL="Contents/Helpers/oort-cli.app"
EXE_REL="$HELPER_REL/Contents/MacOS/oort"

die() { echo "build_oort_cli_helper: $*" >&2; exit 1; }

is_mach_o() {
  file -b "$1" 2>/dev/null | grep -q '^Mach-O'
}

plist() { # <Info.plist> <key>
  /usr/libexec/PlistBuddy -c "Print :$2" "$1" 2>/dev/null || true
}

signature() { # <code> <field>
  codesign -dv "$1" 2>&1 | sed -n "s/^$2=//p"
}

archs_of() {
  lipo -archs "$1" 2>/dev/null | tr ' ' '\n' | sed '/^$/d' | sort | paste -s -d ' ' -
}

# Everything but the team is checked on an ad-hoc bundle too.
verify_bundle() {
  app="$1"; require_signed="$2"
  helper="$app/$HELPER_REL"
  tool="$app/$EXE_REL"
  [ -d "$app" ] || die "no bundle at $app"
  main_name="$(plist "$app/Contents/Info.plist" CFBundleExecutable)"
  [ -n "$main_name" ] || die "bundle Info.plist has no CFBundleExecutable"
  main="$app/Contents/MacOS/$main_name"

  [ -d "$helper" ] || die "bundle has no $HELPER_REL"
  hid="$(plist "$helper/Contents/Info.plist" CFBundleIdentifier)"
  [ "$hid" != "$APP_ID" ] || die "the helper carries the app's identifier $APP_ID (workd knows the app by it)"
  [ "$hid" = "$HELPER_ID" ] || die "helper CFBundleIdentifier '$hid' != $HELPER_ID"
  hexe="$(plist "$helper/Contents/Info.plist" CFBundleExecutable)"
  [ "$hexe" = oort ] || die "helper CFBundleExecutable '$hexe' != oort"
  [ -f "$tool" ] && [ ! -L "$tool" ] || die "bundle has no $EXE_REL"
  [ -x "$tool" ] || die "$EXE_REL is not executable"
  is_mach_o "$tool" || die "$EXE_REL is not a Mach-O"
  # The app refuses a tool that another account could change (agent_port.rs helper_location_ok).
  [ -z "$(find "$helper" -perm +022 2>/dev/null)" ] || die "something in $HELPER_REL is writable by group or others"

  want="$(archs_of "$main")"; got="$(archs_of "$tool")"
  [ -n "$want" ] && [ "$got" = "$want" ] || die "oort is built for '$got', the app for '$want'"

  codesign --verify --strict "$helper" 2>/dev/null \
    || die "the helper bundle is not sealed (codesign --verify --strict $HELPER_REL)"
  hsig="$(signature "$helper" Identifier)"
  [ "$hsig" = "$HELPER_ID" ] || die "helper signing identifier '$hsig' != $HELPER_ID"
  codesign -dv "$helper" 2>&1 | grep -q 'flags=.*runtime' || die "helper lacks the hardened runtime"
  case "$(codesign -d --entitlements - --xml "$helper" 2>/dev/null)" in
    *"<key>"*) die "helper carries entitlements (it needs none)" ;;
  esac
  [ ! -e "$helper/Contents/embedded.provisionprofile" ] \
    || die "helper has an embedded.provisionprofile (it asks for nothing a profile allows)"
  # Run last, once the seal is known to hold, with an empty environment: --version reads nothing of the person's.
  version="$(env -i "$tool" --version 2>/dev/null || true)"
  case "$version" in "oort-cli "*) ;; *) die "oort --version failed ('$version')" ;; esac
  echo "ok  $EXE_REL: $version, $got, sealed as $HELPER_ID, hardened runtime, no entitlements"

  app_team="$(signature "$app" TeamIdentifier)"
  if [ -z "$app_team" ] || [ "$app_team" = "not set" ]; then
    [ "$require_signed" = 1 ] && die "the app is not team-signed"
    echo "note the app is not team-signed: the team checks are skipped (runtime-unverified)"
    return 0
  fi
  helper_team="$(signature "$helper" TeamIdentifier)"
  [ "$helper_team" = "$app_team" ] || die "helper team '$helper_team' != app team '$app_team'"
  codesign --verify --strict --deep "$app" || die "app fails codesign --verify --strict --deep"
  # workd takes whoever satisfies this for the app (momo-workd's peer rule).
  req="anchor apple generic and identifier \"$APP_ID\" and certificate leaf[subject.OU] = \"$app_team\""
  ! codesign --verify -R="$req" "$helper" 2>/dev/null \
    || die "the helper satisfies the app's peer requirement ($req)"
  echo "ok  helper signed by the app's team $app_team, and is not taken for the app"
}

case "${1:-}" in
  --verify-bundle)
    [ $# -ge 2 ] || die "usage: --verify-bundle <oort.app> [--require-signed]"
    verify_bundle "$2" "$([ "${3:-}" = --require-signed ] && echo 1 || echo 0)"
    exit 0
    ;;
  "") ;;
  *) die "unknown argument $1" ;;
esac

triple="${TAURI_ENV_TARGET_TRIPLE:-$(rustc -vV | sed -n 's/^host: //p')}"
profile=release
[ "${TAURI_ENV_DEBUG:-false}" = true ] && profile=debug
echo "build_oort_cli_helper: oort ($profile, $triple)" >&2
if [ "$profile" = release ]; then
  cargo build --locked --release -p oort-cli --bin oort \
    --manifest-path "$ROOT/server-rust/Cargo.toml" --target "$triple"
else
  cargo build --locked -p oort-cli --bin oort \
    --manifest-path "$ROOT/server-rust/Cargo.toml" --target "$triple"
fi
built="${CARGO_TARGET_DIR:-$ROOT/server-rust/target}/$triple/$profile/oort"
is_mach_o "$built" || die "cargo did not produce a Mach-O at $built"
version="$(env -i "$built" --version 2>/dev/null | awk '{print $NF}')"
[ -n "$version" ] || version=0

helper="$TAURI_DIR/binaries/oort-cli.app"
stage="$TAURI_DIR/binaries/.oort-cli.app.tmp.$$"
rm -rf "$stage"
mkdir -p "$stage/Contents/MacOS"
cp "$built" "$stage/Contents/MacOS/oort"
# Symbols only (6.0 -> 4.9 MB): the workspace's release profile keeps them for the server.
[ "$profile" = debug ] || strip "$stage/Contents/MacOS/oort"
cat > "$stage/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>$HELPER_ID</string>
	<key>CFBundleExecutable</key>
	<string>oort</string>
	<key>CFBundleName</key>
	<string>oort-cli</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>14.0</string>
	<key>LSUIElement</key>
	<true/>
</dict>
</plist>
PLIST
chmod -R u=rwX,go=rX "$stage"
chmod 0755 "$stage/Contents/MacOS/oort"
# The release path re-signs it with Developer ID.
codesign --force --options runtime --sign - --identifier "$HELPER_ID" "$stage" >/dev/null 2>&1 \
  || die "ad-hoc sealing the helper bundle failed"
rm -rf "$helper"
mv "$stage" "$helper"
echo "build_oort_cli_helper: $helper" >&2
