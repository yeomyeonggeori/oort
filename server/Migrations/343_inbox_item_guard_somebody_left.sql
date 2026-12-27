-- 받는 사람이 막 나갔으면 받은함 줄만 넣지 않고, 글은 그대로 들어간다 (#3664, ADR-0199 D5)
-- =============================================================================
-- 343_inbox_item_guard_somebody_left.sql
--
-- 글이 들어오면 inbox_item_project_message(126)가 알릴 사람을 고르고, 줄마다 inbox_item_guard_insert가 다시 본다. 둘은 스냅숏이
-- 다르다(READ COMMITTED). 고른 뒤 보기 전에 그 사람이 방을 나가면 126은 23514를 던졌고, 그 글을 보낸 요청이 통째로 실패했다(500).
-- 이제 그 줄만 넣지 않는다. 나간 사람에게는 알릴 것이 없다.
--
-- 바뀌는 것은 「자리가 있었고 그 자리가 끝난 사람」 하나다. 들어온 적 없는 사람, 다른 공간, 지어낸 값은 126 그대로 거절한다.
-- CREATE OR REPLACE라 주인 · 권한 · 트리거는 그대로다. 되돌리려면 126의 함수를 다시 만든다.
-- LOCK NOTE: 함수 하나를 바꾼다. 표를 잠그거나 훑지 않는다.
-- =============================================================================
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION inbox_item_guard_insert() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM message m
      JOIN channel c ON c.id = m.channel_id AND c.workspace_id = NEW.workspace_id
      JOIN member rcpt ON rcpt.id = NEW.member_id AND rcpt.workspace_id = NEW.workspace_id
      JOIN membership ms ON ms.channel_id = m.channel_id AND ms.member_id = NEW.member_id
                        AND ms.left_at IS NULL
      JOIN member actor ON actor.id = NEW.actor_member_id AND actor.workspace_id = NEW.workspace_id
     WHERE m.id = NEW.message_id
       AND m.workspace_id = NEW.workspace_id
       AND m.channel_id = NEW.channel_id
       AND m.seq = NEW.seq
       AND m.author_member_id = NEW.actor_member_id
       AND m.created_at = NEW.created_at
  ) OR NEW.kind IS DISTINCT FROM (
         SELECT r FROM unnest(NEW.reasons) AS r ORDER BY inbox_reason_prio(r) LIMIT 1)
    OR NOT inbox_item_reasons_consistent(NEW.workspace_id, NEW.member_id, NEW.message_id, NEW.reasons)
    OR (NEW.read_at IS NOT NULL
        AND (NEW.read_at < NEW.created_at OR NEW.read_at > now() + interval '1 minute')) THEN
    -- 고른 뒤에 나간 사람: 이 줄만 넣지 않는다.
    IF EXISTS (
      SELECT 1 FROM membership gone
       WHERE gone.workspace_id = NEW.workspace_id AND gone.channel_id = NEW.channel_id
         AND gone.member_id = NEW.member_id AND gone.left_at IS NOT NULL
    ) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'inbox_item references must belong to its workspace'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
