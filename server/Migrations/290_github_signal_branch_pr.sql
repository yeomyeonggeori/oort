-- 문이 만든 신호 가지·PR을 (워크스페이스·신호·저장소)마다 1줄로 기록하는 테넌트 표 github_signal_branch_pr을 추가해요 (#7772, ADR-0235 D8 · D9).
SET LOCAL lock_timeout = '5s';

CREATE TABLE github_signal_branch_pr (
  workspace_id      uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  signal_id         uuid        NOT NULL,
  repo_id           bigint      NOT NULL,
  address_id        uuid        NOT NULL,
  branch_name       text        NOT NULL,
  pr_number         bigint,
  expected_head_sha text,
  cumulative_files  integer     NOT NULL DEFAULT 0,
  cumulative_bytes  integer     NOT NULL DEFAULT 0,
  is_open           boolean     NOT NULL DEFAULT true,
  idempotency_key   text        NOT NULL,
  request_digest    text        NOT NULL,
  in_flight_until   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, signal_id, repo_id),
  CONSTRAINT github_signal_branch_pr_signal_ck CHECK (
    signal_id <> '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT github_signal_branch_pr_repo_ck CHECK (repo_id > 0),
  CONSTRAINT github_signal_branch_pr_address_ck CHECK (
    address_id <> '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT github_signal_branch_pr_branch_ck CHECK (
    branch_name LIKE 'oort/signal/%'
    AND char_length(branch_name) BETWEEN 13 AND 255
  ),
  CONSTRAINT github_signal_branch_pr_files_ck CHECK (
    cumulative_files BETWEEN 0 AND 50
  ),
  CONSTRAINT github_signal_branch_pr_bytes_ck CHECK (
    cumulative_bytes BETWEEN 0 AND 524288
  ),
  CONSTRAINT github_signal_branch_pr_key_ck CHECK (
    char_length(idempotency_key) BETWEEN 1 AND 128
  ),
  CONSTRAINT github_signal_branch_pr_digest_ck CHECK (
    request_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT github_signal_branch_pr_state_ck CHECK (
    (pr_number IS NULL
      AND expected_head_sha IS NULL
      AND cumulative_files = 0
      AND cumulative_bytes = 0
      AND is_open = true
      AND in_flight_until IS NOT NULL)
    OR
    (pr_number IS NOT NULL
      AND pr_number > 0
      AND expected_head_sha IS NOT NULL
      AND expected_head_sha ~ '^[0-9a-f]{40}$'
      AND cumulative_files >= 1)
  )
);

CREATE INDEX github_signal_branch_pr_address_day_idx
  ON github_signal_branch_pr (workspace_id, address_id, created_at DESC);

CREATE INDEX github_signal_branch_pr_repo_open_idx
  ON github_signal_branch_pr (workspace_id, repo_id) WHERE is_open = true;

COMMENT ON TABLE github_signal_branch_pr IS
  '#7772 (ADR-0235 D8/D9): one row per (workspace_id, signal_id, repo_id) created by the worker '
  'GitHub branch/PR gate. Stores branch name, PR number, expected head SHA, cumulative file/byte '
  'counts, open flag and idempotency key/SHA-256 digest only (no tokens, file contents or raw '
  'GitHub responses). FORCE RLS + ws_isolation; momo_worker owns writes, momo_app holds SELECT only.';

ALTER TABLE github_signal_branch_pr ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_signal_branch_pr FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON github_signal_branch_pr
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN github-signal-branch-pr-lockdown (#7772; ADR-0235 D8 · D9).
-- Identical in 290_github_signal_branch_pr.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- momo_worker records, updates, checks limits and rolls back failed reservations
-- (SELECT/INSERT/UPDATE/DELETE); momo_app holds RLS-bound SELECT only. Every other role and PUBLIC
-- hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.github_signal_branch_pr') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.github_signal_branch_pr FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.github_signal_branch_pr FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.github_signal_branch_pr TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.github_signal_branch_pr', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on github_signal_branch_pr',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END github-signal-branch-pr-lockdown
