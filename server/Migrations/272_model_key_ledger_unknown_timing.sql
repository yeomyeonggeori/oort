-- 불명 시도 ③ 앞: 불명 시각(unknown_marked_at)·요청자(requester_member_id) 칸과 워커용 불명 상태 조회·요청자 범위 묶기 함수 및 역할 잠금 (#7701)
-- =============================================================================
-- server/Migrations/272_model_key_ledger_unknown_timing.sql — #7701 앞 절반
-- (ADR-0147 증보 2026-12-02 D2 4 · 6 「로18 · 15분과 불명 4건」, ADR-0228 D3)
--
-- 워커가 응답을 잃은 시도를 불명(unknown)으로 묶을 때 변조 불가 시각(unknown_marked_at)과
-- 요청자(requester_member_id)를 함께 기록하고, 워커가 표 직접 권한 없이
-- (workspace, key_ref_id, requester_member_id)별 미결 불명 건수와 마지막 불명 시각을
-- 읽어 15분 쉼(899초 막힘 · 900초 열림)을 판정할 수 있게 해요.
--
-- 불변식:
--   * 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개. schema_v0.sql과 기존 migration은 고치지 않아요.
--   * model_key_attempt는 기존 ENABLE/FORCE ROW LEVEL SECURITY + ws_isolation을 그대로 유지해요.
--   * unknown_marked_at은 reserved → unknown 전이 때 한 번만 기록되고 이후 변경 불가예요
--     (재호출·재조회·close_unknown 뒤에도 보존돼 15분 쉼이 늘어나거나 사라지지 않아요).
--   * 단가 없는 시도(unknown_unpriced)는 55000으로 거절되어 불명 건수·시각에 들어가지 않아요.
--   * 두 정의자 함수의 소유자는 NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer이고,
--     EXECUTE는 momo_key_ledger_worker에만 있어요(model-key-ledger-unknown-timing-lockdown).
-- =============================================================================

ALTER TABLE public.model_key_attempt
  ADD COLUMN IF NOT EXISTS unknown_marked_at timestamptz;

ALTER TABLE public.model_key_attempt
  ADD COLUMN IF NOT EXISTS requester_member_id uuid REFERENCES public.member(id) ON DELETE SET NULL;

UPDATE public.model_key_attempt
   SET unknown_marked_at = updated_at
 WHERE status = 'unknown'
   AND unknown_marked_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.model_key_attempt'::regclass
       AND conname = 'model_key_attempt_unknown_marked_ck'
  ) THEN
    ALTER TABLE public.model_key_attempt
      ADD CONSTRAINT model_key_attempt_unknown_marked_ck
      CHECK (
        (status <> 'unknown' OR unknown_marked_at IS NOT NULL)
        AND (unknown_marked_at IS NULL OR status IN ('unknown', 'settled', 'released'))
      );
  END IF;
END $$;

COMMENT ON COLUMN public.model_key_attempt.unknown_marked_at IS
  '#7701 ADR-0147 증보 D2 4: 진행 중 예약이 불명(unknown)이 된 시각. 한 번만 기록되며 15분 쉼 기준이에요.';

COMMENT ON COLUMN public.model_key_attempt.requester_member_id IS
  '#7701 ADR-0147 증보 D2 4: 불명 시도의 요청자(member id, 공간 자동 작업은 NULL). 요청자×키별 15분 쉼 범위에 써요.';

CREATE INDEX IF NOT EXISTS model_key_attempt_unknown_scope_idx
  ON public.model_key_attempt (workspace_id, key_ref_id, requester_member_id, unknown_marked_at DESC)
  WHERE unknown_marked_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.model_key_attempt_unknown_hold()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.unknown_marked_at IS DISTINCT FROM OLD.unknown_marked_at
     AND (OLD.unknown_marked_at IS NOT NULL OR OLD.status <> 'reserved' OR NEW.status <> 'unknown') THEN
    RAISE EXCEPTION 'model_key_attempt unknown_marked_at is written once, when a reserved attempt becomes unknown (#7701)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.requester_member_id IS DISTINCT FROM OLD.requester_member_id
     AND NEW.requester_member_id IS NOT NULL
     AND (OLD.requester_member_id IS NOT NULL OR OLD.status <> 'reserved' OR NEW.status <> 'unknown') THEN
    RAISE EXCEPTION 'model_key_attempt requester_member_id is written once, when a reserved attempt becomes unknown (#7701)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.unknown_closed_by IS DISTINCT FROM OLD.unknown_closed_by
     AND (OLD.unknown_closed_by IS NOT NULL OR OLD.status <> 'unknown') THEN
    RAISE EXCEPTION 'model_key_attempt unknown_closed_by is written once, when an unknown attempt is closed (#7252)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'unknown' AND NEW.status IS DISTINCT FROM 'unknown' AND NEW.unknown_closed_by IS NULL THEN
    RAISE EXCEPTION 'model_key_attempt unknown reservation stays bound until verified (#7119)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_attempt_unknown_hold_trg ON public.model_key_attempt;
CREATE TRIGGER model_key_attempt_unknown_hold_trg
  BEFORE UPDATE OF status, unknown_closed_by, unknown_marked_at, requester_member_id
  ON public.model_key_attempt
  FOR EACH ROW EXECUTE FUNCTION public.model_key_attempt_unknown_hold();

CREATE OR REPLACE FUNCTION public.model_key_ledger_mark_unknown(
  p_workspace_id uuid,
  p_run_id uuid,
  p_attempt_id uuid,
  p_requester_member_id uuid
)
RETURNS TABLE (
  outcome text,
  attempt_id uuid,
  period_start timestamptz,
  period_end timestamptz,
  confirmed_spent_micro_usd bigint,
  active_reserved_micro_usd bigint,
  unknown_reserved_micro_usd bigint,
  unknown_marked_at timestamptz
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
  IF p_requester_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.id = p_requester_member_id
       AND m.workspace_id = v_ws
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_mark_unknown: requester must be a human member of workspace'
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
      v_confirmed, v_active_reserved, v_unknown_reserved, v_attempt.unknown_marked_at;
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
         unknown_marked_at = v_now,
         requester_member_id = p_requester_member_id,
         updated_at = v_now
   WHERE a.id = v_attempt.id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  RETURN QUERY SELECT
    'marked_unknown'::text, v_attempt.id, v_attempt.period_start, v_attempt.period_end,
    v_confirmed, v_active_reserved, v_unknown_reserved, v_now;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid) IS
  '#7701 ADR-0147 증보 D2 4 · 6(로18 ③ 앞): 응답을 잃은 진행 중 예약을 원래 기간의 불명 예약으로 옮기고 불명 시각·요청자를 한 번만 남겨요. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid) FROM PUBLIC;

-- 기존 3인자 시그니처(#7119)는 4인자 본문에 위임해 unknown_marked_at을 동일하게 남겨요.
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
BEGIN
  RETURN QUERY
  SELECT m.outcome, m.attempt_id, m.period_start, m.period_end,
         m.confirmed_spent_micro_usd, m.active_reserved_micro_usd, m.unknown_reserved_micro_usd
    FROM public.model_key_ledger_mark_unknown(p_workspace_id, p_run_id, p_attempt_id, NULL::uuid) m;
END $$;

ALTER FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.model_key_ledger_unknown_state(
  p_workspace_id uuid,
  p_key_ref_id uuid,
  p_requester_member_id uuid
)
RETURNS TABLE (
  pending_unknown_count integer,
  last_unknown_at timestamptz,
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
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_unknown_state: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_key_ref_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_unknown_state: key_ref_id is required'
      USING ERRCODE = '22004';
  END IF;

  RETURN QUERY
  SELECT
    COALESCE(COUNT(*) FILTER (WHERE a.status = 'unknown'), 0)::integer AS pending_unknown_count,
    MAX(a.unknown_marked_at) AS last_unknown_at,
    pg_catalog.now() AS server_now
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.key_ref_id = p_key_ref_id
     AND a.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
     AND a.unknown_marked_at IS NOT NULL;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_unknown_state(uuid, uuid, uuid) IS
  '#7701 ADR-0147 증보 D2 4 · 5(로18 ③ 앞): 워커가 표 직접 권한 없이 (공간, 키, 요청자)별 미결 불명 건수와 마지막 불명 시각을 읽어요. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_unknown_state(uuid, uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_unknown_state(uuid, uuid, uuid) FROM PUBLIC;

-- BEGIN model-key-ledger-unknown-timing-lockdown (#7701; ADR-0147 증보 D2 4 · 6 로18 ③ 앞).
-- Identical in the model_key_ledger_unknown_timing migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql. Scoped unknown marking (recording immutable
-- unknown_marked_at and requester_member_id) and per-(workspace, key, requester) unknown-state
-- reads stay restricted to momo_key_ledger_worker (via SET LOCAL ROLE from momo_worker).
-- Owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer; PUBLIC and all other
-- runtime roles hold zero EXECUTE. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  f text;
  fns text[] := ARRAY[
    'public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)',
    'public.model_key_ledger_unknown_state(uuid, uuid, uuid)'
  ];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  FOREACH f IN ARRAY fns LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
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
  END LOOP;
END $$;
-- END model-key-ledger-unknown-timing-lockdown
