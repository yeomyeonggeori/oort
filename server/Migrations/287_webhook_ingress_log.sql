-- 들어오는 웹훅 받기 기록(받음·거절 포함, 본문 0)을 담는 테넌트 표 webhook_ingress_log를 추가해요 (#7740, ADR-0115 증보 1 · ADR-0235 D2 · D10).
CREATE TABLE IF NOT EXISTS webhook_ingress_log (
  id              uuid        NOT NULL DEFAULT uuidv7(),
  workspace_id    uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  installation_id uuid        NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  outcome         text        NOT NULL,
  body_bytes      integer     NOT NULL,
  redacted_count  integer     NOT NULL DEFAULT 0,
  signal_id       uuid,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT webhook_ingress_log_installation_fkey FOREIGN KEY (workspace_id, installation_id)
    REFERENCES webhook_installation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_ingress_log_signal_fkey FOREIGN KEY (workspace_id, signal_id)
    REFERENCES signal_state (workspace_id, signal_id) ON DELETE SET NULL (signal_id),
  CONSTRAINT webhook_ingress_log_outcome_ck CHECK (
    outcome IN ('accepted', 'paused', 'body_too_large', 'rate_limited', 'duplicate', 'invalid_payload')
  ),
  CONSTRAINT webhook_ingress_log_bytes_ck CHECK (body_bytes >= 0),
  CONSTRAINT webhook_ingress_log_redacted_ck CHECK (redacted_count >= 0)
);

COMMENT ON TABLE webhook_ingress_log IS
  '#7740 (ADR-0115 증보 1 · ADR-0235 D2/D10): per-delivery receive log for incoming webhooks (accepted and post-auth rejections). Metadata only: no request body, no header values, no URL token, no signing secret. FORCE RLS + workspace-keyed composite FKs; momo_app holds SELECT/INSERT alone.';

CREATE INDEX IF NOT EXISTS webhook_ingress_log_recent_idx
  ON webhook_ingress_log (workspace_id, installation_id, received_at DESC, id DESC);

ALTER TABLE webhook_ingress_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_ingress_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON webhook_ingress_log;
CREATE POLICY ws_isolation ON webhook_ingress_log
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN webhook-ingress-log-lockdown (#7740, ADR-0115 증보 1 · ADR-0235 D10).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.webhook_ingress_log') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.webhook_ingress_log FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.webhook_ingress_log FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.webhook_ingress_log TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.webhook_ingress_log', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on webhook_ingress_log',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END webhook-ingress-log-lockdown
