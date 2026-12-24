# 개발자 연결 화면의 서버 값 대조 (#7450)

v0.1.48 · [ADR-0216](../adr/0216-oort-cli-terminal-access.md) D13~16, D25~29 · [공개 명세](openapi.yaml)

- 엔진 기준은 `track/engine` `adbc536dcde040172d600250f50cf34af2c70ddb`예요.
- 화면 기준은 `track/uxui` `465a4ad69e31741a03d35e36e8670d778d33308d`예요.
- 두 기준을 직접 동기화하지 않았어요. 아래 대기는 새 화면을 시작하기 위한 조건이에요. 기존 목록과 개별 지우기는 그대로 둬요.

## 이름과 형식

기준 경로는 `/v1/workspaces/{workspaceId}/dev-access`예요. 두 기준의 공용 [정책 파서](../../packages/momo-core/src/features/auth/devAccess.ts)는 원래 `policy`, `canCreate`, `canManageAll`만 읽었어요.

| 항목 | 엔진의 서버와 명세 | 화면 트랙의 서버와 명세 | 이 변경을 얹은 공용 코드 |
|---|---|---|---|
| `allowedScopes` | GET 필수 `DevScope[]`, PATCH 선택 | 누락 | 있으면 문자열 배열로 보존해요. 모르는 이름을 발급 목록에 넣지 않아요. |
| `guestsAllowed` | GET 필수 boolean, PATCH 선택 | 누락 | 있으면 boolean으로 읽어요. `false`도 남아요. |
| `POST …/credentials/revoke-member` | 요청 `memberId`(UUID), 200 응답 `memberId`와 음이 아닌 정수(int64) `revokedTokens`, `revokedPendingLogins` | 경로 누락 | 일괄 호출 없음. 개별 DELETE의 `revokedNow`로 대신할 수 없어요. |
| `DevScope` 문자열 enum | 서버 `DEV_SCOPES`와 같은 순서로 10개 | 서버와 같은 순서로 5개 | 발급 프리셋과 로그인 동의가 아는 이름은 각각 5개예요. |

일괄 끊기는 앱의 사람 세션에서 소유자가 자신 외의 사람을, 관리자가 멤버와 게스트를 대상으로 할 때만 허용돼요. 폐기한 토큰 행 수와 연결 수는 달라요.

### 범위의 단위

- 두 트랙에 있는 5개는 항상 포함되는 `dev:identity`, 읽기 하나로 묶는 `dev:channels:read` · `dev:messages:read` · `dev:inbox:read`, 보내기 `dev:messages:write`예요.
- 엔진에는 `dev:search`, `dev:reactions:write`, `dev:dms:open`, `dev:read-state:write`, `dev:members:read`가 더 있어요. 선택은 **7개**예요. 보내기와 앞의 네 가지는 읽기 셋이 모두 필요해요. 채널을 한정하면 새 DM과 멤버 보기를 쓸 수 없어요. 게스트는 읽기만 허용돼요.
- #7452와 업무 화면이 함께 실릴 때 `dev:work:read`, `dev:work:write`가 더해져 선택은 **9개**가 돼요. 업무 쓰기는 업무 읽기가 필요해요. 지금은 가상 응답으로만 대조했어요. 카드와 브라우저 동의 각 두 프리셋에서 업무 발급 요청은 0건이에요.

### 공용 표본

[정책 표본](../../packages/momo-core/src/features/auth/__fixtures__/devAccessPolicy.json)은 GET의 실제 응답 형식을 사용해요.

| 표본 | 읽은 결과 | 사용 조건 |
|---|---|---|
| 미설정 | `members`, 10개 전부, 게스트 허용 | 저장된 상한이 NULL이면 서버가 전체 목록을 보내요. 현재 전부를 명시한 목록과 GET만으로 구별할 수 없어요. |
| 선택 범위 빈 목록 | `["dev:identity"]` | 추가 범위 0개예요. PATCH는 identity 없는 `[]`와 `null`을 거절해요. 별도 입력 시험에서 수신한 `[]`도 그대로 보존해요. |
| 옛 응답 | `admins`, 두 새 필드 모두 없음 | 필드마다 누락 1건으로 세고 해당 값에 의존하는 기능을 대기시켜요. 허용 여부를 추정하지 않아요. |
| 새 응답 | `members`, 읽기와 identity, `guestsAllowed=false`, 게스트의 `canCreate=false` | 게스트의 사용 정지예요. 본인 목록과 지우기를 유지해요. |

## 장면별 대기 조건

누락 수는 그 장면에서 필요한 **필드, 열거값, 호출 경로**를 각각 한 건으로 세요. 경로 자체가 없으면 그 안의 필드는 다시 세지 않아요. 엔진과 화면 열은 각 기준의 서버가 주지 못하는 수예요. 공용 열은 엔진 응답에 이 변경을 적용한 뒤에도 공용 코드가 쓰지 못하는 수예요. 같은 값이 여러 장면에 필요하면 각 줄에서 세요. 새 범위 5개는 직접 고르거나 이름을 구별해야 할 때만 세요.

| 장면 | 엔진 | 화면 | 공용 | 판정과 확인할 값 |
|---|---:|---:|---:|---|
| S1 새 연결 | 0 | 8 | 7 | 대기. 상한, 새 범위 5개와 도구 `grok_build` · `antigravity` 2개가 필요해요. |
| S2 잠긴 선택 | 0 | 6 | 5 | 대기. 상한과 새 범위 5개를 채널 한정과 함께 적용해요. |
| S3 내 목록과 폰 | 1 | 6 | 6 | 대기. 새 범위 5개와 목록 행의 `cappedScopes`가 필요해요(#7446). `self`의 값은 그 연결 전용이에요. |
| S4 상세 데이터 | 1 | 6 | 6 | 대기. 새 범위 5개와 `GET …/credentials/{id}/calls`가 필요해요(#7453). 모양은 제외했어요. |
| S5 관리자 설정 | 0 | 9 | 7 | 대기. 상한, 게스트 허용, 새 범위 5개, `POST …/preview`와 PATCH가 필요해요. 영향은 미리 보기의 연결 수로 세요(#7445). |
| S6 전체 목록 | 1 | 7 | 7 | 대기. S3에 일괄 끊기가 더 필요해요. `?scope=all`과 개별 지우기는 이미 있어요. |
| S7 글 출처 | 0 | 0 | 0 | 엔진에서 사용 가능. 화면 트랙에는 #7449의 `sentVia` 읽기와 실시간 `sent_via` 변환이 없어 합류까지 대기해요. |
| S8 로그인 동의 | 0 | 8 | 8 | 대기. 새 범위 5개와 미리 보기의 `approvableScopes`, `cappedScopes`, `roleDeniedScopes`가 필요해요(#7448). 요청 목록만으로 허용 여부를 정하지 않아요. |
| S9 명령줄 안내 | 0 | 0 | 0 | 서버 값과 별개로 배포 검증까지 숨겨요. 두 기준 모두 `OORT_CLI_VERIFIED=false`예요. |
| S10 상태 | 0 | 1 | 0 | 상한 합류까지 대기. `off`, 읽기만, 연결 목록이 비어 있는 상태를 따로 읽어요. |
| S11 업무 W7 | 1 | 1 | 1 | `createdVia` 대기(#7452). 닫은 경로로 만든 경로를 추정하지 않아요. |
| S12 맥 설치 | 0 | 1 | 0 | 상한과 별도로 셸의 실제 실행 경로 확인까지 대기해요(#7451). 경로를 서버로 보내지 않아요. |
| S13 게스트 | 0 | 1 | 0 | 게스트 허용 값 합류까지 대기. 같은 공간의 역할과 `policy`, `canCreate`를 함께 봐요(#7447). |
| S14 도구 안내 | 0 | 2 | 2 | 네 도구 구별은 새 도구 2개 대기. 확인되지 않은 명령은 안내하지 않아요. |
| S15 멤버 보기 | 0 | 3 | 1 | 상한과 게스트 허용, `dev:members:read` 구별이 필요해요. 새 범위 이름 지원까지 대기해요. |

## 대조 결과

[서버 시험](../../server-rust/bins/momo-server/tests/unit_suite/dev_access_policy_gates.rs)은 [등록표](../../server-rust/crates/momo-auth/src/dev_token.rs)와 명세의 범위 순서, 메서드와 경로, 개발자 토큰 허용 표시를 대조해요. 화면 기준은 토큰 경로 8개 중 인박스 조회 1개가 명세에서 빠졌어요. 엔진 기준은 15개 중 한 건 읽음 경로 1개와 기존 경로의 허용 표시 7개가 빠졌어요. 이번 명세에서 15개가 일치하고 추가 허용 표시는 0개예요. 일괄 끊기는 사람 세션 전용이에요.

[공용 시험](../../packages/momo-core/src/features/auth/devAccessContract.test.ts)은 네 표본과 실제 카드·동의 요청을 확인해요. 두 기준의 전체 병합 시험은 기존 충돌 21개로 중단됐어요. 공통 조상에서 명세와 정책 파서를 파일별로 병합했을 때는 충돌이 없었고, 병합한 명세도 토큰 경로 15개와 일치했어요. 화면 기준 코어에 이 변경만 얹은 타입 검사와 관련 시험 265건은 통과했어요. 전체 병합과 격리 PG는 다시 확인해야 해요.

---

## 업무 읽기 이후 현행 기준 대조 (#7873 · mcp-M8-4a)

위 15개 경로 대조와 S1~S15 표는 #7450 당시 기록으로 보존해요. 아래는 [ADR-0216](../adr/0216-oort-cli-terminal-access.md) 증보 O7·O9·O10·O11·O16, D15~D19·D25~D29와 선행 PR #7561·#7572·#7784·#7821·#7846, 그리고 후속 PR #7908이 들어온 뒤의 기준별 대조예요.

### 기준 커밋과 등록표 수 비교

후속 명령(`oort work create`, PR #7908)이 `track/engine`에 먼저 들어왔으므로 PR #7846 기준과 현재 두 트랙 기준을 나눠 적어요. 대조 근거는 서버 [등록표](../../server-rust/crates/momo-auth/src/dev_token.rs), 명령줄 [경로 목록](../../server-rust/bins/oort-cli/src/api.rs)·[로그인 요청](../../server-rust/bins/oort-cli/src/login.rs)·[대조 시험](../../server-rust/bins/oort-cli/tests/wire_constants.rs), [공개 명세](openapi.yaml), [사람용 MCP 도구표](../../server-rust/crates/momo-mcp/src/human.rs)예요.

| 기준 | 커밋 | 서버 `DEV_ROUTE_TABLE` | 서버 `DEV_SCOPES` | 명령줄 `Route::ALL` | `NOT_YET_A_COMMAND` | 명령줄 `REQUESTED_SCOPES` |
|---|---|---:|---:|---:|---:|---:|
| PR #7846 (업무 읽기까지) | `5a5f4bd1650acff6fe16b553113dedd1de1bb44d` | 19 | 12 | 17 | 2 (L17·L18) | 11 (`dev:work:write` 제외) |
| 현재 `track/engine` (PR #7908 합류 뒤) | `457ed738365db280491df7673ff4bb08742f236f` | 19 | 12 | 18 | 1 (L18만) | 12 (`DEV_SCOPES` 전부) |
| `track/engine` + #8191 (쥐기 · 넘기기) · #8080 (진행 보고) | 이 줄을 더한 커밋 | 22 | 13 | 21 | 1 (L18만) | 13 (`DEV_SCOPES` 전부) |
| 현재 `track/uxui` | `416bb2fab9c4762ceb5e1f6b7de1f55ede24e62c` | 19 | 12 | 8 (L1~L8) | 11 (L9~L19) | 5 (L1~L8 대응) |

- 서버와 `openapi.yaml`은 세 기준 모두 19경로·12범위로 일치하고, 사람용 MCP(`/v1/mcp/me`)는 15개 `oort_me_*` 도구로 12범위 전부를 열어요. `POST /v1/workspaces/{ws}/dev-access/credentials/revoke-member`는 앱 사람 세션 전용(`bearerAuth`)이라 계속 `DEV_ROUTE_TABLE` 밖에 둬요.
- PR #7846 기준 차이는 경로 2개(L17 업무 만들기·L18 업무 닫기)와 로그인 범위 1개(`dev:work:write`)예요. 현재 `track/engine` 기준 차이는 경로 1개(L18 업무 닫기)뿐이고 로그인 요청 범위 12개는 서버 `DEV_SCOPES`와 순서까지 같아요.

### 경로별 대조표 (L1~L22)

| # | 메서드 · 경로 | 필요 범위 | PR #7846 명령줄 (17경로) | 현재 `track/engine` (18경로) | 현재 `track/uxui` (8경로) |
|---|---|---|---|---|---|
| L1 | `GET /v1/workspaces/{ws}/dev-access/self` | `dev:identity` | `whoami` | `whoami` | `whoami` |
| L2 | `DELETE /v1/workspaces/{ws}/dev-access/self` | `dev:identity` | `logout` | `logout` | `logout` |
| L3 | `GET /v1/workspaces/{ws}/channels` | `dev:channels:read` | `channels` | `channels` | `channels` |
| L4 | `GET /v1/workspaces/{ws}/channels/{ch}/messages` | `dev:messages:read` | `read` | `read` | `read` |
| L5 | `GET /v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies` | `dev:messages:read` | `read --thread` | `read --thread` | `read --thread` |
| L6 | `POST /v1/workspaces/{ws}/channels/{ch}/messages` | `dev:messages:write` | `post` | `post` | `post` |
| L7 | `GET /v1/workspaces/{ws}/inbox` | `dev:inbox:read` | `inbox` | `inbox` | `inbox` |
| L8 | `POST /v1/mcp/me` | `dev:identity` | `mcp` | `mcp` | `mcp` |
| L9 | `GET /v1/workspaces/{ws}/search/messages` | `dev:search` | `search` | `search` | 미연결 |
| L10 | `PUT /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}` | `dev:reactions:write` | `react` | `react` | 미연결 |
| L11 | `DELETE /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}` | `dev:reactions:write` | `react --remove` | `react --remove` | 미연결 |
| L12 | `POST /v1/workspaces/{ws}/dms` | `dev:dms:open` | `dm open` | `dm open` | 미연결 |
| L13 | `PUT /v1/workspaces/{ws}/channels/{ch}/read-state` | `dev:read-state:write` | `mark-read <채널> --seq` | `mark-read <채널> --seq` | 미연결 |
| L14 | `PUT /v1/workspaces/{ws}/inbox/{item}/read` | `dev:read-state:write` | `mark-read --inbox` | `mark-read --inbox` | 미연결 |
| L15 | `GET /v1/workspaces/{ws}/work-items` | `dev:work:read` | `work list` | `work list` | 미연결 |
| L16 | `GET /v1/workspaces/{ws}/work-items/{number}` | `dev:work:read` | `work get` | `work get` | 미연결 |
| L17 | `POST /v1/workspaces/{ws}/work-items` | `dev:work:write` | 미연결(`NOT_YET_A_COMMAND`) | `work create` (PR #7908) | 미연결 |
| L18 | `POST /v1/workspaces/{ws}/work-items/{number}/close` | `dev:work:write` | 미연결(`NOT_YET_A_COMMAND`) | 미연결(`NOT_YET_A_COMMAND`) | 미연결 |
| L19 | `GET /v1/workspaces/{ws}/roster` | `dev:members:read` | `members` | `members` | 미연결 |
| L20 | `POST /v1/workspaces/{ws}/work-items/{number}/report` | `dev:work:report` | 미연결(`NOT_YET_A_COMMAND`, 그때 없던 경로) | `work start` · `work report` · `work link` (#8080) | 미연결 |
| L21 | `POST /v1/workspaces/{ws}/work-items/take` | `dev:work:report` | 미연결(`NOT_YET_A_COMMAND`, 그때 없던 경로) | `work take` (#8191) | 미연결 |
| L22 | `POST /v1/workspaces/{ws}/work-items/{number}/hand-off` | `dev:work:report` | 미연결(`NOT_YET_A_COMMAND`, 그때 없던 경로) | `work hand-off` (#8191) | 미연결 |

L20 ~ L22는 `dev:work:report` 하나로 열려요. L21과 L22는 프로젝트 하나로 좁힌 연결만 쓰고, 그 밖의 연결에는 없는 번호와 같은 404예요(ADR-0236 D9). L20은 두 연결이 모두 쓰되, 프로젝트 업무에서는 한 줄과 링크만 받고 예정 ↔ 진행 중은 409예요. 도구 목록에는 그 연결로 되는 쪽만 나와요: 좁힌 연결에는 `oort_me_work_start`가, 좁히지 않은 연결에는 `oort_me_work_take` · `oort_me_work_hand_off`가 없어요.

### 만들기·닫기 예외 이유와 목록·단건 조회의 한정 채널 규칙

- **PR #7846에서 L17(만들기)·L18(닫기)가 모두 예외였던 이유**: 두 경로는 상태 변경(`dev:work:write`)이라 읽기 명령(`work list` PR #7821 · `work get` PR #7846)과 별도 구현 칸으로 나눴어요(ADR-0216 D19·D27). L17은 `clientRequestId` 멱등 생성·제목(1~200자)·출처 표식(`created_via = 'dev'`)·쓰기 예산 공유를, L18은 되돌릴 수 없는 종료(`done`·`cancelled`, 다시 열기 없음)·「내가 담당인 업무만 닫기(관리자여도 남의 업무 닫기 금지, O11)」·재호출 409 충돌을 따로 검증해야 해요. 명령이 없던 `dev:work:write`는 로그인 요청에서도 빼서 11범위만 요청했어요.
- **현재 `track/engine`에서 L18(닫기)만 예외로 남은 이유**: 후속 PR #7908에서 L17(`oort work create`)이 먼저 들어와 `NOT_YET_A_COMMAND`에서 빠지고 `REQUESTED_SCOPES`에 `dev:work:write`가 합류(12범위)했어요. L18(`POST …/work-items/{number}/close`)은 후속 명령 칸이 남아서 `NOT_YET_A_COMMAND` 1줄로 유지해요(서버 REST와 사람용 MCP `oort_me_work_close`는 이미 열려 있어요).
- **목록 조회(L15 `GET …/work-items`, `oort work list`) 한정 채널 규칙**([업무 목록 경로](../../server-rust/bins/momo-server/src/routes/work_item_list.rs)): 보관되지 않은 집 채널의 활성 멤버(`VISIBLE_ITEM`) 위에 도메인 SQL 인자(`$8::uuid[]`, `w.home_channel_id = ANY($8)`)로 직접 걸어요(후처리 금지). 한정 밖 집 채널 업무는 `workItems`·`counts`(`open`·`done`)·`nextCursor`에서 모두 빠지고, `activity` 점 계산도 한정 안 채널의 run·approval만 봐요. 개발자 연결은 `limit`(1~100)·`cursor`만 받고 거르기 인자(`view`·`assignee`·`channel`·`doer`·`dot`·`group`)는 400으로 거절하며 `pendingHandoff`는 싣지 않아요.
- **단건 조회(L16 `GET …/work-items/{number}`, `oort work get`) 한정 채널 규칙**([업무 경로](../../server-rust/bins/momo-server/src/routes/work_items.rs)): `scoped_item_in_tx`가 `VISIBLE_ITEM`과 `w.home_channel_id = ANY($4)`를 한 번에 검사해요. 한정 밖 집 채널 업무는 없는 번호·멤버가 아닌 비공개 채널·보관된 집 채널과 바이트가 같은 404(`work item not found`, 명령줄 종료 코드 5, 표준출력 0바이트)를 돌려줘 존재를 드러내지 않고, `pendingHandoff`도 싣지 않아요. (참고: L17 만들기도 한정 밖 `homeChannelId`를 `clientRequestId` 조회보다 먼저 같은 404로 닫아요.)

### 선택 단위(7·9)와 `dev:identity` 포함 실제 낱말 수(10·12) 구분

`dev:identity`는 항상 포함되고 관리자 상한으로도 끌 수 없어서 선택 단위에 세지 않아요(D15·D16). 또 「읽기」 1개 선택 단위는 와이어 낱말 3개(`dev:channels:read`·`dev:messages:read`·`dev:inbox:read`)의 묶음이에요.

| 구분 | 사람이 고르는 선택 단위 | `dev:identity` 포함 실제 낱말 수 | 기준 상수 |
|---|---:|---:|---|
| 기본 직접 고르기(업무 제외) | **7개** (읽기 묶음 1 + 보내기·검색·반응·새 DM·읽음·멤버 6) | **10개** (`dev:identity` 1 + 읽기 3 + 추가 6) | `DEV_SCOPE_GROUPS_BASE` / `DEV_BASE_SCOPES` · `CLI_SCOPES` |
| 업무 포함 직접 고르기 | **9개** (위 7 + 업무 보기 + 업무 만들기·닫기) | **12개** (위 10 + `dev:work:read`·`dev:work:write`) | `DEV_SCOPE_GROUPS_WITH_WORK` / `DEV_SCOPES` · `DEV_ALL_KNOWN_SCOPES` |
| PR #7846 명령줄 로그인 요청 | 업무 보기까지 8단위(읽기 묶음 포함) | **11개** (`dev:work:write` 1개 제외) | PR #7846 `REQUESTED_SCOPES` |
| 현재 `track/engine` 명령줄 로그인 요청 | 9단위 전부 | **12개** (`DEV_SCOPES`와 동일) | 현재 `REQUESTED_SCOPES` |
| #8191 뒤 직접 고르기 | **10개** (위 9 + 업무 진행하고 넘기기) | **13개** (위 12 + `dev:work:report`, `dev:work:read`가 함께 있어야 함) | `DEV_SCOPE_GROUPS_WITH_WORK` / `DEV_SCOPES` · `DEV_ALL_KNOWN_SCOPES` |
| 현재 `track/uxui` 명령줄 로그인 요청 | 2단위(읽기·보내기) | **5개** (`dev:identity` + L3~L7) | `track/uxui` `REQUESTED_SCOPES` |

### D19 경계 대조 (게스트 · 회수 · 보관 · 비공개 밖 · 같은 요청 재시도)

| 경계 | ADR-0216 D19 계약 | 서버·명령줄 실제 결과 (`work_items.rs` · `server_e2e_pg.rs` · `cli_process.rs`) |
|---|---|---|
| 게스트 (`role = 'guest'`) | 역할 상한은 읽기 4개뿐. 업무 읽기·쓰기 모두 발급·사용 불가, 멤버→게스트 강등 시 다음 요청부터 즉시 차단(D19·D29) | `work list`·`work get`·`work create` 모두 HTTP 403 `dev_scope_denied`(명령줄 종료 코드 4, 표준출력 0바이트, 행·번호 증가 0). 일반 채널 읽기는 유지. `work_session` 둘째 겹도 게스트 차단 |
| 회수 (토큰 폐기 · 로그아웃) | 폐기 즉시 반영, 만료·폐기·없는 토큰은 같은 401(D2·D7) | 회수된 카드·로그아웃 토큰으로 `work list`·`work get`·`work create`(같은 `clientRequestId` 재시도 포함) 호출 시 HTTP 401(명령줄 종료 코드 3, 표준출력 0바이트, 기존 제목·id·토큰 비노출) |
| 보관된 집 채널 | `channel.archived_at IS NULL`인 집 채널만 가시(`VISIBLE_ITEM`) | `work list` 목록·개수에서 제외; `work get`·`work create`는 없는 번호·채널과 바이트가 같은 HTTP 404(명령줄 종료 코드 5, 표준출력 0바이트) |
| 비공개 채널 밖 · 한정 채널 밖 | 미참여 비공개 채널과 토큰 채널 한정 밖 집 채널은 없는 대상과 같은 404(D18·D19) | `work list` 목록·개수·커서에서 제외; `work get`·`work create`는 없는 대상과 바이트가 같은 HTTP 404(종료 코드 5, 표준출력 0바이트). `work create`는 `clientRequestId` 조회보다 한정 검사를 먼저 수행 |
| 같은 요청 재시도 | 조회는 읽기 전용 멱등; 만들기는 `clientRequestId`로 같은 `{title, homeChannelId}` 1회만 생성·다른 본문 409; 닫기는 두 번째 409 | `work get` 두 번 호출 시 `GET …/work-items/{number}`만 2회(목록·쓰기 0회)로 같은 JSON 응답. `work create` 동시·재시도는 같은 `id`·`number` 반환(행·번호 +1만), 같은 키 다른 제목·채널은 409(종료 코드 1, 표준출력 0바이트), 5xx·429 때 `--client-request-id` 안내 출력. `POST …/close`는 서버·MCP에서 두 번째 409(명령줄은 미연결) |

### 서버 지원 · 화면 노출 · 배포 여부 분리

| 층위 | 현행 상태 (두 트랙 공용 코어·화면 기준) | 확인 근거 |
|---|---|---|
| 서버 지원 | REST `DEV_ROUTE_TABLE` 19경로·`DEV_SCOPES` 12범위·`openapi.yaml`·사람용 MCP 15도구 모두 지원(양 트랙 공통). 단 브라우저 로그인 `MOMO_DEV_LOGIN_OAUTH_ENABLED`는 기본 꺼짐 | `dev_token.rs`, `human.rs`, `dev_access_policy_gates.rs`, `config.rs` |
| 화면 노출 | [새 연결 폼](../../clients/web/src/features/settings/DevAccessCreateForm.tsx)은 아직 프리셋 2개(5범위)·도구 3개(`DEV_TOOL_CHOICES`)만 노출(업무 발급 0건). [로그인 동의](../../packages/momo-core/src/features/cliLogin/consent.ts)는 `CLI_SCOPES` 10개(직접 고르기 7개)까지만 승인 가능하고 업무 2개(`CLI_WORK_SCOPES`)는 `pre-contract` 잠금(승인 0건). [연결 모델](../../packages/momo-core/src/features/auth/devAccessModel.ts)은 12개 이름·`cappedScopes` 라벨 해석과 7·9 묶음 상수를 보유. 웹·폰 업무 상세의 `createdVia = "dev"` 표식은 합류됐으나 업무 화면 진입은 [업무 표시 스위치](../../packages/momo-core/src/features/workItems/model.ts) `WORK_ITEMS_LEDGER_ENABLED = false`로 숨김. S9 명령줄 안내는 `OORT_CLI_VERIFIED = false`로 숨김 | `devAccess.ts`, `devAccessModel.ts`, `consent.ts`, `DevAccessCreateForm.tsx`, `workItems/model.ts` |
| 배포 여부 | `oort` 바이너리는 저장소 소스(`server-rust/bins/oort-cli`)만 있고 맥 앱 동봉·팀 배포(M7-I)·공개 배포(M7-S) 모두 **미배포**(`OORT_CLI_VERIFIED = false`). 운영 서버의 `MOMO_DEV_LOGIN_OAUTH_ENABLED` 켜기 여부는 운영 결정 영역으로 미확인 | `devAccessModel.ts`, ADR-0216 D11·D27 |

- 실자격이 든 명령 예시는 **0개**예요. 명령줄 호출 형태는 자리표만 써요(`oort work list`, `oort work get <번호>`, `oort work create <채널> <제목>`).
- 상단 S1~S15 표는 #7450 당시 기록으로 두고, 현행에서는 S8(직접 고르기 7개 합류·업무 2개 `pre-contract` 잠금)과 S11(`createdVia` 서버·웹 상세 합류·`WORK_ITEMS_LEDGER_ENABLED = false` 숨김)의 코드 진척이 반영됐으며 S1(프리셋 2개)과 S9(`OORT_CLI_VERIFIED = false`)는 아직 대기 상태예요.
