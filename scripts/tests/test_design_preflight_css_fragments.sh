#!/usr/bin/env bash
# 분리된 CSS 조각의 색상·동작 규칙 위반 검출 회귀 시험 (#7581).
#
# clients/web/src/design/styles/ 아래에 분리된 조각 파일이 raw_color · pure_bw ·
# raw_motion(온보딩 주석 사칭 포함) 규칙을 어기면 scripts/design_preflight_web.sh가
# RED로 실패하고, 토큰만 쓰는 조각은 GREEN으로 통과하는 것을 실제로 돌려 증명한다.
#
# 작업 트리를 바꾸는 것은 기준선 통과 뒤 독점 생성한 임시 조각 파일 하나뿐이고,
# 자기가 생성한 예상 접두사 안의 경로만 한 번 정리한다.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

STYLES_DIR="$REPO_ROOT/clients/web/src/design/styles"
PROBE_PREFIX="$STYLES_DIR/__cssFragmentGateProbe."

TMP_BASE="${TMPDIR:-/tmp}"
while [ "$TMP_BASE" != "/" ] && [ "${TMP_BASE%/}" != "$TMP_BASE" ]; do
  TMP_BASE="${TMP_BASE%/}"
done
if [ "$TMP_BASE" = "/" ]; then
  OUT_PREFIX="/momo-css-fragment-gate."
else
  OUT_PREFIX="$TMP_BASE/momo-css-fragment-gate."
fi

PROBE=""
PROBE_BASENAME=""
PROBE_OWNED=0
OUT=""
OUT_OWNED=0
CREATED_DIR=0

fail() { echo "[css-fragment-gate-test] FAIL: $*" >&2; exit 1; }

is_safe_probe_path() {
  local target="$1" rest=""
  case "$target" in
    "$PROBE_PREFIX"*)
      rest="${target#"$PROBE_PREFIX"}"
      case "$rest" in
        ""|*/*|*..*) return 1 ;;
        *.css) return 0 ;;
        *) return 1 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

is_safe_out_path() {
  local target="$1" rest=""
  case "$target" in
    "$OUT_PREFIX"*)
      rest="${target#"$OUT_PREFIX"}"
      case "$rest" in
        ""|*/*|*..*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

remove_owned_probe() {
  if [ "$PROBE_OWNED" = "1" ] && [ -n "$PROBE" ]; then
    if is_safe_probe_path "$PROBE"; then
      rm -f -- "$PROBE"
    fi
    PROBE_OWNED=0
    PROBE=""
    PROBE_BASENAME=""
  fi
}

remove_created_dir() {
  if [ "$CREATED_DIR" = "1" ] && [ "$STYLES_DIR" = "$REPO_ROOT/clients/web/src/design/styles" ] && [ -d "$STYLES_DIR" ]; then
    rmdir -- "$STYLES_DIR" 2>/dev/null || true
  fi
  CREATED_DIR=0
}

remove_owned_out() {
  if [ "$OUT_OWNED" = "1" ] && [ -n "$OUT" ]; then
    if is_safe_out_path "$OUT"; then
      rm -f -- "$OUT"
    fi
    OUT_OWNED=0
    OUT=""
  fi
}

cleanup() {
  remove_owned_probe
  remove_created_dir
  remove_owned_out
}
trap cleanup EXIT INT TERM

OUT="$(mktemp "${OUT_PREFIX}XXXXXX")"
is_safe_out_path "$OUT" || fail "unexpected temp output path: $OUT"
OUT_OWNED=1

run_gate() { bash scripts/design_preflight_web.sh >"$OUT" 2>&1 && echo 0 || echo $?; }

create_exclusive_probe() {
  local attempt=0 rand="" candidate=""
  while [ "$attempt" -lt 64 ]; do
    attempt=$((attempt + 1))
    if [ -r /dev/urandom ] && command -v od >/dev/null 2>&1; then
      rand="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
    else
      rand="${RANDOM:-0}_${attempt}"
    fi
    candidate="${PROBE_PREFIX}$$.${attempt}.${rand}.css"
    is_safe_probe_path "$candidate" || continue
    if ( set -o noclobber; : >"$candidate" ) 2>/dev/null; then
      PROBE="$candidate"
      PROBE_BASENAME="$(basename -- "$candidate")"
      PROBE_OWNED=1
      return 0
    fi
  done
  return 1
}

write_owned_probe() {
  local content="$1"
  if [ "$PROBE_OWNED" != "1" ] || [ -z "$PROBE" ] || ! is_safe_probe_path "$PROBE" || [ ! -f "$PROBE" ] || [ -L "$PROBE" ]; then
    fail "refusing to write unowned or unsafe probe path: $PROBE"
  fi
  printf '%s\n' "$content" >"$PROBE"
}

# 0. 기준선: 변조 없이 GREEN 이어야 이 시험이 의미 있다.
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "baseline is not GREEN before probe"; }

if [ ! -d "$STYLES_DIR" ]; then
  if mkdir "$STYLES_DIR" 2>/dev/null; then
    CREATED_DIR=1
  elif [ ! -d "$STYLES_DIR" ]; then
    fail "could not create styles directory: $STYLES_DIR"
  fi
fi

create_exclusive_probe || fail "could not exclusively create probe file under $STYLES_DIR"

# 1. 분리 조각의 생색(raw_color) -> RED, raw_color와 조각 경로가 드러난다.
write_owned_probe '.fragment-probe { color: #ff0000; }'
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "raw_color in split fragment stayed GREEN"
grep -q "FAIL  raw_color:" "$OUT" || { cat "$OUT" >&2; fail "raw_color did not fire on split fragment"; }
grep -qF "$PROBE_BASENAME" "$OUT" || fail "probe file path not reported for raw_color"

# 2. 분리 조각의 순수 검정/흰색(pure_bw + raw_color) -> RED.
write_owned_probe '.fragment-probe { background: #000000; }'
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "pure_bw in split fragment stayed GREEN"
grep -q "FAIL  pure_bw:" "$OUT" || { cat "$OUT" >&2; fail "pure_bw did not fire on split fragment"; }
grep -qF "$PROBE_BASENAME" "$OUT" || fail "probe file path not reported for pure_bw"

# 3. 분리 조각의 사다리 밖 duration(raw_motion) -> RED.
write_owned_probe '.fragment-probe { transition-duration: 175ms; }'
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "raw_motion (175ms) in split fragment stayed GREEN"
grep -q "FAIL  raw_motion:" "$OUT" || { cat "$OUT" >&2; fail "raw_motion did not fire on 175ms in split fragment"; }
grep -qF "$PROBE_BASENAME" "$OUT" || fail "probe file path not reported for raw_motion"

# 4. 분리 조각이 온보딩 예외 마커를 사칭해도 면제되지 않는다 -> RED.
write_owned_probe "$(printf '/* Onboarding S0 motion */\n.fragment-probe { animation-duration: 650ms; }\n@layer base {}')"
rc="$(run_gate)"
[ "$rc" != "0" ] || fail "spoofed onboarding marker in split fragment was wrongly exempted"
grep -q "FAIL  raw_motion:" "$OUT" || { cat "$OUT" >&2; fail "raw_motion did not fire on spoofed onboarding block"; }

# 5. 양성 대조: 토큰만 쓰는 분리 조각은 GREEN.
write_owned_probe '.fragment-probe { color: var(--ink); transition-duration: var(--motion-fast); }'
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "clean token-only split fragment failed preflight"; }

# 6. 정리 후 기준선 복구 확인(생성한 파일만 한 번 정리).
remove_owned_probe
remove_created_dir
[ "$(run_gate)" = "0" ] || { cat "$OUT" >&2; fail "removing probe did not return to GREEN"; }

echo "[css-fragment-gate-test] PASS: split CSS fragment raw_color/pure_bw/raw_motion RED, token-only GREEN"
