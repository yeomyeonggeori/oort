# ADR-0199: 인박스 서버 투영 — 나와 관련된 것을 서버가 기억한다

- Status: **Accepted** (2026-10-11 성재 결재 — 아래 「결재 기록」. 공개 API·DB 계약 추가라 ADR-0100에 따라 이 Accepted가 구현 머지 조건이다)
- Date: 2026-10-11
- Deciders: 성재
- 기안: Opus 5.5 (#3664, #3663 후속)
- 관계: ADR-0109(read-state 커서·개인 채널 전파), ADR-0178(mark-unread, D3 합성 단일점), ADR-0148(인용 답글 = 이름 부르기, 규칙 5), ADR-0124(알림 mute), ADR-0120(push 후보 트리거), ADR-0100(거버넌스)
- 표기: [V] 코드·문서 직접 확인 · **[추정]** 해석 · [확인 필요] 구현 전 사실 확인 · `runtime-unverified` 실행 안 함. 이 ADR은 설계 문서이고 서버 코드·마이그레이션을 바꾸지 않았다.
- 포인터(2026-12-13, #7205): 받은함 항목 꼬리 「· ○○ 님 요청」의 값은 [ADR-0226 증보](0226-structured-refs-and-origin-marker.md) E6이에요 — 받은함 항목에 그 글의 자리표를 싣고, 이름은 화면이 풀기 읽기로 받아요. 받은함 응답에 대신한 사람 id를 새로 싣지 않아요. 본문은 바꾸지 않았어요.
- 증보 3(2026-12-15, #7507, **Accepted**): 읽음 여부를 드러내지 않는 멘션 재알림 기준을 [증보 3](#mention-renotify)에 정한다(2026-12-15 밤 검수 장 Q-1 다 — 이번 승격 시기와 핵심 원칙 owner 승인, API·저장 세부 계약은 이 증보의 구현 규칙; 본문 D1~D8과 ADR-0109 D1~D5는 바꾸지 않는다).
- 증보 4(2026-12-23, #8126, **Accepted**): D7의 `inbox_item.created`가 글을 가리키는 칸 넷(`message_id` · `seq` · `root_id` · `reasons`)을 더 싣고 트랜잭션 끝에서 만들어져요. 본문은 지금처럼 싣지 않아요. [증보 4](#created-signal-points-at-the-message).
- 포인터(2026-12-15, `#7519`, `LA-E0`, **Accepted** 2026-12-15 owner 승인): 내 작업 1개 실시간 표시(iOS Live Activity)는 [ADR-0204 증보 8](0204-phone-notifications-v2.md#live-activity-my-work)이 정한다. `inbox_item`을 쓰거나 읽음 처리하지 않으며, 받은함은 놓친 항목·대기 승인 목록의 정본으로 그대로 유지한다. 본문은 바꾸지 않았다.
- 포인터(2026-12-24, `#8202`, **Accepted**): 나에게 온 업무(맡음 · 되돌아옴 · 들어감)는 `inbox_item`에 넣지 않고 첫 쪽을 읽을 때 셈해요([ADR-0236 증보](0236-projects-and-work-flow.md#work-arrivals)). 「읽음」 길에 프로젝트 id를 보내면 「들어감」 하나가 걷혀요. 본문은 바꾸지 않았어요.

## 맥락

성재 원문: 「마치 메일함이나 알림함처럼 나와 관련된 내용들을 확인할 수 있는 일반적인 인박스의 기능도 필요해」, 「나와 관련된 혹은 내가 봐야했던, 봤던 인박스 내용들이 보여야하는데」.

#3663(PR #3668)이 클라이언트만으로 인박스를 만들었다. `packages/momo-core/src/features/inbox/mailbox.ts`가 이미 있는 읽기 계약 넷(DM 채널 + read-state, `mention_count` 뒤의 멘션, 내 글의 `thread` 롤업, 대기 승인)을 한 모양으로 모은다. 머리말이 한계를 스스로 적었다: 「읽은 멘션·내가 답만 한 스레드·내게 배정된 작업은 서버가 기억하는 사실이 아니다」.

0.1.22 실제 화면(2026-10-11, oort-team 실데이터)에서 인박스에 4일 전 항목 하나만 보였다. #agent-lab에서 @grokbot이 **내 메시지를 인용해 답한 것**(19:07·19:46)이 없다. 성재가 바란 핵심은 둘이다.

1. **내 메시지에 대한 답·인용** — 스레드 밖에서 인용해 답한 것 포함.
2. **읽은 멘션 보존** — 읽어도 목록에서 사라지지 않는다.

### 확인한 서버 사실 [V]

- **인용 답 데이터 모델은 있다.** `message.reply_to_id`(`001_init.sql:176`, 「direct reply target」)와 `root_id`(스레드 소속)는 별개 축이다(ADR-0148, `message.rs:169`). 인용은 id로만 저장되고 본문 스냅샷은 없다.
- **인용은 이미 멘션 경로를 탄다.** `record_mentions_in_tx`(`read_state.rs:566`)가 인용된 메시지의 작성자를 `@handle` 수신자와 같은 집합에 넣어 `message.props.mention_member_ids`(대문자 uuid 토큰)에 쓰고, 커서가 뒤에 있는 수신자의 `read_state.mention_count`를 올린다. 같은 tx다. **읽은 뒤에도 `props.mention_member_ids`는 지워지지 않는다** — 즉 「읽은 멘션」과 「내 글에 대한 인용 답」의 원천 사실은 이미 DB에 있고, 없는 것은 **그것을 멤버별로 나열하는 읽기 경로**다. `mention_count`는 안 읽은 개수일 뿐이고(`record_mentions_in_tx` 문서: 이미 읽은 멤버는 올리지 않음), 목록 API는 없다.
- **멘션 기록이 빠지는 생산자가 있다.** `send_message_in_tx`는 `MentionPolicy::Skip`(`message.rs:739~784`)이다. 에이전트 최종 응답(`momo-agent/src/run.rs`, `reply_to_id` 설정)·승인 카드·work-session 카드·게이트웨이 완료가 이 경로다. 반면 `oort_message_post`(`agent_port_tools.rs:555`)는 `send_message_with_mentions_in_tx`(Record)다. @grokbot의 인용 답이 어느 경로로 나갔는지는 [확인 필요]이지만, **Skip 경로의 인용 답은 어떤 멘션 장부에도 남지 않는다.** 이 ADR의 투영은 생산자별 파싱이 아니라 `message` 행(`reply_to_id`·`root_id`·`props`)에서 파생해서 이 구멍을 닫는다.
- **message INSERT 트리거 선례가 있다.** `push_candidate_enqueue_trg`(`011_push_notifier.sql`)가 「모든 생성 경로를 서버 쓰기 경로 수정 없이 같은 tx에서」 덮는다. 같은 형태가 인박스에도 맞다.
- **스레드 팔로우 모델은 없다.** `thread_follow`류 테이블·ADR 없음(grep). 「팔로우한 스레드」는 새로 정의해야 한다.
- **개인 채널 전파는 있다.** ADR-0109 D3: read-state 변경은 outbox → relay → 같은 멤버의 다른 디바이스 개인 채널.
- 마이그레이션 최신 번호는 `125_subscription_retire.sql`이다. 다음은 126.

## 결재 기록 (2026-10-11, 성재 AskUserQuestion)
- 정본 방식: 「저장해 두기 (Recommended)」 — 쓰기 시 투영 테이블 `inbox_item` (D1).
- 읽음 의미: 「채널→인박스 한 방향 (Recommended)」 (D3).
- 보존: 「읽은 뒤 30일」 — 추천안 90일을 성재가 30일로 바꿨다. 안 읽은 항목은 무기한, 원본 메시지는 지우지 않는다 (D4).
- 항목 범위: 「멘션·답·DM·스레드 (Recommended)」 — 대기 승인은 조회 때 합치고, 배정 작업과 반응은 후속 (D2).

## 결정

### D1. 정본 = 쓰기 시 투영 테이블 `inbox_item`
message INSERT와 같은 tx에서 수신자별 행을 쓴다. **AFTER INSERT 트리거**(`push_candidate` 선례)로 하고, 앱 코드의 생산자별 호출에 의존하지 않는다 — 에이전트·게이트웨이·work-session·REST 어느 경로로 만든 메시지든 같은 규칙으로 걸린다(위 Skip 구멍을 닫는 이유).

- **단일 tx outbox 계약과의 관계**: 계약(`channel_seq 증가 + message INSERT + outbox INSERT` 단일 tx)은 그대로다. 투영 행은 그 tx 안의 **파생 쓰기**일 뿐 새 순서·새 전송 경로를 만들지 않는다. 알림용 실시간 신호(D7)만 같은 tx의 outbox 행으로 나간다. 클라이언트 직접 publish 없음. Postgres가 원본이고 투영은 `message`에서 **재생성 가능한 파생물**이다(D8 backfill이 그 증명).
- 정본은 여전히 `message`다. `inbox_item`이 틀려도 `message`에서 다시 만든다.

### D2. 항목 종류 (v1)
| kind | 수신자 | 생성 조건 |
|---|---|---|
| `mention` | `props.mention_member_ids`의 멤버 | 서버가 기록한 멘션(인용에 의한 것 제외) |
| `reply_to_me` | `reply_to_id`가 가리키는 메시지의 작성자 | 인용 답. **스레드 안팎 불문**, 자기 글 인용 제외 |
| `thread_reply` | 스레드 참여자(루트 작성자 + 그 스레드에 이미 글을 쓴 멤버) | `root_id` 있는 새 답. 이미 `mention`/`reply_to_me`로 만들어진 수신자는 건너뜀 |
| `dm` | DM 채널의 상대 | DM 채널의 새 메시지 |
| (`approval`) | 승인 대상 | **저장하지 않는다.** 상태가 바뀌는 사실이라 D6 응답에서 `approval` 라이브 조회로 합친다 |

한 메시지가 한 수신자에게 낳는 행은 **하나**다(우선순위 `reply_to_me` > `mention` > `thread_reply` > `dm`, 부가 사유는 `reasons[]`). 같은 대화에서 한 줄에 사유가 둘이어도 목록은 한 번만 보인다.
**작성자 자신, 비활성/탈퇴 멤버, 에이전트 수신자는 제외**한다(에이전트의 수신함은 별개 — ADR-0162/hosted inbox). **배정된 작업(task)은 v1에서 제외**한다. 서버에 「내게 배정」이라는 일급 사실이 아직 없다(work 제어는 ADR-0188 소관). 별 이슈.

### D3. 읽음 의미: 항목 읽음은 커서의 하위 사실, 항목→커서 방향은 없다
- `inbox_item.read_at`(nullable). 항목마다 갖는다. 읽은 항목은 **목록에서 사라지지 않는다**(성재 요구 2).
- **커서 → 항목(자동)**: `PUT read-state`로 `last_read_seq`가 전진하면, 같은 tx에서 그 채널의 `seq <= last_read_seq` 항목에 `read_at = now()`를 채운다(`read_at IS NULL`만). 채널을 열어 봤으면 그 안의 인박스 항목도 본 것이다.
- **항목 → 커서(없음)**: 항목 하나를 「읽음」으로 눌러도 `last_read_seq`를 움직이지 않는다. 한 항목 때문에 앞 메시지 전부가 읽음 처리되는 현행 클라의 부작용(`mailbox.ts` 머리말)을 없앤다. 항목 읽음은 **인박스 자신의 상태**다.
- mark-unread(ADR-0178)가 걸린 채널: `marked_unread_before_seq` 이후 항목의 `read_at`을 되돌리지 않는다(단조). 안 읽음 판정은 `read_at IS NULL`이고, D3 합성 규칙(`effectiveUnreadStartSeq`)은 채널 배지 전용으로 유지한다.
- 전체 읽음: `POST …/inbox/read-all`(필터 인자 가능).

### D4. 보존
- 안 읽은 항목은 보존 기한 없음. 읽은 항목은 `read_at` 기준 **30일** 뒤 삭제(주기 정리 작업). 삭제는 투영만 지우고 `message`는 건드리지 않는다.
- 원본 메시지 삭제(tombstone, ADR-0148)·채널 비공개 전환·멤버 퇴장: 항목은 조회 시 `message`/`membership`을 join해 **가시성을 다시 판정**한다(삭제 메시지는 「삭제된 메시지」 자리표시, 접근 상실 채널은 숨김). 투영에 본문 스냅샷을 두지 않는다(ADR-0148 규칙 3과 같은 이유).
- 알림 mute(ADR-0124)는 항목 **생성**에 영향 주지 않는다. `mute`된 채널의 항목은 목록에서 필터 `muted=hide|show`(기본 hide, 멘션은 `mention_overrides_mute`를 따른다)로 가른다.

### D5. 테넌시·RLS
- `inbox_item(id, workspace_id, member_id, kind, reasons text[], channel_id, message_id, seq, actor_member_id, created_at, read_at)`. 신규 테넌트 테이블이므로 `workspace_id` + **RLS ENABLE + FORCE**, `ws_isolation` 정책(`121_work_host_folder.sql` 형태), 모든 읽기·쓰기는 tx마다 `SET LOCAL app.workspace_id`. 쓰기 경로 BYPASSRLS 없음 — 트리거는 호출 tx의 테넌트 문맥에서 돈다.
- **수신자 격리**: API는 bearer 주체의 `member_id` 행만 조회한다(본문에 member 지정 없음 — ADR-0109 D3 actor binding과 같다). 테넌트 RLS는 워크스페이스 경계, 멤버 경계는 쿼리 predicate이므로 시험에서 **같은 워크스페이스의 다른 멤버 항목이 안 보임**을 별도로 증명한다.
- **글을 막지 않는다(2026-12-28, #3664)**: 알릴 사람을 고른 뒤 그 줄이 들어가기 전에 그 사람이 방을 나가면 그 줄만 넣지 않는다(migration 343). 전에는 무결성 가드가 거절해서 글 보내기가 통째로 실패했다. 들어온 적 없는 사람 · 다른 공간 · 지어낸 값은 그대로 거절한다.
- **공간을 나간 사람(2026-12-28, #8175)**: 공간을 나가거나 내보내지면 자리 줄이 지워진다. 가드는 그 사람을 지어낸 값과 가리지 못해 거절하고, 글이 통째로 되돌려진다. 사람이 말하는 세 문(글 보내기 · 잠금 화면 답장 · 예약 글 「지금 보내기」)은 그 거래를 한 번 더 돌린다(`once_more_if_somebody_left`). 그때는 이미 나가고 없어 고르지 않는다. 그 밖의 문은 아직 그대로다.
- 유일성: `UNIQUE (member_id, message_id)`(D2의 한 메시지 한 행). 인덱스: `(workspace_id, member_id, created_at DESC, id DESC)`, 안 읽음 부분 인덱스 `WHERE read_at IS NULL`, 자동 읽음용 `(member_id, channel_id, seq)`.

### D6. API
`GET /v1/workspaces/{ws}/inbox?filter=&cursor=&limit=`
- `filter`: `all`(기본) · `unread` · `mention` · `reply` · `dm` · `thread`. (`task`는 후속.)
- 페이지네이션: **키셋** 커서 `(created_at, id)` 불투명 토큰, `limit` 기본 30·최대 100, 최신순. 오프셋 금지.
- 응답: `{ items:[{id, kind, reasons, channel:{id,name,kind}, message:{id, seq, authorMemberId, preview, deleted}, quotedMessage?:{id, authorMemberId, preview}, rootId?, actorMemberId, createdAt, readAt}], nextCursor, unreadCount, approvalsPending:[…] }`. `preview`는 읽을 때 `message`에서 만든 짧은 문자열이다(스냅샷 저장 아님).
- 읽음: `PUT …/inbox/{itemId}/read`(멱등, `read_at` 한 번만 채움), `POST …/inbox/read-all`. 안 읽음으로 되돌림은 v1에서 없다(요청 시 별 ADR 증보).
- 에이전트 bearer는 사용하지 않는다(`require_human`) — 에이전트의 일은 hosted inbox 소관.
- 이 표면이 **공개 API 추가**이므로 이 ADR의 Accepted가 구현 머지 조건이다.

### D7. 실시간 갱신
항목을 만든 같은 tx가 수신자 개인 채널용 outbox 행 `inbox_item.created`(`{itemId, kind, channelId, createdAt}` id 위주 페이로드, 본문 없음)와 읽음 전이용 `inbox_item.read`/`inbox.read_all`을 쓴다. relay → Centrifugo 개인 채널은 ADR-0109 D3의 read-state 전파와 **같은 경로**다. 클라는 이벤트로 배지를 즉시 올리고, 목록은 `GET`으로 보강한다(이벤트 유실은 다음 `GET`이 복구 — 정본은 PG). push 판정은 기존 `push_candidate`가 그대로 하고 인박스는 간섭하지 않는다.

### D8. 이행(backfill)과 호환
- 마이그레이션은 테이블+트리거+정책(126). backfill은 **별도 idempotent 작업**으로 최근 30일(읽은 항목 보존 기한과 같다) `message`를 훑어 `ON CONFLICT DO NOTHING`으로 채운다. 이것이 「오늘 이미 있는 읽은 멘션·인용 답이 인박스에 처음부터 보인다」는 성재 요구의 충족이고, 투영이 파생물이라는 증명이다. backfill 행의 `read_at`은 그 시점 채널 커서로 정한다.
- 클라(`mailbox.ts`)는 서버 응답이 있으면 그것을 원천으로 쓰고, 없으면(구 서버) 현행 조합으로 후퇴한다(`runtime-unverified`, 후퇴 경로 시험은 E3).

## 대안과 기각

| 대안 | 기각 이유 |
|---|---|
| **읽기 시 계산**: `message`를 `props->'mention_member_ids'`(GIN)·`reply_to_id` join·`root_id`로 합집합 | 원천이 이미 DB에 있어 가장 작은 변경이다. 그러나 ① 항목 단위 읽음·보존 기한·삭제 가능성을 담을 자리가 어차피 별 테이블(상태)이 필요하다 ② 멤버의 전 채널에 걸친 합집합이 채널 수·메시지 수에 비례하고 키셋 정렬 보장이 어렵다 ③ 생산자별로 멘션이 빠지는 구멍(Skip)은 읽기 쿼리가 `reply_to_id`로 직접 보면 닫히지만, 스레드 참여자·DM 판정이 매 요청 join이 된다. **owner 결정 1의 대안 B**로 남긴다. |
| 앱 코드의 생산자별 투영 호출 | Skip 경로를 하나라도 놓치면 지금 버그가 재발한다. 트리거가 단일점. |
| `mention_count`/`read_state`에 컬럼 확장 | 개수만 담고 목록·항목 읽음을 못 담는다. ADR-0178이 막은 「read-state에 의미 얹기」의 연장. |
| 클라이언트가 채널을 훑어 재구성 | #3663이 이미 기각(P7). 오프라인·기기 간 불일치. |
| 항목 읽음이 채널 커서도 올림(양방향) | 한 항목이 앞 메시지 전체를 읽음 처리 — 현행 클라의 부작용. 거꾸로 mark-unread와 충돌. |
| 알림 테이블 일반화(reaction·이벤트 전부) | 범위가 커진다. v1은 사람이 「봐야 했던」 네 가지. 이모지 반응은 제외. |

## 업계 표준과 비교
- **Slack Activity**: Mentions·Threads·Reactions·Invitations를 항목 목록으로 두고 읽음/안 읽음 필터, 읽어도 남는다. 항목 단위 상태를 서버가 가진다 — 이 ADR의 `inbox_item`과 같은 모양이다. Slack은 반응·초대를 포함하지만 v1은 제외한다.
- **Buzz**: 「Mentions & reactions」 중심의 얇은 인박스. 인용 답이 멘션 축에 합쳐진다는 점이 ADR-0148 규칙 5와 같은 방향이다. 우리는 그것을 `reply_to_me`로 구분해 보여준다.
- 차이: oort는 에이전트가 동료이므로 에이전트의 인용 답이 가장 흔한 항목이다. 그래서 생산자 무관 트리거가 필수다.

## 영향·게이트 (구현 슬라이스 수용기준 뼈대)
1. 인용 답: Skip 경로(에이전트 최종 응답)로 만든 인용 답도 대상 작성자에게 `reply_to_me` 항목이 생김.
2. 읽은 멘션: 채널 커서를 지나간 뒤에도 항목이 남고 `read_at`이 채워져 있음.
3. 자동 읽음은 한 방향(커서→항목)이고, 항목 읽음이 `last_read_seq`를 바꾸지 않음.
4. RLS: 다른 워크스페이스 불가시, 같은 워크스페이스 다른 멤버 불가시. FORCE 확인.
5. 키셋 페이지네이션이 중복·누락 없이 끝까지 돈다. 삭제 메시지·접근 상실 채널 처리.
6. 한 메시지·한 수신자 한 행(`UNIQUE`), 자기 글·자기 인용 제외.
7. backfill 멱등. 마이그레이션은 `server/Migrations/126_*.sql`, `schema_v0.sql` 무접촉, 라이브 DB `query!` 금지(런타임 쿼리).
8. 실시간 이벤트가 단일 tx outbox 행으로만 나가고, 클라 직접 publish 없음.

## 구현 슬라이스 계획 (Accepted 이후 착수)
| 슬라이스 | 트랙 | 내용 | 선행 |
|---|---|---|---|
| E1 | 엔진 | `126_inbox_item.sql`(테이블·인덱스·RLS FORCE·message AFTER INSERT 트리거·커서→항목 자동 읽음), 사유 우선순위·제외 규칙 함수, 실DB 적합성 시험(수용기준 1·2·4·6), Skip 경로 인용 답 red proof | ADR Accepted |
| E2 | 엔진 | `GET /inbox`·`PUT /inbox/{id}/read`·`POST /inbox/read-all`, 키셋 페이지네이션, 접근 상실·삭제 가시성, outbox `inbox_item.*` 이벤트(수용기준 3·5·8), 30일 정리 작업 | E1 |
| E3 | UXUI | `mailbox.ts` 원천을 서버 응답으로 교체(현행 조합은 구 서버 후퇴 경로), 항목 읽음 UI(채널 커서 비연동 문구 정리), 개인 채널 이벤트 구독 | E2 |
| E4 | 엔진 | 30일 backfill 작업(멱등), 라이브 oort-team 스모크(`runtime-unverified` 해소) | E1 |
| 후속 | — | 배정 작업(task)·승인 영속화·안 읽음 되돌림·반응 항목 | 별 이슈 |

## 구현 메모 (E1 #3680 · E2 #3681, 2026-10-11)
설계를 바꾸지 않고 구현에서 확정한 세부다. 클라(E3)가 알아야 하는 것만 적는다.
- **항목 종류와 메시지 종류**: `text`·`artifact` 메시지만 항목을 만든다(도구·system·승인 카드 제외). 승인은 `approvalsPending`(첫 페이지만, 최대 20)으로 합친다.
- **사유**: `reasons[]`는 우선순위 순서이고 `kind = reasons[0]`. 인용된 글의 작성자는 `reply_to_me`만 받는다(ADR-0148 규칙 5의 멘션 id는 별도 `mention`으로 세지 않는다).
- **무결성(보안 검수 반영)**: `inbox_item`의 BEFORE INSERT/UPDATE 가드가 행 내용만 보고(트리거 깊이 등 호출자가 만들 수 있는 신호에 기대지 않는다) 외래·위조 행과 식별 컬럼 변경을 거절한다. 모든 트리거 함수는 SECURITY INVOKER이고 `momo_notifier`에는 `inbox_item` SELECT/INSERT/UPDATE만 부여했다(DELETE 없음, 정리는 RLS-bound `momo_app` 풀).
- **뮤트**: `muted=hide`(기본)에서 뮤트된 방의 항목은 숨기되 `mention_overrides_mute`가 켜져 있으면 `mention`·`reply_to_me`(인용 답 = 멘션, 규칙 5)는 통과한다. 숨겨진 항목은 `unreadCount`에 안 세고 `read-all`이 소비하지도 않는다.
- **읽음**: `PUT …/read`는 멱등(최초 `read_at` 유지)이고 응답에 갱신된 `unreadCount`가 있다. 채널 커서에 의한 자동 읽음은 추가 이벤트가 없다(read-state 이벤트가 이미 간다).
- **실시간**: 개인 채널(`user:read-state#<MEMBER>`)에 `inbox_item.created` / `inbox_item.read` / `inbox.read_all`. 페이로드는 id·시각만(snake_case). 생성 이벤트는 읽지 않은 라이브 항목(원본 메시지 5분 이내)에만 나가고 backfill·늦은 멘션은 조용하다.
- **정리**: 알림 노티파이어가 읽은 뒤 30일 지난 항목을 워크스페이스별 배치로 지운다(멱등, `message` 불변).


## 증보 1 (#5331, 2026-11-05): 클라이언트의 점 규칙
D3을 바꾸지 않는다. 팀원 QA(폰 받은함에서 읽은 항목에 점이 남음)의 원인은 서버가 아니라 폰이 들고 있던 목록이었고, 그 수리에서 확정한 클라이언트 쪽 규칙이다.
- **서버는 맞다.** 위치가 전진하면 같은 트랜잭션에서 그 채널의 `seq <= 위치` 항목이 읽음이 된다(레인 실측: 같은 대화의 항목 셋 중 하나만 눌러도 위치가 도착하면 셋이 읽음). 항목은 메시지마다 한 줄이라 한 대화에 항목이 여럿일 수 있다.
- **어긋남은 목록 캐시**: 항목을 누르면 그 항목의 읽음 PUT 직후에 목록을 다시 읽는데 그때 대화의 읽음 위치는 아직 안 갔다(타임라인을 읽고 600ms 합친 뒤에 간다). 홈에서 연 대화·알림 탭에서 읽은 것은 목록이 다시 읽히지도 않았다(탭은 언마운트가 아니고 대화는 탭 위의 덮개이며, 폰은 포커스 재조회를 꺼 둠). 같은 대화의 다른 항목이 읽은 뒤에도 점을 단 채 남는다.
- **점 규칙(코어 `isServerItemUnread`)**: 항목이 안 읽음 = 목록의 `readAt`이 비었고 **그 채널의 읽음 위치(read-state 투영)가 항목의 `seq`를 지나지 않았을 때**. 점을 켜는 방향은 없다(항목 → 위치 방향이 없는 D3과 같은 규칙). 위치를 모르면 `readAt`만 본다.
- **다시 읽기**: 개인 채널 구독이 없는 클라이언트(폰)는 탭이 보이게 될 때와 앱이 앞으로 돌아올 때 목록을 다시 읽는다. 다른 기기가 항목 하나만 읽음으로 누른 것(채널 위치는 안 움직인다)은 이 길로만 온다.
- **웹(후속, `runtime-unverified`)**: 같은 규칙은 `serverEntry`의 `lastReadSeq`로 넘기면 된다. 위치에 의한 자동 읽음은 인박스 이벤트를 내지 않고 웹도 포커스 재조회를 꺼 두었으므로, 웹의 `inbox_item.*` 구독만으로는 같은 어긋남이 닫히지 않을 수 있다. 웹에서 실제로 나는지는 확인하지 않았다.

## 증보 2 (#5345, 2026-11-05): 웹·데스크탑의 점
증보 1의 후속 확인이다. D3을 바꾸지 않는다. **웹에도 같은 어긋남이 있었고**(모의 서버 + 번들 Chromium으로 재현), 같은 코어 규칙으로 맞췄다.
- **어긋남**: 위치에 의한 자동 읽음은 인박스 이벤트를 내지 않고, 웹이 목록을 다시 읽는 길은 이벤트(`inbox_item.*`)·항목 읽음 직후·마운트 때 낡았을 때(`STALE_MS` 15초)뿐이다. 사이드바의 예약 훅이 개인 채널 구독을 앱이 사는 동안 쥐고 있어 받은함이 다시 마운트되어도 재구독 신호(`onResync`)가 오지 않는다. 그래서 ① 항목을 열고 「대화에서 보기」로 대화를 읽은 뒤 15초 안에 받은함으로 돌아오면 같은 대화의 다른 항목에, ② 받은함을 연 채 다른 기기가 대화를 읽으면 무기한 점이 남았다(탭의 안 읽음 수도 같이 낡았다). 다른 기기가 항목 하나만 읽은 것(`inbox_item.read`)은 원래 맞았다.
- **점 규칙**: 폰과 같은 코어 `isServerItemUnread`(항목 `readAt` + 채널 읽음 위치). 읽음 위치는 사이드바가 이미 든 투영(`useReadStates`)이고, 이 기기가 위치를 보낼 때마다 바로·그 밖에는 30초마다 다시 읽힌다. 웹에 따로 만든 규칙은 없다.
- **다시 읽기**: `readAt`은 비었는데 위치가 지난 항목이 보이면 목록을 한 번 다시 읽어 서버의 `readAt`·`unreadCount`를 되찾는다. 같은 낡음으로는 되풀이하지 않고, 다른 읽기가 오는 중이면 그 답을 기다린다. 다시 읽은 답이 오기 전에는 서버가 센 수에서 그 항목들을 뺀다(점과 수가 어긋나지 않게 같은 사실을 수에도 쓴다).
- **한계(`runtime-unverified`)**: D3 규칙을 따르는 모의 서버로만 확인했다. 실서버·Tauri 셸(WKWebView)은 보지 않았다. 아직 불러오지 않은 쪽의 낡은 항목은 수에서 뺄 수 없다(다시 읽은 답이 오면 맞는다).

<a id="mention-renotify"></a>
## 증보 3 (#7507, 2026-12-15): 읽음 여부를 드러내지 않는 멘션 재알림

- Status: **Accepted** (2026-12-15 밤 검수 장 Q-1 다 — 이번 승격에 재알림 · QA 진척 알림 둘 다 포함 및 원칙 승인: 보낸 사람이 자기 글에 한 번 · 작성 24시간 뒤 ~ 7일 · 안 읽은 사람 받은편지함에만 · 보낸 사람에게 읽음 여부를 알리지 않음. API · 저장 세부 계약은 이 증보의 구현 규칙이다. 본문 D1~D8과 [ADR-0109](0109-unread-read-state.md) D1~D5의 Accepted 결정은 바꾸지 않는다.)
- Date: 2026-12-15
- 관련: ADR-0100(결정 거버넌스), ADR-0109 D3(타 멤버 읽음 비공개·read receipt 비목표)·D6(`badge_sync`), ADR-0199 D2~D8(`inbox_item` 투영·D3 단방향 읽음·D4 가시성 및 30일 정리·D5 RLS FORCE·D6 API), ADR-0124(채널 음소거·DND·`mention_overrides_mute`), ADR-0148(인용 답글 = 멘션 규칙 5), ADR-0175(개인 메시지 리마인더 — 타인 전송 범위 밖), ADR-0178(`mark-unread`), ADR-0206(알림 설정 v2 — `kinds`·`schedule`·I5/I6), ADR-0216(개발자 토큰 닫힌 표).
- 표기: `[V]` 현재 저장소 코드·마이그레이션 직접 확인 기준(`server/Migrations/001_init.sql` · `082_message_reminder.sql` · `126_inbox_item.sql` · `172_notification_prefs_v2.sql`, `server-rust/bins/momo-server/src/routes/inbox.rs` · `messages.rs` · `reminders.rs`, `server-rust/crates/momo-messaging/src/inbox.rs` · `read_state.rs` · `notification_prefs.rs` · `name_guard.rs`, `server-rust/bins/momo-notifier/src/inbox_retention_sweep.rs`). 이 증보는 결정 문서이며 실행 코드·SQL 마이그레이션·시안 구현을 바꾸지 않는다.

### 거버넌스와 검수 근거 (ADR-0100)

- 공개 API 추가(`POST …/mention-renotify`, `GET …/inbox` 선택 필드), 신규 테넌트 테이블(`mention_renotify_request`, RLS FORCE), 읽음 프라이버시 경계 결정이므로 ADR-0100에 따라 **owner 승인 전에는 `Proposed`로 두고 `Accepted` 확정 전에는 구현 PR을 머지하지 않는다**.
- **owner 결정 근거**: owner가 2026-12-15 밤 검수 장에서 고른 범위는 **「Q-1 다: 이번 승격에 재알림 · QA 진척 알림 둘 다」**와 그 물음에 적힌 원칙(**보낸 사람이 자기 글에 한 번 · 작성 24시간 뒤 ~ 7일 · 안 읽은 사람 받은편지함에만 · 보낸 사람에게 읽음 여부를 알리지 않음**)이다. 이 시기와 원칙 승인을 근거로 상태를 `Accepted`로 유지하며, R1~R7의 API · 저장 세부 계약은 이 원칙을 위반하지 않도록 고정한 **이 증보의 구현 규칙**이다.
- **독립 검수 게이트**: 이 결정 문서 PR은 머지 전 **독립 문서 검수 1회 · 독립 보안 검수 1회** 통과를 필수 조건으로 하며, 검수 판정과 반영 내역은 PR 본문에 남긴다.

### 맥락

채널에서 특정 팀원을 직접 `@멘션`해 답을 기다릴 때, 보낸 사람이 하루 이상 지나 다시 한번 알려 주고 싶은 요구가 있다. 그러나 [ADR-0109 D3](0109-unread-read-state.md)는 타 멤버에게 읽음 여부를 드러내지 않는 것(read receipt 비목표)을 핵심 프라이버시 경계로 고정한다. 만약 재알림 요청 API가 "상대가 이미 읽었으니 거절", "안 읽었으니 전송", "상대가 음소거해서 한도 미차감"처럼 수신자 상태에 따라 분기하면 재알림 기능이 곧바로 **읽음 확인 오라클**로 악용된다.

따라서 설계의 제1 원칙은 **쓰기와 읽기의 완전한 분리**다:
1. **쓰기(발신자 요청)**는 발신자 권한·원문 자체의 객관적 사실·발신자 자신의 횟수 한도만 검증해 요청 행을 무조건 저장하고 동일한 `202 Accepted`를 돌려준다. 수신자의 읽음 상태·알림 설정·받은함 상태는 **조회 자체를 금지**한다.
2. **읽기(수신자 본인 조회)**에서만 원문 접근·기존 멘션 줄·채널 커서와 줄 읽음·알림 설정을 실시간 판정해, 조건을 모두 통과한 **요청 후 24시간 미만의 최신 유효 요청 1건**만 수신자 본인의 받은함에 보여 준다.

### R1. 대상 원문 자격 (쓰기 시점 · 객관적 원문 사실만)

재알림 요청은 아래 조건을 **모두** 만족하는 원문에만 허용한다. 모든 기준은 `message` · `channel` · `membership`(발신자 본인) · `member`(대상 `kind`)의 객관적 사실과 서버 DB 시각 `now()`만으로 판정하며, 수신자의 읽음·설정·수신함 상태는 입력으로 쓰지 않는다.

| 항목 | 허용 기준 | 제외 대상 |
|---|---|---|
| 작성자·채널 권한 | 요청자 본인이 쓴 글(`message.author_member_id = principal.member_id`), 요청자가 활성 사람 멤버(`member.kind = 'human'`, `status = 'active'`, `deleted_at IS NULL`)이고 현재 채널 활성 멤버(`membership.left_at IS NULL`) | 타인이 쓴 글, 에이전트 bearer, 개발자 토큰(ADR-0216), 비활성/탈퇴/비채널 멤버 |
| 대화 종류 | 일반 채널 원글(`channel.kind IN ('public', 'private')`, `channel.archived_at IS NULL`) | DM (`channel.kind = 'dm'`, 1:1 DM 및 그룹 DM 모두 제외), 보관된 채널 |
| 글 구조·종류 | 원글(`message.root_id IS NULL`), 인용 없음(`message.reply_to_id IS NULL`), 일반 텍스트(`message.type = 'text'`), 삭제·수정 없음(`deleted_at IS NULL`, `edited_at IS NULL`, `state = 'sent'`) | 스레드 답글(`root_id IS NOT NULL`), 인용 답글(`reply_to_id IS NOT NULL`, ADR-0148 규칙 5 경로 제외), 수정한 글(`edited_at IS NOT NULL` 또는 `state <> 'sent'`), 삭제된 글, `tool_call`/`artifact`/`system`/`approval_request` 등 비텍스트 |
| 직접 멘션 대상 | 본문에 단체 멘션 토큰 및 이름을 풀지 못한 `@` 토큰 없음 + 서버 소유 `message.props -> 'mention_member_ids'` (`routes/messages.rs` 클라이언트 쓰기 차단 키 [V])의 중복 제거 유효 UUID 개수가 **정확히 1개** + 그 1명이 작성자가 아닌 다른 사람(`target_member_id <> author_member_id`, 같은 공간 `member.kind = 'human'`) | 단체 멘션(`@channel` · `@here` · `@everyone` · `@all` · `@모두` · `@전체` 및 `<@channel>` · `<@here>` · `<@everyone>` · `<@all>`, 대소문자 무시·`read_state.rs`와 동일 경계 규칙 [V]), 본문에 이름을 풀지 못한 `@` 토큰이 함께 있는 글(`mention_member_ids`가 1개여도 거절), 멘션 0명, 복수 멘션(2명 이상 — 사람+에이전트 혼합 포함), 에이전트 멘션(`member.kind = 'agent'`), 자기 자신 멘션 |
| 작성 경과 시각 | 서버 DB 시각 기준 **작성 후 24시간 이상 7일 미만** (`message.created_at <= now() - interval '24 hours'` AND `message.created_at > now() - interval '7 days'`) | 작성 후 24시간 미만(너무 이름), 작성 후 7일 이상(만료 창 초과). 클라이언트 시각은 신뢰하지 않는다 |

- **판정 순서와 미해석 `@` 토큰 거절**: `props.mention_member_ids`의 유효 UUID 개수 `= 1` 검사는 `member.kind = 'human'` 필터 **앞에** 둔다. 사람 1명과 에이전트 1명을 함께 멘션한 글(총 2명)은 복수 멘션으로 거절한다. 또한 본문에 이름을 풀지 못한 `@` 토큰이 하나라도 있으면 `props.mention_member_ids`가 1개여도 직접 멘션 대상이 한 명인지 확정할 수 없으므로 `409 renotify_ineligible`로 거절한다(이메일 주소 등 `read_state.rs` 멘션 경계 밖 텍스트는 `@` 멘션 토큰으로 보지 않는다).
- **쓰기 시점 비조회 계약**: 쓰기 트랜잭션은 `read_state` · `inbox_item` · `notification_pref` · `notification_rule` · `push_token`을 읽지도 쓰지도 않으며, 수신자의 `membership.left_at`이나 `member.status`도 분기 입력으로 쓰지 않는다(모두 R3 수신자 본인 조회로 넘긴다).

### R2. 횟수 상한 · 상태 무관 저장 · 추론 공격 방어

- **원문당 한 번**: `(workspace_id, message_id)` 유일 제약으로 한 원문에 최대 1건만 저장한다. 24시간 표시 창이 지나도 보존 기간(7일, R5) 동안 재요청할 수 없고, 7일 이후에는 R1의 `< 7일` 나이 상한이 영구히 막는다.
- **공간과 요청자별 최근 24시간 세 번**: 같은 `(workspace_id, requester_member_id)`에서 `created_at > now() - interval '24 hours'`인 저장 행이 3건 이상이면 `429 Too Many Requests`로 거절한다.
- **상태 무관 저장·차감**: R1 자격을 통과한 요청은 상대의 읽음 여부·알림 설정·채널 퇴장 여부와 **완전히 무관하게** 항상 1행으로 저장되고, 원문 1회 한도와 요청자 24시간 3회 한도를 모두 소비한다.
- **동시성 직렬화**: 쓰기 트랜잭션은 발신자 권한·채널 활성 멤버십·원문 작성자 일치 확인 뒤, 요청자 단위 트랜잭션 잠금(`pg_advisory_xact_lock` — 전용 네임스페이스 키 `(workspace_id, requester_member_id)`)을 획득한 다음 ① `client_request_id` 멱등 조회(동일 `message_id` → `202` 멱등 반환, 타 `message_id` → `409 request_id_conflict`; 7일 경계 직후 네트워크 재시도도 멱등 보존) → ② R1 원문 객관 자격 확인 → ③ `message_id` 중복 확인(`409 already_requested`) → ④ 최근 24시간 건수(`< 3`, 초과 시 `429`) 확인 → ⑤ `INSERT` 순서로 실행한다.

#### 결과를 알아내려는 시도(추론·사이드채널) 비교 표

| 추론 시도(공격 벡터) | 상대가 **안 읽음 · 알림 켬**일 때 | 상대가 **이미 읽음 · 음소거/DND/퇴장**일 때 | 방어 불변식(차이가 0인 까닭) |
|---|---|---|---|
| **요청 ID 재사용** (`clientRequestId`) | 동일 원문 + 동일 ID: `202 Accepted` 멱등 반환(추가 저장·한도 차감 0). 타 원문 + 동일 ID: `409 request_id_conflict`. 동일 원문 + 새 ID: `409 already_requested` | **완전히 동일** (`202` 멱등 / `409 request_id_conflict` / `409 already_requested`) | `(workspace_id, requester_member_id, client_request_id)`와 `(workspace_id, message_id)` 유일 제약만 조회하며 수신자 상태 표를 읽지 않음 |
| **동시 요청** (같은 원문 병렬 / 다른 원문 4건+ 병렬) | 같은 원문 병렬(다른 ID): 정확히 1건 `202`, 나머지 `409`. 다른 원문 4건+ 병렬: 정확히 3건 `202`, 나머지 `429` | **완전히 동일** (1건 `202` + 나머지 `409` / 3건 `202` + 나머지 `429`) | 요청자 단위 `pg_advisory_xact_lock` + DB UNIQUE 제약이 수신자 상태와 무관하게 같은 순서로 직렬화 |
| **오류 코드 · HTTP 상태 · 응답 본문** | 성공 시 `202 Accepted` + 최소 본문(`status`, `messageId`, `requestedAt`, `expiresAt`). 실패 시 발신자·원문·한도 오류(`400`/`403`/`404`/`409`/`429`)만 반환 | **완전히 동일** (`202 Accepted` + 동일 필드 구조; "이미 읽음"/"억제됨"/"전달됨" 코드·문구 0개) | 응답 생성에 수신자 상태 입력 0개. 비채널 멤버 접근은 없는 글과 같은 `404`로 존재 오라클 차단 |
| **응답 시간 (타이밍)** | R1 검사 → 잠금 → 한도/중복 확인 → `INSERT` → 감사 1건 → 커밋. `outbox`·푸시·실시간 발행 0건 | **완전히 동일** (실행 SQL 문장·조인 테이블·인덱스 경로·쓰기 건수 100% 일치) | 쓰기 tx가 `read_state` · `inbox_item` · `notification_pref` · `notification_rule` · `push_token`을 읽지도 쓰지도 않고 비동기 발송도 없음 |
| **횟수 · 한도 차감 · `Retry-After`** | 원문 1회 소비, 24시간 3회 중 1회 소비. 4번째 요청은 `429` + `Retry-After`(요청자 본인의 가장 오래된 24시간 내 요청 시각 기준) | **완전히 동일** (환불·미차감 없음, `Retry-After` 계산식 동일) | 한도 환불을 허용하는 즉시 읽음 오라클이 성립하므로 저장된 모든 요청을 무조건 차감 |
| **로그 · 감사 로그 · 메트릭** | 쓰기 감사(`mention_renotify.requested`)에 공간·요청자·채널·원문 ID·요청 시각만 기록. 수신자 조회·숨김 여부는 감사/공용 로그·메트릭 미기록 | **완전히 동일** (쓰기 감사·구조화 로그 필드·카운터 100% 일치) | 쓰기 시점에 수신자 상태를 알 수 없고, 읽기 시점의 필터 결과("이미 읽혀 걸러짐" 등)를 발신자·관리자가 볼 수 있는 로그·메트릭에 남기지 않음 |

### R3. 수신자 본인 조회 판정과 금지 표면

재알림의 유효성 판정은 **오직 수신자 본인의 받은함 조회(`GET /v1/workspaces/{ws}/inbox`, 첫 페이지 · 일반 사람 세션)**에서만 수행한다.

1. **판정 조건(5가지 모두 AND — 하나라도 불만족이면 비노출)**:
   - **표시 창 (24시간 미만)**: `r.created_at > now() - interval '24 hours'` (`now() < r.expires_at`).
   - **원문 접근과 건전성**: 수신자가 현재 활성 사람 멤버(`member.kind = 'human'`, `status = 'active'`, `deleted_at IS NULL`)이고 현재 해당 채널의 활성 멤버(`membership.left_at IS NULL`)이며, 채널이 비보관 일반 채널(`kind IN ('public', 'private')`, `archived_at IS NULL`)이고, 원문이 삭제·수정되지 않은 원글(`deleted_at IS NULL`, `edited_at IS NULL`, `state = 'sent'`, `type = 'text'`, `root_id IS NULL`, `reply_to_id IS NULL`)이다.
   - **기존 멘션 줄 존재**: 수신자 본인의 `inbox_item` 행이 존재(`i.workspace_id = r.workspace_id`, `i.member_id = principal.member_id`, `i.message_id = r.message_id`)하고 `'mention' = ANY(i.reasons)`를 만족한다.
   - **채널 커서와 줄 읽음 (둘 다 안 읽음)**: `i.read_at IS NULL` **AND** `COALESCE(rs.last_read_seq, 0) < m.seq` (ADR-0109 D1·D3 및 ADR-0199 증보 1의 점 규칙과 일치; ADR-0178 `mark-unread`는 이미 지난 커서나 `read_at`을 되돌리지 않는다).
   - **알림 설정 (ADR-0124 · ADR-0206 I5/I6)**:
     - 일시 중지(`notification_rule.dnd = true AND (dnd_until IS NULL OR dnd_until > now())`)가 활성이라면 비노출(I6 최우선 억제).
     - 근무 시간 일정(`notification_rule.schedule`)이 활성화되어 현재 시각이 근무 시간 밖(조용한 시간, ADR-0206 D13 `notification_local_time` 동일 평가; 알 수 없는 시간대는 일정 없음으로 처리)이라면 비노출.
     - 해당 채널이 음소거(`notification_pref` 행 존재 AND `(muted_until IS NULL OR muted_until > now())`) 상태이면서 `COALESCE(notification_rule.mention_overrides_mute, false) = false`라면 비노출(`GET /inbox?muted=show` 조회에서도 재알림 슬롯은 이 억제를 유지한다).
     - `notification_rule.kinds -> 'mentionHuman'`에서 `phone`과 `desktop`이 **모두** 명시적으로 `false`인 경우(사람 멘션 알림을 모든 표면에서 끈 경우; 행 부재·NULL·누락 셀은 ADR-0206 I5에 따라 기본 켬)라면 비노출.
2. **최신 유효 요청 하나만**: 위 5조건을 모두 통과한 행 중 `ORDER BY r.created_at DESC, r.id DESC LIMIT 1` **단 1건**만 돌려준다. 더 최신 요청이 이미 읽혔거나 설정에 걸려 탈락하면 그다음 최신 유효 요청을 고르며, 유효 후보가 없으면 필드를 생략한다.
3. **순수 읽기(부작용 0)**: 수신자 조회는 `mention_renotify_request` 행을 수정·삭제하지 않는다. 수신자가 채널을 읽거나(`PUT …/read-state`) 받은함 항목을 읽으면(`PUT …/inbox/{item}/read`, `POST …/inbox/read-all`) 다음 조회에서 즉시 비노출되며, 발신자에게 어떤 회신·이벤트·상태 변화도 전달하지 않는다.
4. **금지 표면 (명시적 비목표)**:
   - **공개 수신 기록 없음**: `message.props`, 채널 타임라인, 실시간 프레임 어디에도 재알림 요청/수신/확인 이력을 싣지 않는다.
   - **발신자용 조회 없음**: 발신자가 자신이 보낸 재알림 목록·진행 상태·수신자 확인 여부를 조회하는 API(`GET …/mention-renotify` 등)를 두지 않는다.
   - **관리자별 열람 명단 없음**: 워크스페이스 owner/admin이 미열람자 명단, 재알림 수신자 명단, 개인별 재알림 표시 여부를 조회하는 API·화면·리포트를 두지 않는다.

### R4. API 모양과 권한

#### 1) 쓰기 API (신설 1개)

`POST /v1/workspaces/{ws}/messages/{messageId}/mention-renotify`

- **권한**: 인증된 일반 사람 세션(`require_human` + 활성 사람 멤버 + 현재 채널 활성 멤버 + 원문 작성자 본인).
  - 에이전트 bearer: `403 Forbidden`.
  - 개발자 토큰(`DevCredential`, ADR-0216): `403 Forbidden` (닫힌 표 L1~L14에 열지 않음).
  - 워크스페이스 불일치: `403 Forbidden` (`workspace_scope` + RLS FORCE).
  - 채널 비멤버·없는 원문·삭제 원문·타 공간 원문: `404 Not Found` (존재 오라클 방지).
  - 채널 멤버이지만 원문 작성자가 아닌 경우(owner/admin 포함): `403 Forbidden`.
- **요청 본문** (`application/json`, `deny_unknown_fields`):
  ```json
  {
    "clientRequestId": "01950000-0000-7000-8000-000000000001"
  }
  ```
  - 수신자 ID·사유·본문·사용자 문구 필드는 받지 않는다(서버가 원문의 `props.mention_member_ids`에서 유일 대상을 직접 결정).
- **성공 응답 (`202 Accepted`)**:
  ```json
  {
    "status": "accepted",
    "messageId": "01950000-0000-7000-8000-000000000002",
    "requestedAt": "2026-12-15T12:00:00.000000Z",
    "expiresAt": "2026-12-16T12:00:00.000000Z"
  }
  ```
- **거절 응답(닫힌 오류 코드)**: `400` (`invalid_request` — UUID 형식 오류·미지 필드), `403` (`forbidden`), `404` (`message_not_found`), `409` (`renotify_ineligible` | `already_requested` | `request_id_conflict`), `429` (`rate_limit_exceeded` + `Retry-After` 헤더).

#### 2) 읽기 표면 (기존 `GET /v1/workspaces/{ws}/inbox` 가산 확장)

- 새 조회 라우트를 열지 않고 기존 `GET /v1/workspaces/{ws}/inbox` 응답(`InboxPageDto`, `routes/inbox.rs` [V])의 **첫 페이지(`cursor` 없음) + 일반 사람 세션(`DevCredential` 없음)**에만 선택 필드 1개를 추가한다(`skip_serializing_if = "Option::is_none"`):
  ```json
  "mentionRenotify": {
    "inboxItemId": "01950000-0000-7000-8000-000000000003",
    "messageId": "01950000-0000-7000-8000-000000000002",
    "channelId": "01950000-0000-7000-8000-000000000004",
    "requesterMemberId": "01950000-0000-7000-8000-000000000005",
    "requestedAt": "2026-12-15T12:00:00.000000Z",
    "expiresAt": "2026-12-16T12:00:00.000000Z"
  }
  ```
- 후속 페이지(`cursor` 있음), 개발자 토큰 요청, 또는 유효 요청이 없는 경우에는 필드를 생략한다(`approvalsPending` · `teamMemoryNotices`의 첫 페이지·사람 세션 한정 규칙과 동일 [V]).
- `items` 배열의 순서·키셋 커서·`unreadCount`를 바꾸지 않으며, 본문 스냅샷을 싣지 않는다(ADR-0148 규칙 3 · ADR-0199 D4).

### R5. 저장 최소 키·시각, 재요청 차단 기간과 만료 정리, 공간 격리와 RLS FORCE

구현 시 `server/Migrations/`에 신규 numbered migration으로 테넌트 테이블 `mention_renotify_request` 1개를 추가한다(`schema_v0.sql` 및 기존 migration 무접촉, Rust는 `query!` 대신 sqlx 런타임 쿼리).

1. **최소 컬럼(키 + 시각만, 수신 상태·본문·메모 컬럼 0개)**:
   | 컬럼 | 타입 · 제약 | 역할 |
   |---|---|---|
   | `id` | `uuid PRIMARY KEY DEFAULT uuidv7()` | 요청 행 식별자 |
   | `workspace_id` | `uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE` | 테넌트 격리 키 |
   | `channel_id` | `uuid NOT NULL REFERENCES channel(id) ON DELETE CASCADE` | 원문 채널 정합성·CASCADE 키 |
   | `message_id` | `uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE` | 대상 원문 키 |
   | `requester_member_id` | `uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE` | 요청자(원문 작성자) |
   | `target_member_id` | `uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE` | 직접 멘션 대상 1명(사람) |
   | `client_request_id` | `uuid NOT NULL` | 요청자 멱등성 키 |
   | `created_at` | `timestamptz NOT NULL DEFAULT now()` | 서버 접수 시각(같은 DB `now()` 기준) |
   | `expires_at` | `timestamptz NOT NULL` | 수신 표시 만료 시각 (`created_at + interval '24 hours'`, 생성 열 또는 같은 문장의 `now()`) |
   | `retain_until` | `timestamptz NOT NULL` | 원문 재요청 차단 보존 만료 (`created_at + interval '7 days'`, 생성 열 또는 같은 문장의 `now()`) |
   - **금지 컬럼**: `delivered_at`, `seen_at`, `read_at`, `dismissed_at`, `suppressed_reason`, `status`, `body`, `note` 등 수신자 상태·본문을 담는 컬럼은 스키마에 두지 않는다.
   - **시각 열 계산 규칙**: `created_at` · `expires_at` · `retain_until`은 반드시 **같은 서버 DB `now()` 기준**으로 계산한다(스키마의 생성 열(`GENERATED ALWAYS`) 또는 `INSERT` 한 문장 안의 같은 `now()` 사용). 앱 프로세스 시각으로 `created_at`이나 만료 시각을 따로 계산해 주입하지 않는다(마이크로초 차이로 인한 `CHECK` 거절과 서버 시각 신뢰 약화 방지).
   - **유일 · CHECK 제약**: `UNIQUE (workspace_id, message_id)`, `UNIQUE (workspace_id, requester_member_id, client_request_id)`, `CHECK (requester_member_id <> target_member_id)`, `CHECK (expires_at = created_at + interval '24 hours')`, `CHECK (retain_until = created_at + interval '7 days')`.
   - **최소 인덱스**: 요청자 24시간 한도용 `(workspace_id, requester_member_id, created_at DESC)`, 수신자 최신 유효 조회용 `(workspace_id, target_member_id, created_at DESC, id DESC)`, 만료 정리용 `(retain_until)`.
   - **무결성 가드(append-only)**: `126_inbox_item.sql` 선례 [V]와 동일하게 `SECURITY INVOKER` + `SET search_path = public, pg_temp` + `REVOKE ALL FROM PUBLIC`로 ① `BEFORE INSERT` 교차 테넌트 정합성 가드(`message`·`channel`·`requester`·`target`의 `workspace_id` 및 `message.channel_id = channel_id` 일치 검증, 불일치 시 `23514` fail-closed) ② `BEFORE UPDATE` 전면 거절 가드(생성 후 변경 불가, 만료 `DELETE` 및 부모 `ON DELETE CASCADE`만 허용)를 둔다.
2. **원문 재요청 차단 기간(7일)과 만료 정리**:
   - **왜 24시간이 아니라 7일인가**: 원문 자격 창은 작성 후 **24시간 이상 7일 미만**이다. 요청을 24시간 뒤에 바로 삭제하면 49시간째(여전히 7일 미만)에 같은 원문을 두 번 요청하는 구멍이 생긴다. `retain_until = created_at + interval '7 days'`로 보존하면 요청 가능 최조 시각(`message.created_at + 24시간`) 기준 `retain_until >= message.created_at + 8일 > message.created_at + 7일`이 항상 성립해 원문의 전체 자격 창 동안 `UNIQUE (workspace_id, message_id)`가 유지되고, 7일 뒤 정리된 원문은 이미 7일 나이 상한을 넘어 영구적으로 재요청할 수 없다. 24시간 표시 창과 24시간 한도 창도 모두 7일 보존 기간에 포괄된다.
   - **만료 정리 작업**: `momo-notifier/src/inbox_retention_sweep.rs` [V]와 동일한 **2-풀 패턴**을 따른다. `momo_notifier`(BYPASSRLS 읽기 풀)는 `retain_until < now()` 만료 행이 있는 `workspace_id` 목록만 열 단위 `SELECT (workspace_id, retain_until)`로 조회하고(DELETE 권한 없음), 실제 배치 삭제(`momo_app`에 `UPDATE` 권한이 없어 `FOR UPDATE`가 `42501`로 거절되므로 `WITH doomed AS MATERIALIZED (SELECT id FROM mention_renotify_request WHERE workspace_id = $1 AND retain_until < now() ORDER BY retain_until, id LIMIT $2) DELETE FROM mention_renotify_request r USING doomed d WHERE r.id = d.id AND r.workspace_id = $1` 형태의 `id` 서브셀렉트 단일 `DELETE`, 멱등)는 **RLS-bound `momo_app` 쓰기 풀**의 `with_tenant_tx`(`SET LOCAL app.workspace_id`)에서 `ensure_write_pool_rls_bound` 검증을 거쳐 실행한다. 쓰기 경로 BYPASSRLS 0건이며 원문 `message`·`inbox_item`·`read_state`는 건드리지 않는다. 원문이 soft-delete(`deleted_at`)되거나 수정(`edited_at`)되면 R3 조회에서 즉시 비노출되며, 원문·채널·멤버·워크스페이스 물리 삭제 시에는 `ON DELETE CASCADE`로 정리된다.
3. **공간 격리와 RLS FORCE**:
   - `ALTER TABLE mention_renotify_request ENABLE ROW LEVEL SECURITY;` + `ALTER TABLE mention_renotify_request FORCE ROW LEVEL SECURITY;`
   - `ws_isolation` 정책: `USING (workspace_id = current_setting('app.workspace_id', true)::uuid)` / `WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid)`. 모든 앱 읽기·쓰기는 tx마다 `SET LOCAL app.workspace_id`.
   - **멤버 경계(이중 방어)**: 쓰기 주체(`requester_member_id`)와 읽기 주체(`target_member_id`)가 서로 다른 두 멤버이므로, `inbox_item`(D5)과 동일하게 테넌트 경계는 `ws_isolation` RLS FORCE가 맡고 워크스페이스 내부 멤버 경계는 API 쿼리 술어가 `principal.member_id`로 강제 바인딩한다(쓰기: `requester_member_id = principal.member_id`, 읽기: `target_member_id = principal.member_id`; 발신자 본인 읽기 경로 0개).
   - **역할 권한(GRANT)**: `momo_app`은 `SELECT, INSERT, DELETE`(UPDATE 권한 없음), `momo_notifier`는 열 단위 `SELECT (workspace_id, retain_until)` 단독.

### R6. 구버전 동작과 변경 없는 축

#### 구버전 호환
- **구 클라이언트 + 신 서버**: `GET /v1/workspaces/{ws}/inbox`의 선택 필드 `mentionRenotify`는 가산 변경으로 구 클라이언트가 안전하게 무시하며 기존 `items` · `nextCursor` · `unreadCount` · `approvalsPending` · `teamMemoryNotices`는 100% 동일하다. 구 클라이언트는 새 `POST` 라우트를 호출하지 않으므로 무영향이다.
- **신 클라이언트 + 구 서버(또는 롤백)**: `POST …/mention-renotify`는 구 서버에서 `404`를 받으며 클라이언트는 미지원 오류로만 처리한다(읽음 여부 추측 문구 금지). 구 서버의 `GET …/inbox`에 `mentionRenotify`가 없으면 신 클라이언트는 선택 필드로 조용히 생략해 일반 받은함으로 표시한다. 롤백 시 신규 테이블은 기존 테이블에 컬럼·트리거를 추가하지 않으므로 구 서버 동작에 영향 0건이다(ADR-0206 I5 호환 원칙).

#### 변경 없는 축 (명시적 비변경)
- **채널 순서**: 채널 정렬·`last_message_at`·`channel_seq` 무변경(공지 전체 끌올 금지).
- **배지**: `read_state.last_read_seq` · `read_state.mention_count` · `inbox_item.read_at` · `InboxPageDto.unreadCount` · iOS `badge_sync`(ADR-0109 D6) 무변경.
- **개인 예약(리마인더)**: ADR-0175 `message_reminder` 테이블·`/reminders` CRUD·폴링 경로 무변경(타인에게 리마인더 보내기 범위 밖 유지).
- **푸시·실시간**: `outbox` 발행 0건, `push_candidate` · `push_system` · `momo-push-relay` · APNs · 데스크탑 배너(ADR-0120 · ADR-0204 · ADR-0206) 무변경, Centrifugo 브로드캐스트 0건.
- **원문·투영**: `message` · `message.props` · `inbox_item` 스키마와 트리거 무접촉.

### R7. 구현 검증 계약 (후속 구현 칸 수용기준 뼈대)

1. **자격 양·음성 대조**: 본인 채널 텍스트 원글 + 직접 사람 1명 멘션 + 인용 없음 + 미수정 + `[24h, 7d)` → `202 Accepted`. DM · 보관 채널 · 스레드 답글 · 인용 답글 · 단체 멘션(`@channel` 등 혼합 포함) · 이름을 풀지 못한 `@` 토큰이 본문에 함께 있는 글(`mention_member_ids`가 1개여도 거절) · 복수 멘션(사람+에이전트 2명 포함) · 에이전트 단독 멘션 · 자기 멘션 · 수정한 글 · 24시간 미만 · 7일 이상 → `409 renotify_ineligible`; 타인 작성 글 → `403`; 비채널 멤버/삭제 글 → `404`; 에이전트 bearer · 개발자 토큰 → `403`.
2. **한도·멱등·동시성**: 원문당 1회(`409 already_requested`), 요청자·공간별 최근 24시간 3회(`429` + `Retry-After`), 동일 원문+동일 `clientRequestId` 멱등 `202`, 타 원문+동일 `clientRequestId` `409 request_id_conflict`, 병렬 동시 요청에서 원문 1회·24시간 3회 상한 불변.
3. **읽음 비공개 불변식**: 상대가 안 읽음·알림 켬 vs 이미 읽음·음소거·DND·채널 퇴장인 두 시나리오에서 `POST …/mention-renotify`의 HTTP 상태(`202`), 응답 본문 구조, 한도 차감, 감사 로그 구조가 완전히 동일하고 쓰기 tx에서 `outbox`·`read_state`·`inbox_item`·`notification_*` 변경 및 조회가 0건.
4. **수신자 본인 조회**: `GET /inbox` 첫 페이지·일반 사람 세션에서만 5조건(24h 미만 · 원문 접근/건전성 · 기존 `mention` 줄 · `read_at IS NULL` & `last_read_seq < seq` · DND/근무시간/음소거/`mentionHuman` 설정)을 통과한 최신 유효 1건만 `mentionRenotify`로 반환. 채널 커서 전진 또는 항목 읽음 직후 다음 조회에서 즉시 비노출. 개발자 토큰·후속 페이지는 생략. `items` 순서·`unreadCount`·`read_state` 불변.
5. **보존·정리·RLS FORCE**: 24시간 경과~7일 미만 구간에서 표시 비노출이지만 동일 원문 재요청 `409` 유지; `retain_until < now()` 스윕이 RLS-bound `momo_app` 풀에서만 삭제(`momo_notifier` 쓰기 권한 0); 타 워크스페이스 접근 차단(RLS FORCE) 및 같은 워크스페이스 타 멤버·발신자·관리자 조회 불가(`tenant_catalog_pg` 등록 포함).

### 구현 칸에 넘기는 것 (A1)

- **잠금 키 공간별 분리**: `pg_advisory_xact_lock`은 `(workspace_id, requester_member_id)`를 두 개 `int4` 인자 형태로 네임스페이스를 갈라 다른 공간과 키 충돌로 인한 불필요한 경합을 막고, 관련 단위·적합성 시험을 추가한다.
- **정리 SQL 형태**: `mention_renotify_request`는 append-only로 `momo_app`에 `UPDATE` 권한을 부여하지 않아 `SELECT … FOR UPDATE [SKIP LOCKED]`가 PostgreSQL 권한 검사(`42501`)로 거절된다. 따라서 `WITH doomed AS MATERIALIZED (SELECT id FROM mention_renotify_request WHERE workspace_id = $1 AND retain_until < now() ORDER BY retain_until, id LIMIT $2) DELETE FROM mention_renotify_request r USING doomed d WHERE r.id = d.id AND r.workspace_id = $1`의 `id` 서브셀렉트 단일 `DELETE`로 배치 정리한다(`DELETE`가 대상 행만 행 잠금하므로 동시 실행에도 멱등).
- **받는 사람이 숨기는 법**: 현재 수신자 억제 수단은 알림 설정 · DND뿐이므로, 시안 단계(R3)에서 「이 요청 숨기기」 동작이 필요한지 owner에게 확인해 반영 여부를 정한다.
- **조회 계획 확인**: `GET /inbox` 첫 페이지에 쿼리가 1개 추가되므로 `(workspace_id, target_member_id, created_at DESC, id DESC)` 인덱스 경로가 실제로 쓰이는지 `EXPLAIN`으로 확인한다.
- **쓰기 비조회 증명(R7 3항)**: 읽음 상태가 다른 두 상대의 응답 비교에 그치지 않고, 쓰기 tx가 `read_state` · `inbox_item` · `notification_*` · `push_token`을 조회하면 실제로 실패하도록(쿼리 로그 검증 또는 권한 박탈) 회귀 시험을 구성한다.

### 구현 결정 (#7508)

- **「이 요청 숨기기」 개별 닫기**: 이번에는 넣지 않는다. `mention_renotify_request` 표에 `dismissed_at` 등 수신 상태 열을 두는 것은 R5로 금지되며 쓰기·읽기 분리를 약화한다(시안에서 요구가 확정되면 요청 행을 변경하지 않는 수신자 전용 별도 표로 별도 결정한다).
- **이름을 못 푼 옛 `@이름` 원문**: `member_handle_alias` 별칭까지 푼 뒤에도 대상을 확정하지 못하면 fail-closed 거절(`409 renotify_ineligible`)을 유지한다(사용자 문구는 읽음 여부와 무관하게 유지하고 거절 이유를 세분하지 않는다).

<a id="created-signal-points-at-the-message"></a>
## 증보 4 (#8126, 2026-12-23): 새 항목 신호가 어느 글인지 말해요

- Status: **Accepted** (2026-12-23, planner). 독립 보안 검수 PASS(Blocker 0 · High 0)이고 Medium 2 · Low 5를 이 판에 문장으로 반영했어요. 공개 이벤트의 모양과 DB 트리거가 바뀌므로 이 Accepted가 구현 머지 조건이에요(ADR-0100). 구현은 보안 검수를 따로 받아요. 본문 D1 ~ D6 · D8과 증보 1 ~ 3은 바꾸지 않아요.
- 범위: 서버의 신호 하나(migration 331). 배너를 이 신호로 띄우는 것은 [ADR-0206](0206-notification-settings-v2.md) D17과 다음 칸(코어 · 데스크탑)이에요.
- 표기: `[V]` 코드로 확인 · `[재봄]` 버리는 PostgreSQL 18에서 migration 330까지 적용하고 `momo_app`으로 돌려 봄 · **[추정]** · [확인 필요].

### 까닭
데스크탑은 배너를 띄우려고 방마다 구독해요. 방이 많은 사람은 구독의 상한을 넘은 방에서 DM과 멘션 배너를 놓쳐요. 개인 통로에는 이미 같은 글의 신호가 와요 `[V]`. 그런데 이 신호로는 배너를 만들 수 없어요.
- 어느 글인지 말하지 않아요.
- `kind`가 틀릴 때가 있어요. **DM에서 나를 멘션한 글이 `kind: "dm"`으로 나가요** `[재봄]`. 글을 넣는 순간 신호가 만들어지고, 멘션은 같은 트랜잭션의 바로 다음 문장에서 더해지는데 그때는 신호가 다시 나가지 않아요. DM 배너는 처음에 꺼져 있어서, 이 값을 믿으면 나를 부른 글의 배너가 빠져요.

### N1. 신호의 모양
`inbox_item.created`의 `payload`예요. 새 칸만 굵게 적었어요. `type` · `v: 1` · 통로 · 멱등 키 · 지금 있는 칸의 이름과 모양은 그대로예요.

| 칸 | 값 |
|---|---|
| `workspace_id` · `member_id` · `item_id` · `channel_id` · `created_at` | 지금과 같음 |
| `kind` | `reasons`의 첫째. **이제 트랜잭션이 끝날 때의 값**이에요 |
| **`reasons`** | 그 항목의 까닭 전부, D2의 우선순위 순서. `reply_to_me` · `mention` · `thread_reply` · `dm` 가운데 하나 이상 |
| **`message_id`** | 그 글의 id(대문자, 다른 id와 같은 모양) |
| **`seq`** | 그 글의 `message.seq`(정수) |
| **`root_id`** | 스레드 답글이면 첫 글의 id, 아니면 `null`. 칸은 늘 있어요 |

- **본문은 싣지 않아요.** 미리보기 · 쓴 사람의 이름 · 방 이름 · 첨부도요. 개인 통로는 최근 50개를 7일까지 갖고 있어서(`infra/centrifugo.json` `[V]`), 실으면 지우거나 고친 글이 거기에 남아요. 쓴 사람의 id도 싣지 않아요: 글을 읽으면 알게 돼요.
- DM에서 나를 부른 글은 `reasons: ["mention", "dm"]`, 부르지 않은 글은 `["dm"]`이에요 `[재봄]`.
- 모르는 칸은 옛 앱이 무시해요. 지금 앱은 `type`과 `item_id`만 읽어요 `[V]`.

### N2. 언제 만드나 — 트랜잭션이 끝날 때 한 번
- 127의 트리거를 **미뤄지는 제약 트리거**(`DEFERRABLE INITIALLY DEFERRED`)로 바꿔요. 커밋 직전에 항목 줄과 글을 다시 읽어 신호를 만들어요. 신호는 여전히 글과 **같은 트랜잭션**의 outbox 줄이고, 줄 수도 그대로예요(받는 사람마다 하나).
- 함수는 지금처럼 **부른 쪽의 권한**으로 돌아요(SECURITY INVOKER). 커밋 때의 역할이 아니라 **항목 줄을 넣은 때의 역할**이에요(PostgreSQL 18, 시험으로 재요). 새 권한 · 새 표 · 새 역할은 없어요. `search_path`를 고정하고 표 이름에 스키마를 붙여요.
- 정책이 걸리는 역할인데 묶인 공간이 항목의 공간과 다르면(**빈 값도**) 아무 표도 읽지 않고 조용히 끝나요. 정책은 빈 값을 uuid로 바꾸다 오류를 내고, 커밋에서 나는 오류는 글까지 되돌리기 때문이에요.
- 커밋 때 아래면 **신호를 내지 않아요**: 항목이 없어짐, 이미 읽음, 글이 지워졌거나 읽을 수 없음, 5분 넘은 글. 여기서 「읽을 수 없음」은 **보낸 쪽의 눈**이에요. 받는 사람이 읽을 수 있는지는 여기서 보지 않고, N3의 읽기가 봐요. 지금의 규칙(태어날 때 읽음 · 오래된 글 · backfill은 조용함)을 끝에서 다시 보는 것이에요. 되돌린 트랜잭션은 아무것도 내지 않아요 `[재봄]`.
- 나중 트랜잭션에서 까닭이 늘어도 신호를 다시 내지 않아요(지금과 같아요). 지금 멘션은 늘 글과 같은 트랜잭션에서 적혀요 `[V]`.
- 순서: 이 신호는 같은 글의 `message.new`보다 뒤의 outbox 줄이 돼요(지금은 앞이에요). 통로가 달라서 원래 순서를 약속하지 않았어요. 받는 쪽은 어느 쪽이 먼저 와도 되어야 해요.

### N3. 받는 쪽이 지킬 것
신호는 「이 글을 보라」예요. **읽어도 된다는 허락이 아니에요.** 배너의 글은 지금 있는 읽기로 받아요: `GET …/channels/{channel_id}/messages?after={seq-1}&limit=1`. 그때 멤버십 · 나간 방의 하한 · 지움 · 게스트 규칙이 다시 걸려요.
1. **지운 글 · 다른 글이면 배너를 띄우지 않아요.** 지운 글은 같은 id가 본문 없이 `state: "deleted"`(`deletedAtMs`)로 와요. 하한 아래로 들어간 글은 다음 글이 올 수 있어요. 그래서 id가 다르거나, 지워졌거나, 답이 비어 있으면 끝이에요. 신호의 id는 대문자, 대화 읽기의 id는 소문자라서 **대소문자를 맞춰** 견줘요.
2. 2분 넘은 신호는 읽지 않아요. 다시 이어지면 지난 신호가 한꺼번에 와요.
3. 음소거 · 일시 중지 · 그 방을 보고 있음은 `channel_id`와 `root_id`만으로 먼저 걸러요. 서버의 신호는 음소거를 보지 않아요(D4).
4. **폭주는 읽기 전에 걸러요.** 글 하나가 받는 사람 수만큼의 읽기가 되기 때문이에요.
   - 방마다 60초에 6건까지만 읽어요. 7번째부터는 읽지 않고 띄우지도 않아요(ADR-0206 D17의 수, 같은 표의 스레드 배너와 같은 규칙). 받은함과 안 읽은 수에는 그대로 있어요.
   - 방 구독으로 같은 글을 이미 받았으면 읽지 않아요. `message_id`로 한 번만 띄워요.
   - 읽기 앞에 0 ~ 300 ms의 무작위 늦춤을 둬요 **[추정]**. 한 앱이 동시에 읽는 것은 4개까지예요 **[추정]**.
5. **읽지 못했으면 배너도 없어요.** 거절(403 · 404)이면 버리고 다시 부르지 않아요. 실패(503 · 시간 초과)면 2분 안에서 한 번만 더 읽어요. 배너의 방 · 쓴 사람 · 종류 · 글은 읽은 글에서만 가져오고, 신호만으로 만들지 않아요.
6. **`reasons`는 거르는 데만 써요.** 무엇을 띄울지는 읽은 글로 정해요. `reply_to_me`에는 에이전트가 내 글에 답한 것도 들어 있는데 데스크탑은 그것을 띄우지 않아요(ADR-0206). 내 글에 답하면서 나를 부른 글은 `mention` 없이 `reply_to_me`만 와요(D2의 규칙).
7. `message_id`가 없으면 옛 서버예요. 지금의 방 구독 배너를 써요.

### 이것으로 되지 않는 것
따라가는 스레드 · 승인 요청 · 내 맥의 권한 요청 · 허들은 이 신호로 옮기지 않아요. 받는 사람이 다르거나 신호가 없어요. 그 배너와 방 구독의 상한은 남아요.

### 공격과 막는 곳
| # | 시도 | 막는 곳 |
|---|---|---|
| 1 | 신호에서 글의 내용을 얻음 | id · 순번 · 닫힌 낱말뿐이에요. 본문이 섞이면 빨개지는 시험을 둬요 |
| 2 | 방을 나가거나 내보내진 뒤 통로에 남은 지난 신호로 글을 읽음 | id는 권한이 아니에요. 읽기가 그때의 멤버십을 봐요. 남는 것은 「그 방에서 그때 나에게 온 글이 있었다」이고, 그 사람이 이미 받았던 것이에요 |
| 3 | 남의 신호를 받음 | 받는 사람은 글을 저장하는 트랜잭션에서 정해지고(126) 이 증보는 바꾸지 않아요. 통로는 연결한 사람의 id와 맞아야 열려요 |
| 4 | 신호를 꾸며 배너를 띄움 | 앱은 통로에 직접 쓰지 못해요. outbox는 서버만 써요. 그래도 배너의 글은 읽은 글에서만 나와요 |
| 5 | 커밋 때 오류를 내서 보내기를 막음 | 지금도 이 트리거의 오류는 보내기를 되돌려요. 바뀌는 것은 오류가 나오는 때(문장 → 커밋)예요. 새로 거절하는 조건은 없어요 |
| 6 | 한 트랜잭션에서 공간을 바꿔 다른 공간의 outbox에 씀 | 공간은 보통 첫머리에 묶지만 중간에 바꾸는 곳이 셋 있어요(공간 만들기 · 키 작업자의 전환 · 초인종 기록). 글을 보내는 길과 겹치는 것은 없어요. 겹쳐도 함수가 먼저 공간을 견줘서, 다르거나 비어 있으면 신호만 없고 글은 저장돼요. 우회 역할(작업기)은 항목 줄의 `workspace_id`를 그대로 써요 |
| 7 | 받는 사람을 늘려 커밋을 늘림 | 받는 사람은 멘션 200명 + 스레드에 쓴 사람 **전부** + DM 상대예요. 스레드 쪽에는 상한이 없어요. 받는 사람마다 색인 읽기 둘이 늘고, 그동안 방의 순번 잠금을 쥐어요. 넘으면 안 되는 값을 받아들임 8에 정했어요 |
| 8 | 글을 연달아 보내 받는 앱들의 읽기를 몰리게 함 | N3-4의 60초 6건 · 이미 받은 글 · 무작위 늦춤. 서버의 대화 읽기에는 사람별 횟수 상한이 없어서 앱의 규칙이 막아요 |
| 9 | 트랜잭션 안에서 `search_path`를 바꿔 다른 표를 읽게 함 | 함수가 경로를 고정하고 스키마를 적어요 |

### 받아들임 조건 (되돌리면 빨개지는 것)
1. 실제 보내기로: 멘션 없는 DM은 `["dm"]`, 나를 부른 DM은 `kind: "mention"` · `["mention","dm"]`, 스레드 안의 멘션은 `mention`과 `thread_reply`가 함께. 셋 다 신호는 한 줄.
2. `message_id` · `seq` · `root_id`가 저장된 글과 같음. 스레드 답글이 아니면 `root_id`는 `null`.
3. `payload`의 칸 이름 전체가 N1의 열과 같음(하나 늘면 빨개짐). 본문 · 이름 · 방 이름이 어디에도 없음.
4. 같은 트랜잭션에서 읽음 · 지움 · 되돌림이면 신호 0. 묶인 공간이 커밋 전에 바뀌거나 **비워져도** 글은 저장되고 신호 0. 역할을 바꾼 뒤 커밋해도 신호는 그대로 1. 같은 글을 다시 보내도(`clientMsgId`) 늘지 않음.
5. 웹훅 신호의 항목(직접 넣는 길)과 에이전트가 쓴 글도 같은 모양. 에이전트 작업기(우회 역할)로 보내도 같음.
6. 멤버가 아닌 사람 · 내보낸 사람 · 쓴 사람 · 에이전트에게는 신호 0(지금과 같음).
7. N3의 읽기로 정확히 그 글이 옴. 지운 뒤에는 **같은 id가 지운 자리로**(`state: "deleted"`, 본문 없음) 오고 배너는 0. 방을 나간 뒤에는 거절됨.
8. 커밋이 느는 시간의 **상한은 95번째 백분위로 20 ms**예요. 멘션 200명과 참여자 200명 스레드 둘을 127의 트리거와 나란히 재서 PR에 적어요. 넘으면 합치지 않아요. 그동안 같은 방의 다음 글이 기다리기 때문이에요. 읽기 둘은 통계와 상관없이 색인으로 해요.
   측정 `[재봄]`(127 → 331, 트랜잭션 전체, 600번씩 번갈아, 바쁜 개발 맥): 멘션은 가운데 35.4 → 40.1 ms · 95번째 56.3 → 55.1 ms, 스레드는 가운데 24.0 → 27.9 ms · 95번째 42.3 → 43.4 ms.

### 기각한 것
| 안 | 까닭 |
|---|---|
| 신호에 본문이나 미리보기를 실음 | 지우거나 고친 글이 7일 남아요. 도우미의 초대 링크도 그대로 실려요 |
| 까닭이 늘 때 신호를 한 번 더 냄 | 같은 글에 두 신호가 와서 배너가 두 번 뜨거나, 앱이 기다렸다 합쳐야 해요 |
| 멘션을 글과 함께 넣도록 보내기를 바꿈 | 보내기의 정본 길을 크게 고쳐요. 다른 길로 넣은 글에는 닿지 않아요 |
| 앱 코드가 보내기 끝에서 신호를 만듦 | 만드는 곳이 여럿이라 하나를 빠뜨려요(D1이 트리거를 고른 까닭) |
| `kind`는 그대로 두고 `reasons`만 고침 | `kind`가 `reasons`의 첫째라는 약속(구현 메모)이 신호에서만 깨져요 |

### 이행과 되돌리기
- 서버 먼저예요. 앱은 칸이 있을 때만 새 길을 써요.
- 되돌릴 때는 127의 함수와 트리거로 되돌리는 migration을 하나 더 내요. 저장된 데이터는 바뀌지 않아요.
