-- 워커 심장 박동 표: 설치 전체 워커의 마지막 박동과 대기 줄 집계만, 워크스페이스 정보 없음 (#6713, ADR-0234 D2 · H5)
-- =============================================================================
-- worker_heartbeat — #6713 (ADR-0234 D2 · H5)
-- Installation-wide worker liveness and queue depth table.
--
-- Deliberately carries NO workspace_id, channel_id, member_id, URL, secret, or
-- free-form error text: every column is either a closed service/status/error
-- code or an aggregate non-negative count / timestamp. Registered in momo-db's
-- NON_TENANT_TABLES allowlist (`tenant_catalog_pg`) with momo_app restricted
-- to SELECT only.

CREATE TABLE public.worker_heartbeat (
  service                text        PRIMARY KEY
    CONSTRAINT worker_heartbeat_service_ck
      CHECK (service IN ('relay', 'webhook-sender', 'notifier', 'agent-worker')),
  last_seen_at           timestamptz NOT NULL DEFAULT now(),
  status                 text        NOT NULL DEFAULT 'ok'
    CONSTRAINT worker_heartbeat_status_ck
      CHECK (status IN ('ok', 'degraded', 'down')),
  pending_count          bigint      NOT NULL DEFAULT 0
    CONSTRAINT worker_heartbeat_pending_nonneg CHECK (pending_count >= 0),
  oldest_pending_seconds bigint      NOT NULL DEFAULT 0
    CONSTRAINT worker_heartbeat_oldest_nonneg CHECK (oldest_pending_seconds >= 0),
  recent_failure_count   bigint      NOT NULL DEFAULT 0
    CONSTRAINT worker_heartbeat_failures_nonneg CHECK (recent_failure_count >= 0),
  last_error_code        text
    CONSTRAINT worker_heartbeat_error_code_ck
      CHECK (
        last_error_code IS NULL
        OR last_error_code IN (
          'db_error',
          'upstream_error',
          'publish_failed',
          'delivery_failed',
          'push_failed',
          'job_failed',
          'queue_lagging'
        )
      ),
  -- When the worker's drain loop last finished one iteration (relay only; NULL for workers that
  -- do not report it). Written as `now() - <age>` so it shares the database clock with
  -- last_seen_at: a fresh beat with an old drain mark means the beat task lives but the drain
  -- loop is stuck.
  last_drain_progress_at timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.worker_heartbeat IS
  'ADR-0234 D2 (#6713): installation-wide worker heartbeat and aggregate queue counters (no tenant data).';

-- BEGIN worker-heartbeat-lockdown (#6713; ADR-0234 D2 · H5). Identical in the worker_heartbeat
-- migration, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers. Only the three worker DB roles (momo_relay,
-- momo_worker, momo_notifier) may upsert their own row (SELECT, INSERT, UPDATE — no DELETE or
-- TRUNCATE); the RLS-bound API role (momo_app) holds SELECT only so GET /v1/status can read
-- heartbeats without gaining write privileges on a non-tenant table. Every other runtime role
-- (momo_platform_admin, momo_helper_read, momo_memory) and PUBLIC hold zero privileges.
-- Idempotent and order-proof: a pass before the table or roles exist finishes what it can, and
-- the pass after lands the rest.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.worker_heartbeat') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.worker_heartbeat FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.worker_heartbeat', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on worker_heartbeat', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT']
      WHEN 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN 'momo_notifier' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.worker_heartbeat FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.worker_heartbeat TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.worker_heartbeat', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on worker_heartbeat',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END worker-heartbeat-lockdown
