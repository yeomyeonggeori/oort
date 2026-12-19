-- #7702 ADR-0228 D2 · ADR-0229 R73: 공동 실행기 개인 프로필 생성자 지정 표(shared_runner_profile_creator) 추가 및 RLS · 역할 잠금.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS shared_runner_profile_creator (
  workspace_id            uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  member_id               uuid        NOT NULL,
  designated_by_member_id uuid,
  designated_at           timestamptz NOT NULL DEFAULT now(),
  revoked_at              timestamptz,
  revoked_by_member_id    uuid,
  PRIMARY KEY (workspace_id, member_id),
  CONSTRAINT shared_runner_profile_creator_member_fkey
    FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT shared_runner_profile_creator_designated_by_fkey
    FOREIGN KEY (workspace_id, designated_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (designated_by_member_id),
  CONSTRAINT shared_runner_profile_creator_revoked_by_fkey
    FOREIGN KEY (workspace_id, revoked_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (revoked_by_member_id),
  CONSTRAINT shared_runner_profile_creator_revoked_shape_ck CHECK (
    revoked_at IS NOT NULL OR revoked_by_member_id IS NULL
  )
);

COMMENT ON TABLE shared_runner_profile_creator IS
  '#7702 ADR-0228 D2 · ADR-0229 R73: active non-guest humans designated by a workspace admin to create one personal shared-runner profile (revoked_at IS NULL = designated). FORCE RLS + momo_app least privilege.';

ALTER TABLE shared_runner_profile_creator ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_runner_profile_creator FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON shared_runner_profile_creator;
CREATE POLICY ws_isolation ON shared_runner_profile_creator
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN shared-runner-profile-creator-lockdown (#7702, ADR-0228 D2 · ADR-0229 R73).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.shared_runner_profile_creator') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.shared_runner_profile_creator FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.shared_runner_profile_creator FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.shared_runner_profile_creator TO momo_app;
    END IF;
  END LOOP;
END $$;
-- END shared-runner-profile-creator-lockdown
