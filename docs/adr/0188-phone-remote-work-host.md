# ADR-0188: 폰 원격 작업 — 데스크탑 host가 밖으로 다이얼하고, 폰은 팀 서버를 통해 시키고·보고·승인한다

- Status: **Accepted** (2026-09-23 성재 결재 — 결재 질문 「ADR-0188(폰 원격 작업) 권고안을 Accept할까요?」에 「Accept」. 기안 Opus 5.5, 독립 보안 검수 R1 FAIL → R2 PASS 뒤 개정 문안 반영본. 결재 기록 §7)
- Date: 2026-09-23
- 연결 [Accepted(2026-12-03)]: [ADR-0186](0186-agent-workspace-actions.md) v10 C10-5는 개인 에이전트의 새 작업에서 사람 기기 키의 호출 서명과 해당 host 키의 결과 서명을 확인한 뒤, 꾸미기 카드만 호출 기기에 전달하는 길을 정한다.
- 역방향: [ADR-0197](0197-personal-cloud-workspace.md)(Proposed, 2026-10-03, #3395)이 D1(폰에 raw 터미널 바이트 없음)·D6(원격 셸 금지)에 「소유자 본인의 클라우드 박스, 서버는 암호문만 중계」라는 좁은 예외를 제안한다. Accepted되기 전에는 이 ADR의 불변식이 그대로다.
- 역방향: 2026-10-25 [ADR-0210](0210-host-ops-team-box-shell-curated-install.md)(#4347)이 `scope='workspace'` Ops 호스트(팀 박스) 레인을 따로 세운다. 이 ADR의 §3 불변식(결정자 = host 소유자, 에이전트 컨트롤은 `kill`만, 원격 `shell` 금지)은 `scope='member'`에 그대로이고, Ops 레인은 별도 `type`·어휘·결정자 규칙으로 그 밖에 선다. 본문 결정은 바꾸지 않았다.
- 개정: 2026-09-24 §8 — 성재 결정 두 가지(Codex 「샌드박스 자동 실행 수용」, Claude 기본 모드가 auto인 기기 「시작 직후 교정」)와 R1.1 보안 재검수 N-1~N-10 반영(#2607). D6 문구와 §3 불변식 한 줄을 고쳤다.
- 개정: 2026-09-24 §8.1 — R1.2 보안 재검수(#2621) 후속 R1.3(#2630). 조건 1·2를 보강하고 조건 8(환경 변수 허용목록)을 더했다. RR-3을 보강하고 RR-6을 더했다. F5 선택 근거와 운영 메모를 적었다. §3 불변식 문구는 바꾸지 않았다.
- 개정: 2026-09-26 D6에 ADR-0192 D3 「설정 묶음」 예외 포인터 한 줄, **§8.5 증보**(§8.1 조건 1·8·F5를 ADR-0191 D1 계정 프로필과 ADR-0192 D3 설정 묶음에 한해 조항별로 완화). 로컬 터미널 레인은 ADR-0190(이 ADR의 원격 불변식 밖, 원장 비경유)
- 증보: 2026-09-28 **§8.6** — D5 권한 다리의 구현 계약(#3000): 권한 요청 테이블(migration 092), `permission` 컨트롤, 사람 결정 라우트, 멱등·409 의미, 「거부 + 지시」 R2 유보. 결재 인용: 작업 탭 결재 Q1~Q6(2026-09-27, 성재) + planner 편성 #3000. D5 본문은 바꾸지 않았다.
- 증보: 2026-09-29 **§8.6** — 「이 세션 동안」 허락(#3095): 서명된 `scope=session` allow를 member host에서 받고, host가 범위 규칙으로 이후 요청을 자동 허락한다. 정본은 ADR-0146 「증보 2026-09-29 — 이 세션 동안 허락」이다. D5 본문은 바꾸지 않았다.
- 연결: 2026-09-28 §4 R2 진입 조건 「ADR-0146 개정」 충족 표시, §8.6 「거부 + 지시」 해제 예정 표시(#3020). 본문 결정은 바꾸지 않았다.
- 연결: 2026-09-28 §4 R2 행의 「사람 컨트롤 라우트」와 「예약·끼어들기」가 서명 지시 라우트로 구현됐다(#3027, [ADR-0146 증보 R2-E7](0146-agent-action-provenance-signing.md)). 플래그 뒤에 닫혀 있다. 본문 결정은 바꾸지 않았다.
- 증보: 2026-09-29 **§8.7** — R1 진입 조건 「NSE 토큰 축소」의 구현 계약(#3121): `push_fetch` 토큰, 허용 경로 둘, 수명, 키체인 그룹 이동과 마이그레이션. 결재 인용: R2 결재 「전부 권장대로」(2026-09-28), Q11 「R1 미결 항목은 병렬로 닫는다」, R2-E10 보안 검수 M2(#3030). 본문 결정은 바꾸지 않았다.
- 증보: 2026-10-07 **§8.8** — Status Accepted. 호스트 목록 가시성(#3583): 남의 `scope=member` 호스트는 존재·온라인만 보이고 기기 이름·공개키·기능 목록은 가린다. 결재 인용: 성재 2026-10-07 「필드만 줄이기 (Recommended)」. 본문 결정은 바꾸지 않았다.
- 포인터(2026-12-27, `#8091`, **Accepted**): [ADR-0246](0246-phone-terminal-on-my-mac.md)이 D1(폰에 raw 바이트 없음 · 제어 경로에 Tailscale 없음 · 인바운드 포트 없음)과 §5의 「Tailscale로 폰이 데스크탑에 직결」에 예외 하나를 둬요: 이은 내 폰이 맥 앱의 로컬 터미널을 볼 때예요. §5가 직결을 기각한 까닭(팀원마다 가입)은 내 두 기기만 잇는 이 길에는 없어요. 에이전트 작업 레인(D2 · D3 · D5 · D6 · §3 불변식)은 한 글자도 바뀌지 않고, D7의 「원격 작업」 스위치는 그 문에 닿지 않아요. 본문은 고치지 않았어요.
- 증보 포인터(2026-12-30, `#8091`, **Accepted** 2026-12-31): [ADR-0250](0250-project-running-tools-and-records.md) D1 · D9~11에서 D2 · D3 · D7 · §8.8 · §8.13에 기기 별칭과 프로젝트 칸 등록 · 기록, 앱이 끄기와 부탁을 조회하는 길을 더하자고 제안해요. D6은 그대로예요.
- 증보: 2026-10-16 **ADR-0204 D6** — 잠금 화면 승인·거절용 `push_action` 토큰: §8.7 `push_fetch`와 같은 모양(typ JWT, 세션 계열 생존 규칙, 6시간, 계열당 4개)이고 허용 경로는 승인 결정 하나, 앱 전용 키체인 그룹에만 둔다. 작업 호스트 권한은 여전히 잠금 화면에서 결정하지 않는다(D7 open 카테고리). 정본은 ADR-0204. 본문 결정은 바꾸지 않았다.
- 역방향: 2026-11-23 [ADR-0204](0204-phone-notifications-v2.md) 증보 7(#6056, Accepted)이 `push_action` 토큰의 허용 경로를 둘로 넓힌다: 승인 결정 + 「그 알림의 대화에 답장 보내기」 한 길(`POST /v1/workspaces/{ws}/messages/{message}/push-reply` — 대화는 서버가 알린 메시지에서 고르고, 한 알림에 한 건 · 글자만, 잠긴 기기에서는 답장 단추에 인증을 요구한다). 위 줄의 「허용 경로는 승인 결정 하나」는 그날부터 「둘」로 읽는다. 작업 호스트 권한은 여전히 잠금 화면에서 결정하지 않는다. 본문 결정은 바꾸지 않았다.
- 증보: 2026-10-18 **§8.9 [확인 필요] 3개 닫음**(M-S0 #3941 실측, `docs/planning/research/2026-10-18-mcp-oauth-injection-spike-m-s0.md`): 주입 위치 = Claude는 `session/new` `mcpServers`만(`settings.json` 아님), 토큰 = 기본 키체인(Claude는 프로필 해시로 분리), client id = Codex `oauth.client_id`·Claude `oauth.clientId`. 4번(claude.ai 계정 커넥터)은 runtime-unverified.
- 증보: 2026-10-16 **§8.9** — 앱(커넥터) 원격 MCP를 내 맥 세션에 싣는 모양(ADR-0113 증보 2의 workd 경로). ADR-0192 D3 설정 묶음의 MCP 항목에 「앱 항목」을 더한다. 읽기 도구의 host 자동 허락(R) 한 가지는 Proposed로 적었고 별도 확인 전에는 열지 않는다. 결재 인용: 성재 2026-10-16 「각자 + 1인 워크스페이스에서 Hermes 시험 (추천)」, 「코덱스 앱이나 다른 그록봇류 앱처럼 …」. **D5·D6 본문과 §3 불변식은 바꾸지 않았다.**
- 증보: 2026-11-05 **§8.10** — R1.4(#2647, #2644 보안 검수 후속): Codex 유효 설정을 세션마다 되읽어 확인한다(L1: codex가 키를 무시·개명하면 거부). RR-6에 시스템 시작 파일 `/etc/zsh*`를 적는다(I1). §3 불변식과 D5·D6 본문은 바꾸지 않았다.
- 증보: 2026-11-05 **§8.11** — 권한 요청 푸시 라우팅의 구현 계약(#5340, #5327 F-4 후속): D5·D8 「권한 요청은 항상 푸시」를 판정 한 곳에 옮긴다. 받는 사람은 세션 소유자 한 명, 와이어는 기존 어휘(`approval_request` + `momo.approval.open`). D5·D8 본문과 §3 불변식은 바꾸지 않았다.
- 증보: 2026-11-05 **D3 R1 진입 조건의 적용 범위**(#5339) — 「refresh 재사용 시 세션 계열 전부 폐기」가 QR 연결 폰만이 아니라 **모든 로그인(데스크탑·웹·폰)의 기본**이 된다. 비밀번호 로그인만 `MOMO_REFRESH_REUSE_SWEEP_ALL_SESSIONS=false`로 끌 수 있고 폰은 항상 폐기한다. 정본은 [ADR-0146 증보 2026-11-05](0146-agent-action-provenance-signing.md). 결재 인용: 성재 2026-11-05 「#5339: 로그인 토큰을 다시 쓰면 데스크탑 로그인도 전부 끊기 — 적용(추천) / 그대로」에 「적용」. 본문 결정은 바꾸지 않았다.
- 증보: 2026-11-05 **§8.12** — 이어받기(resume)의 첫 지시(#5338, #5327 F-10 후속): host가 만든 고정 문장이다. 세션 라벨은 만든 사람(다른 멤버일 수 있음)의 글이라 제목으로만 남고, host가 소유자 서명을 검증한 경우에만 그 라벨이 첫 지시다. D3 「소유자 지시 판별」의 적용이며 D3 본문과 §3 불변식은 바꾸지 않았다.
- 증보: 2026-11-10 **§8.13** — 제어 소켓의 요청 확인(#5619, ADR-0223 검수 후속): D2 「앱과는 사용자 전용 Unix 소켓과 상대의 코드서명 확인으로만 통신한다」에 더한다. 앱이 workd를 띄울 때마다 새 비밀을 넘기고 모든 제어 요청이 그 비밀을 싣는다. D2 본문과 §3 불변식은 바꾸지 않았다. (Accepted 2026-11-10 planner — 등급 2 독립 보안 검수 1회차 PASS, owner 2026-11-09 「추천한 방향대로」의 ADR-0223 D3와 같은 방향)
- 증보: 2026-12-13 **§8.14** — 실행 자리 도구 Grok Build · Antigravity(#7211, owner 2026-12-13 「실행까지」): 두 도구를 ACP로만, 주인 본인의 member 실행 자리에서만, 도구마다 여는 조건 C1 ~ C13을 실측으로 넘은 만큼 연다. 넘지 못한 도구는 찾기 · 안내 · 복사에 남는다. 그 절의 상태를 따른다(Accepted 2026-12-14 · 실측 #7212 대기 — 지금은 두 도구 모두 열려 있지 않다). D5 · D6 본문과 §3 불변식은 바꾸지 않았다.
- Deciders: 성재
- 발제: ADR-0187 D3 — 성재 「그 정도 수준의 원격 작업 그리고 알림 시스템 그리고 데스크탑에서 사용자들이 했던 걸 트래킹하고 온전히 독까지 요청할 수 있는 마치 코덱스나 클라우드에 iOS 앱 같은 느낌」, D2 「테이스케일 안 쓰고 iOS 앱을 쓰는 걸 목표로」
- 승계(Accepted, 이 ADR은 현행 스택 위에 다시 세운다):
  - ADR-0114 D1–D8: 세션 = 채널 스레드, 원장 경유 `work.control.*`, spawn 승인, 큐레이션 기본
  - ADR-0125 D1·D2·D8: `work_host` 레지스트리, outbound-only 다이얼, workd, 보안 기본값
  - ADR-0130 D1: host 안의 ACP 클라이언트 1개
  - ADR-0139: idle·재부착
  - ADR-0146: 행동 provenance 서명
  - ADR-0154 D1·D2: working/blocked/idle, 한 줄 요약 + 서랍
  - ADR-0137: 폰은 raw 터미널 없이 관전·승인·대화
  - ADR-0120: id-only 푸시
  - ADR-0180: QR 기기 연결
- 바꾸는 순서: ADR-0183이 「출시 후 Rust sidecar ADR」로 미룬 #1256·#1927을 이 ADR이 받는다(ADR-0187 D3).
- 근거 조사(2026-09-23. 요약은 [목표 A 계획](../planning/2026-09-23-goal-a-plan.md) 부록 A·B):
  - oort 원격 작업 자산 인벤토리
  - Codex·Claude·Cursor·Copilot의 폰 원격 제어 방식
  - Buzz 모바일 실측
- 독립 보안 검수:
  - R1(2026-09-23)은 FAIL이었다(Blocker 1, High 3, Medium 5, Low 3).
  - R2는 PASS였고(Blocker 0, High 0), 개정 문안 Medium 8·Low 3을 Accepted 전에 넣는 조건이 붙었다.
  - 이 판은 두 차례의 개정 문안을 전부 반영했다. 불변식은 §3에, 단계별 진입 조건은 §4에 모았다.

## 1. 문제

### 1.1 있는 것
- **서버의 work host 계약은 Rust로 거의 다 있고 마운트돼 있다.**
  - 등록(사람 토큰 + Ed25519 공개키), 서명 heartbeat, `pending-controls` 폴링
  - 세션 생성·PATCH(ACP 이벤트 포함)·resume
  - 컨트롤 원장(`spawn|input|read|kill`, 020 `kind_ck`와 029 `payload_ck`), 승인 폐곡선
  - 서명은 v2다. method·path·workspace·host·시각·body SHA-256·request id를 덮고, request id는 서명 검증과 같은 tx에서 1회 소비된다.
    - #875의 본체 결함(body·nonce 미인증)은 코드에서 닫혔다.
    - 다만 query 문자열은 서명 밖이고 heartbeat는 v1이라 이슈는 OPEN이다.
- **폰(RN):**
  - 작업 목록과 세션 상세가 있다. 다만 폴링·읽기 전용이고, #2166 기본 숨김이다.
  - spawn 승인과 host 선택, 턴 중단이 있다.
  - 푸시 액션에는 클라이언트 쪽 Face ID 게이트가 있다.

### 1.2 없는 것
- **데스크탑에서 세션을 실제로 돌리는 프로그램.** Swift `WorkHostDaemon`(ACP 클라이언트·Codex/OpenCode 어댑터·PTY 링버퍼)은 #2165로 삭제됐다. Rust 바이너리 7개와 Tauri 셸 어디에도 host가 없다.
- **사람이 폰에서 시키는 경로.** 컨트롤 생성은 agent bearer만 받는다(`routes/work_controls.rs` `create`).
- **ACP 권한 요청의 승인화.** 지금은 System 메시지로만 저장돼 푸시도 없다. 결정을 host로 돌려보낼 컨트롤 종류도 없다.
- **host 재시작 복구 경로.** `live-sessions`·`reconcile`이 미이식이다. heartbeat v1은 재전송하면 죽은 host가 약 5분 더 살아 보인다.
- **Railway 템플릿의 notifier·push relay.**

### 1.3 오늘 코드에 있는 위험 — 이 ADR이 먼저 막는다
- **승인 결정자가 「그 채널의 활성 사람 멤버」다**(`routes/approvals.rs` `is_active_channel_member_in_tx`). 권한 요청 승인은 오늘 아직 없다. 대신 **팀원 누구나** 소유자 맥으로 가는 spawn 승인과 host 선택을 결정할 수 있다. 판정 기준은 최종 선택된 host다.
- **에이전트의 input·read·kill은 승인이 없다.** spawn도 `work_auto_approve`가 켜져 있으면 즉시 나간다.
- **029가 `shell`(`sh`) 프로필을 기본으로 시드한다.** 서버 `launch_template` 검사는 권한 우회 플래그나 `sh -c`를 막지 않는다.

### 1.4 시장의 답
Codex와 Claude 모두 VPN을 쓰지 않는다.
- 에이전트가 도는 기기가 **밖으로** 벤더 클라우드에 연결한다.
- 폰은 그 클라우드를 거친다.
- 공통 문법은 여섯 가지다.
  1. host 목록과 온라인 점
  2. 「나를 기다리는 것」 우선 목록
  3. 범위가 있는 승인 카드
  4. 끼어들기와 다음 차례 예약의 구분
  5. host가 계산하는 diff
  6. 행동이 필요할 때의 푸시
- 두 제품 모두 명령 단위 암호 서명은 없다.

oort는 벤더 클라우드 자리에 **팀 자신의 Railway 서버**가 있으므로 제3자 중계가 필요 없다.

## 2. 결정 (권고안)

### D1. 토폴로지 — host는 팀 서버로만 다이얼하고, 서버가 유일한 중계다
- host는 팀 서버에 outbound HTTPS로 다음을 한다. 인바운드 포트는 열지 않는다(ADR-0125 D1).
  - 등록
  - heartbeat
  - 컨트롤 수신
  - 결과 기록
- 폰·웹·데스크탑은 같은 서버 URL만 안다. **제어 경로에 Tailscale이 없다.**
- **폰에는 raw 터미널 바이트가 가지 않는다.** 폰은 큐레이션된 이벤트 흐름을 본다(ADR-0137·0114 D3). ADR-0125 D10(서버는 터미널 바이트를 싣지 않는다)은 유지한다.

### D2. host의 실체 — Rust `momo-workd`, 데스크탑 앱이 싣고 켠다
- **`server-rust/bins/momo-workd`를 새로 둔다.**
  - `momo-wire` 서명을 서버와 공유한다.
  - 하는 일은 키 보관·v2 서명, heartbeat, 컨트롤 수신·ack, 세션 생성·PATCH, **ACP 클라이언트**(ADR-0130 D1)다.
  - ACP 클라이언트로 `claude`·`codex` 어댑터를 stdio로 구동한다.
- **Tauri 앱이 이 바이너리를 sidecar로 번들하고, 서명·공증도 함께 한다.**
  - 첫 단계에는 앱이 자식 프로세스로 켠다.
  - 다음 단계에서는 사용자가 「앱을 닫아도 작업 유지」를 켜면 launchd LaunchAgent로 등록한다.
- **host 키는 서명된 앱과 sidecar만 읽는 `ThisDeviceOnly` 키체인 항목에 둔다.** 서버에는 공개키만 간다.
- **workd는 TCP 포트를 열지 않는다(localhost 포함).** 앱과는 사용자 전용 Unix 소켓과 상대의 코드서명 확인으로만 통신한다.
- **host 등록 사실은 소유자의 모든 기기에 알린다.**

### D3. 누가 시키고 누가 승인하나 — host 소유자 본인만
- **소유자:** host는 `scope=member`로 등록하고, 등록한 **사람 멤버가 소유자**다. 이 ADR의 「원격 host」는 `scope='member'`인 모든 host다. 팀 공용 host(`scope=workspace`)는 목표 A 밖이다.
- **결정자 = 소유자(불변식).** 폰 원격 작업의 첫 번째 방어선이다.
  - `permission` 승인과 member-scope host로 가는 spawn 승인은 **host 소유자 본인만** 결정한다(ADR-0114 D5 보강).
  - 채널 멤버십이나 관리자 역할로 대신할 수 없다.
  - 결정 라우트는 사람 principal만 받고, host 서명 allow-list에 넣지 않는다.
  - `permission` 컨트롤은 그 결정 tx 안에서 **서버만** 만든다.
- **에이전트 컨트롤은 kill만(불변식).** member-scope host로 가는 agent bearer 컨트롤은 `kill`만 받는다. 이 범위에서 ADR-0114 D4·D5(에이전트의 input·read 무승인)를 대체한다.
- **사람 컨트롤(`input`·`kill`·`read`·새 작업)을 연다.** 조건은 세 가지다.
  - 소유자 본인
  - 인증된 기기 세션
  - `revoked_at` 없이 온라인인 host
  - 대상 host는 요청이 아니라 **세션 행에서 서버가 도출**한다.
- **무엇이 소유자의 지시인가(불변식).**
  - input·spawn은 소유자가 **사람 bearer로 쓴 일반 메시지**에서만 만든다.
  - System 메시지, 다른 멤버·에이전트·웹훅·도어벨의 메시지는 세션에 넣지 않는다.
  - 원격 host에는 `work_auto_approve`를 적용하지 않는다.
  - 세션 스레드와 에이전트 DM의 메시지는 기기 키 서명(R2)이 없으면 input·spawn이 되지 않는다. 잠긴 폰의 알림 답장 액션도 마찬가지다.
- **기기 신뢰:**
  - Face ID는 분실 대책이지 탈취 대책이 아니다(클라이언트 게이트).
  - **R1 진입 조건:** refresh 토큰 재사용이 보이면 그 기기의 세션 계열을 전부 폐기한다. 알림 확장(NSE) 토큰은 알림 읽기 전용으로 좁힌다.
  - **R1 동안** 폰의 허용은 「이번 한 번」만 된다.
  - **R2의 첫 항목:** 새 작업·input·허용을 ADR-0146 사람 기기 키(생체 ACL) 서명으로 받고, 서버가 검증한다.

### D4. 폰에서 「작업을 끝까지 요청」하는 모양 — 에이전트 멤버에게 DM·멘션
- **에이전트 멤버:** host가 켜질 때 감지된 CLI마다 **소유자 전용 에이전트 멤버**를 만든다. 예: 「성재의 Claude Code · MacBook」(ADR-0101·0130).
  - 요청은 그 에이전트에게 DM하거나 채널에서 멘션한다.
  - 소유자가 아닌 멤버의 멘션은 작업을 만들지 않고, 「소유자만 일을 시킬 수 있습니다」라고 답한다.
- **흐름:**
  1. 서버가 요청을 host 앞 spawn 컨트롤로 바꾼다. 원격 spawn도 슬롯 입장(`acquire_slot_in_tx`)을 거친다.
  2. host가 **허용 폴더**(D6) 안에서 세션을 연다.
  3. 진행은 그 대화의 스레드에 쌓인다.
- **스레드 답장:** 기본은 다음 차례 예약이다. 끼어들기는 명시 버튼, 중단은 기존 중단 버튼이다.
- **작업 탭:** 「나를 기다리는 것 → 실행 중 → 검토 대기 → 나머지」 순으로 정렬한다.
  - 행마다 host 온라인 점과 한 줄 요약을 둔다.
  - 요약은 host가 턴 끝에 사용자의 모델로 만든다(BYOA).
- **데스크탑 작업 추적:**
  - 데스크탑 앱에서 시작한 세션도 같은 host의 세션이라 폰에서 보인다.
  - 터미널에서 직접 띄운 `claude`는 oort가 모른다.
  - 그 세션을 붙이는 Claude Code Channels 플러그인은 **실험 경로**로만 둔다.

### D5. 권한 요청 다리 — ACP `session/request_permission`을 oort 승인으로
- **승인 행:** host가 ACP 권한 요청을 받으면 서버에 승인 행을 만든다.
  - 기존 `approval`은 `run_id NOT NULL`(agent_run)에 묶여 있어 데스크탑 세션의 요청을 담을 수 없다. 그래서 **`work_session_id`에 묶인 새 RLS 테이블**에 둔다(R1 진입 조건).
  - 이 행은 **host·세션·host가 발급한 1회 nonce**에 묶인다.
  - host는 모르는 nonce나 이미 끝난 요청에 대한 결정을 버린다.
  - 재시작·세션 종료·revoke 때는 대기 중인 승인을 취소한다.
- **미리보기:**
  - **닫힌 스키마**로 **소유자 기기에만** 보내고, 채널로 방송하지 않는다.
  - 소유자가 아니면 권한 승인은 목록·카드·실시간 이력 어디에도 나오지 않는다.
  - 실시간 이벤트와 푸시는 id만 싣는다. 미리보기는 소유자의 조회로만 받는다.
  - 잠금 화면에는 도구 종류와 host 이름만 보인다.
  - 정화 규칙:
    - 보이지 않는 문자와 방향 제어 문자를 무력화한다.
    - 필드당 3,500자에서 앞뒤를 남기고 자른다.
    - 인식되는 자격 문자열을 가린다.
    - 같은 정화를 이벤트 흐름과 diff에도 적용한다.
  - **잘린 미리보기는 펼치기 전에는 허용할 수 없다.**
- **푸시:** 이 승인은 항상 푸시된다. 푸시의 「승인」 액션은 잠금 화면에서 바로 허용하지 않고, 잠금 해제 뒤 **앱의 승인 카드를 연다**.
- **판정:** **첫 결정이 이긴다.**
  - 서버가 `pending` 조건부 UPDATE로 단일 판정자가 된다.
  - 결과는 **소유자 전용 채널**로 방송해 모든 소유자 기기의 카드를 닫는다.
  - 데스크탑에서 한 결정도 같은 서버 행을 거친다.
- **결정 범위:**
  - 이번 한 번, 또는 이 세션 동안이다. R1 동안 폰은 「이번 한 번」만 된다(D3).
  - 「이 세션 동안」은 host가 기억한다. 에이전트의 allow 규칙 파일에 쓰지 않는다.
  - **폰에서는 「항상 허용」 규칙과 bypass·자동 모드를 고를 수 없고, 보이지도 않는다(불변식).**
  - 「거부 + 지시」는 지시문을 다음 입력으로 보낸다.
- **migration:** 결정을 host로 돌려보낼 컨트롤 종류 `permission`을 추가한다.
  - 새 migration이 권한 승인 테이블(RLS FORCE, 테넌트 정책 대상)을 만들고, `work_control_kind_ck`(020)와 `payload_ck`(029)를 함께 바꾼다.
  - 허용 폴더 목록을 어디에 둘지도 이때 정한다(D6: 서버에는 경로를 두지 않는다).
  - `schema_v0.sql`은 건드리지 않는다.

### D6. 실행 격리 — 권한 모드 고정, 허용 폴더, 도구 제한
- **D6은 R1의 첫 workd부터 적용한다.** 서버 카탈로그(`launch_template`)를 받아 실행하는 현행 계약은 원격 host에서 쓰지 않는다.
- **권한 모드는 host가 스스로 고정한다(불변식).**
  - 실행 파일과 인자는 서버 `launch_template`이 아니라 **host 허용목록**에서 정한다.
  - 세션이 고정 모드 밖(bypass·auto 등)으로 열리면 host가 **첫 프롬프트 전에 고정 모드로 교정하고, 에이전트의 모드 보고로 확인한다.** 확인되지 않으면 세션을 열지 않는다(2026-09-24 개정, §8.2).
  - bypass·auto로 떠 있는 세션에는 폰 input과 승인을 거부한다. 세션 중 모드가 기본을 벗어나면 세션을 닫는다.
  - 원격 세션은 프로젝트의 hooks·MCP 서버·allow 규칙을 읽지 않는다. 권한 다리를 우회하는 길이기 때문이다.
    - 예외는 ADR-0192 D3의 「설정 묶음」 하나뿐이다(2026-09-26). 소유자가 데스크탑에서 고른 항목만, 해시 고정, hooks·allow 규칙이 든 항목은 거부, MCP 도구 호출도 권한 다리 경유, 시크릿이 든 항목은 거부. 이 조건 밖은 여전히 읽지 않는다. 앱(커넥터) MCP 항목의 모양은 §8.9.
- **원격 spawn은 ACP 권한 다리가 있는 도구만 받는다(불변식).** `shell`은 원격에서 거부한다.
  - Codex는 모든 명령·쓰기 전에 묻는 모드가 없다. §8.1의 조건 아래 **샌드박스 경계를 수용**해서 연다(2026-09-24 개정).
- **허용 폴더:**
  - 소유자가 **데스크탑에서** 저장소 루트를 정한다.
  - 폰은 host가 발급한 **불투명 폴더 id**만 보낸다. 경로는 서버에 싣지 않는다.
  - host는 매 spawn마다 `realpath`로 대조하고, worktree 경로를 스스로 만든다. 기본은 세션당 git worktree 하나다.
  - host가 돌리는 git은 hooks와 fsmonitor를 끈다.
  - **허용 폴더는 샌드박스가 아니다.** 권한 다리와 모드 고정이 실제 방어다.
  - 2026-09-24 개정(§8): Claude의 Bash는 OS sandbox 안에서 돈다. Codex는 수용된 샌드박스가 폴더 안의 방어다.
- **diff:** host가 요청을 받을 때 계산해 짧게 캐시한다. raw diff는 서버에 저장하거나 로그하지 않는다. 세션 카드에는 `+42 −18` 같은 통계만 둔다.

### D7. 끄는 스위치·만료·폐기
- **워크스페이스 설정 「원격 작업」은 기본 꺼짐이다.** 관리자가 켠다.
- **폐기:**
  - host를 revoke하면 컨트롤 소비와 heartbeat가 즉시 거부된다.
  - host는 401을 받으면 원격 세션을 멈춘다.
  - 기기를 폐기하면 그 기기의 실시간(Centrifugo) 연결도 끊는다.
- **만료:**
  - 보류 중인 컨트롤은 짧은 TTL 뒤 만료한다.
  - 권한 요청은 세션당 속도 제한과 푸시 묶음을 둔다.
- **heartbeat와 서명:**
  - heartbeat를 v2 서명(request id 1회 소비)으로 올린다.
  - 서명 요청에 query 문자열이 있으면 401로 거부한다.
  - 전환 뒤에는 v1을 받지 않는다. 이 둘로 #875를 닫는다.
- **복구:** `live-sessions`·`reconcile`을 이식해 host 재시작 뒤 세션을 되찾는다.
- **오프라인 표시:** host가 오프라인이면 「맥이 돌아오면 이어서 합니다」를 표시하고 입력을 보류한다.

### D8. 알림 정책
- **항상 푸시:** 권한 요청, 입력 대기.
- **데스크탑에서 활동 중이 아닐 때만 푸시:** 완료, 실패. 판단은 ADR-0160 presence로 한다.
- **탭하면 그 세션·그 카드로 바로 간다.**
- Live Activities는 다음 단계다.

## 3. 불변식과 기본값
- **불변식(설정으로 바꿀 수 없다):**
  - 결정자 = host 소유자(D3)
  - 에이전트 컨트롤은 member-scope host에 `kill`만(D3)
  - 소유자 지시 판별(D3)
  - 폰 경로의 bypass·auto·「항상 허용」 금지와 host 모드 고정(D5·D6)
  - 원격 spawn은 ACP 권한 다리가 있는 도구만, 원격 `shell` 금지(D6). Codex는 §8.1 조건 아래 샌드박스 경계로 연다(2026-09-24 개정)
  - 잘린 미리보기는 펼치기 전 허용 불가, 미리보기 소유자 전용(D5)
  - 서버에 폴더 경로 비저장(D6)
  - workd TCP 포트 없음(D2)
  - R2 이후 서명 없는 사람 컨트롤 거부(D3)
- **기본값(바꿀 수 있다):**
  - 원격 작업 꺼짐(D7). 관리자가 켠다.
  - 원격 세션 소유자 전용. 공개 범위만 뜻하며, 소유자만 바꾼다.
  - 세션당 worktree(D6)

## 4. 단계
| 단계 | 진입 조건 | 내용 | 끝나면 — red proof(지우면 실패해야 하는 시험) |
|---|---|---|---|
| **R0 방어 선행** | ADR Accepted | 오늘 코드의 위험(§1.3)을 먼저 막는다. 결정자 = 소유자, 결정 라우트는 사람 principal만, member host로 가는 agent bearer 컨트롤은 `kill`만, 원격 `work_auto_approve` 금지, 원격 `shell` 금지, heartbeat v2와 query 거부 | 팀원 결정 거부, WorkHost principal로 결정 라우트 호출 거부, 에이전트 input·read 거부, auto spawn 거부, shell spawn 거부, heartbeat 재전송 거부 |
| **R1 관전·승인** | R0 · 권한 승인 새 RLS 테이블 · NSE 토큰 축소(§8.7, #3121) · refresh 재사용 시 계열 폐기 | `momo-workd`(ACP, D2, D6 첫날부터), 데스크탑 host 등록 GUI, 권한 다리(D5), 폰 작업 탭 해제·실시간·정렬, 푸시 라우팅(D8). 폰 허용은 「이번 한 번」만 | 비소유자에게 미리보기·목록 비노출, 잘린 미리보기 허용 거부, 모드 이탈 시 폰 경로 닫힘, 프로젝트 hooks·MCP·allow 규칙 미적용, nonce 불일치 결정 폐기 |
| **R2 폰에서 시키기** | R1 보안 재검수 PASS · **ADR-0146 개정**(서명을 인가 조건으로, 페이로드 host·session·nonce, 키 등록과 기기 폐기 연동, 알고리즘과 저장소 — Secure Enclave P-256과 `momo-wire` Ed25519의 선택, host 등록 서명) — ADR-0146 개정 충족 (#3020, [개정 절](0146-agent-action-provenance-signing.md)) | 사람 기기 키 서명(첫 항목), 에이전트 멤버 DM → spawn(D4), 사람 컨트롤 라우트, 허용 폴더 id(D6), 예약·끼어들기·중단 | 서명 없는 input·spawn 거부, 잠긴 폰 알림 답장이 지시가 되지 않음, 폴더 id 밖 경로 거부 |
| **R3 검토·지속** | R2 | host diff(D6), launchd 지속 모드(D2), `live-sessions`·`reconcile`(D7), 한 줄 요약(D4) | diff 비저장·비로그, revoke 뒤 로컬 원격 세션 정지 |

- 각 단계는 폰·데스크탑·서버 PR로 쪼갠다.
- 서버 PR은 격리 PG conformance를 통과해야 한다.
- UI는 design-review B0·H0를 받는다.
- R0·R1이 끝나면 보안 검수를 다시 받는다.

## 5. 기각한 모양
- **Tailscale로 폰이 데스크탑에 직결:** 팀원마다 tailnet 가입이 필요하다. 성재 목표(ADR-0187 D2)와 반대다. 임시 경로로만 둔다.
- **Claude Code Channels를 정식 경로로:** 미리보기 기능이라 허용목록 밖 플러그인은 개발 플래그와 경고창이 필요하다. 권한 다리도 Claude 전용이다. 실험 경로로만 둔다.
- **Cursor식 「두뇌는 클라우드, 손은 로컬」:** 모델·provider 자격이 사용자 손을 떠난다(ADR-0004 BYOA).
- **서버가 터미널 바이트를 중계:** ADR-0125 D10 위반이다.
- **채널 멤버 누구나 승인:** 폰 원격 작업에서는 소유자 맥의 코드 실행 권한을 팀원에게 넘기는 것과 같다(§1.3).

## 6. 결과
- **목표 A에서 가장 긴 줄이다.** 인벤토리 기준 크기 추정은 아래와 같다.

  | 항목 | 크기 |
  |---|---|
  | host 데몬 | L |
  | 사람 컨트롤·권한 다리·폰 작업 UI·사람 기기 키 서명 | 각 M |
  | 페어링·새 작업·푸시·복구·R0 | 각 S–M |

- **R1 전에는 팀 배포가 없다.** owner 기기 증거 빌드만 있다(§7, M7 I-8). R1 뒤 R2 전까지 폰에서 새 작업을 시키는 일은 Tailscale 임시 경로로 할 수 있다.
- **새 공개 API는 넷이다.** 문서에 올린다.
  - 사람 컨트롤 라우트
  - `permission` 컨트롤
  - host 등록 GUI가 쓰는 라우트
  - 사람 기기 키 등록(ADR-0146)
- **새 migration은 R1에 하나다.** 권한 승인 테이블(`work_session_id`, RLS FORCE, 테넌트 정책 대상)을 만들고 `kind_ck`와 `payload_ck`를 함께 바꾼다. R2의 사람 기기 키 등록은 ADR-0146 개정에서 정한다.
- **신뢰 가정:** 서버·DB 관리자는 컨트롤 행을 직접 넣을 수 있다. R2의 사람 기기 키 서명이 이 가정을 좁힌다. host는 서명 없는 사람 컨트롤을 거부한다.

## 7. 결재 기록
- **2026-09-24 성재.** #2605(R1.1)가 올린 결재 질문 두 개에 답했다. 개정 내용은 §8이다.
  - Codex 원격 작업: 「샌드박스 자동 실행 수용」
  - Claude 기본 모드가 auto인 기기: 「시작 직후 교정」
- **2026-09-23 성재.** 결재 질문 네 개에 한 번에 답했다.
  - 이 ADR의 권고안: 「Accept」
  - iOS 범위: 「원격 작업까지 팀 배포 전에」. M7-I 팀 배포가 이 ADR의 R1(데스크탑 세션 관전·권한 승인)을 기다린다.
  - W1: 코드 레인 착수를 승인했다.
- **기안자의 착수 판단.** 팀 배포가 R1을 기다리므로 원격 작업이 가장 긴 경로다. 그래서 R0(#2570)와 R1 첫 조각 `momo-workd`(#2571)를 같은 날 W1 레인과 함께 착수했다.
  - #2571은 뼈대 착수다. **R0 랜딩 뒤에만 머지**한다.
  - 폰 경로(작업 탭·권한 다리)는 R1 진입 조건이 모두 충족된 뒤에 연다.
  - R0·R1이 끝나면 보안 검수를 다시 받는다(§4).

## 8. 개정 (2026-09-24, R1.2 #2607)

본문 결정은 위 D6·§3에 표시한 곳만 바꿨다. 나머지는 이 절이 더한다.

### 8.1 Codex — 샌드박스 자동 실행 수용

**결정(성재, 2026-09-24):** 「샌드박스 자동 실행 수용」.

**배경.** Codex(`@agentclientprotocol/codex-acp` 1.13.0)에는 모든 명령·쓰기 전에 묻는 모드가 없다(#2602 실측). 가장 엄한 `read-only` 프리셋도 턴마다 `on-request` 승인과 `workspaceWrite` 샌드박스(네트워크 없음)를 보낸다.

**수용하는 것.** 실측(codex-cli 0.155.1 seatbelt, codex-acp 1.13.0, 2026-09-24):
- 작업 폴더 안 명령 실행과 쓰기가 승인 없이 일어난다.
- `/tmp`와 `$TMPDIR` 쓰기도 승인 없이 된다. host는 `$TMPDIR`을 host 전용 폴더로 바꾼다. `/tmp`는 남는다(잔여 위험 RR-2).
- 네트워크는 없다(샌드박스 안 `curl` 종료 코드 6).
- 읽기는 디스크 전체를 본다(잔여 위험 RR-1).
- 샌드박스 밖으로 나가는 명령(권한 상승 요청)은 ACP 권한 요청으로 권한 다리에 온다. R1 동안 host는 모두 거부한다(폴더 밖 `touch`: 승인 요청 → 거부 → 실행 안 됨).

**§3 불변식과의 관계.** 샌드박스 안 자동 실행은 「승인 우회」가 아니다. 수용한 샌드박스 경계다.
- `work_auto_approve`(spawn 자동 승인) 금지와는 다른 층이다. spawn은 여전히 소유자 기원만 받는다(D3, #2602 M-4·A′).
- 샌드박스 밖으로 나가는 요청은 모두 권한 다리를 거친다.
- 폰에서 bypass·auto·「항상 허용」을 고를 수 없다는 불변식은 그대로다. Codex 고정 모드는 `read-only`다.

**조건(모두 충족해야 연다. host가 매 spawn마다 강제한다):**
1. **host 전용 `CODEX_HOME`**(`<state 폴더>/codex-home`, 0700). 소유자의 `~/.codex`는 읽지 않는다.
   - 실측: 소유자 home의 MCP 서버 12개 → host home 0개.
   - 들어 있는 것은 sign-in(`auth.json`)과 host가 매번 다시 쓰는 `config.toml`뿐이다.
   - `AGENTS.md`·`rules/`·`hooks.json`·`prompts/`가 생기면 거부한다.
   - host는 자격을 복사하지 않는다. 소유자가 한 번 `CODEX_HOME=<경로> codex login`을 한다. 그 전에는 `codex_login_required`로 거부한다.
   - **조건 1 증보 · Accepted (2026-12-31) · #8091.** Codex를 허용한 실행 자리는 서명한 생존 알림(D7)마다 실행 직전과 같은 함수로 전용 자리(ADR-0191 D1에서 프로필을 골랐으면 그 자리만)를 다시 검사한다. 폴더의 소유자·권한·링크·위치·금지 항목과 `auth.json`의 메타데이터만으로 판단한다. 주인만 접근할 수 있는 주인 소유 일반 파일이면 `codexLogin: true`, 안전한 자리에 파일이 없으면 `false`, 검사 실패·규칙 위반이면 키를 뺀다. 자격 내용은 열지 않고 경로·프로필·계정·메일·요금제·출력은 보내지 않는다. 만료·요금·실제 응답 성공을 보증하지 않는다.
   - 알림 간격은 Codex가 있으면 최대 20초다. 서버는 같은 트랜잭션에서 `capabilities.codex_login` 하나만 갱신한다. 빈 본문이나 키 누락(이전 판 포함)은 그 키를 지운다. 등록 때는 이 키를 받지 않는다. 목록에서 폐기되지 않은 온라인 기기의 주인에게만 돌려준다. 공용 기기의 다른 멤버·관리자, 알림 응답·이벤트에는 싣지 않는다.
   - 기본 전용 자리 로그인은 [ADR-0190 D3-f A3a](0190-local-terminal-lane.md)에 따른다. 로그아웃·기기 폐기 때의 폴더와 자격 처리, 제어 소켓의 호출자·자식·실행 비밀 검사와 실행 권한은 그대로다.
   - home과 temp 폴더가 허용 폴더 안에 있으면 거부한다(샌드박스가 폴더를 쓸 수 있으므로).
   - **Codex 프로세스의 `HOME`도 host 전용 빈 폴더다**(`<state 폴더>/codex-user-home`, 0700, #2630 F5). 선택 근거는 아래 「F5 선택」이다.
     - 거기에 `.agents`나 zsh 시작 파일(`.zshenv`·`.zprofile`·`.zshrc`·`.zlogin`)이 생기면 거부한다.
     - 샌드박스는 이 폴더를 쓸 수 없다. 쓸 수 있는 곳은 작업 폴더, `/tmp`, `$TMPDIR`뿐이다.
2. **features 끄기**: hooks·plugins·apps·remote_plugin·plugin_sharing·skill_mcp_dependency_install·computer_use·browser_use·browser_use_external·browser_use_full_cdp_access·in_app_browser·in_app_local_automation·guardian_approval·memories·shell_snapshot.
   - 샌드박스 밖에서 행동하는 기능(컴퓨터·브라우저 제어, 로컬 자동화, 자동 승인자)과 사용자 층 확장점이다.
   - `memories`(#2630 F7)는 세션을 넘는 기억이다. 지금은 기본값이 꺼짐이지만, 기본값이 바뀌어도 꺼져 있게 한다.
   - `shell_snapshot`(#2630 F1)은 기본값이 켜짐이다.
     - thread를 시작할 때 로그인 셸로 `.zshrc`를 읽는다.
     - 그 뒤 모든 명령 앞에서 그 셸의 export를 다시 건다.
     - 그래서 켜 두면 조건 8의 명령 환경 제한이 무너진다(실측).
   - `CODEX_CONFIG`의 중첩 `features` 표 하나와 host `config.toml` 두 층에 둔다. 실측(codex-cli 0.155.1 `features list`): 15개 모두 `false`.
3. **프로젝트 `.codex` 거부.** host home을 쓰면 폴더에서 닿는 소유자 `~/.codex`도 프로젝트 층이 되므로 거부한다.
4. **자손 트리 종료(L-1)**: kill·revoke·스스로 종료 뒤 `setsid()`로 그룹을 떠난 도구 프로세스까지 끝낸다(프로세스 census, pid·시작 시각으로 식별).
5. **어댑터 정체 확인**: `initialize`의 `agentInfo.name`이 허용목록 항목의 어댑터와 다르면 `session/new` 전에 거부한다(N-9).
6. **이벤트 정화**가 Codex 세션에도 똑같이 적용된다(가림, 필드 3,500자 분할).
7. 소유자만 spawn(M-4)과 에이전트 기원 거부(A′)는 그대로다.
8. **환경 변수 허용목록**(#2630 F1, Claude에도 같다).
   - host 환경 변수 가운데 에이전트에 넘기는 것은 `PATH` `HOME` `USER` `LOGNAME` `SHELL` `TERM` `TMPDIR` `LANG` `LC_*`뿐이다.
   - Codex에는 host가 정한 `CODEX_HOME` `TMPDIR` `HOME` `INITIAL_AGENT_MODE` `CODEX_CONFIG`를 더한다.
   - Codex 명령의 환경은 host `config.toml`로 한 번 더 좁힌다.
     - `[shell_environment_policy]`: `inherit = "core"`, 기본 제외(`*KEY*`·`*SECRET*`·`*TOKEN*`) 켬. codex 기본값은 모두 상속이다.
     - `set.HOME`: 소유자 HOME. 명령은 이것으로 소유자 HOME을 돌려받는다.
     - `set.ZDOTDIR`: 조건 1의 빈 폴더. 그래서 명령의 zsh가 소유자 시작 파일을 읽지 않는다.
   - 실측(codex-cli 0.155.1, 모델 호출 없음)은 `server-rust/bins/momo-workd/tests/codex_isolation_real.rs`에 있다.
     - 가짜 자격을 Codex 프로세스 env와 소유자 `.zshrc`·`.zprofile`·`.zshenv`에 심었다.
     - `codex sandbox`의 seatbelt 명령과 `thread/shellCommand` 실행 경로 어디에서도 보이지 않았다.
     - `TMPDIR`(host 폴더)와 `PATH`는 보존됐다.
   - 결과: API 키·프록시·CA 인증서 env로는 에이전트를 돌릴 수 없다. 로그인(Claude Code 로그인, `CODEX_HOME=… codex login`)으로만 돈다.

**F5 선택(#2630).** 소유자의 `~/.agents/skills`가 원격 Codex 세션에 실리는 문제(재검수 F5)의 세 선택지를 부작용 실측으로 비교했다. 실측은 codex-cli 0.155.1 `skills/list`, 임시 HOME 픽스처로 했다.
- **① 채택: Codex 프로세스의 `HOME`을 host 빈 폴더로.**
  - codex는 사용자 스킬 층을 `$HOME/.agents/skills`에서 읽는다(codex `ext/skills/src/host_roots.rs`).
  - 실측: 픽스처 소유자 스킬이 목록에서 사라졌다.
  - 부작용 실측: 명령의 `HOME`까지 바뀌면 rustup의 `cargo`·`rustc`가 실패했다(`~/.rustup`을 못 만듦). git 전역 신원도 없어졌다.
  - 그래서 명령에는 `set.HOME`으로 소유자 HOME을 돌려줬다. 실측: `cargo` 동작, git 신원 있음. 스킬 목록은 여전히 비어 있었다.
- **② 기각: `~/.agents/skills`가 비어 있지 않으면 거부.** 이 Mac에는 52개가 있다. 원격 Codex가 소유자의 Mac에서 늘 거부된다.
- **③ 기각: `[skills] include_instructions = false`.**
  - 자동 목록만 숨긴다. 스킬 발견은 그대로이고, 실측 목록에 소유자 스킬이 남았다.
  - 프롬프트의 `$이름` 언급은 여전히 그 SKILL.md 전문을 싣는다(codex `ext/skills/src/extension.rs` `contribute`, `selection.rs`).

**잔여 위험(이름을 붙여 둔다):**
- **RR-1 디스크 전체 읽기.** Codex는 승인 없이 `~/.ssh` 같은 파일을 읽을 수 있다. 읽은 내용이 답변에 실리면 가림(§8.4)이 인식하는 모양만 막는다. 가림은 보조 방어다.
- **RR-2 `/tmp` 쓰기.** 샌드박스가 턴마다 `/tmp`를 쓰기 가능으로 보낸다(설정으로 바꿀 수 없음).
- **RR-3 프로젝트 지시문.** 폴더의 `AGENTS.md`는 읽힌다. 저장소 내용의 프롬프트 주입 면이다.
  - **이전 샌드박스 세션이 이 지시 파일을 쓸 수 있다**(#2630 F6).
    - 위조 지시로 연 세션이 승인 없이 `<폴더>/AGENTS.md`를 쓰면 다음 Codex 세션이 그것을 읽는다.
    - 샌드박스의 보호 메타데이터는 `.git`·`.agents`·`.codex`뿐이다(codex `protocol/src/permissions.rs`).
    - host는 세션마다 같은 `working_directory`를 쓴다.
  - **저장소의 `.agents/skills`도 읽힌다.** codex는 저장소 루트부터 폴더까지의 `.agents/skills`를 저장소 층 스킬로 싣는다(`ext/skills/src/host_roots.rs` `repo_agents_skill_roots`). 이미 저장소에 있는 스킬이 주입 면이다.
  - **D6 세션당 worktree 전까지의 완화**
    - 샌드박스 세션이 남길 수 있는 것은 평범한 파일뿐이다. `.agents`·`.codex`·`.git`을 새로 만들거나 고치는 것은 보호 메타데이터가 막는다.
    - 남긴 파일은 `git status`에 보인다. 소유자는 원격 세션 뒤와 다음 세션 전에 `git status`로 확인한다.
    - 세션당 worktree(D6)가 들어오면 세션 사이의 지속이 끊긴다.
- **RR-4 세션 기록.** Codex가 host home에 세션 기록(도구 출력 포함)을 남긴다. 0700 폴더다.
- **RR-5 census 사이의 분리.** 한 tick(200 ms) 안에 이중 fork로 떨어져 나간 자손은 놓칠 수 있다.
- **RR-6 환경 변수 상속**(#2630 F1).
  - 에이전트는 자기 환경을 승인 없이 돌리는 명령에 그대로 넘긴다.
  - #2621까지는 host 환경에서 `MOMO_*`/`OORT_*`만 빼고 전부 넘겼다. 그래서 `*_TOKEN`·`*_KEY`가 샌드박스 명령 출력에 보였다(재현: 수리 전 시험 원문, #2630 PR 본문).
  - 공격 경로는 침해 서버의 소유자 지시 위조와 저장소 내용의 프롬프트 주입이다.
  - 수리는 조건 8이다. 허용목록, Codex 명령 환경 제한, `shell_snapshot` 끔(조건 2), `ZDOTDIR`이다.
  - **수리 뒤 남는 범위**
    - 허용목록의 값(`HOME`·`USER`·`PATH` 등)은 에이전트와 명령이 본다. 자격은 아니다.
    - 파일에 적힌 비밀은 RR-1(디스크 전체 읽기)로 여전히 읽힌다. 소유자 셸 시작 파일도 파일로는 읽힌다. 닫은 것은 환경 경로다.
    - 소유자의 기본 셸이 bash면 Codex 명령의 로그인 셸이 `~/.bash_profile`·`~/.profile`을 읽는다(`ZDOTDIR`은 zsh에만 적용). 이 Mac은 zsh다.
    - 시스템 시작 파일 `/etc/zsh*`(`/etc/zshenv`·`/etc/zprofile`·`/etc/zshrc`·`/etc/zlogin`)는 `ZDOTDIR`과 상관없이, 셸 종류에 따라(예: `zshrc`는 대화형일 때만) 명령의 zsh가 읽는다(`ZDOTDIR`은 `$HOME`의 `.z*`만 옮긴다). root 소유라 소유자 계정이 고칠 수 없어 위협 모델 밖이다(#2647 I1, §8.10).
    - Claude 명령
      - `default` 모드에서 `env`·`printenv`·`echo $X`·`ps -E`/`ps e…`는 내장 읽기 전용 집합 밖이다. 그래서 승인을 물어 권한 다리에 오고, R1 동안 거부된다.
      - 판정 근거는 Claude Code 2.1.280 코드와 내장 문서다(읽기 전용 목록, `echo` 정규식은 `$` 제외, `ps`는 `e` 포함 인자를 위험으로 봄). `autoAllowBashIfSandboxed: false`(§8.3)도 걸려 있다.
      - 실제 세션 실측은 하지 않았다(모델 호출 필요). 명령이 받는 환경은 어차피 허용목록뿐이다.
      - Claude Code의 셸 스냅숏은 `PATH`만 export한다(실측: 소유자 스냅숏 파일의 export 1줄).
    - 같은 사용자 다른 프로세스의 환경(`ps eww`)은 이 Mac에서 샌드박스 밖에서도 보이지 않았다. Codex 샌드박스는 `/bin/ps` 실행을 막았다(실측). Linux의 `/proc/<pid>/environ`은 실측하지 않았다.
    - 명령의 `set.HOME`을 쓰지 못하면(`HOME`이 절대 경로가 아닌 채로 host가 뜬 경우) Codex 명령은 빈 폴더를 `HOME`으로 쓴다. 안전 쪽이지만 rustup 같은 도구는 못 찾는다.

**운영 메모(#2630 F4).** **샌드박스 Codex는 커밋할 수 없다.**
- `.git`이 보호 메타데이터라 `git commit`은 샌드박스 밖으로 나가는 요청(승격)이 된다. R1 동안 권한 다리가 거부한다.
- 원격 Codex 세션의 결과는 작업 폴더의 변경으로 남는다. 커밋은 소유자가 한다.
- `GIT_CONFIG_*` 경화는 여전히 남은 일이다.

**§8.5 증보(2026-09-26, 성재 「전부 권장대로 가자」) — 위 조건의 좁은 완화.** 아래에 적은 완화만 있고, 각 ADR의 red proof가 있어야 연다. 여기 적지 않은 조건 1·2·8·F5와 D6 문장은 그대로 유효하다.
- ADR-0191 D1(A 레인 계정 프로필): 조건 1 「`CODEX_HOME` 하나」 → 「프로필마다 고정 경로 하나, 각각 조건 1 전부 만족」. 조건 8 Claude 목록에 host가 값을 정하는 `CLAUDE_CONFIG_DIR` 추가(상속 금지, 폴더 내용 제한).
- ADR-0192 D3(설정 묶음): 소유자 기기 키로 서명된 목록의 항목만, host 소유 폴더에서. **host가 넣은 서명 항목에 한해** 네 가지를 푼다. (1) Codex: F5의 `.agents/skills` 거부, (2) Codex: 조건 1의 `CODEX_HOME/AGENTS.md` 거부, (3) Claude: 조건 8에 딸린 프로필 폴더 내용 제한(ADR-0191 D1)에서 묶음 링크(skills·`CLAUDE.md`·플러그인)와 `settings.json`의 묶음 MCP 항목, (4) 양쪽: D6 「원격 세션은 MCP 서버를 읽지 않는다」를 묶음 MCP 항목에 한해. hooks·`permissions`·`allowed-tools`·리터럴 env가 든 항목과 MCP·`agents/`·`commands/`가 딸린 플러그인은 거부한다. Codex `plugins` feature 끄기(조건 2)는 그대로다.

### 8.2 Claude — 고정 모드 밖에서 열린 세션의 시작 직후 교정

**결정(성재, 2026-09-24):** 「시작 직후 교정」. 소유자의 평소 Claude Code 설정은 건드리지 않는다.

- 세션을 연 직후, 첫 프롬프트 전에 현재 모드가 고정 모드(`default`)와 다르면 `session/set_mode`로 고정 모드를 요청한다.
- **확인**은 에이전트 자신의 모드 보고다. `current_mode_update`나 `mode` config option이 고정 모드여야 한다. 응답(`{}`)만으로는 확인이 아니다.
- 확인되지 않으면(오류, 보고 없음, 다른 모드 보고) `permission_mode_refused`로 닫는다.
- 고정 모드가 목록에 없거나 모드를 보고하지 않는 에이전트는 교정하지 않고 거부한다.
- 세션 중 이탈은 종료한다(기존 규칙).
- 실측(claude-agent-acp 0.81.0, 성재 Mac의 `defaultMode: auto`, 프롬프트 없이): 세션은 `auto`로 열렸다. `session/set_mode default` → `mode` config option `default` 보고가 `{}` 응답보다 먼저 왔다. `bypassPermissions`·없는 모드는 오류였다.

### 8.3 Claude — 읽기와 Bash (재검수 N-1)

- **정정.** Claude `default`가 묻는 범위는 「내장 읽기 전용 명령 집합(`cat`·`grep`·`find`·읽기 git 등)을 뺀 모든 명령과 모든 쓰기」다. 파일을 이름으로 부르지 않는 읽기(`grep -r pattern .`)는 Read deny 규칙에도 걸리지 않는다. 실측으로 폴더의 `.env`를 읽었다.
- **그래서 Bash는 Claude Code의 OS sandbox 안에서 돈다.** 플래그 설정 층(`--settings`)으로 켠다.
  - `enabled`
  - `failIfUnavailable: true`: sandbox가 없으면 sandbox 없이 돌지 않고 세션이 멈춘다.
  - `autoAllowBashIfSandboxed: false`: 기본값 true면 sandbox 안 명령이 묻지 않고 돈다.
  - `allowUnsandboxedCommands: false`: `dangerouslyDisableSandbox`가 무시된다.
  - `filesystem.denyRead`: 폴더 안 자격 파일 패턴
  - `credentials.files`: 소유자 홈의 자격 폴더를 deny
- 실측(프롬프트 1회): 같은 `grep -r`는 `.env`에서 `Operation not permitted`였다. 폴더 안 `touch`는 권한 다리에서 거부됐다. `dangerouslyDisableSandbox`로 다시 돌린 grep도 같은 결과였다.
- 허용 폴더가 `/`, 홈, 홈의 조상이면 config를 거부한다.

### 8.4 가림은 보조 방어다 (재검수 N-2)

- D5의 「인식되는 자격 문자열을 가린다」는 **보조 방어**다. 모양을 인식할 뿐이다. 협조하는 모델이 인코딩하거나 쪼개면 막지 못한다.
- 읽기를 막는 것은 울타리·sandbox(§8.3)와 Codex 조건(§8.1)이다.
- 그 안에서 값싼 우회는 막는다.
  - 보이지 않는 문자와 전각 문자를 접은 사본에서 검사한다.
  - PEM 헤더를 느슨하게 맞추고, base64로 감싼 키와 헤더 없는 키 본문도 잡는다.
  - 고유 접두는 어디서 시작해도 잡는다.
  - 계열: Anthropic·OpenAI·Stripe·GitHub·GitLab·npm·Slack·Google API·AWS(id·secret)·JWT·URL 비밀번호
  - 릴레이는 메시지가 끝나기 전에는 완결된 줄만 보낸다. 다른 이벤트가 사이에 껴도 끝 조각을 붙잡아 둔다. 열린 키 블록 보류에는 상한이 있다.

### 8.6 권한 다리 구현 계약 (2026-09-28, #3000)

**근거.** 작업 탭 결재 Q1~Q6(2026-09-27, 성재)과 planner 편성 #3000. D5가 정한 것을 코드 계약으로 옮긴다. D5 본문과 §3 불변식은 바꾸지 않았다.

- **요청 행 = `work_permission_request`(migration 092).**
  - host가 ACP `session/request_permission`을 받으면 `approval.requested` 세션 이벤트를 서명 PATCH로 올린다. 그 이벤트의 `event_id`가 D5의 「host가 발급한 1회 nonce」다.
  - 수집 tx가 같은 자리에서 행을 만든다. 키는 (workspace, session, `request_event_id`)이고 host·channel이 함께 묶인다. ENABLE + FORCE RLS, `ws_isolation` 정책 대상이다.
  - 선택지는 `allow_once`·`reject_once`만 저장한다. host도 이 둘만 올리고, 이름은 고정 문자열이다(에이전트가 쓴 도구 제목·선택지 이름은 싣지 않는다).
  - 상태는 `pending → approved | rejected | expired | cancelled`이고, 모든 전이는 `WHERE status = 'pending'` 조건부 UPDATE다(첫 결정이 이긴다).
  - 마감은 10분이다(D7 「짧은 TTL」). host는 30초 더 기다린다. 제때 온 결정을 host 시계가 버리지 않게 하기 위해서다.
- **결정 라우트 = `POST /v1/workspaces/{ws}/work-sessions/{session}/permission-decisions`.**
  - 사람 bearer만 받는다. 에이전트 bearer는 `required_agent_scope`에 없어서 핸들러에 닿지 않는다. host 서명 allow-list에도 넣지 않았다(D3). 핸들러도 사람이 아닌 principal을 다시 거부한다.
  - 결정자는 세션 소유자이면서 host 소유자다(D3). 채널 멤버십이나 관리자 역할로 대신할 수 없다. 그래서 에이전트는 자기 권한 요청을 승인할 수 없다.
  - 본문은 `requestEventId`·`optionId`·`kind`다. `kind`는 `allow_once`·`reject_once`만 받는다. 저장된 선택지의 종류와 같아야 한다. 이름표를 바꾼 `allow_always`도 거부한다.
  - 같은 결정을 다시 보내면 200으로 같은 행을 돌려준다. 다른 결정은 409 `permission_already_decided`다.
  - 마감이 지났거나, 턴·세션이 끝났거나, host가 폐기됐거나, host가 스스로 거둔 요청은 409 `permission_request_closed`다. 이때 행도 `expired`·`cancelled`로 닫는다.
  - 한 tx에서 네 가지를 한다: 행 판정, host 앞 `permission` 컨트롤(서버만 만든다, D3), `request_event_id`를 가리키는 서버의 `approval.decided` 세션 이벤트(모든 소유자 기기의 카드를 닫는다), 감사 행 `work.permission.decided`.
- **`permission` 컨트롤.** payload는 정확히 `request_event_id`·`option_id`·`kind`다(092 `work_control_payload_ck`). 요청 하나에 컨트롤 하나다(unique index). `POST …/work-controls`는 이 종류를 받지 않는다.
- **host 쪽.**
  - 컨트롤은 소유자 요청자만 받는다. 그리고 그 세션이 기다리는 nonce와, 에이전트가 제시한 그 종류의 선택지에만 답한다. 모르는 nonce나 이미 답한 요청이면 `permission_request_unknown`으로 버린다. 선택지·종류가 맞지 않으면 `permission_option_refused`다.
  - 대기 시간이 끝나면 에이전트 자신의 `reject_once`로 답한다. 동시에 `request_event_id`를 단 `approval.decided`(rejected)로 서버의 행을 거둔다. host가 올린 `approval.decided`는 행을 `cancelled`로 닫을 뿐이고 승인할 수 없다.
  - 세션이 끝나면 대기 중인 요청에 `cancelled`로 답한다. 서버는 세션 종료·idle 전이·host 폐기 때 대기 행을 `cancelled`로 닫는다.
  - 올릴 수 없는 요청은 전처럼 즉시 거부한다. 한 번짜리 선택지가 없거나 서버가 받지 않은 경우다.
  - 같은 `optionId`가 두 번 나오는 요청은 올리지 않는다(서버도 결정 가능한 행을 만들지 않는다). id의 뜻은 에이전트가 정하므로, 한 id가 `allow_always`와 `allow_once`로 함께 오면 「이번 한 번」이 항상 허용을 고를 수 있다(보안 검수 M-1).
  - host가 올리는 `approval.decided`가 `request_event_id`를 달면 `status`는 `rejected`여야 한다(철회). 요청에 묶인 승인 이벤트는 서버의 결정 라우트만 쓴다(보안 검수 M-2).
- **「거부 + 지시」는 R2로 미룬다.** 지시문을 다음 입력으로 보내는 것은 소유자 `input`이다. D3는 이를 R2의 기기 키 서명에서만 연다. 그래서 R1 동안 결정 라우트는 비어 있지 않은 `instruction`을 400 `permission_instruction_unsupported`로 거부한다.
  - R2-E8(#3028)에서 해제 예정이다. 거부는 서명 없이, 지시문은 서명된 `input`으로 받는다([ADR-0146 개정 절](0146-agent-action-provenance-signing.md) D-8).
- **남은 것(이번 계약 밖).**
  - ~~미리보기의 소유자 전용 방송.~~ **#3118로 해결(ADR-0146 증보 2026-09-29).** host가 `approval.requested`에 정화한 미리보기와 그 해시를 싣는다. 서버는 미리보기를 요청 행에 두고 소유자 조회(`GET …/permission-requests/{requestEventId}`)로만 준다. 스레드와 방송에는 해시만 남는다. 허락은 그 해시에 서명한다(`momo.human.control.v3`). 소유자 기기로의 실시간 방송(소유자 전용 채널)은 여전히 없다. 앱은 해시를 보고 조회한다.
  - ~~푸시 라우팅(D8).~~ **#5340으로 해결(§8.11).**
  - 마감 지난 대기 행의 주기 청소. 라우트가 결정 시점에 닫으므로 판정은 옳다.
  - host가 `permission` 컨트롤을 거부했을 때(nonce 불명 등) 요청 행에 되쓰기. 지금은 컨트롤이 `failed`로 남고 행은 결정된 상태다. 에이전트는 허락받지 못하므로 닫힌 쪽 실패다(검수 L-1).
  - 서버가 `approval.requested`의 선택지 이름·id 문자 집합을 정규화하는 것, 세션당 요청 수 상한(검수 L-2·L-3).
- 계약 골든: `docs/api/work-permission-decision.golden.json`. 웹 `decide` 포트(`agentPane.ts` `PermissionDecision`)가 붙을 모양이다.

### 8.7 NSE 토큰 축소 구현 계약 (2026-09-29, #3121)

R1 진입 조건 「알림 확장(NSE) 토큰은 알림 읽기 전용으로 좁힌다」의 구현이다. R2-E10 검수 M2가 남긴 두 공백을 닫는다. 알림 확장이 읽는 공유 키체인 그룹(`app.momo.ios.shared`)에 (1) 전 범위 access 토큰(푸시 본문 복호용 사본), (2) refresh 토큰이 있었다. D3 「NSE 토큰 축소」 본문은 바꾸지 않았다.

- **토큰의 모양 = `typ = "push_fetch"` JWT.**
  - `verify_app_access`가 typ 불일치로 거부하므로 `refresh`·`logout`·모든 일반 라우트에서 자격이 아니다. 예외는 미들웨어의 한 자리뿐이다.
  - 좁힘은 `scopes` 클레임(`push:fetch`, 문서용)이 아니다. 사람 JWT 경로는 라우트별로 scopes를 보지 않는다. 좁힘은 typ과 아래 경로 목록이다.
  - refresh 반쪽이 없다. 스스로 후속 토큰을 만들 수도 없다.
- **허용 경로 = 정확히 둘.** 알림 확장이 실제로 보내는 요청이다.
  - `GET /v1/workspaces/{ws}/channels/{ch}/messages`
  - `GET /v1/workspaces/{ws}/roster`
  - `ws`는 토큰 자신의 워크스페이스, `ch`는 UUID다. 다른 메서드·꼬리 슬래시·추가 세그먼트·다른 테넌트는 403이다. 판정은 DB 조회 전이다(에이전트 bearer와 같은 순서).
- **발급 = `POST /v1/auth/push-fetch-token`.** 사람 access bearer만 낸다. 앱이 자기 세션으로 받는다.
  - 행은 호출자 세션 계열의 `token(kind='session', label='push_fetch')`이다. 호출자 access 행을 `FOR SHARE`로 잠근다(푸시 등록과 같은 단일 행 잠금). 이미 끝난 세션이면 401이다. 계열이 없는 옛 세션은 409이고 다음 회전 뒤 다시 묻는다.
  - 잠금 순서 코드(token_store·session_end)는 건드리지 않았다. 기존 함수를 그대로 부른다.
- **수명 = 6시간, 그리고 세션이 회전할 수 있는 동안만.**
  - 알림 확장은 앱이 꺼진 동안 도는 유일한 읽는 쪽이라, 15분(access 수명)이면 주머니 속 한 시간 뒤의 알림이 자리표시로 떨어진다. 6시간은 사본이 서버 확인 없이 쓰일 수 있는 상한이다. 사본으로 할 수 있는 일은 읽기 둘이다.
  - 미들웨어는 토큰 행이 살아 있고, 그 계열에 살아 있는 refresh 행이 있을 때만 받는다(`push_fetch_session_live`, 읽기 전용, 잠금 없음). 로그아웃(refresh 반쪽 포함)·재사용 소탕·비밀번호 변경·정지·제거가 이미 그 refresh 행을 폐기하므로, 이 토큰은 세션이 끝나는 모든 경로에서 함께 죽는다. 나중에 세션을 끝내는 길이 생겨도 이 토큰을 잊을 수 없다. 소탕 목록에 넣는 방식은 로그아웃이 계열 소탕을 하지 않아 실제로 살아남았다(시험에서 확인).
  - 앱은 시작할 때, 그리고 남은 수명이 절반 아래일 때 다시 낸다. access 회전(약 15분)마다 다시 내지 않는다.
  - 한 계열이 동시에 살려 둘 수 있는 토큰은 4개다(초과는 429). 유출된 access 토큰이 6시간짜리 행을 쌓아 계열 잠금 행 수를 늘리지 못하게 한다. 세지만 다른 행을 쓰지 않으므로 잠금 순서에 간선이 생기지 않는다(#3107).
- **키체인 그룹 이동.**
  - access 토큰은 메모리에만 있다. 공유 그룹에는 `push_fetch` 토큰만 둔다. 앱은 access 토큰을 공유 그룹에 쓰지 않는다. 발급이 실패하면 아무것도 쓰지 않는다(access 토큰으로 대신하지 않는다).
  - refresh 토큰은 앱 전용 그룹(`app.momo.ios.devicekey`)에 쓴다. 그룹이 이름 없이 쓰이면 첫 그룹(공유)에 들어가므로, 모든 호출에 그룹을 명시한다. 엔타이틀먼트 순서(공유 첫째)는 그대로다.
  - **마이그레이션(기존 설치, 첫 실행):** 공유 그룹에서 읽으면 세션은 즉시 그 값으로 이어진다. 앱 전용 그룹에 쓰고, 되읽어 같음을 확인한 뒤에야 공유 사본을 지운다(그룹을 명시한 삭제). 어느 단계가 실패해도 로그아웃되지 않고 공유 사본이 남아 다음 실행에서 다시 시도한다. 둘 다 있으면 앱 전용이 이기고 공유 잔여를 지운다. 로그아웃은 모든 그룹에서 지운다.
- **남는 한계.**
  - **수용(독립 검수 Medium 1):** 유출된 access 토큰(15분) 하나로도 발급 라우트를 불러 6시간 읽기 토큰을 받을 수 있다. 같은 access 토큰은 15분 동안 이미 전 범위였고, 얻는 것은 두 읽기뿐이며 세션이 회전할 수 없게 되면 죽는다. 상한 4개로 누적을 막았다. 더 줄이려면 발급에 refresh 증명을 요구해야 하고, 그러면 앱이 꺼진 사이 회전을 못 하는 경로와 충돌한다.
  - 로그아웃이 refresh 반쪽 없이 오면(access만) 세션이 끝나지 않으므로 이 토큰도 산다. 파생 수명 규칙의 의도된 결과이고 시험으로 못박았다.
  - 공유 그룹 사본으로 읽을 수 있는 것은 6시간 동안 사용자가 읽을 수 있는 채널 메시지와 명단이다. 시크릿·쓰기·세션 연장은 없다. 더 줄이려면 확장이 메시지 하나만 받는 전용 라우트가 필요하다(R2 이후 검토).
  - 업그레이드 직후에는 옛 access 사본이 공유 그룹에 남아 있다가, 앱이 처음 실행돼 `push_fetch` 토큰을 쓰는 순간 덮어써진다(같은 항목). 발급이 실패하면 그 access 사본은 15분 만료까지 남는다.
  - 실기기 푸시·키체인 이동은 `runtime-unverified`다. 시뮬레이터·Jest가 못 보는 `errSecMissingEntitlement`, 잠금 화면 읽기가 남는다.
- 시험: 서버 `push_fetch_token_conformance_pg`(허용 둘 200, 그 외 403, 다른 typ·미기록·외부 서명 401, 로그아웃 뒤 401, 회전 뒤 생존, 계열 행 모양), 단위 `push_fetch_token`. 폰 `refreshTokenGroups`(그룹 명시 쓰기, 마이그레이션 네 갈래), `pushFetchKeeper`, `keychainGroups`(엔타이틀먼트·정적 가드).

### 8.8 호스트 목록 가시성 (2026-10-07, #3583) — Status: Accepted

**결정(성재, 2026-10-07):** 「필드만 줄이기 (Recommended)」. 남의 개인 맥은 온라인 여부·주인·id만 보이고, 기기 이름은 가리고 공개키·기능 목록은 뺀다. 관전·관제 화면은 그대로 동작한다.

**배경.** `GET /v1/workspaces/{ws}/work-hosts`는 활성 멤버 누구에게나 모든 호스트의 전체 행을 돌려줬다. 남의 개인 맥(`scope=member`)의 기기 이름·공개키·기능 목록까지다(#3578 S0 감사, #3583). D3 「host 소유자 본인만」은 결정·조작의 불변식이고 목록 가시성은 정하지 않았다. 이 절이 그 빈칸을 닫는다.

- **규칙.** 호출자가 소유자가 아닌 `scope=member` 호스트 행은 `id`·`workspaceId`·`scope`·`type`·`ownerMemberId`·`online`·`lastSeenAtMs`·`revokedAtMs`·`createdAtMs`만 의미 있게 싣는다.
  - `displayName`은 소유자 표시 이름 기반의 일반 이름으로 바꾼다. `app`은 「○○의 맥」, 그 밖의 유형은 「○○의 호스트」다. 소유자 이름이 비었거나 소유자가 활성 멤버가 아니면(탈퇴·정지) 「팀원의 맥」·「팀원의 호스트」다. 소유자가 붙인 기기 이름은 나가지 않는다.
  - `publicKey`·`capabilities`는 응답에서 뺀다(키 자체가 없다).
- **그대로인 것.** 소유자 본인의 행, `scope=workspace` 호스트의 행은 지금과 같다. 등록 응답도 같다. **해지(`DELETE`) 응답은 목록과 같은 함수를 지나므로** 관리자가 남의 개인 맥을 해지해도 가린 행을 받는다. 관리자도 남의 개인 맥은 같은 일반 행을 받는다. 운영자 해지는 id로 계속 한다(`DELETE`/revoke의 소유자·관리자 판정은 바꾸지 않았다).
- **관전·관제를 유지하는 이유.** 채널 멤버는 남의 개인 호스트 세션을 보고 관전할 수 있다(`isWorkHostUsableBy` 주석, #2893·#2854 planner 결정). `hasOnlineWorkHost`는 「누구의 호스트든 온라인이면」으로 서고, `showsOneWayNote`는 목록에서 호스트를 찾아 소유자가 보는 사람이 아닐 때 고지를 세운다. 둘 다 `id`·`online`·`ownerMemberId`만 읽으므로 이 규칙에서 판정이 바뀌지 않는다. 행을 통째로 빼면 본인·팀 호스트가 꺼진 동안 관전 표면이 사라지고 고지가 빠진다.
- **클라이언트.** `WorkHost.publicKey`·`capabilities`는 선택 필드가 된다. 두 필드를 읽는 코드는 없다(`publicKey`는 애초에 그리지 않는다). 남의 호스트 이름은 서버가 만든 일반 이름을 그대로 보인다.
- **시험.** 서버 `remote_host_r0_conformance_pg::r0_3583_*` 셋(목록·해지 응답 가림·이름 폴백, 첫 시험은 일반 멤버·관리자는 기기 이름·공개키·기능 목록 없음, 소유자와 workspace 호스트는 전체 행). 수정 전 코드에서는 기기 이름이 그대로 나가 실패한다.
- **폴더(#3590).** host가 발급한 허용 폴더 id·표시 이름(D6)은 소유자 본인의 해지되지 않은 호스트 행에만 실린다. 이 절의 가림 함수가 같은 경로에서 남의 개인 맥에는 지우고, 관리자도 받지 못한다. 경로는 어디에도 없다(ADR-0198 증보 1 「N5 확정」).
- **남는 한계.** 남의 호스트의 존재·온라인·주인은 계속 보인다(관전 판정 때문이다). `lastSeenAtMs`로 활동 시각이 드러난다.

### 8.9 앱(커넥터) MCP — 서명 묶음에 태운다 (2026-10-16)

- Status: **결재 범위 안의 부분 Accepted.** 성재 결재 「각자」(요청자 본인의 에이전트가 앱을 실행)는 내 맥 세션이 앱 도구를 쓸 수 있어야 성립한다 — 그 **필요**와 아래 「(a) 서명 묶음」 선택은 planner가 결재 범위 안에서 정했다(ADR-0203 「위임 결재」 절과 같은 방식: 추천안을 채택하고 성재에게 그대로 보고, 이의 시 증보로 바꾼다). **읽기 자동 허락(아래 R)은 Proposed**다 — D5 「모든 도구 요청은 소유자 승인」의 완화라서 별도 확인을 받는다.
- 근거: ADR-0113 증보 2 E1(실행 장소별 강제 수준)·E4(쓰기 등급)·E5(`tool_grants`), ADR-0192 D3(설정 묶음)·§8.5.

**지금 상태 [V, track/engine `cfe8ec888`].**
- 원격 세션은 MCP를 하나도 싣지 않는다: ACP `session/new` 파라미터 `"mcpServers": []`(`momo-workd/src/policy.rs:866`, 시험 :1424), 실행 인자에 `mcp`가 들어가면 거부(`is_forbidden_launch_argument`, :884 — 바늘 목록), Codex `plugins`·`apps`·`remote_plugin` feature 끔(:590-606).
- 문서상 유일한 예외는 ADR-0192 D3 설정 묶음이고, 구현 #2787은 OPEN, 신뢰 근거인 R2 기기 키 서명(ADR-0146 개정 D-5·D-8 `kind=bundle_manifest`)이 먼저다.
- 권한 다리는 동작한다(§8.6, #3000 closed). `allow_once`·`reject_once`만 받는다.

**선택: (a) 앱 원격 MCP 항목을 ADR-0192 D3 서명 묶음에 태운다.**
- 소유자가 **데스크탑**에서 「이 맥에서 ○○ 앱 쓰기」를 켜면, 데스크탑이 묶음 목록에 **앱 항목**을 더하고 소유자 기기 키로 서명한다. 앱 항목 = `{kind: "mcp", pluginId, url, tools: [{name, risk}], manifestDigest}`. `url`과 `tools`는 레지스트리 매니페스트(서버가 보낸 값)를 데스크탑이 보여 주고 소유자가 확인한 것이며, `manifestDigest`로 고정한다.
- host는 spawn마다 (1) 서명 검증, (2) 앱 항목 값이 서명 목록과 같음, (3) 도구 목록 = 서명 항목의 `tools` ∩ 이번 spawn 지시의 `tool_grants`(ADR-0113 증보 2 E5)를 확인한 뒤에만 설정에 적는다. 하나라도 어긋나면 그 앱 항목을 싣지 않는다(spawn 전체를 거부하지는 않는다 — 다른 묶음 항목과 독립. 단 목록 밖 파일·해시 불일치 같은 D3 거부 사유는 D3대로 spawn 거부).
- **서버는 목록을 바꿀 수 없다**(D3 신뢰 모델). 서버가 할 수 있는 것은 `tool_grants`로 **줄이는 것**뿐이다. 서버 침해 시 최악은 앱 도구가 0이 되는 것이다.
- 기각한 (b) 「서버가 job마다 `tool_grants`로 매니페스트 URL을 주입」: 서버가 침해되면 임의 MCP 서버를 소유자 맥에 붙일 수 있다. D3의 「서버는 목록과 내용을 함께 바꿀 수 없다」를 깨므로, 하려면 별도 red proof와 결재가 필요하다. (a)는 #2787·R2가 먼저라 늦지만 새 신뢰 경로를 만들지 않는다.

**주입 지점.**
- Claude: **ACP `session/new`의 `mcpServers`만** 쓴다. host 소유 `settings.json` `mcpServers`는 격리를 끈 대조에서도 읽히지 않아 후보가 아니다(`settings.json`에는 그 키가 없다). **`--mcp-config` 인자는 쓰지 않는다** — 인자 금지 바늘(`mcp`)을 풀지 않는다. [V: M-S0 실측 2026-10-18, `docs/planning/research/2026-10-18-mcp-oauth-injection-spike-m-s0.md` §1]
- Codex: `config.toml` `mcp_servers` 항목만(D3 그대로). `plugins`·`apps`·`remote_plugin` feature 끄기(§8.1 조건 2)는 그대로다 — 앱 연결은 Codex 자체 앱 마켓이 아니라 이 항목으로만 한다.
- 원격 HTTP 항목만 받는다(`transport = streamable_http`, 매니페스트 검증기와 같다). 앱 항목으로 stdio 서버를 띄우지 않는다 — D3 잔여 위험(stdio 기동은 권한 다리 밖)을 앱 경로에서 늘리지 않는다.
- 항목의 `env`·`headers`에 리터럴 값이 있으면 거부(D3 그대로). OAuth는 하네스가 그 host 안에서 한다(ADR-0125 D9 연결 카드). 토큰은 하네스 기본값이면 **프로필 폴더 밖 macOS 키체인**에 남는다 [V: M-S0, §2]. Claude는 서비스 이름이 `CLAUDE_CONFIG_DIR` 해시로 갈려 프로필마다 항목이 따로고(ADR-0191 D1 :74와 같은 모양), 키체인이 없는 환경에서는 저장되지 않는다(평문 폴백 없음). Codex는 키체인 항목이 `CODEX_HOME`으로 갈리지 않으며 `config.toml` `mcp_oauth_credentials_store = "file"`로 `$CODEX_HOME/.credentials.json`에 둘 수 있다. **조건에 따라 이 절을 다시 연다**: 프로필 폴더 안 보관을 요구하면 Codex는 `file`로, Claude는 대안이 없어 ADR-0191 :74의 키체인 수용을 확인해야 한다(소유자 판단)..
- DCR 없는 서버(Google·GitHub·Slack)의 미리 등록한 client 값은 묶음에 넣지 않는다(시크릿 금지). 하네스가 client id 설정을 받는 방법은 있다 [V: M-S0, §3]: Codex는 `config.toml` `[mcp_servers.<이름>.oauth] client_id`, Claude는 항목의 `oauth: {clientId, callbackPort}`(ACP 어댑터는 `session/new` `mcpServers`의 `oauth`를 버리므로 `_meta.claudeCode.options.mcpServers`로 실어야 하고, 어댑터 경유 시작은 runtime-unverified). 받지 못하는 경로(Claude의 어댑터 경유 OAuth가 실패하면)는 — 받지 못하면 그 앱은 이 경로에서 v1 「미지원」으로 표시하고, Google은 Hermes 시험과 하네스 자체 커넥터(ADR-0113 증보 2 E6) 실측을 먼저 한다. Google 세 앱은 ADR-0113 증보 2 G-S0(dawn.kim의 Developer Preview 가입·OAuth client 준비) 전까지 어느 경로에서도 열지 않는다.

**도구 호출과 등급(ADR-0113 증보 2 E4).**
- 모든 앱 도구 호출은 권한 다리(D5·§8.6)로 온다. 결정자는 host 소유자 본인뿐이다(D3).
- B 등급(남에게 보이는 쓰기): 호출마다 `allow_once`. 「이 세션 동안 허락」(`scope=session`, ADR-0146 증보 2026-09-29)을 **거부**한다 — host 범위 규칙이 B 등급 도구에는 세션 허락을 적용하지 않는다.
- A 등급(나만 영향, 되돌릴 수 있음): `allow_once`, 그리고 「이 세션 동안 허락」 허용.
- `allow_always`는 지금처럼 거부한다(§8.6).
- C 등급은 매니페스트에 없으므로 묶음 항목에도 들어올 수 없다. 서명 항목에 C 등급 이름(ADR-0113 증보 2 E4 표)이 있으면 데스크탑이 만들지 않고 host가 거부한다.

**R. 읽기 도구의 host 자동 허락 (Proposed).**
- 문제: D3가 `permissions.allow mcp__…`를 거부하므로 지금 계약대로면 **읽기 도구도 매번 카드**가 뜬다. 업계 기본(읽기 자동)과 어긋나고, 폰에서 검색 한 번에 카드 여러 장이 생긴다.
- 제안: host가 권한 요청을 받았을 때, 그 도구가 (1) 서명된 앱 항목에 `risk: read`로 있고 (2) 이번 spawn의 `tool_grants` 안이면, host가 스스로 `allow_once`로 답하고 `approval.auto` 세션 이벤트(도구 이름·앱 id, 인자 없음)를 올린다. 설정 파일에 allow 규칙을 쓰지 않는다(D3 거부 조건을 건드리지 않는다).
- 등급의 출처는 서명 목록이다. 서버가 등급을 낮춰 자동 허락을 늘릴 수 없다. 벤더가 쓰기 도구에 `readOnlyHint`를 잘못 다는 문제와 무관하다(oort 매니페스트 등급을 쓴다).
- 이 완화는 성재 확인 뒤 별도 PR로 연다. 그 전에는 읽기도 카드다.

**선행 조건.** #2787(설정 묶음)·R2 기기 키 서명·#3570 T5(멘션 → 내 맥 spawn)·#3660(폰 `@kwak-claude` 거절)이 먼저다. 그래서 이 경로는 세 실행 장소 중 가장 늦다. 그동안 내 맥 세션은 앱 도구 0개이고, 화면은 「내 맥에서 앱 쓰기는 준비 중이에요」라고 말한다.

**구현 슬라이스.**
- **M-S0 (engine, 스파이크, #3941)**: claude-agent-acp·codex-acp에서 원격 MCP 항목 주입 위치, OAuth 토큰 저장 위치, client id 설정 방법, 하네스 자체 커넥터(claude.ai 계정 커넥터)가 workd 하위 프로세스에 실리는지 실측. 기록만, 코드 변경 없음.
- **M-S1 (engine, #3957)**: host 앱 항목 검증·교집합·주입, 등급별 세션 허락 판정. #2787 위에.
- **M-S2 (uxui, #3958)**: 데스크탑 「이 맥에서 ○○ 앱 쓰기」(묶음 항목 추가·서명), 권한 카드의 앱 이름·등급 표시. 캡처·design-review.
- **M-S3 (engine, R 승인 뒤, #3959)**: 읽기 자동 허락.

**red proof (해당 분기를 지우면 실패해야 한다).**
1. 서명 없는·서명 불일치 앱 항목 → 설정에 0개.
2. 서버가 보낸 `tool_grants`에 서명 목록 밖 도구·URL이 있어도 설정에 0개(서버는 늘릴 수 없다).
3. 서명 항목에 있지만 `tool_grants`에 없는 도구 → 설정에 없음(서버는 줄일 수 있다).
4. `tool_grants` 없는 spawn → 앱 도구 0개.
5. 실행 인자에 `--mcp-config`·`mcp` 문자열 → 지금처럼 거부(바늘 유지).
6. stdio 앱 항목·리터럴 `headers`·`env` 앱 항목 → 거부.
7. B 등급 도구의 `scope=session` 허락 → host가 적용하지 않고 다음 호출에 다시 카드. A 등급은 적용.
8. C 등급 이름이 든 서명 항목 → 거부.
9. (R 연 뒤) `risk: read`이고 grant 안인 도구만 자동 허락, 쓰기 도구·grant 밖 읽기 도구는 카드. 자동 허락마다 `approval.auto` 이벤트 1개.

### 8.10 R1.4 — Codex 유효 설정을 세션마다 되읽는다, RR-6 보강 (2026-11-05, #2647)

- Status: **Accepted (2026-11-05, planner 위임 결재 — §8.1 결재 범위 안의 보강, 독립 보안 검수 PASS: Blocker 0·High 0·Medium 0·Low 0).** 성재 2026-09-24 「샌드박스 자동 실행 수용」(§8.1)의 조건 2·8을 런타임에서 지키는 장치이고 새 능력이나 완화가 아니다. Accepted 표시는 planner가 한다(ADR-0203 「위임 결재」 절, §8.9와 같은 방식). #2644(R1.3) 독립 보안 검수는 PASS(Blocker 0·High 0)였고, 남은 Low 1(L1)·Info 2(I1·I3)를 이 절이 닫는다. D5·D6 본문과 §3 불변식은 바꾸지 않았다. 새 ADR 번호는 쓰지 않는다.

**L1 — 조건 2·8의 키를 codex가 지금도 알아듣는지 되읽는다.**
- 문제: 조건 2의 features 15개 `false`와 `shell_snapshot = false`는 host `config.toml`(과 `CODEX_CONFIG`)에 적힌 **키**일 뿐이다. codex가 그 키를 무시하거나 이름을 바꾸면 기능은 기본값으로 돌아간다. `shell_snapshot`이 켜지면 소유자 `.zshrc`의 export가 명령에 다시 걸려 조건 8이 무너진다(fail-open). 실제 codex로 재는 시험(`codex_isolation_real.rs`)은 `#[ignore]`라 CI에 없고, 완화는 codex-acp 1.13.0의 `^0.155.1`(patch만)뿐이었다.
- 확인: host는 **Codex 세션을 시작하기 전마다** 허용목록 항목의 어댑터 실행 파일에 `cli features list`를 준다.
  - codex-acp 1.13.0의 `cli` 하위 명령은 어댑터가 `app-server`로 띄우는 바로 그 codex를 돌린다. host가 `CODEX_PATH`를 넘기지 않으므로 어댑터에 번들된 `@openai/codex`다.
  - 환경은 세션과 같다(`launch_spec`의 허용목록 + `CODEX_HOME`·`HOME`·`TMPDIR`). 그래서 codex는 host의 `config.toml`을 읽는다. 소유자의 `args`는 주지 않고, 작업 폴더가 아니라 host 임시 폴더에서 돌린다(저장소가 결과를 바꿀 수 없다). stdin은 닫고 stderr는 버린다.
  - 출력 표(`이름  단계  상태`)에서 조건 2의 15개가 **모두 있고 모두 `false`**여야 한다. 하나라도 `true`이거나 표에 없으면(이름이 바뀌었거나 사라짐), 표를 읽을 수 없거나, 어댑터가 시작되지 않거나 실패 상태로 끝나거나, `acp_start_timeout_ms` 안에 끝나지 않거나, 출력이 256 KiB를 넘으면 세션을 거부한다. 기본값은 거부다.
  - 거부 라벨은 `codex_config_unverified`다(방에 `work.control.acked`로 보인다). 어떤 feature가 어떻게 읽혔는지는 host 로그에만 남는다.
  - `run`을 시작할 때 Codex 항목마다 같은 확인을 한 번 하고 결과를 로그에 남긴다(첫 원격 세션 전에 소유자가 알 수 있게). 세션을 막는 것은 세션 직전의 확인이다. 그래서 `run` 도중 어댑터를 바꿔도 다음 세션에서 잡히고, 계정 프로필(ADR-0191 D1)의 Codex는 그 프로필 폴더의 `CODEX_HOME`으로 확인한다.
- 실측(2026-11-05, codex-acp 1.13.0이 번들한 codex 0.155.1, 모델 호출 없음, 임시 `CODEX_HOME`): host의 `config.toml` 그대로이면 15개 모두 `false`다. `shell_snapshot` 키를 지우면 그 줄이 `true`로 읽힌다(대조). 확인 한 번은 0.1~0.2초다.
- `features list`에는 `--json`이 없다(0.155.1은 `unexpected argument '--json'`, 0.165.0 도움말에도 없다). 그래서 표를 읽는다. 단계 칸이 두 단어일 수 있어(`under development`) 이름은 첫 토큰, 상태는 마지막 토큰으로 읽는다.
- codex 버전은 고정하지 않는다. 지키려는 것은 「그 키를 지금 codex가 알아듣는가」이고, 버전 고정은 patch마다 host를 새로 내야 하면서 그 성질을 재지 못한다.

**L1의 한계(이름을 붙여 둔다).**
- `cli`는 `CODEX_CONFIG`(thread별 override)를 적용하지 않는다. 읽는 층은 `config.toml`이다. 두 층에 같은 키가 있어 이름이 바뀌면 함께 어긋나 이 확인이 잡지만, 한 층만 어긋나는 변화는 못 잡는다.
- 15개 밖의 feature가 새로 생겨 기본값이 켜지는 변화는 못 잡는다. 어댑터를 올릴 때 `codex features list` 전체를 훑는 일은 사람이 한다.
- `[shell_environment_policy]`(`inherit = "core"`·`set.*`)는 feature가 아니라 표에 없다. 이 키가 무시되는 변화는 이 확인이 못 본다. 그 위험의 완화는 `^0.155.1`과 `codex_isolation_real.rs`의 수동 실측(`MOMO_WORKD_CODEX_BIN`)이다.
- `cli` 하위 명령이 없는 다른 어댑터 구현은 Codex 세션이 거부된다(안전한 쪽).

**I1 — RR-6에 시스템 시작 파일.** 위 RR-6 「수리 뒤 남는 범위」에 `/etc/zsh*` 한 줄을 더했다. zsh는 `ZDOTDIR`과 상관없이 시스템 시작 파일을 읽고, 이 Mac(2026-11-05)에는 `/etc/zprofile`(`LANG` 기본값, `path_helper`로 `PATH` 추가)과 `/etc/zshrc`(대화형 전용, root 소유 0444)가 있고 `/etc/zshenv`·`/etc/zlogin`은 없다. 이 Mac 밖의 내용은 읽지 않았다.

**I3 — `LC_` 경계 시험.** 환경 허용목록의 접두 `LC_`를 `is_passed_env` 단위 단정으로 고정했다(`LESS`·`LD_PRELOAD`·`LANGUAGE`는 거부, `LC_ALL` 등은 통과). 접두를 `L`로 줄이면 lib 시험이 RED다. 전에는 inv_20이 곁의 `L*` 변수로만 간접 고정했다.

**red proof (해당 분기를 지우면 실패해야 한다).**
1. 비교(`policy::check_codex_features`)를 지우거나 기대 상태를 바꾸면 lib 시험과 `inv_6b`가 실패한다.
2. 세션 직전의 확인 호출(`SessionManager::spawn`)을 지우면 `inv_6b`가 실패한다.
3. 확인이 host의 환경을 걸러 주지 않으면 `codex_check` 시험이 실패한다.
4. `LC_`를 `L`로 줄이면 I3 단정이 실패한다.

### 8.11 권한 요청 푸시 라우팅 (2026-11-05, #5340)

**근거.** #5327 통합 재검수 F-4(권한 요청 전용 푸시 분기 없음)와 §8.6 「남은 것: 푸시 라우팅(D8)」. D5·D8이 정한 「권한 요청은 항상 푸시」를 판정 한 곳(ADR-0206 D16)에 옮긴다. 새 결정이 아니라 구현 계약이다. D5·D8 본문과 §3 불변식은 바꾸지 않았다.

- **수리 전의 사실(실 PG 시험).** 호스트가 올린 `approval.requested`는 세션 스레드의 System 메시지(`props.kind=work_session_event`)가 되는데 판정에 이 메시지를 위한 분기가 없었다. 그래서 방 모양에 따라 달랐다. 채널에서는 작성자(= 소유자)가 수신자에서 빠져 아무도 못 받았고, DM에서는 `dm` 분기가 소유자와 비소유자 모두에게 일반 DM 푸시(`momo.message`, 답장 버튼)를 보냈다. `approval` 스위치를 꺼도 `dm`으로 되살아났다.
- **받는 사람은 세션 소유자 한 명이다**(D3: 세션 소유자 = host 소유자, 결정 라우트와 같은 두 조건). 메시지 모양이 정하는 분기라서 조건이 하나라도 안 맞으면 이유가 없고, `dm`으로 떨어지지 않는다. 같은 방의 다른 사람은 아무것도 받지 않는다. 소유자가 그 이벤트의 작성자여도 받도록 작성자 제외 예외를 이 이벤트 하나로만 넓혔다.
- **조건.** System 메시지, 작성자가 세션 소유자 또는 그 세션의 persona, 세션 `running`, host가 소유자 것이고 폐기되지 않음, `allow_once`/`reject_once` 선택지가 있음(브리지가 기록하는 것과 같다), 요청 나이가 마감(`PERMISSION_REQUEST_TTL_SECONDS` = 600초) 이내.
- **와이어는 기존 어휘다.** reason `approval_request`, category `momo.approval.open`(「열어서 결정」 한 개, 잠금 화면 승인·거절 없음 — D5 「잠금 해제 뒤 앱의 승인 카드를 연다」), `approval_id` = 요청의 `event_id`(D5의 nonce이고 결정 라우트·소유자 미리보기의 키), `thread_id` = 세션 루트, `message_id` = 그 이벤트. id만 싣는다. 명령·도구 제목·선택지 이름·미리보기는 푸시에 없다(D5 미리보기는 소유자 조회). 새 reason·category가 없어 relay·앱·NSE 변경 없이 notifier만 배포하면 된다. 구 앱·구 relay도 그대로 알아듣는다.
- **사용자 설정은 ADR-0206 D5 그대로다.** `approval` 폰 스위치 끔·DND·채널 음소거가 억제하고, 지연(D4)·읽는 중 창은 없다(승인 요청은 지연하지 않는다).
- **대기 상태는 `work_permission_request`에서 읽지 않는다.** 운영 notifier 역할은 표 단위 GRANT라 그 표를 읽지 못하고, 읽으면 모든 메시지의 판정이 실패한다. 세션 `running`·host 상태·마감 창으로 좁힌다. 이미 결정된 요청이 늦게 판정되면 푸시될 수 있고(마감이 상한), 무엇이 아직 열려 있는지의 근거는 앱의 카드(요청 행)다. 엄밀하게 하려면 역할 GRANT와 역할 권한 시험 갱신이 따로 필요하다.
- **남은 것(이 증보 밖).** 폰이 이 푸시의 탭을 세션 화면으로 보내는지(지금은 `work_session_idle`만 세션으로 가고, 이 푸시는 세션 스레드에 착지한다). persona가 쓰는 DM에서 모든 ACP 이벤트가 `dm` 푸시가 되는 기존 소음.
- **증거.** `server-rust/bins/momo-notifier/tests/work_permission_push_conformance_pg.rs`(수리 전 RED 5/6 → GREEN 6/6, 사보타주 4곳)와 `work_sessions.rs`의 생산자 모양 단위 시험. 실기기 도착(NSE·잠금 화면·탭)은 M7-I I-8 owner 실측이 증거다(`runtime-unverified`).

### 8.12 이어받기의 첫 지시 (2026-11-05, #5338)

**근거.** #5327 통합 재검수 F-10(Medium). D3 「소유자 지시 판별」은 다른 멤버의 글을 세션에 넣지 않는다고 했지만 이어받기는 그 판별을 거치지 않았고, 서명 플래그가 꺼진 지금(R1)은 소유자가 확인하는 단계도 없었다. 새 결정이 아니라 D3의 적용이다. D3 본문과 §3 불변식은 바꾸지 않았다.

- **막는 자리는 host다.** 라벨을 누가 썼는지는 서버만 안다. 하지만 서버는 지시를 바꿔 실을 자리가 없다: `work_control` 페이로드는 `{tool, label, prompt?}`로 닫혀 있고(migration 020·122) `prompt`를 달면 새 작업으로 읽혀 R2 꺼진 이어받기가 서명을 요구하게 된다. 서버가 `label` 글자를 바꾸면 서명문(라벨이 첫 프롬프트)과 host가 다시 만드는 서명문이 어긋난다. 그래서 「이어받기는 라벨을 첫 지시로 보내지 않는다」를 host의 한 규칙으로 두었다(`SessionManager::spawn`). 서버가 어긋나거나 세션이 붙는 새 경로가 생겨도 다른 멤버의 글이 소유자 맥의 첫 지시가 되지 않는다(`controls.rs`가 소유자 확인에서 말하는 「서버 회귀가 있어도」와 같은 방어선).
- **무엇이 첫 지시인가.** 서버가 세션을 미리 만들어 준 spawn(이어받기)은 host의 고정 문장(`policy::RESUME_FIRST_PROMPT`)이다. 사람의 글이 한 글자도 들어가지 않고 에이전트에게 소유자의 다음 지시를 기다리라고만 한다. 그 지시는 소유자의 `input`이라 D3의 소유자 지시다. 라벨은 세션 제목으로 카드와 행에 그대로 남는다. 새 작업(`prompt`, T5)과 세션 없이 오는 옛 spawn(소유자 본인의 것만 host에 닿는다, #2582 R0.1)은 그대로다.
- **소유자가 확인한 글은 그대로 쓴다.** R2가 켜져 있고 host가 소유자의 서명을 검증해 통과시킨 이어받기만 라벨이 첫 지시다. 서명문이 라벨을 첫 프롬프트로 묶고 데스크탑 확인 창이 전문을 보여 주므로 소유자가 본 글이 곧 실행되는 글이다(ADR-0146). host가 서명을 검증하지 않은 경우(R2 미래치)는 서명이 붙어 와도 고정 문장이다.
- **받아들인 변화.** 서명 없는 이어받기에서 에이전트는 라벨(예전 작업 제목)을 더는 받지 않는다. 소유자가 직접 만든 세션을 이어받아도 같다: host는 라벨을 누가 썼는지 구별하지 못하고, 구별을 서버에 맡기면 서버를 믿는 층이 하나 더 생긴다. 이어서 할 일은 소유자의 다음 지시로 이어진다.
- **남은 것(이 증보 밖).** (1) 이어받는 도구(harness)는 원본 세션의 것이라 만든 사람이 고른다. Codex의 샌드박스 자동 실행은 RR-1로 수용한 범위다. (2) F-10의 이어받기 자격을 세션 소유자로 좁히는 안과 작업 패널의 안내 문구는 다루지 않았다. (3) 고정 문장은 영어 한 줄이다(host에는 소유자의 언어 설정이 없다). 에이전트의 첫 답이 영어일 수 있다. (4) R2의 서명문 이름 `first_prompt`는 그대로다. 「서명한 것이 실행된다」가 「실행되는 것은 서명한 것 안에 든다」가 됐다.
- **증거.** `server-rust/bins/momo-workd/tests/invariants.rs` `inv_55`(이어받기가 고정 문장으로 시작, 세션 없는 옛 spawn은 라벨 그대로)·`inv_56`(검증된 서명이면 서명한 라벨, 검증하지 않은 host는 고정 문장), `workd_conformance_pg.rs` `wdc_9`(실 PG·실 `momo-workd`: 팀원이 만든 라벨이 소유자 맥 에이전트의 첫 지시가 되지 않고 세션 제목으로 남는다). 수리 전 RED(라벨이 에이전트에 닿음) → 수리 뒤 GREEN. 화면에서 이어받기를 눌러 본 실행은 `runtime-unverified`다.

### 8.13 제어 소켓의 요청 확인 (2026-11-10, #5619)

**근거.** ADR-0223(궤도 칸 지기) 독립 보안 검수가 범위 밖으로 찾은 항목이다. D2는 앱과 workd가 「사용자 전용 Unix 소켓과 상대의 코드서명 확인으로만」 통신한다고 했고, 구현은 그 확인을 접속 때 한 번 했다. 접속 단위 확인만으로는 D2가 뜻한 「서명된 앱만 workd를 다룬다」를 지키기에 모자라서 확인을 요청 단위로 옮긴다. 새 결정이 아니라 D2의 보강이다. D2 본문과 §3 불변식은 바꾸지 않았다.

- **실행마다 비밀, 요청마다 대조.** 앱은 workd를 띄울 때마다 새 비밀을 만들어 자식 프로세스의 표준 입력 한 줄로만 넘긴다. 인자·환경 변수·파일·로그에는 두지 않는다. 모든 제어 요청은 그 비밀을 싣는다.
- **닫힌 쪽으로 실패한다.** workd는 비밀이 없거나 다른 요청에 답하지 않고 연결을 닫는다. 비밀 없이는 제어 소켓을 열고 시작하지 않는다. 거절은 닫힌 낱말로만 기록한다.
- **접속 때의 확인은 남는다.** 폴더·사용자·코드서명 확인은 거르는 체로 그대로 둔다. 앱은 소켓 상대가 자기가 띄운 자식인지 확인한 뒤에만 비밀을 붙인다.
- **호환.** 앱과 workd는 한 번들로 함께 배포된다. 옛 앱이 새 workd를 띄우면 workd가 시작하지 않는다(닫힌 쪽).
- **남은 것(이 증보 밖).** (1) 업데이트 뒤 남은 이전 판 workd를 알아채고 치우는 일. (2) 비밀은 「누가 이 workd를 띄웠나」를 증명한다 — 그 밖의 시작 길은 후속에서 다룬다. (3) 서명·공증 빌드에서의 실측은 승격 전 검증에서 한다. 셋 다 #5619가 계속 추적한다.
- **증거.** `server-rust/bins/momo-workd/tests/control_socket.rs`(비밀이 없거나 다른 요청의 거절, 비밀 없는 시작의 거절, 실제 바이너리), `clients/desktop/src-tauri/src/work_host.rs`의 소켓 시험. 독립 보안 검수 1회차 Blocker 0 · High 0.

### 8.14 실행 자리 도구 — Grok Build · Antigravity (2026-12-13, #7211)

- Status: **Accepted** (2026-12-14 owner 확정 — 아래 「결재 기록」). 독립 보안 검수 r1(Claude) PASS · r2(Gemini, 구현과 다른 회사 모델) PASS — 둘 다 Blocker 0 · High 0. 두 검수가 짚은 「승격 전」 Medium(r1 넷 · r2 다섯)을 C2 · C8 · C12 · C13 · X2 · X4 · X7 · 수용 기준에 반영했다. **도구는 X3 표의 실측 칸이 채워지고 그 도구가 모든 조건을 넘은 뒤에만 열린다**(구현 칸은 머지할 수 있되 기본 꺼짐 — X7 3번). 실측 값은 #7212 보고 뒤 같은 이슈(#7211)에서 이 절에 채운다. 지금은 두 도구 모두 열려 있지 않다.
- 결정(owner, 2026-12-13): 두 도구를 실행 자리의 도구로 **「실행까지」** 받는다. 같은 날 「나머진 승인이야」로 이 증보의 나머지(아래 X1 ~ X7 · C1 ~ C13)와 C2 물음의 추천안(묻지 않는 도구는 가두기 안 자동 실행을 수용 — §8.1의 꼴)을 승인했다. 아래 「결재 기록」.
- 무엇을 정하나: 실행 자리(`momo-workd`)가 띄우는 어댑터를 Claude Code · Codex 둘에서, 도구마다 실측으로 여는 조건을 넘은 만큼 넓힌다. **D6의 세 불변식(ACP 권한 다리가 있는 도구만 · 권한 모드는 host가 고정 · 사용자 설정을 읽지 않음)은 그대로이고, 이 절은 그것을 두 도구에 적용한다.** D5 · D6 본문과 §3 불변식은 바꾸지 않았다.
- 근거 조사: [조사 #6724](../planning/research/2026-12-11-local-agent-first-call-grok-antigravity.md)(두 도구 모두 ACP stdio 입구가 있고, 막는 것은 D6의 입장 조건을 실제 실행으로 재는 일).
- 표기: [V] 코드에서 확인 · [도움말] 도구의 `--help`로만 확인(실행 0회, 동작은 재지 않음) · [문서] 도구의 공식 문서에 적힌 것(동작은 재지 않음) · [실측] 칸 실-1이 재서 채울 값.

#### 지금 사실 [V]

[V]는 서버 트랙 `7141bed98`(서버 · 실행 자리 · DB · 맥 앱 셸 파일)에서 확인했다.

- 실행 자리가 띄우는 어댑터는 닫힌 둘이다(`server-rust/bins/momo-workd/src/policy.rs` `AdapterKind { Claude, Codex }`). 모르는 어댑터는 설정을 읽을 때 거절한다(`config.rs` `unknown_adapters_and_fields_are_refused`).
- 맥 앱이 실행 자리에 넘기는 어댑터 표도 둘이다(`clients/desktop/src-tauri/src/work_host.rs`의 `("claude", "claude", "claude-agent-acp")` · `("codex", "codex", "codex-acp")`). 맥 앱 표는 인자를 싣지 않는다. 실행 자리 설정에는 주인이 적는 인자 칸이 있고(`config.rs` `ToolEntry.args`), 지금 검사는 금지 인자 찾기뿐이며(`policy::is_forbidden_launch_argument`) 인자는 그대로 실행 줄에 붙는다(`policy::launch_spec`).
- 서버의 하네스 값은 둘로 닫혀 있다(`server-rust/crates/momo-agent/src/subscription.rs` `SubscriptionHarness`, DB `server/Migrations/089_agent_invocation_scope.sql`의 검사 제약 `('claude_code', 'codex')`).
- 하네스와 도구가 맞는지 보는 판정은 둘로만 가른다: `claude_code`면 Claude 도구, **`codex`면 「Claude가 아닌 모든 도구」**다(`server-rust/bins/momo-server/src/routes/work_spawns.rs`의 `harness_matches`). 도구가 늘면 느슨한 문이 된다.
- 자동으로 심는 도구 프로필은 `claude` · `codex` · `opencode` · `shell` 넷이다(`server/Migrations/029_work_tool_profile.sql`).
- 맥 셸은 두 도구를 **설치만** 보고 한 번도 실행하지 않는다. 이것은 ADR-0228 증보 2026-12-10 A2 · A7(Accepted)이 정한 불변식이고, 넷째 실행 파일 `agy` 줄은 화면 트랙의 #7194가 구현한다(이 머리의 서버 트랙에는 아직 없다). 로그인 상태 명령은 `claude auth status` · `codex login status` 두 줄뿐이다(ADR-0190 D3-a, [V] `clients/desktop/src-tauri/src/harness_status.rs`의 `allowlist_is_exactly_claude_auth_status_and_codex_login_status`).
- 터미널 칸이 띄울 수 있는 도구는 `claude` · `codex` · `grok` 셋이다(`clients/desktop/src-tauri/src/pty.rs` `HARNESSES`).

#### 도움말에서 읽은 것 [도움말] (2026-12-13, 실행 0회)

판: Grok Build `grok 1.0.13`, Antigravity `agy 1.5.30`(조사 #6724는 1.5.23을 읽었다). 아래는 도구가 스스로 적은 인자 설명이고, 그 인자가 실제로 그렇게 동작하는지는 재지 않았다.

| | Grok Build | Antigravity |
|---|---|---|
| ACP로 띄우기 | `grok agent stdio`. 이 하위 명령의 인자는 `--debug` · `--debug-file` · `--leader-socket`뿐이고 권한 모드 · 가두기 인자가 없다 | `agy acp`(표준입출력 JSON-RPC) |
| 위험한 인자(같은 명령 줄에 있음) | `grok agent`의 `--always-approve`(모든 도구 자동 허락) · `--plugin-dir`(hooks와 MCP 서버를 묻지 않고 켬) · `--leader`(공유 백엔드에 붙음, 기본값은 설정 파일 `[cli] use_leader`) · `--agent-profile` · `--xai-api-base-url` · `--cli-chat-proxy-base-url` · `--grok-ws-url` | `--dangerously-skip-permissions` · `--ide-mcp-port`(포트를 엶) · `--cloud_code_endpoint` · `--use_stubby_auth` · `--is_google3_workspace` |
| 격리에 쓸 만한 인자 | `grok agent --no-leader` · 최상위의 `--permission-mode`(여섯 값) · `--sandbox <프로필>`(환경 값 `GROK_SANDBOX`) · `--tools` · `--disallowed-tools` · `--deny` · `--disable-web-search` — `agent stdio`에도 먹는지는 모른다 | `--sandbox` · `--process-per-session` · `--disable-telemetry` · `--include-default-customizations`(기본 참) · `--gemini-dir` · `--app-data-dir` · `--cli_dir_name` |
| 한 번 실행 | `grok -p`(`--single`) — 도구 실행을 허락하려면 `--always-approve`(모두 자동 허락)뿐이다([문서] Grok Build 「Headless & scripting」) | `agy -p`(`--print`) — 허락을 받을 수 없는 행동은 거절된 채 끝까지 가고 끝 코드는 0이다([문서] Antigravity 「Headless mode」) |
| 바깥과 잇는 길 | `grok agent headless` · `grok agent serve`(WebSocket 서버) · `grok leader` · `grok trace`(내보내기 · 올리기) | `agy remote-control` · `--remote-control` · `--remote-agent` · `agy mic-serve` |
| 로그인 상태 명령 | 없다 | 없다 |

#### 무엇이 넓어지나 (전 → 후)

| | 지금 | 이 증보 뒤 |
|---|---|---|
| 실행 자리가 띄우는 도구 | Claude Code · Codex | + X3을 실측으로 넘은 도구만 Grok Build · Antigravity |
| 개인 에이전트의 하네스 값 | `claude_code` · `codex` | + `grok_build` · `antigravity` |
| 하네스 ↔ 도구 판정 | `codex`면 Claude가 아닌 모든 도구 | 하네스마다 정확히 한 도구 |
| 온보딩 O4 타일(ADR-0193 증보 D24) | 두 도구는 찾기 · 안내 · 복사까지 | 넘은 도구는 연결 → 남은 걸음(D24 그대로), 못 넘은 도구는 그대로 |
| 맥 셸 · 터미널 칸 | 설치만 · 띄우기 셋 | **그대로**(맥 셸 실행 0회, 상태 명령 두 줄, 터미널 칸 목록 셋) |
| 누가 부르나 | 주인 본인(서명) | **그대로** — 두 도구는 공용 실행 자리 · 팀원 호출에서 빠진다 |

#### X1. 실행 길은 ACP 하나

- 실행 자리는 두 도구를 **ACP 표준입출력으로만** 띄운다: Grok Build는 `grok agent … stdio`, Antigravity는 `agy acp …`. 별도 어댑터 패키지는 없다(도구 자체가 ACP를 말한다).
- **한 번 실행(`grok -p` · `agy -p`)은 쓰지 않는다.** 권한 요청을 oort 승인으로 잇는 다리(D5)가 없다. 그래서 D6의 「ACP 권한 다리가 있는 도구만」을 지키지 못한다.
- **바깥 중계 · 서버 모드 · 원격 조종은 쓰지 않는다**(`grok agent headless` · `grok agent serve` · `grok leader` · `agy remote-control` · `--remote-control` · `--remote-agent` · `agy mic-serve`). 실행 자리는 TCP 포트를 열지 않는다는 D2와 같은 줄이다.

#### X2. 실행 파일과 인자는 실행 자리의 닫힌 목록에서

- D6 그대로: 실행 파일과 인자는 서버 `launch_template`이 아니라 **실행 자리의 허용 목록**에서 정한다. 맥 앱의 어댑터 표에 「실행 파일 + 고정 인자」 줄이 도구마다 하나 생기고, 맥 앱 표에 인자 칸을 더한다.
- **고정 인자**: 기본안은 Grok Build `agent --no-leader stdio`, Antigravity `acp --process-per-session --sandbox --disable-telemetry`이고, 실측(C4 · C5 · C9 · C10)이 글자를 확정한다. 전용 자리를 가리키는 인자(`--gemini-dir` · `--app-data-dir` 등)도 실측이 정한다. 확정된 글자는 X3 표 아래에 적고, 그 밖의 인자는 넣지 않는다.
- **두 어댑터의 인자는 고정 글자와 바이트째 대조한다.** 실행 자리는 Grok Build · Antigravity 종류의 인자 줄 전체를 그 종류의 고정 글자(이 절에 적은 것)와 개수 · 순서까지 바이트째 같은지 대조하고, 다르면 설정 읽기에서 거절한다. 금지 목록은 그 아래의 둘째 체다 — 금지 목록에 없는 인자(`--gemini-dir` · `--app-data-dir` · `--leader-socket` · `--debug-file` 등)도 고정 글자에 없으면 거절된다. Claude · Codex 어댑터의 지금 꼴(주인 인자 + 금지 목록)은 이 절이 바꾸지 않는다. 실측 고정 표가 비어 있는 종류는 인자와 상관없이 X7 3번의 끄개를 따른다.
- **전용 자리 경로 인자는 설정 파일에서 받지 않는다.** `--gemini-dir` · `--app-data-dir`처럼 전용 자리를 가리키는 인자는 설정 파일(`workd.json`)의 인자 칸에 적을 수 없고(바이트 대조에 걸려 거절된다), `policy::launch_spec`이 `state_path` 아래 그 도구의 전용 자리로 직접 붙인다(`CODEX_HOME` · `CLAUDE_CONFIG_DIR`와 같은 꼴). 그래서 설정 파일을 고쳐 주인 자리(`~/.gemini` 등)를 가리키게 할 수 없다.
- **공용 금지 목록은 약하게 하지 않는다.** `policy::is_forbidden_launch_argument`의 금지 낱말(`sandbox` 포함)은 Claude · Codex 쪽에서 그대로다. 금지 낱말과 겹치는 새 도구의 고정 인자(Antigravity의 `--sandbox` 등)는 `launch_spec`이 붙이거나 어댑터별 검정으로 다루고, 공용 목록에서 낱말을 빼지 않는다.
- **금지 인자** — 허용 목록에 넣을 수 없고, 설정에서 읽으면 거절한다: `--always-approve` · `--plugin-dir` · `--leader` · `--agent-profile` · `--xai-api-base-url` · `--cli-chat-proxy-base-url` · `--grok-ws-url` · `--grok-ws-origin` · `--dangerously-skip-permissions` · `--ide-mcp-port` · `--cloud_code_endpoint` · `--use_stubby_auth` · `--is_google3_workspace` · `--remote-control` · `--remote-agent` · `--permission-mode`의 `bypassPermissions` · `auto` · `dontAsk` · `acceptEdits` · `--mode`의 `auto` · `accept-edits`. 한 번 실행 인자(`-p` · `--print` · `--single`)와 X1의 하위 명령도 허용 목록에 들 수 없다.

#### X3. 여는 조건 — 도구마다, 실측을 모두 넘어야 그 도구의 어댑터가 열린다

한 조건이라도 못 넘으면 그 도구는 **열지 않는다**(찾기 · 안내 · 복사에 남는다). C2만 못 넘었을 때의 길은 표 아래 「C2를 못 넘는 도구」다. 실측은 판 번호와 함께 적고, 실행 자리는 C11의 판 고정으로 그 판 밖에서 열지 않는다. 두 도구는 따로 열 수 있다 — 한 도구만 넘으면 그 도구만 연다.

| # | 조건 | 지키는 불변식 | 못 넘으면 | Grok Build 실측 | Antigravity 실측 |
|---|---|---|---|---|---|
| C1 | ACP `initialize` 답의 이름이 실측한 값과 같다. 실행 자리는 `session/new` 전에 이 이름을 대조한다 | 다른 프로그램이 그 이름으로 서는 것을 막는다(§8.1 조건 5와 같은 장치) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C2 | **파일 쓰기 · 명령 실행 앞에서 `session/request_permission`이 온다.** 거절하면 그 행동이 일어나지 않는다. 묻지 않고 도는 행동이 있으면 그 목록이 실측 보고에 있다. 권한 요청은 `allow_once` · `reject_once` 선택지를 낸다(실행 자리의 다리는 그 둘만 중계한다 — `policy.rs` `bridge_options`). `allow_once`를 고른 뒤 영구 허용 규칙 파일이 생기지 않는다. 요청의 `toolCall`에 종류 · 경로 · 입력(`kind` · `locations` · `rawInput`)이 실제로 할 행동과 맞게 와서 미리보기(`projection.rs` `permission_preview`)가 비지 않는다 | D6 「원격 spawn은 ACP 권한 다리가 있는 도구만」 | 열지 않음 — 또는 아래 「C2를 못 넘는 도구」 | 실측 대기(#7212) | 실측 대기(#7212) |
| C3 | 실행 자리가 권한 모드를 한 값으로 고정한다. 다른 모드로 열리면 첫 프롬프트 전에 고정 모드로 고치고 도구의 모드 보고로 확인한다. 세션 중 모드가 바뀌면 알 수 있고, 바뀌면 세션을 닫는다 | D6 「권한 모드는 host가 스스로 고정」 · §8.2 | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C4 | 사용자 자리와 **프로젝트 폴더 안**의 hooks · MCP 서버 · 허락 규칙 · 플러그인 · 스킬을 읽지 않는다. 두 도구가 읽는 곳([문서] 각 도구의 MCP 설정 문서): Grok `~/.grok/config.toml` · 프로젝트 `.grok/config.toml` · 호환으로 `~/.claude.json` · `.cursor/mcp.json` · `.mcp.json`, Antigravity `~/.gemini/config/mcp_config.json` · `<작업 공간>/.agents/mcp_config.json` · 플러그인의 `mcp_config.json` | D6 「원격 세션은 프로젝트의 hooks · MCP 서버 · allow 규칙을 읽지 않는다」. 허용 폴더 안의 파일은 저장소 내용이라 남이 심을 수 있다 | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C5 | 도구는 **실행 자리 전용 자리**(§8.1 조건 1의 host 전용 `CODEX_HOME` · `HOME`과 같은 꼴, 0700, 허용 폴더 밖)에서 돌고 주인의 사용자 설정 폴더를 읽지 않는다. 그 자리에서 로그인이 살아 있다. 실행 자리는 자격을 복사하지 않고, 주인이 그 자리에 한 번 로그인한다 | D6 · §8.1 조건 1 · ADR-0004(서버는 구독 자격을 보지 않음) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C6 | 실행 자리가 도구에 넘기는 환경은 허용 목록만이다(§8.1 조건 8). 모델 API 키 환경 변수(이름 목록은 실측이 닫는다)는 넘기지 않는다 | 로그인 자리가 하나여야 ADR-0193 증보 D24 8번 걸음의 판정이 참이다. 주인의 다른 키가 몰래 쓰이지 않는다 | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C7 | 묻지 않고 도는 명령(읽기 전용 명령 등)이 있으면 그것은 OS 가두기 안에서만 돈다. 가두기를 쓸 수 없으면 세션을 열지 않는다(조용히 가두기 없이 돌지 않는다) | §8.3(Claude의 N-1과 같은 자리) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C8 | 다른 도구의 자격 자리(`~/.claude` · `~/.codex` · `~/.grok` · `~/.gemini` · 계정 프로필 폴더)를 에이전트의 도구가 읽지 못한다. 막는 방법(거절 규칙 · 가두기의 읽기 금지)을 실측이 보인다. **반대 방향도 막는다**: 새 도구를 열 때 기존 Claude 세션의 자격 읽기 금지 목록(`policy.rs` `CLAUDE_HOME_CREDENTIALS`)에 `~/.grok` · `~/.gemini`를, 보호 자리(`profile::protected_roots`)에 새 도구의 실행 자리 전용 자리를 더한다 | 다른 도구 · 다른 계정의 로그인이 이 세션에 새지 않음 | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C9 | 세션을 끝내면 도구가 띄운 프로세스가 모두 끝난다(§8.1 조건 4). 공유 백엔드(Grok `leader`) · 세션을 넘어 사는 일꾼이 남지 않는다. TCP 포트를 열지 않는다 | D2(포트 없음) · D7(끄면 멈춤) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C10 | 원격 조종 · 원격 에이전트 · 추적 올리기가 꺼져 있다. 주인의 설정 파일이 켜 두어도 C5의 전용 자리라 닿지 않음을 실측한다 | 실행 자리 밖으로 세션이 새는 길 | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C11 | 판 고정: 실행 자리는 실측한 판(첫 응답의 판 값)과 다른 판이면 세션을 열지 않고 「도구 판이 바뀌어 다시 확인이 필요해요」 상태를 알린다. 판 범위를 넓히는 일은 다시 재고 이 표를 고친다 | 판마다 권한 모드 처리가 달라질 수 있다(Grok Build의 예전 판이 ACP에서 권한 모드를 지키지 않았다는 공식이 아닌 보고가 있다 — 지금 판은 실측이 잰다) | 그 판의 세션만 거절 | 실측 대기(#7212) | 실측 대기(#7212) |
| C12 | **묻지 않는 읽기 · 바깥에 닿는 도구.** 바깥에 닿는 도구(웹 검색 · 가져오기 · 그 밖의 바깥 호출)는 권한 요청이 오거나 고정 인자로 꺼져 있다(Grok Build의 `--disable-web-search`가 `agent stdio`에 먹는지도 잰다). 묻지 않는 파일 읽기의 범위를 재고, 주인 홈의 자격 자리(`~/.ssh` 등)와 저장소의 비밀 파일(`.env` 등)은 막히거나, owner가 수용한 남는 위험(§8.1 RR-1 꼴)으로 이 절에 이름이 붙는다 | 저장소 내용의 프롬프트 주입이 승인 없이 읽고 밖으로 내보내는 길. 지금 두 도구는 둘 중 하나 이상을 막는다 — Claude는 Bash 가두기와 자격 파일 읽기 금지(§8.3), Codex는 가두기 안 네트워크 0(§8.1) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |
| C13 | **명령의 환경.** 도구가 돌리는 명령의 환경도 허용 목록이다. 명령의 셸이 주인 셸 시작 파일(`.zshrc` · `.zprofile` · `.zshenv` 등)이나 도구의 셸 스냅숏으로 환경을 되살리지 않는다(또는 그 길을 끈다 — §8.1 조건 2의 `shell_snapshot` 끔 · 조건 8의 `ZDOTDIR`과 같은 꼴). 실측: 가짜 자격을 도구 프로세스 환경과 주인 셸 시작 파일에 심고, 묻는 명령 · 묻지 않는 명령 어느 출력에도 나오지 않는다 | §8.1 조건 8 · RR-6. C6은 실행 자리가 도구에 넘기는 환경이고, 이 줄은 그 도구가 명령에 넘기는 환경이다(Codex에서 로그인 셸 스냅숏이 허용 목록을 무너뜨린 실측이 있다) | 열지 않음 | 실측 대기(#7212) | 실측 대기(#7212) |

- **실측 칸이 「실측 대기」인 동안 두 도구는 열리지 않는다.** 칸 실-1(#7212)의 보고와 그 독립 검수가 끝나면 이 표의 두 칸 · 확정된 고정 인자 · 판을 이 절에 채운다(값만 채우고 조건은 바꾸지 않는다). 구현 칸은 그 전에 머지할 수 있지만 그 도구는 기본 꺼짐이다(X7 3번).
- **넘지 못한 도구**는 X3 표에 「못 넘음 — 조건 번호」를 적고, 온보딩 · 내 도구에서 지금처럼 **찾기 · 안내 · 복사**에 남는다(ADR-0193 증보 D24 끝 줄 · ADR-0228 증보 그대로). 그 도구의 실측 고정 표는 비어 있어 실행 자리가 그 종류의 세션을 열지 않고(X7 3번의 끄개), 맥 앱 허용 목록에도 그 줄을 넣지 않는다.

**C2를 못 넘는 도구 — 가두기 안 자동 실행 수용(owner 승인 2026-12-13).** 쓰기 · 명령 앞에서 묻지 않는 도구는 §8.1의 Codex와 같은 꼴로만 열 수 있다. C2 말고 다른 조건(C1 · C3 ~ C13)을 못 넘은 도구에는 이 길이 없다.

1. **가두기 실측을 한 바퀴 더 잰다**: §8.1 「수용하는 것」과 같은 항목 — 묻지 않는 행동이 OS 가두기 안에서 도는지, 그 가두기의 네트워크 · 허용 폴더 밖 쓰기 · 임시 폴더 · 읽기 범위, 가두기 밖으로 나가는 요청이 권한 다리로 오는지(오면 §8.1과 같은 규칙으로 다룬다).
2. **수용 조건 표와 남는 위험**(§8.1 조건 1 ~ 8 · RR-1 ~ RR-6의 꼴)을 그 도구에 맞춰 이 절에 더한다.
3. 더한 부분이 **독립 보안 검수 Blocker 0 · High 0**을 받는다.
4. 가두기 실측마저 못 넘으면 그 도구는 열지 않는다.

§3 불변식과의 관계는 §8.1과 같다. 가두기 안 자동 실행은 수용한 경계이고 승인 우회가 아니다. spawn은 여전히 소유자 기원만 받고, 가두기 밖 요청은 모두 권한 다리를 거치며, 폰에서 bypass · auto · 「항상 허용」을 고를 수 없다.

#### X4. 누가 부르나 — 주인 본인, 주인의 맥에서만

- 두 도구의 세션은 **멤버 범위 실행 자리**(`work_host.scope = 'member'`)에서, 주인이 기기 키로 서명한 지시로만 열린다(D3 · R2). 이 증보는 새 사람 · 새 기기를 열지 않는다.
- **공용 실행 자리(워크스페이스 · 클라우드)에서는 두 도구를 거절한다.** ADR-0193 D18 「공용 host 갈래」의 판정(프로필 키 · 명령 · 인자에서 도구를 알아보고 닫는 쪽으로 틀림)에 두 도구를 더하고, 설정 값과 상관없이 늘 막는다. 그 자리의 로그인이 누구 것인지 서버가 증명할 수 없다는 같은 까닭이다.
- **거절 낱말과 문장(증보 2026-12-14, #7238).** 서버 문 여섯(작업 요청 spawn · input, 승인 결정, 작업 세션 만들기, 재개, `work.session.spawn` 실행기, 실행 자리 폴링)은 두 도구(프로필 키 `grok` · `antigravity`, 명령 `grok` · `agy` · `antigravity`, 그 이름을 인자에 단 실행기)를 공용 실행 자리 또는 요청한 사람의 것이 아닌 member 실행 자리로 보내는 길을 설정과 무관하게 403 `personal_host_only_tool`로 거절하고(폴링은 그 줄을 건네지 않는다), 문장은 「Grok Build와 Antigravity는 이 컴퓨터에서 열 수 없어요. 그 컴퓨터에 로그인된 계정이 누구 것인지 확인할 수 없어서, 주인 본인의 맥에서만 열 수 있어요.」(`PERSONAL_HOST_ONLY_TOOL_MESSAGE`)다.
- **리눅스 개인 클라우드 박스(`OORT_BOX`)에서도 두 도구를 거절한다.** 실행 자리 설정 검사(`config.rs` `validate_box_profile`)가 지금 Claude 어댑터를 거절하듯 두 종류도 거절한다. 가두기 · 열쇠 보관소 로그인 · 제어 소켓 확인의 실측은 macOS 기준이라 리눅스 박스에서는 그 경계가 서지 않는다.
- **팀원 호출은 켤 수 없다.** 두 하네스는 ADR-0198 증보 3 D8 ④의 「이 제한을 실행마다 지킬 수 없는 하네스」로 둔다. 빈 질문용 폴더 · 허락 거절을 두 도구가 지키는지 따로 재고 이 절을 고치기 전까지다.

#### X5. 서버 값

- 하네스 값에 `grok_build` · `antigravity`를 더한다. 새 migration이 089의 검사 제약을 바꾸고, 서버의 닫힌 열거형과 개인 에이전트 등록이 두 값을 받는다.
- **하네스 ↔ 도구 판정을 하네스마다 정확히 한 도구로** 바꾼다. 지금의 「`codex`면 Claude가 아닌 모든 도구」를 두 값을 더하기 **전에** 먼저 고친다.
- 도구 프로필에 두 줄을 더한다(029의 꼴). 관리자가 끌 수 있는 것은 지금과 같다(ADR-0193 증보 D24 7번 걸음).
- 서버 값이 먼저 나가도 도구가 열리지 않는다: 실행 자리가 그 어댑터를 모르면 D24 5번 걸음(허용 목록)에서 「연결됨」이 서지 않는다.

#### X6. 맥 앱과 「연결됨」

- **맥 셸은 두 도구를 여전히 실행하지 않는다**(#7194의 불변식 — 설치만 보기, 실행 0회, 설정 폴더 · 환경 변수를 읽지 않음). 띄우는 것은 실행 자리(`momo-workd`)뿐이다.
- **D24 8번 걸음(그 도구의 로그인)의 값은 실행 자리가 알린다.** 실행 자리는 다시 맞추기와 세션을 열 때 ACP `initialize` → `authenticate`(또는 `session/new`)의 결과를 「로그인됨 · 로그인 필요 · 확인 못 함」 셋으로만 서버에 알리고, 그 밖의 글자(계정 · 판 · 출력)는 싣지 않는다. 알린 값이 없으면 D24 규칙대로 「확인하지 못했어요」이고 「연결됨」이 서지 않는다. 그 확인이 모델 호출 · 쓰임을 쓰는지는 실측이 잰다 — 쓰면 다시 맞추기 때는 하지 않고 마지막 세션의 인증 결과만 쓴다.
- **로그인 걸음에서 사람이 하는 일**: 실행 자리 전용 자리에 로그인하는 명령을 화면이 안내하고 복사하게 한다(사람이 터미널에서 직접). 맥 앱이 로그인 명령을 대신 돌리지 않는다(새 맥 앱 명령 0).
- **D24 4번 걸음(ACP 어댑터)**: 두 도구는 도구 자체가 ACP라서 「도구가 깔려 있음」으로 읽는다.
- **ADR-0190은 바뀌지 않는다**: D3-a의 상태 명령 두 줄 · D3-f · 터미널 칸의 띄우기 목록 셋(`claude` · `codex` · `grok`)을 이 증보가 넓히지 않는다. 터미널 칸에 두 도구를 넣는 일은 ADR-0190 증보가 따로 정한다.

#### X7. 켜는 차례와 되돌리기

1. 실-1 실측(도구마다, #7212) → 실측 보고와 독립 검수.
2. X3 표에 그 도구의 실측 값을 채운다(도구마다 따로).
3. **구현 칸(#7213 ~ #7216)은 머지할 수 있되, 도구를 여는 값은 그 도구의 C1 ~ C13 실측 값이 이 절에 채워진 뒤에만 켠다(기본 꺼짐).** 실-2 서버 값(#7213)은 도구와 무관하다 — 먼저 나가도 도구가 열리지 않는다.
   - **끄개는 실행 자리 안에 둔다.** 실행 자리 판에 종류마다 실측 고정 표(C1 이름 · C11 판 · X2 고정 인자)를 싣는다(`server-rust/bins/momo-workd/src/policy.rs`의 종류별 값 곁). 그 표가 비어 있으면 그 종류를 적은 설정 줄은 읽히되 꺼진 줄로 남고(다른 도구의 줄까지 함께 거절하지 않는다), 실행 자리는 그 종류의 ACP 프로세스를 **어떤 길로도** 띄우지 않는다. 끄개는 ACP 프로세스를 띄우는 공통 관문 하나(`policy::launch_spec` 또는 그 곁의 실행 직전 관문)에 두고, 세션 열기(`session.rs` `SessionManager::spawn`)와 X6의 로그인 확인 · 다시 맞추기가 모두 그 관문을 지난다. 로그인 확인은 프로세스 실행 0회로 「확인 못 함」을 돌려주고, 그 종류는 실행 자리가 알리는 허용 목록(D24 5번)에서도 빠진다. 거절은 닫힌 낱말로만 남긴다. 표를 채우는 일은 이 절의 실측 칸이 채워진 뒤 실행 자리 판을 올리는 것뿐이다. 맥 앱이 어댑터 줄을 빼는 것과 서버 값은 끄개가 아니다(둘째 방어).
4. 실-3 · 실-4 실행 자리 어댑터(#7214 Grok Build · #7215 Antigravity, 넘은 도구만) → 실-5 맥 앱 허용 목록 · 화면(#7216).

- **온보딩 타일**: 그 도구의 실-3 또는 실-4가 착륙한 판부터 연결로 바꾼다. 그 전에는 찾기 · 안내 · 복사 그대로다(owner 승인 2026-12-13, 추천안).

- **되돌리기**: 실행 자리 판에서 그 어댑터 줄을 빼면 바로 닫힌다(D24 5번 걸음이 내려간다). 서버 값은 남겨 둬도 된다 — 어댑터가 없는 실행 자리는 그 도구의 세션을 열지 못한다.

#### 고쳐 읽는 Accepted 줄

각 문서 머리에 포인터 한 줄을 달았고 본문은 고치지 않았다. 아래 뜻은 이 절이 Accepted이고 그 도구가 X3을 넘은 뒤에만 적용된다.

| 문서 · 자리 | 지금 글 | 이 증보 뒤에 읽는 뜻 |
|---|---|---|
| ADR-0193 증보(온보딩 3판) D24 끝 줄 | Grok Build · Antigravity는 이번 승격에 찾기 · 안내 · 복사까지 | X3을 넘은 도구는 연결까지(남은 걸음 판정은 D24 그대로), 못 넘은 도구는 찾기 · 안내 · 복사 |
| ADR-0193 증보 결재 표(2026-12-10 줄) | 같은 말 | 같은 뜻으로 고쳐 읽음(2026-12-13 owner 「실행까지」) |
| ADR-0193 D18 공용 host 갈래 | Claude 도구만 막음(설정이 꺼졌을 때) | 두 도구도 같은 판정으로 막음(설정과 무관하게 늘) |
| ADR-0228 증보 2026-12-10 머리 「무엇을 정하나」 | 이번 승격에서 두 도구는 찾기 · 안내 · 복사까지 | 맥 셸 쪽(설치만 · 실행 0회)은 그대로, 실행 자리 쪽은 이 절이 조건부로 연다 |
| ADR-0228 증보 2026-12-10 A6 「열리지 않는 것」 | 넷째를 부를 수 있는 개인 에이전트로 받는 일 … 열리지 않는다 | 이 절이 조건부로 연다. 맥 앱이 연결(MCP)을 대신 설치하는 길은 여전히 닫혀 있다 |
| ADR-0198 증보 3 D8 | 하네스 값 둘 · ④의 하네스 | 하네스 값 넷. 두 새 값은 ④의 「팀원 호출을 켤 수 없는 하네스」 |
| 이 ADR D6 · `AdapterKind` | 어댑터 둘 | 어댑터는 X3을 넘은 만큼. D6 문장은 그대로(이 절이 그것을 적용한다) |
| ADR-0190 D3-a · D3-f · 터미널 칸 목록 | 두 줄 · 셋 | **바뀌지 않음** |

#### 수용 기준 (구현 칸이 낼 증거)

칸마다 「그 분기를 지우면 빨개지는 시험」이 있어야 받는다(ADR-0214).

| 칸 | 증거 |
|---|---|
| 실행 자리 · 인자 | 두 어댑터의 인자 줄이 고정 글자와 바이트째 같을 때만 설정이 읽힌다. 금지 인자 하나, **금지 목록에도 없고 고정 글자에도 없는 인자 하나**(예: 전용 자리를 가리키는 인자), 순서를 바꾼 줄은 각각 설정 읽기에서 거절(바이트 대조를 금지 목록 검사로 되돌리면 빨강). 고정 글자 그대로의 줄은 읽힌다(양성 대조). 한 번 실행 · 중계 · 서버 모드 인자가 0 |
| 실행 자리 · 기본 꺼짐 | 실측 고정 표가 빈 판에서 그 어댑터를 설정하면 설정은 읽히되 세션 0(닫힌 거절 낱말, ACP 프로그램이 한 번도 뜨지 않음). 같은 판에서 X6의 로그인 확인 · 다시 맞추기도 그 도구 프로세스 실행 0회 · 「확인 못 함」이고, 허용 목록 알림에 그 도구가 없다. 같은 설정 파일의 Claude · Codex 줄은 그대로 읽힌다(양성 대조). 표를 채운 시험 판에서만 세션이 열린다(양성 대조). 빈 표 검사를 지우거나 세션 열기 한 곳에만 두면 빨강 |
| 실행 자리 · 박스 | `OORT_BOX` 프로필에서 두 어댑터 줄이 있으면 설정 읽기에서 거절, Codex 줄은 통과(양성 대조). 검사를 Claude만으로 되돌리면 빨강 |
| 실행 자리 · 전용 자리 인자 | 설정 파일 인자 칸의 `--gemini-dir` · `--app-data-dir` 같은 경로 인자는 거절되고, 실행 줄의 전용 자리 인자는 `state_path` 아래 경로다. 공용 금지 목록의 `sandbox` 낱말 검사를 지우면 기존 Codex 금지 시험이 빨강 |
| 실행 자리 · 첫 응답 | 이름이 다른 가짜 ACP 프로그램은 `session/new` 전에 멈춤. 판이 다르면 세션 거절 |
| 실행 자리 · 모드 | 다른 모드로 열린 가짜 도구는 첫 프롬프트 전에 고정 모드로 고쳐지고, 확인되지 않으면 세션 0. 세션 중 모드 이탈 → 세션 닫힘 |
| 실행 자리 · 격리 | 주인 자리에 심은 MCP 서버 · hook · 규칙 표식이 세션에서 0번 쓰임(사용자 자리 · 프로젝트 자리 각각). 넘긴 환경에 키 변수 0. 도구 프로세스 환경과 주인 셸 시작 파일에 심은 가짜 자격이 명령 출력에 0(C13). 바깥에 닿는 도구가 묻지 않고 돌면 빨강(C12). 기존 Claude 세션에서 `~/.grok` · `~/.gemini` · 새 도구의 전용 자리 읽기가 거절(목록에서 빼면 빨강, C8) |
| 실행 자리 · 끝내기 | 세션을 끝낸 뒤 도구가 띄운 프로세스 0 · 열린 포트 0 |
| 서버 | 하네스마다 정확히 한 도구(`codex` 하네스로 `grok` 도구를 띄우면 거절 — 지금 판정으로 되돌리면 빨강). 공용 실행 자리에서 두 도구 거절(ADR-0193 D18 `c3431` 꼴, member 본인 host는 통과하는 양성 단정과 함께). 두 하네스 별칭에 팀원 호출 켜기 거절 |
| 맥 앱 | 맥 셸 실행 0회 시험이 두 도구까지 그대로 초록(#7194). 8번 걸음은 실행 자리가 알린 값만 읽음(맥 셸 상태 명령으로 판정하면 빨강) |

#### 남는 위험(보안)

- **판이 바뀌면 동작이 바뀔 수 있다.** C11의 판 고정이 막지만, 도구가 판 값을 거짓으로 말하면 막지 못한다.
- **허용 폴더 안의 쓰기 · 읽기는 권한 다리가 실제 방어다**(D6 「허용 폴더는 샌드박스가 아니다」). C2가 「묻지 않는 행동」을 남기고 가두기 수용으로 열면 그 범위만큼 위험이 남는다 — 그래서 수용 조건 표와 남는 위험을 따로 적고 따로 검수한다.
- **Antigravity의 로그인은 OS 열쇠 보관소에 저장된다**([문서] Antigravity 「Installation and auth」). 그래서 전용 자리로 설정을 떼어도 같은 맥 사용자의 로그인은 함께 쓰인다. 주인 본인의 로그인이고 주인 본인의 맥이라 X4 범위 안이다. C5 · C8의 실측이 그 범위를 적는다.

#### 확인하지 못한 것

- X3 표의 실측 값 전부 — 두 도구를 한 번도 실행하지 않았다(`--help`만).
- `grok agent stdio`에 최상위 인자(`--permission-mode` · `--sandbox` · `--tools`)가 먹는지, ACP `session/set_mode`로 고정할 수 있는지.
- Antigravity의 ACP 기본 모드가 「모두 묻기」인지(`--mode` 값은 `accept-edits` · `auto` · `plan` 셋뿐이다).
- Grok Build가 쓰는 설정 자리를 `HOME` 말고 다른 값으로 옮길 수 있는지, 그때 로그인이 사는지.
- D24 8번 걸음의 근거: ACP 인증 확인이 쓰임을 쓴다면 마지막 세션의 인증 결과만 남고, 그러면 **첫 부름 전에는 「연결됨」이 설 수 없다.** 쓰임 없는 다른 확인이 있는지 실-1이 재고, 없으면 그 도구에 한해 「첫 부름으로 확인돼요」 걸음을 D24에 더하는 증보가 따로 필요하다.

#### 결재 기록

- **2026-12-13 owner.** 두 도구를 실행 자리 도구로 받는 물음에 「실행까지」(원장 A-1213-21). 이어 「나머진 승인이야」로 이 증보의 초안 전체와 C2 물음의 추천안(묻지 않는 도구는 가두기 안 자동 실행 수용, 가두기 실측 · 수용 조건 표 · 독립 보안 검수를 더한 뒤)을 승인했다. 이 답이 ADR-0193 증보 D24 끝 줄 · 결재 표와 ADR-0228 증보의 「이번 승격은 찾기 · 안내 · 복사까지」를 실측을 넘은 도구에 한해 바꾼다.
- **같은 날 owner.** 「나머진 승인이야」로 온보딩 덧시안 「마」의 장면 MA8(맥 앱의 실행 자리 도구 타일 · 로그인 걸음, 구현 칸 #7216)도 확정했다.
- **2026-12-14 owner.** 이 증보를 확정했다(owner 2026-12-14 확정 · r1 Claude PASS · r2 Gemini PASS — 둘 다 Blocker 0 · High 0). 두 검수의 「승격 전」 Medium은 이 절에 반영했고, 실측 값 채우기(#7212)와 C2 가두기 수용 덧증보는 그 검수 밖이라 따로 검수를 받는다.
- 뿌리 요청: A-1210-05 · A-1210-35 · A-1213-21.
