# ADR-0153 — CI 스택: 로컬 게이트 권위 유지 + 셀프호스티드 러너 (클라우드 CI 과금 0)

- Status: **Accepted** (2026-08-06 성재 — "괜찮아 보여. 한 번 더 검토하고 괜찮으면 해당 조합으로 ㄱㄱ" / 2026-08-12 public/Free trust 증보 #1297·#1302 구현 승인, 첫 live provenance 수리 #1307 / 2026-12-22 D1 증보 #8138: clippy는 GitHub PR 검사의 통과를 인정)
- Date: 2026-08-06
- 발단: 성재 — "github action말고 jenkins나 argo cd 같은 걸로 대체할 수 없을까? 비용 부담이 좀 있는데."
- 관련: ADR-0107(로컬 게이트=머지 권위 관례) · ADR-0145 증보 2(Swift 퇴역) · #1108(병합 트리 검증 스크립트) · #1116(Tauri CI 신설) · research/2026-08-06-xcode-cloud-transition.md

## Context (실측)

- 최근 한 달 GH Actions 실행 = **Dependabot(무료)뿐**. 빌드 워크플로 3종은 전부 workflow_dispatch 수동("조직 과금 이슈" 주석) — **현재 과금 사실상 0**. 문제는 미래 CI 수요(Tauri 릴리스·이미지 빌드·iOS)의 비용.
- 레포 **PRIVATE**(fork PR 코드 실행 위험 비성립) · 오케스트레이터 gh 권한 ADMIN(러너 토큰 발급 가능) · NCP 서버 2 vCPU/7GB(prod 스택 동거 — 무거운 빌드 경합 위험, Docker 발열 전례).

## Options

- **Jenkins — 기각**: 새 운영 표면(서버·플러그인·보안 패치)이 생기고 macOS 빌드는 어차피 맥 하드웨어 필요 — 핵심 문제(iOS/데스크톱)를 못 풀며 1인+에이전트 팀에 과함.
- **Argo CD — 부적합**: k8s GitOps CD — 우리 배포는 NCP 단일 서버 docker compose(런북 대행 체계가 이미 그 역할).
- **GH Actions 클라우드 러너 — 기각**: private org 분당 과금, macOS 10배 배율.

## Decision

**D1 · CI(테스트·게이트) = 로컬 게이트 권위 유지.** ADR-0107 관례 성문화 — PR마다 클라우드 CI를 돌리지 않는 것 자체가 절감이자 현행 구조(오케스트레이터가 로컬 게이트 실행·머지 판정, #1108 병합 트리 검증 포함). Jenkins류 도입 없음.

**D2 · 산출물 빌드 = GH Actions 워크플로 유지 + 셀프호스티드 러너(과금 0).** 워크플로 파일은 그대로, 러너만 자체 호스팅:
- **macOS 러너(성재 맥)**: Tauri 데스크톱 릴리스(#1116) — 릴리스 때만 온라인(상시 데몬 불요).
- **리눅스 러너(NCP)**: 경량 잡 한정(웹 빌드·이미지 태깅·릴리스 업로드) + nice/cgroup 리소스 제한 — **Rust 풀빌드류 금지**(2코어 prod 경합). 무거운 리눅스 빌드가 필요해지면 그때 별도 빌드 박스 재론.
- **설치 시점 = 첫 자동화 수요 시**(Tauri CI 신설이 유력한 첫 소비자) — 유휴 데몬 선설치 금지.

**D3 · iOS = Xcode Cloud 무료 티어**(월 25 compute시간) — RN 이관 경로(research/2026-08-06-xcode-cloud-transition.md) 그대로. GH macOS 러너 대비 압도적 저비용.

**D4 · CD = 현행 런북 대행 유지**(compose 단일 서버) — 자동화가 필요해지는 시점에 pull 기반 경량 스크립트로 재론(Argo CD 아님).

## 2026-08-12 증보 — public/Free PR 신뢰 경계

저장소가 public으로 전환되고 세 canonical branch에 자동 `pr-ci`를 두면서 Context의
private/수동-only 전제는 역사 사실이 됐다. D1의 **로컬 runtime evidence가 최종 merge
권위**라는 결정은 유지하되, public/Free에서 후보가 workflow 자체를 바꿔 같은 Actions
App/context를 위조할 수 있는 새 경계를 다음처럼 보강한다.
승인 근거는 2026-08-12 성재의 “main·track/engine·track/uxui가 잘 얼라인되도록
가드레일을 수립하고 main 통합을 준비하라”는 지시와 #1297·#1302 구현 승인이다.

**D5 · required PR gate = `PR CI gate` + base-trusted `Policy integrity gate`.** Enterprise
ruleset은 전제하지 않는다. 후자는 write 권한을 최소 `statuses:write`로 한정한
`pull_request_target` workflow이며, 후보 head를 checkout/fetch/execute하거나 후보
dependency를 설치하지 않는다. GitHub API의 complete·rename-aware changed-files metadata로
정책 경로를 분류하고 exact head에 static status를 게시한다.

같은 App/context status만으로 workflow provenance를 주장하지 않는다. `momo-main`은 머지
직전에 PR의 exact canonical base branch/HEAD에서 base commit object의 verifier를 추출하는
`scripts/verify_policy_integrity_from_base.sh`를 실행한다. 검증기는 current head/base,
current default-main workflow authority, workflow ID/path, event, run attempt, run-name,
check-suite/job App binding과 현재 policy audit evidence를 재검증하고 마지막 API read로
TOCTOU를 닫는다. 정책 변경은 지정 policy owner의 login+stable numeric GitHub id,
exact-head audit comment, 그 뒤 같은 identity의 최신 label transition을 요구한다.

최초 #1302 track/engine→main landing 체인은 base에 workflow가 없는 명시적 reviewed
exception이다. 첫 live PR에서 status creator가 GitHub Actions App이 아니라 별도 bot user
identity로 반환되어 기존 exact-base verifier가 genuine run을 거부한 #1307도 그 verifier
자체를 수리하는 track/engine→main 체인에 한해서만 reviewed exception으로 추가한다. 이때
후보 verifier는 merge 권위가 아니며 독립 보안 리뷰, 두 required context, local gate와
read-only live 진단을 모두 기록한다. #1307 main 랜딩 직후 갱신된 exact-base wrapper로
대기 PR을 재검증한다. 그 뒤에는 세 canonical ref를 exact-equal로 정렬하고 target별
unmerged bootstrap PR을 검증한 후 branch protection에 두 App-pinned context를 적용하며
예외를 재사용하지 않는다. 계정 회전과 account-loss/compromise는 `docs/GITHUB_OPS.md`의
audited rotation/break-glass 절차만 사용한다.

## 2026-12-22 증보 — clippy는 GitHub PR 검사의 통과를 인정한다 (D1, #8138)

- Status: **Accepted** (owner 2026-12-22: 「2번은 상관은 없는데, 나중에 또 너가 놓쳤다 병목으로 작용했다 그럴까봐서 겁이나네. 이거 아니면 괜찮아.」). 이 허락은 **새 병목이 되지 않는다는 조건**에 묶인다. 아래 조건 셋이 없으면 켜지 않는다.
- D1에서 바뀌는 것은 clippy 하나다. 나머지 로컬 게이트(fmt · PG 시험 · runtime · 병합 트리 확인)의 권위와 D5(필수 검사 둘의 이름 · 정책 검사)는 그대로다.

**인정하는 결과.** PR 검사의 `rust_check`가 `cargo clippy --workspace --all-targets --locked -- -D warnings`를 그 PR의 **지금 head**에서 돌려 성공한 것만이다. 건너뜀 · 취소 · 옛 head · 다른 명령의 초록은 인정하지 않는다. 인정되면 워커와 통합자는 맥에서 clippy를 다시 돌리지 않아도 된다. 맥과 GitHub의 결과가 다르면 빨강을 따른다. 묶음 착륙은 검사가 잰 나무와 합칠 나무가 같을 때만 그 결과를 다시 쓰고, 다르거나 모르면 다시 돌린다.

**켜는 때.** `#8046`(`rust_check` 잡 나누기)과 `#8052`가 먼저 착륙하고, clippy 단계 · 조건 셋을 지키는 도구 · 「어느 검사를 어디서」 표가 기준 가지에 들어온 뒤다. 그 전에는 맥의 clippy가 의무다.

**조건 셋**

1. **시간을 재고, 길어지면 되돌린다.** 착륙 도구가 PR마다 이 잡이 줄에 선 시간 · 도는 시간과 PR 검사 전체가 끝난 시간을 GitHub 기록에서 저절로 읽어 남긴다. 사람이 기억해서 재지 않는다. 기준은 켜기 직전, Rust 잡이 돈 PR 20건의 전체 시간 중앙값이다. 켠 뒤 20건의 중앙값이 그보다 길면 되돌린다(20건은 **[추정]**). 이 잡이 가장 긴 필수 잡이 되면 20건을 기다리지 않고 멈추고 보고한다. 승격 보고에 전후 숫자를 한 줄로 싣는다.
2. **러너 탓으로 20분 넘게 시작하지 못하면 맥으로 넘어간다.** 앞 잡이 끝나 돌 수 있게 된 때부터 센다. 착륙 도구가 저절로 같은 나무에서 같은 명령을 맥에서 돌리고, 그 통과를 clippy의 증거로 쓴다. 까닭과 기다린 시간을 남긴다. 뒤늦게 GitHub이 빨강을 내면 빨강을 따른다.
3. **되돌리기는 한 줄이다.** 추적되는 파일 하나의 값 하나(`clippy` ↔ `check`)로 정하고, PR 검사 · 캐시 데우기 · `verify_merge_tree.sh --rust-check` · 착륙 도구가 모두 그 값을 읽는다. `check`로 바꾸면 PR 검사는 `cargo check`로, clippy는 맥의 의무로 돌아간다. 그 파일은 정책 파일로 감사하고, 착륙 도구는 후보가 아니라 **기준 가지의 값**을 읽는다. 통합자는 조건 1이 어긋나면 묻지 않고 되돌린 뒤 보고한다.

**남는 것.** 조건 2가 대신하는 것은 clippy의 증거뿐이다. `PR CI gate`는 필수라서, 러너가 멈춰 이 잡이 끝나지 않으면 머지는 지금처럼 기다린다. 필수 검사를 건너뛰는 길은 열지 않는다. 러너의 Rust가 올라가 새 경고로 모든 PR이 빨강이 되면 병목으로 보고 조건 3으로 되돌린 뒤 경고를 고친다.

## Slack·업계 비교

소규모 팀의 표준 절감 경로가 정확히 이것(워크플로 호환성을 유지한 채 러너만 자체 호스팅)이다. Jenkins 전환은 러너 절감과 같은 돈을 아끼면서 CI 정의 이관·운영 부담을 추가로 지불하는 선택이라 열위. Argo CD는 k8s 채택 이후의 도구다.

## Consequences

- (+) 전 수요 과금 0 · 워크플로 자산 보존 · 새 운영 표면 최소(러너 데몬뿐).
- (−) 러너 가용성이 우리 하드웨어에 결합(성재 맥 오프라인이면 macOS 잡 대기) — 릴리스 빈도가 낮아 수용.
- (−) NCP 러너는 prod 동거 — D2의 경량 한정·리소스 제한이 가드. 위반 시(빌드가 prod를 느리게 하면) 즉시 별도 박스 재론.
- (+) public 후보가 같은-name Actions status를 만들더라도 exact trusted workflow/run과
  live policy evidence를 로컬 merge 단계에서 다시 결속한다.
- (−) default main 또는 policy evidence가 바뀌면 과거 success를 재사용하지 못해 fresh
  `pull_request_target` event가 필요하다. 이는 fail-closed freshness 비용으로 수용한다.
