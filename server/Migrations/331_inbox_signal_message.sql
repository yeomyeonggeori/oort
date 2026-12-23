-- 받은함 새 항목 신호가 어느 글인지와 까닭을 말해요 (#8126, ADR-0199 증보 4)
-- =============================================================================
-- 331_inbox_signal_message.sql — #8126 (ADR-0199 증보 4 N1 · N2, Accepted 2026-12-23)
--
--   inbox_item_publish_created()     127 의 함수를 바꾼다. payload 에 reasons · message_id · seq · root_id 를 더한다.
--                                    본문 · 이름 · 미리보기는 싣지 않는다.
--   inbox_item_publish_created_trg   커밋 직전에 도는 제약 트리거로 다시 만든다. 멘션은 글을 넣은 다음 문장에서
--                                    더해져서(record_mentions_in_tx), 넣는 순간의 항목은 까닭이 모자라다.
--
-- 불변식
--   * 신호는 여전히 글과 같은 트랜잭션의 outbox 줄이고, 새 항목마다 하나다. 되돌리면 함께 사라진다.
--   * 끝에서 본 항목으로 정한다: 없어졌거나 이미 읽었거나 글이 지워졌으면 조용하다.
--   * 함수는 줄을 넣은 역할의 권한으로 돈다(SECURITY INVOKER). 정책이 걸리는 역할이면서 묶인 공간이 항목의
--     공간이 아니면(빈 값도) 아무 표도 읽지 않고 조용히 끝난다. 정책은 빈 값을 uuid 로 바꾸다 오류를 내고,
--     커밋에서 나는 오류는 글까지 되돌린다.
--
--   * 두 읽기는 늘 색인으로 한다(enable_seqscan = off). 받은함이 비어 있을 때 통계가 잡힌 새 서버에서는 계획이
--     표 전체 훑기로 굳어, 200명을 부른 글의 커밋이 9 ms 에서 85 ms 로 늘었다. 커밋까지 방의 순번 잠금을 쥔다.
--
-- 새 표 · 새 열 · 새 권한은 없다. schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.inbox_item_publish_created() RETURNS trigger AS $$
DECLARE
  v_item    public.inbox_item%ROWTYPE;
  v_root    uuid;
  v_member  text;
  v_channel text;
BEGIN
  IF row_security_active('public.inbox_item'::regclass)
     AND lower(current_setting('app.workspace_id', true)) IS DISTINCT FROM NEW.workspace_id::text THEN
    RETURN NULL;
  END IF;

  SELECT i.* INTO v_item
    FROM public.inbox_item i
   WHERE i.id = NEW.id AND i.workspace_id = NEW.workspace_id;
  IF NOT FOUND OR v_item.read_at IS NOT NULL OR v_item.created_at < now() - interval '5 minutes' THEN
    RETURN NULL;
  END IF;

  SELECT m.root_id INTO v_root
    FROM public.message m
   WHERE m.id = v_item.message_id AND m.workspace_id = v_item.workspace_id AND m.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_member := upper(v_item.member_id::text);
  v_channel := 'user:read-state#' || upper(v_item.member_id::text);
  INSERT INTO public.outbox (workspace_id, kind, method, payload, partition_key)
  VALUES (
    v_item.workspace_id,
    'broadcast',
    'publish',
    jsonb_build_object(
      'channel', v_channel,
      'data', jsonb_build_object(
        'type', 'inbox_item.created',
        'v', 1,
        'ts', (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
        'payload', jsonb_build_object(
          'workspace_id', upper(v_item.workspace_id::text),
          'member_id', v_member,
          'item_id', upper(v_item.id::text),
          'kind', v_item.kind,
          'reasons', to_jsonb(v_item.reasons),
          'channel_id', upper(v_item.channel_id::text),
          'message_id', upper(v_item.message_id::text),
          'seq', v_item.seq,
          'root_id', upper(v_root::text),
          'created_at', to_char(v_item.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )
      ),
      'idempotency_key', v_channel || ':inbox:' || upper(v_item.id::text) || ':created'
    ),
    v_item.member_id
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off;

REVOKE ALL ON FUNCTION public.inbox_item_publish_created() FROM PUBLIC;

DROP TRIGGER inbox_item_publish_created_trg ON public.inbox_item;
CREATE CONSTRAINT TRIGGER inbox_item_publish_created_trg
  AFTER INSERT ON public.inbox_item
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.inbox_item_publish_created();
