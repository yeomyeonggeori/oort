# ADR-0161 — 워크스페이스 레일: 멀티 워크스페이스 멤버십 표면·아바타 미디어·세션 전환

- Status: **Accepted** (기안 2026-08-10 Fable/W-QA5 · 성재 승인 2026-08-10 검수 배치 2)
- Date: 2026-08-10
- 관련: **ADR-0117**(멀티 워크스페이스 생성·멤버십·권한 — 본 ADR의 기반. D5-A/D1-A를 **재개봉하지 않는다**) · ADR-0128(멤버십·권한 수명주기 — self-leave 경계) · **ADR-0151**(첨부 v0 Drive 계약 — 아바타 미디어가 재사용하는 전송 프리미티브) · ADR-0121(셀프호스팅 온보딩 — 초대 관통) · 편성 `docs/planning/2026-08-10-desktop-qa-feedback-batch1.md`(웨이브 C #4) · 패킷 `docs/planning/handoffs/2026-08-10-qa-batch1-packet.md`(W-QA5) · 구현 계획 `docs/planning/handoffs/2026-08-10-workspace-rail-qa5-packet.md`
- 발단: 성재 데스크탑 검수(oort.app) #4 — 「워크스페이스 레일(디스코드형)」. 조사 판정: **멀티 워크스페이스가 세션·데이터·API 전부 미완**(ADR-0117 미실현). 레일이 현재 그리는 "데" 글자는 워크스페이스가 아니라 **로그인 사용자 이름 첫 글자**다(prop 오배선). 목록·나가기·이미지 업로드 API와 워크스페이스 아바타 필드가 전무하다.

## Context (실측)

레일은 UI 리팩터링이 아니라 **표면 세 개가 통째로 없는 상태**다. 근거를 층별로 고정한다.

1. **스키마 — 아바타 컬럼 0, 멤버십은 채널 스코프**.
   - `workspace(id, slug, name, settings jsonb, created_at, updated_at, deleted_at)` (`schema_v0.sql:28-37`) — **아바타/로고 컬럼 없음**. `settings jsonb`는 있으나 이미지 바이트를 담을 곳은 아니다.
   - `member.avatar_url text`는 있으나(`schema_v0.sql:52`) **바 컬럼일 뿐 업로드 경로가 0**이다(아래 2). 워크스페이스 아바타에 재사용할 것이 아니다.
   - `membership`은 **per-channel**이다(`channel_id NOT NULL`, `UNIQUE(channel_id, member_id)`, `schema_v0.sql:122-134`). "이 사람이 이 워크스페이스에 소속인가"는 별도 테이블이 아니라 **그 `workspace_id`의 `human`+`member` 행 존재**로 표현된다. `human`은 `UNIQUE(workspace_id, email)`(`schema_v0.sql:69`) — 같은 이메일이 워크스페이스마다 **별도 human 행**을 갖는다(= ADR-0117 D5-A).
2. **API — 읽기/생성만, 목록·나가기·미디어 전무**.
   - `GET /v1/workspaces/{ws}` **존재**(`routes::workspaces::get`) — `WorkspaceDto{ id, slug, name, updatedAtMs }` 반환. 설정 패널의 첫 읽기이며 클라 래퍼 `fetchWorkspace`(`packages/momo-core/src/features/settings/api.ts:446`)가 이미 쓴다.
   - `POST /v1/workspaces` **존재**(`routes::workspaces::create`) — **operator-gated**(`require_instance_operator`, MOMO-583/`PLATFORM_ADMIN_EMAILS`). 생성자=owner 시딩+`#general`. 클라 래퍼 `createWorkspace`(`api.ts:436`).
   - **`PATCH /v1/workspaces/{ws}`(rename) 없음**(라우트 주석이 "open"으로 명기). **워크스페이스 목록·나가기·이미지 업로드 라우트 전무.**
   - 첨부 3경로(ADR-0151: `attachments/uploads`·`/complete`·`/content`)가 **유일한 Drive 미디어 경로**이고, 그 계약은 채널·메시지 바인딩이며 에이전트·아바타 바인딩이 없다.
3. **클라 — 워크스페이스명 필드 자체가 세션에 없다**.
   - `LoginResponse`는 `{ accessToken, refreshToken, member, realtimeWebSocketUrl }`뿐(`packages/momo-core/src/lib/api.ts:48`) — **workspaceName 없음**.
   - `WorkspaceRail`은 `workspaceName` prop에 **`selfName`(사용자 표시명)** 을 받아 첫 글자를 그린다(`Sidebar.tsx:287`가 `workspaceName={selfName}`, `selfName`은 `:137`의 사용자 displayName). 이니셜이 사용자 이름인 근본 원인이 이 오배선이다.
   - `WorkspaceRail.tsx:8` 주석이 스스로 명시한다: 스위처 메뉴는 *"multi-workspace lands (ADR-0117)"* 때 온다. `[+]`는 `<Link to="/settings">`(`:52`) — 생성이 아니라 설정 페이지로 간다.
4. **세션 — 워크스페이스간 principal 링크가 없다(D5-A의 직접 귀결)**.
   - 로그인은 워크스페이스 바인딩(`{email, password, workspace}`), refresh 토큰 1개 회전(`clients/web/src/app/session.tsx`, 데스크탑은 키체인 `session.keychain.test.ts`).
   - D5-A라 **크로스-워크스페이스 principal이 없다** → "내 워크스페이스 목록"을 서버에서 키로 잡을 수단이 없다. 이메일 문자열로 테넌트를 가로질러 조인하면 (a) RLS 격리를 깨고 (b) 그것이 바로 ADR-0117이 **공개 단계로 예약한 D5-B(전역 identity)** 다.

즉 "N:M 멤버십"은 스키마상 **이미 성립**하지만(같은 이메일의 여러 테넌트 행), 그 N을 **하나의 화면으로 모으는 표면**과 **아바타 미디어 경로**가 통째로 비어 있다. 이 ADR은 그 빈 표면을 채우되, 0117이 고정한 계정 모델을 재설계하지 않는다.

## 결정 항목 (Proposed — 성재 결정 대기)

### D1. 증보 vs 신규 → **신규 ADR(본 문서)**
- ADR-0117은 **Accepted**이고 D5-A(테넌트별 독립 계정)·D1-A(운영자 생성)를 정본으로 고정했다. 본 ADR은 그 위에 **표면 세 개**(멤버십 조회/나가기·아바타 미디어·세션 전환)를 얹으며 0117의 결정을 **재개봉하지 않는다**.
- 신규로 가는 이유: ① 아바타는 **미디어/저장 경계**(ADR-0151 관할)라 0117의 "생성·멤버십·권한" 제목 밖이다. ② **Proposed 절을 Accepted 문서에 끼우면 문서 상태가 혼합**된다(거버넌스 냄새 — 0117의 증보 1·2는 이미 성재 Accepted 상태로 추가됐다). ③ 0117이 이미 파생 후보 **W-4(클라 다중 워크스페이스 전환 UX)** 를 예약했고, 본 ADR이 그것을 **실현**하면서 W-4가 함의했으나 0117이 명세하지 않은 서버 경계(self-leave·아바타)를 명문화한다.

### D2. 멤버십 N:M 모델 → **D5-A 유지, N:M은 "테넌트별 독립 계정"으로 이미 성립**
- 사용자↔워크스페이스 N:M은 스키마상 이미 가능하다(같은 이메일의 `human` 행이 워크스페이스마다, Context 1). **멤버십 스키마 재설계 없음.**
- 크로스-워크스페이스 링크(전역 principal)는 **D5-B로 여전히 예약**. 본 ADR은 그 위에 표면만 얹는다.
- 내부 테스트 지평에서 "한 사람의 N 워크스페이스"는 **서버 조인이 아니라 클라가 보유한 세션 집합**으로 표현된다(D3·D6). 이것이 0117 Consequences가 예고한 "전환 UX가 계정 추가에 가까움"의 구체 형태다.

### D3. 목록(list) → **두 지평: 내부=클라 세션 집합 / 공개=서버 API 예약**
- **내부(D5-A, 지금)**: `GET /v1/me/workspaces`는 **불가**(전역 principal 부재, Context 4). 목록 = **로컬 저장된 워크스페이스별 세션**(refresh 토큰 + 캐시된 `WorkspaceDto`) 열거. 레일은 이 로컬 집합을 렌더하고, 각 타일의 이름·아바타는 그 세션의 캐시된 `GET /v1/workspaces/{ws}` 응답으로 채운다. **서버 신규 라우트 0.**
- **공개(D5-B, 예약)**: 전역 identity가 서면 `GET /v1/me/workspaces`(principal의 membership 다건)가 서버 목록의 정본이 된다. **본 ADR은 이 라우트의 형상을 예약만 하고 발주하지 않는다** — D5-B 승격과 반드시 동반한다.
- **권고**: 내부=클라 세션 집합(서버 구현 0). 이것이 0117 W-4의 최소 실현이다.

### D4. 나가기(leave) → **self-leave 신규 API, owner 가드**
- 신규 **`DELETE /v1/workspaces/{ws}/members/me`**(자기 워크스페이스 멤버십 종료 — 그 워크스페이스의 모든 `membership.left_at` 세팅 + `member` 소프트 상태 전이). ADR-0128 수명주기 경계를 따른다.
- **owner 가드(0117 D3 매트릭스)**: 오너십 이전은 owner-only 명시 행위다. **마지막 owner는 나갈 수 없다**(이전 없이 워크스페이스를 고아로 만들지 않는다). owner가 나가려면 먼저 이전. 계약: 마지막 owner의 self-leave = **409**(전제 위반), 비멤버 = 403/404(0117 라우트의 403↔404 계약 준수).
- **D5-A 귀결**: 나가기 = 서버 멤버십 종료 **+ 로컬 세션 파기**(그 워크스페이스 세션이 레일에서 사라진다). 재진입은 재초대(자격이 테넌트별이므로).
- **혼동 금지**: 채널 나가기(`removeChannelMember`, W-QA3 #3)는 **채널 스코프**다 — 워크스페이스 나가기는 상위 개념. 두 메뉴가 같은 "나가기" 어휘를 쓰지 않게 카피를 구분한다(§UX bible P-copy).

### D5. 워크스페이스 아바타 → **신규 미디어 경로. ADR-0151 전송 프리미티브 재사용, 바인딩·읽기 범위는 별개**
- **저장**: 스키마에 워크스페이스 아바타 참조 신설(`workspace.avatar_media_id uuid` 또는 `settings.avatar` 확장 — 티켓에서 확정, 권고는 전용 컬럼). `member.avatar_url`(바 문자열)은 **재사용하지 않는다**.
- **업로드 = ADR-0151 비대칭 계약 재사용**: *"바이트는 Drive로 우회, 접근은 인가 프록시"*. workspace-scoped resumable 업로드(`POST /v1/workspaces/{ws}/avatar/uploads`) → `complete`(mime·크기 서버 검증, 0151 스펙 값 유지) → 워크스페이스 행에 바인딩. **두 번째 저장 백엔드를 만들지 않는다** — S3 호환(MinIO)은 ADR-0151이 v1로 유보했고 여기서 **재개봉하지 않는다**.
- **읽기 범위가 첨부와 다르다(핵심 차이)**: 첨부 `content`는 채널 멤버십 인가(0151 D3). 아바타는 **워크스페이스 멤버 누구나** 상시 렌더(레일) → 더 넓은 스코프. 그리고 첨부는 상시 프록시라 무겁지만, 아바타는 **immutable content-hash URL로 캐시 가능**(교체 시 hash가 바뀜). content 경로는 캐시 헤더를 실을 수 있게 설계한다.
- **가변/교체 시맨틱**: 첨부는 immutable(메시지 바인딩). 아바타는 **워크스페이스당 1개 가변**(교체 시 이전 미디어 회수 — Drive 정리 후속).
- **조인 프리뷰(결정 필요)**: 초대 수락 전(비멤버) 아바타·이름 노출 여부. 권고: **초대 링크 소지자에게 이름+아바타 프리뷰 허용**(디스코드 선례 — "이 서버에 참가하시겠습니까"에 아바타가 뜬다). 프리뷰 전용 얕은 읽기 경로를 D3의 조인 흐름과 함께 설계.
- **인가(누가 설정하나)**: 0117 D3 — 워크스페이스 설정 write는 owner(권고) 또는 owner/admin. 아바타 설정 = 설정 write. **에이전트 제외**(0151 v0 사람만 업로드와 일관).

### D6. 세션 전환(switch) → **D5-A 위 클라 세션 스왑, 공개=전역 토큰 예약**
- 각 워크스페이스 세션 = **워크스페이스 바인딩 토큰 쌍**(access memory-only + refresh). 전환 = 활성 세션 스왑 + realtime 핸들 재수립(셸이 세션당 rail 1개 소유, `session.tsx` 머리말) + API base 재스코프. **새 워크스페이스 진입 = 로그인/초대 관통**(자격이 테넌트별).
- **저장·프라이버시**: refresh 토큰 **다건**을 안전 저장(데스크탑 키체인 — `session.keychain` 선례). 로그아웃/기기 초기화는 **전 세션 일괄 파기**(현 `signOut`의 draft 일괄 삭제와 동형 규율).
- **공개(D5-B, 예약)**: 전역 토큰 1개로 **재로그인 없는 즉시 전환**. D5-B 승격과 동반.

**증보 포인터(2026-11-30, #4287).** D3·D6의 구현 계약(계정 = 서버 주소·워크스페이스·멤버, 칸마다의 저장, 전환 에포크, 캐시 격리)은 [ADR-0227](0227-multi-workspace-account-set.md)(Proposed)이 정한다. 그 문서가 Accepted되면 위 「로그아웃/기기 초기화는 전 세션 일괄 파기」는 두 줄(「○○에서 로그아웃」 · 「모든 워크스페이스에서 로그아웃」)로 갈린다(ADR-0227 D7). Accepted 전에는 위 본문이 현행이다. 본문은 바꾸지 않았다.

## Slack·업계 비교

Slack의 워크스페이스 스위처도 초기엔 **계정별 독립 세션**(각 워크스페이스 재로그인)이었고, 하나의 이메일이 여러 워크스페이스를 갖는 전역 계정으로 수렴하면서 즉시 전환 레일이 됐다. 디스코드는 처음부터 전역 계정(길드 membership 다건)이라 레일이 즉시 전환이다. **우리의 D5-A는 Slack의 초기 지점과 정확히 같고, D5-B 승격이 디스코드/현대 Slack 지점이다** — 레일의 "디스코드형" 외형은 4a로 낼 수 있지만 "디스코드형 즉시 전환"은 D5-B가 필요하다는 것을 이 ADR이 정직하게 분리한다. 아바타는 양대 서비스 모두 "바이트 우회 + immutable content-hash 캐시"로 수렴했고, 우리도 0151의 비대칭을 아바타로 확장하되 **읽기 스코프만 넓힌다**(레일 상시 렌더라 채널 인가보다 넓음).

## Consequences

- (+) **4a(즉시 프론트)가 ADR 없이 가능**: 이름 표시는 기존 `fetchWorkspace` GET 재사용, `[+]`는 생성 진입점 정정, 현재/호버 구분은 순수 스타일. 스크린샷 개선 상당수가 Accepted를 기다리지 않고 해소된다(별도 구현 패킷).
- (+) 4b 서버 경계(self-leave·아바타)가 **명시 계약**으로 고정 — Accepted 후 엔진 워커 발주 가능.
- (−) **D5-A 유지 = 전환이 "재로그인/세션 추가"** 라 디스코드 즉시 전환 대비 투박하다. 진짜 즉시 전환은 D5-B(전역 identity) 승격이 필요 — 공개 단계 부담(0117 Consequences의 부담을 승계).
- (−) 아바타로 **Drive가 또 하나의 미디어 경로**가 되어 장애 도메인이 넓어진다(0151 Consequences 연장). content-hash 캐시로 읽기 부하는 완화.
- 예약(D5-B 동반): `GET /v1/me/workspaces` 서버 목록 · 전역 토큰 즉시 전환 · 조인 프리뷰 정책 확정.

## 파생 배치 후보 (Accepted 후)

| 후보 | 내용 | 트랙 | 의존 | ADR 필요 |
|---|---|---|:-:|:-:|
| **4a** | prop 정정(워크스페이스명 실제 표시, 기존 GET 재사용) + `[+]` 실제 생성/참여 진입 + 현재/호버 pill 구분 | UXUI | 없음 | **불요**(지금 발사 가능) |
| 4b-1 | `DELETE /v1/workspaces/{ws}/members/me`(self-leave, 마지막 owner 409 가드) | 엔진 | D4 | 본 ADR |
| 4b-2 | 워크스페이스 아바타: 스키마 컬럼 + resumable 업로드/complete + content(캐시) + owner/admin 인가 + 교체 회수 | 엔진 | D5 | 본 ADR |
| 4b-3 | 클라 세션 집합 저장(refresh 다건 키체인) + 레일 목록/전환 UX | UXUI | D6 | 본 ADR |
| 4b-4(예약) | `GET /v1/me/workspaces` 서버 목록 + 전역 토큰 즉시 전환 | — | D5-B(공개) | **별도 ADR**(D5-B 승격) |

> 번호 조율: 병렬 배치 W-QA4(사용자 presence)가 **ADR-0160**을 claim(예약), 본 워크스페이스 레일이 **0161**. 두 워커가 origin/track/engine에서 병렬 진행하므로 충돌 회피를 위해 미리 분리했다.

## 증보 1 (2026-10-01) — 멤버 아바타(내 프로필 사진) 업로드

- Status: **Accepted** (성재 요청 2026-10-01, 데스크탑 0.1.15 스크린샷 피드백)
- 결재 인용: 「프로필 사진 변경도 가능해야하는데, 그 부분도 가능하게 하고」 (이슈 #3277)
- 발단: 위 Context 1·2가 못 박은 대로 `member.avatar_url`은 바 컬럼이고 업로드 경로가 0이었다. D5는 **워크스페이스** 아바타만 열었고(`workspace.avatar_media_id`, 067), 사람의 아바타는 의도적으로 열지 않았다. 이 증보가 D5의 경로를 **멤버**로 확장한다. D5의 결정(0151 비대칭·Drive 단일 백엔드·immutable 캐시)은 재개봉하지 않는다.

### D-M1. 저장 → 새 테이블 + 새 포인터, `avatar_url`은 재사용하지 않는다
- 마이그레이션 **111** `member_avatar_media`(067의 모양: `pending → complete | failed`, `drive_file_id`, RLS **FORCE** + `ws_isolation`) + `member.avatar_media_id uuid`.
- 포인터는 **복합 FK** `(avatar_media_id, id) → member_avatar_media (id, member_id)`(`ON DELETE SET NULL (avatar_media_id)`)다. 즉 **다른 멤버가 올린 미디어를 가리키는 포인터는 스키마상 표현 불가**다 — self-only가 라우트 가드 한 줄에만 걸리지 않는다(방어 2중).
- `member.avatar_url`(001)은 **그대로 둔다**(삭제·재정의 없음).

### D-M2. 쓰기 = 본인만, 사람만
- 쓰기 경로는 전부 `/members/me/…`다. `{member}`가 경로에 없으므로 남의 사진을 바꾸는 요청은 만들 수조차 없다(`sidebar_prefs`·`password`와 같은 규율). `complete`는 `(media id, 호출자)`로 행을 찾으므로 남이 연 업로드는 **404**로 보인다.
- **에이전트는 인간 아바타를 바꿀 수 없고, 자기 것도 이 버전에서는 못 바꾼다**: 핸들러 `require_human` + 에이전트 bearer 허용 목록에 이 경로가 없다(DB 조회 전 403). 활성 워크스페이스 멤버여야 한다.
- 워크스페이스 아바타(owner/admin 게이트)와 달리 **역할 게이트는 없다** — 프로필 사진은 설정 write가 아니라 자기 프로필이다.

### D-M3. 업로드 계약 = 0151 비대칭 + D5 패턴 그대로, 검증은 더 엄격
- `POST …/members/me/avatar/uploads`(Drive resumable 세션; 세션 → 행 순서) → 클라가 Drive capability URL로 PUT → `POST …/members/me/avatar/{id}/complete` → `DELETE …/members/me/avatar`(제거).
- **크기**: 1 B ~ **5 MiB**(D5·067과 동일, 0151의 100 MB는 첨부용). 초과·0은 413.
- **mime = 허용 목록 `image/png`·`image/jpeg`·`image/webp`·`image/gif`** (D5의 `image/*`보다 좁다). **SVG 거절**: 스크립트를 품을 수 있는 문서를 이 오리진에서 인라인 서빙하지 않는다. DB CHECK가 같은 목록을 든다.
- **서버 측 MIME 스니핑**: `complete`가 Drive 메타(크기·mime·file id)에 더해 **파일 첫 12바이트의 매직 넘버**를 읽어 선언 mime과 대조한다(선언·Drive 보고 mime은 둘 다 클라가 정한 값). 어긋나면 행을 `failed`로 커밋하고 409 — 아바타는 되지 않는다.
- **디코드 폭탄 방어(PR 보안 리뷰 M-1)**: `complete`가 같은 prefix 읽기(최대 256 KiB)에서 **헤더 바이트로 픽셀 크기**를 파싱한다 — PNG `IHDR`, GIF 논리 화면, WebP `VP8`/`VP8L`/`VP8X`, JPEG의 첫 SOFn(EXIF·ICC 세그먼트 뒤여도 순회). **가로 또는 세로가 4096 초과, 0, 또는 읽을 수 없으면** 행을 `failed`로 커밋하고 **422**(5 MiB 파일이 디코드 시 수 GB가 되는 경우를 막는다). GIF **프레임 수**는 파일 전체 순회가 필요해 검사하지 않는다 — 5 MiB 상한이 프레임 수를 묶고, 필요하면 후속 증보.
- **남용 브레이크(M-2)**: 인증된 경로 앞에는 per-member 한도기가 없으므로(per-IP 한도기는 join/claim·업로드 capability용) **상태와 무관하게(`pending`·`failed`·`complete` 전부) 시간당 20 세션**을 넘으면 429. 한도 검사와 행 INSERT를 **한 트랜잭션에서 호출자의 `member` 행 잠금(`FOR UPDATE`) 뒤에 직렬화**하므로 동시 폭주도 20을 넘지 못한다. 행은 먼저 `failed` 예약으로 쓰이고(Drive 파일 없이 허용되는 유일한 상태) Drive 세션이 성공하면 `pending`으로 승격된다 — Drive 호출이 실패해도 예약은 한도에 계산되고 회수할 Drive 객체는 없다. 전용 한도기가 서면 그쪽으로 옮긴다.

### D-M4. 레거시 `avatar_url` → **남기고, 업로드가 있으면 업로드가 이긴다**
- 모든 멤버 DTO가 노출하는 해석된 `avatarUrl` = `avatar_media_id`가 있으면 버전 붙은 content 경로, 없으면 `member.avatar_url`(있다면 그대로), 없으면 생략(이니셜).
- 제거(`DELETE`)는 포인터만 지운다 → 레거시 값이 있으면 그리로 되돌아간다. 레거시 컬럼에 쓰는 경로는 계속 없다. 현재 이 DTO는 `RosterMemberDto`(`GET …/roster`) 하나다.

### D-M2b. 게스트도 자기 사진은 바꾼다(L-3)
- `guest` 역할도 **자기** 아바타를 올리고 지울 수 있다 — 「모두가 자기 사진은 바꿀 수 있다」가 의도다(역할 게이트 없음, D-M2). 게스트는 여전히 남의 업로드를 완료할 수 없다(404). 읽기 범위(D-M5)도 활성 멤버 전부라 게스트가 읽는 것은 기존 결정 그대로다.

### D-M5. 읽기 = 같은 워크스페이스의 활성 멤버 누구나
- `GET …/members/{member}/avatar/content` — 아바타는 타임라인·로스터·멘션·스레드 어디서나 그려지므로 채널이 아니라 **워크스페이스** 스코프(D5와 같은 결정). 다른 워크스페이스는 403(스코프 불일치), 아바타가 없거나 탈퇴한 멤버는 404.
- 응답: 저장된(허용 목록의) mime, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, max-age=31536000, immutable`.
- **버전 토큰 검증(L-1)**: `?v`가 **현재** `avatar_media_id`와 다르면(낡았거나 위조·쓰레기) **404** — 어제의 URL 키로 오늘의 바이트가 1년 캐시되는 일이 없다. `v`가 **없으면** 서빙은 하되 `Cache-Control: private, no-cache`(재검증, 1년 캐시 아님).
- **immutable 버전 토큰**: D5의 「content-hash URL」은 구현상 **미디어 id(UUIDv7) 토큰** `?v={media}`다 — 교체마다 새 행이므로 URL이 바뀌고 캐시는 낡지 않는다(내용 해시가 아니다; 같은 사진을 다시 올리면 URL이 바뀌어도 무해). 이 서버는 `<img src>`로 베어러를 못 싣는 점이 워크스페이스 아바타와 같아, 클라는 `fetch`+Blob(`fetchMemberAvatar`)으로 받는다.

### D-M6. 교체·제거·회수
- **이미 완료된 미디어의 재 `complete`(L-4)**: 그 미디어가 **여전히 현재 아바타면 200(멱등)**, 그 뒤 교체·제거되어 현재가 아니면 **409** — 오래된 사진으로 조용히 되돌리지 않는다(되돌리려면 다시 업로드). 재포인트 방식은 택하지 않는다.
- 교체 = 새 완료 행으로 포인터 이동, 제거 = 포인터 NULL(멱등 204, 두 번째 호출은 감사 행 없음). 이전 미디어의 Drive 회수는 D5와 같은 **후속 잡**(→ 증보 2).
- 감사: `member.avatar_upload_started` · `member.avatar_updated` · `member.avatar_upload_failed` · `member.avatar_removed`.
- 실시간 브로드캐스트(outbox)는 이 증보에 없다: 다른 클라는 다음 roster 읽기에서 새 `?v=`를 받는다. 즉시 반영이 필요하면 `member.renamed`와 같은 모양의 별도 증보.

### 클라이언트 주의(L-2)
- 레거시 `member.avatar_url`(D-M4)은 **임의 문자열**이 될 수 있다(과거 시드·외부 값). 클라이언트는 이를 `<img>`로 그릴 때 **`referrerpolicy="no-referrer"`** 를 붙여 Referer로 워크스페이스 URL이 새지 않게 한다(웹 PR의 몫). 업로드 아바타(same-origin 경로)는 베어러 `fetch`+Blob 경로를 쓴다.

### 범위 밖
에이전트 아바타 업로드, 이전 미디어 Drive 회수 잡, 크롭·리사이즈(클라가 5 MiB 안으로 만든다), 실시간 전파, 레거시 `avatar_url` 정리·이전, **GIF 프레임 수 상한**, **교체·제거·실패한 Drive 객체 회수 잡(→ 증보 2, #3284)**.

## 증보 2 (2026-10-02) — 아바타 Drive 객체 회수 잡 (#3284)

D5·증보 1이 「후속 잡」으로 미룬 회수를 구현한다. 경계가 바뀌는 곳만 적는다.

- **`DriveArchive::delete_file` 추가.** `momo-drive`의 「No delete」를 뒤집는다. 호출자는 이 잡 하나뿐이다(라우트 핸들러는 부르지 않는다). **멱등**: 이미 없는 객체(Drive 404/410)는 성공. Google 구현은 삭제 전에 파일이 **이 아카이브의 공유 드라이브 소속**인지 확인하고, 아니면 `AccessDenied`로 지우지 않는다(저장된 id는 문자열일 뿐이다).
- **자리**: `momo-notifier`의 sweep(huddle sweep과 같은 두 풀 모양). 후보 읽기는 기존 BYPASSRLS notifier 풀(읽기 전용, id만), **모든 쓰기는 RLS-bound `momo_app` 풀**의 행당 테넌트 트랜잭션(`SET LOCAL app.workspace_id`)이다 — 새 BYPASSRLS 쓰기 경로 없음, 풀이 BYPASSRLS면 거절. 이로써 notifier가 Drive 서비스계정 **키 경로**를 갖게 된다(Google 백엔드일 때만; ADR-0004 — 키는 경로이지 값이 아니고 로그에 나오지 않는다).
- **후보**: `drive_file_id`가 있고 아직 해소되지 않은 행 중 ① 어떤 멤버/워크스페이스도 가리키지 않는 `complete`(교체·제거), ② `failed`, ③ `pending`이면서 `PENDING_TTL`(24 h, 업로드 캐퍼빌리티 1 h보다 길다) 경과. Drive 파일 없는 `failed` 예약 행은 대상이 아니다.
- **현재 아바타는 지우지 않는다**: 행 `FOR UPDATE` → (새 문장으로) 포인터 확인 → Drive 삭제 → 표식, 한 트랜잭션. 동시 `complete`/교체는 행 잠금(FK key-share 포함)에서 기다리고, 이긴 쪽이 다른 쪽에 보인다. `pending`이 회수되면 `failed`로 바꿔 늦은 `complete`가 죽은 파일을 가리키지 못하게 한다.
- **행은 지우지 않고 표식(`drive_reclaimed_at`, migration 112)**: `member.avatar_media_id`가 `ON DELETE SET NULL`이라 행 삭제가 경합 시 현재 아바타를 조용히 비울 수 있고, 업로드 상한(시간당 N회)이 최근 행을 센다. 표식은 「해소」(삭제·이미 없음·**영구 거절**)다. 영구 거절(공유 드라이브 밖/잘못된 id)도 표식을 써 재시도 굶김을 막고, 감사 행의 `refused`로 드러난다.
- **감사·로그**: 워크스페이스당 틱 요약 1행 `avatar.drive_reclaimed`(행위자 NULL, 개수만 — 파일명·Drive id·멤버 id 없음). 한 틱은 테이블당 `batch`(기본 50)행, Drive 호출당 30 s 상한, 기본 주기 10분.
- **범위(미해결)**: Google Drive 백엔드만. `local`(self-host·현 oort-team)·`stub`은 api 프로세스/볼륨 안에 있어 notifier가 안전하게 열 수 없다(`LocalDriveArchive::open`은 열 때 대기 세션을 지운다) — api 프로세스 안의 잡 또는 definer 읽기 함수가 필요한 **후속 결정**. 멤버·워크스페이스 행의 CASCADE 삭제로 사라진 행의 Drive 객체도 이 잡 대상이 아니다.
