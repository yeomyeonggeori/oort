# ADR-0131: agent_profile 원장과 oort 네이티브 간편 생성

- 상태: **Accepted** (성재 승인 2026-07-22 — "537은 승인할게. 최적의 형태로 구현 진행")
- 증보 2 (2026-12-10, `#6709`, **Accepted** 2026-12-11, `#6833` — owner 2026-12-10 결정 반영 · 독립 설계(보안) 검수 Blocker 0 · High 0(같은 기안의 검수, [ADR-0235](0235-signals-inbound-triage-auto-pr.md) Status), 채택됨): D4가 「후속」으로 남긴 웹훅 트리거는 [ADR-0235](0235-signals-inbound-triage-auto-pr.md)가 닫는다. 프로필의 `triggers` 칸은 바꾸지 않고 시작 조건을 들어오는 주소 설정에 둔다(파일 끝 「증보 2」 절). 본문은 고치지 않았다.
- [ADR-0135 증보 2027-01-02](0135-provider-cascade-quota-probe.md#key-relay) KR10 (#8099, **Accepted**) — 공간이 허용 모델을 정하지 않았을 때 설치 팀 키의 모델 목록에 있는 이름도 고를 수 있어요
- 날짜: 2026-07-22
- 발단: 성재 — "우리쪽 간편 생성 레벨에서 사용자가 원하는 에이전트를 제공할 수 있는가"(research/20-01 §2 T-B). 업계 수렴(OpenAI Workspace Agents·Notion Custom Agents)은 "이름·지시문·도구·트리거를 가진 공유 에이전트"이며, oort는 실행 런타임(AgentWorker+Context Packet)과 생성 API(X-7)를 이미 보유 — 빠진 것은 에이전트별 인격 정의 원장뿐.

## 결정

### D1. agent_profile 원장 (정의=PG 행, 실행=기존 경로)
`agent_profile(agent_member_id PK/FK, workspace_id, instructions text, model_pref text NULL, enabled_tools jsonb, triggers jsonb, version int, updated_by, updated_at)` — RLS FORCE. 신규 상주 프로세스 0: AgentWorker가 run 조립 시 profile을 읽어 반영한다. eve의 "에이전트=디렉터리"에 대한 oort의 대답은 **"에이전트=member 행+profile 행+Context Packet"**.

### D2. Context Packet 주입 (528 경로 가산, 기존 필드 불변)
- instructions → packet `system_prompt` 앞단에 병합(서버 관제 프리앰블·하드 룰이 항상 우선 — 프리앰블을 profile이 덮을 수 없음).
- enabled_tools → tool_grants 투영에 **교집합 필터**(profile은 권한을 늘릴 수 없고 좁힐 수만 있다 — grant 원장이 상한).
- model_pref → 워크스페이스 허용 모델 목록 내에서만 유효(티어/예산 정책 우선).

### D3. 생성 UX는 폼 1장 + 대화식 보조(후속)
비주얼 캔버스는 만들지 않는다(업계 실증: OpenAI Agent Builder 11개월 만에 폐기 — research/20-01 §1-B). v0=관리자/멤버 폼(이름·핸들·아바타·instructions·도구 체크·트리거), 대화식 생성("에이전트에게 에이전트 만들게")은 profile CRUD가 안정된 뒤 별도 티켓.

### D4. 트리거 v0 = 멘션 + 스케줄 예약
triggers jsonb는 v0에서 `{"mention": true}` 고정 + `{"schedule": …}` 필드 예약(집행은 후속 — 스케줄 실행기는 별도 결정). 웹훅 트리거는 MOMO-535 outbound와 대칭 설계로 후속.

## 불변식 준수
- 단일 쓰기경로·RLS FORCE·에이전트=member 유지. profile은 자격증명을 절대 담지 않는다(ADR-0004 — provider 연결은 기존 hermes/gateway credential 기계장치 그대로).
- 승인 정지점(0114)·메모리 거버넌스(0129)는 profile과 무관하게 서버 집행 유지.

## 기각
- 에이전트별 전용 컨테이너/프로세스(리소스·격리 비용, research/20-01 §1-C — 이벤트 구동이 정답).
- profile에 도구 권한 상승 허용(grant 원장 우회 금지).
- 노코드 플로차트 빌더.

## 후속
- MOMO-537(원장+주입+폼 API). UXUI 생성 폼은 엔진 랜딩 후 ENGINE_HANDOFF 개방. 대화식 생성·스케줄 실행기는 별도 ADR/티켓.

## 증보 1 — 기본 allow-list의 의미 (2026-08-04 집행, 오케스트레이터 판정·성재 luna 지시가 직접 근거)

`allowed_agent_models`는 워크스페이스 설정에 allow-list **키가 아예 없고** `agent.model`이 **실측 카탈로그 id**일 때에 한해, 그 모델의 형제(같은 카탈로그) 모델을 함께 답한다(PR #1004). 설정이 존재하면(빈 배열 포함) 종전 그대로 설정이 전부이고, `hermes-*` 게이트웨이 핸들은 절대 확장하지 않는다. 되돌림은 `mention.rs`의 분기 한 줄. 근거: 설정 쓰기 표면이 없는 서버에서 기본값이 `[agent.model]` 단일이면 모델 선택 UI가 영구 공집합이 된다 — 성재의 "루나=luna 모델" 지시가 이 확장을 직접 요구했다.

---

## 증보 2 — D4 웹훅 트리거의 종결 위치 (2026-12-10, #6709, Accepted 2026-12-11)

- **맥락**: 본문 D4(`:21-22`)는 「웹훅 트리거는 MOMO-535 outbound와 대칭 설계로 후속」으로 남겼고, 현행 코드(`track/engine` `486d6394f`, `server-rust/crates/momo-agent/src/provisioning.rs:254-257,297-307`)는 `triggers`에 `mention: true` 고정과 예약 `schedule` 키만 허용한다.
- **결정**: 웹훅 시작 조건은 [ADR-0235](0235-signals-inbound-triage-auto-pr.md)(신호 — D2 · D4)가 닫는다. `agent_profile.triggers` 스키마와 검증 규칙은 바꾸지 않고, 어느 에이전트가 어느 웹훅 신호를 받을지는 관리자가 정하는 **들어오는 주소 설정**(주소당 담당 에이전트 1명)에 둔다.
- **하지 않는 것**: `agent_profile.triggers`에 웹훅 구독 키 추가, 에이전트 스스로 신호 주소 구독하기.
- **불변식**: `validate_agent_profile`은 계속 `mention`과 `schedule` 밖의 키를 거절하며, 웹훅 실행 자격은 주소 설정에서만 결정된다.
- **되돌리기**: `agent_profile` 스키마 변경이 없어 별도 되돌리기가 필요 없으며, 신호 시작은 [ADR-0235](0235-signals-inbound-triage-auto-pr.md) 스위치로 끈다.

## 증보 3 — 전용 코메토의 프로필과 생성 (2026-12-30, #8097, Accepted)

- **결정**: [ADR-0249](0249-dedicated-cometto.md) D1~D3의 전용은 D1의 프로필과 전용 등록 기록을 함께 확인한다. 프로필 복사로 자격을 얻지 않는다.
- D2의 `instructions`는 전용에서 역할 자료로만 넣는다. 시스템 지시에 합치지 않고 모델은 팀 기본값을 따른다. 역할 글로 도구를 늘릴 수 없다.
- D3의 대화 보조와 역할 모음은 웹·폰에서 같은 카드로 이어진다. 이름·맡을 일·있을 곳을 활성 공간 소유자·관리자가 앱에서 확인해야 등록한다.
- D4와 증보 2의 신호로 전용을 시작하지 않는다. 직접 부름과 서버가 맡긴 몫을 구별하고 `type=work`는 거절한다.
- **검증**: R1·R2에 따라 취소 때 초안과 자리 0건, 같은 요청의 중복 확정은 한 명, 역할 글은 UTF-8 8,192바이트까지 허용한다.
