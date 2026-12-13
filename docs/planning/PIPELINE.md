# 실행 레인 — 모델·도구·병렬 판단 정본

기준: 2026-09-23 성재 지시(ADR-0187 D7). §1 워커 줄·§2 병렬·§5 스택은 2026-10-29·10-30·10-31 성재 지시로 그 당시 값을 대체한다. §1의 planner·worker 줄은 2026-12-04 owner 지시로 다시 대체했고, **2026-12-14 owner 결정(Fable 베이스 오케스트레이션)으로 §1 모델 표·§5 워커 줄이 다시 대체됐다**(옛 줄은 §1 끝 「역사」에 남긴다). 모델 고르기 정본은 `wm.py show`·`wm.py pick`, 흐름·예산은 전역 스킬 fable-orchestra. 공용 운영 계약은 [AGENTS](../../AGENTS.md), 기획 방식은 [README](README.md), 트랙/승격 권한은 [TRACKS](../TRACKS.md)에 있다. 아래 값을 다른 문서에 복사하지 않는다.

## 1. 레인
| 레인 | 역할 | 현재 구성 |
|---|---|---|
| product-owner | 방향·ADR·로드맵·출시 권한 | 성재 |
| planner / orchestrator | 기획·최종 판정·워커 지시·체크포인트·통합 | **Fable / Claude Code(메인 세션)**(2026-12-14 owner: 「다시 Fable 베이스의 오케스트레이션」). 판정을 읽고 착륙·수리·보류를 정한다. 폴링 루프·착륙 반복·시험 숫자 모으기·충돌 풀이·작은 수리·일반 코드 검수는 맡지 않는다. 작업 범위별 owner는 하나 |
| worker | 구현·관련 시험(스택 칸 하나). 커밋·push·PR·인계는 planner가 대신 한다 | **칸 성격별**(2026-12-14, 정본 `wm.py show`): 어려운 구현(보안·DB·migration·여러 crate·정책 파일)은 **Opus**(Claude Code 서브에이전트), 보통 구현(화면 한 표면·코어 모형·문구)은 **Neon**(Antigravity CLI), 검수 뒤 수리·충돌 풀이·시험 숫자 보고·기계적 훑기는 **Sonnet**(새 서브에이전트). **Neon(agy)은 네트워크·docker·커밋이 없어 planner가 대신한다.** 검수는 구현과 다른 회사 모델: Opus 구현은 Neon이, Neon 구현은 Opus(보안)나 Sonnet(일반)이 본다. 브라우저·네트워크가 꼭 필요한 칸은 Claude Code 서브에이전트가 맡는다. Grok 레인은 2026-09-23 은퇴 |
| reviewer-code | 구현 맥락과 분리한 변경·회귀·증거 검수 | fresh 컨텍스트 서브에이전트. diff 사본과 변경 후 파일 사본을 검수 대상으로 삼고, 사실 확인을 위해 레포를 읽기 전용으로 본다 |
| reviewer-adversarial | 보안·DB·migration·정책 파일·Accepted ADR 칸의 2차 적대 검수 | **Astra / Codex**(2026-12-14 owner: Fable을 보좌하는 검수 보조·적대 리뷰 역할로 복귀. 12-04 은퇴를 이 역할 한정으로 대체). 5시간 3건·하루 8건, 넘으면 Neon:high로 대신하고 한 줄 기록. 판정에 필요한 diff·문서만 붙이고 저장소 훑기를 시키지 않는다 |
| reviewer-design | 해당 표면의 캡처·preflight·루브릭 검수 | design-review 에이전트 fresh 컨텍스트 |
| integrator / momo-main | 순차 트랙 통합·승인 범위의 승격·sync | 공용 `integration` 범위를 맡은 orchestrator 한 세션 |

**역사(대체됨)**: 2026-12-04~12-13 배치 — planner는 Fable(기획·조사·계획·통합만), worker는 Neon·Opus 5.5가 구현·수리를 맡고 Astra 은퇴, 한도 동안 Opus 대신 Sonnet 5.5. 그 앞(2026-10-30~12-03)은 Sonnet 5.5 서브에이전트가 구현·보조·검수·검증을 겸하고 Codex(gpt-6.1-sol) 워커 중단. 2026-12-14에 위 표로 대체됐다.

승인된 레인 모델끼리만 전환하고, 전환 전에 공용 체크포인트로 owner·진행 결과를 인계한다. 지정 모델을 쓸 수 없으면 다른 모델로 임의 대체하지 않고 진행 결과와 남은 작업을 보존한다. 체크포인트에 실제 사용 모델을 기록한다.

## 2. 병렬 판단과 위치
워커는 스택 단위로 돈다(§5, 한 스택 최대 8칸). 그 안의 자원 순서는 orchestrator가 아래 기준으로 판단한다.
- 호스트 1분 load가 코어 수를 넘으면 새 무거운 작업을 미룬다.
- 동시에 돌리면 결과가 흔들리는 작업은 호스트 전체에서 한 번에 하나만 돌린다: 병합 트리 게이트, Docker 스택 게이트, iOS 빌드·시뮬레이터 캡처, 캡처 기반 측정.
- 같은 파일군을 만지는 워커는 순서를 정하거나 파일 소유권을 나눈다.

| 항목 | 값 |
|---|---|
| 트랙 | `track/engine`, `track/uxui` |
| 로컬 관례 | `~/projects/momo-tracks/{engine,uxui}`, 개별 작업은 그 아래 `momo-worktrees/` |
| 공용 실행 기록 | 해당 저장소의 `git-common-dir/oort-coordination/` |
| 기획 문서 랜딩 | **track/engine**. main 직행 금지 |
| UI 랜딩 | 트랙 착륙은 §5 가벼운 착륙. 독립 design-review **B0·H0**와 해당 표면 게이트는 검증 줄 회차에서(착륙한 바뀐 UI마다 한 번), 승격 핀 전 필수 |
| 엔진→UXUI 전달 | UI가 소비하는 계약이 준비되면 ENGINE_HANDOFF에 ready 기록 |

## 3. 실행·인계
워커 발사 경로는 [worker-adapters](worker-adapters.md)를 따른다. 미션에 cwd·계약·허용 파일·검증·완료 지점을 적는다. 기본적으로 모든 MCP를 넣거나 광범위한 권한 우회 옵션을 켜지 않는다.

모든 worker가 PR 뒤 멈추더라도 orchestrator는 검수·수정·통합의 요청 범위를 계속 수행한다. 현재 base가 이미 필요한 main을 포함하면 관성적으로 merge하지 않는다. 워커의 완료 선언만으로 완료 처리하지 않고 실제 diff/커밋·검증 산출물·PR을 확인한다.

## 4. 권한
track→main은 product-owner의 명시 승인 범위에서만 집행한다. 상시 위임은 TRACKS §3의 **묶음 단위 승격 + 양 트랙 sync**다. 스택 PR이 든 트랙은 그 스택의 검증 PASS 뒤에만 승격하고, 올리는 때는 owner 신호를 따른다(§5). 이것은 다른 owner의 작업 인수, 새 제품 결정, release/유료 workflow 권한을 추가하지 않는다. 배포는 AGENTS의 M7 등급과 owner 승인을 따른다.

소유권이 불명확하면 다른 작업을 중복 실행하지 않는다. 한 범위만 조율하고 나머지 독립 작업은 진행한다.

## 5. 스택 — 묶음 단위 실행과 시험
기준(성재): 2026-10-29 「내가 8개 워커 맞춰서 진행해 하면 진행 + 8개 돌면 끝내기(아예)」, 2026-10-30 「테스트는 큰 작업단위로. stack pr 느낌으로 말이지. 앞으로도 그렇게 진행할 수 있도록 원칙을 세워서 하자.」·「내가 계속 요청하는 건들은 잘 나눠서 그것도 stack에 포함하는 느낌으로 가자.」 여기서 **스택은 PR 묶음**이다(기술 스택·Docker 스택과 다른 말). 2026-11-01 「구현 워커가 계속 작업을 하면서도 현재까지 구현된 부분에 대해서 테스트를 할 수 있게 방식을 최적화 하면 좋을 거 같아. 그래서 구현작업은 계속 진행하면서도 테스트 및 UI검증 같은 부분은 계속 할 수 있게」 → 아래 **검증 줄**이 스택 끝에 멈추고 한 번 재던 「스택 검증」을 대신한다.

| 항목 | 규칙 |
|---|---|
| 단위 | 스택 하나 = 최대 8칸. **칸은 워커 PR 하나**이고, 칸의 표시는 이슈 본문 머리의 `Cell:` 줄이다(꼴과 걸음은 [momo-work-plan](../../.agents/skills/momo-work-plan/SKILL.md)). GitHub 마일스톤은 **승격 묶음마다 하나**이고 그 승격에 드는 칸과 운영·문서 이슈를 함께 둔다. 한 PR이 함께 닫는 이슈, 운영·문서 이슈에는 `Cell:` 줄을 달지 않아 칸에 세지 않는다. 승격 마일스톤들이 로드맵이고, CURRENT_STATE가 지금 스택과 다음 스택을 가리킨다 |
| 시작 | owner가 고른 스택만, 「진행해」 한 마디에 모든 칸이 동시에 출발한다. 준비(이슈·지시문·워크트리·의존성·전용 PG)는 미리 해 두되 발사하지 않는다 |
| 사슬 | 서로 기다리는 일은 같은 스택에 넣지 않는다. 계약·설계(ADR)는 스택 N, 그 위의 구현은 스택 N+1이다. 같은 파일군을 만지는 요청은 한 칸으로 묶거나 지시문에 파일 소유를 나눠 적는다 |
| 워커 | 구현은 §1의 워커(칸 성격별 Opus·Neon, 2026-12-14)가 한다. **수리 라운드는 큰 워커를 다시 깨우지 않고 새 Sonnet 에이전트**에 판정 파일 + diff만 준다(문맥 20만 아래·설계를 이어야 할 때만 같은 워커). **구현 칸은 동시 넷**이고, 검수 전에 **PR CI와 같은 묶음의 시험**을 끝낸다. 보안·DB·정책·Accepted ADR 칸은 Astra 적대 2차를 더한다. (옛 값 2026-12-04~12-13: 아래 문장 그대로, 수리는 구현 워커가 이어받음 — 대체됨) Claude Code 서브에이전트는 커밋까지 하고, 샌드박스 워커(Antigravity)는 커밋하지 못하므로 planner가 diff를 확인해 커밋한다. 샌드박스 워커가 넘긴 새 시험은 PR 전에 planner가 실제 환경(전용 PG · jest · 브라우저)에서 한 번 돌려 확인한다. 워커마다 전용 `CARGO_TARGET_DIR`·전용 PG를 쓴다(10-31: 검수자와 워커가 target을 나눠 쓰다 시험 바이너리가 덮여 결과가 오염된 전례). push·PR·인계는 planner가 대신 한다. 워커의 빠른 확인: 바뀐 트리의 타입 검사, 린트(웹 eslint, Rust `cargo fmt --all --check`·`cargo clippy --workspace --all-targets -- -D warnings`), 바뀐 행동 시험. 실 PG 시험은 planner가 준비한 전용 PG(`DATABASE_URL`)로 워커가 돌린다(샌드박스 워커의 칸은 planner가 돌린다). 시뮬레이터·Xcode·Docker·캡처·로컬 전체 시험은 하지 않는다. 증거 상한: S 이하 바뀐 행동 ≤5케이스·45분, M ≤15케이스·90분, L·등급 2는 이슈 계약대로(사보타주 전체·실 PG) |
| PR 본문 | AGENTS의 증거에 더해 「스택 검증 메모」(바뀐 화면·확인할 장면·다시 돌릴 흐름)를 적는다. Docker·런타임 프로필이 필요한 변경(SQL·infra·runtime)은 planner가 착륙 전에 해당 `scripts/local_gate.sh` 프로필로 돌리고, 돌리지 못한 런타임은 `runtime-unverified`로 적었다가 스택 검증에서 지운다 |
| 착륙 | 가벼운 착륙: PR CI·Policy integrity green + exact-base verifier + `scripts/verify_merge_tree.sh --base origin/track/<트랙> --head <PR 브랜치> --typecheck-only`(증거에 모드를 적는다). 등급 2(보안) 칸은 실 PG 증거를 갖춘 뒤 착륙 전 보안 검수(최대 2회)를 그대로 한다. 전체 병합 트리·화면 검수는 착륙마다 하지 않는다 |
| 검증 줄 | 구현 칸과 **별개로 상시 하나** 돈다(§1의 검증 담당 + 캡처가 모이면 design-review 1회). 회차마다 두 트랙 끝을 고정하고(`PIN_ENGINE`·`PIN_UXUI`) 로컬 병합 커밋 M(push 금지, `rerere`로 앞 회차 풀이를 다시 씀)에서 잰다. **매 회차 전체**: `scripts/verify_merge_tree.sh --base <M> --head <M>`(전체 모드), `cargo fmt --all --check`·`cargo clippy --workspace --all-targets -- -D warnings`·`cargo test --workspace`. **직전 통과 핀 뒤 착륙한 PR만**: 그 PR들의 「스택 검증 메모」대로 실 PG 묶음, 폰 빌드 1회 + Maestro, 웹·데스크탑 흐름, 측정, 캡처 → 바뀐 UI에 독립 design-review 1회(B0·H0) + 짧은 기본 흐름. 회차가 끝나면 그사이 착륙분으로 바로 다음 회차를 연다. **승격 직전 회차**는 깊은 확인 전체(`cargo test --workspace -- --ignored` 실 PG, 전체 Maestro·웹 흐름)다 |
| 기록 | 회차마다 실행표·두 핀·병합 커밋·남은 `runtime-unverified`를 검증 장부에 남기고, 승격 PR 본문에는 승격 핀까지의 회차를 옮긴다(증거 정본은 PR 본문, AGENTS) |
| 바뀐 점 | 회차마다 산출물에 「직전 핀 뒤 착륙 PR → 바뀐 점 초안」을 더한다: `scripts/collect_changes.py --since-engine <이전 PIN_ENGINE> --since-uxui <이전 PIN_UXUI> --engine-head <PIN_ENGINE> --uxui-head <PIN_UXUI> --output <파일>`(첫 회차는 `--since <지난 승격의 main 커밋>`). CHANGELOG `[Unreleased]` 영어 줄 초안·사용자에게 보이는 변화 후보(주제별 한국어)·요약 없는 PR 목록이 나온다. 요약 없는 PR은 그 회차에 PR 본문의 요약 칸을 채우게 알린다(막지 않는다). 승격 때는 이 초안들로 [RELEASING](../RELEASING.md) §1.2의 체크리스트를 한다 |
| 수리 | 검증 줄이 찾은 Blocker·High는 바로 수리 이슈로 만들어 구현 대기열 맨 앞에 둔다(구현 칸 안). 수리가 착륙하면 다음 회차가 그 범위를 잰다. Medium 이하는 후속 이슈로 올린다 |
| 끝 | 구현 칸은 owner가 정한 수만큼 채워 돌린다(2026-10-31·11-01: 8명 유지, 빈자리는 소개된 묶음과 수리 이슈로 · 2026-12-04: 구현 4명). 멈춤은 owner 신호로만 한다. **스택 PR이 든 트랙은 검증 줄이 통과시킨 핀으로만 승격한다**(일부 칸만 착륙한 경우 포함). 승격·배포·빌드는 owner의 신호로 한다 |
| 새 요청 | owner 메시지 → planner가 한 PR 크기 이슈로 나누고 머리 줄(`Cell:` 등)을 붙임 → 들어갈 **승격 마일스톤**에 넣고 **다음 열린 스택**의 칸으로 둔다([momo-work-plan](../../.agents/skills/momo-work-plan/SKILL.md)). 도는 스택에는 끼워 넣지 않는다. owner가 「다음 업데이트 필수」라고 한 것은 가장 가까운 스택에 먼저 넣고, 넘치면 그다음 스택으로 넘긴다 |
| 업데이트 | 업데이트(팀 배포·빌드)는 스택 하나 이상을 묶어 owner 신호로 낸다. 그때 사용자에게 보이는 변화를 CHANGELOG `[Unreleased]`와 팀 채널 소식으로 함께 낸다 |
| 승격 묶음 | 승격은 여러 스택을 묶어 한 번에 한다. 기준(성재 2026-10-31): 「다음 승격까지는 작업을 조금 많이 하고 승격할 예정이야. 최소 이번 승격의 3배 규모로.」 S1~S3 승격(48이슈·약 50 PR) 다음은 S4~S12, 9스택 이상이다. 그 사이 스택마다 검증·수리는 그대로 하고, 승격 직전에 묶음 전체를 한 번 더 잰다 |
| 고정 SHA 승격 | 승격은 검증 줄이 통과시킨 마지막 핀(`PIN_UXUI`·`PIN_ENGINE`)으로만 하고(`promote-lib.sh`의 `pin_check`), 트랙 착륙은 멈추지 않는다. 첫 합치기(main → engine 동기화)의 결과 트리가 검증 트리와 문서 말고 같은지 `POST_MERGE_FIX`가 대조한다. 핀 뒤에 착륙한 것은 다음 승격에 간다 |
