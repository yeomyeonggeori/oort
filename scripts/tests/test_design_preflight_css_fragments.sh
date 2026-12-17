#!/usr/bin/env bash
# 분리된 CSS 조각의 색상·동작 규칙 위반 검출 회귀 시험 (#7581).
#
# clients/web/src/design/styles/ 아래에 분리된 조각 파일이 raw_color · pure_bw ·
# raw_motion(온보딩 주석 사칭 포함) 규칙을 어기면 scripts/design_preflight_web.sh가
# RED로 실패하고, 토큰만 쓰는 조각은 GREEN으로 통과하는 것을 실제로 돌려 증명한다.
#
# 작업 트리를 바꾸는 것은 임시 조각 파일 하나뿐이고 trap으로 반드시 정리한다.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

STYLES_DIR="clients/web/src/design/styles"
PROBE="$STYLES_DIR/__cssFragmentGateProbe.css"
OUT="$(mktemp "${TMPDIR:-/tmp}/momo-css-fragment-gate.XXXXXX")"
CREATED_DIR=0

cleanup() {
  rm -f "$PROBE" "$OUT"
  if [ "$CREATED_DIR" = "1" ] && [ -d "$STYLES_DIR" ]; then
    rmdir "$STYLES_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

fail() { echo "[css-fragment-gate-test] FAIL: $*" >&2; exit 1; }
run_gate() { bash scripts/design_preflight_web.sh >"$OUT" 2>&1 && echo 0 || echo $?; }

[ ! -e "$PROBE" ] || fail "probe file already exists: $PROBE"

# 0. 기준선: 변조 없이 GREEN 이어야 이 시험이 의미 있다.
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "baseline is not GREEN before probe"; }

if [ ! -d "$STYLES_DIR" ]; then
  mkdir -p "$STYLES_DIR"
  CREATED_DIR=1
fi

# 1. 분리 조각의 생색(raw_color) -> RED, raw_color와 조각 경로가 드러난다.
printf '.fragment-probe { color: #ff0000; }\n' >"$PROBE"
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "raw_color in split fragment stayed GREEN"
grep -q "FAIL  raw_color:" "$OUT" || { cat "$OUT" >&2; fail "raw_color did not fire on split fragment"; }
grep -q "__cssFragmentGateProbe.css" "$OUT" || fail "probe file path not reported for raw_color"

# 2. 분리 조각의 순수 검정/흰색(pure_bw + raw_color) -> RED.
printf '.fragment-probe { background: #000000; }\n' >"$PROBE"
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "pure_bw in split fragment stayed GREEN"
grep -q "FAIL  pure_bw:" "$OUT" || { cat "$OUT" >&2; fail "pure_bw did not fire on split fragment"; }
grep -q "__cssFragmentGateProbe.css" "$OUT" || fail "probe file path not reported for pure_bw"

# 3. 분리 조각의 사다리 밖 duration(raw_motion) -> RED.
printf '.fragment-probe { transition-duration: 175ms; }\n' >"$PROBE"
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "raw_motion (175ms) in split fragment stayed GREEN"
grep -q "FAIL  raw_motion:" "$OUT" || { cat "$OUT" >&2; fail "raw_motion did not fire on 175ms in split fragment"; }
grep -q "__cssFragmentGateProbe.css" "$OUT" || fail "probe file path not reported for raw_motion"

# 4. 분리 조각이 온보딩 예외 마커를 사칭해도 면제되지 않는다 -> RED.
printf '/* Onboarding S0 motion */\n.fragment-probe { animation-duration: 650ms; }\n@layer base {}\n' >"$PROBE"
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "spoofed onboarding marker in split fragment was wrongly exempted"
grep -q "FAIL  raw_motion:" "$OUT" || { cat "$OUT" >&2; fail "raw_motion did not fire on spoofed onboarding block"; }

# 5. 양성 대조: 토큰만 쓰는 분리 조각은 GREEN.
printf '.fragment-probe { color: var(--ink); transition-duration: var(--motion-fast); }\n' >"$PROBE"
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "clean token-only split fragment failed preflight"; }

# 6. 정리 후 기준선 복구 확인.
rm -f "$PROBE"
if [ "$CREATED_DIR" = "1" ]; then
  rmdir "$STYLES_DIR" 2>/dev/null || true
  CREATED_DIR=0
fi
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "removing probe did not return to GREEN"; }

echo "[css-fragment-gate-test] PASS: split CSS fragment raw_color/pure_bw/raw_motion RED, token-only GREEN"
