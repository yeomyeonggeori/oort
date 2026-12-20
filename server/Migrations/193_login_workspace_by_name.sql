-- =============================================================================
-- 193_login_workspace_by_name.sql — #6175 (ADR-0227 D9) sign in by workspace name
--
-- Login names its workspace before any tenant GUC can be set, the same
-- chicken-and-egg as invite join (009), claim (078) and device link (086). It
-- receives one narrow primitive of the same shape: an exact, already-normalized
-- slug in, one live workspace id (or NULL) out. No tenant row data, no write,
-- EXECUTE for momo_app only. A deleted workspace is not found.
-- =============================================================================

CREATE FUNCTION momo_join_private.login_workspace_id(raw_slug text)
RETURNS uuid
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.id
    FROM public.workspace AS w
   WHERE w.slug = raw_slug
     AND w.deleted_at IS NULL
   LIMIT 1;
$$;

COMMENT ON FUNCTION momo_join_private.login_workspace_id(text) IS
  'Login preflight only: maps one normalized workspace slug to its live workspace UUID; returns no tenant row data.';

REVOKE ALL ON FUNCTION momo_join_private.login_workspace_id(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_relay') THEN
    REVOKE ALL ON FUNCTION momo_join_private.login_workspace_id(text) FROM momo_relay;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    REVOKE ALL ON FUNCTION momo_join_private.login_workspace_id(text) FROM momo_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_platform_admin') THEN
    REVOKE ALL ON FUNCTION momo_join_private.login_workspace_id(text) FROM momo_platform_admin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier') THEN
    REVOKE ALL ON FUNCTION momo_join_private.login_workspace_id(text) FROM momo_notifier;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    GRANT EXECUTE ON FUNCTION momo_join_private.login_workspace_id(text) TO momo_app;
  END IF;
END $$;
