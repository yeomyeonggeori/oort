-- 팀 기억 허용 응답: 공간 관리자용 팀 기본 AI 모델 이름 한 열 읽기 함수와 정책을 더해요 (#7462).
-- =============================================================================
-- 261_team_memory_default_ai_model_definer.sql — #7462 (ADR-0196 불변식 4 ·
-- ADR-0229 증보 2026-12-15 #7461 D-3 · R55 · R56)
--
-- 팀 기억 허용 응답(R55 4개 입구 및 공간 관리자=주인의 R56)에서 팀 기본 AI
-- (`model_source = 'instance_default'`, 적용 `model_pref` 없음)를 따르는 에이전트의
-- 실제 모델 ID 한 열만 읽기 위한 최소 권한 정의자 역할과 함수를 추가한다.
--
-- 보안 불변식:
--   * 전용 최소 권한 정의자 역할 `momo_default_ai_model_definer`는
--     `NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`이다.
--   * `public.provider_default_ai`에 대해 `(role, model_id)` 두 열의 SELECT와
--     `role = 'team_agent'` 행만 보여 주는 SELECT 전용 RLS 정책만 가진다.
--     `link_endpoint_label` · `link_position` · `credential_source` · `updated_by` ·
--     `updated_at` · `created_at`과 `provider_link` · `provider_link_chain`에는
--     DB 권한 층에서 권한 0이다. 기존 `provider_default_ai_operator`와
--     `mem_summary_provider()` / `mem_definer`는 건드리지 않는다.
--   * 함수 `momo_default_ai_private.workspace_admin_team_agent_model_id()`는
--     `SECURITY DEFINER`, 고정 `search_path = pg_catalog, pg_temp`, 반환 열
--     `model_id text` 한 열뿐이다.
--   * 함수 안에서 `session_user = 'momo_app'`(또는 슈퍼유저), `app.workspace_id`,
--     단일 요청자 GUC `app.requester_member_id`를 확인하고, 해당 공간의 활성 미삭제
--     인간 `owner`/`admin`임을 DB가 직접 재검증한다(불일치 시 `42501`).
--   * `PUBLIC` 및 모든 비-API 역할의 EXECUTE/USAGE를 회수하고 `momo_app`에만 부여한다.
--   * `schema_v0.sql`과 기존 migration 001..258은 고치지 않는다.
-- =============================================================================

-- ── 1. 최소 권한 정의자 역할 ─────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_default_ai_model_definer') THEN
    CREATE ROLE momo_default_ai_model_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_default_ai_model_definer
    NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

GRANT USAGE ON SCHEMA public TO momo_default_ai_model_definer;

-- `provider_default_ai`: 조건 판정용 `role`과 반환용 `model_id` 두 열만 SELECT 허용.
-- 라벨(`link_endpoint_label`) · 위치 · 출처 · 운영자 ID 및 쓰기 권한은 모두 0.
REVOKE ALL ON TABLE public.provider_default_ai FROM momo_default_ai_model_definer;
GRANT SELECT (role, model_id)
  ON public.provider_default_ai TO momo_default_ai_model_definer;

-- 링크 표에는 어떠한 권한도 주지 않는다.
REVOKE ALL ON TABLE public.provider_link FROM momo_default_ai_model_definer;
REVOKE ALL ON TABLE public.provider_link_chain FROM momo_default_ai_model_definer;

-- 함수 내부 활성 인간 공간 owner/admin 재검증용 최소 열만(기존 ws_isolation RLS를 그대로 탄다).
REVOKE ALL ON TABLE public.member FROM momo_default_ai_model_definer;
GRANT SELECT (id, workspace_id, kind, status, deleted_at)
  ON public.member TO momo_default_ai_model_definer;

REVOKE ALL ON TABLE public.workspace_membership FROM momo_default_ai_model_definer;
GRANT SELECT (workspace_id, member_id, role)
  ON public.workspace_membership TO momo_default_ai_model_definer;

-- 행 단위 SELECT 전용 RLS 정책: `role = 'team_agent'` 한 행만 보인다(`summary` 행 차단).
DROP POLICY IF EXISTS provider_default_ai_team_agent_model_definer ON public.provider_default_ai;
CREATE POLICY provider_default_ai_team_agent_model_definer ON public.provider_default_ai
  FOR SELECT TO momo_default_ai_model_definer
  USING (role = 'team_agent');

-- ── 2. 전용 스키마와 읽기 함수 ───────────────────────────────────────────────────
-- 정확한 생성이 의도다: 이미 있는 스키마·함수는 신뢰 경계가 어긋난 것이므로 채택하지 않고 abort 한다.
CREATE SCHEMA momo_default_ai_private;
REVOKE ALL ON SCHEMA momo_default_ai_private FROM PUBLIC;

CREATE FUNCTION momo_default_ai_private.workspace_admin_team_agent_model_id()
RETURNS TABLE (
  model_id text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_actor uuid := NULLIF(pg_catalog.current_setting('app.requester_member_id', true), '')::uuid;
BEGIN
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE(
       (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text),
       false
     ) THEN
    RAISE EXCEPTION 'workspace_admin_team_agent_model_id: only the API role may read this'
      USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'workspace_admin_team_agent_model_id: workspace and human requester context required'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.member m
      JOIN public.workspace_membership wm
        ON wm.workspace_id = m.workspace_id
       AND wm.member_id = m.id
     WHERE m.workspace_id = v_ws
       AND m.id = v_actor
       AND m.kind = 'human'::public.member_kind
       AND m.status = 'active'::public.member_status
       AND m.deleted_at IS NULL
       AND wm.role IN ('owner'::public.membership_role, 'admin'::public.membership_role)
  ) THEN
    RAISE EXCEPTION 'workspace_admin_team_agent_model_id: active human workspace owner or admin required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT pg_catalog.btrim(d.model_id) AS model_id
      FROM public.provider_default_ai d
     WHERE d.role = 'team_agent'
       AND d.model_id IS NOT NULL
       AND pg_catalog.btrim(d.model_id) <> '';
END
$$;

COMMENT ON FUNCTION momo_default_ai_private.workspace_admin_team_agent_model_id() IS
  'ADR-0229 증보 2026-12-15 (#7461 · #7462, D-3): workspace owner/admin read-only single-column model_id lookup for provider_default_ai(role = team_agent). Re-checks session_user, app.workspace_id, and app.requester_member_id; zero endpoint labels, URLs, keys, or summary rows.';

-- 함수 소유자 변경은 새 소유자의 스키마 CREATE 권한을 요구한다. 바로 회수한다(212와 같은 절차).
GRANT CREATE ON SCHEMA momo_default_ai_private TO momo_default_ai_model_definer;
ALTER FUNCTION momo_default_ai_private.workspace_admin_team_agent_model_id()
  OWNER TO momo_default_ai_model_definer;
REVOKE CREATE ON SCHEMA momo_default_ai_private FROM momo_default_ai_model_definer;

-- BEGIN team-memory-default-ai-model-lockdown (#7462; ADR-0229 증보 2026-12-15 D-3). Identical in
-- the migration, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. Idempotent and order-proof: a pass before the migration (no schema, no
-- function) or before the runtime roles exist finishes what it can; the pass after lands the rest.
-- Only momo_app may call the function; PUBLIC and every non-API role hold zero privileges on the
-- schema or function.
DO $$
DECLARE
  r text;
  f text := 'momo_default_ai_private.workspace_admin_team_agent_model_id()';
  d text := 'momo_default_ai_model_definer';
  sealed text[] := ARRAY[
    'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker', 'mem_definer'
  ];
BEGIN
  IF to_regnamespace('momo_default_ai_private') IS NOT NULL THEN
    REVOKE ALL ON SCHEMA momo_default_ai_private FROM PUBLIC;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SCHEMA momo_default_ai_private FROM %I', r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      GRANT USAGE ON SCHEMA momo_default_ai_private TO momo_app;
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
  END IF;

  -- Self-checks (fail closed).
  IF to_regnamespace('momo_default_ai_private') IS NOT NULL THEN
    IF has_schema_privilege('public', 'momo_default_ai_private', 'USAGE') THEN
      RAISE EXCEPTION 'PUBLIC must not use schema momo_default_ai_private';
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_schema_privilege(r, 'momo_default_ai_private', 'USAGE') THEN
        RAISE EXCEPTION 'role % must not use schema momo_default_ai_private', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_schema_privilege('momo_app', 'momo_default_ai_private', 'USAGE') THEN
      RAISE EXCEPTION 'momo_app must use schema momo_default_ai_private';
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'role % must not execute %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_function_privilege('momo_app', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_app must execute %', f;
    END IF;
    IF NOT EXISTS (
         SELECT 1
           FROM pg_proc p
           JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid = to_regprocedure(f)
            AND p.prosecdef
            AND p.proconfig IS NOT NULL
            AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
            AND o.rolname = d
            AND NOT (
              o.rolsuper OR o.rolbypassrls OR o.rolcanlogin
              OR o.rolcreatedb OR o.rolcreaterole OR o.rolreplication
            )
       ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER with search_path=pg_catalog, pg_temp owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role %', f, d;
    END IF;
    IF EXISTS (
         SELECT 1
           FROM pg_attribute a
          WHERE a.attrelid = 'public.provider_default_ai'::regclass
            AND a.attnum > 0
            AND NOT a.attisdropped
            AND a.attname NOT IN ('role', 'model_id')
            AND has_column_privilege(d, a.attrelid, a.attnum, 'SELECT')
       ) THEN
      RAISE EXCEPTION '% must hold SELECT only on provider_default_ai(role, model_id)', d;
    END IF;
    IF has_table_privilege(d, 'public.provider_default_ai', 'INSERT')
       OR has_table_privilege(d, 'public.provider_default_ai', 'UPDATE')
       OR has_table_privilege(d, 'public.provider_default_ai', 'DELETE') THEN
      RAISE EXCEPTION '% must not hold write privileges on provider_default_ai', d;
    END IF;
    IF has_any_column_privilege(d, 'public.provider_link', 'SELECT')
       OR has_any_column_privilege(d, 'public.provider_link_chain', 'SELECT') THEN
      RAISE EXCEPTION '% must hold zero privileges on provider_link / provider_link_chain', d;
    END IF;
    FOREACH r IN ARRAY (sealed || ARRAY['momo_app']) LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, d, 'MEMBER') THEN
        RAISE EXCEPTION 'role % must not be a member of %', r, d;
      END IF;
    END LOOP;
  END IF;
END
$$;
-- END team-memory-default-ai-model-lockdown
