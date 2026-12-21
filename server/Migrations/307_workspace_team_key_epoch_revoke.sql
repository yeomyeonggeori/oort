-- 공간 팀 키 회수·복원 대조를 워커 금고 변경 번호 거래 안에서 수행하도록 역할·열 잠금을 갱신해요 (#7852 · #7793/#7794 후속, ADR-0228 D3·D4)
-- =============================================================================
-- 불변식:
--   * 전 테넌트 폴링용 BYPASSRLS momo_worker는 workspace_provider_link 직접 권한이 계속 0이에요.
--   * NOLOGIN NOSUPERUSER NOBYPASSRLS 역할 momo_workspace_key_worker는
--     테이블 수준 SELECT, INSERT에 더해 회수 전용 6개 열
--     (enabled, revision, updated_by, updated_at, revoked_by, revoked_at)의 열 수준 UPDATE만
--     FORCE RLS 안에서 수행해요(테이블 수준 UPDATE/DELETE 0, sealed_envelope 등 비밀·목적지 열 UPDATE 0).
--   * momo_app은 PATCH용 비비밀 열의 열 수준 UPDATE만 유지하고 revoked_by·revoked_at 직접 UPDATE를
--     거둬, 공간 팀 키 회수가 반드시 워커 금고 문(변경 번호·회수 장부 단일 거래)을 거치게 해요.
--   * schema_v0.sql과 기존 마이그레이션(306 포함)은 고치지 않아요.
-- =============================================================================

-- BEGIN workspace-provider-link-lockdown (#7852, ADR-0228 D3/D4 발1 · 금2). Identical in
-- 307_workspace_team_key_epoch_revoke.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- BYPASSRLS momo_worker holds zero privileges on workspace_provider_link; worker vault writes,
-- reads, revocations, and restore reconciliations drop via `SET LOCAL ROLE momo_workspace_key_worker`
-- (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, INHERIT FALSE, SET TRUE) inside a tenant transaction under
-- FORCE RLS.
-- momo_workspace_key_worker holds table-level SELECT/INSERT and narrow revoke-only column-level
-- UPDATE (enabled, revision, updated_by, updated_at, revoked_by, revoked_at) on
-- workspace_provider_link (zero table-level UPDATE/DELETE, zero sealed_envelope UPDATE), plus
-- narrow column-level SELECT on workspace_membership/member, column-level INSERT and SELECT(id) on
-- audit_log, and SELECT on model_pricing (all under FORCE RLS).
-- momo_app holds column-level SELECT on non-secret metadata and column-level UPDATE on mutable
-- non-secret PATCH columns under FORCE RLS (zero sealed_envelope privilege, zero revoked_by/revoked_at
-- UPDATE, zero INSERT/DELETE).
-- All other runtime roles and PUBLIC hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  t text;
  rel regclass;
  sel_cols text;
  app_upd_cols text;
  worker_upd_cols text;
  allowed text[];
BEGIN
  rel := to_regclass('public.workspace_provider_link');
  IF rel IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must exist when workspace_provider_link exists';
  END IF;
  IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;

  GRANT USAGE ON SCHEMA public TO momo_workspace_key_worker;
  REVOKE CREATE ON SCHEMA public FROM momo_workspace_key_worker;
  IF has_schema_privilege('momo_workspace_key_worker', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must not hold CREATE on schema public';
  END IF;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      EXECUTE format('REVOKE momo_workspace_key_worker FROM %I', r);
    END IF;
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_workspace_key_worker', r;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    GRANT momo_workspace_key_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
    IF pg_has_role('momo_worker', 'momo_workspace_key_worker', 'USAGE') THEN
      RAISE EXCEPTION 'momo_worker must hold momo_workspace_key_worker with INHERIT FALSE (SET only)';
    END IF;
  END IF;

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO sel_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'id', 'workspace_id', 'slot_kind', 'position', 'provider', 'provider_format',
       'base_url', 'is_direct_url', 'billing_org', 'allowed_models', 'pricing_version',
       'key_source', 'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'envelope_format', 'envelope_body_generation', 'envelope_wrap_generation',
       'envelope_master_key_ref', 'bearer_kind', 'bearer_last4', 'bearer_unsafe',
       'revision', 'idempotency_key', 'created_by', 'updated_by', 'revoked_by',
       'created_at', 'updated_at', 'revoked_at'
     );

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO app_upd_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'position', 'billing_org', 'allowed_models', 'pricing_version',
       'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'revision', 'updated_by', 'updated_at'
     );

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO worker_upd_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'enabled', 'revision', 'updated_by', 'updated_at', 'revoked_by', 'revoked_at'
     );

  REVOKE ALL ON TABLE public.workspace_provider_link FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.workspace_provider_link', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on workspace_provider_link', p;
    END IF;
  END LOOP;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.workspace_provider_link FROM %I', r);
    allowed := CASE
      WHEN r = 'momo_workspace_key_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.workspace_provider_link TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_workspace_key_worker' THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_workspace_key_worker', worker_upd_cols);
    END IF;
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.workspace_provider_link TO momo_app', sel_cols);
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_app', app_upd_cols);
    END IF;

    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.workspace_provider_link', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % table-level % on workspace_provider_link',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;

    IF has_column_privilege(r, rel, 'sealed_envelope', 'SELECT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope SELECT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'INSERT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope INSERT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'UPDATE') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope UPDATE for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'revoked_at', 'UPDATE') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected revoked_at UPDATE for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'revoked_by', 'UPDATE') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected revoked_by UPDATE for % on workspace_provider_link', r;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname NOT IN ('enabled', 'revision', 'updated_by', 'updated_at', 'revoked_by', 'revoked_at')
       AND has_column_privilege('momo_workspace_key_worker', a.attrelid, a.attnum, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must hold UPDATE only on revoke columns of workspace_provider_link';
  END IF;

  REVOKE ALL ON TABLE public.workspace_membership, public.member, public.audit_log, public.model_pricing
    FROM momo_workspace_key_worker;
  GRANT SELECT (workspace_id, member_id, role)
    ON TABLE public.workspace_membership TO momo_workspace_key_worker;
  GRANT SELECT (id, workspace_id, kind, status, deleted_at)
    ON TABLE public.member TO momo_workspace_key_worker;
  GRANT INSERT (
    workspace_id, actor_member_id, subject_member_id, action,
    target_type, target_id, via_token_id, run_id, detail
  ) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT (id) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT ON TABLE public.model_pricing TO momo_workspace_key_worker;

  FOREACH t IN ARRAY ARRAY['workspace_membership', 'member', 'audit_log', 'model_pricing'] LOOP
    FOREACH p IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('momo_workspace_key_worker', 'public.' || t, p) THEN
        RAISE EXCEPTION 'momo_workspace_key_worker must not hold % on %', p, t;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.audit_log'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> 'id'
       AND has_column_privilege('momo_workspace_key_worker', a.attrelid, a.attnum, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must hold SELECT only on audit_log(id)';
  END IF;
END $$;
-- END workspace-provider-link-lockdown
