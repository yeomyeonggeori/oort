-- 불명 시도 ④: 청구 근거를 확인한 사람이 불명 시도를 원래 달에서 한 번만 닫는 장부 함수와 역할 잠금 (#7252)
-- =============================================================================
-- server/Migrations/*_model_key_ledger_unknown_close.sql — #7252 (ADR-0147 증보 2026-12-02 D2 2 · 5 · 6
-- 「로18 · 24시간 직전·직후」, ADR-0228 D3)
--
-- 불명(unknown) 시도 하나를, 그 시도가 예약한 기간의 잔액 안에서 청구 근거대로 닫아요.
--   * 청구됨(billed): 실제액을 확정액에 더하고 묶인 최대액을 불명 예약에서 빼요. 시도는 settled.
--   * 미청구(not_billed): 묶인 최대액만 불명 예약에서 빼요. 시도는 released.
--
-- 불변식:
--   * 닫는 사람은 거래의 app.member_id이고, 인증된 요청자 app.requester_member_id와 같아야 해요.
--     팀 키는 같은 공간의 활동 중인 사람 주인·관리자, 개인 키는 그 키의 주인 본인만이에요. 그 밖(다른 공간 · 권한 밖 · 근거 없음)은 거절하고
--     아무것도 바꾸지 않아요.
--   * 잠금 순서는 예약·정산과 같아요(키 참조 advisory → 기간 잔액 FOR UPDATE → 시도 FOR UPDATE).
--     같은 시도를 동시에 두 번 닫아도 닫는 것은 한 번이고 둘째는 'already_closed'(감사 0건)예요.
--   * 시도·처리 주체·근거를 같은 거래의 audit_log 한 줄에 남겨요. 감사가 실패하면 거래 전체가
--     되돌아가 잔액·시도 변경은 0건이에요.
--   * 금액만 정산해요. 요청자·키의 확인 정지를 풀지 않고(그 확인은 따로예요), 새 예약·재전송도 하지 않아요.
--   * 불명에서 나가는 길은 이 함수 하나예요: 닫은 사람 칸(unknown_closed_by)을 함께 쓰는 변경만
--     #7119의 고정 트리거를 통과해요. 기존 정산·해제 함수는 그 칸을 쓰지 않으니 여전히 막혀요.
--   * EXECUTE는 momo_app에만 있어요(model-key-ledger-unknown-close-lockdown 블록). 워커 역할은 0이에요.
--   * 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개. schema_v0.sql과 기존 migration은 고치지 않아요.
-- =============================================================================

ALTER TABLE public.model_key_attempt ADD COLUMN unknown_closed_by uuid;
ALTER TABLE public.model_key_attempt ADD CONSTRAINT model_key_attempt_unknown_closed_ck
  CHECK (unknown_closed_by IS NULL OR status IN ('settled', 'released'));
COMMENT ON COLUMN public.model_key_attempt.unknown_closed_by IS
  '#7252: 불명 시도를 청구 근거로 닫은 사람(member id). model_key_ledger_close_unknown만 한 번 써요.';

CREATE OR REPLACE FUNCTION public.model_key_ledger_close_unknown(
  p_workspace_id uuid,
  p_run_id uuid,
  p_attempt_id uuid,
  p_evidence text,
  p_evidence_ref text,
  p_actual_cost_micro_usd bigint
)
RETURNS TABLE (
  outcome text,
  attempt_id uuid,
  period_start timestamptz,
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
  v_actor uuid := nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid;
  v_requester uuid := nullif(pg_catalog.current_setting('app.requester_member_id', true), '')::uuid;
  v_now timestamptz := pg_catalog.now();
  v_billed boolean := p_evidence IS NOT DISTINCT FROM 'billed';
  v_attempt RECORD;
  v_bal RECORD;
BEGIN
  IF v_ws IS NULL OR v_actor IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: app.workspace_id or app.member_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL OR p_attempt_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: run_id and attempt_id are required'
      USING ERRCODE = '22004';
  END IF;
  -- 근거: 닫힌 두 갈래 + 짧은 참조 번호. 청구됨은 실제액이 있어야 하고 미청구는 실제액이 없어야 해요.
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:#/-]{1,200}$'
     OR NOT (CASE p_evidence
               WHEN 'billed' THEN COALESCE(p_actual_cost_micro_usd BETWEEN 0 AND 1000000000000, false)
               WHEN 'not_billed' THEN p_actual_cost_micro_usd IS NULL
               ELSE false
             END) THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: billing evidence is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT a.id, a.key_ref_id, a.key_scope, a.period_start
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id AND a.workspace_id = v_ws AND a.run_id = p_run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: attempt not found for workspace and run'
      USING ERRCODE = '23503';
  END IF;

  -- 닫는 사람은 인증된 요청자(app.requester_member_id)와 같은 app.member_id여야 해요.
  -- 팀 키는 같은 공간의 사람 주인·관리자, 개인 키는 그 키의 주인 본인만 닫아요.
  IF v_requester IS NULL OR v_requester IS DISTINCT FROM v_actor OR NOT EXISTS (
    SELECT 1
      FROM public.workspace_membership wm
      JOIN public.member m
        ON m.id = wm.member_id AND m.workspace_id = wm.workspace_id
       AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
     WHERE wm.workspace_id = v_ws
       AND wm.member_id = v_actor
       AND CASE v_attempt.key_scope
             WHEN 'team' THEN wm.role IN ('owner', 'admin')
             ELSE EXISTS (
               SELECT 1 FROM public.personal_provider_link p
                WHERE p.id = v_attempt.key_ref_id AND p.workspace_id = v_ws
                  AND p.owner_member_id = v_actor)
           END
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: not allowed to close this attempt'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ref:' || v_ws::text || ':' || v_attempt.key_ref_id::text, 0)
  );

  SELECT b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
    INTO v_bal
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = v_attempt.key_ref_id
     AND b.period_start = v_attempt.period_start
   FOR UPDATE;

  SELECT a.*
    INTO v_attempt
    FROM public.model_key_attempt a
   WHERE a.id = p_attempt_id AND a.workspace_id = v_ws AND a.run_id = p_run_id
   FOR UPDATE;

  IF v_attempt.unknown_closed_by IS NOT NULL THEN
    RETURN QUERY SELECT 'already_closed'::text, v_attempt.id, v_attempt.period_start,
      v_bal.confirmed_spent_micro_usd, v_bal.active_reserved_micro_usd, v_bal.unknown_reserved_micro_usd;
    RETURN;
  END IF;
  IF v_attempt.status <> 'unknown' THEN
    RAISE EXCEPTION 'model_key_ledger_close_unknown: only an unknown attempt can be closed'
      USING ERRCODE = '55000';
  END IF;

  -- 시도가 예약한 기간(v_attempt.period_start)의 잔액에서만 닫아요. now()의 기간이 아니에요.
  UPDATE public.model_key_period_balance b
     SET confirmed_spent_micro_usd = b.confirmed_spent_micro_usd
           + CASE WHEN v_billed THEN p_actual_cost_micro_usd ELSE 0 END,
         unknown_reserved_micro_usd = b.unknown_reserved_micro_usd - v_attempt.max_reserved_micro_usd,
         updated_at = v_now
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = v_attempt.key_ref_id
     AND b.period_start = v_attempt.period_start
  RETURNING b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, b.unknown_reserved_micro_usd
       INTO v_bal;

  UPDATE public.model_key_attempt a
     SET status = CASE WHEN v_billed THEN 'settled' ELSE 'released' END,
         actual_cost_micro_usd = p_actual_cost_micro_usd,
         overage_micro_usd = CASE WHEN v_billed
           THEN GREATEST(p_actual_cost_micro_usd - v_attempt.max_reserved_micro_usd, 0::bigint) ELSE 0 END,
         settled_at = CASE WHEN v_billed THEN v_now END,
         released_at = CASE WHEN v_billed THEN NULL ELSE v_now END,
         unknown_closed_by = v_actor,
         updated_at = v_now
   WHERE a.id = v_attempt.id AND a.workspace_id = v_ws AND a.run_id = p_run_id;

  INSERT INTO public.audit_log
    (workspace_id, actor_member_id, action, target_type, target_id, run_id, detail)
  VALUES
    (v_ws, v_actor, 'model_key.unknown_attempt.closed', 'model_key_attempt', v_attempt.id, p_run_id,
     pg_catalog.jsonb_build_object(
       'schema', 'momo.model_key_unknown_close.v1',
       'evidence', p_evidence,
       'evidence_ref', p_evidence_ref,
       'key_scope', v_attempt.key_scope,
       'key_ref_id', v_attempt.key_ref_id,
       'period_start', v_attempt.period_start,
       'max_reserved_micro_usd', v_attempt.max_reserved_micro_usd,
       'actual_cost_micro_usd', p_actual_cost_micro_usd));

  RETURN QUERY SELECT 'closed'::text, v_attempt.id, v_attempt.period_start,
    v_bal.confirmed_spent_micro_usd, v_bal.active_reserved_micro_usd, v_bal.unknown_reserved_micro_usd;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint) IS
  '#7252 ADR-0147 증보 D2 5 · 6(로18 ④): 불명 시도 한 건을 청구 근거대로 원래 기간에서 한 번만 닫고 감사 한 줄을 같은 거래에 남겨요. 팀 키는 공간 주인·관리자, 개인 키는 주인 본인만. EXECUTE는 momo_app에만.';

ALTER FUNCTION public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint) FROM PUBLIC;

-- #7119의 고정을 좁혀요: 불명에서 나가는 변경은 닫은 사람 칸을 함께 쓰는 한 번뿐이고, 그 칸은 다시 바뀌지 않아요.
CREATE OR REPLACE FUNCTION public.model_key_attempt_unknown_hold()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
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
  BEFORE UPDATE OF status, unknown_closed_by ON public.model_key_attempt
  FOR EACH ROW EXECUTE FUNCTION public.model_key_attempt_unknown_hold();

-- BEGIN model-key-ledger-unknown-close-lockdown (#7252; ADR-0147 증보 2026-12-02 D2 5 · 6 로18 ④).
-- Identical in the model_key_ledger_unknown_close migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. A verified person closes one unknown attempt only through
-- public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint): SECURITY DEFINER,
-- search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ledger_definer, and
-- executable only by momo_app (the worker roles, momo_key_ledger_worker included, hold no EXECUTE, so
-- the automated path can never close an unknown amount). The definer gains column-only reads of who may
-- close (workspace_membership, member, the owner of a personal key; zero secret columns) and column-only
-- INSERT on audit_log. Idempotent and order-proof: a pass before the function exists does nothing.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint)';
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
  REVOKE ALL ON TABLE public.workspace_membership, public.member, public.personal_provider_link,
    public.audit_log FROM momo_key_ledger_definer;
  GRANT SELECT (workspace_id, member_id, role) ON TABLE public.workspace_membership TO momo_key_ledger_definer;
  GRANT SELECT (id, workspace_id, kind, status, deleted_at) ON TABLE public.member TO momo_key_ledger_definer;
  GRANT SELECT (id, workspace_id, owner_member_id) ON TABLE public.personal_provider_link TO momo_key_ledger_definer;
  GRANT INSERT (workspace_id, actor_member_id, action, target_type, target_id, run_id, detail)
    ON TABLE public.audit_log TO momo_key_ledger_definer;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.personal_provider_link'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname NOT IN ('id', 'workspace_id', 'owner_member_id')
       AND has_column_privilege('momo_key_ledger_definer', a.attrelid, a.attnum, 'SELECT')
  ) OR has_any_column_privilege('momo_key_ledger_definer', 'public.audit_log', 'SELECT') THEN
    RAISE EXCEPTION 'momo_key_ledger_definer must read only id, workspace_id, owner_member_id of personal keys and no audit rows';
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
  END LOOP;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END model-key-ledger-unknown-close-lockdown
