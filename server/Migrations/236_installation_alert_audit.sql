-- 설치 경보 발송 기록 표: 경보 이름 · 결과 · 시각만, 워크스페이스 · 주소 · 본문 없음 · 역할 잠금 (#7118)
-- installation_alert_audit (ADR-0234 D4 · H5): audit_log needs a workspace_id (001_init.sql), so
-- installation alert send outcomes live here. No workspace/channel/member id, URL, payload, secret
-- or error-text column: event and result are closed words mirrored by momo_db::alert_audit and
-- recorded_at is the database clock. Listed in momo-db's NON_TENANT_TABLES with its policy pinned.

CREATE TABLE public.installation_alert_audit (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  event       text        NOT NULL
    CONSTRAINT installation_alert_audit_event_ck CHECK (event IN (
      'system.relay.lagging', 'system.relay.recovered',
      'system.webhook_sender.stalled', 'system.webhook_sender.recovered',
      'system.push.failing', 'system.push.recovered',
      'system.agent_worker.stalled', 'system.agent_worker.recovered',
      'system.scheduler.overdue', 'system.scheduler.recovered',
      'system.storage.failing', 'system.storage.recovered',
      'system.database.migration_mismatch', 'system.database.recovered'
    )),
  result      text        NOT NULL
    CONSTRAINT installation_alert_audit_result_ck CHECK (result IN ('sent', 'failed')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.installation_alert_audit IS
  'ADR-0234 D4 (#7118): installation alert send outcomes (event, result, time only; no tenant data).';

-- Operator-only read keyed on a GUC (039_provider_link discipline), FORCEd. No write policy, so an
-- RLS-bound role never writes a row; the BYPASSRLS sender is held by the grants below.
ALTER TABLE public.installation_alert_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.installation_alert_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY installation_alert_audit_operator_read ON public.installation_alert_audit
  FOR SELECT USING (current_setting('app.installation_alert_admin', true) = 'on');

-- BEGIN installation-alert-audit-lockdown (#7118; ADR-0234 D4 · H5). Identical in the
-- installation_alert_audit migration, infra/rust/sql/bootstrap_roles.sql and bootstrap_runtime_roles.sql.
-- momo_relay (the BYPASSRLS sender) holds column INSERT on (event, result) alone; momo_app holds SELECT,
-- opened by the FORCEd policy only under app.installation_alert_admin; PUBLIC and every other runtime
-- role hold zero. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  c text;
BEGIN
  IF to_regclass('public.installation_alert_audit') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.installation_alert_audit FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.installation_alert_audit FROM %I', r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT SELECT ON TABLE public.installation_alert_audit TO %I', r);
    ELSIF r = 'momo_relay' THEN
      EXECUTE format('GRANT INSERT (event, result) ON TABLE public.installation_alert_audit TO %I', r);
    END IF;
    FOR c, p IN SELECT a.attname::text, v.p FROM pg_attribute a, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS v(p)
                 WHERE a.attrelid = 'public.installation_alert_audit'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF has_column_privilege(r, 'public.installation_alert_audit', c, p) IS DISTINCT FROM
         ((r = 'momo_app' AND p = 'SELECT') OR (r = 'momo_relay' AND p = 'INSERT' AND c IN ('event', 'result'))) THEN
        RAISE EXCEPTION 'role % holds the wrong % on installation_alert_audit.%', r, p, c;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.installation_alert_audit', p) THEN
        RAISE EXCEPTION 'role % must not hold % on installation_alert_audit', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END installation-alert-audit-lockdown
