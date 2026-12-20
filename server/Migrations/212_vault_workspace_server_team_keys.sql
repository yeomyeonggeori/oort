-- =============================================================================
-- 212_vault_workspace_server_team_keys.sql — #6517 (ADR-0228 D5 · 로3 후속, #6484 보안 검수)
--
-- 공간 주인·관리자의 금고 상태 조회(`GET /v1/workspaces/{ws}/vault/status`)가
-- 설치 전역 팀 키(`provider_link` · `provider_link_chain`)의 참조 열만 읽도록
-- DB 층에서 좁힌다.
--
-- 배경과 보안 불변식:
--   * 종전(#6484)에는 공간 관리자 전용 경로도 `with_provider_link_admin_readonly_tx`로
--     `app.provider_link_admin = 'on'`을 켠 뒤 두 표를 직접 SELECT했다. 앱 SQL은
--     참조 열만 골랐지만 DB 층에서는 같은 트랜잭션 안에서 `bearer_ciphertext` ·
--     `sealed_envelope` · `mode` · `updated_by` · 꺼진 예비 행까지 열려 있었다.
--   * 이제 최소 권한 정의자 역할 `momo_vault_ref_definer` (NOLOGIN NOSUPERUSER NOBYPASSRLS)와
--     단일 읽기 전용 함수 `momo_vault_private.workspace_visible_server_team_keys()`를 둔다.
--   * `momo_vault_ref_definer`는 `provider_link (id, base_url, updated_at)`과
--     `provider_link_chain (id, position, base_url, enabled, updated_at)`의 열 단위 SELECT와
--     활성 행만 보여 주는 SELECT 전용 RLS 정책(`id` / `enabled`)만 가진다. 봉인 열
--     (`bearer_ciphertext` · `sealed_envelope`) · 설치 내부 열(`mode` · `updated_by` ·
--     `envelope_*`) · 꺼진 예비 행(`enabled = false`)에는 정의자 역할조차 닿을 수 없다.
--   * 함수는 `app.workspace_id` + `app.requester_member_id` (서버가 인증 미들웨어의
--     `REQUEST_HUMAN_MEMBER`에서 묶는 값)로 활성 인간 공간 `owner`/`admin`을 DB 안에서
--     재검증하고, `momo_app` 외 모든 역할(PUBLIC 포함)의 EXECUTE를 회수한다.
--   * `schema_v0.sql`과 기존 migration 001..204는 고치지 않는다.
-- =============================================================================

-- ── 1. 최소 권한 정의자 역할 ─────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_vault_ref_definer') THEN
    CREATE ROLE momo_vault_ref_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_vault_ref_definer
    NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

-- 열 단위 최소 SELECT 권한만 부여한다. 봉인 열·설치 내부 열에는 권한 0.
GRANT USAGE ON SCHEMA public TO momo_vault_ref_definer;

REVOKE ALL ON TABLE public.provider_link FROM momo_vault_ref_definer;
GRANT SELECT (id, base_url, updated_at)
  ON public.provider_link TO momo_vault_ref_definer;

REVOKE ALL ON TABLE public.provider_link_chain FROM momo_vault_ref_definer;
GRANT SELECT (id, position, base_url, enabled, updated_at)
  ON public.provider_link_chain TO momo_vault_ref_definer;

-- 함수 내부 활성 인간 공간 owner/admin 재검증용 최소 열만(기존 ws_isolation RLS를 그대로 탄다).
REVOKE ALL ON TABLE public.member FROM momo_vault_ref_definer;
GRANT SELECT (id, workspace_id, kind, status, deleted_at)
  ON public.member TO momo_vault_ref_definer;

REVOKE ALL ON TABLE public.workspace_membership FROM momo_vault_ref_definer;
GRANT SELECT (workspace_id, member_id, role)
  ON public.workspace_membership TO momo_vault_ref_definer;

-- 행 단위 SELECT 전용 RLS 정책: 기본 키(id = true)와 켜진 예비 키(enabled = true)만 보인다.
CREATE POLICY provider_link_vault_ref_definer ON public.provider_link
  FOR SELECT TO momo_vault_ref_definer
  USING (id);

CREATE POLICY provider_link_chain_vault_ref_definer ON public.provider_link_chain
  FOR SELECT TO momo_vault_ref_definer
  USING (enabled);

-- ── 2. 전용 스키마와 읽기 함수 ───────────────────────────────────────────────────
-- 정확한 생성이 의도다: 이미 있는 스키마·함수는 신뢰 경계가 어긋난 것이므로 채택하지 않고 abort 한다(009·145).
CREATE SCHEMA momo_vault_private;
REVOKE ALL ON SCHEMA momo_vault_private FROM PUBLIC;

CREATE FUNCTION momo_vault_private.workspace_visible_server_team_keys()
RETURNS TABLE (
  entry_kind text,
  backup_id uuid,
  hop_position integer,
  base_url text,
  updated_at_ms bigint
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
    RAISE EXCEPTION 'workspace_visible_server_team_keys: only the API role may read this'
      USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'workspace_visible_server_team_keys: workspace and human requester context required'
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
    RAISE EXCEPTION 'workspace_visible_server_team_keys: active human workspace owner or admin required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT sub.entry_kind, sub.backup_id, sub.hop_position, sub.base_url, sub.updated_at_ms
      FROM (
        SELECT 'primary'::text AS entry_kind,
               NULL::uuid AS backup_id,
               0::integer AS hop_position,
               p.base_url,
               pg_catalog.floor(EXTRACT(EPOCH FROM p.updated_at) * 1000)::bigint AS updated_at_ms
          FROM public.provider_link p
         WHERE p.id
        UNION ALL
        SELECT 'backup'::text AS entry_kind,
               c.id AS backup_id,
               c.position AS hop_position,
               c.base_url,
               pg_catalog.floor(EXTRACT(EPOCH FROM c.updated_at) * 1000)::bigint AS updated_at_ms
          FROM public.provider_link_chain c
         WHERE c.enabled
      ) AS sub
     ORDER BY sub.hop_position ASC;
END
$$;

COMMENT ON FUNCTION momo_vault_private.workspace_visible_server_team_keys() IS
  'ADR-0228 D5 (#6517): workspace owner/admin read-only projection of server-configured team key references (primary + enabled backups only; zero ciphertext/envelope/mode/updated_by columns).';

-- 함수 소유자 변경은 새 소유자의 스키마 CREATE 권한을 요구한다. 바로 회수한다(100·145와 같은 절차).
GRANT CREATE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
ALTER FUNCTION momo_vault_private.workspace_visible_server_team_keys() OWNER TO momo_vault_ref_definer;
REVOKE CREATE ON SCHEMA momo_vault_private FROM momo_vault_ref_definer;

-- BEGIN vault-workspace-server-keys-lockdown (#6517; ADR-0228 D5). Identical in the migration,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Idempotent and order-proof: a pass before the migration (no schema, no function) or before the
-- runtime roles exist finishes what it can; the pass after lands the rest. Only momo_app may call
-- the function; PUBLIC and every BYPASSRLS role hold zero privileges on the schema or function.
DO $$
DECLARE
  r text;
  f text := 'momo_vault_private.workspace_visible_server_team_keys()';
  sealed text[] := ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
  forbidden_col text;
BEGIN
  IF to_regnamespace('momo_vault_private') IS NOT NULL THEN
    REVOKE ALL ON SCHEMA momo_vault_private FROM PUBLIC;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SCHEMA momo_vault_private FROM %I', r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      GRANT USAGE ON SCHEMA momo_vault_private TO momo_app;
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
  IF to_regnamespace('momo_vault_private') IS NOT NULL THEN
    IF has_schema_privilege('public', 'momo_vault_private', 'USAGE') THEN
      RAISE EXCEPTION 'PUBLIC must not use schema momo_vault_private';
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_schema_privilege(r, 'momo_vault_private', 'USAGE') THEN
        RAISE EXCEPTION 'role % must not use schema momo_vault_private', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_schema_privilege('momo_app', 'momo_vault_private', 'USAGE') THEN
      RAISE EXCEPTION 'momo_app must use schema momo_vault_private';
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
         SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid = to_regprocedure(f)
            AND p.prosecdef
            AND o.rolname = 'momo_vault_ref_definer'
            AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
       ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_vault_ref_definer', f;
    END IF;
    FOREACH forbidden_col IN ARRAY ARRAY[
      'bearer_ciphertext', 'sealed_envelope', 'mode', 'updated_by',
      'credential_id', 'provider_format', 'envelope_format',
      'envelope_body_generation', 'envelope_wrap_generation', 'envelope_master_key_ref'
    ] LOOP
      IF EXISTS (
           SELECT 1 FROM pg_attribute
            WHERE attrelid = 'public.provider_link'::regclass
              AND attname = forbidden_col
              AND NOT attisdropped
         )
         AND has_column_privilege('momo_vault_ref_definer', 'public.provider_link', forbidden_col, 'SELECT') THEN
        RAISE EXCEPTION 'momo_vault_ref_definer must not read provider_link.%', forbidden_col;
      END IF;
      IF EXISTS (
           SELECT 1 FROM pg_attribute
            WHERE attrelid = 'public.provider_link_chain'::regclass
              AND attname = forbidden_col
              AND NOT attisdropped
         )
         AND has_column_privilege('momo_vault_ref_definer', 'public.provider_link_chain', forbidden_col, 'SELECT') THEN
        RAISE EXCEPTION 'momo_vault_ref_definer must not read provider_link_chain.%', forbidden_col;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY (sealed || ARRAY['momo_app']) LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_vault_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_vault_ref_definer', r;
      END IF;
    END LOOP;
  END IF;
END
$$;
-- END vault-workspace-server-keys-lockdown
