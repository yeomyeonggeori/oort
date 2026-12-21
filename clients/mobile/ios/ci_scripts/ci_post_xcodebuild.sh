#!/bin/bash
#
# Xcode Cloud — post-xcodebuild verification of the notification-service embed.
#
# ## What this is for
#
# `docs/cicd/11-ios-push-device-check.md` §1 lists six things "the simulator
# cannot prove" and hands them to a person holding a phone. Two of them — A (the
# extension's **signed** entitlements still carry the shared keychain group) and
# half of C (the APNs environment the build was actually signed for) — stop being
# device-only the moment a build is signed with a real provisioning profile,
# which is exactly what Xcode Cloud does. So they move here, where they run on
# every build instead of whenever someone has 20 minutes and a cable.
#
# `scripts/build-sim.sh` already performs the simulator-provable subset (embed,
# bundle identifiers, Info.plist expansion) on every local build. This is
# deliberately its profile-signed sibling and not a copy: the checks that matter
# most below are the ones build-sim.sh documents as impossible for itself
# (build-sim.sh:137-141 — "an ad-hoc simulator signature embeds an empty
# entitlements dictionary").
#
# The failure this defends against is the runbook's worst one: nothing crashes,
# the build ships, and notifications simply arrive as "oort / 새 알림" forever.
#
# The last check (§6) is the app icon App Store Connect requires; its absence
# is otherwise found only when the upload is rejected (#2643).
#
# ## When it runs
#
# After every `xcodebuild` invocation in the workflow. Actions that produce no
# archive (test, analyze) are a deliberate no-op — asserting on an artifact the
# action never creates would turn a green test run red for an unrelated reason.
set -euo pipefail

APP_BUNDLE_ID="app.momo.ios"
NSE_BUNDLE_ID="app.momo.ios.NotificationService"
LIVE_ACTIVITY_BUNDLE_ID="app.momo.ios.LiveActivity"
KEYCHAIN_GROUP_SUFFIX="app.momo.ios.shared"
# App-only (#3026, ADR-0146 개정 2026-09-28 D-2): the Secure Enclave device key.
DEVICE_KEY_GROUP_SUFFIX="app.momo.ios.devicekey"
EXPECTED_TEAM="YWQQFQM38J"

log()  { printf '\n=== [ci_post_xcodebuild] %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

ARCHIVE="${CI_ARCHIVE_PATH:-}"
if [ -z "$ARCHIVE" ] || [ ! -d "$ARCHIVE" ]; then
  log "no archive for action '${CI_XCODEBUILD_ACTION:-<unset>}' — nothing to verify (normal for test/analyze)"
  exit 0
fi

APP="$ARCHIVE/Products/Applications/MomoMobile.app"
APPEX="$APP/PlugIns/MomoMobileNotificationService.appex"
WORK="$(mktemp -d -t momo-ci-post-xcodebuild)"
trap 'rm -rf "$WORK"' EXIT

log "archive=$ARCHIVE action=${CI_XCODEBUILD_ACTION:-<unset>}"
[ -d "$APP" ] || fail "$APP is missing from the archive."

# ---- 1. the extension is EMBEDDED, not merely built -------------------------
#
# The app builds, signs, uploads and launches perfectly well with the .appex
# absent. What breaks is visible only on a device, as content that never fills in.
[ -d "$APPEX" ] || fail "$APPEX is missing — this archive embedded no notification extension.
       Check the 'Embed Foundation Extensions' phase and the target dependency."

# ---- 2. each half is signed under its own identifier ------------------------
#
# An app that embeds an extension is signed twice, not once (docs/cicd/10 §0).
# An archive whose .appex was signed with the app's profile is accepted by
# xcodebuild and rejected by App Store Connect an hour later.
assert_signed_as() {
  local path="$1" expected="$2" out
  out="$(codesign -dv "$path" 2>&1)" || fail "codesign could not read $path"
  if grep -q 'linker-signed' <<<"$out"; then
    fail "$(basename "$path") is only linker-signed — no codesign pass ran on it."
  fi
  if ! grep -qx "Identifier=$expected" <<<"$out"; then
    fail "$(basename "$path") is signed under the wrong identifier (expected $expected):
$out"
  fi
  echo "ok: $(basename "$path") Identifier=$expected"
}
assert_signed_as "$APP" "$APP_BUNDLE_ID"
assert_signed_as "$APPEX" "$NSE_BUNDLE_ID"

# ---- 3. the Info.plist substitutions actually expanded ----------------------
#
# An unexpanded `$(AppIdentifierPrefix)` ships as the literal string; the
# keychain lookup then finds nothing, and MomoKeychainValueStore reads a miss as
# "no session" and fails open (build-sim.sh:108-115).
plist_value() { plutil -extract "$2" raw -o - "$1/Info.plist" 2>/dev/null || true; }

app_group="$(plist_value "$APP" MomoKeychainAccessGroup)"
nse_group="$(plist_value "$APPEX" MomoKeychainAccessGroup)"
for pair in "app:$app_group" "extension:$nse_group"; do
  case "${pair#*:}" in
    *'$('*|'') fail "MomoKeychainAccessGroup did not resolve in the ${pair%%:*} (got '${pair#*:}')." ;;
  esac
done
[ "$app_group" = "$nse_group" ] ||
  fail "MomoKeychainAccessGroup differs between the two processes ('$app_group' vs '$nse_group').
       They address one keychain item; a divergence fails open, silently."
echo "ok: MomoKeychainAccessGroup=$app_group in both processes"

# ---- 4. the SIGNED entitlements — the part only a real profile can show ------
#
# docs/cicd/11 §1 item A, and the reason this script exists. Declaring
# `keychain-access-groups` in a .entitlements file is not the same as being
# GRANTED it: the grant comes from the provisioning profile, and a profile
# missing the capability yields a build that installs, launches, and returns
# -34018 from every SecItemAdd — on device only.
#
# Written to a file per bundle rather than piped, because `plutil` is asked
# several different questions about the same document and `fail` inside a
# command substitution would only kill the subshell.
dump_entitlements() {
  # macOS 13+ prints an XML plist on stdout; anything ahead of the declaration is
  # codesign's own chatter and would make plutil reject the document. Chatter can
  # also FOLLOW the plist (first real Xcode Cloud run, build 2035: every extract
  # came back empty while the file was non-empty) — cut at </plist>, not EOF.
  codesign -d --entitlements - --xml "$1" 2>/dev/null | sed -n '/<?xml/,/<\/plist>/p' >"$2"
}
entitlement() { plutil -extract "$2" raw -o - "$1" 2>/dev/null || true; }

assert_keychain_grant() {
  local plist="$1" label="$2" app_id prefix want
  [ -s "$plist" ] || fail "$label carries NO entitlements at all.
       An ad-hoc signature does exactly this; a profile-signed one never does.
       If this fires on Xcode Cloud, the workflow is not signing with a profile."

  # `application-identifier` is injected by the provisioning profile — but WHEN
  # depends on the signer. Xcode Cloud's archive-stage signature carries the
  # .entitlements-declared grants (aps-environment, app groups, keychain groups)
  # and adds this key only at export re-sign — build 2039 diagnostic: lint-clean
  # plist, all three grants present, this key absent, while every export lane of
  # the same build was green. The property this script exists to defend is the
  # keychain grant below, and the team prefix lives inside that group string —
  # so the team assertion holds either way, and this key is asserted only when
  # the signer provided it. (owner 승인 2026-08-09 — 검증 게이트 전제 수정)
  app_id="$(entitlement "$plist" application-identifier)"
  if [ -n "$app_id" ]; then
    prefix="${app_id%%.*}"
    [ "$prefix" = "$EXPECTED_TEAM" ] ||
      fail "$label is signed under team prefix '$prefix', not $EXPECTED_TEAM.
       The App IDs, the App Group and the APNs key all live in $EXPECTED_TEAM
       (docs/cicd/10 §0)."
    echo "ok: $label application-identifier=$app_id"
  else
    echo "ok: $label archive-stage signature — no application-identifier; team is asserted via the keychain group below"
  fi

  want="$EXPECTED_TEAM.$KEYCHAIN_GROUP_SUFFIX"
  plutil -extract keychain-access-groups xml1 -o - "$plist" 2>/dev/null |
    grep -qF "<string>$want</string>" || {
    # This is now the load-bearing assertion — show the document, not just the
    # verdict (a red line without evidence costs a 12-minute cloud round-trip).
    log "diagnostic($label): plutil -lint => $(plutil -lint "$plist" 2>&1 || true)"
    log "diagnostic($label): dumped entitlements (head):"
    head -c 1200 "$plist" >&2 || true
    printf '\n' >&2
    fail "$label was signed WITHOUT the shared keychain group $want.
       The profile does not carry keychain-access-groups. On device the extension
       then cannot read the push-fetch session, and every notification stays the
       relay placeholder (docs/cicd/11 §3-1)."
  }
  echo "ok: $label was granted $want"
}

dump_entitlements "$APP" "$WORK/app.plist"
dump_entitlements "$APPEX" "$WORK/appex.plist"
assert_keychain_grant "$WORK/app.plist" "the app"
assert_keychain_grant "$WORK/appex.plist" "the extension"

# The extension must NOT declare aps-environment: it is woken to rewrite a
# notification the HOST app registered for, and declaring it would demand a Push
# capability on an App ID that never uses one
# (NotificationService/MomoMobileNotificationService.entitlements).
[ -z "$(entitlement "$WORK/appex.plist" aps-environment)" ] ||
  fail "the extension was signed WITH aps-environment. It is not an APNs client;
       this is a signing-time surprise waiting at submission."
echo "ok: the extension carries no aps-environment"

# ---- 4b. the device-key group is the APP's alone ----------------------------
#
# #3026, ADR-0146 개정 2026-09-28 D-2. The Secure Enclave device key lives in
# $DEVICE_KEY_GROUP_SUFFIX so that the notification extension cannot read its
# handle or raise Face ID for it — which is what makes "a locked-screen
# notification reply is never an instruction" a keychain property.
#
# Both halves have to be checked on the SIGNED product. The profiles grant the
# team wildcard (`$EXPECTED_TEAM.*`, measured on the local Team/Store profiles
# 2026-09-28), so the profile would happily grant the extension this group too:
# the only thing keeping it out is the extension's .entitlements file, and this
# is where a regression there becomes visible after signing.
device_key_group="$EXPECTED_TEAM.$DEVICE_KEY_GROUP_SUFFIX"
# The group arrays are captured first and grepped from a here-string: under
# pipefail, `plutil | grep -q` can lose to SIGPIPE, and in the extension check
# that would read as "not found" — a false GREEN (review of #3043, N-1).
app_groups="$(plutil -extract keychain-access-groups json -o - "$WORK/app.plist" 2>/dev/null || true)"
grep -qF "\"$device_key_group\"" <<<"$app_groups" ||
  fail "the app was signed WITHOUT the device-key group $device_key_group.
       Every Secure Enclave device-key call then returns -34018 on device and the
       phone can never sign an instruction (src/deviceKey/native.ts)."
echo "ok: the app was granted $device_key_group"
# Exactly the shared group, nothing else: a wildcard or any extra group would
# pass a "devicekey is absent" grep while still granting the enclave handle.
appex_groups="$(plutil -extract keychain-access-groups json -o - "$WORK/appex.plist" 2>/dev/null || true)"
[ "$appex_groups" = "[\"$EXPECTED_TEAM.$KEYCHAIN_GROUP_SUFFIX\"]" ] ||
  fail "the EXTENSION was signed with keychain groups ${appex_groups:-<none>},
       not exactly [\"$EXPECTED_TEAM.$KEYCHAIN_GROUP_SUFFIX\"]. The notification
       extension must never reach the device key (ADR-0146 D-2).
       Fix NotificationService/MomoMobileNotificationService.entitlements."
echo "ok: the extension carries exactly $EXPECTED_TEAM.$KEYCHAIN_GROUP_SUFFIX (no $DEVICE_KEY_GROUP_SUFFIX)"
app_dk="$(plist_value "$APP" MomoDeviceKeyAccessGroup)"
[ "$app_dk" = "$device_key_group" ] ||
  fail "the app's MomoDeviceKeyAccessGroup is '${app_dk:-<missing>}', not $device_key_group.
       MomoDeviceKeyStore refuses any other value, so the device key would be unusable."
[ -z "$(plist_value "$APPEX" MomoDeviceKeyAccessGroup)" ] ||
  fail "the extension's Info.plist carries MomoDeviceKeyAccessGroup; it must not."
echo "ok: MomoDeviceKeyAccessGroup=$app_dk in the app only"

# ---- 4c. the communication-notifications capability is the APP's alone -------
#
# #4316, ADR-0204 증보 5. The notification extension turns a push into a communication notification (the sender's
# round photo, the app icon small at its corner), and iOS only allows that for an app signed with
# `com.apple.developer.usernotifications.communication`. It is an APP-target capability (Apple's "Implementing
# communication notifications"; Buzz ships it the same way) and an App ID capability: the App Store Connect API has no
# `capabilityType` for it, so it is switched on by hand in the developer portal and the Xcode-managed profile has to be
# regenerated afterwards (docs/runbooks/ios-testflight.md, owner only). A profile that predates the switch makes the
# archive fail signing, loudly — but only a signed product can show that the grant really arrived, and what it costs
# when it did not is quiet: every message notification falls back to the plain look with no photo.
#
# `plutil` reads a dotted key as a key path, so the dots are escaped.
COMMUNICATION_KEY='com\.apple\.developer\.usernotifications\.communication'
[ "$(entitlement "$WORK/app.plist" "$COMMUNICATION_KEY")" = "true" ] ||
  fail "the app was signed WITHOUT com.apple.developer.usernotifications.communication.
       The extension then cannot dress a push as a communication notification (no sender photo, no
       conversation name): every message notification stays the plain look. The App ID capability
       'Communication Notifications' is not on, or the profile was not regenerated after it was
       (docs/adr/0204 증보 5, docs/runbooks/ios-testflight.md)."
echo "ok: the app was granted communication notifications"
[ -z "$(entitlement "$WORK/appex.plist" "$COMMUNICATION_KEY")" ] ||
  fail "the extension was signed WITH the communication capability. It is the app's: the extension
       donates inside the app's bundle and its App ID has no such capability
       (NotificationService/MomoMobileNotificationService.entitlements)."
echo "ok: the extension carries no communication capability"

# ---- 5. the APNs environment agrees with itself -----------------------------
#
# docs/cicd/11 §3-2: a build whose token is minted against one APNs host and
# delivered from the other produces notifications that simply never arrive, and
# the runbook's stop rule is "the environment must match what it was signed for".
# `src/push/native.ts` refuses to register at all when the Info.plist value is
# missing or unexpanded — so the mismatch is silent in the other direction too.
aps_plist="$(plist_value "$APP" MomoAPNSEnvironment)"
aps_signed="$(entitlement "$WORK/app.plist" aps-environment)"
case "$aps_plist" in
  development|production) ;;
  *) fail "MomoAPNSEnvironment is '${aps_plist:-<missing>}'; the app refuses to register for push in that state (src/push/native.ts)." ;;
esac
[ -n "$aps_signed" ] || fail "the app was signed without aps-environment — its APNs registration cannot work."
[ "$aps_signed" = "$aps_plist" ] ||
  fail "the APNs environment disagrees with itself: the signed entitlement says
       '$aps_signed', Info.plist says '$aps_plist'. The token would be minted
       against one host and pushed from the other."
echo "ok: MomoAPNSEnvironment=$aps_plist, signed aps-environment=$aps_signed"

# ---- 6. the app icon App Store Connect requires -----------------------------
#
# The first upload (build 3023, #2643) was rejected for having no icon: 90713
# (no CFBundleIconName), 90022 (iPhone 120), 90023 (iPad 152/167, because
# TARGETED_DEVICE_FAMILY includes the iPad). The build, the signing and every
# check above were green: an AppIcon set without an image compiles with no
# warning. actool writes these keys and Assets.car only from a set that has one.
# On iOS it writes CFBundleIconName inside each CFBundlePrimaryIcon, not at the
# top level (Xcode 26.5, #2643 rehearsal), so that is where it is read.
missing=""
for key in CFBundleIcons 'CFBundleIcons~ipad'; do
  [ -n "$(plist_value "$APP" "$key.CFBundlePrimaryIcon.CFBundleIconName")" ] ||
    missing="$missing $key.CFBundlePrimaryIcon.CFBundleIconName"
done
[ -f "$APP/Assets.car" ] || missing="$missing Assets.car"
[ -z "$missing" ] ||
  fail "the app has no app icon — missing:$missing.
       App Store Connect rejects this upload (90713/90022/90023). The AppIcon set in
       ios/MomoMobile/Images.xcassets must hold its 1024 image (#2643)."
echo "ok: CFBundleIconName=$(plist_value "$APP" CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconName) in CFBundleIcons and CFBundleIcons~ipad, Assets.car present"

# ---- 7. the Live Activity widget extension (#7523, LA-P1) -------------------
LIVE_APPEX="$APP/PlugIns/MomoMobileLiveActivity.appex"
[ "$(plist_value "$APP" NSSupportsLiveActivities)" = "true" ] ||
  fail "the app's Info.plist does not declare NSSupportsLiveActivities=true."
echo "ok: NSSupportsLiveActivities=true"

[ -d "$LIVE_APPEX" ] ||
  fail "$LIVE_APPEX is missing — this archive embedded no Live Activity widget extension.
       Check the 'Embed Foundation Extensions' phase and the target dependency."
assert_signed_as "$LIVE_APPEX" "$LIVE_ACTIVITY_BUNDLE_ID"

dump_entitlements "$LIVE_APPEX" "$WORK/live_appex.plist"
[ -z "$(entitlement "$WORK/live_appex.plist" aps-environment)" ] ||
  fail "MomoMobileLiveActivity was signed WITH aps-environment; it is not an APNs client."
[ -z "$(entitlement "$WORK/live_appex.plist" "$COMMUNICATION_KEY")" ] ||
  fail "MomoMobileLiveActivity was signed WITH communication notifications; that belongs to the app only."
live_kc_groups="$(plutil -extract keychain-access-groups json -o - "$WORK/live_appex.plist" 2>/dev/null || true)"
[ -z "$live_kc_groups" ] ||
  fail "MomoMobileLiveActivity was signed WITH keychain-access-groups ($live_kc_groups); it must carry none."
echo "ok: MomoMobileLiveActivity signed under $LIVE_ACTIVITY_BUNDLE_ID with least-privilege entitlements"

log "notification-service, live-activity embed and app icon verified on a profile-signed archive"
