#!/usr/bin/env bash
#
# Run the measurement harness on a booted simulator and capture the answers.
#
# What it measures (see `measure/harness.tsx`):
#   1. anchor movement when a message arrives while the reader is scrolled back
#   2. anchor movement when older messages are prepended
#   3. the gap between the composer's bottom edge and the keyboard's top edge
#   4. the `Origin` header React Native's WebSocket sends
#   5. Work jobs (the old Work Console)/detail in both schemes and an accessibility text size
#   6. the composer's growth cap under Dynamic Type (#1443)
#
# Simulator, deliberately. Spike #837 established that this is the one property
# where the simulator does NOT lie: the reversed-list numbers came out the same
# on the simulator and on owner's iPhone (FlashList 67.3 = 67.3, Legend 92.3 ≈
# 91.3). IME and push are the ones that need a device, and neither is measured
# here.
#
# The hardware keyboard is disconnected first: with the Mac's keyboard attached
# the software keyboard never appears and step 3 measures nothing.
set -euo pipefail

# >>> surface-preflight
# 시뮬레이터·Metro·출력 폴더를 건드리기 **전에** 묻는다(#5172): 이 스크립트가 찍는 모든 표면(`capture_surface <이름> …`)을 하네스가
# 아는가. `-momoMeasure <이름>` 은 아무 이름이나 받고, 하네스가 모르는 이름은 「알 수 없는 표면」 안내 화면을 그리는데 그것도 멀쩡한
# 사진으로 남는다(#2864 가 지운 `WORK-CONSOLE` 이 이 스크립트에서 그렇게 찍혔고, 검증 줄은 `APPROVED` 를 그렇게 받았다). 모르는 이름이
# 있으면 여기서 멈춘다. 이름은 스크립트 자신의 `capture_surface` 줄에서 읽는다(공백 없는 이름이라 따옴표 없이 펼친다).
# 아래 `cd` 보다 **앞**에 둔다: 이 스크립트는 어느 폴더에서 불러도 되고, 상대 경로로 불린 `$0` 은 `cd` 뒤에는 가리키는 곳이 달라진다.
node "$(cd "$(dirname "$0")" && pwd)/../measure/known-surface.cjs" $(grep -E '^capture_surface +[A-Za-z0-9+_-]+ ' "$0" | awk '{print $2}' | sort -u)
# <<< surface-preflight

cd "$(dirname "$0")/.."

# shellcheck source=scripts/devtools-shell.sh
. scripts/devtools-shell.sh

BUNDLE_ID="app.momo.ios"
OUT_DIR="${1:-measure/out}"
mkdir -p "$OUT_DIR"

echo "==> disconnecting the simulator's hardware keyboard"
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false || true

echo "==> starting the Origin stub"
node measure/origin-stub.mjs > "$OUT_DIR/origin-stub.log" 2>&1 &
STUB_PID=$!

# One exit handler for every stage of the run. It used to be re-armed as a longer
# one-liner each time a stage had something more to undo; with the DevTools sweep
# below that was three copies of one long line. Every name it reads is empty until its
# stage has run, so it is safe from the first moment it is armed (`set -u`).
cleanup_run() {
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null || true
  # The DevTools windows this run opened (#5531), while this run's Metro is still up.
  # Only after a baseline was taken — see scripts/devtools-shell.sh.
  if [ "${DEVTOOLS_BASELINE_TAKEN:-0}" = "1" ]; then
    devtools_shells_close "${METRO_PORT:-}" "${DEVTOOLS_BASELINE:-}" || true
  fi
  # `OWN_METRO_PID` is empty when this checkout was already being served.
  [ -n "${OWN_METRO_PID:-}" ] && kill "$OWN_METRO_PID" 2>/dev/null || true
  # A failure after the Dynamic Type change must also restore the simulator's setting.
  [ -n "${ORIGINAL_CONTENT_SIZE:-}" ] && xcrun simctl ui booted content_size "$ORIGINAL_CONTENT_SIZE" >/dev/null 2>&1 || true
}
DEVTOOLS_BASELINE=""
DEVTOOLS_BASELINE_TAKEN=0
trap cleanup_run EXIT
sleep 1

echo "==> bringing the simulator window to the front"
# A background simulator window is not key, so the app cannot become first
# responder and the software keyboard never appears — step 3 then measures
# nothing while steps 1 and 2 still pass, which reads as a partial run.
osascript -e 'tell application "Simulator" to activate' || true
sleep 2

# ---- Metro, and WHOSE -------------------------------------------------------
# A Metro from ANOTHER worktree answers on 8081 exactly like ours and serves that
# worktree's JavaScript. This script used to take whatever was listening, so a
# run could measure a different checkout and print the numbers as if they were
# this one's — which is how a measurement quietly becomes an anecdote. It is not
# hypothetical: goal RN-P2 hit it, with `momo-tracks/engine` holding the port.
#
# `gate/run.mjs` already guards this and says why; the harness whose numbers go
# into a PR has more reason to, not less. The question is answered exactly rather
# than by inference — `@react-native-community/cli`'s status middleware puts the
# project root in a response header — and the app is pointed at ours with
# `RCT_jsLocation` (read by `RCTBundleURLProvider.mm` out of NSUserDefaults), so
# nobody else's dev loop is ended to run a measurement.
PROJECT_ROOT="$(pwd)"
METRO_PORT=8081
OWN_METRO_PID=""
ORIGINAL_CONTENT_SIZE=""

metro_root() {
  curl -s -D - -o /dev/null "http://127.0.0.1:$1/status" 2>/dev/null \
    | awk 'tolower($1) == "x-react-native-project-root:" {print $2}' \
    | tr -d '\r'
}

if [ "$(metro_root "$METRO_PORT")" = "$PROJECT_ROOT" ]; then
  echo "==> metro :$METRO_PORT (already serving this checkout)"
else
  METRO_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  echo "==> metro :$METRO_PORT (started for this run — :8081 is not this checkout)"
  # What a tap on the dev build's "Open debugger" strip opens depends on the React
  # Native version; lane-phone.sh has the whole story (#5083, #5531). In short:
  # RN 0.86 opens the standalone DevTools app, and CHROME_PATH=/usr/bin/false only
  # blocks the Chrome fallback. The launch arguments below keep the strip from being
  # drawn (`measure/automation.ts`), and `cleanup_run` closes any DevTools window
  # this run opened anyway.
  CHROME_PATH=/usr/bin/false node node_modules/react-native/cli.js start --port "$METRO_PORT" \
    > "$OUT_DIR/metro.log" 2>&1 &
  OWN_METRO_PID=$!
  for _ in $(seq 1 90); do
    [ "$(metro_root "$METRO_PORT")" = "$PROJECT_ROOT" ] && break
    sleep 1
  done
  if [ "$(metro_root "$METRO_PORT")" != "$PROJECT_ROOT" ]; then
    echo "error: metro did not come up on :$METRO_PORT — see $OUT_DIR/metro.log" >&2
    exit 1
  fi
fi

# The DevTools windows already open for this Metro, before the app is touched
# (scripts/devtools-shell.sh): `cleanup_run` closes only the ones that appear after
# this, whether this run started the Metro or reused one that was already serving
# the checkout. From here on the exit handler sweeps.
DEVTOOLS_BASELINE="$(devtools_baseline_for_port "$METRO_PORT")"
DEVTOOLS_BASELINE_TAKEN=1

echo "==> launching with -momoMeasure YES"
xcrun simctl terminate booted "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl launch booted "$BUNDLE_ID" --args \
  -momoMeasure YES -RCT_jsLocation "127.0.0.1:$METRO_PORT"

echo "==> waiting for the harness to finish (it runs itself)"
# The keyboard travel is measured three times (idle / busy JS / blocked JS), each
# raise followed by a hide so the next one starts from the floor — ~11s of
# keyboard on top of what the scroll claims need. goal RN-P3 added a SECOND
# self-send probe (three screens back, the ordinary distance) which costs ~6s
# more, and a screenshot taken before the harness finishes prints 측정 중… for
# rows that were about to answer.
#
# goal RN-U1 adds two more claims at the end: a keyboard raise+dismiss on the
# channel stage (~3s), then a stage swap to a SHORT thread, another raise, and a
# reply probe with its own retry loop (~8s). The stage swap is the reason this is
# a wall clock rather than a poll — the second `ConversationLayout` has to mount
# and lay out before anything about it is true.
sleep 95

echo "==> capturing"
xcrun simctl io booted screenshot "$OUT_DIR/measure.png"

echo "==> capturing the states that a live server never shows"
xcrun simctl terminate booted "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl launch booted "$BUNDLE_ID" --args \
  -momoMeasure STATES -RCT_jsLocation "127.0.0.1:$METRO_PORT"
sleep 6
xcrun simctl io booted screenshot "$OUT_DIR/states.png"

# #1292 Work Console surfaces. Both schemes are explicit and the seeded rows
# contain long Korean project/host/channel/plan copy so narrow-width wrapping is
# reviewed on the exact shipping components rather than inferred from styles.
capture_surface() {
  local mode="$1"
  local file="$2"
  # 모르는 이름이면 앱을 띄우기 전에 멈춘다(#5172) — 안 그러면 「알 수 없는 표면」 안내 화면이 사진 한 장으로 남는다. 위의 시작 점검이
  # 스크립트 안의 이름을 미리 거르고, 이 줄은 이름을 계산해서 넘기는 호출도 같은 문을 지나게 한다.
  node measure/known-surface.cjs "$mode" > /dev/null || exit 1
  xcrun simctl terminate booted "$BUNDLE_ID" 2>/dev/null || true
  xcrun simctl launch booted "$BUNDLE_ID" --args \
    -momoMeasure "$mode" -RCT_jsLocation "127.0.0.1:$METRO_PORT"
  sleep 6
  xcrun simctl io booted screenshot "$OUT_DIR/$file"
}

# The Work Console screen is now `WorkJobsScreen` (「작업」, ADR-0202 D6): #2864 deleted
# `WorkConsoleScreen`, so the harness has not known `WORK-CONSOLE` since, and this script kept
# capturing the 「알 수 없는 표면」 page under that name (#5172). `WORK-JOBS` is its successor.
capture_surface WORK-JOBS work-jobs-dark.png
capture_surface WORK-DETAIL work-detail-dark.png
capture_surface LIGHT-WORK-JOBS work-jobs-light.png
capture_surface LIGHT-WORK-DETAIL work-detail-light.png

# #1422 컴포저 플레이스홀더. 폰에는 웹의 `composer-placeholder` 대응물이 없고
# 예산은 더 빡빡하다 — 이 두 장이 그 예산을 사진으로 든다: 배송되는 `Composer` 를
# 세 이름으로 세우고, 위의 계측 줄이 같은 문장을 **이 기기의 입력창**과 **문서된
# 390pt 예산 상자** 둘에서 재서 줄 수를 적는다.
capture_surface COMPOSER-PLACEHOLDER composer-placeholder-dark.png
capture_surface LIGHT-COMPOSER-PLACEHOLDER composer-placeholder-light.png

# #1443 성장 상한. 기본 크기에서 이 장이 하는 일은 「안 변했다」를 보이는 것이다 —
# 상한 128pt 는 그대로이고, 다섯 줄짜리 글이 그 안에 그대로 든다. 이 장이 값을
# 내는 크기는 아래 접근성 블록의 같은 줄이다.
capture_surface COMPOSER-GROWTH composer-growth-dark.png

# #1479 절 예산. 이 크기(a11y-large, 배수 2.143)가 규칙이 **값을 내는** 띠다:
# 상자가 3.2줄이라 `release-2026-08` 의 문장(4줄)은 안 들고 머리 절(3줄)은 든다.
# 위 XXL 블록만 있으면 두 절 다 안 드는 띠라 「고쳐진 것이 무엇인지」가 안 찍힌다
# (그 띠도 아래에서 함께 찍고, 셋의 산수가 `Composer.tsx` 의 「절 예산」 절에 있다).
ORIGINAL_CONTENT_SIZE="$(xcrun simctl ui booted content_size)"
xcrun simctl ui booted content_size accessibility-large
capture_surface COMPOSER-PLACEHOLDER composer-placeholder-a11y-large.png
capture_surface LIGHT-COMPOSER-PLACEHOLDER composer-placeholder-a11y-large-light.png
xcrun simctl ui booted content_size accessibility-extra-extra-large
capture_surface WORK-JOBS work-jobs-accessibility-text.png
capture_surface WORK-DETAIL work-detail-accessibility-text.png
# #1422 design-review H2. 기본 크기에서 폰이 플레이스홀더를 **안 자른다**는 것이
# 웹과 폰이 다른 처리를 하는 근거인데, 그 근거가 이 크기에서도 참인지는 아무도
# 안 봤었다. 참이 아니다 — 실측은 `composerCopy.ts` 머리말에 적혀 있고, 이 두 줄이
# 그 실측을 다음 배치에서도 다시 낸다.
capture_surface COMPOSER-PLACEHOLDER composer-placeholder-accessibility-text.png
capture_surface LIGHT-COMPOSER-PLACEHOLDER composer-placeholder-accessibility-text-light.png
# #1443. 위 두 줄이 남긴 실측(이 크기에서 상자가 한 줄만 보여 준다)의 수리를 재는
# 자리다. 사진 위의 계측 줄이 글자 배수·창 높이·상한·**실제 상자 높이**를 적으므로,
# 「상한이 커졌다」가 산수가 아니라 화면에서 확인된다.
capture_surface COMPOSER-GROWTH composer-growth-accessibility-text.png
capture_surface LIGHT-COMPOSER-GROWTH composer-growth-accessibility-text-light.png
xcrun simctl ui booted content_size "$ORIGINAL_CONTENT_SIZE"
ORIGINAL_CONTENT_SIZE=""

# #1480 멘션 시트(`MENTION-SHEET` · `MENTION-SHEET-AI` · `COMPOSER-AGENT-NOTICE`)는
# 이 스크립트가 찍지 않는다 — 시트를 여는 것은 `@` 한 글자 입력이라 사람이 직접
# 여는 편이고, 이 스크립트에 Maestro 의존을 넣지 않기 위해 제외했다.

echo
echo "---- Origin stub ----"
cat "$OUT_DIR/origin-stub.log"
echo
echo "screenshot: $OUT_DIR/measure.png"
echo "work jobs screenshots: $OUT_DIR/work-jobs-{dark,light}.png"
echo "work detail screenshots: $OUT_DIR/work-detail-{dark,light}.png"
echo "accessibility text screenshots: $OUT_DIR/work-{jobs,detail}-accessibility-text.png"
echo "the numbers are also on the Metro log, one line prefixed MOMO_MEASURE"
