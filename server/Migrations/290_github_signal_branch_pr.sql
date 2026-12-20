-- 문이 만든 신호 가지·PR을 (워크스페이스·신호·저장소)마다 1줄로 기록하는 테넌트 표
-- github_signal_branch_pr 과 성공한 요청별 멱등 영수증 표 github_signal_branch_pr_request,
-- 그리고 워커가 FORCE RLS 아래에서 쓰는 최소 권한 역할 momo_github_signal_pr_worker 를 추가해요
-- (#7772, ADR-0235 D8 · D9).
SET LOCAL lock_timeout = '5s';

-- ── 1. 워커 전용 최소 권한 역할 (NOLOGIN NOSUPERUSER NOBYPASSRLS) ──────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_github_signal_pr_worker') THEN
    CREATE ROLE momo_github_signal_pr_worker
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

ALTER ROLE momo_github_signal_pr_worker
  WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- ── 2. PR 장부 표 (워크스페이스·신호·저장소마다 1줄) ──────────────────────────
CREATE TABLE github_signal_branch_pr (
  workspace_id              uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  signal_id                 uuid        NOT NULL,
  repo_id                   bigint      NOT NULL,
  address_id                uuid        NOT NULL,
  branch_name               text        NOT NULL,
  pr_number                 bigint,
  expected_head_sha         text,
  cumulative_files          integer     NOT NULL DEFAULT 0,
  cumulative_bytes          integer     NOT NULL DEFAULT 0,
  is_open                   boolean     NOT NULL DEFAULT true,
  idempotency_key           text        NOT NULL,
  request_digest            text        NOT NULL,
  open_phase                text        NOT NULL DEFAULT 'reserved',
  lease_token               uuid,
  in_flight_until           timestamptz,
  in_flight_idempotency_key text,
  in_flight_request_digest  text,
  pending_head_sha          text,
  pending_files             integer,
  pending_bytes             integer,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),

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
  CONSTRAINT github_signal_branch_pr_open_phase_ck CHECK (
    open_phase IN ('reserved', 'uncertain', 'finalized')
  ),
  CONSTRAINT github_signal_branch_pr_lease_ck CHECK (
    (lease_token IS NULL AND in_flight_until IS NULL)
    OR (lease_token IS NOT NULL AND in_flight_until IS NOT NULL)
  ),
  CONSTRAINT github_signal_branch_pr_in_flight_key_ck CHECK (
    (in_flight_idempotency_key IS NULL AND in_flight_request_digest IS NULL)
    OR (
      in_flight_idempotency_key IS NOT NULL
      AND char_length(in_flight_idempotency_key) BETWEEN 1 AND 128
      AND in_flight_request_digest IS NOT NULL
      AND in_flight_request_digest ~ '^[0-9a-f]{64}$'
    )
  ),
  CONSTRAINT github_signal_branch_pr_pending_ck CHECK (
    (pending_head_sha IS NULL AND pending_files IS NULL AND pending_bytes IS NULL)
    OR (
      pending_head_sha IS NOT NULL
      AND pending_head_sha ~ '^[0-9a-f]{40}$'
      AND pending_files BETWEEN 1 AND 50
      AND pending_bytes BETWEEN 0 AND 524288
    )
  ),
  CONSTRAINT github_signal_branch_pr_state_ck CHECK (
    (open_phase = 'reserved'
      AND pr_number IS NULL
      AND expected_head_sha IS NULL
      AND cumulative_files = 0
      AND cumulative_bytes = 0
      AND is_open = true
      AND lease_token IS NOT NULL
      AND in_flight_until IS NOT NULL
      AND pending_head_sha IS NULL)
    OR
    (open_phase = 'uncertain'
      AND pr_number IS NULL
      AND expected_head_sha IS NULL
      AND cumulative_files = 0
      AND cumulative_bytes = 0
      AND is_open = true)
    OR
    (open_phase = 'finalized'
      AND pr_number IS NOT NULL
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
  'counts, open flag, lease fencing state and open-request key/SHA-256 digest only (no tokens, '
  'file contents or raw GitHub responses). FORCE RLS + ws_isolation; momo_github_signal_pr_worker '
  '(NOBYPASSRLS, SET LOCAL ROLE from momo_worker) owns writes, momo_app holds SELECT only.';

ALTER TABLE github_signal_branch_pr ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_signal_branch_pr FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON github_signal_branch_pr
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ── 3. 요청별 멱등 영수증 표 (PR 열기 · 후속 커밋별 결과 영구 보존) ────────────
CREATE TABLE github_signal_branch_pr_request (
  workspace_id     uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  signal_id        uuid        NOT NULL,
  repo_id          bigint      NOT NULL,
  idempotency_key  text        NOT NULL,
  operation        text        NOT NULL,
  request_digest   text        NOT NULL,
  pr_number        bigint      NOT NULL,
  commit_sha       text        NOT NULL,
  file_count       integer     NOT NULL,
  cumulative_files integer     NOT NULL,
  cumulative_bytes integer     NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, signal_id, repo_id, idempotency_key),
  FOREIGN KEY (workspace_id, signal_id, repo_id)
    REFERENCES github_signal_branch_pr (workspace_id, signal_id, repo_id)
    ON DELETE CASCADE,
  CONSTRAINT github_signal_branch_pr_request_signal_ck CHECK (
    signal_id <> '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT github_signal_branch_pr_request_repo_ck CHECK (repo_id > 0),
  CONSTRAINT github_signal_branch_pr_request_key_ck CHECK (
    char_length(idempotency_key) BETWEEN 1 AND 128
  ),
  CONSTRAINT github_signal_branch_pr_request_op_ck CHECK (
    operation IN ('open_pr', 'follow_up')
  ),
  CONSTRAINT github_signal_branch_pr_request_digest_ck CHECK (
    request_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT github_signal_branch_pr_request_pr_ck CHECK (pr_number > 0),
  CONSTRAINT github_signal_branch_pr_request_sha_ck CHECK (
    commit_sha ~ '^[0-9a-f]{40}$'
  ),
  CONSTRAINT github_signal_branch_pr_request_files_ck CHECK (
    file_count BETWEEN 1 AND 50
    AND cumulative_files BETWEEN file_count AND 50
  ),
  CONSTRAINT github_signal_branch_pr_request_bytes_ck CHECK (
    cumulative_bytes BETWEEN 0 AND 524288
  )
);

COMMENT ON TABLE github_signal_branch_pr_request IS
  '#7772 (ADR-0235 D8/D9): append-only per-request idempotency receipts for '
  'github_signal_branch_pr. Preserves each completed open_pr and follow_up request key, SHA-256 '
  'digest and exact result so later follow-up commits never overwrite earlier receipts. FORCE RLS '
  '+ ws_isolation; momo_github_signal_pr_worker holds SELECT/INSERT only, momo_app holds SELECT only.';

ALTER TABLE github_signal_branch_pr_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_signal_branch_pr_request FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON github_signal_branch_pr_request
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN github-signal-branch-pr-lockdown (#7772; ADR-0235 D8 · D9).
-- Identical in 290_github_signal_branch_pr.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- Both tables are sealed from every BYPASSRLS role (including momo_worker). The worker writes only
-- via `SET LOCAL ROLE momo_github_signal_pr_worker` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, INHERIT
-- FALSE, SET TRUE from momo_worker), so FORCE RLS + ws_isolation apply to every worker statement.
-- momo_app holds RLS-bound SELECT only; every other role and PUBLIC hold zero privileges.
-- Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  t text;
  allowed text[];
  checked_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_github_signal_pr_worker'
  ];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_github_signal_pr_worker') THEN
    GRANT USAGE ON SCHEMA public TO momo_github_signal_pr_worker;
    REVOKE CREATE ON SCHEMA public FROM momo_github_signal_pr_worker;
    IF has_schema_privilege('momo_github_signal_pr_worker', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_github_signal_pr_worker must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_github_signal_pr_worker') THEN
      RAISE EXCEPTION 'momo_github_signal_pr_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH r IN ARRAY checked_roles LOOP
      CONTINUE WHEN r IN ('momo_worker', 'momo_github_signal_pr_worker') OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_github_signal_pr_worker', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_github_signal_pr_worker FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_github_signal_pr_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'role % must not be a member of momo_github_signal_pr_worker', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
      GRANT momo_github_signal_pr_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
      IF pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'USAGE') THEN
        RAISE EXCEPTION 'momo_worker must hold momo_github_signal_pr_worker with INHERIT FALSE (SET only)';
      END IF;
      IF NOT pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'SET') THEN
        RAISE EXCEPTION 'momo_worker must be able to SET ROLE momo_github_signal_pr_worker';
      END IF;
    END IF;
  END IF;

  FOREACH t IN ARRAY ARRAY['github_signal_branch_pr', 'github_signal_branch_pr_request'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY checked_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT']
        WHEN r = 'momo_github_signal_pr_worker' AND t = 'github_signal_branch_pr'
          THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_github_signal_pr_worker' AND t = 'github_signal_branch_pr_request'
          THEN ARRAY['SELECT', 'INSERT']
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
  END LOOP;
END $$;
-- END github-signal-branch-pr-lockdown
