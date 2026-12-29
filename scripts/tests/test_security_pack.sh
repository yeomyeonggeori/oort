#!/usr/bin/env bash
# #4241 SEC-03: scripts/security_pack.sh lint 의 음성 대조. 진짜 레포 선택 목록은 초록이어야 하고,
# 임시 트리에 만든 깨진 선택 7종은 각각 빨강이며 **의도한 이유 문구**로 빨강이어야 한다.
set -euo pipefail
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
PACK="$REPO_ROOT/scripts/security_pack.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

"$PACK" lint >/dev/null || fail "진짜 선택 목록 lint 가 빨강"
# 진짜 선택 목록이 6개 영역 전부 + 28개 이상을 갖는다(빈 선택 초록 방지).
[ "$("$PACK" list | wc -l | tr -d ' ')" -ge 20 ] || fail "선택 타깃이 20개 미만"

# 임시 트리: 크레이트 하나, 시험 파일 둘(하나는 #[ignore] 없음).
mk_tree() {
  local r="$1"
  mkdir -p "$r/server-rust/crates/fake/tests" "$r/infra/security-pack"
  printf '[package]\nname = "fake"\n' > "$r/server-rust/crates/fake/Cargo.toml"
  printf '#[tokio::test]\n#[ignore]\nasync fn a() {}\n' > "$r/server-rust/crates/fake/tests/good_pg.rs"
  printf '#[tokio::test]\nasync fn a() {}\n' > "$r/server-rust/crates/fake/tests/noignore_pg.rs"
}
full_sel() {
  printf '%s\n' 'tenant-isolation fake good_pg' 'auth fake good_pg2' 'approval fake good_pg3' \
    'push fake good_pg4' 'attachment fake good_pg5' 'webhook fake good_pg6'
}
expect_red() { # <이름> <기대 문구> <선택 내용>
  local name="$1" want="$2" body="$3" r="$TMP/$1" out
  mk_tree "$r"
  for i in 2 3 4 5 6; do cp "$r/server-rust/crates/fake/tests/good_pg.rs" "$r/server-rust/crates/fake/tests/good_pg$i.rs"; done
  printf '%s\n' "$body" > "$r/infra/security-pack/selection.txt"
  if out="$(SECURITY_PACK_ROOT="$r" "$PACK" lint 2>&1)"; then fail "$name: 깨진 선택이 초록"; fi
  grep -Fq "$want" <<<"$out" || fail "$name: 다른 이유로 빨강 — $out"
}
# 대조군: 같은 임시 트리의 온전한 선택은 초록.
r="$TMP/control"; mk_tree "$r"
for i in 2 3 4 5 6; do cp "$r/server-rust/crates/fake/tests/good_pg.rs" "$r/server-rust/crates/fake/tests/good_pg$i.rs"; done
full_sel > "$r/infra/security-pack/selection.txt"
SECURITY_PACK_ROOT="$r" "$PACK" lint >/dev/null || fail "대조군(온전한 임시 선택)이 빨강"

expect_red missing-file "시험 파일이 없어요" "$(full_sel; echo 'auth fake nope_pg')"
expect_red no-ignore "#[ignore] 시험이 없어요" "$(full_sel; echo 'auth fake noignore_pg')"
expect_red unknown-package "패키지를 찾을 수 없어요" "$(full_sel; echo 'auth ghost good_pg')"
expect_red duplicate "중복 항목" "$(full_sel; echo 'auth fake good_pg')"
expect_red unknown-domain "알 수 없는 영역" "$(full_sel; echo 'billing fake good_pg')"
expect_red missing-domain "영역에 시험이 하나도 없어요: webhook" "$(full_sel | grep -v '^webhook')"
expect_red extra-column "열이 3개를 넘어요" "$(full_sel; echo 'auth fake good_pg extra')"
# ── 워크플로 배선(pr-ci.yml): 5조각 병렬·음성 대조 1회·gate 합집합 대조·원본 DB 보호·캐시 저장 차단 계약(#6389 · #6443) ──
WF="${SECURITY_PACK_WORKFLOW:-$REPO_ROOT/.github/workflows/pr-ci.yml}"
command -v ruby >/dev/null 2>&1 || fail "ruby 가 필요해요(워크플로 YAML 구조 검사) — ubuntu-latest와 macOS에 기본 포함돼 있어요"
read -r -d '' PACK_ISOLATED_DB_RB <<'RUBY' || true
require 'yaml'
wf = YAML.load_file(ARGV[0])
exit 1 unless wf.is_a?(Hash)
jobs = wf['jobs']
exit 1 unless jobs.is_a?(Hash)

valid_jobs = lambda { |v| v.to_s =~ /\A([2-9]|[1-9][0-9]+)\z/ }
valid_target_db = lambda { |v| v.to_s == '1' }

check_env = lambda do |env_map|
  return true unless env_map.is_a?(Hash)
  return false if env_map.key?('SECURITY_PACK_JOBS') && !valid_jobs.call(env_map['SECURITY_PACK_JOBS'])
  return false if env_map.key?('SECURITY_PACK_TARGET_DB') && !valid_target_db.call(env_map['SECURITY_PACK_TARGET_DB'])
  true
end

exit 1 unless check_env.call(wf['env'])

%w[security_pack_1 security_pack_2 security_pack_3 security_pack_4 security_pack_5].each do |jname|
  job = jobs[jname]
  exit 1 unless job.is_a?(Hash)
  exit 1 unless check_env.call(job['env'])
  steps = job['steps']
  exit 1 unless steps.is_a?(Array)
  steps.each do |st|
    next unless st.is_a?(Hash)
    exit 1 unless check_env.call(st['env'])
    run_src = st['run']
    next unless run_src.is_a?(String)
    run_src.each_line do |line|
      next if line =~ /\A\s*#/
      line.scan(/(?<![A-Za-z0-9_])(SECURITY_PACK_JOBS|SECURITY_PACK_TARGET_DB)=([^\s;#&|)]*)/) do |k, raw|
        val = raw.sub(/\A["']/, '').sub(/["']\z/, '')
        if k == 'SECURITY_PACK_JOBS'
          exit 1 unless valid_jobs.call(val)
        else
          exit 1 unless valid_target_db.call(val)
        end
      end
    end
  end
end
exit 0
RUBY
wired() { # <workflow 파일>
  local f="$1" gate job i all="" neg_cnt
  gate="$(awk '/^  gate:$/{on=1;print;next} on&&/^  [a-z0-9_]+:$/{exit} on{print}' "$f")"
  if grep -q '^  security_pack:$' "$f"; then return 1; fi
  for i in 1 2 3 4 5; do
    job="$(awk -v id="  security_pack_$i:" '$0==id{on=1;print;next} on&&/^  [a-z0-9_]+:$/{exit} on{print}' "$f")"
    all+="$job"$'\n'
    grep -Fxq "    name: Security pack ($i/5)" <<<"$job" || return 1
    grep -Fq "SECURITY_PACK_SHARD=$i/5 " <<<"$job" || return 1
    grep -Fxq '    needs: [changes, rust_build]' <<<"$job" || return 1
    grep -Fxq "      SECURITY_PACK_PREBUILT: '1'" <<<"$job" || return 1
    if [ "$i" = 2 ]; then grep -Fxq '        run: scripts/security_pack.sh negative' <<<"$job" || return 1; fi
    grep -Fxq "      - security_pack_$i" <<<"$gate" || return 1
    grep -Fxq "      SECURITY_PACK_${i}_RESULT: \${{ needs.security_pack_$i.result }}" <<<"$gate" || return 1
    grep -Fxq "      SECURITY_PACK_${i}_RAN: \${{ needs.security_pack_$i.outputs.ran }}" <<<"$gate" || return 1
    grep -Fxq "      SECURITY_PACK_${i}_EXPECTED: \${{ needs.security_pack_$i.outputs.expected }}" <<<"$gate" || return 1
    grep -Fq "\"\$SECURITY_PACK_${i}_RESULT\" security_pack_$i" <<<"$gate" || return 1
    # #7275: 배포 DB 와 같은 digest 고정 이미지만(떠다니는 태그 금지). 핀이 저장소 전체에서 하나인지는
    # scripts/tests/test_postgres_version_floor.py 가 잰다.
    grep -Eq '^        image: pgvector/pgvector:[0-9.]+-pg18-trixie@sha256:[0-9a-f]{64}$' <<<"$job" || return 1
    grep -Fq "if: needs.changes.outputs.rust == 'true'" <<<"$job" || return 1
    grep -Fq '      ran: ${{ steps.run_pack.outputs.ran }}' <<<"$job" || return 1
    grep -Fq '      expected: ${{ steps.run_pack.outputs.expected }}' <<<"$job" || return 1
    grep -Fq 'scripts/security_pack.sh lint' <<<"$job" || return 1
    grep -Fq 'uses: actions/download-artifact@' <<<"$job" || return 1
    if grep -Fq 'uses: actions/cache' <<<"$job"; then return 1; fi
    grep -Fq 'scripts/security_pack.sh setup' <<<"$job" || return 1
    grep -Fq 'SECURITY_PACK_RAN_FILE="$ran_file" scripts/security_pack.sh run' <<<"$job" || return 1
    grep -Fq 'secrets.' <<<"$job" && return 1
    grep -Eq 'continue-on-error|\|\| *true' <<<"$job" && return 1
  done
  # 음성 대조는 한 조각(security_pack_2)에서만 정확히 한 번 돈다(0회·2회 모두 빨강).
  neg_cnt="$(grep -Ev '^[[:space:]]*#' <<<"$all" | grep -Fc 'scripts/security_pack.sh negative' || true)"
  [ "$neg_cnt" = 1 ] || return 1
  grep -Eq "^            verify_shard_union security_pack '[^']+' 5 \\\\$" <<<"$gate" || return 1
  grep -Fxq '              "$SECURITY_PACK_1_EXPECTED" "$SECURITY_PACK_2_EXPECTED" "$SECURITY_PACK_3_EXPECTED" "$SECURITY_PACK_4_EXPECTED" "$SECURITY_PACK_5_EXPECTED" \' <<<"$gate" || return 1
  grep -Fxq '              "$SECURITY_PACK_1_RAN" "$SECURITY_PACK_2_RAN" "$SECURITY_PACK_3_RAN" "$SECURITY_PACK_4_RAN" "$SECURITY_PACK_5_RAN"' <<<"$gate" || return 1
  grep -Eq '^  (pull_request_target|workflow_run):' "$f" && return 1
  ruby -ryaml -e "$PACK_ISOLATED_DB_RB" -- "$f" || return 1
  return 0
}
wired "$WF" || fail "pr-ci.yml 의 Security pack 배선이 어긋났어요"
mut() { # <이름> <sed 식>
  sed "$2" "$WF" > "$TMP/wf-$1.yml"
  cmp -s "$WF" "$TMP/wf-$1.yml" && fail "$1: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if wired "$TMP/wf-$1.yml"; then fail "$1: 깨진 배선이 통과"; fi
}
mut gate-drops-pack-1 's/^      - security_pack_1$/      - rust/'
mut gate-drops-pack-2 's/^      - security_pack_2$/      - rust/'
mut gate-drops-pack-3 's/^      - security_pack_3$/      - rust/'
mut no-negative 's#scripts/security_pack.sh negative#true#'
mut duplicate-negative $'s#echo "expected=\$expected"#echo "expected=\$expected"\\\n      - run: scripts/security_pack.sh negative#'
mut same-shard 's#SECURITY_PACK_SHARD=2/5 #SECURITY_PACK_SHARD=1/5 #'
mut wrong-image 's#image: pgvector/pgvector:#image: postgres:#'
mut floating-image 's#pgvector/pgvector:[0-9.]*-pg18-trixie@sha256:[0-9a-f]*#pgvector/pgvector:pg18#'
mut no-setup 's#scripts/security_pack.sh setup#true#'
mut result-ignored-1 's#"$SECURITY_PACK_1_RESULT" security_pack_1#"$RUST_RESULT" security_pack_1#'
mut result-ignored-2 's#"$SECURITY_PACK_2_RESULT" security_pack_2#"$RUST_RESULT" security_pack_2#'
mut no-union-check 's#^            verify_shard_union security_pack .*#            true \\#'
mut union-one-shard-twice 's#"$SECURITY_PACK_1_RAN" "$SECURITY_PACK_2_RAN"#"$SECURITY_PACK_1_RAN" "$SECURITY_PACK_1_RAN"#'
mut pack-secrets 's#DATABASE_URL: postgres://momo:momo@localhost:5432/momo#DATABASE_URL: ${{ secrets.X }}#'
mut continue-on-error 's/timeout-minutes: 30$/continue-on-error: true/'
mut run-or-true 's#scripts/security_pack.sh run$#scripts/security_pack.sh run || true#'
mut pack-writes-cache 's#actions/download-artifact@#actions/cache/save@#'
mut pack-env-jobs-1 $'s#^      DATABASE_URL: postgres://momo:momo@localhost:5432/momo$#      DATABASE_URL: postgres://momo:momo@localhost:5432/momo\\\n      SECURITY_PACK_JOBS: 1#'
mut pack-env-target-db-0 $'s#^      DATABASE_URL: postgres://momo:momo@localhost:5432/momo$#      DATABASE_URL: postgres://momo:momo@localhost:5432/momo\\\n      SECURITY_PACK_TARGET_DB: 0#'
mut pack-step-env-target-db-0 $'s#^        id: run_pack$#        id: run_pack\\\n        env:\\\n          SECURITY_PACK_TARGET_DB: "0"#'
mut pack-run-export-jobs-1 $'s#^          SECURITY_PACK_SHARD=2/5 #          export SECURITY_PACK_JOBS=1\\\n          SECURITY_PACK_SHARD=2/5 #'
mut wf-env-target-db-0 $'s#^jobs:$#env:\\\n  SECURITY_PACK_TARGET_DB: 0\\\n\\\njobs:#'
# 양성 대조: 병렬 수 >= 2 · 대상 DB = 1 을 명시한 사본은 초록이어야 한다.
awk '/^  security_pack_2:$/{on=1} on&&/^  [a-z0-9_]+:$/&&!/^  security_pack_2:$/{on=0} {print} on&&/^      SECURITY_PACK_PREBUILT: .1.$/{print "      SECURITY_PACK_JOBS: 2"; print "      SECURITY_PACK_TARGET_DB: 1"}' "$WF" >"$TMP/wf-safe-parallel-env.yml"
cmp -s "$WF" "$TMP/wf-safe-parallel-env.yml" && fail "safe-parallel-env: 양성 대조 변이가 적용되지 않았어요"
wired "$TMP/wf-safe-parallel-env.yml" || fail "safe-parallel-env: JOBS=2 · TARGET_DB=1 양성 대조가 빨강이에요"
# ── 야간 워크플로 배선(security-nightly.yml): 준비·권한·실패 요약 계약(#6343 · #6382) ───
read -r -d '' NIGHTLY_YAML_PERMS_RB <<'RUBY' || true
require 'yaml'

wf_path = ARGV[0]
exit 1 if wf_path.nil?
text = File.read(wf_path)

def check_no_dup_keys(node)
  case node
  when Psych::Nodes::Mapping
    seen = {}
    node.children.each_slice(2) do |k, v|
      key_str = k.respond_to?(:value) ? k.value.to_s : k.to_ruby.to_s
      raise "duplicate YAML key: #{key_str}" if seen[key_str]
      seen[key_str] = true
      check_no_dup_keys(k)
      check_no_dup_keys(v)
    end
  when Psych::Nodes::Document, Psych::Nodes::Sequence, Psych::Nodes::Stream
    node.children&.each { |c| check_no_dup_keys(c) }
  end
end

begin
  stream = YAML.parse_stream(text)
  exit 1 unless stream.is_a?(Psych::Nodes::Stream) && stream.children.length == 1
  ast = stream.children.first
  exit 1 unless ast.is_a?(Psych::Nodes::Document)
  check_no_dup_keys(ast)
  begin
    doc = YAML.safe_load(text, permitted_classes: [], permitted_symbols: [], aliases: true)
  rescue ArgumentError
    doc = YAML.safe_load(text, [], [], true)
  end
rescue StandardError
  exit 1
end

exit 1 unless doc.is_a?(Hash)

# 최상위 permissions 는 contents: read 뿐(write-all · issues: write · pull-requests: write · contents: write 금지).
top_perms = doc['permissions']
exit 1 unless top_perms.is_a?(Hash)
top_norm = top_perms.each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
exit 1 unless top_norm == { 'contents' => 'read' }

jobs = doc['jobs']
exit 1 unless jobs.is_a?(Hash)

issues_write_jobs = []
jobs.each do |jname_raw, jdef|
  jname = jname_raw.to_s
  exit 1 unless jdef.is_a?(Hash)
  next unless jdef.key?('permissions')
  jperms = jdef['permissions']
  if jperms.is_a?(String)
    exit 1 if jperms.downcase.include?('write')
  elsif jperms.is_a?(Hash)
    jperms.each do |pk_raw, pv_raw|
      exit 1 unless pk_raw.is_a?(String) && pv_raw.is_a?(String)
      pk = pk_raw
      pv = pv_raw
      pv_down = pv.strip.downcase
      if pv_down == 'write' || pv_down == 'write-all' || pv_down.include?('write')
        if pk == 'issues' && pv == 'write'
          issues_write_jobs << jname
        else
          exit 1
        end
      end
    end
  else
    exit 1
  end
end

# #6382: YAML 구조상 issues: write 를 가진 잡은 알림 잡(notify-failure) 하나뿐이어야 한다.
exit 1 unless issues_write_jobs == ['notify-failure']

notify = jobs['notify-failure']
exit 1 unless notify.is_a?(Hash)
# #6395: 알림 잡 수준 키는 허용 목록으로 고정하고 실행 조건(if)은 정확 일치로 고정한다.
exit 1 unless notify.keys.all? { |k| k.is_a?(String) }
allowed_notify_keys = %w[if name needs permissions runs-on steps timeout-minutes].sort
exit 1 unless notify.keys.sort == allowed_notify_keys
nperms = notify['permissions']
exit 1 unless nperms.is_a?(Hash)
nnorm = nperms.each_with_object({}) { |(k, v), h| h[k.to_s] = v.to_s }
exit 1 unless nnorm == { 'contents' => 'read', 'issues' => 'write' }
expected_notify_if = "!cancelled() && failure() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && (needs.pg-all.result == 'failure' || needs.guard-red-proofs.result == 'failure')"
exit 1 unless notify['if'] == expected_notify_if

exit 0
RUBY

NIGHTLY_WF="${SECURITY_PACK_NIGHTLY_WORKFLOW:-$REPO_ROOT/.github/workflows/security-nightly.yml}"
nightly_wired() { # <workflow 파일>
  local f="$1" pg_all_job
  [ -f "$f" ] || return 1
  grep -Fq '  contents: read' "$f" || return 1
  grep -Eiq 'write-all|pull-requests:[[:space:]]*write|contents:[[:space:]]*write' "$f" && return 1
  # #6382: YAML 구조 파싱으로 파싱 실패·중복 키를 차단하고, issues: write 는 notify-failure 한 잡뿐임을 단정한다.
  ruby -e "$NIGHTLY_YAML_PERMS_RB" -- "$f" || return 1
  grep -Fq 'secrets.' "$f" && return 1
  grep -Eq 'continue-on-error|\|\| *true' "$f" && return 1
  grep -Eq '^        image: pgvector/pgvector:[0-9.]+-pg18-trixie@sha256:[0-9a-f]{64}$' "$f" || return 1
  grep -Fq 'scripts/security_pack.sh lint' "$f" || return 1
  grep -Fq 'scripts/security_pack.sh setup' "$f" || return 1
  grep -Fq 'scripts/security_pack.sh nightly' "$f" || return 1
  # #6388: pg-all 잡이 전량 빌드한 실행 파일로 PR Rust 시험 분류기 실행 기준 대조를 반드시 돌린다.
  pg_all_job="$(awk '/^  pg-all:$/{on=1;print;next} on&&/^  [A-Za-z0-9_-]+:$/{exit} on{print}' "$f")"
  grep -Ev '^[[:space:]]*#' <<<"$pg_all_job" | grep -Fq 'python3 scripts/rust_pr_test_targets.py --verify-runtime-list --manifest-path server-rust/Cargo.toml' || return 1
  grep -Fq 'if: failure()' "$f" || return 1
  grep -Fq 'GITHUB_STEP_SUMMARY' "$f" || return 1
  return 0
}
nightly_wired "$NIGHTLY_WF" || fail "security-nightly.yml 의 배선·권한 계약이 어긋났어요"
nmut() { # <이름> <sed 식>
  sed "$2" "$NIGHTLY_WF" > "$TMP/nwf-$1.yml"
  cmp -s "$NIGHTLY_WF" "$TMP/nwf-$1.yml" && fail "nightly $1: 변이가 적용되지 않았어요(닻 문구가 바뀜)"
  if nightly_wired "$TMP/nwf-$1.yml"; then fail "nightly $1: 깨진 배선이 통과"; fi
}
nmut_append() { # <이름> <추가 YAML>
  cp "$NIGHTLY_WF" "$TMP/nwf-$1.yml"
  printf '\n%s\n' "$2" >> "$TMP/nwf-$1.yml"
  cmp -s "$NIGHTLY_WF" "$TMP/nwf-$1.yml" && fail "nightly $1: 변이가 적용되지 않았어요"
  if nightly_wired "$TMP/nwf-$1.yml"; then fail "nightly $1: 깨진 배선이 통과"; fi
}
nmut issues-write $'s/^  contents: read$/  contents: read\\\n  issues: write/'
nmut no-lint 's#scripts/security_pack.sh lint#true#'
nmut floating-image 's#pgvector/pgvector:[0-9.]*-pg18-trixie@sha256:[0-9a-f]*#pgvector/pgvector:pg18#'
nmut no-pr-targets-runtime-verify 's#python3 scripts/rust_pr_test_targets.py --verify-runtime-list --manifest-path server-rust/Cargo.toml#true#'
nmut no-failure-summary 's#if: failure()#if: false#'
nmut nightly-secrets 's#DATABASE_URL: postgres://momo:momo@localhost:5432/momo#DATABASE_URL: ${{ secrets.X }}#'
nmut_append evil-job-comment $'  evil: # x\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi'
nmut_append evil-job-quoted $'  "evil":\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi'
nmut_append evil-job-trailing-ws $'  evil:   \n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi'
nmut_append dup-top-perms $'permissions:\n  issues: write'
nmut_append invalid-yaml $'  broken: [unclosed'
# #6395: 여러 YAML 문서 · 권한 값 대소문자 · 알림 잡 if 정확 일치 · 잡 수준 키 허용 목록 변이 증명.
nmut_append multi-doc $'---\njobs:\n  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: write\n    steps:\n      - run: echo hi'
nmut_append multi-doc-empty '---'
nmut_append evil-job-write-case $'  evil:\n    runs-on: ubuntu-latest\n    permissions:\n      issues: Write\n    steps:\n      - run: echo hi'
nmut_append evil-job-write-all-case $'  evil:\n    runs-on: ubuntu-latest\n    permissions: Write-All\n    steps:\n      - run: echo hi'
nmut notify-if-suffix-pr "s#(needs\\.pg-all\\.result == 'failure' || needs\\.guard-red-proofs\\.result == 'failure')#& || github.event_name == 'pull_request'#"
nmut notify-container $'s/^    timeout-minutes: 5$/    timeout-minutes: 5\\\n    container: alpine:3.20/'
# ── 야간 격리·요약(#4707) ─────────────────────────────────────────────────────────────
# 야간이 초록이어야 그 시험이 있는 것이다. 못 고치는 시험은 이름·소유 이슈·기한이 있는 격리 목록으로만 빠진다.
# (1) 격리 목록 lint 음성 대조 (2) report 요약의 종료 코드·내용 (3) 가짜 cargo 로 nightly 흐름 —
# 격리 시험은 전량 실행에서 빠지고 따로 돌며, 따로 돌다 빨강이어도 야간을 막지 않지만 기한이 지나면 막는다.
NOW=2026-10-28 SOON=2026-11-27 FAR=2027-03-01 PAST=2026-10-01
WHY='외부 도구가 필요해 야간에서 못 돌려요'
mk_quar_tree() { # <루트> — 선택 목록은 온전, 격리 대상 시험 파일 둘(함수 이름이 겹치는 것 포함)
  local r="$1" t="$1/server-rust/crates/fake/tests" i
  mk_tree "$r"
  for i in 2 3 4 5 6; do cp "$t/good_pg.rs" "$t/good_pg$i.rs"; done
  full_sel >"$r/infra/security-pack/selection.txt"
  printf '#[tokio::test]\n#[ignore]\nasync fn red_probe_one() {}\n#[tokio::test]\n#[ignore]\nasync fn red_probe_two() {}\n' >"$t/quar_pg.rs"
  printf '#[tokio::test]\n#[ignore]\nasync fn red_probe_one_extended() {}\n' >"$t/amb_pg.rs"
}
qline() { printf 'fake quar_pg %s %s %s %s\n' "$1" "$2" "$3" "$4"; } # <시험> <#이슈> <기한> <사유>
lint_in() { SECURITY_PACK_ROOT="$1" SECURITY_PACK_TODAY="$NOW" "$PACK" lint 2>&1; }
q_red() { # <이름> <기대 문구> <격리 목록 내용>
  local name="$1" want="$2" body="$3" r="$TMP/q-$1" out
  mk_quar_tree "$r"; printf '%s\n' "$body" >"$r/infra/security-pack/nightly-quarantine.txt"
  if out="$(lint_in "$r")"; then fail "격리 $name: 깨진 격리 목록이 초록"; fi
  grep -Fq -- "$want" <<<"$out" || fail "격리 $name: 다른 이유로 빨강 — $out"
}
r="$TMP/q-control"; mk_quar_tree "$r"
qline red_probe_two '#9001' "$SOON" "$WHY" >"$r/infra/security-pack/nightly-quarantine.txt"
out="$(lint_in "$r")" || fail "격리 대조군(온전한 1건)이 빨강 — $out"
grep -Fq 'quarantine lint OK: 1건' <<<"$out" || fail "격리 대조군: 건수 줄이 없어요 — $out"
# 만료는 lint 가 보지 않는다 — 기한이 지난 날 모든 Rust PR 이 막히면 안 된다(만료는 야간만 빨강, 아래).
r="$TMP/q-expired-lint"; mk_quar_tree "$r"
qline red_probe_two '#9001' "$PAST" "$WHY" >"$r/infra/security-pack/nightly-quarantine.txt"
lint_in "$r" >/dev/null || fail "기한 지난 격리가 lint 를 막아요(만료는 야간만 빨강이어야 해요)"
q_red missing-column "격리 열이 모자라요" "fake quar_pg red_probe_two #9001 $SOON"
q_red short-reason "격리 사유가 너무 짧아요" "$(qline red_probe_two '#9001' "$SOON" short)"
q_red not-a-name "함수 이름 하나여야" "$(qline 'a::b' '#9001' "$SOON" "$WHY")"
q_red owner-not-issue "소유 이슈는 #번호" "$(qline red_probe_two 9001 "$SOON" "$WHY")"
q_red bad-date "올바른 날짜" "$(qline red_probe_two '#9001' 2026-13-45 "$WHY")"
q_red too-far "넘어요" "$(qline red_probe_two '#9001' "$FAR" "$WHY")"
q_red duplicate "중복" "$(qline red_probe_two '#9001' "$SOON" "$WHY"; qline red_probe_two '#9002' "$SOON" "$WHY")"
q_red unknown-package "패키지를 찾을 수 없어요" "ghost quar_pg red_probe_two #9001 $SOON $WHY"
q_red missing-file "시험 파일이 없어요" "fake nope_pg red_probe_two #9001 $SOON $WHY"
q_red no-ignore "#[ignore] 시험이 없어요" "fake noignore_pg a #9001 $SOON $WHY"
q_red missing-fn "시험 함수가 없어요" "$(qline red_probe_gone '#9001' "$SOON" "$WHY")"
q_red ambiguous "함수 2개와 맞아요" "$(qline red_probe_one '#9001' "$SOON" "$WHY")"
# 보안 주장(docs/security/claims.yaml)의 증거 시험은 격리할 수 없다.
r="$TMP/q-claim-proof"; mk_quar_tree "$r"; mkdir -p "$r/docs/security"
printf '    proofs:\n      - "server-rust/crates/fake/tests/quar_pg.rs#red_probe_two"\n' >"$r/docs/security/claims.yaml"
qline red_probe_two '#9001' "$SOON" "$WHY" >"$r/infra/security-pack/nightly-quarantine.txt"
if out="$(lint_in "$r")"; then fail "격리 claim-proof: 보안 주장의 증거 시험이 격리돼요"; fi
grep -Fq '보안 주장' <<<"$out" || fail "격리 claim-proof: 다른 이유로 빨강 — $out"
qline red_probe_one_extended '#9001' "$SOON" "$WHY" >"$r/infra/security-pack/nightly-quarantine.txt"
sed -i.bak 's/^fake quar_pg/fake amb_pg/' "$r/infra/security-pack/nightly-quarantine.txt"; rm -f "$r/infra/security-pack/nightly-quarantine.txt.bak"
lint_in "$r" >/dev/null || fail "격리 claim-proof: 증거가 아닌 시험까지 막아요"
# 같은 이름의 함수가 다른 파일에도 있으면 `--skip` 이 둘 다 빼므로 빨강이어야 한다(이름 기준 중복 제거 금지).
r="$TMP/q-dup-name"; mk_quar_tree "$r"
printf '#[tokio::test]\n#[ignore]\nasync fn red_probe_two() {}\n' >"$r/server-rust/crates/fake/tests/dup_pg.rs"
qline red_probe_two '#9001' "$SOON" "$WHY" >"$r/infra/security-pack/nightly-quarantine.txt"
if out="$(lint_in "$r")"; then fail "격리 dup-name: 같은 이름 함수가 두 파일에 있는데 초록"; fi
grep -Fq '함수 2개와 맞아요' <<<"$out" || fail "격리 dup-name: 다른 이유로 빨강 — $out"

mk_logs() { # <디렉터리> — 전량 600 통과 · prod_role 13 통과 · 격리 로그 비어 있음
  mkdir -p "$1"
  printf 'test result: ok. 2000 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 9.00s\n' >"$1/main.log"
  printf 'test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 3.00s\n' >"$1/role.log"
  : >"$1/quar.log"
}
report_in() { # <루트> <로그 디렉터리> — 종료 코드를 그대로 낸다. 요약 파일은 <로그 디렉터리>/step.md
  GITHUB_STEP_SUMMARY="$2/step.md" SECURITY_PACK_ROOT="$1" SECURITY_PACK_TODAY="$NOW" SECURITY_PACK_OUT="$2/out" \
    "$PACK" report "$2/main.log" "$2/role.log" "$2/quar.log" 2>&1
}
want_in() { # <이름> <출력> <문구…> — 문구가 모두 있어야 한다
  local name="$1" out="$2" w; shift 2
  for w in "$@"; do grep -Fq -- "$w" <<<"$out" || fail "$name: '$w' 를 못 찾았어요 — $out"; done
}
rn="$TMP/rp-none"; mk_quar_tree "$rn" # 격리 목록 파일이 없는 트리
d="$TMP/rp-green"; mk_logs "$d"
out="$(report_in "$rn" "$d")" || fail "요약: 깨끗한 로그가 빨강 — $out"
want_in "요약(초록)" "$out" '**초록**' '격리: 없음'
grep -Fq '야간 PG 시험 전량' "$d/step.md" || fail "요약이 GITHUB_STEP_SUMMARY 파일에 안 쓰였어요"
d="$TMP/rp-failed"; mk_logs "$d"
cat >"$d/main.log" <<'LOG'
running 2 tests
test a_green_one ... ok
test red_probe_two ... FAILED

failures:

---- red_probe_two stdout ----

thread 'red_probe_two' (7) panicked at crates/fake/tests/quar_pg.rs:7:5:
the probe says no
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    red_probe_two

test result: FAILED. 1999 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s
error: test failed, to rerun pass `-p fake --test quar_pg`
error: 1 target failed:
    `-p fake --test quar_pg`
LOG
if out="$(report_in "$rn" "$d")"; then fail "요약: 실패한 시험이 있는데 초록"; fi
want_in "요약(실패 상세)" "$out" '`-p fake --test quar_pg`' '`red_probe_two`' 'the probe says no' '::error title=야간 PG 시험 빨강' \
  '| 타깃 | 실패 수 | 로컬 재실행 |' '| `-p fake --test quar_pg` | 1 |' '::error title=야간 실패 타깃::-p fake --test quar_pg (실패 1개)'
# 트랙 야간 알림(#7245)이 읽는 실패 시험 이름 파일: <패키지>/<타깃>::<시험> 한 줄에 하나.
mkdir -p "$d/out"; report_in "$rn" "$d" >/dev/null || true
[ "$(cat "$d/out/nightly-failed.txt")" = "fake/quar_pg::red_probe_two" ] || fail "요약: 실패 시험 이름 파일이 달라요 — $(cat "$d/out/nightly-failed.txt" 2>/dev/null)"
# 브랜치·실행 링크 표시 + psql NOTICE 로 `test ...` 와 `FAILED` 가 줄바꿈으로 갈라진 로그도 놓치지 않는다(#6343).
d="$TMP/rp-notice-split"; mk_logs "$d"
cat >"$d/main.log" <<'LOG'
running 1 test
test red_probe_two ... NOTICE:  relation "schema_migrations" already exists, skipping
FAILED

failures:

---- red_probe_two stdout ----

thread 'red_probe_two' (7) panicked at crates/fake/tests/quar_pg.rs:9:5:
split by notice

failures:
    red_probe_two

test result: FAILED. 1999 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s
error: test failed, to rerun pass `-p fake --test quar_pg`
LOG
if out="$(GITHUB_REF_NAME=track/engine GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=org/repo GITHUB_RUN_ID=999 report_in "$rn" "$d")"; then
  fail "요약(NOTICE 줄바꿈): 실패가 있는데 초록"
fi
want_in "요약(NOTICE 줄바꿈)" "$out" '브랜치/참조: `track/engine`' 'https://github.com/org/repo/actions/runs/999' '`red_probe_two`' 'split by notice' '::error title=야간 실패 타깃::-p fake --test quar_pg (실패 1개)'
# prod_role_conformance_pg 실패 상세도 요약·타깃 표·주석에 올라간다(#6343).
d="$TMP/rp-role-detail"; mk_logs "$d"
cat >"$d/role.log" <<'LOG'
running 1 test
test role_probe ... FAILED

---- role_probe stdout ----

thread 'role_probe' (9) panicked at bins/momo-notifier/tests/prod_role_conformance_pg.rs:12:5:
role broke

test result: FAILED. 12 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s
error: test failed, to rerun pass `-p momo-notifier --test prod_role_conformance_pg`
LOG
if out="$(report_in "$rn" "$d")"; then fail "요약(prod_role 상세): 실패인데 초록"; fi
want_in "요약(prod_role 상세)" "$out" 'prod_role_conformance_pg` 실패 상세' '`role_probe`' 'role broke' '::error title=야간 실패 타깃::-p momo-notifier --test prod_role_conformance_pg (실패 1개)'
# 분기마다 그 분기만 걸리는 입력 — 한 분기가 꺼져도 다른 분기가 대신 잡아 가려지지 않아야 한다.
d="$TMP/rp-failcount"; mk_logs "$d" # 실패 개수만(타깃 목록·오류 줄 없음)
printf 'test result: FAILED. 1999 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s\n' >"$d/main.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: 실패 1개(개수만)가 초록"; fi
want_in "요약(실패 개수)" "$out" '실패 1개'
d="$TMP/rp-targetlist"; mk_logs "$d" # 실패 타깃 목록만(실패 개수 0·'test failed' 줄 없음)
printf 'test result: ok. 2000 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 9.00s\nerror: 1 target failed:\n    `-p fake --test quar_pg`\n' >"$d/main.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: 실패 타깃 목록만 있는 로그가 초록"; fi
want_in "요약(타깃 목록)" "$out" '`-p fake --test quar_pg`'
d="$TMP/rp-compile"; mk_logs "$d" # 컴파일 오류만
printf 'test result: ok. 2000 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 9.00s\nerror: could not compile `fake` (test "quar_pg") due to 1 previous error\n' >"$d/main.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: 컴파일 오류가 있는 로그가 초록"; fi
want_in "요약(컴파일 오류)" "$out" '컴파일 또는 실행 오류'
d="$TMP/rp-collapsed"; mk_logs "$d"
printf 'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s\n' >"$d/main.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: 통과 3개(하한 미달)가 초록"; fi
want_in "요약(빈 초록)" "$out" '빈 초록 방지'
d="$TMP/rp-nolog"; mk_logs "$d"; rm "$d/main.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: 전량 로그가 없는데 초록"; fi
want_in "요약(로그 없음)" "$out" '전량 로그가 없어요'
d="$TMP/rp-role"; mk_logs "$d"
printf 'test result: FAILED. 12 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.00s\n' >"$d/role.log"
if out="$(report_in "$rn" "$d")"; then fail "요약: prod_role 이 빨강인데 초록"; fi

rq="$TMP/rp-quar"; mk_quar_tree "$rq"
qline red_probe_two '#9001' "$SOON" "$WHY" >"$rq/infra/security-pack/nightly-quarantine.txt"
d="$TMP/rp-quar-red"; mk_logs "$d"
printf 'test red_probe_two ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s\n' >"$d/quar.log"
out="$(report_in "$rq" "$d")" || fail "요약: 기한 안의 격리 빨강이 야간을 막아요 — $out"
want_in "요약(격리 빨강)" "$out" '격리: **1건**(기한 지남 0건)' '| #9001 | 2026-11-27 (30일 남음) | 빨강 |' '::warning title=야간 격리 시험 1건'
printf 'test red_probe_two ... ok\n' >"$d/quar.log"
out="$(report_in "$rq" "$d")" || fail "요약: 통과한 격리가 야간을 막아요 — $out"
want_in "요약(격리 통과)" "$out" '통과 — 목록에서 뺄 수 있어요'
printf 'test red_probe_two ... NOTICE:  already exists\nFAILED\n---- red_probe_two stdout ----\n' >"$d/quar.log"
out="$(report_in "$rq" "$d")" || fail "요약: NOTICE 줄바꿈 격리 빨강이 야간을 막아요 — $out"
want_in "요약(격리 NOTICE 줄바꿈)" "$out" '| 빨강 |'
: >"$d/quar.log"
out="$(report_in "$rq" "$d")" || fail "요약: 안 돈 격리가 야간을 막아요 — $out"
want_in "요약(격리 안 돎)" "$out" '| 안 돎 |'
if out="$(NOW=2026-12-01 report_in "$rq" "$d")"; then fail "요약: 기한이 지난 격리가 초록"; fi
want_in "요약(격리 만료)" "$out" '기한 지남' '::error title=야간 격리 기한이 지났어요'

# nightly 흐름(가짜 cargo): 격리 시험은 전량 실행에서 `--skip` 으로 빠지고, 그 뒤 따로 돈다.
mk_fake_cargo() { # <bin 디렉터리> <호출 기록> <격리 따로 실행 결과: ok|FAILED> <전량 결과: ok|FAILED>
  mkdir -p "$1"
  cat >"$1/cargo" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$2"
case "\$*" in
  *--workspace*)
    if [ "$4" = ok ]; then echo 'test result: ok. 2000 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.0s'
    else echo 'test result: FAILED. 1999 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.0s'; exit 101; fi ;;
  *prod_role_conformance_pg*) echo 'test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 1.0s' ;;
  *"--test quar_pg"*) echo 'test red_probe_two ... $3'; [ "$3" = ok ] || exit 101 ;;
esac
EOF
  chmod +x "$1/cargo"
}
nightly_in() { # <루트> <가짜 bin> — 출력과 종료 코드를 그대로 낸다
  SECURITY_PACK_TARGET_DB=0 PATH="$2:$PATH" DATABASE_URL='postgres://u:p@127.0.0.1:5432/db' GITHUB_STEP_SUMMARY="$1/step.md" \
    SECURITY_PACK_ROOT="$1" SECURITY_PACK_TODAY="$NOW" SECURITY_PACK_OUT="$1/out" "$PACK" nightly 2>&1
}
rn="$TMP/nt"; mk_quar_tree "$rn"
qline red_probe_two '#9001' "$SOON" "$WHY" >"$rn/infra/security-pack/nightly-quarantine.txt"
calls="$TMP/nt-calls.txt"; : >"$calls"; mk_fake_cargo "$TMP/nt-bin" "$calls" FAILED ok
out="$(nightly_in "$rn" "$TMP/nt-bin")" || fail "nightly: 기한 안의 격리가 빨강이어도 야간은 초록이어야 해요 — $out"
grep -Eq -- '^build .* -p momo-expressions --bins$' "$calls" || fail "nightly: 표현 자식(--bins)을 먼저 빌드하지 않았어요 — $(cat "$calls")"
[ "$(grep -n -- '-p momo-expressions --bins' "$calls" | head -1 | cut -d: -f1)" -lt "$(grep -n -- '--workspace' "$calls" | head -1 | cut -d: -f1)" ] \
  || fail "nightly: 표현 자식 빌드가 --workspace 시험보다 먼저 돌지 않았어요 — $(cat "$calls")"
grep -Eq -- '--workspace .*--skip red_probe_two' "$calls" || fail "nightly: 격리 시험이 전량 실행에서 안 빠졌어요 — $(cat "$calls")"
grep -Eq -- '-p fake --test quar_pg .*red_probe_two$' "$calls" || fail "nightly: 격리 시험을 따로 돌리지 않았어요 — $(cat "$calls")"
grep -Eq -- '--test quar_pg .*--skip' "$calls" && fail "nightly: 따로 도는 격리 실행이 자기 시험을 건너뛰어요 — $(cat "$calls")"
[ "$(grep -n -- '--workspace' "$calls" | head -1 | cut -d: -f1)" -lt "$(grep -n -- '--test quar_pg' "$calls" | head -1 | cut -d: -f1)" ] \
  || fail "nightly: 격리 실행이 전량 실행보다 먼저 돌아요(잔여물이 야간 결과에 닿아요)"
want_in "nightly 요약" "$(cat "$rn/step.md")" '| #9001 | 2026-11-27 (30일 남음) | 빨강 |'
out="$(GITHUB_ACTIONS=true nightly_in "$rn" "$TMP/nt-bin")" || fail "nightly(Actions): 초록이어야 해요 — $out"
want_in "nightly 원문 접기" "$out" '::group::nightly.log 전문' '::group::nightly-quarantine.log 전문'
if out="$(NOW=2026-12-01 nightly_in "$rn" "$TMP/nt-bin")"; then fail "nightly: 기한이 지난 격리인데 초록"; fi
mk_fake_cargo "$TMP/nt-bin-red" "$calls" ok FAILED
if out="$(nightly_in "$rn" "$TMP/nt-bin-red")"; then fail "nightly: 전량 실행이 빨강인데 초록"; fi
# 표현 자식 빌드가 실패하면 --workspace 시험을 돌지 않고 빨강으로 끝난다(#6343).
mkdir -p "$TMP/nt-bin-buildfail"
cat >"$TMP/nt-bin-buildfail/cargo" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$calls"
case "\$*" in
  *"--bins"*) echo 'error: could not compile momo-expressions'; exit 101 ;;
esac
EOF
chmod +x "$TMP/nt-bin-buildfail/cargo"
: >"$calls"
if out="$(nightly_in "$rn" "$TMP/nt-bin-buildfail")"; then fail "nightly: 표현 자식 빌드가 빨강인데 초록"; fi
want_in "nightly(표현 자식 빌드 빨강)" "$out" '빨강: 디코더 자식 빌드'
grep -Fq -- '--workspace' "$calls" && fail "nightly: 표현 자식 빌드가 실패했는데 --workspace 시험을 돌았어요 — $(cat "$calls")"
qline red_probe_two 9001 "$SOON" "$WHY" >"$rn/infra/security-pack/nightly-quarantine.txt"; : >"$calls"
if out="$(nightly_in "$rn" "$TMP/nt-bin")"; then fail "nightly: 깨진 격리 목록(소유 이슈 형식)인데 초록"; fi
[ ! -s "$calls" ] || fail "nightly: 깨진 격리 목록인데 cargo 를 불렀어요(lint 가 먼저여야 해요) — $(cat "$calls")"
rm "$rn/infra/security-pack/nightly-quarantine.txt"; : >"$calls"; mk_fake_cargo "$TMP/nt-bin-ok" "$calls" ok ok
out="$(nightly_in "$rn" "$TMP/nt-bin-ok")" || fail "nightly: 격리가 없고 전량이 초록인데 빨강 — $out"
grep -Fq -- 'quar_pg' "$calls" && fail "nightly: 격리 목록이 없는데 격리 실행이 돌았어요"
want_in "nightly(격리 없음)" "$out" '격리: 없음'
# ── 타깃마다 새 DB 실행기(#4707) ──────────────────────────────────────────────────────────
# 시험 실행 파일마다 템플릿 복제본을 주고(없는 쪽은 그대로 실행), 끝나면 — 실패해도 — 지우며, 종료 코드를 보존한다.
RUNNER="$REPO_ROOT/infra/security-pack/nightly-target-db.sh"
mk_fake_psql() { # <bin 디렉터리> <기록 파일> — 접속 URL 과 -c 의 SQL 을 적는다(FAKE_PSQL_FAIL=1 이면 실패)
  mkdir -p "$1"
  cat >"$1/psql" <<EOF
#!/usr/bin/env bash
url="\$1"; sql=""
while [ "\$#" -gt 0 ]; do if [ "\$1" = -c ]; then sql="\$2"; break; fi; shift; done
echo "\$url | \$sql" >>"$2"
[ "\${FAKE_PSQL_FAIL:-0}" = 1 ] && exit 1
exit 0
EOF
  chmod +x "$1/psql"
}
mk_fake_exe() { # <경로> <기록 파일> <#[ignore] 시험 유무 yes|no> <종료 코드> [--list 의 종료 코드, 기본 0]
  cat >"$1" <<EOF
#!/usr/bin/env bash
if [ "\$1" = --list ]; then [ "$3" = yes ] && echo 'a_test: test'; exit ${5:-0}; fi
echo "RAN args=\$* DATABASE_URL=\${DATABASE_URL:-} PGDATABASE=\${PGDATABASE:-}" >>"$2"
exit $4
EOF
  chmod +x "$1"
}
run_runner() { # <작업 디렉터리> <실행 파일> [인자…] — 종료 코드를 그대로 낸다
  local d="$1" exe="$2"; shift 2
  NIGHTLY_DB_TEMPLATE=nt_tpl DATABASE_URL="${RUNNER_DB_URL:-postgres://u:p@h:5432/momo}" PSQL_BIN="$d/bin/psql" "$RUNNER" "$exe" "$@"
}
rd() { d="$TMP/rn-$1"; mkdir -p "$d"; mk_fake_psql "$d/bin" "$d/psql.log"; : >"$d/psql.log"; : >"$d/ran.log"; mk_fake_exe "$d/exe" "$d/ran.log" "$2" "$3"; }
clone_name() { sed -n 's/.*CREATE DATABASE "\([^"]*\)".*/\1/p' "$1/psql.log" | head -1; }

rd grouped yes 0
cat >"$d/grouped.rs" <<'RS'
mod one {
    #[test] #[ignore] fn first() {}
    #[test] #[ignore] fn quarantine() { panic!("isolated"); }
}
mod more_one {
    #[test] #[ignore] fn second() {}
    #[test] fn ordinary() { panic!("not ignored"); }
}
RS
exe="$d/demo_integration-abc"
rustc --edition=2021 --test "$d/grouped.rs" -o "$exe"
for k in 1 2; do
  NIGHTLY_SHARD="$k/2" run_runner "$d" "$exe" --ignored --test-threads=1 --skip quarantine >>"$d/ran.log" \
    || fail "실행기: 합친 모듈의 조각 $k/2 실패"
done
for name in one::first more_one::second; do
  [ "$(grep -Fc "test $name ... ok" "$d/ran.log")" = 1 ] || fail "실행기: $name 누락 또는 중복"
done
[ "$(grep 'CREATE DATABASE' "$d/psql.log" | sort -u | wc -l | tr -d ' ')" = 2 ] || fail "실행기: 모듈마다 새 DB 가 필요해요"
[ "$(grep -c 'DROP DATABASE' "$d/psql.log")" = 2 ] || fail "실행기: 모듈 DB 를 남겼어요"
if run_runner "$d" "$exe" --ignored quarantine >"$d/quar.log" 2>&1; then fail "실행기: 모듈의 실패가 사라졌어요"; fi
grep -Fq 'one::quarantine ... FAILED' "$d/quar.log" || fail "실행기: 격리 시험이 빠졌어요"

rd noignore no 0
run_runner "$d" "$d/exe" --ignored --test-threads=1 || fail "실행기: #[ignore] 없는 실행 파일이 빨강"
[ ! -s "$d/psql.log" ] || fail "실행기: #[ignore] 없는 실행 파일에 DB 를 만들었어요 — $(cat "$d/psql.log")"
grep -Fq 'RAN args=--ignored --test-threads=1 DATABASE_URL=postgres://u:p@h:5432/momo PGDATABASE=' "$d/ran.log" \
  || fail "실행기: #[ignore] 없는 실행 파일의 인자·환경이 바뀌었어요 — $(cat "$d/ran.log")"

rd clone yes 0
run_runner "$d" "$d/exe" --ignored --test-threads=1 --skip x || fail "실행기: 정상 실행이 빨강"
n="$(clone_name "$d")"; [ -n "$n" ] || fail "실행기: 새 DB 를 만들지 않았어요 — $(cat "$d/psql.log")"
grep -Fq "postgres://u:p@h:5432/postgres | CREATE DATABASE \"$n\" TEMPLATE \"nt_tpl\"" "$d/psql.log" || fail "실행기: 템플릿 복제 문장이 달라요 — $(cat "$d/psql.log")"
grep -Fq "RAN args=--ignored --test-threads=1 --skip x DATABASE_URL=postgres://u:p@h:5432/$n PGDATABASE=$n" "$d/ran.log" \
  || fail "실행기: 시험에 새 DB 의 DATABASE_URL·PGDATABASE 를 주지 않았어요 — $(cat "$d/ran.log")"
[ "$(grep -n 'CREATE DATABASE' "$d/psql.log" | head -1 | cut -d: -f1)" -lt "$(grep -n "DROP DATABASE IF EXISTS \"$n\" WITH (FORCE)" "$d/psql.log" | head -1 | cut -d: -f1)" ] \
  || fail "실행기: 끝난 뒤 새 DB 를 지우지 않았어요 — $(cat "$d/psql.log")"

rd fail yes 7
rc=0; run_runner "$d" "$d/exe" --ignored || rc=$?
[ "$rc" = 7 ] || fail "실행기: 시험의 종료 코드(7)를 보존하지 않았어요 — rc=$rc"
n="$(clone_name "$d")"; grep -Fq "DROP DATABASE IF EXISTS \"$n\" WITH (FORCE)" "$d/psql.log" || fail "실행기: 시험이 실패한 뒤 새 DB 를 지우지 않았어요"

rd query yes 0
RUNNER_DB_URL='postgres://u:p@h:5432/momo?sslmode=disable' run_runner "$d" "$d/exe" --ignored || fail "실행기: 옵션이 붙은 URL 이 빨강"
n="$(clone_name "$d")"
grep -Fq "postgres://u:p@h:5432/postgres?sslmode=disable | CREATE" "$d/psql.log" || fail "실행기: 관리 접속에서 URL 옵션이 사라졌어요 — $(cat "$d/psql.log")"
grep -Fq "DATABASE_URL=postgres://u:p@h:5432/$n?sslmode=disable" "$d/ran.log" || fail "실행기: 시험 URL 에서 옵션이 사라졌어요 — $(cat "$d/ran.log")"

rd listrc yes 0; mk_fake_exe "$d/exe" "$d/ran.log" yes 0 101
run_runner "$d" "$d/exe" --ignored || fail "실행기: --list 가 101 로 끝나는 실행 파일이 빨강"
n="$(clone_name "$d")"; [ -n "$n" ] || fail "실행기: --list 가 0 이 아닌 코드로 끝나는 실행 파일(tenant_catalog_pg 는 101)을 새 DB 없이 돌렸어요"
grep -Fq "DATABASE_URL=postgres://u:p@h:5432/$n" "$d/ran.log" || fail "실행기: --list 가 101 인 실행 파일에 새 DB 를 주지 않았어요 — $(cat "$d/ran.log")"

rd twice yes 0
run_runner "$d" "$d/exe" --ignored; run_runner "$d" "$d/exe" --ignored
[ "$(sed -n 's/.*CREATE DATABASE "\([^"]*\)".*/\1/p' "$d/psql.log" | sort -u | wc -l | tr -d ' ')" = 2 ] || fail "실행기: 실행 파일마다 다른 새 DB 를 주지 않았어요 — $(cat "$d/psql.log")"

rd nocreate yes 0
rc=0; FAKE_PSQL_FAIL=1 run_runner "$d" "$d/exe" --ignored 2>/dev/null || rc=$?
[ "$rc" = 99 ] || fail "실행기: 복제 실패가 99 가 아니에요 — rc=$rc"
[ ! -s "$d/ran.log" ] || fail "실행기: DB 를 못 만들었는데 시험을 돌렸어요(빈 DB 에서 엉뚱한 빨강)"
rc=0; DATABASE_URL=x "$RUNNER" "$d/exe" --ignored 2>/dev/null || rc=$?
[ "$rc" = 2 ] || fail "실행기: 템플릿 이름이 없는데 실행했어요 — rc=$rc"

# 조각(#7245): NIGHTLY_SHARD=<번호>/<전체> 이면 실행 파일 이름(해시를 뗀 것)으로 조각을 정해 제 몫만 돈다 — 조각 1..4 를 다 돌면
# 모든 실행 파일이 정확히 한 번 돈다(빠짐·겹침 없음). 같은 이름은 해시가 달라도 같은 조각이다. 잘못된 값은 돌지 않고 2.
rd shard no 0
for nm in approval_pg-0123abcd conformance_pg-89ef01 tenant_catalog_pg-1a2b3c memory_eval-ffee00 momo_server-aaaa11 \
  prod_role_conformance_pg-0f0f0f push_pg-123456 rust_out; do
  mk_fake_exe "$d/$nm" "$d/ran-$nm.log" no 0
done
for k in 1 2 3 4; do
  for nm in "$d"/approval_pg-* "$d"/conformance_pg-* "$d"/tenant_catalog_pg-* "$d"/memory_eval-* "$d"/momo_server-* \
    "$d"/prod_role_conformance_pg-* "$d"/push_pg-* "$d"/rust_out; do
    NIGHTLY_SHARD="$k/4" run_runner "$d" "$nm" --ignored || fail "실행기(조각): 남의 몫이거나 제 몫인 실행 파일이 빨강 — $nm"
    [ "$(cat "$d"/ran-*.log 2>/dev/null | wc -l | tr -d ' ')" -le 8 ] || fail "실행기(조각): 한 실행 파일이 두 조각에서 돌았어요"
  done
done
for nm in "$d"/ran-*.log; do [ "$(wc -l <"$nm" | tr -d ' ')" = 1 ] || fail "실행기(조각): 정확히 한 조각에서 돌아야 해요 — $nm $(wc -l <"$nm")"; done
[ "$(find "$d" -name 'ran-*.log' | wc -l | tr -d ' ')" = 8 ] || fail "실행기(조각): 실행 파일 8개 모두 돌아야 해요"
mk_fake_exe "$d/approval_pg-ffff0000" "$d/ran-hash2.log" no 0
own=""; for k in 1 2 3 4; do NIGHTLY_SHARD="$k/4" run_runner "$d" "$d/approval_pg-ffff0000" --ignored; [ -s "$d/ran-hash2.log" ] && { own="$k"; break; }; done
[ -n "$own" ] && NIGHTLY_SHARD="$own/4" run_runner "$d" "$d/approval_pg-0123abcd" --ignored && [ "$(wc -l <"$d/ran-approval_pg-0123abcd.log" | tr -d ' ')" = 2 ] \
  || fail "실행기(조각): 같은 이름의 다른 해시가 다른 조각으로 갔어요"
for bad in 0/4 5/4 x/4 4 1/0; do
  rc=0; NIGHTLY_SHARD="$bad" run_runner "$d" "$d/rust_out" --ignored 2>/dev/null || rc=$?
  [ "$rc" = 2 ] || fail "실행기(조각): 잘못된 NIGHTLY_SHARD '$bad' 가 2 가 아니에요 — rc=$rc"
done
[ "$(wc -l <"$d/ran-rust_out.log" | tr -d ' ')" = 1 ] || fail "실행기(조각): 잘못된 NIGHTLY_SHARD 인데 시험을 돌렸어요"

# nightly 가 실행기를 거는지(가짜 rustc·psql·cargo): 템플릿을 만들고, 모든 cargo 호출에 실행기를 주고, 끝에 템플릿을 지운다.
mk_iso_bin() { # <bin 디렉터리> <cargo 호출 기록> <psql 기록>
  mkdir -p "$1"; mk_fake_psql "$1" "$3"
  printf '#!/usr/bin/env bash\n[ "$1" = -vV ] && echo "host: x86_64-unknown-linux-gnu"\n' >"$1/rustc"
  mkdir -p "$1/../server-rust/bins/momo-notifier"
  echo 'name = "momo-notifier"' >"$1/../server-rust/bins/momo-notifier/Cargo.toml"
  cat >"$1/prod_role_conformance_pg-abc" <<EOF
#!/usr/bin/env bash
if [ "\$1" = --list ]; then echo 'role: test'; exit 0; fi
echo "replay prod_role_conformance_pg SHARD=\${NIGHTLY_SHARD:-none}" >>"$2"
echo 'test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 1.0s'
EOF
  chmod +x "$1/prod_role_conformance_pg-abc"
  cat >"$1/cargo" <<EOF
#!/usr/bin/env bash
echo "\$* | RUNNER=\${CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER:-unset} TPL=\${NIGHTLY_DB_TEMPLATE:-unset}" >>"$2"
case "\$*" in
  *--workspace*)
    if [ -n "\${NIGHTLY_BIN_DIR:-}" ]; then
      echo "$1/prod_role_conformance_pg-abc" >"\$NIGHTLY_BIN_DIR/momo-notifier.prod_role_conformance_pg"
    fi
    echo 'test result: ok. 2000 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.0s' ;;
  *prod_role_conformance_pg*) echo 'test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 1.0s' ;;
esac
EOF
  chmod +x "$1/rustc" "$1/cargo"
}
iso_nightly() { # <루트> <bin> — 격리를 켠 채(SECURITY_PACK_TARGET_DB 기본값) 실행
  PATH="$2:$PATH" PSQL_BIN="$2/psql" DATABASE_URL='postgres://u:p@127.0.0.1:5432/db' GITHUB_STEP_SUMMARY="$1/step.md" \
    SECURITY_PACK_ROOT="$1" SECURITY_PACK_TODAY="$NOW" SECURITY_PACK_OUT="$1/out" "$PACK" nightly 2>&1
}
ri="$TMP/iso"; mk_quar_tree "$ri"; : >"$ri/cargo.log"; : >"$ri/psql.log"; mk_iso_bin "$ri/bin" "$ri/cargo.log" "$ri/psql.log"
out="$(iso_nightly "$ri" "$ri/bin")" || fail "nightly(격리): 초록이어야 해요 — $out"
want_in "nightly(격리 안내)" "$out" '모듈마다 새 DB' 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER'
grep -Fq 'DROP DATABASE IF EXISTS "nt_template" WITH (FORCE)' "$ri/psql.log" || fail "nightly(격리): 옛 템플릿을 지우지 않았어요 — $(cat "$ri/psql.log")"
grep -Fq 'CREATE DATABASE "nt_template" TEMPLATE "db" ALLOW_CONNECTIONS false' "$ri/psql.log" || fail "nightly(격리): setup 이 끝난 DB(db)에서 템플릿을 만들지 않았어요 — $(cat "$ri/psql.log")"
[ "$(grep -c 'DROP DATABASE IF EXISTS "nt_template"' "$ri/psql.log")" = 2 ] || fail "nightly(격리): 끝에 템플릿을 지우지 않았어요 — $(cat "$ri/psql.log")"
grep -Eq '^build .* -p momo-expressions --bins \|' "$ri/cargo.log" || fail "nightly(격리): 표현 자식 빌드가 빠졌어요 — $(cat "$ri/cargo.log")"
[ "$(grep -c '^test .*RUNNER=.*/infra/security-pack/nightly-target-db.sh TPL=nt_template' "$ri/cargo.log")" = "$(grep -c '^test ' "$ri/cargo.log")" ] \
  || fail "nightly(격리): 모든 cargo test 호출에 실행기를 걸지 않았어요 — $(cat "$ri/cargo.log")"
[ "$(grep -c '^test ' "$ri/cargo.log")" = 1 ] || fail "nightly: 전량 실행 파일을 다시 빌드했어요"
runner_path="$(sed -n 's/^test .*RUNNER=\([^ ]*\) TPL=.*/\1/p' "$ri/cargo.log" | head -1)"
[ -x "$runner_path" ] || fail "nightly(격리): cargo 에 건 실행기 경로가 실행 파일이 아니에요 — '$runner_path'"
ro="$TMP/iso-off"; mk_quar_tree "$ro"; : >"$ro/cargo.log"; : >"$ro/psql.log"; mk_iso_bin "$ro/bin" "$ro/cargo.log" "$ro/psql.log"
out="$(SECURITY_PACK_TARGET_DB=0 iso_nightly "$ro" "$ro/bin")" || fail "nightly(격리 끔): 초록이어야 해요 — $out"
[ ! -s "$ro/psql.log" ] || fail "nightly(격리 끔): DB 를 만졌어요"
grep -Fq 'RUNNER=unset' "$ro/cargo.log" || fail "nightly(격리 끔): 실행기가 걸렸어요"
# 조각으로 나눈 nightly(#7245): 전량 실행에만 NIGHTLY_SHARD 를 넘기고, prod_role 따로 실행 · 격리 실행은 조각 1 만 한다.
for k in 1 2; do
  rsh="$TMP/iso-shard-$k"; mk_quar_tree "$rsh"; : >"$rsh/cargo.log"; : >"$rsh/psql.log"; mk_iso_bin "$rsh/bin" "$rsh/cargo.log" "$rsh/psql.log"
  sed -i.bak 's/TPL=[$]{NIGHTLY_DB_TEMPLATE:-unset}/& SHARD=${NIGHTLY_SHARD:-none}/' "$rsh/bin/cargo"
  grep -Fq 'SHARD=${NIGHTLY_SHARD:-none}' "$rsh/bin/cargo" || fail "nightly(조각): 가짜 cargo 에 조각 기록을 못 넣었어요"
  out="$(NIGHTLY_SHARD=3/4 SECURITY_PACK_SHARD="$k/4" iso_nightly "$rsh" "$rsh/bin")" || fail "nightly(조각 $k/4): 초록이어야 해요 — $out"
  grep -Eq -- "^test .*--workspace.* SHARD=$k/4$" "$rsh/cargo.log" || fail "nightly(조각 $k/4): 전량 실행에 제 조각을 넘기지 않았어요 — $(cat "$rsh/cargo.log")"
  want_in "nightly(조각 $k/4)" "$out" "- 조각: $k/4" '통과 하한 150'
  if [ "$k" = 1 ]; then
    grep -Eq -- '^replay prod_role_conformance_pg SHARD=none$' "$rsh/cargo.log" || fail "nightly(조각 1/4): prod_role 을 조각 없이 따로 돌지 않았어요 — $(cat "$rsh/cargo.log")"
  else
    if grep -Fq 'prod_role_conformance_pg' "$rsh/cargo.log"; then fail "nightly(조각 2/4): prod_role 은 조각 1 몫이에요"; fi
    if grep -Fq 'quar_pg' "$rsh/cargo.log"; then fail "nightly(조각 2/4): 격리 실행은 조각 1 몫이에요"; fi
    want_in "nightly(조각 2/4)" "$out" '조각 1 몫이에요'
  fi
done
out="$(SECURITY_PACK_SHARD=1/4 SECURITY_PACK_TARGET_DB=0 iso_nightly "$rsh" "$rsh/bin")" && fail "nightly(조각): 실행기 없이 나눠 돌았어요"
want_in "nightly(조각 · 실행기 끔)" "$out" '타깃마다 새 DB 실행기가 있어야'
# ── 대상 병렬 실행(#5495) ──────────────────────────────────────────────────────────────
# `run` 은 선택 대상을 SECURITY_PACK_JOBS(기본 4)개씩 **동시에**, 대상마다 템플릿 복제 DB 에서 돈다. 가짜 cargo·psql·rustc 로 DB 없이:
# (1) 정말 겹쳐 돌고 상한을 지킨다 (2) 직렬(JOBS=1)과 같은 대상·같은 시험 수가 돈다 (3) 대상 하나가 빨강·0개·결과 없음이면
# 잡이 빨갛고 **어느 대상인지** 찍힌다(집합 대조 — 숫자만 맞춰서는 통과하지 못한다).
mk_run_bin() { # <bin 디렉터리> <상태 디렉터리> — 가짜 cargo(동시에 도는 개수를 conc.log 에 적는다)·psql·rustc
  mkdir -p "$1" "$2/running"; : >"$2/conc.log"; : >"$2/calls.log"; : >"$2/psql.log"
  mk_fake_psql "$1" "$2/psql.log"
  printf '#!/usr/bin/env bash\n[ "$1" = -vV ] && echo "host: x86_64-unknown-linux-gnu"\n' >"$1/rustc"
  local m crate="${1%/bin}/server-rust/crates/fake"
  for m in good_pg good_pg2 good_pg3 good_pg4 good_pg5 good_pg6; do
    printf '#[path = "tests/%s.rs"]\nmod %s;\n' "$m" "$m"
  done >"$crate/integration.rs"
  cat >"$1/cargo" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$2/builds"
echo '{"reason":"compiler-artifact","target":{"kind":["test"],"name":"fake_integration"},"manifest_path":"$crate/Cargo.toml","executable":"$1/fake_integration-123"}'
EOF
  cat >"$1/fake_integration-123" <<EOF
#!/usr/bin/env bash
if [ "\$1" = --list ]; then
  for t in good_pg good_pg2 good_pg3 good_pg4 good_pg5 good_pg6; do
    [ "\$t" != "\${FAKE_MISSING:-}" ] || continue
    for n in a b c; do echo "\$t::\$n: test"; done
  done
  exit 0
fi
target="\${4%%::*}"
[ "\$*" = "--ignored --test-threads=1 --exact \$target::a \$target::b \$target::c" ] || exit 8
if [ "\${FAKE_SHORT:-}" = "\$target" ]; then
  echo 'running 2 tests'
  echo 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.10s'
  exit 0
fi
echo 'running 3 tests'
touch "$2/running/\$\$"
ls "$2/running" | wc -l | tr -d ' ' >>"$2/conc.log"
echo "\$target RUNNER=\${CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER:-unset} TPL=\${NIGHTLY_DB_TEMPLATE:-unset} PSQL=\$(command -v psql)" >>"$2/calls.log"
sleep "\${FAKE_CARGO_SLEEP:-0}"
rm -f "$2/running/\$\$"
echo '    Finished \`test\` profile [unoptimized] target(s) in 0.50s'
if [ "\${FAKE_CARGO_RETRY:-}" = "\$target" ]; then echo '[psql-retry] 역할 DDL 충돌(tuple concurrently updated) — 다시 시도 1/12' >&2; fi
if [ "\${FAKE_CARGO_FAIL:-}" = "\$target" ]; then
  echo 'test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s'; exit 101
fi
if [ "\${FAKE_CARGO_ZERO:-}" = "\$target" ]; then
  echo 'test result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.10s'; exit 0
fi
echo 'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s'
EOF
  chmod +x "$1/rustc" "$1/cargo" "$1/fake_integration-123"
}
run_pack() { # <루트> <bin> <packer 스크립트> [VAR=값…] — 출력과 종료 코드를 그대로 낸다
  local r="$1" bin="$2" packer="$3"; shift 3
  env "$@" PATH="$bin:$PATH" PSQL_BIN="$bin/psql" DATABASE_URL='postgres://u:p@127.0.0.1:5432/db' \
    SECURITY_PACK_ROOT="$r" SECURITY_PACK_TODAY="$NOW" SECURITY_PACK_OUT="$r/out" "$packer" run 2>&1
}
max_conc() { sort -n "$1/conc.log" | tail -n 1; }
rp="$TMP/par"; mk_quar_tree "$rp"; mk_run_bin "$rp/bin" "$rp/st"
out="$(run_pack "$rp" "$rp/bin" "$PACK" SECURITY_PACK_JOBS=4 FAKE_CARGO_SLEEP=1)" || fail "병렬: 초록이어야 해요 — $out"
want_in "병렬(초록)" "$out" '대상 6개를 4개씩 동시에' 'PASS targets=6 tests=18 ' ' jobs=4 retries=0'
[ "$(grep -c '^\[security-pack\] ok fake/' <<<"$out")" = 6 ] || fail "병렬: 대상마다 ok 줄이 하나씩이어야 해요 — $out"
[ "$(wc -l <"$rp/st/calls.log" | tr -d ' ')" = 6 ] || fail "병렬: 실행 파일을 모듈마다 한 번씩 부르지 않았어요 — $(cat "$rp/st/calls.log")"
[ "$(wc -l <"$rp/st/builds")" -eq 1 ] && grep -Fq -- '--no-run --message-format=json-render-diagnostics -p fake --test fake_integration' "$rp/st/builds" || fail "한 번에 짓지 않았어요"
if missing="$(run_pack "$rp" "$rp/bin" "$PACK" FAKE_MISSING=good_pg3)"; then fail "실행 파일에 없는 모듈이 초록"; fi
want_in "모듈 누락" "$missing" '빈 초록' 'fake/good_pg3'
[ "$(max_conc "$rp/st")" -ge 2 ] || fail "병렬: 대상이 겹쳐 돌지 않았어요(동시 개수 최대 $(max_conc "$rp/st")) — 직렬과 같아요"
[ "$(max_conc "$rp/st")" -le 4 ] || fail "병렬: 동시 개수가 상한 4 를 넘었어요($(max_conc "$rp/st"))"
[ "$(grep -c 'RUNNER=.*/infra/security-pack/nightly-target-db.sh TPL=nt_template' "$rp/st/calls.log")" = 6 ] \
  || fail "병렬: 모든 cargo 호출에 대상별 DB 실행기를 걸지 않았어요 — $(cat "$rp/st/calls.log")"
[ "$(grep -c 'PSQL=.*/infra/security-pack/shim/psql$' "$rp/st/calls.log")" = 6 ] \
  || fail "병렬: 모든 cargo 호출의 PATH 맨 앞에 psql 대리인(infra/security-pack/shim)을 두지 않았어요 — $(cat "$rp/st/calls.log")"
grep -Fq 'CREATE DATABASE "nt_template" TEMPLATE "db" ALLOW_CONNECTIONS false' "$rp/st/psql.log" || fail "병렬: setup 이 끝난 DB 에서 템플릿을 만들지 않았어요 — $(cat "$rp/st/psql.log")"
[ "$(grep -c 'DROP DATABASE IF EXISTS "nt_template"' "$rp/st/psql.log")" = 2 ] || fail "병렬: 끝에 템플릿을 지우지 않았어요 — $(cat "$rp/st/psql.log")"
# The same fixture must execute the exact same names from nextest metadata without Cargo.
pre="$TMP/prebuilt"; mk_quar_tree "$pre"; mk_run_bin "$pre/bin" "$pre/st"
root="$pre/server-rust"
meta="$root/target/nextest"; mkdir -p "$meta" "$root/target/debug/deps"
exe="$root/target/debug/deps/fake_integration-123"
cp "$pre/bin/fake_integration-123" "$exe"
cat >"$meta/cargo-metadata.json" <<EOF
{"workspace_root":"$root","target_directory":"$root/target","packages":[{"id":"fake","manifest_path":"$root/crates/fake/Cargo.toml"}]}
EOF
cat >"$meta/binaries-metadata.json" <<EOF
{"rust-build-meta":{"non-test-binaries":{"fake":[{"kind":"bin-exe","path":"debug/probe"}]}},"rust-binaries":{"fake::fake_integration":{"kind":"test","binary-name":"fake_integration","package-id":"fake","binary-path":"$exe"}}}
EOF
if SECURITY_PACK_ROOT="$pre" "$PACK" verify-parts >/dev/null 2>&1; then fail "자식 실행 파일 누락이 초록"; fi
cp "$exe" "$root/target/debug/probe"
SECURITY_PACK_ROOT="$pre" "$PACK" verify-parts | grep -Fq '18 identical test names' || fail "시험 이름 대조"
out_pre="$(run_pack "$pre" "$pre/bin" "$PACK" SECURITY_PACK_PREBUILT=1)" || fail "$out_pre"
want_in "빌드 재사용" "$out_pre" 'PASS targets=6 tests=18 '
mv "$exe" "$exe.missing"
if run_pack "$pre" "$pre/bin" "$PACK" SECURITY_PACK_PREBUILT=1 >/dev/null; then fail "실행 파일 누락이 초록"; fi
[ ! -e "$pre/st/builds" ] || fail "미리 지은 시험에서 cargo를 불렀어요"
# 대상 로그에 남은 psql 재시도 횟수가 PASS 줄에 보인다(0 에서 멀어지면 병렬이 흔들린다는 신호).
rr="$TMP/par-retry"; mk_quar_tree "$rr"; mk_run_bin "$rr/bin" "$rr/st"
out_r="$(run_pack "$rr" "$rr/bin" "$PACK" FAKE_CARGO_RETRY=good_pg3)" || fail "병렬(재시도 표시): 초록이어야 해요 — $out_r"
want_in "병렬(재시도 표시)" "$out_r" 'PASS targets=6 tests=18 ' ' jobs=4 retries=1'
# 직렬(JOBS=1)과 같은 대상·같은 시험 수 — 같은 선택 목록·같은 가짜 cargo 에서 숫자가 정확히 같아야 한다.
rs="$TMP/ser"; mk_quar_tree "$rs"; mk_run_bin "$rs/bin" "$rs/st"
out_s="$(run_pack "$rs" "$rs/bin" "$PACK" SECURITY_PACK_JOBS=1 SECURITY_PACK_TARGET_DB=0)" || fail "직렬: 초록이어야 해요 — $out_s"
want_in "직렬(초록)" "$out_s" 'PASS targets=6 tests=18 '
[ "$(max_conc "$rs/st")" = 1 ] || fail "직렬: 대상이 겹쳐 돌았어요(최대 $(max_conc "$rs/st"))"
[ ! -s "$rs/st/psql.log" ] || fail "직렬: DB 를 만졌어요(예전 방식은 한 DB 에서 차례로) — $(cat "$rs/st/psql.log")"
grep -Fq 'RUNNER=unset' "$rs/st/calls.log" || fail "직렬: 대상별 DB 실행기가 걸렸어요"
grep -Fq '/infra/security-pack/shim/psql' "$rs/st/calls.log" && fail "직렬: psql 대리인이 PATH 에 걸렸어요(예전 방식은 그대로여야 해요)"
[ "$(sed -n 's/.*PASS \(targets=[0-9]* tests=[0-9]*\) .*/\1/p' <<<"$out")" = "$(sed -n 's/.*PASS \(targets=[0-9]* tests=[0-9]*\) .*/\1/p' <<<"$out_s")" ] \
  || fail "직렬과 병렬의 대상·시험 수가 달라요 — 병렬 '$out' / 직렬 '$out_s'"
# 상한: 2개씩이면 동시 개수가 정확히 2 를 넘지 않는다.
rc2="$TMP/par2"; mk_quar_tree "$rc2"; mk_run_bin "$rc2/bin" "$rc2/st"
out2="$(run_pack "$rc2" "$rc2/bin" "$PACK" SECURITY_PACK_JOBS=2 FAKE_CARGO_SLEEP=1)" || fail "병렬(2): 초록이어야 해요 — $out2"
[ "$(max_conc "$rc2/st")" = 2 ] || fail "병렬(2): 동시 개수가 2 가 아니에요(최대 $(max_conc "$rc2/st"))"
# 디코더 자식(#6145): 선택된 시험이 `momo-expression-decoder` 를 쓰면 대상을 돌기 전에 그 bin 을 한 번만 빌드한다(위 6건은 쓰지
# 않아서 cargo 를 대상마다 한 번씩만 불렀다). 빌드가 빨강이면 대상을 돌지 않고 빨강이다. 가짜 cargo 앞에 `--bins` 호출만 가로채는
# 껍데기를 둔다(위 가짜 cargo 는 --test 가 없는 호출을 빈 대상 이름으로 읽는다).
wrap_build() { # <bin 디렉터리> <빌드 기록> <종료 코드>
  mv "$1/cargo" "$1/cargo.inner"
  cat >"$1/cargo" <<EOF
#!/usr/bin/env bash
case " \$* " in *" --bins "*) echo "build \$*" >>"$2"; [ "$3" = 0 ] || echo 'error: could not compile momo-expressions'; exit $3 ;; esac
exec "$1/cargo.inner" "\$@"
EOF
  chmod +x "$1/cargo"
}
rd="$TMP/par-decoder"; mk_quar_tree "$rd"; mk_run_bin "$rd/bin" "$rd/st"; wrap_build "$rd/bin" "$rd/st/build.log" 0
printf '// expression_children::ready("momo-expression-decoder")\n' >>"$rd/server-rust/crates/fake/tests/good_pg3.rs"
out_d="$(run_pack "$rd" "$rd/bin" "$PACK")" || fail "디코더: 초록이어야 해요 — $out_d"
want_in "디코더(초록)" "$out_d" '디코더 자식을 써요' 'PASS targets=6 tests=18 '
[ "$(wc -l <"$rd/st/build.log" | tr -d ' ')" = 1 ] || fail "디코더: 빌드는 한 번이어야 해요 — $(cat "$rd/st/build.log")"
grep -Fq -- '-p momo-expressions --bins' "$rd/st/build.log" || fail "디코더: momo-expressions 의 bin 을 빌드하지 않았어요 — $(cat "$rd/st/build.log")"
[ "$(wc -l <"$rd/st/calls.log" | tr -d ' ')" = 6 ] || fail "디코더: 대상은 여전히 한 번씩이어야 해요 — $(cat "$rd/st/calls.log")"
grep -Fq '디코더 자식을 써요' <<<"$out" && fail "디코더: 쓰지 않는 선택인데 빌드했어요 — $out"
# 조립기 자식(momo-expression-assembler)만 쓰는 선택이어도 같은 길로 빌드한다(#6343).
rda="$TMP/par-assembler"; mk_quar_tree "$rda"; mk_run_bin "$rda/bin" "$rda/st"; wrap_build "$rda/bin" "$rda/st/build.log" 0
printf '// expression_children::ready("momo-expression-assembler")\n' >>"$rda/server-rust/crates/fake/tests/good_pg4.rs"
out_da="$(run_pack "$rda" "$rda/bin" "$PACK")" || fail "조립기: 초록이어야 해요 — $out_da"
[ "$(wc -l <"$rda/st/build.log" | tr -d ' ')" = 1 ] || fail "조립기: 빌드는 한 번이어야 해요 — $(cat "$rda/st/build.log")"
grep -Fq -- '-p momo-expressions --bins' "$rda/st/build.log" || fail "조립기: momo-expressions 의 bin 을 빌드하지 않았어요 — $(cat "$rda/st/build.log")"
rdf="$TMP/par-decoder-red"; mk_quar_tree "$rdf"; mk_run_bin "$rdf/bin" "$rdf/st"; wrap_build "$rdf/bin" "$rdf/st/build.log" 101
printf '// momo-expression-decoder\n' >>"$rdf/server-rust/crates/fake/tests/good_pg.rs"
if out_d="$(run_pack "$rdf" "$rdf/bin" "$PACK")"; then fail "디코더: 빌드가 빨강인데 초록 — $out_d"; fi
want_in "디코더(빌드 빨강)" "$out_d" '빨강: 디코더 자식 빌드'
[ ! -s "$rdf/st/calls.log" ] || fail "디코더: 빌드가 빨강인데 대상을 돌았어요 — $(cat "$rdf/st/calls.log")"
# 대상별 DB 를 끄면 동시에 못 돈다(공용 DB 에서 겹치면 서로 깨뜨린다) — 차례로 돌고 알려 준다.
rt="$TMP/par-nodb"; mk_quar_tree "$rt"; mk_run_bin "$rt/bin" "$rt/st"
out_t="$(run_pack "$rt" "$rt/bin" "$PACK" SECURITY_PACK_JOBS=4 SECURITY_PACK_TARGET_DB=0 FAKE_CARGO_SLEEP=1)" || fail "병렬(TARGET_DB=0): 초록이어야 해요 — $out_t"
want_in "병렬(TARGET_DB=0)" "$out_t" '동시에 못 돌아요' 'PASS targets=6 tests=18 '
[ "$(max_conc "$rt/st")" = 1 ] && [ ! -s "$rt/st/psql.log" ] || fail "병렬(TARGET_DB=0): 공용 DB 에서 겹쳐 돌았어요"
for bad_jobs in 0 abc 04 -1; do
  rj="$TMP/par-jobs$bad_jobs"; mk_quar_tree "$rj"; mk_run_bin "$rj/bin" "$rj/st"
  if out_j="$(run_pack "$rj" "$rj/bin" "$PACK" SECURITY_PACK_JOBS="$bad_jobs")"; then fail "병렬: SECURITY_PACK_JOBS='$bad_jobs' 인데 초록"; fi
  grep -Fq 'SECURITY_PACK_JOBS 는 1 이상의 정수' <<<"$out_j" || fail "병렬: JOBS='$bad_jobs' 가 다른 이유로 빨강 — $out_j"
  [ ! -s "$rj/st/calls.log" ] || fail "병렬: JOBS='$bad_jobs' 인데 cargo 를 불렀어요"
done
# 한 대상이 빨강이면 잡이 빨갛고 그 대상이 찍힌다. 나머지는 끝까지 돌아 한 번에 모두 보인다.
rf="$TMP/par-fail"; mk_quar_tree "$rf"; mk_run_bin "$rf/bin" "$rf/st"
if out_f="$(run_pack "$rf" "$rf/bin" "$PACK" FAKE_CARGO_FAIL=good_pg3)"; then fail "병렬: 대상 하나가 빨강인데 초록"; fi
want_in "병렬(대상 빨강)" "$out_f" 'fake/good_pg3' '병렬 실행 빨강' '결과가 없는 대상: fake/good_pg3' '::error title=Security pack 대상 빨강::fake/good_pg3'
grep -Fq 'PASS' <<<"$out_f" && fail "병렬: 빨강인데 PASS 줄이 있어요"
grep -Fq '[security-pack] ok fake/good_pg6 ' <<<"$out_f" || fail "병렬: 한 대상이 빨강이어도 나머지는 끝까지 돌아야 해요 — $out_f"
# 0개를 실행한 대상(빈 초록)도 빨강이고 어느 대상인지 찍힌다.
rz="$TMP/par-zero"; mk_quar_tree "$rz"; mk_run_bin "$rz/bin" "$rz/st"
if out_z="$(run_pack "$rz" "$rz/bin" "$PACK" FAKE_CARGO_ZERO=good_pg2)"; then fail "병렬: 0개를 실행한 대상인데 초록"; fi
want_in "병렬(0개)" "$out_z" '빈 초록' 'fake/good_pg2'
if short="$(run_pack "$rz" "$rz/bin" "$PACK" FAKE_SHORT=good_pg2)"; then fail "시험 일부만 통과했는데 초록"; fi
want_in "일부 누락" "$short" '선택 수와 통과 수' 'fake/good_pg2'
# ── psql 대리인(infra/security-pack/shim/psql) ───────────────────────────────────────────
# 시험 실행 파일이 시작 때 `psql -f bootstrap_roles.sql` 로 클러스터 전역 역할 DDL 을 다시 적용하므로, 대상을 동시에 시작하면
# `tuple concurrently updated` 로 죽는다(실측). 대리인은 그 호출에서 **그 오류 하나만** 다시 시도하고 나머지는 그대로 넘긴다.
SHIM="$REPO_ROOT/infra/security-pack/shim/psql"
[ -x "$SHIM" ] || fail "psql 대리인이 없거나 실행 권한이 없어요: $SHIM"
mk_shim_env() { # <이름> — 실제 psql 흉내(호출 횟수·인자를 적는다). FAKE_MODE: ok | transient2 | transient_always | other
  local d="$TMP/shim-$1"; mkdir -p "$d"; : >"$d/args"; rm -f "$d/count"
  cat >"$d/realpsql" <<EOF
#!/usr/bin/env bash
n=\$(( \$(cat "$d/count" 2>/dev/null || echo 0) + 1 )); echo \$n >"$d/count"
echo "ARGS: \$*" >>"$d/args"
case "\${FAKE_MODE:-ok}" in
  transient2) if [ "\$n" -le 2 ]; then echo 'psql: ERROR:  tuple concurrently updated' >&2; exit 3; fi ;;
  transient_always) echo 'psql: ERROR:  tuple concurrently updated' >&2; exit 3 ;;
  other) echo 'psql: ERROR:  permission denied for table x' >&2; exit 4 ;;
esac
echo "out-\$n"
EOF
  chmod +x "$d/realpsql"; printf '%s' "$d"
}
shim_call() { # <dir> <FAKE_MODE> <인자…> — 종료 코드를 그대로 낸다
  local d="$1" mode="$2"; shift 2
  FAKE_MODE="$mode" PSQL_BIN="$d/realpsql" PSQL_RETRY_SLEEP=0 PSQL_RETRY_MAX="${PSQL_RETRY_MAX:-12}" "$SHIM" "$@"
}
BOOT=/x/infra/rust/sql/bootstrap_roles.sql
d="$(mk_shim_env retry)"; out_h="$(shim_call "$d" transient2 postgres://u@h/db -v ON_ERROR_STOP=1 --single-transaction -f $BOOT 2>&1)" \
  || fail "대리인: 일시 오류 두 번 뒤 성공해야 해요 — $out_h"
[ "$(cat "$d/count")" = 3 ] || fail "대리인: 세 번째 시도에서 성공해야 해요(호출 $(cat "$d/count")회)"
want_in "대리인(재시도)" "$out_h" 'out-3' '다시 시도 1/12' '다시 시도 2/12'
grep -Fq 'psql: ERROR:' <<<"$out_h" && fail "대리인: 성공했는데 실패한 시도의 psql 오류가 출력에 남았어요 — $out_h"
d="$(mk_shim_env same-args)"; shim_call "$d" transient2 postgres://u@h/db -v ON_ERROR_STOP=1 --single-transaction -f $BOOT >/dev/null 2>&1
[ "$(sort -u "$d/args" | wc -l | tr -d ' ')" = 1 ] || fail "대리인: 다시 시도할 때 인자가 달라졌어요 — $(cat "$d/args")"
d="$(mk_shim_env file-eq)"; shim_call "$d" transient2 postgres://u@h/db --file=$BOOT >/dev/null 2>&1 || fail "대리인: --file=… 형태도 감싸야 해요"
[ "$(cat "$d/count")" = 3 ] || fail "대리인: --file=… 형태가 다시 시도되지 않았어요(호출 $(cat "$d/count")회)"
d="$(mk_shim_env other)"; rc=0; out_h="$(shim_call "$d" other postgres://u@h/db -f $BOOT 2>&1)" || rc=$?
[ "$rc" = 4 ] && [ "$(cat "$d/count")" = 1 ] || fail "대리인: 다른 오류는 다시 시도하지 않고 종료 코드(4)를 그대로 내야 해요(rc=$rc, 호출 $(cat "$d/count")회)"
grep -Fq 'permission denied for table x' <<<"$out_h" || fail "대리인: 다른 오류의 출력이 사라졌어요 — $out_h"
d="$(mk_shim_env cap)"; rc=0; out_h="$(PSQL_RETRY_MAX=3 shim_call "$d" transient_always postgres://u@h/db -f $BOOT 2>&1)" || rc=$?
[ "$rc" = 3 ] && [ "$(cat "$d/count")" = 3 ] || fail "대리인: 상한(3)에서 멈추고 마지막 종료 코드(3)를 내야 해요(rc=$rc, 호출 $(cat "$d/count")회)"
grep -Fq 'tuple concurrently updated' <<<"$out_h" || fail "대리인: 상한에서 멈출 때 마지막 오류를 보여 줘야 해요 — $out_h"
# 감싸지 않는 호출: 같은 일시 오류 문구가 나와도 한 번만 부르고 그대로 넘긴다(다른 SQL 파일·-c 는 건드리지 않는다).
d="$(mk_shim_env passthrough)"; rc=0; shim_call "$d" transient_always postgres://u@h/db -c 'select 1' >/dev/null 2>&1 || rc=$?
[ "$rc" = 3 ] && [ "$(cat "$d/count")" = 1 ] || fail "대리인: bootstrap 이 아닌 호출을 감쌌어요(rc=$rc, 호출 $(cat "$d/count")회)"
d="$(mk_shim_env other-file)"; rc=0; shim_call "$d" transient_always postgres://u@h/db -f /x/seed.sql >/dev/null 2>&1 || rc=$?
[ "$rc" = 3 ] && [ "$(cat "$d/count")" = 1 ] || fail "대리인: 다른 SQL 파일(-f)을 감쌌어요(rc=$rc, 호출 $(cat "$d/count")회)"
d="$(mk_shim_env args-pass)"; shim_call "$d" ok postgres://u@h/db -v 'a=b c' -c "select 'x y'" >/dev/null 2>&1
grep -Fxq "ARGS: postgres://u@h/db -v a=b c -c select 'x y'" "$d/args" || fail "대리인: 감싸지 않는 호출의 인자를 바꿨어요 — $(cat "$d/args")"
# 집합 대조가 정말 실패할 수 있는지: 병렬 실행기의 결과 기록을 일부러 깬 사본에서 빨강이어야 한다.
# 사본은 스크립트와 실행기를 같은 상대 위치에 복사하고, 결과를 적는 한 줄만 리터럴로 바꾼다(정규식 아님 — 인용 사고를 막는다).
OK_OLD="$(cat <<'EOF'
    printf '%s/%s passed=%s\n' "$pkg" "$test" "$n" >"$res/$pkg.$test.ok"
EOF
)"
mut_pack() { # <이름> <바꿀 줄> — 사본 스크립트 경로를 낸다
  local m="$TMP/mutpack-$1"
  mkdir -p "$m/scripts" "$m/infra/security-pack/shim"
  cp "$REPO_ROOT/infra/security-pack/modules.py" "$m/infra/security-pack/"; cp "$RUNNER" "$m/infra/security-pack/nightly-target-db.sh"; cp "$SHIM" "$m/infra/security-pack/shim/psql"
  OLD="$OK_OLD" NEW="$2" awk '$0 == ENVIRON["OLD"] { print ENVIRON["NEW"]; next } { print }' "$PACK" >"$m/scripts/security_pack.sh"
  chmod +x "$m/scripts/security_pack.sh"
  cmp -s "$PACK" "$m/scripts/security_pack.sh" && fail "$1: 변이가 적용되지 않았어요(결과를 적는 줄이 바뀜)"
  printf '%s' "$m/scripts/security_pack.sh"
}
mut_run() { # <이름> <바꿀 줄> — 변이 사본으로 새 트리에서 `run`. 출력과 종료 코드를 그대로 낸다
  local m r="$TMP/par-$1"
  m="$(mut_pack "$1" "$2")"
  mk_quar_tree "$r"; mk_run_bin "$r/bin" "$r/st"
  run_pack "$r" "$r/bin" "$m"
}
if out_m="$(mut_run no-result '    [ "$test" = good_pg4 ] || printf '"'"'%s/%s passed=%s\n'"'"' "$pkg" "$test" "$n" >"$res/$pkg.$test.ok"')"; then
  fail "병렬: 결과 파일이 빠진 대상(good_pg4)인데 초록 — 집합 대조가 실패할 수 없는 가드예요"
fi
want_in "병렬(결과 없음)" "$out_m" '결과가 없는 대상: fake/good_pg4' '결과 없음 1개'
if out_m="$(mut_run zero-result '    printf '"'"'%s/%s passed=%s\n'"'"' "$pkg" "$test" "$([ "$test" = good_pg5 ] && echo 0 || echo "$n")" >"$res/$pkg.$test.ok"')"; then
  fail "병렬: 통과 0개로 기록된 대상(good_pg5)인데 초록 — 집계가 0 을 걸러내지 못해요"
fi
want_in "병렬(통과 0 기록)" "$out_m" '통과 개수가 0 이거나 숫자가 아닌 대상: fake/good_pg5'
if out_m="$(mut_run extra-result '    printf '"'"'%s/%s passed=%s\n'"'"' "$pkg" "$([ "$test" = good_pg6 ] && echo ghost || echo "$test")" "$n" >"$res/$pkg.$test.ok"')"; then
  fail "병렬: 선택에 없는 이름(ghost)으로 기록된 결과인데 초록"
fi
want_in "병렬(선택에 없는 결과)" "$out_m" '선택에 없는 결과: fake/ghost' '결과가 없는 대상: fake/good_pg6'
# 대조군: 줄을 같은 내용으로 "바꾼" 사본(같은 복사 절차)은 초록이어야 변이 시험이 "사본이라서 빨강"이 아니라는 것이 보인다.
m="$TMP/mutpack-control"; mkdir -p "$m/scripts" "$m/infra/security-pack/shim"
cp "$PACK" "$m/scripts/security_pack.sh"; cp "$REPO_ROOT/infra/security-pack/modules.py" "$m/infra/security-pack/"; cp "$RUNNER" "$m/infra/security-pack/nightly-target-db.sh"; cp "$SHIM" "$m/infra/security-pack/shim/psql"
rm_="$TMP/par-control"; mk_quar_tree "$rm_"; mk_run_bin "$rm_/bin" "$rm_/st"
out_m="$(run_pack "$rm_" "$rm_/bin" "$m/scripts/security_pack.sh")" || fail "병렬: 변이 없는 사본(대조군)이 빨강 — $out_m"
want_in "병렬(대조군)" "$out_m" 'PASS targets=6 tests=18 '
# ── 조각 분할 · 새 줄 추가 가드 (#6389) ─────────────────────────────────────────────────
# 1) 진짜 레포 선택 목록의 1/2 + 2/2 합집합 == 전체(빠진 것 0 · 겹친 것 0 · 선택 밖 0).
check_shard_partition() { # <라벨> <선택 파일 경로> <루트 경로> <패커 경로>
  local label="$1" sel_file="$2" root_dir="$3" packer="$4"
  local d="$TMP/part-$label"
  mkdir -p "$d"
  SECURITY_PACK_ROOT="$root_dir" SECURITY_PACK_SELECTION="$sel_file" SECURITY_PACK_SHARD='' "$packer" list | LC_ALL=C sort >"$d/all"
  SECURITY_PACK_ROOT="$root_dir" SECURITY_PACK_SELECTION="$sel_file" SECURITY_PACK_SHARD=1/2 "$packer" list | LC_ALL=C sort >"$d/s1"
  SECURITY_PACK_ROOT="$root_dir" SECURITY_PACK_SELECTION="$sel_file" SECURITY_PACK_SHARD=2/2 "$packer" list | LC_ALL=C sort >"$d/s2"
  [ -s "$d/s1" ] && [ -s "$d/s2" ] || { echo "$label: 한 조각이 비었어요"; return 1; }
  local overlap missing extra
  overlap="$(LC_ALL=C comm -12 "$d/s1" "$d/s2")"
  [ -z "$overlap" ] || { echo "$label: 두 조각에 겹친 대상이 있어요: $overlap"; return 1; }
  LC_ALL=C sort "$d/s1" "$d/s2" >"$d/union"
  missing="$(LC_ALL=C comm -23 "$d/all" "$d/union")"
  extra="$(LC_ALL=C comm -13 "$d/all" "$d/union")"
  [ -z "$missing" ] || { echo "$label: 어느 조각에도 들지 않은 대상이 있어요: $missing"; return 1; }
  [ -z "$extra" ] || { echo "$label: 목록에 없는 대상이 조각에 있어요: $extra"; return 1; }
  return 0
}
check_shard_partition real "$REPO_ROOT/infra/security-pack/selection.txt" "$REPO_ROOT" "$PACK" \
  || fail "조각 분할: 진짜 선택 목록의 1/2 + 2/2 분할이 어긋났어요"
# Compare the five PR shards with the original unsplit selection, including new modules.
for i in 1 2 3 4 5; do
  SECURITY_PACK_PREBUILT=1 SECURITY_PACK_SHARD="$i/5" "$PACK" list >"$TMP/ci-$i"
  [ -s "$TMP/ci-$i" ] || fail "빈 조각 $i/5"
done
LC_ALL=C sort "$TMP"/ci-[1-5] >"$TMP/ci-union"
SECURITY_PACK_PREBUILT=1 "$PACK" list | LC_ALL=C sort | cmp - "$TMP/ci-union"
sed -E 's/-part[0-9]+$//' "$TMP/ci-union" | LC_ALL=C sort -u | cmp - "$TMP/part-real/all"
grep -Fxq 'momo-db tenant_catalog_pg' "$TMP/ci-2" || fail "음성 대조 모듈이 빠졌어요"
python3 - "$REPO_ROOT/infra/security-pack" "$TMP" <<'PYTEST'
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import modules
out = Path(sys.argv[2])
crate = out / "server"
key = (crate, "momo_server_integration")
# Uneven groups, shared executable, names with common prefixes.
names = {k: [k.split("/")[1] + "::case_" + str(i) for i in range(11)] for k in modules.PARTS}
modules.ignored = lambda exe: sum(names.values(), [])
seen = []
for i in range(1, 6):
    selected = {tuple(line.split()): key for line in (out / f"ci-{i}").read_text().splitlines()
                if line.split("-part")[0].replace(" ", "/") in names}
    for _, _, tests in modules.plan_tests(selected, {key: "exe"}).values():
        seen.extend(tests)
assert sorted(seen) == sorted(sum(names.values(), []))
PYTEST
# 2) 새 줄 추가 가드(홀수/짝수 길이 모두): 새 대상이 생기면 정확히 한 조각에만 들어간다(0개·2개 금지).
sel_add1="$TMP/real-plus-1.txt"
cp "$REPO_ROOT/infra/security-pack/selection.txt" "$sel_add1"
printf 'webhook momo-server brand_new_target_a_pg\n' >>"$sel_add1"
check_shard_partition real-plus-1 "$sel_add1" "$REPO_ROOT" "$PACK" \
  || fail "조각 분할(새 줄 +1): 새 대상이 정확히 한 조각에 들지 않았어요"
in1="$(SECURITY_PACK_SELECTION="$sel_add1" SECURITY_PACK_SHARD=1/2 "$PACK" list | grep -Fc 'momo-server brand_new_target_a_pg' || true)"
in2="$(SECURITY_PACK_SELECTION="$sel_add1" SECURITY_PACK_SHARD=2/2 "$PACK" list | grep -Fc 'momo-server brand_new_target_a_pg' || true)"
[ "$((in1 + in2))" = 1 ] || fail "조각 분할(새 줄 +1): 새 줄이 in1=$in1 in2=$in2 로 배정됐어요"
sel_add2="$TMP/real-plus-2.txt"
cp "$sel_add1" "$sel_add2"
printf 'auth momo-server brand_new_target_b_pg\n' >>"$sel_add2"
check_shard_partition real-plus-2 "$sel_add2" "$REPO_ROOT" "$PACK" \
  || fail "조각 분할(새 줄 +2): 새 대상이 정확히 한 조각에 들지 않았어요"
in1="$(SECURITY_PACK_SELECTION="$sel_add2" SECURITY_PACK_SHARD=1/2 "$PACK" list | grep -Fc 'momo-server brand_new_target_b_pg' || true)"
in2="$(SECURITY_PACK_SELECTION="$sel_add2" SECURITY_PACK_SHARD=2/2 "$PACK" list | grep -Fc 'momo-server brand_new_target_b_pg' || true)"
[ "$((in1 + in2))" = 1 ] || fail "조각 분할(새 줄 +2): 두 번째 새 줄이 in1=$in1 in2=$in2 로 배정됐어요"
# 사보타주: 조각 배정식이 마지막 줄을 떨어뜨리도록 변조한 사본에서는 위 가드가 빨강이어야 한다.
# 고정 줄 수 대신 목록 크기에서 계산해 selection.txt 크기가 바뀌어도 마지막 새 줄만 정확히 떨어뜨린다(#6443).
base_n="$(SECURITY_PACK_SHARD='' "$PACK" list | wc -l | tr -d ' ')"
add1_n="$(SECURITY_PACK_SELECTION="$sel_add1" SECURITY_PACK_SHARD='' "$PACK" list | wc -l | tr -d ' ')"
[ "$add1_n" = "$((base_n + 1))" ] || fail "조각 분할 사보타주: sel_add1 크기($add1_n)가 기본(${base_n})+1 과 달라요"
m_shard="$TMP/mut-shard-drop"
mkdir -p "$m_shard/scripts"
mkdir -p "$m_shard/infra/security-pack"
cp "$REPO_ROOT/infra/security-pack/modules.py" "$m_shard/infra/security-pack/"
sed "s/entries | python3/entries | sed '${add1_n}d' | python3/" "$PACK" >"$m_shard/scripts/security_pack.sh"
chmod +x "$m_shard/scripts/security_pack.sh"
cmp -s "$PACK" "$m_shard/scripts/security_pack.sh" && fail "조각 분할 사보타주: 변이가 적용되지 않았어요"
if out_ms="$(check_shard_partition sabotage "$sel_add1" "$REPO_ROOT" "$m_shard/scripts/security_pack.sh" 2>&1)"; then
  fail "조각 분할 사보타주: 새 줄(${add1_n}번째)을 떨어뜨린 변이가 초록이에요"
fi
grep -Fq '어느 조각에도 들지 않은 대상이 있어요: momo-server brand_new_target_a_pg' <<<"$out_ms" \
  || fail "조각 분할 사보타주: 다른 이유로 빨강이에요 — $out_ms"
# 목록 크기가 달라져도(예: 축소 목록 + 1줄) 동적 계산이 마지막 새 줄만 정확히 떨어뜨리는지 확인한다.
sel_short="$TMP/short-plus-1.txt"
grep -Ev '^[[:space:]]*(#|$)' "$REPO_ROOT/infra/security-pack/selection.txt" | head -n 10 >"$sel_short"
printf 'webhook momo-server brand_new_short_pg\n' >>"$sel_short"
short_n="$(SECURITY_PACK_SELECTION="$sel_short" SECURITY_PACK_SHARD='' "$PACK" list | wc -l | tr -d ' ')"
[ "$short_n" = 11 ] || fail "조각 분할 사보타주(축소 목록): 크기가 11이어야 해요 — $short_n"
m_shard_s="$TMP/mut-shard-drop-short"
mkdir -p "$m_shard_s/scripts"
mkdir -p "$m_shard_s/infra/security-pack"
cp "$REPO_ROOT/infra/security-pack/modules.py" "$m_shard_s/infra/security-pack/"
sed "s/entries | python3/entries | sed '${short_n}d' | python3/" "$PACK" >"$m_shard_s/scripts/security_pack.sh"
chmod +x "$m_shard_s/scripts/security_pack.sh"
if out_mss="$(check_shard_partition sabotage-short "$sel_short" "$REPO_ROOT" "$m_shard_s/scripts/security_pack.sh" 2>&1)"; then
  fail "조각 분할 사보타주(축소 목록): 새 줄(${short_n}번째)을 떨어뜨린 변이가 초록이에요"
fi
grep -Fq '어느 조각에도 들지 않은 대상이 있어요: momo-server brand_new_short_pg' <<<"$out_mss" \
  || fail "조각 분할 사보타주(축소 목록): 다른 이유로 빨강이에요 — $out_mss"
# 3) 잘못된 SECURITY_PACK_SHARD 거부 + 빈 조각 거부(빈 초록 방지).
for bad_shard in '0/2' '3/2' '1/0' 'abc' '01/2' ' ' '1/2 '; do
  if out_bs="$(SECURITY_PACK_SHARD="$bad_shard" "$PACK" list 2>&1)"; then
    fail "조각 검증: 잘못된 SECURITY_PACK_SHARD='$bad_shard' 인데 초록"
  fi
  grep -Fq 'SECURITY_PACK_SHARD' <<<"$out_bs" || fail "조각 검증: '$bad_shard' 가 다른 이유로 빨강 — $out_bs"
done
re_empty="$TMP/par-empty-shard"; mk_quar_tree "$re_empty"; mk_run_bin "$re_empty/bin" "$re_empty/st"
if out_es="$(run_pack "$re_empty" "$re_empty/bin" "$PACK" SECURITY_PACK_SHARD=7/10)"; then
  fail "조각 실행: 배정된 대상이 0개인 조각(7/10)인데 초록"
fi
want_in "조각 실행(빈 조각)" "$out_es" '배정된 대상이 0개예요(빈 초록 방지)'
[ ! -s "$re_empty/st/calls.log" ] || fail "조각 실행(빈 조각): cargo 를 불렀어요"
# 4) 5조각 병렬 모의 실행: 각 조각의 RAN_FILE 합집합 == 전체(빠진 것 0 · 겹친 것 0), 표현 자식도 해당 조각만 빌드.
rs1="$TMP/shard-run-1"; mk_quar_tree "$rs1"; mk_run_bin "$rs1/bin" "$rs1/st"; wrap_build "$rs1/bin" "$rs1/st/build.log" 0
rs2="$TMP/shard-run-2"; mk_quar_tree "$rs2"; mk_run_bin "$rs2/bin" "$rs2/st"; wrap_build "$rs2/bin" "$rs2/st/build.log" 0
# good_pg4 는 4번째 줄(2/2 조각) — 2/2 만 디코더 자식을 빌드하고 1/2 은 건너뛰어야 한다.
printf '// expression_children::ready("momo-expression-decoder")\n' >>"$rs1/server-rust/crates/fake/tests/good_pg4.rs"
printf '// expression_children::ready("momo-expression-decoder")\n' >>"$rs2/server-rust/crates/fake/tests/good_pg4.rs"
out_s1="$(run_pack "$rs1" "$rs1/bin" "$PACK" SECURITY_PACK_SHARD=1/2 SECURITY_PACK_RAN_FILE="$rs1/ran.txt")" \
  || fail "조각 1/2 실행: 초록이어야 해요 — $out_s1"
out_s2="$(run_pack "$rs2" "$rs2/bin" "$PACK" SECURITY_PACK_SHARD=2/2 SECURITY_PACK_RAN_FILE="$rs2/ran.txt")" \
  || fail "조각 2/2 실행: 초록이어야 해요 — $out_s2"
want_in "조각 1/2" "$out_s1" '조각 1/2: 대상 3개를' 'PASS shard=1/2 targets=3 tests=9 '
want_in "조각 2/2" "$out_s2" '조각 2/2: 대상 3개를' 'PASS shard=2/2 targets=3 tests=9 '
[ ! -s "$rs1/st/build.log" ] || fail "조각 1/2: 디코더 자식을 안 쓰는데 빌드했어요 — $(cat "$rs1/st/build.log")"
[ "$(wc -l <"$rs2/st/build.log" | tr -d ' ')" = 1 ] || fail "조각 2/2: 디코더 자식을 한 번 빌드해야 해요 — $(cat "$rs2/st/build.log")"
[ -z "$(LC_ALL=C comm -12 "$rs1/ran.txt" "$rs2/ran.txt")" ] || fail "조각 실행: 두 조각의 RAN_FILE 에 겹침이 있어요"
LC_ALL=C sort "$rs1/ran.txt" "$rs2/ran.txt" >"$TMP/shard-union.txt"
SECURITY_PACK_ROOT="$rs1" SECURITY_PACK_SHARD='' "$PACK" list | awk '{print $1 "/" $2}' | LC_ALL=C sort >"$TMP/shard-want.txt"
cmp -s "$TMP/shard-union.txt" "$TMP/shard-want.txt" \
  || fail "조각 실행: 1/2 + 2/2 RAN_FILE 합집합이 전체 선택과 달라요 — $(diff -u "$TMP/shard-want.txt" "$TMP/shard-union.txt" || true)"
# 직렬 실행에서도 SECURITY_PACK_RAN_FILE 이 정확히 기록된다.
rss="$TMP/shard-run-ser"; mk_quar_tree "$rss"; mk_run_bin "$rss/bin" "$rss/st"
out_ss="$(run_pack "$rss" "$rss/bin" "$PACK" SECURITY_PACK_JOBS=1 SECURITY_PACK_SHARD=1/2 SECURITY_PACK_RAN_FILE="$rss/ran.txt")" \
  || fail "직렬 조각 1/2: 초록이어야 해요 — $out_ss"
want_in "직렬 조각 1/2" "$out_ss" 'PASS shard=1/2 targets=3 tests=9 '
cmp -s "$rss/ran.txt" "$rs1/ran.txt" || fail "직렬 조각 1/2: RAN_FILE 이 병렬과 달라요"

# ── 음성 대조 템플릿 DB 복제 (#6389) ────────────────────────────────────────────────────
# `negative` 는 새 DB 에 마이그레이션을 처음부터 다시 얹지 않고 setup 이 준비한 깨끗한 DB 를
# `CREATE DATABASE ... TEMPLATE "<curdb>"` 로 복제해 쓴다. 가짜 psql·cargo·migrate.sh 로 DB 없이 검증.
mk_neg_tree() { # <루트> <migrated t|f> <cargo_mode expected_red|green|other_red> [clone_fail 0|1]
  local r="$1" mig="$2" cmode="$3" cfail="${4:-0}"
  mk_quar_tree "$r"
  mkdir -p "$r/infra/security-pack/negative" "$r/scripts" "$r/bin"
  printf 'CREATE TABLE public.sec03_negative_unforced (id bigserial, workspace_id uuid);\n' >"$r/infra/security-pack/negative/unforced_tenant_table.sql"
  # migrate.sh 가 호출되면 즉시 실패하도록 덫을 둔다 — 복제 방식은 migrate.sh 를 부르지 않아야 한다.
  cat >"$r/scripts/migrate.sh" <<'EOF'
#!/usr/bin/env bash
echo "BUG: migrate.sh should not be called by cmd_negative" >&2
exit 99
EOF
  chmod +x "$r/scripts/migrate.sh"
  : >"$r/psql.log"; : >"$r/cargo.log"
  cat >"$r/bin/psql" <<EOF
#!/usr/bin/env bash
url="\$1"; shift
echo "\$url | \$*" >>"$r/psql.log"
case "\$*" in
  *"CREATE DATABASE"*"TEMPLATE"*) [ "$cfail" = 1 ] && exit 1; exit 0 ;;
  *"to_regclass('public.workspace')"*) echo "$mig"; exit 0 ;;
esac
exit 0
EOF
  mkdir -p "$r/server-rust/crates/momo-db"
  touch "$r/server-rust/crates/momo-db/Cargo.toml"
  echo 'mod tenant_catalog_pg;' >"$r/server-rust/crates/momo-db/integration.rs"
  cat >"$r/bin/cargo" <<EOF
#!/usr/bin/env bash
echo '{"reason":"compiler-artifact","target":{"kind":["test"],"name":"momo_db_integration"},"manifest_path":"$r/server-rust/crates/momo-db/Cargo.toml","executable":"$r/bin/catalog"}'
EOF
  cat >"$r/bin/catalog" <<EOF
#!/usr/bin/env bash
if [ "\$1" = --list ]; then echo 'tenant_catalog_pg::probe: test'; exit 0; fi
echo "DATABASE_URL=\${DATABASE_URL:-} PGDATABASE=\${PGDATABASE:-} ARGS=\$*" >>"$r/cargo.log"
case "$cmode" in
  expected_red)
    echo "assertion failed: public.sec03_negative_unforced: RLS is not FORCEd"
    echo "test result: FAILED. 37 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s"
    exit 101 ;;
  green)
    echo "test result: ok. 38 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s"
    exit 0 ;;
  other_red)
    echo "assertion failed: connection refused"
    exit 101 ;;
esac
EOF
  chmod +x "$r/bin/psql" "$r/bin/cargo" "$r/bin/catalog"
}
run_neg() { # <루트> [DATABASE_URL]
  local r="$1" dburl="${2:-postgres://momo:momo@localhost:5432/momo}"
  PATH="$r/bin:$PATH" PSQL_BIN="$r/bin/psql" DATABASE_URL="$dburl" \
    SECURITY_PACK_ROOT="$r" SECURITY_PACK_OUT="$r/out" "$PACK" negative 2>&1
}
# 양성 대조: 깨끗한 DB 복제 + 쿼리 옵션 보존 + migrate.sh 미호출 + 종료 시 복제 DB 삭제.
rn_ok="$TMP/neg-ok"; mk_neg_tree "$rn_ok" t expected_red
out_n="$(run_neg "$rn_ok" 'postgres://momo:momo@localhost:5432/momo?sslmode=disable')" \
  || fail "음성 대조(정상 복제): 초록이어야 해요 — $out_n"
want_in "음성 대조(정상 복제)" "$out_n" 'negative OK:' 'sec03_negative_unforced' '복제 원본: momo'
neg_db="$(sed -n 's/.*CREATE DATABASE "\([^"]*\)" TEMPLATE "momo".*/\1/p' "$rn_ok/psql.log" | head -1)"
[ -n "$neg_db" ] || fail "음성 대조: 템플릿 복제 SQL 이 없어요 — $(cat "$rn_ok/psql.log")"
grep -Fq "postgres://momo:momo@localhost:5432/postgres?sslmode=disable | -qAt -v ON_ERROR_STOP=1 -c CREATE DATABASE \"$neg_db\" TEMPLATE \"momo\"" "$rn_ok/psql.log" \
  || fail "음성 대조: postgres 관리 접속 복제·쿼리 보존이 어긋났어요 — $(cat "$rn_ok/psql.log")"
grep -Fq "postgres://momo:momo@localhost:5432/$neg_db?sslmode=disable |" "$rn_ok/psql.log" \
  || fail "음성 대조: 복제 DB 에 픽스처를 적용하지 않았어요 — $(cat "$rn_ok/psql.log")"
grep -Fq "unforced_tenant_table.sql" "$rn_ok/psql.log" || fail "음성 대조: 픽스처 SQL 이 적용되지 않았어요"
grep -Fq "bootstrap_roles.sql" "$rn_ok/psql.log" && fail "음성 대조: 복제 방식인데 bootstrap_roles.sql 을 다시 돌렸어요"
grep -Fq "DATABASE_URL=postgres://momo:momo@localhost:5432/$neg_db?sslmode=disable PGDATABASE=$neg_db ARGS=--ignored --test-threads=1 --exact tenant_catalog_pg::probe" "$rn_ok/cargo.log" \
  || fail "음성 대조: cargo test 인자·DB URL 이 달라졌어요 — $(cat "$rn_ok/cargo.log")"
grep -Fq "DROP DATABASE IF EXISTS \"$neg_db\" WITH (FORCE)" "$rn_ok/psql.log" \
  || fail "음성 대조: 종료 시 복제 DB 를 지우지 않았어요 — $(cat "$rn_ok/psql.log")"
# 음성 대조 1: 마이그레이션 안 된 원본 DB 면 cargo 를 부르지 않고 빨강 + 복제 DB 정리.
rn_unmig="$TMP/neg-unmig"; mk_neg_tree "$rn_unmig" f expected_red
if out_n="$(run_neg "$rn_unmig")"; then fail "음성 대조(미마이그레이션): 초록이에요"; fi
want_in "음성 대조(미마이그레이션)" "$out_n" '마이그레이션이 적용되지 않았어요'
[ ! -s "$rn_unmig/cargo.log" ] || fail "음성 대조(미마이그레이션): cargo 를 불렀어요"
grep -Fq 'DROP DATABASE IF EXISTS "sec03_negative_' "$rn_unmig/psql.log" || fail "음성 대조(미마이그레이션): 복제 DB 를 지우지 않았어요"
# 음성 대조 2: tenant_catalog_pg 가 초록이면 실패 + 복제 DB 정리.
rn_green="$TMP/neg-green"; mk_neg_tree "$rn_green" t green
if out_n="$(run_neg "$rn_green")"; then fail "음성 대조(잘못된 초록): 통과했어요"; fi
want_in "음성 대조(잘못된 초록)" "$out_n" '음성 대조 실패'
grep -Fq 'DROP DATABASE IF EXISTS "sec03_negative_' "$rn_green/psql.log" || fail "음성 대조(잘못된 초록): 복제 DB 를 지우지 않았어요"
# 음성 대조 3: 다른 이유로 빨강(테이블 지목 없음)이면 실패 + 복제 DB 정리.
rn_other="$TMP/neg-other"; mk_neg_tree "$rn_other" t other_red
if out_n="$(run_neg "$rn_other")"; then fail "음성 대조(다른 이유 빨강): 통과했어요"; fi
want_in "음성 대조(다른 이유 빨강)" "$out_n" '다른 이유의 빨강일 수 있어요'
grep -Fq 'DROP DATABASE IF EXISTS "sec03_negative_' "$rn_other/psql.log" || fail "음성 대조(다른 이유 빨강): 복제 DB 를 지우지 않았어요"
# 음성 대조 4: 복제 실패 시 cargo 미호출 + 빨강.
rn_cfail="$TMP/neg-cfail"; mk_neg_tree "$rn_cfail" t expected_red 1
if out_n="$(run_neg "$rn_cfail")"; then fail "음성 대조(복제 실패): 초록이에요"; fi
want_in "음성 대조(복제 실패)" "$out_n" '음성 대조용 DB 복제에 실패했어요'
[ ! -s "$rn_cfail/cargo.log" ] || fail "음성 대조(복제 실패): cargo 를 불렀어요"

echo "test_security_pack: OK (lint 음성 7종 + 워크플로 배선 변이 20종·양성 대조 1종 + 야간 워크플로 배선 변이 17종 + 격리 lint 대조군 3·음성 14종 + 요약 15종 + nightly 흐름 8종 + 타깃별 DB 실행기 8종·nightly 배선 3종 + 대상 병렬 실행 + 조각 분할·새 줄 추가 가드·동적 크기 사보타주 + 음성 대조 템플릿 복제 5종 + psql 대리인 8종 + 야간 조각 실행기·nightly 조각 배선·실패 시험 이름 파일(#7245))"
