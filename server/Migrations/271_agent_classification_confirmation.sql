-- #7659 ADR-0229 D1-2 · R01 · R02 · 아10 · ADR-0198 증보 3 D8: 보류된 기존 에이전트의 공간 관리자 · 관리할 사람 공동 분류 확인 기록 표를 추가한다.
CREATE TABLE agent_classification_confirmation (
  workspace_id            uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  agent_member_id         uuid NOT NULL,
  confirmation_role       text NOT NULL,
  confirmed_by_member_id  uuid NOT NULL,
  proposed_classification text NOT NULL,
  evidence_code           text NOT NULL,
  confirmed_at            timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, agent_member_id, confirmation_role),
  UNIQUE (workspace_id, agent_member_id, confirmed_by_member_id),
  FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, confirmed_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_classification_confirmation_role_ck CHECK (
    confirmation_role IN ('workspace_admin', 'designated_manager', 'second_workspace_admin')
  ),
  CONSTRAINT agent_classification_confirmation_class_ck CHECK (
    proposed_classification IN ('personal', 'team')
  ),
  CONSTRAINT agent_classification_confirmation_evidence_ck CHECK (
    (
      proposed_classification = 'personal'
      AND evidence_code IN (
        'legacy_personal_alias',
        'legacy_assigned_key',
        'legacy_owner_subscription'
      )
    )
    OR (
      proposed_classification = 'team'
      AND evidence_code IN (
        'legacy_team_registration',
        'legacy_cohosted_hermes',
        'legacy_team_hosted'
      )
    )
  )
);

CREATE INDEX IF NOT EXISTS agent_classification_confirmation_actor_idx
  ON agent_classification_confirmation (workspace_id, confirmed_by_member_id);

COMMENT ON TABLE agent_classification_confirmation IS
  '#7659 ADR-0198 증보 3 D8: 보류된 기존 에이전트의 분류를 정하기 위한 공간 관리자 · 관리할 사람 공동 확인 기록.';

ALTER TABLE agent_classification_confirmation ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_classification_confirmation FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_classification_confirmation
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-classification-confirmation-lockdown (#7659, ADR-0198 증보 3 D8).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.agent_classification_confirmation') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_classification_confirmation FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.agent_classification_confirmation FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_classification_confirmation TO momo_app;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-confirmation-lockdown
