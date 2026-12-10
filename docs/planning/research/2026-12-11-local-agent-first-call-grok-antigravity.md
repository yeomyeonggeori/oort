# 조사: 내 컴퓨터의 에이전트 — 연결한 직후 부를 수 있기까지 · Grok Build와 Antigravity를 받을 수 있는지 (#6724)

- 날짜: 2026-12-11
- 종류: 조사(구현 없음). 코드 · 설정 · 값은 하나도 바꾸지 않았어요.
- 읽은 커밋: 서버 · 실행 자리(`momo-workd`) · DB는 `track/engine` **0ca4d41be**, 맥 앱 셸 · 웹 · 공유 코어는 `track/uxui` **3e4d1d541**. 아래 「자리」 칸의 `파일:줄`은 이 두 커밋 기준이에요. 맥 앱 · 웹 · 코어 파일은 앞에 `uxui:`를 붙였어요.
- 함께 읽은 결정: [ADR-0193](../../adr/0193-onboarding-2-subscription-agent-boundary.md) D24(「연결됨」의 뜻 · 남은 걸음 표) · 결재 기록, [ADR-0228](../../adr/0228-agent-execution-model-access-and-vault.md) 증보 2026-12-10(내 도구 넷째 = Antigravity, 설치만 · **Proposed**), [ADR-0188](../../adr/0188-phone-remote-work-host.md) D2 · D6 · §8, [ADR-0146](../../adr/0146-agent-action-provenance-signing.md) 개정 D-8 · D-11, [ADR-0198](../../adr/0198-agents-vs-harnesses-work-request-routing.md) 증보 1 D7, [ADR-0130](../../adr/0130-external-coding-agent-membership.md) D1, [ADR-0216](../../adr/0216-oort-cli-terminal-access.md) F-35 · F-37.

## 0. 결론 먼저

- **셋 가운데 둘째: 「이번에는 둘(Claude Code · Codex), 나머지 둘(Grok Build · Antigravity)은 찾기와 안내까지」.** 이미 적힌 결정(ADR-0193 결재 2026-12-10 · D24 끝 줄, ADR-0228 증보)과 이 조사의 증거가 같은 쪽을 가리켜요. 이 글은 그 결정을 새로 내리지 않고, 근거와 남은 일을 적어요.
- 두 도구 모두 **실행 자리가 몰 수 있는 입구(ACP stdio)를 갖고 있어요**(§4.1). 그래서 「다른 길」은 필요 없어요. 막는 것은 입구가 아니라 **ADR-0188 D6의 입장 조건**(권한 다리 · 고정 권한 모드 · 설정 격리)을 실제 실행으로 재고 보안 검수를 받는 일이에요. 이 칸은 실제 도구를 띄우지 않으므로 그 조건은 모두 「미확인」이에요(§4.2).
- 지금 되는 두 도구도 「연결됐어요. 채널에서 불러요」가 **아직 참이 아니에요.** 온보딩은 별칭 등록만 보고 「연결됨 · @별칭」을 세우고, 첫 부름에 필요한 나머지 걸음(서버의 서명 요구 · 기기 키 · 실행 자리 · 어댑터 · 허용 목록 · 실행 자리 쪽 로그인)은 보지도 잇지도 않아요(§1, §2). D24의 남은 걸음 판정이 구현돼야 그 말이 참이 돼요.

## 1. 지금 온보딩에서 「연결됨」이 서는 자리

| 사실 | 자리 |
|---|---|
| 연결 장이 보는 도구는 넷(`claude` · `codex` · `grok` · `gemini`)이고, 앞 둘만 로그인 뒤 별칭을 붙여요. 뒤 둘은 설치만 봐요. (`gemini` → `antigravity` 바꾸기는 ADR-0228 증보가 정했고 이 커밋에는 아직 없어요) | `uxui:packages/momo-core/src/features/onboarding/localAgentStage.ts:7-14` |
| 줄의 「연결됨 · @{handle}」은 **켜진 개인 에이전트가 있느냐 하나**로 서요. 실행 자리 · 기기 키 · 어댑터는 판정에 없어요 | `uxui:…/localAgentStage.ts:104-119`, `uxui:clients/web/src/features/welcome/FirstAgentStage.tsx:321-327` |
| 「계속」을 누르면 환영 채널 입력창에 `@별칭` 초안을 넣어요. 화면의 「채널에서 불러요」에 해당하는 동작이에요 | `uxui:…/FirstAgentStage.tsx:366-368` |
| 연결 장이 「이 서버에서는 개인 도구를 연결할 수 없어요」로 막히는 판정은 워크스페이스의 `subscriptionAgentsEnabled === false`를 봐요 | `uxui:…/FirstAgentStage.tsx:224-225`, `uxui:…/localAgentStage.ts:59` |
| 그 값은 서버의 구독 에이전트 설정(`agent_port.config.subscription_agents_enabled`)이에요. 그런데 개인 에이전트 길은 이 설정을 스위치로 쓰지 않는다고 서버가 적어 두었어요 — §6 어긋남 2 | `server-rust/bins/momo-server/src/routes/workspaces.rs:114`, `server-rust/bins/momo-server/src/routes/personal_agents.rs:33-35` |
| 실행 자리 등록과 지시 서명 기기 등록은 온보딩에 없고 설정 › 기기에만 있어요 | `uxui:clients/web/src/features/settings/DevicesSection.tsx:93`(`ThisMacHostBlock`), `uxui:clients/web/src/features/settings/DeviceKeysBlock.tsx:450` |

## 2. 첫 부름이 답을 받기까지 — 조건 표 (Claude Code · Codex)

부르는 길은 하나예요. 주인의 앱이 ① 보통 메시지를 보내고 ② 그 메시지 id를 기기 키로 서명한 새 작업 요청을 `POST …/work-spawns`로 보내요. 서버는 멘션을 보고 스스로 일을 시작하지 않아요(`uxui:packages/momo-core/src/features/auth/personalAgentCall.ts:1-28`, `server-rust/bins/momo-server/src/routes/agent_mentions.rs:678-689`). 실행 자리(`momo-workd`)가 요청을 가져가 ACP 어댑터를 띄우고, 그 세션은 별칭 이름의 카드와 스레드 줄로 방에 서요(§2.2).

표의 「D24」 칸은 ADR-0193 D24 남은 걸음 표의 번호예요. 이 표는 그 여덟 걸음에 이슈가 이름 붙인 네 조건(실행 자리 등록 · 보조 프로그램 · 기기 키 · 채널 자리)을 겹쳐 놓고, D24가 「부를 때마다의 조건」이라 뺀 줄(채널 자리 · 동시 작업 수 · 에이전트 상태)도 함께 적었어요.

### 2.1 조건 표

| # | 조건 | D24 | 코드 자리 | 온보딩이 해 주나(3e4d1d541) | 빠졌을 때 사람이 보는 것 |
|---|---|---|---|---|---|
| C0 | 맥 앱(또는 승인된 폰)에서 부름 — 서명할 기기 키가 있는 클라이언트 | (표 밖) | `uxui:clients/web/src/features/work/personalAgentCalling.ts:171-180` | 해당 없음 — 브라우저는 연결 장 자체가 「데스크탑 앱에서 할 수 있어요」 | 브라우저 입력창 줄: 「웹에서는 메시지만 보내져요. 데스크탑·폰에서 불러 주세요.」(사전 키가 아닌 글 — §6 어긋남 8). 보낸 뒤 줄: 「데스크탑·폰에서 불러 주세요」(`auth.personalCall.needsApp`) |
| C1 | 서버가 서명한 부름을 받음 — `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED`(기본 꺼짐) | 1 | `server-rust/bins/momo-server/src/config.rs:2522`, `:2550`; `server-rust/bins/momo-server/src/routes/work_spawns.rs:120-126` | **아니요** — 판정하지 않아요. 꺼진 서버에서도 별칭은 만들어지고 「연결됨」이 서요 | 403 `signed_spawn_disabled` → 「이 서버는 아직 내 맥으로 보내는 호출을 받지 않아요.」(`auth.personalCall.spawnDisabled`) |
| C2 | 이 맥이 **지시 서명 기기**로 등록됨(기기 키 · 서버 등록 · 실행 자리에 뿌리 고정) | 2 | 서명: `uxui:clients/desktop/src-tauri/src/device_key/mod.rs:11-18`; 실행 자리에 뿌리 고정: 같은 파일 `:573-584`(키가 먼저든 실행 자리가 먼저든 실행 자리가 뜰 때 고정) | **아니요** — 설정 › 기기 › 지시 서명에서 사람이 해요 | 서명 단계 거절: 「이 맥이 이 워크스페이스의 지시 서명 기기로 등록돼 있지 않아요. 설정 › 기기 › 지시 서명에서 등록해 주세요.」(`uxui:clients/web/src/features/work/signedWork.ts:124-129`). 실행 자리에 뿌리가 없는데 서명을 요구하는 경우의 거절 라벨은 `device_root_not_pinned`(`server-rust/bins/momo-workd/src/policy.rs:247`)이고 방에는 「맥에서 작업을 시작하지 못했어요」만 서요(C5 줄과 같은 길). 이 경우가 실제로 생기는지는 실행으로 보지 않았어요 |
| C3 | 이 맥이 내 **실행 자리**로 등록됨 — 앱 안의 `momo-workd` | 3 | `uxui:clients/desktop/src-tauri/src/work_host.rs:1-21`; 서버의 주인 실행 자리 도출 `server-rust/bins/momo-server/src/routes/work_spawns.rs:290-345` | **아니요** — 설정 › 기기의 「이 맥」 블록 | 앱이 부를 맥을 못 고르면 서명 전에 「연결된 내 맥을 찾지 못했어요. 데스크탑 앱에서 내 맥을 연결해 주세요.」(`auth.personalCall.hostNotFound`, `uxui:…/personalAgentCalling.ts:217-228`) |
| C4 | 그 도구의 **ACP 어댑터**(보조 프로그램)가 이 맥 PATH에 있음 — `claude-agent-acp` · `codex-acp`. 코딩 도구 자체와 다른 실행 파일이에요 | 4 | `uxui:clients/desktop/src-tauri/src/work_host.rs:61-67`, `:353-368` | **아니요** — 연결 장의 감지는 `claude` · `codex` 본체만 봐요(`uxui:clients/desktop/src-tauri/src/harness_status.rs:60-91`). 어댑터를 찾지도 안내하지도 않아요 | 실행 자리 등록 때 둘 다 없으면: 「ACP 어댑터를 찾지 못했어요. claude-agent-acp나 codex-acp를 설치한 뒤 다시 확인하세요.」(`uxui:packages/momo-core/src/features/settings/thisMacHost.ts:176`) |
| C5 | 실행 자리의 **허용 목록**에 그 도구가 있음 — 등록하던 때 찾은 어댑터만 담겨요 | 5 | 허용 목록을 쓰는 곳은 등록 한 곳: `uxui:…/work_host.rs:396-428`(호출 `:1126`). 실행 자리는 목록이 실행 파일 · 인자를 정해요: `server-rust/bins/momo-workd/src/config.rs:216-217`, `:249-260` | **아니요** | 서버는 실행 자리의 허용 목록을 모르므로 요청은 받아요. 실행 자리가 `tool_not_allowlisted`(`server-rust/bins/momo-workd/src/policy.rs:218`)로 거절하면 부른 자리에 「맥에서 작업을 시작하지 못했어요」 한 줄(`server-rust/crates/momo-t3/src/work_notice.rs:99-114`, `:138`). 이유는 말하지 않아요 |
| C6 | 실행 자리가 켜져 있고 온라인이며, **질문용 폴더**를 알렸음 | 6 | 폴더 알림: `server-rust/bins/momo-workd/src/folders.rs:7-11`, `:29-31`; 앱이 고르는 맥은 기본 폴더가 있는 맥뿐: `uxui:…/personalAgentCalling.ts:111-128`; 온라인 검사 `server-rust/bins/momo-server/src/routes/work_spawns.rs:596-617` | **아니요** | 꺼짐: 「내 맥이 꺼져 있어요. 맥을 켠 뒤 다시 불러 주세요.」(`auth.personalCall.macOff`, 기다리는 요청 없음). 폴더를 아직 안 알린 맥: C3와 같은 「연결된 내 맥을 찾지 못했어요…」 — §6 어긋남 5 |
| C7 | 관리자가 그 도구의 **도구 프로필**을 끄지 않았음 — 모든 워크스페이스에 `claude` · `codex` 프로필이 켜진 채로 심어져요 | 7 | `server/Migrations/029_work_tool_profile.sql:115-138`(심기), `:140-174`(기존 워크스페이스 채우기 · 새 owner/admin 때 트리거); 검사 `server-rust/bins/momo-server/src/routes/work_spawns.rs:574-580` | 해당 없음(관리자 설정) | 400 `spawn_tool_invalid` → 「보낼 내용이 올바르지 않아 보내지 않았어요. 내용을 고친 뒤 다시 보내 주세요.」(`uxui:…/personalAgentCall.ts:90-95`) — §6 어긋남 4 |
| C8 | **실행 자리 쪽** 도구 로그인 — Claude Code는 이 맥의 기본 로그인, Codex는 실행 자리 전용 `CODEX_HOME`에 따로 로그인(계정 프로필을 고르면 그 폴더) | 8 | `server-rust/bins/momo-workd/src/profile.rs:28-31`, `server-rust/bins/momo-workd/src/policy.rs:59-77`; 거절 라벨 `codex_login_required` `policy.rs:221` | **아니요** — 연결 장의 로그인 확인은 앱 기본 자리의 `codex login status`라 실행 자리 전용 자리가 아니에요(D24가 이것을 근거로 쓰지 말라고 적었어요) | 「맥에서 작업을 시작하지 못했어요 — 로그인이 필요해요」(`server-rust/crates/momo-t3/src/work_notice.rs:101`, `:131`) |
| C9 | 에이전트 상태 — 켜짐 · 주인 전용(`owner_only`) · 분류 `Classified`+`Personal` · 도구 짝(별칭의 하네스와 서명한 도구) | (표 밖, 별칭 등록이 채움) | 별칭 등록 `server-rust/bins/momo-server/src/routes/personal_agents.rs:144-145`; 새 별칭은 처음부터 개인 분류 `server-rust/crates/momo-agent/src/personal.rs:216-218`; 검사 `server-rust/bins/momo-server/src/routes/work_spawns.rs:399-458`, `:627-640` | **예** — 별칭 창이 등록해요(`uxui:clients/web/src/features/welcome/PersonalAgentAliasDialog.tsx:139`) | 꺼짐 · 남의 것 · 짝 안 맞음: 「이 개인 에이전트는 지금 부를 수 없어요. 켜져 있는지 확인해 주세요.」. 분류 대기(409 `classification_pending`): 앱에 따로 줄이 없어 「내 맥을 부르지 못했어요. 연결을 확인한 뒤 다시 불러 주세요.」 — §6 어긋남 7 |
| C10 | **채널 자리** — 부르는 사람이 그 방의 활성 멤버. 별칭(에이전트)은 방에 없어도 돼요 | (표 밖) | 사람: `server-rust/bins/momo-server/src/routes/work_spawns.rs:526-531`. 별칭: 멘션 관문이 방 멤버 검사보다 먼저 개인 에이전트를 가름 `server-rust/bins/momo-server/src/routes/agent_mentions.rs:678-689`, 시험이 「별칭은 방에 들어가지 않는다」를 잠금 `server-rust/bins/momo-server/tests/work_spawn_conformance_pg.rs:3143` | **예(사실상)** — 초안을 넣는 환영 채널은 들어온 사람이 이미 있는 방이에요 | 「이 채널의 멤버만 부를 수 있어요.」(`auth.personalCall.channelMemberOnly`) |
| C11 | 동시 작업 수 — 서버 풀과 실행 자리의 상한 | (표 밖) | 서버 `work_spawns.rs:676`; 실행 자리 `host_busy` | 해당 없음 | 「지금 돌릴 수 있는 작업이 가득 찼어요…」 / 「맥에서 작업을 시작하지 못했어요 — 동시에 돌릴 수 있는 작업이 가득 찼어요」 |
| C12 | Codex만: 실행 자리가 끈 기능을 매 세션 전에 다시 읽어 확인, 프로젝트 `.codex` 없음 | (8의 일부) | `server-rust/bins/momo-workd/src/codex_check.rs:1-26`, `policy.rs:84-88` | 해당 없음 | 「맥에서 작업을 시작하지 못했어요 — 설정을 확인하지 못했어요」(`work_notice.rs:105-111`, `:137`) |

정리하면, 온보딩이 지금 채우는 것은 **C9(별칭 · 상태)와 사실상 C10**뿐이에요. C1 ~ C8은 사람이 설정 › 기기에서 따로 하거나(C2 · C3), 어디에서도 안내받지 못하거나(C4 · C5 · C8), 사람이 할 수 없는 서버 · 관리자 값이에요(C1 · C7).

### 2.2 답이 돌아오는 길

- 실행 자리는 ACP `agent_message_chunk`(답 글)를 `agent.partial` 사건으로, 도구 호출은 종류만, 계획은 항목으로 서버에 보내요. 명령줄 · 경로 · 생각 글은 보내지 않아요(`server-rust/bins/momo-workd/src/projection.rs:1-21`).
- 서버는 실행 자리가 서명해 보낸 `agent.partial`의 `text_delta`(답 글, 4,096바이트 이하)를 받아요(`server-rust/bins/momo-server/src/routes/work_sessions.rs:1565-1574`).
- 받아들인 요청의 세션은 **별칭 이름의 카드**(부른 메시지를 인용하는 방의 줄)로 서고, 진행 줄과 멈춤 줄이 그 카드의 스레드에 **별칭 이름으로** 붙어요. 방의 다른 사람은 읽기만 해요. 시험이 잠그는 것은 이 **작성자**예요: `server-rust/bins/momo-server/tests/work_spawn_conformance_pg.rs:3143` `a_called_session_speaks_as_the_alias_where_it_was_called`(시험이 보내는 사건은 `agent.status` 하나와 멈춤 보고).
- 답 글이 스레드 줄의 본문으로 어떻게 서는지(합치기 · 자르기)는 서버 코드를 끝까지 읽지 않았어요 — **미확인**.

## 3. 격리 환경에서 「등록 → 첫 부름 → 답」 (Acceptance 3)

세 토막으로 나눠 적어요. **이 칸에서는 셋 다 돌리지 못했어요.**

| 토막 | 무엇으로 | 이 칸 결과 |
|---|---|---|
| 서버 반쪽 — 별칭 등록 → 서명한 부름 → 흉내 낸 실행 자리가 세션을 열고 보고 → 별칭 이름의 카드 · 스레드 | `momo-server` `work_spawn_conformance_pg`(격리 PG, `momo_app` NOBYPASSRLS) | **미실행** — 이 칸은 docker · 격리 PG를 띄우지 않아요. planner가 돌려요(인계의 확인 스크립트) |
| 실행 자리 반쪽 — 실제 `momo-workd` 바이너리 + 실제 서버 라우터: 등록 → 온라인 → 세션 · 사건 · 끝(이 왕복은 주인의 **이어 하기**로 열어요, `workd_conformance_pg` 머리말), 그리고 서버가 만든 새 작업 요청의 서명 봉투가 실행 자리의 검증을 지나는지(`human_signature_roundtrip_pg` `a_new_work_spawn_passes_the_hosts_verifier`) | `momo-workd` `workd_conformance_pg`, `human_signature_roundtrip_pg`(격리 PG) | **미실행** — 같은 까닭 |
| 이음매 — 개인 에이전트를 이름 붙인 **새 작업 요청**을 실제 `momo-workd` 프로세스가 받아 어댑터를 띄우고 답을 보내기까지를 한 번에 도는 시험 | 찾지 못했어요. 위 두 토막이 서버 쪽과 실행 자리 쪽을 따로 잠가요 | **미검증** |
| 맥 앱 + 실제 어댑터 + 실제 도구 로그인 — 온보딩에서 별칭을 만든 직후 채널에서 처음 부르고 답을 받기 | 없음(사람의 손 · 실제 계정이 필요) | **미검증(runtime-unverified)** — 실제 Claude Code · Codex 로그인과 구독이 있어야 해요. 이 칸은 사람의 실제 설정 · 로그인 · 구독을 건드리지 않고, 시험 계정으로 도구에 새로 로그인할 수도 없어요 |

이 칸에서 실제로 돌린 것은 하나예요: 「서버가 받는 하네스 값은 `claude_code` · `codex` 둘뿐」을 잠그는 단위 시험(`server-rust/crates/momo-agent/src/subscription.rs:1571`)이 지금 초록이고, `"codex"` 줄을 다른 값으로 바꾸면 빨강이 되는 것을 봤어요(바꾼 줄은 되돌렸어요).

## 4. Grok Build · Antigravity를 부르는 에이전트로 받으려면

### 4.1 실행 자리가 몰 수 있는 입구를 실제로 갖고 있나 (1차 출처)

실행 자리는 ACP(JSON-RPC 2.0, 한 줄에 객체 하나, 어댑터의 stdin/stdout)로만 도구를 몰아요(`server-rust/bins/momo-workd/src/acp.rs:1-9`, ADR-0130 D1).

| 도구 | 이 맥에서 읽은 판 | ACP 입구 | 출처와 수준 |
|---|---|---|---|
| Grok Build | `grok 1.0.13 (5e9a58528b76) [stable]`(`~/.grok/bin/grok`) | `grok agent stdio` — 도구 도움말은 「Run the agent over stdio」라고만 적어요. 같은 도움말의 `--output-format streaming-json` 설명이 「one ACP session update per line, the agent's native format」이에요 | 도구 자체 도움말(`grok --help`, `grok agent --help`, `grok agent stdio --help`) + Zed의 ACP 레지스트리 항목(https://zed.dev/acp/agent/grok-build, 2026-12-11에 읽음)이 시작 명령으로 `npx @xai-official/grok@1.0.108 agent stdio`를 적어요. **입구는 있음(도움말 + 레지스트리). 실제 왕복(initialize → session/new → prompt)은 미확인** |
| Antigravity | `agy` `1.5.23`(Homebrew cask `antigravity-cli`, ADR-0228 증보와 같은 판) | `agy acp` — 「Start the Agent Client Protocol (ACP) stdio server」. 플래그에 `--login`(「Log in with Google interactively, then exit (ACP terminal auth)」), `--sandbox`, `--app-data-dir`, `--gemini-dir`, `--include-default-customizations`(기본 true), `--process-per-session`, `--dangerously-skip-permissions`가 있어요 | 도구 자체 도움말(`agy --help`, `agy help acp`). **입구는 있음(1차). 실제 왕복은 미확인** |

ADR-0130 머리말의 「Grok Build만 ACP 미확인」은 이 조사로 「입구는 있음, 왕복은 미확인」으로 좁혀져요.

### 4.2 ADR-0188 D6 입장 조건과 두 도구

실행 자리는 어댑터를 닫힌 목록으로만 받아요. 「권한 요청이 실행 자리의 권한 다리에 닿는 것이 알려지고, 격리 스위치가 알려진 어댑터만」이에요(`server-rust/bins/momo-workd/src/policy.rs:255-286`). Claude · Codex 어댑터는 실제 바이너리로 잰 기록이 있어요(`policy.rs:21-88`, `server-rust/bins/momo-workd/tests/codex_isolation_real.rs`). 두 도구는 아래가 모두 **미확인**이에요. 도움말에서 읽은 사실만 옆에 적어요.

| 입장 조건(ADR-0188 D6 · §8) | 지금 두 어댑터에서 어디 | Grok Build | Antigravity |
|---|---|---|---|
| 권한 요청이 ACP `session/request_permission`으로 실행 자리에 옴(권한 다리) | `policy.rs:13-14`, `session.rs:41-55` | 미확인 | 미확인 |
| 고정 권한 모드 하나로 시작 · 확인, 벗어나면 세션 닫음 | `policy.rs:286-300` | 미확인. TUI 도움말의 `--permission-mode` 값은 `default, acceptEdits, auto, dontAsk, bypassPermissions, plan` | 미확인. CLI `--mode` 값은 `accept-edits, auto, plan`(매번 묻는 모드 이름은 도움말에 없음). ACP 쪽 모드 목록은 미확인 |
| 사용자 · 프로젝트 설정(훅 · MCP · 허용 규칙 · 스킬)을 세션에 올리지 않음 | `policy.rs:15-17`, `:26-37` | 미확인. `grok agent --plugin-dir` 도움말은 「always trusted: hooks and MCP servers activate without a prompt」 | 미확인. `--include-default-customizations`(기본 true) · `--gemini-dir` · `--app-data-dir`가 있어 자리를 옮길 수 있어 보이지만 효과는 미확인 |
| `initialize`의 `agentInfo.name`이 목록의 이름과 같음 | `session.rs:700` | 미확인 | 미확인 |
| 로그인 자리를 실행 자리 전용으로 둠(Codex의 `CODEX_HOME`처럼) | `policy.rs:66-77`, `profile.rs:13-35` | 미확인(설정 폴더 `~/.grok`은 열지 않았어요) | 미확인. `agy acp --login`이 있어요. 설정 폴더가 `~/.gemini` 아래라는 것은 ADR-0228 증보가 설치 기록에서 읽었어요 |
| 세션이 끝나면 프로세스 나무 전체를 끔 | `acp.rs:15-20` | 미확인(`--leader` 공유 프로세스 모드가 있어 따로 봐야 해요) | 미확인(`--process-per-session`) |

### 4.3 바뀌는 곳 — 곳마다 크기와 막는 것

**(가) 서버가 받는 도구 값**

| 곳 | 지금 | 크기 | 막는 것 |
|---|---|---|---|
| 하네스 값 목록 `SubscriptionHarness`(파싱 · 이름) | `claude_code` · `codex` 둘. `grok`은 시험이 거절을 잠가요 — `server-rust/crates/momo-agent/src/subscription.rs:84-112`, `:1571-1577` | 작음 | 아래 DB · ADR |
| DB 제약 `agent.subscription_harness` | `CHECK (… IN ('claude_code', 'codex'))` — `server/Migrations/089_agent_invocation_scope.sql:31-32` | 중간(새 migration. 기존 파일은 못 고쳐요) | 공개 API · DB 계약이라 Accepted ADR이 머지 조건(ADR-0100) |
| 별칭 등록 API의 오류 · 공개 계약 | `"harness must be claude_code or codex"` — `personal_agents.rs:144-145`; OpenAPI enum — `docs/api/openapi.yaml:22098`, `:24499` | 작음 | 같은 ADR |
| 별칭의 하네스와 서명한 도구의 짝 | `claude_code` ↔ Claude로 판정되는 도구, `codex` ↔ Claude로 판정되지 않는 도구 — `work_spawns.rs:434-438`. 판정이 「Claude인가 아닌가」 하나라, 하네스가 셋 이상이 되면 짝을 도구마다 따로 적어야 해요 | 중간(주인의 맥에 무엇을 띄우는지 정하는 불변식이라 음성 · 양성 시험과 보안 검수가 따라요) | 같은 ADR + 보안 검수 |
| 도구 프로필 심기 | `claude` · `codex` · `opencode` · `shell`만 심어요 — `029_work_tool_profile.sql:121-137`. 새 도구 키가 없으면 C7 검사에서 거절 | 중간(새 migration: 심기 함수 + 기존 워크스페이스 채우기) | 같은 ADR |
| 하네스 기본값을 `claude_code`로 보는 질의 | `server-rust/crates/momo-agent/src/welcome.rs:469`, `server-rust/crates/momo-messaging/src/hosted_inbox.rs:359` | 작음(다시 읽고 맞추기) | 없음 |
| 작업 요청 카드의 하네스 목록 | `claude` · `codex` — `server-rust/crates/momo-agent/src/card_suggest.rs:129` | 작음(넣을지 말지부터 정함) | 제품 결정 |
| 공유 요약의 하네스 제약 | `grok`은 있고 `antigravity`는 없음 — `server/Migrations/114_work_session_share.sql:83` | 작음(쓸 때만) | 없음 |

**(나) 실행 자리가 도구를 모는 방식(`momo-workd`)**

| 곳 | 지금 | 크기 | 막는 것 |
|---|---|---|---|
| 어댑터 닫힌 목록 `AdapterKind`와 어댑터마다의 이름 · 고정 모드 · 격리 환경 · `session/new` 값 · 프로젝트 설정 거절 · 로그인 자리 준비 | Claude · Codex 둘 — `policy.rs:255-300`, `config.rs:249-260` | **큼** | §4.2의 조건을 실제 바이너리로 재는 일(Codex의 `codex_isolation_real.rs` 같은 실측), 독립 보안 검수, **ADR-0188 증보**(D6 「원격 spawn은 ACP 권한 다리가 있는 도구만」의 입장 기록) |
| 거절 라벨 · 방의 한 줄 | 라벨은 `policy.rs:215-250`, 방의 줄은 `work_notice.rs:99-140` | 작음 | 위 증보 |
| 계정 프로필(원격 작업의 계정) | `profile.rs`가 하네스별 폴더를 다뤄요 — `profile.rs:13-26` | 중간 | ADR-0191 쪽 결정 |

**(다) 맥 앱의 허용 목록과 감지**

| 곳 | 지금 | 크기 | 막는 것 |
|---|---|---|---|
| 실행 자리 허용 목록을 만드는 표 `ADAPTERS` | `("claude", "claude", "claude-agent-acp")` · `("codex", "codex", "codex-acp")` — `uxui:…/work_host.rs:61-67` | 중간. 두 도구의 입구는 **본체 + 하위 명령**(`grok agent stdio`, `agy acp`)이라, 지금 실행 파일 경로만 쓰는 `build_config`(`:396-428`)가 인자도 써야 해요. 실행 자리 쪽 `ToolEntry.args`는 이미 있어요(`config.rs:257-260`) | (나)의 증보가 먼저 |
| 허용 목록을 다시 맞추기 | 등록 때 한 번만 만들어요(`work_host.rs:1126`). 나중에 깐 어댑터는 다시 등록해야 들어가요 | 중간 | D24 5번 「실행 자리 다시 맞추기」의 구현 |
| 「내 도구」 감지 목록 | 로그인 상태 명령은 `claude` · `codex` 둘, 설치만 보는 목록은 `grok` · `gemini` — `uxui:clients/desktop/src-tauri/src/harness_status.rs:60-91` | 작음 | ADR-0228 증보(Proposed)가 넷째를 「설치만」으로, 로그인 명령 목록을 「정확히 둘」로 시험으로 잠그게 정했어요(A2 · A7). 넓히려면 그 증보를 다시 고쳐요 |
| 온보딩 모델 · 별칭 창 · 코어의 하네스 이름 | 설치만 보는 줄에는 연결 단추가 없음 — `uxui:…/localAgentStage.ts:104` 이하; 하네스 → 도구 키 `uxui:…/personalAgentCall.ts:133-136`; 사람 말 이름 `uxui:…/personalAgentCalling.ts:44-49`; 등록 오류 문구가 두 어댑터만 말함 `uxui:…/thisMacHost.ts:176` | 작음(곳마다) · 화면 문구는 일곱 언어 사전 키 | 시안(O4 · O4c · O4e)이 「찾기 · 안내 · 복사까지」로 그려져 있어 새 시안이 필요해요 |

### 4.4 같은 도구를 부르는 이름이 셋

- 「내 도구」 식별자: `grok` · `antigravity`(ADR-0228 증보 A2 · A3).
- 개발 접근 토큰의 표시용 도구 값 제안: `grok_build` · `antigravity`(ADR-0216 F-37 · 「`token_dev_tool_ck` 확장 [권장]」).
- 공유 요약 제약: `grok`(`114_work_session_share.sql:83`).
- 실행 파일: `grok` · `agy`.

개인 에이전트의 하네스 값(`agent.subscription_harness`)을 넓힐 때 어느 꼴을 쓸지는 정해지지 않았어요. 이 글은 고르지 않아요.

## 5. 결론과 필요한 결정 문서

**고른 것: 「이번에는 둘(Claude Code · Codex), 나머지 둘은 찾기와 안내까지」.** 이미 적힌 결정과 같아요(ADR-0193 결재 2026-12-10 「Grok Build · Antigravity는 이번 승격에 찾기 · 안내 · 복사까지」, D24 끝 줄, ADR-0228 증보).

까닭:

1. 두 도구 모두 ACP 입구가 있어 길 자체는 같아요(§4.1). 「다른 길」(예: 터미널 칸에서만 쓰기)을 새로 만들 까닭은 찾지 못했어요.
2. 그러나 실행 자리 쪽 일이 **큼**이고, 막는 것이 코드가 아니라 **실측 · 보안 검수 · ADR-0188 증보**예요(§4.2 · §4.3 나). 서버 쪽은 공개 API · DB 계약이라 Accepted ADR과 새 migration이 머지 조건이에요(§4.3 가).
3. 지금 되는 두 도구조차 「연결됨」 뒤의 첫 부름 조건(C1 ~ C8)을 온보딩이 보지 않아요(§2.1). 이번 승격의 몫은 이 두 도구로 D24의 남은 걸음 판정과 등록 단추를 먼저 세우는 것이에요.

넷 모두로 넓힐 때 필요한 결정 문서:

- **ADR-0188 증보** — Grok Build · Antigravity ACP 어댑터의 입장(권한 다리 · 고정 모드 · 격리 · 로그인 자리 · 프로세스 정리)과 실측 기록.
- **ADR-0193 D4 · ADR-0198 증보 1 D7 증보** — 개인 에이전트 하네스 값 목록, 하네스 ↔ 도구 짝, 새 migration(제약 · 도구 프로필 심기).
- **ADR-0228 증보 고침** — 넷째(와 셋째)를 「설치만」에서 「연결까지」로, 로그인 상태 명령을 더할지.
- 필요하면 **ADR-0191**(원격 작업의 계정 프로필)과 **ADR-0190**(터미널 칸 목록).

## 6. 어긋남 · 따로 볼 것

이 칸은 고치지 않아요. 구현 칸 · planner가 볼 자리만 적어요.

1. **「연결됨」은 별칭 하나로 서요.** C1 ~ C8을 보지 않아요(`uxui:…/FirstAgentStage.tsx:321-327`). D24가 정한 판정이 이 커밋에 아직 없어요.
2. **막힘 판정이 다른 스위치를 봐요.** 연결 장은 구독 에이전트 설정(`subscriptionAgentsEnabled`)이 꺼지면 「이 서버에서는 개인 도구를 연결할 수 없어요」로 막지만(`uxui:…/FirstAgentStage.tsx:224-225`), 서버의 개인 에이전트 길은 그 설정(운영자의 `MOMO_SUBSCRIPTION_AGENTS_ENABLED`, `server-rust/bins/momo-server/src/config.rs:1383`)을 스위치로 쓰지 않는다고 적었어요(`personal_agents.rs:33-35`). 반대로 실제로 부름을 막는 서명 요구 값(C1)은 연결 장이 보지 않아요.
3. **서명 요구가 꺼진 서버**에서는 별칭 · 「연결됨」까지 되고 모든 부름이 「이 서버는 아직 내 맥으로 보내는 호출을 받지 않아요.」로 끝나요(C1).
4. **도구 프로필이 꺼지면** 「보낼 내용이 올바르지 않아…」로 보여요(`uxui:…/personalAgentCall.ts:90-95`이 `spawn_tool_invalid`를 글 오류와 한 줄로 묶어요).
5. **질문용 폴더를 아직 알리지 않은 맥**(등록 직후 첫 신호 전 등)은 「연결된 내 맥을 찾지 못했어요…」로 보여요(`uxui:…/personalAgentCalling.ts:111-128`).
6. **실행 자리의 거절은 이유 없이 한 줄**이에요. 허용 목록에 없음 · 기기 뿌리 없음 · 어댑터 시작 실패가 모두 「맥에서 작업을 시작하지 못했어요」예요(`work_notice.rs:112`, `:138`).
7. **분류 대기**(409 `classification_pending`)에 앱 문장이 없어 기본 문장으로 떨어져요(`uxui:…/personalAgentCall.ts:67-110`).
8. 브라우저 입력창 줄 「웹에서는 메시지만 보내져요…」가 사전 키가 아닌 글이에요(`uxui:…/personalAgentCalling.ts:177`).
9. **허용 목록은 등록 때 한 번**만 만들어져요(`uxui:…/work_host.rs:1126`). 어댑터를 나중에 깔면 다시 등록해야 해요(D24 5번).
10. **하네스 ↔ 도구 짝**은 지금 「Claude인가 아닌가」 한 가지로 갈라요(`work_spawns.rs:434-438`). 하네스를 넓히는 칸은 이 짝을 도구마다 명시하고 음성 대조(다른 도구로 서명한 부름이 거절됨)를 함께 둬야 해요.

## 7. 사람의 실제 설정 · 로그인 · 구독을 건드리지 않았어요

- 돌린 명령은 이것뿐이에요(모두 읽기 전용 도움말 · 판 · 위치): `command -v`(grok · agy · claude · codex · claude-agent-acp · codex-acp), `grok` 링크의 `ls -la`, `grok --help`, `grok --version`, `grok help`, `grok agent --help`, `grok agent stdio --help`, `agy --help`, `agy --version`, `agy help acp`.
- 돌리지 않은 것: 로그인 · 로그아웃 · 로그인 상태 명령, `claude` · `codex` 본체, 어떤 ACP 서버의 시작(`grok agent stdio` · `agy acp` 자체), 업데이트 · 설치.
- 열지 않은 것: `~/.grok` · `~/.gemini` · `~/.claude` · `~/.codex` 같은 설정 폴더.
- 도움말 명령이 도구 쪽에 기록 파일을 남기는지는 확인하지 않았어요.

## 8. 못 본 것

- 맥 앱을 띄우지 않았고, 실제 어댑터 · 실제 로그인으로 첫 부름을 하지 않았어요(§3).
- 서버 · 실행 자리 PG 시험은 이 칸에서 돌리지 않았어요(§3, planner가 돌려요). 새 작업 요청을 실제 `momo-workd`가 끝까지 도는 시험은 찾지 못했어요(§3 이음매).
- 답 글이 스레드 줄 본문으로 서는 방식(§2.2).
- Grok Build · Antigravity의 ACP 왕복과 §4.2의 모든 칸.
- 실행 자리가 서명을 요구하는데 뿌리가 아직 없는 순간(C2)이 실제로 생기는지.
- Homebrew 밖에서 깐 `agy`, `~/.grok` 밖에서 깐 `grok`의 실행 파일 위치(ADR-0228 증보의 미확인과 같아요).
