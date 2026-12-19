-- github_gate_job — #7676 (ADR-0205 증보 2026-12-10 §2 · 불변식 2 · 4 · ADR-0211 D6): API가 설치 권한 확인·규칙 묶음 조회를 worker에 위임하는 테넌트 일감 표.
SET LOCAL lock_timeout = '5s';

CREATE TABLE github_gate_job (
  id                   uuid        PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  job_kind             text        NOT NULL,
  installation_id      bigint,
  repository_full_name text,
  branch               text,
  state                text        NOT NULL DEFAULT 'queued',
  lease_token          uuid,
  lease_expires_at     timestamptz,
  outcome_code         text,
  answer               jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  completed_at         timestamptz,

  CONSTRAINT github_gate_job_kind_ck CHECK (
    job_kind IN ('installation_permissions', 'branch_rules')
  ),
  CONSTRAINT github_gate_job_input_ck CHECK (
    (job_kind = 'installation_permissions'
      AND installation_id IS NOT NULL AND installation_id > 0
      AND repository_full_name IS NULL AND branch IS NULL)
    OR (job_kind = 'branch_rules'
      AND installation_id IS NULL
      AND repository_full_name IS NOT NULL AND char_length(repository_full_name) BETWEEN 3 AND 201
      AND branch IS NOT NULL AND char_length(branch) BETWEEN 1 AND 255)
  ),
  CONSTRAINT github_gate_job_state_ck CHECK (
    state IN ('queued', 'running', 'succeeded', 'failed')
  ),
  CONSTRAINT github_gate_job_outcome_code_ck CHECK (
    outcome_code IS NULL OR outcome_code IN (
      'ok',
      'github_gate_off',
      'github_not_configured',
      'github_not_permitted',
      'github_invalid_input',
      'github_not_found',
      'github_too_large',
      'github_upstream',
      'github_unavailable',
      'github_lease_expired'
    )
  ),
  CONSTRAINT github_gate_job_state_shape_ck CHECK (
    (state = 'queued'
      AND lease_token IS NULL AND lease_expires_at IS NULL
      AND outcome_code IS NULL AND answer IS NULL AND completed_at IS NULL)
    OR (state = 'running'
      AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL
      AND outcome_code IS NULL AND answer IS NULL AND completed_at IS NULL)
    OR (state = 'succeeded'
      AND lease_token IS NULL AND lease_expires_at IS NULL
      AND outcome_code = 'ok' AND completed_at IS NOT NULL
      AND answer IS NOT NULL AND jsonb_typeof(answer) = 'object'
      AND octet_length(answer::text) <= 512
      AND (
        (job_kind = 'installation_permissions'
          AND (answer - 'installation_id' - 'contents' - 'pull_requests' - 'writes_accepted') = '{}'::jsonb
          AND jsonb_typeof(answer->'writes_accepted') = 'boolean')
        OR (job_kind = 'branch_rules'
          AND (answer - 'pull_request_required' - 'required_approving_review_count' - 'no_rules') = '{}'::jsonb
          AND jsonb_typeof(answer->'pull_request_required') = 'boolean'
          AND jsonb_typeof(answer->'required_approving_review_count') = 'number'
          AND jsonb_typeof(answer->'no_rules') = 'boolean')
      ))
    OR (state = 'failed'
      AND lease_token IS NULL AND lease_expires_at IS NULL
      AND outcome_code IS NOT NULL AND outcome_code <> 'ok'
      AND answer IS NULL AND completed_at IS NOT NULL)
  )
);

CREATE INDEX github_gate_job_queued_idx
  ON github_gate_job (created_at, id) WHERE state = 'queued';

CREATE INDEX github_gate_job_running_lease_idx
  ON github_gate_job (lease_expires_at) WHERE state = 'running';

CREATE INDEX github_gate_job_completed_idx
  ON github_gate_job (completed_at, id) WHERE completed_at IS NOT NULL;

CREATE FUNCTION github_gate_job_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'queued' THEN
      RAISE EXCEPTION 'new github_gate_job must start queued (#7676)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.job_kind IS DISTINCT FROM OLD.job_kind
     OR NEW.installation_id IS DISTINCT FROM OLD.installation_id
     OR NEW.repository_full_name IS DISTINCT FROM OLD.repository_full_name
     OR NEW.branch IS DISTINCT FROM OLD.branch
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'github_gate_job input columns are immutable (#7676)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.state IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION 'terminal github_gate_job cannot transition (#7676)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF (OLD.state = 'queued' AND NEW.state <> 'running')
     OR (OLD.state = 'running' AND NEW.state = 'queued') THEN
    RAISE EXCEPTION 'invalid github_gate_job state transition % -> % (#7676)', OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER github_gate_job_guard_trg
  BEFORE INSERT OR UPDATE ON github_gate_job
  FOR EACH ROW EXECUTE FUNCTION github_gate_job_guard();

COMMENT ON TABLE github_gate_job IS
  '#7676 ADR-0205 증보 2026-12-10 §2 · ADR-0211 D6: API-to-worker delegation rows for GitHub '
  'installation permission checks and branch rules checks. Holds closed inputs, closed outcome codes '
  'and closed answer shapes only (no tokens, App keys or raw GitHub responses). Completed rows are '
  'purged after 7 days by momo_worker.';

ALTER TABLE github_gate_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_gate_job FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON github_gate_job
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN github-gate-job-lockdown (#7676; ADR-0205 증보 2026-12-10 §2 · ADR-0211 D6).
-- Identical in 282_github_gate_job.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- momo_app enqueues and reads own-workspace rows (SELECT/INSERT only, RLS-bound); momo_worker leases,
-- completes, expires stale leases, and purges old completed rows (SELECT/UPDATE/DELETE). Every other
-- role and PUBLIC hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.github_gate_job') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.github_gate_job FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'INSERT']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.github_gate_job FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.github_gate_job TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.github_gate_job', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on github_gate_job',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END github-gate-job-lockdown
