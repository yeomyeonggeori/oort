-- #7657 ADR-0229 R07/R08: 서버 개인 에이전트의 주인별 팀원 호출 허용 시각을 저장하며 기본은 꺼짐이다.
SET LOCAL lock_timeout = '5s';
CREATE TABLE agent_teammate_call (
  workspace_id      uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  agent_member_id   uuid NOT NULL,
  owner_member_id   uuid NOT NULL,
  enabled_since     timestamptz,
  PRIMARY KEY (workspace_id, agent_member_id),
  FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, owner_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

COMMENT ON COLUMN agent_teammate_call.enabled_since IS
  'No row or NULL means off. Only calls created in the current enabled interval may reach the runner on a teammate request.';

ALTER TABLE agent_teammate_call ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_teammate_call FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_teammate_call
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-teammate-call-lockdown (#7657, ADR-0229 R07/R08).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.agent_teammate_call') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_teammate_call FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.agent_teammate_call FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_teammate_call TO momo_app;
    ELSIF r = 'momo_worker' THEN
      GRANT SELECT ON TABLE public.agent_teammate_call TO momo_worker;
    END IF;
  END LOOP;
END $$;
-- END agent-teammate-call-lockdown
