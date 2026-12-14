-- 키 한도 장부 ① 보안 후속 — 재생 시도 상태 반환 · 정산/해제 상태 가드 · DB 공간/작업 상한 무조건 잠금 · 혼합 예약 사유 통일 · 트리거 대조 축소 · 잠금 블록 CREATE 자가 확인 (#6592)
-- =============================================================================
-- server/Migrations/*_model_key_ledger_followup.sql — #6592 (#6510 보안 검수 후속;
-- ADR-0147 증보 2026-12-02 D1 · D2 · 2026-12-13 · 2026-12-14 D5, ADR-0228 D3)
--
-- 불변식:
--   1. model_key_ledger_reserve는 생성/재생 시도의 status(attempt_status)를 함께 돌려줘요.
--   2. model_key_ledger_reserve는 호출자 상한 인자 유무와 무관하게 고정 순서
--      (공간 → 작업 → 키 참조)로 잠금을 잡고, DB에 저장된 공간 월 상한(팀 키) · 작업 상한을
--      LEAST/COALESCE로 적용해요.
--   3. 혼합 예약(정상 + 불명) 멈춤 사유가 model_key_policy · model_key_ledger와 같은 조건을 써요.
--   4. 워커용 model_key_ledger_settle · model_key_ledger_release는 잔액 갱신 전에
--      status <> 'reserved'를 명시적 55000으로 거절해요(불명 시도는 #7252 close_unknown 전용).
--   5. model_key_limit_guard()의 주인·실제 키 대조는 INSERT 또는 대조 열 변경 시에만 실행해
--      키 삭제 뒤 외래 키 ON DELETE SET NULL(updated_by) 갱신이 막히지 않아요. 기존 UPDATE
--      불변성 검사(workspace_id · key_ref_id · key_scope · owner_member_id)는 그대로예요.
--   6. model-key-ledger-lockdown 블록이 momo_key_ref_definer(및 장부 정의자 · 워커 역할)의
--      public 스키마 CREATE 권한 없음을 스스로 확인하고, momo_key_ledger_definer에
--      workspace(id, model_key_monthly_cap_micro_usd) 열 단위 SELECT만 부여해요.
--   * 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개. schema_v0.sql과 기존 migration은 고치지 않아요.
-- =============================================================================

-- ── 1. DB 저장 공간 월 상한 · 작업 상한 열 (nullable = 없음, 0 = 0원 상한, 최대 1e12) ──
ALTER TABLE public.workspace
  ADD COLUMN IF NOT EXISTS model_key_monthly_cap_micro_usd bigint;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.workspace'::regclass
       AND conname = 'workspace_model_key_monthly_cap_ck'
  ) THEN
    ALTER TABLE public.workspace
      ADD CONSTRAINT workspace_model_key_monthly_cap_ck
      CHECK (model_key_monthly_cap_micro_usd IS NULL
             OR (model_key_monthly_cap_micro_usd >= 0
                 AND model_key_monthly_cap_micro_usd <= 1000000000000));
  END IF;
END $$;

COMMENT ON COLUMN public.workspace.model_key_monthly_cap_micro_usd IS
  '#6592 (ADR-0147 증보 D1 · D2, ADR-0228 D3): 공간 전체 팀 키 월 상한(정수 micro-USD, NULL=없음, 0=0원 상한). model_key_ledger_reserve가 공간 잠금 아래 직접 읽어요.';

ALTER TABLE public.agent_run
  ADD COLUMN IF NOT EXISTS model_key_task_limit_micro_usd bigint;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.agent_run'::regclass
       AND conname = 'agent_run_model_key_task_limit_ck'
  ) THEN
    ALTER TABLE public.agent_run
      ADD CONSTRAINT agent_run_model_key_task_limit_ck
      CHECK (model_key_task_limit_micro_usd IS NULL
             OR (model_key_task_limit_micro_usd >= 0
                 AND model_key_task_limit_micro_usd <= 1000000000000)) NOT VALID;
  END IF;
END $$;

COMMENT ON COLUMN public.agent_run.model_key_task_limit_micro_usd IS
  '#6592 (ADR-0147 증보 D2): 작업(agent_run) 단위 모델 비용 상한(정수 micro-USD, NULL=없음, 0=0원 상한). model_key_ledger_reserve가 작업 잠금 아래 직접 읽어요.';

-- ── 2. 한도 행 트리거: 주인 · 실제 키 대조를 INSERT 또는 대조 열 변경 시로 축소 (#6592 AC5) ──
CREATE OR REPLACE FUNCTION public.model_key_limit_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.key_ref_id IS DISTINCT FROM OLD.key_ref_id
       OR NEW.key_scope IS DISTINCT FROM OLD.key_scope
       OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id THEN
      RAISE EXCEPTION 'model_key_limit identity and scope cannot change (#6510)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.limit_version < OLD.limit_version THEN
      RAISE EXCEPTION 'model_key_limit limit_version must not decrease (#6510)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.period_tz IS DISTINCT FROM OLD.period_tz THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names tz WHERE tz.name = NEW.period_tz) THEN
      RAISE EXCEPTION 'model_key_limit period_tz must be a known IANA time zone (#6510)'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  -- 실제 키·주인 대조는 INSERT 또는 대조 열 변경 시에만 실행해, 키 삭제 뒤 외래 키 동작
  -- (예: updated_by ON DELETE SET NULL)으로 생기는 갱신이 막히지 않아요.
  IF TG_OP = 'INSERT'
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.key_ref_id IS DISTINCT FROM OLD.key_ref_id
     OR NEW.key_scope IS DISTINCT FROM OLD.key_scope
     OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id THEN
    IF NEW.owner_member_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.member m
         WHERE m.id = NEW.owner_member_id
           AND m.workspace_id = NEW.workspace_id
           AND m.kind = 'human'
      ) THEN
        RAISE EXCEPTION 'model_key_limit personal owner must be a human member of the workspace (#6510)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF NEW.key_scope = 'team' THEN
      IF NEW.owner_member_id IS NOT NULL THEN
        RAISE EXCEPTION 'model_key_limit team scope must not carry owner_member_id (#6510)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT public.model_key_team_ref_exists(NEW.key_ref_id, false) THEN
        RAISE EXCEPTION 'model_key_limit team key_ref_id must reference an existing team key (#6510)'
          USING ERRCODE = 'foreign_key_violation';
      END IF;
    ELSIF NEW.key_scope = 'personal' THEN
      IF NEW.owner_member_id IS NULL THEN
        RAISE EXCEPTION 'model_key_limit personal scope requires owner_member_id (#6510)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.personal_provider_link ppl
         WHERE ppl.id = NEW.key_ref_id
           AND ppl.workspace_id = NEW.workspace_id
           AND ppl.owner_member_id = NEW.owner_member_id
      ) THEN
        RAISE EXCEPTION 'model_key_limit personal key_ref_id must reference an existing personal key of that owner in the workspace (#6510)'
          USING ERRCODE = 'foreign_key_violation';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- ── 3. model_key_ledger_reserve 갱신 (#6592 AC1 · AC3 · AC4) ──────────────────
-- 반환 테이블에 attempt_status text 열이 추가되므로 기존 시그니처를 교체해요(인자 목록은 동일).
DROP FUNCTION IF EXISTS public.model_key_ledger_reserve(
  uuid, uuid, integer, integer, text, uuid, text, uuid, text,
  bigint, bigint, bigint, integer, bigint, bigint,
  text, bigint, bigint, bigint, bigint, bigint, bigint
);

CREATE FUNCTION public.model_key_ledger_reserve(
  p_workspace_id uuid,
  p_run_id uuid,
  p_call_seq integer,
  p_attempt_no integer,
  p_idempotency_key text,
  p_key_ref_id uuid,
  p_key_scope text,
  p_key_owner_member_id uuid,
  p_model text,
  p_uncached_input_tokens bigint,
  p_cache_write_tokens bigint,
  p_cache_read_tokens bigint,
  p_max_output_tokens integer,
  p_max_reasoning_tokens bigint,
  p_max_tool_cost_micro_usd bigint,
  p_fallback_period_tz text DEFAULT 'UTC',
  p_task_limit_micro_usd bigint DEFAULT NULL,
  p_task_prior_confirmed_micro_usd bigint DEFAULT 0,
  p_task_prior_reserved_micro_usd bigint DEFAULT 0,
  p_workspace_limit_micro_usd bigint DEFAULT NULL,
  p_workspace_prior_confirmed_micro_usd bigint DEFAULT 0,
  p_workspace_prior_reserved_micro_usd bigint DEFAULT 0
)
RETURNS TABLE (
  outcome text,
  attempt_id uuid,
  cost_state text,
  pricing_version text,
  period_tz text,
  period_start timestamptz,
  period_end timestamptz,
  optional_limit_micro_usd bigint,
  max_reserved_micro_usd bigint,
  confirmed_spent_micro_usd bigint,
  active_reserved_micro_usd bigint,
  unknown_reserved_micro_usd bigint,
  next_candidate_allowed boolean,
  attempt_status text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_now timestamptz := pg_catalog.now();
  v_existing RECORD;
  v_limit_row RECORD;
  v_has_limit_row boolean := false;
  v_opt_limit bigint := NULL;
  v_limit_version bigint := NULL;
  v_tz text;
  v_period_tz text;
  v_period_start timestamptz;
  v_period_end timestamptz;
  v_prev_end timestamptz;
  v_confirmed bigint := 0;
  v_active_reserved bigint := 0;
  v_unknown_reserved bigint := 0;
  v_pricing RECORD;
  v_has_pricing boolean := false;
  v_pricing_row_id uuid := NULL;
  v_pricing_version text := NULL;
  v_in_pico bigint := NULL;
  v_out_pico bigint := NULL;
  v_cw_pico bigint := NULL;
  v_cr_pico bigint := NULL;
  v_reason_pico bigint := NULL;
  v_exact_micro numeric;
  v_max_reserved bigint := NULL;
  v_cost_state text;
  v_db_ws_limit bigint := NULL;
  v_db_task_limit bigint := NULL;
  v_eff_ws_limit bigint := NULL;
  v_eff_task_limit bigint := NULL;
  v_has_any_cap boolean;
  v_db_run_confirmed bigint := 0;
  v_db_run_reserved bigint := 0;
  v_db_run_unknown bigint := 0;
  v_task_confirmed numeric;
  v_task_reserved numeric;
  v_db_ws_confirmed bigint := 0;
  v_db_ws_reserved bigint := 0;
  v_db_ws_unknown bigint := 0;
  v_ws_confirmed numeric;
  v_ws_reserved numeric;
  v_attempt_id uuid;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL OR p_key_ref_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: run_id and key_ref_id are required'
      USING ERRCODE = '22004';
  END IF;
  IF p_call_seq IS NULL OR p_call_seq < 1 OR p_attempt_no IS NULL OR p_attempt_no < 1 THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: call_seq and attempt_no must be >= 1'
      USING ERRCODE = '23514';
  END IF;
  IF p_idempotency_key IS NULL OR pg_catalog.length(pg_catalog.btrim(p_idempotency_key)) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: invalid idempotency_key'
      USING ERRCODE = '23514';
  END IF;
  IF p_key_scope IS NULL OR p_key_scope NOT IN ('team', 'personal') THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: invalid key_scope'
      USING ERRCODE = '23514';
  END IF;
  IF (p_key_scope = 'team' AND p_key_owner_member_id IS NOT NULL)
     OR (p_key_scope = 'personal' AND p_key_owner_member_id IS NULL) THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: key_scope and key_owner_member_id mismatch'
      USING ERRCODE = '23514';
  END IF;
  IF p_model IS NULL OR pg_catalog.length(pg_catalog.btrim(p_model)) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: invalid model'
      USING ERRCODE = '23514';
  END IF;
  IF p_uncached_input_tokens IS NULL OR p_uncached_input_tokens < 0
     OR p_cache_write_tokens IS NULL OR p_cache_write_tokens < 0
     OR p_cache_read_tokens IS NULL OR p_cache_read_tokens < 0
     OR p_max_output_tokens IS NULL OR p_max_output_tokens < 0
     OR p_max_reasoning_tokens IS NULL OR p_max_reasoning_tokens < 0
     OR p_max_tool_cost_micro_usd IS NULL OR p_max_tool_cost_micro_usd < 0
     OR p_task_prior_confirmed_micro_usd < 0
     OR p_task_prior_reserved_micro_usd < 0
     OR p_workspace_prior_confirmed_micro_usd < 0
     OR p_workspace_prior_reserved_micro_usd < 0
     OR (p_task_limit_micro_usd IS NOT NULL AND p_task_limit_micro_usd < 0)
     OR (p_workspace_limit_micro_usd IS NOT NULL AND p_workspace_limit_micro_usd < 0) THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: negative token, cost, or limit value'
      USING ERRCODE = '23514';
  END IF;

  -- 작업(agent_run)의 공간과 요청 공간을 먼저 대조해요.
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  -- 무조건 고정 잠금 순서: 공간 → 작업 → 키 참조 (#6592 AC3: 호출자 상한 인자 유무와 무관).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ws:' || v_ws::text, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_task:' || v_ws::text || ':' || p_run_id::text, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ref:' || v_ws::text || ':' || p_key_ref_id::text, 0)
  );

  -- 1) 중복 예약(idempotency_key 또는 (run_id, call_seq, attempt_no)) 확인 (#6592 AC1: 기존 status 포함)
  SELECT a.id, a.run_id, a.call_seq, a.attempt_no, a.idempotency_key,
         a.key_ref_id, a.cost_state, a.pricing_version,
         a.period_tz, a.period_start, a.period_end,
         a.applied_limit_micro_usd, a.max_reserved_micro_usd,
         a.status
    INTO v_existing
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND (a.idempotency_key = p_idempotency_key
          OR (a.run_id = p_run_id AND a.call_seq = p_call_seq AND a.attempt_no = p_attempt_no))
   LIMIT 1;

  IF FOUND THEN
    IF v_existing.run_id IS DISTINCT FROM p_run_id
       OR v_existing.call_seq IS DISTINCT FROM p_call_seq
       OR v_existing.attempt_no IS DISTINCT FROM p_attempt_no
       OR v_existing.idempotency_key IS DISTINCT FROM p_idempotency_key
       OR v_existing.key_ref_id IS DISTINCT FROM p_key_ref_id THEN
      RAISE EXCEPTION 'model_key_ledger_reserve: conflicting attempt slot or idempotency key'
        USING ERRCODE = '23505';
    END IF;
    SELECT b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
      INTO v_confirmed, v_active_reserved, v_unknown_reserved
      FROM public.model_key_period_balance b
     WHERE b.workspace_id = v_ws
       AND b.key_ref_id = v_existing.key_ref_id
       AND b.period_start = v_existing.period_start;

    RETURN QUERY SELECT
      'idempotent_replay'::text,
      v_existing.id,
      v_existing.cost_state,
      v_existing.pricing_version,
      v_existing.period_tz,
      v_existing.period_start,
      v_existing.period_end,
      v_existing.applied_limit_micro_usd,
      v_existing.max_reserved_micro_usd,
      COALESCE(v_confirmed, 0::bigint),
      COALESCE(v_active_reserved, 0::bigint),
      COALESCE(v_unknown_reserved, 0::bigint),
      false,
      v_existing.status;
    RETURN;
  END IF;

  -- 잠금 아래 DB 공간 월 상한(팀 키 적용)과 DB 작업 상한을 읽어요 (#6592 AC3).
  SELECT w.model_key_monthly_cap_micro_usd
    INTO v_db_ws_limit
    FROM public.workspace w
   WHERE w.id = v_ws;
  IF p_key_scope <> 'team' THEN
    v_db_ws_limit := NULL;
  END IF;
  SELECT r.model_key_task_limit_micro_usd
    INTO v_db_task_limit
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;

  v_eff_ws_limit := CASE
    WHEN v_db_ws_limit IS NOT NULL AND p_workspace_limit_micro_usd IS NOT NULL
      THEN LEAST(v_db_ws_limit, p_workspace_limit_micro_usd)
    ELSE COALESCE(v_db_ws_limit, p_workspace_limit_micro_usd)
  END;
  v_eff_task_limit := CASE
    WHEN v_db_task_limit IS NOT NULL AND p_task_limit_micro_usd IS NOT NULL
      THEN LEAST(v_db_task_limit, p_task_limit_micro_usd)
    ELSE COALESCE(v_db_task_limit, p_task_limit_micro_usd)
  END;

  -- 2) 키별 선택 한도와 시간대 조회 (범위와 주인이 호출 문맥과 다르면 닫아요)
  SELECT l.key_scope, l.owner_member_id, l.optional_limit_micro_usd, l.period_tz, l.limit_version
    INTO v_limit_row
    FROM public.model_key_limit l
   WHERE l.workspace_id = v_ws AND l.key_ref_id = p_key_ref_id;

  IF FOUND THEN
    v_has_limit_row := true;
    IF v_limit_row.key_scope IS DISTINCT FROM p_key_scope THEN
      RAISE EXCEPTION 'model_key_ledger_reserve: key_scope mismatch with configured limit row'
        USING ERRCODE = '23514';
    END IF;
    IF v_limit_row.owner_member_id IS DISTINCT FROM p_key_owner_member_id THEN
      RAISE EXCEPTION 'model_key_ledger_reserve: owner_member_id mismatch with configured limit row'
        USING ERRCODE = '42501';
    END IF;
    v_opt_limit := v_limit_row.optional_limit_micro_usd;
    v_limit_version := v_limit_row.limit_version;
    v_tz := v_limit_row.period_tz;
  ELSE
    v_tz := COALESCE(NULLIF(pg_catalog.btrim(p_fallback_period_tz), ''), 'UTC');
  END IF;

  -- 3) 열린 기간 행 잠금(FOR UPDATE) 또는 새 월 기간 계산
  SELECT b.period_tz, b.period_start, b.period_end,
         b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
    INTO v_period_tz, v_period_start, v_period_end,
         v_confirmed, v_active_reserved, v_unknown_reserved
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = p_key_ref_id
     AND b.period_start <= v_now
     AND v_now < b.period_end
   ORDER BY b.period_start DESC
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    SELECT pb.period_start, pb.period_end
      INTO v_period_start, v_period_end
      FROM public.model_key_ledger_period_bounds(v_tz, v_now) pb;
    v_period_tz := v_tz;

    SELECT b.period_end
      INTO v_prev_end
      FROM public.model_key_period_balance b
     WHERE b.workspace_id = v_ws
       AND b.key_ref_id = p_key_ref_id
       AND b.period_end <= v_now
     ORDER BY b.period_end DESC
     LIMIT 1;
    IF v_prev_end IS NOT NULL AND v_prev_end > v_period_start AND v_prev_end < v_period_end THEN
      v_period_start := v_prev_end;
    END IF;

    v_confirmed := 0;
    v_active_reserved := 0;
    v_unknown_reserved := 0;
  END IF;

  -- 4) 단가표 조회(워크스페이스 행 우선, 최장 접두사 일치, effective_from <= now) 및 최대 어림액 올림
  SELECT mp.id, mp.model, mp.effective_from,
         mp.input_micro_usd_per_token,
         mp.output_micro_usd_per_token,
         mp.cache_write_micro_usd_per_token,
         mp.cache_read_micro_usd_per_token,
         COALESCE(mp.reasoning_micro_usd_per_token, mp.output_micro_usd_per_token) AS eff_reasoning
    INTO v_pricing
    FROM public.model_pricing mp
   WHERE (mp.workspace_id IS NULL OR mp.workspace_id = v_ws)
     AND mp.currency = 'USD'
     AND mp.effective_from <= v_now
     AND pg_catalog.starts_with(
           pg_catalog.replace(pg_catalog.regexp_replace(pg_catalog.lower(p_model), '^[^/]+/', ''), '.', '-'),
           mp.model
         )
   ORDER BY (mp.workspace_id IS NULL) ASC, pg_catalog.length(mp.model) DESC, mp.effective_from DESC, mp.id ASC
   LIMIT 1;

  v_has_pricing := FOUND;
  v_has_any_cap := (v_opt_limit IS NOT NULL)
                   OR (v_eff_task_limit IS NOT NULL)
                   OR (v_eff_ws_limit IS NOT NULL);

  IF v_has_pricing THEN
    v_pricing_row_id := v_pricing.id;
    v_pricing_version := 'model_pricing:' || v_pricing.id::text
                         || '@' || pg_catalog.floor(EXTRACT(EPOCH FROM v_pricing.effective_from))::bigint::text;
    v_in_pico := pg_catalog.round(v_pricing.input_micro_usd_per_token * 1000000)::bigint;
    v_out_pico := pg_catalog.round(v_pricing.output_micro_usd_per_token * 1000000)::bigint;
    v_cw_pico := pg_catalog.round(v_pricing.cache_write_micro_usd_per_token * 1000000)::bigint;
    v_cr_pico := pg_catalog.round(v_pricing.cache_read_micro_usd_per_token * 1000000)::bigint;
    v_reason_pico := pg_catalog.round(v_pricing.eff_reasoning * 1000000)::bigint;

    v_exact_micro :=
      p_uncached_input_tokens::numeric * v_pricing.input_micro_usd_per_token
      + p_cache_write_tokens::numeric * v_pricing.cache_write_micro_usd_per_token
      + p_cache_read_tokens::numeric * v_pricing.cache_read_micro_usd_per_token
      + p_max_output_tokens::numeric * v_pricing.output_micro_usd_per_token
      + p_max_reasoning_tokens::numeric * v_pricing.eff_reasoning
      + p_max_tool_cost_micro_usd::numeric;
    IF pg_catalog.ceil(v_exact_micro) > 9223372036854775807::numeric THEN
      RAISE EXCEPTION 'model_key_ledger_reserve: estimated max cost overflows bigint'
        USING ERRCODE = '22003';
    END IF;
    v_max_reserved := pg_catalog.ceil(v_exact_micro)::bigint;
    v_cost_state := 'priced';
  ELSE
    IF v_has_any_cap OR p_key_scope = 'team' THEN
      RETURN QUERY SELECT
        'stop_missing_pricing'::text,
        NULL::uuid,
        'unknown_unpriced'::text,
        NULL::text,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        NULL::bigint,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        false,
        NULL::text;
      RETURN;
    END IF;
    v_cost_state := 'unknown_unpriced';
    v_pricing_row_id := NULL;
    v_pricing_version := NULL;
    v_max_reserved := NULL;
  END IF;

  -- 5) 공간 · 작업 상한을 먼저 확인해요(어느 키로도 넘길 수 없어요: next_candidate_allowed = false).
  IF v_eff_ws_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(b.confirmed_spent_micro_usd), 0)::bigint,
           COALESCE(SUM(b.active_reserved_micro_usd), 0)::bigint,
           COALESCE(SUM(b.unknown_reserved_micro_usd), 0)::bigint
      INTO v_db_ws_confirmed, v_db_ws_reserved, v_db_ws_unknown
      FROM public.model_key_period_balance b
     WHERE b.workspace_id = v_ws
       AND b.period_start <= v_now
       AND v_now < b.period_end;

    v_ws_confirmed := GREATEST(v_db_ws_confirmed::numeric, p_workspace_prior_confirmed_micro_usd::numeric);
    v_ws_reserved := GREATEST((v_db_ws_reserved::numeric + v_db_ws_unknown::numeric), p_workspace_prior_reserved_micro_usd::numeric);
    IF v_eff_ws_limit <= 0
       OR v_ws_confirmed >= v_eff_ws_limit::numeric
       OR (v_ws_confirmed + v_ws_reserved + v_max_reserved::numeric) > v_eff_ws_limit::numeric THEN
      RETURN QUERY SELECT
        'stop_workspace_cap_exceeded'::text,
        NULL::uuid,
        v_cost_state,
        v_pricing_version,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        v_max_reserved,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        false,
        NULL::text;
      RETURN;
    END IF;
  END IF;

  IF v_eff_task_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(a.actual_cost_micro_usd) FILTER (WHERE a.status = 'settled'), 0)::bigint,
           COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'reserved'), 0)::bigint,
           COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'unknown'), 0)::bigint
      INTO v_db_run_confirmed, v_db_run_reserved, v_db_run_unknown
      FROM public.model_key_attempt a
     WHERE a.workspace_id = v_ws AND a.run_id = p_run_id;

    v_task_confirmed := GREATEST(v_db_run_confirmed::numeric, p_task_prior_confirmed_micro_usd::numeric);
    v_task_reserved := GREATEST((v_db_run_reserved::numeric + v_db_run_unknown::numeric), p_task_prior_reserved_micro_usd::numeric);
    IF v_eff_task_limit <= 0
       OR v_task_confirmed >= v_eff_task_limit::numeric
       OR (v_task_confirmed + v_task_reserved + v_max_reserved::numeric) > v_eff_task_limit::numeric THEN
      RETURN QUERY SELECT
        'stop_task_budget_exceeded'::text,
        NULL::uuid,
        v_cost_state,
        v_pricing_version,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        v_max_reserved,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        false,
        NULL::text;
      RETURN;
    END IF;
  END IF;

  -- 6) 키별 선택 한도 판정 (#6592 AC4: model_key_policy · model_key_ledger와 같은 혼합 예약 분기)
  IF v_opt_limit IS NOT NULL THEN
    IF v_opt_limit <= 0 OR v_confirmed >= v_opt_limit THEN
      RETURN QUERY SELECT
        'skip_key_limit_exhausted'::text,
        NULL::uuid,
        v_cost_state,
        v_pricing_version,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        v_max_reserved,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        true,
        NULL::text;
      RETURN;
    END IF;

    IF v_max_reserved::numeric > (v_opt_limit::numeric - v_confirmed::numeric) THEN
      RETURN QUERY SELECT
        'skip_request_exceeds_remaining'::text,
        NULL::uuid,
        v_cost_state,
        v_pricing_version,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        v_max_reserved,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        true,
        NULL::text;
      RETURN;
    END IF;

    IF (v_confirmed::numeric + v_active_reserved::numeric + v_unknown_reserved::numeric + v_max_reserved::numeric) > v_opt_limit::numeric THEN
      RETURN QUERY SELECT
        CASE WHEN v_unknown_reserved > 0
                  AND ((v_confirmed::numeric + v_active_reserved::numeric + v_max_reserved::numeric) <= v_opt_limit::numeric
                       OR (v_confirmed::numeric + v_unknown_reserved::numeric + v_max_reserved::numeric) > v_opt_limit::numeric)
             THEN 'stop_blocked_by_unknown_reservation'::text
             ELSE 'stop_blocked_by_active_reservation'::text END,
        NULL::uuid,
        v_cost_state,
        v_pricing_version,
        v_period_tz,
        v_period_start,
        v_period_end,
        v_opt_limit,
        v_max_reserved,
        v_confirmed,
        v_active_reserved,
        v_unknown_reserved,
        false,
        NULL::text;
      RETURN;
    END IF;
  END IF;

  -- 7) 같은 거래 안에서 기간 잔액 예약 + 시도 기록 쓰기
  INSERT INTO public.model_key_period_balance
    (workspace_id, key_ref_id, period_tz, period_start, period_end,
     confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd, unpriced_attempt_count)
  VALUES
    (v_ws, p_key_ref_id, v_period_tz, v_period_start, v_period_end, 0, 0, 0, 0)
  ON CONFLICT (workspace_id, key_ref_id, period_start) DO NOTHING;

  UPDATE public.model_key_period_balance b
     SET active_reserved_micro_usd = b.active_reserved_micro_usd + COALESCE(v_max_reserved, 0::bigint),
         unpriced_attempt_count = b.unpriced_attempt_count + CASE WHEN v_cost_state = 'unknown_unpriced' THEN 1 ELSE 0 END,
         updated_at = v_now
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = p_key_ref_id
     AND b.period_start = v_period_start
  RETURNING b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
       INTO v_confirmed, v_active_reserved, v_unknown_reserved;

  INSERT INTO public.model_key_attempt
    (workspace_id, run_id, call_seq, attempt_no, idempotency_key,
     key_ref_id, key_scope, model, pricing_version, pricing_row_id,
     input_pico_usd_per_token, output_pico_usd_per_token,
     cache_write_pico_usd_per_token, cache_read_pico_usd_per_token, reasoning_pico_usd_per_token,
     applied_limit_version, applied_limit_micro_usd,
     period_tz, period_start, period_end,
     max_output_tokens, cost_state, max_reserved_micro_usd, status, reserved_at)
  VALUES
    (v_ws, p_run_id, p_call_seq, p_attempt_no, p_idempotency_key,
     p_key_ref_id, p_key_scope, p_model, v_pricing_version, v_pricing_row_id,
     v_in_pico, v_out_pico, v_cw_pico, v_cr_pico, v_reason_pico,
     CASE WHEN v_has_limit_row THEN v_limit_version ELSE NULL END, v_opt_limit,
     v_period_tz, v_period_start, v_period_end,
     p_max_output_tokens, v_cost_state, v_max_reserved, 'reserved', v_now)
  RETURNING id INTO v_attempt_id;

  RETURN QUERY SELECT
    'reserved'::text,
    v_attempt_id,
    v_cost_state,
    v_pricing_version,
    v_period_tz,
    v_period_start,
    v_period_end,
    v_opt_limit,
    v_max_reserved,
    v_confirmed,
    v_active_reserved,
    v_unknown_reserved,
    false,
    'reserved'::text;
END $$;

ALTER FUNCTION public.model_key_ledger_reserve(
  uuid, uuid, integer, integer, text, uuid, text, uuid, text,
  bigint, bigint, bigint, integer, bigint, bigint,
  text, bigint, bigint, bigint, bigint, bigint, bigint
) OWNER TO momo_key_ledger_definer;

REVOKE ALL ON FUNCTION public.model_key_ledger_reserve(
  uuid, uuid, integer, integer, text, uuid, text, uuid, text,
  bigint, bigint, bigint, integer, bigint, bigint,
  text, bigint, bigint, bigint, bigint, bigint, bigint
) FROM PUBLIC;

-- ── 4. model_key_ledger_settle · release 명시적 상태 가드 (#6592 AC2) ──────────
-- 잔액 갱신 전에 status = 'reserved'만 통과시켜 불명·종료 시도가 active_reserved를 건드리지 않아요.
-- (불명 시도는 Accepted ADR-0147 증보 2026-12-14 D5대로 momo_app 전용 close_unknown만 닫아요.)
CREATE OR REPLACE FUNCTION public.model_key_ledger_settle(
  p_workspace_id uuid,
  p_run_id uuid,
  p_attempt_id uuid,
  p_settlement_idempotency_key text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_cache_write_tokens integer DEFAULT 0,
  p_cached_tokens integer DEFAULT 0,
  p_reasoning_tokens integer DEFAULT 0,
  p_tool_cost_micro_usd bigint DEFAULT 0
)
RETURNS TABLE (
  outcome text,
  attempt_id uuid,
  cost_state text,
  period_start timestamptz,
  period_end timestamptz,
  max_reserved_micro_usd bigint,
  actual_cost_micro_usd bigint,
  overage_micro_usd bigint,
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
  v_dup RECORD;
  v_confirmed bigint;
  v_active_reserved bigint;
  v_unknown_reserved bigint;
  v_eff_cached bigint;
  v_uncached_prompt bigint;
  v_actual_pico numeric;
  v_actual_cost bigint := NULL;
  v_overage bigint := 0;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_settle: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL OR p_attempt_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_settle: run_id and attempt_id are required'
      USING ERRCODE = '22004';
  END IF;
  IF p_settlement_idempotency_key IS NULL
     OR pg_catalog.length(pg_catalog.btrim(p_settlement_idempotency_key)) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'model_key_ledger_settle: invalid settlement_idempotency_key'
      USING ERRCODE = '23514';
  END IF;
  IF p_prompt_tokens IS NULL OR p_prompt_tokens < 0
     OR p_completion_tokens IS NULL OR p_completion_tokens < 0
     OR p_cache_write_tokens IS NULL OR p_cache_write_tokens < 0
     OR p_cached_tokens IS NULL OR p_cached_tokens < 0
     OR p_reasoning_tokens IS NULL OR p_reasoning_tokens < 0
     OR p_tool_cost_micro_usd IS NULL OR p_tool_cost_micro_usd < 0 THEN
    RAISE EXCEPTION 'model_key_ledger_settle: negative usage value'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_settle: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id, a.key_ref_id, a.period_start, a.period_end
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'model_key_ledger_settle: attempt not found for workspace and run'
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

  IF v_attempt.status = 'settled' THEN
    RETURN QUERY SELECT
      'already_settled'::text,
      v_attempt.id,
      v_attempt.cost_state,
      v_attempt.period_start,
      v_attempt.period_end,
      v_attempt.max_reserved_micro_usd,
      v_attempt.actual_cost_micro_usd,
      v_attempt.overage_micro_usd,
      v_confirmed,
      v_active_reserved,
      v_unknown_reserved;
    RETURN;
  END IF;

  SELECT a.id, a.cost_state, a.period_start, a.period_end,
         a.max_reserved_micro_usd, a.actual_cost_micro_usd, a.overage_micro_usd
    INTO v_dup
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.settlement_idempotency_key = p_settlement_idempotency_key
   LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT
      'duplicate_settlement_key'::text,
      v_dup.id,
      v_dup.cost_state,
      v_dup.period_start,
      v_dup.period_end,
      v_dup.max_reserved_micro_usd,
      v_dup.actual_cost_micro_usd,
      v_dup.overage_micro_usd,
      v_confirmed,
      v_active_reserved,
      v_unknown_reserved;
    RETURN;
  END IF;

  IF v_attempt.status <> 'reserved' THEN
    RAISE EXCEPTION 'model_key_ledger_settle: only a reserved attempt can be settled by worker (status=%)', v_attempt.status
      USING ERRCODE = '55000';
  END IF;

  IF v_attempt.cost_state = 'priced' THEN
    v_eff_cached := LEAST(p_cached_tokens::bigint, p_prompt_tokens::bigint);
    v_uncached_prompt := GREATEST(p_prompt_tokens::bigint - v_eff_cached, 0::bigint);
    v_actual_pico :=
      v_uncached_prompt::numeric * v_attempt.input_pico_usd_per_token::numeric
      + p_cache_write_tokens::numeric * v_attempt.cache_write_pico_usd_per_token::numeric
      + v_eff_cached::numeric * v_attempt.cache_read_pico_usd_per_token::numeric
      + p_completion_tokens::numeric * v_attempt.output_pico_usd_per_token::numeric
      + p_reasoning_tokens::numeric * COALESCE(v_attempt.reasoning_pico_usd_per_token, v_attempt.output_pico_usd_per_token)::numeric
      + p_tool_cost_micro_usd::numeric * 1000000::numeric;
    IF pg_catalog.ceil(v_actual_pico / 1000000::numeric) > 9223372036854775807::numeric THEN
      RAISE EXCEPTION 'model_key_ledger_settle: actual cost overflows bigint'
        USING ERRCODE = '22003';
    END IF;
    v_actual_cost := pg_catalog.ceil(v_actual_pico / 1000000::numeric)::bigint;
    v_overage := GREATEST(v_actual_cost - v_attempt.max_reserved_micro_usd, 0::bigint);

    UPDATE public.model_key_period_balance b
       SET confirmed_spent_micro_usd = b.confirmed_spent_micro_usd + v_actual_cost,
           active_reserved_micro_usd = b.active_reserved_micro_usd - v_attempt.max_reserved_micro_usd,
           updated_at = v_now
     WHERE b.workspace_id = v_ws
       AND b.key_ref_id = v_attempt.key_ref_id
       AND b.period_start = v_attempt.period_start
    RETURNING b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
         INTO v_confirmed, v_active_reserved, v_unknown_reserved;
  ELSE
    v_actual_cost := NULL;
    v_overage := 0;
  END IF;

  UPDATE public.model_key_attempt a
     SET status = 'settled',
         settlement_idempotency_key = p_settlement_idempotency_key,
         actual_cost_micro_usd = v_actual_cost,
         overage_micro_usd = v_overage,
         prompt_tokens = p_prompt_tokens,
         completion_tokens = p_completion_tokens,
         cache_write_tokens = p_cache_write_tokens,
         cached_tokens = p_cached_tokens,
         reasoning_tokens = p_reasoning_tokens,
         tool_cost_micro_usd = p_tool_cost_micro_usd,
         settled_at = v_now,
         updated_at = v_now
   WHERE a.id = v_attempt.id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  RETURN QUERY SELECT
    'settled'::text,
    v_attempt.id,
    v_attempt.cost_state,
    v_attempt.period_start,
    v_attempt.period_end,
    v_attempt.max_reserved_micro_usd,
    v_actual_cost,
    v_overage,
    v_confirmed,
    v_active_reserved,
    v_unknown_reserved;
END $$;

ALTER FUNCTION public.model_key_ledger_settle(
  uuid, uuid, uuid, text, integer, integer, integer, integer, integer, bigint
) OWNER TO momo_key_ledger_definer;

CREATE OR REPLACE FUNCTION public.model_key_ledger_release(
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
    RAISE EXCEPTION 'model_key_ledger_release: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL OR p_attempt_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_release: run_id and attempt_id are required'
      USING ERRCODE = '22004';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_release: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id, a.key_ref_id, a.period_start
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'model_key_ledger_release: attempt not found for workspace and run'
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

  IF v_attempt.status = 'released' THEN
    RETURN QUERY SELECT
      'already_released'::text,
      v_attempt.id,
      v_attempt.period_start,
      v_attempt.period_end,
      v_confirmed,
      v_active_reserved,
      v_unknown_reserved;
    RETURN;
  END IF;
  IF v_attempt.status <> 'reserved' THEN
    RAISE EXCEPTION 'model_key_ledger_release: only a reserved attempt can be released by worker (status=%)', v_attempt.status
      USING ERRCODE = '55000';
  END IF;

  IF v_attempt.cost_state = 'priced' THEN
    UPDATE public.model_key_period_balance b
       SET active_reserved_micro_usd = b.active_reserved_micro_usd - v_attempt.max_reserved_micro_usd,
           updated_at = v_now
     WHERE b.workspace_id = v_ws
       AND b.key_ref_id = v_attempt.key_ref_id
       AND b.period_start = v_attempt.period_start
    RETURNING b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
         INTO v_confirmed, v_active_reserved, v_unknown_reserved;
  END IF;

  UPDATE public.model_key_attempt a
     SET status = 'released',
         released_at = v_now,
         updated_at = v_now
   WHERE a.id = v_attempt.id
     AND a.workspace_id = v_ws
     AND a.run_id = p_run_id;

  RETURN QUERY SELECT
    'released'::text,
    v_attempt.id,
    v_attempt.period_start,
    v_attempt.period_end,
    v_confirmed,
    v_active_reserved,
    v_unknown_reserved;
END $$;

ALTER FUNCTION public.model_key_ledger_release(
  uuid, uuid, uuid
) OWNER TO momo_key_ledger_definer;

-- ── 5. 역할 권한 잠금 (bootstrap_roles.sql · bootstrap_runtime_roles.sql 과 바이트째 동일) ──

-- BEGIN model-key-ledger-lockdown (#6510; #6592; ADR-0147 증보 2026-12-02 D1·D2 로18 ①). Identical in
-- the latest model_key_ledger migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- The BYPASSRLS roles (momo_worker, momo_relay, momo_notifier) skip RLS, so revoking every table
-- privilege on model_key_limit, model_key_period_balance and model_key_attempt is what blocks
-- direct cross-tenant writes by the deployed worker role. The worker reaches only the narrow
-- run-bound SECURITY DEFINER functions via `SET LOCAL ROLE momo_key_ledger_worker` (INHERIT FALSE,
-- SET TRUE); those functions are owned by the NOBYPASSRLS role `momo_key_ledger_definer`, so FORCE
-- RLS and workspace/run checks still hold inside every statement. Team key reference existence is
-- checked without setting `app.provider_link_admin` via `public.model_key_team_ref_exists(uuid, boolean)`,
-- owned by the separate read-only NOBYPASSRLS role `momo_key_ref_definer` holding column-only SELECT
-- on `provider_link(id, credential_id)` and `provider_link_chain(id, enabled)` (zero secret columns,
-- zero writes, zero schema CREATE). `momo_app` holds SELECT/INSERT/UPDATE on model_key_limit, SELECT only on
-- model_key_period_balance and model_key_attempt, EXECUTE only on `model_key_team_ref_exists` and
-- `model_key_ledger_period_bounds`, and zero EXECUTE on the worker-only SECURITY DEFINER functions.
-- Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  f text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
  worker_definers text[] := ARRAY[
    'public.model_key_ledger_reserve(uuid, uuid, integer, integer, text, uuid, text, uuid, text, bigint, bigint, bigint, integer, bigint, bigint, text, bigint, bigint, bigint, bigint, bigint, bigint)',
    'public.model_key_ledger_settle(uuid, uuid, uuid, text, integer, integer, integer, integer, integer, bigint)',
    'public.model_key_ledger_release(uuid, uuid, uuid)',
    'public.model_key_ledger_period_state(uuid, uuid, text)'
  ];
  bounds_fn text := 'public.model_key_ledger_period_bounds(text, timestamptz)';
  team_ref_fn text := 'public.model_key_team_ref_exists(uuid, boolean)';
BEGIN
  IF to_regclass('public.model_key_attempt') IS NULL THEN
    RETURN;
  END IF;

  FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'model_key_limit' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_app' THEN ARRAY['SELECT']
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

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ledger_definer;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ledger_definer;
    IF has_schema_privilege('momo_key_ledger_definer', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      allowed := CASE
        WHEN t = 'model_key_limit' THEN ARRAY['SELECT']
        ELSE ARRAY['SELECT', 'INSERT', 'UPDATE']
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      EXECUTE format('GRANT %s ON TABLE public.%I TO momo_key_ledger_definer', array_to_string(allowed, ', '), t);
    END LOOP;
    FOREACH t IN ARRAY ARRAY['agent_run', 'model_pricing'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO momo_key_ledger_definer', t);
    END LOOP;
    IF to_regclass('public.workspace') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_attribute a
       WHERE a.attrelid = 'public.workspace'::regclass
         AND a.attname = 'model_key_monthly_cap_micro_usd'
         AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN
      EXECUTE 'REVOKE ALL ON TABLE public.workspace FROM momo_key_ledger_definer';
      EXECUTE 'GRANT SELECT (id, model_key_monthly_cap_micro_usd) ON TABLE public.workspace TO momo_key_ledger_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ledger_definer', 'public.workspace', p) THEN
          RAISE EXCEPTION 'momo_key_ledger_definer must not hold table-level % on workspace', p;
        END IF;
      END LOOP;
      IF EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = 'public.workspace'::regclass
           AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ledger_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'model_key_monthly_cap_micro_usd'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must hold SELECT only on workspace(id, model_key_monthly_cap_micro_usd)';
      END IF;
    END IF;
    FOREACH t IN ARRAY ARRAY['provider_link', 'provider_link_chain'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      IF has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'SELECT')
         OR has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'INSERT')
         OR has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'UPDATE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'DELETE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'TRUNCATE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'REFERENCES')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'TRIGGER') THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must not hold any privilege on %', t;
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ref_definer;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ref_definer;
    IF has_schema_privilege('momo_key_ref_definer', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt', 'agent_run', 'model_pricing', 'personal_provider_link', 'workspace'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ref_definer', t);
      IF has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'SELECT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'UPDATE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'DELETE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'TRUNCATE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'REFERENCES')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'TRIGGER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold any privilege on %', t;
      END IF;
    END LOOP;
    IF to_regclass('public.provider_link') IS NOT NULL THEN
      EXECUTE 'REVOKE ALL ON TABLE public.provider_link FROM momo_key_ref_definer';
      EXECUTE 'GRANT SELECT (id, credential_id) ON TABLE public.provider_link TO momo_key_ref_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ref_definer', 'public.provider_link', p) THEN
          RAISE EXCEPTION 'momo_key_ref_definer must not hold table-level % on provider_link', p;
        END IF;
      END LOOP;
      IF has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'UPDATE')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'REFERENCES') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold write/reference column privileges on provider_link';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_attribute a
         WHERE a.attrelid = 'public.provider_link'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ref_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'credential_id'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ref_definer must hold SELECT only on provider_link(id, credential_id)';
      END IF;
    END IF;
    IF to_regclass('public.provider_link_chain') IS NOT NULL THEN
      EXECUTE 'REVOKE ALL ON TABLE public.provider_link_chain FROM momo_key_ref_definer';
      EXECUTE 'GRANT SELECT (id, enabled) ON TABLE public.provider_link_chain TO momo_key_ref_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ref_definer', 'public.provider_link_chain', p) THEN
          RAISE EXCEPTION 'momo_key_ref_definer must not hold table-level % on provider_link_chain', p;
        END IF;
      END LOOP;
      IF has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'UPDATE')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'REFERENCES') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold write/reference column privileges on provider_link_chain';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_attribute a
         WHERE a.attrelid = 'public.provider_link_chain'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ref_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'enabled'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ref_definer must hold SELECT only on provider_link_chain(id, enabled)';
      END IF;
    END IF;
  END IF;

  IF to_regprocedure(bounds_fn) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', bounds_fn);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', bounds_fn, r);
      IF r IN ('momo_app', 'momo_key_ledger_worker') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', bounds_fn, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_key_ledger_definer', bounds_fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ref_definer', bounds_fn);
    END IF;
  END IF;

  IF to_regprocedure(team_ref_fn) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', team_ref_fn);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', team_ref_fn, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', team_ref_fn);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ledger_definer', team_ref_fn);
    END IF;
    IF has_function_privilege('public', team_ref_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', team_ref_fn;
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, team_ref_fn, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, team_ref_fn;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer')
       AND has_function_privilege('momo_key_ledger_definer', team_ref_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must not execute %', team_ref_fn;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(team_ref_fn)
         AND o.rolname = 'momo_key_ref_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ref_definer', team_ref_fn;
    END IF;
  END IF;

  FOREACH f IN ARRAY worker_definers LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_key_ledger_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_key_ledger_worker', f);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ref_definer', f);
    END IF;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer')
       AND has_function_privilege('momo_key_ref_definer', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must not execute %', f;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(f)
         AND o.rolname = 'momo_key_ledger_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ledger_definer', f;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ledger_definer', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ledger_definer FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ledger_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ledger_definer', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_definer', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ledger_definer FROM momo_key_ref_definer';
      END IF;
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not be a member of momo_key_ledger_definer';
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ref_definer', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ref_definer FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ref_definer', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      IF pg_has_role('momo_key_ledger_definer', 'momo_key_ref_definer', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ref_definer FROM momo_key_ledger_definer';
      END IF;
      IF pg_has_role('momo_key_ledger_definer', 'momo_key_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must not be a member of momo_key_ref_definer';
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_worker') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ledger_worker;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ledger_worker;
    IF has_schema_privilege('momo_key_ledger_worker', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ledger_worker must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ledger_worker') THEN
      RAISE EXCEPTION 'momo_key_ledger_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN r IN ('momo_worker', 'momo_key_ledger_worker') OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ledger_worker', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ledger_worker FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ledger_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ledger_worker', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_worker', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ledger_worker FROM momo_key_ref_definer';
      END IF;
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not be a member of momo_key_ledger_worker';
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
      GRANT momo_key_ledger_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
      IF pg_has_role('momo_worker', 'momo_key_ledger_worker', 'USAGE') THEN
        RAISE EXCEPTION 'momo_worker must hold momo_key_ledger_worker with INHERIT FALSE (SET only)';
      END IF;
    END IF;
  END IF;
END $$;
-- END model-key-ledger-lockdown

-- ── 끝. 큰 표(agent_run) CHECK 검증은 NOT VALID로 건 뒤 여기서 따로 (#6592 검수 r1) ──
-- 잠금 메모: ADD CONSTRAINT ... NOT VALID는 짧은 잠금만 잡고, VALIDATE CONSTRAINT는 SHARE UPDATE EXCLUSIVE로
-- 전체 훑기를 해요(읽기·쓰기 안 막음). 새 열이라 전부 NULL이어서 항상 통과해요. 다시 돌려도 안전해요.
ALTER TABLE public.agent_run VALIDATE CONSTRAINT agent_run_model_key_task_limit_ck;
