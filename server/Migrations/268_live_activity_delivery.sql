-- #7522 · ADR-0204 LA1-4, LA2, LA4. Apply in one migration transaction.
-- Roll back the notifier first. Preserve the registration and trigger until
-- pending dismissals have been drained or scrubbed. No edits to migration 265.
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.live_activity_registration
  ADD COLUMN IF NOT EXISTS observed_status text,
  ADD COLUMN IF NOT EXISTS observed_event_seq bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS observed_approval_id uuid,
  ADD COLUMN IF NOT EXISTS last_dispatched_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_dispatched_status text,
  ADD COLUMN IF NOT EXISTS last_push_timestamp bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_check_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS delivery_stopped boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS retry_status text,
  ADD COLUMN IF NOT EXISTS retry_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivery_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_end_token text
    CHECK (pending_end_token IS NULL OR (
      ended_at IS NOT NULL AND activity_push_token IS NULL AND token_hash IS NULL
      AND end_reason IN ('session_ended','device_revoked','permission_revoked',
                         'stopped_by_user','replaced','ttl_expired')
      AND char_length(pending_end_token) BETWEEN 16 AND 512
      AND pending_end_token ~ '^[0-9a-f]+$'));

CREATE INDEX IF NOT EXISTS live_activity_delivery_due_idx
  ON public.live_activity_registration (workspace_id, delivery_check_at)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS live_activity_pending_end_idx
  ON public.live_activity_registration (workspace_id, ended_at)
  WHERE pending_end_token IS NOT NULL;

-- E1 erases the active binding in the same transaction as logout/replacement.
-- Transfer only a verified token on that edge, never on notifier settlement.
-- The only reader can construct an empty end for at most five minutes.
CREATE OR REPLACE FUNCTION public.live_activity_delivery_edge() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL THEN
    IF NOT NEW.delivery_stopped AND NEW.activity_push_token IS NULL AND NEW.token_hash IS NULL
       AND NEW.end_reason IN ('session_ended','device_revoked','permission_revoked',
                              'stopped_by_user','replaced','ttl_expired')
       AND OLD.token_hash = sha256(convert_to(OLD.activity_push_token, 'UTF8')) THEN
      NEW.pending_end_token := OLD.activity_push_token;
    END IF;
    NEW.delivery_stopped := true;
    NEW.retry_at := NULL;
    NEW.retry_status := NULL;
  ELSIF NEW.ended_at IS NULL AND OLD.token_hash IS DISTINCT FROM NEW.token_hash THEN
    NEW.delivery_check_at := now();
    NEW.retry_at := NULL;
    NEW.retry_status := NULL;
    NEW.delivery_attempts := 0;
    NEW.last_dispatched_status := NULL;
    NEW.last_dispatched_at := NULL;
  ELSIF NEW.ended_at IS NULL THEN
    -- Duplicate PUTs recheck the ledger but cannot postpone a heartbeat.
    NEW.delivery_check_at := now();
    NEW.last_confirmed_at := OLD.last_confirmed_at;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.live_activity_delivery_edge() FROM PUBLIC;
CREATE OR REPLACE TRIGGER live_activity_delivery_edge_trg
  BEFORE UPDATE OF ended_at, token_hash ON public.live_activity_registration
  FOR EACH ROW EXECUTE FUNCTION public.live_activity_delivery_edge();

-- PostgreSQL releases notifications after commit. No token, run, state or content.
CREATE OR REPLACE FUNCTION public.live_activity_wake() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_notify('live_activity', '');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.live_activity_wake() FROM PUBLIC;
CREATE OR REPLACE TRIGGER live_activity_registration_wake_trg
  AFTER INSERT OR UPDATE OF ended_at, token_hash ON public.live_activity_registration
  FOR EACH ROW EXECUTE FUNCTION public.live_activity_wake();
CREATE OR REPLACE TRIGGER live_activity_run_wake_trg
  AFTER UPDATE OF status ON public.agent_run
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.live_activity_wake();
CREATE OR REPLACE TRIGGER live_activity_event_wake_trg
  AFTER INSERT ON public.agent_run_event
  FOR EACH ROW EXECUTE FUNCTION public.live_activity_wake();
CREATE OR REPLACE TRIGGER live_activity_approval_wake_trg
  AFTER INSERT OR UPDATE OF status ON public.approval
  FOR EACH ROW EXECUTE FUNCTION public.live_activity_wake();

-- BEGIN live-activity-discovery-lockdown (#7522, ADR-0204 LA1-4).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier')
     AND EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = to_regclass('public.live_activity_registration')
                    AND attname = 'delivery_check_at' AND NOT attisdropped) THEN
    GRANT SELECT (workspace_id, ended_at) ON public.live_activity_registration TO momo_notifier;
  END IF;
END $$;
-- END live-activity-discovery-lockdown
