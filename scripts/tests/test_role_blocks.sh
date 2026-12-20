#!/usr/bin/env bash
# Regression tests for scripts/check_role_blocks.py (#7575).
# Part 1: tiny fixture repo — baseline green, then one targeted mutation per red proof
#         (every red must carry its own error code).
# Part 2: real repository — baseline green + --explain-diffs list + sabotages on copies
#         of the real bootstrap role SQL files.
set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)"
CHECKER="$ROOT/scripts/check_role_blocks.py"
T="$(mktemp -d "${TMPDIR:-/tmp}/role-blocks.XXXXXX")"
trap 'rm -rf "$T"' EXIT
export PYTHONPYCACHEPREFIX="$T/pycache"

fail=0
passed=0

pass() {
  passed=$((passed + 1))
  printf '[test-role-blocks] ok: %s\n' "$*"
}

fail_case() {
  fail=$((fail + 1))
  printf '[test-role-blocks] FAIL: %s\n' "$*" >&2
}

bash -n "$0"
python3 -m py_compile "$CHECKER"
pass "script syntax (bash -n, py_compile)"

fresh_fixture() {
  rm -rf "$T/f"
  local f="$T/f"
  mkdir -p "$f/infra/rust/sql" "$f/server/Migrations"

  local blocks
  blocks="$(cat <<'SQL'
-- BEGIN mem-lockdown (#101)
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_keep_me(uuid)',
    'mem_extra_later(uuid)'
  ] LOOP
    PERFORM f;
  END LOOP;
END $$;
-- END mem-lockdown

-- BEGIN cloud-box-lockdown (fixture)
SELECT 1;
-- END cloud-box-lockdown

-- BEGIN catalog-readonly-lockdown (fixture)
SELECT 2;
-- END catalog-readonly-lockdown

-- BEGIN helper-read (fixture)
SELECT 3;
-- END helper-read

-- BEGIN alpha-lockdown (#200)
REVOKE ALL ON TABLE public.alpha FROM PUBLIC;
GRANT SELECT ON TABLE public.alpha TO momo_app;
-- END alpha-lockdown

-- Shared unmarked function grant (must match across dev and runtime).
DO $$
BEGIN
  PERFORM 1;
END $$;

-- BEGIN beta-lockdown (#201)
REVOKE ALL ON TABLE public.beta FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE public.beta TO momo_app;
-- END beta-lockdown

COMMIT;
SQL
)"

  cat > "$f/infra/rust/sql/bootstrap_roles.sql" <<SQL
-- dev header (fixed password)
BEGIN;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO momo_app, momo_notifier;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO momo_app, momo_notifier;

$blocks
SQL

  cat > "$f/infra/rust/sql/bootstrap_runtime_roles.sql" <<SQL
-- runtime header (\\getenv password, notifier excluded from ALL TABLES)
\\getenv app_password MOMO_APP_POSTGRES_PASSWORD
BEGIN;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO momo_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO momo_app;

$blocks
SQL

  cat > "$f/server/Migrations/101_mem_lockdown_hardening.sql" <<'SQL'
-- BEGIN mem-lockdown (#101)
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_keep_me(uuid)'
  ] LOOP
    PERFORM f;
  END LOOP;
END $$;
-- END mem-lockdown
SQL

  cat > "$f/server/Migrations/150_alpha_v1.sql" <<'SQL'
-- BEGIN alpha-lockdown (#150)
REVOKE ALL ON TABLE public.alpha FROM PUBLIC;
-- END alpha-lockdown
SQL

  cat > "$f/server/Migrations/200_alpha_v2.sql" <<'SQL'
-- BEGIN alpha-lockdown (#200)
REVOKE ALL ON TABLE public.alpha FROM PUBLIC;
GRANT SELECT ON TABLE public.alpha TO momo_app;
-- END alpha-lockdown
SQL

  cat > "$f/server/Migrations/201_beta.sql" <<'SQL'
-- BEGIN beta-lockdown (#201)
REVOKE ALL ON TABLE public.beta FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE public.beta TO momo_app;
-- END beta-lockdown
SQL
}

expect_red() {
  local name="$1"
  local code="$2"
  shift 2
  local out
  if out="$(python3 "$CHECKER" "$@" 2>&1)"; then
    fail_case "$name: expected failure [$code], got exit 0: $out"
    return
  fi
  if printf '%s\n' "$out" | grep -Fq "[$code]"; then
    pass "$name -> [$code]"
  else
    fail_case "$name: expected [$code], got: $out"
  fi
}

# ---------------------------------------------------------------------------
# Part 1: Fixture positive + negative controls
# ---------------------------------------------------------------------------
fresh_fixture
if out="$(python3 "$CHECKER" --root "$T/f" --explain-diffs 2>&1)"; then
  if printf '%s\n' "$out" | grep -Fq "6 marked blocks identical in order and content" && \
     printf '%s\n' "$out" | grep -Fq "[before_first]" && \
     printf '%s\n' "$out" | grep -Fq "between:alpha-lockdown..beta-lockdown"; then
    pass "fixture baseline green + documented header diff + shared unmarked gap"
  else
    fail_case "fixture baseline output missing expected summary: $out"
  fi
else
  fail_case "fixture baseline failed: $out"
fi

# 1. Deleted block in runtime
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
s = re.sub(r"-- BEGIN beta-lockdown.*?-- END beta-lockdown\n?", "", s, flags=re.S)
p.write_text(s, encoding="utf-8")
PY
expect_red "delete-in-runtime" "MISSING_IN_RUNTIME" --root "$T/f"

# 2. Deleted block in dev
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
s = re.sub(r"-- BEGIN beta-lockdown.*?-- END beta-lockdown\n?", "", s, flags=re.S)
p.write_text(s, encoding="utf-8")
PY
expect_red "delete-in-dev" "MISSING_IN_DEV" --root "$T/f"

# 3. Duplicate block in dev
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
dup = "\n-- BEGIN alpha-lockdown (#200)\nREVOKE ALL ON TABLE public.alpha FROM PUBLIC;\nGRANT SELECT ON TABLE public.alpha TO momo_app;\n-- END alpha-lockdown\n"
p.write_text(s.replace("COMMIT;", dup + "\nCOMMIT;"), encoding="utf-8")
PY
expect_red "duplicate-in-dev" "DUPLICATE_BLOCK" --root "$T/f"

# 4. Duplicate block in runtime
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
dup = "\n-- BEGIN beta-lockdown (#201)\nREVOKE ALL ON TABLE public.beta FROM PUBLIC;\nGRANT SELECT, INSERT ON TABLE public.beta TO momo_app;\n-- END beta-lockdown\n"
p.write_text(s.replace("COMMIT;", dup + "\nCOMMIT;"), encoding="utf-8")
PY
expect_red "duplicate-in-runtime" "DUPLICATE_BLOCK" --root "$T/f"

# 5. Order inversion between dev and runtime
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
m_a = re.search(r"-- BEGIN alpha-lockdown.*?-- END alpha-lockdown", s, flags=re.S)
m_b = re.search(r"-- BEGIN beta-lockdown.*?-- END beta-lockdown", s, flags=re.S)
assert m_a and m_b
s2 = s[:m_a.start()] + m_b.group(0) + s[m_a.end():m_b.start()] + m_a.group(0) + s[m_b.end():]
p.write_text(s2, encoding="utf-8")
PY
expect_red "order-inversion" "ORDER_MISMATCH" --root "$T/f"

# 6. Marker line drift (header comment differs)
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("-- BEGIN alpha-lockdown (#200)", "-- BEGIN alpha-lockdown (#999)", 1), encoding="utf-8")
PY
expect_red "marker-header-drift" "BODY_MISMATCH" --root "$T/f"

# 7. Body SQL drift
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("GRANT SELECT, INSERT ON TABLE public.beta", "GRANT SELECT, UPDATE ON TABLE public.beta", 1), encoding="utf-8")
PY
expect_red "body-drift" "BODY_MISMATCH" --root "$T/f"

# 8. Invalid BEGIN marker name
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("-- BEGIN beta-lockdown", "-- BEGIN Bad_Name", 1), encoding="utf-8")
PY
expect_red "invalid-begin" "INVALID_BEGIN" --root "$T/f"

# 9. Nested BEGIN marker
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("SELECT 1;\n-- END cloud-box-lockdown", "-- BEGIN nested-x\nSELECT 1;\n-- END cloud-box-lockdown", 1), encoding="utf-8")
PY
expect_red "nested-begin" "NESTED_BEGIN" --root "$T/f"

# 10. Stray END marker
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("COMMIT;", "-- END stray-block\nCOMMIT;", 1), encoding="utf-8")
PY
expect_red "stray-end" "STRAY_END" --root "$T/f"

# 11. Mismatched END marker
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("-- END beta-lockdown", "-- END wrong-name", 1), encoding="utf-8")
PY
expect_red "mismatched-end" "MISMATCHED_END" --root "$T/f"

# 12. Unclosed BEGIN marker
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("-- END beta-lockdown\n", "", 1), encoding="utf-8")
PY
expect_red "unclosed-begin" "UNCLOSED_BEGIN" --root "$T/f"

# 13. Block placed before ON ALL TABLES IN SCHEMA public
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, re, sys
for arg in sys.argv[1:]:
    p = pathlib.Path(arg)
    s = p.read_text(encoding="utf-8")
    m = re.search(r"-- BEGIN beta-lockdown.*?-- END beta-lockdown\n", s, flags=re.S)
    assert m
    s = m.group(0) + "\n" + s[:m.start()] + s[m.end():]
    p.write_text(s, encoding="utf-8")
PY
expect_red "block-before-all-tables" "BLOCK_BEFORE_ANCHOR" --root "$T/f"

# 14. Missing ALTER DEFAULT PRIVILEGES anchor
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
lines = [l for l in p.read_text(encoding="utf-8").splitlines(keepends=True) if "ALTER DEFAULT PRIVILEGES" not in l]
p.write_text("".join(lines), encoding="utf-8")
PY
expect_red "missing-anchor" "ANCHOR_MISSING" --root "$T/f"

# 15. Unexpected drift in unmarked shared gap
fresh_fixture
python3 - "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("PERFORM 1;", "PERFORM 2;", 1), encoding="utf-8")
PY
expect_red "unexpected-outside-diff" "OUTSIDE_DIFF_UNEXPECTED" --root "$T/f"

# 16. Migration body drift
fresh_fixture
python3 - "$T/f/server/Migrations/200_alpha_v2.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("GRANT SELECT", "GRANT INSERT", 1), encoding="utf-8")
PY
expect_red "migration-body-drift" "MIGRATION_BODY_MISMATCH" --root "$T/f"

# 17. Frozen migration 101 function dropped from bootstrap mem-lockdown
fresh_fixture
for f in "$T/f/infra/rust/sql/bootstrap_roles.sql" "$T/f/infra/rust/sql/bootstrap_runtime_roles.sql"; do
  python3 - "$f" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("'mem_keep_me(uuid)',", "'mem_other(uuid)',", 1), encoding="utf-8")
PY
done
expect_red "migration-dropped-fn-101" "MIGRATION_DROPPED_FN" --root "$T/f"

# 18. Block in bootstraps missing from migrations
fresh_fixture
rm "$T/f/server/Migrations/201_beta.sql"
expect_red "missing-in-migrations" "MISSING_IN_MIGRATIONS" --root "$T/f"

# 19. Orphan block in migrations missing from bootstraps
fresh_fixture
cat > "$T/f/server/Migrations/202_orphan.sql" <<'SQL'
-- BEGIN orphan-lockdown (#202)
SELECT 0;
-- END orphan-lockdown
SQL
expect_red "orphan-in-migrations" "ORPHAN_IN_MIGRATIONS" --root "$T/f"

# 20. Stale BOOTSTRAP_ONLY_SQL_BLOCKS entry (now appears in migration)
fresh_fixture
cat > "$T/f/server/Migrations/203_helper.sql" <<'SQL'
-- BEGIN helper-read (fixture)
SELECT 3;
-- END helper-read
SQL
expect_red "stale-bootstrap-only" "STALE_BOOTSTRAP_ONLY" --root "$T/f"

# ---------------------------------------------------------------------------
# Part 2: Real repository + sabotages on copies of real SQL files
# ---------------------------------------------------------------------------
if out="$(python3 "$CHECKER" --root "$ROOT" --explain-diffs 2>&1)"; then
  if printf '%s\n' "$out" | grep -Fq "[check-role-blocks] PASS:" && \
     printf '%s\n' "$out" | grep -Fq "[before_first]" && \
     printf '%s\n' "$out" | grep -Fq "[between:agent-picture-mark-lockdown..helper-read]" && \
     printf '%s\n' "$out" | grep -Fq "between:vault-workspace-server-keys-lockdown..catalog-readonly-lockdown" && \
     printf '%s\n' "$out" | grep -Fq "[bootstrap_only_blocks]" && \
     printf '%s\n' "$out" | grep -Fq "[frozen_migration_101]"; then
    pass "real repository green + full documented difference list"
  else
    fail_case "real repository output missing expected sections: $out"
  fi
else
  fail_case "real repository check failed: $out"
fi

# Real copy sabotage 1: delete live-activity-registration-lockdown from runtime copy
cp "$ROOT/infra/rust/sql/bootstrap_roles.sql" "$T/real_dev.sql"
cp "$ROOT/infra/rust/sql/bootstrap_runtime_roles.sql" "$T/real_rt.sql"
python3 - "$T/real_rt.sql" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
s2, n = re.subn(
    r"-- BEGIN live-activity-registration-lockdown.*?-- END live-activity-registration-lockdown\n?",
    "",
    s,
    flags=re.S,
)
assert n == 1
p.write_text(s2, encoding="utf-8")
PY
expect_red "real-copy-delete-block" "MISSING_IN_RUNTIME" \
  --dev "$T/real_dev.sql" --runtime "$T/real_rt.sql" --migrations-dir "$ROOT/server/Migrations"

# Real copy sabotage 2: swap last two blocks in runtime copy
cp "$ROOT/infra/rust/sql/bootstrap_runtime_roles.sql" "$T/real_rt_swap.sql"
python3 - "$T/real_rt_swap.sql" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
m_a = re.search(r"-- BEGIN live-activity-registration-lockdown.*?-- END live-activity-registration-lockdown", s, flags=re.S)
m_b = re.search(r"-- BEGIN dev-credential-call-lockdown.*?-- END dev-credential-call-lockdown", s, flags=re.S)
assert m_a and m_b and m_a.end() < m_b.start()
s2 = s[:m_a.start()] + m_b.group(0) + s[m_a.end():m_b.start()] + m_a.group(0) + s[m_b.end():]
p.write_text(s2, encoding="utf-8")
PY
expect_red "real-copy-order-inversion" "ORDER_MISMATCH" \
  --dev "$T/real_dev.sql" --runtime "$T/real_rt_swap.sql" --migrations-dir "$ROOT/server/Migrations"

# Real copy sabotage 3: mutate unmarked shared section in runtime copy
cp "$ROOT/infra/rust/sql/bootstrap_runtime_roles.sql" "$T/real_rt_gap.sql"
python3 - "$T/real_rt_gap.sql" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
assert "'mem_reset_workspace(bigint)'" in s
p.write_text(s.replace("'mem_reset_workspace(bigint)'", "'mem_reset_workspace(uuid)'", 1), encoding="utf-8")
PY
expect_red "real-copy-unmarked-shared-drift" "OUTSIDE_DIFF_UNEXPECTED" \
  --dev "$T/real_dev.sql" --runtime "$T/real_rt_gap.sql" --migrations-dir "$ROOT/server/Migrations"

if [ "$fail" -ne 0 ]; then
  printf '[test-role-blocks] FAILED (%d failure(s), %d passed)\n' "$fail" "$passed" >&2
  exit 1
fi
printf '[test-role-blocks] ALL PASS (%d checks)\n' "$passed"
