# Local PR Gate

> Purpose: keep PR quality high while GitHub Actions are not the primary merge gate.
> Scope: local developer / 워커 레인(`docs/planning/PIPELINE.md` §1) validation before PR, after review, and after merge to a track branch.
> **Command canon:** `scripts/local_gate.sh --help`. This page is the profile menu and evidence contract, not a second copy of the script.

## 0. Current Status

Public-repository `pr-ci` is active for PRs into `main`, `track/engine`, and `track/uxui`; `track-alignment` watches canonical topology. `track-push-ci` reruns the same `pr-ci` lanes on every `track/engine`/`track/uxui` push (reusable call, no new required context) and opens or updates one issue per track when that commit is red (#6809). `track-pg-nightly` runs every `#[ignore]` PG test daily on both track tips (4 shards per track, split by test binary name; manual dispatch before promotion) and keeps one issue per track that is written only when the failing-test set changes and closed when every shard is green (#7245). Release and paid macOS workflows remain manual and owner-gated.

- `PR CI gate` and base-trusted `Policy integrity gate` are the two stable branch-protection contexts (ADR-0153 D5).
- Local evidence remains the primary runtime merge gate because PR CI does not boot PostgreSQL/Centrifugo/Docker e2e or external providers.
- Workers open a PR and hand it off; workers do not merge. `momo-main` owns review, final local gate, merge, issue close, and post-merge verification.
- `pr-ci` selects lanes by changed paths: `rust` · `rust_check` (with `security_pack_1` ~ `security_pack_4` and the fast external-input/doc-fence guard), `node` (one job per tree: `node_core` + lint, `node_web` + lint & `scripts/design_preflight_web.sh`, `node_web_test_1` · `node_web_test_2` for the unit tests, `node_mobile`), `policy` (decoupled from Rust: `scripts/`, `.github/`, policy files, `REVIEW.md`, `legal/generated/spdx-texts/`, `infra/security-pack/` — 5 fast policy/contract fixtures), `maestro` (`maestro_syntax`, parallel to `node_mobile`), and 5 per-guard red-proof jobs (`guard_security_pack`, `guard_track_guardrails`, `guard_advisories_online`, `guard_security_claims`, `guard_unsafe_policy`) that run only when the matching guard, config/fixture, test, or `pr-ci.yml` changes. `PR CI gate` cross-checks all 4 always-on jobs and all 18 optional jobs. `security-nightly` runs `pg-all` (all `#[ignore]` PG tests) and `guard-red-proofs` (daily safety net for those 5 red proofs); `perf-nightly` runs the performance measurements moved out of PR CI (#4696, #6314).
- What a review blocks on, how findings are written, how many review rounds a PR gets and the risk-grade path table are in [`REVIEW.md`](../REVIEW.md). It does not change the contract above.

PR CI와 로컬 게이트의 몫은 이렇게 나눈다(#6314). PR CI에는 일반 PR에서 빠르게 판정할 가드 본체와 짧은 회귀(실전 `check_advisories.py` + 오프라인 `test_advisory_gate.sh`, `security_pack.sh lint/setup/run/negative`, 핵심 정책 회귀 5개, Rust/TS 타입·단위·코어/웹 lint·`scripts/design_preflight_web.sh`, 경로 선택 `maestro_syntax`)만 남기고, 오래 걸리는 빨강 증명 5종(`test_advisory_gate.sh --online`, `test_security_pack.sh`, `test_github_track_guardrails.sh`, `test_security_claims.sh`, `test_unsafe_policy_gate.sh`)은 **해당 가드·설정·픽스처·시험(또는 `pr-ci.yml`)이 바뀐 PR에서만** 각자 별도 경로 조건 잡(`guard_*`, `PR CI gate` 교차검증 포함)으로 PR에서 바로 돌리며, `security-nightly.yml`의 `guard-red-proofs` 잡도 매일·수동 안전망으로 유지한다. 승격 전 검증 회차가 돌리는 로컬 전체 층(`scripts/local_gate.sh --profile docs-full`, 79단계)은 기존에 들어 있던 빨강 증명(`test_github_track_guardrails.sh`, `test_security_claims.sh`, `test_unsafe_policy_gate.sh` 등)을 빼지 않고 전량 계속 실행하며(`--profile docs` PR 층에서도 해당 경로가 바뀌면 실행), 원래 로컬 게이트에 없던 `test_security_pack.sh`와 온라인 `test_advisory_gate.sh --online`은 PR CI 경로 조건 잡과 야간 `guard-red-proofs`가 맡는다. 웹 lint(`clients/web`)와 `scripts/design_preflight_web.sh`는 `docs`/`docs-full`과는 겹치지 않고 로컬 `--profile web`과 PR CI `node_web` 양쪽에서 그대로 유지한다.

## 1. Rule

필수 검증 등급은 AGENTS.md, 실행 명령은 [개발 검증](runbooks/development-validation.md)에 있다. 같은 HEAD·환경의 유효한 증거는 재사용한다. 리뷰 수정·base/병합 결과·환경 차이가 있으면 관련 검증을 다시 실행한다.

A local-only prose diff requested for inspection is not a PR and follows the narrow AGENTS exception. Every PR needs local evidence in the PR body: date and machine/toolchain, commands executed, pass/fail, runtime scope actually exercised, and anything intentionally not covered. Do not mark runtime work complete if the runtime script was not run.

```bash
scripts/local_gate.sh --profile docs
scripts/local_gate.sh --profile docs --list
scripts/local_gate.sh --profile docs-full
scripts/local_gate.sh --auto
scripts/local_gate.sh --help
```

`--auto` picks the profile from changed paths (`git diff --name-only <base>...HEAD` + uncommitted changes). An explicit `--profile` always wins. `--list` prints the resolved profile, gate tier, planned steps, and skipped steps (with reasons) without executing any commands. Evidence Markdown, log, and SHA-256 manifest land under `${TMPDIR:-/tmp}/momo-local-gate` unless `--output-dir` / `LOCAL_GATE_OUT_DIR` is set.

Every profile runs canonical local track wiring (`check_track_alignment.sh --local-existing`). `--profile docs` (PR tier) always runs the 9 core invariants (track alignment, branch skew, worktree clean, all-refs gitleaks secret scan, diff whitespace, `unsafe_code` policy gate, security claims lint, PostgreSQL >=18.6 version floor, and docs command drift) plus path-matched checks for changed paths; `--profile docs-full` (full tier) and the static-block runtime profiles run the entire static suite unconditionally.

## 2. Profiles

The live name list is `scripts/local_gate.sh --help`. Snapshot:

| Profile | Use when |
|---|---|
| `docs` | **PR 층(기본)** — 늘 도는 핵심 9단계 + `LOCAL_GATE_BASE_REF`(미설정 시 트랙 피처 브랜치에서는 해당 `origin/track/*` 자동 감지, 그 외 `origin/main` → `main`) 대비 변경 경로에 닿는 단계만 실행(NUL 구분·`core.quotepath=false`로 한글·공백·특수문자·이름 바꾸기 양쪽·삭제·커밋 전 변경을 빠짐없이 읽음). base 판정·diff 실패 시 닫힌 쪽(fail-closed)으로 전체 실행하며, 변경 경로가 0건이면 증거에 경고를 남긴다. 문서만 바꾼 PR은 핵심 9단계(~5분 안쪽, 실측 약 1분 안팎)로 끝나며, 건너뛴 단계와 까닭을 증거에 남긴다. |
| `docs-full` | **전체 층** — 기존 `docs` 88단계의 모든 검사(겹치는 `bash -n`·`py_compile` 합집합 통합 + 경로 라우팅·읽기 대조 시험 포함 79단계)를 경로와 무관하게 전량 실행(Docker 기반 SH day-2/doctor/image/PITR/Railway/public-edge 계약 포함, Docker 부재 시 RED). **승격 전 검증 회차에서는 필수**이며 야간 실행 예정이다(후속 워크플로 칸에서 배선). |
| `diagnostics` | diagnostics bundle changes |
| `backup` | pgBackRest PITR / migrate-gate changes |
| `host-runtime` | internal single-node host-runtime smoke |
| `local-alpha` / `internal-alpha` | internal test evidence packet |
| `runtime-db` | migrations/server/RLS |
| `runtime-relay` | outbox/relay/realtime |
| `runtime-live` | WebSocket live subscribe (run separately from `all`) |
| `runtime-agent` | agent-worker / hermes |
| `external-agent-provider` | credentialed external-runtime smoke, opt-in |
| `m3-dbc` | D/B/C exit evidence |
| `web` | `clients/web` lint/typecheck/test/build + `gate:csp-deploy` (docker/caddy 선택 도구: 부재 시 눈에 보이는 skip 줄, 존재 시 실행·실패 RED; #2181/#2328) |
| `license` | cargo/npm lock or `deny.toml` / GHCR notice bundle |
| `secrets` | standalone gitleaks lane |
| `all` | merge-critical/runtime-wide (does not include `runtime-live` or `web`) |

```bash
scripts/local_gate.sh --profile web
scripts/local_gate.sh --profile runtime-db
scripts/local_gate.sh --profile secrets
```

Host load(1min) > 12 stops `runtime-*` unless `LOCAL_GATE_FORCE=1`. `--keep-stack` leaves Compose up after a runtime profile.

### 2.1 `docs` Tiers & Path Routing

| Tier | Command | When to run | What runs |
|---|---|---|---|
| PR tier | `scripts/local_gate.sh --profile docs` | Every PR (docs/scripts/infra/code local gate) | Always-on 9 core invariants + checks matching changed paths (`git -c core.quotepath=false diff --no-renames --name-only -z <base>...HEAD` + uncommitted `status --porcelain -z -uall`, recording both old and new paths on renames). Fails closed to the full step set if base resolution or `git diff` fails; emits a warning when 0 changed paths are detected. |
| Full tier | `scripts/local_gate.sh --profile docs-full` | **Required on pre-promotion verification rounds** (`AGENTS.md`), planned nightly runs (follow-up workflow PR), or whenever unconditional cross-check coverage is requested | Every static + docs-lane step unconditionally (0 skipped; covers the full pre-#6289 88-step contract after merging duplicate syntax checks). |

Summary of path routing in `scripts/local_gate.sh` (`docs_pr_step_rule()` is the single source of truth, cross-checked against script path reads by `scripts/tests/check_local_gate_step_reads.py`; inspect the live plan for any diff with `scripts/local_gate.sh --profile docs --list`):

| Changed path group | Steps activated in `--profile docs` (in addition to always-on core 9) |
|---|---|
| *(always on — every PR)* | Track alignment (`--local-existing`), branch skew, worktree clean, all-refs `gitleaks` secret scan, diff whitespace, `unsafe_code` policy gate, security claims lint, PostgreSQL >=18.6 version floor, docs command drift (`check_docs_commands.py`) |
| `docs/SELF_HOST*.md`, `docs/RELEASING.md`, `docs/NEXT_CHANNEL.md`, `docs/RAILWAY_DEPLOY.md`, `docs/CLOUDFLARE_DEPLOY.md`, `docs/FLY_DEPLOY.md`, `docs/LIVEKIT_DEPLOY.md`, `docs/LOCAL_PR_GATE.md`, `docs/security/*`, `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `Makefile` | Matching self-host/quickstart/deploy/release/next-channel/security-claims/local-gate/PR-CI contracts when those docs change |
| `server/Migrations/*` | Migration number uniqueness, Python openapi/seed policy contracts |
| `server-rust/*`, `clients/desktop/src-tauri/*` | `cargo fmt --all --check` (both workspaces) + PR CI track/contract wiring regression (`.rs` external-ref & doc fence scanners); `server-rust/Dockerfile*`, `server-rust/docker-entrypoint.sh`, or `server-rust/apt/*` also runs image day-2 tools (Docker), `MOMO_BUILD_SHA`, and image publication contracts; `server-rust/bins/momo-migrate/*` and `server-rust/Dockerfile` run PITR contract (Docker) |
| `.github/workflows/*` | Workflow YAML parse, `actionlint` workflow lint; matching workflow self-regressions (`pr-ci.yml`, `ci-cache-warm.yml`, `track-alignment.yml`, `security-nightly.yml`, `track-push-ci.yml` → PR CI wiring; `security-nightly.yml`, `perf-nightly.yml`, `track-pg-nightly.yml` → nightly failure issue contract; `policy-integrity.yml` → policy integrity; `track-alignment.yml` → track alignment; `publish-images.yml` → image publication; `release-desktop.yml` → next-channel hygiene) |
| `infra/**/Caddyfile*`, `infra/rust/*`, `infra/railway/*`, `infra/hermes/*`, `infra/fly/*`, `infra/aws/*`, `infra/cloudflare/*`, `infra/livekit-udp/*`, `infra/cubesandbox/*`, `infra/centrifugo.json` | Matching compose env template, quickstart drift, public-edge/Centrifugo (any `infra/*Caddyfile*`), runtime-db bootstrap, self-host mode/SHA/LiveKit, PITR (Docker), Railway/Fly/AWS/Cloudflare/LiveKit installer, and CubeSandbox contracts |
| `scripts/*` and gate/policy files themselves | Merged `shell syntax` (`bash -n` loop), `python syntax` (`py_compile`), removed-tree lint, `docker rm -v` lint, plus **the self-regression / red-proof suite of every gate or policy script touched** (e.g. changing `scripts/local_gate.sh` runs hardening, drift guard, lint timeout, path routing + mechanical step-read audit, runtime-db bootstrap, leftover check, docs-command regression, publish-images, and seed-policy contracts; `scripts/security_pack.sh` runs PR CI wiring; `scripts/generate_ghcr_notice_bundle.py` runs image publication; `scripts/oort` / `scripts/lib/oort_*.sh` runs day-2/doctor Docker contracts) |
| `adapters/hermes/*`, `adapters/prime/*` | Hermes or Prime adapter contract tests respectively |
| `docs/api/openapi.yaml`, `*.json`, `releases/*`, `.claude/*`, `clients/*` | OpenAPI parse/shape + local gate hardening/lint-timeout contracts, JSON syntax, release manifest drift, design-review wiring, or mobile PITR contract (`clients/mobile/scripts/lane-phone.sh`) respectively |

Optional maintainer pre-push hook: `scripts/install_branch_skew_hook.sh`.

## 3. PR Body Evidence

Paste the `## Local Gate` block the script prints (result, profile, gate tier, run id, commands, skipped steps with reasons on `docs`, coverage, not-covered). UI PRs also need design-review evidence (Blocker 0) per `AGENTS.md`; a stack PR gets it from the stack verification before promotion and says so in its body (`docs/planning/PIPELINE.md` §5).

## 4. Worker Handoff And Merge Cycle

1. Worker runs the matching profile, opens 1 PR = 1 issue, pastes evidence.
2. `scripts/goal_release.sh <issue> --review --pr <url>` → `status:needs-review`.
3. Worker does **not** merge, close, or retarget ROADMAP.
4. `momo-main` reviews current-head local evidence, re-runs affected gates after changes or integration differences, checks PR CI + Policy integrity and the exact-base verifier, then merges to the track branch.

Cross-client landings also need `scripts/verify_merge_tree.sh` green (merged tree, not branch-alone). A stack PR lands with `scripts/verify_merge_tree.sh --base origin/track/<track> --head <PR branch> --typecheck-only` (evidence names the mode) plus PR CI, Policy integrity and the exact-base verifier; the full run happens once on the stack's combined tree before promotion, and a track holding stack PRs is not promoted before that stack verification passes (`docs/planning/PIPELINE.md` §5).

- `--rust-check` (off by default) adds PR CI's `cargo check --workspace --all-targets --locked --manifest-path server-rust/Cargo.toml` on the merged tree; the cargo target is `MERGE_TREE_CARGO_TARGET` or a fixed cache folder outside the temp tree, so the next run reuses it.
- `--i18n-check` (off by default) adds the core package's `npm run i18n:check` (generated catalogs + direct-copy ledger) on the merged tree.
