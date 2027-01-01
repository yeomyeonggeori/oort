# ADR-0216: 명령줄·AI 도구 접근 — 사람 개발자 토큰, 별도 사람 MCP, `oort` CLI (브라우저 승인 먼저, 장치 코드는 SSH용 후속)

- Status: **Accepted** (2026-10-27, owner 결정 「권장대로 해봐」 — #4617 이슈 코멘트 2026-10-27). 아래 「owner 결정 5개」가 그 권장안이에요. 이 ADR이 새로 정한 것(planner 재량)은 끝의 「결재 기록」 표에 모두 적었어요. 문서만 바꾸는 PR이고, 구현은 이 ADR을 정본으로 인용하는 이슈들(#4660·#4661·#4662·#4663)의 몫이에요.
- [ADR-0251](0251-consent-before-sending-to-ai-companies.md) (Accepted, #8177) · 사람 MCP의 읽기 범위는 그대로예요. 개발자 열쇠로 전송을 허락할 수 없어요.
- 증보: **2026-11-14 (#5787) — 두 문이 `clientInfo`의 모르는 키를 받고 읽지 않아요** (owner 2026-11-14 승인: QA 제안서 7번 「Claude Code가 직접 붙게 서버 검사 풀기」). 파일 끝 「증보 (#5787)」 절.
- 증보: **2026-12-10 (#6694) — 모든 멤버에게 열기(게스트는 읽기만), 연결마다의 범위와 관리자 상한, 도구 넓히기(검색 · 반응 · 새 DM · 읽음 · 멤버 보기 · 업무), 설치 돕기** (owner 2026-12-10 결정, Accepted 2026-12-11 — 독립 설계(보안) 검수 Blocker 0 · High 0, 채택됨 — 구현 칸의 머지 조건이 충족됨). **본문의 「소유자 · 관리자 기본」(O2)을 뒤집고, 「게스트는 어떤 값에서도 못 쓴다」(D3), 닫힌 표와 범위 목록(D4), 「이 ADR이 열지 않는 것」을 고쳐요.** 파일 끝 「증보 2026-12-10 (#6694)」 절.
- 증보: **2026-12-10 (#6744) — D12와 에이전트 문의 도구 표지 · OAuth 연결의 시작점** (Accepted 2026-12-11, `#6821` — 독립 설계(보안) 검수 Blocker 0 · High 0, 채택됨 — 구현 칸의 머지 조건이 충족됨). D12 · #6694 증보의 「에이전트 문은 그대로」 문장과 [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 11(OAuth 연결 목록의 읽기 전용 표지 · 사람이 만드는 기다리는 OAuth 연결)의 관계를 적어요. 사람용 문은 바뀌지 않아요. 파일 끝 「증보 2026-12-10 (#6744)」 절.
- 증보 포인터: **2026-12-15 (#7504, Accepted 2026-12-15 owner 승인)** — [ADR-0162 증보 17](0162-external-agent-reception-agent-port.md#team-channel-quick-add)의 팀 바깥 연결 채널 빠른 추가 읽기 · 승인은 앱의 완전 사람 세션(`FullPersonSession`) 전용이에요. 사람 개발자 토큰 · CLI(D4 · R3)에는 계속 닫혀 있어요(403, 표 확장 0). 본문은 바꾸지 않았어요.
- 증보 포인터: **2026-12-15 (#7519, `LA-E0`, Accepted 2026-12-15 owner 승인)** — [ADR-0204 증보 8](0204-phone-notifications-v2.md#live-activity-my-work)의 내 작업 실시간 표시(iOS Live Activity) 등록 · 조회 · 해제는 앱의 완전 사람 세션(`FullPersonSession`) 전용이에요. 사람 개발자 토큰 · CLI(D4 · R3)에는 계속 닫혀 있어요(403, 표 확장 0). 본문은 바꾸지 않았어요.
- 증보 포인터: **2026-12-22 (#8065, Accepted, 독립 보안 검수 r1 PASS)** — [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 「맡긴 일에서 생기는 업무」 K5가 새 범위 `dev:work:report`(「업무 보기」가 함께 있어야 함 · 게스트의 연결에는 없음)와 닫힌 표의 새 줄 L20 `POST …/work-items/{number}/report` 하나, 도구 셋(`oort_me_work_start` · `_report` · `_link`)을 열어요. 내가 담당인 업무에 한해 **예정 ↔ 진행 중 · 한 줄 보고(진행 기록과 다른 표) · 바깥 링크 붙이기**가 열려요. 증보 「하지 않는 것」 가운데 링크 붙이기만 바뀌고, 진행 기록 읽기 · 쓰기, 담당 바꾸기, 다시 열기, 남의 업무는 계속 닫혀 있어요. 이미 발급한 연결은 넓어지지 않아요(D16). 개발자 토큰으로 쓴 글이 에이전트를 불러도 업무는 저절로 생기지 않아요. I-3의 닫힌 표는 L20까지가 돼요. 업무 응답(L15 ~ L18 · L20)의 제목 가운데 **채널 글에서 온 것**은 `dev:messages:read`가 지금 통하는 연결에만 줘요(D15 표의 「업무 보기」에는 함께 있어야 하는 범위가 없어서예요). 본문은 바꾸지 않았어요.
- 증보 포인터: **2026-12-22 (#8111, Accepted owner 2026-12-22 — 독립 보안 검수 뒤 구현 시작)** — [ADR-0236](0236-projects-and-work-flow.md) D8 · D9가 연결을 **프로젝트 하나로 좁히는 길**을 열어요. D14의 다섯째 겹(채널 한정)과 나란한 한정이고 둘을 함께 쓰지 못해요. 이 연결에는 업무 범위만 담고(D15), 그 프로젝트의 업무만 보여요(I-4). 거꾸로 그 프로젝트로 좁히지 않은 연결에는 프로젝트 업무가 모두 404예요. 브라우저 승인 화면에서는 사람이 프로젝트와 도구 종류를 함께 골라요(D6 — 지금은 도구 종류가 늘 `cli`예요). 연결 관리 화면(증보 D25)은 그대로이고, 주인이 아닌 관리자에게는 「한정 있음」까지만 보여요. 닫힌 표(D17 · I-3)에 쥐기 · 넘기기 두 줄이 `dev:work:report`로 더해져요. 프로젝트가 주인인 업무는 연결로 닫지 못하고(D19 · I-14), 연결이 만든 것은 사람이 앱에서 받기 전까지 제안이에요. 사람 확인 · 흐름 · 멤버 · 우선순위 · 담당은 연결에 닫혀 있어요. 이미 발급한 연결은 넓어지지 않아요. 본문은 바꾸지 않았어요.
- 증보 포인터: **2026-12-22 (#8135, Accepted)** — [ADR-0236 증보](0236-projects-and-work-flow.md#display-only) 「표시만」 프로젝트에 따라 새 범위 `dev:work:terminal`과 닫힌 표의 줄 하나가 더해져요. 프로젝트로 좁힌 연결에만 담고, 사람이 터미널에서 정한 것을 「에이전트 보고」로 알리는 데만 써요. 사람의 허락으로 치지 않는 것(I-8)은 그대로예요. 구현(WV-13) 전에는 지금 동작 그대로예요.
- 증보: **2026-12-25 (#8080) — 저장소마다 자기 연결** (**Accepted** 2026-12-25 — 화면은 owner 확정, 설계의 독립 보안 검수 지적은 모두 고침). 한 컴퓨터가 폴더마다 다른 연결을 써요. **D10의 열쇠 · `OORT_TOKEN`의 차례 · `oort mcp`의 뜻, D11의 「앱 리소스」, D30 3의 「처음 값」을 고쳐요.** 서버의 답에는 연결의 주인만 보는 칸 하나를 더해요. 짝은 [ADR-0190](0190-local-terminal-lane.md) 증보 2026-12-25(앱이 대신 돌리는 명령)예요. 파일 끝 「증보 2026-12-25」 절.
- 증보 포인터: **2026-12-30 (#8091, Accepted 2026-12-31)** — [ADR-0250](0250-project-running-tools-and-records.md) D12에서 D17 · D20의 L4~5 · L7 · L9로 글과 답글, 받은함, 검색 결과를 줄 때 넘김 카드와 참조를 빼요.
- Date: 2026-10-27
- Deciders: 성재
- 기안: Sonnet 5.5 엔진 워커 (#4617)
- 독립 보안 검수: r1 판정 FAIL(Blocker 0 · High 5 · Medium 17 · Low 9) → High 5개를 고친 뒤 같은 검수자가 고친 부분만 1회 확인해 **High 5개 모두 해소, 새 Blocker·High 없음**. 이 ADR의 첫 커밋(WIP)이 검수 대상 그대로의 판이에요. 자세한 것은 끝의 「결재 기록」에 있어요.
- 근거 결정
  - owner 2026-10-26: 「…왜냐면 나중에는 cli에서도 oort를 제어 가능해야하니까.」 (#4617)
  - owner 2026-10-27: 「터미널에서 oort를 통해 요청하거나 메시지를 남기거나 조회할 수 있는 MCP적인 부분도 되어야 해. 토큰 발급 프로세스도 UX를 고려해서.」 (#4660~#4663의 근거 인용)
  - owner 2026-10-27 「권장대로 해봐」 — planner가 #4617에 올린 권장안 다섯 가지를 그대로 정했어요. 아래 표가 그 다섯 가지예요.
- 관계: ADR-0100(공개 API·보안 경계·DB 계약은 Accepted ADR이 머지 조건) · ADR-0162(Agent Port·OAuth 서버. 이 ADR은 Agent Port를 바꾸지 않고, 증보 1의 OAuth 서버를 「사람 주체」로 확장하는 일은 체크리스트로 넘겨요) · ADR-0173(외부 도구는 generic 에이전트 자격으로 붙는다는 문장을 **개인 개발자 도구에 한해** 좁혀요 — F12) · ADR-0180과 증보(기기 연결. 8자 코드의 문자 집합·MAC·시도 예산 C2·C3·C6만 후속 장치 코드에서 빌려요) · ADR-0186(승인 카드. 개발자 토큰은 구조 변경을 하지 않으므로 우회가 아니에요. `propose`는 ADR-0186 증보 #4659를 따르고 이 ADR은 규칙을 정하지 않아요) · ADR-0190 D3-h(Claude Code 등록 실측 — F10) · ADR-0195(패스키. 재인증 선례 D-8, 교환권 D-7) · ADR-0198 D1·D7(하네스는 멤버가 아니라 「내 도구」) · ADR-0200 증보 4(`agent_port.call` 진단 기록의 모양) · ADR-0214(보안 주장은 시험이 없으면 공개하지 않는다) · ADR-0215(비밀번호 변경·재설정이 세션을 끝낸다 F7, refresh 재사용 F15)
- 번호 확인 [V, 2026-10-27, 이 브랜치를 처음 push하기 전과 PR 직전 두 번]: `origin/main`·`track/engine`·`track/uxui`를 포함한 다른 원격 브랜치 927개 전부의 `docs/adr/`에 0216이 없고, 열린 이슈·PR의 제목·본문·브랜치 이름에도 0216이 없다. 번호만 예약된 것은 0207(#4512)·0209(#4240의 「멀티 계정」)·0211(#4238)·0212(#4239)·0213(#4240)이고 파일은 아직 없다. 이 ADR은 **0216**만 쓴다. 특히 0212(#4239, 외부 에이전트 연결 요청)와 겹치는 곳은 D12에서 경계만 적고 내용을 가져오지 않았다.
- 표기: [V] 이번에 코드·문서를 직접 열어 확인 · [S] 조사 요약을 옮겼고 이 PR에서 1차 문서를 다시 열지 못함 · **[권장]** planner 재량으로 정한 결정 · `runtime-unverified` 실행해 보지 않음. 이 PR은 문서만 바꾸고 어떤 시험도 새로 돌리지 않았다. 코드 사실은 track/engine `16ad74731`을 읽어 얻었다.
- 용어: **개발자 토큰**은 이 ADR이 만드는 자격 종류(사람 개발자 토큰)다. **카드 토큰**은 설정 카드에서 만들어 한 번 보여 주는 개발자 토큰, **로그인 세션**은 `oort login`(또는 OAuth)으로 받은 access+refresh 한 계보다. **개발자 문**은 개발자 토큰이 닿는 두 표면(닫힌 REST 목록 + 사람 MCP)이다. **사람 MCP**는 `/v1/mcp/me`다. **계보**(lineage)는 ADR-0215의 용어, 한 번의 로그인이 낳은 토큰 묶음(`token.session_id`)이다.

## owner 결정 5개 (이 ADR의 전제)

| # | 결정 (2026-10-27 「권장대로 해봐」) | 이 ADR에서 |
|---|---|---|
| O1 | 정체성: 개발자 도구(CLI·Claude Code·Codex)는 **사람 개발자 토큰**, 동료·자동화(planner·CI)는 **에이전트** | D1 |
| O2 | 「명령줄·AI 도구 접근」은 **owner·admin 기본 켜짐**, 멤버는 관리자가 켜 줘요 | D3 |
| O3 | 로그인은 **브라우저 승인이 먼저**, 장치 코드는 SSH용 후속 | D6 |
| O4 | 토큰은 **기본 30일·최대 90일**, 한 번만 보여 주고, 마지막 사용을 표시하고, CLI 세션은 자동 갱신 | D2·D9 |
| O5 | 메시지 쓰기는 **즉시 전송**이고 「명령줄에서」 표식과 「읽기만」 프리셋을 둬요 | D8 |

> 증보 2026-12-10 (#6694): O2는 「모든 멤버가 기본, 게스트는 읽기만」으로 바뀌었어요. 파일 끝 증보의 D13 · D29를 읽어요.

## 맥락

oort는 에이전트가 1급 멤버인 메신저예요. Claude Code·Codex 같은 AI 도구나 사람이 터미널에서 oort를 조회하고, 메시지를 남기고, 요청(에이전트 멘션)할 수 있어야 한다는 요구가 두 번 들어왔어요. 지금 닿는 길은 둘뿐이고 둘 다 이 요구를 채우지 못해요.

1. **Agent Port MCP**(ADR-0162): 에이전트 멤버의 문이에요. 관리자가 에이전트를 만들고 연결 값을 붙여넣어요. 사람 세션 JWT는 들어오지 못해요(F1).
2. **데스크탑의 MCP 등록**(ADR-0190 D3-h): Claude Code에 Agent Port를 등록해 주는 길이에요. ADR-0198 증보 1이 기본 끔으로 돌렸고(하네스는 멤버가 아니라 「내 도구」), 비밀이 argv로 가는 모양이 실측돼 있어요(F10).

빈칸은 **사람 본인 이름으로 쓰는, 범위가 좁고 목록·폐기가 되는 자격**과 그것을 쓰는 CLI·MCP예요. 사람 세션으로 REST를 직접 부를 수는 있지만 15분짜리 JWT에 범위·목록·폐기가 없고(F4), ADR-0101이 없애려던 「도구가 사람 계정으로 섞이는」 모양이에요. 그래서 새 자격 종류를 만들어요. 새 자격 종류는 공개 API이자 보안 경계라서 이 ADR이 머지 조건이에요(ADR-0100).

### 지금 있는 것 [V, track/engine `16ad74731`]

| # | 사실 | 근거 |
|---|---|---|
| F1 | Agent Port 인증은 `momo_agent_v1.<워크스페이스 id>.<비밀>` 봉투, pairing 값, 켜져 있을 때의 hosted OAuth access 셋만 받는다. 사람 세션 JWT는 `invalid_token`이다 | `bins/momo-server/src/auth.rs:244-277`, `crates/momo-auth/src/agent_bearer.rs:40` |
| F2 | Agent Port 도구는 13개다. 범위는 연결 승인 ∩ 토큰 범위 ∩ 서버 capability의 교집합이다. `oort_action_propose`는 lease `handle`이 필수다 | `crates/momo-mcp/src/tools.rs:74-102`, `:808-810` |
| F3 | generic 에이전트 자격이 닿는 REST는 `required_agent_scope` 표(기본은 거절)뿐이다: 메시지 쓰기·히스토리·스레드 읽기, 자기 메시지 이어쓰기(`PATCH …/messages/{id}`), 작업 제어 요청(`POST …/work-controls`), 게이트웨이 콜백 | `crates/momo-auth/src/agent_scope.rs:84-222` |
| F4 | 사람 세션은 access 15분·refresh 30일, 기본 범위는 `messages:write messages:read`뿐이다. 사람 라우트는 역할·멤버십으로 가르고 범위 검사는 몇 곳뿐이라, 사람 세션에 「범위 고르기」를 얹으면 UI가 아니라 새 강제 계층이 필요하다 | `crates/momo-auth/src/issue.rs:23-25`, `routes/auth_routes.rs:167` |
| F5 | `token` 표: `token_kind`는 `session`·`agent_bearer`·`delegation`·`invite`, `token_hash` 유일, `scopes`·`label`·`last_used_at`·`expires_at`·`revoked_at`가 있다. 비밀번호 변경·재설정이 쓰는 멤버 전체 폐기 SQL(`revoke_member_session_tokens`)은 **`kind = 'session'`만 잡는다**. 정지·제거·탈퇴가 쓰는 `revoke_member_tokens_in_tx`는 kind를 가리지 않는다 | `server/Migrations/001_init.sql:331-352`, `crates/momo-auth/src/token_store.rs:466-472`, `crates/momo-settings/src/workspace.rs:428-452` |
| F6 | 메시지 전송 요청은 본문 말고도 `props`(문자열 평면 맵)·`type`·`runId`·`attachmentIds`·`routing`·`signature`·`stream`·`harnessRefine`·`apps`를 받는다 | `bins/momo-server/src/dto.rs:297-395` |
| F7 | OAuth 서버(ADR-0162 증보 1)는 flag로 닫혀 있고, 동의가 hosted 연결의 전용 에이전트 멤버에 결속된다(주체가 사람이 아니다). 리디렉트는 운영자 허용목록과 **문자열 정확 일치**이고 루프백은 `http://127.0.0.1:<포트>`를 포트까지 등록해야 한다. DCR·CIMD는 광고하지도 구현하지도 않는다 | `bins/momo-server/src/config.rs:787`, `crates/momo-mcp/src/oauth.rs:161`, ADR-0162 증보 1 A1·A2·A4 |
| F8 | 기기 연결(ADR-0180)과 증보(8자 코드, 문자 집합 C2, 키 있는 MAC C3, 실패 예산 C6)는 Accepted이고 구현 #4594는 열려 있다 | `docs/adr/0180-device-link-qr-token.md` |
| F9 | 비밀번호 변경·재설정은 `revoke_member_session_tokens`(토큰)와 `end_member_sessions_in_tx`(푸시·기기 키·예약 메시지)를 한 트랜잭션에서 부른다. 정지·제거·탈퇴는 `revoke_member_tokens_in_tx`(F5)로 토큰을 끝낸다. `end_member_sessions_in_tx` 자체는 토큰을 폐기하지 않는다. 「관리자가 멤버의 세션을 끝내는」 경로는 지금 코드에 없다(`RevocationCause` 7종에도 없다) | `crates/momo-auth/src/owner_claim.rs:194`, `:365`, `bins/momo-server/src/session_end.rs:98-115`, `crates/momo-settings/src/membership_lifecycle.rs:451`, `:501`, `bins/momo-server/src/routes/workspaces.rs:348` |
| F10 | 데스크탑 `aiConnect.ts`는 Agent Port용 `--header "Authorization: Bearer <값>"` 한 줄(argv 노출)을 짓는다. ADR-0190 D3-h 실측: `claude mcp add`는 값을 argv로만 받고, `${VAR}`는 글자 그대로 저장돼 **실행 환경에서** 풀리며, `headersHelper`는 저장은 되지만 실행·출력 계약은 확인하지 못했다. Codex는 `--bearer-token-env-var`로 환경 변수 **이름**만 쓴다 | `packages/momo-core/src/features/onboarding/aiConnect.ts:193-215`, `docs/adr/0190-local-terminal-lane.md` D3-h 표 |
| F11 | ADR-0198 D1·D7: 하네스(Claude Code·Codex)는 멤버가 아니라 「내 도구」다. 「Agent Port를 구독 에이전트의 레인 A로 쓰는 계획은 여기서 끝난다」. `token_kind='delegation'`은 스키마에만 있고 코드 사용이 0이다(ADR-0101 Phase 2) | `docs/adr/0198-…md` D1·D7, `001_init.sql:23` |
| F12 | ADR-0173(2026-08-28)은 「외부 도구(Claude Code·CI)는 사람 세션이 아니라 generic agent credential로 붙는 것이 제품 정체성과 맞다」고 적었다 | `docs/adr/0173-external-tool-message-read.md` 맥락 |
| F13 | `scripts/oort`는 이미 있는 **운영자용 bash CLI**(doctor·status·logs·upgrade·backup·restore·member)다. 문서는 늘 `scripts/oort …`로 부르고 PATH 설치 안내는 없다. `server-rust`에 `clap`·`keyring` 의존은 아직 없다 | `scripts/oort:1-45`, `docs/SELF_HOST.md` 919-924행, `server-rust/Cargo.lock` |
| F14 | Agent Port 속도 제한은 토큰당 분당 240·에이전트당 분당 480이고, 인증 tx 안에서 `auth.agent_bearer.used` 감사와 `last_used_at` 갱신이 원자적으로 일어난다. `agent_port.call`은 진단용이고 시간당 240행 상한이 있다 | `config.rs:815-816`, `auth.rs:234-243`, ADR-0200 증보 4 A1·A4 |
| F15 | Agent Port로 제안할 수 있는 행동은 9종이다(`invite.create`·`channel.create`·`channel.member.add`·`agent.rename`·`hosted.channels.grant`·`workspace.settings.update`·`agent.profile.update`·`agent.invite`·`member.avatar.set`). `workspace.memory/unfurl/work_tier.update`와 `plugin.install`은 팀 AI 전용이고 `member.role.set`·`webhook.create`는 미실행이다 | `crates/momo-mcp/src/tools.rs:501-511`, `crates/momo-agent/src/actions.rs:243-262` |
| F16 | 공용 「최근 재인증」 장치(재인증 증명을 세션에 남겨 재사용하는 것)는 코드에 없다. 본인 비밀번호 변경 라우트가 현재 비밀번호를 본문으로 받는 것이 현행 패턴이다 | `routes/password.rs`, ADR-0215 F7 |
| F17 | `GET /v1/workspaces/{ws}/inbox`의 응답은 `items`·`nextCursor`·`unreadCount`와, 첫 쪽에 한해 `approvalsPending`(승인 카드 최대 20개: `channelId`·`runId`·`requestedBy`·`actionType`·`payload` 전체)이다. 승인 목록은 멤버십만 조인하고 `unreadCount`는 보이는 전체 항목 수다. 도메인 함수는 `list_inbox_in_tx`·`inbox_unread_count_in_tx`다 | `bins/momo-server/src/routes/inbox.rs:193-261`, `bins/momo-server/src/dto.rs:5357-5377`, `crates/momo-messaging/src/inbox.rs:241`, `:342` |
| F18 | OpenAPI(`openapi.yaml`)에 없는 연산 28개가 `docs/api/openapi.undocumented-allowlist.json`에 따로 적혀 있고, 그중 승인 결정 `POST /v1/agent-runs/{run}/approval-decisions` 같은 것은 라우터에 마운트돼 있다. 기존 `required_agent_scope`는 라우터가 확정한 템플릿이 아니라 원시 경로의 세그먼트 모양으로 맞춘다 | `docs/api/openapi.undocumented-allowlist.json`, `bins/momo-server/src/lib.rs:1812`, `crates/momo-auth/src/agent_scope.rs:84-93` |

### 업계 조사 [S — 2026-10-27 조사 요약을 옮김, 이 PR에서 1차 문서를 다시 열지 않았다]

| 대상 | 요지 | 영향 |
|---|---|---|
| GitHub | `gh auth login`은 웹 흐름(장치 코드 8자·900초). 세분화 PAT는 소유자 1곳·저장소·세부 권한·**기본 30일**·한 번만 표시 (https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) | D2·D6 |
| Stripe | 관리자 「MCP and CLI access」 모드별 토글. CLI 로그인은 터미널 페어링 코드를 Dashboard에서 확인. 자격은 OS 보안 저장소에 두고 자동 갱신. 라이브 키는 한 번만 표시 (https://docs.stripe.com/mcp , https://docs.stripe.com/cli/login) | D3·D10 |
| Slack · Linear · Notion | 대화형 MCP는 **사람 본인 권한**으로 동작하고 자율 에이전트(봇·`actor=app`)는 따로 다룬다. Linear는 `/readonly` 변형을 둔다. Notion은 관리자가 클라이언트를 제한한다 (https://docs.slack.dev/ai/slack-mcp-server , https://linear.app/docs/mcp , https://developers.notion.com/docs/mcp) | D1·D3·D8 |
| Atlassian | API 토큰 방식은 **조직 관리자가 켜야** 쓸 수 있다 (https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server) | D3 |
| Vercel | `vercel login`은 장치 흐름(RFC 8628)만 남겼다. MCP는 연결마다 명시 동의로 혼동된 대리인을 막는다 (https://vercel.com/changelog/new-vercel-cli-login-flow) | D6 |
| MCP 인가 스펙 2026-07-28 | OAuth 2.1·PKCE, 보호 리소스 메타데이터(RFC 9728), `resource`(RFC 8707)와 audience 검증, `iss`(RFC 9207) 검증. 등록 우선순위는 사전 등록 → CIMD → DCR(deprecated). stdio는 인가 스펙 대신 환경에서 자격을 읽는다 (https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) | D5·D6 |
| Claude Code | `claude mcp add --transport http`, 정적 헤더·`headersHelper`·`.mcp.json`의 `${VAR}`. 네이티브 OAuth는 CIMD 클라이언트와 `localhost` **임의 포트** 루프백. 장치 코드는 없다 (https://code.claude.com/docs/en/mcp) | D6·D10 |
| Codex | `codex mcp add`, `bearer_token_env_var`·`http_headers_helper`, 콜백 `127.0.0.1`(포트 고정 가능) (https://learn.chatgpt.com/docs/extend/mcp) | D10 |

읽는 법: (1) 대화형 MCP는 사람 권한으로, 자율 에이전트는 따로 — O1과 같은 방향이에요. (2) 관리자 끄개가 기본이에요 — O2와 같아요. (3) CLI 로그인은 「터미널이 코드를 보이고 이미 로그인된 곳에서 승인」으로 수렴해요 — O3의 후속 장치 코드가 이 모양이에요.

## 결정

### D1. 정체성 — 두 문, 두 자격 [owner 결정 O1]

- 개발자 도구(CLI·Claude Code·Codex·직접 쓰는 명령)는 **개발자 토큰**으로 붙어요. 행위자는 그 사람 멤버(`member.kind='human'`)이고, 효력은 사람 권한의 일부예요: 내 멤버십 ∩ 토큰 범위 ∩ 토큰의 채널 제한(D4).
- 동료·자동화(planner·CI·그록봇류)는 **에이전트 멤버 + Agent Port 또는 generic 에이전트 자격**을 그대로 써요. 이 ADR은 에이전트 쪽을 바꾸지 않아요(D12).
- 두 자격은 **서로 승격되지 않아요**. 개발자 토큰으로 Agent Port를 부를 수 없고, 에이전트 자격(`momo_agent_v1`·pairing·hosted OAuth)과 사람 세션 JWT로 사람 MCP를 부를 수 없어요. 두 문은 같은 모양의 `invalid_token` 응답을 내서 「이 문자열이 어떤 종류인가」를 알려 주지 않아요.
- `token_kind='delegation'`(에이전트가 사람을 대신)은 쓰지 않아요. 개발자 토큰은 사람 본인이 자기 의사로 만드는 **이름 붙은 자기 위임**이에요.
- ADR-0101과의 관계: ADR-0101이 없애려던 것은 「에이전트가 사람 오퍼레이터 계정으로 로그인해 행동이 섞이는 우회」예요. 개발자 토큰은 우회가 아니라 사람이 만들고, 범위가 닫혀 있고, 목록·폐기·감사가 있고, 보낸 메시지에 표식이 붙는 자격이에요(D8). 그래도 도구의 행동이 내 이름으로 나간다는 위험은 남아서 위협 T1에 적었어요. ADR-0173의 문장(F12)은 **개인 개발자 도구**에 한해 이 결정이 좁혀요. 동료·자동화는 ADR-0173 그대로예요. 하네스를 멤버로 만들지 않는 ADR-0198 D1과도 같은 방향이에요.
- **시험 의무: R1·R2**

### D2. 개발자 토큰의 종류·모양·수명 [owner 결정 O4, 접두·형태는 권장]

종류는 하나(`token_kind='dev'`)이고 **형태가 둘**이에요.

| | 카드 토큰 (`card`) | 로그인 세션 (`access` + `refresh`) |
|---|---|---|
| 만드는 곳 | 설정 › 연결 › 「명령줄·AI 도구」 카드(D6-가) | `oort login` 브라우저 승인(D6-나). 후속으로 제3자 MCP 클라이언트의 OAuth |
| 봉투 | `momo_dev_v1.<워크스페이스 id>.<비밀 43자>` | access `momo_dev_v1.…`, refresh `momo_devr_v1.<워크스페이스 id>.<비밀 43자>` |
| 보이는 때 | 만들 때 **한 번**(화면). 이후 어디서도 안 보여요 | 화면에는 안 보여요. 토큰 응답으로 CLI에만 가요 |
| 수명 | 기본 **30일**, 최대 **90일**(만들 때 고름) | access **15분**. refresh는 안 쓰면 **30일**에 끊기고(유휴), 승인 시각부터 **90일**이 절대 상한 |
| 갱신 | 없음(새로 만들고 옛것을 폐기) | CLI가 자동으로 회전해요. 옛 refresh를 다시 내면 계보 전체가 끝나요 |
| 목록의 한 줄 | 토큰 하나 | 계보 하나(「oort CLI · 기기 이름」) |
| 폐기 단위 | 토큰 | 계보(access·refresh 함께) |
| 마지막 사용 | 표시 | 표시(계보 단위) |

공통 규칙이에요.
- **봉투 전체의 해시**만 저장해요(SHA-256, 원문은 어디에도 저장하지 않아요). 같은 비밀 바이트를 다른 접두로 다시 라벨링하면 어떤 행과도 맞지 않아요. access를 refresh로(또는 반대로), 에이전트·pairing·hosted OAuth 봉투를 개발자 봉투로(또는 반대로) 바꿔 내는 방향이 모두 막혀요(ADR-0162 증보 1 A3와 같은 원리). 카드 토큰과 access는 접두가 같고 `dev_form`으로 가르는데, 둘 다 같은 개발자 문에만 닿고 서로를 만들어 내지 못해요. 조회는 해시 일치에 더해 `kind='dev'`와 `dev_form`을 함께 걸어요(개발자 문의 인증은 `card`·`access`만, 갱신 라우트는 `refresh`만). 해시와 형식 필터가 따로 막는 이중 방벽이에요.
- 접두는 기존 `momo_agent_v1`·`momo_pair_v1`·`momo_oauth_*_v1`과 같은 `momo_` 계열을 따라요. 제품 이름은 oort지만 와이어 형식의 접두를 바꾸면 파서가 깨지므로 따라가지 않아요. 식별 접두가 있어서 비밀 스캐너가 규칙 하나로 잡을 수 있어요: `momo_devr?_v1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}`. 공개 스캐너 제휴 등록은 하지 않았고 주장하지도 않아요.
- 토큰은 `Authorization` 헤더로만 받아요. 쿼리·쿠키·본문의 토큰은 인증으로 읽지 않아요(ADR-0162 D4와 같아요).
- 만료·폐기·없음·다른 워크스페이스·형식 오류는 **바이트가 같은 401**이에요(상태를 알려 주는 oracle을 만들지 않아요).
- 발급 뒤에는 범위·채널 제한·만료를 바꿀 수 없어요. 바꾸려면 새로 만들고 옛것을 폐기해요.
- 한 멤버가 살아 있는 카드 토큰 20개, 로그인 계보 10개까지 가질 수 있어요(넘으면 409 `dev_credential_limit`).
- 사람 세션 계보는 refresh를 기기 키로 묶는 모드가 기본 `observe`라서, 비밀번호 로그인(웹·데스크탑) 계보는 훔친 refresh로도 계속 갱신돼요(ADR-0215 F15). **개발자 토큰의 refresh는 그 모드와 무관하게**, 회전돼 끝난 옛 refresh가 다시 오면 즉시 계보 전체(access·refresh)를 끝내고 감사 한 줄을 남겨요. hosted OAuth(ADR-0162 A3)와 같은 규칙이에요.
- DB가 90일 상한을 직접 막아요: `kind='dev'` 행은 `expires_at`이 반드시 있고 `created_at + 90일` 이하여야 한다는 CHECK를 둬요(API 버그로도 더 긴 토큰이 생기지 않아요). 로그인 계보의 절대 상한(승인 +90일)은 회전이 새 refresh의 만료를 계보 상한으로 잘라서 지켜요.
- 개발자 토큰은 **사람 멤버만** 가질 수 있어요. 에이전트 멤버에게는 발급되지 않아요.
- **시험 의무: R2·R5·R6·R10·R21**

### D3. 누가 쓸 수 있나 — 워크스페이스 스위치 [owner 결정 O2, 세부는 권장]

설정 「명령줄·AI 도구 접근」은 값이 셋이에요: `admins`(기본) · `members` · `off`.

| 값 | 만들고 쓸 수 있는 사람 |
|---|---|
| `admins` (기본, 키가 없어도 이 값) | owner·admin |
| `members` | owner·admin·member |
| `off` | 아무도 못 해요(킬 스위치) |

- guest는 어떤 값에서도 못 해요. 에이전트 멤버도 못 해요.
- 이 규칙은 **발급할 때뿐 아니라 사용할 때도 요청마다** 평가해요. 역할이 admin에서 member로 내려가면(스위치가 `admins`일 때) 이미 만든 토큰도 다음 요청부터 거절돼요. 별도 청소를 기다리지 않아요.
- 스위치를 바꾸는 사람은 owner·admin이고, `off`와 「좁히기」(`members` → `admins`)는 **같은 트랜잭션에서 영향받는 토큰을 폐기**해요. 다시 열어도 부활하지 않아요(폐기 행은 폐기 행이에요).
- 스위치는 **사람이 쓰는 전용 라우트로만** 바꿔요. 일반 설정 갱신 경로(사람의 설정 PATCH)와 팀 AI의 `workspace.settings.update` 행동(키 두 개로 닫혀 있고, 이 ADR은 그 목록을 늘리지 않아요)으로는 바꿀 수 없어요. 에이전트가 개발자 접근을 넓히면 안 되기 때문이에요.
- 출하 순서: 이슈 #4660은 **평가 규칙(기본 `admins`)을 고정값으로 먼저 출하**할 수 있어요. 스위치의 저장·변경 API·UI는 체크리스트(이슈 없음)로 따로 해요. 스위치가 없는 동안 member는 만들 수 없는 것이 안전한 기본이에요.
- **시험 의무: R8**

> 증보 2026-12-10 (#6694): 기본값은 `members`예요. 게스트는 `members`에서 읽기 범위만 쓸 수 있어요(증보 D13 · D29). 값 셋과 폐기 규칙은 그대로예요.

### D4. 닫힌 허용 라우트 목록·범위·채널 제한·본문 제한 [권장]

개발자 토큰이 닿는 REST는 `required_agent_scope`와 같은 방식의 닫힌 표 **`required_dev_scope`** 하나뿐이에요. 표에 없으면 거절(403 `dev_route_not_allowed`)이에요. 「기본은 안 됨」이에요.

| # | 메서드 | 라우트 템플릿 | 범위 | 명령 |
|---|---|---|---|---|
| L1 | GET | `/v1/workspaces/{ws}/dev-access/self` | `dev:identity` | `whoami` |
| L2 | DELETE | `/v1/workspaces/{ws}/dev-access/self` | `dev:identity` | `logout`(자기 자신만 폐기) |
| L3 | GET | `/v1/workspaces/{ws}/channels` | `dev:channels:read` | `channels` |
| L4 | GET | `/v1/workspaces/{ws}/channels/{ch}/messages` | `dev:messages:read` | `read` |
| L5 | GET | `/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies` | `dev:messages:read` | `read --thread` |
| L6 | POST | `/v1/workspaces/{ws}/channels/{ch}/messages` | `dev:messages:write` | `post` |
| L7 | GET | `/v1/workspaces/{ws}/inbox` | `dev:inbox:read` | `inbox` |
| L8 | POST | `/v1/mcp/me` | `dev:identity` + 도구별(D5) | `mcp` |

> 증보 2026-12-10 (#6694): L9~L19와 새 범위가 더해졌어요(증보 D15 · D17). 워크스페이스 상한과 역할 상한이 범위 판정에 한 겹씩 더해졌어요(증보 D14 · D16).

- **허용의 기준은 라우터가 확정한 라우트**예요. 요청의 원시 경로 문자열 모양이 아니에요(기존 `required_agent_scope`는 원시 경로의 세그먼트 모양으로 맞추는데(F18), 이 표는 그 방식을 따르지 않아요). 구현은 둘 중 하나를 골라요: (가) 허용 표식 계층을 L1~L8 라우트에만 붙이고 표식 없는 라우트는 개발자 봉투를 **알 수 없는 문자열**로 거절, (나) `route_layer` 안에서 `MatchedPath`(라우트 템플릿)를 키로 쓰되 템플릿이 없으면 거절. 어느 쪽이든 끝 슬래시·`//`·퍼센트 인코딩·대소문자 변형이 표를 우회하지 못하고, 표에 없는 메서드(HEAD 포함)는 거절이에요. `MatchedPath`가 이 계층에서 보이는지는 `runtime-unverified`라 #4660이 먼저 확인해요(안 보이면 (가)).
- 개발자 토큰의 주체는 사람 멤버로 보여요. 그래서 `require_human` 같은 기존 사람 가드는 개발자 토큰에 방벽이 아니고, **이 닫힌 표가 유일한 방벽**이에요.
- `{ws}`는 토큰의 워크스페이스와 같아야 해요. 다르면 거절이에요.
- 개발자 토큰이 **닿지 않는 것**: 토큰 발급·목록·폐기 라우트(개발자 토큰이 개발자 토큰을 만들 수 없어요), 비밀번호·세션·기기 키, 승인 카드의 결정, 작업 spawn·허락(기기 키 서명 경계 ADR-0146·ADR-0188), 구조 변경(채널 만들기·초대·역할), 메시지 편집·삭제·고정·반응·첨부, 검색, 실시간 구독, inbox의 읽음 처리(`oort inbox`는 읽어도 읽음으로 바꾸지 않아요), 에이전트 지시문 수정.
- **범위 어휘**는 `dev:` 이름공간이에요: `dev:identity`(항상 포함)·`dev:channels:read`·`dev:messages:read`·`dev:messages:write`·`dev:inbox:read`. `dev:search`는 이름만 예약하고 v1에서 발급하지 않아요(검색은 한 번에 여러 채널을 훑어서 채널 제한 증명이 따로 필요해요. 에이전트의 검색을 닫아 둔 ADR-0173 D2와 같은 이유예요). 기존 `messages:*` 같은 이름을 쓰지 않는 이유: 기존 범위 검사(`realtime.rs`·`credits.rs` 등)가 개발자 토큰을 우연히 통과시키지 않게 하려는 거예요.
- **프리셋**은 UI 이름이고 서버는 범위 집합과 채널 목록 두 값만 알아요.

| UI 프리셋 | 범위 집합 |
|---|---|
| 읽기만 (**기본 선택**) | `dev:identity` `dev:channels:read` `dev:messages:read` `dev:inbox:read` |
| 읽기 + 보내기 | 위 + `dev:messages:write` |
| 고른 채널만 | 위 둘 중 하나(사람이 고름) + 채널 제한 |

- **채널 제한**: 채널 id 1~50개. 만드는 사람이 멤버가 아닌 채널은 400이에요. 요청마다 **현재 멤버십과의 교집합**을 다시 계산해요(토큰에 적힌 목록을 믿지 않아요, ADR-0162 D4와 같아요). 제한 밖 채널의 읽기·쓰기·스레드는 **없는 채널과 바이트가 같은 404**이고, 채널 목록과 inbox는 제한 안의 항목만 돌려줘요(존재 여부를 알려 주지 않아요).
- **inbox(L7)는 응답 필드를 모두 정해요**(F17): 개발자 토큰에는 `approvalsPending`이 **항상 빈 목록**이에요(승인 카드는 개발자 문에 닿지 않아요). `items`와 `unreadCount`는 채널 제한이 있으면 **제한 안 채널의 것만** 세요. 항목 안의 인용·미리보기는 같은 채널의 것이라 제한을 따라가요. 제한은 핸들러 후처리가 아니라 **도메인 함수의 인자**(`list_inbox_in_tx`·`inbox_unread_count_in_tx`)로 걸어요(후처리하면 `limit`·커서·`unreadCount`가 어긋나요).
- **본문 제한**(L6): 개발자 토큰으로 보내는 메시지는 `clientMsgId`·`rootId`·`replyToId`·`body`만 받아요(`type`은 없거나 `text`). `props`·`runId`·`attachmentIds`·`routing`·`signature`·`stream`·`harnessRefine`·`apps`가 오면 400 `dev_field_not_allowed`이고 아무것도 저장하지 않아요(F6의 이유: 클라이언트가 쓰는 `props`로 서버가 보증하는 표식을 흉내 낼 수 있으면 안 되고, 서명·스트림·하네스 필드는 에이전트·기기 키 경계의 것이에요). DTO에 필드가 더해져도 이 목록에 없으면 개발자 토큰에는 닫혀 있어요(허용목록 방식).
- 쓰기 행(L6)은 D8의 표식·본문 제한과 **같은 PR에서만** 열어요. 읽기 행들이 먼저 출하될 수 있어요.
- **시험 의무: R3·R4·R11·R12**

### D5. 사람 MCP — 별도 resource·audience [권장]

- 사람 MCP의 canonical resource는 **`/v1/mcp/me`**예요(Agent Port의 `/v1/mcp/agent-port`와 따로예요). 「나로서 쓰는 MCP」라는 뜻이에요.
- 개발자 토큰의 audience는 **하나**예요: 이 서버의 개발자 문(canonical resource = 운영자 설정의 공개 origin + `/v1/mcp/me`). 닫힌 REST 표(L1~L7)는 같은 audience의 다른 표면이에요. 토큰의 종류(class)가 audience를 이미 강제하므로 별도 `aud` 클레임은 필요 없어요. Agent Port에는 개발자 토큰이 들어가지 않고, 사람 MCP에는 에이전트 자격·pairing·hosted OAuth access·사람 세션 JWT가 들어가지 않아요(D1). hosted 전용 상태기계(inbox 커서·lease)와 사람의 읽기 도구를 섞지 않으려는 거예요.
- 전송은 Agent Port와 같은 규율이에요: 상태 없는 JSON-RPC over HTTP **POST만**이에요(GET/SSE/DELETE는 지원하지 않고 닫힌 표에도 없어요). `momo-mcp` 프로토콜 코어는 재사용하되 **도구 카탈로그와 인증은 따로** 둬요. 도구는 사람 REST의 같은 도메인 함수 위의 얇은 껍질이라서, 채널 제한·본문 제한·표식·속도 제한이 REST와 똑같이 걸려요(도구마다 REST 결과와 같은지 시험해요).
- 1차 도구: 명령과 1:1로 `whoami`·`channels`·`read`(스레드 인자 포함)·`post`·`inbox`. 정확한 도구 이름은 #4661이 봉인하되 Agent Port 카탈로그(`oort_inbox_read`·`oort_conversation_read`·`oort_message_post` …)와 **겹치지 않아야** 해요. 두 서버를 함께 등록한 클라이언트에서 모델이 「에이전트로 보내기」와 「나로 보내기」를 헷갈리지 않게요.
- **도구 주석**: `tools/list`에 읽기/쓰기 주석(`readOnlyHint` 등)을 싣고, 주석과 필요 범위는 **같은 표에서 파생**해요(어긋날 수 없어요). 클라이언트의 도구 승인 UX가 읽기는 통과, 쓰기는 확인으로 갈릴 수 있어요(클라이언트 동작은 `runtime-unverified`예요).
- `tools/list`는 토큰 범위 ∩ 정책의 도구만 광고하고, 범위 없는 도구는 목록과 호출 모두 fail-closed예요(ADR-0162 D3와 같아요).
- 보호 리소스 메타데이터(RFC 9728)는 OAuth 서버가 켜진 뒤에만 광고해요. 켜지지 않은 기능을 가짜로 광고하지 않아요(ADR-0162 A4). issuer와 resource는 운영자 설정에서만 오고 `Host`·`Forwarded`는 읽지 않아요.
- `search` 도구는 v1에서 열지 않아요(D4의 `dev:search` 예약).
- **시험 의무: R1·R14**

### D6. 발급과 로그인 [owner 결정 O3, 세부는 권장]

**(가) 카드 토큰** — 설정 › 연결 › 「명령줄·AI 도구」 카드(#4663). 비밀을 한 번 복사하는 길이에요.
1. 이름(80자 이하, 제어 문자 불가)·쓰는 도구(Claude Code / Codex / 직접 명령 — 만든 사람이 고른 값일 뿐 검증된 사실이 아니에요)·프리셋·(선택) 채널·만료(1~90일, 기본 30일)를 받아요.
2. **현재 비밀번호를 본문으로 다시 확인해요**(F16의 현행 패턴, 비밀번호 변경과 같은 검증기). 틀린 시도는 멤버당 분당 5회(권장값)를 넘으면 429예요(탈취된 세션이 이 라우트로 비밀번호를 대입해 보지 못하게요). 탈취된 앱 세션이 90일짜리 뒷문을 찍어 내는 것을 막으려는 거예요(ADR-0195 D-8의 「세션 bearer만으로 추가하면 탈취 세션이 영구 뒷문을 만든다」와 같은 이유). 개발자 토큰으로는 이 라우트를 못 불러요(D4).
3. 응답은 `Cache-Control: no-store`이고 비밀은 **그 응답에만** 있어요. 다시 보여 주는 라우트가 없어요.
4. 목록은 이름·도구·범위·채널 제한 여부·만든 기기(알 수 있으면)·마지막 사용·만료를 보여 주고 비밀·해시는 없어요. 관리자는 전체를 보고 사다리에 따라 폐기해요(D7).

**(나) 브라우저 승인** — `oort login`. 비밀 복사가 없는 권장 기본이에요. 서버의 OAuth 서버를 사람 주체로 확장하는 일(체크리스트 E3)과 flag 개방(운영 결정, runtime proof 뒤)이 먼저 필요해요.
- CLI는 oort OAuth 서버의 **내장 1차 공개 클라이언트** `oort-cli`예요(비밀 없음, PKCE S256만, DCR·CIMD 없음). 리디렉트는 **고정된 루프백 후보 몇 개**(`http://127.0.0.1:<고정 포트>/callback`, 포트 목록은 E3가 봉인)와 문자열 정확 일치만 받아요. 지금 허용목록 규칙(F7)에서 그대로 성립하고, 임의 포트(RFC 8252 §7.3)는 ADR-0162 증보가 필요해서 이 ADR은 쓰지 않아요.
- 흐름: CLI가 `state`(128비트 이상)와 PKCE verifier를 만들고, 후보 포트 중 비어 있는 곳에 `127.0.0.1`로만 바인드한 수신기를 열고, 브라우저를 열어요(`--no-browser`면 URL만 출력해요. 같은 기기의 브라우저용이고 SSH용이 아니에요). 사람이 로그인된 oort 웹에서 **동의 화면**을 보고 [허용]을 누르면 서버가 60초·1회용 코드를 `code`·`state`·`iss`로 루프백에 돌려줘요. CLI는 `state`와 `iss`(OAuth 서버 메타데이터의 issuer)를 검사한 뒤 코드와 verifier로 토큰을 교환해요.
- 수신기는 정해진 경로에서 **정확히 한 번의 콜백**만 받고 닫혀요. 응답 페이지는 코드·토큰을 되풀이하지 않고 `Cache-Control: no-store`·`Referrer-Policy: no-referrer`예요.
- **동의 화면이 보여 줄 것**(문구는 후속 UX): 클라이언트 이름(내장값 `oort CLI`), 서버 호스트, 워크스페이스, 승인하는 나, 요청 범위를 풀어쓴 말, 만료(최대 90일·안 쓰면 30일), 연결하는 쪽이 정한 기기 이름(「이름은 연결하는 쪽이 정한 값이에요」, ADR-0180 C9와 같아요. 기본 이름은 `oort CLI · macOS`처럼 일반 값이고 호스트 이름을 보내지 않아요). 화면은 `frame-ancestors 'none'`이에요. **발급 범위 ⊆ 요청 범위 ∩ 사람이 고른 범위**이고 기본 선택은 「읽기만」이에요. 스위치(D3)가 허용하지 않는 사람에게는 코드를 만들지 않아요(동의와 교환 두 시점 모두 정책을 평가해요).
- **[허용] 직전에 현재 비밀번호를 다시 확인해요**(D6-가와 같은 검증기와 같은 시도 한도. 패스키가 구현되면 ADR-0195 D-8의 패스키 재인증으로도 돼요). 훔친 웹 세션·refresh로 이 동의 API를 불러 고정 루프백 후보 포트로 코드를 받는 길을 막으려는 거예요. 카드 경로만 막고 더 편한 기본 경로를 열어 두면 공격자는 그쪽을 골라요(T7). 이 확인 없이는 동의 API가 코드를 만들지 않아요.
- 워크스페이스는 승인하는 세션의 워크스페이스로 정해져요.

**(다) 단계**

| 단계 | 되는 것 | 조건 |
|---|---|---|
| 0 | 카드 토큰 발급·목록·폐기, CLI·사람 MCP가 카드 토큰으로 동작(`OORT_TOKEN` 또는 `oort login --with-token`) | #4660 · #4663 · #4662 1단계 · #4661 |
| 1 | `oort login` 브라우저 승인과 로그인 세션 | E3(체크리스트) + OAuth flag 운영 결정 + runtime proof |
| 2 | SSH용 장치 코드(RFC 8628) | 별도 결정(체크리스트) |
| 3 | 제3자 MCP 클라이언트의 네이티브 OAuth(Claude Code `localhost` 임의 포트 등) | ADR-0162 증보(체크리스트). CIMD·DCR을 열지는 이 ADR이 정하지 않아요 |

- 1단계 전에 `oort login`이 브라우저 승인을 못 하는 서버를 만나면(메타데이터 404 등) 조용히 다른 방식으로 바꾸지 않고 「이 서버는 브라우저 로그인을 아직 열지 않았어요. 설정 › 연결 › 명령줄·AI 도구에서 토큰을 만들어 `oort login --with-token`으로 넣어 주세요」라고 말해요.
- **장치 코드(후속)가 만족해야 할 것**(구현은 그 이슈의 몫, 여기서는 요구만 적어요): 공개 엔드포인트와 **테넌트 밖 대기 표**(ADR-0195 D-6 선례), 폴링 간격·시도 예산, 8자 코드는 ADR-0180 C2(문자 집합)·C3(키 있는 MAC)·C6(실패 예산)**만** 빌려요. ADR-0180의 「앱이 코드를 보이고 CLI에 입력」은 방향이 반대여서 재사용하지 않아요. 승인 화면은 기기 이름과 서버 호스트를 대조시켜요(RFC 8628 §5.4의 중계 피싱).
- **시험 의무: R6·R7·R20**

### D7. 폐기와 연쇄 [권장]

- **개별 폐기**: 소유자 본인. 관리자는 사다리(ADR-0128 D2·ADR-0215 F5와 같아요): admin은 member·guest의 것, owner는 자기 외 누구나. 폐기는 멱등이고 즉시예요(요청마다 DB로 판정해서 캐시가 없어요).
- **자기 폐기**: 개발자 토큰은 L2로 **자기 자신만** 폐기할 수 있어요(`oort logout`). 다른 토큰을 폐기하지 못해요.
- **연쇄**: 비밀번호 변경·재설정, 정지, 제거, 워크스페이스 떠남, 스위치 `off`·좁히기가 그 멤버(또는 영향받는 멤버)의 **모든 개발자 토큰(카드 토큰과 로그인 계보)을 같은 트랜잭션에서** 끝내요. 「관리자가 멤버의 세션을 끝내는」 경로는 지금 코드에 없어요(F9). 새로 만든다면 새 공개 API라 이 ADR의 범위 밖이고, 만들 때 이 연쇄에 넣어요.
  - **중요한 함정 [V]**: 비밀번호 변경·재설정 경로의 멤버 전체 폐기(`revoke_member_session_tokens`)와 그 행 잠금(`LOCK_MEMBER_LIVE_SESSION_ROWS_SQL`)은 `kind = 'session'`만 잡아요(F5). 새 `kind='dev'`를 더하고 이 술어를 그대로 두면 **비밀번호를 바꿔도 개발자 토큰이 살아남아요**. 구현은 이 술어를 `dev`까지 넓히거나 같은 호출 지점에서 같은 잠금 순서(#3109 규칙: 멤버 전체 sweep 잠금을 먼저)로 병행 sweep을 불러야 해요. 정지·제거·탈퇴 경로(`revoke_member_tokens_in_tx`)는 kind를 가리지 않아서 이미 `dev`를 끝내지만 그 경로는 #3109 잠금을 잡지 않아요(현행 그대로이고 이 ADR이 바꾸지 않아요).
- 앱의 **로그아웃은 개발자 토큰을 끝내지 않아요**. 개발자 토큰은 앱 세션과 독립된 자격이고(GitHub PAT와 같아요), 카드 목록에서 눈에 보이게 따로 폐기해요. 비밀번호를 바꾸면 모든 연결이 끊긴다는 안내를 카드가 보여요.
- 로그인 계보의 refresh 재사용 감지는 계보 전체(access·refresh)를 끝내고 감사 한 줄을 남겨요(D2).
- 만료는 읽는 시점의 `expires_at > now()` 판정이에요. 청소 작업은 선택이에요.
- **시험 의무: R8·R9·R10·R21**

### D8. 메시지 쓰기 — 즉시 전송, 「명령줄에서」 표식, 읽기만 기본 [owner 결정 O5]

- `dev:messages:write`를 가진 토큰의 `post`는 **승인 카드 없이 즉시 전송**돼요(owner 결정). 승인 카드는 구조 변경용이고, 개발자 토큰은 구조 변경을 하지 않아요(D4). 그래서 ADR-0186의 승인 카드를 우회하는 길이 아니에요.
- **표식**: 개발자 토큰이 만든 메시지에는 서버가 `message.sent_via = 'dev'`를 써요. 값은 **요청이 아니라 인증된 자격의 종류에서만** 파생돼요(본문·`props`로는 쓸 수도 지울 수도 없어요). 작성자가 나중에 편집해도 유지돼요. 응답·실시간 DTO에는 `sentVia`로 나가고, 화면 문구는 owner 결정대로 **「명령줄에서」**예요. 카드 토큰의 도구 이름(「Claude Code」 등)은 만든 사람이 고른 미검증 값이라 표식에 사실처럼 싣지 않아요. 표시 UI(웹·데스크탑·폰)는 체크리스트(이슈 없음)예요.
- **「읽기만」 프리셋이 기본 선택**이에요. 쓰기는 사람이 한 번 더 골라요. 도구가 읽은 내용에 심긴 지시(프롬프트 주입)가 쓰기로 이어지는 일을 기본 설정에서 막으려는 거예요.
- 쓰기 예산: 토큰당 분당 30건(권장값, D9). 편집·삭제·고정·반응·첨부는 v1에 없어요(되돌릴 수 없는 즉시 전송이라는 위험은 위협 T1에 적었어요).
- 에이전트를 멘션하는 메시지가 에이전트를 깨우는 길은 사람이 보낼 때와 **같은 경로**예요(「요청」은 에이전트 멘션 메시지로 충분해요). 별도의 비용 한도는 이 쓰기 예산뿐이에요(알려진 한계).
- **시험 의무: R12·R13**

### D9. 감사·관측·속도 제한 [권장]

- **보안 감사(상한 없음)**: 개발자 토큰이 수락된 요청마다 인증 tx 안에서 `auth.dev_token.used` 한 줄과 `last_used_at` 조건부 갱신(분당 한 번 이하)을 **원자적으로** 남겨요(F14와 같은 모양). 범위·정책 부족 거절은 `auth.dev_token.scope_denied`로, 안정 id 버킷당 창마다 한 줄 상한을 둬요.
- **수명주기 감사**: 발급·폐기·refresh 재사용 감지·정책 변경·동의 승인/거절. `detail`은 닫힌 어휘이고 **비밀·본문·채널 id·쿼리가 들어가지 않아요**.
- 감사 기록이 실패해도 응답은 바뀌지 않아요(ADR-0200 증보 4 A5와 같아요). 단, 인증 tx 안의 `used` 행은 인증의 일부라서 이 규칙의 대상이 아니에요.
- 자격별 「최근 호출」 진단 기록(`agent_port.call` 모양의 닫힌 어휘, 시간당 상한)은 후속(체크리스트)이에요. 진단용이지 보안 감사 통제가 아니에요(ADR-0200 증보 4).
- **속도 제한**[권장값, 구현이 봉인]: 토큰당 분당 240, 멤버당 분당 480(Agent Port와 같은 두 숫자), 쓰기는 토큰당 분당 30, 비밀번호 재확인 실패는 멤버당 분당 5(D6). 넘으면 429와 `Retry-After`이고, 키는 안정 id(IP가 아니에요). 설정값 0·파싱 불가는 「끄기」가 아니라 **기본값으로 되돌려요**(ADR-0180 C6). 카운터는 프로세스 메모리라 서버가 여러 대면 한도가 대수만큼 늘어요(단일 인스턴스 셀프호스트가 기준이에요).
- **시험 의무: R6·R13·R15**

### D10. `oort` CLI [권장, 1차 명령은 요청 그대로]

> 증보 2026-12-25 (#8080): 이 결정의 문장 몇이 바뀌었어요. 파일 끝 증보의 「바뀌는 문장」 표를 함께 읽어요.

**이름 공존.** 사용자용 바이너리는 `oort`, crate는 `oort-cli`예요. 운영 스크립트 `scripts/oort`는 이름을 바꾸지 않아요(여러 문서와 게이트가 그 경로를 가리켜요). 두 도구는 PATH에서 만나지 않아요: 스크립트는 늘 `scripts/oort …`로 부르고 PATH 설치 안내가 없어요(F13). 혼동을 막는 규칙 셋이에요.
1. 사용자 CLI는 운영 스크립트의 명령 이름(`doctor`·`status`·`logs`·`upgrade`·`backup`·`restore`·`member`)을 **쓰지 않아요**(예약). 운영 기능을 CLI로 옮기는 날이 오면 `oort ops …` 아래로 가요.
2. `scripts/oort help`의 첫 줄에 「서버 운영 도구예요. 터미널에서 oort를 쓰는 CLI는 `oort`예요」를 더해요(이행 체크리스트).
3. `oort --version`은 `oort-cli`를 밝혀요.

**1차 명령.**

| 명령 | 하는 일 | 부르는 곳 |
|---|---|---|
| `oort login [--server URL] [--name 이름] [--no-browser] [--with-token]` | 브라우저 승인(1단계부터). `--with-token`은 **표준입력**에서 카드 토큰 한 줄을 읽어 저장해요(토큰을 인자로 받는 플래그는 없어요) | OAuth(E3) / 저장 |
| `oort logout` | 서버에서 자기 토큰(계보)을 폐기하고 로컬 자격을 지워요. 서버에 닿지 않으면 로컬만 지우고 「서버에서 폐기하지 못했어요. 설정에서 지워 주세요」라고 말해요 | L2 |
| `oort whoami` | 서버·워크스페이스·나·토큰 종류·범위·채널 제한 여부·만료·마지막 사용·저장 위치 | L1 |
| `oort channels` | 내가 볼 수 있는(그리고 토큰이 닿는) 채널·DM | L3 |
| `oort read <채널> [--thread <루트 id>] [--since <seq>] [--before <seq>] [--limit N]` | 히스토리 또는 스레드. 채널은 `#이름` 또는 id. 출력은 항상 오래된 것부터예요 | L4·L5 |
| `oort post <채널> [--thread <루트 id>] [--reply-to <id>] [--client-msg-id <uuid>] (텍스트\|-)` | 메시지 전송. `-`는 표준입력. 같은 `client-msg-id`로 다시 보내면 한 번만 반영돼요(멱등) | L6 |
| `oort inbox [--limit N]` | 내 inbox 읽기(읽음 처리는 하지 않아요) | L7 |
| `oort token [--headers]` | 지금 쓸 토큰(필요하면 갱신해서)을 표준출력으로. `--headers`는 헤더 도우미용 JSON. 표준출력이 터미널이면 표준에러로 경고해요 | 로컬 |
| `oort mcp` | stdio MCP 서버. 저장된 자격으로 사람 MCP에 연결해서 클라이언트에는 비밀 없이 붙어요 | L8 |

- 모든 명령은 `--json`을 받아요. **안정 출력** 계약: 표준출력에 JSON 문서 하나, 필드에 `schema`(예: `oort.cli.whoami.v1`), 알 수 없는 필드는 추가만 허용(깨는 변경은 새 `schema` 버전)이에요. 오류는 표준에러에 `{"schema":"oort.cli.error.v1","code":…,"status":…}`예요. 종료 코드: 0 성공 · 1 일반 실패 · 2 사용법 · 3 로그인 필요(401) · 4 허용 안 됨(403: 범위·정책·닫힌 목록) · 5 없음(404, 채널 제한 포함) · 6 한도 초과(429, `retryAfterSeconds`) · 7 서버·네트워크. 색은 터미널일 때만, `NO_COLOR`를 따라요.
- **자격 보관.** 키체인이 있으면 키체인(macOS Keychain)을 써요. 없는 환경(헤드리스 Linux·CI)에서만 `$XDG_CONFIG_HOME/oort/`의 **0600 파일**(디렉터리 0700, 처음부터 그 권한으로 만들어요. 만든 뒤 바꾸지 않아요)로 내려가고, 내려갈 때 표준에러로 알리고 `whoami --json`의 `storage`가 `file`을 말해요. **조용한 강등은 없어요**: 키체인이 있는데 쓰기가 실패하면(잠김·거부) 파일로 몰래 쓰지 않고 오류를 내며, 사람이 `--storage file`로 명시할 때만 파일을 써요. 파일 권한이 넓으면 읽기를 거절해요. 프로필의 키는 (서버 origin, 워크스페이스 id)예요. 환경 변수 `OORT_TOKEN`이 있으면 그것이 저장된 자격보다 우선하고(`whoami`가 `source: env`로 밝혀요) 저장·갱신을 하지 않아요.
- **갱신 직렬화.** 로그인 세션의 access가 만료됐을 때 갱신은 **파일 잠금**으로 직렬화하고, 잠금을 얻은 뒤 저장소를 다시 읽어서 다른 프로세스가 이미 회전했으면 그 결과를 써요(이중 확인). 서버의 refresh 재사용 감지(D2)가 동시 갱신을 침해로 읽어 계보를 끝내는 것을 막으려는 거예요. 응답이 유실된 재시도도 재사용으로 읽혀 계보가 끝날 수 있어요(알려진 한계, 다시 `oort login`하면 돼요).
- **전송 규칙.** 서버는 `https`만(`http`는 루프백 주소에서만 허용). 비밀은 `Authorization` 헤더로만 보내요. 다른 호스트로 리디렉트되면 자격을 보내지 않아요. TLS 검증을 끄는 플래그가 없어요. 서버 외에 어디도 호출하지 않아요(원격 계측·자체 업데이트 확인 없음).
- **비밀을 argv에 두지 않기.** AI 도구에 붙일 때의 순위는 ① `oort mcp`(stdio, 설정 파일에 비밀이 없어요) ② `oort token`을 헤더 도우미로(Claude Code `headersHelper`, Codex `http_headers_helper`) ③ 환경 변수 참조(`${OORT_TOKEN}`을 작은따옴표로 감싸 확장 시점을 늦추거나 Codex `bearer_token_env_var`)예요. **비밀 값이 든 한 줄 명령은 만들지 않아요**(ADR-0190 D3-h가 실측한 argv·쉘 기록 노출). 환경 변수는 AI 도구가 띄우는 하위 프로세스에 상속된다는 한계가 있어서 ③은 마지막 수단이에요. ①은 #4662에서 실제 클라이언트로 확인했고 ②는 서버가 `clientInfo` 추가 키를 받을 때까지 광고하지 않아요(「구현 메모 (#4662)」, ADR-0190 D3-h의 AIH-5와 같은 규칙이에요).
- 신규 의존(`clap`·`keyring` 등 후보)은 허용 라이선스를 확인하고 NOTICE/귀속을 반영해요(AGENTS.md).
- **시험 의무: R16·R17·R18·R19**

### D11. 배포 [권장, 게이트는 AGENTS.md·M7 문서 그대로]

> 증보 2026-12-25 (#8080): 이 결정의 문장 몇이 바뀌었어요. 파일 끝 증보의 「바뀌는 문장」 표를 함께 읽어요.

- `oort` 바이너리는 `server-rust` 워크스페이스의 새 bin crate로 빌드해요. CI가 산출물을 만드는 것은 배포가 아니에요.
- **첫 배포 경로는 데스크탑 번들 동봉**이에요(M7-I 등급): Tauri 앱 리소스에 넣고, 앱 메뉴 「명령줄 도구 설치」가 사용자 소유 디렉터리(`~/.local/bin`)에 심볼릭 링크를 만들어요(권한 상승 없이, 덮어쓰기 전에 확인). 앱의 서명·공증이 번들 안 바이너리를 덮는지는 확인하지 못했어요(`runtime-unverified`).
- **공개 Homebrew tap은 M7-S 뒤**예요[추정: 공개 다운로드와 같은 등급으로 봐요]. 별도로 내려받는 맨 바이너리는 공증이 필요해서 번들 동봉이 먼저예요.
- 소스 빌드(`cargo build -p oort-cli`)는 레포가 공개라 이미 가능하지만 지원 경로로 광고하지 않아요.
- **게이트**: 팀원에게 CLI를 주는 모든 경로(앱 번들 포함)는 M7-I PASS 기록과 **배포 건마다의 owner 승인**이 있어야 해요. 공개 tap·공개 공증 다운로드는 M7-S PASS와 건마다 승인이 있어야 해요(`docs/cicd/03-store-readiness-gate.md`). 이 ADR이나 구현 이슈의 권한이 배포 권한으로 확대되지 않아요.
- 플랫폼: macOS(arm64·x86_64) 우선, Linux는 같은 코드로 CI·헤드리스용(키체인 없음 → 파일 보관) 2순위, Windows는 v1 밖이에요.
- 배포에는 시험이 아니라 **게이트 기록**이 증거예요(R 없음).

### D12. 에이전트 쪽 경계 — 바꾸지 않아요

- Agent Port와 generic 에이전트 자격은 그대로예요. `oort_action_propose`는 lease `handle`이 필수이고(F2), job 없는 제안의 규칙은 **ADR-0186 증보(#4659)** 가 정해요. 이 ADR은 그 규칙을 만들지도 가정하지도 않아요. 개발자 토큰에는 `propose`가 없어요(구조 변경 도구가 없어요, D4).
- 에이전트가 oort에 붙는 법(연결 요청 → owner 승인 → 자격 수령, 지금은 ADR-0162 D4·D6의 pairing handshake)은 바꾸지 않아요. #4617 원문의 「에이전트: 연결 요청 → 승인 카드 한 번 → 자격 수령」은 **이 ADR 밖**이에요. 외부 에이전트의 연결 요청 흐름은 ADR-0212 예약(#4239)이 다루는 영역이라 번호만 예약된 지금 내용을 가져오지 않아요.
- 개인 앱 토큰 금고(ADR-0211 예약, #4238)와는 무관해요. 개발자 토큰은 oort 자신의 자격이고 외부 서비스의 사람 토큰을 보관하지 않아요.
- planner 운영 래퍼(#4616, `scripts/oort_agent.py`)는 에이전트 신원으로 Agent Port를 불러요. 동사와 `--json` 모양만 CLI 1차 명령과 맞춰요(나중에 호출 쪽 코드가 안 바뀌고 갈아 끼우도록).

| 래퍼 동사 | CLI 1차 명령 | Agent Port 도구 |
|---|---|---|
| `whoami`(지금 `ping`) | `whoami` | `oort_ping` |
| `channels` | `channels` | 없음 — 에이전트 쪽 채널 목록은 **빈칸** |
| `read` | `read` | `oort_conversation_read` |
| `post` | `post` | `oort_message_post` |
| `inbox` | `inbox` | `oort_inbox_read` |
| `propose` | (1차 아님) | `oort_action_propose` — #4659 |

  CLI에 에이전트 프로필을 더하는 일은 별도 결정이에요(이 ADR은 두 신원을 합치지 않아요).

## 위협과 완화

| # | 위협 | 완화 | 남는 것 | 시험 의무 |
|---|---|---|---|---|
| T1 | 읽은 내용에 심긴 지시(프롬프트 주입)로 도구가 오용된다 | 「읽기만」 기본(D8), 구조 변경·편집·삭제 없음(D4), 채널 제한(D4), 도구 주석(D5), 속도·쓰기 예산(D9), 표식(D8) | 허용 범위 안에서 정보를 옮길 수 있다. 즉시 전송은 되돌릴 수 없다. 멘션은 에이전트를 깨운다 | R3·R11·R12·R13·R14 |
| T2 | 비밀이 쉘 기록·`.mcp.json` 커밋·환경 변수 상속으로 샌다 | 비밀 값 든 명령을 만들지 않음, stdio·헬퍼·환경 변수 순위(D10), 식별 접두(D2), 한 번만 표시·≤90일·즉시 폐기(D2·D7), argv에 토큰 플래그 없음(D10) | 사용자가 직접 붙여넣는 것은 막을 수 없다 | R6·R16 |
| T3 | 루프백 포트 가로채기·인가 코드 가로채기 | PKCE S256, 정확 일치 리디렉트, `state`·`iss` 검사, `127.0.0.1`만 바인드, 코드 60초·1회(D6) | 같은 기기의 악성 프로그램은 범위 밖 | R20 |
| T4 | 장치 코드 중계 피싱(후속) | 승인 화면의 기기 이름·서버 호스트 대조, 시도 예산, ADR-0180 C2·C3·C6(D6 후속 요구) | 구현 전. 후속 이슈의 수용 기준으로 이월 | (후속 이슈가 가져온다) |
| T5 | refresh 경쟁이 계보를 끊거나, 훔친 refresh가 쓰인다 | 파일 잠금 직렬화(D10), 서버의 재사용 즉시 계보 폐기(D2) | 응답 유실 재시도 오탐 → 다시 로그인 | R10·R17 |
| T6 | 키체인이 없거나 쓰기가 실패한다 | 조용한 강등 금지·고지·명시 옵션(D10) | — | R16 |
| T7 | 탈취된 앱 세션이 개발자 토큰을 찍어 내 영구 뒷문을 만든다 | 현재 비밀번호 재확인(카드 발급과 브라우저 승인 직전 둘 다, D6), 개발자 토큰이 개발자 토큰을 못 만듦(D4), 목록·감사(D9), 비밀번호 변경 시 전부 폐기(D7), 최대 90일(D2) | 새 토큰을 다른 세션에 알리는 앱 안 알림은 후속 | R3·R7·R9·R20 |
| T8 | 혼동된 대리인: 개발자 토큰이 Agent Port에서, 에이전트 자격이 개발자 문에서 쓰인다 | 종류별 별도 봉투·해시 전체·별도 resource(D1·D2·D5) | — | R1·R2 |
| T9 | 새 라우트가 추가되며 닫힌 목록이 슬며시 열리거나 경로 모양으로 우회된다 | 기본 거절, 라우터가 확정한 라우트 기준, OpenAPI와 문서 밖 허용 목록의 합집합을 순회하는 드리프트 시험(D4) | — | R3 |
| T10 | 스위치를 껐는데 토큰이 남거나 역할이 내려갔는데 계속 쓰인다 | 사용 시점 평가, `off`·좁히기 때 같은 tx 폐기(D3) | — | R8 |
| T11 | 채널 제한 우회 또는 존재 여부 oracle | 요청마다 멤버십 교집합, 제한 밖은 없는 채널과 같은 404, inbox 응답 필드 열거(D4) | — | R11 |
| T12 | 「명령줄에서」 표식의 위조·삭제 | 서버가 자격 종류에서만 파생, `props`·서명 필드 차단(D4·D8) | — | R12 |
| T13 | 비밀·내용이 감사·로그·진단에 샌다 | 닫힌 어휘, 원문 비저장, 헤더 외 위치 거절(D2·D9) | — | R6·R15 |
| T14 | 비밀번호를 바꿨는데 개발자 토큰이 살아남는다 | 멤버 전체 폐기를 `dev`까지 넓힘, 같은 tx(D7) | 기존 술어가 `kind='session'`뿐이라 **가장 흔한 누락 후보** | R9 |
| T15 | 바이너리 공급망·잘못된 서버로 자격 전송 | M7 게이트·서명(D11), 프로필 키=(origin, 워크스페이스), https만·리디렉트 시 자격 미전송(D10) | 배포는 절차 증거 | R18 |

## 기각한 대안

| 대안 | 기각 이유 |
|---|---|
| 개발자 도구도 에이전트 멤버 + Agent Port | 에이전트는 관리자만 만들 수 있고, 읽으려면 채널 멤버십과 채널 승인이 둘 다 필요하며 채널 목록 도구가 없다. 하네스를 멤버로 되돌리면 ADR-0198 D1과 충돌한다. 동료·자동화용으로는 유지(D1) |
| 사람 세션 JWT를 그대로 쓴다 | 범위·목록·폐기가 없고 15분이며 ADR-0101이 없애려던 모양이다(F4) |
| 위임 토큰(`delegation`) | 코드 사용 0, ADR-0101 Phase 2 미착수, 크기 L. 후속으로 남긴다 |
| Agent Port가 사람 토큰도 받는다 | audience 혼동, hosted 전용 상태기계(inbox 커서·lease)와 섞인다 |
| 장치 코드를 먼저 | 공개 엔드포인트 둘과 테넌트 밖 대기 표가 필요하고 제3자 MCP 클라이언트는 장치 코드를 못 쓴다. owner 결정 O3 |
| ADR-0180 증보 방식(앱이 코드를 보이고 CLI에 입력)을 그대로 | 서버 주소를 사람이 쳐야 하고 방향이 반대다. 문자 집합·MAC·시도 예산만 후속에서 빌린다 |
| CLI 전용 교환 경로(ADR-0195 D-7식 전용 교환권)를 따로 | OAuth 서버를 하나로 두는 원칙(ADR-0162 A4)과 두 번째 메커니즘의 유지 비용 때문에 기각. 대신 1단계 전에는 카드 토큰으로 시작한다 |
| 모든 쓰기를 앱에서 확인 / 초안만 만들어 사람이 보냄 | owner 결정 O5가 즉시 전송을 택했다 |
| 만료 없는 토큰 | owner 결정 O4(30/90일), GitHub 선례 |
| 비밀 값이 든 한 줄 명령(`--header "Authorization: Bearer <값>"`)을 UI가 지어 준다 | argv·쉘 기록 노출(F10) |
| 운영 스크립트 `scripts/oort`를 개명하거나 CLI에 합친다 | 여러 문서·게이트가 그 경로를 가리키고, 저장소 체크아웃에 의존하는 스크립트를 바이너리가 부르는 것은 취약하다(D10) |
| 별도 테이블(`dev_credential`) | RLS·멤버 전체 폐기·행 잠금 순서(#3109)를 처음부터 다시 맞춰야 하고, 폐기 누락 위험이 커진다. 같은 `token` 표에 `kind='dev'`로 두되 CHECK로 구분한다 |
| 공개 Homebrew tap을 먼저 | M7-S 등급이다(D11) |

## 새 공개 API·DB 선언 (ADR-0100)

**공개 API.** 정확한 필드·오류 문자열은 구현 이슈가 OpenAPI와 함께 봉인하고(`docs/api/openapi.yaml` 드리프트 게이트), 계약은 아래예요.

| 메서드·경로 | 호출자 | 요지 | 이슈 |
|---|---|---|---|
| `GET /v1/workspaces/{ws}/dev-access` | 사람 세션 | 스위치 값, 내가 만들 수 있는지 | #4660 |
| `PATCH /v1/workspaces/{ws}/dev-access` | owner·admin(사람 세션) | 스위치 변경 + 영향받는 토큰 폐기 | 체크리스트 |
| `GET /v1/workspaces/{ws}/dev-access/credentials[?scope=all]` | 본인 / `all`은 owner·admin | 목록(비밀·해시 없음) | #4660 |
| `POST /v1/workspaces/{ws}/dev-access/credentials` | 사람 세션 + 현재 비밀번호 | 카드 토큰 발급(`no-store`, 비밀 1회) | #4660 |
| `DELETE /v1/workspaces/{ws}/dev-access/credentials/{id}` | 소유자 / 사다리 | 폐기(멱등) | #4660 |
| `GET`·`DELETE /v1/workspaces/{ws}/dev-access/self` | 개발자 토큰 | `whoami` 몸통 / 자기 폐기 | #4660 |
| `POST /v1/mcp/me` | 개발자 토큰 | 사람 MCP | #4661 |
| L3~L7 (`channels`·`messages`·`replies`·`messages` 전송·`inbox`) | 개발자 토큰도 허용 | 기존 라우트에 허용 행만 추가(+채널 제한·본문 제한·표식, inbox는 `approvalsPending` 빈 목록) | #4660 |
| OAuth `authorize`·`token`·`revoke`의 사람 주체 모드 + 내장 클라이언트 `oort-cli` | 공개(토큰 소지로 인증) | 브라우저 승인 | 체크리스트(E3) |
| 메시지 DTO의 `sentVia`(nullable, 응답 전용) | — | 「명령줄에서」 표식 | #4660 |

**DB (새 migration만, `schema_v0.sql` 불변).**
- `token_kind`에 `dev` 값을 더하고, 같은 `token` 표를 써요. `dev` 행에만 쓰는 열(형태 `dev_form`, 도구 `dev_tool`, 채널 제한 `dev_channel_ids`, 클라이언트 `dev_client`, 기기 이름, 계보 절대 만료 등, 이름은 #4660이 봉인)을 nullable로 더하고 CHECK로 묶어요: `dev` 행은 `expires_at`이 있고 `created_at + 90일` 이하, `dev` 행의 `scopes`는 `dev:` 어휘 안, `dev`가 아닌 행에는 `dev:` 범위와 `dev_*` 값이 없어요.
- `message.sent_via`(nullable, 값 `dev`만 허용하는 CHECK).
- `audit_log.action`에 새 값들을 쓰지만 스키마는 바뀌지 않아요.
- 워크스페이스 스위치의 저장 위치는 구현이 고르되 위 D3의 불변식(일반 설정 갱신 경로로 못 바꿈)을 지켜요.
- 새 테넌트 표를 만들지 않으면 RLS 정책 대상 변경은 없어요. 구현이 표를 더하면 RLS FORCE 대상에 포함해요(AGENTS.md).

**봉인은 구현 이슈에서**: 열 이름, 루프백 후보 포트 목록, 오류 코드 문자열, 속도 제한 설정 이름·값, MCP 도구 이름, CLI 플래그 철자, migration 번호.

## 수용 기준 (red proof)

각 줄은 「해당 결정을 되돌리면 시험이 빨강」이어야 해요. **사보타주**는 그 시험이 실제로 빨강인지 구현 PR이 확인하는 방법이에요. 이 ADR의 보안 문장은 아직 공개 보안 주장이 아니에요(구현 전). 구현 이슈가 시험을 가진 뒤에 `docs/security/claims.yaml`에 올려요(ADR-0214).

| ID | 결정 | 단정 | 사보타주 | 이슈 |
|---|---|---|---|---|
| R1 | D1·D5 | (a) 카드 토큰·access로 `POST /v1/mcp/agent-port` → 401 `invalid_token`(모르는 문자열과 같은 본문). (b) `momo_agent_v1`·hosted OAuth access·pairing·사람 세션 JWT로 `POST /v1/mcp/me` → 같은 401 | Agent Port 인증이 `momo_dev_v1`을 받게 하면 (a), 사람 MCP가 JWT를 받게 하면 (b) 빨강 | #4660·#4661 |
| R2 | D2 | (i) `token_hash`가 시험이 독립으로 계산한 **봉투 전체**의 SHA-256과 같고 비밀 부분만의 SHA-256과 다르다. 같은 비밀 바이트에 접두만 다른 두 봉투(`momo_dev_v1`·`momo_devr_v1`·`momo_agent_v1`)는 해시가 서로 다르다. (ii) 형식 필터: 살아 있는 refresh를 데이터 라우트에, 살아 있는 access를 갱신 라우트에 내면 401이다. (iii) 만료·폐기·없음·다른 워크스페이스·형식 오류가 바이트가 같은 401 | (i): 해시 입력에서 접두를 빼면 빨강. (ii): 조회의 `kind`·`dev_form` 필터를 지우면 빨강(해시만으로는 (ii)가 막히지 않는 경우를 따로 증명) | #4660 |
| R3 | D4 | (a) 단위: L1~L8 각각 정확한 (메서드, 라우트)→범위. (b) 통합: **`docs/api/openapi.yaml`의 모든 operation과 `docs/api/openapi.undocumented-allowlist.json`의 28개를 합친 집합** 중 표에 없는 것에 개발자 토큰 → 403 `dev_route_not_allowed`(F18: 승인 결정 `POST /v1/agent-runs/{run}/approval-decisions` 같은 문서 밖 라우트가 합집합에 들어 있다). 합집합이 라우터에 마운트된 라우트를 모두 덮는지도 단정한다(마운트됐는데 둘 다에 없는 라우트가 있으면 빨강). (c) 실제 라우터에 개발자 토큰으로 변형 경로(끝 슬래시·`//`·퍼센트 인코딩·대소문자·HEAD)를 보내 **핸들러에 닿은 횟수 0**, 라우트 확정값이 없으면 거절(fail-closed). 시험 라우터에는 `{ch}` 자리와 겹치는 정적 세그먼트 라우트(예: `…/channels/archived/messages`) fixture를 둔다. (d) 개발자 토큰으로 토큰 발급·폐기·목록 라우트 → 403 | 키를 원시 경로 모양 매칭으로 바꾸면 (c)의 겹침 fixture가 뚫려 빨강. `required_dev_scope`의 기본 분기를 `Some(…)`으로 바꾸거나 표에 `DELETE …/messages/{id}`를 넣으면 (a)(b) 빨강 | #4660 |
| R4 | D4 | `DEV_SCOPES`와 기존 모든 범위 상수가 서로소. `dev` 행에 `dev:` 아닌 범위, 비`dev` 행에 `dev:` 범위가 못 들어간다(DB CHECK) | `dev:messages:read`를 `messages:read`로 개명하면 서로소 시험 빨강 | #4660 |
| R5 | D2 | (a) DB: `dev` 행을 `expires_at` NULL 또는 `created_at + 91일`로 INSERT → CHECK 위반. (b) API: `expiresInDays`가 0·91·음수·null·문자열 → 400, 생략 → 30일. (c) 승인 +90일 뒤의 refresh → 거절, 회전이 계보 상한을 넘는 refresh를 만들지 않는다. (d) 21번째 카드 토큰 → 409 `dev_credential_limit` | CHECK를 지우면 (a), 회전이 `now()+30일`을 그대로 쓰면 (c) 빨강 | #4660 |
| R6 | D2·D9 | 만들기 응답은 `Cache-Control: no-store`이고 비밀은 그 응답에만 있다. 목록·상세 응답·감사 행·서버 로그(trace 포함)·진단 번들에 마커 비밀의 어떤 부분 문자열도 0. 헤더 밖(쿼리·쿠키·본문)의 토큰은 401 | 목록 DTO에 해시를 더하거나 로그에 `Authorization`을 찍으면 빨강 | #4660 |
| R7 | D6 | 현재 비밀번호가 없거나 틀리면 401/403, `token` 행 0, 거절 감사 한 줄. 틀린 재확인이 멤버당 분당 5회를 넘으면 429(맞는 비밀번호도 그 창에서는 429) | 검증 호출을 지우면 빨강, 제한을 지우면 429 단정이 빨강 | #4660 |
| R8 | D3 | (a) 기본(`admins`)에서 member·guest·에이전트 멤버의 발급 403, owner·admin 201. (b) 역할이 admin→member로 내려간 뒤 살아 있던 토큰의 **다음 요청** 403(별도 sweep 없이). (c) `members`면 member 가능·guest 불가. (d) `off`·좁히기는 영향받는 토큰을 같은 tx에서 폐기하고 다시 열어도 부활하지 않는다. (e) 일반 설정 갱신(사람 PATCH·`workspace.settings.update`)으로 스위치를 못 바꾼다 | 사용 시점 평가를 지우면 (b), 폐기 대신 정책 확인만 하게 바꾸면 (d) 빨강 | #4660 ((a)(b)) · 체크리스트 ((c)(d)(e)) |
| R9 | D7 | 비밀번호 변경·재설정·정지·제거·탈퇴 각각 → 카드 토큰과 로그인 계보(access·refresh)가 모두 다음 요청에서 401. 같은 tx(사이 창 없음). 두 sweep 동시 실행에 교착이 없다(기존 `two_downgrading_rotations_on_two_lineages_never_deadlock` 모양) | 비밀번호 변경·재설정 경로의 폐기 술어를 `kind = 'session'`으로 되돌리면 그 두 경로가 빨강(D7이 지목한 함정). 정지·제거·탈퇴는 각자 경로의 단정이 따로 있고 `dev` 행을 제외하는 조건을 넣으면 빨강 | #4660 |
| R10 | D2·D7 | 회전 뒤 옛 refresh 재사용 → 계보 전체 폐기 + 감사 한 줄. 동시 두 갱신 중 하나만 성공. 유휴 30일 거절 | 재사용 감지를 지우면 빨강 | #4660·E3 |
| R11 | D4 | 제한 {A}: B의 읽기·쓰기·스레드 → 없는 채널과 바이트가 같은 404. 채널 목록에 B 항목 0. inbox는 B 채널의 승인 카드·미읽음·인용을 미리 심어 둔 뒤 `approvalsPending`이 빈 목록이고 `unreadCount`와 `items`에 B가 0이다(F17). A에서 나가면 A도 404. 발급 때 멤버 아닌 id → 400 | 채널 목록 필터를 지우면 빨강. inbox의 승인 목록 호출을 제한 없이 되돌리거나 `unreadCount`를 전체 수로 되돌리면 빨강 | #4660 |
| R12 | D4·D8 | `props`·`type`≠text·`runId`·`attachmentIds`·`routing`·`signature`·`stream`·`harnessRefine`·`apps`가 있는 개발자 토큰 전송 → 400 `dev_field_not_allowed`, 저장 0. 허용 본문 → `sent_via='dev'`. 같은 본문을 세션 JWT로 → `sent_via IS NULL`. 세션 경로에서 `sentVia`/`props`로 표식을 흉내 내도 반영되지 않는다. 작성자 편집 뒤에도 유지 | 표식을 요청 필드에서 읽게 바꾸면 빨강 | #4660 |
| R13 | D9 | 토큰당·멤버당·쓰기 한도 초과 → 429 + `Retry-After`. 0·파싱 불가 설정은 기본값. 키는 안정 id | 제한기를 지우면 빨강 | #4660·#4661 |
| R14 | D5 | (a) `tools/list`는 범위 ∩ 정책의 도구만. (b) 모든 도구에 주석이 있고 범위 표에서 파생되며 쓰기 도구만 읽기 전용이 아니다. (c) 도구 이름이 Agent Port 카탈로그와 서로소. (d) 각 도구 결과가 대응 REST 행과 같다(채널 제한·본문 제한·표식 포함). (e) `/v1/mcp/me`의 GET/DELETE는 거절(200이 아니다) | 도구 하나의 주석을 반대로 하면 (b) 빨강 | #4661 |
| R15 | D9 | 수락된 모든 요청이 인증 tx 안에서 `auth.dev_token.used` 한 줄을 남기고 `last_used_at` 갱신과 원자적이다. `detail`은 닫힌 어휘뿐(본문·채널 id·쿼리 없음). 거절 행은 상한이 있다 | `used` 행 쓰기를 지우면 빨강 | #4660 |
| R16 | D10 | (a) 파일 폴백은 `umask 000`에서도 디렉터리 0700·파일 0600으로 처음부터 생성되고, 권한이 넓으면 읽기를 거절. (b) 키체인이 있으면 키체인만 쓰고, 없을 때만 파일(표준에러 고지 + `whoami --json`의 `storage`). 키체인 쓰기 실패는 자동 강등이 아니라 오류(`--storage file` 명시 때만 파일). (c) 토큰을 받는 인자 플래그가 없고 `--with-token`은 표준입력만. 비밀이 프로세스 인자 목록에 나타나지 않는다 | 파일을 기본 umask로 만들면 (a), 실패 시 몰래 파일에 쓰면 (b) 빨강 | #4662 |
| R17 | D10 | 만료된 access로 CLI 프로세스 8개를 동시에 호출 → 서버(모의)가 받은 refresh 요청 1건, 재사용 감지 0, 8개 모두 성공 | 파일 잠금을 지우면 빨강 | #4662 |
| R18 | D10 | 비루프백 `http://` 서버는 자격을 보내기 전에 거절. 다른 호스트로의 리디렉트에 `Authorization`을 보내지 않는다. TLS 검증을 끄는 플래그가 없다 | 리디렉트를 자격과 함께 따라가게 하면 빨강 | #4662 |
| R19 | D10 | 명령마다 `--json` golden(`schema` 필드·종료 코드 표). 알 수 없는 필드는 추가만 허용. `oort token` 외의 어떤 명령 출력에도 비밀이 없다(마커) | `whoami`에 토큰 필드를 더하면 빨강 | #4662 |
| R20 | D6 | (E3 뒤) S256 외 거절. `state`·`iss` 불일치 시 CLI 중단. `redirect_uri`가 내장 목록과 정확히 같을 때만 진행하고 아니면 리디렉트 없이 오류. 코드 60초·1회·틀린 verifier 거절. 수신기는 `127.0.0.1`에만 바인드하고 정해진 경로의 한 번의 콜백 뒤 닫힌다. 동의 응답은 `frame-ancestors 'none'`. 발급 범위 ⊆ 요청 ∩ 선택. 동의·교환 두 시점에 정책 평가. **현재 비밀번호 재확인 없이 동의 API를 부르면 코드가 만들어지지 않는다**(틀린 비밀번호 거절, 한도 초과 429) | `plain` 허용 또는 `state` 비교 제거 시 빨강. 동의 API의 재확인 호출을 지우면 빨강 | E3 (체크리스트) |
| R21 | D2·D6·D7 | (a) member가 타 멤버 토큰 폐기 → 없는 id와 같은 404, admin이 owner의 것 → 403, owner가 member의 것 → 200(재호출도 200), 다른 워크스페이스의 id → 404. (b) `?scope=all` 목록은 member·guest 403. (c) L2는 호출한 토큰(계보)만 끄고 같은 멤버의 다른 토큰은 살아 있다(L2에는 id 인자가 없다). (d) 에이전트 멤버 소유의 `dev` 행은 만들 수 없다(CHECK·트리거 또는 발급 조회가 `member.kind='human'`을 요구) | 폐기 SQL에서 `actor_member_id` 술어를 빼면 (a), 발급이 에이전트 멤버를 받아들이게 하면 (d) 빨강 | #4660 |

**구현 메모 (#4660, 2026-10-28)** — 결정은 바꾸지 않고, 구현이 정한 두 가지만 적어요.
- **R11·D4의 「없는 채널과 바이트가 같은 404」는 실제로 403 `{"error":{"message":"not a member of this channel"}}`예요.** 기존 앱이 없는 채널과 비멤버 채널에 이미 주는 응답이 그 403이라서, 제한 밖 채널의 읽기(L4)·스레드(L5)·쓰기(L6)는 그 응답과 상태·본문·헤더가 바이트까지 같아요. 존재 여부를 알려 주지 않는다는 의도는 그대로이고 새 404 분기는 만들지 않았어요. R11의 단정은 숫자 404가 아니라 「없는 채널·비멤버 채널과 같은 응답」으로 읽어요. D10의 종료 코드 표(5 없음 = 404, 채널 제한 포함)는 404를 전제로 적혀 있으니, 이 403을 어느 종료 코드로 둘지는 #4662가 정해요.
- **`sentVia`는 열이 NULL이면 응답에서 키를 빼요(`null`을 싣지 않아요).** 선택 필드는 키를 뺀다는 OpenAPI 전체의 규칙을 따랐어요. 실시간 프레임의 키는 snake_case인 `sent_via`예요.

**구현 메모 (#4661, 2026-10-28)** — 결정은 바꾸지 않고, 구현이 봉인한 것과 구현이 정한 것만 적어요.
- **도구 이름(D5 「#4661이 봉인」)**: `oort_me_whoami`(L1)·`oort_me_channels`(L3)·`oort_me_read`(L4, `threadRootId`가 있으면 L5)·`oort_me_post`(L6)·`oort_me_inbox`(L7). 전부 `oort_me_`로 시작하고 Agent Port 카탈로그(`oort_<명사>_<동사>`)에는 `oort_me_*`가 없어요(R14 c). `search`는 도구가 아니에요(`dev:search`는 이름만).
- **주석은 필요 범위에서만 파생돼요(R14 b)**: `readOnlyHint`는 필요 범위가 `dev:messages:write`가 아닌 모든 도구에서 참이고, `destructiveHint`·`openWorldHint`는 거짓, `idempotentHint`는 참이에요(쓰기는 `clientMsgId`로 한 번만 반영돼요). 도구 목록의 항목은 `ToolDescriptor::for_human` 하나로만 만들어서 범위와 주석이 따로 적힐 수 없어요. Agent Port 항목에는 주석 키가 없고 목록 바이트가 그대로예요.
- **도구 결과는 REST 행의 본문이에요(R14 d)**: 각 도구는 REST 핸들러를 같은 추출자(`Principal`·`DevCredential`)로 직접 불러요. 채널 제한·멤버십·`approvalsPending: []`·`sent_via = 'dev'`는 그 핸들러의 것이라 복사본이 없어요. REST가 4xx로 거절하면 도구 결과는 `isError: true`이고 `structuredContent`가 `{status, error: {message, code?}}`예요. Agent Port의 닫힌 `ToolFailure`와 다르게 한 것은, 이 말이 같은 사람에게 REST가 이미 하는 말이라 존재 여부를 새로 알려 주지 않고 모델이 읽고 고칠 수 있어야 하기 때문이에요. 5xx는 JSON-RPC -32603, 스키마는 통과하지만 못 하는 인자 조합(스레드 읽기에 `before` 등)은 -32602예요.
- **문(D5·R1 b)**: `/v1/mcp/me`는 `require_principal` 밖에 자기 문(`human_mcp::door`)을 달았어요. 안에 두면 에이전트 자격이 닫힌 목록의 403을 받아 「전부 같은 401」이 깨지고 세션 JWT는 통과해요. 문은 ① 운영자가 지정하지 않은 `Origin`을 403(빈 응답, 예산·`used` 행 0)으로, ② 개발자 봉투가 아닌 bearer를 DB를 읽지 않고 모르는 문자열과 같은 401로 거절하고, ③ 개발자 봉투는 REST 행들이 쓰는 `require_dev_principal`에 그대로 넘겨요(닫힌 표 L8·정책·예산·`used` 행). POST 외 메서드는 개발자 토큰이면 닫힌 표의 403이에요.
- **문이 이 라우트에 걸지 못하는 두 예산(R13)**: L8의 범위가 `dev:identity`라서 문은 한 호출이 전송인지 몰라요. `post` 도구가 토큰의 전송 예산(`dev:write:{토큰}`)과 멤버의 전송 예산(`write:send:{멤버}`, `POST …/messages`가 라우트 계층으로 쓰는 것)을 REST와 같은 키·같은 함수로 직접 소비해요. 초과는 429 + `Retry-After` + JSON-RPC -32029예요. 그때 문의 `used` 행은 이미 쓰인 뒤예요(그 POST도 한 번의 사용이고, 토큰당 분당 240이 그 행의 상한이에요).
- **본문 허용목록(D4)**: 도구 입력 스키마가 닫혀 있어(`additionalProperties: false`) 전송의 인자는 `channelId`·`clientMsgId`·`body`·`rootId`·`replyToId` 다섯뿐이에요. REST 요청은 이 다섯에서만 만들고 나머지 필드는 구조체 리터럴에 「없음」으로 적어서, REST 본문에 필드가 늘면 이 곳이 컴파일되지 않아요(허용목록 방식).

**구현 메모 (#4662, 2026-10-28)** — 결정은 바꾸지 않고, 구현이 정한 것과 실제 클라이언트로 확인한 것만 적어요.
- **크레이트**: `server-rust/bins/oort-cli`(crate `oort-cli`, lib `oort_cli`, 바이너리 `oort`). 서버 크레이트를 링크하지 않아요. 서버와 나눠 쓰는 값(클라이언트 id·루프백 포트 5개·콜백 경로·resource 경로·범위 어휘·봉투 접두와 문법·MCP 시대·닫힌 표 L1~L8)은 `tests/wire_constants.rs`가 서버 쪽 정의와 대조해요(서버는 dev-dependency로만 끌어와요). 신규 의존은 `clap`(MIT OR Apache-2.0, 파생 매크로만. `anstyle`·`clap_builder`·`clap_derive`·`clap_lex` 포함)뿐이고 NOTICE·GHCR 번들에 반영했어요. 키체인은 `momo-workd`가 이미 쓰는 `security-framework`, 파일 잠금은 락에 이미 있던 `rustix`예요.
- **종료 코드 5(없음)**: #4660 구현 메모가 남긴 질문의 답이에요. `error.code`가 없는 403(없는 채널·비멤버·채널 제한 밖이 모두 같은 응답)은 5로, 코드가 붙은 403(`dev_scope_denied`·`dev_access_denied`·`dev_route_not_allowed`)은 4로 가요. 3은 401과 로그인 없음(`login_required`)·끝난 계보(`login_expired`), 7은 5xx·네트워크·리디렉트(따라가지 않아요)예요.
- **자격 보관**: macOS는 **로그인 키체인**(서비스 `oort-cli`, 계정 `<origin>|<워크스페이스 id>`, 값은 자격 JSON, iCloud 동기화 끔)이에요. 데이터 보호 키체인(`momo-workd`가 쓰는 것)이 아니에요 — 서명하지 않은 CLI는 `keychain-access-groups` entitlement가 없어 `errSecMissingEntitlement`가 나요. 그 밖의 환경은 `$XDG_CONFIG_HOME/oort/credentials/<해시>.json`(디렉터리 0700·파일 0600을 만들 때부터 그 권한으로, 임시 파일에 쓰고 rename)이에요. 읽을 때는 연 핸들에서 소유자·권한·일반 파일을 검사하고 링크는 `O_NOFOLLOW`로 거절해요. 현재 프로필 포인터 `current.json`(비밀 없음)과 갱신 잠금 `lock`은 키체인이든 파일이든 설정 디렉터리에 있어요. 키체인 쓰기 실패는 오류이고, 파일은 사람이 `--storage file`을 줄 때만 써요. 서명 없는 개발 빌드는 빌드마다 키체인 접근 확인을 물을 수 있어요(서명·공증은 M7 배포 몫, `runtime-unverified`).
- **갱신 직렬화**: `flock` 비차단 + 20ms 폴링(30초 제한) → 잠금 뒤 저장소를 다시 읽어 다른 프로세스가 이미 회전했으면 그 결과를 써요. 토큰 엔드포인트는 로그인 때 메타데이터에서 읽어 자격과 함께 저장하고(갱신 때 다시 발견하지 않아요) 서버 origin과 같을 때만 써요. 회전한 새 쌍을 저장하지 못하면 「다시 로그인」을 말해요(옛 refresh는 이미 죽었어요).
- **`logout`**: 저장된 로그인만 대상이에요. `OORT_TOKEN`은 건드리지도 폐기하지도 않아요(배포가 둔 값이에요). 서버에 닿지 않으면 로컬은 지우고 종료 코드 7로 「설정에서 지워 주세요」를 말해요.
- **브라우저 승인**: 메타데이터의 issuer와 세 엔드포인트가 모두 사용자가 준 서버 origin일 때만 진행해요. 수신기는 `127.0.0.1`의 첫 빈 후보 포트에만 바인드하고, `Host`가 `127.0.0.1:<포트>`인 `GET /callback` 하나만 콜백으로 받아요(그 밖의 요청은 콜백으로 세지 않아요). `state`·`iss`는 상수 시간 비교이고 불일치나 `error`는 교환 전에 중단해요. 응답 페이지는 코드를 되풀이하지 않아요(`no-store`·`Referrer-Policy: no-referrer`·CSP `default-src 'none'`). 교환은 서버 origin의 `token_endpoint`에만 가고, 저장에 실패하면 서버에 열린 세션을 바로 `revoke`해요. 범위는 5개를 모두 요청하고 동의 화면에서 사람이 좁혀요(「읽기만」이 기본) — 「읽기만」 로그인의 `post`는 403 `dev_scope_denied`(종료 코드 4)예요.
- **`mcp` 브리지**: stdin 줄 단위 JSON-RPC → `POST /v1/mcp/me`. 시대는 클라이언트 몫이에요 — `_meta`에 2026-07-28 버전이 있으면 그 헤더(`MCP-Protocol-Version`·`Mcp-Method`·`Mcp-Name`)로, 아니면 2025-11-25로 보내요(`initialize`의 제안이 다르면 2025-11-25로 바꿔 보내고 표준에러에 알려요). 문의 JSON-RPC 응답은 상태와 무관하게 그대로 통과하고(-32601 포함), JSON-RPC 본문이 없는 실패(로그인 없음 -32001·허용 안 됨 -32003·한도 -32029·그 밖 -32603)만 닫힌 어휘로 합성해요. 표준출력은 JSON-RPC만이고, 줄 상한은 문과 같은 64 KiB이며, 로그인이 없으면 말을 시작하기 전에 종료 코드 3으로 끝나요.
- **실제 클라이언트 확인 (이 이슈의 완료 조건)**: 비밀 없는 설정(저장된 로그인만 읽어요)으로 MCP Inspector CLI 2.12.0·Claude Code 2.1.312(`--mcp-config`)·Codex 0.158.0(`-c mcp_servers…`)을 실제 서버·실 PG에 붙여 `tools/list`와 `tools/call`(`oort_me_whoami`)을 확인했어요. Inspector는 2025-11-25를 제안했고, Codex는 2025-06-18을 제안해 브리지가 2025-11-25로 바꿨고 문이 2025-11-25로 답했으며 Codex가 받아들였어요. Claude Code는 먼저 2026-07-28 `server/discover`를 찾아 본 뒤 `initialize`는 2025-11-25로 보내요. **처음 시도에서 Claude Code는 연결에 실패했어요**: 문의 `valid_implementation_info`가 `clientInfo`를 `name`·`title`·`version` 세 키로만 받는데, 사양의 `description`·`websiteUrl`을 함께 보내는 Claude Code가 `-32602`를 받았어요. 브리지가 `clientInfo`를 세 키(문의 길이 한도)로 줄여 보내게 고쳐서 연결돼요(시험: 모의 문도 실제 문처럼 엄격하게, PG 종단 시험은 Claude Code가 실제로 보내는 모양으로). **② 헤더 도우미(`type: http` + `headersHelper`)는 같은 이유로 지금은 연결되지 않아요** — 헬퍼(`oort token --headers`)는 인증을 통과하지만(401이 아니에요) 문이 `initialize`를 400으로 거절해요. 서버 쪽(momo-mcp) 수정 전까지 ②는 광고하지 않아요(후속). Codex의 `http_headers_helper`는 확인하지 않았어요.

**시험 없이 증명하는 것**: 배포(D11)는 M7 게이트 기록, 업계 사실(위 [S])은 출처 링크예요.

## 이행 계획

의존 순서: ADR-0216(이 PR) → #4660 → (#4663 ∥ #4661) → #4662 1단계 → E3(체크리스트) → #4662 2단계(브라우저 로그인). Goal A(데스크탑·iOS 일상 사용, ADR-0187)가 먼저이므로 이 묶음은 그 뒤에 얹는 것을 권해요.

| 순서 | 이슈 | 내용 | 의존 | 정본 | 시험 |
|---|---|---|---|---|---|
| 0 | #4659 | ADR-0186 증보: job 없는 제안·메시지 고정(별도 워커가 병행). 이 ADR은 링크만 | — | D12 | 그 증보 |
| 1 | #4660 | 개발자 토큰 서버: 종류·접두·해시, 닫힌 REST 표 L1~L7, 발급·목록·폐기·자기 폐기, 수명·상한, 폐기 연쇄, 표식·본문 제한, 감사·속도 제한. 스위치는 고정값(`admins`)으로 | 이 ADR | D2·D3·D4·D7·D8·D9 | R1~R13·R15·R21 |
| 2 | #4663 | 설정 › 연결 › 「명령줄·AI 도구」 카드: 프리셋·채널·재인증·한 번만 표시·명령 탭(순위는 D10)·목록·폐기 | #4660 | D2·D4·D6-가·D10 | design-review |
| 2 | #4661 | 사람 MCP `/v1/mcp/me`: `whoami`·`channels`·`read`·`post`·`inbox`, 도구 주석 | #4660 | D5 | R1·R13·R14 |
| 3 | #4662 | `oort` CLI crate. 1단계: 카드 토큰으로 `login --with-token`·`whoami`·`channels`·`read`·`post`·`inbox`·`token`·`mcp`·`logout`. 2단계: 브라우저 `login` | #4660 (+#4661로 `mcp`, E3로 2단계) | D6·D10·D11 | R16~R19 (+R20) |

**체크리스트 — 아직 이슈가 없는 것(이 PR은 새 이슈를 만들지 않아요)**
- [ ] ADR-0162 증보: OAuth 서버의 **사람 주체**(E3) — 내장 클라이언트 `oort-cli`, 고정 루프백 후보 포트, 동의가 연결이 아닌 사람 세션에 결속, 토큰 교환 시 개발자 토큰 발급 — 그리고 flag 개방의 운영 결정·runtime proof. 동의 직전 현재 비밀번호 재확인(D6-나)과 새 계보 발급 알림을 같은 묶음으로 한다
- [ ] ADR-0162 증보: 제3자 클라이언트의 루프백 임의 포트·`localhost`와 CIMD 허용목록 여부(DCR·CIMD의 SSRF 면은 별도 위협 모델이 먼저 필요해서 이 ADR은 열지 않아요, ADR-0162 A4)
- [ ] 관리자 스위치(D3)의 저장·변경 API·UI, 관리자 전체 목록의 강제 폐기 UI, 자격별 최근 호출(진단 기록, ADR-0200 증보 4 모양)
- [ ] 장치 코드(RFC 8628, SSH용) — D6 후속 요구를 수용 기준으로
- [ ] 배포: 데스크탑 번들 동봉 + 「명령줄 도구 설치」 메뉴(M7-I) → 공개 tap(M7-S 뒤)
- [ ] 동의 화면 문구(D6-나의 요소 목록을 바탕으로)
- [ ] 「명령줄에서」 표식의 웹·데스크탑·폰 표시, 폰 승인 화면(장치 코드 단계에 맞춰)
- [ ] 새 개발자 토큰 발급을 다른 세션에 알리는 앱 안 알림(ADR-0195 D-8 모양)
- [x] 역방향 줄: ADR-0162·ADR-0173·ADR-0198 머리에 이 ADR 한 줄(#4660의 PR에서)
- [x] `scripts/oort help` 첫 줄 안내(#4662의 PR에서 했어요)
- [ ] 레포 비밀 스캔 규칙에 `momo_devr?_v1` 패턴 추가 검토(#4660)
- [ ] `docs/security/claims.yaml` 등재: 시험이 생긴 주장만(ADR-0214)

## 이 ADR이 열지 않는 것

> 증보 2026-12-10 (#6694): 검색 · 반응 · 새 DM · 읽음 처리(하나씩) · 멤버 보기 · 업무(목록 · 만들기 · 내 업무 닫기)는 증보가 열었어요. 그 밖은 그대로 닫혀 있어요(증보 「하지 않는 것」).

- 구조 변경(채널 만들기·초대·역할), 승인 카드 결정, 작업 spawn·허락, 에이전트 지시문 수정, 편집·삭제·고정·반응·첨부, 검색, 실시간 구독, inbox 읽음 처리 — 개발자 토큰으로는 전부 닫혀 있어요.
- DCR·CIMD·클라이언트 비밀·introspection(ADR-0162 비목표 유지), 장치 코드, 제3자 클라이언트의 네이티브 OAuth.
- 위임 토큰(`delegation`), 멤버 단위 허용(스위치는 워크스페이스 단위), 에이전트 신원으로 쓰는 CLI 프로필, 에이전트 쪽 연결 요청(D12).
- Windows 빌드, TUI, 자체 업데이트.

## 위험과 미확인

**알려진 한계(받아들인 것)**
- 허용된 범위 안에서는 정보가 옮겨질 수 있어요. 「읽기 + 보내기」 토큰이 한 채널에서 읽고 같은 제한 안의 다른 채널에 쓰는 것을 막지 못해요. 「고른 채널만」과 「읽기만」 기본이 줄여 줄 뿐이에요.
- 즉시 전송은 되돌릴 수 없고(편집·삭제 도구가 없어요), 멘션은 에이전트를 깨워 비용을 만들 수 있어요. 쓰기 예산이 유일한 한도예요.
- 환경 변수로 넘긴 토큰은 도구가 띄우는 하위 프로세스에 상속돼요.
- 비밀번호를 바꾸면 모든 연결이 끊겨요(의도예요).
- refresh 재사용 감지는 응답 유실 재시도에서 오탐해요(다시 로그인).
- 속도 제한 카운터는 프로세스 메모리예요(여러 대면 한도가 늘어요).
- 새 개발자 토큰이 발급돼도 다른 세션에 알리는 앱 안 알림은 아직 없어요(체크리스트).

**`runtime-unverified`**
- 사람 JWT의 Agent Port 거절, 현행 허용목록에서 Claude Code의 `localhost` 임의 포트가 등록되지 않는다는 점은 코드·문서로만 확인했어요(F1·F7). Codex의 고정 포트 통과는 추정이에요.
- `headersHelper`(Claude Code)·`http_headers_helper`(Codex)의 실행·출력 계약과 stdio MCP 호환(`oort mcp`)은 #4662에서 실제 클라이언트로 확인했어요(위 「구현 메모 (#4662)」): stdio는 Inspector·Claude Code·Codex에서 동작하고, Claude Code의 `headersHelper`는 실행·인증되지만 문이 `clientInfo`의 추가 키를 거절해 연결되지 않아요. Codex의 `http_headers_helper`는 확인하지 못했어요.
- 번들 안 바이너리의 코드 서명·공증 요건, 공개 Homebrew의 M7-S 해당 여부, `keyring` 크레이트의 서명 없는 개발 빌드·헤드리스 Linux 동작, 파일 잠금의 네트워크 파일시스템 동작은 실행하지 않았어요.
- `ALTER TYPE … ADD VALUE`와 CHECK 제약이 포함된 migration의 실제 동작(Postgres 18), 확장한 폐기 sweep의 교착 여부는 실행하지 않았어요(R9가 잡아요).
- OAuth 서버는 flag로 닫혀 있고 runtime proof가 없어요. 1단계(브라우저 로그인)는 그 뒤의 일이에요.

## 결재 기록

**planner 재량으로 정한 것**(owner 결정 5개를 구체화한 것 포함, 이탈하면 보고):

| # | 정한 것 | 위치 |
|---|---|---|
| P1 | 종류 하나(`dev`)·형태 둘(카드/로그인 세션), 접두 `momo_dev_v1`·`momo_devr_v1`, access 15분·refresh 30일 유휴·승인 +90일 절대 상한, 멤버당 개수 상한 | D2 |
| P2 | 스위치 값 셋(`admins`/`members`/`off`), guest 불가, 사용 시점 평가, 좁히기·`off` 때 폐기, 워크스페이스 단위(멤버 단위 허용은 후속) | D3 |
| P3 | `required_dev_scope` 표 L1~L8, 라우트 템플릿 키, `dev:` 범위 어휘, 프리셋 변환, 채널 제한(1~50), 본문 제한, `dev:search` 예약만 | D4 |
| P4 | 사람 MCP `/v1/mcp/me`, 단일 audience, 도구 주석, 카탈로그 서로소 | D5 |
| P5 | 카드 발급과 브라우저 승인 직전의 현재 비밀번호 재확인, 내장 클라이언트 `oort-cli`와 고정 루프백 후보, `--with-token`·`OORT_TOKEN` 교량 | D6 |
| P6 | 로그아웃과 개발자 토큰의 비연동, 자기 폐기 L2, 연쇄 sweep을 `dev`까지 확장 | D7 |
| P7 | `message.sent_via` 열(요청이 아니라 자격 종류에서 파생), 「읽기만」 기본 선택, 쓰기 예산 | D8 |
| P8 | 감사 모양, 속도 제한 숫자(240/480/30) | D9 |
| P9 | `oort` 이름 공존안, 1차 명령의 모양·종료 코드·`schema`, 자격 보관·갱신·전송 규칙, 비밀 취급 순위 | D10 |
| P10 | 배포 순서(번들 동봉 → 공개 tap) | D11 |

**#4617 이슈 본문과 다른 곳**(이슈 본문을 크게 고치지 않고 이 ADR이 정본이에요):
- 「ADR-0180 증보의 8자 연결 코드 재사용」 → 방향이 반대라 **문자 집합·MAC·시도 예산만** 후속 장치 코드에서 빌려요(owner 결정 O3과 일치).
- 1차 명령에서 `propose` 제외, 「에이전트 연결 요청 → 승인 카드 → 자격 수령」은 이 ADR 밖(D12).
- 「기존 채널에 멤버 넣기」는 `channel.member.add`로 이미 있어요(F15). 메시지 고정은 #4659, 채널 목록 읽기는 #4661(사람 문)이에요.

**독립 보안 검수.** 새 서브에이전트(`security-engineer`)가 이 ADR 초안만 받아 1회 검수했어요(저장소 코드는 읽기 전용으로 확인). r1 판정은 **FAIL(Blocker 0 · High 5 · Medium 17 · Low 9)** 이었고, AGENTS.md 「반드시 보존할 계약」을 깨는 곳은 없다고 봤어요. High 다섯 개는 문장과 시험 행을 고쳐서 풀었어요(owner 결정 O1~O5와 D 번호는 바뀌지 않았어요).

| 지적 | 고친 곳 |
|---|---|
| H1 inbox(L7)가 채널 제한을 우회해요(승인 카드 목록·`unreadCount`) | D4에 inbox 응답 필드를 모두 정함(`approvalsPending`은 항상 빈 목록, 제한 안에서만 셈, 도메인 인자로 제한), R11 확장, F17 신설 |
| H2 R3이 닫힌 목록을 증명하지 못해요(문서 밖 28개 연산, 키 선택 미보호) | R3의 순회 집합을 `openapi.yaml` ∪ 문서 밖 허용 목록으로 넓히고 마운트 전수 단정·겹침 fixture·라우터가 확정한 라우트 기준을 더함, F18 신설, D4·T9 |
| H3 브라우저 승인이 재확인 없이 90일 계보를 만들어 T7이 다시 열려요 | D6-나에 [허용] 직전 현재 비밀번호 재확인, R20 확장, T7·위험 절·이행 체크리스트 |
| H4 R2의 사보타주가 해시 바꾸기로는 빨강이 안 돼요(형식 필터가 막음) | R2를 「해시가 봉투 전체와 같다」와 「형식 필터」 두 단정으로 분리, D2에 조회 필터 명시 |
| H5 폐기·목록 인가·사람 멤버 한정에 시험이 없어요 | R21 신설, D2·D7 시험 의무 |

같은 검수자가 고친 부분만 1회 다시 확인해서 H1~H5가 모두 **해소**이고 **새 Blocker·High는 없다**고 답했어요(재검수 라운드는 하지 않았어요). 검수가 짚은 사실 오기(F3·F5·F9·F11·F16, 그리고 D7·R9가 말한 코드에 없는 「관리자 세션 종료」 경로)도 바로잡았어요. Medium 17개·Low 9개는 고치지 않고 PR 본문 「후속」에 적었어요(planner 지시).

검수가 하지 않은 것: 시험·빌드·서버 실행(전부 정독), `route_layer` 안에서 `MatchedPath`가 보이는지(`runtime-unverified`, #4660이 먼저 확인), GitHub 이슈·원격 브랜치 번호 충돌(번호는 작성자가 직접 확인). 검수 보고서 원문은 워커 스크래치에 있고, 검증 증거의 정본은 PR 본문이에요.

## 후속

체크리스트 항목들(위 「이행 계획」)이 후속이에요. 이 ADR의 문장 중 구현으로 증명되는 것은 구현 이슈가 R번호 시험과 함께 가져오고, 그 뒤에 `claims.yaml`에 올려요.

## 구현 메모 (#4700 — 브라우저 승인 서버 절반)

D6 (나)의 서버 절반을 구현했어요. 「봉인은 구현 이슈에서」로 남겼던 값과, 이 ADR 문장과 다르게 정하거나 해석한 곳을 적어요. 기본은 **닫힘**이고 flag 개방(운영 결정)과 runtime proof는 이 구현이 열지 않아요(`runtime-unverified`).

| 항목 | 봉인한 값 |
|---|---|
| 내장 클라이언트 | `oort-cli`. 운영자가 `MOMO_AGENT_PORT_OAUTH_CLIENTS`에 같은 id를 등록하면 부팅을 거절해요 |
| 루프백 후보 | `http://127.0.0.1:24681/callback` … `http://127.0.0.1:24685/callback` 5개, 문자열 정확 일치만(전부 32768 미만이라 Linux 임시 포트 범위 밖). #4662의 CLI는 `momo_mcp::oauth::OORT_CLI_LOOPBACK_PORTS`를 그대로 가져가요 |
| 설정 | `MOMO_DEV_LOGIN_OAUTH_ENABLED`(정확히 소문자 `true`만) · `MOMO_DEV_LOGIN_OAUTH_CONSENT_URL`(절대 https, 웹의 `/oauth/cli`) · issuer는 호스티드와 같은 `MOMO_AGENT_PORT_OAUTH_ISSUER`(https 단일 origin). 호스티드 flag와 독립이라 한쪽만 열 수 있고 호스티드 접근자(`is_enabled`·`issuer`·`resource`·`client`)의 뜻은 그대로예요 |
| resource | `<issuer>/v1/mcp/me` — 호스티드 resource와 다른 audience예요 |
| 코드 | `momo_devc_v1.<워크스페이스 id>.<비밀 43자>`, 60초·1회. 원장 `dev_login_authorization`(migration 153)에 봉투 **전체**의 SHA-256만 저장해요 |
| 요청 봉투 | 서명 JWT(HS256, 10분). 호스티드와 **다른** 키 라벨(`momo.dev.login.request.v1.key`)과 `typ`(`momo.dev.login.request.v1`)이라 서로의 봉투를 받지 않아요 |
| authorize | `scope`·`resource` 필수(호스티드와 같은 규칙), `device_name` 선택(80자 이하·제어 문자 불가, 연결하는 쪽이 정한 값). 성공은 **DB 쓰기 0**으로 서명 봉투를 동의 URL의 `?request=`로 302해요 |
| 동의 라우트 | 세션 전용 3개 `…/dev-access/authorization-requests/{preview,approve,deny}`. 오류 코드 `dev_access_denied`·`current_password_incorrect`·`current_password_unavailable`·`dev_login_request_not_found`·`dev_login_already_decided`·`dev_credential_limit` |
| 토큰 응답 | `{access_token, token_type:"Bearer", expires_in:900, refresh_token, scope, workspace_id}` + `no-store`. `workspace_id`는 CLI가 `/v1/workspaces/{ws}/…`를 부르는 데 써요 |
| 감사 | `dev_token.consent_granted`·`consent_denied`·`consent_refused`·`login_issued`·`code_replayed`·`revoked` + 기존 `auth.dev_token.refresh_reuse_detected`. 기기 이름·채널·코드·토큰은 안 들어가요 |

**ADR 문장과 다르게 정하거나 해석한 곳**
1. 토큰 엔드포인트의 모든 실패는 **400 `invalid_grant`**예요(없음·만료·소비·불일치·정책·한도·재사용이 같은 바이트). 시작 프롬프트의 「재사용 → 401」은 OAuth 토큰 엔드포인트 표준과 호스티드 어댑터를 따라 바꿨어요. 재사용 감지는 tx를 Ok로 커밋한 **뒤** 응답해요.
2. #4700 이슈 본문의 「루프백 임의 포트·`localhost`」는 D6(고정 후보·정확 일치)과 달라서 **D6을 따랐어요**. `localhost`·목록 밖 포트·끝 슬래시·`[::1]`·https·쿼리·경로 변형은 모두 리디렉트 없는 400이고 시험으로 못 박았어요. 임의 포트·`localhost`는 제3자 클라이언트 후속(ADR-0162 증보 필요)이에요.
3. ADR-0162 「증보」 전문은 쓰지 않았어요. D6이 이 면을 이미 Accepted로 정했고, ADR-0162 머리에 역방향 한 줄만 남겼어요.
4. 비밀번호 변경·재설정 sweep은 교환 대기 중인 로그인 코드도 같은 tx·같은 잠금 아래에서 `revoked`로 만들어요(안 하면 변경 직후 60초 안에 새 계보가 생겨요). 정지·제거·강등은 **교환 시점의 정책 재판정**(사람·활성·역할)이 코드를 태우고 `invalid_grant`예요.
5. 교환의 잠금 순서는 `peek(잠금 없음) → 멤버 sweep 잠금 → 원장 행 FOR UPDATE → 재판정 → 발급 → 소비 표시`예요(`rotate_dev_refresh_in_tx`와 같은 순서, #3109). 만료는 잠금 대기 뒤를 재도록 `clock_timestamp()`로 판정해요.
6. 로그인 계보 한도(10개)는 동의 때 사전 점검해서 409 `dev_credential_limit`이고, 교환 때 경합으로 한도에 닿으면 코드를 태우고 `invalid_grant`예요.
7. 같은 nonce의 결정은 하나예요(approve 두 번·deny 뒤 approve·approve 뒤 deny는 409 `dev_login_already_decided`). 동의의 비밀번호 한도 키는 카드 발급과 같은 `dev-pw:{워크스페이스}:{멤버}`라서 두 경로를 합쳐 분당 5회예요.

**한계·후속 (이 구현이 하지 않은 것)**
- 공개 token·revoke 라우트에는 속도 제한이 없어요(안정 id가 DB 조회 뒤에야 알려져요). 코드는 256비트라 추측 대상은 아니지만 DB 조회 증폭 한도는 후속이에요.
- 정지·제거·탈퇴의 `revoke_member_tokens_in_tx`는 #3109 sweep 잠금 없이 scan 순서로 `token` 행을 잡아서, 같은 멤버의 refresh 회전(sweep 잠금 + id 순)과 겹치면 PostgreSQL이 한쪽을 `40P01`로 중단시킬 수 있어요(재시도하면 되고 상태 불일치는 없어요). 이 ADR이 그 경로를 바꾸지 않는다고 못 박았고 이 구현도 바꾸지 않았어요. 잠금 순서 정리와 교착 시험은 후속이에요.
- 소각·만료된 원장 행 청소, 「고른 채널만」 프리셋, 새 계보 알림, 동의 문구 다듬기, `docs/security/claims.yaml` 등재, flag 개방과 runtime proof.

## 증보 (#5787) — 두 문이 `clientInfo`의 모르는 키를 받고 읽지 않아요

- Status: **Accepted** (owner 2026-11-14 승인 — QA 제안서 7번 「Claude Code가 직접 붙게 서버 검사 풀기」, 「나머진 다 추천으로 해줘」). 근거는 owner 2026-11-13 「QA 관련해서는 MCP가 있는거 아니야 ? 왜 저렇게 복잡하게 가야하는거야 ?」예요. 공개 API가 받는 범위가 넓어지는 변경이라 이 절이 머지 조건이에요(ADR-0100).

위 「구현 메모 (#4662)」의 실측대로 Claude Code는 `clientInfo`에 사양의 `description`·`websiteUrl`을 함께 보내고, 문(`momo-mcp`의 `valid_implementation_info`)은 `name`·`title`·`version` 밖의 키가 있으면 `-32602`로 거절했어요. 그래서 설정 카드가 안내하는 `.mcp.json`(`type: http`, 값은 환경 변수)으로 Claude Code를 붙이면 손잡기에서 끊겼고, 붙는 길은 `clientInfo`를 세 키로 줄여 보내는 `oort mcp` 브리지뿐이었어요(바이너리는 아직 배포 전). **이제 문은 모르는 키를 받고, 그 값을 읽지 않아요.** 값을 꺼내는 코드가 없으니 응답·로그·감사·DB 어디에도 남지 않아요(거절 진단 로그 `request_shape`는 원래 중첩 키 이름을 싣지 않고, 호출 기록 `call_shape`·`auth.dev_token.used`는 닫힌 어휘이고, 호스티드 pairing은 원래 `name`·`version`도 저장하지 않아요). **그대로인 것**: 세 키의 모양과 길이(`name` 1–128·`version` 1–64 바이트는 필수, `title` 1–128은 선택), `clientInfo`가 객체여야 한다는 것, legacy `initialize`의 `params` 닫힌 키 목록과 modern `_meta`의 버전·capabilities 검사, 파싱 직후 본문 전체에 거는 요청 상한(본문 64 KiB와 문자열·개수·깊이 상한 — 모르는 키 안에도 그대로 걸려요), 인증·문·토큰 범위·도구 목록. **두 문에 같은 규칙**이에요. Agent Port(`/v1/mcp/agent-port`)와 사람 MCP(`/v1/mcp/me`)는 같은 wire core를 쓰고, 두 문 모두 `clientInfo`는 권한의 근거가 아닌 표시용 힌트예요(ADR-0162 D6). 사양을 따르는 다른 클라이언트도 같은 키를 보내니 문마다 다르게 둘 까닭이 없어요. 공개 계약 `AgentPortClientInfo`(두 문이 같이 씀)는 `additionalProperties: true`로 고치고 이 규칙을 적었어요. 시험은 `server-rust/crates/momo-mcp/tests/client_info.rs`(두 문 × 두 시대, 사보타주로 빨강 확인)와 `human_mcp_conformance_pg.rs`의 Claude Code 손잡기 시험(실 PG, 감사 행 전수 검사)이에요. 위 「② 헤더 도우미」를 막던 서버 쪽 이유도 이것으로 풀렸지만, `oort` 바이너리 배포(D11)와 `OORT_CLI_VERIFIED` 켜기는 이 증보 밖이에요.

## 증보 2026-12-10 (#6694) — 모든 멤버에게 열기(게스트는 읽기만), 연결마다의 범위와 관리자 상한, 도구 넓히기, 설치 돕기

- Status of the amendment: **Accepted** (2026-12-11 채택, 이슈 `#6833`). owner 2026-12-10 결정(아래 O6~O17)을 반영했고, 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났어요(기안 PR `#6705`). 채택됨 — 구현 칸의 머지 조건이 충족됐어요([ADR-0100](0100-decision-governance.md)).
- owner 결정(2026-12-10): 아래 「owner 결정」 표의 O6~O17이에요. 이 증보에서 planner 재량으로 정한 것(**[권장]**)은 끝의 「결재 기록(증보)」 표에 따로 적었고, 두 표를 섞지 않아요.
- 본문과 부딪히는 곳은 이 증보가 우선해요: 본문 「소유자 · 관리자 기본」(O2), 「게스트는 어떤 값에서도 못 쓴다」(D3), 닫힌 표와 범위 목록(D4), 「이 ADR이 열지 않는 것」.
- 번호: 본문의 D1~D12 · L1~L8 · R1~R21 · T1~T15 · O1~O5에 이어 **D13~D30 · L9~L19 · R22~R35 · T16~T32 · O6~O17**을 써요. 이 증보의 코드 사실은 **F-1~F-37**(본문 F1~F18과 구분), 보안 불변식은 **I-1~I-16**예요. 이 증보의 수용 기준 번호(R22~R35)는 [ADR-0229](0229-who-can-do-what.md)의 권한 표 줄 번호(R01~R78)와 글자가 겹치므로, 서로 다른 문서를 부를 때는 늘 문서 이름을 붙여 적어요(예: 「ADR-0216 증보 R24」, 「ADR-0229 R59」).
- 관계: [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G1~G7(업무 네 길) · [ADR-0229](0229-who-can-do-what.md)(권한 표 D2 머리말과 R12 · R59 · R60 · R61 「지금 · 근거」 칸) · [ADR-0219](0219-workspace-guests.md)(게스트) · [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 8 · 9(에이전트 쪽은 그대로) · [ADR-0226](0226-structured-refs-and-origin-marker.md)(참조는 자리표까지) · [ADR-0228](0228-agent-execution-model-access-and-vault.md)(「내 도구」와 자동 설치 0건) · [ADR-0190](0190-local-terminal-lane.md)(맥 앱의 실행 허용 목록 — 설치 돕기의 맥 앱 길은 그 문서의 증보가 따로 정해요).
- 표기: **[권장]** planner 재량으로 정한 결정(구현이 봉인) · `runtime-unverified` 실행해 보지 않음. 코드 사실은 `track/engine` `5ae554b9d` · `track/uxui` `c6d631ee6`을 읽어 얻었어요. 이 PR은 문서와 권한 표 파일만 바꿔요.

### owner 결정 (2026-12-10)

| # | 정한 것 | 이 증보에서 |
|---|---|---|
| O6 | 처음부터 **모든 멤버**가 쓸 수 있어요 | D13 |
| O7 | **에이전트처럼 권한을 설정**할 수 있어요: 연결마다 할 수 있는 일을 고르고, 워크스페이스 관리자가 상한을 둬요 | D14 · D15 · D16 |
| O8 | 연결은 **그 멤버의 권한보다 더 많은 것을 보거나 실행할 수 없어요**. 멤버 권한이 줄면 바로 따라 줄어요. 게스트 · 읽기 하한 · 비공개 채널 · 보관 채널 · 권한 표의 역할 판정이 모두 그대로 걸려요 | D14 · 보안 불변식 |
| O9 | 이번에 여는 도구: **업무(만들기 · 상태 바꾸기 · 목록) · 검색 · 반응 · 새 DM 열기 · 읽음 처리** | D17~D23 |
| O10 | 관리자 상한의 처음 값은 **모두 허락**. 연결의 처음 값은 계속 「읽기만」이고, 쓰기는 멤버가 연결마다 골라 켜요. 관리자는 필요할 때 좁혀요 | D16 |
| O11 | **연결로는 내가 담당인 업무만 닫아요.** 남의 업무 닫기 · 담당자 바꾸기는 앱에서만 해요 | D19 |
| O12 | 새 DM은 **사람과 에이전트 모두**에게 열어요(지금 REST 그대로) | D22 |
| O13 | **게스트도 읽기만** 쓸 수 있어요. 게스트의 연결은 읽기 범위만 고를 수 있고, 게스트 규칙은 길마다 그대로 걸려요 | D13 · D14 · D29 |
| O14 | 읽음 처리는 **채널 하나 · 받은함 한 건씩만** 해요. 전체 읽음은 앱에서만 해요 | D23 |
| O15 | DM 상대를 찾도록 **멤버 명부 도구도 함께** 열어요(이름 · 역할을 연결이 읽게 돼요) | D15 · D17 · D28 |
| O16 | 업무 도구는 **업무 화면 칸과 같은 승격에 함께** 실어요 | D19 |
| O17 | Claude Code · Codex CLI · Grok Build · Antigravity에 **oort의 MCP 연결과 스킬을 바로 설치**하게 도와요(필요하면 권한을 받아서). 안 될 때를 위해 **붙여 넣을 프롬프트**를 주고, 이 내용을 **공식 문서**에 담아요 | D30 |

### 지금 있는 것 (코드 사실, `track/engine` `5ae554b9d` · `track/uxui` `c6d631ee6`)

| # | 사실 | 근거 |
|---|---|---|
| F-1 | 누가 쓸 수 있는지는 `admins` 고정값이고 쓸 때마다 다시 판정해요. 바꾸는 길은 없어요. 이미 구현된 OAuth 브라우저 로그인 경로(`preview` · `approve` · `redeem` · `refresh`)도 같은 고정 스위치만 봐요 | `server-rust/crates/momo-auth/src/dev_token.rs:248-259`, `:1379` · `server-rust/bins/momo-server/src/dev_access.rs:403`, `:470` · `server-rust/bins/momo-server/src/routes/dev_access.rs:114` · `server-rust/bins/momo-server/src/routes/dev_login_oauth.rs:541-615`, `:626-816`, `:996-1091` · `server-rust/crates/momo-auth/src/dev_login.rs:440-492` |
| F-2 | 범위 낱말은 다섯이고 DB CHECK가 그 다섯만 받아요. `dev:search`는 이름만 잡아 뒀어요 | `server-rust/crates/momo-auth/src/dev_token.rs:64-97` · `server/Migrations/152_dev_token.sql:104-112` |
| F-3 | 연결 표식(`DevCredential`)을 받는 핸들러는 글 읽기 · 보내기, 채널 목록, 받은함 목록(채널 한정 적용)과 승인 결정 · 발급 라우트(전면 거절)뿐이에요. 검색 · 반응 · DM 열기 · 읽음 · 업무 · 명부 핸들러는 연결 표식을 받지 않아요 | `server-rust/bins/momo-server/src/dev_credential.rs:9-19` · `server-rust/bins/momo-server/src/routes/messages.rs:888-901`, `:1107-1113` · `server-rust/bins/momo-server/src/routes/channels.rs:172` · `server-rust/bins/momo-server/src/routes/inbox.rs:197-212` |
| F-4 | 업무 길은 「앱의 사람 세션만」을 두 겹으로 막아요. 둘째 겹(`person_session`)은 개발자 토큰이 사람으로 보인다는 것을 알고 일부러 넣은 검사예요 | `server-rust/bins/momo-server/src/routes/work_items.rs:13-20`, `:177-191` · `server-rust/bins/momo-server/src/auth.rs:129-140` |
| F-5 | 업무의 보이는 범위는 「보관되지 않은 집 채널의 활성 멤버」 한 술어예요. 안 보이는 번호 · 없는 번호 · 다른 워크스페이스 번호가 같은 404예요 | `server-rust/bins/momo-server/src/routes/work_items.rs:29-33`, `:94-103` |
| F-6 | 업무 만들기는 게스트 거절(403), 집 채널 멤버가 아니면 404, 담당 · 요청 · 대신한 사람 · 만든 사람을 모두 호출자로 채워요. 요청 본문은 `{title, homeChannelId}`로 닫혀 있어서 멱등 키가 없어요 | `server-rust/bins/momo-server/src/routes/work_items.rs:21-24`, `:311-352` |
| F-7 | 업무 닫기(완료 · 취소)는 담당자(게스트 아님) 또는 공간 관리자만 해요. 이미 닫혔으면 409예요. REST에 있는 상태 바꾸기는 닫기 하나뿐이에요(다시 열기 없음) | `server-rust/bins/momo-server/src/routes/work_items.rs:236-248`, `:476-515` |
| F-8 | 담당자 바꾸기 · 진행 기록 쓰기 · 인계 대기 읽기는 따로 길이 있어요 | `server-rust/bins/momo-server/src/lib.rs:2191-2210` · `server-rust/bins/momo-server/src/routes/work_item_events.rs:4-7` |
| F-9 | 검색은 멤버십을 JOIN으로 걸고, 범위는 「워크스페이스 전체」 또는 「채널 하나」 둘뿐이에요. 채널을 주면 멤버가 아닌 채널과 없는 채널이 같은 404예요. 이 길에는 호출 제한이 없어요 | `server-rust/crates/momo-messaging/src/search.rs:57-70`, `:314-341` · `server-rust/bins/momo-server/src/routes/search.rs:19-36`, `:49-58`, `:116-120` |
| F-10 | 반응은 글 id로 부르는 길이라 경로에 채널이 없어요. 판정은 「그 글의 채널 멤버인가」이고, 지워진 글에는 못 달고, 팀 이모티콘은 활성일 때만 달고, 같은 반응을 다시 달아도 아무 일도 안 생겨요(멱등) | `server-rust/bins/momo-server/src/lib.rs:1160-1163` · `server-rust/bins/momo-server/src/routes/messages.rs:2051-2100` · `server-rust/crates/momo-messaging/src/interaction.rs:582-594`, `:1348-1398` |
| F-11 | 1:1 DM 열기는 「이미 있으면 찾고 없으면 만들기」예요(멱등). 대상이 활성 멤버인지만 봐요 — 사람 · 에이전트 · 게스트를 가르지 않아요. 보관된 DM이면 되살리고, 나갔던 자리도 다시 들어가요 | `server-rust/bins/momo-server/src/routes/dms.rs:181-230` · `server-rust/crates/momo-messaging/src/dm.rs:233-262`, `:299-320` |
| F-12 | 그룹 DM 만들기는 앱의 사람 세션만 받아요 | `server-rust/bins/momo-server/src/routes/dms.rs:232-247` |
| F-13 | 읽음 길은 셋이에요: 채널 읽음 위치 `PUT …/channels/{ch}/read-state`(위치는 뒤로 가지 않아요), 받은함 한 건 `PUT …/inbox/{item}/read`, 받은함 전체 `POST …/inbox/read-all`. 채널 읽음 요청은 `read_intent` · `mark_unread_before_seq`도 받고, 「안 읽음으로 표시」는 `explicit_open`만 지워요 | `server-rust/bins/momo-server/src/lib.rs:1838-1880` · `server-rust/bins/momo-server/src/routes/read_state.rs:16-20`, `:119-174` · `server-rust/bins/momo-server/src/routes/inbox.rs:286-330` |
| F-14 | 「DM 나가기」 읽기 하한은 `message` 표의 RLS 정책이 걸어요. 판정에 쓰는 값은 사람 세션 문과 개발자 토큰 문 둘 다에서 묶여요 | `server/Migrations/180_dm_leave_history_floor.sql:45-58` · `server/Migrations/183_dm_leave_floor_policy_once_per_statement.sql` · `server-rust/crates/momo-db/src/tenant.rs:30-40` |
| F-15 | 사람용 MCP 도구는 REST 핸들러를 직접 불러서 라우트 계층의 예산을 건너뛰어요. 그래서 보내기 도구가 예산 둘을 직접 써요 | `server-rust/bins/momo-server/src/routes/human_mcp.rs:36-45` · 본문 구현 메모 (#4661) |
| F-16 | 도구 주석은 「쓰기 범위는 하나」라는 전제로 만들어요(`readOnlyHint`는 보내기 범위만 거짓, `idempotentHint`는 늘 참) | `server-rust/crates/momo-mcp/src/tools.rs:80-87` |
| F-17 | 보낸 글에는 서버가 `sent_via = 'dev'`를 써요. 화면 쪽 코드에는 이 값을 읽는 곳이 없어요(웹 · 폰 · 데스크탑 · 코어에서 `sentVia` · `sent_via` 검색 0건) | `server-rust/bins/momo-server/src/routes/messages.rs:901`, `:1040` · 본문 D8 · `track/uxui` `c6d631ee6` |
| F-18 | 업무 만들기 · 닫기, 반응 달기 · 떼기의 감사 줄에는 이미 「어느 토큰으로 했는지」가 실려요 | `server-rust/bins/momo-server/src/routes/work_items.rs:354-365` · `server-rust/bins/momo-server/src/routes/messages.rs:2064`, `:2085-2095` |
| F-19 | 업무 표와 REST는 `track/engine`에만 있어요. 화면(`track/uxui` 웹 · 폰 · 코어)에는 `work-items` 호출이 0건이에요 | `server/Migrations/187_work_item.sql` · `197_work_item_lockdown.sql` · `200_work_item_event.sql` · `206_work_item_handoff.sql` · `track/uxui` `c6d631ee6` |
| F-20 | ADR-0229의 일부는 서버에 들어와 있어요(분류 · 채널 보관 · 일감 인계, 그리고 권한 표를 실제 라우트로 재는 시험 — ADR-0229 R59 · R60 · R61 · R71 포함). 다만 에이전트의 「접근 권한 층」(채널별 읽기 세 단계)의 코드와 화면은 찾지 못했어요(이름으로 찾은 결과라 없다는 증거는 아니에요) | `server-rust/bins/momo-server/tests/permission_matrix_pg.rs:1-19` · `docs/api/permission-matrix.golden.json` · `docs/adr/0229-who-can-do-what.md` D3 · `docs/adr/0162-external-agent-reception-agent-port.md` 증보 9 N2 |
| F-21 | 기밀 채널(ADR-0231)은 결정만 있고 migration이 없어요(`channel_file_policy` 구현 검색 0건) | `docs/adr/0231-file-collections-and-confidential-channels.md:85-95` |
| F-22 | 개발자 문은 요청 전체를 「사람 요청자」 값 안에서 돌려요. 사람용 MCP 문도 같은 함수를 부르므로, 도구가 여는 모든 트랜잭션에 읽기 하한의 판정 값이 묶여요 | `server-rust/bins/momo-server/src/dev_access.rs:337-341` · `server-rust/bins/momo-server/src/routes/human_mcp.rs:146` · `server-rust/crates/momo-db/src/tenant.rs:40`, `:50-72` |
| F-23 | 하한 시험은 앱 세션의 REST 검색과 MCP의 읽기 도구를 각각 재요. MCP 경로의 검색 · 반응은 도구가 아직 없어서 시험도 없어요 | `server-rust/bins/momo-server/tests/dm_leave_conformance_pg.rs:689`, `:727` · `server-rust/bins/momo-server/tests/dm_leave_copies_pg.rs:692-701` |
| F-24 | 검색은 `message` 표를 테넌트 트랜잭션에서 읽고(하한 정책이 걸리는 자리), 반응은 글을 잠그며 읽어요. 하한 아래 글에 대한 MCP 경로의 검색 · 반응은 도구가 아직 없어 실행으로 확인하지 않았어요(`runtime-unverified`) | `server-rust/crates/momo-messaging/src/search.rs:350` · `server-rust/crates/momo-messaging/src/interaction.rs:274-283` |
| F-25 | 읽기 하한 칸(`history_from_seq`)에 값을 넣는 코드는 1:1 대화 나가기뿐이에요. 게스트의 입장 하한 · 둘째 벽(ADR-0219 GS-12 · GS-17)과 `guest_expires_at` 열(GS-9)은 아직 코드에 없어요(GS-0 상태). 개발자 토큰 조회(`RESOLVE_DEV_TOKEN_SQL`)는 토큰 자체 만료(`t.expires_at > now()`)와 `m.status = 'active'` · `m.deleted_at IS NULL`만 검사하고, 게스트의 읽기는 지금 길마다의 거르기에 기대요 | `server-rust/crates/momo-messaging/src/dm_leave.rs` · `server-rust/crates/momo-auth/src/dev_token.rs:588-597` · `server/Migrations/180_dm_leave_history_floor.sql` · `183_dm_leave_floor_policy_once_per_statement.sql` · `docs/adr/0219-workspace-guests.md:79-80` |
| F-26 | 1:1 DM 열기는 방 · 순번 · 멤버 자리만 써요. 실시간 프레임 · 받은함 항목 · 푸시 · 감사 줄을 쓰지 않아요(감사 줄은 그룹 DM 길에만 있어요). 상대에게는 다음에 DM 목록을 받을 때 빈 방이 보여요 | `server-rust/bins/momo-server/src/routes/dms.rs:182-230`, `:302` · `server-rust/crates/momo-messaging/src/dm.rs:242-330`, `:500-509` |
| F-27 | DM 열기는 보관된 방을 되살리고, 두 참여자 모두의 나간 표시를 지워요 | `server-rust/crates/momo-messaging/src/dm.rs:301`, `:319` |
| F-28 | 반응 판정은 「글이 있고, 그 채널을 나가지 않은 멤버」뿐이에요. 보관 여부를 보지 않아서 보관된 채널의 글에도 지금은 반응이 달려요 | `server-rust/crates/momo-messaging/src/interaction.rs:582-594` · `server-rust/crates/momo-messaging/src/identity.rs:130-145` |
| F-29 | 채널 읽음은 보관된 채널이면 멤버가 아닐 때와 같은 403이에요. 받은함 한 건 읽음은 항목 id와 주인만 보고 채널을 보지 않아요(보관된 채널의 항목도 읽음이 돼요) | `server-rust/crates/momo-messaging/src/read_state.rs:446-474` · `server-rust/bins/momo-server/src/routes/read_state.rs:119-174` · `server-rust/crates/momo-messaging/src/inbox.rs:497-512` |
| F-30 | 읽음 위치와 받은함 읽음의 방송은 본인의 채널로만 나가요. 남에게 보이는 「읽음 확인」이 아니에요 | `server-rust/crates/momo-messaging/src/read_state.rs:206-209`, `:598-616` · `server-rust/crates/momo-messaging/src/inbox.rs:522-537` |
| F-31 | 멤버 명부는 `GET …/roster`와 별칭 `GET …/members` 두 길, 한 핸들러예요. 활성 워크스페이스 멤버면 읽어요. 게스트에게는 쿼리가 「같은 채널에 있는 사람」만 남기고 채널 수 · id도 함께 좁혀요. 한 번에 200명(최대 500명)이에요 | `server-rust/bins/momo-server/src/lib.rs:1371-1372` · `server-rust/bins/momo-server/src/routes/roster.rs:290-345` · `server-rust/crates/momo-messaging/src/identity.rs:486-495`, `:658-662` |
| F-32 | 명부 응답에는 이름 · 멘션 이름 · 역할 말고도 이메일 · 들어가 있는 채널의 id와 수 · 시간대 · 온라인 여부, 에이전트의 주인 · 모델 · 실행 사실이 실려요. 정지된 사람은 앱의 온전한 세션을 가진 관리자가 청할 때만 나와요(개발자 토큰에는 안 나와요) | `server-rust/bins/momo-server/src/dto.rs:3698-3830` · `server-rust/bins/momo-server/src/routes/roster.rs:39-80` |
| F-33 | 지금 스위치 값 셋 어디에도 게스트가 들어 있지 않아요 | `server-rust/crates/momo-auth/src/dev_token.rs:248-259`, `:271-277` |
| F-34 | 맥 앱에는 「공식 명령줄 도구에 MCP 항목을 대신 넣는」 코드와 규율이 이미 있어요: 허용 명령은 정확히 둘, 연결 값은 인자 · 환경 변수 · 로그에 없음(앱이 헤더 도우미 노릇을 함), 종료 코드만 읽음, 실패하면 수동 길, 앱이 넣은 것만 지움. 에이전트 신원용이었고 지금은 부르는 곳이 없어요 | `track/uxui` `clients/desktop/src-tauri/src/agent_port.rs:12-58`, `:88-101`, `:434` · `docs/adr/0190-local-terminal-lane.md:446-471` |
| F-35 | 맥 앱이 찾는 「내 도구」는 Claude Code · Codex(로그인 상태까지), Grok Build · Gemini CLI(설치 여부만)예요. Antigravity는 목록에 없어요. 설치만 보는 도구는 한 번도 실행하지 않아요 | `track/uxui` `clients/desktop/src-tauri/src/harness_status.rs:60-71`, `:82-91` · `docs/adr/0228-agent-execution-model-access-and-vault.md:35`, `:253` |
| F-36 | 공식 문서는 `clients/site/docs/{ko,en}/`의 여섯 쪽으로 못 박혀 있어요(빌드가 쪽 목록을 대조해요). 쪽을 더하려면 빌드와 확인 스크립트를 함께 고쳐요. 사이트는 M7-S 전까지 팀 한정(검색 노출 없음)이에요 | `track/uxui` `clients/site/build.py:60`, `:629-632` · `clients/site/README.md:5-9` |
| F-37 | 연결을 만들 때 고르는 「쓰는 도구」는 화면에 셋(Claude Code · Codex · 직접 명령), DB에 넷(`other` 포함)이에요. Grok Build · Antigravity 값은 없어요. 판정에 쓰지 않는 표시용 값이에요 | `track/uxui` `packages/momo-core/src/features/auth/devAccessModel.ts:165` · `server/Migrations/152_dev_token.sql:90-93` |

### 맥락

사람용 문은 「읽기 · 보내기 · 받은함」 다섯 도구로 섰고, 소유자 · 관리자만 쓸 수 있어요. 코딩 도구 안에서 일하는 사람이 실제로 하려는 일은 그보다 넓어요: 하던 일을 업무로 남기고, 지난 대화를 찾고, 가볍게 확인을 남기고, 아직 대화가 없던 사람에게 말을 걸고, 읽은 것을 읽었다고 해 두는 일이에요. 한편 도구가 넓어지면 「도구가 읽은 글에 심긴 지시로 내 이름의 일이 벌어지는」 위험도 같이 넓어져요. 그래서 이 증보는 넓히는 것과 좁히는 손잡이를 함께 정해요.

### D13. 누가 — 모든 멤버, 게스트는 읽기만 [owner 결정 O6 · O13, 세부는 권장]

- 스위치 「명령줄 · AI 도구 접근」의 **기본값을 `admins`에서 `members`로** 바꿔요. 값 셋(`admins` · `members` · `off`)과 쓸 때마다 다시 판정하는 규칙, `off` · 좁히기(`members` → `admins`) 때 같은 트랜잭션에서 폐기하는 규칙은 본문 D3 그대로예요. 좁히기(`members` → `admins`) 때는 `member`뿐 아니라 `guest`의 연결도 함께 폐기해요.
- 스위치의 저장과 바꾸는 길(`PATCH …/dev-access`)은 본문 D3과 이행 계획 체크리스트가 이미 Accepted로 잡아 둔 일이에요. 이 증보는 기본값과 게스트 줄만 바꿔요.
- **게스트는 `members`일 때 읽기만 쓸 수 있어요**(O13). 자세한 규칙은 D29에 모았어요. **에이전트 멤버는 어떤 값에서도 못 써요**(본문 D3 그대로).
- 멤버가 **게스트로 바뀌면 그 사람의 연결을 같은 트랜잭션에서 폐기**해요 **[권장]**. 발급 뒤에는 범위를 못 바꾸므로(본문 D2) 멤버일 때 고른 쓰기 범위가 연결에 그대로 남아요. 쓸 때의 역할 상한(D14-2)이 닫아 주긴 하지만, 다시 멤버가 되면 그 범위가 말없이 되살아나요. 지금 역할을 바꾸는 함수(`server-rust/crates/momo-settings/src/membership_lifecycle.rs:306`)에는 토큰을 폐기하는 호출이 없어요(폐기 호출은 정지 · 제거 · 탈퇴 길 `:514` · `:567`과 `server-rust/bins/momo-server/src/routes/workspaces.rs:350`뿐). [ADR-0229](0229-who-can-do-what.md) D3이 게스트 전환 때 발급 키를 회수하는 것과 같은 꼴이에요.
- **교환 대기 중인 OAuth 로그인 코드(`dev_login_authorization`)도 함께 소각해요.** 멤버 → 게스트 전환과 스위치 `off` · 좁히기(`members` → `admins`)는 `revoke_member_dev_tokens_in_tx`(`server-rust/crates/momo-auth/src/dev_token.rs:1696-1717`, `#3109` 잠금 순서)와 같은 방식으로 카드 토큰 · 로그인 계보(access · refresh)와 함께 교환 대기 중인 OAuth 로그인 코드를 같은 트랜잭션에서 소각해요(전환 직후 60초 안에 새 계보가 열리는 창을 닫아요).
- **OAuth 브라우저 로그인 4지점(`preview` · `approve` · `redeem` · `refresh`)도 같은 정책을 강제해요.** 스위치 · 게스트 허용 · 워크스페이스 상한 · 게스트 역할 상한 · 범위 조합 규칙은 카드 발급과 데이터 문뿐 아니라 OAuth `preview` · `approve` · `redeem` · `refresh`(`routes/dev_login_oauth.rs` · `dev_login.rs` · `dev_token.rs`)에서도 서버가 강제해요.
- **출하 순서(I-16)**: 스위치 기본값을 `admins`에서 `members`로 바꾸는 변경은 관리자가 그 값을 바꾸고 좁히는 손잡이(스위치 `PATCH …/dev-access` · 끄기 · 범위 상한 · 「게스트의 연결 허용」 · 멤버별 일괄 끊기의 API와 설정 화면) 및 게스트의 읽기 전용 역할 상한 · 게스트 기록 하한(게스트는 읽기만, R32 연결 본문 = 앱 세션 본문 초록)과 **같은 출하에 함께** 나가야 해요. 손잡이 없이 기본값만 먼저 `members`로 바꾸는 출하는 금지해요(본문 D3의 「스위치가 없는 동안 안전한 기본은 `admins`」 원칙을 이어받아요). 「게스트의 연결 허용」 처음 값 「켬」도 이 불변식에 묶여요.
- **기존 워크스페이스 이행 안내**: 따로 스위치 값을 정한 적 없는 기존 워크스페이스도 위 같은 출하에서 새 기본값(`members`, 「게스트의 연결 허용」 켬)을 따르며, 별도의 자동 일괄 푸시 · 이메일 알림은 보내지 않고 승격 안내와 관리자 설정 화면의 현재 상태 표시로 알려요(관리자가 같은 출하에 실린 손잡이로 바로 `admins` · `off`로 좁히거나 게스트 허용을 끌 수 있어요).
- **시험 의무: R22 · R32**

### D14. 권한 모형 — 다섯 겹의 교집합, 요청마다 [owner 결정 O7 · O8 · O13]

연결이 한 요청에서 할 수 있는 일은 아래 다섯을 **모두** 지난 것뿐이에요.

1. **그 멤버의 지금 권한.** 같은 일을 앱에서 했을 때 서버가 내리는 판정 그대로예요(역할 · 채널 멤버십 · 게스트 여부 · 담당자 여부 · 읽기 하한 · 보관). 연결은 기존 REST 핸들러를 그대로 부르므로 이 판정을 따로 베끼지 않아요.
2. **역할 상한.** 게스트의 연결은 읽기 범위만 통해요(D29). 게스트가 앱에서는 할 수 있는 일(초대받은 채널에 글 쓰기 등)도 연결로는 못 해요.
3. **워크스페이스 상한**(D16). 관리자가 이 워크스페이스의 연결에 허락한 범위예요.
4. **연결의 범위**(D15). 만든 사람이 그 연결에 고른 범위예요.
5. **연결의 채널 한정.** 한정이 있으면 그 채널들과 지금 멤버십의 교집합 안에서만 움직여요.

- 이 다섯 겹의 교집합은 **전제 조건 셋(멤버가 활성 상태이고, 토큰이 만료 · 폐기되지 않았으며, 워크스페이스 스위치(`admins` · `members` · `off`)와 게스트일 때 「게스트의 연결 허용」이 통과)**을 매 요청마다 먼저 지날 때만 성립해요(I-2).
- 다섯 가운데 어느 것도 **넓히지 못해요.** 연결 표식은 좁히는 데만 쓰고, 표식이 있다는 이유로 허용되는 일은 없어요(지금 코드의 규칙 그대로 — `server-rust/bins/momo-server/src/dev_credential.rs:14-19`).
- 다섯 모두 **요청마다 다시** 봐요. 역할이 내려가거나, 채널에서 나가거나, 담당자가 바뀌거나, 관리자가 상한을 좁히면 다음 요청부터 그만큼 줄어요. 따로 도는 청소를 기다리지 않아요.
- 2~5에 걸려 안 되는 일은 **없는 것과 같은 응답**을 내요(채널 한정 밖의 글 · 업무 · 받은함 항목은 없는 것과 같은 404/403, 범위가 없는 도구는 목록에도 없고 부를 수도 없음).
- 발급 뒤에는 범위 · 채널 한정 · 만료를 바꿀 수 없다는 규칙은 본문 D2 그대로예요. 넓히려면 새로 만들고 옛것을 지워요.

### D15. 범위 낱말과 조합 규칙 [권장 — 이름은 구현이 봉인]

| 화면 낱말 | 서버 범위 | 여는 것 | 함께 있어야 하는 범위 | 게스트 |
|---|---|---|---|:-:|
| (늘 포함) | `dev:identity` | 내 연결 확인 · 스스로 끊기 · 사람용 문 | — | ○ |
| 읽기 | `dev:channels:read` · `dev:messages:read` · `dev:inbox:read` | 채널 목록 · 글과 스레드 · 받은함(기존) | — | ○ |
| 보내기 | `dev:messages:write` | 글 보내기(기존) | 읽기 | × |
| 검색 | `dev:search`(잡아 둔 이름을 써요) | 글 검색 | 읽기 | × [권장] |
| 반응 | `dev:reactions:write` | 반응 달기 · 떼기 | 읽기 | × |
| 새 DM 열기 | `dev:dms:open` | 1:1 DM 열기 | 읽기. **채널 한정이 있는 연결에는 줄 수 없어요**(D22) | × |
| 읽음 처리 | `dev:read-state:write` | 채널 읽음 위치 · 받은함 한 건 읽음 | 읽기 | × |
| 멤버 보기 | `dev:members:read` | 멤버 명부(이름 · 멘션 이름 · 역할 · 종류) | —. **채널 한정이 있는 연결에는 줄 수 없어요**(D28) | × [권장] |
| 업무 보기 | `dev:work:read` | 업무 목록 · 하나 읽기 | — | × [권장] |
| 업무 만들기 · 닫기 | `dev:work:write` | 업무 만들기 · 내 업무 닫기 | 업무 보기 | × |

- 새 범위는 모두 `dev:` 이름공간에 둬요. 기존 범위 검사가 개발자 토큰을 우연히 통과시키지 않게 하려는 본문 D4의 이유 그대로예요. DB CHECK(`token_dev_scopes_ck`)를 새 migration으로 넓혀요.
- 사람이 고르는 낱말은 **아홉**이에요(늘 포함인 `dev:identity`는 세지 않아요). **업무 두 낱말은 업무 화면이 실리는 판부터** 고를 수 있어요(D19). 그 전에는 일곱이에요.
- 「함께 있어야 하는 범위」가 빠진 조합은 만들 때 400이에요(카드 발급과 OAuth `approve` · `redeem` 모두 서버가 강제해요). 여기서 「읽기」 의존은 `dev:channels:read` · `dev:messages:read` · `dev:inbox:read` **세 범위 전부**를 뜻해요 **[권장]**. 검색 결과와 반응 대상은 글이라서, 읽기 없이 검색 · 반응만 가진 연결은 「읽을 수 없는 글을 찾고 건드리는」 모양이 되기 때문이에요.
- **처음 값은 계속 「읽기만」** 이에요(본문 D4 · D8, O10이 다시 확인). 새 범위는 사람이 하나씩 더 골라요.
- 프리셋은 화면 이름일 뿐이고 서버는 범위 집합과 채널 목록 두 값만 알아요(본문 D4). 화면은 「읽기만」 · 「읽기 + 보내기」에 **「직접 고르기」** 를 더해요.
- 만료(기본 30일 · 최대 90일), 한 번만 보여 주기, 멤버당 개수 상한은 본문 D2 그대로예요.
- 「쓰는 도구」 표시 값에 Grok Build · Antigravity를 더해요 **[권장]** (표시용이고 판정에 쓰지 않아요, F-37).
- **시험 의무: R25**

### D16. 관리자 상한 [owner 결정 O7 · O10, 방식은 권장]

- 워크스페이스마다 **「연결에 허락하는 범위」 허용 목록** 하나를 둬요. 소유자 · 관리자가 바꿔요. `dev:identity`는 상한으로 끌 수 없어요(자기 연결을 확인하고 끊는 길은 늘 열려 있어야 해요).
- **처음 값은 고를 수 있는 낱말을 모두 허락**해요(O10). **저장 꼴의 뜻 [권장]**: 한 번도 상한을 좁힌(설정한) 적 없는 워크스페이스는 미설정(`NULL` = 고를 수 있는 낱말 모두 허락)으로, 한 번이라도 상한을 설정한 워크스페이스는 명시적 **허용 목록**으로 구분해 저장해요. **「비어 있음」(빈 목록 `[]`)은 「전부 허락」이 아니라 고를 수 있는 추가 범위 전부 닫힘(`dev:identity`만 남음)을 뜻해요.** 따라서 한 번도 좁힌 적 없는 워크스페이스는 뒤에 새로 생기는 범위 낱말(예: 업무 두 낱말)도 허락되지만, **한 번이라도 좁힌 상한은 뒤에 추가되는 새 낱말에 닫혀요**(관리자가 직접 켜야 열려요). 연결의 처음 값이 「읽기만」이고 만들 때 비밀번호를 다시 확인하므로, 쓰기 범위는 사람이 하나씩 골라야 생겨요. 상한은 「우리 팀은 이것까지만」을 정하는 손잡이예요.
- **판정은 쓸 때마다의 교집합이에요.** 상한을 좁히면 이미 만든 연결을 **폐기하지 않고**, 다음 요청부터 그 범위만 닫혀요. 다시 넓히면 그 범위가 다시 열려요 **[권장]**. 까닭: O8의 「줄면 바로 따라 줄어요」와 같은 꼴이고, 범위 하나를 끄려고 팀 전체의 연결을 끊게 되면 관리자가 상한을 손대기 어려워져요. 다시 열릴 때 넓어지는 것은 연결을 만든 사람이 처음에 고른 범위까지뿐이에요.
  - 대안: 본문 D3의 선례처럼 좁힐 때 그 범위를 가진 연결을 같은 트랜잭션에서 폐기. 「다시 넓혀도 살아나지 않음」이 분명하지만 범위 하나에 연결 전체가 끊겨요.
  - 「누가」 스위치의 `off` · 좁히기는 본문 D3 그대로 폐기예요(바꾸지 않아요).
- 상한에 없는 범위는 **만들 때 고를 수 없어요**(카드 발급 400 `dev_scope_capped` **[권장 코드]**, OAuth `approve` 거절 및 동의–교환 사이 상한 축소 시 `redeem`이 코드를 소각하고 `400 invalid_grant`). 이미 가진 연결이 상한에 막히면 그 도구는 목록에서 빠지고, REST로 부르면 403 `dev_scope_capped`예요. 게스트의 역할 상한에 막힌 호출은 기존 `dev_scope_denied`를 그대로 써요 **[권장]**. 「내 연결 확인」은 가진 범위와 지금 막힌 범위를 따로 보여 줘요.
- **상한 변경에도 D15의 의존 폐포를 강제해요 [권장].** 관리자가 선행 범위(「읽기」 세 범위 중 하나 또는 「업무 보기」)를 상한에서 끄면서 그에 의존하는 종속 범위를 남겨 두는 요청은 400으로 거절해요(선행 범위를 끄려면 종속 범위도 함께 꺼야 해요). 기존 연결이 「읽기 없이 검색 · 반응 · 보내기」 상태로 남는 모순을 막아요.
- 같은 자리에 **「게스트의 연결 허용」** 켬 · 끔 하나를 둬요 **[권장 — 처음 값 켬, O13 · I-16 출하 순서에 묶임]**. 끄면 기존 게스트 연결은 폐기하지 않고, 다음 요청부터 새 카드 발급 · OAuth `preview` · `approve` · 데이터 문 · MCP는 `403 dev_access_denied`, OAuth `redeem` · `refresh`는 `400 invalid_grant`(코드는 소각)로 거절돼요 **[권장]**. 다시 켜면 만료되지 않은 게스트의 읽기 전용 연결은 다시 쓸 수 있어요(즉시 폐기가 필요하면 스위치 `admins` · `off` 또는 개별 · 일괄 폐기를 써요).
- 상한과 이 손잡이는 스위치와 같은 **전용 라우트로만** 바꿔요. 일반 설정 PATCH, 팀 AI의 설정 행동, 에이전트 자격, 개발자 토큰으로는 바꿀 수 없어요(본문 D3과 같은 이유 — 에이전트나 도구가 자기 문을 넓히면 안 돼요).
- 멤버 한 사람씩 따로 두는 상한은 이번에 하지 않아요(「하지 않는 것」).
- **시험 의무: R23**

### D17. 닫힌 표에 더하는 줄 [권장]

| # | 메서드 | 라우트 | 범위 | 도구 |
|---|---|---|---|---|
| L9 | GET | `/v1/workspaces/{ws}/search/messages` | `dev:search` | 검색 |
| L10 | PUT | `/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}` | `dev:reactions:write` | 반응 달기 |
| L11 | DELETE | 같은 라우트 | `dev:reactions:write` | 반응 떼기 |
| L12 | POST | `/v1/workspaces/{ws}/dms` | `dev:dms:open` | 새 DM 열기 |
| L13 | PUT | `/v1/workspaces/{ws}/channels/{ch}/read-state` | `dev:read-state:write` | 채널 읽음 |
| L14 | PUT | `/v1/workspaces/{ws}/inbox/{item}/read` | `dev:read-state:write` | 받은함 한 건 읽음 |
| L15 | GET | `/v1/workspaces/{ws}/work-items` | `dev:work:read` | 업무 목록 |
| L16 | GET | `/v1/workspaces/{ws}/work-items/{number}` | `dev:work:read` | 업무 하나 |
| L17 | POST | `/v1/workspaces/{ws}/work-items` | `dev:work:write` | 업무 만들기 |
| L18 | POST | `/v1/workspaces/{ws}/work-items/{number}/close` | `dev:work:write` | 업무 닫기 |
| L19 | GET | `/v1/workspaces/{ws}/roster` | `dev:members:read` | 멤버 보기 |

- 표에 없는 길은 지금처럼 전부 거절이에요. 일부러 **더하지 않는 줄**: 받은함 전체 읽음 · 스레드 전체 읽음, 담당자 바꾸기, 진행 기록 읽기 · 쓰기, 인계 대기, 그룹 DM 만들기, 반응 읽기(`…/channels/{ch}/reactions`), DM 목록(DM은 채널 목록에 이미 나와요), **명부의 별칭 `…/members`**(같은 핸들러라 한 줄이면 돼요), 채널별 멤버 목록.
- L15~L18은 업무 화면이 실리는 판에 더해요(D19). 나머지는 먼저 나가요.
- 이 줄들은 같은 문의 다른 표면이라 `oort` 명령줄도 같은 범위로 닿아요(D27).
- **시험 의무: R24**

### D18. 새 도구의 공통 규칙

1. **얇은 껍질 원칙은 그대로예요.** 도구는 대응하는 REST 핸들러를 그대로 부르고, 결과는 그 REST의 본문이에요(본문 D5 · 구현 메모 #4661). 누가 무엇을 할 수 있는지의 새 판정은 만들지 않아요.
2. **채널 한정은 길마다 새로 넣되, 도메인 함수의 인자로 걸어요.** 받은함에서 배운 것과 같아요(본문 H1 — 핸들러에서 나중에 거르면 쪽 크기 · 커서 · 개수가 어긋나고 「몇 건 있다」가 새요). 검색은 보이는 채널을 고르는 자리(`server-rust/crates/momo-messaging/src/search.rs:314-341`)에, 업무 목록은 집 채널 술어(`server-rust/bins/momo-server/src/routes/work_items.rs:94-103`)에 걸어요. 글 하나 · 항목 하나를 가리키는 길(반응 · 읽음)은 그 글의 채널이 한정 밖이면 없는 것과 같은 응답을 내요.
3. **응답 안의 숫자도 한정 안에서 세요.** 받은함 한 건 읽음이 돌려주는 남은 안 읽은 수는 지금 전체 수예요(`server-rust/bins/momo-server/src/routes/inbox.rs:310-311`). 한정이 있는 연결에는 한정 안의 수를 돌려줘요.
4. **예산은 도구가 직접 써요**(F-15). REST 라우트 계층이 쓰는 예산과 같은 열쇠 · 같은 함수를 써서, MCP와 REST를 번갈아 불러 한도를 두 배로 만들 수 없게 해요.
5. **본문은 허용목록이에요.** 도구 입력 스키마는 닫혀 있고(`additionalProperties: false`), 개발자 토큰이 REST로 직접 부를 때도 길마다 허용한 칸만 받아요(보내기의 `dev_field_not_allowed`와 같은 방식 — `server-rust/bins/momo-server/src/routes/messages.rs:1115-1136`).
6. **주석은 범위 표에서 파생해요.** 지금의 「쓰기 범위는 하나」 전제(F-16)를 버리고, 도구마다 읽기 전용(`readOnlyHint`) · 반복에 안전(`idempotentHint`) · 되돌릴 수 없음(`destructiveHint`) 세 칸을 표에 적어 거기서만 만들어요. 주석과 범위가 따로 적히지 않는다는 본문 R14(b)는 그대로 지켜요.
7. **참조([ADR-0226](0226-structured-refs-and-origin-marker.md))는 자리표까지만.** 새 도구가 돌려주는 글에도 개발자 토큰에는 푼 참조를 싣지 않아요([ADR-0226](0226-structured-refs-and-origin-marker.md) D5 · 승인 표 G).
8. 도구 이름은 모두 `oort_me_`로 시작해요(에이전트 문 카탈로그와 겹치지 않게 — 본문 R14 c).
9. **응답의 칸을 줄이는 것도 좁히기예요.** 연결 표식을 받은 핸들러가 앱보다 적은 칸을 돌려줄 수 있어요(멤버 보기 — D28). 이때도 도구의 결과는 같은 연결로 부른 REST의 본문과 같아요(도구에서 나중에 지우지 않아요).
10. 오류가 도구 결과로 가는 모양은 본문 구현 메모(#4661)와 같아요: REST의 4xx는 `isError: true`와 `{status, error: {message, code?}}`, 한도 초과는 HTTP 429와 `Retry-After`, 스키마는 맞지만 못 하는 인자 조합은 `-32602`예요(`server-rust/bins/momo-server/src/routes/human_mcp.rs:261-288`).

**도구 주석 · 적용 범위 요약 [권장 이름]**

| 도구 | 범위 | REST | 읽기 전용 | 반복에 안전 | 되돌릴 수 없음 | 게스트 | 한정 연결 |
|---|---|---|:-:|:-:|:-:|:-:|:-:|
| `oort_me_whoami` · `_channels` · `_read` · `_inbox` | (기존) | L1 · L3~L5 · L7 | ○ | ○ | — | ○ | ○ |
| `oort_me_post` | 보내기 | L6 | × | ○(`clientMsgId`) | — | × | ○ |
| `oort_me_search` | 검색 | L9 | ○ | ○ | — | × | ○ |
| `oort_me_react` | 반응 | L10 · L11 | × | ○ | — | × | ○ |
| `oort_me_dm_open` | 새 DM 열기 | L12 | × | ○ | — | × | × |
| `oort_me_mark_read` | 읽음 처리 | L13 | × | ○ | ○ | × | ○ |
| `oort_me_inbox_mark_read` | 읽음 처리 | L14 | × | ○ | ○ | × | ○ |
| `oort_me_members` | 멤버 보기 | L19 | ○ | ○ | — | × | × |
| `oort_me_work_list` · `_work_get` | 업무 보기 | L15 · L16 | ○ | ○ | — | × | ○ |
| `oort_me_work_create` | 업무 만들기 · 닫기 | L17 | × | ○(`clientRequestId`) | — | × | ○ |
| `oort_me_work_close` | 업무 만들기 · 닫기 | L18 | × | ×(두 번째는 409) | ○(다시 열기 없음) | × | ○ |

- **시험 의무: R24 · R27 · R28**

### D19. 업무 도구 [owner 결정 O9 · O11 · O16, 세부는 권장]

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_work_list` | `limit` 1~100 · `cursor` | L15. 보관되지 않은 집 채널의 활성 멤버에게만 보임(F-5) | 채널 한정 밖 집 채널의 업무는 목록에 없음. 거르기 인자 없음(REST에 없음) | 읽기 | 400 잘못된 커서 · limit |
| `oort_me_work_get` | `number` | L16. 같은 술어 | 한정 밖 · 안 보임 · 없음이 같은 404 | 읽기 | 404 |
| `oort_me_work_create` | `title`(1~200자) · `homeChannelId` · `clientRequestId` | L17. 게스트 403, 집 채널 멤버 아님 · 보관됨 404, 담당 · 요청 · 대신한 사람은 서버가 호출자로 채움(F-6) | 담당자 · 요청자 · 번호를 고르는 칸 없음. 한정 밖 집 채널은 없는 채널과 같은 404 | `clientRequestId`로 한 번만(아래) | 400 제목 · id, 403 게스트, 404 채널, 429 |
| `oort_me_work_close` | `number` · `state`(`done` · `cancelled`) | L18. 담당자(게스트 아님) 또는 공간 관리자(F-7) | **연결로는 내가 담당인 업무만 닫아요**(O11). 남의 업무 닫기(공간 관리자여도)와 담당자 바꾸기는 앱에서만. 다시 열기 없음 | 두 번째 호출은 409(이미 닫힘). 결과 상태는 같아요 | 403 권한, 404, 409 |

- **멱등 키를 더해요 [권장].** 지금 만들기에는 키가 없어서(F-6) 도구가 응답을 못 받고 다시 보내면 같은 업무가 둘 생기고 번호가 하나 더 쓰여요. `clientRequestId`를 만들기 요청에 더하고(앱 REST에서는 기존 호출 호환을 위해 선택, MCP `oort_me_work_create`에서는 필수), 같은 사람 · 같은 키 · 같은 `{title, homeChannelId}` 재요청은 처음 만든 업무를 돌려줘요. 같은 키에 다른 `{title, homeChannelId}`가 오면 `409 Conflict`예요(그룹 DM 만들기 `server-rust/bins/momo-server/src/routes/dms.rs:250`, `:329`와 같은 규칙). **채널 한정 우선 검사**: 채널 한정이 있는 연결은 요청의 `homeChannelId`가 한정 밖이면 `clientRequestId` 조회보다 먼저 없는 채널과 같은 404로 거절하고, 같은 키로 찾은 기존 업무의 집 채널이 현재 가시성 ∩ 채널 한정 밖이어도 기존 업무를 돌려주지 않고 404로 닫아요(I-4 · I-5). 데이터 계약 변경은 [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G5에 함께 적었어요.
- **둘째 겹을 지우지 않아요.** `person_session`의 「앱의 온전한 사람 세션」 검사(F-4)는 그대로 두고, 「업무 범위를 가진 개발자 연결」 갈래 하나만 L15~L18 네 핸들러에 더해요. 푸시 토큰 같은 다른 좁은 자격과 뒤에 생길 문은 계속 닫혀 있어요. 담당자 바꾸기 · 진행 기록 · 인계 핸들러는 손대지 않아요.
- 만들기 예산은 앱과 같은 멤버 예산(`MemberWrite::WorkItemCreate`, `server-rust/bins/momo-server/src/rate_limit.rs:1107-1111`)을 도구가 직접 쓰고, 연결의 쓰기 예산(D25)도 함께 써요.
- **연결로 한 업무 일은 「사람의 허락」으로 치지 않아요.** [ADR-0222](0222-work-ledger-and-orchestrator-view.md) E5가 개발자 토큰 글에 둔 규칙을 업무에도 넓혀요(같은 문서 증보 G4): 연결로 만든 업무 · 닫기는 행동 권한의 「허용」을 채우지 못하고, 멈춤 조건 걸기 · 풀기와 승인 · 질문 카드의 결정은 계속 앱의 사람 세션만 받아요.
- **업무 화면과 같은 승격에 실어요**(O16). 업무 화면이 아직 없어서(F-19) 도구가 먼저 나가면 명령줄로 만든 업무가 앱에서 안 보이는 기간이 생겨요. 그래서 업무 범위 두 낱말(`dev:work:read` · `dev:work:write`)은 **업무 화면이 실리는 판부터** 발급해요. 그 전에는 서버가 이 두 범위를 받지 않아요(DB CHECK에 없음 — 업무 도구 칸이 자기 migration으로 넓혀요 **[권장]**).
- 게스트의 연결에는 업무 범위를 주지 않아요(D29).
- **시험 의무: R26 · R29 · R35**

### D20. 검색 도구

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_search` | `query`(2자 이상) · `channelId`(선택) · `limit` 1~50 · `cursor` | L9. 내가 나가지 않은 채널의 글만(멤버십 JOIN), 채널을 주면 멤버 아님 · 없음이 같은 404(F-9) | 채널 한정이 있으면 그 채널들 안에서만 찾음. 한정 밖 `channelId`는 없는 채널과 같은 404. 파일 · 사람 · 업무 검색 없음 | 읽기 | 400 짧은 검색어 · 잘못된 커서, 404, 429 |

- 본문 D4가 검색을 미룬 까닭은 「한 번에 여러 채널을 훑어서 채널 한정의 증명이 따로 필요하다」였어요. 이 증보의 답: 검색 범위에 **「이 채널들만」 갈래**를 더해 보이는 채널을 고르는 자리에서 걸고, 커서에 그 범위를 봉인해요(지금 커서가 채널 하나를 봉인하는 것과 같은 방식 — `server-rust/crates/momo-messaging/src/search.rs:81-94`). 결과를 받은 뒤 거르는 방식은 쓰지 않아요.
- **검색 예산을 새로 둬요 [권장: 연결당 분당 20].** 지금 검색 길에는 호출 제한이 없어요(F-9). 앱 쪽 검색의 제한은 이 증보가 정하지 않아요.
- 결과는 발췌와 글 id예요. 받은 글 id로 「읽기」 도구를 다시 부르면 그 채널의 판정을 다시 지나요.
- 에이전트 자격에는 검색이 계속 닫혀 있어요(`server-rust/bins/momo-server/src/routes/search.rs:38-47`, [ADR-0173](0173-external-tool-message-read.md) D2, [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 9 N1). 이 줄은 사람의 연결에만 열어요.
- 게스트의 연결에는 검색 범위를 주지 않아요 **[권장 — D29]**.
- 읽기 하한은 도구 경로에도 묶여요(F-22 · F-24). MCP 경로의 검색을 재는 시험은 R30으로 고정해요.
- 검색 길에 사람별 호출 제한이 따로 생기더라도 **같은 제한기 틀 하나**를 쓰고, 연결당 예산은 그 위에 얹어요.
- **시험 의무: R24 · R27 · R30**

### D21. 반응 도구

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_react` | `messageId` · `emoji`(이모지 하나 또는 `:팀이모티콘:`) · `action`(`add` · `remove`) | L10 · L11. 그 글의 채널 멤버, 지워진 글에는 못 닮, 팀 이모티콘은 활성일 때만, 글 하나의 반응 수 상한(F-10) | 글의 채널이 한정 밖이면 없는 글과 같은 404. 남의 반응은 못 뗌(REST 그대로). 반응을 읽는 도구는 없음 | 구조상 멱등(같은 반응을 다시 달아도 바뀌는 것 없음) | 400 이모지, 403 멤버 아님, 404, 409 상한, 429 |

- 사람의 반응 규칙을 그대로 써요. 에이전트의 반응에 건 금지 묶음(눈 · 체크 등)과 글당 1개 · run당 3번 상한([ADR-0162](0162-external-agent-reception-agent-port.md) 증보 8 R6 · R7)은 에이전트 것이고 사람에게는 없으므로 연결에도 걸지 않아요.
- 반응은 알림 · 안 읽음 · 푸시를 만들지 않고 에이전트를 깨우지도 않아요([ADR-0162](0162-external-agent-reception-agent-port.md) 증보 8). 그래서 표식은 두지 않고 감사 줄(F-18)로 남겨요(D24).
- 글의 채널을 알아낸 뒤에야 한정을 볼 수 있는 길이라, **도메인 함수(`set_reaction_in_tx` / `lock_and_authorize`, `interaction.rs:582-594`)가 `ChannelRestriction`을 인자로 받아 `is_channel_member` 검사보다 먼저** 한정 밖 채널을 `NotFound`(404)로 거절해요(행 잠금 전 필터 가능). 이렇게 해야 호출자가 비멤버인 비공개 채널의 글 ID에 대해서도 403 대신 없는 글과 바이트가 같은 404가 나와 존재 오라클이 생기지 않아요(I-5). 한정 밖 멤버 채널 · 비멤버 비공개 채널 · 없는 글 셋이 바이트까지 같은지를 시험으로 고정해요(R24 b).
- 보관된 채널의 글에도 지금은 반응이 달려요(F-28). 연결은 앱과 같은 결과를 내요. [ADR-0229](0229-who-can-do-what.md) R22는 보관된 채널의 「새 글 · 알림 · 호출」만 다루고 반응은 보관 쪽 후속이 닫을 자리예요. 그 후속이 반응 길에 보관 검사를 넣으면 연결도 같은 핸들러라 함께 닫혀요.
- **시험 의무: R24 · R27 · R28 · R30**

### D22. 새 DM 열기 도구 [owner 결정 O9 · O12 · O15, 세부는 권장]

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_dm_open` | `memberId` | L12. 나는 활성 워크스페이스 멤버, 상대는 활성 멤버(사람 · 에이전트를 가르지 않음), 나 자신은 400(F-11) | **채널 한정이 있는 연결 · 게스트의 연결은 못 씀.** 그룹 DM 없음(F-12) | 구조상 멱등(있으면 찾고 없으면 만듦) | 400 자기 자신, 404 상대 없음, 429 |

- **사람과 에이전트 모두에게 열어요**(O12). 지금 REST 그대로예요. 에이전트와의 DM에 글을 보내면 그 에이전트가 깨어나는 것은 사람이 앱에서 보낼 때와 같은 길이고(본문 D8), 그 글은 「사람의 허락」으로 치지 않아요([ADR-0222](0222-work-ledger-and-orchestrator-view.md) E5 · 증보 G4). 내 개인 에이전트와의 1:1 DM(새 DM 포함)에 개발자 연결로 보낸 글(`sent_via = 'dev'`)이 깨운 에이전트 run · job에서도 사람의 허락이 있어야 하는 읽기 · 행동(예: [ADR-0229](0229-who-can-do-what.md) R52의 개인 앱 읽기, 행동 권한 「허용」)은 열리지 않아요(I-8). 구현은 메시지 전달 → 멘션 라우팅 경로(`server-rust/bins/momo-server/src/routes/deliver.rs:360-384` · `agent_mentions.rs:890-908`)에서 `sent_via = 'dev'` 표식을 전달받아 해당 트리거의 `agent_job` `tool_grants`를 항상 빈 배열(`[]`)로 닫아요(R33).
- **상대는 멤버 보기 도구(D28)로 찾아요**(O15). 읽은 글의 글쓴이 id를 그대로 써도 돼요.
- **채널 한정이 있는 연결에는 이 범위를 줄 수 없어요**(만들 때 400). 새 DM은 한정 목록에 없는 방이라, 열자마자 그 연결이 읽지도 쓰지도 못하는 방이 생기거나, 열 수 있게 하려면 한정을 스스로 넓히는 셈이 되기 때문이에요.
- **여는 것만으로는 알림이 가지 않아요.** 여는 길은 실시간 프레임 · 받은함 · 푸시를 하나도 쓰지 않아요(F-26). 상대는 다음에 DM 목록을 받을 때 빈 방을 보게 돼요. 말은 「보내기」 범위가 있어야 걸 수 있어요.
- 그래도 「아직 대화가 없던 사람들에게 내 이름의 방이 생기는」 길이라 **여는 수에 좁은 상한**을 둬요 **[권장: 연결당 한 시간에 10 · 하루에 30]**. **새 방 생성뿐 아니라 보관된 방 되살림 · 나간 자리 복구처럼 실제 상태 변경이 일어난 호출도 상한과 감사 줄에 포함하고, 이미 열려 있는 방을 그대로 찾은 호출만 세지 않아요 [권장]**(F-27). 명부가 열리면서 상대를 찾기가 쉬워졌으므로 이 상한이 더 중요해졌어요(T26).
- **감사 줄을 새로 더해요 [권장].** 지금 1:1 DM 열기에는 감사 줄이 없어요(F-26). 연결로 새 방을 만들거나 보관 방 되살림 · 나간 자리 복구가 일어난 호출마다 「어느 연결로 했는지」가 실린 감사 줄 하나를 남겨요. 이미 열려 있는 방을 그대로 찾은 호출에는 남기지 않아요.
- 부작용 둘을 도구 설명에 적어요: 보관된 DM이면 되살아나고, 나갔던 자리가 다시 살아나요 — 내 자리뿐 아니라 상대의 자리도요(F-27). 「DM 나가기」로 생긴 읽기 하한은 DB 정책이 계속 걸어요(F-14 · F-22).
- **시험 의무: R24 · R25 · R27 · R33**

### D23. 읽음 처리 도구 [owner 결정 O9 · O14]

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_mark_read` | `channelId` · `lastReadSeq` | L13. 그 채널의 지금 멤버(F-13) | 한정 밖 채널은 멤버 아닌 채널과 같은 응답. REST 본문 허용 키는 `last_read_seq`(snake_case) 1개뿐이고 `read_intent` · `mark_unread_before_seq`는 못 보냄(400 `dev_field_not_allowed`) | 멱등(위치는 뒤로 가지 않음) | 400, 403 멤버 아님, 429 |
| `oort_me_inbox_mark_read` | `itemId` | L14. 활성 사람 멤버, 내 받은함 항목 | 항목의 채널이 **현재 활성 멤버십(`left_at IS NULL`) ∩ 채널 한정** 밖이면 없는 항목과 같은 404. 돌려주는 남은 수는 한정 안에서 셈 | 멱등 | 404, 429 |

- **전체 읽음은 열지 않아요**(O14). 채널 하나 · 받은함 한 건씩만 열고, 전체 읽음은 앱에서만 해요. 읽음은 되돌릴 수 없어요(위치를 뒤로 못 돌려요). 도구가 읽은 글에 심긴 지시 한 줄로 받은함 전체가 읽음이 되면, 사람이 봐야 할 멘션이 조용히 묻혀요. 한 채널 · 한 건씩만 열고 예산으로 묶어요.
- 연결의 채널 읽음은 늘 「배경」 의도로 들어가요(요청에 의도 칸이 없으면 배경 — `server-rust/bins/momo-server/src/routes/read_state.rs:139-141`). 그래서 사람이 일부러 건 **「안 읽음으로 표시」는 연결이 지우지 못해요.** 그 표시는 앱에서 여는 사람만 지워요.
- 지금의 「읽기 · 받은함 도구는 읽어도 읽음으로 바꾸지 않는다」는 본문 D4 그대로예요. 읽음은 이 범위를 가진 연결이 이 도구를 부를 때만 바뀌어요.
- 보관된 채널의 채널 읽음은 멤버가 아닐 때와 같은 403이에요(F-29). 받은함 한 건 읽음은 지금 채널과 멤버십을 보지 않으므로(F-29), D14-5를 지키려면 **항목의 채널과 현재 활성 채널 멤버십(`left_at IS NULL`) ∩ 채널 한정을 함께 검사하는 줄이 새로** 들어가야 해요. L13(`PUT …/channels/{ch}/read-state`)의 REST 와이어 키는 기존 계약대로 snake_case(`last_read_seq`, `routes/read_state.rs:182-199`) 1개만 허용하고, MCP 도구 인자(`lastReadSeq`)만 핸들러로 옮겨요.
- 읽음의 방송은 본인의 기기로만 가요(F-30). 연결이 읽음을 바꿔도 남에게 보이는 것은 없어요.
- **시험 의무: R24 · R27 · R28**

### D24. 출처 표식 [권장]

| 대상 | 남기나 | 어떻게 |
|---|---|---|
| 글 | 예(이미 있음) | `message.sent_via = 'dev'`. 이번에 **화면에 「명령줄에서」를 보여요**(본문 D8 · 체크리스트). 낱말은 본문 그대로이고, 도구 이름(「Claude Code」 등)은 만든 사람이 고른 미검증 값이라 싣지 않아요 |
| 업무 | 예(새로) | 업무에 **만든 길**(`created_via`)과 **닫은 길**(`closed_via`) 칸을 더해요([ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G5). 값은 요청이 아니라 인증된 자격의 종류에서만 정해요(글의 표식과 같은 규칙). 화면은 업무 화면이 설 때 「명령줄에서 만듦」 한 줄을 보여요 |
| 반응 · 읽음 | 아니요 | 반응은 기존 감사 줄에 연결 id가 이미 실려요(F-18). 읽음은 연결별 최근 호출 기록(D25)으로만 남겨요. 반응은 가볍고 떼면 사라지고, 읽음은 남에게 보이는 것이 아니에요(F-30) |
| 새 DM | 표식은 아니요, 감사 줄은 예 | 빈 방에는 표식을 둘 자리가 없어요. 대신 **연결로 새 방을 만들거나 보관 방 되살림 · 나간 자리 복구가 일어난 호출에 감사 줄을 새로** 남겨요(D22 · D25) |
| 멤버 보기 | 아니요 | 읽기예요. 최근 호출 기록에만 남아요 |

- 표식을 요청 본문으로 쓰거나 지울 수 없다는 규칙(본문 R12)을 업무의 새 칸에도 걸어요.
- `sent_via`에 새 값을 더하지 않아요([ADR-0226](0226-structured-refs-and-origin-marker.md) D11이 「사람 이름으로 보내기」의 표식을 뒤로 미뤄 둔 것과 부딪히지 않게).
- **시험 의무: R29 · R33**

### D25. 감사 · 호출 제한 · 끊기 [권장]

- **감사.** ① 받아들인 요청마다 `auth.dev_token.used` 한 줄(지금 그대로 — 본문 R15). ② 업무 · 반응은 기존 REST 감사 줄에 토큰 id가 이미 실려요(F-18). ③ 새 줄: 상한 변경(앞 · 뒤 범위 집합, 바꾼 사람), 스위치 변경, 「게스트의 연결 허용」 변경, 상한에 막힌 호출(창마다 한 줄 상한), **연결로 새 DM 방을 만들거나 보관 방 되살림 · 나간 자리 복구가 일어난 호출**(D22 · F-26 · F-27). `auth.dev_token.*` 부류의 줄에는 본문 · 검색어 · 채널 id · 비밀을 넣지 않아요(본문 D9 그대로). 새 DM 감사 줄은 반응 줄과 같은 부류(일 자체의 감사 줄)라서 **방과 연결 id만** 싣고, 상대 id와 글은 싣지 않아요 **[권장]**.
- **연결별 최근 호출 기록을 이번에 해요.** 본문 D9와 체크리스트가 뒤로 미룬 진단 기록이에요. 쓰기 도구가 늘어서 「이 연결이 방금 무엇을 했나」를 본인과 관리자가 볼 수 있어야 해요. 도구 이름과 닫힌 결과 코드만 남기고 시간당 상한을 둬요(에이전트 문의 호출 기록과 같은 모양).
- **호출 제한.**

| 예산 | 값 | 비고 |
|---|---|---|
| 연결당 전체 | 분당 240(그대로) | `server-rust/bins/momo-server/src/config.rs:1721-1729` |
| 멤버당 전체 | 분당 480(그대로) | 같은 곳 |
| 연결당 쓰기 | 분당 30 — **보내기 · 반응 · 읽음 · 업무 · DM 열기를 합쳐서** [권장] | 지금은 보내기만 세요 |
| 연결당 검색 | 분당 20 [권장] | 새로 |
| 연결당 새 DM | 한 시간 10 · 하루 30 [권장] | 새로. 새 방 생성 · 보관 방 되살림 · 나간 자리 복구 포함(이미 열린 방 재조회는 제외) |
| 연결당 멤버 보기 | 분당 10 [권장] | 새로 |
| 멤버당 업무 만들기 | 앱과 같은 예산 | 도구가 직접 써요 |

  설정값 0이나 읽을 수 없는 값은 「끄기」가 아니라 기본값으로 돌아가는 규칙도 본문 D9 그대로예요.
- **토큰이 샜을 때 끊는 길.** ① 본인이 목록에서 지우기(즉시). ② 관리자가 사다리 규칙으로 지우기 — 서버 길은 있고 화면이 없어요(본문 체크리스트). 이번에 화면을 만들고 「이 멤버의 연결 모두 끊기」를 더해요. ③ 비밀번호를 바꾸면 그 사람의 연결 전부 폐기(본문 D7 그대로). ④ 관리자가 상한에서 범위를 끄기(새로 — 팀 전체의 그 범위가 다음 요청부터 닫힘). ⑤ 스위치 `off`(전부 폐기). ⑥ `oort logout`. 봉투 접두가 정해져 있어 비밀 스캐너 규칙 하나로 잡을 수 있다는 점(본문 D2)도 그대로예요.
- **시험 의무: R23 · R27 · R33**

### D26. 화면

- 설정 › 앱 · 연결 › 「명령줄 · AI 도구」(`track/uxui` `clients/web/src/features/settings/settingsNav.ts:151`)에 다음을 더해요: 새 연결 만들기의 범위 고르기(「읽기만」 · 「읽기 + 보내기」 · 「직접 고르기」, 업무 두 낱말은 업무 화면이 실리는 판부터, 함께 있어야 하는 범위 자동 따라 켜기, 관리자가 막은 범위와 「고른 채널만」 때 비활성화되는 범위 표시), 게스트 전용 읽기만 화면, 연결 목록의 막힌 범위 표시와 연결 상세의 「최근 한 일」, 도구별 연결 안내(명령 복사 · 프롬프트 복사 · 문서 링크).
- 워크스페이스 설정에 관리자 화면을 새로 둬요: 「누가」 스위치(모든 멤버 · 관리자만 · 끔), 범위 상한, 「게스트의 연결 허용」, 바꾸기 전 영향 받는 연결 수 미리보기, 전체 연결 목록과 「이 멤버의 연결 모두 끊기」.
- 브라우저 로그인 동의 화면에 새 범위 · 상한 · 게스트의 읽기만을 반영해요.
- 대화의 글에 「명령줄에서」 표식(웹 · 데스크탑 · 폰), 업무 화면에 「명령줄에서 만듦」 표식, 맥 앱의 대신 설치 허락 화면을 둬요.
- 에이전트의 접근 관리 화면과 낱말을 맞춰요(「허락」 · 「회수(끊기)」 · 「고른 채널만」 · 「다음부터 바로」 · 「최근 한 일」 — 에이전트의 채널별 읽기 단계 낱말은 연결에 쓰지 않아요). 코딩 도구는 [ADR-0228](0228-agent-execution-model-access-and-vault.md)의 「내 도구」이고, 연결은 실행 자리도 멤버도 아니에요.
- 화면이 바뀌는 구현 칸은 시안 → 장면 확인 → 구현 순서를 따라요.

### D27. 배포물

- 본문 D10 · D11의 결정과 배포 승인 경계(팀원에게 주는 길과 앱 동봉은 M7-I PASS 기록 + 배포 건마다 owner 승인, 공개 내려받기 · 공개 마켓플레이스는 M7-S PASS + 건마다 승인)는 그대로예요.
- `oort` 명령줄 도구에 새 범위의 명령(검색 · 반응 · 새 DM · 멤버 보기 · 읽음, 업무 화면이 실리는 판부터 업무 목록 · 만들기 · 닫기)을 더하고, 운영 스크립트(`scripts/oort`)의 예약 명령과 겹치지 않게 유지해요. 서버와 나눠 쓰는 상수(범위 · 닫힌 표)는 대조 시험으로 고정해요.
- 브라우저 로그인(`MOMO_DEV_LOGIN_OAUTH_ENABLED`)을 운영 서버에서 켜는 일은 본문 D6대로 운영 결정이에요.
- 코딩 도구용 플러그인 묶음(MCP 연결 + 쓰는 법 스킬)은 저장소에 검수된 판으로 두고, 스킬의 글은 **안내이지 보안 장치가 아니에요**(강제는 서버의 범위 · 상한 · 예산이 맡아요). 설치를 돕는 길은 D30이 정해요.

### D28. 멤버 보기 도구 [owner 결정 O15, 세부는 권장]

| 도구 [권장 이름] | 입력 | 타는 REST 판정 | 막는 것 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `oort_me_members` | `kind`(`human` · `agent`, 선택) · `limit` 1~500 | L19. 활성 워크스페이스 멤버면 읽어요(F-31) | 아래 「돌려주는 칸」 밖의 칸은 없음. **채널 한정이 있는 연결 · 게스트의 연결은 못 씀.** 이름으로 거르는 인자 없음(REST에 없어요) | 읽기 | 400 잘못된 종류, 403, 429 |

- 범위 `dev:members:read`(화면 낱말 「멤버 보기」)를 새로 둬요. 「읽기」에 묶지 않고 따로 둔 까닭: 팀 전체의 이름 · 역할은 글과 성격이 다른 정보라서, 사람이 따로 고르고 관리자가 따로 끌 수 있어야 해요.
- **돌려주는 칸을 좁혀요 [권장].** 연결에는 **id · 종류(사람 · 에이전트) · 표시 이름 · 멘션 이름 · 워크스페이스 역할**만 줘요. 에이전트 줄에는 한 줄 소개 · 역할 이름 · 쉬는 중 여부까지 줘요(누구에게 말을 걸지 고르는 데 쓰여요). **싣지 않는 것**: 이메일, 들어가 있는 채널의 id와 수, 시간대, 온라인 여부, 프로필 사진 주소, 에이전트의 주인 · 모델 · 실행 사실(F-32).
  - 채널 id를 빼는 까닭이 하나 더 있어요: 명부의 채널 목록은 「누가 어느 채널에 있는지」를 보여 줘서, 연결이 읽지 못하는 채널의 자리까지 드러내요.
  - 좁히는 자리는 핸들러예요(D18-9). 같은 연결로 REST를 직접 불러도 같은 좁은 답이 나와요. 온라인 여부를 읽으러 실시간 서버를 부르지도 않아요.
- 닫힌 표에는 `…/roster` 한 줄만 넣어요. 별칭 `…/members`는 연결에 닫혀 있어요(D17).
- **채널 한정이 있는 연결에는 이 범위를 줄 수 없어요 [권장].** 명부는 한정 밖의 사람까지 보여 주고, 이 범위의 쓸모인 새 DM도 한정 연결에는 없어요.
  - 대안: 한정 채널의 멤버만 보여 주는 갈래. 게스트용 좁히기(F-31)와 같은 꼴의 쿼리가 하나 더 필요해서 이번에는 하지 않아요.
- **게스트의 연결에는 주지 않아요 [권장].** 까닭은 D29에 적었어요. 뒤에 열게 되면 게스트용 좁히기(같은 채널에 있는 사람만)가 그대로 걸려요.
- 정지된 사람은 나오지 않아요(F-32 그대로 — 연결은 앱의 온전한 세션이 아니에요).
- 예산은 연결당 분당 10이에요 **[권장]**. 한 번에 최대 500명을 읽는 길이라 따로 뒀어요.
- **시험 의무: R31**

### D29. 게스트의 연결 — 읽기만 [owner 결정 O13, 세부는 권장]

- 스위치가 `members`일 때 게스트도 연결을 만들 수 있어요. `admins` · `off`에서는 못 만들어요. 지금 코드는 어떤 값에서도 게스트를 받지 않으므로(F-33) **본문 D3의 「게스트는 어떤 값에서도 못 쓴다」를 이 증보가 고쳐요.** 게스트의 연결 발급과 「게스트의 연결 허용」 처음 값 「켬」은 출하 순서 불변식(I-16)에 따라 관리자 손잡이와 게스트 기록 하한(게스트는 읽기만 · R32 연결 본문 = 앱 세션 본문 초록)이 같은 출하에 함께 실린 뒤에만 열어요.
- **게스트가 고를 수 있는 낱말은 「읽기」 하나예요**(채널 목록 · 글과 스레드 · 받은함). 읽기 성격의 다른 낱말 셋은 이번에는 **주지 않아요 [권장]**.

| 낱말 | 주지 않는 까닭 | 뒤에 열려면 |
|---|---|---|
| 검색 | 게스트에게만 문구를 바꾸는 규칙이 쿼리 안에 있어 걸리긴 해요(`server-rust/crates/momo-messaging/src/search.rs:346-372`). 다만 도구 경로에서 잰 적이 없어요 | 게스트 연결로 가림 · 하한을 재는 시험이 서면 가장 먼저 열 후보예요 |
| 멤버 보기 | 게스트의 연결은 새 DM을 못 열어서 쓸 곳이 없어요 | 게스트용 좁히기(F-31)가 연결 경로에서도 같은지 재는 시험 |
| 업무 보기 | 업무 도구 자체가 업무 화면과 함께 나가요. 게스트는 앱에서 업무를 읽을 수 있어요([ADR-0229](0229-who-can-do-what.md) R59) | 업무 화면이 실린 뒤 따로 |

- **역할 상한은 모든 발급 · 회전 · 사용 자리에서 걸어요.** 카드 발급, OAuth 브라우저 로그인 4지점(`preview` · `approve` · `redeem` · `refresh`), 그리고 데이터 문 · MCP의 요청마다 역할을 다시 읽어 게스트이면 읽기 밖의 범위는 닫혀요. 쓸 때의 판정이 불변식이고, 만들 때 · 동의 때의 거절은 그 위의 안내예요.
- **게스트 규칙은 길마다 그대로 걸려요.** 연결은 같은 REST 핸들러를 부르므로 「초대받은 채널만」 · 게스트에게 가리는 글 · (도입되면) 입장 하한과 둘째 벽([ADR-0219](0219-workspace-guests.md) GS-12 · GS-17)이 그대로예요. 지금 게스트의 읽기는 길마다의 거르기에 기대므로(F-25), **게스트의 연결로 읽은 결과가 같은 게스트의 앱 세션과 같은지**를 길마다 시험으로 고정해요(R32).
- 멤버가 게스트로 바뀌면 연결과 대기 중인 OAuth 로그인 코드를 같은 트랜잭션에서 폐기 · 소각해요(D13). 게스트가 멤버가 되면 읽기만 연결은 그대로 쓰고, 더 필요하면 새로 만들어요(발급 뒤에는 범위를 못 바꿔요).
- **게스트의 정지 · 제거 · 만료.** 지금 코드(`5ae554b9d`)에는 `guest_expires_at` 열이 아직 없어요(F-25, GS-0 상태). GS-9 전에는 정지 · 제거 시 폐기와 토큰 자체 만료가 적용돼요. [ADR-0219](0219-workspace-guests.md) GS-9가 착륙할 때 게스트의 개발자 연결(`kind='dev'` 카드 · 로그인 계보 및 대기 로그인 코드)을 D5-1 `token` 만료 상한 트리거 · D5-3 만료 술어(`dev_token` 조회 · 확정 · 회전 · 교환 포함) · D5-4 기간 단축 · 만료 시 폐기 · T4 발급 문 표 대상에 반드시 포함해요.
- 관리자는 「게스트의 연결 허용」을 끌 수 있어요(D16).
- 게스트의 설정 화면에는 「읽기」만 보이고 까닭 한 줄이 서요(D26).
- **시험 의무: R32**

### D30. 설치 돕기 [owner 결정 O17, 세부는 권장]

> 증보 2026-12-25 (#8080): 이 결정의 문장 몇이 바뀌었어요. 파일 끝 증보의 「바뀌는 문장」 표를 함께 읽어요.

- **길 셋을 함께 내요.** ㉮ 맥 앱이 대신 설치해요(허락 화면에서 사람이 누를 때만). ㉯ 붙여 넣을 프롬프트 — 코딩 도구에 붙여 넣으면 그 도구가 스스로 설치해요. ㉰ 손으로 하는 안내 — 공식 문서(`clients/site/docs/{ko,en}/`, F-36)와 설정 카드의 도구별 한 줄.
- 대상 도구는 넷이에요: **Claude Code · Codex CLI · Grok Build · Antigravity**. 설치하는 것은 둘이에요: **MCP 연결 한 줄**과 **oort 스킬(쓰는 법)**.
- 지키는 것 넷:
  1. **비밀 값이 든 한 줄 명령은 만들지 않아요**(본문 D10 그대로). 세 길 모두에 걸려요.
  2. 맥 앱이 실행하는 명령은 **소스에 글자 그대로 적힌 허용 목록**뿐이에요. 새 허용 줄은 보안 경계가 바뀌는 일이라 **[ADR-0190](0190-local-terminal-lane.md)의 증보가 머지 조건**이에요(선례 D3-h · D3-i — F-34).
  3. 설치 돕기는 **연결의 권한을 넓히지 않아요.** 스위치 · 상한 · 역할 상한 · 범위는 서버 판정 그대로이고, 처음 값은 여기서도 「읽기만」이에요.
  4. 맥 앱은 코딩 도구를 **깔지 않아요**([ADR-0228](0228-agent-execution-model-access-and-vault.md)의 「자동 설치 0건」 그대로). 이미 깔린 도구에 연결 한 줄과 스킬을 넣는 것까지예요.
- 차례 **[권장]**: ㉰ 안내 + ㉯ 프롬프트를 먼저 내고(서버 · 맥 앱의 허용 목록 변경 없음), ㉮ 맥 앱 대신 설치는 실측과 [ADR-0190](0190-local-terminal-lane.md) 증보 뒤 Claude Code부터 시작해 `oort` 동봉 뒤 실측을 통과한 도구로 넓혀요. 도구별 명령 표와 붙여 넣을 프롬프트는 도구 판에 따라 달라지므로 공식 문서와 설치 안내 PR에 둬요.
- **시험 의무: R34**(구현 칸에서 [ADR-0190](0190-local-terminal-lane.md) 증보가 봉인해요)

### 하지 않는 것

- 구조 변경(채널 만들기 · 초대 · 역할), 승인 · 질문 카드의 결정, 작업 띄우기 · 허락, 멈춤 조건 걸기 · 풀기, 에이전트 지시문 고치기 — 계속 닫혀 있어요.
- 글 고치기 · 지우기 · 고정, 파일 올리기 · 받기, 예약 글 · 리마인더, 실시간 구독(새 글 알림 받기), **받은함 · 스레드 전체 읽음**(O14), 그룹 DM 만들기, 반응 읽기.
- 업무의 **남의 업무 닫기 · 담당자 바꾸기**(O11), 진행 기록 읽기 · 쓰기, 인계 대기, 다시 열기, 바깥 이슈 링크 붙이기.
- 명부의 이메일 · 채널 목록 · 온라인 여부, 정지된 사람 보기, 프로필 고치기, 채널별 멤버 목록.
- 게스트의 쓰기, 게스트의 검색 · 멤버 보기 · 업무 보기(D29의 표 — 뒤에 따로).
- 멤버 한 사람씩의 상한, 채널마다 다른 범위(지금은 연결 하나에 범위 한 벌 + 채널 한정 한 벌).
- 제3자 클라이언트의 직접 로그인(임의 포트 · `localhost` · CIMD/DCR) — 본문 D6 3단계 그대로 뒤로 둬요. 장치 코드도 그대로 뒤예요.
- 에이전트 문(Agent Port)과 에이전트 자격은 한 줄도 바꾸지 않아요(본문 D12 그대로).
- 기밀 채널([ADR-0231](0231-file-collections-and-confidential-channels.md))을 연결에서 어떻게 다룰지는 정하지 않아요. 기밀 채널 구현이 아직 없어서(F-21), 그 구현 칸이 설 때 함께 정해요.
- 맥 앱이 코딩 도구를 대신 깔아 주는 일, 맥 앱이 도구의 설정 파일 · 스킬 폴더를 직접 고치는 일.

### 보안 불변식

| # | 불변식 |
|---|---|
| I-1 | 연결은 **좁히기만** 해요. 연결 표식을 읽어 무언가를 허용하는 코드는 없어요 |
| I-2 | 유효 권한 = (멤버 활성 ∧ 토큰 미만료 · 미폐기 ∧ 워크스페이스 스위치(`admins` · `members` · `off`) 및 게스트 허용 통과) 전제 아래, 멤버의 지금 권한 ∩ 역할 상한 ∩ 워크스페이스 상한 ∩ 연결 범위 ∩ 채널 한정. 요청마다 다시 계산해요 |
| I-3 | 연결이 닿는 길은 닫힌 표 L1~L19뿐이에요(업무 줄 L15~L18은 업무 화면 승격 전 제외, R35). 표에 없으면 거절이고, 키는 라우터가 확정한 라우트예요 |
| I-4 | 채널 한정은 **새로 여는 모든 길**에 걸려요. 여러 줄을 돌려주는 길에서는 도메인 함수의 인자로 걸고, 응답 안의 수도 한정 안에서 세요. 한정으로 좁힐 수 없는 길(새 DM · 멤버 보기)은 한정 연결에 아예 주지 않아요 |
| I-5 | 범위 밖 · 상한 밖 도구는 목록에 없고 부를 수도 없어요. 한정 밖의 대상은 없는 것과 같은 응답이에요 |
| I-6 | 도구의 결과는 **같은 연결로** 같은 REST를 불렀을 때의 결과와 같아요(앱 세션보다 좁을 수는 있어도 넓을 수는 없어요) |
| I-7 | 담당자 · 요청한 사람 · 만든 길 · 닫은 길 · 글의 표식은 서버가 인증된 자격에서만 정해요. 요청 본문으로 못 써요 |
| I-8 | 연결로 한 일은 **사람의 허락이 아니에요.** 승인 카드의 결정, 행동 권한의 「허용」, 멈춤 조건은 연결로 채우거나 바꿀 수 없고, 연결의 글(`sent_via = 'dev'`)로 깨어난 에이전트 작업에는 개인 앱 읽기 권한(`tool_grants`)이 실리지 않아요 |
| I-9 | 스위치 · 상한 · 「게스트의 연결 허용」은 사람의 앱 세션이 전용 라우트로만 바꿔요. 에이전트 · 팀 AI · 개발자 토큰은 못 바꿔요 |
| I-10 | 개발자 토큰은 개발자 토큰을 만들거나, 범위 · 한정 · 만료를 바꾸지 못해요(그대로) |
| I-11 | 업무 길의 둘째 겹은 「앱의 온전한 사람 세션」 **또는** 「업무 범위를 가진 개발자 연결」 둘만 받아요. 그 밖의 자격은 사람으로 보여도 닫혀 있어요 |
| I-12 | **게스트의 연결은 읽기 범위만 통해요.** 만들 때와 쓸 때 두 번 봐요. 에이전트 멤버는 연결을 갖지 못해요 |
| I-13 | 연결이 읽는 명부에는 이메일 · 채널 목록 · 시간대 · 온라인 여부 · 프로필 사진 주소 · 에이전트의 주인과 실행 사실이 없어요. 정지된 사람도 없어요 |
| I-14 | 연결로는 **내가 담당인 업무만** 닫아요. 공간 관리자의 연결도 남의 업무를 닫지 못해요 |
| I-15 | 설치 돕기는 권한을 넓히지 않아요. 맥 앱이 실행하는 명령은 허용 목록의 글자 그대로이고, 연결 값은 인자 · 환경 변수 · 로그 · 도구의 설정 파일에 없어요. 사람이 허락 화면에서 누를 때만 돌아요 |
| I-16 | **출하 순서 불변식**: 「연결을 만들 수 있는 사람」 스위치의 기본값을 `admins`에서 `members`로 바꾸는 변경은, 관리자가 그 값을 바꾸고 좁히는 손잡이(스위치 `PATCH …/dev-access` · 끄기 · 범위 상한 · 「게스트의 연결 허용」 · 멤버별 일괄 끊기의 API와 설정 화면) 및 게스트의 읽기 전용 역할 상한 · 게스트 기록 하한(게스트는 읽기만, R32 연결 본문 = 앱 세션 본문 초록 및 [ADR-0219](0219-workspace-guests.md) GS-12 · GS-17 도입 시 연결 경로 동일 적용)과 **같은 출하에 함께** 나가야 해요. 손잡이 없이 기본값만 먼저 `members`로 바꾸는 출하는 금지해요(손잡이 없는 판의 기본값은 `admins` 유지). 「게스트의 연결 허용」 처음 값 「켬」과 게스트 연결 발급도 이 불변식에 묶여요 |

### 위협과 막는 장치

공개 문서라서 「무엇이 깨지면 안 되나」와 막는 장치, 남는 범위까지만 적어요. 검수 판정 원문은 저장소에 두지 않아요.

| # | 위협 (깨지면 안 되는 것) | 막는 장치 | 남는 것 |
|---|---|---|---|
| T16 | 읽은 글에 심긴 지시로 도구가 내 이름으로 업무를 만들고 · 닫고 · 반응하고 · DM을 열 위험 | 처음 값 「읽기만」, 범위를 하나씩 고르기, 관리자 상한, 쓰기 예산 합치기, 새 DM 상한, 표식과 감사, 업무 닫기는 내 것만(I-14) | 고른 범위 안의 일은 벌어질 수 있어요. 본문 T1과 같은 종류의 한계예요 |
| T17 | 심긴 지시로 읽음 처리해서 사람이 볼 글을 묻을 위험 | 전체 읽음 없음(O14), 한 채널 · 한 건씩, 예산, 「안 읽음으로 표시」는 못 지움, 최근 호출 기록 | 한 채널의 읽음 위치는 되돌릴 수 없어요 |
| T18 | 「고른 채널만」 연결이 새 길(검색 · 반응 · 읽음 · 업무)로 한정을 벗어날 위험 | I-4, 길마다의 시험(R24) | — |
| T19 | 상한 · 범위 · 채널 한정이 새 길에서 빠질 위험 | 닫힌 표의 각 줄에 한정 시험(또는 한정 연결 발급 불가 시험)이 짝지어 있는지 세는 시험(R24 d) | — |
| T20 | 업무 길을 열면서 다른 좁은 자격까지 함께 열릴 위험 | I-11, 미들웨어 없이 핸들러만 돌리는 시험을 넓힘(R26) | — |
| T21 | 응답 유실 뒤 재전송으로 같은 업무가 중복 생성될 위험 | `clientRequestId`(D19 · [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G5) | 키 없이 REST를 직접 부르는 옛 호출은 그대로예요 |
| T22 | 관리자가 상한을 다시 넓힐 때, 잊고 있던 연결의 쓰기 범위가 되살아날 위험 | 되살아나는 것은 만든 사람이 고른 범위까지, 만료 30~90일, 목록에 「지금 막힌 범위」 표시, 넓힐 때 화면이 영향 받는 연결 수를 보여 줌 | 대안(폐기)을 고르면 없어져요 |
| T23 | 검색으로 서버에 큰 읽기를 되풀이 시킬 위험 | 검색 예산(D20 · D25), 검색어 2자 이상 · 쪽 크기 상한(그대로) | 앱 쪽 검색의 제한은 이 증보 밖이에요 |
| T24 | 새 DM으로 여러 사람에게 한꺼번에 방을 만들고 말을 걸 위험(보내기 범위가 없어도 빈 방은 상대 목록에 보일 수 있어요) | 새 DM 상한, 쓰기 예산, 채널 한정 연결은 불가, 글마다 「명령줄에서」, 새 방 감사 줄 | 상한 안에서는 가능해요. 빈 방에는 표식이 없어요 |
| T25 | 명부로 팀 전체의 이름 · 역할이 코딩 도구(와 그 모델 제공자)로 나갈 위험 | 돌려주는 칸 좁히기(I-13), 범위를 따로 두어 사람이 고르고 관리자가 상한으로 끔, 한정 연결 · 게스트 연결에는 없음, 명부 예산, 최근 호출 기록 | 이름 · 멘션 이름 · 역할은 나가요. 그 멤버가 앱에서 이미 보는 값이에요 |
| T26 | 명부 + 새 DM으로 여러 사람에게 방을 만들고 말을 거는 범위가 넓어질 위험 | 새 DM 상한(한 시간 10 · 하루 30), 쓰기 예산 합치기, 글마다 「명령줄에서」, 새 방 감사 줄(D22), 스킬의 안내 | 상한 안에서는 가능해요. 스킬의 글은 장치가 아니라 안내예요 |
| T27 | 게스트(외부 사람)의 코딩 도구로 채널 글이 나갈 위험 | 읽기만(I-12), 초대받은 채널만(멤버십 판정 그대로), 「게스트의 연결 허용」 끄기, 멤버 → 게스트 전환 때 폐기, 기간이 끝나면 다음 요청부터 거절(GS-9 이후) | 게스트가 앱에서 읽을 수 있는 글은 연결로도 읽혀요. O13이 받아들인 범위예요 |
| T28 | 게스트 규칙이 길마다 달라 연결 경로에서 누락될 위험 | 게스트에게 여는 길을 읽기 네 줄로 묶음, 게스트 연결과 앱 세션의 본문을 길마다 대조하는 시험(R32), 새 낱말을 게스트에게 열 때마다 시험을 짝지음 | 앱 쪽 거르기 자체의 경계는 [ADR-0219](0219-workspace-guests.md)의 GS-12 · GS-17이 보강해요 |
| T29 | 멤버였을 때 고른 쓰기 범위가 게스트 전환 뒤나 다시 멤버가 된 뒤에 살아남을 위험 | 쓸 때의 역할 상한(I-12), 전환과 같은 트랜잭션의 폐기(D13 · R22) | — |
| T30 | 설치 돕기가 허용 목록 밖 명령을 실행하거나, 사람의 명시적 허락 없이(채널 글 · 딥링크 · 서버 메시지 등) 시작될 위험 | 허용 목록(줄 수를 세는 시험), 화면이 건네는 값은 도구 종류 하나, 허락 화면에서 사람이 누를 때만, 절대 경로 · 셸 없이 · 종료 코드만(D30 · I-15 · [ADR-0190](0190-local-terminal-lane.md) 증보) | 허용 목록에 줄을 더하는 PR이 경계예요. [ADR-0190](0190-local-terminal-lane.md) 증보와 보안 검수가 문이에요 |
| T31 | 플러그인 묶음 · 스킬의 글이나 붙여 넣는 프롬프트가 변조돼 의도치 않은 지시를 넣을 위험 | 묶음은 저장소에서 검수한 판만(앱 번들 안 또는 고정한 판), 자동 갱신 없음, 프롬프트의 정본은 앱의 설정 카드와 공식 문서, 프롬프트 · 묶음에 비밀 없음 | 사람이 바깥에서 받은 글을 붙여 넣는 것은 막지 못해요. 그래도 서버 판정(범위 · 상한 · 예산)은 그대로예요 |
| T32 | 새 DM으로 개인 에이전트에 닿아, 사람의 허락이 있어야 하는 읽기 · 행동이 연결의 글로 열릴 위험 | 연결의 글(`sent_via = 'dev'`)로 부른 실행에서는 사람의 허락이 있어야 하는 읽기 · 행동이 열리지 않아요(`agent_job` `tool_grants` 빈 배열 강제, I-8 · D22 · R33 · [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G4 · [ADR-0229](0229-who-can-do-what.md) R52) | 이미 있는 DM에서의 보내기 범위와 같은 경계이고, 새 DM은 상한과 감사 줄로 묶어요 |

### 새 공개 API · DB 선언 (ADR-0100)

정확한 경로 · 필드 · 오류 문자열 · migration 번호는 구현 칸이 OpenAPI(`docs/api/openapi.yaml`)와 함께 봉인해요.

**공개 API (추가 · 확장)**

| 메서드 · 경로 | 호출자 | 요지 | 근거 |
|---|---|---|---|
| `GET` · `PATCH /v1/workspaces/{ws}/dev-access` | 사람 세션 / 변경은 owner · admin(앱 사람 세션) | 스위치(`admins` · `members` · `off`) + 워크스페이스 범위 상한 + 「게스트의 연결 허용」 조회 · 변경. 일반 설정 PATCH · 팀 AI · 에이전트 · 개발자 토큰은 변경 불가 | D13 · D16 · I-9 |
| `GET /v1/workspaces/{ws}/dev-access/self` (L1 확장) | 개발자 토큰(`dev:identity`) | 가진 범위와 현재 워크스페이스 상한 · 역할 상한에 막힌 범위를 구분해 반환 | D16 · D29 |
| `POST /v1/workspaces/{ws}/dev-access/credentials/revoke-member` **[권장 경로]** | owner · admin(앱 사람 세션, 본문 D7 사다리) | 「이 멤버의 연결 모두 끊기」: 해당 멤버의 카드 토큰 · 로그인 계보 · 대기 OAuth 코드를 `#3109` 잠금 순서로 한 트랜잭션에서 폐기 · 소각. admin은 member · guest만(owner 대상 403), owner는 자기 외 누구나 | D25 · D26 · 본문 R21(a) |
| `GET /v1/workspaces/{ws}/dev-access/credentials/{id}/calls` **[권장 경로]** | 소유자 본인 또는 사다리 관리자(앱 사람 세션) | 연결별 최근 호출 기록(도구 이름 · 닫힌 결과 코드 · 시각만; 비밀 · 본문 · 채널 id · 검색어 0건). 프로젝트로 좁힌 연결은 주인이 아니면 시각을 비워요([ADR-0236](0236-projects-and-work-flow.md) 불변식 10) | D25 · D26 |
| 닫힌 표 L9~L19 + `POST /v1/mcp/me` 도구 확장 | 개발자 토큰(범위 · 상한 · 역할 상한 · 채널 한정 충족) | 검색 · 반응 · 새 DM · 읽음(단건) · 멤버 보기(좁힌 응답) · (업무 화면 승격부터) 업무 4길 | D17~D23 · D28 |
| `POST /v1/workspaces/{ws}/work-items` · 업무 DTO | 앱 사람 세션 또는 업무 범위 연결 | 만들기 요청에 `clientRequestId`(REST 선택, MCP 필수, 충돌 409) 추가; 업무 DTO에 서버 파생 `createdVia` · `closedVia` 추가 | D19 · D24 · [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보 G5 |

**DB (새 migration만, `schema_v0.sql` 불변)**
- `token_dev_scopes_ck` 확장: `dev:search` · `dev:reactions:write` · `dev:dms:open` · `dev:read-state:write` · `dev:members:read` 추가. `dev:work:read` · `dev:work:write`는 업무 화면 승격에 맞추는 업무 도구 칸의 별도 migration으로 추가(R35).
- `token_dev_tool_ck` 확장 **[권장]**: `grok_build` · `antigravity` 표시 값 추가(F-37).
- 워크스페이스 스위치 · 범위 상한 · 「게스트의 연결 허용」 저장: 전용 라우트로만 쓰이는 위치에 두고 일반 설정 PATCH · 팀 AI 행동에서 차단해요(I-9). 범위 상한은 허용 목록이며, 미설정(`NULL` = 한 번도 좁힌 적 없음 · 새 낱말 포함 모두 허락)과 명시적 허용 목록(빈 목록 `[]` = 추가 범위 전부 닫힘 · `dev:identity`만 남고, 한 번이라도 좁힌 상한은 뒤에 추가되는 새 낱말에 닫힘)을 구별해 저장해요(D16).
- `work_item` 확장: `client_request_id`(멱등 키, 소유자 기준 유일) · `created_via` · `closed_via`(nullable, `dev`만 허용하는 CHECK).
- 연결별 최근 호출 기록용 새 테넌트 표: **`workspace_id` + RLS FORCE + 트랜잭션마다 `SET LOCAL app.workspace_id`** 를 적용하고(AGENTS.md 계약), 닫힌 어휘(도구 이름 · 결과 코드 · 시각)만 저장해요.

### 수용 기준 (되돌리면 시험이 빨개져야 해요)

이 표의 번호(R22~R35)는 **ADR-0216 증보의 수용 기준 번호**예요. [ADR-0229](0229-who-can-do-what.md)의 권한 표 줄 번호(R01~R78)와는 다른 번호라서, 다른 문서를 가리킬 때는 늘 문서 이름을 붙여 적어요.

| ID | 결정 | 단정 | 되돌리면 빨개지는 것 |
|---|---|---|---|
| R22 | D13 · I-16 | 기본값에서 멤버가 연결을 만들 수 있고 에이전트 멤버는 403. 출하 순서(I-16): 관리자 손잡이(스위치 `PATCH …/dev-access` · 끄기 · 범위 상한 · 「게스트의 연결 허용」 · 멤버별 일괄 끊기의 API와 설정 화면)와 게스트 기록 하한(게스트는 읽기만 · R32 초록)이 함께 실리지 않은 판에서는 기본값이 `admins`이고 게스트 연결 발급이 닫혀 있으며, `members` 기본값과 「게스트의 연결 허용」 처음 값 「켬」은 위 손잡이 · R32와 같은 출하에서만 열림. 스위치 `members → admins` 축소 시 `member`와 `guest`의 연결 및 대기 OAuth 로그인 코드(`dev_login_authorization`)가 같은 트랜잭션에서 폐기 · 소각됨. 멤버 → 게스트 전환과 같은 트랜잭션에서 그 사람의 연결(카드 · 계보)과 대기 OAuth 코드가 폐기 · 소각되고, 다시 멤버가 되어도 살아나지 않음. 본문 R8(a)의 기대값을 새 기본값으로 고침 | 손잡이 · R32 없이 기본값만 먼저 바꾸거나, 기본값을 되돌리거나, 전환 · 축소 때의 폐기 · 대기 코드 소각을 지우면 빨강 |
| R23 | D16 | 처음 값(미설정 `NULL`, 한 번도 좁힌 적 없음)에서 고를 수 있는 낱말이 모두 허락되고 뒤에 추가되는 새 범위 낱말(예: 업무 두 낱말)도 허락됨. 관리자 상한은 허용 목록이며, 빈 목록(`[]`)은 「전부 허락」이 아니라 추가 범위 전부 닫힘(`dev:identity`만 허용되고 그 밖의 범위 발급 400 `dev_scope_capped` · 사용 403 `dev_scope_capped`). 한 번이라도 좁힌(설정한) 상한은 뒤에 새 범위 낱말이 추가돼도 자동으로 열리지 않고 닫혀 있음(관리자가 명시적으로 켜야 열림). 상한에 없는 범위: 카드 발급 400 `dev_scope_capped`, OAuth `approve` 거절, 동의–교환 사이 상한 축소 시 `redeem`이 코드를 소각하고 `400 invalid_grant`, 이미 가진 연결은 목록에서 그 도구가 빠지고 REST는 403 `dev_scope_capped`. 상한을 좁힌 다음 요청부터 닫히고(따로 도는 청소 없이), 넓히면 다시 열림. 선행 범위 없이 종속 범위만 켠 상한 변경은 400. `dev:identity`는 상한으로 못 끔. 일반 설정 PATCH · 팀 AI 행동 · 에이전트 자격 · 개발자 토큰으로 상한 · 게스트 허용을 못 바꿈 | 빈 목록을 「전부 허락」으로 읽거나, 좁힌 상한에 새 낱말을 자동으로 열거나, 쓸 때의 교집합 · OAuth 교환 시 상한 재판정 · 상한 의존 폐포 검사를 지우면 빨강 |
| R24 | D14 · D17 · D18 | (a) L9~L19 각각 정확한 (메서드, 라우트) → 범위. 별칭 `…/members`는 연결에 거절. (b) 한정 {A}인 연결로: B 채널의 글이 검색 결과에 0, B 글과 호출자가 비멤버인 비공개 채널 C의 글에 반응은 모두 없는 글과 바이트가 같은 404, B 채널 읽음과 B 항목 읽음(및 떠난 채널 항목 읽음)은 없는 것과 같은 응답, 집 채널이 B인 업무는 목록 · 하나 읽기 · 닫기에서 없는 번호와 같은 404, B를 집으로 만들기는 없는 채널과 같은 404. (c) 받은함 한 건 읽음이 돌려주는 수에 B가 0. (d) 닫힌 표의 모든 줄에 한정 시험(또는 「한정 연결에는 줄 수 없음」 시험)이 짝지어 있는지 세는 시험 | 길 하나의 한정 또는 반응의 `is_channel_member` 이전 한정 검사를 지우면 (b)가, 표에 줄을 더하고 시험을 안 더하면 (d)가 빨강 |
| R25 | D15 | 카드 발급과 OAuth `approve` · `redeem` 모두에서 함께 있어야 하는 범위(「읽기」 3범위 중 하나라도 빠짐 포함)가 누락된 조합은 거절. 한정 + 새 DM, 한정 + 멤버 보기 조합은 400. DB CHECK가 표의 범위만 받음 | 의존 검사 또는 OAuth 경로의 조합 검사를 지우면 빨강 |
| R26 | D19 | 업무 네 핸들러를 미들웨어 없이 돌렸을 때: 온전한 사람 세션 통과, 업무 범위를 가진 연결 통과, 범위 없는 연결 · 푸시 토큰 · 에이전트 자격 거절. 담당자 바꾸기 · 진행 기록 · 인계 핸들러는 연결을 계속 거절. 같은 `clientRequestId` + 같은 본문 두 번에 업무 1 · 번호 1, 다른 본문은 409; 한정 {A} 연결이 앱에서 B 채널에 쓴 키를 보내도 B 업무를 돌려주지 않고 404. 연결로는 남의 업무 닫기 403(관리자 역할이어도) | 둘째 겹을 「사람이면 통과」로 바꾸거나, 남의 업무 닫기 차단 · 멱등 키 충돌/한정 검사를 지우면 빨강 |
| R27 | D18 · D25 | 쓰기 도구를 MCP와 REST로 번갈아 불러도 합쳐서 한도 하나. 검색 · 새 DM · 멤버 보기 한도 초과는 429와 `Retry-After`. 이미 열려 있는 DM을 그대로 찾은 호출은 새 DM 수에 안 들어감. 관리자의 「이 멤버 연결 모두 끊기」는 본문 R21(a) 사다리를 따름(admin이 owner 일괄 폐기 403) + 대기 OAuth 코드 소각. 최근 호출 기록 표는 RLS FORCE 적용, 타 멤버 조회 거절, 본문 · 검색어 · 채널 id · 비밀 0건 | 도구의 예산 소비, 일괄 폐기 사다리, 또는 최근 호출 기록 RLS/어휘 제한을 지우면 빨강 |
| R28 | D18 · D21~D23 | 각 도구의 결과가 같은 연결의 대응 REST 본문과 같음(본문 R14 d의 넓힘). 모든 도구에 주석이 있고 범위 표에서만 파생됨. 읽음 REST에 `last_read_seq` 외 키(`read_intent` · `mark_unread_before_seq`)를 넣으면 400이고 저장 0. 전체 읽음 길은 연결에 거절 | 주석을 손으로 적거나 본문 허용목록을 지우면 빨강 |
| R29 | D24 | 연결로 만든 업무의 `created_via`가 `dev`, 앱으로 만든 업무는 NULL; 연결로 닫은 업무의 `closed_via`가 `dev`, 앱으로 닫은 업무는 NULL. 요청 본문으로 두 칸을 쓰려 하면 400 | 값을 요청에서 읽게 바꾸거나 `closed_via` 기록을 지우면 빨강 |
| R30 | F-14 · F-22 | DM 나가기로 생긴 읽기 하한 아래의 글이 MCP 도구 경로의 검색 결과에 0이고, 그 글에 반응은 없는 글과 같은 응답 | 개발자 문에서 요청자 값을 묶는 줄을 지우면 빨강 |
| R31 | D28 | 멤버 보기 범위가 없는 연결: 도구가 목록에 없고 REST는 403. 있는 연결: 응답 항목의 키 집합이 정확히 허용목록(사람 5칸: `id` · `kind` · `displayName` · `handle` · `role`, 에이전트 +3칸: `tagline` · `roleLabel` · `paused`)과 일치하고 그 밖의 키(`email` · `channelIds` · `channelCount` · `timeZone` · `online` · `avatarUrl` · `statusText` · `presenceStatus` · `dndUntilMs` · `capabilities` · `origin` · `owner` · `agentModel` · `executionPlace` 등)가 0. 정지된 사람 0(청하는 인자를 붙여도). 한정 연결 · 게스트의 연결에는 발급 400. 도구 결과 = 같은 연결의 REST 본문 | 좁히기 허용목록을 지우거나 키 하나를 추가하면 빨강 |
| R32 | D29 | 게스트는 `members`일 때만 연결을 만들고, 카드 발급과 OAuth `approve` · `redeem` · `refresh` 모두에서 읽기 밖의 범위는 거절. 게스트 연결의 L1 · L3 · L4 · L5 · L7 본문 = 같은 게스트의 앱 세션 본문(초대받지 않은 채널 0, 게스트에게 가리는 글은 가린 채). 게스트 연결로 L6 · L9~L19는 모두 거절. 발급 뒤 다른 길로 역할이 게스트가 된 표본에서도 읽기 밖 범위는 쓸 때 거절. 정지 · 제거 · 토큰 자체 만료 뒤 0건(GS-9 착륙 시점부터는 `guest_expires_at` 만료 뒤 0건과 상한 트리거 · 기간 단축 포함). 「게스트의 연결 허용」을 끄면 다음 요청부터 데이터 문 · MCP는 `403 dev_access_denied`, OAuth `redeem` · `refresh`는 `400 invalid_grant` | 쓸 때 또는 OAuth 경로의 역할 상한 · 게스트 허용 검사를 지우면 빨강 |
| R33 | D22 · I-8 | 연결로 새 DM 방을 만들거나 보관 방 되살림 · 나간 자리 복구가 일어난 호출마다 감사 줄 1(연결 id 포함) + 새 DM 상한 소비, 이미 열려 있는 방을 그대로 찾은 호출은 0. 에이전트 상대도 같은 결과. 개발자 연결로 본인 소유 커넥터 에이전트와 1:1 DM을 열어 글을 보낼 때 생성된 `agent_job`의 `tool_grants`가 빈 배열(0건)이고 같은 글을 앱 세션으로 보냈을 때와 대조됨 | 감사 줄을 지우거나 멘션 라우팅의 `sent_via = 'dev'` `tool_grants` 차단 검사를 지우면 빨강 |
| R34 | D30 | (구현 칸 — [ADR-0190](0190-local-terminal-lane.md) 증보가 봉인) 허용 목록의 줄 수와 글자가 고정. 화면이 건네는 값은 도구 종류 하나. 실행한 명령의 인자에 연결 값 0. 실패하면 수동 길(값을 인자에 싣는 두 번째 시도 0). 앱이 넣지 않은 같은 이름 항목은 지우지 않음. 딥링크 · 서버 메시지 · 채널 글로는 설치가 시작되지 않음 | 허용 목록에 줄을 더하면 빨강 |
| R35 | D19 · O16 | 업무 화면이 실리기 전 판에서는 업무 범위 발급이 400이고 닫힌 표에 L15~L18이 없음 | 업무 범위를 먼저 CHECK에 넣으면 빨강 |

### 되돌리기

- **가장 빠른 길은 상한이에요.** 문제가 난 범위를 상한에서 끄면 그 도구가 모든 연결의 목록에서 빠지고 다음 요청부터 거절돼요. 배포가 필요 없어요.
- 「누가」를 되돌리려면 스위치를 `admins`로 좁혀요(멤버의 연결은 같은 트랜잭션에서 폐기돼요). 전부 멈추려면 `off`예요.
- 명부 · 게스트만 되돌리려면 상한에서 「멤버 보기」를 끄거나 「게스트의 연결 허용」을 꺼요. 둘 다 배포 없이 다음 요청부터예요.
- 코드를 되돌릴 때는 닫힌 표의 줄을 빼요. migration은 더하기만 했으므로 그대로 두되, DB CHECK를 다시 좁히려면 새 범위를 가진 연결을 먼저 폐기해야 해요.
- 이미 만든 업무 · 반응 · 읽음 위치 · DM 방은 남아요(사람이 앱에서 한 것과 같은 기록이에요). 업무의 만든 길 칸과 감사 줄로 어느 것이 연결로 생겼는지 가려낼 수 있어요.
- 설치 돕기로 넣은 항목은 사람이 도구의 공식 명령으로 지우거나, 앱이 넣은 것에 한해 앱이 지워요. 서버 쪽 연결은 설정 › 명령줄 · AI 도구에서 지우면 그 항목은 바로 못 쓰게 돼요.

### 위험과 미확인

- **`runtime-unverified` (아직 실행으로 확인하지 못한 것)**
  - 게스트가 연결로 읽는 네 길(채널 목록 · 글 · 스레드 · 받은함)의 본문이 같은 게스트의 앱 세션과 일치하는지는 구현 전이라 실행으로 확인하지 않았어요(R32로 검증해요).
  - DM 나가기 읽기 하한 아래 글에 대한 MCP 경로의 검색 · 반응 동작은 도구가 아직 없어 실행으로 확인하지 않았어요(R30으로 검증해요).
  - 게스트 기간 만료(`guest_expires_at`) 연계는 아직 스키마에 해당 열이 없어(F-25, GS-0 상태) 실행으로 확인하지 않았어요([ADR-0219](0219-workspace-guests.md) GS-9 착륙 때 `kind='dev'` 상한 트리거 · 만료 술어 · 기간 단축 · 만료 시 폐기와 함께 R32로 검증해요).
  - 네 코딩 도구(Claude Code · Codex CLI · Grok Build · Antigravity)의 실제 설치 명령 동작(이름 충돌 · 기존 설정 보존 · 비대화형 종료 · 환경 변수 참조 해석 · 스킬 경로 · 공통 플러그인 묶음 호환)은 실행으로 확인하지 않았어요(설치 안내 · [ADR-0190](0190-local-terminal-lane.md) 증보 칸에서 임시 환경으로 실측해요).
  - `headersHelper` 왕복이 현행 Claude Code 판에서 동작하는지는 실행으로 확인하지 않았어요([ADR-0190](0190-local-terminal-lane.md) 증보 실측 항목).
  - 코딩 도구가 도구 주석(`destructiveHint` 등)을 보고 실행 전 확인을 묻는지는 클라이언트 동작이라 확인하지 않았어요.
  - 운영 서버의 브라우저 로그인 스위치(`MOMO_DEV_LOGIN_OAUTH_ENABLED`) 활성화 여부는 운영 환경이라 확인하지 않았어요.
- **구현에서 봉인할 값**: 이 증보의 **[권장]** 숫자(예산 · 새 DM 상한) · 범위 이름 · 도구 이름 · 오류 코드(`dev_scope_capped`)는 구현 칸이 OpenAPI · 시험과 함께 봉인해요.
- **기밀 채널([ADR-0231](0231-file-collections-and-confidential-channels.md))**: 기밀 채널 구현이 아직 없어(F-21), 연결의 읽기 · 검색에서 기밀 채널을 어떻게 다룰지는 기밀 채널 구현 칸이 설 때 별도 증보로 정해요.

### 결재 기록(증보)

owner 결정(O6~O17)은 위 「owner 결정」 표에 있고, 아래 표에는 이 증보에서 **planner 재량([권장])** 으로 정한 항목만 모았어요.

| # | 정한 것 (planner 재량 [권장]) | 근거 |
|---|---|---|
| P-1 | 게스트의 연결에는 멤버 보기를 주지 않음 | 증보 D28 · D29 |
| P-2 | 게스트가 고르는 낱말은 「읽기」 하나(검색 · 업무 보기는 뒤에) | 증보 D29 |
| P-3 | 연결이 읽는 명부의 칸을 id · 종류 · 표시 이름 · 멘션 이름 · 역할(에이전트는 소개 · 역할 이름 · 쉬는 중 여부)로 좁힘(이메일 · 채널 목록 · 시간대 · 온라인 · 사진 주소 · 에이전트 주인/모델/실행 사실 제외) | 증보 D28 · I-13 |
| P-4 | 「고른 채널만」 연결에는 멤버 보기 · 새 DM 열기를 줄 수 없음 | 증보 D22 · D28 |
| P-5 | 관리자 화면에 「게스트의 연결 허용」 켬 · 끔(처음 값 켬, 끄면 폐기 대신 사용 · 교환 · 회전 시 차단)을 두고, 상한 변경에 선행 범위 의존 폐포를 강제함 | 증보 D16 · D29 |
| P-6 | 멤버가 게스트로 바뀌거나 스위치가 `admins` · `off`로 좁혀질 때 영향받는 연결과 대기 OAuth 로그인 코드를 같은 트랜잭션에서 폐기 · 소각 | 증보 D13 · T29 |
| P-7 | 업무 범위 두 낱말(`dev:work:read` · `dev:work:write`)은 업무 도구 칸이 자기 migration으로 더함 | 증보 D19 · R35 |
| P-8 | 연결로 새 DM 방 생성 · 보관 방 되살림 · 나간 자리 복구 시 감사 줄 하나를 남기고(방과 연결 id만), 연결별 최근 호출 기록(RLS FORCE)을 둠 | 증보 D22 · D24 · D25 |
| P-9 | 범위 낱말의 이름(`dev:*`)과 조합 규칙(「읽기」 3범위 전부 의존), 상한을 좁혀도 폐기하지 않고 쓸 때 닫기, 오류 코드(`dev_scope_capped`), 예산 숫자 · 새 DM 상한, 표시용 도구 값(Grok Build · Antigravity) 추가, 업무 만들기 멱등 키(`clientRequestId`, 충돌 409)와 `created_via` · `closed_via` 칸 | 증보 D15 · D16 · D19 · D24 · D25 |
| P-10 | 설치 돕기의 차례(안내 · 프롬프트 먼저 → 맥 앱 대신 설치는 ADR-0190 증보 뒤 Claude Code부터)와 지키는 것 넷, 공식 문서는 사이트 문서에 새 쪽 하나 | 증보 D30 |
| P-11 | 관리자 상한은 허용 목록으로 저장하며 미설정(`NULL`, 한 번도 좁힌 적 없음 = 새 낱말 포함 모두 허락)과 명시적 허용 목록(빈 목록 `[]` ≠ 전부 · 추가 범위 전부 닫힘, 한 번이라도 좁힌 상한은 뒤에 추가되는 새 낱말에 닫혀 관리자가 켜야 열림)을 구별함 | 증보 D16 · R23 |

## 증보 2026-12-10 (#6744) — D12와 에이전트 문의 도구 표지 · OAuth 연결의 시작점

- Status of the amendment: **Accepted** (2026-12-11 채택, 이슈 `#6821`). 독립 설계(보안) 검수가 Blocker 0 · High 0으로 끝났어요. 채택됨 — 구현 칸의 머지 조건이 충족됐어요. 정본 결정은 [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 11(OA1 · OA4)이고, 이 절은 이 문서의 문장과의 관계만 적어요.

### 맥락

D12는 「Agent Port와 generic 에이전트 자격은 그대로예요」라고 적어요. #6694 증보의 「하지 않는 것」은 「에이전트 문(Agent Port)과 에이전트 자격은 한 줄도 바꾸지 않아요(본문 D12 그대로)」, 수용 기준 R14(b)는 「Agent Port 항목에는 주석 키가 없고 목록 바이트가 그대로예요」라고 적어요. 시험 `the_agent_port_listing_has_no_annotations_key`가 그것을 잠가요. ADR-0162 증보 11 OA4는 에이전트 문의 OAuth 연결 목록에 읽기 전용 표지를 실어요.

### 결정

1. 위 세 문장은 **사람용 문을 넓히는 일의 범위**를 말한 거예요. 에이전트 문의 도구 표지는 ADR-0162 증보 11 OA4가 따로 열어요. 이 문서의 결정은 바뀌지 않아요.
2. 표지는 OAuth 연결(`auth_mode='oauth'`)의 목록에만 실리고, `readOnlyHint` 한 칸이며, 필요 scope 한 곳에서 파생해요. static 연결의 목록에는 지금처럼 주석 키가 없어요. 그래서 R14(b)의 문장은 static 연결에 대해 계속 참이에요. 시험은 「static 연결에 표지 없음」으로 좁혀 남겨요.
3. D12의 「외부 에이전트의 연결 요청 흐름은 ADR-0212 예약(#4239)」과의 관계: ADR-0162 증보 11 OA1은 **사람이** 기다리는 OAuth 연결을 만들고 **사람이** 동의하는 길이에요. 에이전트가 스스로 연결을 청하는 흐름이 아니라서 그 예약 영역을 가져오지 않아요.
4. 사람용 문(D5 · D6)의 자원 · 발급 · 표지는 그대로예요. 경로 없는 자원 알림 주소(OA2)는 Agent Port 자원 하나에만 써요.

### 하지 않는 것

- 사람용 문의 표지 규칙(R14(b) · D18 6) 바꾸기, 두 문의 목록을 한 함수로 합치기.
- 에이전트 자격에 사람용 범위를 주기(두 문, 두 자격 그대로 — D1).

### 불변식

1. 사람용 문의 `tools/list`는 이 증보 전후로 같아요.
2. static 연결의 에이전트 문 목록에 `annotations` 키가 0이에요.

### 되돌리기

- ADR-0162 증보 11 OA4를 되돌리면 이 절은 뜻이 없어져요. 이 절의 Status를 고쳐요.

### 수용 기준 (되돌리면 빨개지는 것)

- 사람용 문의 목록 시험(R14 (a) · (b))이 그대로 초록이에요.
- `the_agent_port_listing_has_no_annotations_key`를 static 연결 대상으로 좁힌 시험이 초록이고, OAuth 연결에 대해서는 ADR-0162 증보 11의 `OA-T8`이 초록이에요.

### owner 결정 · planner가 정한 것

| 구분 | # | 내용 |
|---|---|---|
| owner 결정 (2026-12-10) | OD-2 | OAuth만 받는 바깥 호스트를 붙이는 OAuth 연결 길(#3524)을 이번 승격의 칸으로 |
| planner가 정한 것 | P-A | 표지를 싣는 연결은 OAuth 연결뿐(가장 좁은 읽기) |

### 남는 위험(보안)

- 표지는 호스트가 읽기 도구에 확인을 묻지 않게 해요. 권한은 서버가 판정하고, 표지는 그 입력이 아니에요(ADR-0162 증보 11 「남는 위험(보안)」).

## 증보 2026-12-25 (#8080) — 저장소마다 자기 연결

- Status of the amendment: **Accepted** (2026-12-25 — 화면은 owner 확정, 설계의 독립 보안 검수 지적은 모두 고침). 어느 자격을 쓸지 고르는 규칙은 보안 경계라서, 독립 보안 검수 Blocker 0 · High 0이 구현 PR의 머지 조건이에요([ADR-0100](0100-decision-governance.md)).
- 관계: [ADR-0236](0236-projects-and-work-flow.md) D8 · D9 · WV-6(프로젝트로 좁힌 연결) · [ADR-0190](0190-local-terminal-lane.md) 증보 2026-12-25 · 이슈 #4752 M3(옛 자격 정리) · #8080(진행 남기기)
- **DB는 그대로이고, 서버의 API에는 연결의 주인만 보는 칸 하나가 더해져요**(D37의 「쥔 연결의 번호」). 나머지는 모두 이 컴퓨터의 `oort`예요.
- 코드 기준 [V]: `track/engine` `7fff525c4` · `track/uxui` `985d6914f`. 표기: **[권장]** 이 문서가 정한 처음 값이나 이름 · **[확인 필요]** 만들면서 볼 것 · `runtime-unverified` 돌려 보지 않음. 짧은 파일 이름은 `server-rust/bins/` 아래예요. 이 증보를 처음 쓸 때 돌려 본 것은 없고, 만들면서 잰 것은 「위험과 미확인」에 있어요.
- 낱말: **하나의 로그인**은 D10의 `current.json`이 가리키는 로그인이에요. **붙인 연결**은 폴더에 붙인, 프로젝트 하나로 좁힌 연결이에요. **줄**은 (폴더, 도구) 하나예요. **닫힘**은 맞닿은 줄을 쓸 수 없어서 아무 연결도 쓰지 않는 거예요. 줄마다 따져요. **손잡기**는 옛 MCP 규격의 `initialize`와 새 규격의 `server/discover`예요.

### 왜

업무는 프로젝트마다 좁힌 연결로 써요(ADR-0236 D9). 한 사람이 저장소 여럿을 서로 다른 프로젝트에 붙여 함께 쓰려면, 한 컴퓨터가 연결을 여럿 기억하고 **도구를 연 폴더에 맞는 하나**를 골라야 해요. 본문 D10의 로그인은 (서버, 워크스페이스)마다 하나예요. 그 하나는 그대로 두고, 옆에 「폴더에 붙인 연결」을 더해요.

### 지금 있는 것 [V]

| 무엇 | 어디 |
|---|---|
| 자격의 열쇠는 (서버, 워크스페이스). macOS는 로그인 키체인이 처음 값이고, 사람이 `--storage file`을 고른 때와 키체인이 없는 곳은 0600 파일. 새로 고침은 잠금 파일 하나로 차례를 세워요 | `server-rust/bins/oort-cli/src/store.rs` · `session.rs` |
| 카드로 로그인할 때 저장하기 **전에** L1(`GET …/dev-access/self`)으로 확인해요 | `login.rs` |
| L1의 답에 연결 번호(`id`, 카드의 id나 로그인 계보의 id) · 멤버 · 도구 종류 · 프로젝트가 있어요. 브라우저 승인도 사람이 고른 도구와 프로젝트를 적어요 | `momo-server/src/dto.rs` · migration 325 |
| 끊는 길 둘: 그 연결 스스로(L2), 주인의 사람 세션이 번호로(`DELETE …/dev-access/credentials/{id}`). 둘 다 되풀이해도 돼요 | `routes/dev_access.rs` |
| 끊김 · 기간 끝 · 정지 · 모르는 값의 답은 한 가지 401이에요. 스위치를 좁히면 해당하는 연결을 그 자리에서 끊어요. 끊긴 연결은 복직하거나 스위치를 다시 켜도 살아나지 않아요. 범위 상한은 끊지 않고 403이에요 | `dev_access.rs` · `server-rust/crates/momo-auth/src/dev_token.rs` · `dev_token_lifecycle_conformance_pg.rs` |
| 프로젝트를 나가면 다음 요청부터 404나 빈 목록이고, 다시 들어오면 같은 연결이 통해요. 나가 있는 동안 로그인 세션의 새로 고침은 `invalid_grant`지만, 새로 고침 값은 쓰이지 않은 채 남아 다시 들어오면 통해요 | `project_connection_pg.rs` · 위의 `dev_token.rs` |
| 연결의 「마지막 사용」은 60초에 한 번만 올라가요. 호출 기록은 최근 20줄을 주고, 가져가기 · 넘기기 · 보고는 남기지 않아요 | 위의 `dev_token.rs` · `server-rust/crates/momo-db/src/dev_calls.rs` · `momo-server/src/dev_calls.rs` |
| `oort`는 아직 배포 전이에요(`OORT_CLI_VERIFIED = false`). 그래서 명령의 뜻을 바꿀 수 있는 때예요 | `packages/momo-core/src/features/auth/devAccessModel.ts` |

### 다른 도구는

- git은 딸린 워크트리의 자리를 본 저장소 쪽에도 적어요. `worktrees/<id>/gitdir`이 그 워크트리의 `.git` 파일을 거꾸로 가리켜요([저장소 구조](https://git-scm.com/docs/gitrepository-layout)). D33이 이것으로 확인해요.
- GitHub CLI는 서버마다 「지금 쓰는 계정」 하나를 두고 사람이 바꿔요([`gh auth switch`](https://cli.github.com/manual/gh_auth_switch)). 저장소 넷을 함께 쓰는 데는 맞지 않아서, 우리는 폴더로 골라요.
- MCP 규격은 `clientInfo`를 꼭 있지 않아도 되는, 보내는 쪽이 스스로 적은 값으로 봐요. 동작을 바꾸거나 보안을 판단하는 데 쓰지 말라고 권해요([2026-07-28 규격](https://modelcontextprotocol.io/specification/2026-07-28/basic)). D34가 따라요.

### 바뀌는 문장

| 자리 | 본문 | 이 증보 |
|---|---|---|
| D10 자격 보관 | 프로필의 키는 (서버 origin, 워크스페이스 id) | 하나의 로그인은 그대로. 붙인 연결은 (서버 origin, 워크스페이스 id, **연결 번호**)(D31) |
| D10 자격 보관 | `OORT_TOKEN`이 저장된 자격보다 먼저 | 붙인 폴더의 `oort mcp` · `oort work`에서는 **붙인 연결이 이겨요.** 붙이지 않은 폴더에서도 프로젝트로 좁힌 값이면 `oort work`와 `--anywhere`가 쓰지 않아요(D35). 그 밖은 그대로 |
| D10 `oort mcp` | 저장된 자격으로 사람 MCP에 연결 | 붙인 폴더에서만. 하나의 로그인은 `oort mcp --anywhere`로 말해야 써요(D35) |
| D10 `login` · `logout` · `work` | — | `--here` · `--connection` · `--tool`과 새 명령 `oort attached`(D37) |
| D11 | 앱 리소스에 넣고 | 앱 묶음의 도우미 자리에 넣어요([ADR-0190](0190-local-terminal-lane.md) D3-o) |
| D30 3 · I-15 | 설치 돕기의 처음 값은 「읽기만」 | 넓은 연결의 처음 값으로는 그대로예요. 저장소에 붙이는 연결은 ADR-0236 D9대로 **프로젝트 하나 + 업무 범위만**이고, 붙이는 창이 그 뜻을 말해요 |

### D31. 자격의 열쇠

- 붙인 연결의 열쇠는 `<서버 origin>|<워크스페이스 id>|<연결 번호>`예요. 연결 번호는 L1의 `id`이고 비밀이 아니에요. 새로 고침을 해도 바뀌지 않아요. **번호 하나는 줄 하나예요.** 다른 폴더의 줄이 쓰는 번호로 또 붙이면 「이 연결은 이미 다른 폴더에 붙어 있어요. 폴더마다 새로 만들어 주세요」로 거절해요. 바꿔 적을 그 줄(D32)의 번호는 다시 써도 돼요.
- **하나의 로그인은 옮기지 않아요.** 열쇠도 꼴도 `current.json`도 글자까지 그대로예요. 옮기다 잃는 일이 없고, 앞 판으로 돌아가도 통해요.
- 붙인 자격 안에는 값과 함께 여덟 가지를 적어요: 서버 · 워크스페이스 · 연결 번호 · 멤버 · 프로젝트 · 도구 · 뿌리의 표지 · 뿌리에서 본 자리(D32). 꺼낼 때마다 목록의 줄과 맞춰 보고 **하나라도 다르면 쓰지 않아요.** 키체인에서 읽어도 파일에서 읽어도 같은 검사예요. 새로 고침은 이 칸들을 그대로 옮겨 적어요.
- 자격이 놓이는 자리와 권한은 지금 그대로예요: 키체인이 처음 값이고, 사람이 `--storage file`을 고른 때와 키체인이 없는 곳만 0600 파일(폴더 0700)이에요. `--here`도 같은 깃발을 받아요. 조용한 강등 없음, 다른 기기와 맞추기 없음.
- **앞 판의 `oort`는 새 꼴을 만나지 않아요.** 앞 판은 `current.json`과 그것이 가리키는 항목만 읽어서, 붙인 연결을 보지도 지우지도 못해요. 붙인 폴더에서도 하나의 로그인으로만 움직이니, 안내 글이 「전에 지은 `oort`는 지우거나 새로 지어 주세요」를 말해요. 거꾸로, 목록의 판이 자기보다 새것이면 `oort`는 읽지도 덮지도 않고 「업데이트해 주세요」로 닫혀요.

### D32. 이 컴퓨터의 목록

- 자리는 홈의 `.config/oort/attachments.json` 하나예요. **환경 변수로 바꾸지 못해요**(`XDG_CONFIG_HOME` · `HOME` · `OORT_*`). 홈은 운영체제의 계정 정보에서 읽어요. 앱 · 코딩 도구 · 터미널이 서로 다른 환경으로 `oort`를 띄워도 모두 같은 목록을 봐야 해서예요.
- 붙인 연결의 잠금 파일과, 파일로 저장한 붙인 자격도 이 자리에 있어요. 한 자격을 두 잠금이 나눠 맡으면 두 번 새로 고쳐서 계보가 끝날 수 있어요(D2). 하나의 로그인은 지금 자리와 지금 잠금 그대로예요.
- 파일 권한 · 주인 · 링크 검사와 이름 바꾸기로 쓰기는 자격 파일과 같아요. 쓰는 것은 `oort` 하나이고, 맥 앱은 `oort attached --json`으로 읽어요. 비밀은 없어요. 크기 한도는 파일도 `--json`의 출력도 64 KiB예요. **쓰기 전에 크기를 봐서** 넘길 붙이기만 거절하고 다른 줄은 그대로 둬요.

| 칸 | 뜻 |
|---|---|
| `folder` · `place` | 붙인 폴더의 실제 경로(링크를 다 푼 것) · 뿌리에서 본 자리(뿌리는 빈 글, 아래는 `apps/web`) |
| `root` · `rootId` | 뿌리와 그 **표지**(번호(inode)와 만든 때). 저장소의 본 작업 폴더 안이면 그 `.git` 폴더, `.git`이 파일인 곳(딸린 워크트리 · 서브모듈)이면 그 뿌리 폴더, 저장소가 아니면 붙인 폴더 자신이에요 |
| `tool` · `server` · `workspaceId` · `memberId` · `projectId` · `connectionId` | L1이 답한 값 |
| `storage` · `state` · `attachedAtMs` | 자격이 놓인 자리 · `on`이나 `ended` · 붙인 때 |

- 줄은 **(폴더, 도구)마다 하나**예요. **한 폴더에서 쓸 수 있는 줄은 모두 같은 서버 · 워크스페이스 · 멤버 · 프로젝트예요.** 다른 프로젝트에 붙은 폴더에는 붙이지 않고 「먼저 떼 주세요」로 거절해요.
- **쓸 수 없는 줄**(끝난 것 · 저장소가 바뀐 것 · 옮긴 것)은 새로 붙이기를 막지 않아요. 옮긴 줄은 표지와 `place`가 같은 것으로 알아봐요. 같은 도구의 것은 새 줄로 바꿔 적어요. 다른 도구의 것은 프로젝트가 같으면 그대로 두고, 다르면 함께 치워요. 치운 줄의 연결은 새 줄을 적은 뒤에 끊어요.
- 붙이지 않는 폴더: 홈 자신과 홈을 품은 폴더, UTF-8이 아니거나 제어 글자(줄바꿈 · 탭까지) · 글 방향 글자가 든 경로, 만든 때를 알 수 없는 파일 시스템.
- **목록을 못 읽으면**(깨짐 · 권한 · 새 판 · `~/.config`가 없는 곳을 가리키는 링크) 어느 폴더도 「붙이지 않음」으로 보지 않아요. 모두 닫힘이에요. 깨진 목록은 사람이 `oort attached --start-over` [권장 이름]를 칠 때만 이름을 바꿔 남기고 빈 목록으로 다시 시작해요. 저절로 하지 않고, 새 판의 목록에는 이 길도 없어요. 남은 연결은 설정의 목록에서 끊어요.

### D33. 폴더에서 연결 고르기

1. 프로세스의 **실제 작업 폴더**(링크를 다 푼 자리)에서 시작해요. `PWD` · `CLAUDE_PROJECT_DIR` · MCP의 `roots` · 인자는 폴더를 정하지 못해요.
2. 위로 올라가며 `.git`이 있는 첫 폴더(뿌리)까지만 봐요. **거기서 멈춰요.** 붙인 저장소 안에 받아 둔 다른 저장소와 서브모듈은 붙인 것이 아니에요. 홈과 그 위의 `.git`은 저장소로 치지 않아요(맥 앱의 폴더 규칙과 같아요).
3. 그 사이에서 **가장 가까운 붙인 폴더가 프로젝트를 정해요.** 뿌리와 아래 폴더를 다른 프로젝트에 붙였으면 안쪽이에요. 그 폴더의 줄을 쓰고, 그 줄을 쓸 수 없어도 바깥 줄로 넘어가지 않아요. 그 도구의 줄이 아예 없을 때만 바깥을 더 봐요(D34).
4. 없으면 딸린 워크트리인지 봐요(아래). 그래도 없으면 「붙이지 않음」이에요.

- **저장소가 아닌 폴더**에 붙인 줄은 바로 그 폴더에서 연 것만 맞아요. 아래로 내려가지 않아요. 받은 것이 쌓이는 넓은 폴더를 붙여도, 새로 생긴 아래 폴더로 번지지 않아요.
- **같은 폴더인지는 글자로 견주지 않아요**(대소문자 · 한글 자모 때문이에요). ① 목록의 `root`를 지금 열면 지금 보는 뿌리이고 ② 그 표지가 적어 둔 표지와 같으면 같은 저장소예요. 그 안에서 `place`를 연 폴더와 그 아래가 붙은 자리예요. 뿌리로 알아보니, 가지를 바꾸다 아래 폴더가 지워졌다 다시 생겨도 붙은 채예요. `apps/web`만 붙였으면 뿌리와 옆 폴더는 「붙이지 않음」이에요.
- **`place`는 뿌리에서 한 칸씩, 링크를 따라가지 않고 열어요.** 워크트리에서도 같아요. 한 칸이라도 링크면 그 줄은 아무것도 고르지 않고, 그 링크가 닿는 저장소 안의 폴더와 그 아래는 도구를 가리지 않고 닫힘이에요. 서로 다른 `place` 둘이 같은 폴더로 열려도 닫힘이에요. 바깥 줄로 넘어가지 않아요. 상태는 `changed`이고, 폴더가 아예 없으면 `missing`이에요.
- **옮기거나 지웠을 때.** ①만 맞으면 바뀐 것(지우고 같은 이름으로 다른 저장소를 받음), ②만 맞으면 옮긴 것이에요. 둘 다 붙어 있었을 자리(`place`와 그 아래)에서 그 줄은 닫힘이에요. 붙인 저장소 안의 붙인 저장소에서 안쪽 `.git`이 사라진 것도 닫힘이고, 바깥 저장소의 줄로 넘어가지 않아요. 저절로 따라가지 않아요. 떼거나 새 자리에서 다시 붙여요(D32의 「쓸 수 없는 줄」).
- **딸린 워크트리.** 뿌리의 `.git`이 파일이면 그 안의 한 줄은 **힌트로만** 써요. ① 가리킨 곳이 목록에 적힌 `.git` 폴더(표지까지 같은) 바로 아래 `worktrees/<이름>`이고, ② **그 폴더 안의** `gitdir`이 거꾸로 지금 뿌리의 `.git`을 가리킬 때만 이어받아요. ①은 맞는데 ②가 어긋나면 닫힘이에요. 워크트리의 `.git` 파일을 다른 폴더에 하드 링크로 놓은 것도 어긋난 것이라 그 폴더가 닫혀요. 상대 경로로 적은 것도 읽어요.
  - **가리키는 저장소를 열어 보지 못하면(없어진 것도) 닫힘이에요.** 어느 저장소의 워크트리인지 알 수 없어서예요. 그래서 붙인 git 저장소가 하나라도 있으면, 본 저장소가 사라진 다른 저장소의 워크트리도 닫혀요. 거기서 `oort login --here`를 하면 풀려요. 붙인 git 저장소가 하나도 없으면 「붙이지 않음」이에요.
  - 이어받는 것은 **본 작업 폴더의 줄**뿐이고, 뿌리에서 본 자리(`place`)가 같은 것을 가까운 쪽부터 찾아요. 워크트리에 따로 붙인 줄은 그 폴더에만 통하고, 이어받은 줄보다 먼저예요. 본 작업 폴더가 없는 저장소(bare)는 워크트리마다 붙여요.
  - `.git`이 링크면 따라가지 않아요. `git`을 띄우지 않고, `commondir` · `core.worktree` 같은 저장소의 설정도 고르는 데 쓰지 않아요.
- **약속하는 것은 이거예요: 같은 폴더에서 부르면, 저장소 안의 어떤 파일도(링크까지) `oort`가 다른 「붙인 연결」을 고르게 하지 못해요.** 파일로 할 수 있는 것은 닫히게 하거나 「붙이지 않음」으로 보이게 하는 데까지이고, 그때 `oort work`가 쓰는 하나의 로그인은 프로젝트 업무에 닿지 못해요(ADR-0236 D9). 저장소에 두는 `oort` 설정 파일은 없고, 연결이나 폴더를 가리키는 깃발도 `mcp`와 `work`에 없어요. 도구가 어떤 프로그램을 어느 폴더에서 어떤 명령으로 띄우는지는 도구가 정하는 일이라 이 약속 밖이에요. **다른 폴더에서 띄우면 그 폴더에 붙은 연결을 써요.** 그래서 재서 통과한 길만 안내해요(「위험과 미확인」의 첫 일).

### D34. 도구 알아보기

- **도구는 명령에 적어 말해요.** 맥 앱이 넣는 항목과 사람이 복사하는 글에 `--tool claude_code`나 `--tool codex`가 들어 있어요([ADR-0190](0190-local-terminal-lane.md) D3-l · D3-p). `oort mcp`와 `oort work`의 규칙이 같아요.

| `--tool` | 그 폴더의 줄 | 결과 |
|---|---|---|
| 적음 | 그 도구의 줄이 있음 | 그 줄. 쓸 수 없는 줄이면 닫힘. **같은 폴더의 다른 도구 줄이 끝났거나 바뀐 것은 상관없어요** |
| 적음 | 다른 도구의 줄만 있음 | 바깥 폴더, 그다음 본 작업 폴더로 가며 **그 도구의** 줄을 찾아요. 처음 만난 줄이 쓸 수 있고 서버 · 워크스페이스 · 멤버 · 프로젝트가 가까운 폴더와 모두 같으면 그 줄, 아니면 닫힘. 어디에도 없으면 다른 도구의 줄로 대신하지 않아요: `oort mcp`는 붙이지 않은 폴더처럼 조용하고(D35), `oort work`와 `--anywhere`는 닫힘 |
| 안 적음 | 하나(쓸 수 없는 줄까지 세요) | 그 줄. 쓸 수 없는 줄이면 닫힘 |
| 안 적음 | 둘 이상 | 닫힘. 더할 글자를 그대로 알려 줘요. 묻는 창은 없어요(에이전트가 부르니까요) |

- **`clientInfo`로 고르지 않아요.** 규격이 동작을 바꾸는 데 쓰지 말라고 하고, 이름이 바뀌거나 비면 붙은 폴더가 닫혀요. 명령에 적으면 첫 요청을 읽기 전에 정할 수 있어요. `clientInfo`는 지금처럼 서버에 표시로만 전해요.
- **`--tool`도 부르는 쪽이 정하는 값이에요.** 고를 수 있는 것은 한 프로젝트의 줄뿐이라(D32 · D33) 어느 값을 대도 **보이는 업무가 같아요.** 다만 도구를 정해 둔 단계(ADR-0236 D5)는 그 도구의 연결만 쥘 수 있어요. 다른 도구가 Claude Code의 설정을 함께 읽으면 `claude_code`로 움직여요.

### D35. 붙인 폴더가 아니면

| 지금 폴더 | `oort mcp` | `oort mcp --anywhere` | `oort work` | 그 밖의 명령 |
|---|---|---|---|---|
| 붙어 있음 | 붙인 연결 | 붙인 연결 | 붙인 연결 | 하나의 로그인 |
| 닫힘 | 손잡기가 오류 | 손잡기가 오류 | 거절 | 하나의 로그인 |
| 붙이지 않음 | 도구 0, 서버로 가는 요청 0 | 하나의 로그인 | 하나의 로그인 | 하나의 로그인 |

- 폴더를 보는 것은 `oort mcp`와 `oort work`뿐이에요(로그인이 필요 없는 `oort work guide`는 빼고요). 그 밖의 명령은 지금처럼 하나의 로그인으로 움직여요.
- **짧은 꼴이 좁은 쪽이에요.** 이 항목은 사용자 전체에 한 번 들어가요. 저장소 하나를 붙인 일이 다른 모든 폴더에 넓은 로그인을 열면 안 돼요. 글을 옮기다 깃발을 빠뜨려도 좁은 쪽이 돼요. 넓은 로그인을 어디서나 쓰려는 사람만 `--anywhere`를 스스로 적어요. 붙인 폴더에서는 그 항목도 붙인 연결을 써요.
- 붙이지 않은 폴더의 `oort mcp`는 **조용해요.** 스스로 손잡기에 답하되 도구 기능을 알리지 않고, 안내 글도 싣지 않아요. 닫힘은 **보여요.** 손잡기에 까닭 한 줄을 오류로 답해요.
- **붙어 있으면 어느 폴더인지 먼저 말해요.** `oort mcp`는 손잡기 답에 안내 한 줄을 더해요(「이 연결은 「<지금 뿌리 폴더의 이름>」에서 열렸어요. 지금 일하는 저장소가 여기가 아니면 업무를 가져가지 마세요」). `oort work`는 그 이름과 프로젝트 번호를 표준에러 첫 줄에, `--json`이면 답의 새 칸에 적어요. 워크트리면 그 워크트리의 이름이에요. 이 글은 이 컴퓨터의 도구에만 가고, 이름 속 줄바꿈과 탭도 바꿔 적어요.
- **서버의 새 규격(2026-07-28) 답은 `oort mcp`가 규격의 꼴로 바꿔 넘겨요.** 서버는 `resultType`에 메서드 이름을 적고 `supportedVersions`를 싣지 않아서, 그대로 넘기면 Codex의 도구가 0이에요. `server/discover` 답의 수명은 0으로 적어요. 같은 명령이 폴더마다 다르게 답하니 도구가 담아 두면 안 돼요.
- `--anywhere` 없는 `oort mcp`와, 붙어 있거나 닫힌 폴더의 `oort mcp --anywhere` · `oort work`는 `OORT_TOKEN` · `OORT_SERVER` · `OORT_WORKSPACE`를 보지 않아요. `--server` · `--workspace`가 줄과 다르면 거절해요. 나머지는 본문 D10의 차례 그대로예요.
- **붙이지 않은 폴더에서는 쓰려는 자격이 어디서 왔든(`OORT_TOKEN`까지) 프로젝트로 좁힌 것이면** `oort work`와 `--anywhere`가 쓰지 않고 「저장소 폴더에서 `oort login --here`로 붙여 주세요」로 거절해요. 자동 실행(CI)도 그 폴더를 붙여서 써요. 시작할 때마다 L1으로 한 번 확인하고 적어 두지 않아요. `whoami` · `logout`은 그대로 돼요. `oort token`은 붙인 연결의 값을 내지 않아요.

### D36. 떼기 · 다시 붙이기 · 끊김

**떼기**는 ① 그 연결의 자격으로 서버에서 끊고(L2) ② 자격을 지우고 ③ 줄을 지워요. 다른 줄과 하던 업무(ADR-0236 D8)는 그대로예요.

- **오프라인이거나 서버가 끊지 못했으면(403 · 모양이 다른 401 포함)** ②와 ③은 그래도 해요. 종료 7로 끝나며 연결 번호를 알려 줘요. 맥 앱은 그 번호를 적어 두었다가 같은 사람이 로그인해 있을 때 끊어요(ADR-0190 D3-n). 앱이 없으면 설정의 연결 목록에서 끊어요. 이 컴퓨터의 자격은 지워졌으니 여기서는 더 쓰이지 않아요.
- 이미 끝난 것(`ended` 줄, L2의 **개발자 문의 401**)을 떼면 종료 0이고 번호를 남기지 않아요. 새로 고침이 거절된(`invalid_grant`) 로그인 세션도, L2가 먼저 문의 401을 줬으면 끝난 것이라 종료 0이에요. 손에 든 값의 기간이 지나 L2를 부르지 못한 세션만 끝났는지 몰라서 위와 같이 종료 7이에요. 자격을 지우지 못하면 줄도 남겨요.
- 키체인에 둔 자격이 보이지 않고 `HOME`이 계정의 홈이 아니면, 떼기는 아무것도 바꾸지 않고 멈춰요(`keychain_elsewhere`, 종료 1). 줄이 그 자격을 찾아갈 단 하나의 길이라서예요.
- 안쪽 폴더를 떼면 그 자리는 바깥 폴더의 줄을 따라가요. 그때 떼기가 「이제 이 폴더는 바깥 폴더의 연결을 써요」를 말해요. `oort logout`만 치면 지금처럼 하나의 로그인만 끝나요.

**다시 붙이기**는 새 자격을 저장하고 줄을 바꾼 **뒤에** 옛 연결을 끊고 옛 자격을 지워요. 저장이나 줄 바꾸기가 실패하면 옛것이 그대로 통해요. **같은 연결 번호로 다시 붙이면 끊지도 지우지도 않아요**(「다시」를 두 번 눌러도 결과가 같아요). #4752 M3도 이 차례를 함께 써요: 하나의 로그인을 같은 열쇠로 다시 할 때도 새것을 넣은 뒤 옛 계보를 끊어요. 저장된 로그인을 보고 지우는 명령은 #4752의 몫이에요.
- **중간에 멈춘 것도 치워요.** 자격을 저장하기 전에 목록에 「바꾸는 중」을 적고, 다 끝나면 지워요. 기록은 새 줄과 끊을 옛 줄들이에요(`{new: {form, row}?, old: [row]}`). 새 줄을 적는 그 쓰기에서 `new`가 빠져요. 남은 기록은 목록을 고치는 다음 명령이 먼저 치워요. 줄이 아직 새것이 아니면 새 자격을 지우고(브라우저로 만든 것은 서버에서도 끊어요. 카드는 「다시」에 쓰니 안 끊어요), 줄이 새것이면 옛 연결을 끊고 옛 자격을 지워요. 두 번호가 같으면 지울 것이 없어요. 못 치웠으면 기록을 남기고, 고르기는 막지 않아요. 지금 어느 줄도 쓰지 않는 번호만 `attached --json`의 `changing`에 보이고, `logout --connection`으로도 치워요.
  - 브라우저로 만든 것이 자격을 저장하기 전에 죽었으면 여기서 끊을 값이 없어서 번호만 남아요. `logout --connection`이 종료 7로 치워요.
  - 자격 파일을 쓰다 죽어 남은 임시 파일은 다음 붙이기나 떼기가 잠금 안에서 지워요.
- **앞 연결이 쥔 업무는 저절로 넘어오지 않아요**(ADR-0236 D8). `oort`는 「하던 업무가 있으면 새 세션에서 `oort work take <번호> --takeover`로 이어받아 주세요」를 말하고, 어느 업무인지는 맥 앱이 쥔 연결의 번호(D37)로 보여 줘요.

**서버가 먼저 끊었으면** 다음 부름에서:

| 서버의 답 | 이 컴퓨터가 하는 일 |
|---|---|
| 카드의 401(주인이 끊음 · 기간 끝 · 공간에서 나감 · 정지 · 스위치를 좁힘) | L1으로 한 번 더 물어요. L1도 **개발자 문의 401**(모양과 문장까지)이면 자격을 지우고 줄은 `ended`로 남겨요. L1이 200 · 403 · 5xx · 다른 모양이면 그대로 둬요 |
| 로그인 세션의 401 | 늘 있는 일이라 새로 고쳐요. 새로 고침이 `invalid_grant`면 이번 부름만 닫힘이고 **자격도 줄도 그대로 둬요.** 프로젝트를 나가 있는 동안에도 같은 답이 오고, 다시 들어오면 통하니까요. 까닭은 「연결이 끝났거나 지금 이 프로젝트에 없어요」로 말해요. 자격은 떼거나 다시 붙일 때 지워요 |
| 403(범위 상한 · 스위치가 받지 않는 역할) | 다시 열릴 수 있어서 그대로 둬요 |
| 404 · 빈 목록 | 프로젝트를 나갔거나 이 프로젝트에서 내 연결이 막힌 거예요. 다시 통할 수 있어서 그대로 두고, 서버의 답을 전해요 |
| 5xx · 연결 안 됨 | 그대로 둬요 |

- 지우기 직전에 잠금 안에서 다시 읽고, 저장된 값이 **거절된 바로 그 값일 때만** 지워요. 그 사이 다시 붙인 새 자격을 지우지 않게요.
- **`ended` 줄을 고른 부름은 닫힘이에요.** 떼거나 다시 붙일 때까지 하나의 로그인으로도, 바깥 폴더의 줄로도 넘어가지 않아요. 같은 폴더의 다른 도구 줄은 그대로 통해요.
- **돌고 있는 `oort mcp`**는 요청마다 **시작할 때의 실제 경로를 다시 열어** 처음과 똑같이 골라요. 가지를 바꾸다 그 폴더가 지워졌다 다시 생겨도 이어지게, 작업 폴더를 다시 묻지 않아요. 결과가 시작할 때와 다르면(줄이 없어지거나 바뀜 · 안쪽 폴더가 새로 붙음 · 붙이지 않은 채 시작한 폴더가 붙음. `--anywhere`까지) 들고 있던 값을 버리고 갈아타지 않아요. **프로세스는 끝내지 않고** 표준입력이 닫힐 때까지 모든 요청에 「새로 열어 주세요」 오류로만 답해요. 끝나 버리면 도구가 스스로 다시 띄워 같은 대화가 새 프로젝트로 이어질 수 있어서예요. 붙이기와 떼기도 「열어 둔 도구를 새로 열어 주세요」를 말해요. 같은 연결을 다시 붙인 것은 바뀐 것이 아니에요. 폴더나 목록을 잠깐 못 보면 그 요청만 거절하고 다음 요청에서 다시 봐요.

### D37. 명령과 서버의 칸 하나 [권장 이름]

| 명령 | 하는 일 |
|---|---|
| `oort login --here [--with-token] [--storage …]` | 지금 폴더에 붙여요. **붙이거나, 아무것도 바꾸지 않거나** 둘 가운데 하나이고 `current.json`은 건드리지 않아요 |
| `oort logout --here` · `--connection <연결 번호>` | 줄 하나를 떼요 |
| `oort attached [--json]` · `--start-over` | 이 컴퓨터의 목록(`oort.cli.attached.v1`). 서버에 묻지 않고 자격도 읽지 않아요. 칸은 폴더 · 도구 · 서버 · 워크스페이스 · 멤버 · 프로젝트 · 연결 번호 · 붙인 때 · 상태(`on` · `ended` · 그 자리의 저장소가 바뀐 `changed` · 폴더가 없는 `missing`)와, 치우지 못한 「바꾸는 중」 번호(`changing`)예요 |
| `oort work --tool <도구> …` · `oort mcp [--tool <도구>] [--anywhere]` | D34 · D35 |

- `login --here`의 차례: ① 폴더를 봐요(붙일 수 있는지) ② 그다음 토큰을 읽거나 브라우저를 열어요 ③ L1으로 번호 · 멤버 · 프로젝트 · 도구를 받아요 ④ 프로젝트로 좁힌 연결이 아니거나, 폴더가 다른 프로젝트에 붙어 있거나, 번호가 다른 폴더의 것이면 거절해요 ⑤ 잠금 안에서 ①과 ④를 다시 보고, 자격을 저장한 다음 줄을 적어요. **③ 뒤에 거절되거나 저장하지 못하면 브라우저로 방금 만든 계보는 서버에서 끊어요.** 카드는 끊지 않아요. 값이 한 번만 보이는 것이라 사람이 다시 쓸 수 있어야 해요.
- `--here --with-token`은 파이프로만 받아요. 표준입력이 터미널이면 읽지 않고 거절해요. 토큰을 받는 깃발은 여전히 없어요.
- `--here` 없이 로그인한 연결이 프로젝트로 좁힌 것이면 저장하지 않고 `--here`를 알려 줘요. 계보와 카드는 바로 위와 같이 다뤄요. 그래서 브라우저 로그인은 `--here`가 없어도 저장하기 전에 L1을 묻고, 답이 없을 때도 저장하지 않고 끊어요.
- 저장소의 뿌리가 아닌 폴더에 붙이면 「뿌리에서 연 도구는 이 연결을 쓰지 않아요」를 함께 알려 줘요. 어느 도구로 붙었는지도 늘 말해요. 브라우저 승인에서 도구를 고르지 않으면 `cli`라서 `--tool claude_code`와 맞지 않아요.
- **서버로 가는 것에 폴더 이름 · 경로 · 저장소 이름이 없어요.** 연결의 이름은 「Claude Code · 맥」처럼 정해진 말이에요. `oort mcp`가 넘기는 `_meta`는 서버의 문이 읽는 셋(규격의 판 · `clientInfo` · `clientCapabilities`)뿐이고 나머지는 버려요. 요청 하나가 아닌 줄(묶음)은 넘기지 않고 스스로 거절해요. 에이전트가 업무 글에 스스로 적은 것은 이 약속 밖이고, 안내문이 경로를 적지 말라고 말해요.
- **쥔 연결의 번호(새 API 칸 `holderConnectionId`).** 「내 업무」 목록의 `now`와 `…/steps`의 단계 줄에, 그 단계를 쥔 연결의 번호를 실어요. **앱의 사람 세션에서 그 연결의 주인이 볼 때만**이에요. 다른 멤버 · 이끄는 사람 · 관리자 · 연결 · 에이전트의 답에는 칸이 없어요(ADR-0236 D8 「○○ 님의 도구」까지와 같은 선). 같은 도구의 줄이 여럿일 때 어느 줄이 무엇을 하는지 가리려면 있어야 해요. DB에는 이미 있는 값이에요.

### 위협과 막는 장치

| # | 위협 (깨지면 안 되는 것) | 막는 장치 | 남는 것 |
|---|---|---|---|
| T33 | 받기만 한 저장소에서 내 다른 프로젝트의 붙인 연결이 쓰일 위험 | 저장소 경계에서 멈춤, 워크트리는 양쪽이 서로를 가리킬 때만, 저장소의 파일 · 링크 · 환경 변수를 고르는 데 안 씀(D32 · D33) | 도구가 무엇을 어느 폴더에서 띄우는지는 도구의 몫이고, 다른 폴더에서 띄우면 그 폴더의 연결을 써요. Codex는 믿은 저장소의 설정이 `cwd`만 바꿔도 그렇게 돼요(잰 것은 「위험과 미확인」의 표). 도구가 저장소의 설정을 받아들이면 그 설정은 어차피 다른 명령도 띄울 수 있어요. 같은 사용자로 도는 프로그램은 본문 T3처럼 막지 않아요 |
| T34 | 한 저장소의 도구가 다른 프로젝트의 업무를 읽거나 가져갈 위험 | 폴더마다 자기 자격, 가장 가까운 폴더, 갈아타지 않음(D31 · D33 · D36). 서버도 좁힌 프로젝트 밖은 404 | — |
| T35 | 저장소 하나를 붙인 일이 다른 폴더에 넓은 로그인을 열 위험 | 짧은 `oort mcp`는 하나의 로그인을 쓰지 않음(D35) | `--anywhere`는 사람이 스스로 고른 넓이예요. 도구의 설정을 고칠 수 있는 것은 이 깃발도 적을 수 있어요 |
| T36 | 같은 이름의 다른 저장소가 옛 연결을 이어받을 위험 | 뿌리의 표지(D32 · D33) | — |
| T37 | 도구 이름을 꾸며 다른 연결을 얻을 위험 | 고르는 범위가 한 프로젝트의 줄뿐(D32 ~ D34) | 같은 프로젝트 안에서 도구 이름이 다르게 남고, 그 도구로 정해 둔 단계를 쥘 수 있어요 |
| T38 | 떼거나 끊긴 뒤에도 쓰이거나, 다른 로그인으로 조용히 넘어갈 위험 | `ended` · 닫힘 · 요청마다 다시 고르기 · 「바꾸는 중」 기록(D36) | 부를 때마다 새로 뜨는 `oort work`와 사람이 다시 이은 `oort mcp`는 새 프로젝트로 가요. 그래서 붙은 폴더를 먼저 말해요(D35). 서버를 못 끊은 연결은 값 없이 기간까지 남을 수 있어요. 목록에서 보여요 |
| T39 | 이 컴퓨터의 폴더 이름이 팀에 보일 위험 | 목록은 이 컴퓨터에만, 연결 이름은 정해진 말, `_meta`는 셋만(D37) | 에이전트가 업무 글에 적은 경로 |

### 보안 불변식

| # | 불변식 |
|---|---|
| I-17 | 붙인 연결은 자기 폴더와, D33이 이어 주는 워크트리에서 연 `oort mcp` · `oort work`만 써요 |
| I-18 | 붙이기 · 다시 붙이기 · 떼기는 `current.json`과 하나의 로그인을 바꾸지 않아요 |
| I-19 | 고르는 데 쓰는 것은 실제 작업 폴더 · `.git`이 있는 자리 · 이 컴퓨터의 목록 · 붙인 저장소 자신의 `.git` 폴더 · 부른 명령의 `--tool`뿐이에요. 저장소의 링크는 따라가지 않아요 |
| I-20 | 한 폴더에서 쓸 수 있는 줄은 한 프로젝트예요. `--tool`의 값으로 보이는 업무가 넓어지지 않아요 |
| I-21 | 확인하지 못한 것은 닫힘이에요. 「붙이지 않음」이나 하나의 로그인으로 바꿔 읽지 않아요 |
| I-22 | `--anywhere` 없는 `oort mcp`는 하나의 로그인과 `OORT_TOKEN`을 쓰지 않아요 |
| I-23 | 고른 결과가 바뀌면 돌던 `oort mcp`는 오류로만 답해요. 새 연결로 갈아타지 않아요 |
| I-24 | `oort`는 폴더의 이름과 경로를 서버로 보내지 않고, 목록 · 출력 · 오류에는 자격의 값이 없어요 |

### 수용 기준 (되돌리면 시험이 빨개져야 해요)

모의 서버가 받은 자격과 요청 수를 세요. 시험은 **배포 빌드에 없는 컴파일 스위치로만** 목록 · 잠금 · 키체인의 자리를 임시 자리로 옮겨요. 쓰는 사람의 목록과 키체인에는 닿지 않아요.

| ID | 결정 | 단정 | 되돌리면 빨개지는 것 |
|---|---|---|---|
| R36 | D31 · D33 | 폴더 넷을 네 프로젝트에 붙이면 폴더마다 `oort mcp`와 `oort work`가 보낸 자격이 자기 것이고, 손잡기 답의 안내와 `oort work`의 첫 줄이 말하는 폴더도 자기 것 | 열쇠에서 연결 번호를 빼거나 안내 한 줄을 빼면 |
| R37 | D31 · I-18 | 붙이기 · 다시 붙이기 · 떼기 앞뒤로 `current.json`과 하나의 로그인 항목의 바이트가 같고, 앞 판의 읽는 코드(표본)가 그대로 읽음. 새 판의 목록은 덮지 않고 닫힘 | 붙이기가 지금 쓰는 로그인을 바꾸게 하면 |
| R38 | D31 · D32 · I-21 | 자격의 여덟 칸을 하나씩 어긋나게 하면 보낸 요청 0(키체인 · 파일 둘 다). 깨진 · 권한이 넓은 · 링크인 목록에서 하나의 로그인으로 간 요청 0이고, `--start-over` 없이는 목록이 그대로. 한도를 넘길 붙이기는 거절이고 다른 폴더의 줄은 그대로 통함. 키체인 쓰기가 실패하면 파일 0 | 대조 한 칸을 빼거나, 못 읽은 목록을 빈 목록으로 읽거나, 크기를 쓴 뒤에 보면 |
| R39 | D33 | 표 시험: 뿌리 · 아래 폴더 · 안팎을 다른 프로젝트에 · 안쪽만(뿌리와 옆 폴더는 붙이지 않음) · 저장소가 아닌 폴더의 아래(붙이지 않음) · 안에 받아 둔 다른 저장소와 서브모듈(붙이지 않음) · 홈의 `.git` · 링크로 들어온 폴더 · 대소문자만 다른 경로 · 홈(거절) · 줄바꿈이 든 경로(거절) | 저장소 경계에서 멈추는 줄을 빼거나 차례를 뒤집으면 |
| R40 | D33 | 딸린 워크트리가 본 줄을 이어받음(절대 · 상대 경로, `apps/web`끼리). 지어낸 `.git` 파일 · 링크인 `.git` · 지어낸 `commondir` · 본 저장소가 거꾸로 가리키지 않는 자리에서 붙인 연결로 간 요청 0. PATH의 가짜 `git`이 불린 수 0 | 본 저장소 쪽을 확인하는 줄을 빼면 |
| R41 | D32 · D33 · I-19 | 같은 폴더에서 저장소의 파일(`.mcp.json` · `AGENTS.md` · `.codex/config.toml` · git 설정)과 환경 변수(`PWD` · `HOME` · `XDG_CONFIG_HOME` · `GIT_*` · `OORT_*` · `CLAUDE_PROJECT_DIR`)를 바꿔도 다른 붙인 연결로 간 요청 0. **`place`의 끝 칸이나 중간 칸을 뿌리나 옆 폴더로 이은 가지**(본 작업 폴더와 워크트리 둘 다)에서, 링크가 닿는 폴더에서 부른 `mcp`와 `work`가 붙인 연결로 보낸 요청 0 | 목록의 자리를 환경 변수에서 읽거나, 저장소의 파일을 고르는 데 쓰거나, 링크를 따라가 열면 |
| R42 | D32 · D33 | 붙인 저장소를 지우고 같은 이름으로 다른 저장소를 받으면 닫힘. 옮긴 폴더도 닫힘. 둘 다 새로 붙이면 그 도구의 줄은 하나이고 옛 번호에 끊기 1, 같은 프로젝트의 다른 도구 줄은 남음. 가지를 바꿔 아래 폴더가 다시 생긴 것은 붙은 채 | 표지의 대조를 빼거나, 아래 폴더 자신의 번호로 견주거나, 옛 줄을 남기면 |
| R43 | D31 · D32 · D34 · I-20 | D34 표의 네 경우 × `mcp` · `work`. 가까운 폴더에 다른 도구의 줄만 있을 때(뿌리와 아래 폴더 · 워크트리): 바깥이나 본 작업 폴더에 같은 프로젝트의 그 도구 줄이 있으면 그 줄, 다른 프로젝트의 것이면 요청 0, 없으면 `mcp`는 오류 없이 요청 0이고 `work`는 거절. `clientInfo`를 무엇으로 보내도, 비워도 고른 줄이 같음. 다른 프로젝트에 붙은 폴더에 붙이기와 다른 폴더의 번호로 붙이기는 거절이고 목록이 그대로 | 다른 도구의 줄로 대신하거나, 프로젝트를 안 견주거나, `clientInfo`로 고르거나, 한 프로젝트 검사를 빼면 |
| R44 | D35 · I-22 | 붙이지 않은 폴더의 `oort mcp`는 하나의 로그인과 `OORT_TOKEN`이 있어도 요청 0, 알린 도구 기능 0. `--anywhere`면 하나의 로그인. 닫힌 폴더는 `--anywhere`여도 요청 0이고 손잡기가 오류. 프로젝트로 좁힌 자격은 하나의 로그인이든 `OORT_TOKEN`이든 `work`와 `--anywhere`가 업무로 보낸 요청 0. `work guide`는 닫힌 폴더에서도 됨. 조용함과 오류는 두 규격 모두 | 줄이 없을 때 하나의 로그인으로 넘어가게 하거나, L1 확인을 저장된 자격에만 걸면 |
| R45 | D37 | 붙일 수 없는 폴더면 표준입력을 읽지 않고 요청 0. 좁히지 않은 카드는 저장 0. 터미널 표준입력은 거절. `--here` 없이 좁힌 카드는 저장 0 · 끊기 0. 좁힌 브라우저 로그인을 `--here` 없이 했거나, `--here`로 했는데 ④나 ⑤에서 거절되면 저장 0 · 끊기 1 | 차례를 바꾸거나 거절을 저장으로 바꾸거나 거절 뒤 끊기를 빼면 |
| R46 | D36 | 떼면 끊기 1 · 자격 0 · 줄 0 · 다른 줄 그대로. 서버에 못 닿거나, 403이거나, 다른 모양의 401이면 자격 0 · 줄 0 · 종료 7 · 번호 알림. 다시 붙이기는 저장이 실패하면 옛 연결이 그대로 통하고, 같은 번호면 끊기 0이고 자격이 남음. **다섯 자리(표 아래)에서 프로세스를 죽이면** 다음 붙이기나 떼기 뒤 자격의 수 = 줄의 수이고, 줄이 바뀐 뒤였으면 옛 번호에 끊기 1 | 못 끊었을 때 자격을 남기거나, 옛것을 먼저 끊거나, 「바꾸는 중」을 안 적으면 |
| R47 | D36 | 카드의 401 뒤 L1도 문의 401이면 자격 0 · 줄 `ended`이고 그 폴더의 `work`가 하나의 로그인으로 보낸 요청 0. L1이 200 · 403 · 5xx · 다른 모양이면 자격 그대로. 세션은 `invalid_grant` 뒤에도 자격과 줄이 그대로이고, 다시 새로 고침이 되면 통함. Claude Code의 줄이 끝난 폴더에서 Codex의 요청은 그대로 나감. 그 사이 다시 붙인 자격은 남음. 문의 401 문장이 서버 코드와 같은지 대조 | 첫 401이나 `invalid_grant`에 지우거나, 줄까지 지우거나, 한 줄이 끝나면 폴더를 닫으면 |
| R48 | D36 · I-23 | 돌던 `oort mcp`는 떼기 · 다시 붙이기 뒤 옛 값으로도 새 값으로도 보낸 요청 0이고, **프로세스가 살아서 오류로 답함.** 바깥 줄로 시작한 뒤 안쪽 폴더를 붙인 것, 붙이지 않은 채 `--anywhere`로 시작한 뒤 그 폴더를 붙인 것도 보낸 요청 0. 가지를 바꿔 아래 폴더가 다시 생긴 뒤의 요청은 그대로 나감 | 요청마다 다시 고르는 줄을 빼거나, 자기 줄만 보거나, 프로세스를 끝내거나, 작업 폴더를 다시 물으면 |
| R49 | D37 · I-24 | 서버가 받은 경로 · 머리글 · 본문 전부에 폴더 이름과 경로 0. `_meta`에 경로와 원격 주소를 실은 `tools/call`(옛 규격과 새 규격의 꼴 모두)과 묶음을 보내도 0. 목록 · `attached --json` · 표준에러에 자격 값 0, 폴더 이름의 제어 글자(줄바꿈까지) 0 | 연결 이름에 폴더를 넣거나, `_meta`를 거르는 줄을 빼거나, 묶음을 그대로 넘기면 |
| R50 | D37 | `holderConnectionId`가 앱에서 보는 주인에게는 쥔 연결의 번호(로그인 세션이면 계보의 번호). 다른 멤버 · 이끄는 사람 · 관리자 · 연결 · 에이전트의 답, 아무도 안 쥔 줄과 사람 단계에는 칸 0 | 주인을 견주는 줄을 빼면 |

R46의 다섯 자리는 「바꾸는 중」을 적은 뒤 · 자격 파일을 다 쓰고 이름을 바꾸기 전 · 자격을 저장한 뒤 · 줄을 바꾼 뒤 · 옛 연결을 끊은 뒤예요. 다음 붙이기나 떼기 뒤에는 쓰다 만 자격 파일도 0이에요. `HOME`이 달라 키체인의 자격이 안 보일 때 떼면 자격 · 줄이 그대로이고 서버로 간 요청이 0이에요. 쓰다 만 파일을 남기거나 다른 `HOME`을 안 보게 하면 빨개져요.

### 하지 않는 것

- 저장소의 파일(`AGENTS.md` · `.mcp.json` · `.codex/`)을 고치거나 읽어서 고르기(D30 그대로), 저장소에 두는 `oort` 설정 파일, MCP `roots`로 고르기.
- 옮긴 폴더 저절로 따라가기, 자격을 다른 컴퓨터와 나누기, 하나의 로그인을 여럿 두고 바꾸기(#4752).
- 붙인 폴더에서 세션 이어 열기(ADR-0236 WV-12), DB · 범위 바꾸기, D37의 칸 하나 말고 다른 서버 API.

### 되돌리기

앞 판의 `oort`로 돌아가면 붙인 연결은 쓰이지 않은 채 남고, 하나의 로그인은 그대로 통해요. 돌아가기 전에 `oort attached`로 보고 떼요. 남은 연결은 설정의 목록에서 끊거나 기간이 다 되면 끝나요.

### 위험과 미확인 (`runtime-unverified`)

- **만드는 칸의 첫 일은 쟀어요**(2026-12-26 ~ 27, 임시 설정과 모의 모델). 두 도구가 `oort mcp`를 띄우는 자리예요. 연 폴더에서 띄우는 것으로 잰 길만 안내하고, 도구의 판이 바뀌면 다시 재요. 공식 문서는 작업 폴더를 약속하지 않아요([MCP 안내](https://code.claude.com/docs/en/mcp)).

  | 연 길 | Claude Code 2.1.354 (`-p`) | Codex 0.177.3 |
  |---|---|---|
  | 뿌리 · 아래 폴더 · 다른 저장소 · 링크 · 딸린 워크트리 | 연 폴더 | 연 폴더 |
  | 도구가 만든 워크트리 | `<저장소>/.claude/worktrees/<이름>` | `$CODEX_HOME/worktrees/<번호>/<저장소>` |
  | 폴더 둘을 함께 | 첫 폴더 | 첫 폴더 |
  | 이어 열기 | 명령을 친 폴더 | `exec resume <번호>`는 **그 세션의 처음 폴더** |
  | 환경 변수 | 부른 쪽의 것 전부 | 정해 둔 이름만 |
  | 뒤에서 도는 서버 | 없음 | 기본 화면은 서버 하나를 함께 써요. 폴더는 맞는데 환경은 **첫 세션의 것**이고, 화면을 닫아도 MCP 프로세스가 남아요 |
  | 도구 0 · 손잡기 오류 | 연결됨, 도구 0 · `failed` | 조용 · 화면은 경고 하나, `exec`는 말이 없어요 |
  | 손잡기 답의 안내 한 줄 | 모델까지 닿아요 | 모델까지 닿아요 |
  | 저장소의 설정 | `.mcp.json`의 같은 이름이 `-p`에서 승인 없이 내 것을 대신해요(`cwd`는 무시). `.claude/settings.json`의 `env`도 닿아요 | 믿은 저장소의 `.codex/config.toml`이 `cwd`만 바꿔도 **그 폴더의 연결**을 써요. 안 믿은 저장소의 것은 무시해요 |
  | 대화 중에 다시 붙이기 | 다음 부름에 「도구를 새로 열어 주세요」가 모델까지 닿고 서버로 간 것은 0. 새로 열면 새 연결 | 같아요 |

- 아직 못 잰 자리: Claude Code의 대화형, 두 데스크탑 앱, 편집기가 띄우는 것.
- 도구가 알려 주는 폴더(`CLAUDE_PROJECT_DIR` · MCP `roots`)는 쓰지 않아요. 잰 길에서 Claude Code의 두 값(`roots`는 첫 것)은 늘 띄운 폴더와 같아서 더 알려 주는 것이 없었고, 띄운 폴더가 달라질 수 있는 Codex는 둘 다 주지 않아요.
- 뿌리의 표지(번호와 만든 때)가 다시 켜기 · 백업 되살리기 · 새 컴퓨터로 옮기기 뒤에도 같은지. 디스크 번호는 켤 때마다 바뀔 수 있어서 저장하지 않아요. 달라지면 닫힘이고 다시 붙여요. 홈을 통째로 옮긴 새 컴퓨터에서 떼거나 다시 붙이면, 앞 컴퓨터가 쓰던 같은 연결도 끝나요.
- 계정 정보에서 홈을 읽는 데 새로 든 의존은 0이에요(표준 라이브러리).
- 키체인: 붙일 때와 읽을 때 창이 뜨는지, 앱을 업데이트한 뒤에도 읽히는지(ADR-0190 D3-o의 서명과 함께).

## 증보 2026-12-30 (#8097) — 전용 코메토 관리

- Status of the amendment: **Accepted** (2026-12-30)
- D4·D17의 닫힌 표에 전용 코메토를 들이거나 관리하는 길을 더하지 않아요. 관리자의 개발자 연결도 같아요.
- 이름과 역할 고치기, 쉬기와 깨우기, 정지와 복귀, 내보내기는 [ADR-0249](0249-dedicated-cometto.md) D2·7절의 관리자 앱 세션을 확인해요.
- 이 문서 R3의 목록 대조와 함께 ADR-0249 R11에서 개발자 연결로는 변경이 한 건도 일어나지 않는지 봐요.
