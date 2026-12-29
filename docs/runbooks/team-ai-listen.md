# 부르지 않은 말을 읽고 답할지 정하기 — 켜기 · 세기 · 멈추기

결정은 [ADR-0217](../adr/0217-consented-agent-group-dm.md) 증보 3이에요. 두 사람이 팀 AI와 함께 쓰는 DM에서, **그 대화의 사람이 고른 대화만** 들어요. 아래의 켜기는 서버의 스위치이고, 켜도 아무도 고르지 않았으면 아무것도 나가지 않아요. 어느 서버에서 켜져 있는지는 이 문서에 적지 않아요.

## 켜기 전에

1. **진짜 요청 몸통으로 재요.** 판정 문장은 지어낸 대화로 한꺼번에 묶어 잰 것이에요. 실제로는 한 번에 대화 하나가 나가고, 답의 꼴도 달라요. 아래 명령이 실제로 나가는 몸통을 한 줄에 하나씩 파일로 써요. `LISTEN_MODEL`에는 「기본 AI」의 요약 줄이 고른 모델을 적어요.

   ```bash
   LISTEN_BODIES_OUT=/some/bodies.jsonl LISTEN_MODEL=claude-haiku-5-5 \
     cargo test -p momo-agent-worker --test momo_agent_worker_integration listen_bodies::
   ```

   줄마다 `want`(말해야 하는가)와 두 연결의 몸통(`chat_completions` · `anthropic_messages`)이 있어요. 그 회사의 주소로 그대로 보내고, 온 글이 정확히 `{"answer": true}`인 것만 「말한다」로 세요. 보는 것은 둘이에요: **끼어듦**(`want`가 false인데 말한다)과 **놓침**(true인데 조용). 끼어듦이 더 나빠요.
2. 「기본 AI」의 **요약** 줄이 어느 회사와 모델인지 봐요. 판정에는 두 사람이 쓴 글만 보내요. 에이전트의 글은 시각 · 이름 · 「(답함)」만 남겨요. 마지막 글이 길면 가운데를 「…」로 줄여요. 나중에 바꾸면 켜 둔 대화도 새 회사로 가요.
3. 비용을 어림해요. 물음 하나는 많아야 12줄이고, 답을 못 받은 물음은 가장 많이 들었을 만큼으로 세요. 하루 상한(`DM_LISTEN_DAILY_TOKEN_CAP`, 기본 100000)은 공간마다예요.
4. api와 agent-worker가 **같은 판**인지 봐요(migration 348 뒤).

## 켜기 · 끄기

`DM_LISTEN_ENABLED=true`를 api와 agent-worker 둘 다에 주고 다시 띄워요. 차례는 agent-worker가 먼저예요. api만 켜지면 표시만 쌓이고, 묻는 쪽이 없어서 아무 일도 없어요. 2분이 지난 표시는 버려요.

끄려면 두 서비스에서 값을 지우고 다시 띄워요. 줄 서 있던 차례는 대화에 아무것도 남기지 않고 끝나요. 앞 판으로 내릴 때는 **먼저 끄고 몇 분 뒤에** 내려요. 앞 판의 agent-worker는 이 차례를 몰라서, 줄에 남은 것을 부른 글처럼 다룰 수 있어요. 한 대화만 멈추려면 그 대화의 사람 누구나 에이전트 창에서 「없음」을 골라요.

「없음」으로 끄면 그 대화의 그 에이전트만 `called_only`가 돼요. 이제 `@`나 이름으로 불러야 답해요. 켜면 `follow_up`으로 돌아가요. 처음 값은 `follow_up`이고 이미 꺼져 있을 때 「없음」을 고르면 방식도 줄도 감사도 그대로예요.

팀 AI가 쉬거나 꺼졌거나 정지됐거나 물을 모델이 없으면 선택은 남아도 화면에 `speaker`가 없어요. 그동안 사람이 대화에 쓴 마지막 글까지는 듣기에 쓰지 않아요. 사진 · 웃음 · 다른 사람을 부른 글 · 예약 발송도 같아요. 스레드 답은 빼요.

서버 기능을 껐다가 다시 켤 때는 두 서비스에서 기능을 끈 상태로 아래 SQL을 먼저 실행해요. 꺼 둔 동안의 글이 나가지 않도록 대화마다 새로 고르게 해요. 여러 공간을 한꺼번에 고치니 DB 관리자의 연결로 해요.

```sql
BEGIN;
UPDATE dm_speaker SET agent_member_id = NULL, since = NULL WHERE agent_member_id IS NOT NULL;
DELETE FROM dm_listen_due;
COMMIT;
```

## 하루에 몇 번 묻고 몇 번 말했나

```sql
-- 날(UTC)마다: 물은 수, 「말한다」, 실제로 쓴 답, 조용히 끝난 까닭, 토큰, 물음의 걸린 시간(가운데 값)
WITH heard AS (
  SELECT workspace_id, (created_at AT TIME ZONE 'UTC')::date AS day, action, detail
    FROM audit_log
   WHERE action IN ('dm.listen.judged', 'dm.listen.skipped') AND created_at > now() - interval '14 days'
), said AS (
  SELECT workspace_id, (finished_at AT TIME ZONE 'UTC')::date AS day, count(*) AS answers
    FROM agent_run
   WHERE input->>'addressing' = 'dm_listen' AND status = 'succeeded' AND finished_at > now() - interval '14 days'
   GROUP BY 1, 2
)
SELECT h.day, h.workspace_id,
       count(*) FILTER (WHERE action = 'dm.listen.judged')                              AS asked,
       count(*) FILTER (WHERE action = 'dm.listen.judged' AND (detail->>'answer')::boolean) AS yes,
       COALESCE(max(s.answers), 0)                                                      AS answers,
       COALESCE(sum((detail->>'tokens')::bigint), 0)                                    AS tokens,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY (detail->>'latency_ms')::numeric)    AS median_ms,
       (SELECT jsonb_object_agg(reason, n) FROM (
          SELECT detail->>'reason' AS reason, count(*) AS n FROM heard k
           WHERE k.day = h.day AND k.workspace_id = h.workspace_id AND k.action = 'dm.listen.skipped'
           GROUP BY 1) r)                                                               AS skipped
  FROM heard h LEFT JOIN said s USING (day, workspace_id)
 GROUP BY h.day, h.workspace_id
 ORDER BY h.day DESC, h.workspace_id;
```

여러 공간을 함께 읽는 물음이라 운영자의 읽기 전용 연결로 돌려요. 여기에는 대화의 글도 사람의 이름도 없어요. 감사 줄이 담는 것은 대화의 번호와 글의 번호, 닫힌 낱말, 숫자뿐이에요.

## 까닭 낱말 (`dm.listen.skipped`의 `reason`)

| 낱말 | 뜻 |
|---|---|
| `newer_line` | 그 글 뒤에 누가 더 썼어요. 새 글이 다시 표시해요. 가장 흔해야 정상이에요 |
| `calls_another` | 글이 상대의 이름을 불렀어요 |
| `agent_spoke_since` | 팀 AI가 그 뒤에 이미 말했어요 |
| `line_edited` | 차례를 만들 때와 글의 내용이 달라졌어요 |
| `line_gone` · `too_late` | 글이 지워졌어요 · 너무 늦었어요(묻기는 2분, 답하기는 5분) |
| `not_chosen` · `people_changed` · `not_two_people` | 고르지 않았거나, 껐거나, 그 글이 켜기 전의 것이에요 · 켠 뒤에 사람이나 팀 AI가 들고 났어요 · 둘이 아니에요 |
| `agent_away` · `room_shut` · `listen_off` | 팀 AI가 없거나 쉬어요 · 새 글이 들어가지 않는 대화예요 · 서버에서 껐어요 |
| `room_limit` · `daily_token_cap` · `team_ai_limit` | 한 시간 여섯이나 하루 스물 · 하루 토큰 · 팀 AI의 상한에 닿았어요 |
| `no_model` · `no_answer` · `nothing_to_say` | 물을 AI가 없어요 · 차례가 답을 못 얻었어요 · 차례가 스스로 물러났어요 |

물음의 결과(`dm.listen.judged`의 `outcome`)는 `yes` · `no` · `unclear`(꼴이 다름) · `failed` · `timed_out`(15초) · `refused`(회사가 거절, 0으로 세요)예요.

## 볼 것

듣기 차례도 팀 AI의 일감 줄에 함께 서요. 그 차례가 도는 동안(가장 길게 90초) 같은 줄의 다른 요청은 기다려요.

- `could not mark a DM for listening` 경고가 뜨면 글은 보내졌지만 해당 표시나 기준 시각 변경은 저장되지 않았어요. `listen_end_failed`는 차례를 끝내는 기록이 실패해 일감을 돌려놓은 경우예요. 모델에는 다시 묻지 않아요.
- `no_model`이 갑자기 늘면 「기본 AI」의 요약 줄이 쓸 수 없는 곳을 가리켜요. 물은 회사의 이름은 `dm.listen.judged`의 `company`에 있고, 이름을 모르는 주소면 비어 있어요.
- 켜고 끈 것은 `dm.listen.on` · `dm.listen.off`예요(누가 · 어느 에이전트 · 어느 대화).
- `unclear`가 많으면 그 모델이 답의 꼴을 못 지켜요. 침묵으로 끝나니 위험하지는 않지만, 토큰만 쓰고 있어요. 요약 줄의 모델을 바꾸거나 꺼요.
- `yes`에 견줘 `answers`가 적은 것은 정상이에요. 그 사이에 사람이 더 썼거나(`newer_line`), 차례가 물러났어요(`nothing_to_say`).
- 「일하는 중」이 떴다가 글 없이 사라졌다는 말은 `nothing_to_say`나 `newer_line`이에요.
