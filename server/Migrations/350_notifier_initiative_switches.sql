-- ADR-0186 U-d / R-f, ADR-0218 Y3, ADR-0200 E7 (#7144). Reuse 237's
-- tenant-bound reader. Missing keys default on, malformed values fail closed.
-- A workspace outside the transaction returns no row. Never expose the settings bag.
CREATE FUNCTION public.notifier_initiative_switches(p_workspace_id uuid)
RETURNS TABLE (initiative boolean, expressions boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(ws.settings -> 'agent_initiative' = 'true'::jsonb, true),
         COALESCE(ws.settings -> 'agent_self_expressions' = 'true'::jsonb, true)
    FROM public.workspace ws
   WHERE ws.id = p_workspace_id
$$;

REVOKE ALL ON FUNCTION public.notifier_initiative_switches(uuid) FROM PUBLIC;
GRANT CREATE ON SCHEMA public TO momo_registration_switch_definer;
ALTER FUNCTION public.notifier_initiative_switches(uuid) OWNER TO momo_registration_switch_definer;
REVOKE CREATE ON SCHEMA public FROM momo_registration_switch_definer;

-- BEGIN notifier-initiative-switches-lockdown (#8126, ADR-0186 R-f, ADR-0200 E7).
-- Same tenant-bound owner as the registration switch. Only the notifier may ask.
DO $$
DECLARE
  f constant text := 'public.notifier_initiative_switches(uuid)';
  r text;
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
     WHERE p.oid = to_regprocedure(f) AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
       AND o.rolname = 'momo_registration_switch_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'unsafe notifier initiative switch reader';
  END IF;
  REVOKE ALL ON FUNCTION public.notifier_initiative_switches(uuid) FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_notifier' THEN
      GRANT EXECUTE ON FUNCTION public.notifier_initiative_switches(uuid) TO momo_notifier;
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_notifier') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END notifier-initiative-switches-lockdown
