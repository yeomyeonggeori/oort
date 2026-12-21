#!/usr/bin/env bash
# #7062 — the agent self-host playbook keeps secret values with the human.
#
# SELF_HOST_AGENT (en canon + ko mirror) §2.6 once told the agent to read
# MOMO_INITIAL_OWNER_PASSWORD out of infra/rust/local.secrets.env. The contract
# now: the agent never opens *.secrets.env, works from key names and presence,
# and hands the human a value-free `!` line so it can go on. Each check below
# turns red when one edition loses a sentence of that contract or the old
# instruction comes back.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
EN="$REPO_ROOT/docs/SELF_HOST_AGENT.md"
KO="$REPO_ROOT/docs/SELF_HOST_AGENT.ko.md"

CASES=0
fail() { echo "[self-host-secret-handoff] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[self-host-secret-handoff] ok: $*"; }

has() { grep -Fq -- "$2" "$1" || fail "$(basename "$1") lost: $2"; }
lacks() { if grep -Fq -- "$2" "$1"; then fail "$(basename "$1") still says: $2"; fi; }

# The old instruction: the agent reads the secret file itself.
lacks "$EN" "Read the file; do not print the value to chat."
lacks "$KO" "파일을 읽고, 값을 대화에 인쇄하지 않는다."
# The troubleshooting line and the generator note once said the same thing.
lacks "$EN" "Read it in the shell; do not paste it into chat."
lacks "$KO" "셸에서 읽고, 대화에 붙이지 마라."
lacks "$EN" "when login needs it"
lacks "$KO" "필요할 때 셸에서 키 하나만 읽고"
pass "neither edition tells the agent to read the password from the file"

# The invalid-credentials line and the generator note point at the §2.6 hand-off.
has "$EN" "with the human: they check the value in their own terminal, and the agent"
has "$EN" "checks only that the key is there with the §2.6 \`! grep -c\` line."
has "$KO" "둔다 — 사람이 자기 터미널에서 값을 확인하고, 에이전트는 §2.6 의"
has "$KO" "\`! grep -c\` 줄로 키가 있는지만 본다."
has "$EN" "Secret values, the owner password among them, stay with the human (§2.6)."
has "$KO" "오너 비밀번호 같은 비밀 값은 사람 손에 둔다(§2.6)."
pass "troubleshooting and the generator note keep the value with the human"

has "$EN" "**The agent does not read this value from the file**"
has "$KO" "**에이전트는 이 값을 파일에서 꺼내 보지 않는다**"
has "$EN" "**Secret values stay with the human.**"
has "$KO" "**비밀 값은 사람 손에 둔다.**"
pass "both editions say the agent does not read the value and keep the values-with-the-human paragraph"

# The value-free hand-off line, byte-identical in both editions.
HANDOFF="! grep -c '^MOMO_INITIAL_OWNER_PASSWORD=' infra/rust/local.secrets.env"
has "$EN" "$HANDOFF"
has "$KO" "$HANDOFF"
pass "both editions hand the human a count-only ! line"

# The value itself is seen only in the human's own terminal, never as a ! line.
has "$EN" "in **their own terminal**, outside the agent session"
has "$KO" "에이전트 세션 밖, **사람의 자기 터미널**에서"
# A `!` line's output can land in the conversation. Every `!` line that touches a
# secrets file or the password key is exactly one count-only grep: no cat, no
# value-printing grep, nothing chained after it with ; | & or a redirect.
COUNT_ONLY="^[[:space:]]*! grep -c '\\^[A-Z0-9_]+=' [^;|&<>\`$]*\\.secrets\\.env[[:space:]]*$"
for doc in "$EN" "$KO"; do
  if grep -E "^[[:space:]]*!" "$doc" | grep -E "secrets\\.env|OWNER_PASSWORD" | grep -Evq "$COUNT_ONLY"; then
    fail "$(basename "$doc") has a ! line that would print the password into the conversation"
  fi
done
pass "the password is read only outside the agent session"

# The headless gate is the human's, and says only the status.
has "$EN" "the human runs it in their own terminal"
has "$KO" "사람이 자기 터미널에서 돌린다"
has "$EN" 'echo "login HTTP $code"'
has "$KO" 'echo "login HTTP $code"'
pass "the headless gate is handed to the human and prints only the status"

echo "[self-host-secret-handoff] PASS ($CASES cases)"
