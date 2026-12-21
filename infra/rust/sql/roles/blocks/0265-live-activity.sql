-- BEGIN live-activity-registration-lockdown (#7520; ADR-0204 증보 8 LA2-1 · LA2-2).
-- Identical in the live_activity_registration migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE/DELETE on
-- live_activity_registration and SELECT/INSERT on apns_token_purpose. PUBLIC and
-- every other runtime role hold zero privileges in LA-E1. Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['live_activity_registration', 'apns_token_purpose'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'live_activity_registration'
          THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_app' AND t = 'apns_token_purpose'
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
-- END live-activity-registration-lockdown
