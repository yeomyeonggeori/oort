#!/usr/bin/env bash
#
# design_preflight_web.sh: mechanical design pre-flight for the momo web client
# (MOMO-597, ADR-0133 P1).
#
# Executable form of `.claude/skills/momo-design-taste-web/SKILL.md` §10. Where
# the mac counterpart (scripts/verify_design_preflight.sh) needed a ratchet
# baseline because the v0 SwiftUI demo surface shipped with violations, this one
# is a HARD ZERO gate: clients/web was converted to the Dawn tokens in one pass
# (MOMO-597), so every category below starts and stays at 0.
#
# 2026-08-10 (W-S1 / #1215): that mac counterpart retired with `clients/macOS`
# and `clients/Core`. This script is now the only mechanical design pre-flight
# in the repo, and it runs in two places — `local_gate.sh --profile web` and the
# "copy scan (web + core)" lane of `scripts/verify_merge_tree.sh`.
#
# Categories (SKILL §10.1 .. §10.10):
#   1  emdash        em-dash (—/–) inside a user-visible string   [AST, #1141]
#   2  raw_color     hex / rgb() / hsl() literal outside the token definition
#   3  inline_style  style={{...}} or style= (house rule, SKILL §1)
#   4  arbitrary_tw  arbitrary Tailwind value: className="... [13px] ..."
#   5  ai_gradient   bg-gradient / indigo-violet family (AI-tell)
#   6  toast         toast / snackbar stack instead of an inline banner
#   7  naked_focus   outline-none with no focus-visible: replacement
#   8  external_font webfont / CDN / <link href="http (CSP + offline)
#   9  hype          filler-hype vocabulary in user-visible copy
#   10 pure_bw       pure #000000 / #ffffff / bg-black / bg-white
#   11 progress_word 진행 낱말꼴 「명사 + 중」 위반 (「저장하는 중」)   [AST, #1511]
#   12 latin_particle 라틴 낱말과 조사 사이 공백 (「Esc 는」)          [AST, #1511]
#   13 raw_motion    사다리 밖 \d+ms · duration-[0-9]+ 손기입 (ADR-0179 D10)
#   14 motion_lib_scope  motion family (motion, motion/…, motion-dom, motion-utils, framer-motion, framer-motion/…) 허용 3파일 외 hard-zero (grep, ADR-0179 D8 / UX-R1b)
#   15 legacy_term   옛 용어(「AI 연결」「오너」「합류」…) 화면 문자열 잔존           [AST, #3445]
#
# 11·12 는 emdash 와 같은 AST 단계가 판정한다(렌더 문자열·JSX 텍스트만, 주석·
# 테스트 이름 제외 — 규칙 정의는 scripts/design_preflight_ast.mjs). 코어 단계도
# 같은 두 분류를 함께 건다: 진행 낱말은 코어 상수로 폰까지 출하되기 때문이다
# (CANCEL_BUSY_LABEL 이 그 자리였다).
#
# Excluded by design:
#   - src/design/tokens.css          the token definition; raw hex is its job
#   - src/design/tokens.contrast.test.ts  the verifier; the hex IS the assertion
#   - src/design/themes/             pre-validated accent bindings (ADR-0174 D5).
#                                    Raw color outside this directory is still
#                                    forbidden. Adding a file here is not a
#                                    license to paint components; it is a
#                                    license to rebind `--accent` after the
#                                    contrast table has measured the pair.
#   - any line carrying the marker `design-preflight-allow` (deliberate,
#     reviewed exception, justify it in the PR body)
#   - a GitHub issue reference inside raw_color (`#1137`); see ISSUE_REF_RE
#
# ---- emdash 단계는 줄 기반이 아니라 AST 다 (이슈 #1141) ----------------------
#
# 1번 분류만 이 파일 밖에서 판정한다: `scripts/design_preflight_web_strings.mjs`.
# 그 전까지 emdash 는 「따옴표 쌍 안의 대시가 있는 줄」을 grep 하고 주석처럼 보이는
# 줄을 뒤에서 걷어냈고, 그 판정이 세운 base 빨강 12건은 건별로 이랬다:
#
#   · 10건 = describe/it 의 **테스트 이름** (표면을 인용한 것이지 만든 것이 아니다)
#   ·  1건 = JSX 주석 안의 산문 (TypingLine.tsx — 꼬리/블록 주석은 줄 규칙이 못 본다)
#   ·  1건 = 진짜 프로덕션 문자열 (spacing.ts 의 throw 문구 — 마커로 처리, 그 파일 참조)
#
# 11/12 가 오탐이었다. #1171 이 코어에서 같은 실측(72건 중 70건이 테스트 이름)을
# 하고 AST 를 골랐으므로, 웹도 같은 판정을 쓴다. 옮기면서 미탐 한 종류가 함께
# 닫혔다: 따옴표 없이 태그 사이에 놓인 글자(`<p>… — …</p>`)를 줄 기반은 한 번도
# 본 적이 없다.
#
# 나머지 아홉 분류는 줄 기반 그대로다. 클래스 이름·CSS·마크업에 대한 질문이라
# 문자열 리터럴 노드가 답할 수 있는 것이 아니고, raw_color 는 `.css` 를 훑어야
# 하는데 CSS 에는 TS AST 가 없다.
#
# ---- 코어 단계 (이슈 #1141) --------------------------------------------------
#
# 위 열 분류는 `clients/web/src` 만 훑는다. 그런데 이 클라가 화면에 내놓는 문장의
# 상당수는 거기 없다 — `packages/momo-core` 에 있고, 웹과 폰이 **그것을 그대로**
# 렌더한다. 그래서 코어에 em-dash 를 적으면 두 클라가 함께 출하하는데 어느 게이트도
# 붉지 않았다. #1138 B2(출하 직전에 사람이 발견한 em-dash 3건)의 원인이 이 구멍이다.
#
# 코어는 순수 TS 라 「렌더되는 글자」와 「산문(주석·독스트링·테스트 이름)」을 가르는
# 문법적 표지가 없어서 줄 기반 grep 이 성립하지 않는다. 그 분리 규칙은 AST 로
# `scripts/design_preflight_core.mjs` 가 들고 있고(규칙과 세 후보의 비교 근거는 그
# 머리말, 케이스는 그 `--selftest`), 여기서는 마지막 단계로 부른다. 이 파일 이름이
# 여전히 web 인 이유: 이 게이트가 답하는 질문은 「이 클라가 화면에 무엇을 내놓는가」
# 이고, 그 답에 코어의 문장이 포함될 뿐이다.
#
# Usage:
#   scripts/design_preflight_web.sh            check, exit 0 pass / 1 violation
#   scripts/design_preflight_web.sh --list     print every hit, never gates
#   scripts/design_preflight_web.sh --selftest prove all three discriminators
#                                              (web raw_color + web strings + core)
#
# Compatible with /bin/bash 3.2 (macOS system bash): no associative arrays, no
# mapfile. LC_ALL=C keeps grep byte-oriented so counts are deterministic.

set -u
export LC_ALL=C
export LANG=C

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || { echo "cannot cd to repo root $REPO_ROOT" >&2; exit 2; }

WEB="clients/web"
SRC="$WEB/src"
HTML="$WEB/index.html"

if [ ! -d "$SRC" ]; then
  echo "design pre-flight (web): $SRC not found (run from the momo repo)" >&2
  exit 2
fi

# Token definition + its verifier + pre-validated theme bindings (ADR-0174 D5).
# themes/ is an allowlist of binding files, not a general raw-color exemption:
# a hex outside tokens.css / tokens.contrast.test.ts / themes/ is still a fail.
# Path-end colons keep the exemption on the three token places. Without them
# `themes/` matches any line that *mentions* the directory (#1868 H-2).
TOKEN_FILE_RE='src/design/(tokens\.css|tokens\.contrast\.test\.ts):|src/design/themes/[^:]*:'
# Deliberate reviewed exception marker.
ALLOW_RE='design-preflight-allow'

# ---- emdash: the AST stage (#1141) -------------------------------------------
#
# node 가 없거나 스캐너가 터지면 **건너뛰지 않고 실패한다**. 이 자리를 조용히
# 통과시키면 emdash 가 0 으로 세어지고, "안 돈 것"이 초록과 구별되지 않는다 —
# 이 레포가 게이트마다 세워 온 규칙이다(verify_merge_tree.sh 머리말).
WEB_STRING_SCAN="$SCRIPT_DIR/design_preflight_web_strings.mjs"
STRINGS_AST_OUT=""

prepare_string_scan() {
  if [ ! -f "$WEB_STRING_SCAN" ]; then
    echo "design pre-flight (web): $WEB_STRING_SCAN 없음" >&2
    exit 2
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "design pre-flight (web): node 가 없다 — emdash 는 AST 단계라 돌릴 수 없다." >&2
    echo "  (이 단계는 건너뛰지 않는다: 안 돈 것을 0 으로 세지 않기 위해서다)" >&2
    exit 2
  fi
  STRINGS_AST_OUT="$(mktemp "${TMPDIR:-/tmp}/momo-preflight-emdash.XXXXXX")" || exit 2
  trap 'rm -f "$STRINGS_AST_OUT"' EXIT
  if ! node "$WEB_STRING_SCAN" --emit >"$STRINGS_AST_OUT"; then
    echo "design pre-flight (web): 문자열 AST 스캔이 실패했다 (위 메시지 참조)." >&2
    exit 2
  fi
}

# ---- raw_color: what a color is, and what only looks like one ----------------
#
# `#1137` is an issue number, not a color. Every one of its four characters is a
# hex digit, so the naive `#[0-9a-fA-F]{3,8}\b` claimed it — and this repo has
# now been hit by that three times (#1060 was the third). Each time it was
# settled by a convention ("don't write issue numbers in comments") and each time
# the convention failed to reach the next author, because a convention that is
# not compiled is not a convention. So the exception moves INTO the gate.
#
# The rule: strip issue-reference tokens from the line first, then ask whether a
# color is still there. An issue reference is `#` + 3..5 DECIMAL digits + a
# non-hex boundary. One letter anywhere (`#fff`, `#1a2740`) means it was never an
# issue number, so it is not stripped and stays caught. Six and eight digit forms
# (`#000000`, `#12345678`) never satisfy the 3..5 rule either, because the digit
# that follows is itself hex, so they stay caught too.
#
# One hole is left open knowingly: a real color whose 3..5 digits are ALL decimal
# (`#1234`). No such literal exists outside tokens.css in this client, and if one
# appeared, `pure_bw` (#000/#fff) and `arbitrary_tw` (class="[#1234]") still hold
# their own ground. Knowing about that hole is cheaper than the alternative this
# gate actually produced, which was authors deleting the issue reference — the
# one piece of provenance a reviewer needs — to get a green run.
#
# `--selftest` carries every one of those decisions as a case. BSD sed has no
# `\b`, hence the explicit non-hex character class plus a separate end-of-line
# pass (verified on /usr/bin/sed, macOS 15).
COLOR_RE='#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\('
ISSUE_REF_RE='#[0-9]{3,5}'

# stdin: candidate lines. stdout: the ones that still hold a color once every
# issue reference is removed.
drop_issue_refs() {
  while IFS= read -r line; do
    if printf '%s\n' "$line" \
      | sed -E "s/${ISSUE_REF_RE}([^0-9a-fA-F])/\\1/g; s/${ISSUE_REF_RE}\$//" \
      | grep -qE "$COLOR_RE"; then
      printf '%s\n' "$line"
    fi
  done
}

KEYS="emdash raw_color inline_style arbitrary_tw ai_gradient toast naked_focus external_font hype pure_bw progress_word latin_particle legacy_term raw_motion motion_lib_scope"

label_for() {
  case "$1" in
    emdash)        echo "em-dash (—/–) in a user-visible string (SKILL §7: binary fail, use , : ( ) or a line break)" ;;
    raw_color)     echo "raw color literal outside src/design/tokens.css and src/design/themes/ (use a Dawn token utility or a pre-validated theme binding)" ;;
    inline_style)  echo "inline style attribute (SKILL §1: the shipped style-src carries 'unsafe-inline' for xterm.js only, components author no styles)" ;;
    arbitrary_tw)  echo "arbitrary Tailwind value (spacing is {4,8,12,16,24,32}px, radius is sm/md/lg)" ;;
    ai_gradient)   echo "gradient / indigo-violet family on a product surface (AI-tell, SKILL §8)" ;;
    toast)         echo "toast or snackbar stack (use an inline banner in context, SKILL §8)" ;;
    naked_focus)   echo "outline-none without a focus-visible: replacement on the same class list" ;;
    external_font) echo "external font or CDN reference (breaks CSP and offline, SKILL §1)" ;;
    hype)          echo "filler-hype vocabulary in user-visible copy (SKILL §7)" ;;
    pure_bw)       echo "pure black/white (use the surface tokens, they adapt to scheme)" ;;
    progress_word) echo "진행 낱말은 「명사 + 중」 (#1501 정본·#1511 게이트) — 「-하는 중」은 고유어 어간(ast.mjs NATIVE_HANEUN_STEMS)만, 문장 꼴 「-하는 중입니다」는 검사 밖" ;;
    latin_particle) echo "라틴 낱말 뒤 조사는 붙여 쓴다 (「Esc 는」→「Esc는」, #1511·#1560 M①) — break-keep 아래서 띈 조사가 줄머리 고아로 선다" ;;
    legacy_term)   echo "옛 용어 (AI 허브 용어집 §2, #3445) — 「AI 연결」→「AI」·「오너」→「소유자」·「합류」·「구독 붙이기」 등. 목록 정본 core LEGACY_TERM_MAP(grepGate), 예외는 design-preflight-allow 마커 + PR 근거" ;;
    raw_motion)    echo "사다리 밖 duration 손기입 (ADR-0179 D10): \\d+ms 와 duration-[0-9]+ 는 motion.css·motion.ts 에만. 온보딩 키프레임 블록은 ADR-0159 예외" ;;
    motion_lib_scope) echo "motion family import 허용 범위 (ADR-0179 D8): QuickSwitcher.tsx · ThreadPanel.tsx · Sidebar.tsx 세 파일만. from/side-effect import/import()/require() · motion · motion/… · motion-dom · motion-utils · framer-motion · framer-motion/…. 네 번째 파일은 hard-zero" ;;
    *)             echo "$1" ;;
  esac
}

# Drop token-definition files and explicitly allowed lines from any result set.
filter_common() {
  grep -vE "$TOKEN_FILE_RE" | grep -vF "$ALLOW_RE"
}

# Drop whole-line comments (`// ...` / ` * ...`): a comment is not user-visible.
drop_comment_lines() {
  grep -vE '^[^:]*:[0-9]+:[[:space:]]*(//|\*|/\*)'
}

# ---- raw_motion (ADR-0179 D10) ----------------------------------------------
#
# 숫자는 motion.css(사다리 정의)와 motion.ts(모달 200/150)에만 산다. tokens.css
# 는 raw_color 와 달리 **면제하지 않는다** — 175ms 한 줄이 여기로 들어오면
# 빨개져야 한다(red proof). 온보딩 키프레임 블록만 ADR-0159 예외.
#
# 경로에 콜론이 있어(`clients/web/...`) 기존 drop_comment_lines 의 `^[^:]*:`
# 패턴이 이 분류에서는 주석을 못 벗긴다. 내용만 떼서 판정한다.

MOTION_MS_RE='[0-9]+ms'
DURATION_CLASS_RE='duration-[0-9]+'
MOTION_HIT_RE="${MOTION_MS_RE}|${DURATION_CLASS_RE}"
MOTION_DEF_RE='src/design/motion\.(css|ts):'
ONBOARDING_MARK='Onboarding S0 motion'

# grep -n 산출 `path:lineno:content` 에서 내용. 경로는 콜론을 품을 수 있다.
motion_line_content() {
  printf '%s\n' "$1" | sed -E 's/^(.*):[0-9]+:(.*)$/\2/'
}

motion_line_no() {
  printf '%s\n' "$1" | sed -E 's/^(.*):([0-9]+):.*$/\2/'
}

drop_comment_lines_motion() {
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    content="$(motion_line_content "$line")"
    trimmed="$(printf '%s' "$content" | sed 's/^[[:space:]]*//')"
    case "$trimmed" in
      //*) continue ;;
      \**) continue ;;
      /\**) continue ;;
    esac
    printf '%s\n' "$line"
  done
}

# `/*` 로 열린 블록의 속줄이 `*` 로 시작하지 않으면 줄 규칙이 코드로 센다
# (N-2). grep 히트만으로는 opener 를 못 보므로, 실제 파일을 읽어 그 줄이
# 블록 주석 안인지 판정한다. 파일이 없는 합성 selftest 줄은 그대로 통과.
drop_motion_comment_spans() {
  python3 -c '
import os, re, sys
hits = sys.stdin.read().splitlines()
cache = {}

def in_block_comment(path, lineno):
    if path not in cache:
        if not os.path.isfile(path):
            cache[path] = None
        else:
            with open(path, encoding="utf-8", errors="replace") as fh:
                cache[path] = fh.read().splitlines()
    lines = cache[path]
    if lines is None:
        return False
    in_block = False
    for i, line in enumerate(lines, 1):
        if i == lineno:
            return in_block
        j = 0
        n = len(line)
        while j < n:
            if in_block:
                k = line.find("*/", j)
                if k < 0:
                    break
                in_block = False
                j = k + 2
                continue
            sl = line.find("//", j)
            bl = line.find("/*", j)
            if sl >= 0 and (bl < 0 or sl < bl):
                break
            if bl >= 0:
                in_block = True
                j = bl + 2
                continue
            break
    return False

pat = re.compile(r"^(.*):(\d+):(.*)$")
for hit in hits:
    m = pat.match(hit)
    if not m:
        print(hit)
        continue
    path, lineno = m.group(1), int(m.group(2))
    if in_block_comment(path, lineno):
        continue
    print(hit)
'
}

# 온보딩 예외 블록: 마커 주석부터 그 다음 `@layer base` 직전. 마커가 없으면
# 면제하지 않는다(fail-closed).
onboarding_bounds() {
  local file="$SRC/design/tokens.css"
  local start end
  start="$(grep -n "$ONBOARDING_MARK" "$file" 2>/dev/null | head -1 | cut -d: -f1)"
  if [ -z "${start:-}" ]; then
    echo "0 0"
    return
  fi
  end="$(awk -v s="$start" 'NR > s && $0 ~ /^@layer base/ { print NR - 1; exit }' "$file")"
  if [ -z "${end:-}" ]; then
    echo "0 0"
    return
  fi
  echo "$start $end"
}

drop_motion_allowlist() {
  local start end lineno
  read -r start end <<EOF
$(onboarding_bounds)
EOF
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      *src/design/motion.css:*|*src/design/motion.ts:*) continue ;;
    esac
    case "$line" in
      *src/design/tokens.css:*)
        lineno="$(motion_line_no "$line")"
        if [ "$start" -gt 0 ] && [ "$end" -gt 0 ] && \
           [ "$lineno" -ge "$start" ] && [ "$lineno" -le "$end" ]; then
          continue
        fi
        ;;
    esac
    printf '%s\n' "$line"
  done
}

# stdin: 한 줄. 주석·allowlist 를 거친 뒤 위반이면 그대로 출력.
motion_hit_line() {
  local line="$1"
  printf '%s\n' "$line" \
    | drop_comment_lines_motion \
    | drop_motion_allowlist \
    | grep -vF "$ALLOW_RE" \
    | grep -E "$MOTION_HIT_RE" || true
}

# ---- motion_lib_scope (ADR-0179 D8 / UX-R1b) --------------------------------
#
# motion family 는 세 파일만. CSS 로는 exit 언마운트를 못 붙잡는 표면
# (⌘K·스레드 패널·390 스크림)의 AnimatePresence. 네 번째 파일은 빨개져야
# 한다 — raw_motion 과 같은 합성 selftest 줄로 지킨다.
#
# Doors (any string literal in these positions):
#   import { x } from "spec" | import * as m from "spec"
#   import "spec" (side-effect)
#   import("spec") | require("spec")
# Specifiers: "motion" | "motion/…" | "motion-dom" | "motion-utils"
#             | "framer-motion" | "framer-motion/…"
# The family, not one package name: motion-dom / motion-utils are hoisted
# transitives of motion, and framer-motion ships subpaths (framer-motion/dom).

MOTION_LIB_SPEC='["'"'"'](motion(-dom|-utils)?(/[^"'"'"']*)?|framer-motion(/[^"'"'"']*)?)["'"'"']'
MOTION_LIB_IMPORT_RE="(from[[:space:]]+|import[[:space:]]+|import\\(|require\\()${MOTION_LIB_SPEC}"
# Anchored to the path field of grep -n output (path:line:content). Matching
# anywhere would let a comment quote an allowlisted path and exempt itself.
MOTION_LIB_ALLOW_RE='^clients/web/src/app/QuickSwitcher\.tsx:|^clients/web/src/features/timeline/ThreadPanel\.tsx:|^clients/web/src/features/sidebar/Sidebar\.tsx:'

# Same filter the scan uses. The case-statement copy of the allowlist is gone:
# widening MOTION_LIB_ALLOW_RE must turn this red, as it turns the scan red.
motion_lib_hit_line() {
  local line="$1"
  printf '%s\n' "$line" \
    | drop_comment_lines_motion \
    | grep -vE "$MOTION_LIB_ALLOW_RE" \
    | grep -vF "$ALLOW_RE" \
    | grep -E "$MOTION_LIB_IMPORT_RE" || true
}

scan_category() {
  case "$1" in
    emdash)
      # TS/TSX 는 AST 가 판정한다(위 머리말). 그 결과는 `prepare_string_scan` 이
      # 한 번만 만들어 두었다 — 분류를 세는 자리와 찍는 자리가 같은 실행을 봐야
      # 두 숫자가 갈리지 않고, node 실패도 그때 한 번만 판정된다.
      #
      # `index.html` 은 TS 가 아니라 셸 문서다. 제목과 본문이 적힌 그대로 사용자에게
      # 보이므로 여기서는 파서가 아니라 줄 기반으로 훑는다.
      {
        sed -n 's/^emdash|//p' "$STRINGS_AST_OUT"
        grep -nE '—|–' "$HTML" 2>/dev/null | sed "s|^|$HTML:|"
      } | filter_common
      ;;
    progress_word)
      # emdash 와 같은 AST 실행(#1511). 폰 표면은 이 쉘의 범위 밖이지만 코어
      # 단계(run_core_stage)가 같은 분류를 걸어 코어發 낱말은 거기서 잡힌다.
      sed -n 's/^progress_word|//p' "$STRINGS_AST_OUT" | filter_common
      ;;
    latin_particle)
      sed -n 's/^latin_particle|//p' "$STRINGS_AST_OUT" | filter_common
      ;;
    legacy_term)
      sed -n 's/^legacy_term|//p' "$STRINGS_AST_OUT" | filter_common
      ;;
    raw_color)
      grep -rnE "$COLOR_RE" \
        "$SRC" --include='*.tsx' --include='*.ts' --include='*.css' 2>/dev/null \
        | drop_issue_refs \
        | filter_common
      ;;
    inline_style)
      grep -rnE 'style=\{|style="' "$SRC" --include='*.tsx' 2>/dev/null | filter_common
      ;;
    arbitrary_tw)
      # `[13px]`, `[#fff]`, `w-[237px]`. Radix/Tailwind selector variants such as
      # `[&_svg]:size-4` start with & and are intentionally not matched.
      grep -rnE 'class(Name)?=.*\[[0-9#]' "$SRC" --include='*.tsx' 2>/dev/null \
        | filter_common
      ;;
    ai_gradient)
      grep -rnE 'bg-gradient|(from|via|to)-(purple|indigo|violet|fuchsia|blue)' \
        "$SRC" --include='*.tsx' --include='*.ts' --include='*.css' 2>/dev/null \
        | filter_common
      ;;
    toast)
      grep -rniE 'sonner|useToast|showToast|toast\(' \
        "$SRC" --include='*.tsx' --include='*.ts' 2>/dev/null | filter_common
      ;;
    naked_focus)
      # Focus indication may be replaced, never removed: a class list that turns
      # the outline off must re-add one in the same list.
      grep -rn 'outline-none' "$SRC" --include='*.tsx' 2>/dev/null \
        | grep -v 'focus-visible:' | filter_common
      ;;
    external_font)
      grep -rniE 'fonts\.googleapis|fonts\.gstatic|cdn\.|unpkg\.|jsdelivr|@font-face|<link[^>]+href="http' \
        "$SRC" "$HTML" 2>/dev/null | filter_common
      ;;
    hype)
      grep -rniE 'seamless|effortless|unleash|elevate|원활한|손쉽게|매끄러운' \
        "$SRC" --include='*.tsx' --include='*.ts' 2>/dev/null \
        | drop_comment_lines | filter_common
      ;;
    pure_bw)
      grep -rniE 'bg-black|bg-white|#000000|#ffffff|#000\b|#fff\b' \
        "$SRC" "$HTML" --include='*.tsx' --include='*.ts' --include='*.css' --include='*.html' 2>/dev/null \
        | filter_common
      ;;
    raw_motion)
      # tokens.css 는 면제하지 않는다(사다리 정의는 motion.css). 온보딩 블록만
      # drop_motion_allowlist 가 벗긴다. design-preflight-allow 는 그대로.
      grep -rnE "$MOTION_HIT_RE" \
        "$SRC" --include='*.tsx' --include='*.css' 2>/dev/null \
        | drop_comment_lines_motion \
        | drop_motion_comment_spans \
        | drop_motion_allowlist \
        | grep -vF "$ALLOW_RE"
      ;;
    motion_lib_scope)
      grep -rnE "$MOTION_LIB_IMPORT_RE" \
        "$SRC" --include='*.tsx' --include='*.ts' 2>/dev/null \
        | drop_comment_lines_motion \
        | grep -vE "$MOTION_LIB_ALLOW_RE" \
        | grep -vF "$ALLOW_RE"
      ;;
  esac
}

count_category() {
  # `grep -c .` prints 0 on empty input and exits 1; only stdout is read.
  scan_category "$1" | grep -c . || true
}

# ---- raw_color self-test -----------------------------------------------------
#
# The red proof, kept executable instead of retold. Each case is one line of
# would-be source and the verdict it must get: 1 = violation, 0 = clean. A
# change to COLOR_RE or ISSUE_REF_RE that quietly stops catching `#fff` fails
# here, in this file, without anyone remembering to re-run the injection by hand.
run_selftest() {
  echo "== raw_color discriminator self-test =="
  local fails=0 want line got
  while IFS='|' read -r want line; do
    [ -z "${want:-}" ] && continue
    case "$want" in \#*) continue ;; esac
    got=0
    if printf '%s\n' "$line" | grep -E "$COLOR_RE" | drop_issue_refs | grep -q .; then
      got=1
    fi
    if [ "$got" = "$want" ]; then
      echo "OK    want=$want  $line"
    else
      echo "FAIL  want=$want got=$got  $line"
      fails=1
    fi
  done <<'CASES'
# a real color is still a real color
1|src/features/work/A.tsx:9:  <div className="text-[#fff]" />
1|src/features/work/A.tsx:9:  const accent = "#1a2740";
1|src/design/x.css:9:  background: #000000;
1|src/design/x.css:9:  border: 1px solid rgba(12, 18, 28, 0.2);
1|src/design/x.css:9:  color: hsl(210 40% 96%);
1|src/features/work/A.tsx:9:  const c = "#12345678";
# an issue reference is not a color
0|src/features/work/A.tsx:9:// 부분 복원 고지 (ADR-0154 D3, #1137).
0|src/features/work/A.tsx:9:              고칠 자리는 한 곳이다(#1137). */}
0|src/features/work/A.tsx:9:// #1060 세 번째 적중 — 전파되지 않는 규약은 규약이 아니다.
0|src/features/work/A.tsx:9:// 이슈 #12345 와 #97 을 나란히 적어도 색은 없다.
# both on one line: the color survives the strip and is still reported
1|src/features/work/A.tsx:9:// #1137 이 금지한 색이 바로 이것이다: #1a2740
CASES
  echo ""
  if [ "$fails" -ne 0 ]; then
    echo "RESULT: FAIL, the raw_color discriminator does not hold."
    return 1
  fi
  echo "RESULT: PASS, raw_color tells issue references from colors."

  echo ""
  echo "== token-file exemption stays on the three path-ends =="
  local leak=0 kept dropped
  while IFS='|' read -r want line; do
    [ -z "${want:-}" ] && continue
    case "$want" in \#*) continue ;; esac
    kept=0
    if printf '%s\n' "$line" | filter_common | grep -q .; then
      kept=1
    fi
    dropped=$((1 - kept))
    if [ "$dropped" = "$want" ]; then
      echo "OK    exempt=$want  $line"
    else
      echo "FAIL  exempt=$want kept=$kept  $line"
      leak=1
    fi
  done <<'EXEMPT_CASES'
# 1 = filtered (exempt), 0 = still inspected
1|clients/web/src/design/tokens.css:3:  --x: #ff0000;
1|clients/web/src/design/tokens.contrast.test.ts:7: const x = "#ff0000";
1|clients/web/src/design/themes/dawn.css:4: --accent: #ff0000;
0|clients/web/src/design/tokens.css.ts:3:export const ACCENT = "#ff0000";
0|clients/web/src/design/tokens.contrast.test.tsx:7:const x = "#ff0000";
0|clients/web/src/features/chat/Bubble.tsx:12: // 팔레트 정본은 src/design/themes/ 를 본다  const c = "#ff0000";
# split CSS fragments under src/design/ are NEVER exempt from raw_color (#7581)
0|clients/web/src/design/styles/bubbles.css:9:  background: #ff0000;
0|clients/web/src/design/styles/onboarding.css:9:  border-color: rgba(12, 18, 28, 0.2);
0|clients/web/src/design/appearance/density.css:9:  color: #1a2740;
EXEMPT_CASES
  if [ "$leak" -ne 0 ]; then
    echo "RESULT: FAIL, token-file exemption leaked off the three places."
    return 1
  fi
  echo "RESULT: PASS, token-file exemption does not leak."
  return 0
}

# ---- raw_motion self-test (ADR-0179 D10) ------------------------------------
#
# 판별자가 지키는 결정, 실행 가능한 형태로. 175ms 한 줄이 tokens.css 에 오면
# 빨개지고, motion.css·motion.ts·온보딩 블록·주석은 통과해야 한다.
run_raw_motion_selftest() {
  echo "== raw_motion discriminator self-test =="
  local fails=0 want line got start end onboarding_line
  read -r start end <<EOF
$(onboarding_bounds)
EOF
  if [ "$start" -gt 0 ] && [ "$end" -gt 0 ]; then
    onboarding_line="$start"
  else
    echo "FAIL  onboarding exception block markers missing (fail-closed)"
    return 1
  fi

  while IFS='|' read -r want line; do
    [ -z "${want:-}" ] && continue
    case "$want" in \#*) continue ;; esac
    got=0
    if [ -n "$(motion_hit_line "$line")" ]; then
      got=1
    fi
    if [ "$got" = "$want" ]; then
      echo "OK    want=$want  $line"
    else
      echo "FAIL  want=$want got=$got  $line"
      fails=1
    fi
  done <<CASES
# a handwritten duration is a violation (the 175ms red proof)
1|clients/web/src/design/tokens.css:9:  --x: 175ms;
1|clients/web/src/features/work/A.tsx:9:  className="duration-200"
1|clients/web/src/features/work/A.tsx:9:  transition: transform 175ms ease-out;
# definition file and D4 constant file are the two number homes
0|clients/web/src/design/motion.css:9:  --motion-instant: 120ms;
0|clients/web/src/design/motion.ts:9:  "duration-200 duration-150"
# comments quote old timings; they are not new literals
0|clients/web/src/features/work/A.tsx:9:// waited 175ms for the focus ring
0|clients/web/src/design/tokens.css:9: * 기본 150ms 동안 번진다
# onboarding exception block (ADR-0159) — real line range, synthetic content
0|clients/web/src/design/tokens.css:${onboarding_line}:  animation-duration: 650ms;
# a duration outside that block is still a hit, even in tokens.css
1|clients/web/src/design/tokens.css:1:  --duration-sidebar: 175ms;
# split CSS fragments are never exempt from raw_motion, even at the onboarding line (#7581)
1|clients/web/src/design/styles/bubbles.css:9:  transition-duration: 175ms;
1|clients/web/src/design/styles/onboarding.css:${onboarding_line}:  animation-duration: 650ms;
1|clients/web/src/design/appearance/density.css:9:  transition: opacity 180ms ease;
CASES

  echo ""
  echo "== raw_motion block-comment continuation (N-2) =="
  local span_tmp span_hits span_ok=0
  span_tmp="$(mktemp "${TMPDIR:-/tmp}/momo-raw-motion-span.XXXXXX")" || return 1
  cat >"$span_tmp" <<'SPAN'
/* Sequential reveal after the orbit draw.
   Same 175ms fade as the step fade-in. */
.real { transition-duration: 175ms; }
SPAN
  span_hits="$(
    grep -nE "$MOTION_HIT_RE" "$span_tmp" \
      | sed "s|^|$span_tmp:|" \
      | drop_comment_lines_motion \
      | drop_motion_comment_spans \
      | grep -c . || true
  )"
  rm -f "$span_tmp"
  # opener line has no \d+ms; continuation 175ms is a comment span (drop);
  # `.real { 175ms }` is the one hit.
  if [ "$span_hits" = "1" ]; then
    echo "OK    block-comment continuation dropped, code 175ms kept (hits=$span_hits)"
  else
    echo "FAIL  want=1 code hit after dropping continuation, got=$span_hits"
    span_ok=1
  fi
  if [ "$fails" -ne 0 ] || [ "$span_ok" -ne 0 ]; then
    echo "RESULT: FAIL, the raw_motion discriminator does not hold."
    return 1
  fi
  echo "RESULT: PASS, raw_motion tells ladder numbers from handwritten ms."
  return 0
}

run_motion_lib_scope_selftest() {
  echo "== motion_lib_scope discriminator self-test =="
  local fails=0 want line got
  while IFS='|' read -r want line; do
    [ -z "${want:-}" ] && continue
    case "$want" in \#*) continue ;; esac
    got=0
    if [ -n "$(motion_lib_hit_line "$line")" ]; then
      got=1
    fi
    if [ "$got" = "$want" ]; then
      echo "OK    want=$want  $line"
    else
      echo "FAIL  want=$want got=$got  $line"
      fails=1
    fi
  done <<'CASES'
# a fourth file importing motion/react is a violation (UX-R1b red proof)
1|clients/web/src/design/ui/button.tsx:9:  import { AnimatePresence } from "motion/react";
1|clients/web/src/app/AppShell.tsx:9:import { motion } from "motion/react";
1|clients/web/src/design/ui/button.tsx:9:import * as m from "motion/react";
1|clients/web/src/design/ui/button.tsx:9:const load = () => import("motion/react");
1|clients/web/src/design/ui/button.tsx:9:require("motion/react");
1|clients/web/src/design/ui/button.tsx:9:import "motion/react";
1|clients/web/src/design/ui/button.tsx:9:import { AnimatePresence } from "framer-motion";
1|clients/web/src/design/ui/button.tsx:9:import { animate } from "motion";
1|clients/web/src/design/ui/button.tsx:9:import { motion } from "motion/react-client";
1|clients/web/src/design/ui/button.tsx:9:import { prefersReducedMotion } from "motion-dom";
1|clients/web/src/design/ui/button.tsx:9:import { noop } from "motion-utils";
1|clients/web/src/design/ui/button.tsx:9:import { animate } from "framer-motion/dom";
# quoting an allowlisted path in the content must not exempt a fourth file
1|clients/web/src/design/ui/button.tsx:9:import { motion } from "motion/react"; // src/app/QuickSwitcher.tsx:
# the three allowlisted product files may import it
0|clients/web/src/app/QuickSwitcher.tsx:9:import { AnimatePresence } from "motion/react";
0|clients/web/src/features/timeline/ThreadPanel.tsx:9:import { usePresence } from "motion/react";
0|clients/web/src/features/sidebar/Sidebar.tsx:9:import { useReducedMotion } from "motion/react";
# comments are not imports
0|clients/web/src/design/ui/button.tsx:9:// import { motion } from "motion/react";
CASES
  if [ "$fails" -ne 0 ]; then
    echo "RESULT: FAIL, the motion_lib_scope discriminator does not hold."
    return 1
  fi
  echo "RESULT: PASS, motion_lib_scope allows three files and rejects a fourth."
  return 0
}

# ---- 코어 단계 (이슈 #1141) --------------------------------------------------
#
# node 가 없으면 **건너뛰지 않고 실패한다**. "안 돌린 것"과 "초록"이 구별되지 않는
# 상태를 만들지 않는 것이 이 레포의 게이트 규칙이다(verify_merge_tree.sh 머리말).
CORE_SCAN="$SCRIPT_DIR/design_preflight_core.mjs"

run_core_stage() {
  # $1: "" | --list | --selftest
  if [ ! -f "$CORE_SCAN" ]; then
    echo "design pre-flight (core): $CORE_SCAN 없음" >&2
    return 2
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "design pre-flight (core): node 가 없다 — 코어 단계를 돌릴 수 없다." >&2
    echo "  (이 단계는 건너뛰지 않는다: 안 돈 것을 초록으로 세지 않기 위해서다)" >&2
    return 2
  fi
  if [ -n "${1:-}" ]; then
    node "$CORE_SCAN" "$1"
  else
    node "$CORE_SCAN"
  fi
}

# ---- 실명 재유입 단계 (이슈 #4632) --------------------------------------------
#
# 시험 고정값·측정 하네스에 실제 사람 이름이 다시 들어오면 빨갛다. 금지 목록은 SHA-256
# 해시뿐이고 평문은 어디에도 없다(규칙·한계·범위는 design_preflight_names.mjs 머리말).
# 코어 단계와 같은 규칙으로, node 가 없으면 건너뛰지 않고 실패한다.
NAMES_SCAN="$SCRIPT_DIR/design_preflight_names.mjs"

run_names_stage() {
  # $1: "" | --list | --selftest
  if [ ! -f "$NAMES_SCAN" ]; then
    echo "design pre-flight (names): $NAMES_SCAN 없음" >&2
    return 2
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "design pre-flight (names): node 가 없다 — 실명 단계를 돌릴 수 없다." >&2
    echo "  (이 단계는 건너뛰지 않는다: 안 돈 것을 초록으로 세지 않기 위해서다)" >&2
    return 2
  fi
  if [ -n "${1:-}" ]; then
    node "$NAMES_SCAN" "$1"
  else
    node "$NAMES_SCAN"
  fi
}

MODE="check"
case "${1:-}" in
  --list) MODE="list" ;;
  --selftest)
    run_selftest
    web_rc=$?
    echo ""
    run_raw_motion_selftest
    motion_rc=$?
    echo ""
    run_motion_lib_scope_selftest
    motion_lib_rc=$?
    echo ""
    if command -v node >/dev/null 2>&1 && [ -f "$WEB_STRING_SCAN" ]; then
      node "$WEB_STRING_SCAN" --selftest
      strings_rc=$?
    else
      echo "design pre-flight (web strings): node 또는 스캐너가 없다 — 이 판별자를 증명할 수 없다." >&2
      strings_rc=2
    fi
    echo ""
    run_core_stage --selftest
    core_rc=$?
    echo ""
    run_names_stage --selftest
    names_rc=$?
    echo ""
    if [ "$web_rc" -ne 0 ] || [ "$motion_rc" -ne 0 ] || [ "$motion_lib_rc" -ne 0 ] || [ "$strings_rc" -ne 0 ] || [ "$core_rc" -ne 0 ] || [ "$names_rc" -ne 0 ]; then
      echo "SELFTEST: FAIL (web raw_color=$web_rc, raw_motion=$motion_rc, motion_lib_scope=$motion_lib_rc, web strings=$strings_rc, core separation=$core_rc, names=$names_rc)"
      exit 1
    fi
    echo "SELFTEST: PASS (web raw_color + raw_motion + motion_lib_scope + web strings + core separation rule + names)"
    exit 0
    ;;
  --help|-h)
    echo "usage: scripts/design_preflight_web.sh [--list|--selftest]"
    echo "  (no args)  hard-zero check: web 14 categories + core string literals"
    echo "  --list     print every current hit per category, no gating"
    echo "  --selftest raw_color: prove issue refs pass and real hex fails;"
    echo "             raw_motion: prove 175ms / duration-200 fail, motion.css·"
    echo "             motion.ts·onboarding block·comments pass (ADR-0179 D10);"
    echo "             motion_lib_scope: prove a fourth motion-family import fails"
    echo "             (motion / motion/… / motion-dom / motion-utils /"
    echo "             framer-motion / framer-motion/…) and the three"
    echo "             allowlisted files pass (ADR-0179 D8);"
    echo "             web strings + core: prove render strings and JSX text fail"
    echo "             while comments, JSX comments and test names pass"
    echo ""
    echo "rules: .claude/skills/momo-design-taste-web/SKILL.md §10"
    echo "tokens: .claude/skills/momo-design-taste-web/references/tokens.md"
    echo "emdash: scripts/design_preflight_web_strings.mjs (이슈 #1141 — 웹 AST 단계)"
    echo "core:  scripts/design_preflight_core.mjs (이슈 #1141 — 분리 규칙과 근거)"
    echo "names: scripts/design_preflight_names.mjs (이슈 #4632 — 실명 재유입, 해시 목록)"
    echo "규칙 구현: scripts/design_preflight_ast.mjs (둘이 함께 쓰는 스캐너)"
    exit 0
    ;;
  "") ;;
  *)
    echo "unknown argument: $1 (see --help)" >&2
    exit 2
    ;;
esac

# 분류를 세기 전에 AST 단계를 한 번 돌려 둔다(check·list 공통).
prepare_string_scan

if [ "$MODE" = "list" ]; then
  echo "== design pre-flight (web): all current hits =="
  for key in $KEYS; do
    n="$(count_category "$key")"
    echo "-- $key ($n): $(label_for "$key")"
    scan_category "$key" | sed 's/^/   /'
  done
  echo ""
  run_core_stage --list
  echo ""
  run_names_stage --list
  exit 0
fi

echo "== design pre-flight (web), SKILL momo-design-taste-web §10 =="
echo "   scanned: $SRC, $HTML"
echo "   excluded: src/design/tokens.css, src/design/tokens.contrast.test.ts, src/design/themes/ (pre-validated bindings only)"
echo "   emdash·progress_word·latin_particle·legacy_term: AST (문자열 리터럴·JSX 텍스트만, *.test.ts(x)·*.d.ts 제외) — #1141·#1511"
echo ""

overall=0
for key in $KEYS; do
  cur="$(count_category "$key")"
  if [ "$cur" -gt 0 ]; then
    echo "FAIL  $key: $cur hit(s)"
    echo "        rule: $(label_for "$key")"
    scan_category "$key" | sed 's/^/          /'
    overall=1
  else
    echo "OK    $key: 0"
  fi
done

echo ""
if [ "$overall" -ne 0 ]; then
  echo "FAIL  web: 위 분류에 위반이 있다."
else
  echo "OK    web: 14/14 categories clean."
fi

# 코어 단계는 웹이 붉어도 **돈다**. 한 번의 실행이 두 층을 다 말해야 고치는 사람이
# 두 번 왕복하지 않는다.
echo ""
run_core_stage
core_rc=$?
if [ "$core_rc" -ne 0 ]; then
  overall=1
fi

# 실명 단계도 앞 단계가 붉어도 돈다(같은 이유).
echo ""
run_names_stage
names_rc=$?
if [ "$names_rc" -ne 0 ]; then
  overall=1
fi

echo ""
if [ "$overall" -ne 0 ]; then
  echo "RESULT: FAIL, design pre-flight violation."
  echo "  Fix it with a Dawn token utility or a shadcn/Radix primitive. If the hit"
  echo "  is a deliberate, reviewed exception, mark that line with the comment"
  echo "  marker design-preflight-allow and justify it in the PR body."
  exit 1
fi

echo "RESULT: PASS, web 14/14 + core 6/6 categories + names (실명 재유입 0) clean."
echo "  Still manual (SKILL §10 checklist): light AND dark reviewed, four states"
echo "  present, keyboard path exists, long Korean strings do not overflow."
exit 0
