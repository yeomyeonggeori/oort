-- #7791 ADR-0228 D2 · 로8: 공동 실행기 개인 프로필 소유 표(shared_runner_profile) 추가 및 RLS · 역할 잠금.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS shared_runner_profile (
  workspace_id         uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  owner_member_id      uuid        NOT NULL,
  agent_member_id      uuid        NOT NULL,
  created_by_member_id uuid        NOT NULL,
  idempotency_key      text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, owner_member_id),
  CONSTRAINT shared_runner_profile_agent_uk UNIQUE (workspace_id, agent_member_id),
  CONSTRAINT shared_runner_profile_owner_self_ck CHECK (created_by_member_id = owner_member_id),
  CONSTRAINT shared_runner_profile_idempotency_ck CHECK (
    idempotency_key IS NULL
    OR (length(btrim(idempotency_key)) BETWEEN 1 AND 128 AND idempotency_key !~ '[[:cntrl:]]')
  ),
  CONSTRAINT shared_runner_profile_owner_fkey
    FOREIGN KEY (workspace_id, owner_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT shared_runner_profile_agent_fkey
    FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT shared_runner_profile_creator_fkey
    FOREIGN KEY (workspace_id, created_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE shared_runner_profile IS
  '#7791 ADR-0228 D2 · 로8: one personal shared-runner profile per designated active non-guest human (self-created only, FORCE RLS, momo_app SELECT/INSERT, momo_worker SELECT).';

ALTER TABLE shared_runner_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_runner_profile FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON shared_runner_profile;
CREATE POLICY ws_isolation ON shared_runner_profile
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN shared-runner-profile-lockdown (#7791, ADR-0228 D2 · 로8).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.shared_runner_profile') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.shared_runner_profile FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.shared_runner_profile FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT ON TABLE public.shared_runner_profile TO momo_app;
    ELSIF r = 'momo_worker' THEN
      GRANT SELECT ON TABLE public.shared_runner_profile TO momo_worker;
    END IF;
  END LOOP;
END $$;
-- END shared-runner-profile-lockdown
