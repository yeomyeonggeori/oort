-- 미리보기·전송 직전 예산 합계 읽기 함수와 역할 잠금 (#7790)
-- =============================================================================
-- server/Migrations/302_model_key_ledger_budget_totals.sql — #7790 (ADR-0147 증보 D2 · ADR-0228 D3 로5)
--
-- 워커가 장부 표(model_key_period_balance · model_key_attempt)의 직접 SELECT 권한 없이
-- model_key_ledger_reserve와 똑같은 기준으로 공간의 열린 기간 합계와 같은 작업(run_id)의
-- 누적 확정·진행 예약·불명 예약 합계를 읽기 전용으로 조회해요.
--
-- 불변식:
--   * app.workspace_id = p_workspace_id(아니면 42501), p_run_id가 그 공간의 agent_run이어야 해요(23503).
--   * 쓰기·예약·잠금 0건(STABLE read-only). 미리보기 전후 model_key_attempt 건수 변화 0.
--   * 소유자는 NOLOGIN NOSUPERUSER NOBYPASSRLS 역할 momo_key_ledger_definer, search_path 고정.
--   * EXECUTE는 momo_key_ledger_worker에만 있어요(model-key-ledger-budget-totals-lockdown 블록).
--   * 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개. schema_v0.sql과 기존 migration은 고치지 않아요.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.model_key_ledger_budget_totals(
  p_workspace_id uuid,
  p_run_id uuid
)
RETURNS TABLE (
  ws_confirmed_spent_micro_usd bigint,
  ws_active_reserved_micro_usd bigint,
  ws_unknown_reserved_micro_usd bigint,
  task_confirmed_spent_micro_usd bigint,
  task_active_reserved_micro_usd bigint,
  task_unknown_reserved_micro_usd bigint,
  server_now timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_now timestamptz := pg_catalog.now();
  v_ws_confirmed bigint := 0;
  v_ws_active bigint := 0;
  v_ws_unknown bigint := 0;
  v_task_confirmed bigint := 0;
  v_task_active bigint := 0;
  v_task_unknown bigint := 0;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_budget_totals: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_budget_totals: run_id is required'
      USING ERRCODE = '22004';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_budget_totals: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  -- model_key_ledger_reserve(243_model_key_ledger_followup.sql:509-516)와 동일한 공간 열린 기간 합계
  SELECT COALESCE(SUM(b.confirmed_spent_micro_usd), 0)::bigint,
         COALESCE(SUM(b.active_reserved_micro_usd), 0)::bigint,
         COALESCE(SUM(b.unknown_reserved_micro_usd), 0)::bigint
    INTO v_ws_confirmed, v_ws_active, v_ws_unknown
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.period_start <= v_now
     AND v_now < b.period_end;

  -- model_key_ledger_reserve(243_model_key_ledger_followup.sql:543-548)와 동일한 작업 누적 합계
  SELECT COALESCE(SUM(a.actual_cost_micro_usd) FILTER (WHERE a.status = 'settled'), 0)::bigint,
         COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'reserved'), 0)::bigint,
         COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'unknown'), 0)::bigint
    INTO v_task_confirmed, v_task_active, v_task_unknown
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  RETURN QUERY SELECT
    v_ws_confirmed,
    v_ws_active,
    v_ws_unknown,
    v_task_confirmed,
    v_task_active,
    v_task_unknown,
    v_now;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_budget_totals(uuid, uuid) IS
  '#7790 ADR-0147 증보 D2 · ADR-0228 D3(로5): 워커가 표 직접 권한 없이 공간의 열린 기간 잔액 합계와 같은 작업(run_id)의 누적 확정·예약·불명 합계를 읽기 전용으로 조회해요. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_budget_totals(uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_budget_totals(uuid, uuid) FROM PUBLIC;

-- BEGIN model-key-ledger-budget-totals-lockdown (#7790; ADR-0147 증보 D2 · ADR-0228 D3 로5).
-- Identical in the model_key_ledger_budget_totals migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql. Read-only workspace period and per-run task
-- budget total reads stay restricted to momo_key_ledger_worker (via SET LOCAL ROLE from
-- momo_worker). Owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer; PUBLIC and all
-- other runtime roles hold zero EXECUTE. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_budget_totals(uuid, uuid)';
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.oid = to_regprocedure(f)
       AND pr.prosecdef
       AND pr.proconfig IS NOT NULL
       AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
       AND o.rolname = 'momo_key_ledger_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_key_ledger_worker' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
  END LOOP;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
      RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END model-key-ledger-budget-totals-lockdown
