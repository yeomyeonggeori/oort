# 개발 검증과 PR 전달

공용 불변식과 필수 검증 등급은 [AGENTS](../../AGENTS.md), profile/evidence 형식은 [LOCAL_PR_GATE](../LOCAL_PR_GATE.md)다. 이 페이지의 실행 명령은 `scripts/check_docs_commands.py`의 runbook 검사 대상이다.

## 구현을 마치기 전 점검표

한 칸이 여러 종류에 걸치면 해당하는 행을 모두 확인한다. **항목마다** PR 본문 「검증」에 다음 형식으로 한 줄씩 남긴다. 한 줄에서 무엇을 어떤 시험으로 보였는지 알 수 있어야 한다.

> 칸 종류 · 무엇을 확인했나(조건 → 기대 결과) · 어떤 시험으로 보였나(파일과 시험 이름 또는 재현 순서, 실행 명령과 환경) · 실제 결과(관찰값, 실행·건너뜀 수, 증거 위치)

| 칸 종류 | 반드시 확인할 항목 | 증명할 시험 |
| --- | --- | --- |
| 화면 | 시안과 실제 상태 전환, 빈 화면·로딩·실패·복구, 늦게 온 응답이 최신 화면을 덮는지 | 해당 표면 사전 점검과 독립 디자인 검수, 실제 조작 전후 캡처, 응답 순서를 바꾸는 상호작용 시험 |
| 서버 권한 | 같은 요청에서 허용된 멤버는 성공, 권한 회수 뒤와 다른 워크스페이스에서는 거절, 거절 뒤 데이터 노출·쓰기 없음 | 실제 라우터에 주체만 바꿔 요청하고 상태 코드·본문과 DB 전후 값을 함께 단정하는 대조 시험 |
| DB | 새 DB와 기존 DB의 변경 적용, 테넌트 격리와 역할별 권한, 실패 시 롤백과 재시도 시 중복 여부 | 격리 PG에 적용하고 실제 런타임 역할과 트랜잭션별 테넌트 설정으로 허용·차단 양쪽, 실패·재시도 뒤 행 수와 값을 확인 |
| 문구 | 사전 키 사용, 일곱 언어의 키와 치환값 일치, 긴 번역에서 잘림·키 노출 여부 | 사전 일치 검사와 표면별 문구 검사, 실제 화면에서 언어를 바꿔 치환 결과와 줄바꿈 확인 |

해당하지 않는 항목은 이유를 적는다. 못 돌린 시험은 이유와 다음 실행 명령을 남기고 실행 환경에서 확인하지 못한 동작은 `runtime-unverified`로 표시한다. 회귀 시험은 결함을 잡는지 확인하고 변조를 되돌린 뒤 같은 시험을 다시 돌린다.

### 커밋과 검증 전에 변경분 확인

올리기 전에 `scripts/quick_check.sh`로 트랙 갈림점부터 미커밋·미추적 파일까지 변경 경로에 맞는 검사를 1분 안에 돌려요. 바탕은 `scripts/quick_check.sh --base <커밋>`으로 지정해요.
빨강은 종료값 1이에요. 도구·연결 부족이나 시간 제한으로 ‘못 봄’만 있으면 0이니 마지막 줄의 개수도 확인해요. 필수 검증은 그대로 진행해요.

시험용 비밀은 소스에 완성된 문자열로 적지 않고 실행할 때 만든다.

커밋할 때는 `scripts/hooks/pre-commit`이 `--staged`로 색인만 검사한다. 기존 훅이 없는 경우 한 번의 커밋에 `git -c core.hooksPath=scripts/hooks commit`으로 적용한다. 기존 훅이 있으면 그 훅에서 이 검사도 호출하고 실패를 전파한다. 훅을 설치하거나 Git 설정을 바꾸는 동작은 검사기에 없다.

검증 때는 대상 트랙과의 공통 조상부터 작업 폴더까지 검사하고 성공한 경우에만 해당 게이트로 넘어간다. 아래는 엔진 문서 PR 예시다. 인자 없이 실행하면 색인과 작업 폴더의 변경을 각각 검사한다. 작업 폴더 검사에는 Git이 무시하지 않는 새 파일도 포함한다.

```bash
python3 scripts/check_mutation_residue.py --base origin/track/engine && scripts/local_gate.sh --profile docs
python3 scripts/tests/test_mutation_residue.py
```

- 제품 코드에 더한 줄에서 `SAB` 표식, `if true`·`if (true)`·`|| true`·`true ||` 같은 상시 참 조건, 같은 변경 덩어리에서 기존 `const`를 같은 이름의 0으로 바꾼 경우를 차단한다. 셸의 `cmd || true`는 허용하고 Python은 `if True:`·`or True`·`True or`를 검사한다. 주석과 문자열도 `SAB` 표식은 검사한다. 새 0 초기값, 문서, 시험 파일은 이 검사에서 뺀다. 보고된 파일과 줄을 원래 의도와 대조한다.
- Rust의 `#[ignore]` 시험을 추가하거나 속성·본문을 고쳤으면 해당 타깃을 실제로 실행한다. 컴파일만 했거나 실행 수가 0이면 증거가 되지 않는다.

**무시한 시험의 실행 기록**은 아래 순서로 준비한다. 검사기는 로그와 변경분을 읽기만 한다.

1. 격리 환경에서 작업 폴더 밖의 빈 디렉터리를 `OORT_IGNORED_LOG_DIR`로 내보낸다. 바꾼 시험 파일마다 현재 내용의 SHA-256을 구해 그 디렉터리 안에 `<소문자 해시 64자리>.log`를 쓴다.
2. 타깃별로 `cargo test`에 `-- --ignored --test-threads=1`을 붙여 표준 출력을 저장한다. 검사기는 각 시험의 `... ok`와 성공 요약을 대조한다.
3. `fn $name`처럼 매크로가 무시한 시험 이름을 만드는 파일은 호출만 바뀌어도 대상이다. 이때는 같은 타깃의 `-- --ignored --list` 출력도 같은 로그 맨 앞에 넣는다. 목록과 실행한 이름이 모두 일치해야 한다.
4. 같은 환경 변수로 커밋·검증 검사를 돌린다. 실행한 명령과 환경은 PR 본문에 남긴다.

## 소스에서 빌드하기 (Build from source)
Rust 1.88 이상(데스크탑은 1.89 이상)과 Node가 필요하다.
```bash
npm ci && npm --prefix clients/web ci && npm --prefix clients/mobile ci
make build && make test
```

## Rust
현행 서버는 Rust/Axum이다. MSRV는 server-rust 1.88, desktop/src-tauri 1.89 이상이며 둘을 만지면 stable ≥1.89를 사용한다. 두 Cargo manifest 모두 virtual workspace라 fmt의 **--all을 생략하지 않는다**.

서버 변경의 필수 게이트:
```bash
cargo fmt --all --check --manifest-path server-rust/Cargo.toml
cargo clippy --manifest-path server-rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path server-rust/Cargo.toml --workspace
```

fmt는 workspace 전체 기준이다. 기존 formatting drift가 있으면 영향과 정리를 기록한다. sqlx는 라이브 DB 없이 빌드되는 런타임 쿼리 API를 사용한다.

`#[ignore]` PG 시험은 PR 대신 야간(`security-nightly`)이 지킨다. **야간이 초록이어야 그 시험이 있는 것이다** — 아무도 지키지 않는 `#[ignore]` 시험을 늘리지 않는다. 야간이 빨강이면 고친다. 지금 못 고치는 시험만 `infra/security-pack/nightly-quarantine.txt`에 시험 함수 이름·소유 이슈(`#번호`)·기한(오늘부터 60일 이내)·사유로 올린다. 격리 시험은 전량 실행에서 빠지지만 따로 계속 돌아 결과가 야간 요약에 늘 보이고, 기한이 지나면 야간이 빨강이 된다. 보안 주장(`docs/security/claims.yaml`)의 증거 시험은 격리할 수 없다. 야간은 시험 실행 파일마다 새 DB(템플릿 복제, `infra/security-pack/nightly-target-db.sh`)에서 돌아 한 타깃이 남긴 상태가 다른 타깃을 깨지 못한다. 그래도 한 실행 파일 안의 시험끼리와 PR의 Security pack(한 DB를 공유)에서는, 시험이 DDL로 만든 것(테이블·함수·트리거)을 그 시험이 DDL 결과를 읽은 직후에 지운다.

금고 상태 읽기(`vault_status_conformance_pg`)의 「읽기 100회에 DB 쓰기 0」은 `pg_snapshot_xmax(pg_current_snapshot())` 차이, 서버 풀 종료 후 `pg_stat_user_tables` 표별 차이, `audit_log`·`outbox` 행 수 차이로 잰다. 이 측정법에는 두 가지 틈이 남는다(#6562): (1) **한 번만 일어나는 거래 번호 전용 쓰기**(튜플 DML 없이 거래 번호만 쓰는 1회성 행 잠금·빈 쓰기 거래가 autovacuum 재시도 창의 첫 회차에 우연히 겹치고 다음 회차에서 다시 안 일어나면 재시도 창이 `xid_delta == 0`으로 통과할 수 있다), (2) **순번 증가**(PostgreSQL 시퀀스 `nextval`/`setval`은 비-트랜잭션적이라 거래 번호를 할당하지 않고 `pg_stat_user_tables` 카운터도 올리지 않는다; `vault_status::get`의 두 트랜잭션은 `READ ONLY`라 `25006`으로 막히지만 앞단 일반 트랜잭션에서 시퀀스를 부르면 이 측정만으로는 잡히지 않는다).

## 웹·폰·공유 코어
npm lockfile은 루트(packages), clients/web, clients/mobile 세 곳이다. 관련 의존성이 설치돼 있으면 매번 재설치하지 않는다. 처음 준비할 때:
```bash
npm ci
npm --prefix clients/web ci
npm --prefix clients/mobile ci
```

관련 표면의 검증과 cross-client 병합 트리:
```bash
make ts-check
make ts-test
scripts/local_gate.sh --profile web
scripts/verify_merge_tree.sh
```

변경 표면에 맞는 typecheck/test와 게이트를 실행한다. 웹·폰·코어 계약 변경은 브랜치 단독 결과에 더해 병합 트리가 통과해야 한다(스택 PR은 착륙 때 `--typecheck-only`, 전체는 스택 검증 1회 — [PIPELINE](../planning/PIPELINE.md) §5). 표면별 UI 규칙은 design-taste 라우터를 따른다. 폰에는 web preflight를 적용하지 않는다.

## 문서·스크립트·runtime
문서 PR/통합에도 docs 게이트를 수행한다. 사용자가 요청한 사소한 문서의 로컬 diff 확인만은 AGENTS의 제한된 예외를 따른다. `--profile docs`(PR 층)는 늘 도는 핵심 9단계와 변경 경로에 닿는 검사(해당 infra/이미지/스크립트를 건드리면 Docker 계약 시험 포함)만 실행한다. 승격 전 검증 회차에서는 경로와 무관하게 모든 정적·Docker 계약 시험을 전량 돌리는 `--profile docs-full`(전체 층)이 필수다.
```bash
scripts/local_gate.sh --profile docs
scripts/local_gate.sh --profile docs-full
```

스크립트는 구문 검사와 실제 동작을 확인하는 관련 시험을 실행한다. 필요할 때의 예:
```bash
python3 -m py_compile adapters/hermes/momo_adapter.py adapters/prime/adapter.py
actionlint .github/workflows/*.yml
scripts/local_gate.sh --profile runtime-db
scripts/local_gate.sh --profile runtime-agent
```

기획 복원·소유권 도구를 변경하면 임시 저장소/워크트리 기반 시험을 실행한다(네트워크·기존 작업 자원 무접촉):
```bash
scripts/tests/test_planning_session.sh
scripts/tests/test_planning_context.sh
scripts/tests/test_goal_status_board.sh
```

PG18·Centrifugo는 격리 환경에서 실행한다. 구체적 기동 계약은 [infra/rust/README](../../infra/rust/README.md), self-host 절차는 [SELF_HOST](../SELF_HOST.md)를 따른다. 실제 provider/APNs 등의 외부 의존과 mock 결과는 따로 표시한다. DB 없는 skip은 runtime PASS가 아니다.

## DB migration 번호
새 migration을 더하는 칸은 번호를 칸을 띄울 때 한 곳에서 받는다(#6827). 트랙에 먼저 들어온 migration이 더 작은 번호를 가져야 한다(착륙 차례 = 적용 차례). 러너는 아직 적용하지 않은 파일을 번호 차례로 적용하는데, 같은 함수·권한을 다시 정의하는 migration이 많아서 차례가 뒤집히면 새 DB와 이미 돌던 DB의 결과가 달라진다.

1. **칸을 띄울 때** 같은 복제본의 작업 큐에서 가지마다 `reserve <가지> <유효시간(초)>`를 한 번씩 돌린다(#7626). 가지는 PR의 짧은 이름(예: `feat/1234-x`), 시간은 양의 정수다. 트랙 끝·열린 PR·유효한 예약 중 가장 큰 번호 다음을 받아 이슈에 적는다. 유효한 동안 같은 가지로 재시도하면 기한 연장 없이 같은 번호를 받는다.
2. **PR을 열기 전과 착륙 직전** `check <가지>`로 다른 가지의 예약과 열린 PR을 다시 확인한다. 기한이 지난 뒤에는 번호가 다시 배정될 수 있다. 늦게 열린 PR과 다른 예약이 겹치면 두 가지 모두 멈추고 통합자가 순서를 정한다.
3. **작업을 접거나 PR에 번호가 보이면** `cancel <가지>`로 그 가지의 임시 예약만 푼다. 열린 PR의 번호는 계속 보호된다. 충돌로 옮길 때는 옛 예약을 풀고 미공개 파일만 `move`한 뒤 다시 `check`한다. 추천 번호는 예약되지 않는다.

```bash
scripts/migration_number.sh reserve <가지> <초>
scripts/migration_number.sh cancel <가지>
scripts/migration_number.sh next
scripts/migration_number.sh check <가지>
scripts/migration_number.sh move <옛 번호> <새 번호>
```

- 예약은 Python 3의 파일 잠금과 Git 공통 디렉터리의 `migration-reservations-*.json`을 쓴다. 같은 복제본의 연결된 작업 폴더끼리 트랙·migration 경로별로 공유한다. 별도 복제본이나 다른 호스트에는 전파되지 않는다.
- `next`는 미리 보기다. `next`·`check`는 읽기만 한다. `reserve`를 포함해 GitHub를 못 읽거나 GitHub의 트랙 끝 커밋이 이 복제에 없으면 번호를 내지 않고 실패한다. 트랙을 가져온 뒤 다시 돌린다.
- `move`는 파일 이름과, 그 이름을 글자로 적은 이 가지의 새 파일(그 migration의 머리 줄·자기 시험)만 바꾼다. 트랙이나 main에 이미 있는 파일이 그 이름을 적었으면 목록만 내고 아무것도 바꾸지 않는다. 트랙·main에 이미 있는 migration은 어느 명령으로도 이름이 바뀌지 않는다. `move`는 로컬의 `origin/track/engine`·`origin/main`을 읽으니 먼저 가져온다.
- 가지의 번호 아래에 트랙에 아직 없는 번호가 있으면 `check`가 `note` 줄로 알린다. 그래도 PR CI는 초록이다(#6835).
- **PR에서는 빈 번호가 괜찮다.** 바닥(`PUBLISHED_MIGRATION_FLOOR`) 위의 번호는 PR에서 겹침 없음 · 세 자리 · base의 가장 큰 번호보다 큼만 본다(`scripts/check_migration_numbers.sh --base origin/track/engine`). PR CI의 `canonical track alignment` 잡이 GitHub의 병합 커밋에서 첫 부모(병합에 쓴 기준 끝)를 기준으로 매번 돌리고, 트랙 push 확인에서는 `--contiguous`도 붙인다(#7148).
- **착륙 때 통합자가 빈 곳을 메운다.** 트랙을 합친 나무에서 `scripts/check_migration_numbers.sh --base origin/track/engine --contiguous`가 통과해야 한다. 아래 번호가 예약 중이거나 열린 PR에 있으면 먼저 착륙시킨다. 비어 있으면 `scripts/migration_number.sh move <옛 번호> <빈 번호>`로 옮기고 두 검사를 다시 돌린다.
- **운영 DB 마이그레이션 역할의 보조 정의자 역할 멤버십 점검(#6562):** `momo_vault_ref_definer` 같은 `NOLOGIN NOSUPERUSER NOBYPASSRLS` 정의자 역할이 소유한 함수를 후속 migration(`CREATE OR REPLACE FUNCTION`)으로 갱신할 때, 운영 DB의 마이그레이션 실행 계정(`MIGRATE_DATABASE_URL`의 `current_user`)이 슈퍼유저가 아니면 해당 역할의 멤버(`pg_has_role(current_user, 'momo_vault_ref_definer', 'MEMBER')`)여야 `42501` 없이 적용된다. 반대로 상시 런타임 역할(`momo_app` · `momo_relay` · `momo_worker` · `momo_notifier` · `momo_platform_admin`)은 멤버가 되면 안 된다. 배포 전·후 `MIGRATE_DATABASE_URL` 읽기 전용 점검 줄:

```sql
SELECT current_user AS migrator_role,
       (SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user) AS is_superuser,
       pg_has_role(current_user, 'momo_vault_ref_definer', 'MEMBER') AS is_member_of_vault_definer;
```

기대값은 `is_superuser = true` 또는 `is_member_of_vault_definer = true`이며, 상시 런타임 역할에 대한 `pg_has_role(r, 'momo_vault_ref_definer', 'MEMBER')`는 모두 `false`여야 한다.

## 완료·증거
- Issue Acceptance, 기존 패킷/ADR, 관련 게이트를 충족한다. 스키마 확장은 신규 migration으로만 하고 원본 schema_v0.sql은 보존한다.
- clean HEAD에서 실행 시간·commit·명령·결과·실제 환경·미검증 범위를 남긴다. 수정·환경 차이가 없고 관련 증거가 유효하면 같은 테스트를 관성적으로 반복하지 않는다. 병합으로 생긴 차이는 검증한다.
- 버그 회귀 시험은 실제 동작 경로에서 결함을 감지해야 한다. 무관한 Markdown 수정이나 단순한 가역적 문구 변경마다 새 테스트를 만들 필요는 없다.
- PR 본문은 해당 이슈, 한 일, 검증과 `runtime-unverified`, 요약, 남은 것, 계획 이탈(없으면 없음), worker 인계를 포함한다. 템플릿은 [.github/pull_request_template.md](../../.github/pull_request_template.md).
- worker는 PR과 검증을 넘기고, 통합자가 독립 검수와 current-head/base 정책 확인 후 track으로 순차 통합한다. release/store 권한은 별도다.

## 작업 끝 뒤처리
시험·게이트·워커가 만든 자원은 성공·실패·중단과 상관없이 만든 쪽이 거둔다(#5606). 11-09에 이 규칙이 없어 디스크가 가득 찼다: 시험 컨테이너의 이름 없는 볼륨 197개(약 9GB), 바깥 빌드 폴더, 착륙이 끝난 작업 폴더가 쌓였다.

- **시험·게이트 스크립트의 컨테이너**: 스스로 끝나는 일은 `docker run --rm`으로 띄운다. 지우는 곳은 늘 `docker rm -f -v`다. `--rm`으로 띄웠어도 `-v` 없이 강제로 지우면 이미지가 선언한 VOLUME(postgres·Hermes·caddy)이 이름 없는 볼륨으로 남는다(실측). `-v`는 그 컨테이너의 이름 없는 볼륨만 지우고 이름 있는 볼륨은 건드리지 않는다. 정리 trap은 `docker run` **앞에** 걸고 **이름으로** 지운다. 만든 뒤 시작에 실패한 컨테이너는 Created로 남고, `set -e`가 id를 받기 전에 끝내기 때문이다. `scripts/check_docker_rm_volumes.sh`가 static 블록에서 `scripts/` 아래 모든 컨테이너 제거 줄의 `-v`를 지킨다. 허용 목록은 운영 도구 세 곳뿐이다.
- **compose 스택**: 시험이 자기 project 이름으로 띄운 스택은 마지막 정리에서 `down -v --remove-orphans`로 내린다. 작업 폴더의 개발 스택(`make down`)과 운영 도구의 멈추기·재배포는 이름 있는 데이터 볼륨(pgdata 등)을 지켜야 하므로 `-v`를 붙이지 않는다.
- **이름과 라벨**: 시험 컨테이너에는 momo나 oort가 든 이름(예: `oort-day2-pg-$$`)과 실행 라벨 `com.momo.gate-run=${LOCAL_GATE_RUN_ID:-manual-$$}`를 준다. 이름 없는 컨테이너는 이름으로 움직이는 회수 도구가 찾지 못하고, 라벨 없는 컨테이너는 게이트 끝 검사가 보지 못한다.
- **임시 폴더**: 만든 직후 trap으로 지운다. INT·TERM에도 정리가 돌아야 한다: `trap 정리 EXIT INT TERM`(정리가 두 번 돌아도 안전하게)이나 `trap 정리 EXIT`에 `exit 130`·`exit 143`을 쓴다. 지울 때는 그 변수의 경로만, mktemp가 만든 모양일 때만 지운다. 예: `case "$TMP" in "${TMPDIR:-/tmp}"/oort-x.*) rm -rf -- "$TMP" ;; esac`. 빈 값·`/`·와일드카드는 지우지 않고, 호출자가 넘긴 출력 폴더도 지우지 않는다.
- **게이트 끝 검사**: `scripts/local_gate.sh`는 첫 단계 전과 마지막 정리 뒤에 `scripts/lib/leftover_check.sh`를 불러 이 실행이 남긴 것을 로그와 evidence에 한 줄로 남긴다. 경고만 하고 게이트를 막지 않는다. 범위는 게이트가 고정한다. 이 실행의 라벨(runtime DB 라벨과 `com.momo.gate-run`)이 붙은 컨테이너·볼륨과 이 작업 폴더의 `.tmp-*` sandbox만 본다. 이름과 공용 TMPDIR은 모든 칸이 같이 쓰므로 보지 않고, 범위 밖 자원은 목록으로도 보지 않는다. docker 호출은 백그라운드로 띄우고 정해진 시간(10초)이 지나면 그 정확한 PID를 TERM·KILL로 끝낸다(Go docker CLI는 SIGALRM을 무시한다). 데몬이 없거나 답하지 않으면 「건너뜀」 한 줄만 남기고 게이트는 그대로 간다. `secrets` 프로필은 docker를 부르지 않는다. 이름 없는 볼륨은 이 검사 범위 밖이라 위 `-v` 규칙과 린트가 막는다. `scripts/tests/test_leftover_check.sh`가 답하지 않는 데몬, 범위, 린트를 잠근다.
- **워커 인계 전**: 자기가 띄운 프로세스(정확한 PID로 끝낸다)·컨테이너(`-v`로)·임시 폴더·시뮬레이터 복제본을 0으로 만들고, 인계에 「남긴 자원 0」을 적는다. 일부러 남긴 것이 있으면 무엇을 왜 남겼는지 적는다. 다른 칸·다른 프로젝트 자원은 보지도 지우지도 않는다.
- **착륙 뒤 통합자**: 착륙한 이슈의 작업 폴더·바깥 빌드 폴더(그 칸의 cargo target)·검수 빌드 폴더·시험 컨테이너를 바로 거두고 거둔 크기를 남긴다. 이 일은 레포 밖 planner 도구가 하므로 레포에는 규칙만 둔다.
