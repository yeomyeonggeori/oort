#!/usr/bin/env bash
# Local PR gate runner for the GitHub Actions disabled/manual-only period.
# shellcheck disable=SC2016
set -u -o pipefail

PROFILE=""
PROFILE_EXPLICIT=0
AUTO_MODE=0
LIST_ONLY=0
KEEP_STACK=0
OUT_DIR="${LOCAL_GATE_OUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}"

usage() {
  cat <<'EOF'
Usage: scripts/local_gate.sh [--auto] [--list] [--profile docs|docs-full|diagnostics|host-runtime|backup|local-alpha|internal-alpha|runtime-db|runtime-relay|runtime-live|runtime-agent|external-agent-provider|m3-dbc|web|license|secrets|all]

Options:
  --auto              Pick the profile from changed paths (MOMO-316):
                      git diff --name-only <base>...HEAD plus uncommitted changes,
                      mapped conservatively (ambiguous paths widen to `all`, never
                      narrow). An explicit --profile always wins over --auto; the
                      suggested profile and per-path reasons are still recorded in
                      the evidence markdown.
  --list              Print the resolved profile, gate tier, planned steps, and
                      skipped steps (with reasons) without executing any commands.
  --profile PROFILE   Gate profile to run. Default: docs (when --auto is not given).
                      `docs` is the PR tier (always-on core + path-matched checks);
                      `docs-full` is the full tier (all static + docs-lane checks,
                      unconditional, for pre-promotion verification and planned nightly runs).
  --output-dir DIR    Directory for log/evidence files. Default: $TMPDIR/momo-local-gate
  --keep-stack        Keep the main runtime-* Compose stack after the gate exits.
                      By default it is taken down on success, failure, or interruption.
  -h, --help          Show this help.

Environment:
  LOCAL_GATE_OUT_DIR      Override evidence output directory.
                          Required by internal-alpha.
  LOCAL_GATE_ALLOW_DIRTY=1 Allow pre-commit exploratory runs with dirty files.
  LOCAL_GATE_BASE_REF      Defaults to origin/main for committed PR diff checks,
                          `docs` PR-tier path routing, and --auto profile selection
                          (falls back to local main when unset; fails closed to full
                          step set on `docs` if base resolution or diff fails).
  MOMO_GATE_SKEW_REF       Branch-skew upstream. Default: origin/main.
  MOMO_GATE_SKIP_SKEW      Reviewed override reason. The reason is recorded in evidence.
  LOCAL_GATE_FORCE=1       Run a runtime-* profile even when host load(1min) is > 12.
  ENV_FILE                Optional runtime env file consumed by Makefile/runtime scripts.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      PROFILE_EXPLICIT=1
      shift 2
      ;;
    --auto)
      AUTO_MODE=1
      shift
      ;;
    --list)
      LIST_ONLY=1
      shift
      ;;
    --output-dir)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --keep-stack)
      KEEP_STACK=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    docs|docs-full|diagnostics|host-runtime|backup|local-alpha|internal-alpha|runtime-db|runtime-relay|runtime-live|runtime-agent|external-agent-provider|m3-dbc|web|license|secrets|all)
      PROFILE="$1"
      PROFILE_EXPLICIT=1
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$PROFILE_EXPLICIT" -eq 0 ] && [ "$AUTO_MODE" -eq 0 ]; then
  PROFILE="docs"
fi

if [ "$PROFILE_EXPLICIT" -eq 1 ]; then
  case "$PROFILE" in
    docs|docs-full|diagnostics|host-runtime|backup|local-alpha|internal-alpha|runtime-db|runtime-relay|runtime-live|runtime-agent|external-agent-provider|m3-dbc|web|license|secrets|all) ;;
    *)
      echo "unknown profile: $PROFILE" >&2
      usage >&2
      exit 2
      ;;
  esac
fi

if ! REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  echo "scripts/local_gate.sh must run inside a git repository" >&2
  exit 1
fi
cd "$REPO_ROOT" || exit 1

local_gate_load_1m() {
  local load=""

  if [ -r /proc/loadavg ]; then
    load="$(awk '{ print $1; exit }' /proc/loadavg 2>/dev/null)"
  elif command -v sysctl >/dev/null 2>&1; then
    load="$(sysctl -n vm.loadavg 2>/dev/null | awk '{ gsub(/[{}]/, ""); print $1; exit }')"
  fi

  case "$load" in
    ""|*[!0-9.]*) return 1 ;;
  esac
  printf '%s\n' "$load"
}

# =============================================================================
# --auto profile selection (MOMO-316)
#
# 원칙: 보수적 경로 매핑. 모호하면 항상 더 넓은 커버리지(all)로 fail-closed —
# 좁게 줄이는 방향의 추측 금지. --profile 명시가 항상 우선(동시 지정 시
# --profile 승리, 로그/evidence로 알림). 선택된 프로파일과 per-path 이유는
# evidence markdown의 "Auto profile selection" 섹션에 기록된다.
# (bash 3.2 호환: 연관배열 없이 unit 플래그 + case 매핑만 사용)
# =============================================================================
AUTO_SUGGESTED=""
AUTO_BASE_DESC=""
declare -a AUTO_REASONS=()
AUTO_NEED_DB=0
AUTO_NEED_RELAY=0
AUTO_NEED_AGENT=0
AUTO_NEED_LIVE=0
AUTO_NEED_HOSTRT=0
AUTO_NEED_BACKUP=0
AUTO_NEED_DIAG=0
AUTO_NEED_WEB=0
AUTO_NEED_LICENSE=0
AUTO_NEED_SECRETS=0
AUTO_NEED_ALL=0

auto_classify_script() {
  # scripts/** → docs + 해당 스크립트가 속한 runtime 프로파일. 모호하면 all.
  case "$1" in
    scripts/migrate.sh|scripts/verify_owner_bootstrap_rust.sh|scripts/verify_owner_claim.sh|scripts/verify_rls.sh|scripts/verify_sec07_ported_claims.sh|scripts/verify_huddle_lifecycle.sh|scripts/verify_t3_migration_repair.sh|scripts/verify_agent_credentials_rust.sh|scripts/tests/test_agent_credentials_verifier_safety.sh)
      AUTO_NEED_DB=1; AUTO_REASONS+=("$1 -> runtime-db") ;;
    scripts/check_cargo_licenses.sh|scripts/check_npm_licenses.mjs|scripts/tests/test_license_gate.sh|scripts/generate_ghcr_notice_bundle.py|scripts/check_ghcr_notice_bundle.sh|scripts/check_debian_copyrights.sh|scripts/tests/test_ghcr_notice_bundle.sh)
      AUTO_NEED_LICENSE=1; AUTO_REASONS+=("$1 -> license (#1225 policy + #1332 GHCR notice bundle)") ;;
    scripts/check_secrets.sh|scripts/tests/test_secrets_gate.sh)
      AUTO_NEED_SECRETS=1; AUTO_REASONS+=("$1 -> secrets (#1236 gitleaks history scan)") ;;
    scripts/check_docs_commands.py|scripts/tests/test_docs_commands_gate.sh)
      # #1525. Same shape as the two guards below: it lives in
      # add_static_commands and therefore runs in every profile, so this only
      # names the cheapest lane that re-proves it — and the documents it reads
      # (SELF_HOST.md, the runbooks, AGENTS.md) are docs-lane files anyway.
      AUTO_REASONS+=("$1 -> docs (#1525 docs command drift gate)") ;;
    scripts/check_removed_tree_refs.sh|scripts/tests/test_removed_tree_refs_gate.sh)
      # SEC-07 (#4245). Lives in add_static_commands, so it runs in every
      # profile; this only names the cheapest lane that re-proves it.
      AUTO_REASONS+=("$1 -> docs (#4245 removed-tree script lint)") ;;
    scripts/check_design_review_wiring.sh)
      # #1254. The guard is static and already runs in every profile via
      # add_static_commands; the surfaces it names are web + phone, and `web` is
      # the lane that actually renders one of them.
      AUTO_NEED_WEB=1; AUTO_REASONS+=("$1 -> web (#1254 design review loop wiring)") ;;
    scripts/check_compose_env_templates.sh|scripts/tests/test_compose_env_template_gate.sh)
      # #1250 / #6289: runs on `docs` via path routing when these files change.
      AUTO_REASONS+=("$1 -> docs (#1250 compose env template guard)") ;;
    scripts/verify_push_relay.sh|scripts/push_relay_keygen.sh)
      AUTO_NEED_RELAY=1; AUTO_REASONS+=("$1 -> runtime-relay") ;;
    scripts/ensure_runtime_env.sh|scripts/verify_agent_worker_bootstrap.sh|scripts/verify_agent_context_bootstrap.sh|scripts/verify_agent_live_channel_bootstrap.sh|scripts/verify_local_hermes_bridge.sh|scripts/verify_hermes_gateway_real_smoke.sh|scripts/verify_local_hermes_credentialed_smoke.sh|scripts/mock_hermes.py)
      AUTO_NEED_AGENT=1; AUTO_REASONS+=("$1 -> runtime-agent") ;;
    scripts/self_host_env.sh|scripts/tests/test_self_host_env_modes.sh|scripts/tests/test_publish_images_contract.py|scripts/verify_public_edge_centrifugo_contract.sh|scripts/verify_public_edge_centrifugo_boundary.sh|scripts/tests/test_public_edge_centrifugo_boundary.sh)
      AUTO_REASONS+=("$1 -> docs (self-host/public-edge contracts run via docs path routing)") ;;
    scripts/verify_pgbackrest_pitr.sh|scripts/verify_pgbackrest_pitr_e2e.sh|scripts/pgbackrest_pitr_restore.sh|scripts/run_pitr_gated_migrate.sh|scripts/tests/test_pgbackrest_pitr_contract.sh|scripts/tests/test_run_pitr_gated_migrate.sh)
      AUTO_NEED_BACKUP=1; AUTO_REASONS+=("$1 -> backup (encrypted pgBackRest/PITR proof)") ;;
    scripts/check_oort_plugin.py|scripts/tests/test_oort_plugin_gate.sh)
      AUTO_REASONS+=("$1 -> docs (#6696 coding-tool oort plugin bundle gate)") ;;
    scripts/publish_next_build.sh|scripts/tests/test_next_channel_hygiene.sh)
      AUTO_REASONS+=("$1 -> docs") ;;
    scripts/tests/test_railway_template.sh)
      AUTO_REASONS+=("$1 -> docs (#2297 platform template contract runs in the docs profile)") ;;
    scripts/tests/test_aws_recipe.sh)
      AUTO_REASONS+=("$1 -> docs (SH-11c AWS T1 recipe; terraform is an optional tool)") ;;
    scripts/tests/test_cloudflare_recipe.sh)
      AUTO_REASONS+=("$1 -> docs (SH-11d Cloudflare T3 edge recipe)") ;;
    scripts/tests/test_image_day2_tools.sh)
      AUTO_REASONS+=("$1 -> docs (#2346 in-image day-2 tools proof runs in the docs profile)") ;;
    scripts/tests/test_fly_recipe.sh)
      AUTO_REASONS+=("$1 -> docs (SH-11b Fly T1 recipe contract runs in the docs profile)") ;;
    scripts/verify_backup_restore_rehearsal.sh)
      AUTO_NEED_HOSTRT=1; AUTO_REASONS+=("$1 -> host-runtime") ;;
    scripts/openapi_shape_check.py)
      AUTO_NEED_WEB=1; AUTO_REASONS+=("$1 -> web (OpenAPI drift gate runs inside the web profile)") ;;
    scripts/collect_diagnostics.sh)
      AUTO_NEED_DIAG=1; AUTO_REASONS+=("$1 -> diagnostics") ;;
    *)
      # local_gate.sh 자신, goal_*, github/* 등 게이트 인프라 스크립트는
      # 어느 runtime 프로파일에 속하는지 모호 → 좁히지 않고 all로 넓힌다.
      AUTO_NEED_ALL=1; AUTO_REASONS+=("$1 -> all (ambiguous script; widen, do not narrow)") ;;
  esac
}

auto_classify_path() {
  case "$1" in
    deny.toml)
      # #1225 cargo license policy. Its only consumer is the license gate, so
      # this is targeting rather than narrowing: no build/runtime surface reads it.
      AUTO_NEED_LICENSE=1; AUTO_REASONS+=("$1 -> license (cargo-deny policy)") ;;
    NOTICE|legal/THIRD_PARTY_NOTICES.md|legal/generated/*)
      AUTO_NEED_LICENSE=1; AUTO_REASONS+=("$1 -> license (#1332 GHCR notice bundle)") ;;
    .gitleaksignore)
      # #1236 secret-scan triage baseline. Same shape as deny.toml: the secret
      # gate is its only reader. The scan itself runs in every profile (it is in
      # add_static_commands), so this only picks the cheapest lane that proves
      # an edited baseline still behaves.
      AUTO_NEED_SECRETS=1; AUTO_REASONS+=("$1 -> secrets (gitleaks triage baseline)") ;;
    docs/api/openapi.yaml|docs/api/openapi.parts/*)
      # The client contract spec: drift is verified against the live server
      # inside the web profile (clients/web typecheck/build; rust OpenAPI verifier is static).
      AUTO_NEED_WEB=1; AUTO_REASONS+=("$1 -> web (contract spec; runtime drift gate)") ;;
    clients/web/*)
      # ADR-0183: `--profile web` is clients/web (lint/typecheck/test/build).
      AUTO_NEED_WEB=1; AUTO_REASONS+=("$1 -> web (clients/web)") ;;
    clients/desktop/*)
      AUTO_NEED_ALL=1; AUTO_REASONS+=("$1 -> all (Tauri shell; widen, do not narrow)") ;;
    docs/*|legal/*|*.md)
      AUTO_REASONS+=("$1 -> docs") ;;
    clients/*)
      # W-S1: clients/macOS·clients/iOS·clients/Core 는 삭제됐다. 남은
      # clients/* 는 위에서 이미 잡히므로(web / desktop), 여기까지
      # 내려오는 것은 새로 생겼거나 분류가 없는 트리다 — 좁히지 않고 넓힌다.
      AUTO_NEED_ALL=1; AUTO_REASONS+=("$1 -> all (unclassified clients/ tree; widen, do not narrow)") ;;
    server/Migrations/*)
      AUTO_NEED_DB=1; AUTO_REASONS+=("$1 -> runtime-db") ;;
    server/Fixtures/*)
      AUTO_NEED_WEB=1; AUTO_REASONS+=("$1 -> web (plugin-manifest fixtures consumed by clients/web tests)") ;;
    server/*)
      AUTO_NEED_DB=1; AUTO_REASONS+=("$1 -> runtime-db (remaining server/ is Migrations+Fixtures)") ;;
    adapters/oort-plugin/*)
      AUTO_REASONS+=("$1 -> docs (#6696 coding-tool oort plugin bundle)") ;;
    adapters/*)
      AUTO_NEED_AGENT=1; AUTO_REASONS+=("$1 -> runtime-agent (hermes adapter surface)") ;;
    infra/rust/docker-compose.backup.yml|infra/rust/pgbackrest*.conf|infra/rust/pgbackrest*.yml|infra/rust/backup*.env.example|infra/rust/pitr-bindings.env.example|infra/rust/postgres-pgbackrest/*)
      AUTO_NEED_BACKUP=1; AUTO_REASONS+=("$1 -> backup (#1330 PostgreSQL/pgBackRest/PITR surface)") ;;
    infra/fly/*)
      AUTO_REASONS+=("$1 -> docs (SH-11b Fly T1 recipe; contract is test_fly_recipe.sh)") ;;
    infra/aws*)
      AUTO_REASONS+=("$1 -> docs (SH-11c AWS T1 recipe; terraform is an optional tool)") ;;
    infra/cloudflare/*)
      AUTO_REASONS+=("$1 -> docs (SH-11d Cloudflare T3 edge recipe; contract is test_cloudflare_recipe.sh)") ;;
    infra/livekit-udp/*)
      AUTO_REASONS+=("$1 -> docs (#2799 huddle media server installer; contract is infra/livekit-udp/tests/test_install.sh)") ;;
    infra/*)
      # 로컬 런타임 정본(compose/centrifugo.json/e2e roles). docs 경로별 검사를
      # 넘어 런타임 스택까지 다루므로(리뷰 blocker: silent coverage loss) all로 확대.
      AUTO_NEED_ALL=1; AUTO_REASONS+=("$1 -> all (local runtime compose surface; widen, do not narrow)") ;;
    server-rust/Dockerfile|server-rust/apt/*)
      # #2347: in-image day-2 proof is docs-profile only. Docker is required
      # there (no optional-tool skip — a skip would hide a python3/pg_dump
      # float). `all` only bash -n's the test; --auto on this path must
      # actually run the image build, so classify as docs rather than the
      # unmapped → all widening.
      AUTO_REASONS+=("$1 -> docs (#2346/#2347 in-image day-2 tools; docker required in docs, not optional-skip; not wired into all)") ;;
    scripts/*)
      auto_classify_script "$1" ;;
    *)
      # Makefile, .github, .conductor 등 미매핑 경로 → 넓게(all).
      AUTO_NEED_ALL=1; AUTO_REASONS+=("$1 -> all (unmapped path; widen, do not narrow)") ;;
  esac
}

auto_select_profile() {
  local base="${LOCAL_GATE_BASE_REF:-origin/main}"
  if git rev-parse --verify "$base" >/dev/null 2>&1; then
    AUTO_BASE_DESC="$base (three-dot merge-base diff)"
  elif git rev-parse --verify main >/dev/null 2>&1; then
    base="main"
    AUTO_BASE_DESC="main (origin/main unavailable; three-dot merge-base diff)"
  else
    base=""
    AUTO_BASE_DESC="none (no origin/main or main; uncommitted changes only)"
  fi

  local committed=""
  if [ -n "$base" ]; then
    if ! committed="$(git diff --name-only "$base"...HEAD 2>/dev/null)"; then
      # merge-base 부재(unrelated history 등)로 diff 실패 — committed 변경을
      # 놓친 채 dirty-only로 좁히면 fail-open(리뷰 high). all로 확대한다.
      AUTO_NEED_ALL=1
      AUTO_REASONS+=("diff vs $base failed (no merge-base?); widen to all")
    fi
  else
    # 베이스를 못 잡으면(shallow clone 등) committed 변경 전체를 볼 수 없다 —
    # dirty-only 판정으로 좁히지 않고 all로 확대한다(리뷰 high).
    AUTO_NEED_ALL=1
    AUTO_REASONS+=("no diff base available; widen to all (do not narrow to dirty-only)")
  fi
  # LOCAL_GATE_ALLOW_DIRTY=1 pre-commit 탐색 실행도 커버하도록
  # staged/unstaged/untracked 변경 경로를 합산한다(rename은 새 경로 기준).
  local dirty
  dirty="$(git status --porcelain 2>/dev/null | sed -e 's/^...//' -e 's/^.* -> //' -e 's/^"//' -e 's/"$//')"
  local files
  files="$(printf '%s\n%s\n' "$committed" "$dirty" | sed '/^$/d' | LANG=C sort -u)"

  if [ -z "$files" ]; then
    if [ "$AUTO_NEED_ALL" -eq 1 ]; then
      AUTO_SUGGESTED="all"
    else
      AUTO_SUGGESTED="docs"
      AUTO_REASONS+=("no changed paths vs ${base:-<none>}; defaulting to docs")
    fi
    return 0
  fi

  # 변경 경로에 glob 문자(*?[)가 있어도 repo root 기준으로 확장되지 않도록
  # 루프 동안 pathname expansion을 끈다(리뷰 high; 공백 경로는 여전히 미지원).
  local f
  set -f
  for f in $files; do
    auto_classify_path "$f"
  done
  set +f

  local units=$((AUTO_NEED_DB + AUTO_NEED_RELAY + AUTO_NEED_AGENT + AUTO_NEED_LIVE + AUTO_NEED_HOSTRT + AUTO_NEED_BACKUP + AUTO_NEED_DIAG + AUTO_NEED_WEB + AUTO_NEED_LICENSE + AUTO_NEED_SECRETS))
  if [ "$AUTO_NEED_ALL" -eq 1 ] || [ "$units" -gt 1 ]; then
    AUTO_SUGGESTED="all"
    if [ "$AUTO_NEED_LIVE" -eq 1 ]; then
      AUTO_REASONS+=("note: profile 'all' does not include runtime-live; run --profile runtime-live separately")
    fi
    if [ "$AUTO_NEED_DIAG" -eq 1 ]; then
      AUTO_REASONS+=("note: profile 'all' does not include the diagnostics smoke; run --profile diagnostics separately")
    fi
    if [ "$AUTO_NEED_WEB" -eq 1 ]; then
      AUTO_REASONS+=("note: profile 'all' does not include the web profile; run --profile web separately")
    fi
  elif [ "$AUTO_NEED_DB" -eq 1 ]; then
    AUTO_SUGGESTED="runtime-db"
  elif [ "$AUTO_NEED_RELAY" -eq 1 ]; then
    AUTO_SUGGESTED="runtime-relay"
  elif [ "$AUTO_NEED_AGENT" -eq 1 ]; then
    AUTO_SUGGESTED="runtime-agent"
  elif [ "$AUTO_NEED_LIVE" -eq 1 ]; then
    AUTO_SUGGESTED="runtime-live"
  elif [ "$AUTO_NEED_HOSTRT" -eq 1 ]; then
    AUTO_SUGGESTED="host-runtime"
  elif [ "$AUTO_NEED_BACKUP" -eq 1 ]; then
    AUTO_SUGGESTED="backup"
  elif [ "$AUTO_NEED_DIAG" -eq 1 ]; then
    AUTO_SUGGESTED="diagnostics"
  elif [ "$AUTO_NEED_WEB" -eq 1 ]; then
    AUTO_SUGGESTED="web"
  elif [ "$AUTO_NEED_LICENSE" -eq 1 ]; then
    AUTO_SUGGESTED="license"
  elif [ "$AUTO_NEED_SECRETS" -eq 1 ]; then
    AUTO_SUGGESTED="secrets"
  else
    AUTO_SUGGESTED="docs"
  fi
}

if [ "$AUTO_MODE" -eq 1 ]; then
  auto_select_profile
  if [ "$LIST_ONLY" -eq 0 ]; then
    if [ "$PROFILE_EXPLICIT" -eq 1 ]; then
      echo "local gate: --profile $PROFILE overrides --auto (auto suggested: $AUTO_SUGGESTED; base: $AUTO_BASE_DESC)"
    else
      PROFILE="$AUTO_SUGGESTED"
      echo "local gate: --auto selected profile: $PROFILE (base: $AUTO_BASE_DESC)"
    fi
    for auto_note in "${AUTO_REASONS[@]:-}"; do
      [ -n "$auto_note" ] && echo "  auto: $auto_note"
    done
  elif [ "$PROFILE_EXPLICIT" -eq 0 ]; then
    PROFILE="$AUTO_SUGGESTED"
  fi
fi

case "$PROFILE" in
  docs|docs-full|diagnostics|host-runtime|backup|local-alpha|internal-alpha|runtime-db|runtime-relay|runtime-live|runtime-agent|external-agent-provider|m3-dbc|web|license|secrets|all) ;;
  *)
    echo "unknown profile: $PROFILE" >&2
    usage >&2
    exit 2
    ;;
esac

# =============================================================================
# docs PR-tier step routing table (#6289)
#
# `--profile docs` runs the PR tier: always-on core invariants + path-matched
# checks for the changed paths in `<base>...HEAD` (plus uncommitted changes).
# `--profile docs-full` runs the full tier unconditionally (every static +
# docs-lane step, equivalent to the pre-#6289 88-step coverage with merged
# syntax steps).
#
# Fail-closed guarantees:
#   1) If base ref resolution, `git diff`, or `git status` fails, path filtering
#      is disabled and `--profile docs` executes the full step set.
#   2) Any step label absent from `docs_pr_step_rule` defaults to `always` so a
#      newly added gate step is never silently skipped.
# (bash 3.2 compatible: no associative arrays)
# =============================================================================
GATE_DOCS_TIER=""
DOCS_PATH_FILTER_MODE="disabled"
DOCS_BASE_DESC=""
DOCS_FAIL_CLOSED_REASON=""
declare -a DOCS_CHANGED_FILES=()
DOCS_STEP_MODE="always"
DOCS_STEP_RULE=""
declare -a DOCS_STEP_PATTERNS=()
DOCS_SKIP_REASON=""

docs_add_changed_file() {
  local candidate="$1"
  local existing=""
  [ -n "$candidate" ] || return 0
  if [ "${#DOCS_CHANGED_FILES[@]}" -gt 0 ]; then
    for existing in "${DOCS_CHANGED_FILES[@]}"; do
      if [ "$existing" = "$candidate" ]; then
        return 0
      fi
    done
  fi
  DOCS_CHANGED_FILES+=("$candidate")
}

docs_collect_changed_paths() {
  local base=""
  local tmp_diff=""
  local tmp_status=""
  local entry=""
  local xy=""
  local path=""
  local old_path=""
  local last_idx=0

  DOCS_CHANGED_FILES=()
  DOCS_FAIL_CLOSED_REASON=""

  if [ -n "${LOCAL_GATE_BASE_REF:-}" ]; then
    if git rev-parse --verify "${LOCAL_GATE_BASE_REF}^{commit}" >/dev/null 2>&1; then
      base="$LOCAL_GATE_BASE_REF"
      DOCS_BASE_DESC="$base"
    else
      DOCS_PATH_FILTER_MODE="fail-closed"
      DOCS_BASE_DESC="$LOCAL_GATE_BASE_REF (unresolved)"
      DOCS_FAIL_CLOSED_REASON="LOCAL_GATE_BASE_REF '$LOCAL_GATE_BASE_REF' could not be resolved"
      return 0
    fi
  elif git rev-parse --verify "origin/main^{commit}" >/dev/null 2>&1; then
    base="origin/main"
    DOCS_BASE_DESC="origin/main"
  elif git rev-parse --verify "main^{commit}" >/dev/null 2>&1; then
    base="main"
    DOCS_BASE_DESC="main (origin/main unavailable)"
  else
    DOCS_PATH_FILTER_MODE="fail-closed"
    DOCS_BASE_DESC="none"
    DOCS_FAIL_CLOSED_REASON="neither origin/main nor main ref could be resolved"
    return 0
  fi

  # When LOCAL_GATE_BASE_REF is unset on a feature branch cut from a canonical
  # track branch (origin/track/engine or origin/track/uxui), prefer that track
  # only when exactly one canonical track has a strictly closer merge-base to
  # HEAD than origin/main/main. Never narrow on canonical branches themselves
  # (main, track/engine, track/uxui) or when both tracks match (ambiguous).
  if [ -z "${LOCAL_GATE_BASE_REF:-}" ]; then
    local cur_branch=""
    cur_branch="$(git branch --show-current 2>/dev/null || true)"
    case "$cur_branch" in
      main|track/engine|track/uxui) ;;
      *)
        local mb_base=""
        if mb_base="$(git merge-base "$base" HEAD 2>/dev/null)" && [ -n "$mb_base" ]; then
          local track_cand="" track_mb="" track_hit="" track_hits=0
          for track_cand in origin/track/engine origin/track/uxui; do
            git rev-parse --verify "${track_cand}^{commit}" >/dev/null 2>&1 || continue
            track_mb="$(git merge-base "$track_cand" HEAD 2>/dev/null || true)"
            [ -n "$track_mb" ] || continue
            if [ "$track_mb" != "$mb_base" ] && git merge-base --is-ancestor "$mb_base" "$track_mb" 2>/dev/null; then
              track_hit="$track_cand"
              track_hits=$((track_hits + 1))
            fi
          done
          if [ "$track_hits" -eq 1 ]; then
            base="$track_hit"
            DOCS_BASE_DESC="$track_hit (auto-detected track base)"
          fi
        fi
        ;;
    esac
  fi

  if ! tmp_diff="$(mktemp "${TMPDIR:-/tmp}/momo-gate-diff.XXXXXX" 2>/dev/null)"; then
    DOCS_PATH_FILTER_MODE="fail-closed"
    DOCS_FAIL_CLOSED_REASON="failed to create temporary file for git diff"
    return 0
  fi
  if ! tmp_status="$(mktemp "${TMPDIR:-/tmp}/momo-gate-status.XXXXXX" 2>/dev/null)"; then
    rm -f -- "$tmp_diff"
    DOCS_PATH_FILTER_MODE="fail-closed"
    DOCS_FAIL_CLOSED_REASON="failed to create temporary file for git status"
    return 0
  fi

  if ! git -c core.quotepath=false diff --no-renames --name-only -z "$base"...HEAD >"$tmp_diff" 2>/dev/null; then
    rm -f -- "$tmp_diff" "$tmp_status"
    DOCS_PATH_FILTER_MODE="fail-closed"
    DOCS_FAIL_CLOSED_REASON="git diff --no-renames --name-only -z $base...HEAD failed"
    return 0
  fi

  if ! git -c core.quotepath=false status --porcelain -z -uall >"$tmp_status" 2>/dev/null; then
    rm -f -- "$tmp_diff" "$tmp_status"
    DOCS_PATH_FILTER_MODE="fail-closed"
    DOCS_FAIL_CLOSED_REASON="git status --porcelain -z -uall failed"
    return 0
  fi

  # Committed changes are NUL-separated raw paths (handles non-ASCII, spaces,
  # quotes, embedded newlines, renames as both old+new via --no-renames, and
  # deletions). git diff emits sorted paths, so adjacent dedup stays O(N).
  while IFS= read -r -d '' path; do
    [ -n "$path" ] || continue
    if [ "${#DOCS_CHANGED_FILES[@]}" -gt 0 ]; then
      last_idx=$((${#DOCS_CHANGED_FILES[@]} - 1))
      if [ "${DOCS_CHANGED_FILES[$last_idx]}" = "$path" ]; then
        continue
      fi
    fi
    DOCS_CHANGED_FILES+=("$path")
  done <"$tmp_diff"

  # Uncommitted changes in porcelain v1 -z: `XY NEW_PATH\0` (and for R/C,
  # followed by `ORIG_PATH\0`). Record both new and original paths.
  while IFS= read -r -d '' entry; do
    [ -n "$entry" ] || continue
    xy="${entry:0:2}"
    path="${entry:3}"
    docs_add_changed_file "$path"
    case "$xy" in
      R?|C?|?R|?C)
        if IFS= read -r -d '' old_path; then
          docs_add_changed_file "$old_path"
        fi
        ;;
    esac
  done <"$tmp_status"

  rm -f -- "$tmp_diff" "$tmp_status"
  DOCS_PATH_FILTER_MODE="active"
}

docs_any_changed_path_matches() {
  local f=""
  local pat=""
  [ "${#DOCS_CHANGED_FILES[@]}" -gt 0 ] || return 1
  [ "${#DOCS_STEP_PATTERNS[@]}" -gt 0 ] || return 1
  for f in "${DOCS_CHANGED_FILES[@]}"; do
    for pat in "${DOCS_STEP_PATTERNS[@]}"; do
      # shellcheck disable=SC2254 # pattern matching on glob string is intentional
      case "$f" in
        $pat) return 0 ;;
      esac
    done
  done
  return 1
}

docs_pr_step_rule() {
  local label="$1"
  DOCS_STEP_MODE="always"
  DOCS_STEP_RULE="always-on core"
  DOCS_STEP_PATTERNS=()

  case "$label" in
    # ---- Always-on core (PR tier required on every PR, including docs-only) ----
    # Includes fast repo-wide scanners: PG >=18.6 floor (~0.8s git grep over all
    # live files) and docs command drift (~2.2s cross-tree command/path resolution).
    "canonical local track wiring preflight"|\
    "branch skew preflight"|\
    "worktree clean"|\
    "secret scan over all refs (gitleaks + .gitleaksignore baseline)"|\
    "diff whitespace"|\
    "unsafe_code policy gate (every member forbids or is allowlisted with a reason)"|\
    "security claims lint (every claim has a proof that resolves and runs where it says)"|\
    "docs command drift contract"|\
    "PostgreSQL >=18.6 pin consistency (SEC-06 #4244; registry/runtime modes run in the PR gate)")
      DOCS_STEP_MODE="always"
      DOCS_STEP_RULE="always-on core"
      ;;

    # ---- Path-matched checks & gate/policy self-regressions ----
    "secret gate regression (red proofs: committed credential, absent scanner, baseline aim)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_secrets.sh | scripts/tests/test_secrets_gate.sh | .gitleaksignore"
      DOCS_STEP_PATTERNS=(
        "scripts/check_secrets.sh"
        "scripts/tests/test_secrets_gate.sh"
        ".gitleaksignore"
      )
      ;;
    "migration number uniqueness")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="server/Migrations/* | scripts/check_migration_numbers.sh | scripts/migration_number.sh"
      DOCS_STEP_PATTERNS=(
        "server/Migrations/*"
        "scripts/check_migration_numbers.sh"
        "scripts/migration_number.sh"
      )
      ;;
    "bootstrap role SQL assembly (#7606)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/rust/sql/roles/* | infra/rust/sql/bootstrap_roles.sql | infra/rust/sql/bootstrap_runtime_roles.sql | server/Migrations/* | scripts/assemble_roles.py | scripts/check_role_blocks.py | scripts/tests/test_assemble_roles.py | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "infra/rust/sql/roles/*"
        "infra/rust/sql/bootstrap_roles.sql"
        "infra/rust/sql/bootstrap_runtime_roles.sql"
        "server/Migrations/*"
        "scripts/assemble_roles.py"
        "scripts/check_role_blocks.py"
        "scripts/tests/test_assemble_roles.py"
        "scripts/local_gate.sh"
      )
      ;;
    "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="server-rust/* | clients/desktop/src-tauri/* | rustfmt.toml | .rustfmt.toml | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "server-rust/*"
        "clients/desktop/src-tauri/*"
        "rustfmt.toml"
        ".rustfmt.toml"
        "scripts/local_gate.sh"
      )
      ;;
    "workflow yaml parse"|"workflow lint")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE=".github/workflows/* | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        ".github/workflows/*"
        "scripts/local_gate.sh"
      )
      ;;
    "compose env template completeness")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/* | scripts/check_compose_env_templates.sh | clients/mobile/scripts/lane-phone.sh | scripts/tests/test_railway_template.sh | scripts/tests/test_fly_recipe.sh | scripts/tests/test_aws_recipe.sh | scripts/tests/test_cloudflare_recipe.sh"
      DOCS_STEP_PATTERNS=(
        "infra/*"
        "scripts/check_compose_env_templates.sh"
        "clients/mobile/scripts/lane-phone.sh"
        "scripts/tests/test_railway_template.sh"
        "scripts/tests/test_fly_recipe.sh"
        "scripts/tests/test_aws_recipe.sh"
        "scripts/tests/test_cloudflare_recipe.sh"
      )
      ;;
    "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_compose_env_templates.sh | scripts/tests/test_compose_env_template_gate.sh | infra/* | clients/mobile/scripts/lane-phone.sh | scripts/tests/test_railway_template.sh | scripts/tests/test_fly_recipe.sh | scripts/tests/test_aws_recipe.sh | scripts/tests/test_cloudflare_recipe.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/check_compose_env_templates.sh"
        "scripts/tests/test_compose_env_template_gate.sh"
        "infra/*"
        "clients/mobile/scripts/lane-phone.sh"
        "scripts/tests/test_railway_template.sh"
        "scripts/tests/test_fly_recipe.sh"
        "scripts/tests/test_aws_recipe.sh"
        "scripts/tests/test_cloudflare_recipe.sh"
      )
      ;;
    "json syntax")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="*.json | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "*.json"
        "scripts/local_gate.sh"
      )
      ;;
    "openapi contract spec parse"|"OpenAPI assembly (#7640)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="docs/api/openapi.yaml | docs/api/openapi.parts/* | scripts/openapi_parts.py | scripts/openapi_shape_check.py | scripts/tests/test_openapi_parts.py | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "docs/api/openapi.yaml"
        "docs/api/openapi.parts/*"
        "scripts/openapi_parts.py"
        "scripts/openapi_shape_check.py"
        "scripts/tests/test_openapi_parts.py"
        "scripts/local_gate.sh"
      )
      ;;
    "Centrifugo exact credential metadata contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/centrifugo.json | scripts/local_alpha_runner.sh | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "infra/centrifugo.json"
        "scripts/local_alpha_runner.sh"
        "scripts/local_gate.sh"
      )
      ;;
    "removed-tree script lint (SEC-07 #4245): no script may launch the deleted Swift server")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/*"
      DOCS_STEP_PATTERNS=(
        "scripts/*"
      )
      ;;
    "removed-tree script lint regression (red proofs)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_removed_tree_refs.sh | scripts/tests/test_removed_tree_refs_gate.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/check_removed_tree_refs.sh"
        "scripts/tests/test_removed_tree_refs_gate.sh"
      )
      ;;
    "design review loop wiring contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE=".claude/* | clients/* | docs/design-system/* | scripts/check_design_review_wiring.sh | scripts/design_preflight_web.sh"
      DOCS_STEP_PATTERNS=(
        ".claude/*"
        "clients/*"
        "docs/design-system/*"
        "scripts/check_design_review_wiring.sh"
        "scripts/design_preflight_web.sh"
      )
      ;;
    "unsafe_code policy gate regression (red proofs)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_unsafe_policy.py | scripts/tests/test_unsafe_policy_gate.sh | server-rust/Cargo.toml | server-rust/crates/*/Cargo.toml | server-rust/bins/*/Cargo.toml | server-rust/unsafe-allowlist.tsv | clients/desktop/src-tauri/Cargo.toml"
      DOCS_STEP_PATTERNS=(
        "scripts/check_unsafe_policy.py"
        "scripts/tests/test_unsafe_policy_gate.sh"
        "server-rust/Cargo.toml"
        "server-rust/crates/*/Cargo.toml"
        "server-rust/bins/*/Cargo.toml"
        "server-rust/unsafe-allowlist.tsv"
        "clients/desktop/src-tauri/Cargo.toml"
      )
      ;;
    "security claims lint regression (red proofs)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_security_claims.py | scripts/tests/test_security_claims.sh | docs/security/* | SECURITY.md | infra/security-pack/selection.txt | server-rust/crates/momo-db/tests/tenant_catalog_pg.rs | .github/workflows/pr-ci.yml | .github/workflows/security-nightly.yml | scripts/local_gate.sh | scripts/check_advisories.py | scripts/check_cargo_licenses.sh | scripts/check_unsafe_policy.py"
      DOCS_STEP_PATTERNS=(
        "scripts/check_security_claims.py"
        "scripts/tests/test_security_claims.sh"
        "docs/security/*"
        "SECURITY.md"
        "infra/security-pack/selection.txt"
        "server-rust/crates/momo-db/tests/tenant_catalog_pg.rs"
        ".github/workflows/pr-ci.yml"
        ".github/workflows/security-nightly.yml"
        "scripts/local_gate.sh"
        "scripts/check_advisories.py"
        "scripts/check_cargo_licenses.sh"
        "scripts/check_unsafe_policy.py"
      )
      ;;
    "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_docs_commands.py | scripts/tests/test_docs_commands_gate.sh | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/check_docs_commands.py"
        "scripts/tests/test_docs_commands_gate.sh"
        "scripts/local_gate.sh"
      )
      ;;
    "next channel hygiene (org URL 0 + channel-build flag)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/publish_next_build.sh | scripts/tests/test_next_channel_hygiene.sh | clients/desktop/src-tauri/* | docs/NEXT_CHANNEL.md | docs/RELEASING.md | .github/workflows/release-desktop.yml"
      DOCS_STEP_PATTERNS=(
        "scripts/publish_next_build.sh"
        "scripts/tests/test_next_channel_hygiene.sh"
        "clients/desktop/src-tauri/*"
        "docs/NEXT_CHANNEL.md"
        "docs/RELEASING.md"
        ".github/workflows/release-desktop.yml"
      )
      ;;
    "self-host quickstart drift contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="docs/SELF_HOST.md | scripts/self_host_env.sh | infra/rust/* | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "docs/SELF_HOST.md"
        "scripts/self_host_env.sh"
        "infra/rust/*"
        "scripts/local_gate.sh"
      )
      ;;
    "public-edge Centrifugo internal-only contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/rust/Caddyfile* | infra/rust/docker-compose.rust.yml | docs/SELF_HOST.md | scripts/verify_public_edge_centrifugo_contract.sh | scripts/verify_public_edge_centrifugo_boundary.sh"
      DOCS_STEP_PATTERNS=(
        "infra/rust/Caddyfile*"
        "infra/rust/docker-compose.rust.yml"
        "docs/SELF_HOST.md"
        "scripts/verify_public_edge_centrifugo_contract.sh"
        "scripts/verify_public_edge_centrifugo_boundary.sh"
      )
      ;;
    "public-edge Centrifugo boundary regression (403/order/hash/redaction RED proofs)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_public_edge_centrifugo_contract.sh | scripts/verify_public_edge_centrifugo_boundary.sh | scripts/tests/test_public_edge_centrifugo_boundary.sh | infra/rust/Caddyfile | infra/rust/docker-compose.rust.yml | docs/SELF_HOST.md"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_public_edge_centrifugo_contract.sh"
        "scripts/verify_public_edge_centrifugo_boundary.sh"
        "scripts/tests/test_public_edge_centrifugo_boundary.sh"
        "infra/rust/Caddyfile"
        "infra/rust/docker-compose.rust.yml"
        "docs/SELF_HOST.md"
      )
      ;;
    "Rust image publication contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE=".github/workflows/publish-images.yml | infra/prod/* | infra/rust/* | server-rust/Dockerfile | server-rust/Dockerfile.dockerignore | server-rust/docker-entrypoint.sh | server-rust/apt/* | .dockerignore | scripts/self_host_env.sh | scripts/generate_ghcr_notice_bundle.py | scripts/tests/test_publish_images_contract.py | docs/SELF_HOST.md | docs/RELEASING.md | legal/* | LICENSE | NOTICE | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        ".github/workflows/publish-images.yml"
        "infra/prod/*"
        "infra/rust/*"
        "server-rust/Dockerfile"
        "server-rust/Dockerfile.dockerignore"
        "server-rust/docker-entrypoint.sh"
        "server-rust/apt/*"
        ".dockerignore"
        "scripts/self_host_env.sh"
        "scripts/generate_ghcr_notice_bundle.py"
        "scripts/tests/test_publish_images_contract.py"
        "docs/SELF_HOST.md"
        "docs/RELEASING.md"
        "legal/*"
        "LICENSE"
        "NOTICE"
        "scripts/local_gate.sh"
      )
      ;;
    "self-host local-build/published-digest mode contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/self_host_env.sh | scripts/tests/test_self_host_env_modes.sh | scripts/tests/test_self_host_stack_collision_docker.sh | infra/rust/* | infra/.env.example | infra/railway/railway.json | server-rust/bins/momo-server/src/host_platform.rs | releases/latest.json | docs/SELF_HOST.md | docs/SELF_HOST.ko.md | scripts/lib/oort_doctor.sh | server-rust/bins/momo-server/src/config.rs"
      DOCS_STEP_PATTERNS=(
        "scripts/self_host_env.sh"
        "scripts/tests/test_self_host_env_modes.sh"
        "scripts/tests/test_self_host_stack_collision_docker.sh"
        "infra/rust/*"
        "infra/.env.example"
        "infra/railway/railway.json"
        "server-rust/bins/momo-server/src/host_platform.rs"
        "releases/latest.json"
        "docs/SELF_HOST.md"
        "docs/SELF_HOST.ko.md"
        "scripts/lib/oort_doctor.sh"
        "server-rust/bins/momo-server/src/config.rs"
      )
      ;;
    "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="server-rust/Dockerfile | server-rust/Dockerfile.dockerignore | server-rust/docker-entrypoint.sh | infra/rust/docker-compose.rust*.yml | infra/rust/local.override.yml | scripts/self_host_env.sh | scripts/tests/test_self_host_build_sha.sh"
      DOCS_STEP_PATTERNS=(
        "server-rust/Dockerfile"
        "server-rust/Dockerfile.dockerignore"
        "server-rust/docker-entrypoint.sh"
        "infra/rust/docker-compose.rust*.yml"
        "infra/rust/local.override.yml"
        "scripts/self_host_env.sh"
        "scripts/tests/test_self_host_build_sha.sh"
      )
      ;;
    "livekit node_ip knob contract (#1856)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/livekit.yaml | infra/rust/docker-compose.rust.yml | infra/rust/rust-smoke.env.example | scripts/tests/test_livekit_node_ip.sh"
      DOCS_STEP_PATTERNS=(
        "infra/livekit.yaml"
        "infra/rust/docker-compose.rust.yml"
        "infra/rust/rust-smoke.env.example"
        "scripts/tests/test_livekit_node_ip.sh"
      )
      ;;
    "self-host pg_dump operator contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/lib/pg_dump_custom.sh | scripts/self_host_pg_*.sh | scripts/verify_self_host_pg_dump_restore.sh | scripts/verify_backup_restore_rehearsal.sh | scripts/tests/test_self_host_pg_dump.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/lib/pg_dump_custom.sh"
        "scripts/self_host_pg_*.sh"
        "scripts/verify_self_host_pg_dump_restore.sh"
        "scripts/verify_backup_restore_rehearsal.sh"
        "scripts/tests/test_self_host_pg_dump.sh"
      )
      ;;
    "shell syntax")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/* | .conductor/* | adapters/prime/* | *.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/*"
        ".conductor/*"
        "adapters/prime/*"
        "*.sh"
      )
      ;;
    "oort dispatcher/day-2 bash -n + shellcheck (#2124)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/oort | scripts/lib/oort_*.sh | scripts/lib/pg_dump_custom.sh | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/oort"
        "scripts/lib/oort_*.sh"
        "scripts/lib/pg_dump_custom.sh"
        "scripts/local_gate.sh"
      )
      ;;
    "python syntax")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/* | adapters/* | *.py"
      DOCS_STEP_PATTERNS=(
        "scripts/*"
        "adapters/*"
        "*.py"
      )
      ;;
    "python contract tests (openapi shape + agent seed policy)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/openapi_shape_check.py | scripts/tests/test_openapi_shape_oneof.py | scripts/tests/test_agent_seed_policy_contract.py | scripts/migrate.sh | scripts/local_gate.sh | scripts/local_alpha_runner.sh | scripts/cleanup_dogfood_seed_agents.sh | server/Migrations/* | infra/rust/docker-compose.rust.yml | docs/api/openapi.yaml | docs/api/openapi.parts/* | scripts/openapi_parts.py | scripts/tests/test_openapi_parts.py"
      DOCS_STEP_PATTERNS=(
        "docs/api/openapi.parts/*"
        "scripts/openapi_parts.py"
        "scripts/tests/test_openapi_parts.py"
        "scripts/openapi_shape_check.py"
        "scripts/tests/test_openapi_shape_oneof.py"
        "scripts/tests/test_agent_seed_policy_contract.py"
        "scripts/migrate.sh"
        "scripts/local_gate.sh"
        "scripts/local_alpha_runner.sh"
        "scripts/cleanup_dogfood_seed_agents.sh"
        "server/Migrations/*"
        "infra/rust/docker-compose.rust.yml"
        "docs/api/openapi.yaml"
      )
      ;;
    "hermes adapter contracts")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="adapters/hermes/* | scripts/mock_hermes.py | docs/research/11-agent-runtime/fixtures/hermes-adapter-contract-v0/*"
      DOCS_STEP_PATTERNS=(
        "adapters/hermes/*"
        "scripts/mock_hermes.py"
        "docs/research/11-agent-runtime/fixtures/hermes-adapter-contract-v0/*"
      )
      ;;
    "prime adapter contracts")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="adapters/prime/* | docs/api/harness-refine-client-msg-id.golden.json"
      DOCS_STEP_PATTERNS=(
        "adapters/prime/*"
        "docs/api/harness-refine-client-msg-id.golden.json"
      )
      ;;
    "oort coding-tool plugin bundle contract (#6696)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="adapters/oort-plugin/* | server-rust/crates/momo-mcp/src/human.rs | server-rust/bins/oort-cli/src/work_guide.md | scripts/check_oort_plugin.py"
      DOCS_STEP_PATTERNS=(
        "adapters/oort-plugin/*"
        "server-rust/crates/momo-mcp/src/human.rs"
        "server-rust/bins/oort-cli/src/work_guide.md"
        "scripts/check_oort_plugin.py"
      )
      ;;
    "oort coding-tool plugin bundle gate regression (red proofs)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="adapters/oort-plugin/* | server-rust/crates/momo-mcp/src/human.rs | server-rust/bins/oort-cli/src/work_guide.md | scripts/check_oort_plugin.py | scripts/tests/test_oort_plugin_gate.sh"
      DOCS_STEP_PATTERNS=(
        "adapters/oort-plugin/*"
        "server-rust/crates/momo-mcp/src/human.rs"
        "server-rust/bins/oort-cli/src/work_guide.md"
        "scripts/check_oort_plugin.py"
        "scripts/tests/test_oort_plugin_gate.sh"
      )
      ;;
    "Hosted Agent Port cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_agent_port.sh | scripts/lib/isolated_pg_runner.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_agent_port.sh"
        "scripts/lib/isolated_pg_runner.sh"
      )
      ;;
    "Hosted agent inbox cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_hosted_agent_inbox.sh | scripts/lib/isolated_pg_runner.sh | scripts/tests/fake_hosted_inbox_docker.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_hosted_agent_inbox.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "scripts/tests/fake_hosted_inbox_docker.sh"
      )
      ;;
    "Agent Port tools cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_agent_port_tools.sh | scripts/lib/isolated_pg_runner.sh | scripts/tests/fake_agent_port_tools_docker.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_agent_port_tools.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "scripts/tests/fake_agent_port_tools_docker.sh"
      )
      ;;
    "Hosted disconnect cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_hosted_disconnect.sh | scripts/lib/isolated_pg_runner.sh | scripts/tests/fake_agent_port_tools_docker.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_hosted_disconnect.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "scripts/tests/fake_agent_port_tools_docker.sh"
      )
      ;;
    "Agent Port OAuth cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_agent_port_oauth.sh | scripts/lib/isolated_pg_runner.sh | scripts/tests/fake_agent_port_tools_docker.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_agent_port_oauth.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "scripts/tests/fake_agent_port_tools_docker.sh"
      )
      ;;
    "Display attach cleanup ownership contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_display_attach.sh | scripts/lib/isolated_pg_runner.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_display_attach.sh"
        "scripts/lib/isolated_pg_runner.sh"
      )
      ;;
    "Display signalling view-only contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/display_signaling_probe.py | clients/web/src/features/work/observerStream.ts | infra/cubesandbox/display-template/*"
      DOCS_STEP_PATTERNS=(
        "scripts/display_signaling_probe.py"
        "clients/web/src/features/work/observerStream.ts"
        "infra/cubesandbox/display-template/*"
      )
      ;;
    "Display signalling red proof")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/display_signaling_probe.py"
      DOCS_STEP_PATTERNS=(
        "scripts/display_signaling_probe.py"
      )
      ;;
    "CubeSandbox bootstrap receiver invariants")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/cubesandbox/* | server-rust/crates/momo-t3/src/provider/cubesandbox.rs"
      DOCS_STEP_PATTERNS=(
        "infra/cubesandbox/*"
        "server-rust/crates/momo-t3/src/provider/cubesandbox.rs"
      )
      ;;
    "CubeSandbox bootstrap receiver red proof")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/cubesandbox/bootstrap-init/*"
      DOCS_STEP_PATTERNS=(
        "infra/cubesandbox/bootstrap-init/*"
      )
      ;;
    "Rust OpenAPI verifier foreign-resource contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_openapi_contract_rust.sh | scripts/openapi_spec_to_json.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_openapi_contract_rust.sh"
        "scripts/openapi_spec_to_json.sh"
      )
      ;;
    "Rust agent credential verifier ownership regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_agent_credentials_rust.sh | scripts/lib/isolated_pg_runner.sh | scripts/tests/test_agent_credentials_verifier_safety.sh | server-rust/bins/momo-server/tests/agent_credential_conformance_pg.rs"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_agent_credentials_rust.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "scripts/tests/test_agent_credentials_verifier_safety.sh"
        "server-rust/bins/momo-server/tests/agent_credential_conformance_pg.rs"
      )
      ;;
    "local gate drift guard isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/local_gate.sh | scripts/runtime_process_guard.sh | scripts/ensure_runtime_env.sh | infra/centrifugo.json | infra/rust/rust-smoke.env.example | infra/rust/docker-compose.rust.yml | scripts/tests/test_local_gate_drift_guard.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/local_gate.sh"
        "scripts/runtime_process_guard.sh"
        "scripts/ensure_runtime_env.sh"
        "infra/centrifugo.json"
        "infra/rust/rust-smoke.env.example"
        "infra/rust/docker-compose.rust.yml"
        "scripts/tests/test_local_gate_drift_guard.sh"
      )
      ;;
    "runtime-db gate bootstrap isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/local_gate.sh | scripts/gate_runtime_db.sh | scripts/ensure_runtime_env.sh | scripts/verify_owner_bootstrap_rust.sh | scripts/verify_t3_migration_repair.sh | scripts/verify_huddle_lifecycle.sh | scripts/lib/isolated_pg_runner.sh | infra/rust/docker-compose.rust.yml | infra/centrifugo.json | scripts/tests/test_runtime_db_gate_bootstrap.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/local_gate.sh"
        "scripts/gate_runtime_db.sh"
        "scripts/ensure_runtime_env.sh"
        "scripts/verify_owner_bootstrap_rust.sh"
        "scripts/verify_t3_migration_repair.sh"
        "scripts/verify_huddle_lifecycle.sh"
        "scripts/lib/isolated_pg_runner.sh"
        "infra/rust/docker-compose.rust.yml"
        "infra/centrifugo.json"
        "scripts/tests/test_runtime_db_gate_bootstrap.sh"
      )
      ;;
    "container removals keep -v (#5606 lint)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/*"
      DOCS_STEP_PATTERNS=(
        "scripts/*"
      )
      ;;
    "leftover check regression (#5606: hung daemon, run scope, -v lint)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/lib/leftover_check.sh | scripts/check_docker_rm_volumes.sh | scripts/local_gate.sh | scripts/tests/test_leftover_check.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/lib/leftover_check.sh"
        "scripts/check_docker_rm_volumes.sh"
        "scripts/local_gate.sh"
        "scripts/tests/test_leftover_check.sh"
      )
      ;;
    "local gate hardening isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/local_gate.sh | scripts/check_branch_skew.sh | scripts/check_track_alignment.sh | scripts/check_migration_numbers.sh | scripts/migrate.sh | scripts/write_sha256_manifest.sh | scripts/install_branch_skew_hook.sh | scripts/hooks/pre-push | scripts/openapi_spec_to_json.sh | docs/api/openapi.yaml | scripts/tests/test_local_gate_hardening.sh | scripts/tests/fixtures/pre-push-branch-skew-v1"
      DOCS_STEP_PATTERNS=(
        "scripts/local_gate.sh"
        "scripts/check_branch_skew.sh"
        "scripts/check_track_alignment.sh"
        "scripts/check_migration_numbers.sh"
        "scripts/migrate.sh"
        "scripts/write_sha256_manifest.sh"
        "scripts/install_branch_skew_hook.sh"
        "scripts/hooks/pre-push"
        "scripts/openapi_spec_to_json.sh"
        "docs/api/openapi.yaml"
        "scripts/tests/test_local_gate_hardening.sh"
        "scripts/tests/fixtures/pre-push-branch-skew-v1"
      )
      ;;
    "local gate ambient-toolchain timeout/fallback regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/local_gate.sh | scripts/tests/test_local_gate_lint_timeout.sh | docs/api/openapi.yaml"
      DOCS_STEP_PATTERNS=(
        "scripts/local_gate.sh"
        "scripts/tests/test_local_gate_lint_timeout.sh"
        "docs/api/openapi.yaml"
      )
      ;;
    "local gate docs path routing regression (#6289)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/* | infra/livekit-udp/tests/* | infra/cubesandbox/bootstrap-init/* | adapters/hermes/tests/* | adapters/prime/tests/*"
      DOCS_STEP_PATTERNS=(
        "scripts/*"
        "infra/livekit-udp/tests/*"
        "infra/cubesandbox/bootstrap-init/*"
        "adapters/hermes/tests/*"
        "adapters/prime/tests/*"
      )
      ;;
    "goal claim base resolution isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/goal_claim.sh | scripts/tests/test_goal_claim_base_resolution.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/goal_claim.sh"
        "scripts/tests/test_goal_claim_base_resolution.sh"
      )
      ;;
    "migration number --base/--contiguous red proofs (#6810 · #6835)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_migration_numbers.sh | scripts/tests/test_check_migration_numbers.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/check_migration_numbers.sh"
        "scripts/tests/test_check_migration_numbers.sh"
      )
      ;;
    "migration number allocator next/check/move regression (#6827)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/migration_number.sh | scripts/check_migration_numbers.sh | scripts/tests/test_migration_number.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/migration_number.sh"
        "scripts/check_migration_numbers.sh"
        "scripts/tests/test_migration_number.sh"
      )
      ;;
    "merge-tree light lanes red/green (#6808)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_merge_tree.sh | scripts/check_track_alignment.sh | scripts/tests/test_verify_merge_tree_lanes.sh | .github/workflows/pr-ci.yml | packages/momo-core/package.json"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_merge_tree.sh"
        "scripts/check_track_alignment.sh"
        "scripts/tests/test_verify_merge_tree_lanes.sh"
        ".github/workflows/pr-ci.yml"
        "packages/momo-core/package.json"
      )
      ;;
    "track alignment isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_track_alignment.sh | scripts/verify_merge_tree.sh | scripts/tests/test_track_alignment_guard.sh | .github/workflows/track-alignment.yml | docs/TRACKS.md"
      DOCS_STEP_PATTERNS=(
        "scripts/check_track_alignment.sh"
        "scripts/verify_merge_tree.sh"
        "scripts/tests/test_track_alignment_guard.sh"
        ".github/workflows/track-alignment.yml"
        "docs/TRACKS.md"
      )
      ;;
    "GitHub track guardrails isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/github_track_guardrails.sh | scripts/verify_policy_integrity.sh | scripts/tests/test_github_track_guardrails.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/github_track_guardrails.sh"
        "scripts/verify_policy_integrity.sh"
        "scripts/tests/test_github_track_guardrails.sh"
      )
      ;;
    "PR CI track/contract wiring regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE=".github/workflows/* | scripts/security_pack.sh | scripts/rust_pr_test_targets.py | scripts/rust_ci_cache.py | scripts/tests/test_rust_ci_cache.py | scripts/mobile_test_lists.mjs | scripts/verify_policy_integrity.sh | scripts/tests/test_pr_ci_guardrails.sh | scripts/tests/pr_ci_rust_external_inputs.py | scripts/tests/test_rotation_bound.py | clients/web/scripts/shard.mjs | scripts/tests/fixtures/advisories/* | scripts/tests/fixtures/policy-integrity/* | docs/REVIEW.md | AGENTS.md | server-rust/* | clients/desktop/src-tauri/* | (+ 10 Rust external-input anchors)"
      DOCS_STEP_PATTERNS=(
        ".github/workflows/*"
        "scripts/security_pack.sh"
        "scripts/rust_pr_test_targets.py"
        "scripts/rust_ci_cache.py"
        "scripts/tests/test_rust_ci_cache.py"
        "scripts/mobile_test_lists.mjs"
        "scripts/verify_policy_integrity.sh"
        "scripts/tests/test_pr_ci_guardrails.sh"
        "scripts/tests/test_rotation_bound.py"
        "scripts/tests/pr_ci_rust_external_inputs.py"
        "clients/web/scripts/shard.mjs"
        "scripts/tests/fixtures/advisories/*"
        "scripts/tests/fixtures/policy-integrity/*"
        "docs/REVIEW.md"
        "AGENTS.md"
        "server-rust/*"
        "clients/desktop/src-tauri/*"
        "server/Migrations/080_hosted_agent_doorbell.sql"
        "server/Fixtures/plugin-manifests/github.json"
        "packages/momo-core/src/lib/http.ts"
        "docs/api/human-control-signing.vectors.json"
        "docs/SELF_HOST_AGENT.md"
        "infra/rust/sql/*"
        "infra/centrifugo.json"
        "server/Fixtures/plugin-wire/*"
        "packages/momo-core/src/features/timeline/*"
        "clients/web/src/features/settings/settingsNav.ts"
      )
      ;;
    "nightly failure issue contract (#6382)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/nightly_failure_issue.sh | scripts/tests/test_nightly_failure_issue.sh | .github/workflows/security-nightly.yml | .github/workflows/perf-nightly.yml | .github/workflows/track-pg-nightly.yml"
      DOCS_STEP_PATTERNS=(
        "scripts/nightly_failure_issue.sh"
        "scripts/tests/test_nightly_failure_issue.sh"
        ".github/workflows/security-nightly.yml"
        ".github/workflows/perf-nightly.yml"
        ".github/workflows/track-pg-nightly.yml"
      )
      ;;
    "security pack contract & red proofs (#4241)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/security_pack.sh | scripts/tests/test_security_pack.sh | scripts/rust_pr_test_targets.py | infra/security-pack/* | .github/workflows/pr-ci.yml | .github/workflows/security-nightly.yml | docs/security/claims.yaml | server-rust/* | server/Migrations/*"
      DOCS_STEP_PATTERNS=(
        "scripts/security_pack.sh"
        "scripts/tests/test_security_pack.sh"
        "scripts/rust_pr_test_targets.py"
        "infra/security-pack/*"
        ".github/workflows/pr-ci.yml"
        ".github/workflows/security-nightly.yml"
        "docs/security/claims.yaml"
        "server-rust/*"
        "server/Migrations/*"
      )
      ;;
    "trusted policy integrity isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_policy_integrity.sh | .github/workflows/policy-integrity.yml | scripts/tests/test_policy_integrity_gate.sh | scripts/tests/fixtures/policy-integrity/*"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_policy_integrity.sh"
        ".github/workflows/policy-integrity.yml"
        "scripts/tests/test_policy_integrity_gate.sh"
        "scripts/tests/fixtures/policy-integrity/*"
      )
      ;;
    "trusted policy base-runner isolated regression")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/verify_policy_integrity.sh | scripts/verify_policy_integrity_from_base.sh | scripts/tests/test_trusted_policy_runner.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/verify_policy_integrity.sh"
        "scripts/verify_policy_integrity_from_base.sh"
        "scripts/tests/test_trusted_policy_runner.sh"
      )
      ;;
    "local alpha Centrifugo agent proxy contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/local_alpha_runner.sh | scripts/local_gate.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/local_alpha_runner.sh"
        "scripts/local_gate.sh"
      )
      ;;

    # ---- docs-lane Docker / platform / release contracts ----
    "self-host day-2 contract (#2124)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/oort | scripts/lib/oort_*.sh | scripts/lib/pg_dump_custom.sh | scripts/self_host_pg_*.sh | scripts/self_host_env.sh | scripts/tests/test_oort_day2.sh | scripts/tests/fixtures/oort-doctor/* | infra/rust/docker-compose.rust.yml | infra/rust/docker-compose.rust.build.yml | infra/rust/local.override.yml | infra/rust/Caddyfile.local | releases/latest.json"
      DOCS_STEP_PATTERNS=(
        "scripts/oort"
        "scripts/lib/oort_*.sh"
        "scripts/lib/pg_dump_custom.sh"
        "scripts/self_host_pg_*.sh"
        "scripts/self_host_env.sh"
        "scripts/tests/test_oort_day2.sh"
        "scripts/tests/fixtures/oort-doctor/*"
        "infra/rust/docker-compose.rust.yml"
        "infra/rust/docker-compose.rust.build.yml"
        "infra/rust/local.override.yml"
        "infra/rust/Caddyfile.local"
        "releases/latest.json"
      )
      ;;
    "self-host image day-2 tools (#2346)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="server-rust/Dockerfile | server-rust/Dockerfile.dockerignore | server-rust/docker-entrypoint.sh | server-rust/apt/* | server-rust/model/* | .dockerignore | scripts/oort | scripts/lib/oort_*.sh | scripts/lib/pg_dump_custom.sh | scripts/self_host_pg_*.sh | scripts/self_host_env.sh | scripts/check_debian_copyrights.sh | scripts/tests/test_image_day2_tools.sh | infra/rust/sql/* | LICENSE | NOTICE | legal/THIRD_PARTY_NOTICES.md | legal/generated/*"
      DOCS_STEP_PATTERNS=(
        "server-rust/Dockerfile"
        "server-rust/Dockerfile.dockerignore"
        "server-rust/docker-entrypoint.sh"
        "server-rust/apt/*"
        "server-rust/model/*"
        ".dockerignore"
        "scripts/oort"
        "scripts/lib/oort_*.sh"
        "scripts/lib/pg_dump_custom.sh"
        "scripts/self_host_pg_*.sh"
        "scripts/self_host_env.sh"
        "scripts/check_debian_copyrights.sh"
        "scripts/tests/test_image_day2_tools.sh"
        "infra/rust/sql/*"
        "LICENSE"
        "NOTICE"
        "legal/THIRD_PARTY_NOTICES.md"
        "legal/generated/*"
      )
      ;;
    "oort doctor contract (#2124)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/oort | scripts/lib/oort_common.sh | scripts/lib/oort_doctor.sh | scripts/lib/pg_dump_custom.sh | scripts/self_host_env.sh | scripts/tests/test_oort_doctor.sh | scripts/tests/fixtures/oort-doctor/* | infra/rust/push-relay.env.example | infra/rust/sql/bootstrap_runtime_roles.sql | infra/rust/docker-compose.rust.yml | infra/rust/docker-compose.rust.build.yml | infra/rust/local.override.yml | infra/rust/Caddyfile.local | releases/latest.json | server/Migrations/*"
      DOCS_STEP_PATTERNS=(
        "scripts/oort"
        "scripts/lib/oort_common.sh"
        "scripts/lib/oort_doctor.sh"
        "scripts/lib/pg_dump_custom.sh"
        "scripts/self_host_env.sh"
        "scripts/tests/test_oort_doctor.sh"
        "scripts/tests/fixtures/oort-doctor/*"
        "infra/rust/push-relay.env.example"
        "infra/rust/sql/bootstrap_runtime_roles.sql"
        "infra/rust/docker-compose.rust.yml"
        "infra/rust/docker-compose.rust.build.yml"
        "infra/rust/local.override.yml"
        "infra/rust/Caddyfile.local"
        "releases/latest.json"
        "server/Migrations/*"
      )
      ;;
    "oort doctor outbox verdict (#2264)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/oort | scripts/lib/oort_common.sh | scripts/lib/oort_doctor.sh | scripts/tests/test_oort_doctor_outbox.sh"
      DOCS_STEP_PATTERNS=(
        "scripts/oort"
        "scripts/lib/oort_common.sh"
        "scripts/lib/oort_doctor.sh"
        "scripts/tests/test_oort_doctor_outbox.sh"
      )
      ;;
    "pgBackRest/PITR fail-closed contract (#2157)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/rust/pgbackrest* | infra/rust/docker-compose.backup.yml | infra/rust/docker-compose.lane-phone.yml | infra/rust/postgres-pgbackrest/* | scripts/verify_pgbackrest_pitr.sh | scripts/pgbackrest_pitr_restore.sh | scripts/verify_openapi_contract_rust.sh | scripts/verify_owner_bootstrap_rust.sh | scripts/tests/test_pgbackrest_pitr_contract.sh | clients/mobile/scripts/lane-phone.sh | server-rust/Dockerfile | server-rust/Cargo.toml | server-rust/Cargo.lock | server-rust/bins/momo-migrate/* | docs/runbooks/pgbackrest-pitr.md"
      DOCS_STEP_PATTERNS=(
        "infra/rust/pgbackrest*"
        "infra/rust/docker-compose.backup.yml"
        "infra/rust/docker-compose.lane-phone.yml"
        "infra/rust/postgres-pgbackrest/*"
        "scripts/verify_pgbackrest_pitr.sh"
        "scripts/pgbackrest_pitr_restore.sh"
        "scripts/verify_openapi_contract_rust.sh"
        "scripts/verify_owner_bootstrap_rust.sh"
        "scripts/tests/test_pgbackrest_pitr_contract.sh"
        "clients/mobile/scripts/lane-phone.sh"
        "server-rust/Dockerfile"
        "server-rust/Cargo.toml"
        "server-rust/Cargo.lock"
        "server-rust/bins/momo-migrate/*"
        "docs/runbooks/pgbackrest-pitr.md"
      )
      ;;
    "public edge contract (#2124)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/*Caddyfile* | infra/rust/caddy.override.yml | infra/rust/docker-compose.rust*.yml | infra/rust/local.override.yml | infra/rust/rust-smoke.env.example | scripts/self_host_env.sh | scripts/verify_public_edge_centrifugo_contract.sh | scripts/tests/test_public_edge.sh | clients/web/gates/gate-csp-deploy.mjs"
      DOCS_STEP_PATTERNS=(
        "infra/*Caddyfile*"
        "infra/rust/caddy.override.yml"
        "infra/rust/docker-compose.rust*.yml"
        "infra/rust/local.override.yml"
        "infra/rust/rust-smoke.env.example"
        "scripts/self_host_env.sh"
        "scripts/verify_public_edge_centrifugo_contract.sh"
        "scripts/tests/test_public_edge.sh"
        "clients/web/gates/gate-csp-deploy.mjs"
      )
      ;;
    "platform template contract — Railway (#2297 · ADR-0184 D5)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/railway/* | infra/hermes/* | infra/centrifugo.json | infra/rust/Caddyfile | infra/rust/Caddyfile.host-network | infra/rust/docker-compose.rust.yml | infra/rust/docker-compose.host-network.yml | infra/rust/t3.override.yml | scripts/self_host_env.sh | scripts/verify_public_edge_centrifugo_contract.sh | scripts/verify_public_edge_centrifugo_boundary.sh | scripts/tests/test_railway_template.sh | scripts/tests/check_railway_catalog.py | scripts/tests/check_railway_release_pins.py | scripts/tests/test_hermes_image_guard_docker.sh | scripts/tests/fixtures/hermes_image_guard_*.py | docs/SELF_HOST.md | docs/adr/0203-cohosted-agent-detection.md | releases/latest.json"
      DOCS_STEP_PATTERNS=(
        "infra/railway/*"
        "infra/hermes/*"
        "infra/centrifugo.json"
        "infra/rust/Caddyfile"
        "infra/rust/Caddyfile.host-network"
        "infra/rust/docker-compose.rust.yml"
        "infra/rust/docker-compose.host-network.yml"
        "infra/rust/t3.override.yml"
        "scripts/self_host_env.sh"
        "scripts/verify_public_edge_centrifugo_contract.sh"
        "scripts/verify_public_edge_centrifugo_boundary.sh"
        "scripts/tests/test_railway_template.sh"
        "scripts/tests/check_railway_catalog.py"
        "scripts/tests/check_railway_release_pins.py"
        "scripts/tests/test_hermes_image_guard_docker.sh"
        "scripts/tests/fixtures/hermes_image_guard_*.py"
        "docs/SELF_HOST.md"
        "docs/adr/0203-cohosted-agent-detection.md"
        "releases/latest.json"
      )
      ;;
    "platform template contract — Fly T1 (SH-11b · ADR-0184 D1/D5)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/fly/* | infra/rust/docker-compose.rust.yml | infra/rust/caddy.override.yml | infra/rust/local.override.yml | infra/rust/overlays.env.example | infra/rust/rust-smoke.env.example | scripts/self_host_env.sh | scripts/oort | scripts/verify_public_edge_centrifugo_contract.sh | scripts/tests/test_fly_recipe.sh"
      DOCS_STEP_PATTERNS=(
        "infra/fly/*"
        "infra/rust/docker-compose.rust.yml"
        "infra/rust/caddy.override.yml"
        "infra/rust/local.override.yml"
        "infra/rust/overlays.env.example"
        "infra/rust/rust-smoke.env.example"
        "scripts/self_host_env.sh"
        "scripts/oort"
        "scripts/verify_public_edge_centrifugo_contract.sh"
        "scripts/tests/test_fly_recipe.sh"
      )
      ;;
    "huddle media server installer contract (#2799 · ADR-0122 D-H10..D-H17)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/livekit-udp/* | infra/rust/docker-compose.rust.yml"
      DOCS_STEP_PATTERNS=(
        "infra/livekit-udp/*"
        "infra/rust/docker-compose.rust.yml"
      )
      ;;
    "platform template contract — AWS Lightsail/EC2 T1 (SH-11c · #2377 · ADR-0184 D1)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/aws/* | scripts/tests/test_aws_recipe.sh"
      DOCS_STEP_PATTERNS=(
        "infra/aws/*"
        "scripts/tests/test_aws_recipe.sh"
      )
      ;;
    "platform template contract — Cloudflare T3 (SH-11d · #2386 · ADR-0184 D1)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="infra/cloudflare/* | infra/rust/Caddyfile.local | scripts/self_host_env.sh | scripts/oort | scripts/tests/test_cloudflare_recipe.sh"
      DOCS_STEP_PATTERNS=(
        "infra/cloudflare/*"
        "infra/rust/Caddyfile.local"
        "scripts/self_host_env.sh"
        "scripts/oort"
        "scripts/tests/test_cloudflare_recipe.sh"
      )
      ;;
    "release manifest drift (#1984)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="releases/* | docs/SELF_HOST*.md | README.md | CHANGELOG.md | scripts/check_release_manifest.sh"
      DOCS_STEP_PATTERNS=(
        "releases/*"
        "docs/SELF_HOST*.md"
        "README.md"
        "CHANGELOG.md"
        "scripts/check_release_manifest.sh"
      )
      ;;
    "release manifest contract")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="scripts/check_release_manifest.sh | scripts/tests/test_release_manifest.sh | releases/latest.json | docs/SELF_HOST*.md | README.md | CHANGELOG.md"
      DOCS_STEP_PATTERNS=(
        "scripts/check_release_manifest.sh"
        "scripts/tests/test_release_manifest.sh"
        "releases/latest.json"
        "docs/SELF_HOST*.md"
        "README.md"
        "CHANGELOG.md"
      )
      ;;

    "ORT own-image digest pin contract (#6012)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="server-rust/Dockerfile | scripts/check_ort_own_image.sh | scripts/tests/test_check_ort_own_image.sh"
      DOCS_STEP_PATTERNS=(
        "server-rust/Dockerfile"
        "scripts/check_ort_own_image.sh"
        "scripts/tests/test_check_ort_own_image.sh"
      )
      ;;
    "worker secret-path deny contract (#7053)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE=".claude/settings.json | docs/planning/worker-adapters.md | scripts/tests/test_worker_secret_deny.sh"
      DOCS_STEP_PATTERNS=(
        ".claude/settings.json"
        "docs/planning/worker-adapters.md"
        "scripts/tests/test_worker_secret_deny.sh"
      )
      ;;
    "self-host agent secret hand-off contract (#7062)")
      DOCS_STEP_MODE="paths"
      DOCS_STEP_RULE="docs/SELF_HOST_AGENT.md | docs/SELF_HOST_AGENT.ko.md | scripts/tests/test_self_host_agent_secret_handoff.sh"
      DOCS_STEP_PATTERNS=(
        "docs/SELF_HOST_AGENT.md"
        "docs/SELF_HOST_AGENT.ko.md"
        "scripts/tests/test_self_host_agent_secret_handoff.sh"
      )
      ;;

    # ---- Full-tier-only unique contract/unit tests (#6339) ----
    # Skipped on `--profile docs` (PR tier); executed unconditionally on `--profile docs-full`.
    "notifier role SQL grants contract (#2448)"|\
    "self-host local-build upgrade contract (#2260)"|\
    "local-provider opt-in contract (#2215)"|\
    "external-agent-provider docs citations (#2231)"|\
    "webhook inbound contract (#1255 / ADR-0115)"|\
    "collect_changes & goal_release summary contract (#5053)"|\
    "desktop provisioning profile guard (#3025)"|\
    "web image context out-of-tree imports (#3123)"|\
    "official plugin tools/list measurement contract (#3944)")
      DOCS_STEP_MODE="full-only"
      DOCS_STEP_RULE="full tier only"
      ;;

    *)
      # Fail closed: unclassified steps always run so new checks are never skipped silently.
      DOCS_STEP_MODE="always"
      DOCS_STEP_RULE="unclassified (fail-closed)"
      ;;
  esac
}

docs_pr_should_run() {
  local label="$1"
  DOCS_SKIP_REASON=""
  if [ "$DOCS_PATH_FILTER_MODE" != "active" ]; then
    return 0
  fi
  docs_pr_step_rule "$label"
  case "$DOCS_STEP_MODE" in
    always)
      return 0
      ;;
    full-only)
      DOCS_SKIP_REASON="full tier only (runs in --profile docs-full)"
      return 1
      ;;
    paths)
      if docs_any_changed_path_matches; then
        return 0
      fi
      DOCS_SKIP_REASON="no matching changed path (${DOCS_STEP_RULE})"
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

if [ "$PROFILE" = "docs" ]; then
  GATE_DOCS_TIER="pr"
  docs_collect_changed_paths
elif [ "$PROFILE" = "docs-full" ]; then
  GATE_DOCS_TIER="full"
  DOCS_PATH_FILTER_MODE="disabled"
fi

RUNTIME_GATE_DB=0
RUNTIME_GATE_DB_UP_LABEL="isolated runtime DB up (gate-owned PG18, loopback port, generated env)"
[ "$PROFILE" = "runtime-db" ] && RUNTIME_GATE_DB=1

declare -a CMD_LABELS=()
declare -a CMD_STRINGS=()
declare -a CMD_STATUS=()
declare -a SKIPPED_LABELS=()
declare -a SKIPPED_REASONS=()
declare -a FINAL_CLEANUP_LABELS=()
declare -a FINAL_CLEANUP_STRINGS=()
declare -a FINAL_CLEANUP_STATUS=()
declare -a RUNTIME_COVERAGE=()
declare -a NOT_COVERED=()
BOOTSTRAP_ADDED=0

record_skipped_once() {
  local label="$1"
  local reason="$2"
  local existing
  if [ "${#SKIPPED_LABELS[@]}" -gt 0 ]; then
    for existing in "${SKIPPED_LABELS[@]}"; do
      if [ "$existing" = "$label" ]; then
        return 0
      fi
    done
  fi
  SKIPPED_LABELS+=("$label")
  SKIPPED_REASONS+=("$reason")
}

add_cmd() {
  local label="$1"
  local command="$2"
  CMD_LABELS+=("$label")
  CMD_STRINGS+=("$command")
  CMD_STATUS+=("not-run")
}

add_cmd_once() {
  local label="$1"
  local command="$2"
  local existing
  if [ "$GATE_DOCS_TIER" = "pr" ]; then
    if ! docs_pr_should_run "$label"; then
      record_skipped_once "$label" "$DOCS_SKIP_REASON"
      return 0
    fi
  fi
  for existing in "${CMD_STRINGS[@]:-}"; do
    if [ "$existing" = "$command" ]; then
      return 0
    fi
  done
  CMD_LABELS+=("$label")
  CMD_STRINGS+=("$command")
  CMD_STATUS+=("not-run")
}

add_final_cleanup_cmd() {
  local label="$1"
  local command="$2"
  FINAL_CLEANUP_LABELS+=("$label")
  FINAL_CLEANUP_STRINGS+=("$command")
  FINAL_CLEANUP_STATUS+=("not-run")
}

add_note_once() {
  local target="$1"
  local note="$2"
  local existing
  if [ "$target" = "coverage" ]; then
    for existing in "${RUNTIME_COVERAGE[@]:-}"; do
      [ "$existing" = "$note" ] && return 0
    done
    RUNTIME_COVERAGE+=("$note")
  else
    for existing in "${NOT_COVERED[@]:-}"; do
      [ "$existing" = "$note" ] && return 0
    done
    NOT_COVERED+=("$note")
  fi
}

add_track_alignment_preflight() {
  # Local wiring is safe to require on repair branches. Global remote drift is
  # the track-alignment workflow's job: requiring it here would deadlock the PR
  # whose candidate repairs a behind/diverged track.
  add_cmd_once "canonical local track wiring preflight" 'scripts/check_track_alignment.sh --local-existing'
}

# --- #1376 ambient-toolchain hardening -------------------------------------
# Two gate steps shell out to third-party toolchains that this repo does not
# version. Both produced a gate that was worse than no gate at all, and they
# stacked: the actionlint spin held the run hostage before anything reached the
# openapi parse, so the second defect stayed invisible for a day.
#
# These fragments are named variables rather than literals inlined at the
# add_cmd_once call so scripts/tests/test_local_gate_lint_timeout.sh can extract
# and execute them in isolation against stub toolchains. Keep them single-line:
# write_evidence renders every command inside an inline backtick span.
#
# 1) actionlint 1.7.12 (go1.26.3, darwin/arm64) spins at 800% CPU indefinitely
#    inside its shellcheck integration layer on three of the five workflows here
#    (policy-integrity, pr-ci, release-desktop). shellcheck itself lints the same
#    run blocks in 0.04s and `actionlint -shellcheck=` clears every file in
#    0.04s, so the defect is the integration layer, not the workflows. macOS has
#    no coreutils `timeout`, so the watchdog is the bg+kill pattern: wait on the
#    child while a detached watchdog (own stdio, so it can never hold the gate
#    tee pipe open and hang the run) drops a marker file and reaps the child plus
#    its shellcheck grandchildren. A timeout degrades to exactly one
#    `-shellcheck=` retry and says so out loud; a genuine actionlint finding is
#    still a hard failure and is never retried into green.
GATE_WORKFLOW_LINT_CMD='if ! command -v actionlint >/dev/null 2>&1; then base="${LOCAL_GATE_BASE_REF:-origin/main}"; changed=""; if git rev-parse --verify "$base" >/dev/null 2>&1; then changed="$(git diff --name-only "$base"...HEAD -- .github/workflows/*.yml)"; else changed="$(git diff --name-only -- .github/workflows/*.yml)"; fi; if [ -n "$changed" ]; then echo "actionlint is not installed and workflow files changed:"; printf "%s\n" "$changed"; exit 1; fi; echo "actionlint not installed; workflow files unchanged; skipped"; exit 0; fi; al_limit="${MOMO_GATE_ACTIONLINT_TIMEOUT:-120}"; al_work="$(mktemp -d "${TMPDIR:-/tmp}/momo-gate-actionlint.XXXXXX")"; gate_actionlint_try() { rm -f "$al_work/timed-out"; actionlint "$@" >"$al_work/out" 2>&1 & al_pid=$!; { al_i=0; while [ "$al_i" -lt "$al_limit" ]; do sleep 1; kill -0 "$al_pid" 2>/dev/null || exit 0; al_i=$((al_i + 1)); done; : >"$al_work/timed-out"; pkill -TERM -P "$al_pid" 2>/dev/null; kill -TERM "$al_pid" 2>/dev/null; sleep 2; pkill -KILL -P "$al_pid" 2>/dev/null; kill -KILL "$al_pid" 2>/dev/null; } >/dev/null 2>&1 & al_dog=$!; wait "$al_pid"; al_code=$?; pkill -P "$al_dog" >/dev/null 2>&1; kill "$al_dog" >/dev/null 2>&1; wait "$al_dog" >/dev/null 2>&1; cat "$al_work/out"; if [ -e "$al_work/timed-out" ]; then return 124; fi; return "$al_code"; }; gate_actionlint_try .github/workflows/*.yml; al_result=$?; if [ "$al_result" -ne 124 ]; then rm -rf "$al_work"; exit "$al_result"; fi; echo "DEGRADED (#1376): actionlint exceeded the ${al_limit}s hard timeout with its shellcheck integration enabled, and was killed with its grandchildren. actionlint 1.7.12 (go1.26.3) spins at 800% CPU in that layer on this repo; shellcheck alone lints the same run blocks in 0.04s. Retrying once with -shellcheck= — shell-script findings inside run: blocks are NOT covered by this run."; gate_actionlint_try -shellcheck= .github/workflows/*.yml; al_result=$?; rm -rf "$al_work"; if [ "$al_result" -eq 124 ]; then echo "actionlint timed out again after ${al_limit}s with -shellcheck= disabled; workflow lint is unusable on this host. Unlink/downgrade actionlint (brew unlink actionlint) and re-run: the gate then falls back to the not-installed branch, which still fails closed when workflow files changed."; exit 1; fi; if [ "$al_result" -ne 0 ]; then exit "$al_result"; fi; echo "workflow lint PASSED in DEGRADED mode: actionlint -shellcheck= only. Restore full coverage by fixing/downgrading actionlint, then re-run with MOMO_GATE_ACTIONLINT_TIMEOUT set to confirm the spin is gone."; exit 0'

# 2) The two YAML parse steps used whatever `ruby` the ambient PATH resolved. In
#    a worker-spawned non-interactive shell that is macOS system Ruby 2.6, whose
#    psych/libyaml rejects colon-bearing plain scalars in flow sequences — the
#    HAP scope enums (`[agent:port:connect, ...]`, docs/api/openapi.yaml:6771)
#    are valid YAML 1.2 and Ruby 3.0+/4.x parse them fine. That produced a bare
#    Psych::SyntaxError pointing at a healthy line: a RED naming the repo for a
#    defect in the host. So resolve a psych-capable Ruby first, by capability
#    (parse a colon-scoped flow scalar) rather than by version string, and when
#    none exists fail with the Homebrew path instead of the parser stack trace.
#    The enum values themselves are generator-owned and must not be quote-fixed.
GATE_RUBY_SELECT_CMD='ruby_bin=""; for cand in "${MOMO_GATE_RUBY:-}" ${MOMO_GATE_RUBY_CANDIDATES:-ruby /opt/homebrew/opt/ruby/bin/ruby /usr/local/opt/ruby/bin/ruby /opt/homebrew/bin/ruby}; do [ -n "$cand" ] || continue; command -v "$cand" >/dev/null 2>&1 || continue; "$cand" -e "require %q(yaml); YAML.load(%q([a:b:c]))" >/dev/null 2>&1 || continue; ruby_bin="$cand"; break; done; if [ -z "$ruby_bin" ]; then echo "no Ruby on this host can parse YAML 1.2 plain scalars containing colons."; echo "macOS system Ruby 2.6 (old psych/libyaml) rejects the colon-scoped HAP enum values in docs/api/openapi.yaml, which Ruby 3.0+ parses fine. This is an ambient toolchain gap on this host, NOT a repo defect (#1376)."; echo "Do NOT quote-fix those enum values: docs/api/openapi.yaml is generator-owned."; echo "Fix the host: brew install ruby (installs /opt/homebrew/opt/ruby/bin/ruby), or export MOMO_GATE_RUBY=/opt/homebrew/opt/ruby/bin/ruby before re-running the gate."; echo "Candidates probed, in order: MOMO_GATE_RUBY, then MOMO_GATE_RUBY_CANDIDATES (default: ruby on PATH, /opt/homebrew/opt/ruby/bin/ruby, /usr/local/opt/ruby/bin/ruby, /opt/homebrew/bin/ruby)."; exit 1; fi; echo "gate ruby: $ruby_bin ($("$ruby_bin" -e "print RUBY_VERSION"))"'
GATE_WORKFLOW_YAML_PARSE_CMD="$GATE_RUBY_SELECT_CMD"'; "$ruby_bin" -e "require %q(yaml); Dir[%q(.github/workflows/*.yml)].sort.each { |f| YAML.load_file(f); puts f }"'
GATE_OPENAPI_YAML_PARSE_CMD="$GATE_RUBY_SELECT_CMD"'; "$ruby_bin" -e "require %q(yaml); YAML.load_file(%q(docs/api/openapi.yaml)); puts %q(docs/api/openapi.yaml)"'
# --- end #1376 ambient-toolchain hardening ---------------------------------

# --- #1472 rustfmt drift enforcement ---------------------------------------
# The gate ran no cargo command at all, so `cargo fmt --all -- --check` was RED
# on track/engine for days and three workers (#1454, #1442, #1467) each
# rediscovered the same drift and each worked around it by hand-formatting only
# the files they owned. #1377 had already cleaned 13 files under exactly that
# shape; without an executor the drift came straight back — 9 files by
# 2026-08-17. A cleanup with no gate is a treadmill, so the check goes in the
# static block rather than a profile someone has to remember, on the #1236
# secret-scan precedent. Measured cost: 0.58s (server-rust) + 0.04s (desktop).
#
# Two facts shape the command:
#
# 1) `--all` is load-bearing. Both manifests are virtual workspaces, so the form
#    the docs carried until #1472 — `cargo fmt --check --manifest-path
#    server-rust/Cargo.toml` — exits 1 with "Failed to find targets" and checks
#    nothing. That broken command is the reason the hand-formatting workaround
#    looked reasonable.
#
# 2) The baseline is a record, not a pin. #1442 declined rust-toolchain.toml and
#    that judgement stands: asserting a rustfmt version would be that pin
#    through the back door, and would turn `rustup update` into a forced re-fmt.
#    It is also not what the evidence asks for — every drifting hunk in #1472
#    was traced by blame to a landing that never ran fmt (19455d54/PR #1430,
#    907e076c/PR #1459's hand-applied clippy patch, 442bc8d2), and every
#    violation was plain max_width/chain_width, which no rustfmt 1.x disagrees
#    about. #1377 recorded version skew as a guess; nothing has yet measured
#    one. So the step prints the local rustfmt next to the baseline and says so
#    out loud when they differ: if a future re-format ever churns files nobody
#    edited, that line is the evidence that names the rustfmt which produced it,
#    which is what turns the guess into a measurement.
GATE_RUSTFMT_BASELINE="1.9.0-stable"
GATE_CARGO_FMT_CMD='fmt_baseline="'"$GATE_RUSTFMT_BASELINE"'"; command -v cargo >/dev/null 2>&1 || { echo "cargo is not on PATH; the two cargo workspaces cannot be format-checked. Install Rust (rustup) — this step fails closed rather than skipping, because a skipped fmt check is the hole #1472 closed."; exit 1; }; fmt_ver="$(cargo fmt --version 2>/dev/null)" || fmt_ver=""; test -n "$fmt_ver" || { echo "the rustfmt component is missing for this toolchain: rustup component add rustfmt"; exit 1; }; echo "rustfmt: $fmt_ver / recorded baseline: $fmt_baseline"; case " $fmt_ver " in *" $fmt_baseline "*) ;; *) echo "NOTE: rustfmt differs from the baseline recorded in scripts/local_gate.sh (GATE_RUSTFMT_BASELINE). This is a record, not a pin — the repo has no rust-toolchain.toml (#1442). If this run reformats files you did not touch, that is the first measured rustfmt skew in this repo: say so in the PR, re-run cargo fmt --all, and move the baseline in the same commit." ;; esac; fmt_rc=0; for fmt_manifest in server-rust/Cargo.toml clients/desktop/src-tauri/Cargo.toml; do echo "--- $fmt_manifest"; cargo fmt --all --check --manifest-path "$fmt_manifest" || fmt_rc=1; done; if [ "$fmt_rc" != 0 ]; then echo; echo "cargo fmt --all --check is RED. Fix: cargo fmt --all --manifest-path <manifest above>. The --all is load-bearing — both manifests are virtual workspaces, so cargo fmt without it exits 1 with \"Failed to find targets\" and checks nothing (#1472)."; fi; exit "$fmt_rc"'
# --- end #1472 rustfmt drift enforcement -----------------------------------

add_openapi_commands() {
  add_cmd_once "OpenAPI assembly (#7640)" 'python3 scripts/openapi_parts.py --check && python3 scripts/tests/test_openapi_parts.py'
  add_cmd_once "openapi contract spec parse" "$GATE_OPENAPI_YAML_PARSE_CMD"
}

add_static_commands() {
  add_cmd_once "branch skew preflight" 'scripts/check_branch_skew.sh'
  add_cmd_once "worktree clean" 'if [ "${LOCAL_GATE_ALLOW_DIRTY:-0}" = "1" ]; then echo "LOCAL_GATE_ALLOW_DIRTY=1; dirty state is recorded but not failed"; git status --short; else test -z "$(git status --porcelain)" || { echo "worktree has uncommitted changes"; git status --short; exit 1; }; fi'
  # #1236: the secret scan is part of the static block, not a profile someone has
  # to remember. #1224 landed the triage baseline and measured that nothing
  # executed it — a baseline with no executor is a comment. See
  # add_secrets_commands for the cost measurement and the caveats.
  add_secrets_commands
  add_cmd_once "migration number uniqueness" 'scripts/check_migration_numbers.sh server/Migrations'
  add_cmd_once "bootstrap role SQL assembly (#7606)" 'python3 scripts/assemble_roles.py --check && python3 scripts/tests/test_assemble_roles.py'
  add_cmd_once "diff whitespace" 'base="${LOCAL_GATE_BASE_REF:-origin/main}"; if git rev-parse --verify "$base" >/dev/null 2>&1; then git diff --check "$base"...HEAD; else echo "base ref $base unavailable; falling back to working tree whitespace checks"; fi; git diff --cached --check; git diff --check'
  # #1472: see the GATE_CARGO_FMT_CMD block above for why this is static and why
  # the baseline records rather than pins.
  add_cmd_once "cargo fmt --all --check (server-rust + clients/desktop/src-tauri)" "$GATE_CARGO_FMT_CMD"
  add_note_once coverage "#1472 rustfmt drift: \`cargo fmt --all --check\` runs over both cargo workspaces (server-rust, clients/desktop/src-tauri) in every profile's static block, so a landing can no longer leave the tree unformatted for the next worker to rediscover — the shape that produced #1377 and then #1454/#1442/#1467. It checks the whole workspace, not just changed files, so inherited drift blocks the next rust PR by design: that is what stops it accumulating. The rustfmt version is printed next to GATE_RUSTFMT_BASELINE and a mismatch is announced but not failed — the repo pins no rust-toolchain.toml (#1442) and no version skew has ever been measured here (every #1472 hunk traced by blame to a landing that skipped fmt), so the line exists to identify a future skew rather than to enforce a toolchain."
  add_note_once not_covered "#1472 covers formatting only. \`cargo clippy --workspace --all-targets -- -D warnings\` and \`cargo test --workspace\` are still run by hand (Makefile \`rust-build\`/\`rust-test\`) or by the pr-ci rust lane, not by this gate — adding them would put a multi-minute compile in every docs run, which fmt at 0.6s does not. MSRV is likewise unverified here: pr-ci uses runner stable, and the two \`rust-version\` declarations (#1442) are checked by nothing."
  add_cmd_once "workflow yaml parse" "$GATE_WORKFLOW_YAML_PARSE_CMD"
  add_cmd_once "workflow lint" "$GATE_WORKFLOW_LINT_CMD"
  # #1250: rust compose renderings. This checks every documented overlay at once.
  add_cmd_once "compose env template completeness" 'scripts/check_compose_env_templates.sh'
  add_cmd_once "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)" 'scripts/tests/test_compose_env_template_gate.sh'
  add_note_once coverage "#1250 compose/env template completeness via scripts/check_compose_env_templates.sh: every \${VAR:?} in the documented rust compose renderings must be a non-empty line in the env template(s) that rendering is documented to use, and each rendering is then handed to \`docker compose config\` so the static reading cannot drift from what compose does. Two coverage checks keep the table honest — a compose file that requires a variable but appears in no rendering is red, and so is an env template no rendering uses (or an entry in the non-compose allowlist whose file has disappeared). This closes a trap that sprang four times: interpolation happens before profile filtering, so a \`profiles: [\"workhost\"]\` service demands its variables from operators who will never select it, and \`\${VAR:?}\` refuses empty as well as unset. \`\$\${VAR:?}\` is a container-shell check (compose escapes \`\$\$\` to a literal \`$\`), not a template requirement — #1781 was the false alarm of treating the huddle LiveKit entrypoint as compose interpolation. scripts/tests/test_compose_env_template_gate.sh proves red on the exact #1246 shape (all three keys named in one run, where \`docker compose config\` names only the first), on an emptied template value, on a new \${VAR:?} with no template line, on a compose file or env template outside the table, and on an absent docker; and proves green where a false alarm would be easy — \${VAR:?} written inside a YAML comment, \${VAR:-default}, and \$\${VAR:?}."
  add_cmd_once "json syntax" 'jq empty .github/labels.json infra/centrifugo.json docs/api/openapi.undocumented-allowlist.json docs/api/harness-refine-client-msg-id.golden.json && find docs/research/11-agent-runtime/fixtures server/Fixtures -name "*.json" -print0 | xargs -0 jq empty'
  add_openapi_commands
  add_cmd_once "Centrifugo exact credential metadata contract" 'test "$(jq -r ".channel.proxy.subscribe.include_connection_meta" infra/centrifugo.json)" = "true"; grep -Fq "\"include_connection_meta\": true" scripts/local_alpha_runner.sh'
  # #1254: CLAUDE.md makes design-review a hard rule for every UI change, so the
  # loop pointing at deleted client trees was a rule that could not be followed.
  add_cmd_once "removed-tree script lint (SEC-07 #4245): no script may launch the deleted Swift server" 'scripts/check_removed_tree_refs.sh'
  add_cmd_once "removed-tree script lint regression (red proofs)" 'scripts/tests/test_removed_tree_refs_gate.sh'
  add_cmd_once "design review loop wiring contract" 'scripts/check_design_review_wiring.sh'
  add_note_once coverage "#1254 design review loop wiring via scripts/check_design_review_wiring.sh: the files the loop is made of must exist (router skill, web dialect, rubric, canonical design-system page, web pre-flight, both token files), every clients/<tree> named in an agent's or skill's frontmatter description must exist, and the router must still delegate web/desktop to momo-design-taste-web while saying what governs clients/mobile. The frontmatter is checked and the body prose deliberately is not: a description is what routes work to a reviewer (the #1254 defect was design-review's own description aiming at clients/macOS and clients/Core weeks after they were deleted), while writing \"clients/macOS was deleted\" in the body is the correct sentence and must stay legal."
  # #4246 SEC-08: the compiler enforces `[workspace.lints.rust] unsafe_code = "forbid"`
  # (clippy/test already build every member); this gate and its red proofs close the one
  # hole the compiler cannot see — a crate that never opted in, or an allowlist drifting.
  add_cmd_once "unsafe_code policy gate regression (red proofs)" 'scripts/tests/test_unsafe_policy_gate.sh'
  add_cmd_once "unsafe_code policy gate (every member forbids or is allowlisted with a reason)" 'python3 scripts/check_unsafe_policy.py'
  add_note_once coverage "#4246 SEC-08 via scripts/check_unsafe_policy.py: server-rust/Cargo.toml forbids unsafe_code workspace-wide, every crates/* and bins/* member inherits it (or sets forbid) unless server-rust/unsafe-allowlist.tsv lists it with a reason and the crate itself sets allow; stale rows, missing rows, weakened levels and new crates without [lints] are red. The compiler half (unsafe block in an inheriting crate fails; #![allow(unsafe_code)] cannot override forbid) is proven by test_unsafe_policy_gate.sh --compile, not by the default gate run. clients/desktop is its own cargo workspace and is recorded in the allowlist only."
  # #4224 SEC-02 / ADR-0214: a security claim without a test is red. The lint reads files only
  # (no compiler, no database); the regression script proves each red on a fixture repo.
  add_cmd_once "security claims lint regression (red proofs)" 'bash scripts/tests/test_security_claims.sh'
  add_cmd_once "security claims lint (every claim has a proof that resolves and runs where it says)" 'python3 scripts/check_security_claims.py'
  add_note_once coverage "#4224 SEC-02 via scripts/check_security_claims.py: docs/security/claims.yaml maps each public security claim to proofs (path.rs#fn, path.test.ts::title, script:path). Red when a claim has no proof (E1), a selector matches nothing, is not a real #[test]/exact it() title or is an uninvoked script (E2), runs: promises a lane the proof does not run in (E3: PR CI = non-ignored server-rust tests, selection.txt PG targets, vitest/jest, scripts named in pr-ci.yml), a P0 claim has no sabotage evidence (E4), or a limits: marker is missing from SECURITY.md or docs/security/README.ko.md (E5). It checks that a test exists and where it runs, not what it asserts: P0 claims therefore name a negative control in the repo. Not wired into PR CI yet (ADR-0214 D6, policy-file PR)."
  # #1525: SELF_HOST.md, the runbooks and AGENTS.md are executed verbatim — AGENTS.md
  # §3 says "copy-paste, 그대로 실행" in so many words. #1472 measured what one
  # wrong command costs there: `cargo fmt --check --manifest-path
  # server-rust/Cargo.toml` exits on "Failed to find targets" against a virtual
  # workspace, three workers ran it and believed the green, and the drift
  # underneath got rediscovered three times. #1472 fixed the executable form and
  # put it in this gate; this step is the other half — the documented form, and
  # every other command in those files, resolved against the tree. It never runs
  # them (they create worktrees, push branches and start Docker), it resolves
  # them. Measured cost: 0.21s for the guard, 1.1s for the regression.
  add_cmd_once "docs command drift contract" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 scripts/check_docs_commands.py'
  add_cmd_once "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)" 'scripts/tests/test_docs_commands_gate.sh'
  add_cmd_once "next channel hygiene (org URL 0 + channel-build flag)" 'scripts/tests/test_next_channel_hygiene.sh'
  add_note_once coverage "#1525 docs command drift via scripts/check_docs_commands.py: every command in the GATED_DOCS table (AGENTS.md, docs/RELEASING.md, docs/NEXT_CHANNEL.md, CONTRIBUTING.md, docs/SELF_HOST_AGENT.md, docs/SELF_HOST_AGENT.ko.md, docs/SELF_HOST.md, docs/SELF_HOST.ko.md, docs/SELF_HOST_FIRST_DAY.md, docs/SELF_HOST_FIRST_DAY.ko.md) and every docs/runbooks/*.md must resolve against this tree — the executor exists, is executable and parses (bash -n / py_compile); \`make <target>\` is a target the Makefile defines; \`--profile <p>\` is a profile local_gate.sh's own parser accepts; \`npm [--prefix DIR] run <s>\` is a script that package.json defines; a long flag handed to one of our scripts appears in that script; docker compose -f/--env-file and --package-path/--manifest-path paths exist; and a documented \`cargo fmt --check\` carries --all (the #1472 rule). Runbooks are gated by glob, so a new one arrives covered; the tabled documents are a table with reasons, and a tabled document that disappears is red rather than silently uncovered. Deliberately NOT covered: commands are never executed, so a command that resolves but does the wrong thing is still invisible; unrecognized token shapes are skipped rather than guessed at (a gate that flagged <workspace-id> would be switched off within a week); and \`<!-- docs-cmd-ignore: reason -->\` exempts a single line, at the cost of a written reason. #2124 re-tables the SELF_HOST family (en+ko, including FIRST_DAY and AGENT.ko) after #2142 / ADR-0183 dropped docs/SELF_HOST.md; a tabled document that disappears is still red."
  add_cmd_once "self-host quickstart drift contract" 'for f in docs/SELF_HOST.md scripts/self_host_env.sh infra/rust/local.override.yml infra/rust/Caddyfile.local infra/rust/docker-compose.rust.yml infra/rust/docker-compose.rust.build.yml; do test -s "$f" || { echo "self-host path is missing $f"; exit 1; }; done; for doc in docs/SELF_HOST.md scripts/self_host_env.sh; do for ref in infra/rust/docker-compose.rust.yml infra/rust/docker-compose.rust.build.yml infra/rust/local.override.yml infra/rust/local.secrets.env; do grep -Fq "$ref" "$doc" || { echo "$doc no longer names $ref — the quickstart command has drifted"; exit 1; }; done; done; grep -Eq "^:80 \{" infra/rust/Caddyfile.local || { echo "infra/rust/Caddyfile.local must use a port-only site address (:80) — a hostname turns on automatic HTTPS and orders a real certificate at boot (#1239)"; exit 1; }; grep -Fq "Caddyfile.local" infra/rust/local.override.yml || { echo "local.override.yml must mount Caddyfile.local"; exit 1; }; grep -Fq "infra/rust/Caddyfile:" infra/rust/local.override.yml && { echo "local.override.yml must NOT mount the production Caddyfile"; exit 1; }; echo "self-host quickstart wiring intact"'
  add_note_once coverage "#1229 self-host quickstart drift contract: docs/SELF_HOST.md and scripts/self_host_env.sh must keep naming the same three compose files and the generated env path (a renamed overlay fails the gate instead of failing a self-hoster), infra/rust/Caddyfile.local must keep a port-only site address so a local run cannot order a certificate for the live domain at boot (#1239), and local.override.yml must never mount the production Caddyfile."
  add_cmd_once "public-edge Centrifugo internal-only contract" 'scripts/verify_public_edge_centrifugo_contract.sh'
  add_cmd_once "public-edge Centrifugo boundary regression (403/order/hash/redaction RED proofs)" 'scripts/tests/test_public_edge_centrifugo_boundary.sh'
  add_note_once coverage "#1329 Rust/public-edge Centrifugo boundary: infra/rust/Caddyfile must terminate /v1/centrifugo/* with an exclusive 403 before the general /v1 proxy; API and Centrifugo must require the same CENT_PROXY_SECRET source; mutation fixtures prove missing/reordered deny, header drift, public 401/401/400, hash mismatch, current-secret 401, and any raw-secret evidence are RED. H1 fixtures additionally prove the runtime accepts only the exact HTTPS origin derived from the canonical Caddy site; attacker/typo/port/userinfo/path/query/fragment/punycode and ambiguous Caddy inputs produce zero secret reads, Docker execs, curl/network calls, or evidence, production/staging cannot enable the synthetic-only loopback escape, and 3xx is never followed."
  add_note_once not_covered "#1329 public app.oor7.com reload/recreate, real host/API/Centrifugo SHA-256 equality, and old-secret rotation evidence remain runtime-unverified(public host) until the attended public-edge runbook step executes scripts/verify_public_edge_centrifugo_boundary.sh."
  add_cmd_once "Rust image publication contract" 'python3 scripts/tests/test_publish_images_contract.py'
  add_cmd_once "PostgreSQL >=18.6 pin consistency (SEC-06 #4244; registry/runtime modes run in the PR gate)" 'python3 scripts/tests/test_postgres_version_floor.py'
  add_cmd_once "self-host local-build/published-digest mode contract" 'scripts/tests/test_self_host_env_modes.sh'
  add_cmd_once "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)" 'scripts/tests/test_self_host_build_sha.sh'
  add_cmd_once "livekit node_ip knob contract (#1856)" 'scripts/tests/test_livekit_node_ip.sh'
  add_cmd_once "self-host pg_dump operator contract" 'scripts/tests/test_self_host_pg_dump.sh'
  add_cmd_once "shell syntax" 'for f in .conductor/setup.sh adapters/prime/run.sh adapters/prime/container/entrypoint.sh adapters/prime/tests/tenancy_probe.sh scripts/momo scripts/oort scripts/lib/oort_common.sh scripts/lib/oort_day2.sh scripts/lib/oort_doctor.sh scripts/lib/leftover_check.sh scripts/lib/pg_dump_custom.sh scripts/lib/isolated_pg_runner.sh scripts/check_docker_rm_volumes.sh scripts/tests/test_leftover_check.sh scripts/local_gate.sh scripts/planning_context.sh scripts/self_host_env.sh scripts/self_host_pg_dump.sh scripts/self_host_pg_restore.sh scripts/verify_self_host_pg_dump_restore.sh scripts/runtime_process_guard.sh scripts/ensure_runtime_env.sh scripts/check_branch_skew.sh scripts/check_track_alignment.sh scripts/github_track_guardrails.sh scripts/verify_policy_integrity.sh scripts/verify_policy_integrity_from_base.sh scripts/check_migration_numbers.sh scripts/check_cargo_licenses.sh scripts/check_ghcr_notice_bundle.sh scripts/check_debian_copyrights.sh scripts/check_secrets.sh scripts/check_compose_env_templates.sh scripts/check_design_review_wiring.sh scripts/check_removed_tree_refs.sh scripts/tests/test_removed_tree_refs_gate.sh scripts/check_release_manifest.sh scripts/write_sha256_manifest.sh scripts/install_branch_skew_hook.sh scripts/hooks/pre-push scripts/tests/fixtures/pre-push-branch-skew-v1 scripts/publish_next_build.sh scripts/tests/test_next_channel_hygiene.sh scripts/tests/test_ghcr_notice_bundle.sh scripts/tests/test_image_day2_tools.sh scripts/tests/test_livekit_node_ip.sh scripts/tests/test_self_host_pg_dump.sh scripts/tests/test_license_gate.sh scripts/tests/test_secrets_gate.sh scripts/tests/test_track_alignment_guard.sh scripts/tests/test_github_track_guardrails.sh scripts/tests/test_pr_ci_guardrails.sh scripts/nightly_failure_issue.sh scripts/tests/test_nightly_failure_issue.sh scripts/tests/test_policy_integrity_gate.sh scripts/tests/test_trusted_policy_runner.sh scripts/tests/test_compose_env_template_gate.sh scripts/tests/test_docs_commands_gate.sh scripts/tests/test_oort_day2.sh scripts/tests/test_oort_doctor.sh scripts/tests/test_release_manifest.sh scripts/tests/test_self_host_env_modes.sh scripts/tests/test_public_edge_centrifugo_boundary.sh scripts/tests/test_local_gate_hardening.sh scripts/tests/test_local_gate_drift_guard.sh scripts/tests/test_local_gate_lint_timeout.sh scripts/tests/test_local_gate_path_routing.sh scripts/tests/test_goal_claim_base_resolution.sh scripts/tests/test_legacy_term_gate.sh scripts/tests/test_pgbackrest_pitr_contract.sh scripts/tests/test_run_pitr_gated_migrate.sh scripts/tests/test_agent_credentials_verifier_safety.sh scripts/cleanup_dogfood_seed_agents.sh scripts/local_soak_monitor.sh scripts/collect_diagnostics.sh scripts/compose_janitor.sh scripts/local_alpha_runner.sh scripts/goal_claim.sh scripts/goal_status.sh scripts/goal_release.sh scripts/github_bootstrap.sh scripts/github/bootstrap.sh scripts/migrate.sh scripts/verify_owner_bootstrap_rust.sh scripts/design_preflight_web.sh scripts/verify_public_edge_centrifugo_contract.sh scripts/verify_public_edge_centrifugo_boundary.sh scripts/gate_runtime_db.sh scripts/tests/test_runtime_db_gate_bootstrap.sh scripts/verify_rls.sh scripts/verify_sec07_ported_claims.sh scripts/verify_push_relay.sh scripts/verify_huddle_lifecycle.sh scripts/verify_t3_migration_repair.sh scripts/verify_openapi_contract_rust.sh scripts/openapi_spec_to_json.sh scripts/verify_agent_worker_bootstrap.sh scripts/verify_agent_context_bootstrap.sh scripts/verify_agent_live_channel_bootstrap.sh scripts/verify_local_hermes_bridge.sh scripts/verify_hermes_gateway_real_smoke.sh scripts/verify_local_hermes_credentialed_smoke.sh scripts/verify_backup_restore_rehearsal.sh scripts/verify_pgbackrest_pitr.sh scripts/verify_pgbackrest_pitr_e2e.sh scripts/pgbackrest_pitr_restore.sh scripts/run_pitr_gated_migrate.sh scripts/verify_agent_port.sh scripts/verify_hosted_agent_inbox.sh scripts/verify_agent_port_tools.sh scripts/verify_hosted_disconnect.sh scripts/verify_agent_port_oauth.sh scripts/verify_display_attach.sh scripts/verify_agent_credentials_rust.sh scripts/tests/test_notifier_role_grants.sh scripts/tests/test_oort_upgrade_localbuild.sh scripts/tests/test_local_provider_optin.sh scripts/tests/test_external_agent_provider_docs.sh scripts/tests/test_webhook_inbound_contract.sh scripts/tests/test_desktop_provisioning_profile.sh scripts/check_ort_own_image.sh scripts/tests/test_check_ort_own_image.sh scripts/tests/test_web_image_context_imports.sh scripts/tests/test_oort_plugin_gate.sh scripts/tests/test_check_migration_numbers.sh scripts/tests/test_migration_number.sh scripts/tests/test_verify_merge_tree_lanes.sh scripts/tests/test_verify_rls_catalog.sh; do [ -e "$f" ] || { echo "missing shell script: $f"; exit 1; }; bash -n "$f" || { echo "bash -n failed: $f"; exit 1; }; done'
  add_cmd_once "oort dispatcher/day-2 bash -n + shellcheck (#2124)" 'for f in scripts/oort scripts/lib/oort_common.sh scripts/lib/oort_day2.sh scripts/lib/oort_doctor.sh; do bash -n "$f" || { echo "bash -n failed: $f"; exit 1; }; done && if command -v shellcheck >/dev/null 2>&1; then shellcheck -x scripts/oort scripts/lib/oort_common.sh scripts/lib/oort_day2.sh scripts/lib/oort_doctor.sh; else echo "[local-gate] shellcheck not installed; bash -n held for oort dispatcher/day-2 (#2124)"; fi'
  add_cmd_once "python syntax" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 -m py_compile adapters/hermes/momo_adapter.py adapters/hermes/provider_chain.py adapters/hermes/adapter.py scripts/mock_hermes.py scripts/mock_provider.py scripts/generate_ghcr_notice_bundle.py scripts/openapi_shape_check.py scripts/check_docs_commands.py scripts/rust_pr_test_targets.py scripts/tests/test_openapi_shape_oneof.py adapters/hermes/tests/test_momo_adapter_contract.py adapters/hermes/tests/test_provider_chain_contract.py adapters/hermes/tests/smoke_momo_adapter.py adapters/prime/__init__.py adapters/prime/adapter.py adapters/prime/prime_adapter.py adapters/prime/oort_client.py adapters/prime/stream_relay.py adapters/prime/refine.py adapters/prime/rpc.py adapters/prime/tests/fake_oort.py adapters/prime/tests/fake_prime.py adapters/prime/tests/mock_provider.py adapters/prime/tests/auto_refine_probe.py adapters/prime/tests/rpc_probe.py adapters/prime/tests/harness_probe.py adapters/prime/tests/test_prime_adapter_contract.py adapters/prime/tests/smoke_prime_adapter.py scripts/tests/test_agent_seed_policy_contract.py scripts/tests/check_local_gate_step_reads.py scripts/tests/test_collect_changes.py scripts/check_oort_plugin.py'
  add_cmd_once "python contract tests (openapi shape + agent seed policy)" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 scripts/tests/test_openapi_shape_oneof.py && PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 scripts/tests/test_agent_seed_policy_contract.py'
  add_cmd_once "hermes adapter contracts" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 adapters/hermes/tests/test_momo_adapter_contract.py && PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 adapters/hermes/tests/test_provider_chain_contract.py && PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 adapters/hermes/tests/smoke_momo_adapter.py'
  add_cmd_once "prime adapter contracts" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 adapters/prime/tests/test_prime_adapter_contract.py && PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 adapters/prime/tests/smoke_prime_adapter.py'
  add_cmd_once "oort coding-tool plugin bundle contract (#6696)" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 scripts/check_oort_plugin.py'
  add_cmd_once "oort coding-tool plugin bundle gate regression (red proofs)" 'bash scripts/tests/test_oort_plugin_gate.sh'
  add_note_once coverage "#1266/#1643 Rust publish/self-host security contract: the manual workflow must reject non-main refs before publishing, cross the release Environment on every push/attest job, use full-SHA actions, build server-rust/Dockerfile on native linux/amd64 and linux/arm64 runners, push each platform by digest, attest those digests and the imagetools manifest-list digest, and never install QEMU; mutation fixtures turn each boundary red and a fake gh locks deploy-lib to the repository plus SLSA v1. The behavioral self-host fixture proves both image modes stay separate, all eight rendered Compose consumers use the exact published digest despite ambient overrides, env-file newline/duplicate injection fails without secret output, and ports are strict decimal before arithmetic."
  add_cmd_once "Hosted Agent Port cleanup ownership contract" "scripts/verify_agent_port.sh --verify-cleanup-contract"
  add_cmd_once "Hosted agent inbox cleanup ownership contract" "scripts/verify_hosted_agent_inbox.sh --verify-cleanup-contract"
  add_cmd_once "Agent Port tools cleanup ownership contract" "scripts/verify_agent_port_tools.sh --verify-cleanup-contract"
  add_cmd_once "Hosted disconnect cleanup ownership contract" "scripts/verify_hosted_disconnect.sh --verify-cleanup-contract"
  add_cmd_once "Agent Port OAuth cleanup ownership contract" "scripts/verify_agent_port_oauth.sh --verify-cleanup-contract"
  add_cmd_once "Display attach cleanup ownership contract" "scripts/verify_display_attach.sh --verify-cleanup-contract"
  # Daemon-free, so it belongs in the static lane beside the syntax checks: two
  # local peers over a real WebSocket, plus the red proof that the probe catches
  # a producer which negotiates an input datachannel (ADR-0165 D4).
  add_cmd_once "Display signalling view-only contract" "python3 scripts/display_signaling_probe.py"
  add_cmd_once "Display signalling red proof" "python3 scripts/display_signaling_probe.py --prove-red"
  # Same lane for the same reason: the CubeSandbox bootstrap receiver is a
  # stdlib-only program whose invariants need nothing but a loopback socket, and
  # it is the guest half of a contract whose host half (the `cubesandbox`
  # adapter) is already under conformance. Both halves must be provable in one
  # gate run or the two drift apart in silence (#1437).
  add_cmd_once "CubeSandbox bootstrap receiver invariants" \
    "python3 infra/cubesandbox/bootstrap-init/test_bootstrap_init.py"
  add_cmd_once "CubeSandbox bootstrap receiver red proof" \
    "python3 infra/cubesandbox/bootstrap-init/test_bootstrap_init.py --prove-red"
  add_note_once coverage "#1437 CubeSandbox bootstrap receiver via infra/cubesandbox/bootstrap-init/test_bootstrap_init.py: the guest half of the envVars delivery contract is proved by running it — a real process, real HTTP on a loopback socket, and the files and exec'd environment it leaves behind. Covers the delivery landing as mode-0600 files with the workload handed MOMO_WORKD_REGISTRATION_TOKEN_FILE and never the raw token (ADR-0144), four malformed bodies refused 400 with nothing written and the one shot unspent (Cubelet retries), a non-/init path 404, a write failure answered 500 rather than turning create's 201 into a lie, the listener gone at TCP after the delivery lands (ADR-0157 — CubeProxy routes /sandbox/<id>/49983/ unauthenticated), a held-open connection failing closed at --timeout instead of parking PID 1, a second pipelined POST never re-running land(), and a template-baked MOMO_WORKD_REGISTRATION_TOKEN popped from the inherited environment. --prove-red runs four mutants (blocking accepted socket, keep-alive answer, keep-alive answer with the one-delivery guard removed, inherited token left in place) and requires the matching case to go red; each mutation asserts its anchor text was found, so a refactor that moves the repaired code fails loudly instead of proving nothing."
  add_cmd_once "Rust OpenAPI verifier foreign-resource contract" "scripts/verify_openapi_contract_rust.sh --verify-cleanup-contract"
  add_cmd_once "Rust agent credential verifier ownership regression" "scripts/tests/test_agent_credentials_verifier_safety.sh"
  add_cmd_once "local gate drift guard isolated regression" 'scripts/tests/test_local_gate_drift_guard.sh'
  add_cmd_once "runtime-db gate bootstrap isolated regression" 'scripts/tests/test_runtime_db_gate_bootstrap.sh'
  add_cmd_once "container removals keep -v (#5606 lint)" 'scripts/check_docker_rm_volumes.sh'
  add_cmd_once "leftover check regression (#5606: hung daemon, run scope, -v lint)" 'scripts/tests/test_leftover_check.sh'
  add_cmd_once "local gate hardening isolated regression" 'scripts/tests/test_local_gate_hardening.sh'
  add_cmd_once "local gate ambient-toolchain timeout/fallback regression" 'scripts/tests/test_local_gate_lint_timeout.sh'
  add_cmd_once "local gate docs path routing regression (#6289)" 'scripts/tests/test_local_gate_path_routing.sh'
  add_note_once coverage "#1376 ambient-toolchain hardening: the actionlint step now runs under a bg+kill hard timeout (MOMO_GATE_ACTIONLINT_TIMEOUT, default 120s — macOS has no coreutils timeout) that reaps the linter and its shellcheck grandchildren, then retries exactly once with -shellcheck= and prints a DEGRADED notice naming what the retry no longer covers; a genuine actionlint finding is still a hard failure and is never retried into green, and the not-installed branch still fails closed when workflow files changed. Both YAML parse steps now resolve a psych-capable Ruby by capability probe (a colon-scoped flow scalar, the exact shape of the HAP scope enums at docs/api/openapi.yaml:6771) instead of trusting ambient PATH, so a worker shell that resolves macOS system Ruby 2.6 gets an actionable Homebrew-path message instead of a Psych::SyntaxError blaming a healthy line. scripts/tests/test_local_gate_lint_timeout.sh proves each edge with stub toolchains: spin-then-recover, spin-in-both-modes, real finding not laundered, both not-installed branches, 2.6-only rejection, capability-based selection over a stale candidate, and no leaked spinner or watchdog processes."
  add_cmd_once "goal claim base resolution isolated regression" 'scripts/tests/test_goal_claim_base_resolution.sh'
  add_note_once coverage "#1464 goal claim base resolution: scripts/goal_claim.sh no longer hard-defaults every worktree to origin/main. The base is resolved from explicit, authored signals only — --base flag, BASE_BRANCH env, a track:<name> issue label, a 'Base: <branch>' line in the issue body, the repo's own [engine]/[uxui] title tag, or a track/* checkout — and prints which source decided. docs/TRACKS.md file ownership stays a printed hint because engine-track waves routinely land clients/web and clients/mobile fixes, so path ownership does not imply the integration branch. scripts/tests/test_goal_claim_base_resolution.sh runs the real script against a local bare origin and a fake gh, proving the no-signal fallback still branches from main (and says so), that --base and BASE_BRANCH still win, that an unknown or ambiguous track tag is ignored rather than guessed, that prose merely mentioning track/engine is not a declaration, and that a base absent from origin fails before any mutation."
  add_cmd_once "track alignment isolated regression" 'scripts/tests/test_track_alignment_guard.sh'
  # #7148: tool tests that no gate called. No DB; the merge-tree lanes test needs
  # cargo and node and fails (never skips) without them. The PG-only
  # verify_rls.sh catalog proof runs in PR CI security_pack_2 instead.
  add_cmd_once "migration number --base/--contiguous red proofs (#6810 · #6835)" 'bash scripts/tests/test_check_migration_numbers.sh'
  add_cmd_once "migration number allocator next/check/move regression (#6827)" 'bash scripts/tests/test_migration_number.sh'
  add_cmd_once "merge-tree light lanes red/green (#6808)" 'bash scripts/tests/test_verify_merge_tree_lanes.sh'
  add_cmd_once "GitHub track guardrails isolated regression" 'scripts/tests/test_github_track_guardrails.sh'
  add_cmd_once "PR CI track/contract wiring regression" 'scripts/tests/test_pr_ci_guardrails.sh'
  add_cmd_once "nightly failure issue contract (#6382)" 'scripts/tests/test_nightly_failure_issue.sh'
  add_cmd_once "security pack contract & red proofs (#4241)" 'bash scripts/tests/test_security_pack.sh'
  add_cmd_once "trusted policy integrity isolated regression" 'scripts/tests/test_policy_integrity_gate.sh'
  add_cmd_once "trusted policy base-runner isolated regression" 'scripts/tests/test_trusted_policy_runner.sh'
  add_cmd_once "local alpha Centrifugo agent proxy contract" 'agent_block="$(awk '\''/"name": "agent"/,/},/'\'' scripts/local_alpha_runner.sh)"; work_block="$(awk '\''/"name": "agentwork"/,/},/'\'' scripts/local_alpha_runner.sh)"; printf "%s\n" "$agent_block" | grep -F "\"subscribe_proxy_enabled\": true"; printf "%s\n" "$agent_block" | grep -F "\"channel_regex\": \"^ws[0-9A-Fa-f-]{36}\\\\\\\\.[0-9A-Fa-f-]{36}\\\\\\\\.[0-9A-Fa-f-]{36}$\""; printf "%s\n" "$work_block" | grep -F "\"subscribe_proxy_enabled\": true"; printf "%s\n" "$work_block" | grep -F "\"channel_regex\": \"^ws[0-9A-Fa-f-]{36}\\\\\\\\.[0-9A-Fa-f-]{36}$\""'
  add_note_once coverage "#1194 자동 refine 유래·범위·적용 여부: refine_complete에는 트리거 필드가 없어(실측 §3.2) 어댑터가 상수 command를 박고 있었다 — 이제 유래는 관측(호스트 refine 명령의 in-flight 창 · 성공한 compaction_end)에서 정하고, 자동 경로가 실제로 쓰는 session-artifacts/<sid>/harness 파일까지 스캔하며, applied:false 편집은 업스트림(agent-session.js:6283)과 동형으로 걸러낸다. 결함당 red proof 1개가 AutoRefineRedProofs에 있고(수리 되돌리면 각각 빨강), 컨테이너 회귀는 adapters/prime/run.sh auto-refine{,-rejected} — 실제 prime-agent v0.7.0에 세션 ON(프로브 자신의 OORT_PRIME_NO_SESSION=0, 출고 기본값 불변)·--network none·자격증명 0. 목 프로바이더는 리뷰 게이트와 플랜 패스를 구분하지 못해 모든 자동 refine을 조용히 거부하고 있었으므로(실측 §4.5) 그 수리가 이 회귀의 선행 조건이다."
  add_note_once coverage "#1190 uuid5 파생 크로스체크: refine 멱등 키 uuid5(momo.harnessRefi, refinementId)는 Rust(momo-messaging)·Python(adapters/prime) 양측 사본이라, 기대 uuid는 docs/api/harness-refine-client-msg-id.golden.json 한 파일에만 있고 양쪽 테스트가 그 같은 경로를 읽어 대조한다(사본 없음 — Rust는 include_str!이라 파일이 사라지면 빌드가 깨진다). 벡터는 실측 RPC id·observed-drift id에 더해 빈 문자열·한글·BMP 밖·200자 상한·양끝 공백 엣지를 포함하고, 파생 바이트(utf8Hex)를 uuid보다 먼저 대조해 실패가 '인코딩'인지 '파생'인지 구분한다."
}

add_runtime_gate_db_up_command() {
  # Must precede add_runtime_env_guard_command: the guard reads ENV_FILE, which
  # this step writes. Only the labelled container of this run is ever removed.
  add_cmd_once "$RUNTIME_GATE_DB_UP_LABEL" "bash scripts/gate_runtime_db.sh up"
  add_final_cleanup_cmd "remove gate-owned runtime DB" "bash scripts/gate_runtime_db.sh down$([ "$KEEP_STACK" -eq 1 ] && printf ' --keep')"
  add_note_once coverage "#4386 runtime-db bootstrap: scripts/gate_runtime_db.sh starts a disposable PG18 (same pinned digest as the compose stack) on a random free loopback port with a generated password, writes the env file every later step reads via ENV_FILE, and removes only its own run-labelled container. It replaces the old make up -> make migrate pair, whose host psql dialed a Postgres port the self-host compose never publishes."
  add_note_once not_covered "runtime-db no longer starts the self-host compose stack (no Centrifugo/api/relay containers); compose-stack boot is covered by verify_owner_bootstrap_rust.sh and the host-runtime profile. Profiles all/runtime-relay/runtime-live/runtime-agent still use make up (not repaired by #4386)."
}

add_runtime_env_guard_command() {
  add_cmd_once "runtime env drift guard" "bash scripts/ensure_runtime_env.sh"
  add_cmd_once "pre-clean stale gate-owned processes" '. scripts/runtime_process_guard.sh; momo_cleanup_stale_gate_runs "local gate pre-clean"'
  add_final_cleanup_cmd "reap current gate-owned processes" '. scripts/runtime_process_guard.sh; momo_cleanup_gate_marker "$MOMO_GATE_RUN_MARKER" "local gate final cleanup"'
  add_note_once coverage "MOMO-320/MOMO-353 runtime drift guard: generated env keys are validated without printing secrets; a running Centrifugo container must carry the current repo config fingerprint (or fail with an opt-in recreate command); pre-clean and EXIT/final cleanup reap only processes that inherited a valid gate-run ownership marker."
  add_note_once not_covered "MOMO-353 running-config comparison and service recreate require Docker access; worker static verification does not execute them, and momo-main records clean/root runtime evidence before merge."
}

add_diagnostics_commands() {
  add_cmd_once "diagnostics redaction smoke" "scripts/collect_diagnostics.sh --smoke"
  add_note_once coverage "MOMO-224 diagnostics smoke: redaction removes database passwords, API keys, bearer/JWT-shaped tokens, accessToken JSON fields, and password fields before evidence is written."
  add_note_once coverage "MOMO-224 diagnostics collector is best-effort and can emit a directory/tar bundle with markdown summary for server, relay, worker, Centrifugo, macOS, and local-gate evidence when those logs exist."
  add_note_once not_covered "The diagnostics smoke does not require live Docker services or a running macOS app; it verifies bundle tooling/redaction shape only."
}


add_host_runtime_commands() {
  add_backup_commands
  add_note_once coverage "MOMO-565 host-runtime smoke: the live image path is the Rust multi-command image (server-rust/Dockerfile) plus mock-Hermes on reserved ports; the retired Swift multi-command image is no longer a gate subject."
  add_note_once coverage "MOMO-220/MOMO-227 host-runtime smoke: one local momo multi-command image plus mock-Hermes are built, prod compose + internal-smoke overlay boots without source bind mounts, migration one-shot plus idempotent re-run succeeds, Caddy/internal /health returns 200, /v1/agent-runtime/status reports internal-host-mock/mock without provider secret leakage, REST login/message send publishes through OutboxRelay to Centrifugo history, and @김인턴 mock Hermes agent roundtrip publishes agent progress plus final channel message.new."
  add_note_once not_covered "Public TLS/DNS, real registry pull, SOPS production secret injection, production pgBackRest stanza/check/full backup, WAL archive push, and time-target PITR restore remain runtime-unverified(public host)."
}

add_backup_commands() {
  add_cmd_once "legacy logical backup restore smoke" "scripts/verify_backup_restore_rehearsal.sh"
  add_cmd_once "pgBackRest/PITR fail-closed contract and mutation matrix" "scripts/tests/test_pgbackrest_pitr_contract.sh"
  add_cmd_once "PostgreSQL 18 encrypted pgBackRest/WAL/time-target PITR closed loop" 'out="${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/pgbackrest-pitr"; mkdir -p "$out"; chmod 700 "$out"; PITR_E2E_OUT_DIR="$out" scripts/verify_pgbackrest_pitr_e2e.sh'
  add_cmd_once "signed PITR migration entrypoint fail-closed contract" "scripts/tests/test_run_pitr_gated_migrate.sh"
  add_note_once coverage "#1330 backup gate: pinned PostgreSQL 18+pgBackRest and current candidate migrate images run marker A -> encrypted full backup -> post-backup target UTC -> marker B + forced WAL archive -> distinct-volume time-target restore; A=1/B=0, matching system identifier, promoted archive-off target, signed 38-field JSON/Markdown/19-key bindings/current-cipher artifact, candidate migration 68+idempotent 0, and labeled container/volume/network cleanup 0 are required. Focused RED fixtures reject repo/cipher/archive drift, active/same/nonempty restore targets, forged/tampered/expired/foreign proof, current-cipher rotation, local Compose policy bypass, and untrusted migration runner env/argv."
  add_note_once not_covered "Actual NCP live-source attach, first GHCR PostgreSQL image publish/anonymous pull/attestation, S3-compatible object-store credential/TLS round-trip and schedule/retention remain runtime-unverified(public host)."
}

add_runtime_bootstrap_commands() {
  if [ "$BOOTSTRAP_ADDED" -eq 1 ]; then
    return 0
  fi
  # MOMO-316: make up은 `compose up -d --wait`(postgres/centrifugo healthcheck
  # healthy까지 대기), make migrate는 단일 실행 안에서 apply→verify 2패스를 돌아
  # IDEMPOTENCY_OK 마커를 남긴다(기존 migrate 2회 호출과 동일 판정 경로 + 강한 단정).
  if [ "$RUNTIME_GATE_DB" -eq 1 ]; then
    # #4386: the gate-owned DB is already up (add_runtime_gate_db_up_command ran
    # before the env guard). There is no compose stack here, so no `make up` and
    # no Centrifugo running-config check — migrate/verify_rls reach the DB over
    # the loopback port recorded in ENV_FILE.
    :
  else
    add_cmd "docker compose up (--wait healthy)" "make up"
    add_cmd "Centrifugo post-start running-config verification" "bash scripts/ensure_runtime_env.sh"
  fi
  # env 파일/프로파일이 MIGRATE_IDEMPOTENCY_CHECK=0을 품고 있어도 게이트 단정이
  # 조용히 꺼지지 않도록(리뷰 high) env를 강제하고 IDEMPOTENCY_OK 마커를 직접 단정한다.
  add_cmd "migrate apply + idempotency verify (single run)" "out=\"\$(MOMO_AGENT_SEED_MODE=e2e MIGRATE_IDEMPOTENCY_CHECK=1 make migrate 2>&1)\"; status=\$?; printf '%s\n' \"\$out\"; [ \$status -eq 0 ] && printf '%s\n' \"\$out\" | grep -F '[migrate] IDEMPOTENCY_OK second-pass applied=0'"
  BOOTSTRAP_ADDED=1
}

add_runtime_db_commands() {
  add_runtime_bootstrap_commands
  add_cmd "Initial owner migrate-image bootstrap verification (MOMO-561)" "scripts/verify_owner_bootstrap_rust.sh"
  add_cmd "First-owner claim-token bootstrap verification (#1651 / ADR-0166)" "scripts/verify_owner_claim.sh"
  add_cmd "RLS runtime verification" "scripts/verify_rls.sh"
  add_note_once coverage "#1651 / ADR-0166 first-owner claim via scripts/verify_owner_claim.sh: isolated PG18 plus the real Rust/Axum router prove issue → unconsumed login 401 → POST /v1/claim password set → login 200 → reuse 409 → TTL 410 → DB hash-only → server logs omit the raw token, FORCE RLS definer lookup granted to momo_app only. #1673 adds the real momo-migrate MOMO_BOOTSTRAP_CLAIM=1 path (claim-pending owner + owner_claim row) so SELECT INTO ambiguity cannot land behind the route-only cargo test."
  add_cmd "SEC-07 ported claims: roster/channels/join/channel-management/auth/approval/gateway Rust tests on isolated PG18 (#4245)" "scripts/verify_sec07_ported_claims.sh"
  add_cmd "Hosted Agent Port dual-era runtime verification (#1363)" "scripts/verify_agent_port.sh"
  add_note_once coverage "#1363 Hosted Agent Port via scripts/verify_agent_port.sh: isolated PostgreSQL 18 and the real Rust/Axum router verify modern 2026-07-28 plus legacy 2025-11-25 negotiation, agent-only bearer scope/revoke/expiry/FORCE-RLS boundaries, bounded audit provenance, stateless POST-only transport, empty discovery/tool inventory, token/agent/socket-peer abuse axes, zero product writes, and a source-checkout-free deploy-image smoke."
  add_cmd "Hosted agent durable inbox verification (#1365)" "scripts/verify_hosted_agent_inbox.sh"
  add_note_once coverage "#1365 hosted inbox via scripts/verify_hosted_agent_inbox.sh: a verifier-owned pinned PG18 instance proves connection-local ordering, source-reference integrity, opaque bound cursor behavior, current scope/member/profile/channel visibility, append-only/RLS boundaries, rollback, concurrency, and reconnect namespace isolation."
  add_cmd "Agent Port tool surface verification (#1366)" "scripts/verify_agent_port_tools.sh"
  add_cmd "Hosted agent disconnect lifecycle verification (#1367)" "scripts/verify_hosted_disconnect.sh"
  add_cmd "Agent Port OAuth authorization server verification (#1368)" "scripts/verify_agent_port_oauth.sh"
  add_cmd "T3 display attach verification (#1409)" "scripts/verify_display_attach.sh"
  add_note_once coverage "#1409 T3 display attach via scripts/verify_display_attach.sh: a verifier-owned pinned PG18 instance plus the real Rust/Axum router prove the ADR-0165 capability plane as a second KIND of the existing terminal-attach machine rather than a parallel one — a display binding published only by the session's own signing host (human bearer 403, foreign host 403, republish idempotent, a different binding 409, a credentialed or non-wss signalling URL refused before the lock), issuance that is observer-only with controller answered 403 by name and migration 075's CHECK refusing a controllable display row written around the route, fail-closed refusal for a host that does not advertise display_attach (which is also how BYOC is excluded without policy naming a provider) and for a session with no binding, mutual non-substitutability of display and terminal bearers on each other's validate route, remoteDisplayAvailable answered identically by the list, reattach and RETURNING projections beside an unchanged kind-blind observer count and its count-only outbox envelope, and revocation reaching an already-open stream when observation closes, the grantee leaves the channel, or the operator withdraws the host's display advertisement. The signalling half is proved separately and honestly by two local peers in scripts/display_signaling_probe.py (subprotocol, server-vouched capability, an SDP offer with no application m-line, and an input request refused without renegotiation), with a red proof; no CubeSandbox microVM was built or booted, so the producer itself stays runtime-unverified and browser-to-sandbox ICE reachability remains unmeasured (infra/cubesandbox/display-template/README.md)."
  add_note_once coverage "#1368 Agent Port OAuth 2.1 authorization server via scripts/verify_agent_port_oauth.sh: a verifier-owned pinned PG18 instance plus the real Rust/Axum router prove the no-bearer-downgrade spine (every OAuth surface 404 with the flag off; the static-bearer Agent Port path byte-identical with the flag on and off, WWW-Authenticate challenges pinned to frozen literals; static/oauth/refresh/code envelopes non-substitutable because the stored digest covers the whole envelope; migration 074's trigger refusing either credential class on a connection whose auth_mode did not choose it), RFC 9728/8414 metadata that names the operator's issuer and canonical resource under Host/Forwarded spoofing and advertises no DCR, no Client ID Metadata Document, no client secret and no plain PKCE, an authorize endpoint that writes zero rows and refuses an unregistered client or redirect without redirecting, exactly one terminal owner/admin consent decision under duplicate approve/deny with the dedicated agent still paused until the exchange, out-of-ceiling and unrequested scopes refused before any code with bounded secret-free denial audits, the exchange attack matrix (wrong verifier, plain-as-verifier, wrong/unregistered redirect, wrong/absent resource, unknown client, foreign workspace code, unknown grant, expired code) failing closed with code-only bodies, refresh rotation plus code-replay and refresh-reuse each retiring the whole credential family with one audit row, RFC 7009 revocation that is never an existence oracle, an OAuth access credential that is a principal only at /v1/mcp/agent-port with zero mutations on message POST, three gateway verbs and realtime-token REST, and FORCE RLS isolation of authorization requests."
  add_note_once coverage "#1367 hosted disconnect via scripts/verify_hosted_disconnect.sh: a verifier-owned pinned PG18 instance plus the real Rust/Axum router prove the disconnect start as ONE transaction (bearer revoke + cleanup_pending + dedicated agent pause + open gateway job suppression with lease release + per-kind manifest seed + exactly one audit row) with a forced pause failure rolling every effect back; all eight Agent Port tools, the lease verbs holding a handle claimed a moment earlier, the inbox cursor and the foundation request itself closing at once; the #1344 negatives (a connector uninstall never resolving local_plugin_files, an inactive routine staying an observation) and both legal bot dispositions with zero message rows created or deleted; the terminal transition refused while anything required is unresolved, then exactly once and idempotent on replay, with migration 072 refusing a false terminal written around the transition; a reconnect namespace in which the old bearer, sealed lease handle and cursor all keep failing; a disconnect racing a claim leaving one serial outcome with zero claimable jobs and zero leases; an out-of-band credential revoke reconciled fail-closed by the first domain guard and scoped to its own connection so a sibling is untouched; and non-enumerable refusals for ordinary members, foreign workspaces, absent ids and agent bearers."
  add_note_once coverage "#1366 Agent Port tools via scripts/verify_agent_port_tools.sh: a verifier-owned pinned PG18 instance plus the real Rust/Axum router prove the eight thin-binding tools, the connection x token x capability scope intersection across every hosted lifecycle state (connect-only lists and calls nothing), the single momo-messaging write path with client_msg_id idempotency and exactly one outbox row, opaque lease-handle claim/renew/release races, idempotent run event/complete terminal rules with one usage row, non-enumerable unapproved/absent channel refusals, migration 071 outbox-kind and job-run adversarial rejections, the token audience/actor/connection axes, a mixed managed+hosted workspace, and the inactive-hosted fail-closed path that never falls back to a managed provider."
  add_cmd "Huddle lifecycle + LiveKit JWT verification (MOMO-468)" "scripts/verify_huddle_lifecycle.sh"
  add_note_once coverage "HD-1/MOMO-468 huddle lifecycle via scripts/verify_huddle_lifecycle.sh: isolated PG18 plus the real Rust/Axum router, all-four-route 503 fail-closed proof, concurrent single-active start, re-entry history, HS256 600-second video grant, last-leave end, transactional outbox/audit counts, and momo_app FORCE-RLS isolation."
  add_cmd "T3 migration fail-closed repair verification (MOMO-665)" "scripts/verify_t3_migration_repair.sh"
  add_note_once coverage "MOMO-665 via scripts/verify_t3_migration_repair.sh: isolated PostgreSQL 18 proves named 051 host/count failure, repeat failure without repair, 050 delegation through the 049 settlement primitive, successful retry plus runner second-pass idempotency, actual MomoServer health, and an already-applied 049 database with the legacy index accepting idempotent 051."
  add_cmd "Generic agent credential lifecycle verification (#1358)" "scripts/verify_agent_credentials_rust.sh"
  add_note_once coverage "#1358 Rust agent credential lifecycle via scripts/verify_agent_credentials_rust.sh: a fresh pinned PG18 database plus the real Axum router running as momo_app verifies owner/admin issue-list-rotate-revoke, one-time no-store reveal and digest-only persistence, closed/non-default scopes, agent/human/tenant/target fail-closed authorization, expiry and revoke authentication, idempotent revoke audit, no secret-shaped response/audit projection, no-expiry-extension, and serialized concurrent rotation. Its adversarial ownership fixture independently proves high-entropy per-invocation naming and fail-closed cleanup across id, name, label, and create-collision takeovers without deleting a foreign container."
  add_note_once coverage "SEC-07 (#4245): the retired Swift verifiers verify_roster/channel_list/channel_management/join/platform_admin/approval_decision/auth_hardening/hermes_gateway_adapter are gone. Their surviving claims run as Rust PG tests (server-rust/bins/momo-server/tests/sec07_*_pg.rs) via scripts/verify_sec07_ported_claims.sh on an isolated PG18; the per-assertion table lives in the PR body. Not ported (feature absent in Rust, tracked separately): per-member 429 + Retry-After + rate_limit.exceeded audit, auth.logout audit row, REST gateway approval_request/tool_call, /v1/platform/* admin routes."
}

add_runtime_relay_commands() {
  add_runtime_bootstrap_commands
  add_cmd "Rust outbox relay conformance" "cargo test --manifest-path server-rust/Cargo.toml -p momo-relay --test momo_relay_integration relay_conformance_pg::"
  add_cmd "PushRelay signed dispatch runtime verification (MOMO-461, kept for #1255 Rust port)" "scripts/verify_push_relay.sh"
  add_cmd "PushRelay Rust wire contract (SH-10 #1255)" "scripts/tests/test_push_relay_contract.sh"
  add_note_once coverage "MOMO-461 PushRelay via scripts/verify_push_relay.sh: kept through LS-1 (성재 2026-09-07) while the Swift source is retired and #1255 ports the binary to Rust. Env/signing/id-only contract unchanged."
  add_note_once coverage "Outbox relay is the Rust momo-relay binary; Swift OutboxRelay (#2165) is gone. Conformance is cargo test -p momo-relay."
}

add_runtime_host_api_cleanup_command() {
  local label="${1:-Runtime host MomoServer cleanup}"
  add_cmd "$label" 'env_file="${ENV_FILE:-}"; if [ -z "$env_file" ]; then for f in .env.worktree .env infra/.env.example; do if [ -f "$f" ]; then env_file="$f"; break; fi; done; fi; if [ -n "$env_file" ] && [ -f "$env_file" ]; then set -a; . "$env_file"; set +a; fi; . scripts/runtime_process_guard.sh; momo_cleanup_port_listener "${PORT:-8080}" "host runtime API"'
}

add_runtime_agent_cleanup_command() {
  local label="${1:-Runtime agent host process cleanup}"
  add_cmd "$label" 'env_file="${ENV_FILE:-}"; if [ -z "$env_file" ]; then for f in .env.worktree .env infra/.env.example; do if [ -f "$f" ]; then env_file="$f"; break; fi; done; fi; if [ -n "$env_file" ] && [ -f "$env_file" ]; then set -a; . "$env_file"; set +a; fi; export MOMO_RUNTIME_GUARD_REPO_ROOT="$(pwd)"; . scripts/runtime_process_guard.sh; base_port="${PORT:-8080}"; case "$base_port" in ""|*[!0-9]*) base_port=8080 ;; esac; base_hermes_port="${HERMES_PORT:-$((base_port + 3))}"; case "$base_hermes_port" in ""|*[!0-9]*) base_hermes_port=$((base_port + 3)) ;; esac; context_port="${AGENT_CONTEXT_PORT:-$((base_port + 4))}"; context_hermes_port="${AGENT_CONTEXT_HERMES_PORT:-$((base_port + 5))}"; bridge_api="${LOCAL_HERMES_BRIDGE_API_PORT:-$((base_port + 6))}"; momo_cleanup_repo_processes "runtime-agent gate"; momo_cleanup_runtime_ports "runtime-agent gate" "$base_port" "$base_hermes_port" "$context_port" "$context_hermes_port" "$bridge_api"'
}

add_runtime_agent_final_cleanup_command() {
  local label="${1:-Final runtime agent host process cleanup}"
  add_final_cleanup_cmd "$label" 'env_file="${ENV_FILE:-}"; if [ -z "$env_file" ]; then for f in .env.worktree .env infra/.env.example; do if [ -f "$f" ]; then env_file="$f"; break; fi; done; fi; if [ -n "$env_file" ] && [ -f "$env_file" ]; then set -a; . "$env_file"; set +a; fi; export MOMO_RUNTIME_GUARD_REPO_ROOT="$(pwd)"; . scripts/runtime_process_guard.sh; base_port="${PORT:-8080}"; case "$base_port" in ""|*[!0-9]*) base_port=8080 ;; esac; base_hermes_port="${HERMES_PORT:-$((base_port + 3))}"; case "$base_hermes_port" in ""|*[!0-9]*) base_hermes_port=$((base_port + 3)) ;; esac; context_port="${AGENT_CONTEXT_PORT:-$((base_port + 4))}"; context_hermes_port="${AGENT_CONTEXT_HERMES_PORT:-$((base_port + 5))}"; bridge_api="${LOCAL_HERMES_BRIDGE_API_PORT:-$((base_port + 6))}"; momo_cleanup_repo_processes "runtime-agent gate final"; momo_cleanup_runtime_ports "runtime-agent gate final" "$base_port" "$base_hermes_port" "$context_port" "$context_hermes_port" "$bridge_api"'
}

add_runtime_live_commands() {
  add_runtime_bootstrap_commands
  add_note_once not_covered "This profile verifies the repo-local WebSocket protocol helper, not the future SwiftCentrifuge macOS adapter UX or APNs."
}

add_runtime_agent_commands() {
  add_runtime_bootstrap_commands
  add_cmd "AgentWorker fresh DB bootstrap, rollback, and persistent repeat verification" "scripts/verify_agent_worker_bootstrap.sh"
  add_cmd "Agent context verifier bootstrap rollback" "scripts/verify_agent_context_bootstrap.sh"
  add_cmd "Agent live channel verifier bootstrap rollback" "scripts/verify_agent_live_channel_bootstrap.sh"
  add_cmd "Local Hermes bridge verification" "scripts/verify_local_hermes_bridge.sh"
  add_note_once coverage "MOMO-256/MOMO-346 Local Hermes Bridge: scripts/verify_local_hermes_bridge.sh runs the external-hermes verifier against a loopback OpenAI-compatible SSE provider in a marker/OID-owned migrated DB with marker-bound app/worker/relay roles, self-seeds Hermes/#agent-lab, verifies @hermes -> agent_job -> AgentWorker -> durable channel message.new, and enforces the source DB digest unchanged on exit."
  add_note_once coverage "Hermes gateway REST door (bearer scope/rotation/revoke, actor binding, callback/message/usage routes): covered by server-rust/bins/momo-server/tests/sec07_gateway_pg.rs plus agent_port_tools_conformance_pg.rs, run by scripts/verify_sec07_ported_claims.sh (SEC-07 #4245). scripts/verify_hermes_gateway_adapter.sh was retired with the Swift server."
}

add_external_agent_provider_commands() {
  add_cmd "Local Hermes credentialed provider setup boundary" "scripts/verify_local_hermes_credentialed_smoke.sh"
  add_note_once coverage "MOMO-234/MOMO-238 credential boundary: momo app/API/DB/local-gate evidence never receive Codex/OpenAI OAuth tokens or GPT/OpenAI API keys; known Codex/OpenAI credential env vars fail fast and credentials remain provider-owned inside the external runtime host."
  add_note_once coverage "MOMO-238 local-only loopback contract: AGENT_PROVIDER_MODE=external-hermes may use http://127.0.0.1:<port>/v1 or http://localhost:<port>/v1 only with MOMO_ENV=local and AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1; non-loopback HTTP and staging/prod/internal-host loopback fail fast."
  add_note_once coverage "MOMO-257 no-credential behavior: with default local/mock env and no out-of-repo provider env, the wrapper exits successfully with explicit NEEDS_USER_CREDENTIAL/runtime-unverified(external provider credentials) evidence and does not alter deterministic runtime-agent/internal-alpha gates."
  add_note_once not_covered "The default runtime-agent profile remains repo-local mock Hermes only; real provider side effects are covered only by the external-agent-provider opt-in profile."
}

add_internal_alpha_commands() {
  add_static_commands
  add_runtime_env_guard_command
  add_cmd "internal alpha packet directory" 'mkdir -p "${LOCAL_GATE_INTERNAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/internal-alpha-manual}"'
  add_cmd "internal alpha backup restore evidence" 'packet="${LOCAL_GATE_INTERNAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/internal-alpha-manual}"; out="$packet/backup-restore"; mkdir -p "$out"; BACKUP_REHEARSAL_OUT_DIR="$out" scripts/verify_backup_restore_rehearsal.sh'
  add_cmd "internal alpha diagnostics bundle" 'packet="${LOCAL_GATE_INTERNAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/internal-alpha-manual}"; out="$packet/diagnostics"; mkdir -p "$out"; scripts/collect_diagnostics.sh --output-dir "$out" --since 30m'
  add_note_once coverage "MOMO-225 internal alpha combined local gate: creates one PR-ready packet with host-runtime image boot, health, migrate, message, relay, and mock Kim Intern evidence, backup restore rehearsal evidence, and a redacted diagnostics bundle path."
  add_note_once coverage "internal-alpha writes verifier artifacts under a run-specific packet directory below the local gate output directory: internal-alpha-<run-id>/{host-runtime,backup-restore,diagnostics}/, plus the top-level local-gate markdown/log."
  add_note_once not_covered "Public TLS/DNS, real registry pull, SOPS production secret injection, external Hermes staging connectivity, production pgBackRest stanza/check/full backup, WAL archive push, and time-target PITR remain runtime-unverified(public host)."
}

add_local_alpha_commands() {
  add_static_commands
  add_runtime_env_guard_command
  add_cmd "local alpha packet directory" 'mkdir -p "${LOCAL_GATE_LOCAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/local-alpha-manual}"'
  add_cmd "local alpha backup restore evidence" 'packet="${LOCAL_GATE_LOCAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/local-alpha-manual}"; out="$packet/backup-restore"; mkdir -p "$out"; BACKUP_REHEARSAL_OUT_DIR="$out" scripts/verify_backup_restore_rehearsal.sh'
  add_cmd "local alpha diagnostics bundle" 'packet="${LOCAL_GATE_LOCAL_ALPHA_DIR:-${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/local-alpha-manual}"; out="$packet/diagnostics"; mkdir -p "$out"; scripts/collect_diagnostics.sh --output-dir "$out" --since 30m'
  add_note_once coverage "MOMO-237 local-alpha RC gate: creates one local Docker evidence packet with host-runtime image boot/health/migration idempotency/REST message/OutboxRelay publish/mock Kim Intern roundtrip, repo-local backup restore rehearsal, and a redacted diagnostics bundle."
  add_note_once coverage "local-alpha is AWS-free: it uses local Docker, the Rust image path, repo-local mock Hermes, and local diagnostics only. It does not call AWS APIs, create cloud resources, trigger release workflows, or require public DNS/TLS."
  add_note_once not_covered "Public AWS/staging resources, public TLS/DNS, real registry pull, SOPS production secret injection, external Hermes staging connectivity, production pgBackRest stanza/check/full backup, WAL archive push, time-target PITR, notarization, TestFlight, iOS/APNs, and M7 release gate PASS remain out of scope."
}

add_web_commands() {
  # ADR-0183 / #2142: this profile is clients/web (the live SPA).
  add_cmd_once "worktree clean" 'if [ "${LOCAL_GATE_ALLOW_DIRTY:-0}" = "1" ]; then echo "LOCAL_GATE_ALLOW_DIRTY=1; dirty state is recorded but not failed"; git status --short; else test -z "$(git status --porcelain)" || { echo "worktree has uncommitted changes"; git status --short; exit 1; }; fi'
  add_cmd "design pre-flight deps (workspace root typescript)" 'test -d node_modules/typescript || npm ci --no-audit --no-fund'
  add_cmd "design pre-flight discriminators (--selftest)" 'scripts/design_preflight_web.sh --selftest'
  add_cmd "design pre-flight (web 10 + core 3, hard zero)" 'scripts/design_preflight_web.sh'
  add_cmd "legacy-term gate sabotage regression (RED on insert, GREEN on removal; web, core, phone)" 'scripts/tests/test_legacy_term_gate.sh'
  add_cmd "web install (npm ci)" '(cd clients/web && npm ci --no-audit --no-fund)'
  add_cmd "web lint (eslint)" '(cd clients/web && npm run lint)'
  add_cmd "web typecheck (tsc --noEmit)" '(cd clients/web && npm run typecheck)'
  add_cmd "web unit tests (vitest)" '(cd clients/web && npm run test)'
  add_cmd "web build (vite)" '(cd clients/web && npm run build)'
  add_cmd "web dependency license gate (canonical npm roots)" 'out="${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/web-licenses-${LOCAL_GATE_RUN_ID:-manual}.md"; NPM_LICENSE_REPORT="$out" node scripts/check_npm_licenses.mjs && echo "license inventory: $out"'
  # #2181/#2328: gate:csp-deploy needs caddy adapt (PATH caddy or docker).
  # Absent tools print a visible skip line (silent skip forbidden, not RED).
  # Present tools run the gate; failure is RED. RELEASING.md pre-publish
  # does not skip — that checklist is mandatory before dispatch.
  add_cmd "deploy CSP gate (gate:csp-deploy; optional docker/caddy)" "if ! command -v caddy >/dev/null 2>&1 && ! command -v docker >/dev/null 2>&1; then echo '[local-gate] optional-tool skip: gate:csp-deploy — docker and caddy not on PATH (#2181/#2328)'; exit 0; fi; npm --prefix clients/web run gate:csp-deploy"
  add_note_once coverage "#2142 web profile: clients/web npm ci --no-audit --no-fund, lint, typecheck, test, build. License gate uses check_npm_licenses.mjs default roots. #2181/#2328 gate:csp-deploy is an optional-tool step (docker or caddy on PATH to run; both absent → visible skip line, not silent, not RED; present → run, failure RED)."
  add_note_once not_covered "Generated-types, serving smoke, Chromium login smoke, and the Swift OpenAPI pass are retired. gate:csp-deploy is skipped (visible line) when neither docker nor caddy is on PATH — RELEASING.md pre-publish still requires it before dispatch."
}

add_license_commands() {
  # #1225: dependency license gate for the two stacks that actually ship.
  #
  # The SwiftPM license gate retired with the Swift client trees (W-S1 / #1201),
  # so this is now the only dependency license gate in the repo. Audit
  # research/2026-08-10-buzz-audit-A.md measured what the SwiftPM one left
  # uncovered — 644 cargo crates and 1,258 npm packages, i.e. 98.1% of the
  # dependency population, including the MPL-2.0 30 that CONTRIBUTING claimed
  # were rejected fail-closed.
  #
  # Ordering: the regression test runs first. It is seconds long and it is the
  # only step that proves the gate can turn red; if it breaks, a green from the
  # two production checks below means nothing.
  add_cmd_once "license gate regression (red proofs: cargo AGPL inject, MPL removal, npm aim)" 'scripts/tests/test_license_gate.sh'
  add_cmd_once "cargo dependency license gate (server-rust + desktop, deny.toml)" 'scripts/check_cargo_licenses.sh'
  add_cmd_once "npm dependency license gate (clients/web + clients/mobile + packages/momo-core)" 'out="${LOCAL_GATE_OUTPUT_DIR:-${TMPDIR:-/tmp}/momo-local-gate}/npm-licenses-${LOCAL_GATE_RUN_ID:-manual}.md"; NPM_LICENSE_REPORT="$out" node scripts/check_npm_licenses.mjs && echo "license inventory: $out"'
  add_cmd_once "GHCR notice bundle regression (byte-identical + mutation RED)" 'scripts/tests/test_ghcr_notice_bundle.sh'
  add_cmd_once "GHCR notice bundle stale/Dockerfile gate" 'scripts/check_ghcr_notice_bundle.sh'
  add_cmd_once "GHCR notice/debian copyright script syntax" 'bash -n scripts/check_ghcr_notice_bundle.sh scripts/check_debian_copyrights.sh scripts/tests/test_ghcr_notice_bundle.sh && python3 -m py_compile scripts/generate_ghcr_notice_bundle.py'
  add_note_once coverage "#1225 dependency license gate: deny.toml is one policy for both cargo workspaces (server-rust 309 crates + clients/desktop/src-tauri 528, 644 unique third-party) and scripts/check_npm_licenses.mjs applies the same allowlist to the canonical npm trees (workspace root incl. packages/momo-core, clients/web, clients/mobile — 1,750 lockfile entries). SPDX expressions are evaluated before any name matching, so a permissive OR branch (node-forge \"BSD-3-Clause OR GPL-2.0\", r-efi \"MIT OR Apache-2.0 OR LGPL-2.1-or-later\") passes while an AND with a copyleft half fails. scripts/tests/test_license_gate.sh proves red on an injected AGPL-3.0 crate, on removing the reviewed MPL-2.0 allowance (desktop only — the backbone has zero MPL), on an unlicensed first-party workspace package, and proves the npm half reads the canonical trees rather than a retired npm tree."
  add_note_once coverage "#1332 GHCR notice bundle: scripts/generate_ghcr_notice_bundle.py writes legal/generated/GHCR_THIRD_PARTY_NOTICES.txt from server-rust/Cargo.lock + clients/web/package-lock.json (fail-closed on missing SPDX/LICENSE). scripts/check_ghcr_notice_bundle.sh is the attribution-freshness gate (lockfile hashes, committed bytes, Docker COPY of LICENSE/NOTICE/index/bundle). Policy allow/deny stays in the two #1225 checkers — this gate does not widen deny.toml. scripts/tests/test_ghcr_notice_bundle.sh proves byte-identical generation and RED on version drift, license-file deletion, Docker COPY removal, and GPL-as-permissive inventory. PR CI runs scripts/check_ghcr_notice_bundle.sh --stale-only on every PR (alignment job) and scripts/tests/test_ghcr_notice_bundle.sh in its path-selected policy lane (#4696)."
  add_note_once not_covered "#1225 covers licenses only. RUSTSEC advisories (cargo deny check advisories), npm audit, duplicate-crate bans, and source registry pinning are not run. #1332 does not cover desktop/mobile graphs, the Open Source Licenses UI (#35), or legal sufficiency of the Debian OS-layer inventory."
}

add_secrets_commands() {
  # #1236: the executor #1224 was missing. `.gitleaksignore` pins 61 reviewed
  # false positives by fingerprint so one real leak stops being buried; until now
  # nothing ran the scanner that reads it.
  #
  # Ordering matches the license gate: the regression test runs first because it
  # is the only step that proves the gate can turn red. If it breaks, a green
  # from the scan below is indistinguishable from a gate that fires at nothing.
  #
  # Cost, measured on this tree: 0.2s for the regression test, ~2s for the scan
  # (2,046 commits / 43 MB). That is why this group sits in add_static_commands
  # and therefore in every profile, rather than in a lane someone has to choose.
  add_cmd_once "secret gate regression (red proofs: committed credential, absent scanner, baseline aim)" 'scripts/tests/test_secrets_gate.sh'
  add_cmd_once "secret scan over all refs (gitleaks + .gitleaksignore baseline)" 'scripts/check_secrets.sh'
  add_note_once coverage "#1236 secret scan via scripts/check_secrets.sh: gitleaks over every ref (--log-opts --all), with .gitleaksignore applied — the exact command the baseline documents as the range it guarantees. Missing gitleaks fails the gate instead of skipping it, and there is no reviewed-override env: \"skip the secret scan\" is not a reviewable exception. No findings report file is written even in the artifact dir, because a gitleaks JSON report carries the matched values while --redact only covers stdout. scripts/tests/test_secrets_gate.sh proves red on a committed high-entropy credential in a throwaway repository, red on an absent scanner, red on a missing baseline, red on a baseline line whose fingerprint does not match, and green once the real fingerprint is pinned."
  add_note_once not_covered "#1236 covers committed history only. Uncommitted work has no commit and therefore no fingerprint, so the baseline cannot speak about it — the \"worktree clean\" static check is what closes that gap, and gitleaks --no-git/protect are deliberately not run because the commit-scoped baseline does not apply to them (the regression test measures that divergence rather than asserting it). Rule coverage is stock gitleaks: no repo-specific gitleaks.toml exists yet, so a credential shape gitleaks does not know is still invisible."
}


add_m3_dbc_commands() {
  add_static_commands
  add_runtime_env_guard_command
  add_runtime_bootstrap_commands
  add_runtime_host_api_cleanup_command "Cleanup host MomoServer after D/B verifier"
  add_cmd "M3 C approval decision runtime evidence (Rust, SEC-07 #4245)" "scripts/verify_sec07_ported_claims.sh"
  add_runtime_host_api_cleanup_command "Cleanup host MomoServer after C verifier"
  add_note_once coverage "M3 D evidence: repo-local OpenAI-compatible SSE mock emits agent.partial text plus tool_call_name/tool_call_args progress; AgentWorker reconciles to final tool_result/message.new with outbox version equal to message.seq."
  add_note_once coverage "M3 B evidence: AgentWorker reserve/reconcile writes usage_ledger and budget_window, then MomoServer /cost-snapshots exposes the server-owned CostSnapshot projection."
  add_note_once coverage "M3 C evidence: /approvals pending projection, approve/reject, client_decision_id idempotency, conflict, expired click, channel membership guard, audit_log, and resume agent_job durable effects are verified."
  add_note_once coverage "MOMO-020 close-readiness: when this profile passes in the PR evidence, the old staging/Hermes wording can be closed under the MOMO-204 local-gate reinterpretation after review/merge; worker does not close #12."
  add_note_once not_covered "External Hermes/staging provider side effects, M4 Xcode packaging/signing/notary, iOS/APNs, and agent: namespace production presence remain out of scope for MOMO-204."
}

add_docs_extra_commands() {
  add_cmd_once "self-host day-2 contract (#2124)" 'scripts/tests/test_oort_day2.sh'
  add_cmd_once "self-host image day-2 tools (#2346)" 'scripts/tests/test_image_day2_tools.sh'
  add_cmd_once "oort doctor contract (#2124)" 'scripts/tests/test_oort_doctor.sh'
  add_cmd_once "oort doctor outbox verdict (#2264)" 'scripts/tests/test_oort_doctor_outbox.sh'
  add_cmd_once "pgBackRest/PITR fail-closed contract (#2157)" 'scripts/tests/test_pgbackrest_pitr_contract.sh'
  add_cmd_once "public edge contract (#2124)" 'scripts/tests/test_public_edge.sh'
  add_cmd_once "platform template contract — Railway (#2297 · ADR-0184 D5)" 'scripts/tests/test_railway_template.sh'
  add_cmd_once "platform template contract — Fly T1 (SH-11b · ADR-0184 D1/D5)" 'scripts/tests/test_fly_recipe.sh'
  add_cmd_once "huddle media server installer contract (#2799 · ADR-0122 D-H10..D-H17)" 'infra/livekit-udp/tests/test_install.sh --prove-red'
  add_cmd_once "platform template contract — AWS Lightsail/EC2 T1 (SH-11c · #2377 · ADR-0184 D1)" 'scripts/tests/test_aws_recipe.sh'
  add_cmd_once "platform template contract — Cloudflare T3 (SH-11d · #2386 · ADR-0184 D1)" 'scripts/tests/test_cloudflare_recipe.sh'
  add_cmd_once "release manifest drift (#1984)" 'scripts/check_release_manifest.sh'
  add_cmd_once "release manifest contract" 'scripts/tests/test_release_manifest.sh'
  add_cmd_once "ORT own-image digest pin contract (#6012)" 'bash scripts/tests/test_check_ort_own_image.sh'
  # #7141: secret-path contracts run on the PR tier when their inputs change.
  add_cmd_once "worker secret-path deny contract (#7053)" 'bash scripts/tests/test_worker_secret_deny.sh'
  add_cmd_once "self-host agent secret hand-off contract (#7062)" 'bash scripts/tests/test_self_host_agent_secret_handoff.sh'
  # #6339: previously unwired unique contract/unit tests (full tier only; skipped on PR tier).
  add_cmd_once "notifier role SQL grants contract (#2448)" 'bash scripts/tests/test_notifier_role_grants.sh'
  add_cmd_once "self-host local-build upgrade contract (#2260)" 'bash scripts/tests/test_oort_upgrade_localbuild.sh'
  add_cmd_once "local-provider opt-in contract (#2215)" 'bash scripts/tests/test_local_provider_optin.sh'
  add_cmd_once "external-agent-provider docs citations (#2231)" 'bash scripts/tests/test_external_agent_provider_docs.sh'
  add_cmd_once "webhook inbound contract (#1255 / ADR-0115)" 'bash scripts/tests/test_webhook_inbound_contract.sh'
  add_cmd_once "collect_changes & goal_release summary contract (#5053)" 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/momo-pycache" python3 scripts/tests/test_collect_changes.py'
  add_cmd_once "desktop provisioning profile guard (#3025)" 'bash scripts/tests/test_desktop_provisioning_profile.sh'
  add_cmd_once "web image context out-of-tree imports (#3123)" 'bash scripts/tests/test_web_image_context_imports.sh'
  add_cmd_once "official plugin tools/list measurement contract (#3944)" 'node --test scripts/plugins/measure_tools_list.test.mjs'
}

# This preflight is deliberately outside the profile switch. Even the focused
# web/secrets lanes must not create green evidence from a stale or miswired
# canonical local branch; broader static checks remain profile-specific.
add_track_alignment_preflight

case "$PROFILE" in
  docs)
    add_static_commands
    add_docs_extra_commands
    add_note_once coverage "#6289 docs PR tier: always-on core invariants (track alignment, branch skew, worktree clean, all-refs gitleaks scan, diff whitespace, unsafe_code policy, security claims lint, docs command drift, PostgreSQL >=18.6 floor) plus path-matched checks for changed paths against ${DOCS_BASE_DESC:-<base>}. Unmatched checks are recorded under Skipped steps with their path rule and run unconditionally in --profile docs-full (pre-promotion verification and planned nightly)."
    add_note_once not_covered "Steps listed under Skipped steps were not run on this PR tier because no changed path matched their rule; run scripts/local_gate.sh --profile docs-full before promotion or when full-tier coverage is needed. Runtime compose profiles (runtime-db/relay/live/agent) are not run for docs/docs-full."
    ;;
  docs-full)
    add_static_commands
    add_docs_extra_commands
    add_note_once coverage "#6289 docs-full full tier: unconditional static docs/CI validation plus SH day-2/doctor/public-edge tests (#2124; harnesses run here, docker missing is RED), oort dispatcher/lib bash -n + shellcheck in the static block (#2124), in-image T2 doctor/backup tools (#2346/#2347: PGDG postgresql-client-18 + python3=3.11.* json; runs scripts/tests/test_image_day2_tools.sh which docker-builds server-rust/Dockerfile when MOMO_RUST_IMAGE is unset; docker missing is RED, not an optional-tool skip), the pgBackRest/PITR fail-closed contract live run (#2157: scripts/tests/test_pgbackrest_pitr_contract.sh in this arm, docker missing is RED via the same command -v docker / docker info guard as day-2/doctor, not bash -n only; the encrypted closed-loop e2e stays on the backup profile), the Railway platform template contract (#2297: railway.json services/digest pin, --railway key-set equality, Caddyfile.railway caddy adapt + 403 order, public-edge contract on the Caddyfile.railway fixture root), the AWS T1 recipe contract (#2377: prevent_destroy, ports {22,80,443}, Budgets, data-root /data/docker; terraform fmt/validate when terraform is installed, otherwise a visible optional-tool skip line), the Fly T1 recipe contract (SH-11b), the Cloudflare T3 edge recipe contract (SH-11d: loopback ingress, catch-all 404, no quick-tunnel, Mode B --public-origin, approval section), the release-manifest contract harness, and the live scripts/check_release_manifest.sh run against committed releases/latest.json (#1984; no-arg mode, not bash -n only)."
    add_note_once not_covered "Runtime compose profiles (runtime-db/relay/live/agent) are not run for docs-full profile. The in-image day-2 proof is not wired into profile all (all only bash -n's test_image_day2_tools.sh); --auto on server-rust/Dockerfile selects docs so the proof actually runs. terraform apply on an operator AWS account is not part of this profile (SH-11c approval points 1–5)."
    ;;
  diagnostics)
    add_static_commands
    add_diagnostics_commands
    ;;
  host-runtime)
    add_static_commands
    add_host_runtime_commands
    ;;
  backup)
    add_static_commands
    add_backup_commands
    ;;
  local-alpha)
    add_local_alpha_commands
    ;;
  internal-alpha)
    add_internal_alpha_commands
    ;;
  runtime-db)
    add_static_commands
    add_runtime_gate_db_up_command
    add_runtime_env_guard_command
    add_runtime_db_commands
    ;;
  runtime-relay)
    add_static_commands
    add_runtime_env_guard_command
    add_runtime_relay_commands
    ;;
  runtime-live)
    add_static_commands
    add_runtime_env_guard_command
    add_runtime_live_commands
    ;;
  runtime-agent)
    add_static_commands
    add_runtime_env_guard_command
    add_runtime_agent_cleanup_command "Pre-clean runtime agent host processes"
    add_runtime_agent_commands
    add_runtime_agent_final_cleanup_command "Cleanup runtime agent host processes"
    ;;
  external-agent-provider)
    add_static_commands
    add_runtime_env_guard_command
    add_external_agent_provider_commands
    ;;
  m3-dbc)
    add_m3_dbc_commands
    ;;
  web)
    add_openapi_commands
    add_web_commands
    ;;
  license)
    add_static_commands
    add_license_commands
    ;;
  secrets)
    # Deliberately without add_static_commands: this is the ~3s standalone lane
    # for "did I just commit a credential", and the same two steps already run
    # inside every other profile through the static block.
    add_secrets_commands
    add_note_once not_covered "The secrets profile runs the secret scan alone. It is not a substitute for a profile gate — no build, no docs/CI validation, no runtime evidence."
    ;;
  all)
    add_static_commands
    add_backup_commands
    add_runtime_env_guard_command
    add_license_commands
    add_host_runtime_commands
    add_runtime_db_commands
    add_runtime_host_api_cleanup_command "Cleanup host MomoServer after runtime DB verifiers"
    add_runtime_relay_commands
    add_runtime_host_api_cleanup_command "Cleanup host MomoServer after relay verifier"
    add_runtime_agent_cleanup_command "Pre-clean runtime agent host processes"
    add_runtime_agent_commands
    add_runtime_agent_final_cleanup_command "Cleanup runtime agent host processes after agent verifier"
    add_note_once not_covered "Realtime WebSocket live subscribe is isolated in scripts/local_gate.sh --profile runtime-live because it starts host API/relay processes plus a compose-network api proxy for Centrifugo subscribe callbacks."
    ;;
esac

if [ "${#CMD_STRINGS[@]}" -eq 0 ]; then
  echo "no commands planned for profile: $PROFILE" >&2
  exit 1
fi

if [ "$LIST_ONLY" -eq 1 ]; then
  echo "momo local gate (plan only: --list)"
  echo "profile: $PROFILE"
  if [ -n "$GATE_DOCS_TIER" ]; then
    echo "tier: $GATE_DOCS_TIER"
    if [ "$GATE_DOCS_TIER" = "pr" ]; then
      if [ "$DOCS_PATH_FILTER_MODE" = "active" ]; then
        echo "path_filter: active (base: $DOCS_BASE_DESC, changed_paths: ${#DOCS_CHANGED_FILES[@]})"
        if [ "${#DOCS_CHANGED_FILES[@]}" -eq 0 ]; then
          echo "warning: 0 changed paths detected against $DOCS_BASE_DESC (only always-on core steps will run; verify base ref if unexpected)"
        fi
      else
        echo "path_filter: fail-closed (base: $DOCS_BASE_DESC, reason: $DOCS_FAIL_CLOSED_REASON)"
      fi
      echo "changed_paths:"
      if [ "${#DOCS_CHANGED_FILES[@]}" -eq 0 ]; then
        echo "  - (none)"
      else
        for changed_p in "${DOCS_CHANGED_FILES[@]}"; do
          printf '  - %s\n' "${changed_p//$'\n'/\\n}"
        done
      fi
    else
      echo "path_filter: disabled (full tier)"
    fi
  else
    echo "tier: standard"
  fi
  echo "planned_count: ${#CMD_STRINGS[@]}"
  echo "skipped_count: ${#SKIPPED_LABELS[@]}"
  echo
  echo "planned commands:"
  local_i=0
  while [ "$local_i" -lt "${#CMD_STRINGS[@]}" ]; do
    printf '  %02d. %s: %s\n' "$((local_i + 1))" "${CMD_LABELS[$local_i]}" "${CMD_STRINGS[$local_i]}"
    local_i=$((local_i + 1))
  done
  if [ "${#SKIPPED_LABELS[@]}" -gt 0 ]; then
    echo
    echo "skipped commands:"
    skip_i=0
    while [ "$skip_i" -lt "${#SKIPPED_LABELS[@]}" ]; do
      printf '  - %s: %s\n' "${SKIPPED_LABELS[$skip_i]}" "${SKIPPED_REASONS[$skip_i]}"
      skip_i=$((skip_i + 1))
    done
  fi
  exit 0
fi

RUNTIME_COMPOSE_PROFILE=0
RUNTIME_COMPOSE_PREEXISTING=0
case "$PROFILE" in
  runtime-db|runtime-relay|runtime-live|runtime-agent|all|m3-dbc)
    # all/m3-dbc included: they run the same `make up` bootstrap and
    # are Docker-heavy — the incident class this guard exists for.
    RUNTIME_COMPOSE_PROFILE=1
    ;;
esac

if [ "$RUNTIME_COMPOSE_PROFILE" -eq 1 ]; then
  if LOAD_1M="$(local_gate_load_1m)"; then
    if awk -v load="$LOAD_1M" 'BEGIN { exit !(load > 12) }'; then
      if [ "${LOCAL_GATE_FORCE:-0}" != "1" ]; then
        echo "WARNING: host load(1min) is $LOAD_1M (> 12); refusing to start $PROFILE." >&2
        echo "Wait for host load to fall, or confirm the override with LOCAL_GATE_FORCE=1." >&2
        exit 1
      fi
      echo "WARNING: LOCAL_GATE_FORCE=1 set; continuing despite host load(1min) $LOAD_1M (> 12)." >&2
    fi
  else
    echo "WARNING: unable to read host load(1min); continuing without the load guard." >&2
  fi
fi

mkdir -p "$OUT_DIR" || exit 1
STAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
START_ISO="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

RUN_NANOS="$(
  python3 - <<'PY' 2>/dev/null || date -u +"%s000000000"
import time
print(time.time_ns())
PY
)"
WORKTREE_HASH="$(
  printf '%s' "$REPO_ROOT" | shasum -a 256 2>/dev/null | awk '{ print substr($1, 1, 12) }'
)"
if [ "$WORKTREE_HASH" = "" ]; then
  WORKTREE_HASH="$(printf '%s' "$REPO_ROOT" | cksum | awk '{ print $1 }')"
fi
RUN_RANDOM="$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -d '-' | cut -c1-12)"
if [ "$RUN_RANDOM" = "" ]; then
  RUN_RANDOM="$(LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom 2>/dev/null | head -c 12)"
fi
if [ "$RUN_RANDOM" = "" ]; then
  RUN_RANDOM="$(date -u +"%s")"
fi
RUN_ID="${STAMP}-pid$$-ns${RUN_NANOS}-wt${WORKTREE_HASH}-r${RUN_RANDOM}"
LOG_FILE="$OUT_DIR/local-gate-${PROFILE}-${RUN_ID}.log"
EVIDENCE_FILE="$OUT_DIR/local-gate-${PROFILE}-${RUN_ID}.md"
MANIFEST_FILE="$OUT_DIR/local-gate-${PROFILE}-${RUN_ID}.sha256"
RUN_ARTIFACT_DIR="$OUT_DIR/artifacts-${RUN_ID}"
mkdir -p "$RUN_ARTIFACT_DIR" || exit 1
export LOCAL_GATE_OUTPUT_DIR="$RUN_ARTIFACT_DIR"
export LOCAL_GATE_RUN_ID="$RUN_ID"
export LOCAL_GATE_LOCAL_ALPHA_DIR="$RUN_ARTIFACT_DIR/local-alpha-${RUN_ID}"
export LOCAL_GATE_INTERNAL_ALPHA_DIR="$RUN_ARTIFACT_DIR/internal-alpha-${RUN_ID}"
export MOMO_RUNTIME_GUARD_REPO_ROOT="$REPO_ROOT"
RUNTIME_COMPOSE_STARTED=0
# #4386: runtime-db bootstrap on a gate-owned PG18 with a host-reachable loopback
# port instead of `make up` + `make migrate`. scripts/gate_runtime_db.sh writes the
# env file; run_cmd exports ENV_FILE to it right after that step passes, so every
# later step that reads ENV_FILE (ensure_runtime_env.sh, make migrate, verify_rls.sh,
# the agent bootstrap verifiers) sees the database this gate started, while the
# static steps before it keep the caller's environment untouched. A caller-supplied
# ENV_FILE is replaced from then on, not merged: it would name a database this gate
# did not start.
RUNTIME_GATE_DB_ENV_FILE="$RUN_ARTIFACT_DIR/runtime-db.env"
case "$PROFILE" in
  local-alpha|internal-alpha|runtime-db|runtime-relay|runtime-live|runtime-agent|external-agent-provider|m3-dbc|all)
    # shellcheck source=scripts/runtime_process_guard.sh
    . "$REPO_ROOT/scripts/runtime_process_guard.sh"
    if ! momo_guard_begin_gate_run "$RUN_ID" >/dev/null; then
      echo "failed to create runtime process ownership marker" >&2
      exit 1
    fi

    # shellcheck disable=SC2329 # invoked indirectly by EXIT trap
    local_gate_emergency_cleanup() {
      local original_rc=$?
      trap - EXIT INT TERM
      if [ "$RUNTIME_COMPOSE_STARTED" -eq 1 ] && [ "$KEEP_STACK" -eq 0 ] && [ "${RUNTIME_COMPOSE_PREEXISTING:-0}" -eq 0 ]; then
        echo "local gate: taking down runtime Compose stack" | tee -a "$LOG_FILE"
        if ! bash -lc "make down" 2>&1 | tee -a "$LOG_FILE"; then
          echo "WARNING: runtime Compose teardown failed; run 'make down' manually." | tee -a "$LOG_FILE" >&2
        fi
      elif [ "$RUNTIME_COMPOSE_STARTED" -eq 1 ] && [ "${RUNTIME_COMPOSE_PREEXISTING:-0}" -eq 1 ]; then
        echo "local gate: pre-existing Compose stack retained (not started by this gate)" | tee -a "$LOG_FILE"
      elif [ "$RUNTIME_COMPOSE_STARTED" -eq 1 ]; then
        echo "local gate: --keep-stack set; runtime Compose stack retained" | tee -a "$LOG_FILE"
      fi
      if [ "$RUNTIME_GATE_DB" -eq 1 ] && [ "$KEEP_STACK" -eq 0 ]; then
        bash "$REPO_ROOT/scripts/gate_runtime_db.sh" down 2>&1 | tee -a "$LOG_FILE" || true
      fi
      if momo_guard_validate_marker "${MOMO_GATE_RUN_MARKER:-}"; then
        momo_cleanup_gate_marker "$MOMO_GATE_RUN_MARKER" "local gate emergency cleanup" || true
      fi
      exit "$original_rc"
    }
    trap local_gate_emergency_cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    ;;
esac

{
  echo "momo local gate"
  echo "profile: $PROFILE"
  if [ -n "$GATE_DOCS_TIER" ]; then
    echo "tier: $GATE_DOCS_TIER"
    if [ "$GATE_DOCS_TIER" = "pr" ]; then
      if [ "$DOCS_PATH_FILTER_MODE" = "active" ]; then
        echo "path_filter: active (base: $DOCS_BASE_DESC, changed_paths: ${#DOCS_CHANGED_FILES[@]}, skipped: ${#SKIPPED_LABELS[@]})"
        if [ "${#DOCS_CHANGED_FILES[@]}" -eq 0 ]; then
          echo "warning: 0 changed paths detected against $DOCS_BASE_DESC (only always-on core steps will run; verify base ref if unexpected)"
        fi
      else
        echo "path_filter: fail-closed (base: $DOCS_BASE_DESC, reason: $DOCS_FAIL_CLOSED_REASON)"
      fi
    else
      echo "path_filter: disabled (full tier)"
    fi
  fi
  echo "run_id: $RUN_ID"
  echo "repo: $REPO_ROOT"
  echo "started_at_utc: $STAMP"
  echo "log: $LOG_FILE"
  echo "evidence: $EVIDENCE_FILE"
  echo
  echo "planned commands:"
  local_i=0
  while [ "$local_i" -lt "${#CMD_STRINGS[@]}" ]; do
    printf '  %02d. %s: %s\n' "$((local_i + 1))" "${CMD_LABELS[$local_i]}" "${CMD_STRINGS[$local_i]}"
    local_i=$((local_i + 1))
  done
  if [ "${#SKIPPED_LABELS[@]}" -gt 0 ]; then
    echo
    echo "skipped commands (${#SKIPPED_LABELS[@]}):"
    skip_i=0
    while [ "$skip_i" -lt "${#SKIPPED_LABELS[@]}" ]; do
      printf '  - %s: %s\n' "${SKIPPED_LABELS[$skip_i]}" "${SKIPPED_REASONS[$skip_i]}"
      skip_i=$((skip_i + 1))
    done
  fi
  echo
} | tee "$LOG_FILE"

FAILED_INDEX=-1
FAILED_CODE=0

run_cmd() {
  local index="$1"
  local label="${CMD_LABELS[$index]}"
  local command="${CMD_STRINGS[$index]}"
  local code

  {
    echo
    echo "==> [$((index + 1))/${#CMD_STRINGS[@]}] $label"
    echo "\$ $command"
  } | tee -a "$LOG_FILE"

  set +e
  if [ "$label" = "docker compose up (--wait healthy)" ] && [ "$RUNTIME_COMPOSE_PROFILE" -eq 1 ]; then
    # Review #439 M1: a stack that was ALREADY running before this gate (e.g.
    # the momo_main dogfood stack when running from the main checkout) must
    # not be torn down by our EXIT trap — we only own what we started.
    # Resolve the project exactly like the Makefile does (ENV_FILE chain),
    # because a bare `docker compose ps` would ignore .env.worktree.
    gate_env_file=""
    for f in .env.worktree .env infra/.env.example; do
      [ -f "$f" ] && { gate_env_file="$f"; break; }
    done
    gate_project=""
    if [ -n "$gate_env_file" ]; then
      gate_project="$(grep -E '^COMPOSE_PROJECT_NAME=' "$gate_env_file" | tail -1 | cut -d= -f2)"
    fi
    if [ -n "$gate_project" ] && docker ps -q --filter "label=com.docker.compose.project=$gate_project" 2>/dev/null | grep -q .; then
      echo "local gate: Compose project '$gate_project' pre-exists this gate run; teardown will be skipped (not owned by this gate)" | tee -a "$LOG_FILE"
      RUNTIME_COMPOSE_PREEXISTING=1
    fi
    # Mark before invoking `make up`: an interrupted/partially successful Compose
    # start still needs the same EXIT-trap teardown as a completed bootstrap.
    RUNTIME_COMPOSE_STARTED=1
  fi
  # Login shells rewrite PATH from the user profile. On this host that
  # replaces fnm node 24 with Homebrew node 26, and vitest/jsdom then
  # reports localStorage as undefined (82 red, same files every time).
  # Re-apply the invoking PATH so gate steps see the same node as a
  # direct `npm --prefix clients/web run test` (#2142 R2).
  bash -lc "PATH=$(printf %q "$PATH"); $command" 2>&1 | tee -a "$LOG_FILE"
  code=${PIPESTATUS[0]}
  set +e

  if [ "$code" -eq 0 ]; then
    CMD_STATUS[index]="pass"
    echo "PASS: $label" | tee -a "$LOG_FILE"
    if [ "$RUNTIME_GATE_DB" -eq 1 ] && [ "$label" = "$RUNTIME_GATE_DB_UP_LABEL" ]; then
      if [ -n "${ENV_FILE:-}" ] && [ "$ENV_FILE" != "$RUNTIME_GATE_DB_ENV_FILE" ]; then
        echo "local gate: replacing caller ENV_FILE with the gate-owned runtime DB env for the remaining steps" | tee -a "$LOG_FILE" >&2
      fi
      export ENV_FILE="$RUNTIME_GATE_DB_ENV_FILE"
    fi
  else
    CMD_STATUS[index]="fail"
    FAILED_INDEX="$index"
    FAILED_CODE="$code"
    echo "FAIL: $label (exit $code)" | tee -a "$LOG_FILE"
    return "$code"
  fi
}

run_final_cleanup_cmd() {
  local index="$1"
  local label="${FINAL_CLEANUP_LABELS[$index]}"
  local command="${FINAL_CLEANUP_STRINGS[$index]}"
  local code

  {
    echo
    echo "==> [final-cleanup $((index + 1))/${#FINAL_CLEANUP_STRINGS[@]}] $label"
    echo "\$ $command"
  } | tee -a "$LOG_FILE"

  set +e
  bash -lc "PATH=$(printf %q "$PATH"); $command" 2>&1 | tee -a "$LOG_FILE"
  code=${PIPESTATUS[0]}
  set +e

  if [ "$code" -eq 0 ]; then
    FINAL_CLEANUP_STATUS[index]="pass"
    echo "PASS: $label" | tee -a "$LOG_FILE"
  else
    FINAL_CLEANUP_STATUS[index]="fail"
    echo "FAIL: $label (exit $code)" | tee -a "$LOG_FILE"
    if [ "$FAILED_INDEX" -eq -1 ]; then
      FAILED_INDEX=-2
      FAILED_CODE="$code"
    fi
    return "$code"
  fi
}

# #5606: leftover check — snapshot before the first step, report after the final
# cleanup; one line each in the log, the report line also in the evidence. Warn-only,
# never a failure. The scope is pinned here so a caller's LEFTOVER_* cannot narrow or
# widen it: containers/volumes carrying this run's labels (the gate-owned runtime DB,
# and test containers labelled com.momo.gate-run=$LOCAL_GATE_RUN_ID) plus this
# worktree's .tmp-* sandboxes. Names and the shared TMPDIR are left out: every lane
# uses them. Each docker call is bounded (background + exact-PID TERM/KILL); the
# secrets profile does not talk to docker at all.
LEFTOVER_STATE="$RUN_ARTIFACT_DIR/leftover-snapshot.txt"
LEFTOVER_LINE=""
LEFTOVER_USE_DOCKER=1
[ "$PROFILE" = "secrets" ] && LEFTOVER_USE_DOCKER=0
run_leftover_check() {
  LEFTOVER_NAMES="" LEFTOVER_LABELS="com.momo.gate-runtime-db=$RUN_ID com.momo.gate-run=$RUN_ID" \
    LEFTOVER_TMP_GLOBS="$REPO_ROOT/.tmp-*" LEFTOVER_DOCKER="$LEFTOVER_USE_DOCKER" LEFTOVER_DOCKER_TIMEOUT=10 \
    bash "$REPO_ROOT/scripts/lib/leftover_check.sh" "$1" "$LEFTOVER_STATE" 2>/dev/null | head -n 1
}
run_leftover_check snapshot | tee -a "$LOG_FILE" || true

idx=0
while [ "$idx" -lt "${#CMD_STRINGS[@]}" ]; do
  if ! run_cmd "$idx"; then
    break
  fi
  idx=$((idx + 1))
done

if [ "${#FINAL_CLEANUP_STRINGS[@]}" -gt 0 ]; then
  idx=0
  while [ "$idx" -lt "${#FINAL_CLEANUP_STRINGS[@]}" ]; do
    run_final_cleanup_cmd "$idx" || true
    idx=$((idx + 1))
  done
fi

if [ "$KEEP_STACK" -eq 1 ]; then
  LEFTOVER_LINE="leftover-check: skipped (--keep-stack keeps the stack on purpose)"
else
  LEFTOVER_LINE="$(run_leftover_check report)" || true
fi
[ -n "$LEFTOVER_LINE" ] || LEFTOVER_LINE="leftover-check: no result (helper did not run)"
{
  echo
  echo "$LEFTOVER_LINE"
} | tee -a "$LOG_FILE"

END_STAMP="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
BRANCH="$(git branch --show-current 2>/dev/null || echo detached)"
DIRTY_COUNT="$(git status --porcelain 2>/dev/null | wc -l | tr -d '[:space:]')"
MACHINE="$(hostname 2>/dev/null || echo unknown)"
OS_INFO="$(sw_vers -productVersion 2>/dev/null || uname -sr)"
SWIFT_INFO="$(swift --version 2>/dev/null | head -n 1 || echo 'swift unavailable')"
XCODE_INFO="$(xcodebuild -version 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]*$//' || echo 'xcodebuild unavailable')"
DOCKER_INFO="$(docker --version 2>/dev/null || echo 'docker unavailable')"
if command -v psql >/dev/null 2>&1; then
  PSQL_INFO="$(psql --version 2>/dev/null || echo 'psql unavailable')"
elif [ -x /opt/homebrew/opt/libpq/bin/psql ]; then
  PSQL_INFO="$(/opt/homebrew/opt/libpq/bin/psql --version 2>/dev/null || echo 'psql unavailable')"
else
  PSQL_INFO="psql unavailable"
fi

if [ "$FAILED_INDEX" -eq -1 ]; then
  RESULT="PASS"
else
  RESULT="FAIL"
fi

write_evidence() {
  local out="$1"
  {
    echo "## Local Gate"
    echo "- Result: $RESULT"
    echo "- Profile: \`$PROFILE\`"
    if [ -n "$GATE_DOCS_TIER" ]; then
      if [ "$GATE_DOCS_TIER" = "pr" ]; then
        if [ "$DOCS_PATH_FILTER_MODE" = "active" ]; then
          echo "- Gate tier: \`pr\` (base: \`$DOCS_BASE_DESC\`, path filter: \`active\`, changed paths: \`${#DOCS_CHANGED_FILES[@]}\`, planned: \`${#CMD_STRINGS[@]}\`, skipped: \`${#SKIPPED_LABELS[@]}\`)"
          if [ "${#DOCS_CHANGED_FILES[@]}" -eq 0 ]; then
            echo "- Warning: 0 changed paths detected against \`$DOCS_BASE_DESC\` — only always-on core steps ran (check \`LOCAL_GATE_BASE_REF\` / branch base if this was unintended)."
          fi
        else
          echo "- Gate tier: \`pr\` (path filter: \`fail-closed\` — full step set executed; reason: $DOCS_FAIL_CLOSED_REASON; planned: \`${#CMD_STRINGS[@]}\`, skipped: \`0\`)"
        fi
      else
        echo "- Gate tier: \`full\` (unconditional full tier; planned: \`${#CMD_STRINGS[@]}\`, skipped: \`0\`)"
      fi
    fi
    if [ "$AUTO_MODE" -eq 1 ]; then
      echo "- Auto profile selection (--auto):"
      echo "  - base: $AUTO_BASE_DESC"
      echo "  - suggested: \`$AUTO_SUGGESTED\`"
      if [ "$PROFILE_EXPLICIT" -eq 1 ]; then
        echo "  - applied: \`$PROFILE\` (explicit --profile overrides --auto)"
      else
        echo "  - applied: \`$PROFILE\`"
      fi
      echo "  - path mapping reasons:"
      for note in "${AUTO_REASONS[@]:-}"; do
        [ -n "$note" ] && echo "    - $note"
      done
    fi
    echo "- Started: $START_ISO"
    echo "- Finished: $END_STAMP"
    echo "- Run ID: \`$RUN_ID\`"
    echo "- Commit: \`$COMMIT\`"
    echo "- Branch: \`$BRANCH\`"
    echo "- Worktree: \`$REPO_ROOT\`"
    echo "- Dirty files: \`$DIRTY_COUNT\`"
    echo "- Evidence markdown: \`$EVIDENCE_FILE\`"
    echo "- Evidence log: \`$LOG_FILE\`"
    echo "- Evidence sha256 manifest: \`$MANIFEST_FILE\`"
    echo "- Run artifact directory: \`$RUN_ARTIFACT_DIR\`"
    if [ -n "${MOMO_GATE_SKIP_SKEW:-}" ]; then
      skew_reason="$(printf '%s' "$MOMO_GATE_SKIP_SKEW" | tr '\r\n' '  ' | sed 's/`/'\''/g; s/^[[:space:]]*//; s/[[:space:]]*$//')"
      echo "- Branch-skew override: \`$skew_reason\`"
    else
      echo "- Branch-skew upstream: \`${MOMO_GATE_SKEW_REF:-origin/main}\` (enforced)"
    fi
    echo "- Machine/toolchain:"
    echo "  - Host: \`$MACHINE\`"
    echo "  - OS: \`$OS_INFO\`"
    echo "  - Swift: \`$SWIFT_INFO\`"
    echo "  - Xcode: \`$XCODE_INFO\`"
    echo "  - Docker: \`$DOCKER_INFO\`"
    echo "  - psql: \`$PSQL_INFO\`"
    echo "- Commands:"
    local i=0
    while [ "$i" -lt "${#CMD_STRINGS[@]}" ]; do
      case "${CMD_STATUS[$i]}" in
        pass) marker="[x]" ;;
        fail) marker="[ ]" ;;
        *) marker="[ ]" ;;
      esac
      echo "  - $marker \`${CMD_STRINGS[$i]}\`"
      i=$((i + 1))
    done
    if [ -n "$GATE_DOCS_TIER" ]; then
      if [ "${#SKIPPED_LABELS[@]}" -gt 0 ]; then
        echo "- Skipped steps (${#SKIPPED_LABELS[@]}, tier \`$GATE_DOCS_TIER\`):"
        local skip_i=0
        while [ "$skip_i" -lt "${#SKIPPED_LABELS[@]}" ]; do
          echo "  - \`${SKIPPED_LABELS[$skip_i]}\` — ${SKIPPED_REASONS[$skip_i]}"
          skip_i=$((skip_i + 1))
        done
      elif [ "$DOCS_PATH_FILTER_MODE" = "fail-closed" ]; then
        echo "- Skipped steps: none (fail-closed: $DOCS_FAIL_CLOSED_REASON)"
      else
        echo "- Skipped steps: none"
      fi
    fi
    if [ "${#FINAL_CLEANUP_STRINGS[@]}" -gt 0 ]; then
      echo "- Final cleanup:"
      local cleanup_i=0
      while [ "$cleanup_i" -lt "${#FINAL_CLEANUP_STRINGS[@]}" ]; do
        case "${FINAL_CLEANUP_STATUS[$cleanup_i]}" in
          pass) marker="[x]" ;;
          fail) marker="[ ]" ;;
          *) marker="[ ]" ;;
        esac
        echo "  - $marker \`${FINAL_CLEANUP_STRINGS[$cleanup_i]}\`"
        cleanup_i=$((cleanup_i + 1))
      done
    fi
    echo "- Leftover check (#5606, warn-only): ${LEFTOVER_LINE#leftover-check: }"
    echo "- Runtime coverage:"
    if [ "${#RUNTIME_COVERAGE[@]}" -eq 0 ]; then
      echo "  - None declared."
    else
      for note in "${RUNTIME_COVERAGE[@]}"; do
        echo "  - $note"
      done
    fi
    echo "- Not covered:"
    if [ "${#NOT_COVERED[@]}" -eq 0 ]; then
      echo "  - None."
    else
      for note in "${NOT_COVERED[@]}"; do
        echo "  - $note"
      done
    fi
    if [ "$FAILED_INDEX" -ne -1 ]; then
      if [ "$FAILED_INDEX" -eq -2 ]; then
        echo "- Failed command: \`final cleanup\`"
      else
        echo "- Failed command: \`${CMD_STRINGS[$FAILED_INDEX]}\`"
      fi
      echo "- Failed exit code: \`$FAILED_CODE\`"
    fi
    if [ "$PROFILE" = "local-alpha" ] || [ "$PROFILE" = "internal-alpha" ]; then
      if [ "$PROFILE" = "local-alpha" ]; then
        packet_label="Local alpha artifact packet"
        packet_dir="$LOCAL_GATE_LOCAL_ALPHA_DIR"
      else
        packet_label="Internal alpha artifact packet"
        packet_dir="$LOCAL_GATE_INTERNAL_ALPHA_DIR"
      fi
      echo "- ${packet_label}:"
      echo "  - packet: \`${packet_dir}\`"
      for artifact_dir in host-runtime backup-restore diagnostics; do
        path="$packet_dir/$artifact_dir"
        if [ -d "$path" ]; then
          echo "  - ${artifact_dir}: \`$path\`"
          find "$path" -maxdepth 2 -type f \( -name '*.md' -o -name '*.json' -o -name '*.log' -o -name '*.tar.gz' \) 2>/dev/null \
            | sort \
            | tail -n 20 \
            | sed 's/^/    - `/' \
            | sed 's/$/`/'
        else
          echo "  - ${artifact_dir}: not created"
        fi
      done
    fi
  } > "$out"
}

write_evidence "$EVIDENCE_FILE"

{
  echo
  echo "==> evidence markdown"
  cat "$EVIDENCE_FILE"
} | tee -a "$LOG_FILE"

scripts/write_sha256_manifest.sh "$MANIFEST_FILE" "$EVIDENCE_FILE" "$LOG_FILE" "$RUN_ARTIFACT_DIR"

echo
echo "Evidence file: $EVIDENCE_FILE"
echo "Log file: $LOG_FILE"
echo "SHA256 manifest: $MANIFEST_FILE"

if [ "$FAILED_INDEX" -ne -1 ]; then
  exit "$FAILED_CODE"
fi

exit 0
