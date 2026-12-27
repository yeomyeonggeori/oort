#!/usr/bin/env bash
# The `oort` tool in the desktop app (#8080, ADR-0190 D3-o): what
# build_oort_cli_helper.sh --verify-bundle refuses, and what publish_next_build.sh
# signs, in which order and with which arguments. Made-up bundles, ad-hoc
# signatures, a fake codesign for the team checks and the publish run. No
# keychain identity, no network, nothing outside a temporary folder.
#
# Run by test_desktop_provisioning_profile.sh, which the docs-full gate runs.
# shellcheck disable=SC2016 # the fakes and the changes are code for later
set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
CHECK="$ROOT/scripts/desktop/build_oort_cli_helper.sh"
PUBLISH="$ROOT/scripts/publish_next_build.sh"
CLI_ID="app.momo.desktop.cli"

[ "$(uname)" = Darwin ] || { echo "[oort-helper] skip: needs macOS"; exit 0; }

W="$(mktemp -d "${TMPDIR:-/tmp}/oort-helper-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT INT TERM

fails=0
pass() { echo "[oort-helper] ok: $*"; }
bad() { echo "[oort-helper] FAIL: $*" >&2; fails=$((fails + 1)); }

# ---- one path and one identifier, in every file that spells them ----------------------------

if python3 - "$ROOT" >"$W/out" 2>&1 <<'PY'
import json, re, sys
root = sys.argv[1]
def one(path, pattern):
    found = re.findall(pattern, open("%s/%s" % (root, path), encoding="utf-8").read(), re.M)
    if len(set(found)) != 1:
        raise SystemExit("%s: %s matched %r" % (path, pattern, found))
    return found[0]
conf = json.load(open(root + "/clients/desktop/src-tauri/tauri.conf.json", encoding="utf-8"))
bundled = [k for k, v in conf["bundle"]["macOS"]["files"].items() if v == "binaries/oort-cli.app"]
script = "scripts/desktop/build_oort_cli_helper.sh"
rust = "clients/desktop/src-tauri/src/bundled_oort.rs"
places = {
    "tauri.conf.json": bundled[0] if len(bundled) == 1 else bundled,
    script: one(script, r'^HELPER_REL="Contents/([^"]+)"'),
    rust: one(rust, r'^pub const HELPER_BUNDLE: &str = "([^"]+)"'),
    "publish_next_build.sh": one("scripts/publish_next_build.sh", r'CLI_HELPER_PATH="\$APP_PATH/Contents/([^"]+)"'),
}
if set(places.values()) != {"Helpers/oort-cli.app"}:
    raise SystemExit("the helper's place differs: %r" % places)
ids = {one(script, r'^HELPER_ID="([^"]+)"'), one("scripts/publish_next_build.sh", r'--identifier (\S+)')}
if ids != {"app.momo.desktop.cli"} or conf["identifier"] in ids:
    raise SystemExit("the helper's identifier differs, or is the app's: %r" % ids)
PY
then pass "place and identifier are the same in the config, the shell, the build and the publish script"
else bad "$(cat "$W/out")"; fi

# ---- --verify-bundle -------------------------------------------------------------------------

cat >"$W/tool.c" <<'C'
#include <stdio.h>
int main(void) { puts("oort-cli 0.0.0"); return 0; }
C
cc -arch arm64 -arch x86_64 -o "$W/both" "$W/tool.c"
cc -arch arm64 -o "$W/arm64" "$W/tool.c"
cc -arch x86_64 -o "$W/x86_64" "$W/tool.c"
printf '#!/bin/sh\necho oort-cli 0.0.0\n' >"$W/script"
/usr/libexec/PlistBuddy -c 'Add :com.apple.security.network.client bool true' "$W/ent.plist" >/dev/null

# bundle <name> [key=value ...]: a good one, then what the case changes.
bundle() {
  local name="$1"; shift
  local main=both tool=both plist_id="$CLI_ID" sign_id="$CLI_ID" options=runtime ent="" seal=1 profile="" chmod=755 "$@"
  APP="$W/$name/oort.app"
  local helper="$APP/Contents/Helpers/oort-cli.app"
  mkdir -p "$APP/Contents/MacOS" "$helper/Contents/MacOS"
  /usr/libexec/PlistBuddy -c 'Add :CFBundleExecutable string momo-desktop' \
    -c 'Add :CFBundleIdentifier string app.momo.desktop' "$APP/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c 'Add :CFBundleExecutable string oort' -c 'Add :CFBundlePackageType string APPL' \
    -c "Add :CFBundleIdentifier string $plist_id" "$helper/Contents/Info.plist" >/dev/null
  cp "$W/$main" "$APP/Contents/MacOS/momo-desktop"
  cp "$W/$tool" "$helper/Contents/MacOS/oort"
  chmod "$chmod" "$helper/Contents/MacOS/oort"
  [ -z "$profile" ] || echo profile >"$helper/Contents/embedded.provisionprofile"
  if [ "$seal" = 1 ]; then
    codesign --force --sign - --identifier "$sign_id" ${options:+--options "$options"} \
      ${ent:+--entitlements "$ent"} "$helper" 2>/dev/null
  else
    codesign --remove-signature "$helper/Contents/MacOS/oort" 2>/dev/null || true
  fi
  codesign --force --sign - "$APP" 2>/dev/null || true
}
verdict() { # <label> ok|<fragment> [--require-signed]
  local label="$1" want="$2"; shift 2
  if "$CHECK" --verify-bundle "$APP" "$@" >"$W/out" 2>&1; then
    if [ "$want" = ok ]; then pass "$label"; else bad "$label: expected RED, the check passed"; fi
  elif [ "$want" != ok ] && grep -qF -- "$want" "$W/out"; then pass "$label (RED: $(grep -F -- "$want" "$W/out" | head -1))"
  else bad "$label: $(cat "$W/out")"; fi
}

bundle good
verdict "a sealed helper for both architectures" ok
verdict "the same without a team, when a team is required" "not team-signed" --require-signed
bundle arm main=arm64 tool=arm64
verdict "an Apple silicon build" ok
if arch -x86_64 /usr/bin/true 2>/dev/null; then
  bundle intel main=x86_64 tool=x86_64
  verdict "an Intel build" ok
else echo "[oort-helper] skip: no Rosetta, the Intel tool cannot be run"; fi

bundle none
rm -r "$APP/Contents/Helpers/oort-cli.app"
verdict "no helper" "has no Contents/Helpers/oort-cli.app"
bundle appid plist_id=app.momo.desktop sign_id=app.momo.desktop
verdict "the app's identifier" "carries the app's identifier"
bundle appsig sign_id=app.momo.desktop
verdict "signed under the app's identifier" "helper signing identifier 'app.momo.desktop'"
bundle otherid plist_id=app.momo.desktop.tool sign_id=app.momo.desktop.tool
verdict "another identifier" "!= $CLI_ID"
bundle thin tool=arm64
verdict "one architecture in an app for two" "oort is built for 'arm64', the app for 'arm64 x86_64'"
bundle wrong main=arm64 tool=x86_64
verdict "the other architecture" "oort is built for 'x86_64', the app for 'arm64'"
bundle text tool=script
verdict "a script in its place" "is not a Mach-O"
bundle unsealed seal=0
verdict "no seal" "not sealed"
bundle changed
/usr/libexec/PlistBuddy -c 'Add :Changed string yes' "$APP/Contents/Helpers/oort-cli.app/Contents/Info.plist" >/dev/null
verdict "changed after sealing" "not sealed"
bundle soft options=
verdict "no hardened runtime" "lacks the hardened runtime"
bundle entitled ent="$W/ent.plist"
verdict "an entitlement" "carries entitlements"
bundle profiled profile=1
verdict "a provisioning profile" "embedded.provisionprofile"
bundle open chmod=775
verdict "a file the group can change" "writable by group or others"

# The team: a codesign that answers for the bundle's teams and asks the real one the rest.
mkdir -p "$W/teams"
cat >"$W/teams/codesign" <<'SH'
#!/bin/bash
case "$1 ${!#}" in
  "-dv "*/oort-cli.app) /usr/bin/codesign "$@" 2>&1 | sed "s/^TeamIdentifier=.*/TeamIdentifier=$HELPER_TEAM/" >&2 ;;
  "-dv "*/oort.app) /usr/bin/codesign "$@" 2>&1 | sed "s/^TeamIdentifier=.*/TeamIdentifier=$APP_TEAM/" >&2 ;;
  "--verify "*/oort-cli.app) case "$2" in -R=*) exit "$PASSES_FOR_APP" ;; esac; exec /usr/bin/codesign "$@" ;;
  *) exec /usr/bin/codesign "$@" ;;
esac
SH
chmod +x "$W/teams/codesign"
teams() { # <app team> <helper team> <exit of the app's own requirement on the helper> <label> <want>
  APP_TEAM="$1" HELPER_TEAM="$2" PASSES_FOR_APP="$3" PATH="$W/teams:$PATH" verdict "$4" "$5" --require-signed
}
bundle team
teams ONE ONE 1 "the app's team" ok
teams ONE TWO 1 "another team" "helper team 'TWO' != app team 'ONE'"
teams ONE "not set" 1 "no team on the helper" "helper team 'not set'"
teams ONE ONE 0 "a helper workd would take for the app" "satisfies the app's peer requirement"
echo changed >"$APP/Contents/MacOS/extra"
teams ONE ONE 1 "an app changed after signing" "app fails codesign --verify --strict --deep"

# ---- publish_next_build.sh, run to its dry-run stop with fakes ---------------------------------

FAKE="$W/fake"; mkdir -p "$FAKE"
fake() { # <name>: log the call, then run the body from stdin
  { printf '#!/bin/bash\n{ printf "%%s" %s; printf " %%s" "$@"; echo; } >>"$CALLS"\n' "$1"; cat; } >"$FAKE/$1"
  chmod +x "$FAKE/$1"
}
fake codesign <<'SH'
case "$*" in *--xml*) echo com.apple.security.device.audio-input ;; esac
SH
fake cargo <<'SH'
b=src-tauri/target/release/bundle
mkdir -p $b/macos/oort.app/Contents/Helpers/{momo-workd,oort-cli}.app/Contents $b/dmg
echo dmg >$b/dmg/oort_9.9.9-next.1_test.dmg
SH
for name in xcrun gh security; do echo 'exit 1' | fake "$name"; done

# publish <name> <script>: its calls in $W/<name>.calls
publish() {
  local repo="$W/$1/repo"; CALLS="$W/$1.calls"
  mkdir -p "$repo/scripts/desktop" "$repo/clients/desktop" "$W/$1/home"
  cp "$2" "$repo/scripts/publish_next_build.sh"
  for s in check_provisioning_profile build_workd_sidecar build_oort_cli_helper build_styled_dmg; do
    printf '#!/bin/bash\necho "%s $*" >>"$CALLS"\n%s\n' "$s" "$([ "$s" != build_styled_dmg ] || echo 'echo dmg >"$2"')" >"$repo/scripts/desktop/$s.sh"
    chmod +x "$repo/scripts/desktop/$s.sh"
  done
  echo fixture >"$W/$1/fixture"
  (
    cd "$repo"
    export HOME="$W/$1/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null CALLS PATH="$FAKE:$PATH"
    export MOMO_SIGN_IDENTITY=IDENTITY MOMO_UPDATER_KEY="$W/$1/fixture"
    export MOMO_PROVISIONING_PROFILE="$W/$1/fixture" MOMO_WORKD_PROVISIONING_PROFILE="$W/$1/fixture"
    git init -q . && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m t
    bash scripts/publish_next_build.sh --version 9.9.9-next.1 --dry-run
  ) >"$W/$1.out" 2>&1
}
order() { # <calls>: workd, oort, the app, then the checks, and nothing beyond the dry run
  python3 - "$1" <<'PY'
import re, sys
app = "clients/desktop/src-tauri/target/release/bundle/macos/oort.app"
conf = "clients/desktop/src-tauri/Entitlements"
sign = "codesign --force --options runtime --timestamp"
want = [
    "cargo tauri build",
    "%s --entitlements %s.workd.plist --sign IDENTITY %s/Contents/Helpers/momo-workd.app" % (sign, conf, app),
    "%s --identifier app.momo.desktop.cli --sign IDENTITY %s/Contents/Helpers/oort-cli.app" % (sign, app),
    "%s --entitlements %s.app.plist --sign IDENTITY %s" % (sign, conf, app),
    "check_provisioning_profile --verify-app",
    "build_workd_sidecar --verify-bundle %s --require-signed" % app,
    "build_oort_cli_helper --verify-bundle %s --require-signed" % app,
    "build_styled_dmg",
]
calls = open(sys.argv[1], encoding="utf-8").read().splitlines()
calls = [c for c in calls if " --sign " in c or not c.startswith("codesign")]
calls = [c for c in calls if not c.startswith("check_provisioning_profile --profile") and "--target workd" not in c]
if len(calls) != len(want) or not all(c.startswith(w) if w.endswith(("build", "--verify-app", "dmg")) else c == w for c, w in zip(calls, want)):
    raise SystemExit("calls were:\n  " + "\n  ".join(calls))
PY
}

if publish real "$PUBLISH" && order "$W/real.calls" >"$W/out" 2>&1 && grep -q "dry run: stopping" "$W/real.out"; then
  pass "publish_next_build.sh signs workd, oort, then the app, and checks all three before notarization"
else bad "publish_next_build.sh: $(cat "$W/out") $(tail -5 "$W/real.out")"; fi

# Each of these has to be noticed.
broken() { # <name> <label> <python that changes `text`>
  python3 - "$PUBLISH" "$W/$1.sh" "$3" <<'PY'
import re, sys
text = before = open(sys.argv[1], encoding="utf-8").read()
start = text.index('CLI_HELPER_PATH="$APP_PATH'); end = text.index("install -m 0644", start)
block = text[start:end]
scope = {"text": text, "block": block, "re": re}
exec(sys.argv[3], scope)
if scope["text"] == before:
    raise SystemExit("the change did nothing")
open(sys.argv[2], "w", encoding="utf-8").write(scope["text"])
PY
  # It still runs to its end: red for the order, not for a script that broke.
  if ! publish "$1" "$W/$1.sh" || ! grep -q "dry run: stopping" "$W/$1.out"; then bad "$2: $(tail -3 "$W/$1.out")"
  elif order "$W/$1.calls" >/dev/null 2>&1; then bad "$2: not noticed"
  else pass "$2 (RED)"; fi
}
broken late "oort signed after the app" \
  'text = text.replace(block, "").replace("\"$PROFILE_CHECK\" --verify-app", block + "\"$PROFILE_CHECK\" --verify-app")'
broken unsigned "oort left as the build sealed it" 'text = text.replace(block, "")'
broken appident "oort signed under the app's identifier" 'text = text.replace("--identifier app.momo.desktop.cli", "--identifier app.momo.desktop")'
broken given "oort given entitlements" 'text = text.replace("--identifier app.momo.desktop.cli", "--identifier app.momo.desktop.cli --entitlements \"$APP_ENTITLEMENTS\"")'
broken soften "oort signed without the hardened runtime" 'text = text.replace(block, block.replace("--options runtime ", ""))'
broken deep "the app signed with --deep, over the helpers" 'text = text.replace("--entitlements \"$APP_ENTITLEMENTS\" --sign", "--deep --entitlements \"$APP_ENTITLEMENTS\" --sign")'
broken unchecked "the finished bundle not checked" 'text = text.replace("scripts/desktop/build_oort_cli_helper.sh --verify-bundle", "true --verify-bundle")'

if [ "$fails" -gt 0 ]; then
  echo "[oort-helper] $fails failure(s)" >&2
  exit 1
fi
echo "[oort-helper] all checks passed"
