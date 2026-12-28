-- 초대한 사람이 「내 비서예요」라고 고른 초대 (#8092, ADR-0162 증보 22 WK6 ③)
-- =============================================================================
-- 345_agent_invite_is_my_assistant.sql
--
-- agent_invite.is_my_assistant 한 칸. 초대를 만드는 사람이 그 초대에서 골랐을 때만 참이고, 처음 값은 거짓이다.
--   읽는 곳은 하나다: 이 초대로 들어온 연결의 일감에 싣는 askedByInviter. 참이어도 oort의 권한은 넓어지지 않는다.
--   만든 뒤에는 바뀌지 않는다. 새로 복사한 초대는 새 줄이고, 서버가 앞 초대의 값을 그대로 적는다.
--
-- 있던 초대는 모두 거짓이다. RLS와 역할의 권한은 표에 걸려 있어(321) 새 칸에도 그대로 듣는다.
-- 321의 agent_invite_guard()는 고치지 않는다. 이 칸은 제 trigger가 지킨다(308의 agent_run.called_via와 같은 꼴).
-- LOCK NOTE: 작은 표에 기본값 있는 칸 하나. 표를 다시 쓰지 않는다.
-- =============================================================================
SET LOCAL lock_timeout = '5s';

ALTER TABLE agent_invite ADD COLUMN is_my_assistant boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN agent_invite.is_my_assistant IS
  '#8092 ADR-0162 증보 22: 초대를 만든 사람이 「내 비서예요」를 골랐다. 처음 값 거짓, 만든 뒤 바뀌지 않는다. 일감의 askedByInviter를 셈할 때만 읽는다.';

CREATE FUNCTION agent_invite_is_my_assistant_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_invite.is_my_assistant is chosen when the invite is made and never changes (#8092)'
    USING ERRCODE = 'check_violation';
END $$;

CREATE TRIGGER agent_invite_is_my_assistant_immutable_trg
  BEFORE UPDATE OF is_my_assistant ON agent_invite
  FOR EACH ROW WHEN (OLD.is_my_assistant IS DISTINCT FROM NEW.is_my_assistant)
  EXECUTE FUNCTION agent_invite_is_my_assistant_immutable();
