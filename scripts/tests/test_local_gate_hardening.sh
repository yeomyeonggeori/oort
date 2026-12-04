#!/usr/bin/env bash
# MOMO-555 isolated positive/negative fixtures. No network, Docker, or DB.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-local-gate-hardening.XXXXXX")"
cleanup() { rm -rf "$SANDBOX"; }
trap cleanup EXIT INT TERM

fail() {
  echo "[local-gate-hardening-test] FAIL: $*" >&2
  exit 1
}

# The skew fixtures below measure what check_branch_skew.sh and the pre-push
# hook do *by default*, so this harness must not inherit the caller's overrides.
# A worker whose branch integrates into origin/track/engine has to pass
# MOMO_GATE_SKEW_REF (or MOMO_GATE_SKIP_SKEW) to get a clean gate run at all,
# and local_gate.sh exports it straight into here — where it silently replaced
# the measurement with the override: MOMO_GATE_SKEW_REF made the negative
# fixture fail on a ref the throwaway repo has never heard of, and
# MOMO_GATE_SKIP_SKEW turned two must-be-red fixtures green. A harness that
# reports the caller's environment instead of the code is worse than no harness.
# The one fixture that *does* exercise the reviewed exception sets the variable
# inline on its own command line, so it is unaffected. (#1525, found while
# producing that ticket's gate evidence on a track-based branch.)
unset MOMO_GATE_SKEW_REF MOMO_GATE_SKIP_SKEW

# The canonical alignment preflight must be an unconditional consumer, not a
# helper reachable only from selected profiles. Keep exactly one top-level call
# before the profile switch; deleting or moving it turns this fixture red.
alignment_calls="$(grep -Ec '^add_track_alignment_preflight$' "$REPO_ROOT/scripts/local_gate.sh")"
[ "$alignment_calls" = 1 ] || fail "local gate must have exactly one unconditional alignment preflight"
alignment_line="$(grep -En '^add_track_alignment_preflight$' "$REPO_ROOT/scripts/local_gate.sh" | cut -d: -f1)"
profile_switch_line="$(awk -v start="$alignment_line" \
  'NR > start && /^case "\$PROFILE" in$/ { print NR; exit }' "$REPO_ROOT/scripts/local_gate.sh")"
[ "$alignment_line" -lt "$profile_switch_line" ] \
  || fail "alignment preflight must run before profile selection"
echo "[local-gate-hardening-test] PASS every profile consumes canonical alignment preflight"

init_repo() {
  local repo="$1"
  mkdir -p "$repo"
  git -C "$repo" init -q
  git -C "$repo" config user.name "Momo Gate Test"
  git -C "$repo" config user.email "gate-test@momo.invalid"
  printf 'base\n' >"$repo/shared.txt"
  git -C "$repo" add shared.txt
  git -C "$repo" commit -qm base
  git -C "$repo" branch -M main
}

# The skew fixtures below assert what check_branch_skew.sh does *by default*,
# so they must not inherit the caller's overrides. A worker whose branch
# integrates into origin/track/engine has to pass MOMO_GATE_SKEW_REF (or
# MOMO_GATE_SKIP_SKEW) to get a clean gate run at all, and local_gate.sh exports
# that straight into this harness — which then measured the override instead of
# the behaviour, turning both the negative and the positive fixture into false
# results. Strip them at the call site rather than at the top of the file: the
# one call on line ~71 that *does* set MOMO_GATE_SKIP_SKEW is exercising the
# reviewed-exception path on purpose. (#1525 — found while producing this
# ticket's own gate evidence on a track-based branch.)
skew_default() { env -u MOMO_GATE_SKEW_REF -u MOMO_GATE_SKIP_SKEW "$@"; }

# Negative skew fixture: upstream and feature touch disjoint files.
NEGATIVE_REPO="$SANDBOX/skew-negative"
init_repo "$NEGATIVE_REPO"
git -C "$NEGATIVE_REPO" checkout -qb feature
printf 'feature\n' >"$NEGATIVE_REPO/feature.txt"
git -C "$NEGATIVE_REPO" add feature.txt
git -C "$NEGATIVE_REPO" commit -qm feature
git -C "$NEGATIVE_REPO" checkout -q main
printf 'upstream\n' >"$NEGATIVE_REPO/upstream.txt"
git -C "$NEGATIVE_REPO" add upstream.txt
git -C "$NEGATIVE_REPO" commit -qm upstream
git -C "$NEGATIVE_REPO" update-ref refs/remotes/origin/main HEAD
git -C "$NEGATIVE_REPO" checkout -q feature
(cd "$NEGATIVE_REPO" && skew_default "$REPO_ROOT/scripts/check_branch_skew.sh") >/dev/null \
  || fail "disjoint upstream/feature changes were rejected"

# Positive skew fixture: both sides modify the same path after merge-base.
POSITIVE_REPO="$SANDBOX/skew-positive"
init_repo "$POSITIVE_REPO"
git -C "$POSITIVE_REPO" checkout -qb feature
printf 'feature edit\n' >"$POSITIVE_REPO/shared.txt"
git -C "$POSITIVE_REPO" commit -qam feature
git -C "$POSITIVE_REPO" checkout -q main
printf 'upstream edit\n' >"$POSITIVE_REPO/shared.txt"
git -C "$POSITIVE_REPO" commit -qam upstream
git -C "$POSITIVE_REPO" update-ref refs/remotes/origin/main HEAD
git -C "$POSITIVE_REPO" checkout -q feature
if (cd "$POSITIVE_REPO" && skew_default "$REPO_ROOT/scripts/check_branch_skew.sh") >"$SANDBOX/skew.out" 2>&1; then
  fail "overlapping upstream/feature change did not fail"
fi
grep -Fq 'shared.txt' "$SANDBOX/skew.out" || fail "skew failure omitted overlapping path"
(cd "$POSITIVE_REPO" && skew_default env MOMO_GATE_SKIP_SKEW='fixture reviewed exception' "$REPO_ROOT/scripts/check_branch_skew.sh") >/dev/null \
  || fail "reasoned skew override was rejected"

# Exercise the optional hook as a final consumer, with a local bare remote so
# the hook's fail-closed fetch is part of the fixture too.
POSITIVE_REMOTE="$SANDBOX/skew-positive-origin.git"
git clone -q --bare "$POSITIVE_REPO" "$POSITIVE_REMOTE"
git -C "$POSITIVE_REPO" remote add origin "$POSITIVE_REMOTE"
positive_main_sha="$(git -C "$POSITIVE_REPO" rev-parse main)"
git -C "$POSITIVE_REMOTE" update-ref refs/heads/track/engine "$positive_main_sha"
git -C "$POSITIVE_REMOTE" update-ref refs/heads/track/uxui "$positive_main_sha"
git -C "$POSITIVE_REPO" config branch.main.remote origin
git -C "$POSITIVE_REPO" config branch.main.merge refs/heads/main
mkdir -p "$POSITIVE_REPO/scripts/hooks"
cp "$REPO_ROOT/scripts/check_branch_skew.sh" "$POSITIVE_REPO/scripts/"
cp "$REPO_ROOT/scripts/check_track_alignment.sh" "$POSITIVE_REPO/scripts/"
cp "$REPO_ROOT/scripts/hooks/pre-push" "$POSITIVE_REPO/scripts/hooks/"
feature_sha="$(git -C "$POSITIVE_REPO" rev-parse feature)"
if printf 'refs/heads/feature %s refs/heads/feature %040d\n' "$feature_sha" 0 | \
  (cd "$POSITIVE_REPO" && skew_default scripts/hooks/pre-push) >"$SANDBOX/pre-push.out" 2>&1; then
  fail "pre-push final consumer did not reject overlapping changes"
fi
grep -Fq 'shared.txt' "$SANDBOX/pre-push.out" || fail "pre-push failure omitted overlapping path"

# Canonical identity is derived from Git's URL argument, not the spelling of
# the remote name. Exercise every supported transport, optional .git suffixes,
# a configured alias, and a direct URL invocation.
CANONICAL_SCP='git@github.com:yeomyeonggeori/oort.git'
CANONICAL_SSH='ssh://git@github.com/yeomyeonggeori/oort'
CANONICAL_HTTPS='https://github.com/yeomyeonggeori/oort.git'
REAL_GIT="$(command -v git)"
FAKE_GIT_BIN="$SANDBOX/fake-git-bin"
mkdir -p "$FAKE_GIT_BIN"
{
  printf '#!/usr/bin/env bash\n'
  # shellcheck disable=SC2016 # The generated shim must evaluate its own $1.
  printf 'if [ "${1:-}" = "fetch" ]; then exit 0; fi\n'
  # shellcheck disable=SC2016 # The generated shim must evaluate its own $1.
  printf 'if [ "${1:-}" = "ls-remote" ]; then\n'
  printf "  printf '%%s\\t%%s\\n' '%s' 'refs/heads/main'\n" "$positive_main_sha"
  printf "  printf '%%s\\t%%s\\n' '%s' 'refs/heads/track/engine'\n" "$positive_main_sha"
  printf "  printf '%%s\\t%%s\\n' '%s' 'refs/heads/track/uxui'\n" "$positive_main_sha"
  printf '  exit 0\n'
  printf 'fi\n'
  printf 'exec %q "$@"\n' "$REAL_GIT"
} >"$FAKE_GIT_BIN/git"
chmod +x "$FAKE_GIT_BIN/git"
git -C "$POSITIVE_REPO" remote set-url origin "$CANONICAL_HTTPS"
git -C "$POSITIVE_REPO" remote add deploy "$CANONICAL_SCP"
git -C "$POSITIVE_REPO" remote add mirror "$CANONICAL_SSH"

if printf '(delete) %040d refs/heads/track/uxui %s\n' 0 "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push deploy "$CANONICAL_SCP") \
    >"$SANDBOX/pre-push-delete.out" 2>&1; then
  fail "pre-push allowed canonical branch deletion through an alias"
fi
grep -Fq 'deleting a canonical branch is blocked: refs/heads/track/uxui' \
  "$SANDBOX/pre-push-delete.out" || fail "pre-push deletion failure omitted canonical target"
if printf '(unknown) %s refs/heads/track/uxui %s\n' "$feature_sha" "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push mirror "$CANONICAL_SSH") \
    >"$SANDBOX/pre-push-unknown.out" 2>&1; then
  fail "pre-push allowed a stale canonical update through a canonical alias"
fi
grep -Fq 'not a fast-forward of origin/track/uxui' "$SANDBOX/pre-push-unknown.out" \
  || fail "pre-push raw-revision failure omitted the canonical fast-forward reason"
if printf '(delete) %040d refs/heads/main %s\n' 0 "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push "$CANONICAL_HTTPS" "$CANONICAL_HTTPS") \
    >"$SANDBOX/pre-push-direct.out" 2>&1; then
  fail "pre-push allowed canonical branch deletion through a direct URL"
fi
grep -Fq 'deleting a canonical branch is blocked: refs/heads/main' \
  "$SANDBOX/pre-push-direct.out" || fail "direct-URL deletion failure omitted canonical target"
printf '(unknown) %s refs/heads/main %s\n' "$positive_main_sha" "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push "$CANONICAL_HTTPS" "$CANONICAL_HTTPS") \
    >"$SANDBOX/pre-push-direct-valid.out" 2>&1 \
  || fail "pre-push rejected a valid canonical candidate through a direct URL"

# A canonical destination must not trust comparison refs after origin itself is
# rewired. The refusal stays generic so origin credentials cannot leak either.
ORIGIN_SECRET_URL='https://origin-secret@example.invalid/yeomyeonggeori/oort.git'
git -C "$POSITIVE_REPO" remote set-url origin "$ORIGIN_SECRET_URL"
if printf '(delete) %040d refs/heads/main %s\n' 0 "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push deploy "$CANONICAL_SCP") \
    >"$SANDBOX/pre-push-origin-rewired.out" 2>&1; then
  fail "canonical push trusted comparison refs after origin was rewired"
fi
grep -Fq 'unable to verify canonical origin' "$SANDBOX/pre-push-origin-rewired.out" \
  || fail "rewired origin did not fail closed clearly"
if grep -Fq 'origin-secret' "$SANDBOX/pre-push-origin-rewired.out"; then
  fail "rewired-origin diagnostic leaked credentials"
fi
git -C "$POSITIVE_REPO" remote set-url origin "$CANONICAL_HTTPS"

# A recognized noncanonical GitHub fork must not receive canonical protected-
# target rules, but branch-skew still runs for actual local branches.
FORK_URL='https://github.com/example-fork/oort.git'
printf '(delete) %040d refs/heads/track/uxui %s\n' 0 "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push fork "$FORK_URL") \
    >"$SANDBOX/pre-push-fork.out" 2>&1 \
  || fail "recognized fork deletion was blocked by canonical candidate policy"
if printf 'refs/heads/feature %s refs/heads/track/uxui %s\n' "$feature_sha" "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push fork "$FORK_URL") \
    >"$SANDBOX/pre-push-fork-skew.out" 2>&1; then
  fail "recognized fork push bypassed ordinary branch-skew"
fi
grep -Fq 'shared.txt' "$SANDBOX/pre-push-fork-skew.out" \
  || fail "recognized fork skew failure omitted overlapping path"

# Unsupported/ambiguous destinations fail closed for protected branch names,
# and a credential-bearing raw URL must never appear in diagnostics.
SECRET_URL='https://hook-secret@example.invalid/yeomyeonggeori/oort.git'
if printf '(delete) %040d refs/heads/main %s\n' 0 "$positive_main_sha" | \
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" \
    scripts/hooks/pre-push mystery "$SECRET_URL") \
    >"$SANDBOX/pre-push-unknown-url.out" 2>&1; then
  fail "unknown push URL was allowed to delete a protected branch"
fi
grep -Fq 'unable to verify push destination for protected branch' \
  "$SANDBOX/pre-push-unknown-url.out" || fail "unknown URL did not fail closed clearly"
if grep -Fq 'hook-secret' "$SANDBOX/pre-push-unknown-url.out"; then
  fail "unknown URL diagnostic leaked credentials"
fi

# Installer safely upgrades the exact previous oort-managed hook, backs it up,
# and still refuses an arbitrary user hook. A fork exposing byte-for-byte
# canonical ref names is insufficient: the normalized repository identity must
# also be exact. A git shim keeps this fixture network-free while returning the
# same three ls-remote refs for every configured URL.
cp "$REPO_ROOT/scripts/install_branch_skew_hook.sh" "$POSITIVE_REPO/scripts/"
hook_target="$(git -C "$POSITIVE_REPO" rev-parse --path-format=absolute --git-path hooks/pre-push)"
mkdir -p "$(dirname "$hook_target")"

git -C "$POSITIVE_REPO" remote set-url origin 'https://github.com/example-fork/oort.git'
if (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" scripts/install_branch_skew_hook.sh) \
  >"$SANDBOX/hook-wrong-repo.out" 2>&1; then
  fail "installer accepted a fork that exposed the three canonical ref names"
fi
grep -Fq 'origin is not the exact canonical GitHub repository' \
  "$SANDBOX/hook-wrong-repo.out" || fail "installer wrong-repository refusal was not clear"

git -C "$POSITIVE_REPO" remote set-url origin "$CANONICAL_HTTPS"
cp "$REPO_ROOT/scripts/tests/fixtures/pre-push-branch-skew-v1" "$hook_target"
chmod +x "$hook_target"
(cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" scripts/install_branch_skew_hook.sh) \
  >"$SANDBOX/hook-install.out" \
  || fail "installer did not upgrade the previous managed hook: $(cat "$SANDBOX/hook-install.out")"
cmp -s "$POSITIVE_REPO/scripts/hooks/pre-push" "$hook_target" \
  || fail "installer did not install the current managed hook"
[ -f "$hook_target.pre-1297.bak" ] || fail "managed-hook upgrade did not keep a backup"

# Installer URL normalization covers all supported canonical forms too.
for canonical_url in "$CANONICAL_SCP" "$CANONICAL_SSH"; do
  git -C "$POSITIVE_REPO" remote set-url origin "$canonical_url"
  (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" scripts/install_branch_skew_hook.sh) \
    >/dev/null || fail "installer rejected supported canonical URL form"
done

printf '#!/usr/bin/env bash\necho custom\n' >"$hook_target"
if (cd "$POSITIVE_REPO" && PATH="$FAKE_GIT_BIN:$PATH" scripts/install_branch_skew_hook.sh) \
  >"$SANDBOX/hook-custom.out" 2>&1; then
  fail "installer overwrote a non-managed hook"
fi
grep -Fq 'refusing to overwrite non-managed pre-push hook' "$SANDBOX/hook-custom.out" \
  || fail "custom-hook refusal was not named"
echo "[local-gate-hardening-test] PASS branch-skew helper/hook negative/positive/override fixtures"

# Migration number negative/positive fixtures, including 37 vs 037 normalization.
MIGRATIONS="$SANDBOX/migrations"
mkdir -p "$MIGRATIONS"
: >"$MIGRATIONS/036_existing.sql"
: >"$MIGRATIONS/037_one.sql"
"$REPO_ROOT/scripts/check_migration_numbers.sh" "$MIGRATIONS" >/dev/null \
  || fail "unique migration prefixes were rejected"
: >"$MIGRATIONS/37_two.sql"
if "$REPO_ROOT/scripts/check_migration_numbers.sh" "$MIGRATIONS" >"$SANDBOX/migrations.out" 2>&1; then
  fail "duplicate normalized migration prefix did not fail"
fi
grep -Fq '037_one.sql' "$SANDBOX/migrations.out" || fail "duplicate report omitted first file"
grep -Fq '37_two.sql' "$SANDBOX/migrations.out" || fail "duplicate report omitted second file"

# Exercise migrate.sh itself: the collision must win before psql discovery.
MIGRATE_FIXTURE="$SANDBOX/migrate-final-consumer"
mkdir -p "$MIGRATE_FIXTURE/scripts" "$MIGRATE_FIXTURE/server/Migrations"
cp "$REPO_ROOT/scripts/migrate.sh" "$REPO_ROOT/scripts/check_migration_numbers.sh" "$MIGRATE_FIXTURE/scripts/"
cp "$MIGRATIONS/037_one.sql" "$MIGRATIONS/37_two.sql" "$MIGRATE_FIXTURE/server/Migrations/"
if "$MIGRATE_FIXTURE/scripts/migrate.sh" >"$SANDBOX/migrate.out" 2>&1; then
  fail "migrate.sh final consumer did not reject duplicate migration numbers"
fi
grep -Fq 'duplicate migration number prefix' "$SANDBOX/migrate.out" \
  || fail "migrate.sh did not fail at the migration-number preflight"
echo "[local-gate-hardening-test] PASS migration helper/migrate final-consumer fixtures"

# Manifest is produced from final artifacts and detects later tampering.
ARTIFACTS="$SANDBOX/artifacts"
mkdir -p "$ARTIFACTS/nested"
printf 'evidence\n' >"$ARTIFACTS/evidence.md"
printf 'log\n' >"$ARTIFACTS/nested/gate.log"
MANIFEST="$SANDBOX/SHA256SUMS"
"$REPO_ROOT/scripts/write_sha256_manifest.sh" "$MANIFEST" "$ARTIFACTS" >/dev/null
if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c "$MANIFEST" >/dev/null || fail "fresh manifest did not verify"
else
  sha256sum -c "$MANIFEST" >/dev/null || fail "fresh manifest did not verify"
fi
printf 'tampered\n' >>"$ARTIFACTS/evidence.md"
if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c "$MANIFEST" >/dev/null 2>&1 && fail "tampered artifact still verified"
else
  sha256sum -c "$MANIFEST" >/dev/null 2>&1 && fail "tampered artifact still verified"
fi
echo "[local-gate-hardening-test] PASS sha256 manifest generation/tamper fixture"

# ---- #1185: 스펙 YAML -> JSON 리더 선택 ------------------------------------
# 이 픽스처가 존재하는 이유는 red proof 를 영구화하기 위해서다. 게이트 14단계는
# 로그인 셸에서 /usr/bin/ruby 2.6 이 먼저 잡히면 빨갛고 직접 실주행은 초록이었다
# — psych 3 갈래가 2차 패스 사본에서 빠져 있었기 때문이다. 여기서는 `aliases:`
# 를 거부하는 가짜 ruby 를 PATH 앞에 세워 그 기계를 재현하고, ①변환이 여전히
# 성공하는지 ②**어느 갈래로 뛰었는지 실제로 출력하는지**를 함께 단정한다.
# 출력 단정이 없으면 조용한 강등이 초록으로 통과한다.
SPEC_LIB="$REPO_ROOT/scripts/openapi_spec_to_json.sh"
SPEC_SRC="$REPO_ROOT/docs/api/openapi.yaml"
test -f "$SPEC_LIB" || fail "spec->json 변환 정본이 없다: scripts/openapi_spec_to_json.sh"
test -f "$SPEC_SRC" || fail "docs/api/openapi.yaml 이 없다"

SPEC_SANDBOX="$SANDBOX/spec-reader"
mkdir -p "$SPEC_SANDBOX/fakebin"

# `aliases:` 를 쓰는 인자 조합만 거부하고 나머지는 실제 ruby 에 위임하는 shim.
# psych 3(= /usr/bin/ruby 2.6) 의 ArgumentError 와 같은 거절이다.
#
# #1376: 이 픽스처가 증명하는 것은 라이브러리의 **ruby 갈래 안에서의 강등**이므로
# shim 의 밑감은 "`aliases:` 키워드만 없고 스펙 자체는 읽을 수 있는" ruby 여야
# 한다. 밑감을 `command -v ruby` 로 잡으면, 게이트가 실제로 스텝을 실행하는
# `bash -lc` 로그인 셸에서 macOS 시스템 ruby 2.6 이 잡히는데 그 psych 는 08-13 에
# 들어온 콜론 스코프 HAP enum(docs/api/openapi.yaml)을 아예 파싱하지 못한다.
# 그 밑감으로는 이 픽스처가 강등이 아니라 **밑감의 무능** 때문에 빨개져서 재는
# 대상이 바뀐다(#1185 헤더의 "263332 바이트 동일" 실측도 그 enum 이 들어온 뒤로는
# 2.6 에서 성립하지 않는다 — psych 3 갈래는 오늘의 스펙에서 죽은 갈래다).
# 그래서 밑감도 자격 실측으로 고른다. 라이브러리가 인터프리터를 고르는 규율과
# 같은 규율이고, 자격 있는 밑감이 없으면 조용히 넘기지 않고 이유를 대고 SKIP 한다.
REAL_RUBY=""
for spec_ruby_cand in "${MOMO_GATE_RUBY:-}" ${MOMO_GATE_RUBY_CANDIDATES:-ruby /opt/homebrew/opt/ruby/bin/ruby /usr/local/opt/ruby/bin/ruby /opt/homebrew/bin/ruby}; do
  [ -n "$spec_ruby_cand" ] || continue
  command -v "$spec_ruby_cand" >/dev/null 2>&1 || continue
  "$spec_ruby_cand" -ryaml -e 'YAML.load_file(ARGV[0])' "$SPEC_SRC" >/dev/null 2>&1 || continue
  REAL_RUBY="$(command -v "$spec_ruby_cand")"
  break
done
if [ -n "$REAL_RUBY" ]; then
  {
    printf '#!/usr/bin/env bash\n'
    printf 'for arg in "$@"; do\n'
    # shellcheck disable=SC2016 # The generated shim must evaluate its own $arg.
    printf '  case "$arg" in\n'
    printf '    *aliases:*)\n'
    printf '      echo "unknown keyword: aliases (ArgumentError)" >&2\n'
    printf '      exit 1\n'
    printf '      ;;\n'
    printf '  esac\n'
    printf 'done\n'
    printf 'exec %s "$@"\n' "$REAL_RUBY"
  } >"$SPEC_SANDBOX/fakebin/ruby"
  chmod +x "$SPEC_SANDBOX/fakebin/ruby"

  # PyYAML 갈래가 대신 받아내서 초록을 만드는 일이 없도록 python 도 봉한다.
  # 이 픽스처가 증명해야 하는 것은 **ruby 갈래 안에서의 강등**이다.
  (
    # shellcheck disable=SC2030 # PATH confinement to this fixture subshell is intentional.
    PATH="$SPEC_SANDBOX/fakebin:$PATH"
    export PATH
    # shellcheck source=scripts/openapi_spec_to_json.sh
    . "$SPEC_LIB"
    momo_openapi_spec_to_json "$SPEC_SRC" "$SPEC_SANDBOX/out.json" openapi-test \
      "$SPEC_SANDBOX/fakebin/python-absent"
  ) >"$SPEC_SANDBOX/downgrade.out" 2>"$SPEC_SANDBOX/downgrade.err" \
    || fail "aliases: 를 거부하는 ruby 에서 변환이 실패했다 (#1185 회귀): $(cat "$SPEC_SANDBOX/downgrade.err")"

  grep -Fq 'spec->json reader:' "$SPEC_SANDBOX/downgrade.out" \
    || fail "리더 갈래를 한 줄도 출력하지 않았다 — 조용한 강등"
  grep -Fq 'psych 3-' "$SPEC_SANDBOX/downgrade.out" \
    || fail "psych 3 갈래로 뛰고도 그렇게 말하지 않았다: $(cat "$SPEC_SANDBOX/downgrade.out")"
  if command -v jq >/dev/null 2>&1; then
    jq -e '.openapi and .paths' "$SPEC_SANDBOX/out.json" >/dev/null \
      || fail "psych 3 갈래가 OpenAPI 문서를 만들지 못했다"
  fi

  # 같은 스펙에서 두 ruby 갈래가 같은 JSON 을 낸다 — 강등이 조용하지 않을 뿐
  # 아니라 결과도 동등하다는 단정. (실 ruby 가 psych 4+ 일 때만 의미가 있다.)
  if "$REAL_RUBY" -ryaml -e 'YAML.load("k: v", aliases: true)' >/dev/null 2>&1; then
    "$REAL_RUBY" -ryaml -rjson -e \
      'puts JSON.generate(YAML.load_file(ARGV[0], aliases: true))' \
      "$SPEC_SRC" >"$SPEC_SANDBOX/aliases.json"
    cmp -s "$SPEC_SANDBOX/aliases.json" "$SPEC_SANDBOX/out.json" \
      || fail "aliases: 갈래와 psych 3 갈래의 JSON 이 다르다"
  fi
  echo "[local-gate-hardening-test] PASS spec->json psych3 강등 갈래 + 갈래 고지 (#1185)"
else
  echo "[local-gate-hardening-test] SKIP spec->json ruby 강등 픽스처 (스펙을 읽을 수 있는 ruby 가 없다 — #1376: brew install ruby, 또는 MOMO_GATE_RUBY 로 지목)"
fi

# 리더가 하나도 없으면 조용히 넘어가지 않고 갈래별 이유를 대고 죽는다.
# (PATH 를 비우는 대신 ruby 만 무력화한다 — PATH 를 비우면 rm/grep 이 사라져서
#  이 픽스처가 증명하려는 것과 다른 이유로 죽는다.)
{
  printf '#!/usr/bin/env bash\n'
  printf 'echo "no yaml for you" >&2\n'
  printf 'exit 1\n'
} >"$SPEC_SANDBOX/fakebin/ruby-dead"
chmod +x "$SPEC_SANDBOX/fakebin/ruby-dead"
mkdir -p "$SPEC_SANDBOX/deadbin"
cp "$SPEC_SANDBOX/fakebin/ruby-dead" "$SPEC_SANDBOX/deadbin/ruby"
(
  # shellcheck disable=SC2031 # Prior PATH mutation was intentionally subshell-local.
  PATH="$SPEC_SANDBOX/deadbin:$PATH"
  export PATH
  # shellcheck source=scripts/openapi_spec_to_json.sh
  . "$SPEC_LIB"
  momo_openapi_spec_to_json "$SPEC_SRC" "$SPEC_SANDBOX/never.json" openapi-test python-absent
) >"$SPEC_SANDBOX/none.out" 2>"$SPEC_SANDBOX/none.err" \
  && fail "자격 있는 YAML 리더가 없는데 변환이 성공했다고 답했다"
grep -Fq 'no qualified YAML reader' "$SPEC_SANDBOX/none.err" \
  || fail "리더 부재를 이름 대고 죽지 않았다: $(cat "$SPEC_SANDBOX/none.err")"
grep -Fq 'ruby  :' "$SPEC_SANDBOX/none.err" || fail "ruby 갈래 실격 사유가 없다"
grep -Fq 'python:' "$SPEC_SANDBOX/none.err" || fail "python 갈래 실격 사유가 없다"
echo "[local-gate-hardening-test] PASS spec->json 리더 부재 정직한 실패 (#1185)"

# #1984 / #2124 / #2157 / #2456 / #6289: docs / docs-full wiring locks.
# Removing these from local_gate.sh is a coverage hole, not a quieter gate.
# With #6289 splitting `--profile docs` (PR tier: core + path-matched) from
# `--profile docs-full` (full tier: unconditional), both arms must call
# `add_docs_extra_commands` (not a heredoc body or another arm like diagnostics),
# `add_docs_extra_commands` must keep every live run command, and
# `--profile docs-full --list` must plan all of them with 0 skips.
LOCAL_GATE="$REPO_ROOT/scripts/local_gate.sh"

profile_arm_code() {
  local file="$1" arm="$2"
  awk -v sq="'" -v target="$arm" '
    BEGIN { in_case = 0; in_arm = 0; in_heredoc = 0; tag = "" }
    function heredoc_tag(line,   n, rest, q, eq) {
      n = index(line, "<<")
      if (n == 0) return ""
      rest = substr(line, n + 2)
      if (substr(rest, 1, 1) == "-") rest = substr(rest, 2)
      sub(/^[[:space:]]+/, "", rest)
      if (rest == "") return ""
      q = substr(rest, 1, 1)
      if (q == sq || q == "\"") {
        rest = substr(rest, 2)
        eq = index(rest, q)
        if (eq == 0) return ""
        return substr(rest, 1, eq - 1)
      }
      if (match(rest, /^[A-Za-z_][A-Za-z0-9_]*/)) {
        return substr(rest, RSTART, RLENGTH)
      }
      return ""
    }
    $0 ~ /^add_track_alignment_preflight$/ { seen_preflight = 1; next }
    seen_preflight && $0 ~ /^case "\$PROFILE" in$/ { in_case = 1; next }
    in_case && !in_arm && $0 ~ ("^[[:space:]]*" target "\\)[[:space:]]*$") { in_arm = 1; next }
    in_arm {
      if (in_heredoc) {
        if ($0 == tag) { in_heredoc = 0; tag = "" }
        next
      }
      if ($0 ~ /^[[:space:]]*;;[[:space:]]*$/) { exit }
      t = heredoc_tag($0)
      print
      if (t != "") { in_heredoc = 1; tag = t }
    }
  ' "$file"
}

fn_body_code() {
  local file="$1" fn_name="$2"
  awk -v sq="'" -v fn="$fn_name" '
    BEGIN { in_fn = 0; in_heredoc = 0; tag = "" }
    function heredoc_tag(line,   n, rest, q, eq) {
      n = index(line, "<<")
      if (n == 0) return ""
      rest = substr(line, n + 2)
      if (substr(rest, 1, 1) == "-") rest = substr(rest, 2)
      sub(/^[[:space:]]+/, "", rest)
      if (rest == "") return ""
      q = substr(rest, 1, 1)
      if (q == sq || q == "\"") {
        rest = substr(rest, 2)
        eq = index(rest, q)
        if (eq == 0) return ""
        return substr(rest, 1, eq - 1)
      }
      if (match(rest, /^[A-Za-z_][A-Za-z0-9_]*/)) {
        return substr(rest, RSTART, RLENGTH)
      }
      return ""
    }
    !in_fn && $0 ~ ("^" fn "\\(\\) \\{[[:space:]]*$") { in_fn = 1; next }
    in_fn {
      if (in_heredoc) {
        if ($0 == tag) { in_heredoc = 0; tag = "" }
        next
      }
      if ($0 ~ /^\}[[:space:]]*$/) { exit }
      t = heredoc_tag($0)
      print
      if (t != "") { in_heredoc = 1; tag = t }
    }
  ' "$file"
}

for docs_arm_name in docs docs-full; do
  arm_slice="$(profile_arm_code "$LOCAL_GATE" "$docs_arm_name")"
  printf '%s\n' "$arm_slice" | grep -Eq '^[[:space:]]*add_static_commands[[:space:]]*$' \
    || fail "$docs_arm_name arm does not call add_static_commands"
  printf '%s\n' "$arm_slice" | grep -Eq '^[[:space:]]*add_docs_extra_commands[[:space:]]*$' \
    || fail "$docs_arm_name arm does not call add_docs_extra_commands"
done

DOCS_EXTRA_CODE="$(fn_body_code "$LOCAL_GATE" "add_docs_extra_commands")"
docs_extra_cmd_line() {
  local title_re="$1"
  printf '%s\n' "$DOCS_EXTRA_CODE" | grep -E '^[[:space:]]*add_cmd_once "'"${title_re}"'"' || true
}

docs_extra_has_cmd() {
  local title_re="$1"
  local extra="${2:-}"
  local line
  line="$(docs_extra_cmd_line "$title_re")"
  [ -n "$line" ] || return 1
  if [ -n "$extra" ]; then
    printf '%s\n' "$line" | grep -Fq "$extra" || return 1
  fi
  return 0
}

docs_extra_has_cmd 'release manifest drift \(#1984\)' 'scripts/check_release_manifest.sh' \
  || fail "docs-full/docs extra lane does not run scripts/check_release_manifest.sh (#1984)"
docs_extra_has_cmd 'release manifest contract' 'scripts/tests/test_release_manifest.sh' \
  || fail "docs-full/docs extra lane dropped the release-manifest harness"
docs_extra_has_cmd 'self-host day-2 contract \(#2124\)' 'scripts/tests/test_oort_day2.sh' \
  || fail "docs-full/docs extra lane dropped test_oort_day2.sh (#2124)"
docs_extra_has_cmd 'oort doctor contract \(#2124\)' 'scripts/tests/test_oort_doctor.sh' \
  || fail "docs-full/docs extra lane dropped test_oort_doctor.sh (#2124)"
docs_extra_has_cmd 'pgBackRest/PITR fail-closed contract \(#2157\)' \
  'scripts/tests/test_pgbackrest_pitr_contract.sh' \
  || fail "docs-full/docs extra lane does not run test_pgbackrest_pitr_contract.sh (#2157)"
pitr_cmd="$(docs_extra_cmd_line 'pgBackRest/PITR fail-closed contract \(#2157\)')"
printf '%s\n' "$pitr_cmd" | grep -Eq 'bash[[:space:]]+-n' \
  && fail "docs PITR step is bash -n only; #2157 requires a live run"

# Verify the live docs-full plan includes all five steps unconditionally (0 skips).
DOCS_FULL_PLAN="$(cd "$REPO_ROOT" && scripts/local_gate.sh --profile docs-full --list)"
printf '%s\n' "$DOCS_FULL_PLAN" | grep -Fxq 'skipped_count: 0' \
  || fail "docs-full plan must skip 0 steps"
for required_full_step in \
  'release manifest drift (#1984): scripts/check_release_manifest.sh' \
  'release manifest contract: scripts/tests/test_release_manifest.sh' \
  'self-host day-2 contract (#2124): scripts/tests/test_oort_day2.sh' \
  'oort doctor contract (#2124): scripts/tests/test_oort_doctor.sh' \
  'pgBackRest/PITR fail-closed contract (#2157): scripts/tests/test_pgbackrest_pitr_contract.sh'
do
  printf '%s\n' "$DOCS_FULL_PLAN" | grep -Fq "$required_full_step" \
    || fail "docs-full live plan omitted required step: $required_full_step"
done

# Static-block locks stay file-wide: these add_cmd_once lines live in
# add_static_commands, not the docs) arm.
grep -Eq '^[[:space:]]*add_cmd_once "oort dispatcher/day-2 bash -n \+ shellcheck \(#2124\)"' \
  "$LOCAL_GATE" \
  || fail "oort dispatcher/libs are not under bash -n + shellcheck in local_gate (#2124)"
oort_cmd="$(grep -E '^[[:space:]]*add_cmd_once "oort dispatcher/day-2 bash -n \+ shellcheck \(#2124\)"' "$LOCAL_GATE")"
printf '%s\n' "$oort_cmd" | grep -Fq 'for f in scripts/oort' \
  || fail "oort bash -n must iterate files — bash -n a b c d parses only the first (R2)"
printf '%s\n' "$oort_cmd" | grep -Fq 'bash -n "$f"' \
  || fail "oort bash -n must run per file (R2)"
printf '%s\n' "$oort_cmd" | grep -Fq 'shellcheck -x scripts/oort' \
  || fail "shellcheck -x still required on the uncommented oort step (#2124)"
syntax_cmd="$(grep -E '^[[:space:]]*add_cmd_once "shell syntax"' "$LOCAL_GATE")"
printf '%s\n' "$syntax_cmd" | grep -Fq 'bash -n "$f" ||' \
  || fail "shell syntax loop must fail closed on bash -n (R2)"
for oort_sh in \
  scripts/oort \
  scripts/lib/oort_common.sh \
  scripts/lib/oort_day2.sh \
  scripts/lib/oort_doctor.sh \
  scripts/check_release_manifest.sh \
  scripts/tests/test_pgbackrest_pitr_contract.sh
do
  grep -Fq "$oort_sh" "$LOCAL_GATE" || fail "$oort_sh missing from local_gate allowlist"
done
echo "[local-gate-hardening-test] PASS docs-arm/heredoc locks + PITR live run wiring (#1984 #2124 #2157 #2456)"
