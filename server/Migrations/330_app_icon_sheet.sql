-- 앱 아이콘 후보: 맡긴 종류 하나와, 한 번 올린 시트가 된 첨부 넷 (#8158, ADR-0240 D2 · D3)
-- =============================================================================
-- 330_app_icon_sheet.sql — #8158 (ADR-0240 「앱 아이콘 만들기와 그림을 그릴 수 있어요라는 신호」, Accepted 2026-12-23)
--
--   team_ai_task.delegation_kind                 'app_icon' 을 더한다(177 의 제약을 같은 이름으로 다시 만든다).
--   attachment_write_token.sheet_attachment_ids  시트를 자른 둘째 ~ 넷째 첨부. 첫째는 지금처럼 attachment_id 다.
--                                                한 번 올린 그림 하나면 비어 있다.
--
-- 불변식 (앱 코드가 틀려도 DB 가 지킨다)
--   * 토큰은 여전히 한 번 쓰고 첨부를 한 번 적는다. 넷은 그 한 번의 UPDATE 에 함께 들어온다(아래 트리거).
--   * 시트의 나머지는 정확히 셋이고, 첫째 없이 있을 수 없다.
--
-- 권한 블록은 바뀌지 않는다: 새 열은 표의 권한과 정책 아래에 있다. 새 표 없음. schema_v0.sql 과 지난 migration 은
-- 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE team_ai_task DROP CONSTRAINT IF EXISTS team_ai_task_delegation_ck;
ALTER TABLE team_ai_task ADD CONSTRAINT team_ai_task_delegation_ck CHECK (
  (delegation_kind IS NULL AND delegation_state IS NULL AND delegation_called_at IS NULL
     AND delegation_target IS NULL AND delegation_request IS NULL)
  OR (delegation_kind IS NOT NULL AND delegation_state IS NOT NULL   -- (a NULL in an IN list passes a CHECK)
      AND delegation_kind IN ('web_search', 'image', 'app_icon')
      AND delegation_state IN ('pending', 'called', 'done', 'failed')
      AND ((delegation_state = 'pending') = (delegation_called_at IS NULL))
      AND ((delegation_state = 'pending') = (delegation_target IS NULL))
      AND (delegation_request IS NULL OR char_length(delegation_request) BETWEEN 2 AND 1200))
);

ALTER TABLE attachment_write_token
  ADD COLUMN sheet_attachment_ids uuid[],
  ADD CONSTRAINT attachment_write_token_sheet_ck CHECK (
    sheet_attachment_ids IS NULL
    OR (attachment_id IS NOT NULL
        AND cardinality(sheet_attachment_ids) = 3
        AND array_position(sheet_attachment_ids, NULL) IS NULL)
  );

COMMENT ON COLUMN attachment_write_token.sheet_attachment_ids IS
  '#8158 ADR-0240 D3: 시트 한 장을 네 칸으로 자른 둘째 ~ 넷째 첨부. 첫째는 attachment_id. 그림 한 장이면 NULL.';

-- 175 의 규칙 그대로이고, 첨부를 적는 한 번의 UPDATE 가 두 열을 함께 채울 수 있다.
CREATE OR REPLACE FUNCTION attachment_write_token_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.used_at IS NULL THEN
    IF NEW.used_at IS NULL
       OR (to_jsonb(NEW) - 'used_at') IS DISTINCT FROM (to_jsonb(OLD) - 'used_at') THEN
      RAISE EXCEPTION 'attachment_write_token is single-use and otherwise immutable' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF OLD.attachment_id IS NOT NULL
       OR NEW.attachment_id IS NULL
       OR (to_jsonb(NEW) - 'attachment_id' - 'sheet_attachment_ids')
          IS DISTINCT FROM (to_jsonb(OLD) - 'attachment_id' - 'sheet_attachment_ids') THEN
      RAISE EXCEPTION 'attachment_write_token records its attachment once and is otherwise immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
