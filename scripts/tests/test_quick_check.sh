#!/usr/bin/env bash
# Exercise the real gates in a private work tree. No registry access.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d "${TMPDIR:-/tmp}/quick-check.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/tree" "$tmp/bin"
python3 -c 'import yaml' || { echo "이 시험에는 PyYAML이 필요해요" >&2; exit 1; }
# Leave npm, cargo-deny and osv-scanner out even on a fully provisioned host.
# A wrapper, not a link: a virtualenv's python3 finds its packages only from its own folder.
printf '#!/bin/sh\nexec "%s" "$@"\n' "$(command -v python3)" >"$tmp/bin/python3"
chmod +x "$tmp/bin/python3"
for tool in git bash sh dirname basename mktemp rm cat awk grep sort uniq tr sed cut head tail wc find diff paste comm mkdir; do
  ln -s "$(command -v "$tool")" "$tmp/bin/$tool"
done
tar -cf - scripts/quick_check.sh scripts/verify_policy_integrity.sh \
  scripts/openapi_{parts,shape_check}.py docs/api/openapi.{yaml,parts} \
  scripts/check_{ghcr_notice_bundle,dockerfile_crates,migration_numbers}.sh \
  scripts/generate_ghcr_notice_bundle.py scripts/check_advisories.py \
  server-rust/Cargo.toml server-rust/{bins,crates}/*/Cargo.toml server-rust/Dockerfile* \
  infra/rust/postgres-pgbackrest/Dockerfile .dockerignore LICENSE NOTICE \
  legal/THIRD_PARTY_NOTICES.md legal/generated/{GHCR_*,license-file-clarify.json} \
  clients/web/package-lock.json server-rust/Cargo.lock | tar -xf - -C "$tmp/tree"
cd "$tmp/tree"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q
git config user.name fixture
git config user.email fixture@example.invalid
# An empty exception ledger keeps the fixture independent of real expiry dates.
: >deny.toml
: >osv-scanner.toml
mkdir -p server/Migrations docs/adr clients/mobile clients/desktop/src-tauri
touch package-lock.json clients/mobile/package-lock.json clients/desktop/src-tauri/Cargo.lock
echo 'SELECT 1;' >server/Migrations/001_first.sql
echo '[remote](https://example.invalid/notes.md)' >docs/adr/0001-one.md
git add .
git commit -qm base
git branch track/engine
git checkout -qb test/engine/quick
run() {
  local expected=$1 rc=0
  shift
  PATH="$tmp/bin" scripts/quick_check.sh "$@" >"$tmp/log" 2>&1 || rc=$?
  cat "$tmp/log"
  [ "$rc" -eq "$expected" ] || exit 1
}
has() { grep -Fq "$1" "$tmp/log" || { echo "missing $1" >&2; exit 1; }; }

run 0
has '볼 것이 없어요'
has 'QUICK-CHECK OK (0개'
echo note >AGENTS.md
run 0
has '알림 정책 파일 변경'
has 'AGENTS.md'
has 'QUICK-CHECK OK'
git add AGENTS.md
git commit -qm policy
# Committed, staged, unstaged and untracked changes in one invocation.
echo '# drift' >>docs/api/openapi.yaml
git add docs/api/openapi.yaml
git commit -qm drift
echo >>clients/web/package-lock.json
git add clients/web/package-lock.json
echo 'SELECT 2;' >>server/Migrations/001_first.sql
echo '[missing](0003-missing.md)' >docs/adr/0001-two.md
run 1
has 'missing or stale openapi.yaml'
has 'stale GHCR notice bundle: clients/web/package-lock.json hash'
has 'base migration content changed'
has 'ADR 번호 겹침'
has 'ADR 링크 없음'
for gate in OpenAPI '고지 묶음' migration ADR; do has "고치기 [$gate]"; done
has 'QUICK-CHECK RED'
git show track/engine:docs/api/openapi.yaml >docs/api/openapi.yaml
git show track/engine:clients/web/package-lock.json >clients/web/package-lock.json
git show track/engine:server/Migrations/001_first.sql >server/Migrations/001_first.sql
rm docs/adr/0001-two.md
echo 'SELECT 3;' >server/Migrations/001_again.sql
run 1 --base HEAD
has 'duplicate migration number'
rm server/Migrations/001_again.sql
# Repaired bytes, but still trigger each gate (including the bundle via Dockerfile).
echo >>server-rust/Dockerfile
echo 'SELECT 3;' >server/Migrations/002_next.sql
run 0 --base HEAD
for gate in OpenAPI '고지 묶음' migration; do grep -Eq "^$gate .* OK$" "$tmp/log"; done
has '못 봄: osv-scanner 없음'
tail -1 "$tmp/log" | grep -Eq 'QUICK-CHECK OK .*못 봄 [1-9][0-9]*개$'
# Only the scanner transport is simulated. The advisory gate itself runs.
cat >"$tmp/bin/osv-scanner" <<'EOF'
#!/bin/sh
[ "$1" != --version ] || exit 0
echo 'dial tcp: network is unreachable' >&2
exit 2
EOF
chmod +x "$tmp/bin/osv-scanner"
git add .
git commit -qm repair
echo '# change' >>osv-scanner.toml
run 0 --base HEAD
has '못 봄: 인터넷 연결 실패'
has 'QUICK-CHECK OK (1개'
echo '[advisories]' >deny.toml
echo 'ignore = ["undated"]' >>deny.toml
run 1 --base HEAD
has '고치기 [권고 ledger]'
has 'QUICK-CHECK RED'
echo 'quick_check tests PASS'
