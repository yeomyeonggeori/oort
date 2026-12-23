-- 내 에이전트: 사람마다 부르기 단추에 세운 에이전트 하나 (#8125, ADR-0239 D7)
-- =============================================================================
-- 328_member_main_agent.sql — #8125 (ADR-0239 「폰 첫 화면의 마지막 글과 내 에이전트」 D7, Accepted 2026-12-23)
--
--   member_main_agent   사람마다 많아야 한 줄. 줄이 없으면 기본(코메토)이다. 단추의 얼굴을 정하는 값일 뿐이고, 부르기 · 읽기 ·
--                       비용의 어떤 판정도 이 표를 읽지 않는다.
--
-- 불변식 (서버의 검사를 빼도 DB 가 지킨다)
--   * 고른 쪽은 사람, 고른 것은 같은 공간의 에이전트다(트리거 + 공간을 포함한 외래 키).
--   * 둘 가운데 누구든 공간을 떠나면(workspace_membership 의 줄이 지워지면) 이 줄도 지워진다. 내보냈다 돌아온 에이전트가 옛
--     선택으로 되살아나지 않는다. 정지 · 보관 · 쉬기는 그 줄을 지우지 않으므로 여기서도 남고, 읽을 때 서버가 가린다.
--   * 본인만 읽고 쓴다: 정책이 app.workspace_id 와 app.requester_member_id 를 함께 견준다(member_appearance 와 같은 모양).
--
-- 실시간 이벤트와 감사 줄은 만들지 않는다. 새 표 하나뿐이라 지금 있는 표를 다시 쓰지 않는다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE member_main_agent (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  member_id        uuid NOT NULL,
  agent_member_id  uuid NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, member_id),
  CONSTRAINT member_main_agent_member_fk FOREIGN KEY (workspace_id, member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE CASCADE,
  CONSTRAINT member_main_agent_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE CASCADE
);

COMMENT ON TABLE member_main_agent IS
  '#8125 ADR-0239 D7: 사람이 부르기 단추에 세운 에이전트. 얼굴을 정하는 값이고 권한 판정에 쓰지 않는다. 고른 사람이나 에이전트가 공간을 떠나면 줄이 지워진다.';

-- 에이전트가 떠날 때 지울 줄을 찾아간다.
CREATE INDEX member_main_agent_agent_idx ON member_main_agent (workspace_id, agent_member_id);

CREATE FUNCTION member_main_agent_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.member m
                  WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.member_id AND m.kind = 'human')
     OR NOT EXISTS (SELECT 1 FROM public.member m
                     WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.agent_member_id AND m.kind = 'agent') THEN
    RAISE EXCEPTION 'member_main_agent names an agent for a person (ADR-0239 D7)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER member_main_agent_guard
  BEFORE INSERT OR UPDATE ON member_main_agent
  FOR EACH ROW EXECUTE FUNCTION member_main_agent_guard();

ALTER TABLE member_main_agent ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_main_agent FORCE ROW LEVEL SECURITY;
CREATE POLICY member_main_agent_owner ON member_main_agent
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND member_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND member_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  );

-- BEGIN member-main-agent-lockdown (#8125; ADR-0239 D7). Identical in 328_member_main_agent.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Which agent a person put on their button is
-- that person's own, and the BYPASSRLS roles skip RLS, so table privileges are what keeps the rows from everyone else.
-- Only the api uses it: momo_app reads, writes and clears it (SELECT, INSERT, UPDATE, DELETE) under a policy that binds the
-- owner. Nobody else holds anything, PUBLIC included. The cascade that clears a row when someone leaves the workspace
-- runs as the table owner and is not affected. Idempotent and order-proof (a pass before the table or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'member_main_agent';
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
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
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
-- END member-main-agent-lockdown
