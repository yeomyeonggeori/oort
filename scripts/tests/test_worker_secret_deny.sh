#!/usr/bin/env bash
# #7053 — 워커 비밀 경로 거절 계약을 고정한다. 도커 · 네트워크 · DB 없음.
# 1) 추적되는 .claude/settings.json 이 비밀 경로 Read 거절 넷을 갖고, SessionStart 훅이 그대로이며,
#    비밀 경로를 여는 allow 규칙이 없다.
# 2) docs/planning/worker-adapters.md 가 「워커는 비밀 경로를 읽지 않는다」 · 컨테이너 러너 기본 ·
#    seatbelt 러너 제한을 적고 있다.
# 3) 같은 검사기가 규칙 하나를 빼거나 훅을 바꾼 사본에서는 빨강이 되는지 스스로 확인한다.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
SETTINGS="$REPO_ROOT/.claude/settings.json"
ADAPTERS="$REPO_ROOT/docs/planning/worker-adapters.md"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-secret-deny-test.XXXXXX")"
trap 'rm -rf "$SANDBOX"' EXIT INT TERM

fail() { echo "[secret-deny-test] FAIL: $*" >&2; exit 1; }
pass() { echo "[secret-deny-test] PASS: $*"; }

check_settings() {
  python3 - "$1" <<'PY'
import json, sys
from pathlib import Path
data = json.loads(Path(sys.argv[1]).read_text())
required = [
    "Read(~/.momo-secrets/**)",
    "Read(~/.ssh/**)",
    "Read(**/*.secrets.env)",
    "Read(//**/*.secrets.env)",
]
perms = data.get("permissions") or {}
deny = perms.get("deny") or []
missing = [r for r in required if r not in deny]
if missing:
    raise SystemExit(f"missing deny rules: {missing}")
hook = data["hooks"]["SessionStart"][0]
if hook.get("matcher") != "startup|resume|clear|compact":
    raise SystemExit("SessionStart matcher changed")
if hook["hooks"][0].get("command") != 'bash "$CLAUDE_PROJECT_DIR/scripts/planning_context.sh"':
    raise SystemExit("SessionStart command changed")
for rule in (perms.get("allow") or []) + (perms.get("ask") or []):
    if any(s in rule for s in (".momo-secrets", ".ssh", "secrets.env")):
        raise SystemExit(f"secret path opened by rule: {rule}")
PY
}

check_adapters() {
  local f="$1" s
  for s in \
    "워커는 비밀 경로를 읽지 않고, 읽을 수 없는 환경에서 돈다" \
    "기본은 **컨테이너 러너**다" \
    "**비밀 경로가 없는 별 사용자 계정이나 컨테이너 안에서만** 쓴다" \
    "\`~/.momo-secrets/\`" \
    "\`~/.ssh/\`" \
    "\`*.secrets.env\`" \
    "실행 환경 경계를 대신하지 않는다"; do
    grep -Fq -- "$s" "$f" || { echo "worker-adapters.md lost: $s" >&2; return 1; }
  done
}

# --- 실제 파일: 초록이어야 한다 ---
python3 -m json.tool "$SETTINGS" >/dev/null || fail "tracked .claude/settings.json is not valid JSON"
check_settings "$SETTINGS" || fail "tracked .claude/settings.json"
pass "settings.json keeps four secret-path Read denies and the SessionStart hook"
check_adapters "$ADAPTERS" || fail "worker-adapters.md contract"
pass "worker-adapters.md states the secret-path contract and the container default"

# --- 음성 대조: 사본을 망가뜨리면 검사기가 빨강이어야 한다 ---
mutate() { # $1 = 이름, $2 = 파이썬 변형식(data 를 고침)
  python3 - "$SETTINGS" "$SANDBOX/$1.json" "$2" <<'PY'
import json, sys
from pathlib import Path
data = json.loads(Path(sys.argv[1]).read_text())
exec(sys.argv[3])
Path(sys.argv[2]).write_text(json.dumps(data))
PY
  if check_settings "$SANDBOX/$1.json" 2>/dev/null; then
    fail "checker stayed green on mutated copy: $1"
  fi
}
mutate drop-secrets-dir 'data["permissions"]["deny"].remove("Read(~/.momo-secrets/**)")'
mutate drop-ssh 'data["permissions"]["deny"].remove("Read(~/.ssh/**)")'
mutate drop-env-rel 'data["permissions"]["deny"].remove("Read(**/*.secrets.env)")'
mutate drop-env-abs 'data["permissions"]["deny"].remove("Read(//**/*.secrets.env)")'
mutate hook-changed 'data["hooks"]["SessionStart"][0]["hooks"][0]["command"] = "true"'
mutate allow-secret 'data["permissions"]["allow"] = ["Read(~/.ssh/config)"]'
pass "checker is red on each mutated settings copy (6)"

sed 's/기본은 \*\*컨테이너 러너\*\*다/기본은 seatbelt 러너다/' "$ADAPTERS" >"$SANDBOX/adapters.md"
if check_adapters "$SANDBOX/adapters.md" 2>/dev/null; then
  fail "doc checker stayed green after the container default was removed"
fi
pass "doc checker is red when the container default sentence is gone"
