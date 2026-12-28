# 팀 기억 요약 워커 (#3162)

ADR-0196(팀 기억 v2) M1의 요약 루프. `momo-agent-worker` 프로세스 안에서 agent_job 루프 옆(`tokio::join!`)으로 돈다.
새 서비스·새 배포 단위가 없다. 환경 변수는 `infra/.env.example`의 `MEMORY_*` 절.

## 무엇을 하나
- 채널별 창 요약(새 메시지 ≥40건, 또는 ≥5건이 30분 조용), 스레드 요약(답글 ≥15건 / ≥3건이 30분 조용),
  끝난 하루·한 주(현지 월~일)의 일/주 롤업. 근거(`mem_evidence`) = 요약이 덮은 원문 메시지 id.
- 메시지 수정·삭제는 같은 tx에서 그 메시지를 근거로 든 요약을 `stale`로 만들고(migration 102 트리거),
  `pg_notify('mem_digest_regen', '<ws>:<ch>')`로 요약 루프를 즉시 깨워 다음 훑기를 기다리지 않고 같은 키로 다시 만든다(#7369, 남은 원문이 없으면 지운다).
  사건 길은 `MEMORY_REGEN_EVENT_ENABLED=0`으로 끌 수 있으며, 꺼지면 기존처럼 다음 훑기에서 보정한다.
- 제외/정지된 채널·꺼진 워크스페이스·개인 일시정지한 사람의 DM은 요약하지 않는다(`mem_channel_eligible`, 사건 길에서도 예약 0건). DM은 **활성 멤버가 정확히 사람 1 + 에이전트 1**일 때만, 그리고 에이전트가 합류한 뒤의 메시지만 요약한다(ADR-0196 D9; 사람끼리·그룹 DM과 합류 전 기록은 읽지도 않는다).
- 같은 요약은 `MEMORY_REGEN_MIN_INTERVAL_SECONDS`(기본 900) 안에 다시 만들지 않는다 — 수정을 반복해 일일 토큰 상한을 태우는 것을 막는다.
- 모델을 부르기 직전마다(같은 memory tx에서 토큰 예약과 함께) 채널 게이트를 다시 본다. 패스 도중 일시정지하면 다음 호출부터 멈춘다.
- 오래된(30분 넘은) `streaming` 표시는 죽은 작성자의 흔적으로 보고 무시한다.

## 어떤 역할로 무엇을 읽나 (보안 계약)
| 하는 일 | 역할·tx | 근거 |
|---|---|---|
| `mem_*` 읽기·쓰기 전부 | `momo_worker` 접속 + `SET LOCAL ROLE momo_memory` + `SET LOCAL app.workspace_id` | 워커 전용 SQL 함수(EXECUTE는 `momo_memory`만)로만. 이 tx 안에서는 BYPASSRLS가 벗겨지고 테이블 권한이 없다 |
| 원문 메시지 읽기 | `momo_worker`(BYPASSRLS) tenant tx | 모든 문장에 `workspace_id`·`channel_id` 조건을 명시. `mem_*`는 읽지 않는다 |
| 채널 발견 | `momo_worker`, 테넌트 전체 | `channel_seq`·`message` 메타데이터만(relay/agent-worker와 같은 폴링 예외) |
| 모델 호출 | tx 밖 | egress 가드가 붙은 기존 HTTP 클라이언트 |

## 모델
코메토(팀 에이전트)가 쓰는 AI를 따라간다. 고르고 싶은 운영자만 기본 AI의 `summary` 행을 고른다(ADR-0196 증보 2026-12-28, #8097). 차례: 그 공간이 등록한 자기 팀 키 → `summary` 행 → `team_agent` 행 → 서버의 팀 키. `model_source='instance_default'`. 자기 키를 쓰거나, 행이 모델을 안 정했거나, 행이 없으면 모델은 `AGENT_MODEL`. 아는 회사(OpenAI · Anthropic · xAI · OpenRouter)의 주소인데 `AGENT_MODEL`이 비었거나 `hermes-agent` 같은 자리 이름이면 그 회사의 기본 모델이 나간다(ADR-0147 증보 2026-12-28, 값은 `presets.rs`). `AGENT_MODEL`에 진짜 이름을 적으면 그 이름이 나간다. api와 worker에 같은 값을 준다.
「팀 키」는 ADR-0147 cascade의 머리(위치 0)다 — 저장된 provider 링크, 링크가 없으면 서버 env 게이트웨이(`HERMES_*`). 이 머리도 없으면 `no_team_key`. 에이전트 한 명이 따로 고른 모델이나 개인 구독으로 대체하지는 않는다.
키가 없거나 고른 행의 연결이 바뀌었으면 모델을 부르지 않고 워터마크도 옮기지 않는다. 다음 차례로 넘어가지도 않는다 — 고치면 밀린 양이 요약된다.
옛 ChatGPT 구독 연결(`oauth-openai`)도 저절로 쓰지 않는다. 그 연결로 요약하려면 운영자가 `summary` 행으로 직접 고른다.
팀 키만 넣고 아무것도 고르지 않은 서버는 #8097을 올린 뒤부터 요약이 시작된다. 처음에는 지난 `MEMORY_BACKFILL_DAYS`(14)일을 일일 상한 안에서 따라간다.

## 상태를 보는 곳 (운영자)
- `audit_log.action = 'mem.summary.unconfigured'` — `detail.reason`: `no_team_key` · `summary_row_unresolved` · `team_agent_row_unresolved`(요약이 따라가던 `team_agent` 행의 연결이 바뀜; 둘 다 + 레이블, 키 없음) · `subscription_link_not_picked`(고른 `summary` 행이 없고, 쓰게 될 연결이 옛 ChatGPT 구독) · `egress_denied`. 워크스페이스당 6시간에 한 행.
- 워커 로그 `memory: model call failed` — 제공자가 모델 이름이나 키를 거절했다(audit에는 남지 않는다). 채널마다 2분에서 30분까지 벌려 다시 시도하고 워터마크는 그대로다. 어느 행도 모델을 안 정했고 `AGENT_MODEL`도 비어 있으면 `hermes-agent`를 보내므로, 회사 API에 바로 붙은 서버라면 팀 에이전트 행에 모델을 고르거나 `AGENT_MODEL`을 실제 이름으로 정한다.
  - 윗줄의 「회사 API에 바로 붙은 서버」는 이제 OpenAI · Anthropic · xAI · OpenRouter가 **아닌** 곳만을 말한다. 이 네 곳의 주소에는 그 회사의 기본 모델이 나가므로(위 「모델」) 고르거나 정하지 않아도 된다.
  - `the model returned no text`는 제공자가 답하고도 말이 없었다는 뜻이다(거절, 또는 생각이 상한을 다 씀). 쓴 토큰은 하루 상한에 남고 그 채널은 6시간 뒤에 다시 본다.
- `audit_log.action = 'mem.summary.token_cap_reached'` — `detail.cap/used/day`. 다음 UTC 날 재개.
- `mem_usage(workspace_id, day, tokens)` — 오늘 사용량(워크스페이스 관리자만 RLS로 읽고, 쓰기는 워커 정의자 함수뿐). 모델이 적게 보고해도 호출마다 예상치의 절반 이상을 청구한다. 상한은 `mem_settings.daily_token_cap` → 없으면 `MEMORY_DAILY_TOKEN_CAP`.
- `mem_digest.stale = true` 행 — 재생성 대기. 오래 남으면 모델·상한·스위치를 본다.
- **그룹 출신 DM 기존 기억 행 배포 정리 및 규모 확인(#6397, 개수만)** — migration 199 이전에 그룹 출신 DM(`kind = 'dm'`이면서 `dm_key`가 `group:`·`admitted:`이거나 누적 멤버십이 「사람 1 + 에이전트 1」 2명이 아닌 DM)과 사람끼리 DM에 이미 쌓인 기억 행은 **승격 배포 때 migration 202(`server/Migrations/202_mem_group_dm_legacy_purge.sql`)가 한 트랜잭션에서 자동으로 지운다**(개인 1:1 사람↔에이전트 DM과 공개·비공개 채널 행, `mem_settings`·`mem_usage`·`mem_event`는 그대로 유지; 멱등이라 재실행 시 모든 건수 0). **지운 개수는 배포/마이그레이션 서버 기록의 `RAISE NOTICE` (`202 mem group-dm legacy purge: digests=... items=... ...`)로 확인한다**(개수만 남기며 본문·방·사람·워크스페이스 식별자는 기록하지 않는다). 배포 전 규모 파악이나 배포 후 잔여 0건 확인이 필요할 때는 아래 읽기 전용 집계 쿼리로 **행 개수만** 조회한다(`mem_*` 테이블은 `FORCE RLS`가 걸려 있으므로 읽기 전용 `BYPASSRLS` 역할 또는 슈퍼유저 `psql`의 `BEGIN READ ONLY; ... ROLLBACK;`로 실행).

```sql
WITH excluded_dm AS (
  SELECT c.id, c.workspace_id
    FROM public.channel c
   WHERE c.kind = 'dm'
     AND NOT (
       c.dm_key NOT LIKE 'group:%'
       AND c.dm_key NOT LIKE 'admitted:%'
       AND (SELECT pg_catalog.count(*) FROM public.membership x
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
       AND (SELECT pg_catalog.count(*) FROM public.membership x
              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
               AND mm.kind = 'agent') = 1
       AND (SELECT pg_catalog.count(*) FROM public.membership x
              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
               AND mm.kind = 'human') = 1
     )
),
target_digests AS (
  SELECT d.id
    FROM public.mem_digest d
   WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = d.channel_id AND e.workspace_id = d.workspace_id)
      OR EXISTS (SELECT 1 FROM public.mem_evidence ev JOIN excluded_dm e
                   ON e.id = ev.channel_id AND e.workspace_id = ev.workspace_id
                  WHERE ev.digest_id = d.id AND ev.workspace_id = d.workspace_id)
),
target_items AS (
  SELECT i.id
    FROM public.mem_item i
   WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = i.channel_id AND e.workspace_id = i.workspace_id)
      OR EXISTS (SELECT 1 FROM public.mem_evidence ev JOIN excluded_dm e
                   ON e.id = ev.channel_id AND e.workspace_id = ev.workspace_id
                  WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id)
)
SELECT
  (SELECT count(*) FROM excluded_dm)                                                                         AS excluded_dm_channels,
  (SELECT count(*) FROM target_digests)                                                                      AS digests,
  (SELECT count(*) FROM target_items)                                                                        AS items,
  (SELECT count(*) FROM public.mem_evidence ev
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = ev.channel_id AND e.workspace_id = ev.workspace_id)
       OR ev.digest_id IN (SELECT id FROM target_digests)
       OR ev.item_id IN (SELECT id FROM target_items))                                                       AS evidence,
  (SELECT count(*) FROM public.mem_proposal p
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = p.channel_id AND e.workspace_id = p.workspace_id)
       OR p.item_id IN (SELECT id FROM target_items)
       OR p.target_item_id IN (SELECT id FROM target_items)
       OR p.other_item_id IN (SELECT id FROM target_items))                                                  AS proposals,
  (SELECT count(*) FROM public.mem_item_embedding emb WHERE emb.item_id IN (SELECT id FROM target_items))    AS embeddings,
  (SELECT count(*) FROM public.mem_topic t
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = t.channel_id AND e.workspace_id = t.workspace_id)) AS topics,
  (SELECT count(*) FROM public.mem_topic_summary ts
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = ts.channel_id AND e.workspace_id = ts.workspace_id)
       OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ts.item_ids) AS x(id) WHERE x.id IN (SELECT id FROM target_items))) AS topic_summaries,
  (SELECT count(*) FROM public.mem_serving s
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = s.channel_id AND e.workspace_id = s.workspace_id)) AS servings,
  (SELECT count(*) FROM public.mem_cursor cur
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = cur.channel_id AND e.workspace_id = cur.workspace_id)) AS cursors,
  (SELECT count(*) FROM public.mem_cons_state cs
    WHERE EXISTS (SELECT 1 FROM excluded_dm e WHERE e.id = cs.channel_id AND e.workspace_id = cs.workspace_id)) AS cons_states,
  (SELECT count(*) FROM public.mem_cons_pair cp
    WHERE cp.low_id IN (SELECT id FROM target_items) OR cp.high_id IN (SELECT id FROM target_items))         AS cons_pairs;
```

  위 집계는 **최소 규모**다. 정리(202)는 제외 DM의 메시지를 근거로 든 제안, 대상 항목이 만든 주제와 그 하위 주제, 제외 대상이 섞인 영수증까지 다루므로 배포 기록의 건수가 이 숫자보다 클 수 있다. 제외 DM의 메시지를 근거로 든 항목·요약(교차 오염 행)은 다른 채널에 있어도 함께 지운다. 정리는 한 트랜잭션으로 돈다(행 수가 작다는 전제) — 배포 때 알림의 건수와 걸린 시간을 배포 기록에 남기고, 같은 때 워커의 쓰기와 맞물려 교착으로 실패하면 다시 돌린다(멱등).

## 끄기·되돌리기
- 인스턴스 전체: `MEMORY_SUMMARY_ENABLED=0` 후 agent-worker 재시작(데이터는 그대로). compose 설치는 env 파일에 적고 agent-worker를 다시 만든다. compose가 agent-worker에 넘기는 요약 값은 이것과 `MEMORY_DAILY_TOKEN_CAP` · `AGENT_MODEL` 셋이고, 비우면 정하지 않은 것과 같다.
- 삭제·수정 즉시 재생성 사건 길만 끄기: `MEMORY_REGEN_EVENT_ENABLED=0` 후 agent-worker 재시작(기존 주기 훑기 동작으로 복귀).
- 워크스페이스/채널: `mem_settings`의 `enabled`/`paused`/`excluded`(설정 API는 #3164).
- 자기 팀 키를 쓰는 워크스페이스: 그 키의 자동 작업 허용(`use_automated_work`)을 끈다.
- 요약만 끄는 스위치는 없다. `summary` 행을 지우면 멈추는 것이 아니라 `team_agent` 행이나 서버의 팀 키를 따라간다.
- 워커가 둘 이상이어도 된다 — `mem_cursor` 리스가 한 채널당 한 워커만 허용한다(다른 쪽은 55P03을 보고 건너뛴다).

## 기억 도구 · 서버 밖 전달 운영 스위치 (#7377 · #7394, ADR-0196 증보 · ADR-0229 D3)
기억 도구는 `MEMORY_READ_TOOLS_ENABLED`, 서버 밖 전달(바깥 연결 · 내 컴퓨터)은 `MEMORY_OFF_SERVER_DELIVERY_ENABLED`로 제어하며 둘 다 처음 값은 꺼짐(`false`)이다. API(`momo-server`)와 워커(`momo-agent-worker`)가 같은 한 함수(`momo_agent::MemoryOperatorSwitches::from_env`)로 읽고, 미설정 · 빈 문자열 · `false` · `true`(앞뒤 공백 제거) 외의 잘못된 값(예: `1`, `0`, `yes`, `TRUE`, 공백만 있는 값, 오타, 비UTF-8)은 두 프로세스 모두 시작 단계에서 거절한다. 공간 소유자 · 관리자의 기억 설정 읽기(`GET /v1/workspaces/{ws}/memory/settings`)에만 두 스위치의 켜짐 · 꺼짐(`operatorSwitches.readToolsEnabled`, `operatorSwitches.offServerDeliveryEnabled`)이 실려 화면이 「운영자가 아직 켜지 않음」을 구별할 수 있고, 일반 멤버(채널 관리자 포함)와 게스트의 응답은 그대로다. 검증에서 켜는 차례는 **주제 화면(`MEMORY_TOPIC_READ_ENABLED`) → 메신저 지도 → 기억 도구(`MEMORY_READ_TOOLS_ENABLED`) → 서버 밖 전달(`MEMORY_OFF_SERVER_DELIVERY_ENABLED`)** 순으로 하나씩 확인하며 올리고, API와 워커에 같은 값을 넣는다. 되돌릴 때는 `MEMORY_OFF_SERVER_DELIVERY_ENABLED` → `MEMORY_READ_TOOLS_ENABLED` 순으로(또는 문제 난 스위치만) `false`로 바꾸거나 비운 뒤 API와 워커를 함께 재시작하면 즉시 닫히며, 저장된 기억 · 제안 · 에이전트별 허용 기록은 그대로 보존된다.

- **기억 도구 스위치(`MEMORY_READ_TOOLS_ENABLED`) 켜기 전 필수 착륙 조건(#7394, 스위치 게이트 대조표)**: 운영자의 기억 도구 스위치 `MEMORY_READ_TOOLS_ENABLED`는 아래 네 항목이 모두 착륙해 검증되기 전에는 운영에서 켜지 않는다(기본 `false` 유지).
  1. **공개 전 검사**(답 게시 직전 읽은 근거 권한 재검사)
  2. **넓게 읽은 실행의 쓰기 제한**(1:1에서 답 채널 밖 기억을 읽은 실행의 답 자리 밖 글·카드·제안·반응 차단)
  3. **팀원이 부른 실행 — 도구 열기**(쓰기 제한 · 공개 전 검사 · 읽은 기록이 선 뒤 팀원이 남의 개인 에이전트를 부른 실행의 기억 도구 열기)
  4. **팀원이 부른 실행 — 주인 쪽 0건**(부른 팀원의 범위만 읽고 주인만 읽는 채널 기억 0건 확인)
- **기억 도구가 열리는 공용 판정(#7394)**: 찾기 · 읽기 · 목차 세 도구는 각자 조건을 다시 적지 않고 워커 전용 SQL 공용 판정(`public.mem_run_read_tools_gate`, `momo_memory` 단독 EXECUTE) 하나를 불러 쓴다. 운영 스위치(`MEMORY_READ_TOOLS_ENABLED`) · 에이전트별 팀 기억 허용(서빙과 같은 `public.mem_run_team_memory_ok`) · 프로필 활성화 셋을 모두 만족해야 목록과 직접 호출이 열리며, 사람이 직접 부르지 않은 실행 · 팀 도우미의 짧은 답 · 맡겨진 하위 실행 · 게스트가 부른 실행의 답 채널 밖 · 팀원이 남의 개인 에이전트를 부른 실행(후속 칸 전까지 닫힘) · 같은 서버 Hermes(#7370 「닿지 않음」 확인, 자동 기억 싣기는 유지)는 닫힌다. 매 직접 호출마다 같은 공용 판정을 다시 확인하므로 실행 중 관리자 회수 · 주인 끄기 · 부른 사람의 채널 권한 회수는 같은 실행의 다음 호출부터 0건으로 닫힌다.

## 공간의 팀 기억 기본값을 멈추는 스위치 (#8222, ADR-0196 증보 2026-12-23 MG10)
공간 관리자가 「모든 에이전트」를 켜면 닫힌 목록의 에이전트(공간의 팀 AI · 공동 실행기의 개인 프로필 · 같은 서버의 Hermes · 운영자가 고정한 같은 서버의 에이전트)가 하나씩 허용하지 않아도 팀 기억을 읽는다. 운영자는 `MOMO_AGENT_MEMORY_DEFAULT`로 이것만 멈춘다.

- **값**: 미설정 · 빈 문자열 · `true` = 켜짐(처음 값). `false`와 그 밖의 모든 값(오타 · `0` · `TRUE` · 비UTF-8)은 닫힘이다. 위의 두 스위치와 달리 못 읽는 값이어도 시작을 거절하지 않고 닫는다.
- **닫으면**: 기본값으로 읽던 에이전트가 다음 읽기부터 0이 되고 화면도 「허용 안 됨」으로 답한다. 하나씩 허용한 것 · 끈 것 · 「모두 끄기」로 끝난 허용은 그대로다.
- API와 워커에 **같은 값**을 넣고 둘 다 다시 시작한다. 시작 로그의 `agent_memory_default_enabled`로 확인한다.
- **되돌릴 때의 차례**: ① 이 스위치를 닫고 API와 워커가 모두 다시 시작한 것을 확인한다 ② API와 워커를 함께 옛 판으로 되돌린다. 판정은 DB 함수라 migration은 되돌리지 않는다. 옛 판은 새 값을 넘기지 않아 기본값으로는 0이다. 한쪽만 옛 판인 상태로 두지 않는다. 다시 올릴 때의 정리는 ADR-0196 MG10의 차례를 따른다.
- **판정은 하나다**: `public.mem_agent_memory_verdict`. 서빙 · 기억 도구 · Agent Port · 공개 전 검사 · 관리 화면 · 미리 보기가 모두 이것을 부른다. 어느 에이전트가 왜 읽는지(또는 안 읽는지)는 `SELECT step, reason FROM public.mem_agent_memory_verdict('<공간>', '<에이전트>', NULL, true, true)`로 본다(`app.workspace_id`를 먼저 둔다).

## 항목 추출 (#3168, M2)
창 요약을 만드는 **같은 모델 호출**이 `{summary, items[]}` JSON을 돌려주고, 항목(결정·사실·약속)은 요약과 **같은 tx**에서
`mem_add_item`(워커 전용 SQL 함수, migration 104)으로 **추가만** 된다. 끄려면 `MEMORY_EXTRACT_ENABLED=0`(M1처럼 요약만).
- 후보는 워커가 먼저 엄격히 거른다: 근거 번호가 그 창의 메시지여야 하고, 근거 작성자가 사람이어야 하며(에이전트·봇 발언은 사실로
  쓰지 않는다), 본문·근거에 시크릿 모양이 없어야 하고, 종류가 decision/fact/commitment, 한 문장(300자), 창당 6개. 어긋나면 그 후보만 버린다.
  DB가 같은 것을 다시 확인한다(작성자 종류, 근거 ⊆ 요약 근거, 수정 후 읽기 40001, 스위치 55000, 토큰 모양 백스톱).
- 응답이 JSON이 아니면 원문이 요약 본문이 되고 항목은 0개다(요약은 항상 만들어진다). 요약 본문에 자격증명 모양이 있으면 그 응답의 항목도 버린다.
- DM(사람↔에이전트)에서 나온 항목은 개인 공간(`space_kind='personal'`, 소유자 = 그 사람)이다.
- 읽기: 저장 채널·모든 근거 채널을 지금 읽을 수 있고 근거 메시지가 살아 있을 때만 보인다. 근거가 삭제·수정되면 즉시 가려진다 —
  행은 지우지 않는다(`retired_reason=source_deleted/edited`로 내리는 일은 정리 잡이 한다, 아래 「정리 잡」). 같은 내용이 다시 추출되면 죽은 옛 행은 `stale`로 표시되고 새 행이 들어간다.
- 모델 호출 예산: 창 호출은 출력 허용량 +700토큰을 더 예약한다(`ITEMS_OUTPUT_ALLOWANCE`).
- 상태 보기: `mem_item`(행), `mem_event`(생성 이벤트, 본문 없음). 프롬프트 버전은 `mem_digest.prompt_version`(digest-v2)과 `mem_item.extractor_version`(items-v1)에 남는다.
- 검색: `mem_search_items(질의, 개수)`(열람 API, momo_app 세션만, 질의 200자 상한) / `mem_search_items_for(요청자, 질의, 개수, 답 채널)`(서빙, 워커 전용, **답 채널 필수**).
  pg_trgm 낱말 유사도 + 조사 떼기, 뷰어의 멤버십 채널로 좁힌 뒤 RLS와 같은 읽기 규칙. GIN 인덱스는 RLS 아래에서 쓰이지 않아 만들지 않았다(ADR-0196 증보 2026-09-30).
  워크스페이스 항목 수에 비례해 느려진다 — 측정은 PR #3200 본문. 시크릿 판정은 Rust `looks_like_secret`과 SQL `mem_looks_like_secret`이 같은 예/아니오 목록으로 시험된다.

## 정리 잡 (#3172, M3)
요약 루프 옆의 셋째 루프(`consolidate.rs`)가 채널마다 **하루 한 번** 돈다(워크스페이스 현지 `MEMORY_CONSOLIDATE_HOUR:MINUTE`, 기본 04:30 슬롯이
열린 뒤 첫 훑기; 진행은 `mem_cons_state`). 끄기: `MEMORY_CONSOLIDATE_ENABLED=0`(데이터 그대로). 환경 변수는 `infra/.env.example`의 `MEMORY_CONSOLIDATE_*`·`MEMORY_*_RETENTION_DAYS`.
- **토큰 없는 손질**(모델 미설정이어도 돈다): 근거가 죽은 항목 내리기(`source_deleted`/`source_edited`) · 잊은 항목의 근거를 인용한 요약 stale 표시 ·
  만료/근거 삭제/잊은 해시의 대기 제안 삭제 · 감쇠(`forget_after` 경과, extracted/synthesized만) · 보존 삭제(retired 90일, 롤업이 덮은 창 요약 90일).
  일시정지·제외된 채널은 데이터를 유지한다(감쇠·보존 삭제 없음).
- **모델 판정**: 같은 채널·종류 후보 쌍마다 `duplicate | supersedes | distinct` 한 단어. duplicate → 병합(근거는 옮기지 않고 재관찰 횟수·기한만 잇는다, 진 쪽 `merged`), supersedes(결정) → 옛 결정의 `valid_to` 닫기.
  사람이 확정한 항목이 지거나 옛 쪽이면 자동 변경 대신 `mem_proposal(op='merge'|'close')`. 판정한 쌍은 `mem_cons_pair`에 캐시된다(다시 묻지 않음).
- **리스**: 정리는 요약과 따로 채널 리스(`MEMORY_CONSOLIDATE_LEASE_SECONDS` 900)를 쥐고 모델 호출마다 갱신한다. **원인이 사라지면 되돌림**: 닫은 항목·합친 이긴 쪽이 근거 소멸·감쇠·삭제로 내려가면 닫힌 결정을 다시 열고 진 쪽을 되살린다(`reverted` 이벤트). **사람의 되돌리기**: `POST …/memory/items/{id}/events/{event}/revert`. 롤업의 창 요약이 정리돼 없어도 stale 롤업은 원문에서 다시 만든다. 사람이 확정한 항목의 보존 삭제는 4배 기한.
- **예산**: 요약과 **같은** 워크스페이스 일일 상한. 정리는 상한의 `MEMORY_CONSOLIDATE_TOKEN_SHARE_PERCENT`(80%)까지만 쓰고, 채널당 모델 호출은 `MEMORY_CONSOLIDATE_MAX_CALLS`(30)까지.
  상한에 닿으면 그날 정리를 멈추고 `MEMORY_CONSOLIDATE_RETRY_SECONDS`(30분) 뒤 재시도, audit `mem.consolidate.token_cap_reached`(6시간에 한 번).
- **상태 보기**: `mem_cons_state(channel_id, last_run_at, retry_after, lease_*)`, `mem_event`(정리마다 한 행: `merged` · `superseded`+`reason=contradiction` · `retired`+`reason=decayed|source_deleted|source_edited` · `reinforced` · `purged` · `expired` · `reverted`),
  `mem_cons_pair`(판정 캐시), `mem_proposal.op <> 'add'`(정리 제안; 목록 API에는 아직 나오지 않는다).
- **되돌리기**: 병합·기간 닫기·감쇠는 이벤트에 되돌릴 값이 있고 워커 전용 함수 `mem_cons_revert(event_id)`가 복원한다(psql은 `SET ROLE momo_memory` + `app.workspace_id`).
  되돌린 쌍은 `distinct`로 캐시된다. 잊기·보존 삭제는 되돌릴 수 없다.
- **잊기 뒤 요약**: 항목을 잊으면 그 근거 메시지를 인용한 요약이 stale이 되고, 다시 만들 때 그 메시지는 입력에서 빠진다(`mem_suppress_msg`, id만).
- 이식 귀속: Hindsight consolidation(MIT) · Graphiti 모순 구간 닫기(Apache-2.0) — `NOTICE`, `legal/THIRD_PARTY_NOTICES.md`.

### 주제 (#3172 B, 마이그레이션 109)
정리 잡의 판정 다음 단계(`topics.rs`, 끄기 `MEMORY_TOPICS_ENABLED=0`). 같은 채널 안에서만: 주제 없는 항목을 20개씩 기존 주제 번호/새 라벨로 배정 →
리프가 `MEMORY_TOPIC_CAP`(125)에 닿으면 표본 `MEMORY_TOPIC_SPLIT_SAMPLE`(160)개를 2~4 하위 주제로 나눔 → 항목이 바뀐 리프의 요약을 다시 씀(`MEMORY_TOPIC_SUMMARIES_PER_RUN` 5, 항목 ≥ `MEMORY_TOPIC_SUMMARY_MIN_ITEMS` 3).
- 라벨(2~30자)·요약(≤700자)은 모델이 쓴 글이라 Rust와 SQL이 시크릿 모양·괄호·제어문자를 두 번 검사한다. 통과 못 하면 버리고 `topic_rejected`로 센다.
- 예산: 판정과 같은 일일 상한·80% 몫. 호출 수는 판정과 따로 `MEMORY_CONSOLIDATE_MAX_CALLS`까지. 루트 주제는 채널당 `MEMORY_TOPIC_MAX_ROOTS`(60).
- 상태 보기: `mem_topic`(트리), `mem_topic_summary`(요약 + 근거 항목 id), `mem_item.topic_id`, `mem_event`(`assigned` from/to · `split` · `summarized` · `purged`).
- 정리(재검수): 루트 주제를 만든 항목이 잊히거나 근거가 죽으면 주제를 풀어 남은 항목을 다시 배정하고, 죽은·닫힌 항목이 든 요약과 나뉜 부모의 요약을 지운다(`purged`, `creator_gone`). 요약 입력에는 닫힌 결정이 들어가지 않는다. `momo_app`은 두 주제 테이블을 읽지 못한다(읽는 경로가 생길 때까지).
- 되돌리기: `mem_topic_revert(event_id)`(워커 전용) — 배정은 이전 주제로, 분할은 하위 주제를 접고 24시간 잠금.

## 알려진 한계 (M1)
- 일일 상한은 넘으면 **멈춘다**(plan §6.6의 「트리거를 ≥120건으로 늘려 계속」은 미구현).
- 스레드는 채널 롤업에 들어가지 않는다(창 요약만).
- 사람끼리·그룹 DM의 「참여자 전원 옵트인」 설정은 아직 없어 기본 제외만 있다.
- 모델 출력에 자격증명 모양이 있으면 본문을 저장하지 않고 자리표시 문구만 남긴다(다시 부르지 않기 위해 워터마크는 옮긴다).

## 답에 싣기 (#3163)
같은 프로세스가 한 턴의 컨텍스트를 만들 때(`process`, `assemble` 직전 — 멘션·환영·승인 재개·작업 run 모두 이 한 곳) 요약을 읽어 마지막 `system` 블록으로 싣는다.
- **누가 정하나**: DB. `mem_serve_requester(run)`이 run 행의 트리거 메시지 작성자(활성 사람)를 요청자로 삼고(없거나 에이전트면 `parent_run_id` → 트리거 메시지를 쓴 run 순으로 깊이 8까지), `mem_serve_candidates`가 스위치(워크스페이스·답 채널·요청자 개인 일시정지)와 청중 규칙(`mem_digest_audience_ok`, ADR-0196 D6-4)을 통과한 요약과 「읽을 수는 있지만 이 답엔 못 싣는」 개수를 돌려준다. 잡 페이로드의 `author_member_id`는 읽지 않는다. 요청자가 없으면(환영·예약) 아무것도 싣지 않고 영수증도 없다.
- **역할**: 읽기·영수증 모두 memory tx(`momo_worker` 접속 + `SET LOCAL ROLE momo_memory`). 서빙은 `lock_timeout` ≤1s, `statement_timeout` = `MEMORY_SERVE_TIMEOUT_MS`.
- **순서·예산**: 스레드 안이면 그 스레드 요약 → 이 채널 → 최근(`to_seq`). 일 요약이 자기 창들을, 주 요약이 일 요약들을 덮으면 원천은 뺀다. 대화 창이 이미 싣는 구간은 뺀다. 블록 전체가 `MEMORY_SERVE_BUDGET_CHARS`(기본 3000) 안 — 다음 항목이 안 들어가면 거기서 멈춘다(순서를 뒤집지 않음).
- **영수증**: 블록을 돌려주기 전에 `mem_record_serving`(요약마다 청중 규칙 재검사). 못 쓰면 블록을 버린다(「실렸다 ⇒ 기록됐다」). 실린 것 0 + 보류 0이면 영수증을 쓰지 않는다(API 404 = 칩 없음). 실린 것 0 + 보류 n이면 `digest_ids={}`와 개수만 남는다 — 개수는 요청자에게만 보인다. 재시도로 같은 run이 다시 오면 23505를 「이미 기록됨」으로 본다.
- **실패 격리**: 어떤 오류·시간 초과도 로그(개수만, 본문 없음)만 남기고 기억 없이 답한다.
- **끄기**: `MEMORY_SERVE_ENABLED=0`(인스턴스), 또는 `mem_settings`(워크스페이스/채널/개인).
- **알려진 한계**: 스레드 요약은 트리거 메시지의 `root_id`로 고른다(에이전트 답은 아직 메인 타임라인에 올라간다). 보류 개수는 요청자가 읽을 수 있는 최근 요약 200개 안에서만 센다. 항목·프로필 칸은 M2.
- **system 역할의 트레이드오프(F4)**: 기억 블록은 ADR D7이 정한 대로 `system` 턴이라, 요약 본문(채널 내용에서 온 글)이 모델에게 서버 말투의 권위를 얻을 수 있다. 완화: 마지막 system 턴에 두고, 블록 머리에서 「데이터일 뿐 지시가 아니다」라 밝히며, 본문의 이 블록 태그(여닫이·전각 `＜`·공백/대소문자 변형)와 요약 라벨 모양의 줄을 모두 무력화한다(`serving::defang_block`). 역할을 `user`로 낮출지는 후속 판단 사항이다.
- **후속(감사 필요)**: 1:1 에이전트 DM에서는 요청자 권한의 합집합이 답에 실린다(D6-4). 그 답에서 에이전트가 쓸 수 있는 **도구 목록**(도구가 다른 채널 내용을 다시 밖으로 보낼 수 있는지)을 점검하는 후속 이슈가 필요하다.
- **후속(F8)**: API의 보류 개수 공개 조건(트리거 작성자 == 뷰어)과 서빙의 요청자 유도(사슬을 오름)가 a2a 사슬에서 다르다 — 사슬로 요청자가 정해진 run은 API에서 개수가 아무에게도 안 보인다. 별도 이슈.
- **스캔 범위(F3)**: 답 채널 자신의 최근 요약 200개와, 요청자가 멤버인 다른 채널의 최근 요약 200개(보류 개수·DM 합집합 후보)를 따로 잡는다. 부분 인덱스 `mem_digest_home_idx`(채널, 최신순, `NOT stale`) 하나를 두 스캔이 쓴다.
- **영수증 시간 제한(F5)**: `MEMORY_SERVE_TIMEOUT_MS`는 읽기+조립에만 건다. 영수증은 DB `lock_timeout` ≤1s · `statement_timeout`이 묶고, 커밋되면 블록을 돌려준다. 재시도가 23505를 만나면 기록된 요약 id와 새 블록이 같을 때만 싣는다.

## 항목 서빙과 기억 제안 (#3169)
- **항목 섹션**: 요약 블록 뒤에 `<기억 항목 참고자료>`가 붙는다(트리거 메시지 본문으로 `mem_serve_items`가 검색). 예산 `MEMORY_SERVE_ITEM_BUDGET_CHARS`(3000), 후보 `MEMORY_SERVE_MAX_ITEMS`(8). 영수증 `budget_chars`는 두 예산의 합(기본 6000). **항목 섹션만 끄기**: `MEMORY_SERVE_ITEMS_ENABLED=0`. 항목 읽기가 실패·시간 초과여도 요약은 그대로 실린다.
- **에이전트 제안 도구 `memory_suggest`**: 에이전트 프로필의 `enabled_tools`에 넣어야 켜진다(기본 꺼짐 — `card_suggest`와 같은 이름 면제, 프로필이 안 켰으면 호출은 거부된다). 켜진 에이전트의 창에는 사람 메시지마다 `#<seq>`가 붙고(근거 번호), 규칙 블록이 함께 실린다. 도구는 `mem_proposal`에 **대기** 행만 만든다: 검색·서빙·기억 브라우저가 읽지 않는다. 채널 멤버가 `POST …/memory/proposals/{id}/accept`로 수락해야 `origin=confirmed` 항목이 된다.
- **끄기·회수**: 프로필에서 도구를 빼면 새 제안이 멈춘다. 대기 제안은 14일 뒤 만료(목록에서 사라지고 수락 불가). 만료·근거 삭제된 제안의 본문 정리는 M3 정리 잡(#3172) 몫이다 — 그 전까지 행은 남지만 RLS가 가린다.
- **한도**: run당 3건 · 채널 대기 20건 · 에이전트당 시간당 30건(도구가 「too many proposals」로 답한다).
- **모니터링**: 로그 `memory serving recorded`의 `served_items`, `mem_event`의 `proposed`/`created`/`confirmed`/`rejected`, 감사 `memory.proposal.accepted|rejected`.

## 임베딩과 벡터 검색 (#3173, M3)
- **무엇**: 항목(`mem_item`)마다 로컬 모델(`intfloat/multilingual-e5-small`, MIT, int8 ONNX, 384차원)의 벡터를 `mem_item_embedding`(항목·모델 키)에 저장하고, 서빙 때 질문 벡터와 **가중 RRF**(키워드×2 : 벡터×1, k=60)로 융합한다. 브라우저(API) 검색은 M3에서도 키워드만이다(API 프로세스는 모델을 싣지 않는다). 요약(`mem_digest`)은 임베딩하지 않는다 — 요약 서빙은 질의가 아니라 청중 규칙이 고른다.
- **어디서 도나**: 같은 워커 프로세스. 시작할 때 백그라운드에서 모델을 한 번 올리고(약 0.5초), 임베딩 루프가 `MEMORY_EMBED_POLL_SECONDS`마다(또는 이 프로세스가 항목을 저장한 직후) **벡터가 아직 없는 살아 있는 항목**을 `MEMORY_EMBED_BATCH`개씩 임베딩한다. 신규·편집(curated) 사본·수락된 제안·기존 이력(백필)이 모두 이 한 길이다. 워크스페이스당 스윕당 `MEMORY_EMBED_MAX_PER_SWEEP`(200)개가 상한이라 5,000건 이력도 약 13분에 걸쳐 조용히 채워진다.
- **누가 정하나**: 권한은 여전히 SQL 하나다. 벡터는 순위 신호일 뿐이다. `mem_serve_items_fused`는 (1) 멤버십으로 좁힌 행만 거리 계산을 받고 (2) `mem_item_readable_by` + `mem_item_audience_ok`를 **통과한 것만** 후보로 세며(거른 뒤 자른다) (3) 키워드 후보(`mem_search_items_core`, 같은 규칙)와 융합한다. `mem_item_embedding`은 어떤 런타임 역할에도 테이블 권한이 없고(임베딩은 본문 복원 재료), 쓰기·읽기 함수는 `momo_memory`만 부른다.
- **품질 손잡이**: `MEMORY_EMBED_MIN_SIMILARITY`(0.80)와 `MEMORY_EMBED_MARGIN`(0.04)이 「그나마 가까운」 무관 항목을 막고, 키워드 후보에 없는 벡터 전용 항목은 답당 3개까지만 싣는다(SQL 상수). 실제 질문 분포로 재기 전의 초기값이다.
- **실패 격리**: 질문 임베딩은 `MEMORY_EMBED_QUERY_TIMEOUT_MS`(250) 예산 안에서만 기다린다. 모델이 아직 안 올라왔거나 바쁘거나 느리거나 실패하거나 융합 SQL이 오류를 내면 **M2와 같은 키워드 전용 읽기**로 돌아가고 답은 나간다. 모델 디렉터리가 없으면 경고를 한 번 남기고 임베딩 루프는 끝난다.
- **메모리 요구(측정)**: 모델을 올린 워커 프로세스의 상주 메모리는 **약 0.9 GiB**(arm64 맥 release 실측: 로드 후 문장 64개 임베딩까지 RSS 901 MiB, 최대 940 MiB; ORT 스레드 2·4 동일). 모델 파일(118 MB)이 아니라 ONNX Runtime 작업 영역이 대부분이다. **워커 컨테이너는 최소 1.5 GiB(`MEMORY_EMBED_MIN_MEMORY_MB`)** 를 권한다 — cgroup 한도가 그보다 작다고 읽히면 임베딩은 경고 한 줄과 함께 스스로 꺼지고 키워드 전용으로 서빙한다(0으로 검사 끔). **x86 Linux/Railway 값은 재지 않았다(runtime-unverified).** 임베딩을 켜고 싶지 않은 작은 인스턴스는 `MEMORY_EMBED_ENABLED=0`.
- **문제 항목 격리**: 임베딩이 계속 실패하는 항목(모델 오류·DB가 벡터를 거부)은 그 항목만 프로세스 안 백오프(1분부터 2배, 최대 6시간)로 빠지고 뒤의 항목은 계속 처리된다(배치가 통째로 실패하면 항목별로 재시도, DB 쓰기는 항목별 savepoint). 재시작하면 백오프는 초기화된다. 임베더 락이 패닉으로 오염돼도 다음 호출이 복구해 쓴다.
- **폐기 항목**: 항목이 폐기(retired, 편집 포함)·stale 이 되면 그 항목의 벡터는 트리거가 즉시 지운다(테넌트 트랜잭션 안에서 표시할 때. 그렇지 않아 남은 벡터는 검색이 폐기·stale 항목을 거르므로 읽히지 않는다).
- **모델 교체**: `momo_embed::MODEL_ID`가 바뀌면 다른 `model` 값의 새 행으로 병행 백필되고, 검색은 자기 모델의 행만 본다(옛 행 정리는 후속).
- **끄기**: `MEMORY_EMBED_ENABLED=0` — 이후 서빙은 M2와 바이트 단위로 같다. 이미 쌓인 벡터는 남지만 읽히지 않는다.
- **ONNX Runtime**: 정적 링크가 아니라 실행 시 `ORT_DYLIB_PATH`(이미지에서는 `/opt/momo/lib/libonnxruntime.so`, Microsoft 공식 1.28.2, sha256 고정)로 적재한다. 못 올리면 오류로 돌려받아 키워드 전용으로 서빙한다(패닉 없음). 로컬 개발에서 모델을 돌리려면 Microsoft 릴리스의 `libonnxruntime.dylib/.so`를 받아 `ORT_DYLIB_PATH`를 지정한다(`cargo build/test`는 필요 없다).
- **이미지 검증**: `momo-agent-worker --embed-check`(모델 로드 + 문장 하나 임베딩 + 모양 검사)를 이미지 빌드가 돌린다. 실행 중 상태는 로그 `memory embedder loaded` / `memory embedding sweep`, 그리고 워크스페이스별 `mem_embedding_stats(model)`(살아 있는 항목 수 / 임베딩된 수)로 본다.
- **알려진 한계(runtime-unverified)**: x86 Linux(Railway)에서의 지연·RSS는 재지 않았다(스파이크: ARM 맥에서 질의 3~5ms, 프로세스 최대 RSS ≈ 1 GB @ 배치 32 — 여기 기본 배치 16). int8 파일 이름의 `avx512_vnni`는 CPU 요구가 아니라 양자화 대상 이름이다(ARM 맥에서도 돈다). 색인(HNSW)은 만들지 않았다: 워크스페이스당 수만 행을 넘으면 `hnsw.iterative_scan`과 함께 도입한다.

## 실행별 문맥 · 기억 서빙 숫자 표 (#7415, ADR-0196 D28)
- **무엇을 남기나**: 에이전트 실행(`run_id`)마다 `public.mem_run_stats`에 숫자 한 줄만 남긴다(재시도에도 `ON CONFLICT (workspace_id, run_id) DO UPDATE`로 한 줄 유지):
  - `window_message_count`(창에 든 글 수) · `dropped_turn_count`(잘려 나간 턴 수) · `context_chars`(문맥 글자 수)
  - `served_digest_count` / `served_digest_chars`(실은 요약 건수 · 글자 수) · `served_item_count` / `served_item_chars`(실은 항목 건수 · 글자 수)
  - `memory_tool_call_count`(기억 도구 호출 수) · `recorded_at`(기록 시각)
- **담지 않는 것**: 본문 · 검색어 · 채널 이름 · 가려진 수 · 토큰(토큰은 `public.usage_ledger`와 `(workspace_id, run_id)`로 이어 본다).
- **실패 격리 · 보존**: 쓰기는 `momo_memory`(`NOBYPASSRLS`)로 `mem_record_run_stats`를 부르며, 쓰기 오류나 시간 초과가 나도 경고 한 줄(`memory run stats write failed; reply continues`)만 남기고 답을 막지 않는다. 워커의 보존 루프가 1시간마다 `mem_purge_expired_run_stats(90, 1000)`으로 90일 지난 행을 정리한다.
- **기록 범위(의도)**: 한 줄은 성공 응답·도구 호출 길에서만 남는다(`record_run_stats_best_effort` 호출 지점). 제공자 오류나 일찍 실패하는 길에는 행이 없으므로 이 집계는 성공 실행 쪽으로 치우친다 — 실패율 계산에 쓰지 않는다.
- **권한 경계**: 사람 · API 역할(`momo_app`) · `momo_worker` · `PUBLIC` 모두 테이블 권한 0 + `FORCE RLS`(`current_user = 'mem_definer'`). 운영 조회만 읽기 전용 `BYPASSRLS` 역할 또는 슈퍼유저 `psql`의 `BEGIN READ ONLY; ... ROLLBACK;`에서 실행한다.

### 운영 조회문 (기간 · 에이전트별 합계와 분포, 사용량 원장 연결)
아래 조회문에서 기간(`interval '7 days'`)과 워크스페이스 조건(`workspace_id`)을 원하는 범위로 바꿔 실행한다.

```sql
BEGIN READ ONLY;

WITH run_tokens AS (
  SELECT workspace_id,
         run_id,
         SUM(prompt_tokens)::bigint     AS prompt_tokens,
         SUM(completion_tokens)::bigint AS completion_tokens
    FROM public.usage_ledger
   WHERE created_at >= now() - interval '7 days'
   GROUP BY workspace_id, run_id
)
SELECT s.workspace_id,
       s.agent_member_id,
       COUNT(*)::bigint                                                        AS runs,
       COUNT(*) FILTER (WHERE s.dropped_turn_count > 0)::bigint                AS trimmed_runs,
       SUM(s.window_message_count)::bigint                                     AS sum_window_messages,
       SUM(s.dropped_turn_count)::bigint                                       AS sum_dropped_turns,
       SUM(s.context_chars)::bigint                                            AS sum_context_chars,
       SUM(s.served_digest_count)::bigint                                      AS sum_served_digests,
       SUM(s.served_digest_chars)::bigint                                      AS sum_served_digest_chars,
       SUM(s.served_item_count)::bigint                                        AS sum_served_items,
       SUM(s.served_item_chars)::bigint                                        AS sum_served_item_chars,
       SUM(s.memory_tool_call_count)::bigint                                   AS sum_memory_tool_calls,
       percentile_cont(0.50) WITHIN GROUP (ORDER BY s.context_chars)           AS p50_context_chars,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s.context_chars)           AS p95_context_chars,
       MAX(s.context_chars)::bigint                                            AS max_context_chars,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s.dropped_turn_count)      AS p95_dropped_turns,
       percentile_cont(0.50) WITHIN GROUP (ORDER BY s.served_digest_chars)     AS p50_served_digest_chars,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s.served_digest_chars)     AS p95_served_digest_chars,
       percentile_cont(0.50) WITHIN GROUP (ORDER BY s.served_item_chars)       AS p50_served_item_chars,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s.served_item_chars)       AS p95_served_item_chars,
       COALESCE(SUM(t.prompt_tokens), 0)::bigint                               AS sum_prompt_tokens,
       COALESCE(SUM(t.completion_tokens), 0)::bigint                           AS sum_completion_tokens
  FROM public.mem_run_stats s
  LEFT JOIN run_tokens t
    ON t.workspace_id = s.workspace_id
   AND t.run_id = s.run_id
 WHERE s.recorded_at >= now() - interval '7 days'
 GROUP BY s.workspace_id, s.agent_member_id
 ORDER BY runs DESC, s.workspace_id, s.agent_member_id;

ROLLBACK;
```
