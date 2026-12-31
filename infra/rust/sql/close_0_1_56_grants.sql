-- =============================================================================
-- close_0_1_56_grants.sql — 0.1.56이 만든 표와 함수의 권한을 다시 닫는다(docs/RELEASING.md 1.5절)
--
-- 언제 돌리나
--   migration 351~357이 만든 표를 모르는 앞 판(0.1.55와 그 앞)의 역할 파일이 그 위에서 돈 뒤에. 역할 파일은 있는 표 전부에
--   권한을 준 다음 아는 표만 좁힌다. 배포할 때마다 도니까, 앞 판을 다시 배포했으면 이것도 다시 돌린다.
--   0.1.56부터의 역할 파일은 같은 블록으로 스스로 닫는다. 그 판에서는 돌릴 일이 없다.
--
-- 어떻게 돌리나
--   슈퍼유저 접속으로. 앞 판의 나무에는 이 파일이 없으니 0.1.56의 태그에서 꺼낸다:
--     psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f infra/rust/sql/close_0_1_56_grants.sql
--   블록마다 역할의 권한을 스스로 맞춰 본다. 하나라도 다르면 오류로 멈추고 아무것도 바꾸지 않는다. 여러 번 돌려도 같다.
--   0.1.54나 그 앞으로 돌렸으면 close_member_block_grants.sql도 돌린다.
--
-- 표식 사이는 두 역할 파일의 블록과 글자까지 같다. 블록을 고치는 칸은 여기도 함께 고친다(momo-db의 member_block_pg가 견준다).
-- =============================================================================
BEGIN;
-- BEGIN project-news-lockdown (#8080, ADR-0236). Only the app reads and appends card references.
DO $$
DECLARE
  r text;
  p text;
BEGIN
  IF to_regclass('public.project_news') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.project_news FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.project_news FROM %I', r);
    IF r = 'momo_app' THEN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r AND (rolbypassrls OR rolsuper)) THEN
        RAISE EXCEPTION 'project_news requires a tenant-bound application role';
      END IF;
      GRANT SELECT, INSERT ON TABLE public.project_news TO momo_app;
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.project_news', p)
         IS DISTINCT FROM (r = 'momo_app' AND p IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'unexpected project_news privilege for role % (%): check grants', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END project-news-lockdown

-- BEGIN dedicated-cometto-lockdown (#8097 · ADR-0249 D1). After every blanket grant.
DO $$
DECLARE
  d constant text := 'momo_cometto_definer';
  w constant text := 'momo_cometto_worker';
  reg constant text := 'momo_cometto_private.register(uuid,uuid,uuid,bytea,bigint,text,text,text,text,text,text)';
  op constant text := 'momo_cometto_private.operation()';
  judge constant text := 'momo_cometto_private.lock_role(uuid,uuid,bigint)';
  functions constant text[] := ARRAY[reg, op, judge, 'momo_cometto_private.registration_only()',
    'momo_cometto_private.exclude_default()', 'momo_cometto_private.keep_identity()', 'momo_cometto_private.no_external()'];
  tables constant text[] := ARRAY['public.dedicated_cometto','public.cometto_operation'];
  editable constant text[] := ARRAY['role_key','introduction','background_color','role_version','retired_at'];
  roles text[];
  r text;
  t text;
  f text;
  p text;
  col text;
  allowed boolean;
  support record;
BEGIN
  IF to_regclass(tables[1]) IS NULL AND to_regclass(tables[2]) IS NULL THEN
    RETURN; -- pre-migrate bootstrap
  END IF;
  IF (SELECT nspowner FROM pg_namespace WHERE nspname = 'momo_cometto_private')
      IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
    RAISE EXCEPTION 'unexpected cometto schema owner';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN (w,d)
        AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) <> 2 THEN
    RAISE EXCEPTION 'unsafe cometto roles';
  END IF;
  IF to_regrole('momo_worker') IS NOT NULL THEN
    GRANT momo_cometto_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members m
      WHERE (m.roleid IN (d::regrole,w::regrole) OR m.member IN (d::regrole,w::regrole))
        AND NOT (m.roleid = w::regrole AND m.member = coalesce(to_regrole('momo_worker')::oid,0)
                 AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option))
     OR (to_regrole('momo_worker') IS NOT NULL AND
         (NOT pg_has_role('momo_worker', w, 'SET') OR pg_has_role('momo_worker', w, 'USAGE'))) THEN
    RAISE EXCEPTION 'unexpected cometto membership';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE NOT rolsuper AND rolname NOT IN (w,d,'momo_worker')
               AND (pg_has_role(oid,w,'MEMBER') OR pg_has_role(oid,d,'MEMBER'))) THEN
    RAISE EXCEPTION 'unexpected indirect cometto membership';
  END IF;

  SELECT array_agg(rolname::text) INTO roles FROM pg_roles
    WHERE starts_with(rolname,'momo_') OR rolname = 'mem_definer';
  REVOKE ALL ON SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM PUBLIC;
  FOREACH r IN ARRAY roles LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA momo_cometto_private FROM %I', r);
    EXECUTE format('REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM %I', r);
    IF r <> d THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM %I', r);
    END IF;
  END LOOP;
  GRANT USAGE ON SCHEMA public, momo_cometto_private TO momo_cometto_definer, momo_cometto_worker;
  GRANT SELECT (singleton, enabled, operation_version), UPDATE (operation_version)
    ON public.cometto_operation TO momo_cometto_definer;
  GRANT SELECT (workspace_id, member_id, role_version, registered_by_member_id, request_id, content_hash, retired_at),
        INSERT (workspace_id, member_id, role_key, introduction, background_color, registered_by_member_id, request_id, content_hash),
        UPDATE (role_version) ON public.dedicated_cometto TO momo_cometto_definer;
  GRANT EXECUTE ON FUNCTION momo_cometto_private.operation(), momo_cometto_private.lock_role(uuid,uuid,bigint)
    TO momo_cometto_worker;
  IF to_regrole('momo_app') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA momo_cometto_private TO momo_app;
    GRANT SELECT, INSERT, UPDATE (role_key, introduction, background_color, role_version, retired_at)
      ON public.dedicated_cometto TO momo_app;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s, %s TO momo_app', op, reg);
  END IF;

  -- Registration and the existing invoker triggers need only these columns. The
  -- member insert fires member_handle_alias_release even when no alias matches.
  FOR support IN SELECT * FROM (VALUES
    ('workspace', 'id,settings,deleted_at', NULL, 'settings'),
    ('member', 'workspace_id,id,kind,status,deleted_at,handle,display_name', 'workspace_id,id,kind,status,display_name,handle', NULL),
    ('member_handle_alias', 'workspace_id,alias_norm,member_id', NULL, NULL),
    ('workspace_membership', 'workspace_id,member_id,role', 'workspace_id,member_id,role', NULL),
    ('agent', 'workspace_id,member_id,classification,classification_status',
      'workspace_id,member_id,model,base_url,model_source,classification,classification_status,classification_source,registered_by_member_id,classified_at', NULL),
    ('agent_profile', NULL, 'workspace_id,agent_member_id,instructions,updated_by', NULL),
    ('team_agent_lifecycle', NULL, 'workspace_id,agent_member_id,state,updated_by', NULL)
  ) AS required(rel, reads, writes, edits) LOOP
    t := 'public.' || support.rel;
    EXECUTE format('REVOKE ALL ON TABLE %s FROM momo_cometto_definer', t);
    IF support.rel = 'member_handle_alias' THEN
      GRANT DELETE ON public.member_handle_alias TO momo_cometto_definer;
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
      col := CASE p WHEN 'SELECT' THEN support.reads WHEN 'INSERT' THEN support.writes ELSE support.edits END;
      IF col IS NOT NULL THEN
        EXECUTE format('GRANT %s (%s) ON %s TO momo_cometto_definer',p,col,t);
      END IF;
      IF has_table_privilege(d,t,p) OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(d,t,a.attnum,p) IS DISTINCT FROM coalesce(a.attname = ANY(string_to_array(col,',')),false)
      ) THEN
        RAISE EXCEPTION 'cometto registration privilege drift: % %', t,p;
      END IF;
    END LOOP;
    IF has_table_privilege(d,t,'DELETE') IS DISTINCT FROM (support.rel = 'member_handle_alias')
       OR has_table_privilege(d,t,'TRIGGER,TRUNCATE,MAINTAIN') OR has_any_column_privilege(d,t,'REFERENCES') THEN
      RAISE EXCEPTION 'unexpected cometto registration privilege on %',t;
    END IF;
  END LOOP;

  -- Verify effective rights including inheritance and column-only grants, after all regrants.
  roles := array_append(roles,'public');
  FOREACH t IN ARRAY tables LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = t::regclass)
       IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
      RAISE EXCEPTION 'unexpected owner on %', t;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
        allowed := r = 'momo_app' AND t = tables[1] AND p IN ('SELECT','INSERT');
        IF has_table_privilege(r,t,p) IS DISTINCT FROM allowed THEN
          RAISE EXCEPTION 'cometto table privilege drift: % % %', r,t,p;
        END IF;
        CONTINUE WHEN p NOT IN ('SELECT','INSERT','UPDATE','REFERENCES');
        FOR col IN SELECT attname FROM pg_attribute WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped LOOP
          allowed := CASE
            WHEN r = 'momo_app' AND t = tables[1] THEN p IN ('SELECT','INSERT') OR (p = 'UPDATE' AND col = ANY(editable))
            WHEN r = d AND t = tables[2] THEN p = 'SELECT' OR (p = 'UPDATE' AND col = 'operation_version')
            WHEN r = d AND p = 'SELECT' THEN col IN ('workspace_id','member_id','role_version','registered_by_member_id','request_id','content_hash','retired_at')
            WHEN r = d AND p = 'INSERT' THEN col IN ('workspace_id','member_id','role_key','introduction','background_color','registered_by_member_id','request_id','content_hash')
            ELSE r = d AND p = 'UPDATE' AND col = 'role_version' END;
          IF has_column_privilege(r,t,col,p) IS DISTINCT FROM allowed THEN
            RAISE EXCEPTION 'cometto column privilege drift: % %.% %', r,t,col,p;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  FOREACH r IN ARRAY roles LOOP
    IF has_schema_privilege(r, 'momo_cometto_private', 'USAGE') IS DISTINCT FROM (r IN (d,w,'momo_app'))
       OR has_schema_privilege(r, 'momo_cometto_private', 'CREATE') THEN
      RAISE EXCEPTION 'cometto schema privilege drift: %', r;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY functions LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE oid = f::regprocedure AND proowner = d::regrole
        AND prosecdef = (proname <> 'registration_only') AND proconfig[1] = 'search_path=pg_catalog, pg_temp') THEN
      RAISE EXCEPTION 'unsafe cometto function %', f;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      allowed := r = d OR (r = 'momo_app' AND f IN (reg,op)) OR (r = w AND f IN (op,judge));
      IF has_function_privilege(r,f,'EXECUTE') IS DISTINCT FROM allowed THEN
        RAISE EXCEPTION 'cometto execute drift: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END dedicated-cometto-lockdown

-- BEGIN agent-memory-eligibility-lockdown (#8120, ADR-0196 MG4 · #8097).
DO $$
DECLARE
  f text;
  r text;
BEGIN
  FOREACH f IN ARRAY ARRAY['agent_memory_default_available(uuid)', 'agent_memory_is_dedicated(uuid,uuid)'] LOOP
    CONTINUE WHEN to_regprocedure('public.' || f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname,'momo_') OR rolname='mem_definer' LOOP
      CONTINUE WHEN r = 'momo_cometto_definer' AND f = 'agent_memory_is_dedicated(uuid,uuid)';
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      IF r IN ('momo_app','mem_definer') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO %I', f, r);
      END IF;
      IF has_function_privilege(r,'public.' || f,'EXECUTE') IS DISTINCT FROM (r IN ('momo_app','mem_definer')) THEN
        RAISE EXCEPTION 'unexpected memory eligibility function privilege: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-memory-eligibility-lockdown

-- BEGIN ai-consent-lockdown (#8177, ADR-0251 3절). 역할을 다시 만들어도 본인과 판정 함수만 읽어요.
DO $$
DECLARE
  boot text := 'public.ai_consent_start(boolean)';
  phase text := 'public.ai_consent_phase(uuid)';
  judge text := 'public.ai_consent_allows(uuid,uuid,text,integer)';
  tally text := 'public.ai_consent_answered(uuid,text[],integer[])';
  origins text := 'momo_vault_private.ai_consent_origins()';
  active_person text := 'public.ai_consent_active()';
  f text;
  r text;
  may boolean;
BEGIN
  IF to_regclass('public.ai_consent') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM PUBLIC;
  REVOKE ALL ON TABLE public.ai_consent_installation FROM momo_consent_definer;
  GRANT SELECT, UPDATE (started_at) ON public.ai_consent_installation TO momo_consent_definer;
  REVOKE ALL ON FUNCTION public.ai_consent_active() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.ai_consent_active() TO momo_consent_definer;
  REVOKE ALL ON FUNCTION momo_vault_private.ai_consent_origins() FROM PUBLIC;
  FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally] LOOP
    IF NOT EXISTS (SELECT FROM pg_proc p JOIN pg_roles o ON p.proowner = o.oid
                    WHERE p.oid = to_regprocedure(f) AND p.prosecdef AND o.rolname = 'momo_consent_definer'
                      AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)) THEN
      RAISE EXCEPTION '% 함수의 주인과 권한을 확인해 주세요', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
  REVOKE ALL ON TABLE public.ai_consent FROM momo_consent_definer;
  GRANT SELECT (workspace_id, member_id, recipient_key, allowed, notice_version)
    ON public.ai_consent TO momo_consent_definer;
  FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
    CONTINUE WHEN r = 'momo_consent_definer';
    IF pg_has_role(r, 'momo_consent_definer', 'MEMBER') THEN
      RAISE EXCEPTION '% 역할은 판정 함수의 주인이 될 수 없어요', r;
    END IF;
    -- 표 권한을 모두 거두면 그 표의 열 권한도 함께 거둬요.
    EXECUTE format('REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM %I', r);
    IF has_any_column_privilege(r, 'public.ai_consent_installation', 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_table_privilege(r, 'public.ai_consent_installation', 'DELETE, TRUNCATE, TRIGGER') THEN
      RAISE EXCEPTION '% 역할은 설치 시각 표를 직접 쓸 수 없어요', r;
    END IF;
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE (allowed, notice_version, locale, surface, decided_at)
        ON public.ai_consent TO momo_app;
    END IF;
    IF has_table_privilege(r, 'public.ai_consent', 'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(r, 'public.ai_consent', 'REFERENCES')
       OR has_column_privilege(r, 'public.ai_consent', 'member_id', 'UPDATE')
       OR has_any_column_privilege(r, 'public.ai_consent', 'SELECT, INSERT, UPDATE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION '% 역할의 허락 표 권한을 확인해 주세요', r;
    END IF;
    FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally, origins, active_person] LOOP
      CONTINUE WHEN f = origins AND r = 'momo_vault_ref_definer';
      may := r = 'momo_app' OR (f = active_person AND r = 'momo_vault_ref_definer')
          OR (f IN (judge, phase) AND r IN ('momo_worker', 'momo_helper_read', 'mem_definer'));
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION '% 역할의 % 실행 권한을 확인해 주세요', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END ai-consent-lockdown

-- BEGIN project-pane-lockdown (#8091, ADR-0250 D10). Only the API may use these tables.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['pane_stop', 'project_group', 'project_group_entry', 'project_pane'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_cometto_worker', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END project-pane-lockdown
COMMIT;
