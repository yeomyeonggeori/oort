-- #6581: 공동 주인 정리를 따로 부를 수 있는 함수로 두고 실행 권한을 잠근다 (ADR-0229 D1-2, ADR-0198 증보 3 D8)
--
-- 210의 「자격을 잃은 co_managing_owner_id 정리」 덩어리는 DO 블록 안에 있어 시험이 따로 부를 수
-- 없었다. 같은 술어를 공간 하나를 받는 함수로 빼고(210은 고치지 않는다), 이 migration이 모든
-- 공간에 한 번 더 돌려 멱등을 확인한다. 술어는 쓰기 시점 트리거(210)와 같다: 같은 공간의
-- 활성 · 비삭제 · 비게스트 · 사람.
CREATE OR REPLACE FUNCTION public.clear_unqualified_co_managing_owners(p_workspace_id uuid)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_cleared bigint := 0;
BEGIN
  IF pg_catalog.current_setting('app.workspace_id', true) IS DISTINCT FROM p_workspace_id::text THEN
    RAISE EXCEPTION
      'clear_unqualified_co_managing_owners requires app.workspace_id = %',
      p_workspace_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.agent a
     SET co_managing_owner_id = NULL
   WHERE a.workspace_id = p_workspace_id
     AND a.co_managing_owner_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.member m
         JOIN public.workspace_membership wm
           ON wm.workspace_id = m.workspace_id
          AND wm.member_id = m.id
        WHERE m.workspace_id = a.workspace_id
          AND m.id = a.co_managing_owner_id
          AND m.kind = 'human'
          AND m.status = 'active'
          AND m.deleted_at IS NULL
          AND wm.role <> 'guest'
     );
  GET DIAGNOSTICS v_cleared = ROW_COUNT;
  RETURN v_cleared;
END $$;

-- BEGIN agent-classification-cleanup-lockdown (#6581; ADR-0229 D1-2).
-- Identical in migration 252, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. PUBLIC and every BYPASSRLS runtime role hold no
-- EXECUTE on public.clear_unqualified_co_managing_owners(uuid); only the RLS-bound momo_app does.
DO $$
DECLARE
  r text;
  f text := 'public.clear_unqualified_co_managing_owners(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-cleanup-lockdown

-- 모든 공간에 한 번 더(멱등).
DO $$
DECLARE
  v_ws_ids uuid[];
  v_ws_id  uuid;
  v_prev_ws text := pg_catalog.current_setting('app.workspace_id', true);
  v_prev_rls text := pg_catalog.current_setting('row_security', true);
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT COALESCE(array_agg(w.id ORDER BY w.created_at ASC, w.id ASC), ARRAY[]::uuid[])
    INTO v_ws_ids
    FROM public.workspace w;
  PERFORM pg_catalog.set_config('row_security', COALESCE(v_prev_rls, 'on'), true);

  FOREACH v_ws_id IN ARRAY v_ws_ids LOOP
    PERFORM pg_catalog.set_config('app.workspace_id', v_ws_id::text, true);
    PERFORM public.clear_unqualified_co_managing_owners(v_ws_id);
  END LOOP;

  PERFORM pg_catalog.set_config('app.workspace_id', COALESCE(v_prev_ws, ''), true);
END $$;
