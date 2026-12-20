-- 불명 시도 ②: 응답을 잃은 진행 중 예약을 원래 달의 불명 예약으로 한 번만 옮기는 장부 함수와 역할 잠금 (#7119)
-- =============================================================================
-- server/Migrations/*_model_key_ledger_unknown.sql — #7119 (ADR-0147 증보 2026-12-02 D2 2 · 4 · 6
-- 「로18 · 24시간 직전·직후」, ADR-0228 D3 「응답 뒤」)
--
-- 보낸 뒤 처리 여부나 사용액을 모르게 된 시도의 최대 예약액을, 그 시도가 예약한 기간의 잔액 안에서
-- 진행 중 예약(active_reserved)에서 불명 예약(unknown_reserved)으로 옮겨요. 시간이 지나도, 달이
-- 바뀌어도 금액은 원래 기간에 묶인 채 남고, 새 기간의 잔액에서는 빼지 않아요.
--
-- 불변식:
--   * 공간·작업·시도가 모두 맞아야 해요: app.workspace_id = p_workspace_id(아니면 42501), 작업이 그
--     공간 것, 시도가 그 공간·그 작업 것. 소유자가 NOBYPASSRLS라 FORCE RLS가 함수 안에서도 막아요.
--   * 잠금 순서는 예약·정산과 같아요(키 참조 advisory → 기간 잔액 FOR UPDATE → 시도 FOR UPDATE).
--     같은 시도를 동시에 두 번 불러도 옮기는 것은 한 번이고, 둘째는 'already_unknown'이에요.
--   * 'reserved'이고 금액을 예약한(priced) 시도만 옮겨요. 정산·해제된 시도와 단가 없는 시도는
--     아무것도 바꾸지 않고 거절해요(55000).
--   * 불명이 된 시도는 이 migration의 트리거가 다른 상태로 바꾸지 못하게 막아요. 그래서 기존 정산·
--     해제 함수가 불명 금액을 진행 중 예약에서 잘못 빼거나 풀지 못해요(확인 뒤 닫는 길은 별도 결정).
--   * EXECUTE는 momo_key_ledger_worker에만 있어요(model-key-ledger-unknown-lockdown 블록).
--   * 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개. schema_v0.sql과 기존 migration은 고치지 않아요.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.model_key_ledger_mark_unknown(
  p_workspace_id uuid,
  p_run_id uuid,
  p_attempt_id uuid
)
RETURNS TABLE (
  outcome text,
  attempt_id uuid,
  period_start timestamptz,
  period_end timestamptz,
  confirmed_spent_micro_usd bigint,
  active_reserved_micro_usd bigint,
  unknown_reserved_micro_usd bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_now timestamptz := pg_catalog.now();
  v_attempt RECORD;
  v_confirmed bigint;
  v_active_reserved bigint;
  v_unknown_reserved bigint;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL OR p_attempt_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: run_id and attempt_id are required'
      USING ERRCODE = '22004';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id, a.key_ref_id, a.period_start
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: attempt not found for workspace and run'
      USING ERRCODE = '23503';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ref:' || v_ws::text || ':' || v_attempt.key_ref_id::text, 0)
  );

  SELECT b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
    INTO v_confirmed, v_active_reserved, v_unknown_reserved
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = v_attempt.key_ref_id
     AND b.period_start = v_attempt.period_start
   FOR UPDATE;

  SELECT a.*
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id
   FOR UPDATE;

  IF v_attempt.status = 'unknown' THEN
    RETURN QUERY SELECT
      'already_unknown'::text, v_attempt.id, v_attempt.period_start, v_attempt.period_end,
      v_confirmed, v_active_reserved, v_unknown_reserved;
    RETURN;
  END IF;
  IF v_attempt.status <> 'reserved' THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: cannot mark a % attempt unknown', v_attempt.status
      USING ERRCODE = '55000';
  END IF;
  IF v_attempt.cost_state <> 'priced' THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: only a priced reservation can be bound as unknown'
      USING ERRCODE = '55000';
  END IF;

  -- 시도가 예약한 기간(v_attempt.period_start)의 잔액 안에서만 옮겨요. now()의 기간이 아니에요.
  UPDATE public.model_key_period_balance b
     SET active_reserved_micro_usd = b.active_reserved_micro_usd - v_attempt.max_reserved_micro_usd,
         unknown_reserved_micro_usd = b.unknown_reserved_micro_usd + v_attempt.max_reserved_micro_usd,
         updated_at = v_now
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = v_attempt.key_ref_id
     AND b.period_start = v_attempt.period_start
  RETURNING b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
       INTO v_confirmed, v_active_reserved, v_unknown_reserved;

  UPDATE public.model_key_attempt a
     SET status = 'unknown',
         updated_at = v_now
   WHERE a.id = v_attempt.id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  RETURN QUERY SELECT
    'marked_unknown'::text, v_attempt.id, v_attempt.period_start, v_attempt.period_end,
    v_confirmed, v_active_reserved, v_unknown_reserved;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid) IS
  '#7119 ADR-0147 증보 D2 4 · 6(로18 ②): 응답을 잃은 진행 중 예약 한 건을 원래 기간의 불명 예약으로 한 번만 옮겨요. 공간·작업·시도 일치 필수. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid) OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid) FROM PUBLIC;

-- 불명 시도는 확인 전까지 다른 상태로 바뀌지 않아요(D2 6 — 시간 경과나 기존 정산·해제로 풀지 않음).
CREATE OR REPLACE FUNCTION public.model_key_attempt_unknown_hold()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.status = 'unknown' AND NEW.status IS DISTINCT FROM 'unknown' THEN
    RAISE EXCEPTION 'model_key_attempt unknown reservation stays bound until verified (#7119)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_attempt_unknown_hold_trg ON public.model_key_attempt;
CREATE TRIGGER model_key_attempt_unknown_hold_trg
  BEFORE UPDATE OF status ON public.model_key_attempt
  FOR EACH ROW EXECUTE FUNCTION public.model_key_attempt_unknown_hold();

-- BEGIN model-key-ledger-unknown-lockdown (#7119; ADR-0147 증보 2026-12-02 D2 4 · 6 로18 ②).
-- Identical in the model_key_ledger_unknown migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The worker moves one in-flight reservation into the
-- unknown balance only through public.model_key_ledger_mark_unknown(uuid, uuid, uuid): SECURITY
-- DEFINER, search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role
-- momo_key_ledger_definer, and executable only by momo_key_ledger_worker (momo_worker reaches it
-- through SET LOCAL ROLE only). PUBLIC and every other runtime role hold no EXECUTE. The worker's
-- zero table privileges on the ledger tables stay with model-key-ledger-lockdown. Idempotent and
-- order-proof: a pass before the function or roles exist finishes what it can.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_mark_unknown(uuid, uuid, uuid)';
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
-- END model-key-ledger-unknown-lockdown
