-- 341_outbox_finished_words_idx.sql — #8176: 끝난 보낼 줄을 치우는 데 쓰는 부분 색인 (ADR-0242 D8 · 5절 ③)
--
-- 중계(momo-relay)가 끝난 지 24시간이 지난 방송 줄을 지우고, 에이전트의 일에서는 말이 든 칸과 last_error를 비운다
-- (`momo_outbox::forget`). 이 색인은 그때 볼 줄만 담는다: 끝난 방송 줄, 그리고 말이 남은 끝난 에이전트의 일. 비우면
-- 색인에서도 빠진다. 웹훅 줄은 230의 색인과 7일 규칙 그대로이고, 알림 줄에는 번호뿐이라 여기에 없다.
--
-- 「말이 남은」은 아래의 열쇠만 남았는지로 본다. 목록은 momo_outbox::forget::KEPT_JOB_KEYS 와 글자까지 같아야 한다(시험이
-- 견준다). 바꾸려면 새 migration으로 색인을 다시 만든다.
--
-- 잠금: 파일 하나가 거래 하나라 CONCURRENTLY를 쓸 수 없다(028 · 246 선례). 색인을 만드는 동안 이 표에 쓰는 것이 모두
-- 기다린다. lock_timeout은 잠금을 얻을 때까지만 묶고 만드는 시간은 못 묶는다. 표가 큰 서버는 올리기 전에 같은 이름과 같은
-- 조건으로 손으로 먼저 만들면(docs/RELEASING.md 8절) 여기서는 건너뛴다. 손으로 만들다 실패하면 쓸 수 없는 색인이 그 이름으로
-- 남아서, 그때는 조용히 건너뛰지 않고 멈춘다.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS outbox_finished_words_idx
  ON public.outbox (kind, processed_at, id)
  WHERE status IN ('done', 'failed')
    AND (kind = 'broadcast'
         OR (kind = 'agent_job'
             AND (last_error IS NOT NULL
                  OR CASE WHEN jsonb_typeof(payload) = 'object'
                          THEN payload - '{run_id,workspace_id,channel_id,agent_member_id,author_member_id,trigger_message_id,trigger_message_seq,folded_message_ids,resume_from_approval_id,invoker_relation,wake_reason,created_from,delivery,created_at_ms}'::text[] <> '{}'::jsonb
                          ELSE true END)));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
     WHERE indexrelid = 'public.outbox_finished_words_idx'::regclass
       AND indrelid = 'public.outbox'::regclass
       AND indisvalid AND indisready
  ) THEN
    RAISE EXCEPTION 'outbox_finished_words_idx is not usable: drop it and run this again';
  END IF;
END $$;
