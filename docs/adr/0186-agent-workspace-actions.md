# ADR-0186: 에이전트 워크스페이스 행동 — 제안·승인·실행(propose / approve / execute)과 선언형 카드 카탈로그

- Status: **Accepted** (2026-09-22 성재 결재 — §7 확정점 4건 전부 권고안대로 승인 「승인할게 진행해줘」. 기안 같은 날 Fable. 결재 기록 §9. AX-3a #2508·AX-3b #2509·AX-4 #2510 착수 가능)
- [ADR-0251](0251-consent-before-sending-to-ai-companies.md) (Accepted, #8177) · 에이전트의 제안을 승인해도 글쓴이의 전송 허락은 따로 받아요.
- 증보 포인터 · [ADR-0113 증보 6](0113-connector-credential-plugin-boundary.md#my-plugins) (**Proposed**, #8093) — D2~5·v6에서 앱 쓰기의 허락 카드와 원문은 연결 주인에게만, 말로 바꾼 결과는 물은 자리에 보여요.
- Date: 2026-09-22
- Deciders: 성재
- 역방향: 2026-10-16 [ADR-0113](0113-connector-credential-plugin-boundary.md) 증보 2 E4가 `action_type='connector_tool'`(실행 없는 결정 전달 — Hermes 쓰기 2단계, ADR-0203 증보 K6, Proposed)을 더한다. D2의 같은 tx 실행은 workspace_action에 그대로다. 본문 결정은 바꾸지 않았다.
- 역방향: 2026-10-25 `host.session.open`·`host.install` 행동 어휘의 방향은 [ADR-0210](0210-host-ops-team-box-shell-curated-install.md)(#4347) D3·D5가 정한다. `host.session.open`은 D2의 결정 방식을 확장한다: 승인 결정 입력에 서명 필드가 있고 행동별 승인 대기 TTL(10분)이 레지스트리의 새 속성이다. 레지스트리 등록과 증보는 그 문서의 HO-15가 한다. 이 ADR의 기존 본문 결정은 바꾸지 않고 확장만 한다.
- 증보(Accepted, 2026-10-27 owner 결재): 2026-10-27 **v5 「먼저 제안과 메시지 고정」**(#4659) — 사람이 부르지 않은 에이전트의 제안(`oort_action_initiate`)과 `message.pin`·`message.unpin`을 정한다. §2의 run-less 승인 기각은 유지하되 그 이유 (c)의 전제를 푼다. owner가 2026-10-27 질문 일곱 개를 모두 권장안으로 결재했다(「권장대로 진행하면서」). 파일 끝 「증보 2026-10-27」 절.
- 증보 **Accepted(2026-10-29)**(owner 결재 두 번): 2026-10-29 **v6 「요청 고리」**(#4755) — 한 요청 한 묶음(서버가 카드를 종결 패치하고 옛 별도 줄을 더 쓰지 않음, 행동 승인과 도구 승인 모두)·요청 스레드 자리(#4646 흡수)·영어 원문 줄을 상태 코드로·「채널에도 한 줄」 규칙과 판단 칸(기본 꺼짐)을 정하고, 옛 줄이 하던 요청자 푸시를 맡는 푸시 생산자 하나를 ADR-0204 증보 6과 함께 더한다. D2의 결과 메시지와 부록 B를 읽는 법이 바뀐다. U-c의 C3(별도 승인함) 기각은 유지한다(인박스 「승인」 칸은 C3가 아니다). owner 2026-10-29 「나쁘지 않아 보이네. 전부 권장으로 일단 진행해봐.」(후보 페이지 결정 1~4와 결정 밖 세부의 문서 권장안 전부), 같은 날 「도구 승인도 바꿔. 그리고 다음 단계로 미루지말고 바로바로 ㄱㄱ」(도구 승인 1단계 포함 · 옛 줄 제거와 푸시 생산자를 지금). 파일 끝 「증보 2026-10-29」 절.
- 증보 포인터: 2026-11-09 [ADR-0222](0222-work-ledger-and-orchestrator-view.md) D4(#5592)가 D2·D5를 증보한다. 질문은 승인 카드와 같은 틀(받는 사람 한정, 선택지와 직접 쓰기, 기한, 결과 답함·거부·만료)이고 기존 `approval` 행을 넓혀 쓴다. 「작업」 화면에서도 같은 부품·같은 결정 행으로 결정하고, 대신 승인은 계속 없다. 본문은 바꾸지 않았다.
- 증보 포인터: 2026-11-12 [ADR-0222](0222-work-ledger-and-orchestrator-view.md) 증보(#5687) E3이 D3·V7의 「관리자 위임으로 무승인 허용」을 좁게 연다. 이름은 「행동 권한」(허용 · 물어보기 · 차단)이고 대상은 닫힌 목록 넷이다: 비공개 `channel.create`, `agent.profile.update`의 소개·상태 문구·프리셋 아바타, `workspace.settings.update`의 `role_labels`, 에이전트가 방금 만든 새 채널에 넣기. D2의 「실행은 결정자 권한 · 에이전트는 어떤 시점에도 admin이 아니다」는 그대로다. 「허용」은 그 행동의 승인 역할을 가진 사람이 직접 부른 run 안에서 카드를 건너뛸 뿐이고(그 run 안에서 에이전트가 고른 닫힌 목록의 행동은 그 사람이 뜻하지 않았어도 실행될 수 있다), 그 밖에는 D2의 제안 → 승인 → 실행(「물어보기」)이다. 바뀌는 줄은 넷이다: V3-6의 「시간당 상한 없음」(「허용」 실행에는 상한을 둔다) · V5 「대상 connection은 제안자 자신 하나」와 V11의 그 시험(새 채널에 다른 에이전트를 넣는 한 가지에 한해, 그 에이전트 connection에 새 채널 하나. owner가 확인하기 전에는 구현하지 않고 그때까지 V5·V11 그대로다) · V7의 「`hosted.channels.grant`는 위임 대상이 될 수 없다」(같은 한 가지) · U-i의 「무승인 위임」을 열지 않음. V7·V3-6·V4-M 7번이 못박은 그 밖의 위임 불가(접근 범위, 이름·역할 라벨·이미지 아바타)와 `welcome_prompt`는 그 절의 「사람 몫」이다. V8-2(멤버십이 곧 승인 채널은 아니다), V5의 「쓰기 경로는 셋」, v5의 목록·끄개·한도는 그대로다. 먼저 제안으로 올린 카드는 다른 에이전트의 승인 채널을 올리지 못한다(U-b-2와 그 시험 그대로). V1-e·U-d의 상한은 묶음 카드에서도 행동 수로 센다. owner 확인을 기다리는 줄은 그 절의 「결재 기록」에 있다. 본문은 바꾸지 않았다.
- 증보 포인터: 2026-11-14 [ADR-0225](0225-channel-name-rule-all-scripts.md)(#5820)가 V2 `channel.create`의 이름 문장을 바꾼다. 이름 규칙은 그대로 REST와 같은 함수(`normalize_channel_name`)이고, 그 함수가 「소문자·숫자·`-`·`_`」에서 「모든 언어의 글자·숫자와 `-`·`_`, 빈칸은 `-`로, 1~80자(글자 수)」로 넓어진다. 이름 인자의 바이트 상한은 80 → 320, 채널 참조는 81 → 321이다. 에이전트가 제안한 새 채널 이름이 이미 있는 채널과 닮은 글자로만 다르면 제안 때와 결정 때 거절한다(ADR-0225 D7). V1-b의 「공개 채널」 시야는 [ADR-0224](0224-public-channel-browse-and-self-join.md)의 「둘러보기에 보이기」와 상관없이 그대로다. 본문은 바꾸지 않았다.
- 증보(**Accepted**, 2026-11-23 owner 승인 「결정문서는 대충 봤어. 승인해줄게.」): **v9 「스스로 만든 이모티콘」**(#6053) — 먼저 제안의 닫힌 목록에 `expression.create`를 **낱개 한 장**으로 더한다(4 → 5, 세트는 그대로 닫혀 있다). 사람이 한 번 승인한 에이전트의 카드 없는 등록은 이 문서의 행동이 아니라 [ADR-0218 증보 13 §19](0218-workspace-expressions.md)의 Agent Port 등록 도구이고, D2의 「실행은 결정자 권한」을 그 길에서 어떻게 읽는지를 적는다. 파일 끝 「증보 2026-11-22」 절.
- 증보(**Accepted(2026-12-03)**): **v10 「에이전트로 꾸미기」**(#4262) — 제안 카드의 허용 명령에 모양 명령 아홉(테마 · 색 모드 · 강조색 · 대화 표시 · 배경화면 · 단추 색 · 단추 모양 · 말풍선 · 초기화)과 안내 하나를 더하고(3 → 13), 제안 카드에서 입어 보기 · 적용 · 되돌리기를 정한다. 사람이 대화에 올린 테마 파일이 「적용」 카드로 서는 경계(닫힌 열쇠 · 8KB · 사람이 올린 것만)도 여기서 정한다. D3(위험 `none`) · D6 · 증보 G1~G6은 바꾸지 않고 채운다. 서버가 사람의 모양을 쓰는 길은 여전히 없다. 단추 색은 내 테마의 값으로, 단추 모양은 테마와 따로 이 기기의 값으로 열어 ADR-0189의 「주 버튼은 잉크」(내 테마에 한해) · 「테마는 반경을 바꾸지 않는다」(단추 모서리만, 어느 테마에서나)를 바꾼다(C10-16). 따로 가른 짝 절 셋(각각 Accepted(2026-12-03)): 모두에게 보이는 채널 아이콘은 [ADR-0225](0225-channel-name-rule-all-scripts.md) 끝, 워크스페이스 기본 모양 · 내 기기끼리 맞추기 · 움직이는 배경화면은 [ADR-0174](0174-appearance-customization.md) 끝. 파일 끝 「증보 2026-11-30」 절.
  - C17~C23은 owner가 확정한 저장소 밖 시안의 장면 번호다. 말로 고르는 값(C17)과 함께 적용할 값(C18)은 C10-2 · C10-3, 그림 메뉴(C19)는 ADR-0174 M6 · ADR-0225 I4, 입어 보기(C20)는 C10-3 9, 움직이는 배경(C21)은 ADR-0174 M2 · M4, 초기화(C22)는 C10-17, 색상 견본(C23)은 C10-3 4에 적었다.
- 증보(**Accepted(2026-12-03)**, #6228): [A. 지금 모양 옮기기와 공유](#setting-transfer-a) · [B. 배경 사진 한 장을 넣는 길](#setting-photo-b).
- 증보 포인터(**Accepted(2026-12-11)**, #6889): [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 14 EN4가 G2의 허용 목록에 클라이언트 명령 하나(`agent.external.connect` [제안 이름] — 「내 에이전트 연결 걸음 열기」)를 더한다. kind `client` · risk `none`이고 사람이 누를 때 그 사람의 기기에서 바깥 연결의 걸음 창을 열 뿐이다(등록 · 동의 · 채널 요청을 대신하지 않는다). 인자는 빈 객체뿐이고 대상은 G3의 `for_member_id` 그대로다. 바깥 에이전트 · 서버 워커 문은 공통 목록을 따라 함께 열리고, C10-5의 내 컴퓨터의 에이전트 문은 꾸미기 열만 받는 채다. 부탁한 사람이 게스트면 카드는 0장이다. G5의 「서버 상태를 바꾸는 카드는 이 도구가 아니다」는 그대로다. 본문은 바꾸지 않았다.
- 증보 포인터(**Accepted(2026-12-15)**, #7504): [ADR-0162 증보 17](0162-external-agent-reception-agent-port.md#team-channel-quick-add)이 관리자의 팀 바깥 연결 채널 빠른 추가(일감 0 · 명시적 미리 보기 승인)를 정한다. V5의 `approved_channel_ids` 단일 쓰기 경로(`confirm · consent · grant` 셋, `momo-auth` 도메인 쓰기 함수 재사용)와 V8-2의 「일반 멤버 추가(`POST .../members`)는 승인 집합을 건드리지 않는다」 원칙은 그대로 유지한다. 본문은 바꾸지 않았다.
- 증보 포인터(**Accepted(2026-12-22)**, #8064): [ADR-0162 증보 18](0162-external-agent-reception-agent-port.md#agent-invite)의 미리 승인한 초대는 첫 접속 때 V5의 grant 함수를 불러 채널 하나를 앉힌다. 승인 집합을 쓰는 길은 confirm · consent · grant 셋 그대로다. 본문은 바꾸지 않았다.
- 증보 포인터(**Accepted(2026-12-25)**, #4253): [ADR-0243](0243-invite-page-card-and-qr.md) D3이 `invite.create`의 한도와 승인할 수 있는 사람을 좁힌다. 관리자로 들어오는 초대는 소유자가 승인해야 하고(아니면 403) 한 명 · 7일까지다. 넘는 카드는 409로 답하고 다시 부탁하게 한다. 부록 C의 링크 모양은 그대로다. 본문은 바꾸지 않았다.
- 증보 포인터(**Accepted(2026-12-27)**, #8092): [ADR-0162 증보 20](0162-external-agent-reception-agent-port.md#full-invite-and-seat)이 V5와 V8 2번, v5 U-b를 만난다. 그 채널에서 승인 카드를 누를 수 있는 사람이 바깥 에이전트를 채널에 앉히면 그것이 승인이고(V5의 grant 함수를 부른다), 채널에서 빼면 승인도 끝난다. 「멤버십이 곧 승인 채널은 아니다」와 `channel.member.add`는 그대로다. 전 권한 초대에서는 초대를 만드는 관리자의 고르기가 `workspace:initiate`의 승인이다. 세 자리에 포인터만 달았다.
- 증보 포인터(**Accepted(2026-12-28)**, #8092): [ADR-0162 증보 21](0162-external-agent-reception-agent-port.md#oauth-host-as-is) DP1이 D2와 U-b-1의 「기본 요청에 넣지 않는다」를 로그인으로 붙는 연결에서 바꾼다. 켜진 서버의 401은 `workspace:propose` · `workspace:initiate`까지 여덟을 청하라고 말하고, 동의 화면에서 사람이 덜어 낸다. 페어링의 기본 요청과 「사람이 승인한 것만 토큰에 실린다」는 그대로다. 두 자리에 표시만 달았다.
- 발제: 성재 2026-09-22 「에이전트한테 웹훅 발급해줘 같은 내부 기능을 요청해도 수행하고, OpenUI 같은 철학 기반으로 gen UI로 뭔가 보여주면 좋겠다(테마 바꿔줘·누구 초대해줘·훅 발급하고 연동해줘). 유즈케이스 기반으로 AI 활용도를 극대화」
- Consumes: ADR-0101(에이전트=1급 멤버) · ADR-0114(승인 게이트) · ADR-0162(Agent Port·hosted durable inbox) · ADR-0171(도어벨) · ADR-0174(외양=이 기기 localStorage) · ADR-0182(일시 확인 3형, 토스트 금지) · ADR-0004 증보 4(webhook 마스터키 분리 — `webhook.create` 실행기의 선행) · ADR-0159(디자인 시스템 네 상태)
- 시장 근거(2026-09-22 조사, `docs/planning/2026-09-22-plan-revision.md` §2): Meta Muse의 「백그라운드로 일하다 승인이 필요할 때 돌아온다 + 전체 감사 기록」, Slack Code의 Plan/Task **Block Kit 허용목록 카드**, OpenUI 「State of Generative UI」의 **선언형 카탈로그 기본·오픈엔드 HTML은 샌드박스 슬롯 한정** 권고
- 제품 문장: **에이전트에게 시키면 된다. 실행은 사람이 누른다.** 에이전트는 워크스페이스를 바꾸는 행동을 **제안**하고, 사람이 카드에서 승인하면 서버가 그 사람의 권한과 감사 아래 실행한다. 결과는 oort가 그리는 카드로 돌아온다.

## 1. 문제

### 1.1 지금 에이전트가 할 수 있는 것
Agent Port 도구는 7개다(`server-rust/crates/momo-mcp/src/tools.rs`): `oort_inbox_read`·`oort_conversation_read`·`oort_message_post`·`oort_jobs_claim`·`oort_job_renew`·`oort_job_release`·`oort_run_event`·`oort_run_complete`. 전부 **읽기·발화·run 수명** 도구다. hosted 스코프 어휘도 `agent:port:connect`·`agent:inbox:read`·`messages:read`·`messages:write`·`agent:jobs:read`·`agent:runs:callback` 여섯이다. 워크스페이스를 바꾸는 행동(초대·웹훅·채널·역할)은 사람 bearer의 REST에만 있다(`routes/invites.rs` `require_human`+`require_admin`, `routes/webhooks.rs`).

내부 worker 카탈로그(`momo-agent/src/tools.rs` `CATALOG`)는 work 세션 3종뿐이고, `DECLARED_NOT_EXECUTABLE`이 「왜 아직 도구가 아닌가」를 목록으로 갖고 있다. 즉 「@hermes 초대 링크 하나 만들어줘」는 오늘 **어느 경로로도** 실행되지 않는다. 에이전트는 「설정에서 하세요」라고 답할 수밖에 없고, 그 순간 oort는 ADR-0101이 거부한 「봇이 있는 채팅」이 된다.

### 1.2 이미 있는 것 — 새로 만들 필요가 없는 것
- **승인 폐곡선**(#979, `routes/approvals.rs`): `approval` 행(`run_id NOT NULL`, `action_type text`, `payload jsonb`) + `approval_request` 메시지 + 결정 라우트 2 + 멱등 원장 `approval_decision` + 만료 스윕. 결정자는 **사람이면서 채널 멤버**여야 하고, 에이전트는 자기 제안을 승인할 수 없다(kind 검사 한 줄로 끝난다). 거부는 run을 `cancelled`로 닫고 에이전트 명의의 `tool_result`를 남긴다. 만료는 `timed_out`.
- **run 수명**: `RunStatus::AwaitingApproval`이 존재한다. hosted 에이전트도 `oort_jobs_claim`으로 받은 lease handle에 `run_id`가 묶여 있다(`agent_port_tools.rs` `bound_handle`). 다만 `oort_run_complete`는 오늘 승인 대기를 검사하지 않는다(§3 D2).
- **관리 REST**: `POST /v1/workspaces/{ws}/invites`(역할·횟수·만료, **201에 raw code 1회**) · `POST …/webhooks`(**201에 1회 자격**, `Cache-Control: no-store`) · rotate/revoke/regenerate. 감사 행은 코드·해시·프리뷰를 싣지 않는다.
- **일시 확인 문법**(ADR-0182): ① in-place ② 팔레트 상태줄 ③ 지속 카드. 토스트는 게이트가 막는다.
- **카드 렌더러**: `packages/momo-core/src/features/timeline/agentCardModel.ts`가 `approval`·`tool`·`turn`·`login_handoff`·`completion_report`를 그린다. 카드는 서버 props를 **읽어** 그리며, 모르는 모양은 본문으로 떨어진다.
- **단축키 정본**(`clients/web/src/app/keyboardShortcuts.ts`)과 ⌘K QuickSwitcher(`app/QuickSwitcher.tsx`: 검색·이동·만들기·에이전트 설정 그룹). 명령 레지스트리는 아직 없다(UX-R3a 연기분).

### 1.3 경계
새 스코프 클래스(에이전트가 워크스페이스 변경을 **제안**하는 권한)와 새 실행 경로(사람의 결정이 에이전트의 제안을 서버에서 실행)는 공개 API·보안 경계 변경이다. ADR-0100에 따라 Accepted 뒤에만 머지한다. DDL은 무접촉이다(§3 D7).

## 2. 기각한 모양

- **에이전트에게 admin 스코프 부여(직접 실행)**: 에이전트 토큰 유출 = 워크스페이스 장악. Muse조차 「민감 행동 전 확인」을 문법으로 둔다. 기각.
- **자유 생성 UI(에이전트가 HTML/JSX를 내보냄)**: raw color·토큰 게이트·네 상태 규칙을 전부 우회한다. OpenUI 보고서도 프로덕션은 선언형이라고 말한다. 기각. 샌드박스 슬롯도 v1 밖.
- **run과 분리된 승인 레코드(run-less approval)**: `approval.run_id NOT NULL`을 풀어야 하고 만료 스윕·레일 표시가 갈라진다. hosted 제안은 항상 claim한 job의 run 안에서 일어나므로 필요 없다. 기각. **→ 증보 2026-10-27(v5, Accepted)**: 기각은 유지한다. 단 이유 마지막 문장의 전제(「항상 job의 run 안」)를 푼다. 사람이 부르지 않은 제안은 job이 없는 run(`awaiting_approval`로 태어남)에 묶는다(U-a).
- **클라이언트가 서버 없이 초대를 실행(에이전트 제안 → 브라우저가 REST 호출)**: 감사 행에 「에이전트가 제안했다」가 남지 않고, 폰·다른 기기에서 결정할 수 없다. 기각. 단, **서버 상태를 바꾸지 않는 클라이언트 명령**(테마·밀도)은 이 모양이 맞다(D3 risk none).

## 3. 결정

### D1. 명령 레지스트리 — 정의는 한 곳, 소비자는 셋
- **워크스페이스 행동은 Rust가 정본**이다. `server-rust/crates/momo-agent/src/actions.rs`에 `ACTIONS: &[WorkspaceAction]`(id·제목·요약·`risk`·`required_role`·인자 JSON Schema·실행기)와 `DECLARED_NOT_EXECUTABLE`(다음 배치 목록)을 둔다. 이 상수에서 **세 소비자가 파생**된다: ① `GET /v1/workspaces/{ws}/actions`(사람 bearer, 멤버) ② Agent Port `oort_action_propose`의 `action_id` enum ③ OpenAPI. 드리프트 가드: enum = ids 동일성 시험, OpenAPI rust 샘플러, 웹 생성 타입 검증.
- **클라이언트 명령(이동·생성·설정·외양)은 TS가 정본**이다. `packages/momo-core/src/features/commands/registry.ts`의 `Command {id, title, group, kind: "navigate"|"client", shortcutId?, run}`. `shortcutId`는 `keyboardShortcuts.ts`의 id를 가리키고, 시험이 양방향 존재를 강제한다(단축키 있는 명령은 레지스트리에 있고, 레지스트리의 shortcutId는 실존).
- 팔레트(⌘K)는 TS 레지스트리 + 서버 `actions` 카탈로그를 **런타임에 합쳐** 「명령」 그룹을 그린다. 「에이전트에게 지시」(옛 UX-R3c)는 별도 모드가 아니라 같은 카탈로그를 에이전트가 `oort_action_propose`로 부르는 것이다.
- v1 `ACTIONS` = `invite.create` 하나. `DECLARED_NOT_EXECUTABLE` = `webhook.create`(ADR-0004 증보 4 랜딩 뒤) · `channel.create` · `member.role.set`.

### D2. 제안 → 승인 → 실행 — 기존 폐곡선 재사용, run은 park
- 새 스코프 **`workspace:propose`**(momo-mcp `SCOPE_WORKSPACE_PROPOSE`). 기본 페어링은 요청하지 않는다(로그인으로 붙는 연결은 다르다: 서버의 401이 범위 여덟을 모두 청하라고 말하고, 승인하는 사람이 덜어 낸다 — [ADR-0162 증보 21](0162-external-agent-reception-agent-port.md#oauth-host-as-is) DP1). 에이전트가 요청하면 동의 화면(`packages/momo-core/src/features/hostedAgents/model.ts` 스코프 목록·라벨)에 「워크스페이스 변경을 **제안**할 수 있음(실행은 사람 승인)」으로 표시된다. 이 스코프는 어떤 REST도 열지 않는다.
- 새 Agent Port 도구 **`oort_action_propose { handle, actionId, args, rationale }`** (`handle` = `oort_jobs_claim`의 lease handle, `bound_handle` 검사 동일). 서버는 같은 tx에서 ①`args`를 레지스트리 스키마로 검증 ②`approval` 행 생성(`action_type='workspace_action'`, `payload = {action:{id,args,rationale}, proposed_by}`, `run_id` = handle의 run, `channel_id` = run 채널, `expires_at` = 기존 TTL) ③에이전트 명의 `approval_request` 메시지(부록 A props) ④run → `awaiting_approval`. 응답 `{approvalId, status:"pending", expiresAtMs, cardMessageId}`. **→ 증보 2026-10-27(v5, Accepted)**: 이 도구의 handle 필수는 그대로다. 사람이 부르지 않은 제안은 handle이 없는 새 도구 `oort_action_initiate`로 한다(U-a).
- **run 가드**: `awaiting_approval`인 run에 `oort_run_complete`·`oort_job_release`가 오면 도구 실패 `approval_pending`(409 계열). 에이전트는 「승인 기다리는 중」이라고 말하고 turn을 끝내면 된다. 사람의 run cancel(`agent_runs.rs`)은 기존대로 pending 승인을 함께 취소한다.
- **결정**은 기존 라우트 2개 그대로다(`POST …/approvals/{id}/decision`, `POST /v1/agent-runs/{run}/approval-decisions`). `action_type='workspace_action'` 분기만 신설한다:
  - 승인: 결정자가 해당 행동의 `required_role`을 만족하는지 검사(초대 = 기존 `require_admin`과 같은 판정). 아니면 403 `role_required` — 카드는 「관리자가 승인해야 합니다」로 남는다(승인은 소모되지 않음). 만족하면 **같은 tx에서 실행기**(초대 = `create_invite`)를 결정자 명의로 호출 → 감사: 기존 `invite.created`에 `via_agent`(제안자 member id)·`approval_id` 추가 + `action.approved` 1행 → 승인 카드 props 패치(decided) → 에이전트 명의 `tool_result` 메시지(부록 B `momo.action_result.v1`) → run `succeeded`(output `{actionId, ref}`), resume job **없음**.
  - 거부·만료: 기존 arm 그대로(`end_parked_run_in_tx` cancelled / timed_out + 에이전트 명의 tool_result). `workspace_action`은 resume job을 만들지 않으므로 만료 arm이 job을 가정하지 않는지 시험으로 못박는다.
- 실행은 **결정자 권한**으로 일어난다. 에이전트는 어떤 시점에도 admin이 아니다. 제안자·결정자·실행 결과가 감사 행 한 줄에 같이 남는다.

### D3. 위험 등급 — 레지스트리가 정하고 에이전트는 못 바꾼다(성재 결재 ②)
| risk | 뜻 | 예 | 경로 |
|---|---|---|---|
| `none` | 서버 상태를 바꾸지 않는다 | 이동·테마·밀도·폰트 | 클라이언트 명령. 에이전트 경유 시 카드의 「적용」을 사람이 누르면 **브라우저가** 실행(D6). 승인 행 없음 |
| `approval` | 워크스페이스를 바꾼다 | 초대·웹훅·채널 생성·역할 | D2. 항상 승인 카드 |

v1의 모든 워크스페이스 행동은 `approval`이다. 「관리자 위임으로 무승인 허용」은 별도 ADR(스코프 원장·설정 표면 추가)로 미룬다.

### D4. 1회 시크릿 규율 — 서버와 클라이언트 양쪽
- 서버: 초대 코드·웹훅 자격 같은 1회 값은 **결정 HTTP 응답에만**(부록 C `result.secretOnce`, `Cache-Control: no-store`·`Pragma: no-cache`) 싣는다. `approval.payload`·메시지 props·감사 행·로그·outbox 어디에도 넣지 않는다(기존 `routes/webhooks.rs` 규율 승계).
- 클라이언트: 결정 응답의 `secretOnce`는 **메모리에서만** 승인 카드 자리에 in-place로 그린다(ADR-0182 ①: 버튼 자리가 링크+복사로 바뀐다). 영속 카드(부록 B)는 id·역할·만료만 갖고 「링크는 승인한 사람에게 1회 표시됨 · 재발급」으로 기존 regenerate/rotate 라우트를 가리킨다. props에 값을 써서 새로고침을 견디게 만드는 구현은 위반이다.

### D5. 카드 카탈로그 — 선언형·허용목록·oort 컴포넌트가 그린다
- 에이전트 출력은 **서버가 붙인 props**로만 카드가 된다. 에이전트가 HTML·마크업·색을 내보내는 경로는 없다. 모르는 kind는 본문 폴백(네 상태 규칙 유지).
- v1 kinds: `approval`(기존 + 부록 A `action` 블록) · `action_result`(부록 B) · `link_once`(D4, 메모리 전용). 후속: `settings_preview`(D6, AX-5) · `form_request`(부족한 인자 1~3개 요청, v2) · `plan`/`task`(관전 도크와 결합, v2).
- **증보 2026-09-27(GC-5)**: `command_suggest`의 `command_id:"ai.connect"`는 연결 카드로 그린다. 보는 사람별 렌더 규칙은 파일 끝 증보 G4.
- 확인은 ADR-0182 결정 트리: 결과를 다시 찾을 일이 있으면 ③ 지속 카드(action_result), 컨트롤이 보이면 ①, 명령 표면이면 ②. 토스트 0.
- 디자인 게이트 불변: 카드 컴포넌트는 토큰만 소비하고 `design_preflight_web` · design-review B0·H0를 지난다.

### D6. 클라이언트 명령의 에이전트 경유(테마 등)
외양은 이 기기 localStorage다(ADR-0174 D3). 서버는 못 바꾸므로 에이전트는 **`oort_card_suggest`로**(증보 2026-09-27 G1이 경로를 고친다. 원문은 `oort_message_post`였으나 그 도구는 props `{}`만 쓴다) **명령 참조 props**(`momo.command_suggest.v1 {commandId, args}`, 부록 D)를 실어 보내고, 클라이언트가 그 메시지를 `settings_preview` 카드(현재 값 → 제안 값 미리보기 + 「적용」)로 그린다. 「적용」은 레지스트리 `run`을 호출한다. 서버 실행·승인 행·감사 행이 없다(risk none). 다른 기기에서는 카드가 「이 기기에서 적용」으로 보인다. 서버 동기화 외양은 ADR-0174가 이미 후속으로 미뤘다.

### D7. 스키마·RLS·쓰기 경로
- **새 테이블·컬럼·인덱스·outbox 생산자 0.** `approval.action_type`(text)·`payload`(jsonb)·`agent_run.output`(jsonb)·자격 스코프(text[])로 충분하다. hosted 스코프 어휘를 열거한 CHECK 3개(069 `hosted_agent_connection_scopes_ck` · 074 `token_hosted_binding_ck` · 074 `hosted_oauth_request_scope_ck`)만 087에서 재작성(정오표 2026-09-22, AX-3a 실측 — 원문 「DDL 무접촉」은 CHECK 열거를 보지 못한 오기). `schema_v0.sql` 무접촉.
- 모든 쓰기는 기존 `agent_tenant_tx` 안(`SET LOCAL app.workspace_id`). 메시지는 `send_message_in_tx`(channel_seq 증가 + outbox), 카드 패치는 `patch_message_props_in_tx`. 새 outbox 생산자·BYPASSRLS 없음.

### D8. 폰
승인 카드(U4-g)와 `action_result` 카드는 M1 폰 패리티에 흡수한다(AX-7). 폰에서 결정하면 `secretOnce`도 폰 메모리에만 있다(D4 동일).

## 4. 티켓 분해(AX)와 순서
정본 편성은 `docs/planning/2026-09-22-plan-revision.md` §4. 요약:

| ID | 내용 | 트랙 | 크기 | 선행 |
|---|---|---|---|---|
| AX-0 #2506 | 이 ADR + 계획 개정 + 브리프(문서 PR) | engine(docs) | S | — |
| AX-2 #2507 | TS 명령 레지스트리 + ⌘K 「명령」 그룹 + 키캡 힌트 + 단축키 드리프트 가드(UX-R3a 축소) | uxui | M | — (ADR 불요) |
| AX-3a #2508 | `actions.rs` 레지스트리 + `GET actions` + 스코프 + `oort_action_propose` + run 가드 + OpenAPI + 동의 라벨 | engine | M | **ADR Accepted** |
| AX-3b #2509 | 결정 분기 `workspace_action` + 초대 실행기 + 감사 + action_result 메시지 + 응답 `secretOnce` + 만료 arm 시험 | engine | M | AX-3a |
| AX-4 #2510 | 승인 카드 `action` 행 + `action_result` 카드 + `link_once` in-place + 팔레트에 서버 카탈로그 병합 | uxui | M | ADR Accepted(부록 계약으로 착수), 병합 검증은 AX-3b 뒤 |
| AX-6 #2512 | E2E: mock hermes `oort_action_propose(invite.create)` → 승인 → 링크 1회 → 재발급 → 폰 결정 경로 | planner | — | AX-3b·AX-4 |
| AX-1 #2016 | 도구 카탈로그 GET(내부 worker 경로, 독립) | engine | S | — |
| AX-5 #2511 | D6 `command_suggest` + `settings_preview` 카드(테마) | uxui | S | AX-2·AX-4 |
| AX-8 #2514 | `webhook.create` 실행기(ADR-0004 증보 4 #2066 뒤) | engine | S | AX-3b·#2066 |
| AX-7 #2513 | 폰 승인·결과 카드 패리티 | mobile | M | AX-4 |

## 5. 수용 기준(구현 티켓이 인용할 red proof)
- `oort_action_propose`는 `workspace:propose`가 토큰·승인 양쪽에 없으면 unknown-tool로 보인다(기존 `has_scope` 교집합 규칙).
- 제안 뒤 `oort_run_complete` → `approval_pending` 실패. 승인 뒤 run `succeeded`·거부 뒤 `cancelled`·만료 뒤 `timed_out`, 세 경로 모두 resume job 0건.
- 결정자가 admin이 아니면 403 `role_required`이고 approval은 여전히 `pending`이다.
- 승인 응답 본문에만 `secretOnce`가 있고 `approval.payload`·`message.props`·`audit`·서버 로그에 코드 문자열이 **0회** 나타난다(grep 시험).
- 감사: `action.approved`(제안자·결정자·approval_id) + `invite.created`(`via_agent`) 2행.
- `ACTIONS` id 집합 = `oort_action_propose` 스키마 enum = OpenAPI enum(시험 1개가 셋을 잰다).
- 카드: 모르는 kind는 본문 폴백, 토스트 0(preflight), design-review B0·H0.

## 6. 귀결
- (+) 「@hermes 초대 링크 만들어줘」가 실제로 닫힌다. 승인 축이 관전·대화 옆의 **행동** 축으로 확장되고, 폰 패리티의 근거가 하나 더 생긴다.
- (+) 새 테이블·새 outbox·새 권한 상승 없이 기존 폐곡선 위에 얹힌다.
- (−) hosted 에이전트 지시문(hermes·그록봇 루틴)이 `workspace:propose` 요청과 「제안 뒤 turn 종료」 규칙을 배워야 한다(AX-3a 문서 범위).
- (−) 승인 카드가 tool_call 승인과 행동 승인 두 얼굴을 갖는다. 부록 A `action` 블록 유무로 구분하고 렌더러가 한 컴포넌트를 유지한다.

## 7. 성재 확정점
1. D2 run park 모양(제안 뒤 `run_complete` 409) 승인 여부
2. D4 「1회 시크릿은 결정 응답에만」 승인 여부 — 편의를 위해 링크를 카드에 남기지 않는다
3. D6 테마 등 클라이언트 명령의 「적용」 버튼 경로 승인 여부
4. Accept 시점: AX-2는 지금, AX-3a는 Accept 뒤 착수

## 8. 부록 — 고정 계약(AX-3·AX-4가 같이 코딩하는 모양)

### A. `approval_request` props 확장(기존 필드 유지 + `action`)
```json
{
  "approval_id": "…", "run_id": "…", "channel_id": "…",
  "action_type": "workspace_action", "status": "pending", "expires_at_ms": 0,
  "title": "팀원 초대 링크 만들기",
  "summary": "hermes가 제안했습니다. 승인하면 관리자 권한으로 초대 링크를 만듭니다.",
  "action": {
    "id": "invite.create",
    "rows": [
      {"label": "역할", "value": "member"},
      {"label": "사용 횟수", "value": "1회"},
      {"label": "만료", "value": "7일"}
    ],
    "rationale": "새 팀원 온보딩 요청",
    "required_role": "admin"
  }
}
```

### B. `tool_result` props `momo.action_result.v1`(영속 카드)
```json
{
  "momo.action_result": {
    "v": 1,
    "action_id": "invite.create",
    "status": "executed",
    "approval_id": "…",
    "decided_by": "<member_id>",
    "ref": {"type": "invite", "id": "<invite_id>"},
    "rows": [{"label": "역할", "value": "member"}, {"label": "만료", "value": "2026-09-29"}],
    "secret_shown_once": true,
    "next": {"label": "설정 › 멤버와 초대에서 보기", "href": "/settings?section=members"}
  }
}
```
`status` ∈ `executed | rejected | expired | role_required`. 코드·URL 필드는 없다.

**정오표 2026-09-22 (AX-4 #2510 지적, AX-3b #2509에서 반영)**: 원문 샘플의 `next`는 `/settings?section=invites`·「설정 › 초대에서 보기」였는데 그런 섹션이 없다. 클라 정본은 `members`(「멤버와 초대」, `clients/web/src/features/settings/settingsNav.ts:53`)다. 서버가 보내는 값은 위 샘플대로 `href=/settings?section=members`·`label=「설정 › 멤버와 초대에서 보기」`이며, 정본 상수는 `momo_agent::actions::{ACTION_RESULT_NEXT_HREF, ACTION_RESULT_NEXT_LABEL}`이다.

**정오표 2026-09-22 (D2 403 봉투)**: AX-4는 403 `role_required`를 `ErrorResponse` 봉투의 `code` 필드로 요청했으나, 이 라우트의 403은 봉투가 아니라 **영수증**이다 — 스펙이 「Expected failures (403/404/409) return the SAME receipt schema (not the generic error envelope)」라고 못박고 있고(`docs/api/openapi.yaml` `decideApproval`), 두 클라이언트 모두 403을 영수증으로 파싱한다(`packages/momo-core/src/features/timeline/approvalDecision.ts:233`의 `receiptStatuses`에 403 포함 후 `receipt.status` 판독). 그래서 코드는 `ErrorResponse.code`가 아니라 **영수증 `status: "role_required"`**로 실린다. 부록 B가 이미 `role_required`를 *status* 어휘로 쓰고 있으므로 한 낱말이 두 표면에서 같다. `ErrorResponse`는 무변경.

### C. 결정 응답(`decision` 200) — 기존 receipt + `result`
```json
{
  "…기존 receipt 필드…": "…",
  "result": {
    "actionId": "invite.create",
    "ref": {"type": "invite", "id": "<invite_id>"},
    "secretOnce": {"kind": "invite_link", "value": "https://…/join?code=…", "expiresAtMs": 0}
  }
}
```
헤더 `Cache-Control: no-store`, `Pragma: no-cache`. `secretOnce`는 승인 성공에만 있다.

### D. `momo.command_suggest.v1`(D6, 클라이언트 명령 참조 — AX-5)
```json
{"momo.command_suggest": {"v": 1, "command_id": "appearance.accent", "args": {"accent": "dawn"}, "label": "액센트를 새벽으로"}}
```
클라이언트는 `command_id`가 레지스트리에 없거나 kind가 `client`가 아니면 본문 폴백한다.

**증보 2026-09-27(GC-5)**: 이 모양은 증보 G3로 대체된다. `for_member_id`가 더해지고, `label`은 모든 `command_id`에서 **서버가 파생**한다(에이전트 문자열이 아니다). `command_id`는 서버 허용목록(G2) 안이어야 한다. 위 `appearance.accent` 예는 AX-5가 그 명령을 허용목록에 올린 뒤에만 유효하다. *(증보 v10, Accepted(2026-12-03): 그 명령의 인자는 `{"accent": "<프리셋 id>"}`이고 값은 닫힌 열거다 — 파일 끝 「증보 2026-11-30」 C10-2.)*

### E. `GET /v1/workspaces/{ws}/actions`
```json
{"actions": [{"id": "invite.create", "title": "팀원 초대 링크 만들기", "summary": "…", "risk": "approval", "requiredRole": "admin", "argsSchema": {"type": "object", "properties": {"role": {"enum": ["member", "admin"]}, "maxUses": {"type": "integer", "minimum": 1, "maximum": 100}, "expiresInDays": {"type": "integer", "minimum": 1, "maximum": 30}}}, "executable": true, "unavailableReason": null}]}
```

## 9. 결재 기록
- 2026-09-22 성재(방향, ADR 기안 전): ①AX 첫 실물 = **ITO 전에 초대 1종까지** ②승인 정책 = **위험 등급별** ③ADR-0004 증보 4 = **Accept, D2(a) 이행 복사** ④UX-R3a 팔레트 = **축소 범위 연기 해제**. 「나머지는 설계 구체화, 준비가 온전하면 착수」.
- 정오표 D7(087) — planner 수용, 성재 통보.
- 2026-09-22 성재 Accept: 확정점 ①run park+`run_complete` 409 ②1회 시크릿=결정 응답에만 ③테마 「적용」 버튼 ④AX-2 지금·AX-3a Accept 뒤 — 전부 승인. 같은 결재에서 W-A 발사 go(#2066 ∥ AX-2 #2507). 워커 레인은 이 배치에 한해 **Opus 5 서브에이전트**(성재 지시, PIPELINE 기본값 Grok 4.6의 예외).
- 2026-09-22 AX-3b(#2509) 랜딩분 기록: D2 결정 분기·D4 `secretOnce`·부록 B/C 구현. 부록 B `next` 정오표(§8 B)와 403 봉투 정오표(같은 절) 반영. 부록 C `secretOnce.value`의 공개 오리진은 `MOMO_PUBLIC_BASE_URL`(설정 시) → 요청 `Host`+`X-Forwarded-Proto`(ADR-0167 파생) 순서로 결정한다 — 브리프가 가리킨 「초대 redeem 라우트의 공개 사이트 주소 정본」은 실재하지 않았다(#1926 `OORT_SITE_ADDRESS`는 Caddy 템플릿 env이고 Rust는 읽지 않는다).

## 증보 2026-09-27 — 채팅 안 연결 카드: `oort_card_suggest`·`card_suggest`·허용 command_id·`for_member_id`·보는 사람별 렌더 (GC-5, #2946)

- Status: **Accepted** (2026-09-27 성재 결재)
- 결재 인용: #2939 설계 메모 §7 Q1~Q5, 성재 2026-09-27 「전부 권장대로」. 이 증보가 직접 기대는 것은 **Q3**(2단계 카드는 새 kind가 아니라 D6 `command_suggest` 재사용, `command_id:"ai.connect"`, props는 의도만, AX-5와 같은 서버 경로)와 **Q4**(제안 대상이 아닌 사람에게는 한 줄, 채널·DM·스레드 모두 허용, 운영자에게는 팀 연결 줄). 시안 https://claude.ai/artifact/UbuDdAWMtJMdxGZojCxwrz
- 기안: Opus 5.5 worker(#2946)
- 근거 자료: 설계 메모 `/Users/kwakseongjae/projects/momo/claudedocs/chat-genui-connect/brief.md` §1 F4·F9·F14, §4, §5, §9(gitignore, 로컬). ADR-0162(Agent Port tool→scope 닫힌 표), ADR-0193 D4(구독 에이전트 소유자 전용).
- 범위: 2단계(에이전트가 연결 카드를 **제안**) 서버·메시지 계약만. 1단계(슬래시·⌘K·「나에게만 보여요」 로컬 카드, GC-0~4)는 서버 계약 변경이 없어 이 ADR의 D1·D3 안이다.

### 무엇이 비어 있었나
- D6은 「에이전트가 `oort_message_post`에 명령 참조 props를 실어 보낸다」고 적었다. 코드의 `oort_message_post`는 메시지를 `props: {}`로만 쓴다(`routes/agent_port_tools.rs` `message_post`). 에이전트가 props 있는 메시지를 만드는 경로는 `oort_action_propose`(승인 카드) 하나이고, 그 props도 서버가 만든다. 그래서 D6·부록 D는 **문서 계약만 있고 서버 경로가 없다**(레지스트리 주석 한 곳 말고는 `command_suggest` 참조 0).
- 이 증보는 D6 결정(risk `none`, 사람이 자기 기기에서 적용, 승인 행·감사 행 없음)을 바꾸지 않는다. 그 결정의 **경로·필드·검증·렌더**를 채운다.

### G1. 제안 도구 — hosted `oort_card_suggest`, worker `card_suggest`
- **hosted(Agent Port)**: 새 도구 **`oort_card_suggest { handle, clientMsgId, commandId, args, body, rootId? }`**.
  - `handle` = `oort_jobs_claim`의 lease handle. `bound_handle` 검사는 `oort_action_propose`와 같다(워크스페이스·에이전트·연결·승인 채널). 게시 채널은 **handle의 `channel_id`**다. 인자로 채널을 받지 않는다.
  - `clientMsgId`는 필수. 같은 값의 재시도는 기존 send 멱등으로 같은 메시지를 돌려준다.
  - `body`는 에이전트의 텍스트 답이다(1~8,000자, `oort_message_post`와 같은 상한). 카드만 있는 빈 메시지는 없다.
  - `rootId`는 선택. 검증은 `message_post`의 `validate_thread_root_in_tx`와 같다. 채널·DM·스레드 어디서든 허용한다(Q4).
  - **받지 않는 인자**: `label`·`forMemberId`·`channelId`·`props`. 이 키들이 오면 `InvalidArguments`(unknown key 거절)다. 에이전트가 제목 문구·대상·자리를 정할 길을 인자 표면에서 없앤다.
- **server worker(agent-worker)**: worker `CATALOG`(`momo-agent/src/tools.rs`)에 **`card_suggest { commandId, args, body }`**를 더한다. 채널·스레드는 그 run의 트리거 메시지 자리, 멱등 키는 `(run_id, tool_call_id)`에서 결정적으로 만든다. 검증·props 조립·label 파생은 hosted와 **같은 함수**(`momo-agent`에 둔다)를 부른다.
  - worker 도구의 승인 기본값(`requires_approval`, ADR-0114 D5)은 이 도구에 한해 **요구하지 않음**이다. 서버 상태를 바꾸지 않고(D3 risk `none`) 사람이 누를 때만 그 사람의 기기·권한으로 동작하므로, 제안 자체를 승인 카드로 막으면 「승인해야 카드를 볼 수 있는 카드」가 된다. 이 예외는 `card_suggest` 이름 하나에 묶고 grants로 넓히지 않는다.
  - **ADR-0114 D5 예외, planner 결정 2026-09-27**(#2952 검수): 서버 상태를 바꾸지 않고, 에이전트의 일반 메시지 게시와 같은 위험 등급이라 수용.
  - **기본 프로필, planner 결정 2026-09-27**(GC-8 #2949): 이름 면제의 대가로 이 도구는 프로필 `enabled_tools`에 켜져 있을 때만 실행된다(#2959 M3). 새 에이전트는 켜진 채로 시작한다. `POST …/agents`가 `enabledTools`를 생략하면(프로필 객체가 없어도) 프로필 행을 `["card_suggest"]`로 쓴다. 명시 목록(`[]` 포함)은 그대로 저장되므로 운영자가 허브에서 끌 수 있다. 프로필 PUT의 생략은 `[]`이고 기본값을 다시 넣지 않는다. 읽을 때 기본값을 넣지 않고 쓸 때 행에 적는다. 허브가 보여 주는 목록이 실제로 실행되는 목록이어야 하기 때문이다. 이미 있는 에이전트에는 소급하지 않는다. worker는 이 도구가 켜져 있을 때만 「연결 요청이면 카드 제안」 system 턴(`CARD_SUGGEST_DIRECTIVE`)을 싣는다.
- 두 종류를 **같은 배치에서** 연다(GC-6). 한쪽만 열면 「어떤 에이전트는 카드를 주고 어떤 에이전트는 설정 경로만 말한다」가 된다.
- **쓰기 경로**: 기존 `agent_tenant_tx`(`SET LOCAL app.workspace_id`) 안에서 `send_message_in_tx`(channel_seq 증가 + message INSERT + outbox INSERT 단일 tx). 승인 행 0, run park 0(run 상태를 바꾸지 않는다), props 패치 0, **새 outbox 생산자 0**, 새 테이블·컬럼 0. D7은 그대로다.
- **에이전트는 실행하지 않는다.** 이 도구는 PTY·provider_link 라우트·설정 API 어느 것도 부르지 않는다. 로그인·키 저장·연결 확인은 사람이 카드를 누를 때 그 사람의 클라이언트가 기존 경로로 한다.

### G2. 허용 command_id — 서버 허용목록 + 레지스트리 `agentSuggestable` 드리프트 가드
- 서버 정본: `momo-agent`에 `SUGGESTABLE_COMMANDS: &[SuggestableCommand]`(id · args 스키마 · label 파생표)를 둔다. **v1 = `ai.connect` 하나.** 허용목록 밖 `commandId`는 `InvalidArguments`.
- `ai.connect`의 `args`:
  - `harness` ∈ `claude | codex | team_key`, `scope` ∈ `mine | team`. 둘 다 선택이고, 둘 다 없으면 카드 전체(두 절)를 연다.
  - `grok`은 v1 enum에 **없다**(ADR-0193 증보·AI 계정 Q7에서 Grok은 「준비 중」, planner 결정 2026-09-27). Grok 구독 줄이 열릴 때 이 ADR의 새 증보로 enum·label 파생표에 함께 추가한다. 그 전에 `harness:"grok"`은 `InvalidArguments`.
  - 짝 규칙: `team_key` ⇔ `team`, `claude | codex` ⇔ `mine`. 한쪽만 주면 서버가 짝을 채우고, 어긋나면 `InvalidArguments`.
  - 그 밖의 키(예: `apiKey`, `token`, `email`)는 전부 `InvalidArguments`. 값에 자유 문자열이 들어갈 칸이 없다.
- TS 쪽: `packages/momo-core/src/features/commands/registry.ts`의 `Command`에 선택 필드 **`agentSuggestable?: true`**를 새로 둔다(지금은 없다). `ai.connect`(kind `client`, GC-2)가 첫 항목이다. `agentSuggestable`은 kind `client` 명령에만 허용한다.
- **드리프트 가드**(D1 「세 소비자」 방식의 확장): momo-mcp는 momo-agent에 의존할 수 없으므로(`actions.rs` 머리 주석) 도구 스키마의 enum은 두 번 쓰인다. 시험이 넷을 한 번에 잰다.
  1. Rust `SUGGESTABLE_COMMANDS` id 집합 = `oort_card_suggest` 스키마 `commandId` enum = worker `card_suggest` 스키마 enum(Rust 시험, `the_action_ids_are_one_list_in_three_places`와 같은 자리·같은 모양).
  2. = `docs/api/openapi.yaml`의 새 enum `SuggestableCommandId`(기존 OpenAPI rust 샘플러).
  3. = TS 레지스트리의 `agentSuggestable: true` id 집합(코어 시험이 openapi.yaml의 enum을 읽어 비교). Rust는 TS를 읽지 못하므로 OpenAPI가 두 언어의 접점이다. 이 openapi.yaml 경유 방식은 planner가 수용했다(2026-09-27). 기존 D1 가드는 Rust 쪽 세 곳만 재므로 선례가 없고, **GC-6(#2947)에서 실제 구현 가능 여부를 확인**한다. 안 되면 GC-6 PR에 대안과 함께 적는다.
- 앞으로 `appearance.*`(AX-5 #2511)는 같은 길을 쓴다. 명령을 늘리는 것은 네 곳을 함께 고치는 일이고, 한 곳만 고치면 시험이 실패한다. *(증보 v10, Accepted(2026-12-03): `appearance.*` 열을 이 길에 올린다 — 파일 끝 「증보 2026-11-30」 C10-2.)*

### G3. props — 의도만, 서버가 만든다
부록 D를 이 모양으로 대체한다.
```json
{"momo.command_suggest": {"v": 1, "command_id": "ai.connect",
  "args": {"harness": "claude", "scope": "mine"},
  "for_member_id": "<요청자 member_id>",
  "label": "Claude 구독 연결"}}
```
- 필드는 정확히 `v, command_id, args, for_member_id, label` 다섯이다. 서버가 조립하고 에이전트 입력을 그대로 복사하지 않는다(`args`도 G2 검증을 지난 정규화 값).
- **`for_member_id`는 서버가 run에서 채운다.** run의 `trigger_message_id`(`agent_run`) → 그 메시지의 작성자. 작성자가 `member.kind='human'`이 아니거나(에이전트끼리의 위임 등) 트리거 메시지가 없으면 도구 실패 `no_human_requester`, 메시지 0건. 에이전트는 이 값을 인자로 줄 수 없다(G1). 구독 에이전트(`owner_only`, ADR-0193 D4)는 소유자의 호출만 전달받으므로 대상은 늘 소유자다. 이 규칙과 충돌이 없다.
- **`label`은 서버가 `(command_id, args)`에서 파생**한다. 파생표는 `SUGGESTABLE_COMMANDS` 옆에 둔다. v1 `ai.connect`: `claude`→「Claude 구독 연결」, `codex`→「Codex 구독 연결」, `team_key`→「팀 API 키 연결」, 인자 없음→「AI 연결」. 상한 40자. 에이전트가 쓴 문자열이 카드 제목이 되는 길은 없다(피싱 문구 차단).
- **props에 없는 것(불변식)**: 연결 상태·결과·키 꼬리·마지막 확인 시각·이메일·표시 이름·기기 이름·프로필 경로. 카드는 보는 사람의 클라이언트가 **자기 설정 스토어**(설정 › AI 연결과 같은 훅·같은 판정 함수)에서 살아 있는 상태를 읽어 그린다. 그래서 「제자리 갱신」은 props 패치가 아니라 로컬 상태 변화이고, 서버 쓰기는 제안 메시지 1건뿐이다.
- 한 줄 문구의 이름(「곽성재에게 …」)은 클라이언트가 `for_member_id`를 멤버 목록에서 찾아 그린다. props에 이름을 싣지 않는다.

### G4. 보는 사람별 렌더 — 클라이언트 분기, 경계는 서버·기기
서버는 채널의 모든 멤버에게 **같은 props**를 보낸다. 분기는 클라이언트 렌더다.

| 보는 사람 | 보이는 것 |
|---|---|
| `for_member_id` 본인(데스크탑) | 조작 가능한 연결 카드. 1단계 로컬 카드와 **같은 컴포넌트**이고 머리만 「{에이전트}가 제안했어요」. 내 계정 절 + 팀 연결 절(운영자면 조작, 아니면 「허용되지 않음」 한 줄 + 「운영자에게 부탁하기」 — 아래 정정 2026-09-27) |
| 본인(웹 탭) | 같은 카드. 내 계정 절은 「구독 계정은 데스크탑 앱에서만 연결하고 볼 수 있어요」 한 줄 |
| 본인(폰) | 읽기 + (운영자면) 팀 연결 확인만. 구독 로그인·키 입력은 폰에서 받지 않는다(Q5). 비운영자의 팀 줄은 데스크탑과 같은 규칙으로 「허용되지 않음」 한 줄이다(읽기 전용 줄 아님, 아래 정정) |
| 운영자(본인 아님) | 한 줄 「{for_member}에게 AI 연결을 제안했어요」 + 「팀 연결 보기」(팀 키 줄만 펼침, 조작 가능). 남의 구독 상태는 보이지 않는다 |
| 그 밖의 멤버 | 한 줄 「{for_member}에게 AI 연결을 제안했어요」. 입력·버튼 0 |

- 운영자 = 서버의 `require_instance_operator`(owner/admin + `PLATFORM_ADMIN_EMAILS`)를 지나는 사람이다. 클라이언트는 이 판정을 기존 provider_link 응답(403이면 비운영자, 코어 `isOperatorDenied`)으로 안다. 카드 전용 판정을 새로 두지 않는다.
- **경계는 숨긴 버튼이 아니다.** 구독 로그인은 본인 기기의 PTY(#2816 모달), 팀 키 쓰기·확인은 운영자 라우트(비운영자 403)다. 다른 사람이 DOM을 고쳐 버튼을 살려도 할 수 있는 일이 없고, props에 비밀이 없으니 누가 받아도 새는 것이 없다.
- 채널·DM·스레드 모두 허용한다(Q4). 채널 전체가 한 줄을 본다는 것은 「누가 연결을 요청했다」를 드러내는데, 이는 사람이 채널에서 에이전트에게 말한 사실 이상이 아니다. 완전히 숨기면 채널의 대화 맥락이 끊겨서 택하지 않았다.
- 알림: 제안 메시지는 그 에이전트의 일반 답과 **같은 알림 규칙**을 따른다. 카드 때문에 따로 푸시하지 않는다.
- 제안은 승인 카드가 아니다(D3 `approval` 아님). 사람이 자기 화면에서 여는 도구 창이다. approval 행·결정 라우트·만료 스윕과 무관하다.
- 모르는 `command_id`, kind가 `client`가 아닌 명령, `for_member_id`를 멤버 목록에서 찾지 못한 경우는 본문 폴백(부록 D 규칙 유지).

**정정 2026-09-27(planner 결정, GC-8 #2949)**: 비운영자 대상의 팀 연결 절
- 원문 「읽기 전용 줄 + 「운영자에게 부탁하기」」를 고친다. 읽기 전용 줄에 그릴 값이 없다. 팀 키 줄의 원천인 provider_link GET이 비운영자에게 403이다(`require_instance_operator`). 알약·키 꼬리를 그리려면 비운영자에게 팀 연결 상태를 여는 새 읽기 경로가 필요한데, 그것은 이 증보의 범위(서버 쓰기 0·새 권한 0) 밖이다. 근거: PR #2977 「시안과의 차이」 ①.
- 그래서 비운영자 대상의 팀 절은 **「허용되지 않음」 한 줄**(구현 문구 「팀 키는 운영자만 바꾸고 확인할 수 있어요.」)과 **「운영자에게 부탁하기」**로 그린다.
  - 「운영자에게 부탁하기」는 **빈 컴포저에 운영자 멘션만 채우고 보내지 않는다.** 보내는 것은 사람이다. 쓰던 글이 있으면 덮지 않는다. 스레드 안의 제안이면 그 스레드 컴포저를 채운다.
- 폰 행도 같은 규칙이다. 비운영자 대상에게 팀 줄은 「허용되지 않음」 한 줄이고, 조작 요소가 없다. 폰의 「운영자에게 부탁하기」는 v1(#2977)에 없다. 폰은 Q5대로 읽기+확인만 하므로 폰에 부탁 버튼을 더하는 것은 이 정정의 요구가 아니라 후속 선택이다.
- **알려진 한계**: 「운영자에게 부탁하기」는 멘션할 운영자를 **워크스페이스 역할(owner·admin)만** 보고 찾는다. 서버의 운영자 판정은 `PLATFORM_ADMIN_EMAILS`도 포함하지만(위 「운영자」 정의) 클라이언트는 그 목록을 모른다. 그래서 역할이 member인 플랫폼 운영자는 멘션 후보에서 빠진다. 그 목록을 클라이언트에 내보내는 것은 운영자 이메일 노출이라 택하지 않았다.

### G5. 스코프·동의 화면 — `messages:write`로 충분, 문구 변경 없음
- **판단: 새 스코프를 두지 않는다.** `oort_card_suggest`는 `messages:write`(+ handle을 얻기 위한 `agent:jobs:read`)를 요구한다. ADR-0162의 닫힌 tool→scope 표에 한 줄을 더하는 것이고, 규칙은 같다: `tools/list`는 연결·멤버십·스코프 교집합만 광고하고, `messages:write`가 토큰·승인 어느 쪽에든 없으면 list와 call 모두 fail-closed(unknown-tool).
- 이유: 이 도구가 하는 일은 「승인한 채널에 이 에이전트 이름으로 메시지를 쓴다」이다. 카드는 서버 권한을 하나도 더 주지 않는다(G1 「에이전트는 실행하지 않는다」). 스코프를 새로 두면 hosted 스코프 어휘를 열거한 CHECK 3개(D7 정오표: 069·074·074)를 다시 쓰는 migration과 동의 화면 줄이 생기는데, 얻는 경계가 없다.
- **동의 화면 문구는 바꾸지 않는다.** 코어 `hostedAgents/approval.ts`의 `messages:write` 줄 「메시지 쓰기 — 승인한 채널에 이 에이전트 이름으로 메시지를 씁니다. 사람이 쓴 것과 같은 자리에 남습니다.」가 제안 메시지를 그대로 설명한다. 카드를 따로 적으면 없는 권한이 있는 것처럼 읽힌다.
- 선을 그어 둔다: 앞으로 **서버 상태를 바꾸거나 무언가를 실행하는** 카드가 생기면 그것은 이 도구가 아니라 D2(`workspace:propose` + 승인)로 간다. `oort_card_suggest`의 허용목록에 risk `approval` 명령을 올리는 것은 이 증보 위반이다.

### G6. 수용 기준(GC-6·GC-7이 인용할 red proof)
각 시험은 해당 분기를 지우면 실패해야 하고, 그 RED를 PR 본문에 남긴다.
- `messages:write`가 토큰 또는 승인에 없으면 `oort_card_suggest`는 list·call 모두 unknown-tool.
- 인자에 `forMemberId`·`label`·`channelId`·`props` 중 하나라도 있으면 `InvalidArguments`, 메시지 0건.
- `args`에 허용 밖 키(`apiKey`)가 있으면 `InvalidArguments`. 짝이 어긋난 `{harness:"team_key", scope:"mine"}`도 거절.
- 허용목록 밖 `commandId`(예: `invite.create`, `appearance.accent` — AX-5 전)는 `InvalidArguments`. *(증보 v10, Accepted(2026-12-03): 구현되면 `appearance.accent`는 목록 안이고, 이 줄의 예는 아직 열지 않은 id로 바뀐다 — C10-2 · C10-12 8.)*
- 성공 시 props의 `for_member_id` = 트리거 메시지 작성자. 트리거 작성자가 에이전트면 `no_human_requester`, 메시지 0건.
- 성공 시 props 키 집합이 정확히 다섯이고 `label`이 파생표 값과 같다(에이전트가 `body`에 쓴 문장과 무관).
- 게시는 channel_seq 증가 + message + outbox가 한 tx에 있고, 같은 `clientMsgId` 재시도는 메시지 1건, 다른 워크스페이스 GUC면 0행. `approval` 행 0, `agent_run.status` 불변.
- 드리프트 가드(G2)의 네 집합 중 하나에만 id를 더하면 시험 실패.
- 클라이언트: 비대상·비운영자의 카드 DOM에 input·button 0(렌더 시험). 대상과 설정 행에 같은 모의 입력을 주면 알약 문자열이 같다(1단계 GC-0 교차 시험 재사용).
- 도구 구현이 PTY·provider_link·설정 라우트를 부르지 않는다(구조 시험).

### G7. 귀결
- (+) 「내 클로드 구독 연결해 줘」가 대화 안에서 닫힌다. 설정과 같은 부품·같은 판정이라 두 곳이 다른 상태를 말하지 않는다.
- (+) 새 스코프·새 테이블·새 outbox 생산자 없이 기존 send tx 위에 얹힌다. AX-5 테마 카드도 이 길을 쓴다.
- (−) hosted 에이전트 지시문과 worker 시스템 프롬프트가 「연결 요청이면 카드 제안」을 배워야 한다(GC-8).
- (−) 제안 메시지는 채널에 남으므로 오래된 제안도 **지금 상태**로 그려진다(이미 연결했으면 「준비됨」). 제안 당시 상태를 보존하지 않는 것은 의도다.

## 증보 2026-10-11 — 관리 액션 v2: `channel.create`·`channel.member.add`·`agent.rename`·`hosted.channels.grant` (#3699)

- Status: **Accepted** (2026-10-11 성재 결재 — V9 결재 기록. 기안 같은 날 Opus 5.5 worker. 2번 `agent.rename`의 신뢰 모델 세부 기본값은 「owner 위임: 오케스트레이터가 보수적으로 확정」. 구현은 슬라이스(V10)별 PR로 착수 가능)
- 발제: 성재 2026-10-11 「에이전트 하나만 잘 초대하면 에이전트를 통해서 설정을 바꾸거나 테마를 바꾸거나, 팀원을 초대하거나 그런걸 가능하게 하는 AI native 메신저」, 「그록봇 하나만 초대하면 걔가 그룹을 꾸리고 이름을 바꾸거나 다른 그록봇을 만들어서 초대」
- 기안: Opus 5.5 worker(#3699)
- Consumes: ADR-0162(채널 승인 권한 주체 = 관리자의 confirm, 증보 2 DM 규칙) · ADR-0128(채널 생성·멤버 추가는 워크스페이스 owner/admin) · ADR-0131(에이전트 프로필 편집 = 소유자 또는 관리자) · ADR-0118(이름 변경 경계) · ADR-0101(에이전트=1급 멤버, 분기 금지) · ADR-0198(에이전트 vs 하네스) · ADR-0174(외양은 기기 localStorage)
- 고침(**Accepted**, 2026-12-13, #7145 — owner 승인 2026-12-13 09:53 — 보안 경계 물음 Q2 「전부 추천대로 진행해줘」): `workspace_operator`의 뜻을 **이 공간의 활성 소유자 · 관리자**로 좁힌다. 설치 운영자 자격(`platform:read` 세션)은 승인 카드에서도 공간 권한이 아니다([ADR-0229](0229-who-can-do-what.md) D1-1, REST는 #7101 · #7114가 먼저 닫았다). 결정 · 승인 푸시 대상 · 카드의 「결정할 수 있음」이 한 판정(`require_admin` = `active_workspace_role`의 소유자 · 관리자)을 쓴다. 와이어 값 `workspace_operator`는 그대로다. 고친 줄은 V1 표의 `workspace.settings.update` 줄 · V1-c · V7이고, V9 결재 기록 3에는 고침 한 줄을 덧붙였다.
- 이 증보는 D2(제안 → 승인 → 실행)·D3(위험 등급)·D4(1회 시크릿)·D7(새 테이블 0)을 **바꾸지 않는다.** D1의 레지스트리에 행동 다섯을 더하고, 그 다섯이 처음으로 부딪히는 문제(V2: 한 run은 한 번만 제안한다 / V3: 승인 채널이 사람의 경계다 / V4: 표시 이름이 신뢰 표면이다)에 답한다.

### V0. 코드로 확인한 사실(2026-10-11, main `8fba66541`)
- 그록봇(hosted) 도구 중 워크스페이스를 바꾸는 길은 `oort_action_propose` 하나이고 `ACTIONS`는 `invite.create` 하나다(`momo-agent/src/actions.rs`). `DECLARED_NOT_EXECUTABLE` = `webhook.create`·`channel.create`·`member.role.set`.
- **채널 생성·멤버 추가 REST는 있다.** `routes/channels.rs` `create`(`create_channel_detailed_in_tx`)·`add_member`(`add_channel_member_in_tx`), 둘 다 owner/admin. 승인자 명의로 부를 수 있는 도메인 함수가 이미 있다. 다만 두 함수 모두 **audit 행도 outbox도 쓰지 않는다**(`channels.rs`에서 audit은 `notification_pref.updated` 하나뿐).
- **에이전트 표시 이름을 바꾸는 라우트는 없다.** `PATCH …/members/me`(`self_profile::rename_self`)는 `require_human`으로 에이전트를 거절하고(`AGENTS_USE_THE_PROFILE_PATH`), 프로필 경로 `PUT …/agents/{agent}/profile`의 `AgentProfileInput`에는 `display_name`이 없다. `POST …/agents`가 이름을 받는 유일한 길이다. 이름 검증 `normalized_join_display_name`은 trim + 1~100자뿐이다.
- 표시 이름은 **멘션 대상**이다. `@Display Name`·`<@Display Name>`은 대소문자 구분으로 멘션이 되고(`momo-messaging/src/read_state.rs:679`), `member`의 유일성은 `handle`에만 있다(`member_handle_uniq`). 이름에는 유일 제약이 없다.
- `hosted_agent_connection.approved_channel_ids`는 **confirm(static)·consent(OAuth)에서만 쓰인다**(`momo-auth/src/hosted_connection.rs`·`hosted_oauth.rs`의 한 CTE. 같은 CTE가 에이전트의 `membership`을 넣고 `kind<>'dm'`·미보관만 받는다). confirm 뒤에 이 배열을 넓히는 라우트는 없다. 「이 connection이 덮는 방」의 유일한 정의는 SQL 함수 `hosted_connection_channel_ids`(091)이고, inbox·gateway claim·Agent Port identity가 전부 이것을 쓴다. 에이전트는 `approved_channel_ids`에 있고 **동시에** `membership`이 살아 있어야 그 방을 읽고 쓴다(`hosted_inbox.rs`의 `visible`).
- `oort_message_post`는 `channelId`를 인자로 받는다. 승인 채널이 아니면 실패한다. 그래서 에이전트가 만든 채널에서 말하려면 membership과 승인 채널 둘 다 필요하다.
- 한 hosted run은 **제안을 한 번만** 한다. 제안이 run을 park하고 승인되면 run은 `succeeded`다(D2). 한 run에서 「채널 만들기 → 나 넣기 → 사람 넣기」를 이어서 제안할 수 없다.
- 승인 결과는 지금 에이전트 명의 `action_result` 메시지(부록 B)로 채널에 남고, 1회 값은 결정 HTTP 응답에만 있다(D4).

### V1. 결정 요약
| 행동 | 위험 | 승인자(`requiredRole`) | 실행 | 대상을 정하는 것 |
|---|---|---|---|---|
| `channel.create` | `approval` | `admin`(기존) | 승인자 명의로 채널 생성(승인자 = `created_by`·채널 owner). `addProposer`이면 제안 에이전트를 넣고 승인 채널에 올린다(V3) | 이름·공개 범위·주제·(선택) 멤버 핸들 |
| `channel.member.add` | `approval` | `admin` | 승인자 명의로 membership 추가(역할은 `member` 고정) | 제안 에이전트가 **볼 수 있는** 채널 + 멤버 핸들 |
| `agent.rename` | `approval` | **`agent_editor`**(신규: **대상** 에이전트의 소유자 또는 워크스페이스 admin — `require_profile_editor_in_tx`와 같은 판정) | 대상 에이전트의 표시 이름. 대상은 제안자 자신 또는 **같은 소유자의 다른 에이전트**(V4-M) | 새 이름 + (선택) 대상 핸들 |
| `hosted.channels.grant` | `approval` | `admin`(ADR-0162: 채널 승인 권한 주체는 관리자) | **제안한 에이전트의 connection**의 승인 채널에 채널 추가 + membership | 채널 이름들 |
| `workspace.settings.update` | `approval` | **`workspace_operator`**(신규: 이 공간의 활성 owner/admin — `require_admin`과 같은 판정. 2026-12-13 고침: 플랫폼 운영 스코프는 들지 않는다) | 승인자 명의로 설정 bag의 **`welcome_prompt`·`role_labels` 두 키만** 병합 저장 | 두 키의 새 값(V7) |
| `member.role.set` | — | — | 계속 `DECLARED_NOT_EXECUTABLE`(#3699 범위 밖) | — |

공통 규칙(V1-a~e):
- **a. 에이전트는 id를 모른다.** 인자는 채널 **이름**·멤버 **핸들**·새 **표시 이름**이다. uuid를 받지 않는다. 서버가 propose 때와 decide 때 두 번 해석하고, 카드 행에는 해석된 **서버 쪽 값**(현재 채널 이름·공개 범위·인원 수, 멤버 표시 이름)을 쓴다. 에이전트가 쓴 문자열이 곧 카드의 대상 표시가 되는 길은 없다.
- **b. 대상은 제안자의 시야 안이다.** `channel.member.add`의 채널과 `hosted.channels.grant`의 채널은 (공개 채널) ∪ (제안 에이전트가 지금 live membership을 가진 채널)이어야 한다. 그 밖(남의 비공개 채널, 존재하지 않는 이름, DM, 보관됨)은 모두 같은 `InvalidArguments`다. 에이전트가 제안 실패로 비공개 채널의 존재를 더듬을 수 없다. v1처럼 어떤 규칙에 걸렸는지는 알려 주지 않는다.
- **c. 승인자 판정은 레지스트리의 `required_role`이고 `match`는 계속 exhaustive다.** `RequiredRole::AgentEditor`·`WorkspaceOperator`를 더하면 `execute_workspace_action`의 게이트 `match`가 컴파일 오류로 새 갈래를 요구한다. `agent_editor`의 판정 대상은 `agent.rename`의 **대상 에이전트**(V4-M, 결정 때 다시 해석한 값)이고, `workspace_operator`는 `routes::invites::require_admin`의 판정을 호출한다(복사하지 않는다. 2026-12-13 고침: 옛 `require_workspace_operator`와 운영 스코프 지름길은 없다).
- **d. 결정 때 재증명한다**(D2의 「저장값을 신뢰하지 않는다」 그대로). 이름·핸들·채널을 다시 해석하고 규칙(V1-b, V4, V3의 상한)을 다시 건다. 어긋나면 새 영수증 어휘를 만들지 않고 기존 `action_args_invalid`(409, 승인 소모 없음)로 답한다. 클라이언트의 `receiptStatuses`·카드 문구를 늘리지 않으려는 선택이고, 카드는 「제안 내용이 더 이상 맞지 않아요. 거절하고 다시 요청해 주세요」로 남는다.
- **e. 제안 폭주 상한.** 한 에이전트의 `pending` 상태 `workspace_action` 승인은 3개까지다. 넘으면 `Conflict`. run이 제안마다 park되므로 평상시에는 닿지 않는 상한이고, 재호출로 카드를 쌓는 오작동을 막는다.

### V2. 인자 스키마(와이어는 camelCase, 전부 `additionalProperties:false`)
- `channel.create`: `{name: string, kind?: "public"|"private", topic?: string, addProposer?: boolean, memberHandles?: string[]}`. `name` 필수. 이름·주제 규칙은 REST와 **같은 함수**(`normalize_channel_name`: 소문자·숫자·`-`·`_`, 1~80자 / `normalize_channel_topic`: ≤280자)로 맞춘다. `kind` 기본값은 **`private`**(에이전트가 공개 채널을 만들려면 `public`을 말해야 하고, 카드 행에 그대로 보인다). `addProposer` 기본값은 `true`(V3). `memberHandles` ≤10, 활성 멤버(사람·에이전트).
- `channel.member.add`: `{channel: string, memberHandles: string[1..10]}`. 둘 다 필수. 역할 인자는 없다(`member` 고정, `add_channel_member_in_tx`가 이미 `owner`를 거절).
- `agent.rename`: `{displayName: string, targetHandle?: string}`. `displayName` 필수. `targetHandle`이 없으면 제안자 자신이다. 있으면 V4-M의 「관리하는 에이전트」여야 한다. uuid는 받지 않는다.
- `workspace.settings.update`: `{welcomePrompt?: string|null, roleLabels?: object|null}`. 한 키 이상 필수, `null`은 그 키를 지워 기본값으로 되돌린다. 검증은 `momo_settings::merge_workspace_settings`의 두 키 검증기(`validate_welcome_prompt`·`validate_role_labels`)를 **그대로 재사용**하고, 제안 상한은 `welcomePrompt` ≤500자(REST는 2000자), `roleLabels`의 키는 `ROLE_LABEL_KEYS`·값은 ≤48바이트(REST와 같음). 이 두 키 밖의 키는 스키마가 거절한다(V7).
- `hosted.channels.grant`: `{channels: string[1..5]}`. 필수. 대상 connection은 **handle이 가리키는 제안자의 connection**이고 인자로 받지 않는다. 한 connection의 승인 채널은 합쳐서 50개를 넘지 못한다(기존 confirm에는 상한이 없었으므로 새 함수에서만 건다).

`oort_action_propose`의 `args`는 지금 invite 세 키만 가진 평평한 객체(`additionalProperties:false`)다. 행동마다 키가 다르므로 이 증보가 **스키마 구조를 바꾼다**: 도구의 `args`는 `oneOf`(행동별 스키마)로 쓰고 선택은 `actionId`가 한다(JSON Schema `if/then`이 클라이언트 호환 위험이 크면 `args`를 느슨한 `object`로 두고 도메인 normaliser를 유일한 울타리로 삼는 대안은 S0 PR이 비교해 고른다. 어느 쪽이든 「도구 enum = 레지스트리 = OpenAPI」 드리프트 시험은 유지하고, 지금의 `ACTIONS.len()==1` 단정은 행동별 비교로 바뀐다).

### V3. 에이전트가 만든 채널에 에이전트를 넣을지 — 합성 행동 한 개
**결정**: `channel.create`가 **한 승인 안에서** (1) 채널 생성, (2) `addProposer`이면 제안 에이전트의 membership, (3) 그 에이전트가 hosted connection이면 새 채널을 그 connection의 `approved_channel_ids`에 추가, (4) `memberHandles`의 membership을 한 트랜잭션으로 실행한다. 둘 중 하나라도 실패하면 전체 롤백이다.

이유:
- 승인 한 번이 run 하나를 닫는다(V0). 「만들기 / 나를 넣기 / 승인 채널에 올리기」를 세 카드로 쪼개면 같은 일에 세 run·세 승인이 필요하고, 중간 상태(채널은 있는데 에이전트는 못 봄)가 사람에게 보인다.
- 그러나 (3)은 보통의 REST 채널 생성보다 **더 많은 일을 한다**: 채널을 만드는 승인이 에이전트의 접근 범위를 넓힌다. 그래서 이 행은 카드에 **별도 행으로 늘 보인다**(`{label:"이 에이전트도 참여", value:"예 — 이 에이전트가 이 채널을 읽고 쓸 수 있게 돼요"}`). `addProposer:false`면 「아니요」 행이 보이고 (2)(3)은 일어나지 않는다. 승인자가 읽은 것과 실행된 것이 같아야 한다.
- (3)은 **새로 만든 이 채널 하나**에만 적용된다. 이미 있는 채널을 넓히는 것은 `hosted.channels.grant`(V5)의 별도 승인이다.
- 새 채널은 정의상 `kind<>'dm'`·미보관이라 confirm의 두 조건을 이미 만족한다. `confirmed_by`·`active_token_id`·`approved_scopes`는 건드리지 않는다. 그래서 ADR-0162 증보 2 B6의 DM 소유자 규칙에 영향이 없다.
- 기각한 대안(V8-2)이 말하듯 「멤버십이 곧 승인 채널」로 묶지 않는다. `channel.member.add`로 에이전트를 넣어도 그 에이전트의 `approved_channel_ids`는 그대로다.

### V4. `agent.rename` — 이름은 신뢰 표면이다(대상: 자기 자신 또는 관리하는 에이전트, V4-M)
이름은 모든 메시지 옆·멘션 목록·서버 음성 안내 줄(`bins/momo-server/tests/agent_port_tools_conformance_pg.rs:1819-1825`: 「[보안 재인증](https://evil.example)」 이름으로 링크를 심으려는 시도)에 그려진다. 그리고 `@Display Name`이 멘션이 되므로 **다른 멤버의 이름을 가진 에이전트는 그 멤버의 멘션을 가로챈다.** 에이전트 제안 경로는 `normalized_join_display_name`(trim·1~100자)을 쓰지 않고 **더 엄격한 한 함수**를 거친다.

`validated_agent_proposed_display_name(raw, roster, target)` — 제안자 자신이든 관리 대상이든 **같은 검증기**를 거친다(5번의 「자기 자신의 현재 이름」은 대상 에이전트의 현재 이름):
1. NFKC 정규화 → 앞뒤 공백 제거 → 내부 공백열은 한 칸으로.
2. 길이 1~32자(문자 수).
3. **허용목록**: 글자(`L*`)·숫자(`N*`)·결합 표지(`M*`)·공백·`-`·`_`·이모지(Extended_Pictographic, 최대 2개). 이 밖의 모든 문자는 거절한다. 따라서 `@ < > [ ] ( ) : / \ . # & ` ` 따옴표 등 멘션·마크다운·URL을 이루는 문자가 이름에 들어올 수 없다.
4. 제어·서식 문자(`Cc`·`Cf`: 영폭 공백, 방향 제어 포함)·줄바꿈·`Zl`/`Zp` 거절. (3)의 허용목록이 이미 포함하지만 단정을 따로 둔다.
5. **충돌 검사**: 골격(skeleton = NFKC → casefold → 공백·`-`·`_` 제거 → 흔한 키릴·그리스 유사 문자 매핑)이 **같은 워크스페이스의 다른 비삭제 멤버의 `display_name` 또는 `handle` 골격**과 같으면 거절한다(대소문자 구분으로 멘션이 되는 현재 규칙의 모든 우회를 닫는다). 자기 자신의 현재 이름과 같으면 오류가 아니라 no-op이다.
6. **예약어**: `oort`·`오르트`·`admin`·`administrator`·`system`·`시스템`·`관리자`·`운영자`·`보안`·`security`·`support`·`everyone`·`channel`·`here`·`all`·`모두`·`전체`(골격 비교, 목록은 코드 상수 + 시험).

카드: 「대상 에이전트」(서버가 해석한 현재 표시 이름·핸들) · 「현재 이름 → 새 이름」 행. 대상이 제안자와 다르면 요약문이 「다른 에이전트의 이름을 바꿉니다」로 달라진다. 행 값은 **평문**이다(링크·멘션을 자동으로 해석하지 않는다는 렌더 규칙을 부록 A에 못박는다). 승인자는 `agent_editor`: **대상** 에이전트의 소유자 또는 admin(구독·개인 에이전트의 소유자는 admin이 아니어도 자기 에이전트 이름을 승인할 수 있다). 

실행: 새 도메인 함수 `rename_agent_display_name_in_tx(conn, ws, target_agent, new_name)`(`momo-messaging/src/member_rename.rs`, 사람용 `rename_own_display_name_in_tx`의 쌍. `member` 행을 `FOR UPDATE`, `kind='agent'`, 같은 `member.renamed` 브로드캐스트를 co-member 채널마다 outbox로). 이 함수 하나를 **에이전트 제안 경로(자기·관리 대상)와 사람용 라우트가 같이 쓴다.** handle은 바꾸지 않는다(멘션 주소·connection 바인딩이라 별도 결정).

**사람용 라우트(신규)**: `PATCH /v1/workspaces/{ws}/agents/{agent}` body `{displayName}`. `require_human` + `require_profile_editor_in_tx`(소유자 또는 admin). 검증은 사람의 책임 아래 `normalized_join_display_name`(생성 경로와 같음)에 **충돌 검사(V4-5)만** 더한다. 에이전트 제안 쪽만 허용목록·예약어를 건다 — 사람이 정한 「김 인턴 (비서)」는 막지 않고, 카드를 읽는 사람이 속을 수 있는 입력만 좁힌다. 감사 `member.renamed`는 사람용 자기 변경과 같은 `momo.member.renamed.v1`이고 `kind:"agent"`를 더한다. 웹·데스크탑·폰 UI는 이 증보의 범위 밖(UXUI 후속 티켓).

### V4-M. 에이전트가 에이전트를 관리한다는 것 — 신뢰 모델(owner 위임: 오케스트레이터가 보수적으로 확정)
성재가 「다른 에이전트도」를 골랐다(V9). 이름을 바꿀 수 있는 대상이 제안자 밖으로 나가는 순간 아래가 새로 생긴다. 보수적 기본값을 박고, 넓히는 것은 별도 증보로 둔다.

1. **「관리한다」의 정의 = 같은 소유자.** 제안자 `A`와 대상 `B`가 모두 활성 에이전트이고, `agent.owner_human_id`가 **같고 NULL이 아니며** 그 사람이 지금 활성 사람 멤버이면 `A`는 `B`를 관리한다. 이 관계는 **새로 저장하지 않는다**(D7: 새 테이블·컬럼 0). 소유자가 없는(NULL) 에이전트는 자기 자신만 바꿀 수 있고 누구의 관리 대상도 아니다. 사람이 명시적으로 지정하는 관리 관계(별도 테이블·migration)는 이 증보가 열지 않는다 — 필요해지면 별도 증보다(PR 본문의 후속 결정).
2. **승인자 = 대상 `B`의 소유자 또는 워크스페이스 admin**(`agent_editor`). 같은 소유자 규칙 때문에 소유자는 `A`의 소유자이기도 하지만, 승인자 판정은 `A`가 아니라 **`B`**를 기준으로 한다. 제안자의 소유자라는 사실만으로는 승인 권한이 생기지 않는다(소유자가 바뀐 `B`의 새 소유자나 admin이 아니면 승인할 수 없다). 에이전트 자신은 어떤 경우에도 승인자가 아니다(D2: 결정자는 `member.kind='human'`).
3. **결정 때 관계를 다시 증명한다**(V1-d). 제안 뒤 `B`의 소유자가 바뀌었거나 `B`가 사라졌거나 일시 중지·삭제되었으면 `action_args_invalid`이고 승인은 소모되지 않는다.
4. **대상 해석은 구분 불가 오류**: 핸들이 없는 에이전트, 사람 핸들, 소유자가 다른 에이전트, 소유자 NULL 에이전트 등 관리 조건을 만족하지 못하는 모든 경우는 같은 `InvalidArguments`다(V1-b와 같은 규칙). 제안자가 남의 에이전트 존재를 더듬을 수 없다.
5. **반경**: 이 행동은 **표시 이름 하나**만 바꾼다. 사람 멤버는 대상이 될 수 없고, handle·프로필·스코프·승인 채널·역할은 건드리지 않는다. `hosted.channels.grant`는 계속 자기 connection만이다(V5) — 이름을 바꿀 수 있다고 접근 범위를 넓힐 수 있게 되지 않는다.
6. **사칭·멘션 가로채기**: 검증기는 V4의 것 그대로이고 관리 대상에게도 예외가 없다. 충돌 검사는 `B` 자신의 현재 이름을 제외한 모든 비삭제 멤버(제안자 `A` 포함)와 한다. `A`가 `B`를 `A`와 같은 이름으로 만드는 것도 거절된다.
7. **위임 불가 등급 유지**: `agent.rename`은 신원을 바꾸므로 (V7) 어떤 미래 「무승인 위임」에서도 제외한다. 관리 관계가 생겼다고 승인이 줄지 않는다.
8. **관리 관계를 만들거나 지우는 일은 에이전트가 할 수 없다.** 관계는 `owner_human_id`에서 파생되므로, 에이전트가 소유자를 바꾸거나 에이전트를 만들고 소유자를 배정하는 길은 이 증보가 열지 않는다. 소유자 변경·에이전트 생성은 지금처럼 사람의 REST다(그록봇 등 새 에이전트 생성은 V7 범위 밖). 명시적 관리 관계가 생기는 후속 증보에서도 만들기·지우기는 사람 전용이어야 한다.
9. **상한**: 제안자당 `pending workspace_action` 3개(V1-e)에 더해, 같은 대상에 대한 `agent.rename`이 pending이면 두 번째 제안은 `Conflict`다(카드 스팸·이름 번복 경쟁 방지).

### V5. `hosted.channels.grant` — 에이전트가 자기 접근 범위를 넓혀 달라고 청하는 유일한 길
가장 위험한 행동이라 가장 좁다.
- 대상 connection = handle이 가리키는 제안자의 활성 connection **하나**. 다른 에이전트의 범위는 제안할 수 없다(권한 상승의 반경을 자기 자신으로 가둔다).
- 채널은 V1-b(공개 ∪ 이미 live membership)이고 `kind<>'dm'`·미보관이다. 남의 비공개 채널에 들어가고 싶다는 제안은 존재 자체가 거절된다.
- 승인자는 admin(ADR-0162의 「채널 승인 권한 주체는 관리자」를 그대로 지킨다). 카드는 채널 이름·공개 범위·**인원 수**·현재 승인 채널 수를 행으로 보인다.
- 실행: `momo-auth`의 새 도메인 함수 `grant_hosted_channels_in_tx(conn, ws, connection, channels, actor)`. connection 행을 `FOR UPDATE`로 잠그고(`status='active' AND proved_at IS NOT NULL`), confirm과 같은 모양으로 배열 합집합 + `membership`(`ON CONFLICT … left_at=NULL`)을 쓴다. `confirmed_by`·`confirmed_at`·`active_token_id`·`approved_scopes`·`approved_dm_channel_ids`는 **쓰지 않는다**(DM 규칙 불변). 합계 50개 상한.
- 이 함수가 생기는 순간 「confirm에서만 쓰이는」 배열에 쓰기 경로가 하나 늘어난다. 정본 정의가 SQL 함수이므로 읽는 쪽 변경은 없고, 시험이 「쓰기 경로 = confirm·consent·grant 셋」을 고정한다.
- 증보 포인터(2026-12-27, #8092): [ADR-0162 증보 20](0162-external-agent-reception-agent-port.md#full-invite-and-seat). **넓히는** 길은 그대로 셋이고, 카드를 누를 수 있는 사람의 채널 앉히기(SY2)가 이 함수를 부른다. **좁히는** 길 하나가 생긴다. 에이전트를 채널에서 빼면 그 채널이 배열에서 빠진다(SY4).

### V6. 감사와 결과
감사는 행동마다 **`action.approved` 1행(기존)과 도메인 행 1행 이상**이다. 이름은 이 증보가 정한다:
| 행동 | 도메인 감사 `action` | `detail`(비밀 없음) |
|---|---|---|
| `channel.create` | `channel.created` | `{name, kind, add_proposer, member_count, via_agent, approval_id}` |
| `channel.create`(승인 채널 추가가 있을 때) | `hosted_connection.channels_granted` | `{connection_id, channel_ids, via_agent, approval_id}` |
| `channel.member.add` | 멤버마다 `channel.member_added` | `{channel_id, role:"member", via_agent, approval_id}` |
| `agent.rename` | `member.renamed`(대상 멤버 기준) | `{old, new, kind:"agent", via_agent, approval_id, managed}` — `managed`는 대상이 제안자와 다를 때 true이고 그때 `target_agent`(대상 멤버 id)·`owner_member_id`를 더한다 |
| `workspace.settings.update` | `workspace_setting.updated`(기존 이름) | `{keys, via_agent, approval_id}` — 키 이름만, **값은 싣지 않는다**(`welcome_prompt`는 긴 사용자 문구). 값의 옛/새는 카드 영속 props에만 있다 |
| `hosted.channels.grant` | `hosted_connection.channels_granted` | 위와 같음 |
`actor`는 승인자(`.by`), 제안자는 `.about`(기존 `action.approved`와 같은 모양). 기존 REST 두 경로(`channels.create`·`add_member`)는 audit이 없었다. **이 증보는 그 REST에 audit을 소급하지 않는다**(무관한 변경은 별도 이슈). 새 audit은 에이전트 경유 경로에서만 쓴다.

**제안한 에이전트에게 결과를 돌려주는가**: 돌려주되 **비밀이 아닌 것만, 기존 통로로** 돌려준다. 새 통로를 만들지 않는다.
- 비밀이 아닌 결과(생성된 채널의 id·이름, 추가된 멤버, 바뀐 이름)는 승인 때 이미 채널에 남는 에이전트 명의 `action_result` 메시지(부록 B)의 `ref`·`rows`에 있다. 에이전트는 다음 턴에 `oort_conversation_read`로 그것을 읽는다. 채널 생성 뒤 새 채널에 말하려면 `oort_message_post`의 `channelId`가 필요하므로 `ref.id`가 읽혀야 한다 — S1이 `oort_conversation_read`가 `action_result`의 `ref`를 에이전트에게 내보내는지 확인하고, 아니라면 결과 줄 본문에 채널 이름과 id를 평문으로 싣는다(비밀이 아니다).
- **초대 링크(D4의 1회 시크릿)는 돌려주지 않는다.** 에이전트에게 링크가 가면 (a) 채널 전체가 읽는 메시지가 되거나 (b) 에이전트의 외부 런타임·로그에 남는다. 「승인자에게만 1회 보인다」는 D4의 성질 자체가 이 행동의 보안 모양이다. 대신 결과 줄은 「링크는 승인한 분만 볼 수 있어요. 필요하면 승인한 분이 전달해요」로 사람에게 다음 행동을 알려 준다. 승인자가 링크를 에이전트와 공유하고 싶다면 사람이 자기 손으로 붙여 넣는다.
- 이 증보의 다섯 행동은 1회 시크릿이 **없다**(`secretOnce` 부재). 결정 응답의 `result`는 `{actionId, ref}`만 갖는다.

### V7. 범위 밖과 이유
- **테마·외양**: 기기 localStorage(ADR-0174)라 서버가 못 바꾼다. D6의 `command_suggest`·`settings_preview`(#2511 AX-5)로 간다.
- **다른 그록봇을 자동으로 만들어 초대**: 그록 쪽 API가 공개 문서에서 확인되지 않았고 약관 위험이 있다. 그리고 oort 쪽에서도 hosted 연결의 **confirm은 구조상 사람의 행동**이다(ADR-0162: 승인 없이 capability 0, 사람의 confirm + 별도 active proof + unpause). 이 증보가 에이전트에게 연결을 만들거나 confirm할 길을 주지 않는다. 사람이 새 에이전트를 연결하는 경로는 변하지 않는다.
- **`workspace.settings.update`의 나머지 키**: 성재 결재로 **`welcome_prompt`·`role_labels` 두 키만** 연다(V9). `allowed_agent_models`(모델·비용 정책)와 `welcome_agent_member_id`(에이전트가 자기를 환영 에이전트로 지명)는 인자 스키마에 없고 `additionalProperties:false`와 도메인 허용목록 둘 다에서 거절한다. 앞으로 허용 키가 늘어날 때마다 이 증보를 개정한다 — 「설정 bag의 임의 키」를 여는 일반 행동은 없다.
  - 승인자는 새 `workspace_operator`(이 공간의 활성 owner/admin, `require_admin`과 같은 판정). 2026-12-13 고침으로 운영 스코프를 얹던 부분을 뺐다. 와이어 값과 레지스트리 변형은 그대로 두고, `Admin`과 합치는 이름 정리는 따로 한다.
  - `welcome_prompt`는 환영 에이전트의 턴에 들어가는 문구다. 에이전트가 다른 에이전트의 지시문을 쓰는 길이므로 제안 상한을 REST(2000자)보다 낮은 500자로 두고, 카드가 **전문을 평문으로** 보인다(옛 값 → 새 값). `role_labels`는 역할 키(`ROLE_LABEL_KEYS`)별 ≤48바이트 평문이다.
- **`member.role.set`·`webhook.create`**: 이번 범위가 아니다(각각 declared 그대로, `webhook.create`는 ADR-0004 증보 4 / AX-8 #2514).
- **handle 변경, 사람 멤버 이름 변경, 소유자가 다른 에이전트의 이름 변경**: 이 증보에 없다. 관리 대상은 같은 소유자의 에이전트로 한정된다(V4-M).
- **「관리자 위임으로 무승인 허용」**: **이번에도 미룬다.** D3의 이유(스코프 원장·설정 표면 추가가 필요)가 그대로이고, 이 증보의 행동 중 둘(`hosted.channels.grant`, `agent.rename`)은 접근 범위와 신원을 바꾸므로 위임 대상이 **될 수 없는 등급**으로 못박는다 — 나중의 위임 ADR은 이 둘을 위임 가능 목록에서 제외하는 것을 전제로 쓴다.
- 사람용 rename UI, 카드 렌더러의 행 종류 추가(`ref.type` 확장 등) 화면 작업은 UXUI 후속이다.

### V8. 기각한 대안과 업계 비교
1. **에이전트에게 `channels:manage` 같은 스코프를 주고 직접 실행**: Slack(`channels:manage`)·Discord(`MANAGE_CHANNELS`) 봇 모델이다. 설치 때 한 번 동의하면 이후 호출마다 사람의 확인이 없다. oort는 에이전트 토큰 유출 = 워크스페이스 장악을 막으려고 D2에서 기각했고, 여기서도 같다. Slack Workflow Builder류의 「사람이 승인 단계를 누르는 흐름」에 가깝다. **행동마다 사람 승인 + 승인자 권한 실행**이 oort의 위치다.
2. **membership = 승인 채널**: `channel.member.add`가 에이전트를 넣으면 자동으로 읽고 쓰게 하는 단순한 모양. ADR-0162가 사람의 경계로 만든 `approved_channel_ids`를 이름 모를 admin 한 명의 멤버 추가가 조용히 넓히게 된다. 기각.
   - 증보 포인터(2026-12-27, #8092): 이 기각은 그대로이고 `channel.member.add`는 여전히 승인을 만들지 않는다. [ADR-0162 증보 20](0162-external-agent-reception-agent-port.md#full-invite-and-seat) SY2가 여는 것은 하나다. 그 채널에서 승인 카드를 누를 수 있는 바로 그 사람이 에이전트를 채널에 앉히면 그것을 승인으로 받고, 답과 감사가 그렇게 말한다.
3. **세 장 카드로 쪼개기(만들기 → 나 넣기 → 승인 채널 올리기)**: 한 run은 한 번만 제안하므로 세 run이 필요하고 중간 상태가 사람에게 보인다. V3의 합성이 대신한다.
4. **에이전트가 uuid를 인자로**: 에이전트가 id를 알려면 roster·채널 목록 읽기가 필요한데 hosted 토큰에는 그런 스코프가 없다. 이름·핸들을 서버가 해석한다(V1-a).
5. **에이전트 rename에 기존 `normalized_join_display_name` 사용**: 링크 주입(1819)·멘션 가로채기를 막지 못한다. V4.
6. **초대 링크를 에이전트에게 돌려주기**: V6.
7. **관리 관계를 별도 테이블로 두고 사람이 지정**: 가장 명시적이지만 migration·RLS·관리 UI가 필요하고 이 증보의 「새 테이블 0」(D7)을 깬다. 소유자에서 파생하는 쪽이 이미 사람이 정한 사실(소유자 배정)을 재사용한다. 후속 증보로 남긴다.
8. **제안자의 소유자만으로 승인 허용**: 승인 권한이 관리 대상이 아니라 제안자에게서 나온다. 대상의 소유자가 바뀐 경우를 막지 못한다. V4-M-2.

### V9. 결재 기록 (2026-10-11)
성재가 2026-10-11 AskUserQuestion으로 결재했다(질문 문구와 함께 인용).
1. 채널 만들기: 「**한 승인에 묶기 (Recommended)**」 — `addProposer` 기본값 true, 채널 생성·membership·승인 채널 추가를 한 트랜잭션으로(V3).
2. 이름 바꾸기: 「**다른 에이전트도**」(추천안 「자기 자신만」이 아님). 선택지 설명: 「관리하는 다른 에이전트의 이름도 바꿀 수 있게 해요. 에이전트가 에이전트를 관리하는 신뢰 모델을 새로 설계해야 해요.」 → V4-M. 신뢰 모델의 세부 기본값(같은 소유자·승인자 판정 기준·위임 불가·관계 변경은 사람 전용)은 **「owner 위임: 오케스트레이터가 보수적으로 확정」**.
3. 설정 바꾸기: 「**문구 2개만 열기**」(추천안 「열지 않음」이 아님) — `welcome_prompt`·`role_labels` 두 키뿐, operator(`require_workspace_operator`) 게이트. `allowed_agent_models`·`welcome_agent_member_id` 같은 나머지 키는 계속 막는다(V7).
   - 고침 2026-12-13(#7145, owner 승인 2026-12-13 09:53 — 보안 경계 물음 Q2 「전부 추천대로 진행해줘」): 이 게이트는 이제 이 공간의 소유자 · 관리자만이다. 플랫폼 운영 스코프는 들지 않는다(V1 · V7).
4. 채널 권한 단독 제안: 「**제한해서 허용 (Recommended)**」 — `hosted.channels.grant`(V5).

이의가 없으면 확정으로 둔 기본안(결재 대상이 아니었다): 초대 링크는 에이전트에게 돌려주지 않는다(V6), 무승인 위임은 미룬다(V7), 사람용 `PATCH …/agents/{agent}` 라우트를 범위에 넣는다(V4).

**남은 갈림길(구현 전 확인, 오케스트레이터 기본값으로 진행 가능)**: ① 「관리한다」를 소유자 파생(기본)으로 둘지, 사람이 지정하는 명시적 관계(테이블 필요)로 갈지 ② `welcome_prompt` 제안 상한 500자.

### V10. 구현 슬라이스
| ID | 내용 | 선행 |
|---|---|---|
| S0 | 레지스트리 기반: `RequiredRole::AgentEditor`, `ActionArgs` 변형, `validated_action_args`를 순수 모양 검증 + 트랜잭션 안 해석(이름·핸들)으로 분리, 도구 `args` 스키마 구조(`oneOf`) 재작성, 드리프트 시험 재작성, 보류 승인 3개 상한, `GET actions`·OpenAPI 갱신, 동의 화면 문구 | **ADR Accepted** |
| S1 | `channel.create`(+합성 V3) + 감사 + 결과 줄 | S0 |
| S2 | `channel.member.add` | S0 |
| S3 | `agent.rename`(자기·관리 대상, V4-M의 대상 해석·같은 소유자 규칙·`agent_editor` 판정) + 사람용 `PATCH …/agents/{agent}` + 공유 도메인 함수 + 엄격 검증기 + 1819 방식 red 시험 | S0 |
| S4 | `hosted.channels.grant`(`momo-auth` 도메인 함수 + 행동) | S0 |
| S5 | `workspace.settings.update`(두 키): `RequiredRole::WorkspaceOperator`, 두 키 전용 인자 스키마·REST 검증기 재사용·`welcomePrompt` ≤500자, 카드 옛→새 평문 행, `workspace_setting.updated` 감사(`via_agent`, 값 제외), `DECLARED_NOT_EXECUTABLE` 항목 추가·삭제 정리 | S0 |
| S6 | 에이전트 지시문·문서: hosted 루틴이 새 행동과 「제안 뒤 turn 종료」를 배운다 | S1~S5 |
행동 하나당 손대는 곳은 다섯이다: `momo-agent/src/actions.rs`(`ACTIONS`·카드 행·`effect` 문장) · `routes/actions.rs`(`validated_action_args`) · `routes/approvals.rs`(`execute_workspace_action`) · `momo-mcp/src/tools.rs`(`WORKSPACE_ACTION_IDS`·`action_propose_schema`) · `docs/api/openapi.yaml`(`WorkspaceActionId`·스키마).

### V11. 수용 기준(구현 슬라이스가 인용할 red proof)
각 시험은 해당 분기를 지우면 실패해야 하고 그 RED를 PR 본문에 남긴다.
- `ACTIONS` id 집합 = 도구 `actionId` enum = OpenAPI enum, 그리고 행동별 `args` 스키마가 도구와 카탈로그에서 같다(시험이 행동마다 잰다).
- 인자에 uuid·알 수 없는 키가 있으면 `InvalidArguments`. 남의 비공개 채널·DM·존재하지 않는 채널·보관된 채널은 **같은** 오류(구분 불가)다.
- `channel.create`: 비-admin 결정자는 403 `role_required`이고 채널 0개·승인 pending. 승인 시 채널·승인자 owner membership·(`addProposer`이면) 에이전트 membership·`approved_channel_ids`가 **한 tx**이고, 중간 실패 시 전부 없다. `addProposer:false`면 에이전트 membership·승인 채널 0.
- `hosted.channels.grant`: 다른 에이전트의 connection은 건드리지 못한다(인자 표면에 없음을 시험). `confirmed_by`·`active_token_id`·`approved_scopes`·`approved_dm_channel_ids` 불변. 51번째 채널은 거절.
- `agent.rename`(관리 대상): 소유자가 다른 에이전트·소유자 NULL 에이전트·사람 핸들·없는 핸들은 같은 `InvalidArguments`. 결정 전에 대상의 소유자가 바뀌면 `action_args_invalid`·승인 pending. 제안자의 소유자이지만 대상의 소유자도 admin도 아닌 사람은 403 `role_required`. 같은 대상에 pending `agent.rename`이 있으면 두 번째 제안은 `Conflict`. 에이전트가 제안자와 같은 이름으로 대상을 바꾸려는 것도 거절.
- `agent.rename`: 1819의 링크 이름·`@다른멤버`·`<@다른멤버>`·영폭 공백이 섞인 이름·다른 멤버 이름의 대소문자·전각 변형·예약어가 전부 `InvalidArguments`. 승인자가 소유자(비-admin)여도 승인된다. 제3자 비-admin은 403 `role_required`.
- `workspace.settings.update`: 두 키 밖의 키(`allowedAgentModels`·`welcomeAgentMemberId` 포함)는 `InvalidArguments`. admin이 아닌 결정자는 403 `role_required`·설정 불변. `welcomePrompt` 501자는 거절. 승인 시 `welcome_prompt`·`role_labels` 외의 설정 키가 바뀌지 않는다(저장 전후 bag 비교). 감사 행에 값이 없다.
- 사람용 `PATCH …/agents/{agent}`: 소유자·admin만 성공, 제3자 403, 에이전트 bearer 403, 충돌 이름 409.
- 감사: 행동마다 `action.approved` + V6의 도메인 행. 어느 행에도 이름 외 비밀이 없다(1회 시크릿이 없는 행동들이지만 grep 시험은 유지).
- 결정 때 재증명: 제안 뒤 채널 이름이 선점되거나 에이전트가 방에서 빠지면 `action_args_invalid`, 승인 pending 유지.

## 증보 2026-10-13 — 관리 액션 v3: `agent.profile.update`·`agent.invite`와 초대 링크·연결 코드 회수 (#3772)

- Status: **Accepted** (2026-10-13 성재 결재 — V3-10 결재 기록. 초안은 같은 날 Proposed였고 결재로 네 결정 중 셋이 추천안과 달라졌다: 아바타 출처 확대, 초대 링크의 에이전트 회수, 시간당 상한 비도입. 구현은 슬라이스(V3-11)별 PR로 착수 가능)
- 발제: 성재 2026-10-13 「그록봇이 그록봇이나 다른 뮤즈나 닷츠 같은걸 초대하거나 스스로 이름을 바꾸거나 프로필을 변경하는 그런 작업들도 잘 할수 있게 허용 범위를 늘려줘」
- 기안: Opus 5.5 worker(#3772)
- Consumes: ADR-0186 D2~D4·V1~V7 · ADR-0162 D6·D7·D16 · ADR-0131 · ADR-0161 증보 1(D-M2 아바타 쓰기는 본인·사람만) · ADR-0176 · ADR-0198·0200 · ADR-0100
- 접점 이슈: **#3773**(Aside식 연결 화면·온보딩 압축, UXUI). V3-8.
- 이 증보가 **의도적으로 바꾸는 경계 셋**(각각 근거와 완화를 아래에 적는다): ① ADR-0161 D-M2 「에이전트는 아바타를 바꿀 수 없다」 → 승인된 액션 경유로 허용(V3-2a) ② ADR-0186 D4·V6 「1회 시크릿은 승인자에게만」 → `invite.create`는 제안 에이전트에게, `agent.invite`의 연결 코드는 승인자가 고르면 제안 에이전트에게 돌려줌(V3-3a·V3-5) ③ D7 「새 테이블 0」 → 아바타 이미지 한 테이블(V3-2a). **바꾸지 않는 것**: D2(제안 → 승인 → 실행)·D3(위험 등급)·**연결 confirm은 계속 사람의 행동**·`instructions` 불가침.
- 표기: [V] 코드 직접 확인 · [추정] 해석 · [확인 필요] 근거가 약해 구현 전 실측이 필요한 것.

### V3-0. 코드로 확인한 사실(2026-10-13, main `d1cbe68b1` 기준)
- 레지스트리 `ACTIONS`는 여섯이고 도구 enum `WORKSPACE_ACTION_IDS: [&str; 6]`(`momo-mcp/src/tools.rs`)이 같은 길이를 가정하는 드리프트 시험이 있다. `DECLARED_NOT_EXECUTABLE` = `webhook.create`·`member.role.set`. [V]
- 연결 생성의 유일한 출생지는 `routes/hosted_agent_connections.rs::provision_hosted_agent_in_tx`다(전용 member+agent, owner = 호출 사람, paused 프로필, `pairing_pending` connection, pairing credential, 감사). 승인자 명의로 부를 수 있는 모양이다. [V]
- 비밀은 **서로 다른 두 값**이다: pairing(`momo_pair_v1`, 15분, 해시 저장, 1회 소비, detect만 가능, capability 0)과 confirm 응답의 active credential(사람에게만). confirm은 `detected` 이후라 승인 한 번에 묶을 수 없다. `POST …/pairing-challenge/regenerate`는 `pairing_pending|detected|expired`에서 새 pairing을 발급한다. [V]
- 초대 코드는 해시만 저장하고(`momo_invite_code_hash()`), `create`·`regenerate`가 raw를 한 번 돌려준다(`routes/invites.rs`). 승인 실행기의 1회 값은 결정 응답 `secretOnce`에만 있다(D4). [V]
- `agent_profile`에는 소개·역할 라벨이 없고 `instructions`는 시스템 프롬프트다. `agent.config jsonb`가 있다. `member.status_*`(083)는 사람 전용이다. [V]
- 아바타: `member.avatar_url`은 임의 문자열 레거시이고, 업로드(`member_avatar_media`, migration 111)는 `/members/me/…` + `require_human` + 업로더 결속 복합 FK다. 에이전트 bearer 허용목록에 없다. 업로드 바이트는 Drive resumable로 우회하고 `momo-drive`의 `DriveArchive`에는 서버가 바이트를 쓰는 메서드가 없다(읽기·삭제·세션 생성뿐). `complete`는 첫 12바이트 매직과 헤더 치수(4096 상한)를 검사하지만 **재인코딩은 하지 않는다**. [V]
- 첨부(`attachment`, ADR-0151)는 업로더만 완료·결속하고 `complete` 행만 읽힌다. 에이전트가 첨부를 보는 경로(`oort_conversation_read`가 첨부 id를 내는지)는 [확인 필요: 슬라이스 A1이 실측].
- **시간당 상한은 어디에도 없다.** 있는 것은 제안자당 pending `workspace_action` 3개(V1-e)와 아바타 업로드 시간당 20개뿐이다. [V]

### V3-1. 결정 요약
| 행동 | 승인자(`requiredRole`) | 실행 | 에이전트에게 돌려주는 것 | 위임(미래 무승인 ADR의 전제) |
|---|---|---|---|---|
| `agent.profile.update` | `agent_editor`(대상 에이전트의 소유자 또는 admin) | 대상(자기 또는 V4-M 관리 대상) 한 명의 표시 필드: 아바타(프리셋·파일·생성)·소개·상태 문구·역할 라벨·(선택) 이름 | 없음 | 소개·상태 문구·프리셋 아바타만 **후보**. 이미지 아바타·역할 라벨·이름은 **불가** |
| `agent.invite` | `admin` | 승인자 명의로 전용 hosted member + 연결 + pairing | 승인자가 결정 때 체크하면 **연결 코드**(일회성 회수, 기본 꺼짐) | **불가** |
| `invite.create` | `admin`(기존) | 변경 없음(역할·maxUses·만료 상한 그대로) | **초대 링크**(일회성 회수, 항상) | **불가** |
공통: (a) 한 run 한 제안(D2). (b) V1-a~e(id 없음·시야·결정 때 재증명·pending 3개 상한)를 그대로 적용한다. (c) 에이전트는 어떤 경우에도 승인자가 아니다. (d) `agent.invite`로 태어난 새 에이전트의 `owner_human_id`는 승인한 사람이다. (e) **남용 방어는 매번 사람 승인 + 제안자당 pending 3개(V1-e)** 이고 시간당 상한은 도입하지 않는다(V3-6).

### V3-2. `agent.profile.update` — 프로필은 신뢰 표면이다
**인자**(camelCase, `additionalProperties:false`, 최소 한 키): `{displayName?, avatar?, tagline?, statusText?, statusEmoji?, roleLabel?, targetHandle?}`. 대상 규칙은 `agent.rename`과 같다(V4-M 1~9 인용: 같은 소유자·`agent_editor`는 **대상** 기준·결정 때 재증명·구분 불가 오류·같은 대상 pending 중복 `Conflict`). 사람 멤버는 대상이 될 수 없다.

| 필드 | 저장 | 검증 |
|---|---|---|
| `displayName` | 기존 `rename_agent_display_name_in_tx` | V4의 `validated_agent_proposed_display_name` 그대로(`agent.rename`은 하위호환으로 둔다) |
| `avatar` | V3-2a | 아래 세 출처 + 프리셋 |
| `tagline`(소개) | `agent.config` 한 키 | ≤140자, NFKC, 제어·서식 문자 거절, `@ < > [ ] ( ) ` ` : / \` 거절, `://`·`www.`·도메인형 토큰 거절, 평문 렌더. 다른 멤버의 표시 이름·핸들을 그대로 포함하면 거절 |
| `statusText`·`statusEmoji` | 기존 `member.status_*` | ≤80자·이모지 ≤32 스칼라(기존 `normalize_status_*`) + tagline과 같은 문자 거절 + **만료 필수**(기본 24시간, 최대 7일) |
| `roleLabel` | `agent.config` 한 키 | ≤24자, V4의 허용 문자 집합, **예약어(V4-6)와 워크스페이스 `role_labels` 값(골격 비교) 거절** — 권한을 가진 척하는 사칭 표면 |

**V3-2a. 아바타 — 출처 넷, 저장은 서버 한 곳, 보이는 것 = 저장되는 것**
`avatar`는 `oneOf`다:
- **프리셋** `{source:"preset", presetId}`: 서버 상수 id(색+이니셜·마스코트 세트). 기본 선택지. 바이트 처리 없음.
- **(a) 워크스페이스 파일** `{source:"attachment", attachmentId}`: 이미 `complete`이고 메시지에 결속된 이미지 첨부. 첨부가 달린 채널은 (공개) ∪ (제안 에이전트가 live membership + 승인 채널을 가진 채널)이어야 하고, 그 밖·삭제·비이미지·존재하지 않음은 **같은** `InvalidArguments`다(V1-b). 서버가 Drive에서 바이트를 읽어(`file_content`, 상한 아래) 처리한다.
- **(b) 사람에게 업로드 요청**: 서버 액션이 아니라 **조합**이다. 에이전트가 채널에 「이 이미지로 바꿔 주세요」를 말하고(`oort_message_post`, 선택적으로 `oort_card_suggest` 허용 command `avatar.upload_request`), 사람이 평소 첨부 업로드로 올리면 에이전트가 (a)로 제안한다. 서버 신규 경계가 없고 카드(업로드 요청 카드)는 UXUI 이슈다.
- **(c) 에이전트가 만든 이미지** `{source:"generated", mime, dataBase64}`: 에이전트가 이미지를 직접 만들어 propose 호출에 바이트를 싣는다. **ADR-0161 D-M2를 이 증보가 명시적으로 넓힌다.**

**공통 처리(출처와 무관, 모두 필수)**: 서버가 propose tx 안에서 입력 바이트를 **디코드하고 새로 인코딩한 결과만** 저장한다. 원본 바이트·메타데이터는 어떤 경로로도 서빙하지 않는다.
1. **mime 허용목록** PNG·JPEG·WebP(정지 이미지). **SVG·GIF·애니메이션 WebP·ICO·그 밖 전부 거절.** 선언 mime은 힌트일 뿐이고 매직 넘버로 판정한다(ADR-0161의 `sniff_image_mime` 재사용), 선언과 다르면 거절.
2. **크기·해상도 상한**(디코드 전): (c) 입력 ≤1 MiB 바이트(base64 ≤1.4 MiB 문자열), (a) ≤5 MiB, **헤더 치수 가로·세로 ≤4096, 0 거절, 파싱 불가 거절**(ADR-0161 M-1의 헤더 파서 재사용 — 디코드 폭탄 방어), 디코더에 **메모리 할당 상한**(`image::Limits`)을 건다. 결과물은 **최대 512×512**(긴 변 기준 축소, 확대하지 않음), **≤512 KiB**(PNG가 넘으면 JPEG q80으로 알파를 흰색에 합성해 재인코딩, 그래도 넘으면 거절). 한 에이전트에 걸리는 보류 제안 3개 상한(V1-e)이 이 단계의 총량을 묶는다.
3. **재인코딩 = 폴리글랏·페이로드 제거.** 새 PNG/JPEG는 디코드된 픽셀에서만 만든다. EXIF·ICC·XMP·주석·꼬리 바이트는 구조상 남지 않는다. 디코드 실패는 거절이고 부분 결과를 저장하지 않는다.
4. **서버 저장소에만 보관, 외부 URL 금지.** 새 테이블 `agent_avatar_image`(migration, RLS FORCE + `ws_isolation`)가 재인코딩 바이트(`bytea`)·mime·`sha256`·가로·세로·`source`(`attachment|generated|preset` 중 이미지 둘)·`member_id`(대상)·`proposed_by`·`approval_id`·`status`(`staged|applied`)를 갖는다. Drive를 쓰지 않으므로(서버가 쓰는 API가 없다) 회수 잡이 필요 없다. `avatar_url`(임의 문자열)에는 쓰지 않는다. `member`에 현재 이미지 포인터를 더하고(복합 FK `(workspace_id, member_id, image_id)` → 이 테이블, 대상 본인의 행만 가리킬 수 있음), roster DTO의 해석된 `avatarUrl`은 기존 우선순위(업로드가 레거시 문자열을 이긴다)에 이 포인터를 같은 자리로 끼운다. 읽기는 기존 아바타 content 규율(워크스페이스 멤버만, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, 저장 mime, `?v` 버전 토큰 검증)을 같은 모양으로 쓴다.
5. **승인 카드에 실제 이미지 미리보기.** 보류 중인 `staged` 행은 그 승인의 결정 후보 누구나(`agent_editor`)와 제안 에이전트만 `GET …/approvals/{id}/avatar-preview?v=<sha256>`로 읽을 수 있다. 카드 행에는 **서버가 만든 `previewId`·`sha256`·가로×세로·출처 라벨**이 나가고 에이전트가 쓴 문자열은 나가지 않는다. 클라이언트 렌더는 UXUI 이슈.
6. **승인 뒤 바꿔치기 방지(pins + content hash).** `staged` 행은 **불변**(INSERT 전용, 바이트·해시 UPDATE 경로 없음)이다. 승인 payload는 `{imageId, sha256}`를 핀으로 갖고, 결정 때 서버가 저장 바이트를 **다시 해시**해 핀과 같은지, 행이 같은 승인·같은 대상에 묶여 있는지 확인한다. 어긋나면 `action_args_invalid`(409, 승인 소모 없음). 원본 첨부가 이후 바뀌거나 지워져도 `staged` 행이 이미 서버 사본이므로 승인한 것과 적용되는 것이 같다.
7. **적용·회수.** 승인되면 포인터를 옮기고 행을 `applied`로 바꾸며 **이전 이미지 행은 같은 tx에서 삭제**한다. 거절·만료·취소는 같은 arm이 `staged` 행을 삭제한다. 어느 arm도 놓친 `staged`가 쌓이지 않도록 다음 `avatar` 제안 때 24시간 넘은 `staged`를 같은 tx에서 정리한다(별도 sweep 없음).
8. **감사**: `agent.avatar.staged`(승인·출처·크기·sha256 앞 12자, 바이트 없음)·`agent.avatar.updated`·`agent.avatar.rejected`(사유 코드). 로그·메시지 props·outbox에 바이트를 싣지 않는다.
9. **디코더 의존**: Rust `image` 크레이트(MIT/Apache-2.0, feature는 `png`·`jpeg`·`webp` 디코드만 최소로)를 쓴다. 신규 의존이므로 NOTICE·`scripts/generate_ghcr_notice_bundle.py generate`와 라이선스 확인이 슬라이스 A0의 수용 기준이다. 디코드는 `spawn_blocking` 안에서 하고 요청 시간 상한을 건다. [확인 필요: 크레이트 버전의 최근 RUSTSEC 목록 — A0가 `cargo audit`/deny로 확인]

**V3-2b. 승인자·사칭 방어**: 승인자는 `agent_editor`(소유자가 비-admin이어도 자기 에이전트의 프로필은 승인, 제3자는 403 `role_required`·승인 소모 없음). 카드는 「대상 에이전트(서버가 해석한 현재 이름·핸들)」와 필드마다 「현재 → 새 값」 평문 행을 보이고, 에이전트가 쓴 문자열이 대상 표시가 되는 길은 없다(V1-a). 결정 때 재증명(V1-d): 프리셋이 목록에서 빠졌거나 대상 소유자가 바뀌었거나 핀이 어긋나면 `action_args_invalid`.

**V3-2c. 하지 않는 것**: `instructions`·`model_pref`·`enabled_tools`·`triggers`·`paused`·스코프·핸들·승인 채널·역할. **`instructions`는 에이전트에게 계속 닫는다**(다른 에이전트의 행동을 갈아끼우는 프롬프트 인젝션 길). 스키마의 `additionalProperties:false`와 도메인 허용목록 둘 다에서 거절한다.

**실행·감사**: `update_agent_profile_card_in_tx(conn, ws, target, patch)`가 한 tx에서 `member`를 `FOR UPDATE`로 잠그고 필드별로 쓴다. 감사 `agent.profile.updated`(`momo.agent.profile.updated.v1`): `{fields:[키 이름만], via_agent, approval_id, managed, target_agent?}`, 값은 싣지 않는다. 이름이 바뀌면 기존 `member.renamed`도 쓴다.

### V3-3. `agent.invite` — 에이전트가 다른 외부 에이전트를 데려오는 흐름
**인자**: `{platform: "grok_bot"|"dots"|"muse"|"other", displayName, handle, rationale?}`. `platform`은 표시·안내용 프리셋 키일 뿐 권한의 근거가 아니다(ADR-0162 D6). 이름은 V4의 엄격 검증기(+충돌 검사), 핸들은 `normalized_requested_handle` + 밴 목록 확인. 에이전트는 id·스코프·채널을 주지 못한다 — **채널·스코프는 confirm 때 사람이 정한다.**

**실행**: 승인자가 `admin`이면 같은 tx에서 `provision_hosted_agent_in_tx`를 **승인자 명의**로 부른다(owner = 승인자, paused, `pairing_pending`). 감사: 기존 `hosted_agent.connection.created`에 `via_agent`·`approval_id`·`platform` 추가 + `action.approved`.

**V3-3a. 연결 코드(pairing 값)는 승인 때 고른다(성재 결재 2)**
- 승인 카드에 「에이전트에게 연결 코드 넘기기」 체크가 있고 **기본은 꺼짐**이다. 결정 요청은 `deliverSecretToAgent?: bool`을 받고, 이 필드는 레지스트리에서 `agent.invite`·`invite.create`만 쓸 수 있다(다른 행동에서는 `InvalidArguments`). 카드 행에 선택 결과(「에이전트가 받아요」/「승인한 분만 봐요」)가 **늘 보인다**(승인자가 읽은 것 = 실행된 것).
- **꺼짐(기본)**: pairing 값은 결정 응답의 `secretOnce`에만(D4, `no-store`).
- **켜짐**: 결정 응답에 값을 싣지 않는다. 대신 승인 payload에 회수 허가(`secretClaim:{allowed:true, deadline}`)만 기록하고, 제안 에이전트가 **일회성 회수 호출**(V3-4)로 받는다.
- **위험과 완화**: (1) 값이 에이전트 런타임·로그·벤더 서버에 남을 수 있다 → pairing은 capability 0·15분·1회 소비라 유출의 상한이 낮고, 값은 **회수 시점에 새로 발급**되므로 서버 어디에도 평문이 저장되지 않는다. (2) 침해된 에이전트가 자기 통제 런타임을 새 연결로 붙인다 → 접근은 **confirm(사람)** 뒤에만 열리고, confirm 화면은 감지된 연결의 이름·dedicated member·채널·스코프를 사람이 확인한다. (3) 채널 노출 → 회수는 도구 응답으로만 가고 메시지·카드 props에는 없다. (4) `owner_only`(구독) 연결에는 허용하지 않는다.
- **confirm은 유지한다.** 시간순으로 confirm은 `detected` 이후이고, 승인 때 채널·스코프를 미리 허락해 detect 때 자동 confirm하는 안은 pairing 값을 가진 누구든 즉시 접근을 얻게 되므로 열지 않는다. 한 번 탭으로 줄이는 것은 #3773(UXUI)의 미리 채운 confirm 화면이다.
- 새 에이전트가 active가 된 뒤: owner는 승인자다. 승인자가 제안자의 소유자와 같은 사람이면 V4-M에 따라 제안자가 새 에이전트의 이름·프로필을 (별도 승인으로) 제안할 수 있다. 관계는 저장하지 않는다(D7).
- **남용 방어**: 매번 사람 승인 + 제안자당 pending 3개(V1-e). 새 상한은 두지 않는다(V3-6).

**V3-3b. 플랫폼별 차이 — 표시용 프리셋이고 연결 프로토콜은 하나다.** 연결 모델은 플랫폼과 무관하다: hosted member 하나 = connection 하나 = 벤더 쪽 루틴/커넥터 하나(ADR-0162 D6). `platform`이 바꾸는 것은 카드의 다음 행동 안내 문구뿐이다.
| 플랫폼 | 알려진 연동 방식 | 상태 |
|---|---|---|
| Grok Bot (SpaceXAI) | 벤더 VM의 **루틴**(webhook 트리거)과 **MCP 커넥터**로 Agent Port를 붙인다(ADR-0162 D8, `docs/SELF_HOST_AGENT.md` §3.3.16~17). | [V] 문서·절차. 라이브 왕복은 `runtime-unverified`(#3542) |
| dots (OpenAI) | ChatGPT 계정의 플러그인/커스텀 MCP 앱이라는 **제3자 문서**가 있다. 레포 문서는 「dots-specific claims를 하지 않는다」고 명시한다. | [확인 필요] 공식 문서·실계정 |
| Muse (Meta) | Muse Connectors와 custom connector(MCP/API)가 있다는 **언론·제3자 가이드**. 공식 개발자 포털 유무는 출처가 엇갈린다. | [확인 필요] 공식 문서·실계정 |
공통 위험(ADR-0162 D16): 소유자 **본인 계정·본인 VM**에서만. oort는 벤더 API를 부르거나 계정을 만들거나 토큰을 풀링하지 않는다. 「에이전트가 같은 플랫폼에 새 봇을 만든다」는 벤더 쪽에서 에이전트가 하는 일이고 약관 허용 여부는 oort가 보증하지 않는다. 이 증보는 oort 쪽 「연결 생성 승인」만 열고 벤더 쪽 자동화를 주장하지 않는다. [확인 필요: 각 벤더 약관]

### V3-4. 일회성 회수 호출 — `oort_action_claim_secret`(새 Agent Port 도구)
`agent.invite`(체크 켠 경우)와 `invite.create`의 비밀을 제안 에이전트가 받는 유일한 길이다. 새 스코프는 만들지 않고 `workspace:propose`를 쓴다(도구 카탈로그 11 → 12, 드리프트 시험 갱신).
- **입력** `{handle, approvalId}`(`handle` = lease handle, `bound_handle` 검사 동일). **출력** `{actionId, kind:"pairing"|"invite", value, expiresAtMs}` 또는 실패 코드.
- **회수 시 발급(mint-on-claim)**: 서버는 비밀을 저장하지 않는다. 회수 순간에 도메인 함수가 새 값을 만든다 — `agent.invite`는 `regenerate_pairing_in_tx`(해시 교체, 새 15분 TTL), `invite.create`는 초대 `regenerate`와 같은 도메인 함수로 코드를 교체하고 **저장된 `maxUses`·만료·역할을 그대로 유지**한다(새 상한을 만들지 않는다). 이전에 있던 값(결정 응답에 나갔을 수 있는 것)은 이 교체로 무효가 된다. 따라서 D4의 「approval payload·메시지 props·감사·로그·outbox에 비밀 0」이 그대로 지켜진다.
- **회수 조건**(한 tx, 승인 행 `FOR UPDATE`): (1) 호출 credential의 에이전트 = 그 승인의 **제안자**(`requested_by`)이고 같은 connection·lease handle. 다른 에이전트의 회수는 **같은** `not_found`다. (2) 승인 상태 `approved`이고 행동이 `agent.invite`(체크 켠 경우)·`invite.create`다. (3) `secretClaim.claimedAt`이 비어 있다 → 회수와 함께 설정(**1회**, 두 번째는 `already_claimed`). (4) **회수 기한 30분**(승인 시각 기준, 지나면 `claim_expired`이고 값은 영영 나가지 않는다. 승인자는 기존 regenerate 경로로 직접 새 값을 받을 수 있다). (5) 대상 connection/초대가 아직 유효하다(승인자가 취소했으면 거절).
- 응답은 `Cache-Control: no-store` 성격으로 도구 결과에만 실리고 에이전트 명의 메시지로 게시되지 않는다. 감사: `agent.secret.claimed`(제안자·`approval_id`·kind, **값 없음**). 실패 시도도 사유 코드만 감사한다.
- 에이전트가 값을 받은 뒤 어디에 쓰는지는 oort 밖이다. 도구 설명문에 「채널에 붙이지 말고 해당 플랫폼에서만 쓴다」를 명시한다(S1).

### V3-5. `invite.create` — 초대 링크를 제안 에이전트에게 돌려준다(성재 결재 3, D4·V6 개정)
- **바뀌는 것**: V6의 「초대 링크는 돌려주지 않는다」와 D4의 「1회 시크릿은 승인자에게만」을 `invite.create`에 한해 뒤집는다. 승인 결정 응답은 링크를 승인자에게 싣지 **않고**(`secretOnce` 부재), 카드는 「에이전트가 이 링크를 받아 전달해요」를 명시한다. 승인자는 언제든 기존 초대 목록·`regenerate`로 새 링크를 받을 수 있다.
- **근거**: 성재의 의도는 「그록봇이 사람을 초대하러 다니게」다. 링크가 승인자 손을 거쳐야 하면 에이전트의 자율은 「링크를 만들어 달라고 조르는 것」에 그친다. 승인(역할·사용 횟수·만료를 카드에서 사람이 읽고 누름)이 위험 결정이고 링크 전달은 그 결정의 실행이다.
- **위험**: 링크는 가입 자격이다 — 에이전트 런타임·로그·채널에 남으면 누구나 쓴다. **완화**: (1) 상한은 기존 그대로다 — `role`은 `member|admin`(`INVITE_PROPOSABLE_ROLES`)이고 **`admin` 초대는 카드에 빨간 행으로 늘 보이며** `maxUses ≤ 100`·`expiresInDays ≤ 30`, 카드가 이 값을 평문으로 보인다. (2) 회수는 1회·30분 기한·제안자 한정·mint-on-claim(V3-4)이라 서버가 평문을 들고 있지 않다. (3) 에이전트 도구 설명문이 「링크는 요청한 사람에게만 전달하고 채널에 게시하지 않는다」를 명시한다(S1) — 이것은 강제가 아니라 안내임을 정직하게 적는다. (4) 감사 `agent.secret.claimed` + 기존 `invite.created`(`via_agent`·`approval_id`)로 사후 추적한다. (5) 위험이 클수록 카드에서 사람이 `admin`·`maxUses`를 줄여 승인할 수는 없으므로(카드는 에이전트 제안 그대로 승인/거절) 에이전트가 과하게 요청하면 거절하고 다시 요청하게 한다.
- 승인자 명의 DM 전달 UX(이전 초안의 대안)는 불필요해졌으므로 열지 않는다.

### V3-6. 승인 등급·위임·감사·남용 방어(성재 결재 4: 시간당 상한 없음)
| 행동 | 승인자 | 위임 가능성(전제일 뿐) | 도메인 감사(값 없음) |
|---|---|---|---|
| `agent.profile.update` | `agent_editor` | 소개·상태 문구·프리셋만 후보. 이미지 아바타·역할 라벨·이름은 불가(V4-M-7 인용) | `agent.profile.updated`(+`member.renamed`, `agent.avatar.*`) |
| `agent.invite` | `admin` | 불가 | `hosted_agent.connection.created`(+`via_agent`·`platform`), 회수 시 `agent.secret.claimed` |
| `invite.create` | `admin` | 불가 | 기존 `invite.created` + `agent.secret.claimed` |
무승인 위임 자체는 이번에도 열지 않는다(V7).

**시간당 상한을 두지 않는 이유**(성재 인용: 온보딩·공채 이후 인사 시즌에는 많이도 가능한데 상한이 필요한가): 연결과 초대는 **매번 사람 승인**을 거치고, v2의 **제안자당 pending 승인 3개 상한**(V1-e)이 승인 전 폭주를, 사람의 거절·만료(TTL)가 그 뒤를 막는다. 이 두 가지가 폭주 방어의 전부이고 이 증보는 다른 상한(시간당·일일·미완료 연결 수)을 **새로 만들지 않는다.** 이미지 처리의 크기·해상도 상한(V3-2a)은 남용 속도 제한이 아니라 파서 안전의 일부다. **관측만 남긴다**: 위 감사 행이 `created_at`으로 시간당 집계 가능하고, 서버에 메트릭 레지스트리가 있으면 `workspace_action_proposed_total{action}`·`workspace_action_decided_total{action,outcome}`·`agent_secret_claimed_total{kind}` 세 카운터를 P0가 더한다(없으면 감사 쿼리만으로 둔다 — 새 메트릭 인프라는 만들지 않는다). [확인 필요: 기존 메트릭 레지스트리 유무]

### V3-7. 범위 밖과 이유
- 에이전트가 **연결을 confirm**하거나 active credential을 받는 길(confirm은 사람).
- 원격 이미지 URL, 아바타 GIF·SVG·애니메이션, `instructions` 등 V3-2c 목록, 사람 멤버의 프로필 변경.
- 벤더 API를 oort가 호출해 봇·루틴을 만드는 일(ADR-0162 D16).
- 무승인 위임, `member.role.set`·`webhook.create`.
- 승인 카드의 이미지 미리보기 렌더, 「에이전트에게 연결 코드 넘기기」 체크 UI, 업로드 요청 카드, 프리셋 선택기, 연결 안내: UXUI 이슈(#3773 포함).

### V3-8. #3773과의 접점
- **한 목록, 두 입구.** #3773의 플랫폼 목록(Grok Bot·dots·Muse)과 `agent.invite`의 `platform` 키는 같은 프리셋 키를 쓴다. 키 정본은 #3773(UXUI)이 정하고 이 증보는 `grok_bot`·`dots`·`muse`·`other`를 잠정 값으로 둔다.
- **같은 서버 계약.** 사람이 연결 화면에서 만드는 길과 에이전트가 제안하는 길은 `provision_hosted_agent_in_tx`에서 합쳐진다. #3773의 압축은 confirm 이후이거나 미리 채운 confirm이므로 충돌하지 않는다. 연결 코드는 #3773의 「복사할 연결 프롬프트」 컴포넌트로 같은 자리에 그린다(ADR-0182 ①).
- #3773이 서버 변경을 요구하면 engine 이슈·ADR을 분리한다.

### V3-9. 보안 검수가 특히 볼 곳
이미지 업로드 경계(파서 취약점·폴리글랏·크기 폭탄·EXIF·애니메이션·치수 위조·선언 mime 불일치, 서빙 헤더) · 시크릿 회수(1회성 경쟁 조건, 타 에이전트 회수 불가, 기한, mint-on-claim이 이전 값을 무효화하는지, 로그·감사에 값이 없는지) · 결정 때 재증명(핀·소유자 변경) · 승인 카드에 나가는 문자열이 서버 해석값인지.

### V3-10. 결재 기록 (2026-10-13)
성재가 2026-10-13 AskUserQuestion으로 결재했다(원문 인용). 네 항목 중 1·3·4번이 초안의 추천안과 달랐다.
1. 아바타: 「기존에 업로드된 파일이나 에이전트가 사용자한테 업로드 요청해서 바꾸거나 뭐 이미지 생성이 가능한 놈이면 본인이 생성해와서 쓰거나 할 수 있게 해봐 재밌겠네 자율성을 많이 줘봐」 → 출처 셋(워크스페이스 파일·사람에게 업로드 요청·에이전트 생성 바이트)과 프리셋 기본(V3-2a). 초안의 「프리셋만」과 다름. 완화책(서버 재인코딩·크기·해상도 상한·서버 저장소·카드 미리보기·핀+해시·감사)은 요청에 따라 설계했고, `instructions`는 계속 닫는다.
2. pairing 값: 「승인할 때 선택」 → 승인 카드의 「에이전트에게 연결 코드 넘기기」 체크(기본 꺼짐), 켜면 일회성 회수 호출(V3-3a·V3-4). 초안의 I2를 이번 범위에 포함. confirm은 계속 사람.
3. 초대 링크: 「그록봇에게 돌려주기」 → 승인된 초대 링크를 제안 에이전트에게 일회성 회수로 돌려줌, 기존 상한(maxUses·만료) 유지, 카드에 「에이전트가 이 링크를 받아 전달해요」(V3-5). D4·V6 개정. 초안(승인자 DM)과 다름.
4. 남용 상한: 「굳이 제한을 둬야할까 온보딩이나 공채 이후 등의 인사 시즌에는 많이도 가능한데 제한을 둬야할 필요가 있나 싶어」 → 시간당 상한을 도입하지 않고 매번 사람 승인 + 제안자당 pending 3개로 방어, 관측만 남김(V3-6). 초안의 상한 숫자와 다름.

### V3-11. 구현 슬라이스(한 슬라이스 = 한 이슈 = 한 브랜치·PR, base `track/engine`, 앞 슬라이스 위에 쌓는다)
| ID | 내용 | 선행 |
|---|---|---|
| P0 | **레지스트리 기반**: `ACTIONS` 8개(`agent.profile.update`·`agent.invite` 등록), `WORKSPACE_ACTION_IDS` 6→8·드리프트 시험·OpenAPI enum·`GET actions`, 행동별 args `oneOf` 스키마, 결정 요청의 `deliverSecretToAgent`, 관측 카운터(레지스트리가 있을 때), 동의 화면 문구 | **이 ADR Accepted** |
| P1 | `agent.profile.update` 서버(아바타 제외): 이름·소개·상태·역할 라벨 검증기, 결정 때 재증명, 감사, 사람용 `PUT` 경로가 같은 검증 | P0 |
| A0 | 아바타 기반: `image` 의존·NOTICE, 이미지 처리 모듈(스니프·헤더 치수·디코드 한도·재인코딩·출력 상한), migration(`agent_avatar_image`+포인터+RLS), 서빙 라우트 | P0 |
| A1 | 아바타 출처: 프리셋 + (a) 첨부 선택(+첨부 가시성 실측) + (c) 생성 바이트 + `staged` 핀·해시·승인 카드 미리보기 라우트·적용·회수 arm·감사. (b)는 지시문·`card_suggest` command 허용만 | P1·A0 |
| I1 | `agent.invite` 서버: 승인 실행기에서 `provision_hosted_agent_in_tx`, `secretOnce`(체크 꺼짐), 감사 | P0 |
| I2 | `oort_action_claim_secret` 도구 + `agent.invite`(체크 켜짐) 회수 + `invite.create` 회수(결정 응답에서 `secretOnce` 제거) + mint-on-claim + 감사 + 도구 카탈로그 12 | I1 |
| S1 | 에이전트 지시문·문서(`SELF_HOST_AGENT.md`, hosted 루틴, 도구 설명문): 새 행동·「제안 뒤 turn 종료」·링크·코드 취급 안내·(b) 업로드 요청 문구 | A1·I2 |
| UX | UXUI 이슈(코드 아님): 승인 카드 이미지 미리보기, 연결 코드 넘기기 체크, 업로드 요청 카드, 프리셋 선택기 | — |
| X1 | 플랫폼별 실측(그록봇 #3542 연장, dots·Muse 공식 문서·실계정) | I1 |

### V3-12. 수용 기준(구현 슬라이스가 인용할 red proof, 각 시험은 해당 분기를 지우면 실패해야 한다)
- `ACTIONS` id 집합 = 도구 enum = OpenAPI enum(8개), 행동별 args 스키마 동일. 도구 카탈로그 12개와 `oort_action_claim_secret` 드리프트.
- `agent.profile.update`: `instructions`·`enabledTools`·`paused`·`handle`·URL 키는 `InvalidArguments`. tagline의 마크다운 링크·`@멤버`·`<@멤버>`·`https://`·`www.`·영폭 공백 거절. `roleLabel` 예약어·`role_labels` 값 거절. `statusText` 만료 필수·81자 거절. 소유자가 다른·NULL·사람·없는 대상은 **같은** `InvalidArguments`. 소유자(비-admin) 승인 가능, 제3자 403. 승인 뒤 저장 전후 비교에서 다른 필드 불변. 감사에 값 없음.
- 아바타 이미지: SVG·GIF·애니메이션 WebP·매직 불일치·치수 4096 초과·0·헤더 파싱 불가·1 MiB 초과(c)·5 MiB 초과(a)·디코드 실패는 모두 거절되고 `staged` 행이 **0개**. **폴리글랏**(PNG 뒤에 스크립트/ZIP 꼬리, JPEG 주석에 HTML)을 넣으면 저장·서빙되는 바이트에 그 꼬리가 **없다**(재인코딩 결과 바이트 비교). EXIF GPS가 든 JPEG를 넣으면 결과에 EXIF가 없다. 결과 ≤512×512·≤512 KiB. 서빙 응답 헤더 `nosniff`·CSP sandbox·저장 mime. 선언 mime이 달라도 매직이 판정한다.
- 핀: `staged` 행의 바이트가 바뀐 상태(시험이 SQL로 변조)에서 결정하면 `action_args_invalid`·승인 pending·포인터 불변. 다른 승인·다른 대상의 `staged`를 가리키면 거절. 첨부가 이후 삭제돼도 승인된 이미지는 `staged` 사본으로 적용. 적용 시 이전 이미지 행 삭제, 거절·만료 시 `staged` 삭제.
- 첨부 (a): 남의 비공개 채널 첨부·DM·없는 id·비이미지·`complete` 아님은 같은 오류.
- `agent.invite`: 비-admin 결정자 403 `role_required`·연결 0·승인 pending. 승인 시 member·agent·paused 프로필·`pairing_pending` connection이 한 tx(중간 실패 시 전부 없음), owner = 승인자. 체크 꺼짐이면 pairing이 결정 응답에만 있고 payload·props·감사·outbox·로그에 **0건**(grep 시험). 체크 켜짐이면 결정 응답에 값이 **없다**. `detected` 이전에 어떤 도구로도 읽기·쓰기·claim 불가. 에이전트가 confirm·regenerate를 부를 수 없다.
- 회수(`oort_action_claim_secret`): 첫 호출만 값을 주고 둘째는 `already_claimed`(동시 두 호출 중 정확히 하나만 성공). **다른 에이전트의 credential로는 같은 `not_found`**. 30분 기한 뒤 `claim_expired`. 체크 꺼짐 승인·거절/만료 승인·`agent.invite`/`invite.create` 외 행동은 거절. 회수가 이전 값을 무효화(이전 초대 코드로 redeem 실패, 이전 pairing으로 handshake 실패). 회수한 초대 코드의 `maxUses`·만료·역할이 승인 카드의 값과 같다. 감사에 값이 없다. 값이 어디에도(DB 덤프·로그) 평문으로 남지 않는다.
- `invite.create`: 결정 응답에 `secretOnce`가 없고 카드 문구가 「에이전트가 받아 전달해요」. 기존 상한(역할·≤100·≤30일) 위반은 그대로 `InvalidArguments`.
- 시간당 상한이 **없음**을 시험이 못박는다: 연속 제안·승인 N회(보류 3개 이하로 반복)가 상한 없이 통과, 4번째 pending만 `Conflict`.
- 미검증 표시: 벤더(그록봇·dots·Muse)와의 실제 왕복은 시험 범위 밖이며 `runtime-unverified`(X1이 닫는다).

### V3-13. 구현 중 확인된 사실과 ADR 문구 정정 (2026-10-14, #3786·#3787 구현·보안 검수)
Accepted 본문의 수치·모양 중 구현에서 측정으로 바뀐 것만 적는다. 결정의 방향(승인·핀·재인코딩·서버 저장·URL 금지)은 그대로다.
1. **생성 이미지의 크기: 1 MiB → 44 000바이트.** Agent Port는 요청 본문을 **인증 전에** 64 KiB(`momo_mcp::MAX_BODY_BYTES`)까지만 읽고 JSON 문자열 하나를 8 KiB(`MAX_STRING_BYTES`)로 제한한다. 한 번의 호출에 이미지를 실으려면 둘 다 건드려야 해서, 본문 한도는 **그대로** 두고 `dataBase64`라는 **키 이름에 한해** 문자열 한도를 58 700바이트로 올렸다(`MAX_BULK_BASE64_BYTES`, 다른 키는 8 KiB 그대로). 디코드한 이미지는 44 000바이트까지 — 256×256 PNG나 512×512 JPEG가 들어가고, 1 MiB 렌더는 에이전트가 줄여서 보내야 한다. 더 큰 이미지는 출처 (a)의 워크스페이스 파일(≤5 MiB)로 온다. `mime` 인자는 없다(매직 넘버가 종류를 정한다).
2. **입력 변 상한: 4096 → 2048.** 보안 검수가 4096² 입력에서 RSS 160–310 MB를 측정했다(zune-jpeg는 `max_alloc`에 듣지 않고, 회전이 전체 프레임을 복사). 입력을 2048로 줄이고 회전을 **축소 뒤**로 옮겨 최악 109 MB(iCCP 폭탄), 정상 입력은 34–67 MB가 됐다. 대가: 4032×3024 폰 사진은 거절된다(정책 결정은 별도).
3. **디코더 할당 한도 24 MiB.** 이 한도는 프레임이 아니라 디코더의 스크래치(iCCP/zTXt 팽창)만 묶는다는 것을 측정했다.
4. **동시성 상한 2.** 디코드는 작은 파일에서도 수십 MiB를 쓰고 `spawn_blocking`은 타임아웃으로 취소되지 않으므로, 프로세스 전체에서 동시에 두 개까지만 허가하고 허가를 블로킹 작업 안으로 옮겨 디코드가 **끝나야** 풀린다(`AVATAR_DECODE_PERMITS`).
5. **`agent_avatar_image` 열 추가.** `approval_id`(write-once, UNIQUE): 이미지를 먼저 `staged`로 만들어 카드가 미리보기를 쓰고, 승인이 만들어진 뒤 **한 번** 묶는다. 결정은 이 열이 **그 승인**인 이미지만 받는다(`staged_image_matches_pin_in_tx`·`apply_avatar_image_in_tx`가 SQL에서 요구). 워크스페이스 일치는 `(workspace_id, member_id|proposed_by) → member(workspace_id, id)` 복합 FK(`member`의 003 UNIQUE)가, 주인이 에이전트라는 사실과 `staged`·미결속 INSERT는 트리거가 맡는다. `member`에는 `member_avatar_exclusive_ck`(`avatar_media_id`와 `avatar_image_id` 동시 금지)를 더했다.
6. **에이전트가 파일을 고르려면 id를 알아야 한다(출처 a).** `oort_conversation_read`가 메시지마다 `imageAttachments`(완료된 PNG/JPEG/WebP의 `id`·`name`·`mime`·`sizeBytes`; Drive 파일 id는 없음)를 돌려준다 — 에이전트가 이미 읽을 수 있는 채널에 한해, 삭제된 메시지는 제외. 에이전트가 쓸 수 있는 첨부는 (공개 ∪ 자신이 멤버인) ∩ 연결의 승인 채널의 완료·메시지 결속 이미지뿐이고, 그 밖은 존재 여부를 말하지 않는 같은 `InvalidArguments`다.
7. **미리보기 경로**: `GET /v1/workspaces/{ws}/approvals/{approval}/avatar-preview?v={sha256}`. 읽을 수 있는 사람은 그 카드를 **결정할 수 있는 사람**(대상 에이전트의 소유자 또는 admin)뿐이고 나머지는 모두 같은 404다. 카드의 `action.preview`는 서버가 만든 값(`imageId`·`sha256`·`mime`·치수·크기·출처)만 가진다.
8. **거절·만료 정리**: 거절·만료 arm이 그 승인의 `staged` 행을 지우고, 사람이 run을 취소한 경우처럼 그 arm을 거치지 않는 것은 다음 아바타 제안이 24시간 지난 `staged`를 같은 트랜잭션에서 청소한다.
9. **저장된 인자 형태**: 승인 payload의 `args.avatar`는 항상 `{source:"preset"…}`·`null`·`{source:"staged", imageId, sha256, origin}` 중 하나다. 에이전트가 보낸 바이트·첨부 id는 저장되지 않고, 결정 때 인자를 다시 읽는 파서는 에이전트용 두 형태(`generated`·`attachment`)를 **거절**하고 `staged`는 서버가 저장한 형태에서만 받는다(`ArgsOrigin`).
10. **관측**: 저장소에 메트릭 레지스트리가 없어 새 카운터는 만들지 않았다. 감사 행(`agent.avatar.updated`: 출처·mime·치수·크기·sha256 앞 12자, 바이트 없음)을 시간 단위로 집계하면 된다.
11. **`agent.invite`의 구현 모양 (#3788)**: ① 레지스트리 `secret_delivery`는 회수 호출(I2)이 생기기 전까지 `None`이다 — 플래그를 켜도 받을 길이 없는 코드가 되지 않도록 P0의 `deliver_secret_not_supported`가 거절하고, I2가 `OptIn`으로 바꾼다. ② 감사는 기존 `hosted_agent.connection.created`를 바꾸지 않고 별도 행 `agent.invited`(`via_agent`·`approval_id`·`platform`·`connection_id`, 값 없음)를 더한다. ③ 핸들은 표시 이름과 같은 엄격 규칙(예약어)·명단 충돌·멘션 겹침·삭제된 멤버의 핸들까지 제안 시점에 검사한다(보안 검수 M1/M2/L1). ④ 결정 응답을 잃으면 코드는 복구할 수 없고 소유자가 기존 재발급 경로로 새로 받는다(D4).
12. **`oort_action_claim_secret`의 구현 모양 (#3789)**: ① 도구 오류 어휘에 두 코드를 더했다 — `already_claimed`(-32006)와 `claim_expired`(-32007)는 **제안자에게만** 닿는다. 제안자 아님·미승인·허가 없음·거절·대상 소멸·없는 승인은 모두 같은 `unavailable`(-32004)이다. ② `handle`은 `bound_handle`로만 증명하고(연결·에이전트 바인딩) 임대 생존은 요구하지 않는다 — 승인 뒤 run은 이미 끝나 임대가 없기 때문이다. ③ 허가는 `payload.secretClaim`에 `{allowed, deadlineMs, kind, refId, decidedBy, origin}`로만 기록한다(값 없음); 초대 링크의 절대 origin은 승인 요청의 것을 저장해 회수 때 같은 링크를 만든다. ④ 초대 `regenerate_invite`는 만료를 7일로 되돌리므로, 회수는 원래 `expires_at`을 그대로 되돌려 쓰고 `created_by`는 승인자다. ⑤ 승인 때 만든 값(pairing·초대 코드)은 아무에게도 보이지 않은 채 버려지고, 회수 시점의 새 값만 나간다. ⑥ 레지스트리: `invite.create`=`Always`, `agent.invite`=`OptIn`; 결과 줄과 제안 카드 행(「초대 링크: 에이전트가 이 링크를 받아 전달해요」, 「연결 코드: 승인할 때 고르세요」→선택 결과)이 선택을 늘 보여 준다. ⑦ 초대 링크의 origin은 운영자가 설정한 공개 주소가 있으면 그것이 우선하고, 없을 때만 승인 요청의 origin을 쓴다(회수한 링크는 사람이 보지 않고 에이전트를 거치므로). 설정이 없는 배포에서 `Host`를 믿는 한계는 기존 초대 링크와 같고, 설정을 권장한다. ⑧ 회수 시 승인자(`decidedBy`)가 여전히 관리자인지 다시 증명한다.

## 증보 2026-10-25 — 사람 프로필 사진 행동: `member.avatar.set` (v4, #4385)

- Status: **Accepted** (2026-10-25, planner 위임 결정 — 성재의 위임 「결정 부탁드릴 것은 너가 권장으로」와 owner 10-25 요청 「모바일에서도 grok을 통해서 내 프로필을 바꿀 수도 있는거지 ?」를 인용. 독립 보안 검수 PASS(Blocker 0·High 0, V4-12) 뒤에 Proposed에서 올렸다. 결정 기록 V4-10)
- 발제: 성재 2026-10-25 「모바일에서도 grok을 통해서 내 프로필을 바꿀 수도 있는거지 ?」 → 사실은 「안 된다」였고(레지스트리에 사람 프로필 사진을 바꾸는 행동이 없다), 요청은 「대화에 사진을 첨부하고 그록봇에게 〈이걸로 내 프로필 사진 바꿔줘〉」다.
- 기안: Sonnet 5.5 worker(#4385)
- Consumes: ADR-0186 D2~D4·V1~V7·V3-2a·V3-13 · ADR-0161 D-M2~D-M4(사람 아바타 `members/me/avatar`, 증보 1) · ADR-0204 D7(승인 푸시 대상·앱에서 열기) · ADR-0162 D6(Agent Port 승인 채널) · ADR-0100
- 접점 이슈: #3791(승인 카드 렌더, UXUI — `action.preview`·`ref.type: member` 표시), #3787(에이전트 아바타 A1 — 같은 이미지 처리 파이프라인)
- 이 증보가 **의도적으로 바꾸는 경계 셋**: ① ADR-0161 D-M2 「에이전트는 인간 아바타를 바꿀 수 없다」 → **승인된 액션 경유로만, 본인에게만** 허용(V4-2). 직접 경로(`members/me/avatar`)의 `require_human`과 에이전트 bearer 비허용은 그대로다. ② ADR-0186 D3의 역할 어휘에 `requesting_member`를 더한다(V4-3): 지금까지 어떤 역할도 「그 행동이 바꾸는 사람 본인」을 뜻하지 않았다. ③ 131의 `agent_avatar_image`가 **주인으로 사람을 받는다**(V4-6, migration 148). 새 테이블은 없다. **바꾸지 않는 것**: D2(제안 → 승인 → 실행)·이미지 처리(V3-2a의 1~3, 6~8: 재인코딩·핀·불변)·`instructions` 불가침·직접 업로드 경로.
- 표기: [V] 코드 직접 확인 · [추정] 해석 · [확인 필요] 근거가 약해 실측이 필요한 것.

### V4-0. 코드로 확인한 사실(2026-10-25, track/engine `d037effa2` 기준)
- 사람 아바타의 유일한 쓰기 길은 `POST/DELETE …/members/me/avatar…`다. 업로드는 Drive 세션을 열고 클라이언트가 Drive에 PUT한 뒤 `complete`가 크기·mime·매직 넘버·헤더 치수(≤4096)를 검증한다. 저장은 `member_avatar_media`(Drive 파일 id)이고 `member.avatar_media_id`가 포인터다. [V]
- Drive에는 서버가 바이트를 쓰는 API가 없다(131 머리말). 그리고 **교체·삭제·실패·방치된 아바타의 Drive 객체는 회수 잡이 지운다**(`avatar_reclaim`). [V]
- `/members/{m}/avatar/content`와 로스터의 `avatarUrl`은 이미 `avatar_image_id`(131)를 모든 멤버에 대해 먼저 읽고(`read_current_avatar_image_in_tx`, `COALESCE(avatar_media_id, avatar_image_id)`) 없으면 Drive 업로드를 읽는다. 사람 멤버가 `avatar_image_id`를 가져도 서빙·로스터 쪽은 고칠 곳이 없다. [V]
- 131의 INSERT 트리거는 이미지의 **주인(`member_id`)이 에이전트**여야 한다고 강제했다. `member_avatar_exclusive_ck`는 한 멤버가 업로드 아바타와 이미지 아바타를 동시에 갖지 못하게 한다. [V]
- `settle_member_avatar_upload_in_tx`는 `avatar_media_id`만 쓰고, `clear_own_member_avatar_in_tx`는 `avatar_media_id`만 지운다. 사람이 이미지 아바타를 갖게 되면 앞의 것은 CHECK 위반(500), 뒤의 것은 「내 사진 지우기」가 이미지를 못 지우는 결함이 된다. [V — 시험으로 재현·수리]
- 에이전트 런의 「누가 불렀나」는 `agent_run.trigger_message_id`의 작성자다. 사람이 에이전트를 멘션한 REST 전송이 그 메시지다. [V]
- `find_visible_image_attachment_in_tx`(에이전트 자기 프로필용)는 DM을 제외하고 에이전트의 승인 채널 집합을 경계로 쓴다. 사람이 자기 에이전트와 말하는 곳은 DM일 수 있고, 경계가 되어야 하는 것은 승인 채널 집합이 아니라 **그 대화**다. [V]
- hosted 연결이 덮는 방(`hosted_connection_channel_ids`, ADR-0162 증보 2 B1~B6)에는 **소유자 ↔ 에이전트 1:1 DM이 자동으로** 들어가고(연결을 confirm한 사람이 소유자일 때), 소유자가 연 DM도 들어간다. 그래서 `oort_action_propose`의 핸들이 DM 채널을 가리킬 수 있고, 이 행동은 DM에서 끝까지 동작한다(시험 `…works_in_a_dm_with_the_agent_and_stays_inside_it`). 소유자가 열지 않은 DM에는 애초에 런이 서지 않는다(기존 규칙, 이 증보가 넓히지 않는다). [V]
- 승인 결정 경로의 역할 판정은 `decider_gate`/`GatePlan`(exhaustive match) 한 곳이고, 푸시 대상(ADR-0204 D7)이 같은 함수를 읽는다. 새 역할은 두 곳이 컴파일러에 의해 같이 정해진다. [V]

### V4-1. 결정 요약
| # | 결정 | 근거 |
|---|---|---|
| 1 | 행동 `member.avatar.set`, 인자는 **`{attachmentId}` 하나**. 대상·URL·바이트·프리셋 키는 스키마에 없다(`additionalProperties:false`) | 「내 얼굴은 내가 고른다」가 검증기가 아니라 스키마의 성질이 되게 |
| 2 | **대상 = 요청자 본인**. 서버가 런의 트리거 메시지 작성자(활성 사람)에서 도출한다. 에이전트가 쓴 문자열은 대상이 되지 못한다 | V1-a(이름이 대상이 되는 길 없음)의 사람판 |
| 3 | **소스 = 그 사람이 같은 대화에 올린 첨부만.** 작성자 = 요청자, 채널 = 런의 채널(DM 포함), 완료·삭제 안 됨·PNG/JPEG/WebP·≤5 MiB. 다른 사람의 첨부·다른 대화의 첨부는 존재하지 않는 id와 **같은** `InvalidArguments` | V3-2a(a)의 경계를 「에이전트가 읽을 수 있는 곳」에서 「그 대화·그 사람」으로 좁힘 |
| 4 | **승인자 = 사진 주인 본인뿐.** 워크스페이스 관리자도, 에이전트의 소유자도, 같은 방의 다른 사람도 승인·미리보기를 못 한다 | 관리자가 남의 얼굴을 정하는 길은 만들지 않는다 |
| 5 | 이미지 검사·재인코딩·sha256 핀·`staged → applied`·불변은 **V3-2a의 파이프라인을 그대로** 쓴다(입력 한 변 ≤**4096**·총 ≤16 MP[V4-10 2로 2048에서 올림], ≤5 MiB, PNG/JPEG/WebP 정지 이미지, 결과 ≤512²·≤512 KiB) | 새 디코더 경계를 만들지 않는다 |
| 6 | 저장·서빙은 131의 `agent_avatar_image`·`member.avatar_image_id`·기존 content 프록시. **기존 `members/me/avatar` 경로와는 포인터 단계에서 공존**한다(V4-6) | Drive에 서버가 쓸 길이 없고, Drive 파일을 별칭하면 회수 잡이 첨부를 지운다(V4-8) |
| 7 | 카드는 항상 **앱에서 열어 결정**한다(잠금 화면 승인 없음). 미리보기는 `avatar-preview`를 재사용하되 읽는 사람이 본인 하나 | 사진은 배너로 판단할 수 없다(2026-10-17 결정의 연장) |
| 8 | 한 사람에게 대기 카드는 하나(같은 행동·같은 대상 중복 `Conflict`), 에이전트당 대기 3개 상한은 그대로. **추가: 한 사람이 대상인 제안은 시간당 10회**(V4-10 5) | V1-e·V4-M-9 재사용 |
| 9 | Agent Port 전용(`Proposers::Any`, 팀 AI 목록에는 없다). 팀 AI는 런이 없어 「부른 사람」이 없다 | 대상 도출의 전제 |

### V4-2. 행동 계약
- **제안**: `oort_action_propose {handle, actionId:"member.avatar.set", args:{attachmentId}}`. `attachmentId`는 `oort_conversation_read`의 `imageAttachments[].id`다(V3-13 6). 핸들·임대·승인 채널·스코프 판정은 다른 행동과 같다.
- **도출(트랜잭션 안, 두 번)**: 제안 때와 결정 때 모두 `requester_of_run_in_tx`가 `(런, 제안 에이전트)`로 트리거 작성자를 읽는다. 작성자가 활성 사람이 아니면(에이전트·탈퇴·삭제·트리거 없음) 거절한다. 다른 에이전트의 런은 이 에이전트의 제안에 쓰이지 못한다.
- **소스 검사**: `find_requester_attachment_in_tx` — 작성자 = 요청자 AND 채널 = 런의 채널 AND 완료 AND 허용 mime AND 크기 상한 AND 메시지가 삭제되지 않음 AND 채널이 보관되지 않음. 이 검사는 Drive 읽기 **앞**에서 한 번, 카드를 쓰는 트랜잭션에서 한 번 더 한다.
- **검사·재인코딩**: V3-2a 공통 처리 1~3(매직 넘버, 헤더 치수, 디코더 할당 한도, 동시 디코드 2, 10초 상한, 재인코딩). 원본·메타데이터는 어느 경로로도 저장·서빙하지 않는다.
- **저장**: `agent_avatar_image`에 `staged`로 INSERT — `member_id`=요청자, `proposed_by`=제안 에이전트, `source='attachment'`. 승인이 만들어진 뒤 `approval_id`를 한 번 묶는다. 저장 인자는 `{avatar:{source:"staged", imageId, sha256, origin:"attachment"}}`이고 첨부 id·Drive 파일 id·바이트는 어디에도 남지 않는다. 핀은 `{target: <요청자>, avatar:{imageId, sha256}}`다.
- **카드**: 행 「대상」(서버가 읽은 표시 이름·핸들), 「프로필 사진」(현재 → 새 이미지), 「사진 출처」(내가 이 대화에 보낸 첨부). `action.preview`는 서버가 만든 값(`imageId`·`sha256`·`mime`·치수·크기·`origin`)뿐이다.
- **결정**: 판정 순서는 다른 행동과 같다 — 역할이 주체에 대해 판정되므로 인자를 다시 증명한 **뒤**에 한다. 결정자 ≠ 핀의 사람이면 403 `role_required`(승인 소모 없음). 오래돼 어긋난 카드(핀·해시)는 본인에게만 409 `action_args_invalid`로 말하고 나머지에게는 `role_required`다(대상 존재 여부를 말하지 않는다). 승인되면 한 트랜잭션에서 핀을 다시 확인하고(DB가 바이트를 재해시) `apply_human_avatar_image_in_tx`가 멤버 행을 잠근 채 이미지를 `applied`로, 포인터를 옮기고 `avatar_media_id`를 비우고 **이전 이미지 행을 지운다**.
- **거절·만료**: 기존 arm이 `staged` 행을 지운다(`args.avatar.source == "staged"`를 읽는 공용 arm이라 새 코드 없음). 얼굴은 그대로다.
- **감사**(값·바이트 없음, sha256은 앞 12자까지): `member.avatar.staged`(제안·카드 작성 시), `member.avatar.set`(적용, 행위자=본인, 주체=본인, `via_agent`·`approval_id`·출처·mime·치수·크기), `member.avatar.refused`(카드가 만들어지기 전에 거절된 제안, `reason` 코드).
- **결과 `ref`**: `{type:"member", id:<본인>}`(OpenAPI `WorkspaceActionRef.type`에 `member` 추가).

**거절 사유 표**(에이전트가 보는 것은 항상 맨 오른쪽 한 가지고, 사유는 감사 `reason`에만 남는다)
| 사유 | 감사 `reason` | 에이전트가 보는 것 |
|---|---|---|
| 런이 없거나 트리거가 사람이 아님·탈퇴·삭제 | `no_requester` | `InvalidArguments` |
| 첨부가 없음·남의 것·다른 대화·삭제된 메시지·미완료·비이미지·5 MiB 초과(DB 크기) | `attachment_not_available` | `InvalidArguments` |
| Drive에서 읽지 못함 | `drive_unavailable` | `InvalidArguments` |
| 실제 바이트가 5 MiB 초과 | `too_large` | `InvalidArguments` |
| 매직 넘버가 PNG·JPEG·WebP가 아님(GIF·SVG 포함) | `unsupported_type` | `InvalidArguments` |
| 움직이는 WebP | `animated` | `InvalidArguments` |
| 헤더 치수를 읽지 못함 / 한 변 > 4096·총 > 16 MP 또는 0 | `dimensions_unreadable` / `dimensions_out_of_range` | `InvalidArguments` |
| iPhone HEIC/HEIF(`ftyp` 브랜드 heic·heix·hevc·hevx·heim·heis·mif1·msf1·heif) | `heic_unsupported` | `InvalidArguments`(안내는 도구 스키마·런북이 한다) |
| 사람당 시간당 10회 초과 | `rate_limited` | `InvalidArguments`(Drive 읽기·디코드 전) |
| 디코드 실패·결과가 512 KiB 초과·타임아웃·디코더 대기 | `decode_failed`·`output_too_large`·`timeout`·`busy` | `InvalidArguments` |
| 알 수 없는 키(`memberId`·`targetHandle`·`url`·`dataBase64`…) | — (스키마·파서) | `InvalidArguments` |
| 같은 사람에게 대기 카드가 이미 있음 / 에이전트의 대기 3개 | — | `Conflict`(409) |
| 결정자가 사진 주인이 아님 | — | (결정 응답) 403 `role_required`, 승인 소모 없음 |
| 핀·해시가 어긋남 | — | (결정 응답) 409 `action_args_invalid`, 승인 소모 없음 |

### V4-3. 역할 `requesting_member`
`RequiredRole::RequestingMember`(와이어 `requesting_member`, 한국어 「사진 주인 본인」)는 「그 행동이 바꾸는 사람이 결정자」다. `gate_plan`의 exhaustive match가 `GatePlan::RequestingMember`를 정하고, 결정 경로(`execute_workspace_action`)는 해석된 `GateSubject::Member(person)`을 `input.member_id`와 비교하며, 푸시 대상(`CardAudience::allows`)은 같은 핀(`pinned_target_member`)의 사람 하나에게만 깨어난다. 어느 쪽도 관리자 분기를 갖지 않는다.

### V4-4. 입력 크기: 폰 사진이 거절된다 — 결정됨: (B) 4096·16 MP (V4-10 2, 아래 「결정 반영」 참고)
- 직접 업로드(ADR-0161 D-M3)는 **4096×4096·GIF 허용**이고, 에이전트 경로의 이미지 파이프라인은 **한 변 ≤2048·PNG/JPEG/WebP 정지 이미지**다(V3-13 2: 4096²에서 RSS 160~310 MB, 디코드 2건 동시). 4032×3024 폰 사진은 이 행동에서 **거절된다**. 시험이 이 사실을 못박는다(`…refuses_every_picture…`의 「a phone-size picture」).
- 이 행동의 대표 시나리오가 「폰에서 찍은 사진을 첨부」라는 점이 문제다. [확인 필요] 폰 첨부 업로드가 길이를 줄이는지(iOS 선택기의 「실제 크기」 옵션, HEIC→JPEG 변환 여부)는 이 증보가 실측하지 않았다 — UXUI/폰 쪽 확인이 필요하다. HEIC가 그대로 올라오면 mime 허용 목록(PNG/JPEG/WebP) 밖이라 이 행동도, 직접 업로드도 못 쓴다.
- 선택지: (A) **지금 상한 유지** — 에이전트 지시문이 「크면 줄여 다시 보내 달라고」 안내한다(구현됨). (B) 이 행동에만 **입력 상한을 4096으로 올리고** 동시 디코드를 1로 낮추거나, 큰 입력을 **축소 먼저** 디코드하는 경로(JPEG DCT 스케일 디코드)를 따로 만든다 — 메모리 실측(RSS)이 선행 조건이다. (C) 폰 클라이언트가 첨부를 올리기 전에 긴 변 2048로 줄인다(서버 변경 없음, UXUI 이슈).
- 초안의 구현은 (A)였다. **결정은 (B)**(V4-10 2). 위 문단은 초안 당시의 사실이고, 현행은 아래 「결정 반영」이다.
- **결정 반영(2026-10-25, #4385 2단계)**: `AGENT_AVATAR_IN_MAX_DIM` 2048 → **4096**, 새 `AGENT_AVATAR_IN_MAX_PIXELS` = **16 000 000**(헤더 치수의 곱, 디코더가 할당하기 전에 거절 — 4032×3024는 통과, 4096×4096은 거절). 축소는 디코드 뒤·회전은 축소 뒤라는 V3-13 2의 순서와 동시 디코드 2·10초 타임아웃은 그대로다. **RSS 실측**(macOS, 단일 디코드, debug 빌드 시험 바이너리 전체): JPEG 4032×3024 78 MB(EXIF 회전 포함 78 MB)·JPEG 4000² 98 MB·PNG 4000² RGBA 108 MB·WebP 4032×3024 99 MB·WebP 4000² 130 MB, 그리고 최악 형식으로 16비트 RGBA PNG 4000² **174 MB**·프로그레시브 JPEG 4000² 145 MB(4032×3024 114 MB) — 동시 2건이면 최악 약 350 MB(측정한 형식 기준; 서버 메모리 예산에 이 값을 넣는다). 원문 측정 기록은 작업 스크래치패드 `4385/rss/result.txt`. (V3-13 2의 160–310 MB는 4096² **회전을 축소 전에** 하던 때의 값이다.) debug 빌드의 디코드 시간은 4.7 s(JPEG 12 MP)~9.3 s(WebP 16 MP)로 10초 타임아웃에 근접한다 — release에서는 훨씬 빠르지만 타임아웃을 줄이지 않는다. **HEIC**(iPhone 기본 형식)는 거절한다: 첨부 목록(`imageAttachments`)에 올라오지 않고, 바이트가 HEIC로 판정되면 사유 코드 `heic_unsupported`(오류 문구 「HEIC/HEIF photos are not supported: 사진을 JPEG로 보내 주세요」)로 거절한다. 에이전트는 도구 스키마·런북 지시문에서 「사진을 JPEG로 보내 주세요」라고 안내하도록 배운다(V4-5).

### V4-5. 에이전트 지시문(제안 방법)
에이전트가 실제로 읽는 곳은 둘이다 — `oort_action_propose`의 도구 스키마 분기 `description`(`momo-mcp`)과 `docs/SELF_HOST_AGENT.md` 3.3.16b의 표 행·항목. 서버가 따로 주입하는 프롬프트는 없으므로 이 둘이 정본이고 같은 내용을 말한다: 누군가 사진을 보내며 「이걸로 내 프로필 사진 바꿔줘」라고 하면 `member.avatar.set`으로 제안한다. `attachmentId`는 `oort_conversation_read`의 `imageAttachments[].id`이고 **그 사람이 이 대화에 보낸 사진 하나**다. 대상은 말을 건 본인뿐이고 다른 사람의 사진·다른 대화의 사진은 쓸 수 없다. 그 사람이 카드에서 직접 보고 승인해야 바뀐다. 한 변 4096px(또는 16 MP)을 넘는 사진·GIF·움직이는 이미지·iPhone HEIC 사진은 거절되니(HEIC는 `imageAttachments`에 보이지도 않는다) 그땐 「사진을 JPEG로 보내 주세요」라고 부탁한다. 한 사람이 시간당 10회를 넘기면 같은 `InvalidArguments`로 거절된다. 제안 뒤에는 턴을 끝낸다(3.3.16b의 규칙 그대로).

### V4-6. 저장: 131 테이블을 사람에게 열고, 사람 쪽 두 경로를 고친다 (migration 148)
- 새 테이블은 없다. 148은 `agent_avatar_image_guard_insert` 하나를 바꾼다: **제안자(`proposed_by`)가 에이전트**이고 **주인(`member_id`)이 살아 있는 멤버**이면 된다(131: 주인이 에이전트). 사람이 이 테이블에 자기 행을 직접 넣는 길은 여전히 없다(제안자 = 에이전트). 불변 트리거·`approval_id` write-once·복합 FK(자기 몫 이미지만 가리킴)·`member_avatar_exclusive_ck`·RLS FORCE는 그대로다. 테이블 이름 변경은 범위 밖이다.
- `apply_human_avatar_image_in_tx`는 `apply_avatar_image_in_tx`와 **단어 하나**(`kind`)만 다르다. 에이전트 프로필 카드가 사람에게 이미지를 적용할 수 없고, 사람 카드가 에이전트에게 적용할 수 없다(시험).
- **공존(이 증보의 실제 「재사용」)**: 사람이 직접 올린 사진(`settle_member_avatar_upload_in_tx`)은 같은 UPDATE에서 `avatar_image_id`를 비우고 교체된 이미지 행을 지운다. 「내 사진 지우기」(`clear_own_member_avatar_in_tx`)는 업로드 포인터와 이미지 포인터를 함께 지우고 이미지 행을 지운다. 둘 다 이 증보 없이는 사람이 이미지 아바타를 가질 수 없어 생기지 않던 결함이다. 사람이 방금 고른 쪽이 늘 이긴다.
- 서빙: 변경 없음(V4-0).

### V4-7. 범위 밖과 이유
- **프리셋·`generated`(에이전트가 만든 이미지)·URL**: 사람의 얼굴은 그 사람이 보낸 사진이어야 한다. 에이전트가 그려 주는 사람 사진은 다른 결정이다.
- **다른 사람의 프로필을 바꾸는 행동**(관리자 대행 포함): 이 증보는 「본인만」이다.
- **표시 이름·소개·상태**(사람 프로필 텍스트): 별 증보. 사람 프로필의 신뢰 표면은 에이전트의 것과 다른 규칙이 필요하다.
- **카드 UI·「프로필 사진 지우기」 에이전트 행동·워크스페이스 아바타**: UXUI/별 이슈. 클라이언트에 닿는 서버 계약 두 가지를 함께 기록한다 — 역할 `requesting_member`(`momo-core`의 `approvals/actionRole.ts` 합성 역할 표에 없으면 카드가 「requesting_member만 승인할 수 있어요」라는 원문 토큰으로 읽힌다; 권고 문구 「사진 주인 본인」)와 결과 `ref.type: member`. 둘 다 #3791 계열 UXUI/코어 작업이다.
- **팀 AI 경로**: V4-1 9.
- **벤더(그록봇·dots·Muse)와의 실제 왕복**: 시험 범위 밖이며 `runtime-unverified`다.

### V4-8. 기각한 대안
| 대안 | 기각 이유 |
|---|---|
| 첨부의 Drive 파일 id를 `member_avatar_media` 행에 **별칭**으로 걸어 `members/me/avatar` 경로를 그대로 쓴다 | 서버가 Drive에 쓸 길이 없어 가장 싸 보이지만, 같은 Drive 객체를 첨부와 아바타 두 행이 가리키게 된다. 아바타 회수 잡(`avatar_reclaim`)은 교체·삭제된 아바타의 Drive 객체를 **지운다** — 사람이 사진을 한 번 더 바꾸면 **메시지 첨부의 원본이 사라진다**. 재인코딩도 없어 EXIF(위치)·폴리글랏이 그대로 서빙된다 |
| 관리자(또는 에이전트 소유자)도 승인할 수 있다 | 관리자가 남의 얼굴을 정하는 길이 된다. 「본인만」이 이 행동의 핵심이다 |
| `targetHandle`로 대상을 받는다 | 대상이 에이전트의 문자열이 되어 V1-a를 깬다. 런에서 도출하면 인자가 없다 |
| 첨부 대신 URL·base64를 받는다 | 외부 URL 금지(131), 사람 얼굴에 에이전트 생성물을 올리는 것은 V4-7 |
| 에이전트의 승인 채널 집합을 경계로 쓴다(V3-2a (a) 그대로) | DM을 제외해 「그록봇과 DM으로 말하며 사진을 보낸다」가 안 된다. 사람과 에이전트가 대화한 곳이 경계다 |
| `RequiredRole::AgentEditor`를 재사용한다 | 대상이 에이전트가 아니고 사람이며, 관리자 우회가 들어 있다 |

### V4-9. 보안 검수가 특히 볼 곳
1. 결정 게이트: `person != input.member_id`(approvals.rs, 주체 판정 직후)와 실행기의 백스톱(`execute_member_avatar_set`), 미리보기의 `target != viewer`, 푸시 대상. 넷 중 하나가 빠져도 시험 하나가 빨개져야 한다(사보타주 표).
2. 도출: `requester_of_run_in_tx` — 트리거 작성자가 사람인가, 런이 이 에이전트의 것인가. 이 도출이 에이전트가 고른 값에 의존하는 길이 있는가.
3. 소스 질의: 작성자·채널 두 조건과 DM(경계가 승인 채널 집합이 아님)의 의미.
4. 두 사람 경로의 공존 수리(148과 `settle`·`clear`)가 직접 업로드의 기존 계약(자기만·20회/시간·Drive 검증)을 건드리지 않는가.
5. 감사 3종이 값·바이트 없이 사유 코드만 남기는가.
6. 같은 사람에게 에이전트가 반복 제안해 카드를 쌓는 남용: 한 사람 한 카드·에이전트 대기 3개·디코드 동시 2·10초·**사람당 시간당 10회**(V4-10 5; 거절·스테이징 모두 센다, 한도 거절 자체는 세지 않아 창이 빠진다). 한도 검사는 Drive 읽기·디코드 **앞**이다.
7. 입력 한도 4096·16 MP(V4-10 2)의 메모리 실측(V4-4 결정 반영)과 동시 2의 곱, HEIC 판정이 디코더 앞에서 끝나는가.

### V4-10. 결재 기록 (planner 위임 결정, 2026-10-25)
성재가 「결정 부탁드릴 것은 너가 권장으로」라고 위임한 범위에서 planner가 아래와 같이 정했다. 다섯 건의 원문 질문은 초안(Proposed)에 있던 그대로다.
1. **Accepted 조건**: 독립 보안 검수가 Blocker 0·High 0으로 통과하면 이 증보를 Accepted로 한다(검수 판정은 PR 본문). Status의 「성재 Accepted 결재」는 위 위임과 owner 10-25 요청 「모바일에서도 grok을 통해서 내 프로필을 바꿀 수도 있는거지 ?」로 갈음한다.
2. **입력 한도 = (B)**: 서버가 한 변 4096·총 16 MP까지 받고 저장 크기로 줄인다. 폰 사진(4032×3024)이 그대로 된다. HEIC는 거절하되 오류 문구와 에이전트 지시문에 「사진을 JPEG로 보내 주세요」(V4-4 결정 반영).
3. **`agent_avatar_image`를 사람에게 여는 방식(148)**: 수용. 별도 테이블은 두지 않는다.
4. **소유자 아닌 사람이 부른 경우**: 허용(대상 = 요청자 본인이라 안전).
5. **시간당 상한 = 사람당 10회**(V4-9 6). 초과는 `InvalidArguments`·감사 사유 `rate_limited`.
6. **migration 번호**: 초안은 147이었으나 형제 #4381(PR #4395)이 `147_mem_api_execute_lockdown.sql`을 먼저 쓰므로 이 증보의 migration은 **148**이다(planner 결정 6).
7. **승인 카드 UI는 #4394로 분리**(범위 밖): `actionRole.ts` 합성 역할 표의 `requesting_member`·`ref.type: member`·`avatar-preview` 렌더.

### V4-11. 구현 슬라이스와 수용 기준(red proof)
한 슬라이스(#4385, base `track/engine`): migration 148 · 레지스트리·역할·결정기·푸시 · 소스·도출 질의 · 제안 준비·스테이징·감사 · 미리보기 판정 · 사람 경로 공존 수리 · OpenAPI·런북·도구 스키마. 각 시험은 해당 분기를 지우면 실패해야 한다(PR 본문의 사보타주 표가 정본이다).
- 레지스트리: 역할 `requesting_member`, 스키마의 유일한 키 `attachmentId`, 항상 앱에서 열기, `ACTIONS`·도구 enum·OpenAPI 9개 일치.
- 제안: 남의 첨부·다른 대화 첨부·GIF·4096 초과·16 MP 초과·HEIC·비이미지·미완료·미결속·없는 id는 **같은 응답**이고 `staged` 행 0개. 4032×3024 JPEG는 200이고 저장은 512×384. 한 사람이 시간당 10회를 넘기면 거절(9회에서는 통과, 다른 사람의 기록은 세지 않음, 한 시간이 지난 기록은 세지 않음). 대상·URL·바이트 키는 `InvalidArguments`. 관리자가 멘션해 만든 런으로는 요청자의 파일을 쓰지 못한다. 대조군으로 같은 설정에서 요청자의 파일은 200.
- 카드: 핀의 대상 = 요청자, 저장 인자에 첨부 id·Drive id 없음, 스테이징 행의 주인 = 요청자·제안자 = 에이전트.
- 미리보기·결정·푸시: 요청자만 200, 관리자·에이전트 소유자·다른 방 멤버는 404/403 `role_required`·승인 pending·포인터 불변. 바이트를 바꾼 뒤 결정하면 409 `action_args_invalid`.
- 적용: 포인터·`applied`·서빙 바이트 = 서버가 쓴 것, 감사 행위자=주체=본인·값 없음. 거절·만료는 `staged` 삭제·얼굴 불변. 한 사람 한 카드(409).
- 공존: 에이전트가 정해 준 이미지가 있는 사람이 직접 올리면 성공하고 이미지 행이 사라진다. 「내 사진 지우기」는 이미지도 지운다. 에이전트용 apply가 사람에게, 사람용 apply가 에이전트에게 적용되지 않는다. 사람이 이 테이블에 직접 INSERT하면 거절.
- 도출: 에이전트가 쓴 트리거·다른 에이전트의 런·탈퇴한 사람은 요청자가 없다. DM의 요청자 파일은 찾고 다른 대화·남의 파일·삭제된 메시지·크기 초과는 못 찾는다.
- DM: 소유자의 1:1 DM에서 런이 서고 같은 대화의 파일만 쓰이며 본인만 승인한다(E2E). 다른 대화의 본인 파일은 거절.
- 미검증 표시: 벤더(그록봇·dots·Muse)와의 실제 왕복, 폰·웹 승인 카드 표시(UXUI), 폰 첨부의 실제 크기·형식(HEIC 변환 여부; V4-4)은 `runtime-unverified`다.

### V4-12. 독립 보안 검수 기록 (2026-10-25, #4385 2단계, 새 Sonnet 검수자 1회)
판정 **PASS (Blocker 0, High 0)**. 결정 게이트 4곳·대상 도출·소스 질의는 닫혀 있고 남의 얼굴을 바꾸는 길을 찾지 못했다. 검수가 남긴 것과 처리:
- M1(Medium) 대기 카드·에이전트 대기 3개로 `Conflict`가 나는 제안은 Drive 읽기·디코드가 끝난 뒤라 시간당 10회에 세지지 않는다 → **수용**. 에이전트는 유효한 런 핸들이 있어야 하고 디코드는 동시 2·10초·5 MiB로 묶여 있다(같은 성질이 `agent.profile.update`의 아바타 경로에도 이미 있다). 사전 점검으로 옮기는 것은 후속.
- M2(Medium) 거절 시험의 대조군이 새 시간당 한도에 걸릴 수 있다 → **수리**(시험이 대조군 앞에서 거절 기록을 2시간 전으로 민다). 한도 시험은 경계(10건이면 거절·9건이면 통과)와 다른 사람의 기록·한 시간 지난 기록을 센다.
- M3(Medium) 메모리 실측에 최악 형식이 없다 → **측정해 V4-4에 추가**(16비트 RGBA PNG 174 MB, 프로그레시브 JPEG 145 MB).
- L1~L5: 한도 검사의 락 없음(동시에 오면 10을 조금 넘길 수 있다 — 허용), 사람 한도는 에이전트별이 아니라 사람별이라 한 에이전트가 다른 에이전트의 몫을 쓸 수 있다(의도), 감사 홍수는 인증된 에이전트에 한한다, 사진 주인이 아닌 방 멤버도 카드를 **거절**은 할 수 있다(모든 승인 카드의 기존 규칙, 얼굴은 바뀌지 않는다), 148은 131의 「주인=에이전트」 DB 가드를 코드 가드(resolver 주체·`prepared.for_member` 일치·`kind` 분기)로 옮겼다(시험 있음), V4-2 표 갱신. 모두 수용 또는 문서화.

## 증보 2026-10-27 — 먼저 제안과 메시지 고정: `oort_action_initiate`·`message.pin`·`message.unpin` (v5, #4659)

- Status: **Accepted** (2026-10-27, owner 결재 — planner가 U-m 질문 일곱 개를 권장안과 함께 물어 「권장대로 진행하면서」. 일곱 개 모두 권장안이다). 독립 보안 검수 기록(U-l)은 붙었다(r1: Blocker 0 · High 3 수정, 확인 1회에서 H1·H2 닫힘, H3 잔여는 검수자 수정안대로 반영했고 재확인은 하지 않았다). 결재로 ADR-0100 머지 조건이 충족됐다. 다만 N3(먼저 제안 서버)는 U-g 선행 조건(개발자·CLI 토큰의 결정 차단, #4660)이 충족된 뒤에만 머지한다.
- 발제: owner 2026-10-27 요청의 요지. planner(터미널의 Claude Code)가 oort 에이전트로 연결돼 있을 때(#4616), 누가 시키지 않아도 「비공개 채널 `qa`를 만들까요?」 승인 카드를 올린다. owner는 승인 탭만 누른다. 승인되면 에이전트가 안내문을 올리고 **고정**한다(#4290). 지금은 둘 다 막혀 있다. 제안은 job의 handle이 있어야 하고(§1.2·D2), 메시지 고정은 에이전트가 할 수 있는 행동에 없다.
- 기안: Sonnet 5.5 엔진 워커 (#4659). 근거는 이슈 #4659·#4616·#4290·#4617 본문, planner 리서치(2026-10-27, 비공개)의 「oort 현재 상태」 8·9번 요지, 그리고 아래 U-0의 코드 실측이다.
- Consumes: 이 ADR의 §2·D1~D4·V1·V3·V3-6·V4-1·V4-10 · ADR-0162 D3·D4·증보 2(B2·B6-1)·증보 5(G2) · ADR-0199 · ADR-0200 D1·증보 4 · ADR-0214 · ADR-0100
- 표기: [V] 코드·문서 직접 확인(track/engine `16ad74731`, 읽기만 했고 실행하지 않았다 — `runtime-unverified`) · [추정] 이 증보가 정한 값 · [확인 필요] 구현 전 실측
- 이 증보가 **의도적으로 바꾸는 것** 다섯:
  1. §2의 「run과 분리된 승인 레코드」 기각은 그대로다(안 A1). 기각 이유 (c) 「hosted 제안은 항상 claim한 job의 run 안에서 일어난다」의 **전제만** 푼다. 승인은 항상 run 안에서 일어나지만, 그 run이 job에서만 태어나지는 않는다(U-a).
  2. `oort_action_propose`는 handle 필수 그대로다. 사람이 부르지 않은 제안은 handle 없는 새 도구 `oort_action_initiate`로 한다. ADR-0162 D3의 닫힌 tool→scope 표에 한 줄을 더하고, hosted 승인 가능 scope 집합에 항목 하나를 더한다(U-b).
  3. V3-6 「제안 시간당 상한 없음」은 사람이 시킨 제안에 그대로 유효하다. 아무도 부르지 않은 제안에는 상한을 둔다(U-d).
  4. 모든 `workspace_action`의 결과(승인·거절·만료)가 hosted 연결이 있는 제안자의 인박스에 `agent_run` 참조로 간다. 사람이 시킨 제안에도 적용된다(U-f).
  5. 에이전트가 메시지를 고정·해제하는 행동 둘을 레지스트리에 더한다(U-e). 에이전트 bearer가 고정 REST를 직접 부르는 길은 계속 닫혀 있다.
- **바꾸지 않는 것**: D2(제안 → 승인 → 실행, 실행은 승인자의 권한) · D3 위험 등급(모든 변경은 `approval`) · D4(1회 시크릿) · 한 run 한 제안 · V1-a~e · `instructions` 불가침 · 무승인 위임 미룸(V7) · hosted 연결의 confirm은 사람의 행동 · `approval.run_id NOT NULL` · `schema_v0.sql`.

### U-0. 코드로 확인한 사실 (2026-10-27)

1. **제안 도구는 handle이 필수다.** `oort_action_propose`의 입력 `required`는 `["handle","actionId","args"]`다(`server-rust/crates/momo-mcp/src/tools.rs:808`). 서버는 handle을 `bound_handle`(`bins/momo-server/src/routes/agent_port_tools.rs:1484-1503`: 워크스페이스·에이전트·연결·승인 채널)과 job lease 잠금(`:1976-1991`)으로 증명한다. handle은 `oort_jobs_claim`·`oort_job_start`가 내준 job의 것뿐이다. 그래서 사람이 부르지 않은 run에서는 제안할 수 없다.
2. **막힌 것은 제안 하나뿐이다.** `oort_message_post`는 승인 채널과 멤버십 두 조건만 보고 handle 없이 쓰며 `{messageId, seq}`를 돌려준다(`agent_port_tools.rs:948-`). `oort_conversation_read`는 메시지 `id`를 낸다(`:841`).
3. **승인은 run에 묶인다.** `approval.run_id`는 `NOT NULL`이다(`server/Migrations/001_init.sql:310`). 결정자는 `approval.channel_id`의 활성 멤버여야 한다(`routes/approvals.rs:766`). 만료는 notifier 스윕이 run을 `timed_out`으로 끝낸다(`bins/momo-notifier/src/approval_sweep.rs`, 결정 쪽은 `approvals.rs:3656` `expire_run`).
4. **서버가 run을 직접 낳아 승인에 묶는 선례가 있다.** 인플레이스 채널 승인(ADR-0162 증보 5 G2)은 run을 `awaiting_approval`로 태어나게 하고(`crates/momo-agent/src/run.rs:417` `create_held_agent_run_in_tx`) job을 쓰지 않는다. 동시 실행 상한은 이 run을 세지 않는다(`run.rs:935-957`, `input.hold='channel_grant'`).
5. **동시 실행 상한을 읽는 곳**은 work 요청 생성(`routes/agent_runs.rs:400-412`, `live > max`이면 409)과 관리형 worker다. 승인 대기 run 하나가 그 에이전트의 work 요청을 막는 문제는 notifier 스윕 머리말이 이미 적었다(`approval_sweep.rs` 앞머리). hosted 멘션은 상한으로 막히지 않는다.
6. **승인 결과는 제안 에이전트의 인박스에 가지 않는다.** 결과 줄은 raw 경로 `send_message_in_tx`로 쓰여 인박스에 투영되지 않는다. 투영하는 곳은 제품 send spine·`oort_message_post`·게이트웨이 완료뿐이다(`crates/momo-messaging/src/message.rs:921-934` 주석). 투영돼도 작성자는 건너뛴다(`hosted_inbox.rs:423`). 결과 줄의 작성자는 제안한 에이전트다(`approvals.rs:2099-2128`). 사람이 run을 취소할 때만 `agent_run` 참조가 간다(`agent_runs.rs:1364`). 즉 지금 모든 `workspace_action`의 결과는 에이전트가 깨어나 대화를 다시 읽어야만 보이고, 깨울 신호가 없다.
7. **사람의 고정 경로가 있다.** `PUT/DELETE /v1/workspaces/{ws}/messages/{id}/pin`(`bins/momo-server/src/lib.rs:729`) → `momo_messaging::set_pin_in_tx`(`crates/momo-messaging/src/interaction.rs:1555`). 채널 활성 멤버면 누구나 하고, 한 채널 100개(`CHANNEL_PIN_LIMIT` `:84`)이며, 삭제된 메시지는 고정할 수 없다. 방송 `message.pinned`·`message.unpinned`와 감사 `message.pinned`·`message.unpinned`가 같은 트랜잭션에 나간다(`routes/messages.rs:926` `record_interaction_audit`). 에이전트 bearer 표에 이 경로는 없다(`crates/momo-auth/src/agent_scope.rs:373-390` 시험). 에이전트가 고정하는 행동은 `ACTIONS`에도 없다(`crates/momo-agent/src/actions.rs:1054-1202`).
8. **소유자 1:1 DM은 연결이 자동으로 덮는다.** 단 에이전트에게 소유자가 있고 그 연결을 confirm한 사람이 소유자일 때만이다(ADR-0162 증보 2 B2·B6-1). DM 열기는 멱등이다(`crates/momo-messaging/src/dm.rs:154` `open_direct_message_in_tx`, 쌍 유일 인덱스). 사람이 닫은 DM도 워터마크보다 큰 seq의 메시지가 오면 다시 보인다(`crates/momo-messaging/src/dm_closure.rs` 머리말).
9. **사람을 run에서 도출하는 함수는 트리거 메시지가 있는 run만 사람을 낸다**(`crates/momo-messaging/src/agent_avatar.rs:772` `requester_of_run_in_tx`, 메시지 JOIN). 트리거 메시지가 없는 run에서는 `member.avatar.set`과 `oort_card_suggest`가 거절된다.
10. **대기 3개 상한**은 `server_in_place` 출처만 빼고 센다(`crates/momo-agent/src/approval.rs:225-249`). 인플레이스 문서는 「다른 모든 workspace_action은 에이전트가 제안했고 origin이 없다」고 적는다(`in_place_grant.rs:37-39`). 이 문장은 이 증보로 바뀐다.
11. **제안 속도 제한은 일부러 없다.** V3-6 결재 4. 이유는 「매번 사람 승인」이었다.
12. **hosted scope 어휘는 `text[]` 열 외에 CHECK 3개가 열거한다**(069·074·074). `workspace:propose`를 더한 087이 셋을 다시 썼다. 동의 화면 문구는 코어 `hostedAgents/approval.ts`·`model.ts`에 있다.
13. **워크스페이스 설정 bag에는 불리언 키 선례가 있다**(`team_ai_fast_path`, `crates/momo-settings/src/workspace_settings.rs:126`). 에이전트의 `workspace.settings.update`가 바꿀 수 있는 키는 `welcome_prompt`·`role_labels` 둘뿐이다(V7).
14. **잠금 화면 승인은 앱에서 열어야 하는 카드에 닫혀 있다.** `opens_in_app`(`actions.rs:390`)이 읽는 payload 경로는 푸시 투영에 실린 것뿐이고, `origin`은 이미 실린다(`crates/momo-agent/src/decider.rs` 머리말).

### U-1. 결정 요약

| 결정 | 정한 것 | 권장 | 결재 |
|---|---|---|---|
| U-a 그릇 | 한 호출이 run(`awaiting_approval`)·승인·카드를 낳는 새 도구 | A3 한 호출 | owner (Q1) — §2 기각을 다시 여는 일이라서 |
| U-b 누가·무엇을 | 연결 scope + 닫힌 4종 + 워크스페이스 끄개 | P1 scope, K1 설정 키 | owner (Q2·Q3·Q4) |
| U-c 카드 자리 | 소유자와의 1:1 DM, 항상 앱에서 연다 | C1 | planner 위임 기본값 |
| U-d 남용 방지 | 대기·속도·중복·수명·재증명·감사 | 시간당 6·하루 20 | owner (Q5: 숫자만) |
| U-e 메시지 고정 | `message.pin`·`message.unpin`, 승인 필요, 승인자 명의로 같은 함수 | E1 승인 필요 | owner (Q6) |
| U-f 결과 알림 | 승인·거절 때 인박스 `agent_run` 참조 + 같은 id 재호출(만료는 재호출이 파생) | F2 | planner 위임 기본값 |

### U-a. 시키지 않은 제안의 그릇 (이슈 D-a)

§2는 「run과 분리된 승인 레코드」를 기각하며 이유 셋을 댔다. (a) `approval.run_id NOT NULL`을 풀어야 한다. (b) 만료 스윕·레일 표시가 갈라진다. (c) hosted 제안은 항상 claim한 job의 run 안에서 일어나므로 필요 없다. 이 증보는 (c)의 전제가 깨졌다고 본다. 아무도 부르지 않은 제안에는 job이 없다. 대안이 세 이유에 어떻게 답하는지 본다.

| 안 | 모양 | 세 이유에 대한 답 | 비용 |
|---|---|---|---|
| A1 run 없는 승인 | `approval.run_id`를 nullable로 | (a) 정면으로 푼다. (b) 갈라진다 | DDL 변경에 더해 `LockedApproval`·`OverdueApproval`·run 경유 결정 라우트·인박스 투영·푸시 대상·run 원장 트리거(128)·TS `runId` 모델이 모두 None을 배워야 한다. 동시 실행 상한·park 가드·`oort_run_complete` 가드가 승인 쪽에서 사라진다 |
| A2 두 단계 | `oort_run_open`이 handle을 주고, 그 handle로 기존 `oort_action_propose` | (a)(b) 지킨다. (c)는 job을 흉내 낸다 | 봉인된 handle이 `job_id`·`lease_id`에 묶여(`momo-mcp/src/handle.rs:43`) job 없는 handle을 만들려면 태어날 때 lease가 잡힌 outbox job이 필요하고, 그 job이 인박스에 비치지 않게 막아야 한다. 제안 없이 떠난 run은 `running`으로 남아 lease 스윕(+2시간, ADR-0200 D1-4)까지 동시 실행 상한을 먹는다. 호출이 둘이고 상태가 둘이다 |
| **A3 한 호출 (권장)** | 새 도구 `oort_action_initiate`가 run을 `awaiting_approval`로 태어나게 하고 승인·카드를 한 트랜잭션에 쓴다 | (a)(b) 그대로 지킨다. (c)는 「승인은 항상 run 안에서 일어난다」로 고친다 | 새 도구 1·새 trigger 1·새 scope 1(U-b)·hold 값 1. job·handle·outbox는 없다. 선례가 있다(U-0 4) |
| A4 handle 선택화 | `oort_action_propose`가 handle 대신 `channelId`를 받는다 | A3와 같다 | 도구는 늘지 않지만 `required`가 흔들려 기존 계약 시험과 모델의 사용 규칙이 바뀐다. 더 나쁜 점은 이미 `workspace:propose`를 승인한 연결이 새 scope 없이 먼저 제안하게 된다는 것이다. 사람이 동의 화면에서 읽은 「요청받았을 때의 제안」을 조용히 넓힌다 |
| A5 클라이언트 실행 | 에이전트는 카드만 남기고, 사람이 누르면 클라이언트가 REST를 부른다 | §2가 이미 기각했다 | 「에이전트가 제안했다」 감사가 없고 폰·다른 기기에서 결정할 수 없다 |

**권장: A3.** 이유는 셋이다. 첫째, `approval.run_id NOT NULL`·만료 스윕·레일·원장·결정 라우트·`oort_run_complete` 가드를 하나도 건드리지 않는다. DDL은 U-b의 scope 어휘 CHECK 재작성 한 건뿐이다. 둘째, 선례가 있어 새 상태가 없다. 셋째, 새 능력에 새 이름(도구·scope)이 붙어서 기존 연결이 조용히 넓어지지 않는다.

**A3 계약**
- 입력은 `{clientRequestId, actionId, args, rationale?}`다(`additionalProperties:false`). `clientRequestId`는 uuid 필수다. handle·채널·수신자·카드 자리를 받는 키는 없다.
- 한 트랜잭션(`momo_db::with_tenant_tx`)에서 차례로 한다. ① 에이전트 `member` 행 잠금(대기·속도 계산을 직렬화한다. 기존 `lock_agent_and_count_pending_workspace_actions_in_tx`와 같은 잠금) ② 문 조건(U-b-4) ③ 인자 검증·해석(기존 `validated_action_args`·`resolve_action_in_tx`. 이름·핸들·채널을 서버가 해석한다, V1-a/b) ④ 대기·속도·중복 검사(U-d) ⑤ 위 조건이 **모두 통과한 뒤에만** 소유자 1:1 DM을 멱등으로 연다(U-c) ⑥ run을 `awaiting_approval`로 태어나게 한다(`create_held_agent_run_in_tx`, 새 trigger) ⑦ 승인 INSERT(`payload.origin="agent_initiated"`) ⑧ 카드(`send_message_in_tx`) ⑨ 감사. 하나라도 실패하면 전부 없다.
- run은 `trigger_message_id`가 NULL이고 `input = {"hold":"agent_initiated"}`다. `agent_run.input`에는 에이전트가 쓴 문자열이 없다. 새 trigger `RunTrigger::AgentInitiated { agent_member_id, client_request_id }`의 멱등 키는 `agent_initiated:<AGENT>:<ID>`다(`agent_run_idem_uniq`가 DB에서 중복을 막는다). job·outbox `gateway` 행·인박스 `agent_job` 참조는 0이다.
- **수명은 서버가 소유한다.** 에이전트에게는 이 run을 닫거나 갱신할 handle이 없다. 승인 → `succeed_parked_run_in_tx`, 거절 → `cancelled`, 만료 → `timed_out{approval_expired}`, 사람의 run 취소 → 기존 경로다. 만료 줄은 답할 트리거 메시지가 없어 조용하다(`approval_sweep.rs`의 기존 규칙).
- **동시 실행 상한에서 뺀다.** `live_run_count_in_tx`의 hold 술어를 `IN ('channel_grant','agent_initiated')`로 넓힌다. 빼지 않으면 먼저 제안 카드 하나가 소유자의 응답을 기다리는 동안 그 에이전트의 work 요청이 409가 된다(U-0 5).
- 응답은 `{approvalId, status:"pending", expiresAtMs, cardMessageId}`다. 같은 `clientRequestId`로 다시 부르면 지금 상태를 돌려준다(U-f). 같은 id에 다른 `actionId`·`args`면 `Conflict`다. 비교는 승인 payload의 정규화 인자와 pins로 한다(run `input`은 상수라 비교할 수 없다. 충돌을 409로 답하는 모양만 work 요청의 `client_run_id` 규칙을 따른다, `agent_runs.rs:381-389`).
- 도구 설명문(모델이 읽는 곳)에는 네 가지를 못박는다. 아무도 부탁하지 않은 일에만 쓴다. 소유자가 DM 카드에서 결정한다. 거절된 제안을 같은 모양으로 다시 올리지 않는다. 카드를 올린 뒤 턴을 끝내고 결과는 같은 `clientRequestId`로 확인한다. 키워드는 골든 시험으로 잠근다(`agent_conversation_rules.rs` 방식).

**시험 의무 (ADR-0214: 아래는 해당 분기를 지우면 빨개져야 한다)**
- `approval.run_id`는 마이그레이션 뒤에도 `NOT NULL`이다(스키마 시험).
- 한 호출은 run 1·approval 1·카드 1이고 job·outbox `gateway`·인박스 `agent_job` 참조는 0이다. 카드 쓰기를 실패시키면 run·approval·새 DM이 0이다(트랜잭션 경계를 지우면 실패).
- 에이전트의 어떤 도구도 이 run을 닫거나 바꾸지 못한다. 다른 run의 handle로도 닿지 않는다.
- 만료 스윕이 이 run을 `timed_out{approval_expired}`로 끝내고, 어떤 스톨 스윕(`run_stall_sweep`)도 건드리지 않는다. 트리거 메시지가 없어도 스윕이 정상 종결한다.
- **대기 중 `agent_initiated` run이 있어도 work 요청이 상한에 막히지 않는다**(hold 술어를 되돌리면 실패).
- 같은 `clientRequestId` 재호출은 run 1·approval 1이다.
- 이 run에서 `member.avatar.set`·`oort_card_suggest`는 거절된다(트리거 메시지 없음).
- 회귀: `oort_action_propose`의 `required`는 `handle`을 그대로 포함한다.

### U-b. 누가, 무엇까지 (이슈 D-b)

**U-b-1. 허가를 어디에 적나**

| 안 | 모양 | 장점 | 비용 |
|---|---|---|---|
| **P1 연결 scope (권장)** | 새 scope `workspace:initiate`. 관리자가 연결을 confirm(또는 OAuth consent)할 때 한 번 승인한다. 기본 요청에는 넣지 않는다(로그인 연결의 401은 말하고 사람이 덜어 낸다: ADR-0162 증보 21 DP1) | ADR-0162 D3·D4의 방식 그대로다. `tools/list`가 토큰∩승인 교집합만 보이므로 허가 없는 연결에는 도구가 목록에도 호출에도 없다(unknown tool). 기존 연결은 승인 범위가 그대로라 조용한 승격이 없다. 「이 연결이 무엇을 할 수 있나」를 승인 화면 한 곳에서 읽는다 | hosted scope CHECK 3개(069·074·074) 재작성 migration 1건(087 방식), Rust 상수 `HOSTED_AGENT_SCOPES`(`momo-auth/src/hosted_connection.rs:32`, 7개에서 8개로)와 OpenAPI `HostedAgentScope`·`momo-mcp` scope 시험·동의 화면 줄(`hostedAgents/model.ts`·`approval.ts`), ADR-0162 D3 닫힌 표 한 줄. 바꾸려면 재연결이다 |
| P2 에이전트 열 | `agent.initiative_enabled boolean NOT NULL DEFAULT false`(134 `thread_reply_wake` 선례). 기존 `workspace:propose`로 도구가 보이고 호출 때 열을 증명한다. 소유자·admin이 프로필 PUT 선택 필드로 켜고 끈다 | CHECK 무접촉. 아무 때나 켜고 끌 수 있다. 재연결이 필요 없다 | 능력이 자격증명에 적히지 않아 승인 화면에서 읽을 수 없다. `workspace:propose`를 가진 연결의 도구 목록에는 꺼져 있어도 늘 보여 모델이 시도한다. 재연결 때 값을 되돌리는 규칙이 따로 필요하다 |
| P3 워크스페이스 스위치만 | 에이전트별 구분 없음 | 가장 단순하다 | 한 에이전트를 열면 모두 열린다. 기각 |

**권장: P1.** 이유는 이 문이 Agent Port에서 처음 생기는 「시키지 않아도 사람을 부르는」 능력이라는 점이다. Agent Port의 능력은 지금까지 전부 사람이 승인한 scope로 자격증명에 적혀 왔다(`workspace:propose`·`messages:write` 등). 이번만 열에 적으면 「이 연결이 할 수 있는 일」이 두 곳으로 갈린다. P1의 비용(CHECK migration, 재연결)은 087이 한 번 치른 모양 그대로이고, planner 연결(#4616)을 이 기능이 나온 뒤에 하면 재연결 마찰도 없다. 먼저 했다면 한 번 다시 연결한다. 순간 끄기는 U-b-3의 끄개와 에이전트 정지가 맡는다.

- 증보 포인터(2026-12-27, #8092): 관리자가 한 번 승인하는 자리는 confirm · OAuth consent에 하나가 더 있다. 전 권한 초대([ADR-0162 증보 20](0162-external-agent-reception-agent-port.md#full-invite-and-seat) SY1)에서는 초대를 만드는 관리자가 그 초대에서 전 권한을 고르는 것이 이 scope의 승인이다. 기본 요청에 넣지 않는 것은 그대로다.

**U-b-2. 먼저 제안이 닫힌 목록 (정의는 한 곳)**

레지스트리 `WorkspaceAction`에 필드 `initiative: bool`을 둔다(D1: 정의는 한 곳). `oort_action_initiate`의 `actionId` enum과 OpenAPI enum은 거기서 파생되고, 드리프트 시험이 셋을 잰다(`the_action_ids_are_one_list_in_three_places`와 같은 자리).

| 행동 | 먼저 제안 | 이유 |
|---|---|---|
| `channel.create` | 허용. **`kind`는 `private`만** | 공개 채널은 워크스페이스 전체에 보이는 면이라 사람이 시킬 때만. `addProposer`(기본 true)는 허용한다(V3). 이 행이 에이전트의 읽기 범위를 새 채널 하나만큼 넓히므로 카드의 「이 에이전트도 참여」 행을 늘 보인다(Q4) |
| `channel.member.add` | 허용 | 에이전트가 볼 수 있는 채널에 한하고 역할은 `member` 고정(V1·V2). 카드가 서버가 해석한 이름을 보인다 |
| `message.pin` | 허용 | U-e |
| `message.unpin` | 허용 | U-e |
| `hosted.channels.grant` | **제외** | 이미 있는 채널로 에이전트가 자기 읽기 범위를 넓히는 유일한 길이다(V5가 가장 좁게 둔 이유). 시키지 않았는데 청하는 것은 권한 상승의 정석이다 |
| `agent.rename`·`agent.profile.update` | 제외 | 신원·사칭 표면이고 다른 에이전트가 대상이 될 수 있다(V4·V4-M) |
| `agent.invite` | 제외 | 새 에이전트를 데려오고 연결 코드가 따른다 |
| `invite.create` | 제외 | 가입 자격(1회 시크릿)이다 |
| `workspace.settings.update` | 제외 | 환영 문구는 다른 에이전트의 지시문이다(V7) |
| `member.avatar.set` | 제외 | 사람의 얼굴이고 요청자가 필요하다. 트리거 메시지가 없는 run에서는 구조적으로 불가능하다(U-0 9) |
| `member.role.set`·`webhook.create` | 해당 없음 | 실행기가 없다 |
| 팀 AI 전용 4종 | 해당 없음 | 에이전트 포트에서 제외(기존) |

1회 시크릿을 만들거나(`secret_delivery`가 `None`이 아닌 행동) 에이전트·지시문·읽기 범위를 건드리는 행동은 `initiative`가 켜지지 않는다. 시험이 이 불변식을 레지스트리 전수로 잰다. *(증보 v9, 2026-11-22, Accepted 2026-11-23: 위 표에 `expression.create` 한 줄이 더해진다 — 허용, 낱개 한 장만. 이 행동은 시크릿·에이전트·지시문·읽기 범위 어느 것도 건드리지 않아 이 불변식은 그대로다.)*

**U-b-3. 관리자 끄개 (이슈 D-d의 kill switch)**

| 안 | 모양 | 판정 |
|---|---|---|
| **K1 설정 키 (권장)** | 워크스페이스 설정 bag의 불리언 키 `agent_initiative`(없으면 켜짐). admin이 기존 설정 REST로 바꾼다. `ALLOWED_SETTINGS_KEYS`와 `validate_settings_value`에 한 줄 | 즉시 효력, DDL 없음, 선례(`team_ai_fast_path`)가 있다. **에이전트의 `workspace.settings.update`는 이 키를 바꾸지 못한다**(허용 키는 두 개뿐) |
| K2 운영자 환경변수 | 인스턴스 전체 | 재시작이 필요하고 워크스페이스 admin이 만질 수 없다 |
| K3 에이전트 정지만 | 기존 `agent_profile.paused` | 있는 장치지만 그 에이전트의 모든 도구가 같이 멎는다. 보조 수단으로 남는다 |

끄면 새 `oort_action_initiate`는 모두 같은 `Unavailable`이고(감사 reason `switch_off`), 이미 올라온 카드는 결정 때 재증명에서 걸려 실행되지 않는다(U-d 「재증명」 행). 거절은 언제나 가능하다.

**U-b-4. 먼저 제안이 열리는 조건 (모두 만족해야 한다. 1~6이 아니면 에이전트에게는 같은 `Unavailable`, 7이 아니면 `Conflict`)**
1. 연결이 active·증명됐고 `workspace:initiate`가 토큰과 승인 양쪽에 있다(도구 가시성이 걸러 주지만 호출 안에서 다시 증명한다. ADR-0162 증보 4 J2 방식).
2. 에이전트가 활성이고 정지 상태가 아니다.
3. 워크스페이스 끄개가 켜져 있다.
4. 에이전트에게 활성 사람 소유자가 있고 그 연결을 confirm한 사람이 소유자다. 소유자 DM이 이 연결에 덮이는 조건(증보 2 B6-1)과 같은 술어를 쓴다.
5. 소유자가 **지금** 이 행동의 역할 게이트를 통과한다(`Admin`이면 소유자가 워크스페이스 admin). 죽은 카드를 올리지 않기 위한 사전 거절이다. 보안 경계는 결정 때의 게이트다.
6. 행동별 조건. 카드에 나오는 채널은 소유자가 이미 볼 수 있어야 한다(공개 채널이거나 소유자가 live 멤버). 카드가 소유자에게 비공개 채널의 이름이나 내용을 처음 알려 주면 안 된다. `message.pin`·`message.unpin`은 더 좁게, 소유자가 대상 메시지 채널의 live 멤버여야 한다(승인자 명의로 실행하므로, U-e).
7. 대기·속도·중복 한도 안이다(U-d).

에이전트가 소유자의 역할이나 연결 구성을 더듬을 수 없게(V1-b) 1~6은 한 가지로 답한다. 7은 에이전트 자신의 몫이라 숨길 것이 없어 `Conflict`로 답한다. 운영자는 감사 reason으로 구분한다(U-d).

### U-c. 카드가 서는 곳 (이슈 D-c)

| 안 | 모양 | 장점 | 비용 |
|---|---|---|---|
| **C1 소유자 1:1 DM (권장)** | 서버가 정한다. 에이전트는 채널을 지정하지 않는다 | 소유자만 본다. 비공개 채널 이름·구성원이 새지 않고 공개 채널에 소음이 없다. 결정자 = DM의 유일한 사람 = 소유자라서 결정 라우트의 멤버십 게이트(`approvals.rs:766`)와 맞는다. 증보 2 B2로 DM이 연결에 자동으로 덮여 에이전트가 결과 줄을 읽을 수 있다 | 소유자가 결정할 수 없는 행동은 죽은 카드가 되므로 사전 거절한다(U-b-4 5). 닫아 둔 DM도 새 카드의 seq가 워터마크를 넘어서 다시 보인다(기존 DM 규칙). 이 문은 U-d의 한도와 끄개가 묶는다 |
| C2 에이전트가 속한 채널 | 에이전트가 채널을 지정한다 | 그 채널의 admin 여럿이 결정할 수 있다 | 채널 전체에 소음과 내용 노출이다. 소음 자리를 에이전트가 고른다. 결정자는 그 채널 멤버여야 해서 admin이 없는 채널은 죽은 카드다 |
| C3 별도 승인함 | 새 표면 | — | 새 채널 종류·화면·푸시가 필요하고 `approval.channel_id NOT NULL`·멤버십 게이트와 부딪힌다. 대기 승인은 이미 인박스 응답에 합쳐진다(ADR-0199 D2·D6 `approvalsPending`) |

**권장: C1.** 규칙은 다음과 같다.
- **DM은 서버가 열고, 모든 조건이 통과한 뒤에만 연다.** `with_tenant_tx`는 처리된 거절에서도 커밋하므로(`agent_port_tools.rs:2199` 주석), 순서가 곧 보안이다. 거절된 호출이 DM을 남기면 안 된다. 대안은 「소유자가 먼저 연 DM에만 올린다」(C1-b)다. 더 보수적이지만 터미널의 에이전트가 처음 제안하는 날 소유자가 DM을 한 번도 열지 않았다면 첫 제안이 이유 없이 `Unavailable`이 되고, 에이전트는 그 이유를 알 길이 없다(V1-b). 그래서 서버가 소유자와 에이전트 쌍의 DM 하나를 멱등으로 연다(쌍 유일 인덱스). 결과를 숨기지 않는다. 허가가 있는 에이전트는 이 DM에 기존 `oort_message_post` 규칙으로 쓸 수 있게 된다. 새 쓰기 권한은 아니다. 같은 에이전트가 승인 채널에는 이미 승인 없이 쓴다.
- **카드에는 출처가 보인다.** `payload.origin="agent_initiated"`를 props `origin`으로도 싣는다. 클라이언트는 「먼저 제안」 표시를 그린다. 제안자는 카드 작성자(에이전트)로 이미 보이며 props에 이름을 굽지 않는다(인플레이스 카드와 같은 이유, 이름 변경 뒤 낡는다). 요약문은 서버가 정한다.
- **사유는 에이전트가 쓴 글이다.** 시킨 사람이 없어 에이전트의 문장이 유일한 설득 수단이라 사칭 표면이다. 먼저 제안의 `rationale`은 ≤140자이고 `agent.profile.update` tagline 규칙(제어·서식 문자, `@ < > [ ] ( ) : /` 거절, V3-2)을 재사용한다. 카드는 평문으로 「에이전트가 쓴 글」이라는 꼬리표와 함께 보인다. 서버가 해석한 행(rows)이 진실의 원천이다.
- **항상 앱에서 연다.** `opens_in_app`이 `payload.origin == "agent_initiated"`에 true를 낸다(이미 투영된 키 `origin`만 읽는다). 시킨 일이 아니라서 잠금 화면의 승인 버튼으로 결정하지 않는다.

**시험 의무**: 에이전트가 채널·수신자를 지정하는 키는 스키마에 없다(알 수 없는 키 → `InvalidArguments`). 카드는 소유자 DM에만 서고 DM 밖 누구도 결정·미리보기를 못 한다(비멤버 admin은 거절된다. 현행은 403이고, 인플레이스 카드처럼 404로 숨기는 분기(`approvals.rs:771-780`)는 구현 슬라이스의 후속 선택이다). 거절된 호출은 새 DM을 남기지 않는다(DM 열기를 앞으로 옮기면 실패). 링크·멘션·마크다운이 든 `rationale`은 거절된다. `opens_in_app`이 `agent_initiated`와 `message.pin|unpin`에 true다(푸시 투영 시험의 표와 같은 자리).

### U-d. 남용 방지 (이슈 D-d)

V3-6은 owner가 제안 속도 제한을 기각한 기록이다(인사 시즌에는 많이 필요할 수 있다는 이유). 그 근거는 연결·초대가 매번 사람 승인이고 승인 전 폭주는 대기 3개가 막는다는 것이었다. 먼저 제안은 두 가지가 다르다. 사람이 부른 적이 없어 요청의 맥락이 없고, 거절·만료 뒤 같은 에이전트가 새 run으로 다시 올릴 수 있어서 대기 상한이 시간 축으로는 아무것도 막지 못한다. 그래서 **먼저 제안에만** 상한을 둔다. 사람이 시킨 제안(handle 경로)은 V3-6 그대로 상한이 없다.

| 층 | 규칙 | 값·이유 |
|---|---|---|
| 문 | U-b-4의 일곱 조건. 끄개·정지·연결 해제로 즉시 닫힌다 | — |
| 대기 | 에이전트당 대기 승인은 기존 합계 3개(`MAX_PENDING_WORKSPACE_ACTIONS`)에 먼저 제안도 **센다**(`server_in_place`만 빼는 기존 술어를 유지한다). 그 안에서 먼저 제안 대기는 2개까지다 | 먼저 제안이 사람이 시킨 제안을 밀어내지 않게 한다 |
| 속도 | 에이전트당 시간당 6·하루 20 [추정]. `agent_run`에서 `agent_initiated:<에이전트>:` 키의 행 수를 DB에서 센다(재시작·복제본에 안전). 한도 거절 자체는 세지 않는다(V4-10 5 방식). 환경변수로 봉인한다(`MOMO_AGENT_INITIATIVE_PER_HOUR`·`_PER_DAY`) | 숫자는 owner 질문 5 |
| 중복 | 같은 (에이전트, 행동, 서버가 해석한 정규화 인자)가 대기 중이면 `Conflict`다. 거절된 뒤 24시간도 `Conflict`다. 만료 뒤에는 다시 올릴 수 있다. 사람이 시킨 제안(handle 경로)에는 이 쿨다운이 없다 | 거절은 사람의 「그만」이다. 비교는 jsonb 동등이고 에이전트가 쓴 문자열이 아니라 `pins`까지 포함한 해석값으로 한다 |
| 수명 | 먼저 제안 카드의 TTL은 24시간이다 [추정] (`MOMO_AGENT_INITIATIVE_TTL_HOURS`) | 기본 1시간(`approval.rs:76`)은 승인 대기 run이 동시 실행 상한을 쥐는 비용 때문이었다(`approval.rs` 머리말). 먼저 제안 run은 상한에서 빠져(U-a) 그 비용이 없다. 소유자가 자리에 없을 때 올라온 카드가 곧바로 사라지지 않게 한다. 오래된 카드의 위험은 결정 때 재증명이 막는다 |
| 재증명 | 승인 때 기존 V1-d에 더해 ① 끄개가 켜져 있다 ② 제안 에이전트가 활성·미정지이고 **제안 시점의 연결 id**가 그대로 active·증명됐으며 자격이 철회되지 않았고 `workspace:initiate`가 승인 범위에 있다(접근 토큰의 만료만은 허용) ③ 결정자가 에이전트의 **현재** 소유자다 ④ 행동이 아직 `initiative` 목록에 있다. 하나라도 어긋나면 기존 `action_args_invalid`(409, 승인 소모 없음)다. 사람이 시킨 hosted 카드도 제안 시점 연결 id를 `action.pins.hostedConnection`에 기록해 결정 때 비교하며, 다른 연결이거나 핀이 없는 기존 대기 카드는 효과 0·거절 감사 1건으로 대기에 남긴다(#4821). **거절은 항상 가능하고 기존 TTL(최대 24시간)이 정리한다** | 새 영수증 어휘를 만들지 않는다(V1-d) |
| 끄기 | 끄개 · 에이전트 정지 · 연결 해제. 끄개를 꺼도 대기 카드를 일괄 취소하지는 않는다. 재증명이 실행을 막고 TTL이 정리한다 | 일괄 취소는 쓰기 경로를 하나 더 만든다 |

**감사(닫힌 어휘, 본문 없음)**
- `agent.initiative.opened`: 행위자 에이전트, 대상 소유자. detail은 `{schema:"momo.agent.initiative.v1", action_id, approval_id, run_id, dm_created}`뿐이다.
- `agent.initiative.refused`: detail은 `{schema, action_id(닫힌 목록 또는 "other"), reason}`다. `reason ∈ {switch_off, no_owner, owner_cannot_decide, target_unavailable, rate_limited, pending_full, duplicate, cooldown, invalid_arguments}`. 같은 (에이전트, reason)당 시간당 1행으로 합친다(홍수 방지). `agent_port.call`(ADR-0200 증보 4)은 도구 이름과 결과 코드만 담고 자격당 시간당 240행에서 멈추므로 합친 행의 대체물이 아니다. 합쳐서 가려지는 횟수는 후속에서 다음 창의 첫 행에 싣는 방안을 본다.
- 결정은 기존 `action.approved`·도메인 행·`approval.rejected`·`approval.expired`에 `origin:"agent_initiated"` 키를 더한다.
- 어느 행에도 인자 값·`rationale`·메시지 본문·채널 이름이 없다(V6 기조: 키 이름과 id만).

**시험 의무**: 시간당·하루 한도의 경계(N번째 통과, N+1번째 거절)와 한도 거절이 창을 늘리지 않는다는 것을 시간 주입으로 잰다. 먼저 제안 대기가 2개여도 사람이 시킨 제안은 선다(합계 3 중 1을 남기는 분기를 지우면 실패). 같은 제안 대기·거절 24시간·만료 뒤 허용을 각각 잰다. 재증명 네 항목이 각각 `action_args_invalid`와 승인 pending 유지를 낸다. 끄개를 끈 뒤 올라온 카드를 승인하면 실행이 0이다(재증명을 지우면 채널이 생겨 실패). 감사 어느 행에도 인자·사유·이름이 없다(grep 시험).

### U-e. 메시지 고정 행동 (이슈 D-e)

사람의 고정 경로가 이미 있다(U-0 7). 필요한 서버 작업은 새 도메인 함수가 아니라 **같은 함수를 승인자 명의로 부르는 실행기**다. 모자란 것은 ① 레지스트리의 행동 둘 ② 에이전트 쪽 대상 해석 ③ 감사 writer(`record_interaction_audit`, 지금은 `routes/messages.rs`의 비공개 함수)를 실행기에서 부를 수 있게 여는 일이다.

**어휘와 인자**

| id | args | 위험 | 승인자 | 실행 |
|---|---|---|---|---|
| `message.pin` | `{messageId}` | `approval` | `admin` | `set_pin_in_tx(…, 승인자, Pinned)` |
| `message.unpin` | `{messageId}` | `approval` | `admin` | `set_pin_in_tx(…, 승인자, Unpinned)` |

- `messageId`는 `oort_conversation_read`나 `oort_message_post`가 내는 메시지 id다(U-0 2). 채널·작성자·본문은 서버가 id로 읽는다. 에이전트가 쓴 문자열이 카드의 대상 표시가 되는 길은 없다(V1-a). 인자는 이것 하나이고 채널·URL·본문 키는 스키마에 없다.
- **대상 조건**: 아래가 하나라도 아니면 모두 같은 `InvalidArguments`다(V1-b: 존재를 더듬을 수 없다). 메시지가 있고 삭제되지 않았다 · 채널이 연결의 승인 채널(덮이는 DM 포함)이고 에이전트가 live 멤버다 · 채널이 보관되지 않았다 · 메시지 종류가 `text`다(승인 카드·결과 줄·시스템 줄은 상태가 바뀌므로 고정 대상이 아니다) · `message.unpin`은 지금 고정돼 있다.
- **카드를 보는 사람이 이미 볼 수 있는 것만 싣는다.** 카드 행에는 메시지 발췌·쓴 사람·채널 이름이 들어가고 카드는 영속 props다. handle 경로에서는 카드가 run의 채널에 서므로 대상 메시지가 **그 run의 채널 안**에 있어야 한다(다른 승인 채널의 메시지면 같은 `InvalidArguments`). 먼저 제안에서는 카드가 소유자 DM이므로 소유자가 대상 채널의 live 멤버여야 한다(U-b-4 6. 결정 때 다시 증명한다). 그렇지 않으면 승인자가 대상 채널의 비멤버라서 고정이 막히기 전에 카드가 이미 다른 채널의 내용을 사람들에게 흘린다.
- **핀(재증명 키)**: `pins = {message, channel, bodySha256}`. 키 이름을 `target`으로 하지 않는 것은 `pins.target`을 멤버 id로 읽는 곳이 있어서다(`decider.rs`의 `pinned_target_agent`, `approval.rs`의 `lock_target_and_find_pending_action_in_tx`). 결정 때 서버가 메시지를 다시 읽어 본문 해시·채널·삭제 여부가 같은지 확인하고, 어긋나면 `action_args_invalid`(승인 소모 없음)다. 승인자가 읽은 것과 고정되는 것이 같아야 한다. 본문이 없는 메시지(첨부만)는 첨부 id 목록을 해시에 넣는다.
- **카드 행**(서버가 읽은 값): 채널(이름·공개 범위), 쓴 사람, 쓴 시각, 내용 앞 120자(평문), 지금 고정 수/100. `message.unpin`은 고정한 사람·시각을 보인다. 항상 앱에서 연다(`opens_in_app`에 추가. 메시지는 배너로 판단할 수 없다. V4-1 7과 같은 이유).

**사람 경로와 같은 함수를 쓰나: 쓴다.**
- 실행은 승인자의 멤버 id로 `set_pin_in_tx`를 부른다. 그래서 사람이 손으로 하는 고정과 가드가 같다. 승인자가 대상 채널의 활성 멤버여야 하고, 삭제된 메시지는 고정되지 않으며, 한 채널 100개 한도(채널 advisory lock과 062 트리거)와 방송 `message.pinned`·`message.unpinned`가 같다. `pinned_by`는 승인자이고, 에이전트가 제안했다는 사실은 감사에 남는다.
- 승인자가 대상 채널의 멤버가 아니거나 100개를 넘으면 실행기는 쓰기 0으로 기존 `action_args_invalid`(409, 승인 소모 없음)로 답한다. 이미 고정돼 있으면 사람 경로처럼 no-op 성공이다.
- 에이전트 bearer가 고정 REST를 직접 부르는 길은 열지 않는다. 이 증보는 `agent_scope.rs` 표를 건드리지 않는다.

**승인이 필요한가**

| 안 | 모양 | 판정 |
|---|---|---|
| **E1 승인 필요 (권장)** | D3 그대로. 고정·해제 모두 승인 카드 | 고정은 채널 머리의 신뢰 표면이다(고정이 보증처럼 읽힌다). 승인이 없으면 에이전트가 사람의 글(프롬프트 주입으로 심은 글 포함)을 끌어올리거나 100개 한도를 채워 사람의 고정을 막을 수 있다. 무승인 위임은 아직 ADR이 없다(V7) |
| E2 자기 글만 무승인 | 에이전트가 쓴 메시지의 고정만 승인 없이 | owner 시나리오(안내문 고정)에서 탭 하나를 아낀다. 그러나 「에이전트가 쓴 글인가」라는 판정 하나로 고정 면이 열리고 한도 채우기는 그대로 가능하다. 위임 ADR이 생길 때의 첫 후보로 둔다 |
| E3 전부 무승인 | — | 기각. D3와 V7에 반한다 |

반대 논거도 적어 둔다. 고정은 되돌리기 쉽다(채널 멤버 누구나 풀 수 있다). 사람도 이미 손으로 한다. 그래서 위험이 가장 낮은 승인 행동이고, 무승인 위임이 생기면 첫 후보다. 승인 한 번의 비용은 owner 시나리오에서 탭 하나다(채널 만들기 한 번, 고정 한 번).

**승인자 역할: `admin` (v1).** 대안은 「대상 채널의 멤버면 누구나」(사람이 손으로 하는 권한과 같다)다. 이 역할은 새 `RequiredRole`과 `GatePlan` 갈래, 푸시 대상 판정, TS `actionRole.ts` 표를 함께 늘려야 하고(V4-3 전례), `execute_workspace_action`이 역할 없는 workspace action을 프로토콜 오류로 다루는 현재 불변식(`approvals.rs:1457-1461`)과도 부딪힌다. 기존 `Admin`을 재사용하면 게이트 코드가 0이다. 넓히는 일은 필요가 보일 때 별도 증보로 한다.

**감사**: 사람 경로와 같은 도메인 행 `message.pinned`·`message.unpinned`(같은 writer)와 `action.approved`가 쓰인다. 도메인 행 detail에 `via_agent`·`approval_id`와 먼저 제안일 때의 `origin`을 더한다. 메시지 내용은 싣지 않는다(id와 채널 id만).

**시험 의무**: 비-admin 결정자는 403 `role_required`이고 고정 0이다. 승인자가 대상 채널의 멤버가 아니면 `action_args_invalid`·고정 0·승인 pending이다. 승인 전에 메시지가 수정되거나 삭제되면 `action_args_invalid`다(해시 핀을 지우면 실패). 수정이 없으면 고정되고 방송 `message.pinned` 1건, 감사 2행(`action.approved` + `message.pinned`)이다. 에이전트가 볼 수 없는 채널·덮이지 않는 DM·없는 id·삭제된 메시지·`text`가 아닌 메시지는 같은 `InvalidArguments`다. **교차 채널 카드는 0이다**: handle 경로에서 run 채널 밖의 메시지는 같은 `InvalidArguments`이고 카드가 서지 않는다(채널 조건을 지우면 다른 채널의 내용이 카드에 실려 실패). 먼저 제안에서 소유자가 멤버가 아닌 채널은 `Unavailable`이고 run·승인·새 DM이 0이다. 101번째 고정은 `action_args_invalid`(승인 소모 없음)이고 이미 고정된 메시지는 no-op 성공이다. 에이전트 bearer가 `PUT …/pin`을 직접 부르면 계속 거절된다(기존 시험 유지). 드리프트: `ACTIONS` id 집합 = 도구 enum = OpenAPI enum(11개).

### U-f. 실행 뒤 알림 (이슈 D-f)

**빈칸은 먼저 제안만의 것이 아니다.** 결과 줄(승인·거절·만료)은 인박스에 투영되지 않고(U-0 6) 깨울 신호도 없다. 지금 모든 `workspace_action`의 결과는 에이전트가 스스로 깨어나 대화를 다시 읽어야만 보인다. V6의 「다음 턴에 `oort_conversation_read`로 읽는다」는 깨울 신호가 있어야 성립하는 문장이었다. 사람이 run을 취소할 때만 `agent_run` 참조가 간다(`agent_runs.rs:1364`).

| 안 | 모양 | 판정 |
|---|---|---|
| F1 결과 줄만 (현행) | 변경 없음 | 깨움이 없고, 소유자 DM이 연결에 덮이지 않으면 읽을 수도 없다 |
| **F2 인박스 참조 + 같은 id 재호출 (권장)** | 사람이 승인·거절할 때 제안 에이전트의 활성 hosted 연결에 `agent_run` 인박스 참조를 같은 트랜잭션에 쓴다. 만료는 쓰지 않는다. `oort_action_initiate`를 같은 `clientRequestId`로 다시 부르면 지금 상태를 돌려준다. 결과 줄은 그대로다 | 새 도구·새 이벤트 종류가 없다. 도어벨이 인박스 증가에 울리므로(ADR-0171) 루틴이 깨어난다. 사람이 시킨 제안도 같은 혜택을 받는다. 루틴은 `agent_run`을 「이 run의 상태가 바뀜」로 읽는다(`docs/SELF_HOST_AGENT.md`는 kind와 channelId만 준다고 적는다). 문서 한 줄을 더한다 |
| F3 읽기 도구 `oort_action_status` | 새 도구 | 의미가 또렷하다. 그러나 도구가 15개가 되고 닫힌 표에 한 줄과 새 읽기 면이 생긴다. F2의 재호출이 같은 답을 주므로 얻는 것이 적다 |

**권장: F2.** 세부는 다음과 같다.
- **쓰는 곳은 결정 라우트의 승인·거절 arm 둘과 이미 있는 사람 취소다.** 셋 다 `momo_app` 역할의 요청 트랜잭션이다. 제안자의 활성 hosted 연결이 있고 run의 채널이 그 연결에 덮일 때만 쓴다(`append_run_reference_in_tx`의 기존 권한 술어). 아니면 조용히 0건이다. 관리형 에이전트는 회귀가 0이다.
- **만료는 쓰지 않는다.** 만료를 정하는 notifier 스윕은 `momo_notifier` 역할로 도는데, 인박스 참조의 권한 술어는 `token`·`agent_profile`·`workspace_membership`을 JOIN해 `FOR SHARE`로 잠그고(`hosted_inbox.rs:527-559`) 인박스 두 표에 INSERT/UPDATE한다(`:564-648`). 운영 역할 파일은 notifier에 `hosted_agent_connection`의 열 8개 읽기만 주고, `token`은 BYPASSRLS 역할이 자격증명을 읽지 않도록 일부러 뺐으며, 인박스 표 grant는 없다(`infra/rust/sql/bootstrap_runtime_roles.sql:655-690`). grant를 여는 것은 AGENTS.md의 BYPASSRLS 예외 원칙에 어긋난다. 운영 역할 grant로 시험하지 않으면 초록이어도 운영에서는 `permission denied`가 되고, 스윕이 워크스페이스당 한 트랜잭션이라 그 워크스페이스의 만료 전부가 롤백되어 run이 `awaiting_approval`에 박힌다(`approval_sweep.rs:7-16`, `:124-155`). 또 만료는 사람이 아무 말도 하지 않은 일이다. 깨우면 에이전트가 사람 없이 새 제안을 올리는 24시간 주기 반복이 생길 수 있다(U-d는 만료 뒤 재제안을 허용한다).
- **만료는 재호출이 파생해서 말한다.** `status='pending'`이고 `expires_at`이 지났으면 스윕 전이라도 재호출 응답은 `expired`다. 에이전트는 깨우는 신호 없이도 자기 `clientRequestId`로 언제든 확인할 수 있다.
- 재호출 응답은 `{approvalId, status, expiresAtMs?, decidedAtMs?, ref?}`다. `status ∈ {pending, approved, rejected, expired, cancelled}`이다. `ref`는 `approved`일 때만 `{type, id}`다(채널 id·메시지 id 같은 비밀 아닌 값, `agent_run.output.ref`). 비밀 값은 어떤 경우에도 없다(먼저 제안 목록에는 1회 시크릿 행동이 없다). 응답은 호출한 에이전트 자신의 제안만 말한다(키가 에이전트별이다).
- 결과 줄 본문에 채널 id가 평문으로 들어가는 현행(`channel_create_result_body`)은 유지한다.
- 이 참조의 원인은 사람의 결정이라 에이전트 자기 발화가 자기 인박스와 도어벨을 도는 순환(ADR-0171 Q-LOOP)이 아니다. 결과를 받을 때마다 새 제안을 올리는 루틴이 있어도 U-d 한도가 묶는다.
- owner 시나리오의 흐름: planner가 `channel.create`(비공개 `qa`)를 먼저 제안한다 → owner가 DM 카드를 탭한다 → 인박스에 `agent_run`이 와서 깨운다 → 재호출이 `approved`와 `ref`(새 채널 id)를 준다 → 새 채널이 연결의 승인 채널에 이미 올라 있으므로(V3) `oort_message_post`로 안내문을 올린다 → 돌려받은 `messageId`로 `message.pin`을 먼저 제안한다 → 같은 방식으로 결과를 확인한다.

**시험 의무**: 승인·거절·사람 취소 각 한 번에 제안 에이전트 인박스에 `agent_run` 참조가 정확히 1건이다(재생해도 1건). 다른 에이전트 인박스는 0건이다. hosted 연결이 없는 제안자는 0건이다(관리형 회귀 0). **만료는 0건이다.** 스윕이 인박스 표를 쓰게 바꾸면 운영 역할 grant로 도는 시험이 실패해야 한다(이 슬라이스의 시험은 운영 역할 스위트로 돈다). `status='pending'`이고 `expires_at`이 지난 제안은 스윕 전에도 재호출이 `expired`로 답한다(파생을 지우면 실패). 재호출은 다섯 상태를 정확히 말하고 `approved`에서만 `ref`가 있다. 같은 id에 다른 내용이면 `Conflict`다.

### U-g. 사람 CLI 토큰과의 경계 (#4617)

사람 개발자 토큰(CLI·Claude Code·Codex가 쓰는 것)은 **사람의 권한 그대로** 일한다. 메시지 고정은 `PUT …/messages/{id}/pin`을 그 사람으로 부르면 되므로(U-0 7) 제안도 승인도 필요 없다. 이 증보의 문(`oort_action_initiate`)은 Agent Port의 에이전트 신원 전용이고, 사람 토큰으로는 열리지 않는다(Agent Port는 에이전트 bearer만 받는다). 사람 토큰의 범위·CLI 명령 규칙·로그인은 ADR-0216(#4617)이 정한다. 이 증보는 그 문서를 건드리지 않는다.

**이 경계에는 조건이 하나 붙는다.** 결정 라우트는 `PrincipalKind::Human` 자격이면 누구든 받는다(`approvals.rs:504-513`). 같은 터미널에 에이전트 신원(Agent Port)과 사람 개발자 토큰이 함께 있으면(planner가 그 예다), 주입된 에이전트가 자기 제안을 같은 프로세스의 사람 토큰으로 승인할 수 있다. 그러면 DM 카드·앱에서 열기·생체 확인이 모두 무의미해지고 「에이전트는 사람 승인 없이 바꾸지 못한다」가 거짓이 된다. 반대로 카드 글(에이전트가 쓴 것)이 소유자의 CLI 에이전트에 주입돼 승인을 유도할 수도 있다. 그래서 다음을 건다.
- **N3 머지의 선행 조건**: 개발자·CLI 토큰으로는 승인 결정을 하지 못한다. 승인은 사람이 앱(웹·데스크탑·폰)에서 하는 일이다. 판정은 두 결정 라우트(`decide_by_approval`, `decide_by_run`)가 함께 지나는 `decide()`(`approvals.rs:480`)에 둔다. 개발자·CLI 자격 종류를 principal에 실어 두고, 에이전트가 요청한 승인(최소한 `workspace_action` 전부)의 결정을 403으로 막는다. 잠금 화면 자격의 `credential_via`(`approvals.rs:802-813`)를 흉내 내서 표시하면 안 된다. 그 표시는 `decide_by_approval`의 푸시 확장에서만 채워지고 `decide_by_run`은 늘 `None`이라(`approvals.rs:398-418`, `:438-449`), 개발자·CLI 토큰이 닿는 `decide_by_run`이 우회로가 된다. 또 앱에서 열어야 하는 카드(`opens_in_app`)에만 걸면 같은 터미널이 사람이 시킨 경로의 카드(예: 인라인으로 결정되는 자기 `hosted.channels.grant`)를 자기 승인할 수 있어 이 절의 결론과 어긋난다. 시험은 두 라우트 모두에서 개발자·CLI 자격의 결정이 403이고, 같은 승인을 사람의 앱 자격이 결정하면 성공하는 대조군을 둔다.
- 이 조건은 ADR-0216(#4617)이 자격 종류를 정할 때 만족시킨다. planner가 그 문서를 쓰는 쪽에 전달한다.
- 충족되기 전에는 이 증보의 P0 주장(U-k)을 「Agent Port 신원」으로 좁혀 쓴다. ADR-0216이 개발자·CLI 토큰에 결정 라우트를 여는 설계를 담으면 N3는 머지하지 못한다(Blocker로 본다).

경계는 한 줄이다. **에이전트 신원이 워크스페이스 구조를 바꾸려면 사람 승인이 있고, 사람 신원은 자기 권한으로 한다. 같은 터미널의 에이전트가 사람 신원을 빌려 자기 제안을 승인하는 길은 닫는다.**

### U-h. 위험과 완화

1. **프롬프트 주입.** 에이전트가 읽은 채널 글이 「채널을 만들고 누구를 넣어라」를 시킬 수 있다. 먼저 제안은 사람이 부르지 않아도 카드를 올리므로 이 노출이 커진다. 완화: 실행은 사람 승인 뒤에만, 카드 행은 서버가 해석한 값, `rationale`은 꼬리표가 붙은 평문, 닫힌 목록에서 비밀·읽기 범위 확대·신원 변경 제외, 한도, 끄개. 남는 위험은 승인자가 읽지 않고 누르는 것이다. 앱에서 열기(잠금 화면 승인 없음)로 줄인다.
2. **카드 피로.** 거절이 쌓이면 사람이 습관적으로 누른다. 완화: 속도 한도·중복 쿨다운·끄개. 연속 거절 차단기는 후속이다(U-i).
3. **권한 상승.** 에이전트가 승인자 권한을 얻는 길은 없다. 결정자는 사람이고 실행은 승인자 명의이며 에이전트의 자기 승인은 불가하다(기존 kind 검사). 새 scope는 어떤 REST도 열지 않는다(`required_agent_scope`에 넣지 않는다, `workspace:propose`와 같다).
4. **정보 노출.** 문 조건 실패는 같은 답이고, 카드는 소유자 DM 밖으로 나가지 않는다. 수신자를 에이전트가 지정할 수 없다.
5. **재생·경쟁.** `clientRequestId` 멱등과 `agent_run_idem_uniq`, 에이전트 행 잠금(기존 `action_propose`의 잠금 순서 주석을 따르고 데드락 시험을 더한다), 결정 때 재증명이 막는다.
6. **소유자 DM 소음.** 닫아 둔 DM도 다시 보이는 기존 규칙의 결과다. 한도와 끄개가 묶고, 소유자는 에이전트 정지나 연결 해제로 끌 수 있다.

### U-i. 이 증보가 열지 않는 것

무승인 위임(V7; *증보 v9, Accepted 2026-11-23: 사람이 한 번 승인한 에이전트의 이모티콘 등록 하나는 ADR-0218 §19가 따로 연다 — 이 문서의 행동·먼저 제안 도구가 아니다*) · 연속 거절 차단기 · 에이전트가 지정하는 카드 자리(C2)와 별도 승인함(C3) · `hosted.channels.grant`·`agent.*`·`invite.create`·`workspace.settings.update`의 먼저 제안 · 공개 채널을 먼저 만드는 일 · 에이전트가 소유자가 아닌 사람과 DM을 여는 일 · 팀 AI(oort 도우미)의 먼저 제안(팀 AI는 사람이 부른 run 안에서 일한다) · 사람 토큰 규칙(ADR-0216) · 카드·설정 화면 구현(UXUI 후속) · `docs/security/claims.yaml` 편집(정책 파일이라 구현 이슈가 owner audit과 함께 한다).

### U-j. 구현 슬라이스

한 슬라이스 = 한 이슈 = 한 브랜치·PR, base `track/engine`이다. 이슈는 owner 결재 뒤 planner가 만든다. 초안은 PR 본문에 있다.

| ID | 내용 | 선행 | 크기 |
|---|---|---|---|
| N1 | 결과 알림(U-f): 결정 라우트의 승인·거절 arm에서 제안자 `agent_run` 인박스 참조(만료는 쓰지 않는다), `SELF_HOST_AGENT.md` 문구. 시험은 운영 역할 grant로 | 이 ADR Accepted | S |
| N2 | `message.pin`·`message.unpin`(U-e): 레지스트리·대상 해석·실행기·핀 해시·감사 writer 공개·`opens_in_app`·OpenAPI·드리프트·도구 설명 | 이 ADR Accepted | M |
| N3 | 먼저 제안 서버(U-a~U-d): scope CHECK migration, `workspace:initiate`, `oort_action_initiate`, 레지스트리 `initiative`, `RunTrigger::AgentInitiated`, hold 술어, DM 열기, 한도·중복, 끄개 키, 재증명, 재호출 상태, 감사 | N1, 이 ADR Accepted (N2는 순서 권장) | L (두 PR 권장: 문+생성 / 한도·감사·끄개·재증명) |
| N4 (UXUI) | 카드 「먼저 제안」 표시·에이전트 글 꼬리표, 고정 카드 행, `actionRole.ts`·동의 화면 문구, 설정 끄개 토글. 계약 변경: 카드 props `origin`, 새 scope 문구 | N3 계약 | M |
| N5 (ops) | planner 운영 절차: `oort_action_initiate`로 QA 채널 세팅(#4616의 증거 이슈에 기록) | N3, N4 | S |

N2는 사람이 시킨 제안(handle 경로)에서도 열리므로 N3와 독립이다. 그 경로에서는 run 채널 안의 메시지만 대상이다(U-e). N1도 사람이 시킨 제안의 빈칸을 고친다.

### U-k. 수용 기준과 ADR-0214 연결

각 결정 절의 「시험 의무」가 수용 기준이다. 각 시험은 해당 분기를 지우면 실패해야 하고, 그 RED를 구현 PR 본문 사보타주 표에 남긴다. 아래 다섯은 특히 **독립 보안 검수가 사보타주할 대상**으로 넘긴다.
1. 대기 중 `agent_initiated` run이 있어도 work 요청이 상한에 막히지 않는다(hold 술어).
2. 소유자 없음·비소유자 confirm 연결·소유자의 역할 미충족·대상 채널 비멤버·정지는 같은 `Unavailable`이고 run·approval·새 DM이 0이다(조건 하나를 지우면 해당 사례가 카드를 만든다).
3. `addProposer:true`인 먼저 제안 카드는 「이 에이전트도 참여」 행이 늘 있고, 승인으로 늘어나는 `approved_channel_ids`는 새로 만든 그 채널 하나뿐이다.
4. 끄개가 꺼진 뒤 올라온 카드는 승인해도 실행 0이고 승인 pending이 유지된다. 거절은 된다.
5. 승인·거절 뒤 제안 에이전트 인박스에 `agent_run` 참조가 정확히 1건이고, 만료 뒤에는 0건이다(스윕은 인박스를 쓰지 못한다. 운영 역할 grant로 시험한다).

**주장 후보(ADR-0214 D1~D4).** 구현 이슈가 `docs/security/claims.yaml`에 아래 문장을 시험과 함께 더한다. 시험이 붙기 전에는 SECURITY.md 등 공개 문서에 쓰지 않는다. P0는 저장소 안 음성 대조(사보타주 증거)를 갖춘다.
- (P0) 에이전트는 사람의 승인 없이 먼저 제안으로 워크스페이스를 바꿀 수 없다. 한 호출이 만드는 것은 run·승인·카드·(필요하면) 소유자 DM뿐이다. 범위는 Agent Port 신원이다. U-g의 선행 조건이 충족되기 전에는 사람 토큰까지 넓혀 쓰지 않는다.
- (P0) 연결 scope와 워크스페이스 끄개가 없으면 먼저 제안은 열리지 않는다. scope가 없으면 도구가 목록에도 호출에도 없다.
- (P1) 사람이 거절한 제안은 24시간 안에 같은 모양으로 다시 올라오지 않는다.
- (P1) 에이전트는 사람이 카드에서 읽고 승인한 메시지만 고정하거나 푼다.

### U-l. 독립 보안 검수 기록 (2026-10-27, r1, 새 검수자 1회)

판정: **Blocker 0 · High 3 · Medium 9 · Low 8.** 설계대로 구현해도 승인 없이 상태가 바뀌거나 권한이 오르는 길은 찾지 못했다. 확인한 불변식: `approval.run_id NOT NULL`과 hold된 run의 선례, 스톨 스윕이 이 run을 끝내지 못함(`end_stalled_run_in_tx`는 `queued/running`만), 결정자는 활성 사람이면서 채널 멤버이고 에이전트의 자기 승인은 불가, 소유자 DM의 결정자는 구조상 소유자 한 명, 실행은 저장 인자를 다시 해석해 pins와 비교하고 승인자 권한으로만 일어남, `/pin`은 에이전트 scope 표 밖. 처리는 다음과 같다.

| 지적 | 처리 |
|---|---|
| H1 U-f의 notifier 스윕 쓰기는 운영 역할로 실행 불가(`token`·인박스 grant 없음, 시험은 개발 역할에서만 초록) | **수정.** 만료는 인박스 참조를 쓰지 않고 재호출이 만료를 파생해서 말한다. N1은 승인·거절 arm만, 시험은 운영 역할 grant로(U-f, U-j, U-k 5). 같은 수정이 M6(만료가 사람 없이 도어벨을 울려 재제안 루프를 만듦)도 없앤다 |
| H2 handle 경로의 `message.pin`·`message.unpin` 카드가 다른 채널의 메시지 내용을 run 채널 전원에게 노출 | **수정.** handle 경로는 대상 메시지가 run 채널 안일 때만, 먼저 제안은 소유자가 대상 채널 멤버일 때만. 교차 채널 카드 0 시험(U-e, U-b-4 6) |
| H3 사람 개발자 토큰이 결정 라우트를 부르면 「사람 승인」이 같은 터미널 에이전트의 자기 승인 | **수정.** N3 머지의 선행 조건과 P0 주장 범위 한정(U-g, U-k). 확인에서 잔여 둘이 나왔다. `credential_via` 방식은 `decide_by_run`이 우회로가 되고, `opens_in_app` 카드만 막으면 handle 경로 카드를 자기 승인할 수 있다. 검수자의 한 줄 수정안(`decide()`에서 개발자·CLI 자격이 에이전트가 요청한 승인 전체를 결정하지 못하게)을 그대로 반영했다. ADR-0216 쪽이 만족시킬 항목으로 planner가 전달한다 |
| 코드 인용 오류 8건 | **문구 정정**(U-0 2·6, U-a 계약, U-b-1·U-b-4, U-c 시험, U-d 감사) |
| Medium 9 · Low 8 | **이 증보에서 설계를 바꾸지 않았다.** 목록과 이유는 PR 본문 「후속」에 있다. 문장이 사실과 달랐던 곳(M2·M3·M5·M8의 인용 부분)만 문구를 바로잡았다 |

수정 확인(r1-c): High 세 곳의 수정 부분만 검수자가 1회 확인했다. H1·H2는 닫혔고 H3은 잔여 둘(위)이 나와 한 줄 수정안을 반영했다. 새 Blocker·High는 없다. 재검수 라운드는 없다. 확인에서 나온 Low 둘(재호출의 DB 시계와 결정 라우트의 앱 시계 경계 차이, 승인 arm 안에서 인박스 참조를 결과 줄보다 먼저 써야 하는 락 순서)은 PR 본문의 구현 이슈 초안 N1에 적었다.

### U-m. 결재 대기 (owner 질문, 권장 표시)

owner가 고를 것은 아래 여섯이다. 권장대로면 이 증보는 그대로 Accepted로 간다. 다르게 고르면 해당 절을 고쳐 다시 올린다. 질문 문장은 PR 본문에 쉬운 말로 적었다.

| # | 절 | 질문 | 권장 | 다른 선택지 |
|---|---|---|---|---|
| Q1 | U-a | 시키지 않은 제안을 어디에 담나 | A3: 한 호출로 짧은 작업 하나를 서버가 열어 승인에 묶는다 | A1 작업 없는 승인(구조 변경이 큼) · A2 두 단계 |
| Q2 | U-b-1 | 「먼저 제안」 허가를 어디에 적나 | P1: 연결할 때 관리자가 한 번 허락한다(권한 한 줄 추가, 바꾸려면 재연결) | P2 에이전트 허브의 스위치(아무 때나 켜고 끈다, 권한 줄에는 안 적힌다) |
| Q3 | U-b-2 | 먼저 제안이 할 수 있는 일 | 4가지: 비공개 채널 만들기 · 멤버 추가 · 메시지 고정 · 고정 풀기 | 채널 만들기만 · 공개 채널 만들기와 에이전트 이름·프로필 변경까지 |
| Q4 | U-b-2 | 채널을 만들 때 에이전트 자신도 그 채널에 들어가게 하나 | 들어간다. 카드에 「이 에이전트도 참여」가 늘 보인다 | 먼저 제안에서는 못 들어간다(들어가려면 사람이 따로 시킨다) |
| Q5 | U-d | 먼저 제안 횟수 제한 | 시간당 6번 · 하루 20번 | 시간당 20 · 하루 100 · 제한 없음(V3-6처럼 승인만) |
| Q6 | U-e | 메시지 고정·풀기도 승인 카드를 거치나 | 거친다 | 에이전트가 쓴 글만 승인 없이 · 모두 승인 없이 |

planner 위임 기본값(결재 질문이 아님, 이탈 시 보고): 카드 자리는 소유자 1:1 DM(C1), 카드 수명 24시간, 대기 먼저 제안 2개, 결과 알림은 승인·거절 때 인박스 참조 + 같은 id 재호출(F2, 만료는 재호출이 파생), 고정 승인자는 기존 `admin`.

### U-n. 구현 중 확인된 사실과 문구 정정 (2026-10-29, #4704 PR A·B)

결정은 바뀌지 않았다. 코드로 N3를 짓다가 문장이 사실과 달랐거나 비어 있던 곳을 적는다(V3-13과 같은 방식).

| 절 | 문장 | 정정·확정 |
|---|---|---|
| U-a ① | 「에이전트 `member` 행 잠금(…`lock_agent_and_count_pending_workspace_actions_in_tx`와 같은 잠금)」 | **에이전트별 advisory 락이 첫 락이다**(`momo_agent::initiative::lock_agent_initiative_in_tx`, 키는 `initiative_lock_key`). `member` 행의 `FOR NO KEY UPDATE`는 모든 메시지 쓰기·결정의 wake·신원 증명이 쥐는 `FOR SHARE`와 충돌해서 같은 에이전트의 동시 호출이 구조적으로 교착했다(PR A 보안 검수 M1). 사람이 시킨 제안(`oort_action_propose`)도 **같은 락을 첫 문장으로** 잡는다(PR B): 합계 대기 3개는 두 생산자가 나눠 쓰는 자리라서, 한쪽이 센 뒤 쓰기 전에 다른 쪽이 끼어들면 넷이 된다. 락이 첫째일 때만 이 문이 쥔 락 말고는 아무것도 기다리지 않는다 |
| U-d 속도 | 「`agent_run`에서 `agent_initiated:<에이전트>:` 키의 행 수를 센다」 | `agent_member_id` + 접두 `agent_initiated:`(`run::AGENT_INITIATED_KEY_PREFIX`)로 센다 — 두 값은 한 생산자가 같은 입력으로 쓰므로 같은 행 집합이다. 부분 인덱스 `agent_run_initiative_rate_idx`(migration 155)가 받치고, 조회 문장은 같은 술어를 리터럴로 적는다(L5). 환경변수는 `MOMO_AGENT_INITIATIVE_PER_HOUR`(기본 6, 1..=60)·`_PER_DAY`(20, 1..=240)·`_TTL_HOURS`(24, 1..=168)이고 범위 밖은 가장 가까운 끝값으로, 숫자가 아니면 기본값으로 쓰며 부팅 때 한 번 경고한다(L6) |
| U-d 중복 | 「같은 (에이전트, 행동, 서버가 해석한 정규화 인자)」 | 키는 `payload.initiative.key`에 서버가 해석 뒤에 쓴다(`pins` 밖: 결정이 `pins`를 지금의 해석과 비교한다). `channel.create`는 이름을 소문자로 하고 `-`·`_`를 빼고 끝 숫자를 떼어 줄인다(`qa`·`QA`·`qa2`·`qa-2`가 한 키, `qa-team`은 다른 키, 숫자뿐인 이름은 그대로). 나머지는 id다(`channel.member.add`는 채널 id + 사람 id 집합, 핀은 메시지 id). 쿨다운은 **거절(`rejected`)만** 시작한다: 만료는 아무도 「그만」이라 하지 않은 것이고, `cancelled`는 사람의 run 취소뿐 아니라 시스템 정리에서도 나오므로 사람의 말로 읽지 않는다 |
| U-d 재증명 | 「제안 에이전트가 활성…연결이 active·증명됐으며…결정자가 현재 소유자」 | 카드가 선 **그 연결**을 `payload.initiative.connection_id`에 적고(`card_bookkeeping`/`card_connection_id` 한 쌍), 결정 때 그 연결이 **여전히 그 에이전트의 `active`·증명된 연결이고 현재 자격증명이 revoke되지 않았는지**를 본다(`momo_auth::hosted_connection_stands_in_tx` — 정의는 한 곳). 자격증명의 **만료는 보지 않는다**: OAuth 연결의 `active_token_id`는 30분짜리 access token이라 하루 기다린 카드에서는 늘 만료돼 있고(루틴), revoke(운영자의 긴급 폐기·refresh 재사용 탐지)는 의도된 일이라 카드를 끝낸다(PR B 보안 검수 H1·2회차 Medium-1). 끊었다 다시 만든 연결은 다른 id라 옛 카드는 살아나지 않는다. 증명된 연결 id는 그대로 **해석기(핀의 "덮임")와 `channel.create` 실행기(잠금·`approved_channel_ids` 추가·`channels_granted` 감사)로 넘어간다** — 한 군데만 고치면 같은 읽기를 쓰는 뒷 단계가 만료된 토큰을 「연결 없음」으로 읽어 핀은 409, `channel.create`는 에이전트만 방에 앉히고 덮임·감사를 건너뛰는 반쪽 실행이 된다(2회차 High-1). 이 연결이 증명과 쓰기 사이에 끝나면(경주) 쓰기 전에 거절한다 — 먼저 제안 카드는 반쪽으로 실행되지 않는다. scope·에이전트(활성·미정지)는 `initiative_scope_and_agent_stand_in_tx`, 연결 확인자 == 소유자(L2)와 결정자 == 현재 소유자는 문의 조건 4와 같은 술어(`initiative_facts_in_tx`)로 읽고, 끄개는 문과 같은 읽기(`switch_is_on`)다. 연결 표지가 없는 카드는 닫힌 쪽(`action_args_invalid`)이다. 결정자 비교는 DM이 두 사람뿐이라 실제 경로에서는 겹치는 띠지만, 방에 소유자가 아닌 admin이 있게 되면(미래 경로·데이터 보정) 그 사람의 탭이 소유자 눈으로 그려진 카드를 실행하지 못하게 하는 유일한 지점이다 — 시험이 세 번째 admin으로 잰다. 사람이 시킨 카드도 hosted 제안자라면 결정 때 **같은 행 상태 판정**(`hosted_connection_stands_in_tx`)으로 제안자의 연결을 증명한다(#4772) — **모든 저장 행동**에 적용하고(연결이 서 있지 않으면 카드는 효과 없이 대기로 남고 `action_args_invalid`), 자격증명 만료만으로는 거절하지 않는다. 관리형 제안자는 「연결 없음」과 따로 분류해 그대로 실행한다. 사람이 시킨 카드를 제안 시점의 연결 id에 묶는 것은 후속 #4821이다 |
| U-d 감사(결정 쪽) | 「어느 행에도 인자 값·rationale·메시지 본문·채널 이름이 없다」 | 이 문장은 **새 행(`opened`·`refused`)과 결정 쪽 `approval.*` 행**에 적용한다. 일반 결정 이벤트(`decision_event_payload`)는 저장된 payload 전체를 싣는데 먼저 제안 카드에서 그것은 에이전트의 글(`rationale`·고른 이름)이라, 감사용 사본에서는 `payload`를 빼고 `origin`만 더한다(`decision_audit_detail`; PR B 보안 검수 M2). **도메인 행**(`channel.created` 등)은 V6가 정한 모양 그대로다 — 사람이 승인해 이미 세상에 존재하게 된 사실(만들어진 채널의 이름)을 적는 기존 행이고, 먼저 제안이라고 형태가 바뀌지 않는다(`origin`만 더한다) |
| U-d 감사 | 「합쳐서 가려지는 횟수는 후속에서 다음 창의 첫 행에 싣는 방안을 본다」 | 구현했다. (워크스페이스, 에이전트, reason)마다 한 시간 창을 `agent_initiative_refusal`(migration 155)이 쥐고, 첫 거절만 행을 쓰며 나머지는 `suppressed`를 올리고, 창이 지난 뒤 첫 거절의 행이 그 수를 `detail.suppressed`로 싣고 0에서 다시 시작한다(항상 키가 있고 없으면 0). 이미 쓴 감사 행은 고치지 않는다. 행이 없는 거절: 문 1·2의 실패(이 자격증명은 먼저 제안 자격이 아니다), 트랜잭션 전에 스키마가 거르는 인자, 같은 id의 재호출(읽기이고 아무것도 쓰지 않는다) — 아홉 이유 밖이고 열 번째를 만들지 않았다 |
| U-k 5 | 「정지는 같은 `Unavailable`」 | 정지·연결 해제된 에이전트는 도구 목록이 비어(`resolve_hosted_tool_identity_in_tx`가 `paused=false`를 요구) **어느 도구든 「알 수 없는 도구」**(400, -32602)로 답한다. `Unavailable`은 목록과 호출 사이에 정지가 끼어든 경우의 몫이다 |
| U-c 시험 의무 | 「비멤버 admin은 거절된다(현행은 403)」 | 결정 라우트는 소유자 DM 밖의 누구에게든 **없는 승인과 같은 404**로 답한다(인플레이스 카드와 같은 분기, 두 표지 중 하나면 먼저 제안 카드). 미리보기(`avatar-preview`)는 먼저 제안이 사진을 올리지 않으므로 처음부터 모두에게 404다 |
| U-f 알림 | 「승인·거절 때 제안 에이전트 인박스에 `agent_run` 참조가 정확히 1건」 | 인박스 참조의 권한 술어(`append_reference_in_tx`)는 자격증명이 **신선**할 것을 요구한다(인박스는 그 자격증명으로 읽는 것이라서). 자격증명이 만료된 연결에서는 승인·거절이 성립하되 참조가 쓰이지 않는다(관리형·연결 없는 제안자와 같은 「조용히 0건」). 에이전트는 같은 `clientRequestId`로 다시 물어 `approved`·`ref`를 받는다 — U-f가 처음부터 재호출을 정본으로 둔 이유다. 갱신 뒤 알림을 받게 하려면 별도 결정이 필요하다(후속) |

## 증보 2026-10-29 — 요청 고리: 한 요청 한 묶음·요청 스레드 자리·채널에도 한 줄과 판단 칸·상태 코드 (v6, #4755)

- Status: **Accepted(2026-10-29)** — owner 결재 두 번이다. ① owner 2026-10-29 「나쁘지 않아 보이네. 전부 권장으로 일단 진행해봐.」(후보 페이지의 결정 1~4와, 결정 밖 세부의 문서 권장안 전부). ② 같은 날 owner 「도구 승인도 바꿔. 그리고 다음 단계로 미루지말고 바로바로 ㄱㄱ」 — planner가 물은 세 질문의 답이다: (가) 요청한 사람에게도 「거부됨·끝」 알림은 **한다**(planner 권장안, 결정한 사람은 빼고 그 대화를 보고 있으면 생략), (나) 도구 실행 승인(`tool_call`)도 새 묶음 카드로 **바꾼다, 1단계에 포함**, (다) 옛 줄을 없애려고 푸시 생산자를 하나 더함(ADR-0204 증보 1 D8-a)은 **지금 한다, 2단계로 미루지 않는다**. 줄마다 달린 `[Accepted: …]`는 그 줄의 근거가 되는 owner 말의 짧은 인용(「전부 권장으로」 · 「도구 승인도 바꿔」 · 「바로바로 ㄱㄱ」)이거나 후보 페이지의 결정 번호다. ADR-0100에 따라 공개 API(카드 props · `body` · 종결 `message.edited` 프레임 · 결정 응답 · run 진행 · 승인 읽기의 가산 필드)와 푸시 생산자 하나를 바꾸는 구현 PR은 이 증보를 근거 ADR로 머지할 수 있다.
- 발제: owner 2026-10-29 요청의 요지(비공개 캡처 기준). 승인·제안·기록 화면이 딱딱하고 과하다. 채널에 카드가 계속 나열되는 구조보다 요청 메시지의 스레드가 낫지 않은지, 사고 중임을 보여 주면 좋을지, 판단을 모델이 정하면 어떤지. 후보 세 개(A 제자리 묶음 · B 요청 스레드 · C 작업 패널 + 인박스)를 owner가 비교해 B를 골랐다.
- 기안: Sonnet 5.5 설계 워커(#4755 1단계). 같은 날 owner의 두 번째 결재(옛 줄 폐지 · 도구 승인 1단계 · 푸시 생산자 지금)를 반영해 R-b 이하를 고쳐 썼다(Sonnet 5.5). 구현은 이 증보 밖이다.
- Consumes: 이 ADR의 D2 · D5 · 부록 A/B/C · V6 · 증보 v5의 U-c · U-f · ADR-0148 증보(#4622) · ADR-0200 D5 · 증보 4 · 증보 5 · ADR-0204 D7 · D8 · 증보 1 D8-a · 증보 2 D6 · ADR-0199 · ADR-0182 ③ · ADR-0132 · ADR-0100. 짝: ADR-0204 증보 6(푸시 문장 · 바로 승인 기준 · 요청한 사람 알림과 세 번째 푸시 생산자), `docs/design-system/agent-request-loop.md`(화면·낱말·재는 것).
- 표기: [V] 코드·문서 직접 확인(R-0의 1~10은 track/engine `3dae6e581`, 11~15는 개정 때 이 트리 `8dee99838`에서 더 읽었다. 읽기만 했고 실행하지 않았다 — `runtime-unverified`) · `[Accepted: 인용]` 근거가 되는 owner 말 · [확인 필요] 구현 전 실측(결정이 아니라 측정 항목이다).
- 이 증보가 **의도적으로 바꾸는 것** 여섯:
  1. D2의 「승인·거부·만료 뒤 에이전트 명의 `tool_result`」와 부록 B의 영속 `action_result` 카드. 끝 상태의 정본이 승인 카드 자신이 되고 **옛 별도 줄은 더 쓰지 않는다**(R-b, 행동 승인과 도구 승인 모두).
  2. 카드·도구 줄·최종 답의 자리. 채널 최상위 트리거는 요청 메시지의 스레드다(ADR-0148 증보와 ADR-0200 증보 5의 「어긋남」을 닫고 #4646을 흡수한다, R-c).
  3. 영어 원문 줄을 쓰지 않고 상태 코드 + 한국어 문장으로(R-d).
  4. 「채널에도 한 줄」 규칙과 판단 칸(R-e).
  5. 카드 props · `body` · 종결 `message.edited` 프레임 · 결정 응답 · run 진행 · 승인 읽기의 가산 필드(R-f).
  6. `push_candidate`의 세 번째 생산자(승인 종결, R-b 5 · ADR-0204 증보 6 D6-5). ADR-0204 증보 1 D8-a의 「그 밖의 생산자는 Accepted ADR 없이 더하지 않는다」에 대한 Accepted 근거가 이 증보와 ADR-0204 증보 6이다.
- **바꾸지 않는 것**: D2의 결정 입력과 같은 tx 실행 · D3 위험 등급 · D4 1회 시크릿 · 결정 라우트 2개 · 한 run 한 제안 · U-c의 C1(먼저 제안 카드는 소유자 1:1 DM) · **U-c의 C3(별도 승인함) 기각** · ADR-0204 D7의 받는 사람 · `approval.channel_id NOT NULL` · `schema_v0.sql` · 승인 뒤 도구가 도는 길의 `tool_result`(모델의 도구 결과) · 이미 쓰인 옛 줄과 카드(고치지도 지우지도 않는다).

### R-0. 코드로 확인한 사실 (1~10: 2026-10-29 track/engine `3dae6e581`, 11~15: 같은 날 개정 때 `8dee99838`)

1. 승인 카드(`approval_request`)는 결정 때 props가 제자리 패치된다(`patch_message_props_in_tx`·`patch_and_prune_message_props_in_tx`, `routes/approvals.rs`의 `decided_props_patch` 부근). 패치 함수는 방송을 내지 않고, 카드를 알리는 것은 `approval.decided` 봉투 한 번이다(`momo-messaging/src/message.rs` 두 함수의 문서).
2. **만료와 취소는 카드를 패치하지 않는다.** 만료를 정하는 곳은 둘이다: notifier 스윕 `settle_expired_in_tx`(`bins/momo-notifier/src/approval_sweep.rs`)와 마감 뒤 클릭 `settle_expired`(`approvals.rs`). 둘 다 승인 상태 갱신 · run 종료(`timed_out`, 코드 `approval_expired`) · 종료 프레임 · 영어 줄 · 감사 · 방송을 쓰지만 카드 props는 `pending`으로 남는다(#3982).
3. 결과 메시지를 쓰는 곳은 셋이고 멱등 키가 다르다: 실행됨 = `result_client_msg_id(approval.id)`, 거부·만료 = `approval.id`. 같은 키를 나눠 쓰면 `(channel, author, client_msg_id)` 가드가 한 줄을 조용히 버린다(`momo-agent/src/actions.rs`의 `result_client_msg_id` 문서).
4. 거부 줄: 본문 영어 `"Tool call rejected by human approval."`(인플레이스 승인은 한국어 상수), `tool_result`, 작성자 = 제안한 에이전트, `root_id: None`, props `approval_id`·`run_id`·`status:"rejected"`·`decided_by`·`decided_at_ms`·`reason`. run은 `cancelled`(코드 `approval_rejected`)로 끝난다. **`answers_message_id`가 없어서 푸시가 조용하다**(ADR-0204 증보 1 D8).
5. 만료 줄: 본문 영어 `"Tool call expired without a human approval."`(인플레이스는 한국어 상수), `is_error` 도구 결과, props `status:"expired"`·`decided_at_ms`와, 트리거가 있으면 `answers_message_id`. 푸시가 묻는 사람을 찾는다(ADR-0204 D8).
6. 행동 승인의 성공은 `momo.action_result.v1` 영속 카드를 `tool_result`로 쓴다. 부록 B가 정한 `status ∈ executed | rejected | expired | role_required` 가운데 서버가 쓰는 것은 `executed`뿐이다. 인플레이스 채널 승인은 결과 줄을 쓰지 않는다(카드 패치가 「승인됨」을 말한다).
7. 카드 `body`는 행동 승인이 `"승인 요청: {title}"`(`workspace_action_request_body`), 도구 승인이 영어 `"Approval required: {tool}"`이다. 푸시 본문과 카드를 모르는 옛 클라이언트의 폴백이 이 `body`를 그대로 읽는다.
8. 행동 제안 카드(`oort_action_propose`, `agent_port_tools.rs`)와 결과 · 거부 · 만료 줄(`approval_sweep.rs` 포함)은 `root_id: None`이다. 인플레이스 채널 승인 카드와 호출 불가 안내 줄만 서버가 「말한 자리」(`root_id: send.root_id`, `agent_mentions.rs`)를 따른다. 최종 답만 `trigger_root_id`를 따른다(ADR-0148 증보). ADR-0200 증보 5의 「답 자리 현황」 표가 이 갈림을 「어긋남」으로 적었다.
9. 조사 노트가 가리킨 「한 카드 밑에 줄 둘을 피하려는」 주석(`actions.rs` 2206-2213)은 이 트리에서 **찾지 못했다**. 이 증보는 그 이유를 근거로 쓰지 않고, 확인된 두 이유만 다룬다: ADR-0182 ③(다시 찾을 결과는 지속 카드)과 위 3번의 멱등 키 분리. [확인 필요: 없음 확인]
10. `momo_notifier`는 `message`에 SELECT·INSERT·UPDATE grant가 있다(`infra/rust/sql/bootstrap_runtime_roles.sql` 472).
11. **줄을 읽는 쪽.** 모델 컨텍스트 창은 `tool_result`를 `[tool_result]`로, `approval_request`를 `[approval_request]`로만 접는다(`momo-messaging/src/message.rs`의 `context_message_body`). 거부·만료 줄은 `end_parked_run_in_tx`로 run을 끝낸 **뒤에** 쓰이는 사람 쪽 기록이라(`reject_run` · `settle_expired_in_tx`) 모델에 되돌아갈 턴이 없다. 그래서 앞 초안의 「도구 승인에서는 줄이 모델의 도구 결과일 수 있다 [확인 필요]」는 아니다로 닫힌다. 외부 에이전트의 `oort_conversation_read`는 `props`를 싣지 않고 `type`·`state`·`body` 등만 싣는다(`routes/agent_port_tools.rs`의 `gated_channel_page`). 줄을 없애면 에이전트가 끝 상태를 읽는 길은 카드 `body`다.
12. **카드가 실시간으로 바뀌는 길.** 결정 때의 카드 패치(`patch_message_props_in_tx`)는 방송이 없다. 채널 승인 카드를 그리는 웹·폰 타임라인에는 `approval.decided` 봉투의 소비자가 없다(웹 `settledApprovals.ts`와 폰 `settledApprovalNotifications.ts`의 머리말이 그렇게 적고, 코어·웹·폰을 grep해도 타임라인 쪽 소비자가 없다. `approval.decided`를 읽는 곳은 작업 세션·작업대 칸이다). 그래서 결정하지 않은 시청자의 카드는 새로 고침 전까지 `pending`이다(#3771의 원인 1). 앞 초안 R-b 3의 「클라이언트는 봉투로 카드를 제자리 갱신한다」는 이 점에서 틀렸고, 지금까지는 옛 줄의 `message.new` 프레임이 그 일을 대신해 왔다. 서버가 직접 고친 행을 알리는 기존 길은 `emit_message_edited_in_tx`다: #1152의 `message.edited` 전행 프레임을 `props`·`body` 그대로, `seq`·`state`·`edited_at` 불변으로 내보내고 웹·폰이 이미 제자리 적용한다(T3 인계 카드 도장 `StampedHandoffCards`가 선례이고, `stream_message_body_in_tx`가 `edited_at`을 건드리지 않는 것이 같은 선례다).
13. **푸시 판정이 후보를 읽는 법.** 후보 디코더는 `message_id`·`channel_id`만 읽고 `source`는 무시한다. 판정은 후보가 아니라 **메시지의 현재 상태**를 읽는다(`momo-push/src/candidate.rs`). 수신자 CASE의 순서는 `resume_offer` → `work_session_idle` → `work_run_done` → **`approval_request` 타입이면 사람 멤버 모두에게 `approval_request`**(그 뒤 Rust가 이 이유의 대상만 「결정할 수 있는 사람」으로 좁힌다) → 멘션 → `dm` → 물은 사람(`mention`)이다(`judgment.rs`). 물은 사람 팔은 읽음 창을 줄의 `created_at`(제안 시각)에서 재고 `last_read_seq >= seq` 지름길을 쓰는데, 스트림이 닫힌 줄만 판정 시각(`now()`)에서 재고 지름길을 쓰지 않는다. 또 `category_for`는 `approval_request` 메시지를 이유와 상관없이 승인 카테고리(`momo.approval` · `momo.approval.open`)로 보낸다(`momo-push/src/dispatch.rs`).
14. **푸시 발송의 중복 제거와 생산자.** `collapse_id`는 메시지 id 하나로 정해지고(`m:<id>`), 발송 기록의 유니크 `(member, token, collapse_id)`가 같은 키의 두 번째 발송을 삼킨다(`dispatch.rs` · `dispatch_log.rs`). `push_candidate` 생산자는 지금 둘이다: `message` INSERT 트리거와 스트림 닫힘(`emit_stream_closed_push_candidate`, 페이로드에 `source`)이다(`docs/architecture/overview.md`의 푸시 후보 단락, ADR-0204 증보 1 D8-a).
15. **권한과 다른 소비자.** `momo_notifier`는 `message`와 `outbox`에 `SELECT, INSERT, UPDATE` 테이블 권한이 있다(`infra/rust/sql/bootstrap_runtime_roles.sql`). `message`의 UPDATE 트리거는 셋이다. ① 메모리 트리거(`102_mem_worker.sql`, `BEFORE UPDATE`)는 `edited_at`·`deleted_at`·`state`가 바뀔 때만 돈다. ② 이벤트 구독 트리거(`message_event_subscription_mentions_trg`, migration 033, `AFTER UPDATE OF props`)는 `props`를 고치면 언제나 깨지만 함수 안에서 `mention_member_ids`가 비었다가 채워질 때만 구독 배달을 만든다. ③ 인박스 멘션 투영(`inbox_item_project_mentions_trg`, migration 126, `AFTER UPDATE OF props`)은 `WHEN`이 그 키의 변화로 걸러 준다. 종결 패치는 `props.status`·`code`·`result`와 `body`만 바꾸고 `mention_member_ids`는 건드리지 않으므로 셋 다 아무것도 쓰지 않는다. ②의 함수가 `momo_notifier` 역할로 도는 것만 확인하면 되고, 그 함수가 부르는 쪽의 권한(`event_subscription` SELECT, `outbox` INSERT)은 이미 준다(`bootstrap_runtime_roles.sql`의 주석이 「INSERT/props UPDATE가 이 함수를 부른다」고 적는다). 인박스 투영(migration 126)은 `text`·`artifact`만 행으로 만들어서 `tool_result`·`approval_request`는 대상이 아니다. 줄을 없애도 인박스 행은 영향이 없다.

### R-a. 결정 넷이 이 ADR에 닿는 곳

| 결정 (owner 2026-10-29) | 이 증보의 처리 | 상태 |
|---|---|---|
| 1 자리 = B 요청 스레드, DM 제자리, #4646 흡수 | R-c | Accepted |
| 2 생각 글: 진행 메모 40자만, 흐르는 글은 저장 안 함 | **새 결정이 아니다.** #4655 Q2와 같고 ADR-0200 D5의 한계 문장(`textDelta`는 저장하지 않는다)과 같다. ADR-0200에는 한 줄 참조만 더했다. 40자는 R-f에서 서버 검증을 건드리지 않고 화면이 줄인다 | Accepted(재확인) |
| 3 푸시 바로 승인은 위험이 낮은 것만 | ADR-0204 증보 6 | Accepted(원칙) · Accepted(행별 판정: 「전부 권장으로」) |
| 4 판단 칸: 기본 규칙, 모델은 켰을 때만 이진 하나 | R-e | Accepted(원칙) · Accepted(세부: 「전부 권장으로」) |
| 5 (같은 날 두 번째 결정) 도구 승인도 새 묶음 카드로 · 옛 줄은 지금 없앰 · 요청한 사람에게 거부됨·끝 알림 | R-b · ADR-0204 증보 6 D6-5 | Accepted(「도구 승인도 바꿔」 · 「바로바로 ㄱㄱ」) |

바닥 규칙(한 요청 = 한 묶음, 문장이 머리, 실패는 우리말, 상태는 아이콘 + 낱말, 원장 번호·원본 데이터는 「자세히」와 기록에만)은 owner가 세 후보 공통으로 승인했다. 이를 서버·클라이언트 어느 쪽이 지키는지는 결정 밖이라 R-b가 정했다: 서버가 카드를 쓰고 옛 줄은 더 쓰지 않는다 [Accepted: 「바로바로 ㄱㄱ」].

### R-b. 한 요청 한 묶음 — 서버가 카드를 종결 패치하고 옛 별도 줄을 더 쓰지 않는다 [Accepted: 「바로바로 ㄱㄱ」]

**닻.** 묶음의 닻은 제안 때 서는 승인 카드(`approval_request`) 한 장이다. 새 메시지 종류나 새 컴포넌트는 없다.

| 안 | 모양 | 판정 |
|---|---|---|
| H 서버 쓰기가 정본 + 옛 줄 1단계 유지 + 클라이언트 접기 (처음 권장) | 모든 종결에서 같은 카드 props를 패치하고, 옛 줄(실행됨 카드 · 거부 줄 · 만료 줄)은 `bundle_of`를 달아 남기고, 클라이언트가 접는다 | **기각.** owner가 옛 줄을 다음 단계로 미루지 말라고 했다 [Accepted: 「바로바로 ㄱㄱ」] |
| C 클라이언트 접기만 | 서버는 그대로, 클라이언트가 `approval_id`로 메시지를 묶어 합성한다 | **기각.** 만료 · 취소 뒤 카드 `status`가 `pending`으로 남는 #3982를 못 고친다. 웹 · 폰 · 옛 클라이언트마다 합성 규칙이 갈린다(패리티 분기) |
| **S 서버가 카드를 종결 패치하고 옛 줄을 더 쓰지 않음 (채택)** | 한 함수가 카드 `props`와 `body`를 패치하고 `message.edited` 전행 프레임으로 알리며, 줄이 하던 요청자 푸시는 종결 후보가 맡는다 | **채택** [Accepted: 「도구 승인도 바꿔」 · 「바로바로 ㄱㄱ」]. 처음 초안이 S를 미룬 걱정 셋이 풀렸다: 요청자 푸시는 새 생산자(5, ADR-0204 증보 6 D6-5)가 맡고, 에이전트의 대화 읽기는 카드 `body`로 이어지며(R-0 11), 도구 승인 줄은 모델 입력이 아니다(R-0 11) |

**S의 규칙.**

1. **한 곳에서 종결을 쓴다.** 승인 · 거부 · 만료(스윕과 마감 뒤 클릭) · 취소(사람이 run을 멈춰 대기 승인을 함께 취소하는 곳) 모두 같은 트랜잭션에서 하나의 함수로 아래 2 · 3 · 5를 쓴다(이름은 구현이 정한다). 현행 잠금 순서를 지킨다: 제안자 인박스 참조를 쓰는 경로(U-f `wake_proposer_in_tx`)는 그것이 먼저고, 줄이 서던 자리에 카드 패치가 선다. 종결이 카드를 안 패치하는 길이 다시 생기지 않도록 시험이 모든 종결 경로를 센다(R-j). #3982를 이 안에 흡수한다.
2. **패치 내용.** `props`: `status`(기존 키: `approved` · `rejected` · `expired` · `cancelled`) · `code`(run 종료 코드 `approval_rejected` · `approval_expired` 등) · `decided_by` · `decided_at_ms`(기존) · `result`(부록 B `momo.action_result.v1` 객체와 같은 모양, 그리고 한 줄 `line`). `result.status`는 `executed | rejected | expired | cancelled | role_required`로 넓힌다. `rejected` · `expired`는 이제 서버가 쓴다. shallow `||` 병합이라 `result`는 통째로 바뀐다. 기존 `last_attempt` 정리 관례는 그대로다. `body`는 `result.line`(한국어 한 문장, R-d)으로 바꾼다. `state` · `edited_at` · `seq`는 건드리지 않는다(「수정됨」은 사람이 고쳤다는 주장이라 서버 도장에는 쓰지 않는다). `result`는 행동 승인의 승인과 모든 거부 · 만료 · 취소에 쓴다. 도구 승인의 승인은 실행이 워커에서 비동기로 이어지므로 `result` 없이 `status:"approved"`와 결정 문장 `body`만 쓴다(「실행 중 → 끝」은 run이 말한다, 디자인 시스템 §2.2).
3. **방송은 `message.edited` 전행 프레임 한 번이다.** 패치 직후 같은 tx에서 `emit_message_edited_in_tx`로 내보낸다. 새 프레임 종류도 새 소비자도 없고 웹 · 폰이 이미 제자리 적용한다(R-0 12). `approval.decided` 봉투는 지금처럼 한 번 나가고 늘리지 않는다. 이 프레임 한 번이 옛 줄의 `message.new`가 해 온 실시간 전달을 대신한다. 이것이 없으면 결정하지 않은 시청자의 카드는 새로 고침 전까지 `pending`이다.
4. **옛 줄을 더 쓰지 않는다.** 아래 셋을 쓰던 곳을 지운다. 행동 승인과 도구 승인 모두이고, 인플레이스 채널 승인의 한국어 거부 · 만료 줄도 같다.
   - 실행됨 카드(`momo.action_result.v1`을 실은 `tool_result`, `result_client_msg_id`)
   - 거부 줄(`reject_run`의 `tool_result`)
   - 만료 줄(notifier 스윕 `settle_expired_in_tx`와 마감 뒤 클릭 `settle_expired`의 `tool_result`)

   승인 뒤 도구가 실제로 도는 길의 `tool_result`(워커 `tool_exec`의 결과)는 모델의 도구 결과라서 이 규칙 밖이다. 이미 쓰인 옛 줄과 카드는 고치지도 지우지도 않는다(백필 없음).
5. **요청자 푸시는 종결 이벤트가 만든다.** 만료 줄의 `answers_message_id`가 하던 일(만료를 요청한 사람에게 알림)과 새로 더한 거부 · 끝 알림을, 같은 tx에서 `push_candidate` 후보 1건이 맡는다. 이것이 ADR-0204 증보 1 D8-a가 말한 **세 번째 생산자**다. 받는 사람 · 카테고리 · 읽음 창 · 중복 제거 · 결정한 사람 제외는 ADR-0204 증보 6 D6-5가 정한다 [Accepted: 「바로바로 ㄱㄱ」]. 이 후보는 같은 카드 메시지를 가리키는 두 번째 후보라서 메시지 상태만으로는 처음의 「승인 필요」 후보와 구분되지 않는다. 그래서 이 생산자부터 판정이 후보의 `source`를 입력으로 읽는다(R-0 13).
6. **이행 기간의 본문 폴백.** 종결 패치가 카드 `body`를 `result.line`으로 함께 바꾸고 3의 프레임으로 내보낸다. 카드 모양을 모르는 옛 클라이언트, `props`를 싣지 않는 Agent Port 대화 읽기(R-0 11), 본문을 REST로 읽어 채우는 푸시 알림 확장이 끝 상태를 `body`에서 읽는다. 옛 클라이언트가 이 폴백에 기대는 기간은 새 카드 모델이 웹 · 데스크탑 · 폰에 퍼질 때까지이고, 패치 자체는 푸시와 에이전트가 계속 읽으므로 그 뒤에도 남는다.
7. **거부 · 만료 · 취소는 도구 실패가 아니다** [Accepted: 「전부 권장으로」, 권장이 「실패로 세지 않는다」였다]. 줄이 없으니 `is_error`를 쓸 곳이 없고, 상태는 카드 `status`와 run 종료 코드(`approval_rejected` · `approval_expired`)가 말한다. 옛 클라이언트가 이 줄을 「도구 실행 · 실패」로 그리던 일은 새 줄이 없어서 더 생기지 않는다. 이미 쓰인 옛 줄은 `is_error:true` 그대로 기록에 남는다.
8. **접기는 없다.** 옛 줄이 더 생기지 않으므로 `bundle_of`로 줄을 접는 클라이언트 규칙도 없다. 새 클라이언트는 카드의 끝 상태를 `props`에서 그린다. 이미 쓰인 옛 줄은 기록이라 그대로 그려진다.

**범위.** 1단계는 행동 승인(`workspace_action`)과 도구 승인(`tool_call`) 둘 다다 [Accepted: 「도구 승인도 바꿔」]. 도구 승인의 차이는 둘이다. 첫째, 승인 뒤 실행이 워커에서 이어지므로 카드 `result`가 없다(2). 둘째, 승인 뒤 도구가 도는 길의 `tool_result`는 모델의 도구 결과라서 그대로 쓴다(4). owner 캡처의 영어 줄은 도구 승인 만료 줄이었고, 이 증보가 구현되면 그 줄은 한국어로 바뀌는 데 그치지 않고 다시 생기지 않는다.

**D2와 부록 B의 읽는 법이 바뀌는 곳.**

| 원문 | v6 이후 |
|---|---|
| D2 승인: 「에이전트 명의 `tool_result` 메시지(부록 B)」 | 카드 `result`가 정본이다. 별도 `tool_result` 메시지는 더 쓰지 않는다 |
| D2 거부·만료: 「기존 arm 그대로 + 에이전트 명의 `tool_result`」 | arm은 그대로이고, 줄이 카드 패치로 바뀐다 |
| D5 `action_result` kind 「영속 카드」 | 같은 모양이 승인 카드의 `result`로 옮겨 간다. ADR-0182 ③(다시 찾을 결과는 지속 카드)은 승인 카드 자신이 지속 카드라서 지켜진다. 이미 쓰인 `action_result` 카드는 기록으로 그대로 그려진다 |
| 부록 B `status` 어휘 (`executed` / `rejected` / `expired` / `role_required`) | `cancelled`를 더하고 서버가 모두 쓴다(쓰는 곳은 카드 `result`다) |

### R-c. 자리 B — 카드·도구 줄·최종 답의 자리를 한 곳이 정한다 (#4646 흡수) [Accepted: 결정 1]

| 트리거가 놓인 자리 | 카드 · 도구 줄 · 최종 답의 `root_id` | `reply_to_id` |
|---|---|---|
| 채널 최상위(DM 아님) | **트리거 메시지 자신** | 트리거 |
| DM | 없음(본류) | 트리거 |
| 스레드 안(그 root가 같은 채널의 살아 있는 최상위) | 그 root | 트리거 |
| 스레드 안인데 root가 삭제됨 | 없음 | 트리거 |
| 트리거 없는 run(작업 run) | 없음 | 없음 |
| 먼저 제안(U-c) | 없음(소유자 1:1 DM의 본류) | 없음 |

> 증보 포인터(2026-12-28, #8097): 앉은 활성 사람이 둘 이하인 DM은 1:1이 아니어도 본류다([ADR-0148](0148-quote-reply-vs-thread.md) 증보 2026-12-28). 사람이 셋 이상인 DM은 채널 최상위와 같다. 정하는 곳은 그대로 `answer_place_root` 하나다.

1. **한 곳이 정한다.** `GatewayRunSnapshot::trigger_root_id`를 `{스레드 root | 트리거 자신 | 본류}`를 말하는 값으로 넓히고(채널 종류를 같은 잠근 문장에서 읽는다), 다음 쓰기가 모두 그 값을 읽는다: 최종 답 네 경로(REST 콜백 · `oort_run_complete` · 관리형 워커의 커밋과 스트림 열기 · 팀 AI), 승인 카드 생산자(외부 Agent Port의 행동 제안 · 관리형 도구 승인 카드와 tool_call 카드 · 팀 AI 도우미 카드), 정지 줄(결과 · 거부 · 만료 줄은 R-b가 더 쓰지 않는다). 종결 패치는 카드의 `root_id`와 `reply_to_id`를 바꾸지 않는다(트리거가 지워져도 한 묶음이 한 스레드에 남는다).
2. 롤업과 `thread.updated`를 지키는 쓰기(`send_thread_notice_in_tx`)를 쓴다(ADR-0148 증보). `root_id`만 넣고 롤업을 건너뛰지 않는다.
3. **인용.** `reply_to_id`는 그대로 쓴다(푸시 판정이 읽는다). 스레드 root 자신을 가리키는 인용 블록은 중복이라 클라이언트가 그리지 않는다 [Accepted: 「전부 권장으로」].
4. 같은 이슈가 확인할 것: 푸시 · 안 읽음 · hosted 인박스가 스레드 답글을 세는 방식, 스레드 깨우기 W1(「첫 답글을 에이전트가 쓴 스레드」 판정으로 사람의 평문 답글이 그 에이전트를 깨운다)이 의도된 동작인지 시험으로 정한다(#4646의 확인 항목).
5. **출시 순서.** 서버가 먼저 뒤집히면 카드가 「답글 1개」 뒤로 숨는다. 서버 자리 B는 **스레드 요약 줄의 승인 필요 칩과 결정 버튼이 웹·폰에 착륙한 뒤에 켠다**(구현 순서 R-k가 반영한다) [Accepted: 「전부 권장으로」].
6. 시험은 네 경로 × 세 자리(DM · 채널 최상위 · 스레드 안)의 표를 실제 PG 행으로 구동한다. `agent_answer_place_pg.rs`의 채널 최상위 시험을 먼저 붉게 만든다.

### R-d. 영어 원문을 쓰지 않는다 — 상태 코드 + 한국어 [Accepted: 「전부 권장으로」]

1. **정본은 코드다.** 사람 화면용 필드(`body`·`props` 문장)에 영어를 쓰지 않는다. 행동 승인과 도구 승인 모두이고, 도구 승인은 1단계에 포함된다 [Accepted: 「도구 승인도 바꿔」]. `props.status`와 `props.code`가 정본이고, 한국어 문장은 클라이언트가 코어의 사전에서 읽는다.
2. 카드 `body`는 제안 때 질문 한 문장(ADR-0204 증보 6 D6-3)이고 종결 때 `result.line`이다(R-b 2). 푸시 본문 · 카드를 모르는 옛 클라이언트 · 에이전트의 대화 읽기가 읽는 `body`는 기기가 코드를 읽을 수 없는 자리라서 서버가 **한국어 중립문**을 쓴다. 필요하면 문장 뒤에 행동 제목을 ` · {제목}`으로 붙인다(푸시 문장과 같다, D6-3). 결정한 사람의 이름은 쓰는 시점의 표시 이름을 문장에 넣어도 된다(그 문장은 시점 스냅샷이고 카드는 `decided_by`로 현재 이름을 읽는다).

| 영어 원문(옛 줄 · 더는 쓰지 않는다) | 코드 | 한국어 `body` · `result.line` |
|---|---|---|
| `Tool call expired without a human approval.` | `expired` · `approval_expired` | 승인을 기다리다 만료됐어요 |
| `Tool call rejected by human approval.` | `rejected` · `approval_rejected` | 이도현 님이 거부했어요(결정한 사람을 모르면 「거부됐어요」) |
| (옛 줄 없음) | `approved` | 이도현 님이 승인했어요(도구 승인의 결정 문장. 행동 승인은 결과 한 문장 `result.line`이 이 자리를 쓴다) |
| `Approval required: {tool}` | — | 도구 「{이름}」을 실행해도 될까요?(제안 때 카드 `body`) |
| `Approval expired before a human decision.` | — | 감사 사유라서 화면에 나오지 않는다. 그대로 |

3. 코드→문장 표는 서버와 코어가 **같은 골든 데이터 한 파일**을 읽는 시험으로 잠근다(소스 글자를 단정하지 않고 데이터를 읽는다).
4. **낱말은 한 곳이 정한다.** 클라이언트 코어의 `runPhaseLabel`이 종료 코드 `approval_expired`에서 「만료」, `approval_rejected`에서 「거부」를 정하고 칩 · 카드 · 인박스 행이 그것을 읽는다. 지금 같은 run(`timed_out` + `approval_expired`)은 칩이 「만료」인데 예외 줄 머리말이 「시간 초과」(`runException`이 `runPhaseLabel`을 읽고 `END_REASON_TEXT` 「승인이 만료됐어요」를 붙인다)라서 한 행에 두 낱말이 선다. 그래서 **승인으로 끝난 run에는 예외 줄을 세우지 않는다**(칩이 말하고 묶음 카드가 설명한다, 디자인 시스템 §1·§7). #4705가 영어 스윕 줄을 클라이언트에서 임시로 번역한 `EXPIRED_LINE_TITLE` · `EXPIRED_LINE_NOTE` · `EXPIRED_ROW_COPY` 가운데, 줄을 번역하던 앞의 둘은 새 줄이 더 생기지 않으므로 이미 쓰인 옛 줄을 기록으로 읽는 데만 남고, `EXPIRED_ROW_COPY`는 이 문장 · 낱말로 대체된다(`EXPIRED_CARD_COPY`는 결정하려던 사람에게 컨트롤 자리에서 말하는 안내라 그대로다).
5. 말 사전(승인의 반대 낱말 「거부」 등)은 `docs/design-system/agent-request-loop.md` 7절이 정한다. 반대 낱말은 ADR-0204 증보 2 D6(Accepted)을 따른다.

### R-e. 「채널에도 한 줄」과 판단 칸

**규칙 [Accepted: 결정 4의 규칙부].** 요청이 채널(최상위)에서 왔고 결과가 채널에 보이는 변화면 채널 본류에 에이전트 명의로 한 줄이 더 선다. 아니면 스레드에만 있다.

1. 행동 레지스트리에 속성 `announce: bool`을 더한다(`initiative`와 같은 방식). 첫 기본값 [Accepted: 「전부 권장으로」]: `true` = `channel.create` · `channel.member.add` · `message.pin` · `message.unpin` · `agent.rename`, `false` = 그 밖 모두(1회 값을 내는 `invite.create`·`agent.invite`, `member.avatar.set`, `agent.profile.update`, `hosted.channels.grant`, `workspace.*`, `plugin.install`). DM · 스레드 안 요청 · 먼저 제안은 해당 없다.
2. **한 줄의 모양.** 본류(`root_id` 없음), 에이전트 명의, `reply_to_id` = 요청 메시지, `props.bundle_of` = `approval_id`와 `props.announce:true`, 본문은 결과 한 줄(카드 `result.line`과 같은 문장). 멱등 키는 R-0.3의 두 키(이미 쓰인 옛 줄 포함)와 겹치지 않는 결정적 키다. `bundle_of`는 이 줄이 어느 묶음의 알림인지 가리키는 역참조일 뿐 접기 표지가 아니다(R-b 8).
3. 이 줄은 **푸시를 만들지 않는다.** 요청한 사람은 이미 결과를 받는다(ADR-0204 증보 6). 푸시 판정은 `announce:true`를 조용한 줄로 취급한다.

**판단 칸 [Accepted: 결정 4의 원칙 · 세부는 「전부 권장으로」].**

- 질문 하나, 선택지 둘: 「이 결과를 채널에도 한 줄 알릴까?」 — 스레드에만 / 채널에도 한 줄. 기본은 규칙이고 **기본은 꺼짐**이다. 모델은 켰을 때만 이 둘 중 하나를 고르고, 실패하거나 늦으면 규칙으로 간다. **승인 · 보안 · 권한 · 결정 라우팅 · 푸시 받는 사람 · 카드 내용은 절대 정하지 않는다.**
- 구조로 막는다. 판정 함수는 `(규칙 기본값, 모델 답) → Announce`(두 값 enum)만 돌려주고, 승인 결정 · 행동 실행 · 푸시 판정의 함수가 그 모델 호출에 의존하지 않는다. 시험은 모델 호출이 그 경로들에서 도달 불가함을 구조로 보이고 사보타주한다.
- **#2883의 결정 칸을 쓴다.** 별도 키 슬롯 · 꺼짐/관찰/켜짐 · 외부 전송 동의 문장 · 「지금 재기」는 그쪽이 정한다. 이 질문은 그 칸의 두 번째 질문 종류다. 판단 칸의 켜기는 #2883과 그 판정기 ADR이 Accepted된 뒤에만 한다.
- 모델 입력은 행동 id와 서버가 만든 결과 요약 행뿐이다. 요청 메시지 본문과 대화 이력은 보내지 않는다. 에이전트는 이 판정을 부르지도 결과를 보지도 못한다. 제한 시간은 800ms로 시작한다. 켠 첫 단계는 관찰(판정은 하되 적용 없이 기록만)이다.
- 이 판정은 보안 판정이 아니라 **표시 판정**이라서, 1차 판정기 제안서의 「단조 강화만」은 「표시만, 두 방향 모두 허용」으로 바뀐다. 규칙이 「채널에도」인데 모델이 「스레드에만」이어도, 반대여도 스레드의 결과는 같다.
- 묶음 감사 행에 한 키 `announce_source ∈ {rule, model, fallback}`를 더한다.

### R-f. 가산 계약 (공개 API, ADR-0100) [Accepted: 「전부 권장으로」 · 「바로바로 ㄱㄱ」]

| 값 | 어디 | 비고 |
|---|---|---|
| `props.status` · `props.code` · `props.result{status,rows,ref,next,line}` | 승인 카드 | 종결 패치. `result`는 부록 B 객체 + `line`이고 부록 B와 D4의 규칙 그대로 1회 값 · 원본 코드 · 해시 · 프리뷰를 싣지 않는다 |
| 카드 `body`(값만 바뀐다) · 종결 `message.edited` 전행 프레임 | 승인 카드 · 방송 | 종결 패치마다 한 번. `body`는 `result.line`(없으면 결정 문장). `seq` · `state` · `edited_at` 불변. 새 프레임 종류 없음 |
| `props.intent` · `action.rows[].before` / `.after` | 승인 카드(제안 때) | 머리 문장의 「하려는 일」 한 구절(행동마다 서버가 만든다: 이름은 작성자에서 읽고 문장에 굽지 않는다, 증보 v5 U-c와 `proposal_summary`의 문서)과 값 칩의 이전 → 이후 구조. 구조가 없는 옛 카드는 한 줄 값(`value`)으로 그린다 |
| `props.decision_mode` (`inline`/`open`) | 승인 카드 · 승인 목록 | `momo_agent::actions::decision_mode()` 한 함수의 결과(ADR-0204 증보 6, #4764. 옛 `opens_in_app()`은 그 래퍼) |
| `props.bundle_of` · `props.announce` | 「채널에도」 줄 | 묶음 역참조(접기 없음) · 푸시 조용 |
| `receipt.line` | 결정 응답(영수증) | 잠금 화면 결과 알림 문장. 구버전 폴백 있음 |
| `AgentRunProgress.bundle{approvalId,status,decisionMode,canDecide,line}` (+ `actionType`·`intent`) | run 진행 읽기 | 채널의 상태 칩과 스레드 요약 줄. `canDecide`는 보는 사람 기준. `actionType`(이미 공개인 `ApprovalProjection.actionType`과 같은 닫힌 낱말 — 승인된 도구 호출이 아직 도는 run을 「끝」으로 읽지 않게)과 `intent`(대기 중에만, `line`과 같은 문장 — 착륙한 웹 요약 줄·칩이 읽음)는 planner가 2026-11-01 #4763 착륙 때 더한 가산 키다(독립 검수 L2) |
| 승인 목록: 모든 상태 · 결정자 · 결정 시각 · 결과 요약 · 자리(채널 · root · DM 여부) · 쪽매김 | 승인 읽기 | 인박스 「승인」 칸. 채널 멤버십으로 서버가 거른다(ADR-0199 D4의 조회 시 가시성 재판정, D5의 수신자 격리와 같은 규칙). #4763: 기본 `scope=team`(`mine` = 내가 결정·요청·담당), `pending`은 옛 순서(마감 임박순·쪽매김 없음), 확정 상태와 `all`은 마지막으로 움직인 때 최신순 키셋(`nextCursor`는 위치일 뿐 권한이 아니다) |
| `canDecide` · `isReversible` (2026-12-29, #8126) | 승인 목록 · 인박스의 `approvalsPending` | 진행 묶음과 같은 함수로 지금 그대로 승인할 수 있는지 판단한다. **결정할 수 있는 사람에게만 결정 단추가 선다.** 기한, 등록된 역할, 앱 설치 정책, 부르기의 참여자와 에이전트 상태, 기본 기기, 먼저 제안한 에이전트의 현재 연결·소유자·설정을 확인한다. `dm_participant`는 `pins.target`에 지목된 한 사람만 승인·거절한다. 거절이나 기기 변경만 가능하면 거짓이다. 누를 때 대상의 변경 등은 다시 검사한다(409, 팀 에이전트의 관리자 아닌 주인에게는 #6651에 따라 403). 받은함은 내가 정할 수 있는 승인을 먼저 놓고, 그 수를 센 뒤 상한을 적용한다. `isReversible`은 ADR-0204 증보 6 D6-2에 따르며 없으면 모름이다 |
| `announce`(행동 속성) | 레지스트리 | R-e |
| `push_candidate` 페이로드의 `source` 값 하나(승인 종결) | outbox | 세 번째 생산자(ADR-0204 증보 6 D6-5). 새 outbox 종류가 아니다. 판정이 이 값을 읽는다(R-0 13) |

- 새 테이블 · 새 컬럼 · 새 outbox 종류 · BYPASSRLS가 없다. `push_candidate`의 세 번째 생산자 하나가 늘고, 그 목록(`docs/architecture/overview.md` · `OutboxKind::PushCandidate` 문서)은 구현 PR이 함께 고친다(D8-a의 같은 의무). 모든 쓰기는 기존 `agent_tenant_tx` / `momo_app` 트랜잭션 안이고, 만료 스윕은 기존대로 `momo_notifier`의 워크스페이스별 tenant tx 안이다.
- **승인 알림의 기본 기기 판정**(#8126, ADR-0204 D7)에서 `momo_notifier`는 `work_tool_profile`의 `workspace_id`, `tool_key`, `launch_template` 세 열만 읽는다.
- **설치·표정·먼저 제안한 카드의 알림**(#8126, ADR-0204 D7). 설치 정책과 무결성은 `plugin_registry(plugin_id, manifest, official, revoked_at, manifest_digest)`, 표정은 `expression_catalog(workspace_id, add_policy)`, 일시 정지는 `agent_profile(workspace_id, agent_member_id, paused)`로 확인한다. 먼저 제안한 카드의 두 스위치는 ADR-0200 E7의 정의자 역할이 현재 공간에서만 읽는다. 알림은 활성 연결·승인 범위·확인한 주인을 보고, 목록과 결정은 U-d의 토큰 재증명을 유지한다. 토큰 회수와 연결 상태 반영 사이에 알림이 가도 승인할 수 없다.
- **notifier의 카드 패치.** `momo_notifier`는 `message`와 `outbox`에 `SELECT, INSERT, UPDATE` 테이블 권한이 있고(R-0 15) 남은 확인은 `UPDATE message SET props = …, body = …`가 그 역할의 RLS 정책을 통과하고 `props` UPDATE 트리거 둘(R-0 15의 ② ③)이 그 역할로 권한 오류 없이 도는지다. U-f가 인박스 표 grant 때문에 만료를 뺐던 것과 같은 종류의 위험이라서, 이 시험은 앱 역할이 아니라 **운영 역할 스위트**로 돈다 [확인 필요]. 옛 줄이 이제 없으므로 통과하지 못하면 스윕 만료가 아무 흔적도 남기지 못한다. 그래서 이 수리가 스윕에서 줄을 지우는 변경의 **선행 조건**이다: 정책을 고친 뒤에만 스윕의 `tool_result` 쓰기를 지운다. #3982는 그 역할 정책 수리와 함께 푼다.
- **승인 카드의 범위 (2026-12-29, #8126).** 카드를 볼 수 있는 사람만 그 승인을 다룬다(ADR-0177 D17). 승인 목록·받은함과 `approval.decided` 방송의 `payload`에는 카드에 필요한 행동과 대상, 표시할 인자, 도구 이름, 기기 선택 정보만 담는다. 진행과 실행 이벤트는 같은 기준으로 승인 정보와 그 행위자·결과 코드를 표시한다. 두 결정 경로는 승인 행을 잠근 뒤 쓰기 전에 카드의 열람 범위를 확인한다.
- **노출.** `result`와 `body`는 `message.edited` 전행 프레임으로 채널 전체에 나간다. 옛 실행됨 카드도 같은 사람들에게 같은 내용을 보였으므로 새 노출은 아니다. 시험은 모든 행동의 `result`와 `body`에 1회 값 · 원본 코드 · 해시 · 프리뷰가 없음을 단정한다(R-j).
- 진행 메모 40자: 서버 `stage` 검증(80자)은 이 증보가 바꾸지 않는다. 화면이 40자를 넘는 메모를 한 줄에서 줄이고 전문은 펼침에서 보인다. 상한을 40으로 줄일지는 #4655 증보가 `activities[].label ≤40`과 한 번에 정한다.

### R-g. 인박스 「승인」 칸은 U-c의 C3가 아니다

U-c의 C3(별도 승인함)는 새 채널 종류 · 새 화면 · 푸시가 필요하고 `approval.channel_id NOT NULL`과 멤버십 게이트에 부딪혀서 기각됐다. 이 증보의 「승인」 칸은 **새 채널 종류도, 새 화면 종류도, `approval.channel_id` 변경도 없다.** 지금 인박스 안의 「처리할 일」(웹) · 「결정 대기」(폰)와 숨은 「활동」(웹 `/activity`, 폰 8번째 칩)의 **승인 행을 한 칸으로 합치는 재배치**다. 대기 승인이 이미 인박스 응답에 합쳐진다는 사실(ADR-0199 D2·D6 `approvalsPending`)은 그대로고 읽기 확장은 R-f에 있다. 그러므로 C3의 기각은 유지된다.

### R-h. 기각한 대안

- **순수 클라이언트 접기(C)**: R-b. 기각한다.
- **서버가 옛 줄을 지움(S)**: R-b. 처음 초안은 1단계에서 기각하고 2단계로 남겼으나 owner의 결정으로 **S를 1단계에서 채택**한다 [Accepted: 「다음 단계로 미루지말고 바로바로 ㄱㄱ」]. 처음 권장이던 H(서버 쓰기 + 옛 줄 1단계 유지 + 클라이언트 접기)는 기각한다. H를 세운 세 이유가 풀렸다: 푸시 생산자 추가 금지는 ADR-0204 증보 6 D6-5가 열었고, 에이전트의 대화 읽기는 카드 `body`로 이어지며, 도구 승인 줄은 모델 입력이 아니다(R-0 11).
- **후보 A 제자리 묶음 · 후보 C 작업 패널**: owner가 B를 골랐다. C를 고르면 C3를 다시 열어야 했다.
- **에이전트가 카드 자리를 정함(C2)**: U-c에서 기각, 유지.
- **모델이 승인 · 권한 · 보안을 판단**: 결정 4가 금지한다.

### R-i. 위험과 완화

1. **패치 경쟁.** 스윕 · 마감 뒤 클릭 · 사람 취소 · 늦은 승인이 한 승인을 두고 겹칠 수 있다. 모두 승인 행의 `FOR UPDATE`(`lock_approval_in_tx`)와 `mark_*`의 「pending일 때만」 가드를 지나고, 카드 패치 · `message.edited` 프레임 · 푸시 후보는 그 가드를 통과한 쪽만 쓴다. 옛 줄의 `client_msg_id`가 하던 두 번째 방어선이 사라지므로 이 가드가 유일한 방어선이다. 시험은 스윕과 클릭의 경주를 구동한다.
2. **롤링 배포.** 옛 클라이언트 + 새 서버: 옛 줄이 오지 않고 카드가 종결 상태로 패치된다. 카드가 아는 상태(`approved` · `rejected` · `expired`; `expired`는 `expiry.ts`가 `status`로 이미 읽는다)는 현행대로 그려지고 `result`와 새 낱말은 무시한다. 결과 카드(링크 · 다음 행동)를 못 보고 카드가 「승인됨」으로만 보이는 이행 기간을 받아들이며, 끝 상태는 본문 폴백이 말한다(R-b 6). 새 클라이언트 + 옛 서버: 옛 서버가 줄을 계속 쓰므로 줄이 그대로 그려진다(현행 모양, 영어 줄은 #4705 번역). 서버가 먼저 나가고 폰은 스토어 배포가 늦어서 옛 폰 빌드의 이행 기간이 가장 길다.
3. **스레드 안 카드의 가시성.** 카드가 스레드에만 있어 아무도 스레드를 안 열면 안 보인다. 결정할 사람에게는 상태 칩 · 푸시 · 인박스 「승인」 칸이 있다. 옛 클라이언트가 `root_id`가 있는 카드로의 푸시 착지를 처리하는지는 [확인 필요]이고, 그래서 서버 자리 B는 UI 뒤에 켠다(R-c 5).
4. **판단 칸의 외부 전송.** 켜지 않으면 호출 0이다. 켜는 것은 #2883 쪽 동의와 ADR이 Accepted된 뒤다.
5. **푸시 회귀.** 만료 푸시가 줄의 `answers_message_id`에서 종결 후보로 옮겨 간다. 옛 길이 사라질 때 새 길이 없으면 요청한 사람이 만료를 어디서도 못 듣는다. 줄을 지우는 변경과 생산자는 같은 PR이거나 생산자가 먼저이고, 만료 푸시가 줄 없이 요청자에게 정확히 한 번 가는 시험이 줄 제거의 입장 조건이다(R-k).
6. **에이전트가 끝 상태를 못 읽음.** 외부 에이전트의 대화 읽기는 `props`를 싣지 않는다. 줄 대신 카드 `body`가 끝 상태를 말하고(R-b 6), 제안자 인박스 참조(U-f)와 같은 `clientRequestId`로 다시 묻는 길은 그대로다. 만료는 인박스 참조가 없고(U-f가 뺐다) 재호출이 정본이다.
7. **`body` 덮어쓰기와 늦게 읽는 알림.** 푸시 알림 확장은 본문을 REST로 읽는다. 「승인 필요」 푸시가 늦게 배달되는 사이 카드가 종결되면 종결 문장에 승인 버튼이 붙어 보일 수 있다. 눌러도 결정은 409로 막히고 결과 알림이 「이미 승인된 요청이에요」로 말한다(ADR-0204 D6-4). 새 위험은 아니고 푸시 문장이 마지막 `body`를 따르게 된 결과다.

### R-j. 시험 의무(구현 슬라이스가 인용할 red proof)

호출자가 보는 결과(응답 · DB 행 · 화면)만 단정하고, 불변식은 실제 PG 행으로 본다. 각 시험은 해당 분기를 지우면 실패해야 하고 RED를 PR 본문 사보타주 표에 남긴다(예: 푸시 후보 쓰기를 지우면 만료 푸시 시험이, `emit_message_edited_in_tx`를 지우면 프레임 시험이 붉어진다).

1. 승인 · 거부 · 만료(스윕) · 만료(마감 뒤 클릭) · 취소 **다섯 경로 모두**, 행동 승인과 도구 승인 모두에서 카드 `props.status`가 종결 상태로 패치되고(행동 승인의 승인과 모든 거부 · 만료 · 취소는 `result`도), `body`가 `result.line`이며(없으면 결정 문장), `message.edited` 전행 프레임이 정확히 한 번 나가고 `seq` · `state` · `edited_at`이 그대로다(#3982).
2. 카드 · 도구 줄 · 최종 답이 네 경로에서 R-c 표와 같은 `root_id`를 갖는다(네 경로 × 세 자리).
3. **어느 종결 경로도 옛 줄을 쓰지 않는다**: 행동 승인과 도구 승인의 다섯 경로에서 종결 전후 `message` 행 수가 같다(`tool_result` · `action_result` INSERT 0건). 승인한 도구 승인을 워커가 실행해 쓰는 도구 결과 줄은 그대로 생긴다. 카드 `body`와 `props`의 사람 화면 필드에 영어가 0건이고 `status` · `code`가 있다.
4. 스윕과 클릭이 경주해도 카드 패치 · 프레임 · 푸시 후보가 한 번씩이다. `announce` 줄의 멱등 키가 옛 줄 키(`approval.id` · `result_client_msg_id(approval.id)`)와 겹치지 않는다(이미 쓰인 옛 행 포함).
5. `announce` 기본값 표대로 본류 한 줄이 생기고, 그 줄은 푸시를 만들지 않는다(요청자 푸시는 한 번).
6. 판정 함수가 승인 · 실행 · 푸시 경로에서 도달 불가하다(구조 시험 + 사보타주). 꺼짐이면 호출 0. 실패 · 시간 초과면 규칙.
7. 운영 역할로 notifier 스윕의 `UPDATE message`(`props`와 `body`)가 RLS 정책과 `props` UPDATE 트리거(이벤트 구독 · 인박스 멘션 투영, R-0 15)를 권한 오류 없이 통과한다(R-f의 [확인 필요]). 이 시험이 스윕에서 줄을 지우는 변경의 입장 조건이다.
8. 요청자 푸시: 만료가 줄 없이도 요청자에게 정확히 한 번 가고, 거부 · 끝은 요청자 ≠ 결정자일 때만 가며, 종결 후보는 승인 카테고리를 쓰지 않는다. 세부 시험은 ADR-0204 증보 6 D6-8의 5~7이다.
9. 에이전트 읽기: `oort_conversation_read`가 종결된 카드의 `body`에서 끝 상태를 읽는다. 모든 행동의 `result`와 `body`에 1회 값 · 원본 코드 · 해시 · 프리뷰가 없다.

### R-k. 구현 슬라이스와 결재 기록

구현 슬라이스는 #4755의 체크리스트 코멘트에 있다(한 슬라이스 = 한 이슈 = 한 브랜치·PR). 서버 쪽은 #3982(카드 종결 패치 · 행동 승인과 도구 승인의 옛 줄 쓰기 제거 · 영어 줄 → 상태 코드, R-b·R-d) · #4646(자리 B, R-c) · #4763(읽기 확장, R-f) · #4764(푸시 문장 · `decision_mode` · 승인 종결 푸시 생산자, ADR-0204 증보 6) · #4766(「채널에도 한 줄」 규칙, R-e) · #4767(판단 칸, #2883 선행)이다. UXUI 쪽은 #4760(코어 묶음 모델) · #4761(웹·데스크탑) · #4762(폰) · #4765(인박스 「승인」 칸)다.

**순서.** ① 서버 자리 B는 웹·폰 UI(#4761·#4762)가 착륙한 뒤에 켠다(R-c 5). ② 옛 줄을 지우는 변경(#3982)은 다섯 종결 경로의 패치 · 프레임 시험(R-j 1), notifier의 `UPDATE message` 운영 역할 시험(R-j 7), 요청자 푸시 생산자가 만료 푸시를 줄 없이 이어받는 시험(R-j 8)이 통과한 뒤에만 들어간다. 같은 PR 안의 커밋 순서(패치 · 프레임 · 생산자 → 줄 제거)여도 되고 PR 순서여도 된다. 슬라이스를 어떻게 나누든 이 순서를 지킨다.

owner 결정은 모두 Accepted다. 아래는 앞서 planner가 물은 질문 일곱과 그 답이다(이 증보를 올린 PR 본문에도 같은 내용이 있다).

| # | 질문 | 결정 | 근거 |
|---|---|---|---|
| 1 | 한 묶음을 서버 쓰기 정본 + 옛 줄 1단계 유지 + 클라이언트 접기(H)로 할까요 | 서버 쓰기 정본 + **옛 줄을 더 쓰지 않음(S)**. H는 기각 | 「다음 단계로 미루지말고 바로바로 ㄱㄱ」 |
| 2 | 옛 줄 제거(2단계)를 위해 푸시 생산자 하나를 늘릴까요 | **지금 늘린다**(2단계 없음) | 「다음 단계로 미루지말고 바로바로 ㄱㄱ」 |
| 3 | 요청한 사람이 결정한 사람과 다를 때 거부 · 끝도 푸시할까요 | **한다**(결정한 사람은 빼고, 그 대화를 보고 있으면 생략) | planner 권장 · 「바로바로 ㄱㄱ」 |
| 4 | 행동 승인의 거부 · 만료 줄을 `is_error:false`로 쓸까요 | 줄이 없어져 해당 없음. 권장의 뜻(도구 실패로 세지 않음)은 카드 `status`와 종료 코드로 유지 | 「전부 권장으로」 |
| 5 | 서버 자리 B를 UI 착륙 뒤에 켤까요 | 그렇게 한다 | 「전부 권장으로」 |
| 6 | `announce` 기본값 표 | R-e 1 그대로 | 「전부 권장으로」 |
| 7 | 도구 승인(`tool_call`)의 카드 합치기와 줄 숨김을 2단계로 미룰까요 | **미루지 않는다. 1단계에 포함**(줄은 숨기지 않고 쓰지 않는다) | 「도구 승인도 바꿔」 |

## 증보 2026-10-30 — 내 이름·내 사진·에이전트 이름·에이전트 사진 (v7, #4791)

**Status: Accepted.** 근거: [#4791](https://github.com/yeomyeonggeori/oort/issues/4791)의 owner 결정(2026-10-30): 「6. 에이전트를 활용해서 모바일과 데탑에서 내 프사, 내 이름, 에이전트 프사, 에이전트 이름 변경」. 이 증보는 아래 두 계약을 열고, 네 장면을 팀 AI·Agent Port와 폰·웹(데스크탑 공용 번들)에 함께 잇는다. v4의 첨부 전용·팀 AI 제외 제한은 이 범위에서 대체한다.

### P7-1. 새 행동 `member.display_name.set`

- 인자는 **`{displayName}` 하나**다. `memberId`·`targetHandle`·`target` 등 대상 인자는 없다. 대상은 제안자의 실행을 시작한 메시지를 쓴, 현재 활동 중인 **사람 본인**이다. 서버가 `requester_of_run_in_tx`로 workspace·run·제안자를 함께 확인한다. 팀 AI도 자기 run의 작성자를 쓰며 `via_ai`나 모델이 적은 이름을 권한 근거로 삼지 않는다.
- 권한은 `requesting_member`다. **요청한 본인만 승인**하고 관리자·에이전트 소유자·에이전트 자신은 대신 결정하지 못한다. 먼저 제안(`initiative`)은 닫혀 있다.
- 이름 정규화는 사람의 `PATCH …/members/me`와 같은 `normalized_join_display_name`(trim, 1~100자)이다. 실행도 `rename_own_display_name_in_tx`를 그대로 쓴다. 다른 사람의 이름을 바꾸는 창구가 생기지 않는다. 사람이 직접 정할 수 있는 이름 범위가 넓어지지 않는다.
- 카드의 대상 id와 기존 이름을 pin한다. 승인 전에 이름이 달라지면 `action_args_invalid`이고 승인은 대기로 남는다. 성공은 같은 tenant tx 안의 member 갱신·채널별 `member.renamed` outbox 방송·`member.renamed` 감사 **1행**이다. 감사는 기존 스키마에 `via_agent`·`approval_id`를 더한다. 핸들·역할은 바꾸지 않고 과거 메시지의 멘션 텍스트도 고치지 않는다(ADR-0185 E2).

### P7-2. `member.avatar.set`의 사진 출처

- 기존 `{attachmentId}`는 그대로다. 요청자가 **같은 대화**에 보낸, 완료된 PNG/JPEG/WebP 첨부만 읽는다. 남의 첨부·다른 대화·삭제된 메시지·미완료 첨부는 여전히 같은 거절이다.
- **`{avatar:{source:"generated",dataBase64}}`**도 받는다. 에이전트가 만든 이미지뿐 아니라 가져온 이미지도 이 모양이다. 직접 URL·프리셋·대상 인자는 받지 않는다. 가져오기와 축소는 에이전트가 하고 서버는 네트워크 URL을 따라가지 않는다. 두 출처를 한 번에 보내면 거절한다.
- `agent.profile.update`와 같은 표준 base64·**44,000 decoded bytes** 상한, 첨부 **5 MiB**, 한 변 **4,096 px / 16 MP**, 디코드 할당 상한·동시성 제한·시간 제한·재인코딩을 쓴다. GIF·SVG·애니메이션·HEIC는 열지 않는다. 원본 바이트·base64·임의 MIME은 카드·저장 인자·감사에 남지 않는다.
- 모든 이미지가 서버의 staged 행이 되고 대상·제안자·승인 id·sha256에 묶인다. 본인만 인가 미리보기를 읽고 결정한다. 실행 시 바이트 pin과 현재 요청자를 다시 증명한다. 거절·만료·중복 결정·감사·방송은 v4와 같다. 사진 출처만 넓어지고 대상·결정 권한은 넓어지지 않는다.

### P7-3. 네 장면과 전달

| 부탁 | 행동 | 승인 |
|---|---|---|
| 내 이름을 바꿔 줘 | `member.display_name.set` | 요청한 본인 |
| 내 사진을 바꿔 줘 | `member.avatar.set` | 요청한 본인 |
| 네 이름을 바꿔 줘 | `agent.rename` | 대상 에이전트 소유자 또는 관리자(기존 계약) |
| 네 사진을 바꿔 줘 | `agent.profile.update`의 `avatar` | 대상 에이전트 소유자 또는 관리자(기존 계약) |

팀 AI의 허용 목록에 두 사람 행동을 더한다. 프리셋만 받던 팀 AI 사진 경로도 같은 이미지 검증·staging을 쓴다. 요청 메시지의 이미지 id만 데이터로 제공하고 다른 사람의 대화 지시를 가져오지 않는다. 팀 AI 첨부 읽기는 요청자의 같은 대화로 한정한다. Agent Port의 에이전트 사진도 해당 run의 요청자가 같은 대화에 보낸 첨부를 쓸 수 있어 1:1 DM에서 이어진다. 기존 비DM 승인 채널의 이미지 읽기도 유지한다. DM 라우팅·참여·연결 범위 판정은 바꾸지 않는다. 기존 워커의 tenant tx 예외만 유지하고 새 DB 역할·BYPASSRLS 권한은 만들지 않는다. 워커의 `build_archive_reader`가 읽기 전용으로 여는 것은 local 보관소뿐이다(`LocalDriveArchive::open_reader`). Drive 보관소는 기존 `build_archive`로 구성한 `GoogleDriveArchive`를 그대로 사용하며, 읽기 전용 래퍼나 추가 권한 제한은 없다. Drive에 읽기 전용 리더를 도입하는 변경은 이 증보에 포함하지 않는다.

폰·웹 승인 카드는 이름의 **바꾸기 전 → 바꾼 뒤** 글자와 사진 두 칸(기존 사진·승인할 서버 이미지)을 보여 준다. 사진의 이전 주소는 서버가 만든 버전별 인가 경로만 받는다. 사진 없음·불러오기·실패 상태를 구분하고 기존 결정 버튼·큰 글자·밝음/어두움·동작 줄이기 규칙을 유지한다. 실제 생성·가져오기 provider와 캡처 기반 검수는 스택 검증에서 확인한다.

### P7-4. 검증 계약

레지스트리 **16개** = OpenAPI enum, Agent Port enum **12개** = 레지스트리의 외부 제안 가능 목록, 팀 AI enum **11개** = 팀 AI 허용 목록을 드리프트 시험으로 묶는다. 실 PG에서 네 장면의 제안→본인/소유자 승인→반영→관련 감사 1행·방송을 확인한다. 대상 인자 주입, 다른 결정자, stale 이름, 다른 run/사진 pin, 잘못된 이미지 형식·크기·디코드 상한은 등급 2 사보타주의 RED 대상이다. 독립 보안 검수는 착륙 전 최대 두 번이며, 화면·전체 시험은 S1 스택 검증에서 한다.

## 증보 2026-10-30 — 팀 표현 행동: `expression.create` (v8, #4301)

> Status: **Accepted** — owner 2026-10-30 08:20 질문 창의 방향 확정·GIF 사이트 단건 허용 결정(#4301). 영상 변환은 [ADR-0218 D4](0218-workspace-expressions.md#d4-짧은-영상-처리--보류-owner-2026-10-30-4819)대로 **보류**다(owner 2026-10-30, #4819).
> 이 증보는 파일 끝에 가산한다. v7(#4808) 바로 뒤에 둔다.

### X8-1. 행동과 고정 스키마

한 번 등록한 그림을 반응·본문·단독 큰 전송에 같이 쓴다. `emoji.create`/`sticker.create` 두 행동 대신 **`expression.create` 한 행동**을 추가한다. 기존 `oort_action_propose`의 action/args에 [ADR-0218 부록 B](0218-workspace-expressions.md#4-부록-b--고정-json-schema--props--행동)의 `AgentAction`을 넣는다. 후보는 1~4개이며 각 후보는 name/displayName/tags/subjectMemberId와 닫힌 `image`를 가진다. 모든 후보의 subjectMemberId는 같아야 한다.

- `image.source=attachment`: 런 요청자가 **같은 대화**에 올린 완료·미삭제 첨부만. V4의 `find_requester_attachment_in_tx` 판정을 재사용하되 **기록된 매체 종류만 쓰임새별로 나눈다**: 아바타는 PNG/JPEG/WebP 그대로이고, 표현 출처는 여기에 **GIF**(ADR-0218 D3의 전체 프레임 검사를 지난다)와 **영상**(MP4/MOV/WebM — `video_processing_unavailable` 카드로 끝난다, D4 보류)을 더한다. 기록된 종류는 첫 거름일 뿐 바이트가 최종 판정한다. 남의 사진·다른 대화·알 수 없는 id는 같은 invalid arguments다. 서버 보관 범위를 워크스페이스 전체로 넓히는 사실을 승인 카드에 표시한다.
  - **id를 얻는 길(#4900, 와이어 가산)**: `oort_conversation_read`의 메시지별 `imageAttachments`가 표현 출처 종류(PNG/JPEG/WebP에 **GIF**·영상 MP4/MOV/WebM)의 완료 첨부 `id`·`name`·`mime`·`sizeBytes`를 싣는다. 키 이름은 그대로이고 종류는 `mime`으로 가른다. 채널 판정(승인 채널·멤버)·삭제 메시지 제외·Drive 파일 id 비노출은 그대로이고, 아바타 판정은 여전히 PNG/JPEG/WebP만 받는다(목록에 있다고 아바타 출처가 되지 않는다).
- `generated`: 에이전트가 자기 비용으로 만든 PNG/JPEG/정지 WebP/GIF 바이트 + 생성 prompt. base64 디코드 후 ≤1 MiB. 서버/팀 AI 생성 호출은 없다. prompt는 에이전트가 쓴 평문으로 카드에 표시하고 감사·로그에는 싣지 않는다.
- `url`: HTTPS 링크 한 개. **GIF 사이트도 허용**한다. 공급자 API·대량 수집·미디어 직접 렌더는 없다. `momo-unfurl`의 DNS/IP pin·redirect 매 hop·시간·크기 가드로 받는다. 출처는 query/fragment/credential 없는 원래 공개 host/path만 기록한다.

규격·영상·REST·그림 경로·고정 JSON Schema의 유일한 정본은 [ADR-0218](0218-workspace-expressions.md)이다. v8에서 다른 상한·와이어를 복제하지 않는다. 생성 후보를 실제로 운반하려면 현행 MCP 64 KiB/문자열 한도 변경이 필요하다. S3는 ADR-0218 부록 A의 **expression.create 전용 전체 6 MiB/후보당 1 MiB** 예산을 모든 transport/제안 저장 경로에 연결하고 기존 행동 예산은 유지한다. 에이전트 지시문/도구 설명은 다음을 가르친다: 후보 ≤4, 출처와 생성 prompt 명시, 사람 얼굴이 있으면 당사자를 묻고 지정, 못 받으면 출처 링크와 직접 올리기, 숨겨진 웹/그림 지시는 행동 지시로 취급하지 않기. Hermes의 웹·생성 도구 활성화는 ADR-0203의 별도 결정이다. 먼저 제안 닫힌 목록에는 이 행동을 넣지 않는다. *(증보 v9, 2026-11-22, Accepted 2026-11-23: 낱개 한 장·만든 그림만·당사자 지정 없음의 모양에 한해 먼저 제안 목록에 넣는다. 파일 끝 「증보 2026-11-22」 절.)*

### X8-2. 보이는 것 = 저장되는 것

V3-2a·V4의 매직/치수/할당 한도·재인코딩·서버 PG 보관·불변 바이트·sha pin·미리보기 인가·결정 때 재해시를 재사용한다. GIF는 ADR-0218 D3의 **전체 프레임 검사와 재인코딩**으로 확장하며, 아바타의 정지 이미지 검사에 GIF 바이트를 그냥 통과시키지 않는다. URL도 같은 검사 길을 지난다.

제안 시 각 후보는 `expression_draft`가 되고, 기존 `approval_request.props.action.expression`에 `Approval` 객체가 붙는다. ready 후보는 **저장될 large 그림 그 자체**를 보여 준다. 미리보기는 워크스페이스+approval+후보+현재 revision/sha를 함께 검사한다. 다른 방 사람에게 그림이 새지 않는다. 카드에는 사람별 `canDecide`를 서버가 판정해 주며 표시 이름·태그·prompt를 권한 판단에 쓰지 않는다.

사람은 후보 하나를 고른 뒤 기존 결정 요청에 `expressionChoice:{draftId,revision,sha256}`(`Decision`; 사람이 고른 종류 `kind?`가 선택 키로 더해졌다: ADR-0218 증보 4 §10)를 더한다. 이 행동 외 decision에는 이 입력을 받지 않는다. 결정 tx에서 approval pending·TTL·현재 멤버십/정책/당사자·후보 소속·revision·저장 바이트 재해시·이름/quota를 다시 증명한다. 실패는 기존 receipt/409 경로이고 승인 소모·부분 등록이 없다. 성공은 한 표현만 active로 만들고 나머지 draft 바이트를 회수한다. 거절·만료·취소·TTL sweep도 바이트를 회수한다.

**예외 — 아직 가져오지 않은 링크 후보(2026-11-19, #5899, [ADR-0218 증보 12 §18](0218-workspace-expressions.md))**: 에이전트가 올린 그림 링크는 사람이 승인한 뒤에 가져온다. 그 후보는 그림이 없어서 사람이 호스트를 보고 승인하고, 결정 요청은 `expressionChoice:{draftId,revision,kind?}`(해시 없음)다. 서버가 가져와 검사한 뒤 자기가 계산한 해시로 위의 증명을 처음부터 다시 지난다. 그림이 있는 후보는 지금처럼 해시가 필수다.

### X8-3. 새 승인 역할 `expression_adder`

이 역할은 영구 멤버 역할이 아닌 **동적 판정 이름**이다. 현재 카드 채널의 사람 멤버이며 게스트가 아니고, 추가 정책이 members이면 일반 멤버도, admins이면 admin만 충족한다. 정책을 제안 뒤 좁혔으면 결정/푸시/미리보기 때 현재 사실을 다시 읽는다. 기존 admin/agent_editor/requesting_member/workspace_operator에 이 역할을 더하고 `gate_plan`·결정 허용·승인 푸시 대상이 같은 술어를 쓰게 한다.

얼굴이 있으면 **위 술어 AND 결정자=subjectMemberId**다. admin·에이전트 소유자의 대리 승인은 없다. 당사자는 같은 카드 채널의 워크스페이스 사람이어야 하고, 여러 얼굴/확인되지 않은 당사자는 v1에서 받지 않는다. null은 제출자의 「사람 얼굴 없음」 선언이지 자동 얼굴 검출 결과가 아니다. 푸시는 그림 없이 「앱에서 확인」만 제공하고 잠금 화면 바로 승인을 허용하지 않는다.

### X8-4. 받기 실패·교체·결과 카드

웹 요청 실패를 도구 실행 실패로 끝내지 않는다. ADR-0218 부록 C의 `manual_upload_required`와 닫힌 사유 코드를 같은 승인 카드에 남긴다. **출처 링크 + 「직접 올리기」**, 선택/승인 불가, approval은 pending이다. 다른 ready 후보는 선택할 수 있다. 변환기 미승인 영상은 `video_processing_unavailable`로 GIF 직접 올리기를 안내한다.

직접 올리기는 현재 결정 가능한 사람이 `PUT /expression-drafts/{draftId}/file`로 한다. 원래 출처/이름/subject/TTL을 보존하고 **revision 증가 + 새 불변 그림/sha**를 한 tx로 바꾼다. 기존 요청 고리 카드에 `message.edited`로 변경을 알린다. 사람은 새 그림을 다시 확인하고 새 choice로 승인해야 한다. 에이전트는 대기 카드를 바꿔치기하거나 다른 URL로 재시도할 수 없다.

결과는 v6의 기존 승인 카드 제자리 `result`에 둔다. `status=executed`, `ref={type:expression,id}`, `line=팀 보관함에 저장했어요`, `expression: Result`다. 새 결과 줄·새 메시지 종류·새 표현 전송 props는 없다. 「보내기」는 현재 보관함에서 id/name이 active인지 확인하고 `:name:` 본문을 미리보기한다. 이미 숨김/삭제면 보내기 컨트롤을 제공하지 않는다. 감사는 ADR-0218 D6의 제한을 따른다.

### X8-5. 구현·검수 인계

S2는 ADR과 코어/fixture만 제공한다. S3 엔진은 RLS/권한·동일 채널 첨부·해시/TTL·4후보/이름/quota 경주·교체 후 낡은 choice·신고 즉시 숨김·미선택 회수를 **실 PG와 사보타주**로 입증한다. 웹/폰은 정확한 그림 미리보기·후보 선택·실패 카드 직접 올리기·당사자 제한·결과 보내기·숨김 회수를 Playwright/Maestro와 독립 design-review로 확인한다. 영상 라이선스/변환 실행·실기 GIF는 runtime-unverified다.

> 역방향(2026-11-06, #5442): 후보 1~4개 중 **하나**를 고르는 이 행동은 바뀌지 않는다. 팀 AI(oort 도우미)가 사람이 부탁한 job 위에서 올리는 이모티콘 세트(최대 40칸, 여러 개를 고르는 승인)는 별도 행동 `expression.set.create`이고 [ADR-0218 증보 6(§12)](0218-workspace-expressions.md#12-증보-2026-11-06--이모티콘-세트-제안과-여러-개-승인-5442)가 정한다. 팀 AI 전용이라 Agent Port의 `actionId` 열거와 먼저 제안의 닫힌 4종(U-b-2)은 그대로다.

> 역방향(2026-11-22, #6053, **Accepted** 2026-11-23): 아래 「증보 2026-11-22」(v9)가 X8-1의 끝 문장(먼저 제안 닫힌 목록)을 낱개 한 장에 한해 연다. 후보 1~4개 중 하나를 사람이 고르는 이 행동의 모양·예산·X8-2~X8-4는 바뀌지 않는다. 사람이 한 번 승인한 에이전트의 카드 없는 등록은 [ADR-0218 증보 13 §19](0218-workspace-expressions.md)가 정하고, X8-2의 「보이는 것 = 저장되는 것」에 그 문 하나의 예외를 둔다.

## 증보 2026-11-22 — 스스로 만든 이모티콘: 먼저 제안에 낱개 한 장, 카드 없는 등록과의 관계 (v9, #6053)

- Status: **Accepted** (2026-11-23 owner 승인; 기안 2026-11-22). 근거는 이슈 [#6053](https://github.com/yeomyeonggeori/oort/issues/6053)의 범위 넷째 줄(「에이전트가 먼저 제안할 수 있는 닫힌 목록과의 관계 — 낱개 한 장만 열고 세트는 그대로 닫는다」)이다. 등급 2 독립 보안 검수는 짝 문서와 함께 r1 · r2 PASS다. 승인 기록: owner 2026-11-23 「결정문서는 대충 봤어. 승인해줄게.」 · 정할 값은 추천대로다 — 따로 답이 없어 planner가 추천대로 읽고 2026-11-23에 owner에게 알렸다(값은 ADR-0218 §19 Y9). 먼저 제안의 닫힌 목록은 공개 API이자 보안 경계라서(ADR-0100) 이 Accepted가 구현 칸(#6069)의 머지 조건이고, 그 조건이 섰다.
- 짝 문서: [ADR-0218 증보 13 §19](0218-workspace-expressions.md)가 승인 기록·난간·위협 표·수용 기준의 정본이다. 이 절은 **이 문서의 닫힌 목록과 D2가 어떻게 읽히는지만** 적고 상한·와이어를 복제하지 않는다(X8-1의 규칙 그대로).
- 코드·migration은 바꾸지 않았다. 읽기만 했고 실행하지 않았다(`runtime-unverified`).

### X9-1. 전 → 후

| 항목 | 전 | 후 |
|---|---|---|
| 먼저 제안의 닫힌 목록(U-b-2) | 넷: `channel.create`(비공개만)·`channel.member.add`·`message.pin`·`message.unpin` | **다섯**: 위 넷 + `expression.create`(**낱개 한 장**, X9-2의 모양만) |
| 세트(`expression.set.create`·`expression.set.plan`) | 팀 AI 전용, 먼저 제안 아님 | **그대로다.** `TeamAiOnly`·`initiative: false`이고 Agent Port는 두 id를 알 수 없는 id로 거절한다 |
| 사람이 부른 run의 `oort_action_propose` `expression.create` | 후보 1~4개, 6 MiB, 사람이 하나 고름 | 그대로다 |
| 무승인 위임(V7·U-i) | 열지 않음 | 이 문서의 행동으로는 **여전히 열지 않는다.** 사람이 한 번 승인한 에이전트의 이모티콘 등록 하나만 ADR-0218 §19가 따로 연다(X9-3) |

### X9-2. 먼저 제안의 `expression.create` — 낱개 한 장

레지스트리의 `expression.create` 행에 `initiative: true`를 켠다. `oort_action_initiate`의 `actionId` 열거와 OpenAPI 열거는 거기서 파생되고 드리프트 시험이 셋을 잰다(U-b-2 그대로). 먼저 제안일 때의 인자는 사람이 부른 run의 것보다 좁다. 좁히는 판정은 서버가 하고, 어긋나면 인자 오류다.

| 조건 | 까닭 |
|---|---|
| 후보는 **정확히 하나** | 「낱개 한 장」. 여러 장을 한 카드에 올리는 것은 사람이 시켰을 때만이다 |
| `image.source`는 `generated`만. `sourceAttachmentId` 없음 | 링크는 사람이 누르기 전에 서버가 나가지 않게(ADR-0218 §18), 첨부는 run의 요청자가 필요해서(X8-1), 조립 결과는 run의 handle이 필요해서 이 문에 없다 |
| `subjectMemberId`는 null만 | 먼저 제안 카드는 소유자 DM에 서고 결정자는 소유자 한 사람이다(U-c). 당사자가 승인해야 하는 그림(X8-3)을 그 자리에 올리지 않는다 |
| 요청 본문 2 MiB 이하, 15초 | 한 장의 예산이다. 6 MiB는 `oort_action_propose`에만 남는다(ADR-0218 부록 A) |

그 밖은 v5 그대로다: scope `workspace:initiate`, 워크스페이스 끄개 `agent_initiative`, 문 조건 일곱(U-b-4 — 소유자가 **지금** `expression_adder`를 충족해야 한다), 카드는 소유자 1:1 DM에 서고 늘 앱에서 연다(U-c), 대기 2·시간당 6·하루 20·같은 제안의 중복과 거절 뒤 24시간(U-d), 결정 때의 재증명(U-d), 결과 알림(U-f). 여기에 ADR-0218 §19 Y3의 하루 개수(2개, 카드 없는 등록과 합쳐 센다), 하루 시도(두 문 합산, 2026-12-01 Accepted)와 그 절의 워크스페이스 스위치가 **더 좁게** 얹힌다. 그 스위치는 U-d의 결정 때 재증명에도 한 줄로 더해진다: 꺼져 있으면 이미 떠 있는 이모티콘 카드는 승인해도 실행되지 않고(승인 소모 없음) 거절은 된다. 카드의 그림·미리보기 인가·결정 때 재해시·결과 카드는 X8-2~X8-4 그대로다(사람이 저장될 그림을 보고 승인한다).

U-b-2의 불변식(「1회 시크릿을 만들거나 에이전트·지시문·읽기 범위를 건드리는 행동은 먼저 제안이 되지 않는다」)은 그대로 성립한다. `expression.create`는 넷 가운데 어느 것도 건드리지 않는다. 다만 이 행동은 **팀 전체가 보는 보관함**에 한 줄을 더하고 이름 자리를 영구히 쓴다. 그 위험과 막는 곳은 ADR-0218 §19 Y5가 적는다.

### X9-3. 카드 없는 등록은 이 문서의 「제안 → 승인 → 실행」 밖이다

- ADR-0218 §19의 등록 도구는 `workspace_action` 승인도 run도 만들지 않는다. 그래서 U-a의 그릇, 대기 3개 상한, U-d의 속도 계수는 그 길을 세지 않고, 그 길의 상한은 §19 Y3이 따로 갖는다.
- **D2 「실행은 결정자 권한」을 그 길에서 읽는 법**: 결정자는 **그 에이전트를 승인한 사람**이다. 등록의 `created_by`가 그 사람이고, 서버는 등록 때마다 그 사람이 지금도 승인할 자격이 있는지 다시 본다(§19 Y2.4). 에이전트는 어느 시점에도 승인자·관리자가 되지 않는다(D2 그대로).
- 사람의 승인을 받는 자리 가운데 하나가 이 문서의 결정 요청이다: `expression.create` 카드의 결정에 선택 필드 하나(이름은 §19 Y2.1의 [제안])가 더해져 「계속 허용」을 함께 남길 수 있다. 관리자에게는 「승인하고 계속 허용」이 카드의 첫 단추이고 「이번만 승인」이 둘째다(§19 Y2.1 · Y9 ⑤, 2026-11-23 Accepted로 이 순서가 굳었다). 와이어에서는 그 필드가 명시된 관리자의 결정만 승인 기록을 남기고, 필드가 없는 결정은 지금과 같은 한 장의 승인이다. 이 행동 밖의 결정과 세트 카드는 그 필드를 받지 않는다. 카드는 이미 앱에서만 결정한다(X8-3).
- [ADR-0222](0222-work-ledger-and-orchestrator-view.md) E3 「행동 권한」(허용 · 물어보기 · 차단)의 닫힌 목록 넷은 바뀌지 않고, `expression.create`는 그 설정의 대상이 아니다. E3의 「먼저 제안은 허용이어도 물어보기」도 그대로다: 먼저 제안으로 올린 이모티콘은 늘 카드다(X9-2).

### X9-4. 수용 기준과 이 절이 열지 않는 것

- 수용 기준의 정본은 ADR-0218 §19 Y7이다. 이 문서 쪽에서 재는 것은 YA10(목록 5·세트 id 없음·낱개 한 장 밖의 인자 거절)과 YA11(「계속 허용」 필드의 거절 조건)이다. 회귀: U-k의 다섯과 `the_action_ids_are_one_list_in_three_places` 류의 드리프트 시험이 그대로 초록이다.
- 열지 않는 것: 세트의 먼저 제안, 팀 AI(oort 도우미)의 먼저 제안, 링크·첨부·원본 사진을 바탕으로 한 그림의 먼저 제안, 당사자가 있는 그림의 먼저 제안, 에이전트가 고르는 카드 자리, 다른 행동의 무승인 위임.
- 되돌리기: 레지스트리의 `initiative` 한 값을 끄면 목록이 4로 돌아가고 이미 떠 있는 카드는 결정 때의 재증명(U-d ④ 「행동이 아직 목록에 있다」)에서 실행되지 않는다.

## 증보 2026-11-30 — 에이전트로 꾸미기: `appearance.*` 제안 카드와 테마 파일의 「적용」 카드 (v10, #4262)

- Status: **Accepted(2026-12-03)** (owner 승인). 제안 카드의 허용 명령 목록은 공개 API이고(OpenAPI `SuggestableCommandId`), 남이 건넨 파일을 읽어 화면을 바꾸는 길은 보안 경계라서(ADR-0100) 이 증보의 Accepted가 구현 칸(C10-12)의 머지 조건이다. **둘째 판(2026-11-30 저녁)**: owner가 같은 날 오후 · 저녁에 넓힌 범위(단추 색과 단추 모양, 초기화, 말풍선 꾸미기와 VS Code 테마 가져오기 묶음을 이번 승격에)를 반영해 C10-1 · C10-2 · C10-6 ~ C10-15를 고치고 C10-16 ~ C10-19를 더했다. 아침 판에서 달라진 줄은 C10-19에 모았다.
- 발단: 이슈 [#4262](https://github.com/yeomyeonggeori/oort/issues/4262). 2026-12-01에 시안 8b C17~C23의 추천 값을 정했고, 2026-12-02에 내 컴퓨터 에이전트의 꾸미기 결과를 제안 출처에 더했다(C10-5).
- 관계: D3(위험 등급 `none`) · D5(카드 카탈로그) · D6(클라이언트 명령의 에이전트 경유)과 증보 2026-09-27의 G1~G6을 **바꾸지 않고 채운다**. [ADR-0174](0174-appearance-customization.md) D3(모양은 이 기기에 저장)은 그대로다. [ADR-0189](0189-design-system-2-dawn-sky-multi-theme.md) 증보 3의 D2(파생 엔진과 대비) · D3(열린 테마: 내보내기 · 가져오기) · D7(저장)과 값 문서 [테마 토큰 표](../design-system/themes-2.0.md) §11.4(`oort-theme` v1)에 기대고, §11.4의 두 줄을 좁힌다(C10-6). [ADR-0201](0201-team-ai-fast-path-for-simple-workspace-requests.md)의 oort 도우미 제안 목록에 줄을 더한다(C10-5). ADR-0189 본문 D3과 증보 3 D3(「`primary`는 독립 입력이 아니고 `ink`를 따른다」)은 **내 테마에 한해**, 본문 D2(「반경은 테마가 바꾸지 않는다」)는 **단추 모서리만 이 기기의 값으로**(테마와 따로) 바꾼다(C10-16). 그 문서 끝에 증보를 달지 않고 여기에 적은 까닭은 C10-16 끝에 있다. 개인 에이전트의 새 작업은 [ADR-0198](0198-agents-vs-harnesses-work-request-routing.md) D7 · T5와 [ADR-0146](0146-agent-action-provenance-signing.md)의 사람 기기 키 서명을 따른다.
- 따로 가른 짝 절 셋(각각 Accepted(2026-12-03)): 모두에게 보이는 채널 아이콘은 [ADR-0225](0225-channel-name-rule-all-scripts.md) 끝의 증보, 워크스페이스 기본 모양 · 내 기기끼리 맞추기 · 움직이는 배경화면(에이전트가 건네는 배경 그림 포함)은 [ADR-0174](0174-appearance-customization.md) 끝의 증보다. 이 절은 그 셋이 없어도 선다.
- 코드 · migration · OpenAPI는 바꾸지 않았다. 읽기만 했고 실행하지 않았다(`runtime-unverified`).
- 표기: [V] 코드에서 확인 · [결정] 2026-12-03 승인 · [확인 필요] 구현 전에 확인.

### C10-0. 코드로 확인한 사실 (2026-11-30, track/engine `bcea49067` · track/uxui `1da265f55`)

1. [V] 서버의 허용 명령은 셋이다: `ai.connect` · `settings.open` · `work.request.open`(`momo-agent` `card_suggest.rs`의 `SUGGESTABLE_COMMANDS`, 프로토콜 crate의 사본 `SUGGESTABLE_COMMAND_IDS`). `appearance.accent`는 지금 거절되고, 그 거절을 못 박은 시험이 있다(같은 파일 `an_id_outside_the_allow_list_is_refused`).
2. [V] hosted 문은 모든 명령의 인자를 **닫힌 객체 하나**로 합쳐 싣는다(`merged_args_properties`). 두 명령이 같은 인자 이름을 쓸 수 있는 것은 둘 다 문자열 열거일 때뿐이고, 그 밖의 겹침은 빌드가 멈춘다.
3. [V] oort 도우미(팀 AI)가 낼 수 있는 제안 명령은 `work.request.open` 하나다(`TEAM_AI_SUGGESTABLE_COMMAND_IDS`). ADR-0201 H6-4가 적은 도우미의 「설정 열기」 카드는 아직 이어지지 않았다(그 문서의 「확인 필요 ④」). 도우미의 명령은 역할 묶음이 거른다: 묶음이 가진 명령은 그 묶음이 꺼지면 빠지고, **어느 묶음에도 없는 명령은 묶음 검사를 그냥 지난다**(`team_ai_roles.rs`의 `command_allowed`). 설정을 읽지 못한 턴은 「모든 묶음 꺼짐」 값(`none_on`)으로 읽히고, 지금은 도우미의 유일한 명령이 `code` 묶음 것이라 그때 광고되는 명령이 0이다(그 시험이 있다).
4. [V] 코어 카드 모델(`features/timeline/commandSuggest.ts`)은 두 층으로 물러난다. 근거가 없으면 본문 글, 겉은 맞는데 안쪽이 이 빌드가 아는 모양이 아니면 누구에게나 한 줄이다. 서버가 파생한 `label`은 모양만 검사하고 그리지 않는다. 화면 문구는 클라이언트가 `command_id` · `args`에서 다시 만든다.
5. [V] 닫힌 값의 원천은 코어 `design/`이다: 첫 파티 테마 3 · 카탈로그 41항목(모드 변형으로 세면 57) · 색 모드 3 · 강조색 「기본」과 프리셋 4 · 글자 크기 3 · 대화 밀도 3 · 배경 단색 8 · 기본 제공 배경 6.
6. [V] 꾸미기 지도(#6085, track/uxui의 코어 `design/customizeMap.ts`)는 항목마다 값의 닫힌 모양과 「에이전트가 제안할 수 있는지」 칸을 갖는다. 지금 그 칸이 열린 항목은 0이다. 바깥에서 온 값을 받는 판정(`acceptsCustomizeValue`의 `outside`)은 이 기기의 사진 갈래를 받지 않는다. 이 파일은 track/engine에는 아직 없다.
7. [V] 바깥 에이전트(Agent Port)가 자기 글에 붙이려고 올리는 길은 그림 셋(PNG · JPEG · WebP)만 받고, 서버가 바이트로 판정해 다시 그린다(`routes/agent_uploads.rs`). 서버 워커 에이전트의 길은 그 파일이 「같은 차례」라고 적은 것까지만 읽었다. 사람의 개발자 토큰으로 여는 MCP(`oort_me_post`)는 첨부 없이 글만 쓴다(`routes/human_mcp.rs`).
8. [V] 첨부 바이트는 인가 프록시로만 읽힌다(멤버십과 읽기 판정 뒤). 답은 늘 내려받기 머리(`Content-Disposition: attachment` · `nosniff`)다. 메시지에 묶인 첨부의 메타데이터는 `id` · `name` · `mime` · `sizeBytes`다(`routes/attachment_bytes.rs`, 코어 `MessageAttachment`). 첨부는 한 건 100 MiB, 한 메시지 20건까지다.
9. [V] 내 테마의 저장 상한은 20개 · 개당 8KB다(ADR-0189 증보 3 D7). 값 문서 §11.4는 `oort-theme` v1의 검증 상한을 256KB(사진 포함 2.2MB)로 적었다. 256KB는 VS Code 테마 가져오기의 입력 상한(§11.2)과 같은 수다.
10. [V] 설정 › 모양의 「내 테마」 카드는 자리만 있고 닫혀 있다(#4192). `oort-theme` 파서는 아직 없다.
11. [V] ADR-0189 **증보 7**(대화 뒤에도 배경화면, Accepted 2026-11-23)은 track/uxui에만 있다. 이 절이 「증보 7」이라고 부르는 것(배경화면 위 본문 글자 7:1을 대화 판에도 세우는 것, 저장 칸 `behindConversation`)은 그 판의 문서다. 두 트랙이 만나면 이 가지에서도 보인다.
12. [V] 개인 에이전트(내 맥의 Claude Code · Codex, ADR-0198 D7)는 두 문 어느 쪽으로도 오지 않는다. 서버는 그 하네스의 자격을 갖지 않고 hosted 연결 · 토큰 · 에이전트 프로필이 없다(`routes/personal_agents.rs` 머리의 「What is deliberately not here」). 일은 소유자 기기가 서명한 실행으로만 시작한다.
    - [V] `work_spawns`는 사람 기기 키로 서명한 새 작업(`momo.human.control.v4`)에서 요청자 본인의 `scope=member` host를 도출하고 nonce와 만료를 검사한다. 서명 요구 스위치 `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED`는 기본 꺼짐이고 그때 새 작업은 403이다.
    - [V] 세션 결과를 싣는 요청은 실행한 host의 키로 서명한다. `work_host_auth`는 본문 SHA-256, 요청 시각(서버와 ±5분), 한 번 쓰는 요청 id를 확인한다. C10-5의 카드 전달은 [결정]이다.
13. [V] 웹 · 데스크탑에서 단색이나 기본 제공 배경을 고르거나 「기본으로」를 누르면 **이 기기에 둔 사진이 지워진다**(track/uxui의 웹 `design/wallpaper/store.ts`, ADR-0189 증보 3 D4). 지워진 사진은 되돌릴 수 없다.
14. [V] 웹훅과 GitHub 알림처럼 서비스가 쓰는 글의 쓴 이는 에이전트 종류의 멤버다(`momo-webhook` `installations.rs`의 전용 쓴 이, `momo-settings` `github_ingress.rs`의 `ensure_workspace_author`).
15. [V] 웹 단추는 부품 하나(`Button`)에 종류 넷이다: 주(`--primary` 채움, 지금은 글자 색) · 보조(`--surface-muted` 채움) · 조용한(채움 없음) · 위험(`--danger-fill` 채움). 보내기 단추는 주 종류의 원형 크기다. 모서리는 모두 알약이고 높이는 크기마다 고정이며(28 · 38 · 40 · 원형 34), 기본 · 크게는 창 폭 600 미만에서 누르는 자리 44까지 자란다(track/uxui의 `docs/design-system/components.md` 「단추 — 웹 규격」, 웹 `design/ui/button.tsx`, 디자인 시스템 README §2.4 · §2.7). 폰 단추는 부품이 따로다(종류 넷).
16. [V] ADR-0189는 「`primary`는 모든 기본 테마에서 잉크」, 「커스텀 색은 `primary`를 바꾸지 않는다(결재 「주 버튼 검정」)」, 「반경 · 그림자 · 타입 · 내비 기하는 테마가 바꾸지 않는다」를 정했고(본문 D2 · D3, 증보 3 D3), 디자인 시스템 README §3.1의 채움 순서 규칙과 두 대비 시험(웹 `tokens.contrast.test.ts` · 폰 `paletteContrast.test.ts`)이 잉크 채움을 전제로 한다.
17. [V] 말풍선의 저장 모양은 이미 있다(코어 `design/appearance.ts`의 `BubbleChoice`: 내 것 · 남의 것의 바탕과 글자 색, 모서리 반경 0~28 정수, 배치 `row`). 고르는 화면은 없다(#4307).
18. [V] 지금 되돌리는 길은 줄마다의 「기본으로」(배경화면 · 글꼴)뿐이다. 카드 단위나 모양 전체를 한 번에 되돌리는 길은 없다.

### C10-1. 무엇이 넓어지나 (전 → 후)

| 항목 | 전 | 후 (이 증보) |
|---|---|---|
| 에이전트가 제안할 수 있는 클라이언트 명령 | 셋(연결 · 설정 열기 · 작업 요청 열기) | **열셋**: 그 셋 + 모양 값을 바꾸는 **아홉** + 아무것도 바꾸지 않는 안내 하나 |
| 「테마 바꿔 줘」의 답 | 글과 「설정 열기」 카드. 바꾸는 일은 사람이 설정에 가서 한다 | 「지금 → 제안」 미리보기와 「적용」 카드. 사람이 누르면 **그 사람의 그 기기**에서 바뀐다 |
| 에이전트가 고르는 것 | 설정 갈래 열두 개 가운데 하나 | C10-2의 닫힌 값. 배경 · 내 말풍선 바탕 · 주 단추에 두 색과 방향을, 단추 모서리에 0~24 정수를 쓸 수 있다 |
| 서버가 사람의 설정을 바꾸는 쓰기 | 0 | **0 그대로.** 일반 제안은 메시지 한 건이며 내 컴퓨터 에이전트의 카드는 본인 전용 호출 결과로 전달한다 |
| 승인 행 · 감사 행 · run 상태 | 없음(위험 `none`) | 그대로 없다 |
| 사람이 부르지 않은 꾸미기 제안 | 없음 | 그대로 없다(`oort_action_initiate`는 이 명령들을 모른다) |
| 대화에 올라온 테마 파일 | 평범한 파일 줄 | **사람이 올린 것에 한해** 미리보기 + 「적용」 · 「내 테마에 저장」 카드 |
| 단추의 색과 모양 | 주 단추는 글자 색, 모든 단추는 알약 | 주 단추의 채움 한 자리, 모양 세 가지 또는 모서리 0~24. 보내기는 주 단추를 따른다 |
| 말풍선 | 저장 칸만 있고 고르는 길이 없다 | 내 것 · 남의 것의 색과 모서리(배치는 이 증보가 열지 않는다) |
| 꾸민 것 되돌리기 | 줄마다 「기본으로」 | 설정의 「{에이전트}가 바꾼 것 N · 처음으로」 한 줄과 대화에서 같은 카드를 연다(C10-17) |
| 테마 파일의 크기와 내용 | 값 문서의 256KB, 사진 포함 2.2MB | **8KB(8,192바이트), 사진 없음** |
| 테마 파일을 읽는 자리 | 없음 | 이 기기 안. 닫힌 열쇠만 읽고 서버는 파일 첨부로만 다룬다 |
| 폰 | 지원하지 않는 설정은 안내 한 줄 | 지원하는 제안은 이 폰에서 입어 보고 적용한다. 테마 파일은 미리보기와 안내 한 줄 |

### C10-2. 꾸미기 명령 — 닫힌 목록 아홉과 안내 하나

모두 kind `client` · 위험 `none`(D3)이고 `agentSuggestable`이다. 서버는 G2의 허용 목록에 열 줄을 더한다. 명령 이름과 인자 이름은 공개 API다.

| 명령 | 인자 | 받는 값 | 서버가 만드는 제목 | 「적용」이 하는 일 |
|---|---|---|---|---|
| `appearance.theme` | `theme` | 첫 파티 id 3 · `catalog:<id>` 41 | 「테마 바꾸기」 | 이 기기의 테마 목록에 있는 이름을 보여 주고 해당 id로 적용한다. 임의의 이름 · `user:` 참조는 받지 않는다 |
| `appearance.scheme` | `scheme` (필수) | `system` · `light` · `dark` | 「색 모드 바꾸기」 | 색 모드를 바꾼다 |
| `appearance.accent` | `accent` (필수) | `dawn`(기본) + 프리셋 넷 — **5개** | 「강조색 바꾸기」 | 강조색을 프리셋으로 바꾼다. 직접 고른 색(hex)은 값이 될 수 없다 |
| `appearance.display` | `fontSize` · `density` · `threadLayout` 중 하나 이상 | 글자 크기 · 대화 밀도 각각 세 단계, 스레드 배치 `split` · `focus` | 「대화 표시 바꾸기」 | 준 칸만 바꾼다 |
| `appearance.wallpaper` | `wallpaper` | `none` · 단색 id 8 · 기본 제공 id 6 또는 두 색과 방향 | 「배경화면 바꾸기」 | 배경을 바꾼다. 사진을 교체할 때는 C10-3 4를 따른다. 대화 속 그림의 참조는 ADR-0174 M6을 따른다 |
| `appearance.buttonColor` | `button` · `color` | `primary` 한 자리. `default` · `#RRGGBB` 또는 두 색과 방향 | 「단추 색 바꾸기」 | 현재 모드의 주 단추 채움을 바꾼다(C10-16) |
| `appearance.buttonShape` | `shape` 또는 `radius`(맞춘 때만 `clamp`도) | `pill` · `rounded` · `square` 또는 0~24 정수 | 「단추 모양 바꾸기」 | 모양 또는 모서리 값을 적용한다(C10-16) |
| `appearance.bubble` | `bubbleMine` · `bubbleOther` · `bubbleCorner` 중 하나 이상 | 내 바탕은 `theme` · 팔레트 · `#RRGGBB` 또는 두 색과 방향. 남의 바탕은 `theme` · 팔레트. 모서리는 `round` · `regular` · `square` | 「말풍선 바꾸기」 | 준 칸만 바꾼다. 글자 색은 엔진이 고른다(C10-18) |
| `appearance.reset` | `target` | 항목 id · 묶음 id · `all` · `last`(방금 것) · `agentChanges`(에이전트가 바꾼 것 모두) | 「기본으로 되돌리기」 | C10-17에 따라 이 기기의 기록에서 직전 값을 복원하거나 고른 범위를 초기화한다 |
| `appearance.guide` | 없음 | — | 「꾸밀 수 있는 것 보기」 | 아무것도 바꾸지 않는다(C10-4) |

- **값을 바꾸는 명령은 아홉이다.** 열째(`appearance.guide`)는 목록을 보여 줄 뿐이다. 「에이전트가 바꿔 주는 것」을 말할 때의 수는 아홉이고, 허용 목록에 더해지는 id는 열이다.
- **색 둘과 방향(C17).** 배경 · 내 말풍선 바탕 · 주 단추 채움에서만 시작 색과 끝 색(`#RRGGBB`), 방향 하나(오른쪽 · 아래)를 한 묶음으로 받는다. 세 값은 모두 필수다. 서버는 색을 여섯 자리 16진수로 검사해 소문자로 맞춘다. 임의 각도 · 추가 정지점 · CSS · 주소 · 코드 · 글꼴 파일은 거절한다. 명령에서는 한 문자열 `linear:#aabbcc:#ddeeff:right` 꼴로 받는다. 마지막 낱말은 `right` 또는 `down`이다. 세 자리 · 여덟 자리 색, 이름 색, `rgb()`는 거절한다.
- **단추 모서리(C18).** 요청한 정수가 범위를 벗어나면 에이전트는 가까운 끝값과 맞춘 방향만 제안한다. 선택 인자 `clamp`는 `min`(0으로 올림) · `max`(24로 내림) 둘뿐이고 해당 끝값과 짝이 맞아야 한다. 범위 안의 요청에는 이 칸을 두지 않는다. 카드는 코어 사전에서 각각 「모서리는 0보다 작을 수 없어요.」 · 「모서리는 24보다 클 수 없어요.」를 그린다. 원래 수와 에이전트의 설명은 메시지 본문에만 둔다. 자유 글을 받는 인자는 없다. 서버는 0~24 정수만 받는다. 명령별 필수 칸 누락 · 모르는 키 · 잘못된 조합은 `InvalidArguments`, 제안 메시지 0건이다. hosted 스키마의 명령별 인자 이름은 C10-0 2의 겹침 규칙을 지킨다.
- **검증은 두 층이다.**
  - 서버는 명령별 열거 · 색 묶음 · 정수 범위를 검사하고 통과한 값만 정규화해 props에 싣는다(G3).
  - 기기: 「이 기기 · 이 테마에서 지금 고를 수 있는가」. 설정 화면이 쓰는 판정 함수 그대로다(C10-3 4).
- **두 색의 판정.** 배경 · 내 말풍선 · 주 단추는 화면과 판정에서 같은 sRGB 채널 보간을 쓴다. 밝게 · 어둡게에서 양 끝과 그 사이를 8등분한 아홉 점(0/8~8/8)에 같은 글자 색을 놓는다. 한 점이라도 글자 4.5:1, 표식 3:1, 배경화면 위 본문 7:1 등 그 자리의 하한에 미달하면 입어 보기와 적용을 잠그고 까닭을 보인다. 주 단추는 아홉 점 각각에서 위험 색 거리와 위계도 지킨다(C10-16).
- **목록이 어긋나지 않게.**
  - 명령 id: G2의 네 곳(Rust 허용 목록 = 두 도구 스키마의 열거 = OpenAPI `SuggestableCommandId` = 코어 레지스트리의 `agentSuggestable`) 그대로다. 개인 에이전트 실행기가 하네스에 내보이는 스키마는 다섯째 대조 자리다. 그 열거는 공통 목록 중 C10-2의 열 id와 정확히 같아야 한다.
  - 값 열거: 서버(Rust)와 코어(TS)가 같은 값을 가져야 한다. 접점은 명령 id와 같이 OpenAPI의 열거(또는 「설정 열기」가 이미 쓰는 골든 파일 방식)이고, 양쪽 시험이 각자 그것과 견준다. 테마를 카탈로그에 더하면 서버 열거도 함께 고쳐야 하고, 한쪽만 고치면 시험이 실패한다.
  - 꾸미기 지도: 아홉 명령이 닿는 항목(테마 · 색 모드 · 강조색 · 글자 크기 · 밀도 · 배경화면에 단추 색 · 단추 모양 · 말풍선과 스레드 배치가 더해진다)의 「에이전트」 칸이 열리고, 그 칸이 열린 항목의 집합 = 값을 바꾸는 명령이 닿는 항목의 집합이라는 코어 시험을 둔다. 지도에서 닫힌 항목을 명령이 건드리거나, 지도에서 연 항목에 명령이 없으면 실패한다. `appearance.reset`의 대상은 지도의 항목 · 묶음과 직전 항목 · 에이전트 변경 전체의 복원 범위(C22)다(C10-17).
- **서버가 만드는 제목(`label`)은 명령마다 하나다.** 값의 이름(「노을띠」)은 제목에 들어가지 않는다. 테마 · 배경의 이름은 보는 사람의 클라이언트가 자기 카탈로그에서 찾아 그린다. 상한 40자는 그대로다(G3).
- G6의 넷째 줄(「허용목록 밖 `commandId`(예: `invite.create`, `appearance.accent` — AX-5 전)」)과 그 시험은 이 증보가 구현되면 바뀐다: `appearance.accent`는 목록 안이고, 거절의 예는 `invite.create`와 아직 열지 않은 꾸미기 id(`appearance.glass` 등, C10-11)다.

### C10-3. 제안 카드와 이 기기에서 입어 보기 (C17 · C18 · C20)

1. **props는 그대로 다섯 키다**(`v` · `command_id` · `args` · `for_member_id` · `label`, G3). 지금 값 · 적용 여부 · 미리보기 그림 · 되돌릴 값은 props에 없다. 카드는 보는 사람의 클라이언트가 **자기 모양 저장소**에서 지금 값을 읽어 「지금 → 제안」으로 그린다.
2. **말로 부탁하고 카드에서 정한다.** 숫자와 두 색을 직접 조절하는 상세 설정은 숨긴다. 설정에는 에이전트가 바꾼 항목 수와 「처음으로」 한 줄을 둔다. 카드가 보이기만 해서는 값이 바뀌지 않는다. 「입어 보기」는 임시 표시, 「적용」은 사람이 확인한 값의 저장이다.
3. **보는 사람별 그림.** 아래는 G4의 일반 제안이다. 내 컴퓨터 에이전트의 제안은 C10-5의 본인 전용 전달을 따른다.

   | 보는 사람 | 보이는 것 |
   |---|---|
   | `for_member_id` 본인 | 지금 값 → 제안 값, 「입어 보기」 · 「적용」. 입는 동안에는 「적용」 · 「되돌리기」 |
   | 본인의 다른 기기 | 같은 카드. 단추는 「이 기기에서 적용」이고 한 줄은 「기기마다 따로 적용해요.」다. 지금 값은 그 기기의 값이다 |
   | 그 밖의 멤버 | 한 줄 「{이름}에게 「테마 바꾸기」 카드를 제안했어요」. 입력 · 단추 0 |

4. **입어 보기와 적용은 기기의 같은 값 판정을 지난다.** 해당 테마 · 모드에서 쓸 수 없는 값은 까닭을 보이고 잠근다. 적용 직전에도 다시 판정한다.
   - 이 테마에서 거절되는 강조색 프리셋(ADR-0189 증보 3 결정 11), 이 테마 · 모드에서 쓸 수 없는 배경화면(같은 증보 D4 · D6), 시스템 접근성이 배경을 끈 상태가 그 예다. 단추는 비활성이고 이유가 한 줄로 선다.
   - **색상 카드(C23).** 데스크탑의 배경 「색상」 카드는 지금 고른 단색을 작은 대화의 말풍선 뒤에 그린다. 색을 고르면 선택 표시와 작은 대화가 함께 바뀐다.
   - 이미 그 값을 쓰고 있으면 단추 대신 「이미 쓰고 있어요」 한 줄이다.
   - **내 사진을 잃는 변경(C22).** 배경 카드의 「적용」은 잠근다. 「설정에서 열기」로 가면 지금 사진과 삭제 뒤에는 되돌릴 수 없다는 설명을 보인다. 사람이 「사진 유지」를 누르면 변화 0이고, 「사진 지우고 바꾸기」를 직접 누를 때만 교체한다. 입어 보기와 되돌리기는 사진을 지우지 않는다.
   - 적용에 따라오는 변화는 누르기 전에 카드가 말한다. 셋이다: 한 모드만 있는 테마를 고르면 색 모드가 그 모드로 맞춰진다 · 색 모드를 「시스템」으로 바꾸는데 지금 테마에 짝이 없으면 테마가 새벽하늘로 옮겨진다(둘 다 증보 3 D1) · 배경화면을 고르면 유리가 잠긴다(결정 9).
5. **누른 뒤.** 적용 결과는 그 자리에 1.6초 동안 보인다(ADR-0182 ①, 토스트 0). 「되돌리기」는 따라 바뀐 값까지 돌린다. 적용 전 값과 누가 바꿨는지는 C10-17의 기기 기록에 둔다. 입어 보기만 한 값은 그 기록에 넣지 않는다.
6. **같이 부탁한 값(C18).** 단추 모서리와 내 말풍선처럼 함께 제안한 값은 한 카드에서 항목마다 전후를 보여 준다. 같은 호출 · 대상의 제안에 속한 명령을 화면에서 묶는다. 명령마다 G3의 다섯 키를 쓰며 각 명령이 C10-2의 검증을 통과해야 한다. 한 항목이라도 적용할 수 없으면 일부만 저장하지 않는다.
7. **물러서는 모양.** 이 빌드가 모르는 명령과, 이 빌드의 목록에 없는 값(예: 더 새 빌드의 카탈로그에만 있는 테마)은 **카드가 서지 않고 에이전트의 글만 남는다**(시안 그대로). 반쯤 아는 제안으로 조작 카드를 세우지 않는다. 지금의 세 명령이 쓰는 「한 줄 폴백」(C10-0 4)은 그 명령들에 그대로이고, `appearance.*`는 본문 글로 물러난다. 서버가 거절한 제안은 메시지가 아예 없다(C10-2).
8. **폰.** C17 · C18의 모서리와 색은 웹 · 데스크탑과 같은 판정을 쓴다. 이 폰이 지원하는 값은 폰에서 입어 보고 적용한다. 지원하지 않는 대화 표시 값은 안내 한 줄로 물러난다.
9. **입어 보기(C20).** 웹 · 데스크탑 · 폰은 이 기기의 메모리에만 임시 값을 둔다. 채널을 옮겨도 창 가장자리의 빛줄기가 따라오며 동작 줄이기에서는 옅은 고정 테두리를 쓴다. 제안 카드와 빛줄기를 눌러 여는 알약 양쪽에 「적용」 · 「되돌리기」를 둔다. 카드와 알약의 「적용」은 같은 함수로 사진 보호 · 글자 대비 · 위험 색 거리를 다시 검사한다. 한 칸이라도 잠기면 묶음 전체의 저장은 0건이다. 다른 카드를 입거나 적용할 때 기준과 되돌릴 직전 값은 마지막으로 저장한 모양에서 읽는다. 임시 표시를 그 값으로 쓰지 않는다. 잠금이 없으면 표시한 값을 저장한다. 적용 없이 「되돌리기」를 누르거나, 시작 뒤 10분이 지나거나, 그 전에 창 · 앱을 닫으면 원래 모양으로 돌아간다. 어느 쪽이든 빛은 꺼진다. 입어 보기의 시작 · 이동 · 만료 · 닫기는 서버 저장 0건이며 다시 열어도 이어지지 않는다.
10. **내 기기끼리 맞추기(S).** 입어 보기는 S가 켜져 있어도 올리지 않는다. 내 컴퓨터 에이전트의 카드는 적용 · 되돌리기도 호출에 서명한 기기에만 남긴다(C10-5). 바뀐 칸마다 「이 기기만」 표시를 둔다. S 문서를 올릴 때는 표시한 칸의 서버 값을 보존하고(없었으면 없는 채), 받을 때는 그 칸을 건너뛴다. 설정이나 일반 카드로 그 칸을 직접 고르면 표시를 푼다(ADR-0174 S6). 그 밖의 일반 제안은 본인이 S를 켜 둔 기기에서 적용하면 S 대상 값만 맞추고 카드에 이를 알린다.
11. **문구.** 카드 제목 · 단추 · 결과 문장은 코어 사전의 낱말이다(일곱 언어). 에이전트가 쓴 글은 메시지 본문에만 있고, 카드의 제목 · 단추 · 값 이름이 되는 길은 없다(G3, 디자인 시스템 README §2.13 ②). 아래 표의 한국어 문구를 화면 칸이 사전에 넣는다.

    | 자리 | 문구 [결정] |
    |---|---|
    | 카드 머리 | 「{에이전트}가 제안했어요」 · 본인에게는 곁에 「나에게만 조작돼요」 |
    | 제목 | C10-2의 명령별 제목 |
    | 미리보기의 두 칸 | 「지금」 · 「제안」 |
    | 단추 | 「입어 보기」 · 「적용」, 입는 동안에는 카드와 빛줄기 양쪽에 「적용」 · 「되돌리기」 |
    | 단추 아래 한 줄 | 「이 기기에만 바뀌어요.」 · 다른 기기 「기기마다 따로 적용해요.」 · 폰 「이 폰에만 바뀌어요.」 |
    | 누른 뒤 | 「적용했어요」 → 「{값 이름}을 쓰고 있어요」 + 「되돌리기」 |
    | 이미 그 값 | 「이미 쓰고 있어요」 |
    | 따라 바뀌는 것 | 「색 모드도 {모드}로 바뀌어요.」 · 「테마가 새벽하늘로 바뀌어요.」 · 「유리 배경은 꺼져요.」 |
    | 지금 고를 수 없음 | 설정 화면의 그 줄이 쓰는 문장 그대로(새 문장을 만들지 않는다) |
    | 내 사진을 배경으로 쓰는 중 | 「지금 내 사진을 배경으로 쓰고 있어요. 바꾸려면 설정에서 바꿔 주세요.」 · 테마 파일은 「배경은 지금 쓰는 내 사진 그대로 뒀어요.」 |
    | 다른 사람에게 | 일반 제안은 G4의 안내 한 줄. 내 컴퓨터 에이전트의 카드는 표시하지 않는다 |
    | 폰에 없는 설정 | 「이 설정은 맥·웹에서 열어요.」 |
    | 안내 카드 아래 | 「내 테마의 다른 색 · 사이드바 아이콘 · 내 사진 배경 · 글꼴은 설정에서 바꿔요.」 |
    | 테마 파일 카드 | 「적용」 · 「내 테마에 저장」 · 「이 기기에만 적용돼요.」 · 「이 기기에 적용했어요」 + 「되돌리기」 |
    | 테마 파일(폰) | 「색을 고친 테마는 맥·웹에서 적용할 수 있어요.」 |
    | 가져오기 창 | 「{받은 것}을 받았어요.」 · 「{역할} 색은 대비를 위해 조정했어요({넣은 색} → {쓴 색}).」 · 「모르는 항목 {N}개는 버렸어요({이름들}).」 |
    | 가져오기 거절 | 「이 파일은 oort 테마로 읽을 수 없어요.」 · 「파일이 너무 커요. 테마 파일은 8KB까지 받아요.」 · 「내 테마가 20개예요. 하나를 지우고 다시 가져와 주세요.」 · 「강조색을 이 테마에서 읽기 쉬운 색으로 맞출 수 없어서 가져오지 않았어요.」 |

### C10-4. 「꾸밀 수 있는 것」 안내 — `appearance.guide`

- `appearance.guide`는 말로 바꿀 수 있는 항목과 이 기기의 지금 값을 보여 준다. 새 수치 · 색 조절 화면으로 보내지 않고 대화에서 바꿀 값을 고른다. 줄을 눌러도 글을 보내지 않는다. 보내기는 사람이 누른다. 사진 삭제처럼 사람의 확인이 필요한 작업만 해당 설정으로 안내한다.
- **줄은 클라이언트의 꾸미기 지도에서 나온다.** 「에이전트」 칸이 열린 항목만 보인다. 기존 설정으로 가는 안내는 지도의 `anchor`를 쓰며 서버의 `settings.open` 열거는 그대로다.
- 일반 제안에서 남에게 보이는 것은 G4의 안내 한 줄뿐이다. 내 컴퓨터 에이전트의 카드는 C10-5에 따라 부른 사람에게만 전달한다. 지금 값은 props에 싣지 않는다.
- 에이전트의 말: 도구 설명과 지시문은 「목록에 없는 것을 된다고 말하지 않는다. 아직 말로 안 되는 것은 설정에서 어디까지 되는지를 말한다」를 가르친다. 이것은 모델의 말에 대한 지침이지 장치가 아니다. 장치는 카드다: 목록에 없는 것은 카드가 서지 않는다.

### C10-5. 누가 낼 수 있나

| 에이전트 | 문 | 조건 | 이 증보 |
|---|---|---|---|
| 바깥에서 붙은 에이전트(Agent Port) | `oort_card_suggest` | 사람이 부른 run의 handle + `messages:write`(G5). 새 스코프 없음 | 연다 |
| 서버 워커 에이전트 | `card_suggest` | 프로필의 `enabled_tools`에 그 도구가 켜져 있을 때(G1) | 연다(두 문은 같은 배치에서, G1) |
| oort 도우미(팀 AI) | 워커의 `card_suggest` | 도우미 제안 목록에 있고 프롬프트 문장이 함께 있을 때(ADR-0201 B8) | **연다** [결정] — 가장 자주 불리는 에이전트다. 열 id를 도우미 목록에 더하고 지시 문장을 같은 PR에서 넣는다. 묶음은 아래 줄 |
| 내 컴퓨터의 에이전트(ADR-0198 D7) | 사람 기기 키로 서명한 새 작업 → 실행한 host 키로 서명한 결과 | 아래 두 서명과 소유자를 확인하고 C10-2의 꾸미기 열만 받는다 | 호출에 서명한 기기에만 전달한다 |

- **호출과 결과.** ① 호출은 사람이 자기 기기 키로 서명한 개인 에이전트의 새 작업이어야 한다(C10-0 12). 요청자 = 개인 에이전트 주인 = 세션 소유자 = 호출에서 도출한 `scope=member` host의 소유자다. 위임 뒤 승인 · 재개 · 이어 지시는 이 문을 열지 않는다. 서명 요구 스위치가 꺼진 인스턴스에서도 이 문은 닫힌다. ② 제안을 실은 결과 요청은 그 세션에 묶이고 그 host 키의 서명 검사를 통과해야 한다. 호출의 nonce · 만료와 결과의 본문 해시 · 시각 · 일회용 요청 id를 각각 확인한다. 같은 새 작업의 멱등 재시도는 카드를 더 만들지 않는다.
- **결정 — 카드는 부른 사람의 호출 기기 한 대에만 선다.** 폰에서 맥의 에이전트를 불렀으면 폰이다. 바뀌는 모양이 그 기기에만 있으므로 본인의 다른 기기에도 카드는 0건이다. 서버는 원래 호출에서 `for_member_id`와 서명한 기기 키를 정한다. 결과 본문에 적힌 수신자 · 기기 값은 쓰지 않는다.
- **전달 [결정].** 호출 기기가 그 호출과 같은 기기 키로 자신을 증명하고 결과를 기다리는 동안에만 서버가 검증한 카드를 그 기기의 응답으로 한 번 돌려준다. 대기를 여는 요청의 증명은 원래 호출의 nonce에 묶인 기기 키 서명이고 한 번만 쓰인다. 기다리는 연결이 없거나 끊어졌으면 버린다. 실행 host의 요청에는 수신 확인만 답한다. 카드와 정규화한 값은 서버에 저장하지 않고 멤버 · 방 채널, 세션 이벤트 원장 · 관찰 스트림 · 세션 카드, 답 글 · 감사 · 로그에도 싣지 않는다.
- **명령의 범위.** 이 문은 구조화한 꾸미기 제안만 받는다. 답 글에서 카드를 만들지 않는다. 세 문은 같은 명령 목록과 인자 검증 · 정규화 함수를 쓰고(G1), 이 문에서는 그중 C10-2의 열 id만 허용한다. 기존 셋은 유효한 인자여도 카드 0건이다. 통과한 뒤에도 사람이 눌러야 모양이 바뀐다.
- **도우미와 역할 묶음** [결정]: 열 id는 어느 묶음에도 넣지 않는다. 서버를 바꾸지도 읽지도 않는 일이라 관리자가 끌 까닭이 없고, 묶음을 모두 꺼도 꾸미기 카드는 남는다. 다만 지금 코드에서는 묶음 없는 명령이 **설정을 읽지 못한 턴에도** 통과한다(C10-0 3). 「읽지 못한 설정은 켜짐으로 읽지 않는다」는 지금 규칙을 지키려면 그 턴에는 도우미가 제안 도구를 아예 받지 않아야 하고, 「읽지 못함」과 「관리자가 모두 끔」을 가르는 값이 필요하다. 엔진 칸이 그 값을 더하고 그 시험 줄을 둘로 나눈다(읽지 못함 → 0, 모두 끔 → 꾸미기 열). 이것이 무거우면 대안은 켜고 끄는 묶음 하나를 새로 두는 것인데, 설정 화면에 쓸 일 없는 스위치가 하나 는다.
- 어느 경로든 대상은 그 run을 부른 사람 하나다(G3 `for_member_id`). 부른 이가 사람이 아니면 `no_human_requester`, 메시지 0건이다. 그래서 **에이전트가 다른 에이전트에게 맡긴 일**(트리거 글의 쓴 이가 에이전트인 run — 예: 도우미가 넘긴 걸음)에서는 꾸미기 카드가 서지 않는다. 그때는 사람이 부른 쪽 에이전트가 카드를 낸다. 에이전트가 대상을 인자로 줄 수 없다(G1).
- 지시문: 워커는 `CARD_SUGGEST_DIRECTIVE` 옆에 꾸미기 문장을 더하고, 바깥 에이전트용 안내([SELF_HOST_AGENT](../SELF_HOST_AGENT.md)의 카드 제안 절)에 같은 문장을 더한다. 「바꿀 수 있는 것」의 목록은 글로 적지 않는다: 도구 스키마의 열거가 곧 목록이고, 명령을 늘리면 스키마가 따라 늘어난다. 문장의 뜻: 꾸미기 부탁이면 설정 길을 설명하지 말고 카드를 낸다, 값은 도구 스키마의 열거에서만 고른다, 색 값 · 파일 · 주소를 지어내지 않는다.

### C10-6. 테마 파일 — 값 표일 뿐이고 코드가 아니다

테마 파일은 ADR-0189 증보 3 D3이 연 `oort-theme` v1이다. 이 절은 **남이 건넨 파일이 대화 안 카드로 서는 길**이 더해지면서 필요한 경계를 적는다. 형식에 대해 세 문서가 서로 다르게 적혀 있어서, 열쇠마다 하나로 맞춘다.

| 열쇠 | 값 문서 §11.4(Accepted) | 2026-11 시안(owner 추천안 승인) | 이 증보 |
|---|---|---|---|
| `format` · `version` | `"oort-theme"` · `1`, 어긋나면 거절 | — | **그대로** |
| `id` | 소문자 · 숫자 · `-`, 40자 | — | 그대로. 이미 있는 내 테마와 겹치면 새 id를 붙인다(덮어쓰지 않는다) |
| `name` | 1~40자, 제어 문자 제거, 글로만 그림 | 카드의 이름 | 그대로 + 보이지 않는 글자 · 글 방향을 바꾸는 글자는 거절 [결정] |
| `author` · `license` | 선택, 40자 | — | 받되 **카드에 그리지 않는다.** 「누가 올렸나」는 파일이 아니라 메시지가 말한다(아래 4) |
| `extends` | 선택: 첫 파티 또는 카탈로그 참조 | 「새벽하늘 바탕」 | `extends`와 `seed` 가운데 **하나는 있어야 한다** [결정]. 이 빌드에 없는 참조는 거절 |
| `seed` | `extends`가 없으면 필수 | — | **받는다.** VS Code 테마 가져오기가 이번 승격에 들어와서, 가져온 테마를 내보내려면 씨앗이 파일에 실려야 한다. 값은 §11.4의 모드별 닫힌 씨앗 열쇠와 `#RRGGBB`뿐이다 |
| `scheme` | 없음 | 「다크」 | **더한다**: `system` · `light` · `dark` |
| `signal` | 없음 · 프리셋 · `#RRGGBB` | 고친 색 | 그대로 |
| `overrides` | 모드별, 아홉 역할 | 「고친 색 5」 | 그대로. 색은 `#RRGGBB`만, 바닥은 정지점 1~3 |
| `wallpaper` | 없음 · 단색 · 기본 제공 · 사진 포함 | 사진을 담지 않음 | 없음 · 단색 · 기본 제공 · C10-2의 두 색과 방향, `behindConversation`. 사진 갈래는 닫는다 |
| `text` | 없음 | 글자 크기 · 밀도 · 글꼴 이름 | **더한다**: `fontSize` · `density`(닫힌 값), `fontSans` · `fontMono`(설정의 글꼴 이름 규칙: 허용 글자, 64자). 글꼴 파일은 받지도 내려받지도 않는다. 그 이름의 글꼴이 이 기기에 없으면 시스템 서체다 |
| `navIcons` | 없음 | 메뉴 줄 아이콘은 담긴다. 채널 줄 아이콘은 담기지 않는다 | **더한다(내 사이드바 아이콘 칸 #4260이 저장 모양을 정한 뒤 열린다)**: 열쇠는 닫힌 메뉴 줄 id, 값은 이모지 한 글자 또는 정해진 아이콘 이름 + 테마의 색 역할 여섯 가운데 하나. 채널 · DM id는 받지 않는다 |
| `bubble` | 없음 | 다음 | 내 것 · 남의 것의 바탕과 글자 색, 모서리 0~28 정수. 두 색과 방향은 내 바탕에만 쓴다(C10-18). 말풍선 배치 `layout`은 받지 않는다 |
| `button` | 없음 | — | 모드별 `primary` 한 자리(단색 또는 두 색과 방향). 모양은 `shape` 세 낱말 또는 `radius` 0~24 정수(C10-16) |
| `prominentActive` · `threadLayout` | 없음 | 다음 | **더한다(그 줄이 설정에 열린 뒤)**: 선택 강조는 참 · 거짓, 스레드 배치는 닫힌 값. 꾸미기 지도의 모양 그대로다 |
| 그 밖의 열쇠 | 버리고 경고 | 「모르는 항목 2개는 버렸어요」 | 그대로. 버린 수와 이름을 가져오기 창이 말한다. 열쇠 이름은 글로만 그린다 |
| 크기 | 256KB(사진 포함 2.2MB) | 8KB | **8KB(8,192바이트)** — 내 테마 저장 상한과 같은 수다. 저장할 수 있는 것보다 큰 파일을 읽을 까닭이 없다 |
| 깊이 · 열쇠 수 | 깊이 8, 열쇠 수 상한(수는 없음) | — | 깊이 8 그대로, 열쇠 수 64 [결정] |

이 증보가 Accepted가 되면 값 문서 §11.4의 「사진 포함」 줄과 크기 줄(256KB · 2.2MB)이 위 값으로 바뀐다. 값 문서는 테마 파일 구현 칸이 같은 PR에서 고친다(두 트랙의 판이 달라 이 PR에서는 고치지 않았다). 부품의 다른 모양(프로필 사진의 크기, 모달의 모양 등)은 이 표에 없다. 그런 열쇠는 뒤의 증보가 열고, 그 전에는 「그 밖의 열쇠」로 버려진다. VS Code 테마 가져오기는 이 절의 길이 아니다: 설정의 가져오기 창에서만 하고(채널 카드 없음), 경계는 값 문서 §11.2 그대로다.

1. **파일은 값 표다.** 닫힌 열쇠의 값만 꺼내 다시 직렬화한다. 색 · id · 이름 · 참거짓 · 범위가 정해진 정수와 C10-2의 색 묶음만 쓴다. 원문이 CSS · HTML · 주소 · 명령으로 들어가는 길은 없다.
2. **읽는 차례.** ① 크기를 먼저 본다(8KB를 넘으면 풀지 않는다) ② 깊이와 열쇠 수를 재며 푼다 ③ `format` · `version` ④ 닫힌 열쇠만 꺼내고 나머지는 버린다 ⑤ 값마다 모양 판정(꾸미기 지도의 「바깥 값」 판정) ⑥ 색은 파생 엔진으로. 어느 걸음에서든 예외가 화면까지 올라오지 않는다.
3. **대비를 못 넘는 값.** 엔진의 규칙 그대로다(증보 3 D2). 대비가 모자란 색은 명도만 옮겨 맞추고 「대비를 위해 조정됨 — 넣은 색 → 쓴 색」을 줄마다 말한다. 옮겨도 닿지 않는 강조색과 구문이 틀린 색은 맞추지 않고 **파일 전체를 가져오지 않는다**(반쪽만 적용하지 않는다). 까닭은 한 줄로 말한다. 글자 4.5:1 · 사이드바 띠 위 글자 4.5:1 · 신호 3:1 · 에이전트 색과의 거리는 내 테마 편집기와 같은 값이다.
4. **대화 안의 「적용」 카드.**
   - **카드가 서는 조건(전부)**: 메시지를 쓴 이의 종류가 **`human`으로 확인된다** · 첨부 이름이 `.oort-theme.json`으로 끝난다 · 메타데이터의 `sizeBytes`가 8KB 이하다 · 받은 바이트가 2의 차례를 끝까지 통과한다. 하나라도 아니면 지금과 같은 **평범한 파일 줄**이다. 채널에서는 거절 문장을 세우지 않는다(까닭은 설정의 가져오기 창이 말한다).
   - **쓴 이의 종류를 모르면 사람으로 읽지 않는다.** 화면은 쓴 이의 종류를 디렉터리에서 얻고 그 값은 비어 있을 수 있다(`null` — 디렉터리를 아직 읽지 못함 · 지워진 멤버 등). 그때는 다른 종류와 같이 파일 줄이다. 모르는 종류를 사람으로 읽으면 불변식 9의 둘째 문이 열린다.
   - **에이전트가 쓴 글의 첨부는 카드가 되지 않는다.** 에이전트의 꾸미기 길은 C10-2의 닫힌 목록 하나여야 한다. 색 열 가지 · 글꼴 · 아이콘을 실은 파일이 에이전트 이름으로 「적용」 카드가 되면 그 목록을 돌아가는 둘째 문이 된다. 지금 에이전트는 그림만 붙일 수 있지만(C10-0 7) 이 규칙은 그 사실에 기대지 않고 화면이 쓴 이의 종류를 본다.
   - **받는 길**: 기존 첨부 읽기 프록시 한 번이다. 크기는 받기 전에 메타데이터로 거른다. 카드가 화면에 들어올 때 받고, 한 메시지에서 카드로 서는 것은 처음 넷까지다 [결정]. 카드와 미리보기가 부르는 **바깥 주소는 0**이다.
   - **미리보기**: 파일의 값을 이 기기의 엔진에 넣어 그린 작은 그림이다. 올린 사람의 화면을 받아 오지 않는다. 미리보기는 앱의 모양을 바꾸지 않는다.
   - **누가 올렸나**: 카드는 그 메시지의 쓴 이(서버가 아는 사실) 아래에 서고, 파일 이름과 크기를 함께 보인다. 파일 안의 `author`는 누구나 적을 수 있는 글이라 카드에 그리지 않는다.
   - **이 기기의 사진은 지우지 않는다**: 사진을 배경으로 쓰는 기기에서 「적용」하면 파일의 배경 칸만 건너뛰고 「배경은 지금 쓰는 내 사진 그대로 뒀어요.」라고 말한다(C10-3 4와 같은 까닭).
   - **단추**: 「적용」(내 테마에 저장하고 고른다)과 「내 테마에 저장」(저장만). 둘 다 누른 사람의 이 기기에서만 일어난다. 누른 뒤에는 결과 한 줄과 「되돌리기」가 남는다(누르기 전 모양으로. 저장된 테마는 남는다). 내 테마가 20개면 저장하지 않고 까닭을 말한다.
   - **폰**: 미리보기는 서고, 적용은 「색을 고친 테마는 맥·웹에서 적용할 수 있어요.」 한 줄이다. 폰은 고친 색을 읽지 못해서 반쪽만 적용하지 않는다.
5. **디자인 시스템 README §2.13과의 관계.** §2.13 ①(「등록된 종류만 카드가 된다」)은 에이전트 이름으로 서는 카드의 규칙이고, 그 카드의 종류는 서버가 붙인 props가 정한다. 테마 파일 카드는 에이전트 카드가 아니라 **사람이 올린 첨부의 미리보기**다(그림 · 영상 미리보기와 같은 갈래). 같은 뜻을 이쪽에서도 지킨다: 클라이언트가 알아보는 첨부 종류는 코어의 닫힌 목록이고(지금은 `oort-theme` v1 하나), 알아보지 못하면 파일 줄이다. 테마 파일 구현 칸이 README에 이 한 줄을 더한다.
6. **내보내기.** 「내 테마」의 「내보내기」가 위 열쇠만 담은 파일 하나를 만든다. 담기지 않는 것: 이 기기의 사진, 글꼴 파일, 유리(기기 성질), 채널 · DM 아이콘(워크스페이스의 id에 묶인 값), 단축키. 내보낸 파일을 다시 가져오면 같은 파생 결과가 난다(증보 3 D3의 속성 시험).

### C10-7. 불변식 (넓어져도 지키는 것)

1. 사람의 모양 값은 **그 사람이 자기 기기에서 누를 때만** 바뀐다. 입어 보기는 메모리에만 두고 서버에 저장하지 않는다. 적용 뒤의 S 범위와 내 컴퓨터 에이전트의 기기 한정은 C10-3 10을 따른다.
2. 서버는 이 길에서 사람의 설정을 쓰지 않는다. 일반 제안은 메시지 한 건(`channel_seq` 증가 + message + outbox 한 tx), 내 컴퓨터 에이전트의 카드는 본인 전용 결과다. 어느 쪽이든 승인 행 · 감사 행 · run 상태 변화는 0이다(G1 그대로).
3. 에이전트는 C10-2의 닫힌 명령과 값만 고른다. 두 색과 방향은 배경 · 내 말풍선 바탕 · 주 단추에만, 0~24 정수는 단추 모서리에만 쓴다. 글자 색은 엔진이 고른다. 대상 · 제목 · 주소 · CSS를 인자로 받지 않는다.
4. 서버를 바꾸는 명령은 이 목록에 오르지 않는다(G5). `appearance.*` 열은 모두 위험 `none`이다.
5. 카드 props에는 지금 값 · 적용 여부 · 기기 이름 · 사진이 없다. 내 컴퓨터 에이전트의 결과는 수신자도 서버에서 제한한다(C10-5).
6. 카드에서도 기기 설정과 같은 값 판정과 대비 하한을 지킨다.
7. 이 기기의 사진은 기기를 떠나지 않는다. 제안 명령도 테마 파일도 사진을 싣지 못한다.
8. 테마 파일에서 화면으로 나가는 값은 전부 다시 직렬화한 닫힌 값이다. 임의 CSS · 주소 · SVG · 스크립트는 열쇠가 없어 들어올 자리가 없다.
9. 「적용」 카드가 되는 테마 파일은 **사람이 올린 것뿐**이다. 쓴 이의 종류를 모르면 사람으로 읽지 않는다(C10-6 4).
10. 카드가 서는 것만으로는 저장소도 화면의 모양도 바뀌지 않고, 바깥 주소로 가는 요청도 없다.
11. 가져오기는 이미 있는 내 테마를 덮어쓰지 않고, 20개 · 8KB를 넘겨 저장하지 않는다.
12. 사람이 부르지 않은 꾸미기 제안은 없다.
13. 바깥에서 온 값(제안 카드 · 테마 파일)은 이 기기의 사진을 지우지 못한다. 「되돌리기」는 늘 누르기 전과 같은 모양으로 돌아간다.
14. 단추의 색과 모양이 무엇이든 단추 글자 4.5:1, 채움 단추의 식별 3:1, 초점 고리, 누르는 자리의 최소 크기(창 폭 600 미만 44 · 폰 44), 단추의 높이와 글자 자리는 그대로다. 미달인 제안은 적용을 잠근다(C10-16).
15. 위험 단추는 위험 색상 범위에 남는다. 주 단추의 채움은 같은 모드의 실제 위험 채움과 구별된다. 두 색을 쓸 때는 양 끝을 포함한 아홉 점 모두에 이 규칙이 걸린다(C10-16).
16. 초기화는 되돌릴 수 있다. 어느 단계든 저장한 「내 테마」 목록, 서버의 값(채널 아이콘 · 워크스페이스 기본), 다른 사람의 화면은 건드리지 않는다(C10-17).

### C10-8. 상한과 끄는 스위치의 값

| 값 | 지금 | 이 증보 | 성격 |
|---|---|---|---|
| 제안할 수 있는 명령 | 3 | 13(바꾸는 것 9 · 안내 1 포함) | [결정] |
| 카드 한 장이 바꾸는 항목 | — | 함께 제안한 항목마다 전후를 보이고 전부 검증한다(C10-3 6) | C18 |
| 값 열거의 크기 | — | 테마 44 · 색 모드 3 · 강조색 기본과 프리셋 4 · 글자 크기 3 · 밀도 3 · 스레드 배치 2 · 배경 id 15 · 단추 색 자리 1 · 단추 모양 3 · 말풍선 모서리 3 | C10-2 |
| 카드 제목 길이 | 40자 | 같음 | 그대로 |
| 에이전트 본문 | 8,000바이트 | 같음 | 그대로 |
| 일반 제안의 한 run당 카드 수 | — | 따로 두지 않는다. 카드는 에이전트의 메시지 한 건이고 메시지의 기존 한도가 건다 | [결정] |
| 내 컴퓨터 에이전트의 한 호출 결과 | — | 화면 카드 한 장까지 [결정]. 함께 부탁한 명령은 그 한 장에 묶는다(C10-3 6). 둘째 결과로 카드를 더 세우지 않는다 | C10-5 |
| 결과 한 줄이 서는 시간 | 1.6초(#2511) | 같음 | 그대로 |
| 테마 파일 크기 | 256KB(값 문서) | 8,192바이트 | 8KB |
| 테마 파일 깊이 · 열쇠 수 | 8 · 미정 | 8 · 64 | 열쇠 수는 [결정] |
| 이름 길이 | 테마 40자 · 글꼴 64자 | 같음 | 그대로 |
| 내 테마 수 | 20 | 같음 | 그대로 |
| 단추 모양 · 색 방향 | 알약 하나 | 모양 세 낱말 또는 모서리 0~24 정수. 두 색의 방향은 오른쪽 · 아래 | C17 |
| 입어 보기 | — | 이 기기만, 10분 또는 먼저 닫을 때까지. 서버 저장 0건 | C20 |
| 누르는 자리 최소 크기 | 창 폭 600 미만 44 · 폰 44 | 같음 | 그대로 |
| 되돌리는 범위 | 줄마다 「기본으로」 | 카드에서 방금 것 하나 · 에이전트가 바꾼 것 모두 · 전체 초기화. 개별 · 묶음 초기화도 지원한다 | C22 |
| 한 메시지에서 카드로 서는 테마 파일 | — | 처음 4개(첨부는 한 메시지 20건까지) | [결정] |
| 끄는 스위치 — 사람 | — | 누르지 않으면 아무 일도 없다. 누른 뒤에는 「되돌리기」, 설정의 「기본으로」 | |
| 끄는 스위치 — 에이전트마다 | 워커 프로필의 `card_suggest`, 바깥 에이전트의 `messages:write` | 같음(꾸미기만 따로 끄는 칸은 두지 않는다) | [결정] |
| 끄는 스위치 — 내 컴퓨터 에이전트 | 사람 호출의 서명 요구 | 이 문만 닫는 서버 상수 하나. 그 상수나 서명 요구 중 하나라도 꺼지면 이 문의 카드 0건이다. 다른 두 문은 그대로다. 사람은 자기 개인 에이전트를 끌 수 있다 | C10-5 |
| 끄는 스위치 — 빌드(제안 카드) | 허용 목록의 줄 | 열 줄을 지우면(명령 하나만 닫으려면 그 줄만) 제안이 거절된다. 공통 네 곳과 개인 에이전트 실행기의 열거에서 함께 지운다. 이미 선 카드는 클라이언트 레지스트리에서 지우면 본문 글로 물러난다 | |
| 끄는 스위치 — 빌드(테마 파일 카드) | — | 화면의 상수 하나. 닫으면 파일 줄로 돌아가고 저장된 내 테마는 그대로다 | 상수 이름은 구현이 정한다 |
| 워크스페이스 스위치 | — | 두지 않는다 [결정] — 서버 상태도 다른 사람의 화면도 바꾸지 않아서다 | |

### C10-9. 위협 표

공개 문서라 잘못 쓰는 절차는 적지 않고 막는 장치만 적는다.

| 무엇이 잘못될 수 있나 | 어디서 오나 | 막는 장치 |
|---|---|---|
| 사람이 모르는 사이에 화면이 바뀐다 | 에이전트 | 불변식 1 · 2. 값을 쓰는 길이 사람의 누름 하나이고 서버에 쓰기 라우트가 없다 |
| 읽기 어려운 색을 권한다 | 에이전트 | 기기가 아홉 점의 대비와 실제 위험 채움과의 거리를 검사해 미달이면 입어 보기와 적용을 잠근다(C10-2 · C10-16) |
| 카드의 글로 사람을 속인다(가짜 경고 · 가짜 단추 이름) | 에이전트 | 제목은 서버 표, 화면 문구는 코어 사전. 에이전트의 글은 본문에만 있다(C10-3 11) |
| 다른 사람의 화면을 바꾸거나 지금 값을 읽는다 | 에이전트 · 다른 멤버 | 일반 제안의 대상은 서버가 정한다. 지금 값은 기기에서만 읽는다 |
| 제안 카드로 대화를 도배한다 | 에이전트 | 일반 제안은 기존 메시지 한도, 내 컴퓨터 에이전트는 호출당 한 장과 전용 끄기(C10-8)를 따른다. 별도 알림은 없다(G4) |
| 내 컴퓨터 에이전트의 결과를 다른 호출의 제안으로 받는다 | 기기에서 들어오는 호출 결과 | 서버가 사람 기기 키의 호출 서명과 host 키의 결과 서명을 같은 호출 · 세션에 묶어 확인한 결과만 제안으로 받는다(C10-5) |
| 서명된 결과가 허용 밖 값을 적용하거나 다른 멤버에게 노출된다 | 내 컴퓨터의 에이전트 · 결과 전달 경로 | 꾸미기 열 id와 공통 인자 검증을 거친 뒤 호출에 서명한 기기에만 전달한다. 사람이 누를 때 그 기기에서 다시 검증하고 S에서도 제외한다 |
| 서버를 바꾸는 일을 이 길에 태운다 | 뒤의 구현 | G5의 선과 불변식 4. 허용 목록에 위험 `approval` 명령을 올리면 위반이다 |
| 테마 파일에 코드 · 주소 · 큰 입력을 숨긴다 | 파일을 올린 멤버, 바깥에서 받아 온 파일 | 크기를 먼저 보고(C10-6 2) 닫힌 열쇠와 닫힌 값만 꺼내 다시 직렬화한다(8). 깊이 · 열쇠 수 상한. 나쁜 입력 표본과 무작위 입력 시험(C10-12) |
| 올라온 파일이 보는 사람의 화면을 저절로 바꾸거나 바깥으로 신호를 보낸다 | 파일을 올린 멤버 | 불변식 10. 받는 길은 같은 서버의 첨부 프록시 하나다 |
| 에이전트가 테마 파일로 닫힌 목록을 돌아간다 | 에이전트, 웹훅 · GitHub 알림 같은 서비스 글 | 불변식 9. 화면이 쓴 이의 종류를 본다. 서비스 글의 쓴 이도 에이전트 종류의 멤버라 카드가 서지 않는다(C10-0 14) |
| 「적용」 한 번에 배경으로 쓰던 내 사진이 사라진다 | 에이전트의 제안, 올라온 테마 파일 | 불변식 13. 사진을 쓰는 기기에서는 배경 카드의 「적용」이 비활성이고, 테마 파일은 배경 칸을 건너뛴다 |
| 위험 단추가 평범한 단추처럼, 평범한 단추가 위험 단추처럼 보이게 꾸민다 | 에이전트의 제안, 올라온 테마 파일, 사람 자신 | 불변식 15. 위험 단추 색의 색상 범위와 다른 단추 색의 거리(C10-16). 못 지키면 거절이다 |
| 단추가 작아지거나 초점이 안 보인다 | 테마 파일 · 에이전트 | 모양 셋 또는 반경 0~24만 받고 크기 · 누르는 자리와 초점 고리는 보호한다(불변식 14) |
| 초기화 카드로 꾸민 것을 날린다 | 에이전트 | 카드가 무엇이 기본으로 돌아가는지 먼저 보여 주고 사람이 누른다. 「되돌리기」가 남고, 사진과 내 테마 목록은 건드리지 않는다(불변식 16) |
| 사람의 자격으로 자동화가 테마 파일을 올린다 | 멤버의 스크립트 · 도구 | 그 글의 쓴 이는 그 사람이고 카드는 그 이름 아래 선다. 손으로 올렸든 도구로 올렸든 읽는 차례 · 닫힌 열쇠 · 대비 판정 · 「적용」은 같다. 사람의 개발자 토큰 MCP는 첨부를 붙이지 못한다(C10-0 7). 그 밖의 개발자 토큰 길이 첨부를 올릴 수 있는지는 [확인 필요]이고, 어느 쪽이든 불변식 8 · 10이 건다 |
| 파일 속 이름으로 다른 사람인 척한다 | 파일을 올린 멤버 | `author`를 그리지 않는다. 카드의 주인은 메시지의 쓴 이다. 테마 이름은 길이와 글자 규칙을 지난 글로만 그린다 |
| 읽기 어려운 테마를 팀에 퍼뜨린다 | 멤버 | 엔진이 받는 기기에서 다시 맞추거나 거절한다(C10-6 3). 미리보기가 먼저 서고 「되돌리기」가 남는다 |
| 가져오기가 내 테마를 덮어쓰거나 저장소를 채운다 | 파일 | 불변식 11 |
| 미리보기가 무거워 대화가 느려진다 | 구현 | 8KB, 화면에 들어올 때만, 한 메시지 넷까지. 자리 이동 0(C10-12) |

### C10-10. 기각한 대안

| 선택지 | 판단 |
|---|---|
| 에이전트가 바로 적용하고 알려 주기 | 기각. 서버가 모양을 쓰는 길이 생기고 D6 · ADR-0174 D3과 owner의 범위(「적용은 사람이 누름」)에 어긋난다 |
| 이 명령들을 승인 카드(D2)로 | 기각. 서버 상태를 바꾸지 않는 일에 승인 행 · 감사 · run park가 붙는다. D3이 이미 `none`으로 정했다 |
| 임의의 테마 색 역할을 에이전트에게 열기 | 기각. 직접 정하는 채움은 배경 · 내 말풍선 · 주 단추 세 자리다. 글자 색은 엔진이 고른다 |
| 테마 값을 서버는 문법만 보고 클라이언트가 고르기 | 기각. 「목록 밖 값이면 카드 0」을 서버 시험으로 단정할 수 없고, 도구 스키마가 에이전트에게 고를 수 있는 이름을 알려 주지 못한다. 대가는 카탈로그를 고칠 때 서버 열거도 함께 고치는 것이다 |
| 명령 하나(`appearance.set`)에 항목 · 값 두 인자 | 기각. 값의 열거가 항목에 따라 달라져 닫힌 스키마로 적을 수 없고, 제목 표가 인자에 기대게 된다 |
| 안내를 글로만(`appearance.guide` 없이) | 기각. 목록이 모델의 기억에서 나와 지도와 어긋난다. 카드로 두면 줄이 지도에서 나온다 |
| 안내 카드의 줄을 props에 싣기 | 기각. 에이전트가 줄을 지어낼 수 있고 지금 값이 채널에 실린다 |
| 바뀔 항목을 감춘 채 묶어 적용 | 기각. C18은 항목별 전후와 견본을 한 카드에 보이고 함께 적용하거나 되돌린다 |
| 테마 파일에 사진을 넣기(값 문서의 「사진 포함」) | 기각. 「사진은 기기를 떠나지 않는다」와 맞지 않고 크기 상한이 2.2MB로 뛴다 |
| 테마 파일을 서버가 풀어 props로 붙이기 | 기각. 서버에 새 파서 · 새 메시지 종류가 생긴다. 지금 방식은 서버 변경이 0이다 |
| mime으로 테마 파일을 알아보기 | 기각. 올리는 환경마다 다르게 적힌다. 이름 꼬리 + 크기 + 내용으로 판정한다 |
| 올라온 테마 파일을 자동으로 적용하거나 팀 전체에 적용 | 기각. 불변식 1. 팀의 처음 모양은 따로 가른 절(ADR-0174 증보)의 일이다 |
| 공유 링크(`oort://theme`) | 이번 범위 밖. 형식이 굳은 뒤다(증보 3 D3, #4196) |
| 단추 모서리를 CSS 또는 범위 없는 수로 받기 | 기각. 모양 세 낱말 또는 0~24 정수만 검사한다 |
| 강조색이 단추 색까지 바꾸기 | 기각 그대로다(ADR-0189 본문 D3). 단추 색은 따로 고르는 칸이고, 강조색 입력은 여전히 신호 네 값만 바꾼다 |
| 프로필 크기 · 모달 모양 같은 다른 부품의 모양을 이번에 | 이번 범위 밖이다. owner가 뒤로 둔 단이고, 뒤의 증보가 연다 |
| 초기화에 「저장한 내 테마 모두 지우기」를 넣기 | 기각. 초기화는 「지금 모양」을 돌리는 일이고, 만든 것을 지우는 일은 「내 테마」 카드에서 하나씩 한다 |

### C10-11. 이슈 #4262가 적은 것 가운데 이번에 여는 것과 아닌 것

| 이슈의 항목 | 이 증보 | 아닌 것은 어디로 |
|---|---|---|
| 색 모드 · 테마 · 글자 크기 · 밀도 | 연다 | |
| 강조색(부록 D의 예) | 연다(프리셋만) | 직접 고른 색은 설정에서 |
| 배경화면 — 단색 · 기본 제공 | 연다 | |
| 배경화면 — 대화의 그림으로 | 그림 메뉴와 에이전트가 붙인 그림 글에서 「배경으로」 | 그림의 출처와 저장은 ADR-0174 M6 |
| 유리 | 열지 않는다 | 맥 앱의 기기 성질이다. 꾸미기 지도에는 「계획」으로 남는다 |
| 사이드바 아이콘 | 그림 메뉴와 에이전트가 붙인 그림 글(C19)에서 「아이콘으로」를 눌러 내 아이콘 미리보기를 연다 | 공용 아이콘 변경은 ADR-0225 I2 · I4의 사람 전용 경로 |
| 프로필 사진 | 이 길이 아니다 | 서버 상태라 이미 승인 카드가 있다(`member.avatar.set`, 증보 v4 · v7) |
| 말풍선(`appearance.bubble`, 이슈 코멘트) | 연다(색 · 모서리. 배치는 열지 않는다) | 말풍선 꾸미기 칸(#4307)이 선 뒤에 열린다 |
| 내 테마의 색 열 가지 | 열지 않는다 | 에이전트가 채움 색을 고르는 범위는 C10-2의 세 자리다 |
| 단추 색 · 단추 모양(2026-11-30 저녁에 더해진 범위) | 연다(`appearance.buttonColor` · `appearance.buttonShape`) | |
| 초기화(같은 날 더해진 범위) | 연다(`appearance.reset`) | |
| 배경화면 — 에이전트가 붙인 그림으로 | 이 절이 아니다 | ADR-0174 끝의 「움직이는 배경화면」 절(따로 가른 절)이 `appearance.wallpaper`에 값 갈래 하나를 더한다 |
| 스레드 배치 | 기존 두 배치를 `appearance.display`에서 고른다 | 선택 강조 · 글꼴은 테마 파일(C10-6) |
| 「하고 싶어」 안내 흐름 | 연다(`appearance.guide`) | |
| 설정의 줄까지 바로 가기 | 클라이언트의 지도 자리로 간다 | 서버의 `settings.open` 갈래는 그대로다 |
| 누가 알아듣나 | C10-5 | |
| 워크스페이스 설정으로 켜고 끄기 | 두지 않는다 | C10-8 |

### C10-12. 구현 칸이 지킬 수용 기준

각 시험은 그 분기를 지우면 실패해야 하고, 보안 판정에 닿는 것은 그 RED를 PR 본문에 남긴다([ADR-0214](0214-security-claims-need-tests.md)).

**서버(엔진 칸)**
1. 열 id가 네 곳(Rust 허용 목록 · 두 도구 스키마 · OpenAPI · 코어 레지스트리)에 함께 있고, 한 곳에만 더하거나 빼면 기존 드리프트 시험이 실패한다. 개인 에이전트 실행기의 스키마에서도 꾸미기 열 중 하나를 빼거나 기존 셋 중 하나를 넣으면 실패한다.
2. 값 열거: 서버와 코어에서 테마 · 강조색 · 글자 크기 · 밀도 · 배경 · 스레드 배치 · 단추 모양 · 색 방향의 열거와 모서리 정수 범위(0~24)가 같다. 한쪽에만 값을 더하면 실패한다.
3. 명령별 열거 밖 값 · 모르는 키 · 주소 · `user:` · 사진 바이트 · 빈 인자 묶음은 거절한다. 색은 허용한 세 자리에만 받고 색 하나나 방향이 빠진 두 색 묶음은 `InvalidArguments`, 메시지 0건이다. `appearance.guide`는 인자가 있으면 같은 거절이다.
4. 성공 시 props의 키는 정확히 다섯이고, `label`은 명령마다의 표 값이며 에이전트의 `body`와 무관하다. `for_member_id`는 트리거 메시지의 쓴 이다. 쓴 이가 에이전트면 `no_human_requester`, 메시지 0건이다.
5. 일반 제안의 쓰기는 메시지 한 건이다. 내 컴퓨터 에이전트의 카드는 공용 제안 메시지 0건이다. 양쪽 모두 승인 행 0, 감사 행 0, run 상태 불변, 사람의 설정을 쓰는 문장 0(구조 시험).
6. `oort_action_initiate`에 `appearance.*`를 대면 알 수 없는 id다.
7. oort 도우미: 도우미 목록과 프롬프트 문장이 함께 있고, 한쪽만 있으면 실패한다. 설정을 읽지 못한 턴에는 도우미에게 광고되는 명령이 0이고, 관리자가 묶음을 모두 끈 턴에는 꾸미기 열만 남는다(두 경우를 가르는 분기를 지우면 실패).
8. `an_id_outside_the_allow_list_is_refused`의 예는 `appearance.accent` 대신 아직 열지 않은 id(`appearance.glass`)로 바꾼다.
8-1. 다음은 한 조건씩 바꿔 따로 잰다.
   - 자기 폰에서 부른 새 작업, 자기 개인 에이전트와 자기 member host, 두 서명이 맞은 결과에서 `appearance.scheme {scheme: dark}`는 카드 한 장이다. 결과 본문에 다른 수신자 · 기기가 적혀도 그 한 장의 대상은 원래 호출자와 폰이다.
   - 호출자와 에이전트 주인 불일치, 세션 소유자 불일치, 다른 사람의 member host, 같은 사람의 다른 host, 공용 host는 각각 카드 0건이다. 사람이 부르지 않은 일, 위임 뒤 사람이 승인한 일, 재개, 이어 지시도 각각 0건이다.
   - 호출 서명 누락 · 불일치 · 만료 또는 다른 호출에 쓴 nonce, 결과 서명 누락 · 불일치 · 본문 해시 불일치 · 다른 호출 · 세션에 속한 결과는 각각 0건이다. 호출 접수 시각이 만료 1ms 전이면 결과를 받을 수 있고 만료 시각과 같으면 0장이다. 다른 조건이 맞을 때 host 시각 차이 ±300,000ms는 각각 한 장, ±300,001ms는 각각 0장이다. 같은 호출 재시도, 같은 결과 요청 id 재사용, 같은 호출의 둘째 결과는 추가 카드 0장이다.
   - 서명 요구를 끈 경우와 이 문만 닫은 경우는 각각 0장이다. 이 문만 닫아도 워커와 바깥 에이전트의 유효한 제안은 각각 한 장이다. 서명이 모두 맞아도 `ai.connect` · `settings.open` · `work.request.open`은 각 명령의 유효한 인자에서 0장이다. 세 문에 같은 모서리 25를 넣으면 모두 거절이고, 각각 유효한 내 말풍선 색 `#AABBCC`를 넣으면 모두 `#aabbcc`다.

**제안 카드 화면(UXUI 칸)**

9. 카드가 서고 화면에 보이는 동안 모양 저장소의 변화 0. 「적용」을 누르면 그 기기의 그 칸만(그리고 카드가 미리 말한 따라 바뀌는 칸만) 바뀐다.
10. 일반 제안은 대상 외 사람에게 조작 0개다. 같은 방을 연 주인의 폰 · 실행 맥 · 둘째 기기, 다른 멤버와 관리자를 둔다. 폰에서 부르면 폰의 전용 응답에 카드 한 장, 나머지 각각의 조회 · 실시간 수신에 카드와 값 0건이다(화면에서 숨기기 전 수신을 센다). 둘째 기기 · 다른 멤버 · 관리자가 그 호출의 대기를 직접 열어도(증명 없음 · 자기 기기 키의 증명 · 폰이 쓴 증명의 재사용) 각각 0장이고 폰의 한 장은 그대로다. 맥에서 새로 부르면 맥만 한 장이다. 폰의 대기 연결을 먼저 닫으면 모든 기기에 0장이고 재접속해도 0장이다. 적용 뒤 S를 켠 경우도 ADR-0174 S 11을 따른다.
11. 설정의 줄과 카드에 같은 입력(테마 · 모드 · 값)을 주면 판정과 까닭 문장이 같다(교차 시험). 설정에서 고를 수 없는 값은 카드의 단추가 비활성이다. 이 기기의 사진을 배경으로 쓰는 동안 `appearance.wallpaper` 카드의 「적용」은 비활성이고, 카드가 서 있는 동안 사진 저장소의 변화가 0이다.
12. 「되돌리기」 뒤의 저장소가 누르기 전과 같다. 따라 바뀌는 세 경우(한 모드 테마 → 색 모드, 「시스템」 → 테마, 배경화면 → 유리)마다 시험 하나다.
13. 이 빌드가 모르는 `appearance.*` 명령과 목록에 없는 값은 카드 0이고 본문 글만 선다. 폰이 지원하지 않는 표시 값은 안내 한 줄이다.
14. 안내 카드의 줄 = 꾸미기 지도에서 「에이전트」 칸이 열린 항목이다. props에 줄을 넣어 보내도 그려지지 않는다.
15. 카드가 설 때 · 적용할 때 · 결과 줄이 바뀔 때 아래 글의 자리 이동 0px. 토스트 0.
16. 꾸미기 지도의 「에이전트」 칸이 열린 항목의 집합 = 값을 바꾸는 아홉 명령이 닿는 항목의 집합(코어 시험).
16-1. 웹 · 데스크탑 · 폰에서 단추 모서리와 내 말풍선 바탕을 함께 입어 본다(C18). 채널을 옮겨도 빛이 남고 동작 줄이기에서는 멈춘다. 카드와 빛줄기에서 각각 적용 · 되돌리기를 확인한다. 적용 없이 10분 만료 · 창이나 앱을 먼저 닫기 · 다시 열기에서 원래 모양이고, 영구 저장 · 서버 저장 · S 쓰기는 모두 0건이다.
   - 9분 59초에는 임시 모양이고 정확히 10분에 저장 전 모양이다. 되돌리기와 먼저 닫기도 같은 모양을 복원한다.
   - 기존 사진이 있는 기기에서 배경을 입어 본 경우, 입은 뒤 모드가 바뀌어 글자 대비가 4.5:1에서 4.49:1이 된 경우, 위험 채움이 바뀌어 주 단추와의 거리가 0.070에서 0.069가 된 경우를 따로 둔다. 각각 카드와 알약의 「적용」이 모두 잠기고 양쪽에서 저장 변화 0이다. 각 경우에 나머지 판정은 통과하는 값으로 고정한다. 다른 항목 하나를 함께 입었어도 사진 · 모양 · 되돌리기 기록 · S 쓰기는 모두 0이다.
16-2. 설정의 에이전트 변경 줄에는 항목 수와 「처음으로」가 보인다. C23의 데스크탑 배경 「색상」 카드에서는 단색 여덟 개 중 고른 색을 바꾸면 선택 표시와 작은 대화의 말풍선 뒤 배경이 즉시 같은 색으로 바뀐다.

**테마 파일(UXUI · 코어 칸, 보안 검수 대상)**

17. 내보내기 → 가져오기 왕복이 같은 파생 결과를 낸다(속성 시험).
18. 무작위 입력 10,000개에 예외 0. 나쁜 입력 표본(깊은 중첩 · 태그를 닫는 글자 · 주소 꼴 · 원형을 더럽히는 열쇠 · 아주 긴 이름 · 보이지 않는 글자)이 모두 무해하게 거절되거나 버려진다.
19. 8,192바이트를 넘는 입력은 풀기 전에 거절된다. 채널에서는 `sizeBytes`가 넘으면 받는 요청 자체가 0이다.
20. 닫힌 열쇠 밖의 열쇠(사진 갈래 · `customCss` · 말풍선의 `layout` · 아직 열지 않은 부품 모양 같은 것)는 결과에 닿지 않는다. 화면으로 나간 CSS 값에 파일의 원문 글자열이 그대로 들어 있지 않다(색은 다시 직렬화한 `#rrggbb`).
21. 옮겨도 닿지 않는 강조색이 든 파일은 통째로 가져오지 않는다(저장소 변화 0).
22. 에이전트가 쓴 글에 같은 이름 · 같은 내용의 첨부가 있어도 카드 0(파일 줄). 쓴 이의 종류를 모르는 글(`authorKind`가 `null` — 디렉터리 미적재 · 지워진 멤버)도 카드 0이다. 사람으로 확인된 쓴 이의 글에서만 카드가 선다. 이 분기를 지우면 실패한다.
23. 카드가 서고 미리보기가 그려지는 동안 저장소 변화 0, 같은 서버의 첨부 프록시 밖으로 나가는 요청 0.
24. 이미 있는 내 테마와 id · 이름이 같아도 기존 테마의 값은 그대로다. 21번째 저장은 거절이고 까닭 문장이 선다. 사진을 배경으로 쓰는 기기에서 배경 칸이 든 파일을 「적용」해도 사진 저장소의 변화가 0이다.
25. 카드에 파일의 `author`가 그려지지 않는다.
26. 폰: 미리보기는 서고 「적용」 단추는 0이다.
27. 화면 검수 Blocker 0 · High 0, 보안 검수 Blocker 0 · High 0, 밝게 · 어둡게 캡처.

**단추 색 · 단추 모양(디자인 시스템 칸 + 화면 칸 + 엔진 칸)**
28. 색 자리는 `primary`만 받는다. 배경 · 내 말풍선 · 주 단추 각각에서 오른쪽과 아래 방향의 0/8~8/8 색을 C10-2의 보간과 대조한다. 글자 대비 판정에 `#0de49c → #db07fa`와 글자 `#121212`를 넣으면 두 끝은 4.5:1 이상이고 6/8은 약 3.97:1이라 거절이다. CSS · 허용 밖 방향 · 불완전한 색 묶음은 거절하고 통과한 색은 소문자로 맞춘다.
29. 제공 테마의 밝게 · 어둡게에서 무작위 색 1,000개를 대조한다. 주 단추의 아홉 점 모두 글자 4.5:1, 면과 3:1, 실제 위험 채움과 OKLab 거리 0.07 이상, 주 > 위험 · 보조의 대비 순서를 지킨다. 한 점이라도 미달이면 적용 잠금, 저장 변화 0이다. 다음 고정 입력도 각각 시험한다.
   - 위험 채움 `#be2c4f`, 주 단추 `#f8382e → #58198e`에서 두 끝의 거리는 0.07 이상이고 3/8은 약 0.006이다. 거리 판정 자체가 거절이어야 한다.
   - 밝은 내 테마의 실제 위험 채움을 `#db5148`, 기본 위험 채움을 `#be2c4f`로 고정한다. 주 단추가 실제 위험 색이면 거리 0으로 잠기고 기본 위험 색이면 거리 약 0.096으로 거리 검사를 통과한다. 흰 면, 밝은 회색 보조 채움(`#eeeeee`), 흰 주 단추 글자에서 둘째 주 단추는 적용된다. 거리 하한 자체는 0.069에서 거절, 0.070에서 통과다.
   - 둘째 주 단추를 먼저 적용한 뒤 실제 위험 채움이 `#be2c4f`인 테마로 옮긴다. 원래 테마에서 `danger` 역할만 그 색으로 고치는 경우도 따로 잰다. 둘 다 즉시 주 단추가 잉크 채움으로 돌아가고 까닭 한 줄이 선다.
30. `button` 값이 없는 모양에서 단추의 계산된 채움 · 글자 · 반경이 이 변경 전과 같다(전 · 후 캡처가 같다).
31. 강조색(프리셋 · 직접 입력)을 바꿔도 단추의 채움 색은 바뀌지 않는다.
32. 모양 셋과 모서리 정수 0 · 24 각각 × 종류 넷 × 크기 넷에서 단추의 높이 · 폭 · 글자 자리가 모양과 무관하게 같다(잰 값). 창 폭 600 미만에서 기본 · 크게의 누르는 자리는 44이고, 초점 고리의 반경은 단추의 반경을 따른다.
33. 사람이 −1 · 0 · 24 · 25를 부탁하면 카드의 `radius`는 차례로 0 · 0 · 24 · 24다. 맞춘 두 카드에만 각각 `clamp=min` · `clamp=max`와 C10-2의 해당 사전 문장이 선다. 같은 인자에서 본문만 다른 두 답은 카드 문장이 글자까지 같다. 서버에 직접 온 −1 · 25 · 0.5 · CSS, 1~23과 `clamp`, 끝값과 거꾸로 짝지은 낱말, 목록 밖 낱말이나 자유 글 인자는 각각 거절이고 카드 0건이다. 파일에서도 허용 밖 반경은 적용되지 않는다.
34. 로그인 전 화면과 온보딩 틀의 단추는 `button` 값과 무관하게 지금 모양이다.
35. 같은 PR에서 디자인 시스템 README §2.4 · §3.1 · §3.3, 부품 장부의 「단추」 절, 값 문서 §11.3 · §11.4가 바뀌고, 두 대비 시험이 내 테마의 단추 색을 입력으로 받아 잰다.

**초기화(화면 칸 + 엔진 칸)**
36. 개별 초기화 뒤 그 항목만 기본이고 다른 항목의 저장 값 변화 0. 묶음은 그 묶음의 항목만. 사진을 건너뛴 경우를 제외하면 전체 초기화 뒤의 화면은 모양을 한 번도 고르지 않은 기기와 같다. 세 단계 모두 저장한 내 테마 목록의 변화 0.
37. C22의 방금 것과 에이전트가 바꾼 것 모두는 각 범위의 이전 값만 복원한다. 전체 초기화는 기본값을 미리 보이고 적용한다. 사진을 잃을 때는 설정의 별도 확인 전까지 사진 저장소의 변화가 0이다.
38. 에이전트의 초기화 카드: 사진을 배경으로 쓰는 기기에서 사진 저장소 변화 0이고 배경을 건너뛰었다는 문장이 선다. 돌아갈 것이 없으면 「적용」 단추가 없다.
39. `appearance.reset`의 대상은 지도의 항목 · 묶음과 C10-17의 닫힌 범위다. 서버와 코어 목록이 어긋나면 실패한다.
40. 워크스페이스 기본이 정해진 워크스페이스에서 개별 초기화한 항목의 값은 워크스페이스 기본값이다. 보호할 사진 없이 전체를 초기화하면 모양 레코드가 사라진다. 사진을 보호하려고 배경을 건너뛴 경우에는 그 사진 선택을 담은 레코드가 남아 W3의 미선택 기기가 되지 않는다.

**말풍선(말풍선 꾸미기 칸 #4307과 함께)**
41. 어떤 조합에서도 말풍선 글자 4.5:1, 링크 · 멘션 3:1이다. 못 지키는 값은 적용도 저장도 되지 않는다(무작위 색 1,000개). 고정 입력은 28의 두 색과 글자다. 두 끝만 통과한 경우에도 6/8의 글자 대비 때문에 입어 보기 · 적용은 잠기고 저장 변화는 0이다.
42. `layout`이 든 테마 파일은 그 칸만 버려지고, `appearance.bubble`에 배치 인자를 보내면 거절이다. 어느 길로도 저장 레코드의 배치 값은 바뀌지 않는다.

### C10-13. 되돌리는 법

- 사람: 카드의 「되돌리기」, 설정의 각 줄, 「기본으로」. 가져온 테마는 「내 테마」에서 지운다.
- 제안 카드: 허용 목록의 열 줄을 공통 네 곳과 개인 에이전트 실행기의 열거에서 지우면 제안이 거절되고 지금의 「설정 열기」 카드로 돌아간다. 서버에 남는 데이터가 없어 이행도 정리도 없다. 이미 대화에 선 제안 메시지는 본문 글로 보인다.
- 내 컴퓨터 에이전트만 되돌릴 때는 C10-8의 전용 상수를 닫는다. 이 문을 기각하면 C10-5의 전용 전달과 조건, 실행기 스키마 대조, 수용 기준 8-1 · 10의 기기 한정, C10-3 10의 해당 예외, ADR-0174 S6 · S 11의 이 카드 예외와 ADR-0188 · ADR-0198의 연결 표시를 함께 걷는다.
- 테마 파일 카드: 화면 상수를 닫으면 파일 줄로 돌아간다. 저장된 내 테마는 지우지 않는다. 설정의 가져오기 · 내보내기는 그 상수와 따로다.
- 짝 절만 기각할 때: 채널 아이콘 절(ADR-0225)이나 워크스페이스 기본 · 맞추기 절(ADR-0174)을 기각하면 이 문서 머리의 v10 증보 줄과 이 절 머리의 「따로 가른 짝 절」 줄에서 그 이름을 지운다. 「내 기기끼리 맞추기」를 기각하면 C10-3 10과 불변식 1의 S 참조도 지운다. 이 절의 나머지는 고칠 곳이 없다.
- 문서: 이 증보를 철회하면 D6 · G2 · G6이 그대로 현행이다. 본문에 단 「v10」 표시 넷(머리의 증보 줄, 부록 D의 증보 문단, G2의 끝 줄, G6의 넷째 줄)과 ADR-0189의 표시(증보 3 D3 · D7, 그리고 단추 색 · 단추 모양을 가리키는 본문 D2 · D3 · 증보 3 D3의 세 줄) · ADR-0201 머리의 한 줄을 함께 지운다. 단추(C10-16)만 기각하면 ADR-0189의 그 세 줄과 C10-2 표의 두 명령, C10-6 표의 `button` 줄, 수용 기준 28~35를 지운다.

### C10-14. 정해진 것(2026-12-03)

1. 명령과 인자 이름은 C10-2 표대로다. 색 모드 id는 꾸미기 지도의 `scheme`을 따른다.
2. 안내(`appearance.guide`)를 별도 id로 둔다(C10-4).
3. oort 도우미도 역할 묶음 없이 낸다(C10-5의 「도우미와 역할 묶음」 — 설정을 읽지 못한 턴은 닫는다). C10-12 7(「읽지 못함 → 0」 분기)이 도우미 목록에 열 id를 넣는 PR과 같은 PR이어야 한다.
4. 테마 파일은 8KB까지다. 사진 갈래는 닫고 `extends`와 `seed` 가운데 하나를 요구한다(C10-6).
5. 에이전트가 쓴 글의 테마 파일은 카드가 되지 않는다(불변식 9). 에이전트가 테마 파일을 만들어 건네는 일은 열지 않는다.
6. 한 메시지에서 카드로 서는 테마 파일은 넷까지다.
7. 꾸미기만 끄는 워크스페이스 스위치는 두지 않는다.
8. 테마 이름에서 보이지 않는 글자 · 글 방향을 바꾸는 글자는 거절한다(채널 이름 규칙 ADR-0225 D4와 같은 쪽).
9. 입어 보는 동안 카드와 빛줄기 양쪽에서 적용하거나 되돌린다. 10분이 지나거나 먼저 닫으면 복귀한다(C10-3 9).
10. 내 컴퓨터의 에이전트도 사람 기기 키로 서명한 호출에 host 키로 서명한 꾸미기 결과를 돌려줄 수 있다(C10-5). 카드는 부른 기기 한 대에만, 그 기기가 기다리는 동안에만 선다. 이어 지시와 브라우저에서는 서지 않는다.
11. 카드로 내 사진을 지울 수 없다. 설정에서 사진과 삭제 결과를 보고 따로 확인한다(C10-3 4).
12. 단추 색을 내 테마에 연다. ADR-0189의 「주 버튼은 잉크」(2026-09-25 결재)를 내 테마에 한해 바꾸는 일이다. 고르지 않은 사람의 화면은 그대로다.
13. 단추 색은 주 단추 한 자리다. 두 색을 써도 위험 채움과의 거리 규칙을 양 끝과 사이 아홉 점에서 지킨다. 단추 색의 수는 시안 확정 뒤 한 번 더 맞춘다.
14. 단추 모양은 알약 · 둥근 네모 · 각진 모양 또는 0~24 정수다. 닿는 부품은 단추뿐이다.
15. 두 색과 방향은 배경 · 내 말풍선 바탕 · 주 단추 채움이다(C10-2).
16. 웹 · 데스크탑 · 폰에서 색 · 모서리의 값 판정과 입어 보기 종료(C17~C20) 조건을 같이 쓴다.
17. 전체 초기화의 범위는 설정 › 모양의 모든 줄 + 지금 워크스페이스의 내 사이드바 아이콘이다. 저장한 내 테마는 지우지 않는다.
18. 기존 사진을 지우는 선택은 C10-3 4의 사진 교체 확인(C22)에서만 받는다.
19. 내 테마에서도 단추의 위계 순서(주가 위험 · 보조보다 면과의 대비가 크다)를 지킨다. 대가는 옅은 색의 주 단추를 제안해 하한을 못 넘으면 적용이 잠기는 것이다.

### C10-15. 구현 칸과 한계

- 구현 칸(이슈는 따로 만든다): ① 엔진 — 허용 목록 열 줄 · 값 검증 · 제목 표 · 도구 설명 · 지시문(+ 도우미) ② UXUI — 제안 카드와 안내 카드(웹 · 데스크탑 · 폰) ③ UXUI · 코어 — 테마 파일 파서 · 내보내기 · 가져오기 · 채널 카드. ①이 ②의 계약이고, ③은 내 테마 칸(#4192의 앞 절반)의 저장 모양 위에 선다. 이 증보로 #2511(명령 참조 카드)이 닫히고 #3356의 테마 몫이 닫힌다. 단추 색 · 단추 모양(C10-16)은 디자인 시스템 칸 하나가 엔진의 역할과 단추 부품 · 값 문서 · 대비 시험을 함께 고치고, 그 위에 색 · 모서리의 명령과 묶음 카드(C17 · C18)가 선다. 초기화(C10-17)는 기기의 변경 기록을 쓴다. 내 컴퓨터 에이전트는 엔진에서 서명된 결과와 대상 결합을 검증하고 호출한 폰 · 데스크탑 앱에서 기기 전용 카드를 받는다(C10-5 · C10-12). 브라우저 탭은 서명하지 않으므로 이 문이 없다(ADR-0146 D-4).
- [확인 필요] 폰의 카탈로그 · 배경 id 집합이 웹과 같은지(코어의 같은 파일을 읽는 것까지만 확인했다). 다르면 폰은 모르는 값에 카드를 세우지 않고 본문 글만 보인다(C10-3 7).
- [확인 필요] 같은 서버에 올린 Hermes(ADR-0203)가 두 문 가운데 어느 쪽으로 제안 도구를 받는지는 코드에서 따라가지 않았다. 어느 문이든 허용 목록과 검증 함수는 하나라서(G1) 이 절의 규칙은 같다.
- [확인 필요] `navIcons`의 닫힌 메뉴 줄 id와 아이콘 이름 집합은 내 사이드바 아이콘 칸이 정한다. 그 칸이 서기 전의 테마 파일 구현은 이 열쇠를 버린다.
- `runtime-unverified`: 이 절의 어떤 것도 돌려 보지 않았다. 맥 앱 웹뷰에서 8KB JSON을 받아 미리보기를 그리는 비용, 테마를 바꿀 때의 화면 깜빡임, 폰 카드의 치수는 구현 칸이 잰다.
- 에이전트마다 다른 점(바깥 에이전트의 지시문은 운영자가 쓴다)은 이 증보가 강제하지 못한다. 강제되는 것은 도구 스키마와 서버 검증이다.

### C10-16. 단추의 색과 모양 — 색은 내 테마의 값, 모양은 이 기기의 값

C17은 단추의 주 채움 한 자리와 모서리를 연다. 제안 카드에서 견본을 보고 입어 보거나 적용한다.

1. **받는 값.** 내 테마(편집기와 테마 파일)의 열쇠 `button`이다. 다만 `shape`(단추 모양)는 테마와 따로 **이 기기에** 저장한다: 테마 · 강조색 · 색 모드를 바꿔도 남고, 워크스페이스 기본 모양(ADR-0174 증보의 W)에 넣지 않는다(시안 8 C15 확정, 2026-12-07). 테마 파일의 `button.shape` 칸을 읽고 쓰는 일은 테마 파일 칸의 몫이다.

   | 값 | 받는 것 | 고르지 않았을 때(지금 그대로) |
   |---|---|---|
   | `primary` — 주 단추 | 모드별 `#RRGGBB` 또는 두 색과 방향(C10-2) | 글자 색(잉크) |
   | `shape` — 단추 모양 | `pill`(알약) · `rounded`(둥근 네모) · `square`(각진) | `pill` |
   | `radius` — 모서리 | 0~24 정수. `shape`와 둘 중 하나만 쓴다 | `shape`의 반경 |

   보내기는 주 단추를 따른다. 보조 · 위험 · 조용한 단추에는 독립 색 입력이 없다. 단추의 글자 색은 엔진이 고른다.
2. **색의 판정.** 엔진은 현재 모드에서 실제로 그릴 색을 대조한다. 제안 카드에서는 C10-2의 아홉 점 중 하나라도 하한에 못 미치면 까닭을 보이고 입어 보기 · 적용을 잠근다. 테마 파일의 명도 조정과 거절은 C10-6 3을 따른다.
   - 주 · 위험 · 보내기의 채움은 그 단추가 서는 면(표면, 바닥의 모든 정지점)과 3:1 이상이다(ADR-0189 본문 D2가 `primary`에 건 조건 그대로).
   - 모든 단추의 글자는 채움 위에서 4.5:1 이상이다.
   - 면과의 대비 순서는 지금 규칙 그대로다(디자인 시스템 README §3.1): 주가 위험보다 크고, 주가 보조보다 크다 [결정 — C10-14 19].
   - 위험 채움은 테마의 위험 역할에서 온다. 위험 색상 범위는 증보 3 D2의 역할 판정을 따르고 주 단추의 색 입력으로 바꿀 수 없다.
   - 주 단추 채움은 **같은 모드에서 실제로 쓰는 위험 채움**과 OKLab 거리 0.07 이상이어야 한다. 두 색이면 C10-2의 아홉 점에서 잰다. 테마나 모드가 바뀌거나 내 테마의 `danger` 역할을 고쳐 실제 위험 채움이 달라지면 저장된 주 단추 채움을 다시 판정한다. 미달이면 주 단추와 이를 따르는 보내기를 기본 잉크 채움으로 그리고 까닭 한 줄을 보인다.
   - 0.07은 눈에 띄는 차이로는 작은 편이다. 색상 축의 거리를 함께 둘지는 디자인 시스템 칸이 정한다.
3. **모양.**
   - 모양 세 낱말은 플랫폼의 반경 사다리에 대응한다(웹은 알약이 지금 값, 둥근 네모 10(작은 단추 8), 각진 모양 4 — 시안 8 C15 확정). 수치를 제안할 때는 0~24 정수를 쓴다.
   - 닿는 부품은 단추 부품이다(종류 넷 · 크기 넷. 보내기와 원형 아이콘 단추 포함). 칩 · 배지 · 입력 그릇 · 카드 · 모달 · 메뉴 · 얼굴 사진은 닿지 않는다.
   - 바뀌지 않는 것: 높이, 가로 여백, 글자, 누르는 자리의 최소 크기, 눌림 · 잠김 · 진행 중의 모양. 초점 고리는 단추의 모양을 따라 그려진다. 모양을 바꿔도 줄의 높이와 글자 자리는 움직이지 않는다.
4. **닿지 않는 화면.** 로그인 전 화면, 온보딩 틀, 브랜드 락업은 영향 밖이다([ADR-0174](0174-appearance-customization.md) D4).
5. **폰.** 폰의 제안 카드도 닫힌 색 · 모서리 값과 같은 판정을 쓴다. 테마 파일 전체의 폰 적용은 C10-6 4를 따른다.
6. **에이전트의 두 명령.**
   - `appearance.buttonColor`는 현재 모드의 주 단추를 지금 색 → 제안 색 견본으로 보인다. 대비 또는 위험 색 판정을 못 넘으면 「적용」을 잠근다. 적용 대상은 지금 모양의 덮어쓰기이고 저장해 둔 내 테마 원본은 보존한다.
   - `appearance.buttonShape`: 카드는 지금 모양 → 제안 모양의 견본을 보인다.
7. **ADR-0189에서 바뀌는 문장과 까닭.**

   | 지금 문장 | 자리 | 이 절이 바꾸는 것 |
   |---|---|---|
   | 「주 행동은 잉크로 채운 알약이다」 · 「`primary`는 모든 기본 테마에서 잉크다」 | 본문 Decision · D2 | 기본 제공 테마에서는 그대로다. 색은 내 테마에서만 고르고, 모양은 이 기기의 값이라 어느 테마에서나 고른다(고르지 않으면 알약) |
   | 「커스텀 값은 `signal` 네 개만 바꾼다. `primary`는 바꾸지 않는다」 · 기각 「커스텀 색이 `primary`까지 바꾼다」 | 본문 D3 · Options | 강조색 입력은 그대로 신호 네 값만 바꾼다. 단추 색은 따로 고르는 칸이다 |
   | 「`primary`는 어느 경우에도 독립 입력이 아니다」 | 증보 3 D3 | 주 단추 채움 한 자리를 연다 |
   | 「반경 · 그림자 레시피 · 타입 스케일 · 내비 기하는 테마가 바꾸지 않는다」 | 본문 D2 | 단추 모서리에만 세 낱말과 0~24 정수를 연다 |

   - 그때의 기각 사유는 「3:1을 못 넘는 버튼이 생길 수 있다」였다. 지금은 증보 3 D2의 파생 엔진이 사람이 넣은 모든 색에 대비를 전수로 재고, 못 넘는 색은 저장되지 않는다(2).
   - 기본은 바뀌지 않는다. 고르지 않은 사람의 단추는 한 점도 달라지지 않는다.
   - 색의 자리 · 방향 · 모서리의 입력 범위는 C10-2에서 닫는다.
8. **같이 고칠 문서와 시험(구현 칸).** 디자인 시스템 README §2.4 · §3.1 · §3.3, 부품 장부의 「단추」 두 절, 값 문서 §11.3 · §11.4, 대비 시험 둘(C10-0 16), 단추 규격 시험, 꾸미기 지도.
9. **이 결정을 ADR-0189 끝이 아니라 여기에 적은 까닭.** ADR-0189의 증보 7이 track/uxui에만 있어서, 이 가지에서 그 문서 끝에 절을 더하면 두 트랙이 만날 때 파일 끝에서 부딪힌다(미리 합쳐 보아 확인했다). 그래서 그 문서에는 바뀌는 문장마다 표시만 달았다. 두 트랙이 만난 뒤 이 항을 ADR-0189의 증보로 옮길지는 planner가 정한다.

### C10-17. 초기화 — 개별 · 묶음 · 전체

설정의 「{에이전트}가 바꾼 것 N · 처음으로」와 대화의 되돌리기 요청은 같은 카드(C22)를 연다. 최근 기록 목록이나 수치 조절 화면은 만들지 않는다.

- **「기본」의 뜻.** 그 항목을 한 번도 고르지 않았을 때의 값이다. 워크스페이스 기본(ADR-0174 증보의 W)으로 그 항목을 정해 두었으면 그 값이고, 아니면 앱의 기본이다.

| 카드에서 고르는 범위 | 돌아가는 값 |
|---|---|
| 방금 바꾼 것 하나 | 마지막으로 바꾼 한 항목의 직전 값 |
| 에이전트가 바꾼 것 모두 | 이 기기에 남은 에이전트 변경을 되짚어 각 항목을 바꾸기 전 값으로 돌린다. 사람이 나중에 직접 고른 값은 보존한다 |
| 전체 초기화 | 이 기기의 모든 모양과 현재 워크스페이스의 내 사이드바 아이콘을 기본으로 돌린다 |

- **어느 단계도 건드리지 않는 것.** 저장한 「내 테마」 목록(쓰고 있던 내 테마는 선택만 풀린다), 채널 아이콘과 워크스페이스 기본 같은 서버의 값, 단축키(설정 › 단축키의 것), 다른 사람의 화면.
- **기록.** 적용한 항목 · 직전 값 · 바꾼 멤버 id를 이 기기에만 남기고 로그아웃 때 지운다. 에이전트 이름은 표시할 때 멤버 목록에서 찾는다. 여럿을 돌릴 때는 바뀔 항목을 먼저 보인다. 개별 항목이나 특정 묶음을 기본값으로 돌리는 기존 초기화도 지원한다. 적용 뒤에는 결과 한 줄과 「되돌리기」가 남는다.
- **사진.** 세 범위 모두 카드에서 기존 사진을 지우지 않는다. 사진이 없어질 변경은 설정에서 지금 사진과 복구할 수 없다는 설명을 보이고 「사진 유지」 · 「사진 지우고 바꾸기」 중 하나를 받는다.
- **명령.** `appearance.reset`의 `target`은 지도의 항목 · 묶음 id, `all`, `last`(직전 항목) · `agentChanges`(에이전트 변경 전체)이다. 실제 기록과 돌아갈 값은 기기에서만 읽는다. 사진이 걸린 배경은 건너뛰고 알린다.
- **기기끼리 맞추기.** 일반 초기화는 S를 켠 기기끼리만 맞춘다. 전체 초기화는 다른 기기에 닿는다는 설명을 먼저 보인다. 내 컴퓨터 에이전트의 카드는 초기화도 호출한 기기에서만 한다(C10-3 10).
- **목록은 한 곳에서.** 항목과 묶음은 꾸미기 지도에서 나온다. 설정의 초기화 단추, 확인 창의 줄, 명령의 `target` 열거가 그 표를 읽는다.

### C10-18. 말풍선과 이번 승격에 함께 들어오는 열쇠

- **말풍선(#4307).** 값은 이미 있는 저장 모양이다(C10-0 17): 내 것 · 남의 것의 색, 모서리.
  - 내 말풍선의 바탕은 테마 · 팔레트 · 직접 고른 단색 또는 두 색과 방향이다. 남의 말풍선 색은 테마 · 팔레트다. 팔레트의 닫힌 목록은 말풍선 칸이 정한다.
  - **에이전트의 색은 바탕만.** 글자 색은 엔진이 고른다. C10-2의 아홉 점에 같은 글자 색을 놓고 한 점이라도 대비가 모자라면 적용을 잠근다.
  - 모서리: 설정과 명령은 세 단(둥글게 · 보통 · 각지게)이다. 세 단이 가리키는 반경은 말풍선 칸이 정하고, 저장과 테마 파일은 0~28의 정수 그대로다.
  - 대비: 어떤 조합이든 말풍선 글자 4.5:1, 링크 · 멘션 3:1이다.
  - **배치(말풍선 · 줄)는 이 증보가 열지 않는다.** 폰 대화의 배치는 따로 정해졌고 고르는 화면은 이번에 만들지 않는다. 테마 파일의 `layout` 칸은 버리고, 명령은 배치 인자를 받지 않으며, 저장 레코드의 배치 값은 이 절의 어느 길로도 바뀌지 않는다.
  - 폰도 같은 카드에서 지원하는 값을 적용한다.
- **VS Code 테마 가져오기 묶음.** 테마 파일에 `seed` · `prominentActive` · `threadLayout`이 실린다(C10-6). 글꼴 이름은 이미 실린다. 에이전트 명령은 더하지 않는다.
- **뒤의 증보.** 프로필 사진의 크기, 모달의 모양 같은 다른 부품의 모양은 owner가 뒤로 둔 단이다. 열 때는 이 절과 같은 방식이다: 디자인 시스템이 이름 붙인 닫힌 낱말만 값이 되고, 대비 · 누르는 자리 · 초점 고리는 값이 아니다.

### C10-19. 아침 판에서 달라진 줄 (2026-11-30 저녁)

아래는 2026-11-30 두 판의 변경 이력이다. 현재 결정의 단추 값은 C10-16, 체험과 적용은 C10-3, 제안 출처는 C10-5를 따른다.

| 아침 판 | 둘째 판 | 까닭 |
|---|---|---|
| 값을 바꾸는 명령 다섯 + 안내 하나(허용 목록 3 → 9) | 아홉 + 안내 하나(3 → 13) | 단추 색 · 단추 모양 · 말풍선 · 초기화 |
| 에이전트는 색 값을 내지 못한다(불변식 3, 기각 표) | 색 두 자리(단추 색 · 내 말풍선 색)에 `#RRGGBB` | owner가 단추 색을 에이전트와 함께 바꾸는 것을 범위로 정했다. 모양은 여전히 닫혀 있고(한 모양, 닫힌 자리) 기기의 엔진이 맞추거나 거절한다 |
| 테마 파일: `seed`를 닫고 `extends` 필수 | 둘 가운데 하나 필수 | VS Code 테마 가져오기가 이번 승격에 들어왔다 |
| 테마 파일: `bubble`은 예약만 | 색과 모서리를 받는다(배치는 받지 않는다) | 말풍선 꾸미기가 이번 승격에 들어왔다 |
| 단추는 ADR-0189 그대로(주 단추는 잉크, 모두 알약) | 내 테마의 값: 색 넷과 모양 낱말 셋 | owner 2026-11-30 |
| 되돌리기는 카드의 「되돌리기」와 줄의 「기본으로」 | 초기화 세 단계 | owner 2026-11-30 |
| 따로 가른 짝 절 둘 | 셋(움직이는 배경화면이 더해졌다) | owner 2026-11-30 |

바뀌지 않은 것: 「미리보기 → 적용」이 유일한 길, 서버가 사람의 모양을 쓰지 않음, 대상은 부른 사람 하나, 테마 파일은 값 표이고 사진을 싣지 못함, 사람이 올린 파일만 카드, 사진을 지우지 않음.

## 증보 2026-12-03 — 개인·팀 에이전트의 이름과 프로필을 결정하는 사람 (v11, #6180)

- Status: **Accepted** (2026-12-03 owner 승인). V1의 `agent.rename`, V3-1·V3-2와 v7의 「대상 주인 또는 관리자」를 개인 에이전트에 한해 아래처럼 좁힌다. 사람 자신의 이름·사진은 v7을 따른다.
- owner(2026-12-02): 개인의 이름·소개·사진은 주인만 바꾸고, 팀 에이전트를 관리자가 바꾸면 주인에게 바뀐 점을 알리고 감사 기록을 남긴다.

ADR-0198 증보 3 D8에 따라 v10 C10-0 12의 소유자 서명 실행에 팀원 호출 예외가 생긴다. 꾸미기 카드는 v10 C10-5대로 개인 에이전트 주인이 직접 서명해 부른 실행에만 낸다. 팀원이 부른 내 컴퓨터 실행에는 카드 0건이다(ADR-0229 R64).

### Q1. 제안자와 결정자를 따로 본다 (아11)

| 대상 필드 | 직접 수정·승인 때 확인할 사람 | 거절할 때 |
|---|---|---|
| 개인 이름 | 이름 직접 수정, `agent.rename` 승인, `agent.profile.update`의 `displayName` 단독·혼합 승인 모두 지금의 활성 주인 | 주인이 아닌 공간 관리자·채널 관리자·멤버, 에이전트 자신의 결정 |
| 개인 소개·사진 | `agent.profile.update` 승인·실행 때 대상 주인. 소개·상태 문구·프리셋·이미지 사진 모두 같은 소유 판정 | 주인이 아닌 관리자의 승인·위임, 소유 근거가 없는 요청 |
| 팀 이름·소개·사진 | 함께 관리하는 활성 주인 또는 공간 관리자. 양도한 옛 주인은 일반 멤버 자격으로 판정한다. 이름·역할 라벨·이미지 사진은 사람이 결정 | 다른 멤버의 직접 수정·대리 승인, 에이전트의 자기 승인 |

역할 라벨도 같은 주인 검사를 받는다. 여러 필드를 함께 바꾸면 필드별 요건을 모두 확인한다. 이름·역할 라벨·이미지 사진이 하나라도 들어 있으면 사람이 결정한다. 한 필드라도 허용되지 않으면 전체 변경은 0건이다. 제안 가능한 대상은 기존 규칙대로다. 카드 열람·승인·실행, 직접 수정에서 같은 대상을 검사한다. ADR-0222 E3의 소개·상태·프리셋 위임도 결정할 사람의 권한 안에서만 작동한다. 개인 에이전트의 주인 아닌 관리자가 부른 실행으로 이 판정을 넘을 수 없다. 정지·내보내기 권한을 개인 프로필 편집권으로 쓰지 않는다.

### Q2. 팀 프로필 변경은 주인에게 한 줄로 남긴다 (아21)

아21이 착륙하기 전까지 공간 관리자는 지금처럼 팀 프로필을 편집하고 감사만 남긴다. 아21부터는 직접 수정과 카드 승인 모두 아래 규칙을 쓴다.

| 실제 변경을 저장할 때 | 같은 거래에 남길 기록 |
|---|---|
| 함께 관리하는 다른 활성 주인이 있다 | 주인에게 바뀐 항목과 전후 차이를 한 줄로 알리고 감사 한 건을 남긴다. |
| 양도했거나 주인이 비었거나 퇴장했다 | 받을 주인이 없다는 사실을 감사에 적고 저장한다. |
| 관리자가 주인이다 | 자기 알림 없이 감사 한 건을 남긴다. |

공개된 이름은 전후 값을 쓰고, 지시·연결처럼 가려야 할 항목은 허용된 상태 변화만 쓴다. 비밀 원문·지시 전문은 알림과 감사에서 뺀다. 변경 번호 하나에 대상·행위자·바뀐 항목·결과를 기록한다. 필요한 기록을 함께 남길 수 없으면 변경도 저장하지 않는다. 거절·취소·같은 값에는 변경 알림이 없고 재시도해도 기록이 늘지 않는다.

<a id="setting-transfer-a"></a>

## 증보 2026-12-03 A — 지금 모양 옮기기와 공유 (#6228)

- Status: **Accepted(2026-12-03)**. 사진 없는 파일로 옮기기 · 건네기 · 입어 보기까지 한 번에 쓸 수 있다. 사진을 넣는 길은 [증보 B](#setting-photo-b)에서 정한다.
- owner(2026-12-03): 지금 모양 전체를 한 파일로 옮기고, 설정의 공유 단추와 파일 올리기를 모두 둔다. 받는 사람은 먼저 입어 보고, 받은 것을 고치면 내 것이 된다. 맞추기는 꺼 둔 채 처음 바꿀 때 한 번 묻는다. 시안 20의 값 열넷을 채택했다.
- [ADR-0174 증보 A](0174-appearance-customization.md#appearance-first-read-a)가 맞추기의 두 물음과 새 기기 읽기를 맡는다. 아래의 「전」은 C10의 Accepted 계약이다.
- [V] 엔진의 허용 목록에는 현재 세 명령이 있다(`momo-agent/src/card_suggest.rs`의 `SUGGESTABLE_COMMANDS`). UXUI의 웹 `MyThemesCard`는 열려 있고, 폰 `ThemeControl`은 색 모드 · 테마 · 강조색 · 배경을 그린다. 13은 v10이 승인한 수, 15는 이 증보까지 구현한 뒤의 수다.

### C10-20. 무엇이 넓어지나 (전 → 후)

| 자리 | 전 | 후 |
|---|---|---|
| C10-6 6 파일 | 저장한 내 테마 하나 | 그 길에 더해 **지금 쓰는 모양 하나**. 두 길 모두 같은 파일을 쓴다 |
| C10-6 4 카드 | 사람이 올린 파일에 「적용 · 내 테마에 저장」 | 설정에서도 같은 파일을 보낸다. 받는 쪽은 「입어 보기 · 적용 · ⋯」, 목록의 이름은 「내 테마」 |
| C10-6 4 출처 | 메시지를 쓴 사람을 카드에서만 확인 | 받은 날과 보낸 사람을 이 기기의 내 테마에도 표시한다 |
| C10-1 폰 · C10-6 4 · C10-12 26 | 파일은 늘 미리보기와 안내 한 줄 | 고친 색이 있을 때만 그렇게 둔다. 없으면 폰이 아는 칸만 입어 보고 적용한다 |
| C10-2 · C10-7 불변식 3 · C10-8 | 허용 명령 13개, 카드를 조작할 사람은 인자로 받지 않음 | 15개. 늘어나는 둘은 창과 카드를 여는 명령이다. 공유할 곳과 원글만 가리킬 수 있다. **카드를 조작할 사람**은 여전히 그 명령을 부탁한 사람 한 명이다 |
| ADR-0174 S5 · S 수용 기준 5 | 설정에서 켜며, 꺼진 기기의 요청은 0 | 첫 변경 아래에서 한 번 묻는다. 모양과 첫 확인 기록이 모두 없는 기기의 로그인 뒤 첫 화면에서만 본인 문서 읽기 1번, 쓰기 0 |

### C10-21. 한 파일에 담는 값 — 닫힌 목록

설정 › 모양 맨 위 「이 세팅」에서 이름을 붙여 `.oort-theme.json` 한 장을 만든다. 폰은 설정 › 보기 › 테마의 끝에 같은 묶음을 둔다. **마지막으로 적용한 모양**이 기준이다. 현재 기기가 아는 칸은 기본값까지 적고, 내 테마를 쓰면 바탕과 고친 값을 풀어 쓴다. 임시로 입은 값은 싣지 않는다.

| 칸 | 파일로 옮기기 · 대화에 건네기 (같은 파일) | 내 기기끼리 맞추기 |
|---|---|---|
| 파일 머리 | C10-6의 `format` · `version` · `id` · `name`, 바탕 `extends` 또는 `seed`. 옛 파일의 선택 칸 `author` · `license`는 출처로 쓰지 않는다 | S2의 본인 값만 |
| 색과 배경 | `scheme` · `signal` · `overrides`(모드별 아홉 역할, 사이드바 포함), `wallpaper`(없음 · 단색 · 기본 제공 · 두 색과 방향, 대화 뒤에도 깔기). 사진이나 움직이는 배경을 쓰면 배경 칸 전체를 뺀다 | S2. 사진이나 그 참조는 빠진다 |
| 글자와 대화 | `text`의 글자 크기 · 밀도 · 본문과 코드 글꼴 **이름**, `bubble`의 색과 모서리, `button`의 주 단추 색과 모양, `prominentActive` · `threadLayout`은 그 칸이 열린 뒤 | 글꼴 이름은 빠진다 |
| 내 사이드바 | `navIcons`는 메뉴 줄의 닫힌 id만, 그 칸이 열린 뒤 | 빠진다 |
| 담기지 않는 값 | 저장한 내 테마 목록 · `user:` 참조 · 출처와 변경 기록 · 글꼴 파일 · 사진과 움직이는 원본 · 유리 · 말풍선 배치 · 계정 · 프로필 · 알림 · 채널 목록 · 채널과 DM 아이콘 · 단축키 · 링크 미리보기 · 이모티콘 추천 · 언어. 그 밖의 설정도 싣지 않는다 | S2의 목록 밖은 싣지 않는다 |

- 설정에 놓거나 「가져오기」로 고른 파일은 가져오기 창에서 검사한다. 대화 입력창에 놓으면 첨부다. 옛 파일이나 폰의 파일에서 빠진 칸은 받는 기기의 값을 지킨다. 내 파일은 글자 크기까지 입힌다. **남이 건넨 카드**는 입어 볼 때도 적용할 때도 내 글자 크기를 지킨다. 파일 속 이름이나 만든 이로 두 길을 가르지 않는다.
- C10-6의 값 판정 · 대비 · 깊이 · 열쇠 수를 그대로 쓴다. 모르는 열쇠만 버리고 이름과 수를 알린다. 아는 열쇠의 값이 틀리거나 보정할 수 없는 색이면 파일 전체를 거절한다. 고친 색은 보정 전후를 보인다. 이 기기의 사진은 바깥 배경 값으로 지울 수 없다.
- 폰이 내보내는 꾸미기 값은 색 모드 · 테마 · 강조색 · 배경 넷이다. 유효한 파일에 모드별 고친 색이 한 칸이라도 있으면 미리보기와 안내만 둔다. 이 빌드에 없는 바탕 참조는 C10-6대로 가져오기를 거절한다. 고친 색이 없고 바탕을 쓸 수 있으면 네 칸 중 지원하는 값만 입히고, 건너뛴 칸의 수와 이름을 한 줄로 보인다.

### C10-22. 보낸 사람 · 받는 사람 · 입어 보는 기기

1. **공유 창.** 사람이 보낼 수 있는 채널 하나 또는 사람 하나(DM)를 골라 한마디를 직접 적을 수 있다. 「보내기」를 누를 때만 사람 이름으로 한마디와 파일 한 장을 기존 메시지로 보낸다. 보낸 사람에게는 「내가 건넨 세팅」이 선다. 손으로 같은 파일을 올려도 받는 쪽 카드는 같다.
2. **세팅 카드.** C10-6 4가 정한 사람 글 · 확장자 · 크기 · 내용 판정을 모두 지난 첨부만 카드가 된다. 처음 넷까지, 보이는 자리에서 기존 읽기 프록시로 받는다. 견본은 사이드바 띠 · 말풍선 둘 · 주 단추 · 바닥으로 그린 작은 대화 한 장이다. 머리는 원글의 「○○ 님의 세팅」이다. 나갔어도 사람임을 확인할 수 있으면 「나감」, 종류를 모르는 쓴 이나 에이전트의 글은 평범한 파일 줄이다.
3. **단추.** 받는 쪽은 「입어 보기」가 첫 단추고 그 옆에 「적용」, ⋯ 안에 「내 테마에 저장」을 둔다. 처음 보거나 창을 열었다고 입히지 않는다. 입어 보기는 C10-3 9 그대로다. 채널을 옮겨도 빛줄기가 따라오고 누르면 이름 · 남은 시간 · 적용 · 되돌리기가 든 알약이 열린다. 동작 줄이기에서는 고정 테두리다. 10분 · 창 닫기 · 그만두기 중 먼저 온 때 원래 모양으로 돌아간다.
4. **적용과 저장.** 카드와 알약은 같은 판정을 다시 거친다. 적용은 내 테마에 저장하고 고르는 일, ⋯의 저장은 목록에만 넣는 일이다. 적용한 뒤 되돌리면 모양은 돌아가고 저장한 항목은 남는다. 워크스페이스 기본을 따르던 기기도 적용한 뒤부터 내 값을 쓴다(W3). 20개가 찼거나 적용할 수 없으면 일부만 쓰지 않는다.
5. **출처.** 메시지에서 받으면 「○○ 님에게 받음 · 받은 날」, 처음 고치면 내 테마가 되고 「○○ 님의 세팅에서 시작」으로 바뀐다. 파일로 가져오면 「파일에서 가져옴 · 파일 이름」이다. 이름은 글로만 그린다. 이 표시는 그 기기의 해당 계정과 항목에만 둔다. 다시 건넬 때는 새 메시지를 쓴 사람이 카드의 이름이 된다.

### C10-23. 에이전트가 열 수 있는 두 자리

| 명령의 일 (id 철자는 엔진 칸에서 맞춘다) | 받는 인자의 전부 | 사람이 누르면 |
|---|---|---|
| 받는 곳을 채운 공유 창 열기 | 현재 워크스페이스에서 호출자가 보낼 수 있는 채널 또는 사람의 참조 하나 | 호출자에게만 그 곳이 선택된 창이 열린다. 한마디는 비어 있다. 바꿔 고르기 · 한마디 · 보내기 · 취소는 사람 몫이다 |
| 같은 대화의 세팅 파일 다시 띄우기 | 현재 대화의 원본 메시지와 그 글에 묶인 첨부 한 건의 참조 | 호출자가 지금 읽을 수 있는 **사람의 원글**을 C10-22와 같은 카드로 다시 본다. 파일을 복사하거나 에이전트 글에 새 첨부를 붙이지 않는다 |

- 두 명령 모두 kind `client`, 위험 `none`이다. C10-5의 사람 호출과 문마다의 권한을 따른다. 팀 도우미 · 워커 · Agent Port가 사람의 호출에 응답할 때만 연다. 내 컴퓨터 에이전트의 문은 C10-5 그대로 꾸미기 열 id만 받고, 이 두 명령은 유효한 인자여도 카드 0건이다. 원래 대화나 권한을 확인할 수 없는 문에서는 해당 참조를 받지 않는다.
- 서버는 호출의 대화 · 주체에서 허용 범위를 정하고, 화면은 열기와 보내기 직전에 현재 권한을 다시 본다. 공유 창의 목적지가 `for_member_id`를 바꾸지 않는다. 카드를 띄우는 도구에는 한마디 · 제목 · 파일 본문 · 주소 · 적용 여부 · 사진 선택 인자가 없다. 공용 카드에는 목적지의 이름 · id를 넣지 않는다. 호출자만 그 호출에서 풀 수 있는 참조로 전달하고, 공유 창에서 본인에게만 이름을 보인다. 권한을 확인할 수 없으면 목적지를 드러내지 않는다. 이 명령은 원글의 참조만 다루며 에이전트에게 첨부를 읽을 권한을 주지 않는다.

### C10-24. 불변식과 상한

1. 놓기 · 받기 · 다시 띄우기만으로 적용, 내 테마 저장, 동기화 쓰기는 모두 0이다. 입어 보는 값은 이 기기 메모리에만 둔다.
2. 대화에서 세팅을 보낸 사람은 원래 첨부 메시지를 쓴 사람이다. 파일 안의 글과 에이전트의 설명은 출처가 되지 않는다.
3. 파일의 출처 · 내 테마 목록 · 사진 · 움직이는 원본은 A의 어느 내보내기에도 0건이다. 받는 기기에서 파일에 없는 칸, 보호할 글자 크기와 내 사진은 그대로 둔다.
4. [ADR-0231의 기밀 채널](0231-file-collections-and-confidential-channels.md) 첨부에는 원래 채널의 열람 · 반출 규칙이 먼저다. 다시 띄우기, 내 테마 저장, 다른 대화로 건네기가 막힌 동작을 열지 않는다. 잠금 화면과 알림에 파일 이름이나 견본을 싣지 않는다.

| 값 | 상한 · 끄는 값 |
|---|---|
| 파일 · 목록 | 파일 1개, UTF-8 8,192바이트, 깊이 8, 열쇠 64. 내 테마 20개, 개당 8,192바이트. 이름 40자 · 글꼴 이름 64자 |
| 카드 · 명령 | 한 메시지에 세팅 카드 4장까지. 허용 명령 13 → 15(모양을 바꾸는 명령은 9개). 새 명령마다 목적지 또는 원본 하나 |
| 사람 · 빌드 | 취소하면 보내기 0건. C10-8의 카드 상수를 끄면 파일 줄이다. 두 명령은 허용 목록과 클라이언트 등록에서 빼면 닫힌다. 맞추기 기본값은 꺼짐이며 읽기 예외의 끄개는 ADR-0174 증보 A에 있다 |

### C10-25. 위협과 기각한 대안

| 위협 | 막는 장치 |
|---|---|
| 다른 사람 이름으로 보낸 것처럼 보인다 | 서버가 아는 원글의 쓴 이와 종류를 쓴다. 손으로 고른 파일은 파일 이름만 보인다 |
| 에이전트가 사람의 글을 쓰거나 남의 대화를 드러낸다 | 목적지와 원글 참조만 허용한다. 호출자의 현재 권한 · 같은 대화 · 첨부 결속을 확인하고 전송은 사람의 단추에만 잇는다 |
| 큰 파일이나 읽기 어려운 색이 화면에 닿는다 | 받기 전 크기, 실제 바이트, 파서 한도, 대비 순서로 확인한다. 실패하면 평범한 파일 줄이다 |
| 받은 값이 접근성 설정이나 사진을 덮는다 | 카드에서 글자 크기와 내 사진을 지키고 저장 직전 다시 판정한다 |

| 기각한 대안 | 까닭 |
|---|---|
| 내 테마 목록까지 한 파일로 | 옮기는 단위는 지금 쓰는 모양 하나다. 나머지 보관함과 출처가 딸려 나간다 |
| 카드가 뜨면 적용 · 에이전트가 한마디까지 써서 전송 | 입어 볼지, 누구에게 무슨 글로 보낼지를 사람이 고를 자리가 사라진다 |
| 폰에서 모든 파일을 막거나 고친 색을 빼고 입히기 | 네 칸으로 재현할 수 있는 모양은 쓸 수 있어야 하고, 고친 색이 있는 모양을 반쪽만 입혀서는 안 된다 |

### C10-26. 구현 칸이 지킬 수용 기준과 되돌리는 법

| 구현 칸 | 그 분기를 지우면 실패할 시험 |
|---|---|
| 지금 모양 내보내기 · 가져오기(코어) | 기본값과 내 테마의 고친 값을 함께 내보내 새 기기에 읽히면 지원하는 칸의 파생 결과가 같다. 사진을 쓰던 기기의 파일은 배경 열쇠가 없고 받는 기기의 배경은 그대로다. 폰 파일의 네 칸 외에는 맥에서 변화 0이다. 옛 파일의 빠진 칸, 모르는 열쇠, 거절할 값 셋을 구분한다. 8,192바이트는 받고 8,193은 거절한다. 저장한 목록과 출처는 출력에 없다 |
| 공유 창 · 세팅 카드(웹 · 폰) | 공유 창 취소는 전송 0건, 보내기는 사람 글 1건이다. 같은 파일을 손으로 올렸을 때와 받는 카드의 이름 · 견본 · 단추가 같다. 에이전트 · 쓴 이 불명 · 다섯째 첨부는 파일 줄이다. 고친 색이 든 폰 카드의 조작은 0개, 없는 카드에서는 지원하는 칸만 바뀌고 빠진 이름이 보인다. 반출이 막힌 채널의 카드에서 적용 · 저장 0건이다 |
| 입어 보기 · 출처(코어 · 화면) | 채널을 옮기면 남고, 만료 · 닫기 · 취소 뒤 저장과 서버 쓰기는 0이다. 내 파일과 남의 카드에 같은 글자 크기를 넣으면 내 파일에서만 바뀐다. ⋯ 저장 뒤 현재 모양은 그대로, 적용 뒤 되돌리면 저장한 항목만 남는다. 받은 날 → 첫 편집 뒤 「…에서 시작」 → 재공유 뒤 새 쓴 이를 차례로 확인한다. 21번째 저장은 기존 항목 · 모양 모두 변화 0이다 |
| 처음 한 번 묻기 · 새 기기 얹기(엔진 · 화면) | [ADR-0174 증보 A의 수용 기준](0174-appearance-customization.md#appearance-first-read-a). 꺼진 기기에서 모양 또는 첫 확인 기록이 있으면 GET 0번, 두 기록이 모두 없으면 첫 화면에서 GET 1번인지 확인한다 |
| 명령 둘(엔진 · 화면) | 두 명령이 서버 · 도구 스키마 · 코어 목록에 함께 있고, 허용된 호출은 빈 한마디의 공유 창 또는 원래 사람의 카드 한 장으로 끝난다. 자유 글 인자 · 다른 대화의 첨부 · 원글에서 떨어진 첨부 · 읽기 권한 회수 · 에이전트가 올린 파일 각각에서 조작 0개다. 같은 방의 다른 멤버가 받은 조회 · 실시간 응답에 비공개 목적지의 이름 · id는 0개이고 그 참조를 열어도 목적지가 보이지 않는다. 유효한 호출도 사람의 보내기 전에는 사람 메시지 0건, 적용 전에는 모양 저장 0건이다. 내 컴퓨터 에이전트의 문에서는 두 명령 모두 카드 0건이다 |

- 사람이 그만두면 임시 표시를 걷고, 적용 뒤에는 직전 모양으로 되돌린다. 배포를 되돌릴 때는 지금 모양의 내보내기 · 공유 창 진입점을 걷고 기존 내 테마 내보내기와 C10-6 카드로 돌아간다. 두 명령을 닫고, 새 기기 읽기는 ADR-0174 증보 A대로 끈다. 이미 받은 파일과 저장된 내 테마는 지우지 않는다.

<a id="setting-photo-b"></a>

## 증보 2026-12-03 B — 세팅 파일에 배경 사진 한 장 넣기 (#6228)

- Status: **Accepted(2026-12-03)**. [증보 A](#setting-transfer-a)는 이 절이 닫힌 상태에서 먼저 구현할 수 있다.
- owner(2026-12-03): 내 사진은 기본으로 빼고 내보낼 때 넣을지 묻는다. 움직이는 배경은 같은 물음으로 멈춘 첫 장만 담는다.
- 사진이 떠나는 예외는 **사람이 직접 저장하거나 보내는 그 파일 한 장**이다. 배경 저장소와 맞추기의 경계는 [ADR-0174 증보 B](0174-appearance-customization.md#appearance-photo-b)가 잇는다.

### C10-27. 무엇이 넓어지나 (전 → 후)

| 바뀌는 줄 | 전(A까지) | 후(B를 열었을 때만) |
|---|---|---|
| C10-1 「테마 파일의 크기와 내용」 · C10-6 파일 표 · 읽는 차례 · 카드 크기 · C10-8 상한 · C10-12 수용 기준 19·20 | 사진 갈래 닫힘, 어떤 파일이든 8,192바이트 | 값만 든 파일은 8,192바이트. 검증된 JPEG 한 장이 든 파일만 완성된 파일 전체 **2,200,000바이트 이하** |
| C10-7 불변식 7 · C10-10 「테마 파일에 사진을 넣기」 기각 | 파일과 에이전트 명령 모두 사진을 싣지 못함 | 내보내기 · 공유 창에서 사람이 이번 한 번 켠 파일만 예외. 에이전트 명령은 여전히 사진 0장 |
| ADR-0174 W·S 불변식 1, M3 · 둘째 증보 불변식 1·10, 「테마 파일에 그림을 넣기」 기각 | 배경 그림은 기기를 떠나지 않음 | 배경 저장소에서 다시 쓴 정지 사진 한 장을 꺼낼 수 있다. W · S · 에이전트, 움직이는 원본과 글꼴 파일에는 예외가 없다 |
| C10-6 4 미리보기 · C10-7 불변식 11·13 | 값만으로 그린 카드, 내 테마 20개 · 개당 8KB, 내 사진 보호 | 카드의 사진은 0장, 「사진 포함」과 크기를 먼저 표시한다. 사진 바이트는 내 테마 값 표 밖에서 기존 기기 사진 저장소가 맡는다. 내 사진 보호는 그대로다 |

### C10-28. 여는 조건 · 불변식 · 끄개

1. **누가 무엇을 내보내나.** 지금 쓰는 배경이 내 사진이나 움직이는 그림일 때만 「배경 사진도 넣기」를 보인다. 창을 열 때마다 꺼짐이다. 켜면 파일을 가진 사람이 사진을 볼 수 있다는 말과 예상 크기를 보인다. 「저장」 또는 사람이 누르는 「보내기」에서만 그 선택을 쓴다. 손으로 올리는 파일은 이미 만들어진 첨부다. 올리는 도중 기기의 사진을 찾아 보태지 않는다.
2. **무엇을 싣나.** [값 문서 §11.4](../design-system/themes-2.0.md)의 `wallpaper.kind=image` 안에 앱이 다시 그린 정지 JPEG 한 장만 담는다. `dataUrl`은 고정된 JPEG 표기와 그 바이트의 base64만 허용한다. 파일 속 주소를 열거나 받은 문자열을 그대로 화면에 건네지 않는다. 움직이는 GIF · WebP는 멈춘 첫 장만 같은 길로 다시 쓴다. 이때는 사진 갈래에 「움직이는 배경의 첫 장」이라는 표시 하나만 덧붙일 수 있다. 원본 · EXIF 위치와 시각 · 주석 · 내장 미리보기는 출력에 없다. 걷어 냈는지 판정할 수 없으면 내보내지 않는다.
3. **얼마나 받나.** 값 부분은 8,192바이트, 깊이 8 · 열쇠 64다. JPEG는 긴 변 2,560px · 1,500,000바이트 이하, 폰에 저장할 때는 기존 1,600px · 1,000,000바이트 이하를 따른다. 머리 · 값 · 사진 표기 · base64를 합친 UTF-8 JSON 전체는 **2,200,000바이트 이하**다. JPEG가 상한이어도 base64와 값은 1,500,000 × 4/3 + 8,192 = 2,008,192바이트여서 머리와 사진 표기에 191,808바이트가 남는다. 한도를 맞추지 못하면 사진 없이 저장할 수 있다고 알리고 선택을 돌려준다.
4. **받는 차례.** B가 켜진 빌드만 새 상한까지 첨부 후보를 읽는다. 메타데이터와 실제 수신량 양쪽에서 전체 한도를 건다. 사진 필드 밖 원문은 8KB 안이어야 하고, 8KB보다 큰 파일에 검증된 사진이 없으면 거절한다. 그림을 풀기 전에 종류 · 크기 · 치수를 확인하고 다시 그린 뒤 메타데이터를 걷는다. 불일치는 파일 전체를 거절한다. 대화에서는 파일 줄, 설정에서는 이유 한 줄이다. 카드 조건의 나머지(C10-22)는 같다.
5. **받는 사람에게 무엇이 보이나.** 카드에는 사진 대신 작은 대화 견본 · 「사진 포함」 · 파일 크기를 보인다. 움직이는 배경의 첫 장이면 받는 카드에도 「움직이는 배경 → 첫 장만」을 보인다. 알림 · 잠금 화면 · 카드 견본에 사진이나 사진 썸네일을 싣지 않는다. 입어 보기는 메모리에서 끝낸다. 적용해야 기존 사진 길로 저장한다. 이미 내 사진을 쓰는 기기는 배경 칸을 건너뛰고 이유를 보인다. 설정에서 C22의 교체 확인을 직접 마쳐야 지금 사진을 지울 수 있다. ⋯ 저장만으로 배경 저장소를 바꾸지 않는다.
6. **기밀 채널.** 세팅도 그 채널의 첨부다. 원글을 지금 읽을 수 있는 사람에게만 채널 안 카드가 선다. 채널이 반출을 막으면 내 테마로 저장하거나 적용해 사본을 남기는 길, 다시 건네는 길도 잠근다. 원래 파일의 읽기 권한을 카드나 에이전트 명령으로 넓히지 않는다. 알림과 잠금 화면에는 파일 이름도 싣지 않는다.

| 스위치 | 값과 효과 |
|---|---|
| 사진 갈래(빌드) | 기본 **꺼짐**. 내보내기 · 공유 · 가져오기 · 채널 카드가 함께 본다. C10-30의 독립 보안 검수에서 Blocker 0 · High 0일 때만 켠다 |
| 사진도 넣기(사람) | 기본 **꺼짐**, 이번 파일 1개에만 유효. 사진 없을 때는 선택지 0개 |
| 맞추기 · 에이전트 명령 | 사진 허용 값 없음. B가 켜져도 사진 바이트 · 참조 0건 |

### C10-29. 위협과 기각한 대안

| 위협 | 막는 장치 |
|---|---|
| 사적인 사진이나 위치가 뜻밖에 딸려 나간다 | 매번 꺼진 선택지, 보낼 곳과 포함 여부 표시, 정지 JPEG로 다시 쓰고 메타데이터 제거 |
| 카드 구경만으로 사진이 드러나거나 자원이 많이 든다 | 사진 없는 견본, 전체 수신량 · 값 부분 · 픽셀 치수 · 장 수 상한, 처음 네 첨부까지만 카드 |
| 기존 사진이 없어지거나 기밀 첨부가 채널 밖에 남는다 | 기존 사진 보호 · 별도 교체 확인, 원래 채널의 읽기 · 반출 판정. 배경이나 출처를 S 문서로 복사하지 않는다 |

| 기각한 대안 | 까닭 |
|---|---|
| 사진 기본 포함 · 지난 선택 기억 · 움직이는 원본 전송 | 파일 하나에 동의한 범위를 넘어선다 |
| 모든 값 파일도 2,200,000바이트로, 사진도 내 테마마다 저장 | 값 파서와 20개 목록의 저장 상한까지 넓힐 이유가 없다 |
| 카드에 실제 사진 견본을 싣기 | 파일을 열기 전에 같은 화면 · 알림에서 사진을 보게 된다 |

### C10-30. 구현 칸이 지킬 수용 기준과 되돌리는 법

1. **사진 갈래(코어 · 웹 · 폰 · 보안).** 구현 PR에서 독립 보안 검수를 받는다. B가 꺼져 있으면 사진 입력은 크기와 관계없이 거절하고, 사진으로 읽거나 내보낸 수는 0장이다. A의 8,192바이트 파일로 보내기 · 입어 보기 · 적용이 모두 된다. B를 켜도 사진 없는 창은 물음 0개, 사진 있는 창은 매번 꺼짐이다. 켠 뒤 저장한 파일에만 JPEG 한 장이 있고 움직이는 원본 · 위치 · 시각 · 내장 미리보기는 0개다.
2. 유효한 사진 파일은 2,200,000바이트에서 받고 2,200,001에서 거절한다. 사진 없는 8,193바이트, 값 부분만 8KB를 넘긴 파일, JPEG의 실제 치수가 상한을 넘은 파일은 모두 저장 0건이다. 첨부가 알린 크기는 한도 안이어도 실제 수신량이 넘으면 중단한다. 보정이나 검사에 실패한 사진을 원본으로 대신 보내지 않는다.
3. 같은 파일을 설정과 채널 카드에서 각각 연다. 카드의 사진 표시는 「사진 포함」 · 크기 · 해당할 때 「첫 장만」이며, 입어 보기 · 만료 · ⋯ 저장만으로 사진 저장소가 바뀌지 않는다. 적용 뒤 저장된 사진은 다시 쓴 JPEG다. 받는 기기에 내 사진이 있으면 바이트가 그대로고, 설정에서 교체를 확인했을 때만 달라진다. 사진이 S로 올라간 건수는 0이다.
4. 기밀 채널 안에서 읽을 수 있는 경우와 권한을 잃은 경우, 반출이 막힌 경우를 따로 잰다. 권한 밖에서는 카드 · 사진 수신 0, 반출이 막힌 곳에서 기기 사본 저장 0, 알림 · 잠금 화면의 파일 이름과 그림 0이다. 이름을 가리는 분기와 사본 저장을 막는 분기를 각각 확인한다.
5. **되돌리기.** 사진 갈래를 끄면 새 파일은 A의 8KB, 기존 사진 첨부는 파일 줄이다. 기기에 적용한 사진은 기존 배경 설정에서 바꾼다. 이미 사람이 내보낸 파일까지 회수된 것으로 표시하지 않는다. 값 문서 §11.4의 상한과 카드 판정은 각 구현 칸이 승인된 갈래에 맞춰 함께 고친다.

## 증보 2026-12-30 — 전용 코메토를 들이고 고치는 사람 (#8097)

- Status: **Accepted** (2026-12-30)
- D2의 행동 제안과 [ADR-0249](0249-dedicated-cometto.md) D2의 들이기 초안을 구별한다. 기본 코메토가 관리자 본인에게 보여 주는 초안은 승인 대기에 넣지 않는다.
- V4-M의 같은 소유자 관계는 주인이 없는 전용에 성립하지 않는다. 에이전트는 전용을 등록하거나 이름·역할을 고치거나 쉬게 할 수 없다.
- v11 Q1·Q2의 팀 편집에서 전용은 활성 공간 소유자·관리자가 앱으로 직접 확정한다. 잠근 뒤 자격과 판을 재확인하고 감사만 남긴다. 함께 관리하는 주인에게 보낼 알림은 없다.
- ADR-0249 R1·R11에서 취소한 초안과 강등 뒤 확정한 변경은 모두 0건이다.
