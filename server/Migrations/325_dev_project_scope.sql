-- 사람의 개발자 연결을 프로젝트 하나로 좁히기 (#8191, ADR-0236 WV-2c)
-- =============================================================================
-- 325_dev_project_scope.sql — #8191 (ADR-0236 「프로젝트와 흐름」 D4 · D9 · 데이터 계약, Accepted 2026-12-22)
--
--   token                     dev_project_id. 이 연결이 닿는 프로젝트 하나. 비면 「프로젝트에 닿지 않음」이다(채널 업무만).
--   dev_login_authorization   project_id · tool. 승인 화면에서 사람이 고른 프로젝트와 도구 종류. 연결하는 쪽이 보낸 값이 아니다.
--
-- 불변식 (서버의 검사를 빼도 DB 가 거절한다)
--   * 프로젝트 칸은 개발자 토큰에만 있고, 채널 한정과 함께 있지 못하고, 범위가 업무의 넷 안이다. dev:work:report 는 아직 어휘에 없다
--     (152 · 223 · 267 의 token_dev_scopes_ck 가 막는다). 넷을 여기 미리 적어 두어, 어휘가 넓어질 때 이 제약을 다시 만들지 않는다.
--   * 프로젝트 칸은 그 사람이 앉은 적이 있는 프로젝트만 가리킨다(project_member 로 가는 FK). 지금도 멤버인지는 요청마다 서버가 본다:
--     나갔다 다시 들어온 사람의 만료 전 연결은 다시 통한다(D9).
--   * 한 번 적은 프로젝트는 바꾸지 못한다. 한 계보(token.session_id)의 모든 토큰과 그 계보를 연 승인 줄은 프로젝트가 같다. 빈 칸도 다른
--     값이다: 새로 고침이 칸 하나를 빠뜨리면 좁힌 연결이 넓은 연결이 되므로, 넓어지는 대신 실패한다.
--   * 승인 줄의 도구 종류도 한 번 적으면 바꾸지 못한다.
--
-- 이미 있는 토큰과 승인 줄은 두 칸이 빈다. 하던 일은 바뀌지 않고, 프로젝트 업무에는 여전히 닿지 않는다.
-- 잠금: token 과 dev_login_authorization 에 ACCESS EXCLUSIVE, project_member 에 SHARE ROW EXCLUSIVE. 5초 안에 못 잡으면 되돌아간다.
-- 앱의 잠금 차례(ADR-0236 「잠금 순서」)와 부딪히지 않게 project_member 를 먼저 잡는다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE project_member IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE token, dev_login_authorization IN ACCESS EXCLUSIVE MODE;

-- ---- token -------------------------------------------------------------------------
ALTER TABLE token ADD COLUMN dev_project_id uuid;
ALTER TABLE token
  ADD CONSTRAINT token_dev_project_ck CHECK (
    dev_project_id IS NULL
    OR (kind::text = 'dev' AND dev_channel_ids IS NULL
        AND scopes <@ ARRAY['dev:identity', 'dev:work:read', 'dev:work:write', 'dev:work:report']::text[])),
  ADD CONSTRAINT token_dev_project_seat_fk FOREIGN KEY (workspace_id, dev_project_id, actor_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id);

COMMENT ON COLUMN token.dev_project_id IS
  '#8191 ADR-0236 D9: 이 연결이 닿는 프로젝트 하나. 만들 때 사람이 고르고 바꾸지 못한다. NULL 은 프로젝트에 닿지 않음. 주인 아닌 사람에게는 있다는 것까지만 보인다.';

-- 계보 전체를 보는 색인. 152 의 두 색인은 살아 있는 줄만 본다.
CREATE INDEX token_dev_lineage_idx ON token (workspace_id, session_id)
  WHERE dev_form IN ('access', 'refresh');

-- ---- 승인 줄 ------------------------------------------------------------------------
ALTER TABLE dev_login_authorization
  ADD COLUMN project_id uuid,
  ADD COLUMN tool text;
ALTER TABLE dev_login_authorization
  ADD CONSTRAINT dev_login_authorization_project_ck CHECK (
    project_id IS NULL
    OR (status <> 'denied'
        AND approved_scopes <@ ARRAY['dev:identity', 'dev:work:read', 'dev:work:write', 'dev:work:report']::text[])),
  ADD CONSTRAINT dev_login_authorization_tool_ck CHECK (
    tool IS NULL
    OR (status <> 'denied'
        AND tool IN ('claude_code', 'codex', 'cli', 'other', 'grok_build', 'antigravity'))),
  ADD CONSTRAINT dev_login_authorization_project_seat_fk FOREIGN KEY (workspace_id, project_id, member_id)
    REFERENCES project_member (workspace_id, project_id, member_id);

COMMENT ON COLUMN dev_login_authorization.project_id IS
  '#8191 ADR-0236 D9: 승인한 사람이 고른 프로젝트. 연결하는 쪽이 보낸 값은 적지 않는다.';
COMMENT ON COLUMN dev_login_authorization.tool IS
  '#8191 ADR-0236 D9: 승인한 사람이 고른 도구 종류. NULL 은 고르지 않음이고 cli 로 읽는다. 확인한 사실이 아니다.';

-- ---- 한 계보는 프로젝트가 하나 ---------------------------------------------------------
CREATE FUNCTION token_dev_project_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.dev_project_id IS DISTINCT FROM OLD.dev_project_id THEN
    RAISE EXCEPTION 'the project of a developer connection does not change (ADR-0236 D9)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.dev_form IS NULL OR NEW.dev_form = 'card' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.token t
        WHERE t.workspace_id = NEW.workspace_id AND t.session_id = NEW.session_id
          AND t.dev_form IN ('access', 'refresh') AND t.id <> NEW.id
          AND t.dev_project_id IS DISTINCT FROM NEW.dev_project_id)
     OR EXISTS (
       SELECT 1 FROM public.dev_login_authorization a
        WHERE a.workspace_id = NEW.workspace_id AND a.session_id = NEW.session_id
          AND a.project_id IS DISTINCT FROM NEW.dev_project_id) THEN
    RAISE EXCEPTION 'every token of a login has the project it was approved for (ADR-0236 D9)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER token_dev_project_guard
  BEFORE INSERT OR UPDATE OF dev_project_id, session_id, dev_form, workspace_id ON token
  FOR EACH ROW EXECUTE FUNCTION token_dev_project_guard();

CREATE FUNCTION dev_login_project_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.project_id IS DISTINCT FROM OLD.project_id
                           OR NEW.tool IS DISTINCT FROM OLD.tool) THEN
    RAISE EXCEPTION 'what a person chose when approving a login does not change (ADR-0236 D9)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.session_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.token t
        WHERE t.workspace_id = NEW.workspace_id AND t.session_id = NEW.session_id
          AND t.dev_form IN ('access', 'refresh')
          AND t.dev_project_id IS DISTINCT FROM NEW.project_id) THEN
    RAISE EXCEPTION 'a login opens a connection to the project it was approved for (ADR-0236 D9)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER dev_login_project_guard
  BEFORE INSERT OR UPDATE ON dev_login_authorization
  FOR EACH ROW EXECUTE FUNCTION dev_login_project_guard();

-- 승인 줄을 계보로 찾는 색인(위 트리거).
CREATE INDEX dev_login_authorization_session_idx ON dev_login_authorization (workspace_id, session_id)
  WHERE session_id IS NOT NULL;
