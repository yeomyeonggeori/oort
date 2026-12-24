-- 에이전트가 마지막 그림 부탁에 그림을 돌려줬는지: 종류마다 한 줄 (#8158, ADR-0240 D1)
-- =============================================================================
-- 329_agent_drawing.sql — #8158 (ADR-0240 「앱 아이콘 만들기와 그림을 그릴 수 있어요라는 신호」 D1, Accepted 2026-12-23)
--
--   agent_drawing   (공간, 에이전트, 종류)마다 많아야 한 줄. 그 종류의 마지막 부탁이 어떻게 끝났는지와 그 부탁이 시작된 때.
--                   줄이 없으면 아직 부탁한 적이 없다는 뜻이다. 화면이 「할 수 있어요 / 아직 몰라요」를 말하는 데만 쓰고,
--                   부르기 · 읽기 · 비용의 어떤 판정도 이 표를 읽지 않는다.
--
-- 담지 않는 것: 부탁한 사람, 글, 그림, 대화, 횟수, 연결(핀). 핀이 바뀐 것은 읽을 때 핀의 때와 견준다.
-- 에이전트가 공간을 떠나면(workspace_membership 의 줄이 지워지면) 줄도 지워진다.
--
-- 새 표 하나뿐이라 지금 있는 표를 다시 쓰지 않는다. schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE agent_drawing (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id  uuid NOT NULL,
  purpose          text NOT NULL,
  outcome          text NOT NULL,
  asked_at         timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, agent_member_id, purpose),
  CONSTRAINT agent_drawing_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE CASCADE,
  CONSTRAINT agent_drawing_purpose_ck CHECK (purpose IN ('expression', 'app_icon')),
  CONSTRAINT agent_drawing_outcome_ck CHECK (outcome IN ('drew', 'no_picture', 'closed'))
);

COMMENT ON TABLE agent_drawing IS
  '#8158 ADR-0240 D1: 에이전트가 종류마다 마지막 그림 부탁에 그림을 돌려줬는지. 화면의 안내에만 쓰고 권한 판정에 쓰지 않는다.';

ALTER TABLE agent_drawing ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_drawing FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_drawing
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN agent-drawing-lockdown (#8158; ADR-0240 D1). Identical in 329_agent_drawing.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Whether an agent came back with a picture is
-- something only the worker sees, so only momo_worker writes it (SELECT, INSERT, UPDATE); momo_app reads it (SELECT) and
-- can never say it of an agent itself. Nobody deletes a row (the cascade that clears one when the agent leaves the
-- workspace runs as the table owner), and nobody else holds anything, PUBLIC included. Idempotent and order-proof (a pass
-- before the table or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the
-- result is not what is written here.
DO $$
DECLARE
  t text := 'agent_drawing';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT']
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on %',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-drawing-lockdown
