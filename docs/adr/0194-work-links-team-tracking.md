# ADR-0194: 작업 링크와 팀 추적 — `oort://work` 링크, 보는 사람 기준 카드, 팀 보드 API

- Status: **Accepted** (2026-09-27 성재 결재. 근거는 아래 인용)
- Date: 2026-09-27
- Deciders: 성재
- 결재 인용: 작업 탭·팀 추적 제안서 §9의 질문 Q1~Q6에 권장안을 붙여 올렸고, 성재가 「전부 권장대로」라고 답했다. 시안은 https://claude.ai/artifact/Wi3dNY64UbyoQCU9q1qLuM 이다. 이 ADR은 Q1·Q4·Q5·Q6의 서버·링크 쪽을 적는다. Q2·Q3과 Q4·Q5의 로컬 쪽은 ADR-0190 증보 D3-c·D4-b에 있다.
- 기안: Opus 5.5 worker(#2853)
- 근거 자료: 제안서 `claudedocs/agent-workspace-2.0/workspace-tab.md`(§4 팀 추적, §5 대화 안의 링크와 카드, §6 Claude Tag식 흐름 매핑, §7.4 경계와 시험, §8.3 API 초안). gitignore 대상이라 로컬에만 있다. 이 ADR이 결정에 필요한 내용을 옮겨 적었다.
- 증보: 2026-10-02 팀 보드 읽기 경로 확정(#3322, 아래 「증보 2026-10-02 (읽기)」). 같은 날 공유 PATCH 구현 확정(#2862) — 와이어·상한·PR URL 문법·거부 코드·이벤트·보존. 파일 끝 「증보 2026-10-02」 절. 결정은 바뀌지 않는다
- **2026-10-15 이후(ADR-0202)**: D1의 사이드바 두 줄(「내 작업」·「팀 작업」)은 「작업」 한 줄 + 「내 것 / 팀 전체」 필터로 대체되고, D5 보드의 출처는 모든 에이전트에게 맡긴 일로 넓어진다(가시성 규칙은 그대로). 정본은 ADR-0202.
- 증보 포인터: 2026-11-30 [ADR-0226](0226-structured-refs-and-origin-marker.md)(#6147, **Proposed** — owner 승인과 독립 보안 검수 전에는 구현하지 않는다)이 D3의 「보는 사람 기준」 원칙을 글 참조로 넓힌다. 글에 딸린 참조의 이름·발췌·시각은 서버가 저장하지 않고 읽는 사람마다 풀며, 볼 수 없는 경우(권한 없음·없음·다른 워크스페이스·볼 수 없는 사람에게 지워짐)는 모두 같은 답이다. D3의 작업 링크 판정 표, D6 카드 API, `oort://work` 스킴은 바꾸지 않는다. 본문은 바꾸지 않았다.
- 증보 대상: ADR-0190 D3-c·D4-b(선행. 이 ADR의 공유 필드와 출처 규칙은 거기서 온다)
- 관계: ADR-0100(공개 API·DB 계약 변경은 Accepted ADR이 머지 조건), ADR-0125·0188(host 서명, 결정자 = 소유자), ADR-0132 D1(run 취소), ADR-0154(요약 줄·서랍·진행 뷰), ADR-0174(이 기기 저장), ADR-0180·`docs/onboarding-deeplink.md`(`oort://` 스킴 체계), ADR-0182(토스트 금지), ADR-0191(한도 카드), ADR-0192 D7(서버 GitHub 토큰 없음)

## Context

- 성재 요청(2026-09-27): 개발자는 claude·codex 세션 8~10개를 한 탭에서 돌리고 worktree·로그를 보고, 비개발자는 남이 돌리는 작업을 「이 사람 지금 이 작업 중이구나」 수준으로 추적하고, 앱 안에서 진행 중인 작업이나 결과를 링크로 주고받고 싶다.
- 로컬 세션(L 레인)은 ADR-0190 D2·D4에 따라 원장 밖이 기본이고, 공유는 옵트인이다. 공유 범위는 D4-b의 S1로 넓어졌다.
- `work_session`에는 `channel_id`와 `root_message_id`가 NOT NULL이다(`server/Migrations/019_work_session.sql`). 모든 공유 세션에는 집 채널 하나와 root 메시지 하나가 있다.
- 지금 링크 펼침(`momo-unfurl`)은 본문의 `http(s)://` 토큰을 골라 **메시지마다 미리보기 하나**를 저장한다. 모든 보는 사람이 같은 미리보기를 본다. 보는 사람마다 다른 가시성을 이 경로에 태울 수 없다.
- 공개 API가 늘고(공유 PATCH, 팀 보드 목록, 카드 조회) 새 테넌트 테이블이 생긴다. ADR-0100 대상이다.

## Options

| 선택지 | 내용 | 판단 |
|---|---|---|
| **A. 링크는 id만, 카드는 보는 사람마다 조회** | 메시지에는 링크만 남고, 클라가 카드 API로 보는 사람 기준 데이터를 받아 그린다. 실시간은 상태 전환 이벤트 후 다시 조회 | **채택.** 가시성을 서버 조회 한 곳에서 강제한다. 카드가 제자리에서 살아 있다 |
| B. 기존 unfurl 파이프라인에 태우기 | 서버가 링크를 해석해 미리보기를 저장 | 기각. 미리보기가 메시지마다 하나라 채널 밖 사람에게도 이름이 보인다 |
| C. 상태가 바뀔 때마다 카드 메시지 편집 | root 메시지 본문을 갱신 | 기각. 메시지 원본을 매번 바꾸고, 링크가 붙은 다른 메시지는 갱신되지 않는다 |
| D. 작업 전용 채널 | 작업마다, 또는 팀에 하나 | 기각(Q1). 세션의 대화 홈은 이미 채널·스레드다. 같은 세션이 두 채널에 흩어진다 |

## Decision

### D1. 진입점(Q1)
- 사이드바 「작업」 묶음에 두 줄을 둔다. **「내 작업」**(작업 탭 격자, 데스크탑)과 **「팀 작업」**(팀 보드, 웹·데스크탑·폰). 둘 다 클라 라우트 `/work`를 채운다.
- 작업 전용 채널은 만들지 않는다.
- 폰 탭바 「작업」은 팀 보드의 한 열 판이다. 내 A 세션은 거기서 「내 것」 필터로 본다(ADR-0188 D4 작업 탭과 합친다).

### D2. 작업 링크 스킴
- 세션 링크: **`oort://work/<session_id>`**. `session_id`는 `work_session.id`(uuid)다.
- 보드 링크: **`oort://work?view=team&channel=&member=&status=`**. 필터 값은 D5 목록 API의 쿼리와 같다.
- 워크스페이스: 선택 인자 `ws=<workspace_id>`. 없으면 지금 연 워크스페이스로 해석한다. 메시지 안의 링크는 그 메시지의 워크스페이스로 해석한다.
- 발급은 `oort://`만, 소비는 `oort://`와 `momo://` 둘 다 받는다(`docs/onboarding-deeplink.md`의 스킴 규칙과 같다).
- 웹 폴백: `https://<팀 서버 공개 오리진>/work/<session_id>`와 `/work?view=team&…`. 웹이 받고, 앱이 있으면 앱으로 넘긴다.
- **링크는 공유된 세션에만 있다.** 공유하지 않은 L 세션은 서버에 id가 없다. 「링크 복사」는 공유 확인을 먼저 묻고(ADR-0190 D4-b, Q5), 주인만 여는 링크는 따로 없다.
- 딥링크는 화면을 여는 것뿐이다. 딥링크로 세션을 만들거나, 공유를 켜거나, 컨트롤을 만들 수 없다(ADR-0190 D1과 같은 경계).
- 역링크는 두지 않는다. 공유 세션이 만든 커밋·PR 본문에 oort 링크를 넣지 않는다. 외부 저장소에 내부 링크가 남기 때문이다. 대신 oort 안에서 PR URL로 세션 카드를 찾는다(D7).

### D3. 펼침(unfurl) 가시성 — 보는 사람 기준
- 메시지 본문의 작업 링크(`oort://work/…`, `momo://work/…`, 자기 오리진의 `/work/<id>`)는 **클라가 D6 카드 API로 보는 사람마다 조회해** 카드로 그린다. 서버는 이 링크의 미리보기를 저장하지 않는다.
- **`momo-unfurl`은 자기 공개 오리진의 `/work/` 경로를 건너뛴다.** 그러지 않으면 웹 폴백 URL이 모든 사람에게 같은 미리보기로 저장된다. 요구 시험: 웹 폴백 URL이 든 메시지를 보내면 `unfurl_job`·`message_unfurl` 행이 0개다. 건너뛰기 분기를 지우면 실패해야 한다.
- 판정(카드 API가 한다):

| 보는 사람 | 응답 |
|---|---|
| 집 채널 멤버, 공유 켜짐 | 카드 데이터(D6) |
| 집 채널 멤버, 공유 꺼짐 | `{shared:false}`만. 이름·브랜치·상태 없음. 카드는 「공유가 꺼진 작업이에요」 |
| 세션 주인 | 공유 여부와 관계없이 자기 세션 카드 |
| 집 채널 멤버가 아님, 세션 없음, 다른 워크스페이스 | **모두 같은 404.** 몸통도 같다. 카드는 「볼 수 없는 작업이에요」. 이름·채널 이름·존재 여부를 구분할 수 없다 |

- 가시성 규칙은 새로 만들지 않는다. `work_session.channel_id`의 채널 멤버십과 기존 채널 RLS만 쓴다. 워크스페이스 전체 공개는 없다(Q4).

### D4. 공유 라우트
- **`PATCH /v1/workspaces/{ws}/work-sessions/{session}/share`**
  - host 서명(ADR-0125·0188 v2 서명)만 받는다. 사람 토큰으로는 부를 수 없다. 서명한 host가 세션의 host이고, 세션이 `origin='local_pty'`여야 한다. A 세션은 이 라우트를 쓰지 않는다.
  - 본문은 ADR-0190 D4-b의 S1 필드다. 알려진 필드 외 거부, 상한 초과 거부, 닫힌 목록 밖 값 거부. PR URL은 D7 형식 검증을 통과해야 한다.
  - 해제는 `{"shared": false}`. 같은 tx에서 `work_session_share` 행을 지운다.
  - 갱신과 해제는 같은 tx에서 outbox에 상태 전환 이벤트를 넣는다(D8).
- 기존 `PATCH …/work-sessions/{session}`(종료)는 그대로다. 공유는 하위 경로로 분리한다.
- 집 채널과 root 카드는 공유 세션을 처음 만들 때 정해진다(ADR-0190 D4-b 집 채널 규칙). root 카드 게시는 기존 메시지 전송 경로(단일 tx + outbox)를 탄다.

### D5. 팀 보드 목록
- **`GET /v1/workspaces/{ws}/work-sessions?scope=team&channel=&member=&status=`**
  - 기존 목록 라우트(`list`)에 `scope=team`을 더한다. 사람 토큰만 받는다.
  - 보는 사람이 멤버인 채널에 집이 있는 **공유 L 세션과 A 세션**만 돌려준다. 공유하지 않은 L 세션은 서버에 없으므로 셀 수도 없다. 응답에 「공유되지 않은 세션 n개」 같은 숫자를 넣지 않는다.
  - `status`는 파생 상태 목록(ADR-0190 D4-b)의 값으로 거른다. `member`는 세션 주인, `channel`은 집 채널이다.
  - 각 행은 D6 카드 데이터의 요약 부분과 같은 모양이다.
- 「오늘 끝난 것」 보기는 `status=ended`와 기간 인자로 한다. 기간 인자의 형식은 구현 이슈가 정한다.

### D6. 카드 조회와 카드 데이터 모델
- **`GET /v1/workspaces/{ws}/work-sessions/{session}/card`** — 사람 토큰. 판정은 D3 표.
- 카드 데이터(공유 켜짐·집 채널 멤버 기준):

| 묶음 | 필드 | 출처 |
|---|---|---|
| 신원 | `session_id`, `lane`(`local`·`agent`), `owner_member_id`, `agent_member_id`(A만), `host_label`(A만), `home_channel_id`, `root_message_id` | `work_session`, 멤버·호스트 |
| 제목 | `title` | 세션 이름(L), 세션 라벨(A) |
| 위치 | `repo`, `branch`, `folder`, `harness` | S1(L), 세션 필드(A) |
| 상태 | `status`(원장), `derived_status`(파생), `last_activity_at`, `ended_at`, `exit`(`ok`·`error`·없음) | 원장 + S1 |
| 진행 | `steps[]`(최대 12, 각 80자) | 단계 표지(L), ACP `plan`(A) |
| 변경 | `diff{additions, deletions, files, ahead, behind, uncommitted}` | S1 숫자 |
| 결과 | `pr{url, number}`, `pr.checks`, `pr.review` | D7 |
| 산출물 | `artifacts[]`(A만: 첨부·파일 수) | 기존 첨부 |
| 멈춤 | `stop_reason`(A만: 한도·오류와 고칠 길) | ADR-0191 한도 카드 |
| 보는 사람별 | `viewer.is_owner`, `viewer.can_open_in_workspace`, `viewer.can_decide`(A 권한 요청, 주인만) | 판정 시 계산 |

- 커밋 제목, 파일 이름, raw 출력은 카드에 없다(ADR-0190 D4-b).
- **진행 카드와 결과 카드는 같은 데이터, 같은 root 메시지다.** 세션이 끝나면(`ended`) 클라가 결과 카드 모양으로 그린다. 메시지를 새로 만들거나 편집하지 않는다.
- 끝날 때 스레드에 **주인을 멘션하는 시스템 줄 하나**를 기존 전송 경로로 붙인다. 이것이 알림이다. 카드의 상태 변화 자체는 알림을 만들지 않는다. 토스트는 없다(ADR-0182).
- 행동 버튼: 「진행 보기」(세션 상세), 「PR 보기」·「변경 보기」(`pr`이 있을 때), 「작업 공간에서 열기」(주인에게만. 이 기기의 로컬 세션이면 그 칸에 포커스, 다른 기기면 「MacBook에서 열려 있어요」 안내). A 레인의 「PR 만들기」·「이번 한 번 허락」은 주인에게만 보이고, 기존 A 레인 결정 경로(ADR-0188 D3·D5)를 탄다.
- 공유 L 세션의 카드와 상세에는 입력 칸·멈춤·허락 버튼이 없다. 서버가 컨트롤을 거부하기 때문이다(ADR-0190 D4).

### D7. PR 데이터 출처 단계(Q6)
- **1단계(지금):** 주인 기기가 아는 PR URL과 diff 숫자만 쓴다. PR URL은 공유 페이로드(L) 또는 A 세션의 host 보고로 들어온다. 카드의 `pr.number`는 URL에서 뽑는다. PR 제목·체크·리뷰는 1단계에 없다(`pr.checks`·`pr.review`는 `null`).
- PR URL 형식 검증: `https`, 허용 호스트(`github.com`과 운영자가 설정한 GitHub Enterprise 호스트), 경로가 `/<소유자>/<저장소>/pull/<번호>`. 쿼리·조각은 버린다. 이 URL은 `소유자/저장소`를 드러낸다. Q2가 받아들인 노출이다.
- **2단계(#2783 뒤):** GitHub 웹훅 레시피가 들어오면, 웹훅이 알린 PR을 URL로 맞춰 `pr.checks`·`pr.review`와 제목을 붙인다. 웹훅은 들어오는 방향이고 서명 비밀로 검증한다.
- **서버는 GitHub 토큰을 쥐지 않는다.** 서버가 GitHub API를 부르는 경로는 커넥터 커스터디 ADR(목표 A 뒤, ADR-0192 D7) 전에는 열지 않는다. 주인 기기도 이 목적으로 `gh`를 실행하지 않는다(ADR-0190 D3-c).
- PR URL로 세션 찾기: 메시지에 PR URL이 붙으면, 클라는 같은 워크스페이스에서 그 URL을 가진 공유 세션 카드를 D3 판정대로 함께 그릴 수 있다. 이 조회도 보는 사람 기준이다.

### D8. 실시간
- 카드·보드 갱신은 기존 경로로만 한다. **공유 PATCH·종료·A 세션 상태 변화 tx 안에서 outbox INSERT → relay → Centrifugo.** Postgres가 원본이고 Centrifugo는 전송만 한다. 클라 직접 publish는 없다.
- 이벤트는 **상태 전환만** 싣는다: `session_id`와 전환 종류(예: `work.session.share_changed`, 기존 `work.session.ended`·`work.session.idle`). 이름·브랜치·숫자는 싣지 않는다. 이벤트는 집 채널 토픽으로 간다.
- 클라는 이벤트를 받으면 D6 카드를 다시 조회한다. 그래서 가시성은 조회에서 한 번 더 강제된다.
- 출력 줄, 단계 표지 하나하나, 마지막 활동 시각만 바뀐 갱신은 이벤트를 만들지 않는다. 파생 상태가 바뀔 때만 보낸다. 마지막 활동 시각은 다음 조회에서 보인다.

### D9. 저장
- S1 확장 필드는 `work_session_share`(세션당 한 행, `workspace_id` 포함, RLS FORCE)에 둔다(ADR-0190 D4-b). 새 migration으로만 추가하고 `schema_v0.sql`은 건드리지 않는다. Rust는 sqlx 런타임 쿼리를 쓴다.
- 파생 상태·단계 표지·diff·PR은 이 테이블에만 있다. `work_session`의 원장 컬럼(`status` 등)의 의미는 바꾸지 않는다.
- PR 체크·리뷰(2단계)의 저장 위치는 #2783 레시피 이슈가 정하되, 같은 RLS 규칙을 따른다.

### 요구 시험(각각 되돌리면 실패하는 red proof)
- 카드 API가 집 채널 멤버가 아닌 사람, 없는 세션, 다른 워크스페이스 세션에 **글자 그대로 같은** 404를 돌려주고, 몸통에 이름이 없다.
- 공유 꺼진 세션의 카드가 멤버에게 `{shared:false}`만 돌려준다.
- 팀 보드 목록이 보는 사람이 멤버가 아닌 채널의 세션을 돌려주지 않는다.
- 웹 폴백 URL이 든 메시지에 `unfurl_job`·`message_unfurl` 행이 생기지 않는다.
- 공유 PATCH가 사람 토큰, 다른 host의 서명, `origin`이 `local_pty`가 아닌 세션을 거부한다.
- 공유 PATCH와 같은 tx에 outbox 행이 있고, 이벤트 본문에 이름·브랜치가 없다.
- 공유 L 세션 컨트롤 생성 거부(#2793, ADR-0190 D4).

## 업계 비교
- **Claude Tag / Claude in Slack:** 채널에서 부르면 스레드에 진행 체크리스트가 제자리 갱신되고, 결과에 View Session·Create PR 버튼이 붙는다. oort는 **대화 쪽 절반**(살아 있는 카드, 제자리 진행, 결과 버튼, 작업 이름)을 L·A 두 레인에 준다. **누구나 부르는 절반**은 공용 신원이 필요해 목표 A 밖이다(ADR-0192 D7). L 세션은 채널에서 만들 수 없고, A 세션은 소유자만 시킨다(ADR-0188 D3·D4).
- **GitHub Copilot 코딩 에이전트:** PR 본문에 세션 링크를 남긴다. oort는 외부 저장소에 내부 링크를 남기지 않고 PR URL로 역검색한다(D2).
- **Devin:** 세션마다 채널을 만든다. oort는 작업 전용 채널을 두지 않는다(D1).
- **Conductor·Orca:** worktree·세션 격자와 상태 점. 작업 탭의 문법으로 가져왔다(ADR-0190 D7, D3-c).

## Consequences
- (+) 가시성이 카드 조회 한 곳에서 강제된다. 링크가 어디에 붙든 채널 멤버가 아니면 이름도 보이지 않는다.
- (+) 비개발자가 대화 안의 카드와 팀 보드로 「누가 어느 worktree에서 무엇을 하는지」 본다. raw는 여전히 기기 밖으로 나가지 않는다.
- (+) 서버가 GitHub 토큰 없이 PR 링크와 diff 숫자를 보인다.
- (−) 1단계 결과 카드에는 PR 제목·체크·리뷰가 없다. #2783 전까지 번호와 숫자만 보인다.
- (−) 카드를 그릴 때마다 조회가 필요하다. 한 화면에 카드가 많으면 요청이 늘어난다. 묶음 조회는 구현 이슈가 필요할 때 더한다(같은 판정 규칙).
- (−) 집 채널은 바꿀 수 없다. 다른 채널에 붙인 링크는 그 채널 사람 중 집 채널 멤버에게만 펼쳐진다.
- 파생 이슈(이 ADR이 머지 조건): T10(공유 PATCH·migration·스키마 검증), T11(팀 보드), T12(폰 작업 탭), T13(`oort://work` 딥링크·웹 폴백·보는 사람 기준 카드·unfurl 건너뛰기), T14(결과 카드), T15(「채널에 공유」·「링크 복사」·「작업 공간에서 열기」), T16(요약 줄 합류), T17(PR 체크·리뷰, #2783 뒤).

## 결재 기록
- **2026-09-27 성재:** 「전부 권장대로」. 시안 https://claude.ai/artifact/Wi3dNY64UbyoQCU9q1qLuM. 이 ADR에 들어간 권장안:
  - Q1 진입점은 사이드바 「내 작업」(격자)·「팀 작업」(보드) 두 줄이고, 작업 전용 채널은 없다.
  - Q4 집 채널을 공유를 켤 때 고른다. 워크스페이스 전체 공개는 없다. 가시성은 집 채널 멤버십을 따른다.
  - Q5 「링크 복사」는 공유 확인이 먼저, 「채널에 공유」는 켜기와 카드 게시를 한 번에 한다. 주인만 여는 링크는 없다.
  - Q6 PR은 1단계에 주인 기기의 PR URL·diff 숫자만, 체크·리뷰는 #2783 웹훅 레시피 뒤. 서버는 GitHub 토큰을 쥐지 않는다.
- worker가 확정한 것(제안서 §8.3 초안의 경로를 실제 라우트 체계에 맞춤): 초안의 `PATCH /work-sessions/:id/share`는 `PATCH /v1/workspaces/{ws}/work-sessions/{session}/share`, `GET /work?scope=team`은 기존 목록 라우트에 `scope=team`을 더한 `GET /v1/workspaces/{ws}/work-sessions?scope=team`, `GET /work-sessions/:id/card`는 `GET /v1/workspaces/{ws}/work-sessions/{session}/card`로 적었다. `/work`는 클라 라우트로 남는다.

## 증보 2026-10-02 — 공유 PATCH 구현 확정 (#2862, D4·D7·D8·D9)

- Status: **Accepted** (결재 인용: 성재 「전부 권장대로」, 2026-09-27 — 이 ADR의 D4·D7·D8·D9가 이미 정한 범위를 구현하면서 와이어·상한 값만 못 박는다. 결정은 바뀌지 않는다)
- 와이어(camelCase, 알려진 필드 외 거부): `{shared:false}` 또는 `{shared:true, harness, state, repo?, branch?, stages?, diff?{added,deleted,files,ahead,behind,uncommitted}, prUrl?, lastActivityAt?}`. 데스크탑 수집기의 `ShareSummaryS1`(`packages/momo-core`, #2861)과 필드 이름이 같고, 알 수 없는 값은 생략 또는 `null`이다. `shared:true`는 **전체 교체**다(생략한 선택 필드는 지워진다). `state`는 코어 `SessionStatus`의 여섯 값 `waiting`(나를 기다림)·`running`·`review`(검토 대기)·`idle`·`done`(끝남)·`stopped`(멈춤)이다. ADR-0190 D4-b 표의 「조용함」은 현재 칸 상태 판정에 없어 넣지 않았다(판정이 생기면 enum과 코어를 같이 넓히는 증보를 낸다). `harness`는 `claude`·`codex`·`grok`·`opencode`·`shell`·`other`.
- 상한: 본문 8 KiB(서명 검증 뒤 파싱 전에 검사, 넘으면 413), `repo` 100자(경로 구분자 거부), `branch` 200자(git 브랜치 이름 문자만: 공백과 `~ ^ : ? *  [` 거부 — 커밋 제목을 실을 수 없다), 단계 표지 12개·각 80자(경로 구분자·제어 문자·ANSI·보이지 않는 서식 문자 거부), diff 숫자는 0 이상 32비트 정수(큰 diff 하나가 갱신 전체를 거부하지 않게 더 좁히지 않는다), 마지막 활동 시각 `lastActivityAt`은 epoch **초**이고 2020-01-01 ~ 지금+5분 안.
- PR URL(D7): 소문자 `https://`, 호스트 정확 일치(`github.com` + 환경변수 `MOMO_GITHUB_ENTERPRISE_HOSTS`의 DNS 이름), 경로 정확히 `/<owner>/<repo>/pull/<번호>`. 쿼리·조각은 버리고 정규형으로 저장한다. 사용자 정보·포트·IP·퍼센트 인코딩·`/files` 같은 꼬리 경로는 거부한다. 서버는 이 URL을 열지도 해석하지도 않는다.
- 거부 코드: 사람·에이전트 토큰 403, 다른 host·다른 멤버의 세션 403, `origin≠local_pty` 403 `share_local_session_only`, 종료된 세션에 켜기·갱신 409 `share_session_ended`(해제는 허용).
- 이벤트(D8): `work.session.share_changed`, 본문은 `session_id`·`channel_id`·`kind`(`enabled`·`state_changed`·`disabled`)뿐이다. 켜기·끄기·파생 상태 변화에서만 같은 tx의 outbox로 나간다.
- 보존(D9): 알림 서비스의 sweep이 종료 30일 지난 `work_session_share` 행을 지우고 `disabled` 이벤트를 같은 tx에서 낸다.
- 저장(D9): migration 114 — `work_session_share`(RLS FORCE, 복합 FK로 `workspace_id` 일치 강제, `local_pty` 세션 전용 트리거, 값 CHECK)와 `work_session.tool` CHECK에 `grok`·`other` 추가. 금지 필드(커밋 제목·파일 이름·경로·원격 URL)는 컬럼이 없다.

## 증보 2026-10-02 (읽기) — 팀 보드 읽기 API 경로 확정 (#3322, D4·Q4)

- Status: **Accepted** (결재 인용: 성재 「전부 권장대로」, 2026-09-27 — Q1~Q6. 결정은 바뀌지 않고, 제안서 §8.3 초안의 읽기 경로 이름만 이슈 #3322 본문(정본)으로 바뀐다)
- 경로 변경: 위 「worker가 확정한 것」의 `GET …/work-sessions?scope=team`·`GET …/work-sessions/{session}/card`를 **쓰지 않는다**. 기존 목록 라우트(내 채널 세션 원장, 컨트롤·PTY 필드 포함)에 팀 범위를 섞으면 그 응답이 공유 범위(S1)보다 넓은 필드를 실을 길이 열린다. 그래서 읽기는 별도 두 라우트다: `GET /v1/workspaces/{ws}/work-sessions/shared`(커서 페이지, 마지막 활동 최신순)와 `GET /v1/workspaces/{ws}/work-sessions/{session}/shared`(단건). `/card`(채널 카드)는 #2863 이후 별도 이슈.
- 보이는 범위(Q4): 보는 사람이 **집 채널의 활성 멤버**인 세션만이다(SQL 한 문장, RLS FORCE 아래). 워크스페이스 전체 공개는 없다. 단건에서 비멤버·미공유·해제·존재하지 않음·타 테넌트는 **같은 404, 같은 본문**이다(존재를 알려 주는 403 없음). 목록은 총계를 주지 않고, 다음 페이지가 있을 때만 불투명 `nextCursor`를 준다.
- 모양: `ShareSummaryS1`(`repo`·`branch`·`harness`·`state`·`stages`·`diff`·`prUrl`·`lastActivityAt` 초)에 소유자 멤버·집 채널·`origin`·`status`·시각을 더한 것. A 레인 세션(`origin=host`, #2779)은 같은 모양에 값 없는 필드를 `null`(`stages`는 빈 배열)로 싣고, `harness`=도구 키, `state`는 원장에서 파생(running·idle·done·stopped), `lastActivityAt`은 스레드의 마지막 메시지 시각이다. 터미널 원문·입력·컨트롤·PTY·host 필드와 커밋 제목은 응답에 없다.
- 보존: 종료 30일이 지난 세션은 L·A 모두 읽기에서 안 보인다(알림 sweep의 지연과 무관하게 읽기가 직접 판정).
- 실시간(D8): 새 이벤트는 없다. `work.session.share_changed`(켜기·끄기·상태 변화)를 받은 클라이언트가 이 GET으로 다시 읽는다. 단건 404는 보드에서 지우라는 뜻이다. diff 숫자만 바뀐 갱신은 이벤트가 없어 포커스·느린 타이머로 재조회한다.

## 증보 2026-10-03 — 「채널에 공유」: 데스크탑이 host 서명 PATCH를 보내는 길 (#2867, D4)

- Status: **Accepted** (결재 인용: 성재 「전부 권장대로」, 2026-09-27 — Q4·Q5. D4가 이미 정한 「공유 PATCH는 host 서명만」을 구현하는 길을 못 박는다. 서버 계약은 바뀌지 않는다)
- 문제: host 키는 `momo-workd`만 쥔다(ADR-0188 D2). 웹뷰는 서명할 수 없고, 기기 키(Secure Enclave)는 다른 키다. 그래서 공유 PATCH를 보내려면 앱 → workd 길이 필요했다.
- 결정: workd 제어 소켓(사용자 전용 Unix 소켓 + 앱 코드 서명 확인, 0188 D2)에 op **`share_session`**(`{sessionId, body}`)을 더한다. workd가 `PATCH /v1/workspaces/{ws}/work-sessions/{session}/share`를 **자기 host 키로 v2 서명**해 보낸다. 경로는 workd가 파싱한 uuid로 만들고, 호스트 id·워크스페이스는 workd 자신의 것이다. 앱(Tauri `work_host_share`)은 세션 id와 본문만 건넨다. 서버 쪽 검증(스키마, 서명한 host = 세션의 host, 소유자 핀, `origin=local_pty`)은 그대로이고 유일한 강제 지점이다.
- workd의 방어(서버 검증을 대신하지 않는다): 본문은 JSON 객체이고 `shared`가 불리언이며, 키는 S1 필드 목록 안이고, 끄기는 `{shared:false}` 하나뿐이며, 8 KiB 이하다. 거절은 닫힌 라벨(`share_forbidden`·`share_session_ended`·`share_invalid`·`share_unreachable` 등)로만 돌려주고 서버 메시지는 웹뷰에 가지 않는다. 제어 소켓 요청 상한은 4 KiB → 16 KiB로 넓힌다(S1 본문 상한 8 KiB + 봉투).
- 집 채널·root 카드: 사람 토큰 `POST …/work-sessions {origin:"local_pty", hostId, channelId, tool, label, folderLabel}`가 서버의 한 트랜잭션에서 카드를 올리고 행을 만든다(#2793). 클라이언트는 직접 게시하지 않는다. 저장소 → 마지막 채널 기억은 이 기기에만 둔다(D4-b, ADR-0174).
- 링크: 공유된 세션의 팀 보드 주소 `<서버 오리진>/work?view=team&card=<session_id>`를 복사한다. `oort://work/<id>` 발급은 #2865(딥링크)가 붙으면 바꾼다.
