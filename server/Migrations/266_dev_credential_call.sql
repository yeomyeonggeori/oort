-- #7453 ADR-0216 D25. A connection id is a card or a login lineage.
-- No token FK: revocation must not erase the diagnostic history.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS dev_credential_call (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL,
  name text NOT NULL CHECK (name IN (
    'GET /v1/workspaces/{ws}/dev-access/self',
    'DELETE /v1/workspaces/{ws}/dev-access/self',
    'GET /v1/workspaces/{ws}/channels',
    'GET /v1/workspaces/{ws}/channels/{ch}/messages',
    'GET /v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies',
    'POST /v1/workspaces/{ws}/channels/{ch}/messages',
    'GET /v1/workspaces/{ws}/inbox',
    'POST /v1/mcp/me',
    'GET /v1/workspaces/{ws}/search/messages',
    'PUT /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}',
    'DELETE /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}',
    'POST /v1/workspaces/{ws}/dms',
    'PUT /v1/workspaces/{ws}/channels/{ch}/read-state',
    'PUT /v1/workspaces/{ws}/inbox/{item}/read',
    'GET /v1/workspaces/{ws}/roster',
    'oort_me_whoami',
    'oort_me_channels',
    'oort_me_read',
    'oort_me_post',
    'oort_me_inbox',
    'oort_me_search',
    'oort_me_dm_open',
    'oort_me_members',
    'oort_me_react',
    'oort_me_mark_read',
    'oort_me_inbox_mark_read'
  )),
  result text NOT NULL CHECK (result IN (
    'success', 'scope_denied', 'scope_capped', 'role_denied', 'rate_limited'
  )),
  called_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, credential_id, called_at)
);
CREATE INDEX IF NOT EXISTS dev_credential_call_expiry
  ON dev_credential_call (called_at, workspace_id);
ALTER TABLE dev_credential_call ENABLE ROW LEVEL SECURITY;
ALTER TABLE dev_credential_call FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON dev_credential_call;
CREATE POLICY ws_isolation ON dev_credential_call
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN dev-credential-call-lockdown (#7453, ADR-0216 D25).
-- Repeat after the blanket grants and in the migration, in either order.
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.dev_credential_call') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.dev_credential_call FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.dev_credential_call FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, DELETE ON TABLE public.dev_credential_call TO momo_app;
    ELSIF r = 'momo_notifier' THEN
      -- Expiry discovery only. No credential id, name, result or writes.
      GRANT SELECT (workspace_id, called_at) ON public.dev_credential_call TO momo_notifier;
    END IF;
  END LOOP;
END $$;
-- END dev-credential-call-lockdown
