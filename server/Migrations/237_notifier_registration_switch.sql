-- 알림 워커의 「깨웠는데 안 가져감」 판정이 공간의 개인 연결 등록 허용 값 하나만 읽는 정의자 함수와 역할 잠금 (#7144)
-- =============================================================================
-- server/Migrations/*_notifier_registration_switch.sql — #7144 (ADR-0200 증보 3 E7 증보 ·
-- ADR-0162 증보 13)
--
-- 등록 허용(member_personal_hosted_connections)을 끈 공간의 개인 연결 일감은 받는 쪽(claim)에서
-- 기다린다. 알림 워커(momo_notifier, BYPASSRLS)의 판정도 같은 멈춤을 알아야 하지만, 그 역할은
-- workspace.settings를 읽지 못한다. 이 migration은 표 · 열 권한을 주지 않고, 한 공간의 허용 값
-- 하나만 돌려주는 정의자 함수를 더한다.
--
-- 불변식:
--   * 함수는 SECURITY DEFINER · STABLE · search_path = pg_catalog, pg_temp(고정)이고 boolean 하나만
--     돌려준다(JSON true일 때만 참 — momo_settings::member_personal_hosted_connections_enabled와 같은 읽기).
--   * 소유자 momo_registration_switch_definer는 NOLOGIN NOSUPERUSER NOBYPASSRLS이고 workspace의
--     (id, settings) 열 SELECT만 가진다. ws_isolation RLS를 그대로 타므로 부르는 거래의
--     app.workspace_id 공간 행만 보이고, 다른 공간 id는 NULL(= 판정에서는 멈춤)이다.
--   * EXECUTE는 momo_notifier에만 있다. PUBLIC과 다른 실행 역할은 0이고, 어느 실행 역할도 소유자의
--     멤버가 아니다(registration-switch-definer-lockdown 블록이 강제한다).
--   * 이미 같은 이름의 함수가 있으면 채택하지 않고 멈춘다(정확한 생성). 본문을 바꿀 때는 다음 migration에서 바꾼다.
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 새 표 · 새 BYPASSRLS 역할 0개.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_registration_switch_definer') THEN
    CREATE ROLE momo_registration_switch_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_registration_switch_definer
    NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

GRANT USAGE ON SCHEMA public TO momo_registration_switch_definer;
REVOKE ALL ON TABLE public.workspace FROM momo_registration_switch_definer;
GRANT SELECT (id, settings) ON public.workspace TO momo_registration_switch_definer;

CREATE FUNCTION public.notifier_personal_registration_on(p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ws.settings -> 'member_personal_hosted_connections' = 'true'::jsonb
    FROM public.workspace ws
   WHERE ws.id = p_workspace_id
$$;

COMMENT ON FUNCTION public.notifier_personal_registration_on(uuid) IS
  '#7144 ADR-0200 증보 3 E7 증보: 알림 워커의 판정이 한 공간의 개인 연결 등록 허용 값(JSON true만 참) 하나만 읽는 정의자 함수. 호출 거래의 app.workspace_id 공간만 보이고 그 밖은 NULL. EXECUTE는 momo_notifier에만.';

REVOKE ALL ON FUNCTION public.notifier_personal_registration_on(uuid) FROM PUBLIC;

-- 함수 소유자 변경은 새 소유자의 스키마 CREATE 권한을 요구한다. 바로 회수한다(212와 같은 절차).
GRANT CREATE ON SCHEMA public TO momo_registration_switch_definer;
ALTER FUNCTION public.notifier_personal_registration_on(uuid) OWNER TO momo_registration_switch_definer;
REVOKE CREATE ON SCHEMA public FROM momo_registration_switch_definer;

-- BEGIN registration-switch-definer-lockdown (#7144; ADR-0200 증보 3 E7 증보 · ADR-0162 증보 13).
-- Identical in the notifier_registration_switch migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The woken verdict (momo_notifier, BYPASSRLS) reads a
-- workspace's member registration switch only through public.notifier_personal_registration_on(uuid):
-- one boolean, SECURITY DEFINER with search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS
-- role momo_registration_switch_definer, whose only reach is SELECT (id, settings) on workspace under
-- ws_isolation. momo_notifier alone holds EXECUTE; PUBLIC and every other runtime role hold none, and
-- none is a member of the owner. Idempotent and order-proof: a pass before the function or the roles
-- exist finishes what it can.
DO $$
DECLARE
  r text;
  d constant text := 'momo_registration_switch_definer';
  f constant text := 'public.notifier_personal_registration_on(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
     WHERE p.oid = to_regprocedure(f) AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
       AND o.rolname = d AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER (search_path pg_catalog, pg_temp) owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role %', f, d;
  END IF;
  IF has_table_privilege(d, 'public.workspace', 'SELECT')
     OR NOT has_column_privilege(d, 'public.workspace', 'settings', 'SELECT') THEN
    RAISE EXCEPTION '% must read workspace (id, settings) by column, never the table', d;
  END IF;
  REVOKE ALL ON FUNCTION public.notifier_personal_registration_on(uuid) FROM PUBLIC;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_notifier' THEN
      GRANT EXECUTE ON FUNCTION public.notifier_personal_registration_on(uuid) TO momo_notifier;
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_notifier') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
    IF pg_has_role(r, d, 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of %', r, d;
    END IF;
  END LOOP;
END $$;
-- END registration-switch-definer-lockdown
