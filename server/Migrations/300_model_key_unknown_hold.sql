-- 불명 시도 4건 정지 · 알림 이력 · 확인 재개 표와 워커 전용 함수 · 역할 잠금 (#7792)
-- =============================================================================
-- server/Migrations/300_model_key_unknown_hold.sql — #7792 (로18-2-후속)
-- (ADR-0147 증보 2026-12-02 D2 5 · 6 389·444·538줄, ADR-0228 D3 281줄)
--
-- `momo-settings/src/model_key_ledger/unknown.rs`의 4건 확인 정지와 알림 중복 방지
-- 상태를 PostgreSQL에 영구 저장해 재시작 · 24시간 경과 · 미결 0건 복귀 뒤에도
-- 권한자가 확인하기 전까지 정지를 유지해요.
--
-- 두 새 테넌트 표(모두 workspace_id + ENABLE/FORCE ROW LEVEL SECURITY + ws_isolation):
--   1. model_key_unknown_hold  — (공간, 키, 요청자)별 4건 도달 정지 이력.
--                                미확인(confirmed_at IS NULL) 행은 조합당 최대 1건.
--   2. model_key_unknown_alert — 정지 알림('unknown_threshold_hold')과
--                                불명 예약액 부족 첫 멈춤 알림('unknown_reservation_shortfall')의
--                                중복 방지 이력(UNIQUE (workspace_id, dedup_key)).
--
-- 불변식:
--   * 새 역할 · 새 BYPASSRLS 역할 · 새 momo_app 정의자 함수 0개.
--     schema_v0.sql과 기존 migration(001~299)은 고치지 않아요.
--   * momo_worker 등 BYPASSRLS 역할은 두 표의 직접 권한이 0이에요.
--     워커는 SET LOCAL ROLE momo_key_ledger_worker로만 정의자 함수에 닿아요.
--   * momo_app은 model_key_unknown_hold(SELECT/UPDATE)와 model_key_unknown_alert(SELECT)만
--     갖고, INSERT/DELETE는 0이에요. 확인(UPDATE)은 트리거로 팀 키=활성 주인·관리자,
--     개인 키=활성 키 주인, 미결 4건 미만, confirmed_at/confirmed_by 단조 불변을 강제해요.
--   * 키 원문 · 지문 · 공급사 응답 본문 · 대화 내용은 어느 열에도 저장하지 않아요.
-- =============================================================================

-- ── 1. 표 정의 ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.model_key_unknown_hold (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  key_ref_id          uuid NOT NULL,
  key_scope           text NOT NULL,
  owner_member_id     uuid REFERENCES public.member(id) ON DELETE CASCADE,
  requester_member_id uuid REFERENCES public.member(id) ON DELETE SET NULL,
  trigger_attempt_id  uuid NOT NULL REFERENCES public.model_key_attempt(id) ON DELETE CASCADE,
  held_at             timestamptz NOT NULL DEFAULT now(),
  confirmed_at        timestamptz,
  confirmed_by        uuid REFERENCES public.member(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_key_unknown_hold_scope_ck
    CHECK (key_scope IN ('team', 'personal')),
  CONSTRAINT model_key_unknown_hold_owner_ck
    CHECK ((key_scope = 'team' AND owner_member_id IS NULL)
           OR (key_scope = 'personal' AND owner_member_id IS NOT NULL)),
  CONSTRAINT model_key_unknown_hold_confirm_pair_ck
    CHECK ((confirmed_at IS NULL AND confirmed_by IS NULL)
           OR (confirmed_at IS NOT NULL AND confirmed_by IS NOT NULL AND confirmed_at >= held_at))
);

COMMENT ON TABLE public.model_key_unknown_hold IS
  '#7792 ADR-0147 증보 D2 5(로18-2-후속): 같은 공간·요청자·키의 불명 4건 도달 정지 이력. 미결이 0으로 돌아와도 권한자 확인 전까지 유지돼요.';

CREATE UNIQUE INDEX IF NOT EXISTS model_key_unknown_hold_active_uq
  ON public.model_key_unknown_hold (workspace_id, key_ref_id, requester_member_id)
  NULLS NOT DISTINCT
  WHERE confirmed_at IS NULL;

CREATE INDEX IF NOT EXISTS model_key_unknown_hold_ws_scope_idx
  ON public.model_key_unknown_hold (workspace_id, key_scope, owner_member_id, held_at DESC);

CREATE TABLE IF NOT EXISTS public.model_key_unknown_alert (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id               uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  key_ref_id                 uuid NOT NULL,
  key_scope                  text NOT NULL,
  owner_member_id            uuid REFERENCES public.member(id) ON DELETE CASCADE,
  requester_member_id        uuid REFERENCES public.member(id) ON DELETE SET NULL,
  reason                     text NOT NULL,
  target_audience            text NOT NULL,
  hold_id                    uuid REFERENCES public.model_key_unknown_hold(id) ON DELETE CASCADE,
  period_start               timestamptz,
  dedup_key                  text NOT NULL,
  pending_unknown_count      integer NOT NULL DEFAULT 0,
  unknown_reserved_micro_usd bigint NOT NULL DEFAULT 0,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_key_unknown_alert_scope_ck
    CHECK (key_scope IN ('team', 'personal')),
  CONSTRAINT model_key_unknown_alert_owner_ck
    CHECK ((key_scope = 'team' AND owner_member_id IS NULL)
           OR (key_scope = 'personal' AND owner_member_id IS NOT NULL)),
  CONSTRAINT model_key_unknown_alert_reason_ck
    CHECK (reason IN ('unknown_threshold_hold', 'unknown_reservation_shortfall')),
  CONSTRAINT model_key_unknown_alert_audience_ck
    CHECK ((key_scope = 'team' AND target_audience = 'workspace_admins')
           OR (key_scope = 'personal' AND target_audience = 'key_owner')),
  CONSTRAINT model_key_unknown_alert_shape_ck
    CHECK ((reason = 'unknown_threshold_hold' AND hold_id IS NOT NULL AND period_start IS NULL)
           OR (reason = 'unknown_reservation_shortfall' AND hold_id IS NULL AND period_start IS NOT NULL)),
  CONSTRAINT model_key_unknown_alert_dedup_ck
    CHECK (octet_length(dedup_key) BETWEEN 1 AND 200),
  CONSTRAINT model_key_unknown_alert_counts_ck
    CHECK (pending_unknown_count >= 0 AND unknown_reserved_micro_usd >= 0),
  CONSTRAINT model_key_unknown_alert_dedup_uq
    UNIQUE (workspace_id, dedup_key)
);

COMMENT ON TABLE public.model_key_unknown_alert IS
  '#7792 ADR-0147 증보 D2 5·6(로18-2-후속): 불명 4건 정지 알림과 묶인 불명 예약액 부족 첫 멈춤 알림의 중복 방지 이력. 키 원문·응답 본문 없음.';

CREATE INDEX IF NOT EXISTS model_key_unknown_alert_ws_created_idx
  ON public.model_key_unknown_alert (workspace_id, created_at DESC, id DESC);

-- ── 2. 무결성·권한 가드 트리거 (SECURITY INVOKER, FORCE RLS 준수) ─────────────

CREATE OR REPLACE FUNCTION public.model_key_unknown_hold_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by IS NOT NULL THEN
      RAISE EXCEPTION 'new model_key_unknown_hold must start unconfirmed (#7792)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.model_key_attempt a
       WHERE a.id = NEW.trigger_attempt_id
         AND a.workspace_id = NEW.workspace_id
         AND a.key_ref_id = NEW.key_ref_id
    ) THEN
      RAISE EXCEPTION 'model_key_unknown_hold trigger_attempt_id must match workspace and key (#7792)'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF NEW.requester_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.member m
       WHERE m.id = NEW.requester_member_id
         AND m.workspace_id = NEW.workspace_id
         AND m.kind = 'human'
    ) THEN
      RAISE EXCEPTION 'model_key_unknown_hold requester must be a human member of workspace (#7792)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.key_scope = 'personal' AND NOT EXISTS (
      SELECT 1 FROM public.personal_provider_link p
       WHERE p.id = NEW.key_ref_id
         AND p.workspace_id = NEW.workspace_id
         AND p.owner_member_id = NEW.owner_member_id
    ) THEN
      RAISE EXCEPTION 'model_key_unknown_hold personal owner must match personal_provider_link (#7792)'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: 식별·생성 열은 불변.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.key_ref_id IS DISTINCT FROM OLD.key_ref_id
     OR NEW.key_scope IS DISTINCT FROM OLD.key_scope
     OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id
     OR NEW.requester_member_id IS DISTINCT FROM OLD.requester_member_id
     OR NEW.trigger_attempt_id IS DISTINCT FROM OLD.trigger_attempt_id
     OR NEW.held_at IS DISTINCT FROM OLD.held_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'model_key_unknown_hold identity columns are immutable (#7792)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 확인 시각·확인자는 한 번만 쓰고 되돌릴 수 없어요.
  IF OLD.confirmed_at IS NOT NULL
     AND (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
          OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by) THEN
    RAISE EXCEPTION 'model_key_unknown_hold confirmation is write-once (#7792)'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    -- 팀 키: 같은 공간 활성 사람 주인·관리자. 개인 키: 같은 공간 활성 비게스트 사람 키 주인 본인.
    IF NOT EXISTS (
      SELECT 1
        FROM public.workspace_membership wm
        JOIN public.member m
          ON m.id = wm.member_id
         AND m.workspace_id = wm.workspace_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
       WHERE wm.workspace_id = NEW.workspace_id
         AND wm.member_id = NEW.confirmed_by
         AND CASE NEW.key_scope
               WHEN 'team' THEN wm.role IN ('owner', 'admin')
               ELSE wm.role IN ('owner', 'admin', 'member')
                    AND NEW.owner_member_id = NEW.confirmed_by
                    AND EXISTS (
                      SELECT 1 FROM public.personal_provider_link p
                       WHERE p.id = NEW.key_ref_id
                         AND p.workspace_id = NEW.workspace_id
                         AND p.owner_member_id = NEW.confirmed_by
                    )
             END
    ) THEN
      RAISE EXCEPTION 'model_key_unknown_hold confirmation requires authorized active human (#7792)'
        USING ERRCODE = '42501';
    END IF;

    -- 미결 불명이 아직 4건 이상이면 정지를 풀 수 없어요(unknown.rs · ADR-0147 389줄).
    IF (
      SELECT COUNT(*)
        FROM public.model_key_attempt a
       WHERE a.workspace_id = NEW.workspace_id
         AND a.key_ref_id = NEW.key_ref_id
         AND a.requester_member_id IS NOT DISTINCT FROM NEW.requester_member_id
         AND a.status = 'unknown'
    ) >= 4 THEN
      RAISE EXCEPTION 'model_key_unknown_hold cannot clear while 4 or more unknown attempts stay pending (#7792)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_unknown_hold_guard_trg ON public.model_key_unknown_hold;
CREATE TRIGGER model_key_unknown_hold_guard_trg
  BEFORE INSERT OR UPDATE ON public.model_key_unknown_hold
  FOR EACH ROW EXECUTE FUNCTION public.model_key_unknown_hold_guard();

-- ── 3. FORCE RLS + ws_isolation ──────────────────────────────────────────────

ALTER TABLE public.model_key_unknown_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_key_unknown_hold FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON public.model_key_unknown_hold;
CREATE POLICY ws_isolation ON public.model_key_unknown_hold
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE public.model_key_unknown_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_key_unknown_alert FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON public.model_key_unknown_alert;
CREATE POLICY ws_isolation ON public.model_key_unknown_alert
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ── 4. 워커 전용 정의자 함수 확장·신설 (momo_key_ledger_definer 소유) ──────────

-- 4a) model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid) 확장:
--     같은 키 advisory 잠금 안에서 미결 불명이 4건 이상이 되면 미확인 정지 행과
--     'unknown_threshold_hold' 알림 1건을 원자적으로 남기고, 이미 정지 중(3→4→4)이면
--     추가 정지·추가 알림 없이 끝내요.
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
  v_pending_count integer;
  v_owner_member_id uuid;
  v_hold_id uuid;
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
    -- 전환 경계·재호출 방어: 이미 unknown인 시도를 다시 읽을 때 미결 4건 이상인데
    -- 미확인 정지 행이 비어 있으면 같은 잠금 안에서 1건만 보강해요.
    SELECT COUNT(*)::integer
      INTO v_pending_count
      FROM public.model_key_attempt a
     WHERE a.workspace_id = v_ws
       AND a.key_ref_id = v_attempt.key_ref_id
       AND a.requester_member_id IS NOT DISTINCT FROM v_attempt.requester_member_id
       AND a.status = 'unknown';

    IF v_pending_count >= 4 THEN
      SELECT h.id
        INTO v_hold_id
        FROM public.model_key_unknown_hold h
       WHERE h.workspace_id = v_ws
         AND h.key_ref_id = v_attempt.key_ref_id
         AND h.requester_member_id IS NOT DISTINCT FROM v_attempt.requester_member_id
         AND h.confirmed_at IS NULL
       LIMIT 1;

      IF v_hold_id IS NULL THEN
        IF v_attempt.key_scope = 'personal' THEN
          SELECT p.owner_member_id
            INTO v_owner_member_id
            FROM public.personal_provider_link p
           WHERE p.id = v_attempt.key_ref_id
             AND p.workspace_id = v_ws;
        ELSE
          v_owner_member_id := NULL;
        END IF;

        IF v_attempt.key_scope = 'team' OR v_owner_member_id IS NOT NULL THEN
          INSERT INTO public.model_key_unknown_hold (
            workspace_id, key_ref_id, key_scope, owner_member_id,
            requester_member_id, trigger_attempt_id, held_at
          ) VALUES (
            v_ws, v_attempt.key_ref_id, v_attempt.key_scope, v_owner_member_id,
            v_attempt.requester_member_id, v_attempt.id, COALESCE(v_attempt.unknown_marked_at, v_now)
          )
          RETURNING id INTO v_hold_id;

          INSERT INTO public.model_key_unknown_alert (
            workspace_id, key_ref_id, key_scope, owner_member_id,
            requester_member_id, reason, target_audience, hold_id,
            period_start, dedup_key, pending_unknown_count, unknown_reserved_micro_usd
          ) VALUES (
            v_ws, v_attempt.key_ref_id, v_attempt.key_scope, v_owner_member_id,
            v_attempt.requester_member_id, 'unknown_threshold_hold',
            CASE WHEN v_attempt.key_scope = 'team' THEN 'workspace_admins' ELSE 'key_owner' END,
            v_hold_id, NULL, 'hold:' || v_hold_id::text,
            v_pending_count, COALESCE(v_unknown_reserved, 0)
          )
          ON CONFLICT (workspace_id, dedup_key) DO NOTHING;
        END IF;
      END IF;
    END IF;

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

  -- #7792: 같은 (공간, 키, 요청자)의 미결 불명이 4건 이상이 되면 영구 정지를 잠그고
  -- 정지 알림을 1건만 남겨요(이미 미확인 정지 중이면 3→4→4 추가 알림 0건).
  SELECT COUNT(*)::integer
    INTO v_pending_count
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.key_ref_id = v_attempt.key_ref_id
     AND a.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
     AND a.status = 'unknown';

  IF v_pending_count >= 4 THEN
    SELECT h.id
      INTO v_hold_id
      FROM public.model_key_unknown_hold h
     WHERE h.workspace_id = v_ws
       AND h.key_ref_id = v_attempt.key_ref_id
       AND h.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
       AND h.confirmed_at IS NULL
     LIMIT 1;

    IF v_hold_id IS NULL THEN
      IF v_attempt.key_scope = 'personal' THEN
        SELECT p.owner_member_id
          INTO v_owner_member_id
          FROM public.personal_provider_link p
         WHERE p.id = v_attempt.key_ref_id
           AND p.workspace_id = v_ws;
      ELSE
        v_owner_member_id := NULL;
      END IF;

      IF v_attempt.key_scope = 'team' OR v_owner_member_id IS NOT NULL THEN
        INSERT INTO public.model_key_unknown_hold (
          workspace_id, key_ref_id, key_scope, owner_member_id,
          requester_member_id, trigger_attempt_id, held_at
        ) VALUES (
          v_ws, v_attempt.key_ref_id, v_attempt.key_scope, v_owner_member_id,
          p_requester_member_id, v_attempt.id, v_now
        )
        RETURNING id INTO v_hold_id;

        INSERT INTO public.model_key_unknown_alert (
          workspace_id, key_ref_id, key_scope, owner_member_id,
          requester_member_id, reason, target_audience, hold_id,
          period_start, dedup_key, pending_unknown_count, unknown_reserved_micro_usd
        ) VALUES (
          v_ws, v_attempt.key_ref_id, v_attempt.key_scope, v_owner_member_id,
          p_requester_member_id, 'unknown_threshold_hold',
          CASE WHEN v_attempt.key_scope = 'team' THEN 'workspace_admins' ELSE 'key_owner' END,
          v_hold_id, NULL, 'hold:' || v_hold_id::text,
          v_pending_count, v_unknown_reserved
        )
        ON CONFLICT (workspace_id, dedup_key) DO NOTHING;
      END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT
    'marked_unknown'::text, v_attempt.id, v_attempt.period_start, v_attempt.period_end,
    v_confirmed, v_active_reserved, v_unknown_reserved, v_now;
END $$;

ALTER FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid) FROM PUBLIC;

-- 4b) 워커용 영구 정지 포함 불명 상태 조회 함수
CREATE OR REPLACE FUNCTION public.model_key_ledger_unknown_hold_state(
  p_workspace_id uuid,
  p_key_ref_id uuid,
  p_requester_member_id uuid
)
RETURNS TABLE (
  pending_unknown_count integer,
  last_unknown_at timestamptz,
  confirmation_hold boolean,
  active_hold_id uuid,
  held_at timestamptz,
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
  v_pending integer;
  v_last timestamptz;
  v_hold_id uuid;
  v_held_at timestamptz;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_unknown_hold_state: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_key_ref_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_unknown_hold_state: key_ref_id is required'
      USING ERRCODE = '22004';
  END IF;

  SELECT
    COALESCE(COUNT(*) FILTER (WHERE a.status = 'unknown'), 0)::integer,
    MAX(a.unknown_marked_at)
    INTO v_pending, v_last
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.key_ref_id = p_key_ref_id
     AND a.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
     AND a.unknown_marked_at IS NOT NULL;

  SELECT h.id, h.held_at
    INTO v_hold_id, v_held_at
    FROM public.model_key_unknown_hold h
   WHERE h.workspace_id = v_ws
     AND h.key_ref_id = p_key_ref_id
     AND h.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
     AND h.confirmed_at IS NULL
   LIMIT 1;

  RETURN QUERY SELECT
    COALESCE(v_pending, 0),
    v_last,
    (v_hold_id IS NOT NULL OR COALESCE(v_pending, 0) >= 4),
    v_hold_id,
    v_held_at,
    pg_catalog.now();
END $$;

COMMENT ON FUNCTION public.model_key_ledger_unknown_hold_state(uuid, uuid, uuid) IS
  '#7792 ADR-0147 증보 D2 5(로18-2-후속): 워커가 (공간, 키, 요청자)별 미결 불명 건수·마지막 시각·영구 확인 정지 상태를 읽어요. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_unknown_hold_state(uuid, uuid, uuid)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_unknown_hold_state(uuid, uuid, uuid) FROM PUBLIC;

-- 4c) 워커용 불명 예약액 부족 첫 멈춤 알림 기록 함수(4건 정지 알림과 별도로 1회 중복 방지)
CREATE OR REPLACE FUNCTION public.model_key_ledger_record_shortfall_alert(
  p_workspace_id uuid,
  p_key_ref_id uuid,
  p_key_scope text,
  p_owner_member_id uuid,
  p_requester_member_id uuid,
  p_period_start timestamptz,
  p_unknown_reserved_micro_usd bigint
)
RETURNS TABLE (
  outcome text,
  alert_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_actual_unknown_reserved bigint;
  v_pending_count integer;
  v_dedup_key text;
  v_alert_id uuid;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_key_ref_id IS NULL OR p_period_start IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: key_ref_id and period_start are required'
      USING ERRCODE = '22004';
  END IF;
  IF p_key_scope NOT IN ('team', 'personal') THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: invalid key_scope'
      USING ERRCODE = '23514';
  END IF;
  IF (p_key_scope = 'team' AND p_owner_member_id IS NOT NULL)
     OR (p_key_scope = 'personal' AND p_owner_member_id IS NULL) THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: key_scope and owner_member_id mismatch'
      USING ERRCODE = '23514';
  END IF;
  IF p_unknown_reserved_micro_usd IS NULL OR p_unknown_reserved_micro_usd <= 0 THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: unknown_reserved_micro_usd must be positive'
      USING ERRCODE = '23514';
  END IF;
  IF p_requester_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.id = p_requester_member_id
       AND m.workspace_id = v_ws
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: requester must be a human member of workspace'
      USING ERRCODE = '23503';
  END IF;
  IF p_key_scope = 'personal' AND NOT EXISTS (
    SELECT 1 FROM public.personal_provider_link p
     WHERE p.id = p_key_ref_id
       AND p.workspace_id = v_ws
       AND p.owner_member_id = p_owner_member_id
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: personal key owner mismatch'
      USING ERRCODE = '23503';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ref:' || v_ws::text || ':' || p_key_ref_id::text, 0)
  );

  SELECT b.unknown_reserved_micro_usd
    INTO v_actual_unknown_reserved
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = p_key_ref_id
     AND b.period_start = p_period_start;

  IF COALESCE(v_actual_unknown_reserved, 0) <= 0 THEN
    RAISE EXCEPTION 'model_key_ledger_record_shortfall_alert: no bound unknown reservation in period'
      USING ERRCODE = '55000';
  END IF;

  SELECT COALESCE(COUNT(*), 0)::integer
    INTO v_pending_count
    FROM public.model_key_attempt a
   WHERE a.workspace_id = v_ws
     AND a.key_ref_id = p_key_ref_id
     AND a.requester_member_id IS NOT DISTINCT FROM p_requester_member_id
     AND a.status = 'unknown';

  v_dedup_key := 'shortfall:' || p_key_ref_id::text || ':'
    || COALESCE(p_requester_member_id::text, 'workspace') || ':'
    || pg_catalog.floor(EXTRACT(EPOCH FROM p_period_start))::bigint::text;

  INSERT INTO public.model_key_unknown_alert (
    workspace_id, key_ref_id, key_scope, owner_member_id,
    requester_member_id, reason, target_audience, hold_id,
    period_start, dedup_key, pending_unknown_count, unknown_reserved_micro_usd
  ) VALUES (
    v_ws, p_key_ref_id, p_key_scope, p_owner_member_id,
    p_requester_member_id, 'unknown_reservation_shortfall',
    CASE WHEN p_key_scope = 'team' THEN 'workspace_admins' ELSE 'key_owner' END,
    NULL, p_period_start, v_dedup_key,
    v_pending_count, v_actual_unknown_reserved
  )
  ON CONFLICT (workspace_id, dedup_key) DO NOTHING
  RETURNING id INTO v_alert_id;

  IF v_alert_id IS NOT NULL THEN
    RETURN QUERY SELECT 'recorded'::text, v_alert_id;
    RETURN;
  END IF;

  SELECT al.id
    INTO v_alert_id
    FROM public.model_key_unknown_alert al
   WHERE al.workspace_id = v_ws
     AND al.dedup_key = v_dedup_key;

  RETURN QUERY SELECT 'already_recorded'::text, v_alert_id;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_record_shortfall_alert(uuid, uuid, text, uuid, uuid, timestamptz, bigint) IS
  '#7792 ADR-0147 증보 D2 6(로18-2-후속): 묶인 불명 예약액 부족으로 처음 멈출 때 기간·요청자·키당 1건만 알림 이력을 남겨요. EXECUTE는 momo_key_ledger_worker에만.';

ALTER FUNCTION public.model_key_ledger_record_shortfall_alert(uuid, uuid, text, uuid, uuid, timestamptz, bigint)
  OWNER TO momo_key_ledger_definer;
REVOKE ALL ON FUNCTION public.model_key_ledger_record_shortfall_alert(uuid, uuid, text, uuid, uuid, timestamptz, bigint) FROM PUBLIC;

-- ── 4d. 적용 전 기존 미결 불명 4건 이상 조합 1회 이관 (멱등 · 전환 경합 차단) ────
-- scripts/migrate.sh는 --single-transaction으로 실행돼요.
-- 위 4a에서 새 model_key_ledger_mark_unknown을 교체한 뒤 model_key_attempt에 EXCLUSIVE 잠금을
-- 잡아 진행 중인 옛 mark_unknown/close_unknown 쓰기를 모두 마감하고, 커밋 전까지 새 쓰기를 막은
-- 상태에서 이미 status='unknown'이 4건 이상인 (workspace, key_ref_id, requester_member_id)
-- 조합을 1회만 model_key_unknown_hold + model_key_unknown_alert('unknown_threshold_hold')로
-- 이관해요(재실행 시 미확인 정지 행이 이미 있으면 0건 추가).
-- BACKFILL_START model-key-unknown-hold
DO $$
DECLARE
  v_prior_rls        text := pg_catalog.current_setting('row_security');
  v_prior_ws         text := pg_catalog.current_setting('app.workspace_id', true);
  v_workspace_ids    uuid[];
  v_ws_id            uuid;
  v_grp              RECORD;
  v_owner_member_id  uuid;
  v_unknown_reserved bigint;
  v_hold_id          uuid;
BEGIN
  LOCK TABLE public.model_key_attempt IN EXCLUSIVE MODE;

  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT COALESCE(pg_catalog.array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_workspace_ids
    FROM public.workspace w;
  PERFORM pg_catalog.set_config('row_security', v_prior_rls, true);

  IF pg_catalog.cardinality(v_workspace_ids) > 0 THEN
    FOREACH v_ws_id IN ARRAY v_workspace_ids LOOP
      PERFORM pg_catalog.set_config('app.workspace_id', v_ws_id::text, true);

      FOR v_grp IN
        WITH ranked AS (
          SELECT
            a.id,
            a.key_ref_id,
            a.key_scope,
            a.requester_member_id,
            a.period_start,
            COALESCE(a.unknown_marked_at, a.updated_at, a.created_at) AS marked_at,
            ROW_NUMBER() OVER (
              PARTITION BY a.key_ref_id, a.requester_member_id
              ORDER BY COALESCE(a.unknown_marked_at, a.updated_at, a.created_at) ASC, a.id ASC
            ) AS rn,
            COUNT(*) OVER (
              PARTITION BY a.key_ref_id, a.requester_member_id
            )::integer AS pending_count
          FROM public.model_key_attempt a
          WHERE a.workspace_id = v_ws_id
            AND a.status = 'unknown'
        )
        SELECT
          r.id AS trigger_attempt_id,
          r.key_ref_id,
          r.key_scope,
          r.requester_member_id,
          r.period_start,
          r.marked_at AS held_at,
          r.pending_count
        FROM ranked r
        WHERE r.pending_count >= 4
          AND r.rn = 4
          AND NOT EXISTS (
            SELECT 1
              FROM public.model_key_unknown_hold h
             WHERE h.workspace_id = v_ws_id
               AND h.key_ref_id = r.key_ref_id
               AND h.requester_member_id IS NOT DISTINCT FROM r.requester_member_id
               AND h.confirmed_at IS NULL
          )
        ORDER BY r.key_ref_id, r.requester_member_id NULLS FIRST
      LOOP
        IF v_grp.key_scope = 'personal' THEN
          SELECT p.owner_member_id
            INTO v_owner_member_id
            FROM public.personal_provider_link p
           WHERE p.id = v_grp.key_ref_id
             AND p.workspace_id = v_ws_id;
          CONTINUE WHEN v_owner_member_id IS NULL;
        ELSE
          v_owner_member_id := NULL;
        END IF;

        IF v_grp.requester_member_id IS NOT NULL AND NOT EXISTS (
          SELECT 1
            FROM public.member m
           WHERE m.id = v_grp.requester_member_id
             AND m.workspace_id = v_ws_id
             AND m.kind = 'human'
        ) THEN
          CONTINUE;
        END IF;

        SELECT COALESCE(b.unknown_reserved_micro_usd, 0)
          INTO v_unknown_reserved
          FROM public.model_key_period_balance b
         WHERE b.workspace_id = v_ws_id
           AND b.key_ref_id = v_grp.key_ref_id
           AND b.period_start = v_grp.period_start;
        v_unknown_reserved := COALESCE(v_unknown_reserved, 0);

        INSERT INTO public.model_key_unknown_hold (
          workspace_id, key_ref_id, key_scope, owner_member_id,
          requester_member_id, trigger_attempt_id, held_at
        ) VALUES (
          v_ws_id, v_grp.key_ref_id, v_grp.key_scope, v_owner_member_id,
          v_grp.requester_member_id, v_grp.trigger_attempt_id, v_grp.held_at
        )
        RETURNING id INTO v_hold_id;

        INSERT INTO public.model_key_unknown_alert (
          workspace_id, key_ref_id, key_scope, owner_member_id,
          requester_member_id, reason, target_audience, hold_id,
          period_start, dedup_key, pending_unknown_count, unknown_reserved_micro_usd
        ) VALUES (
          v_ws_id, v_grp.key_ref_id, v_grp.key_scope, v_owner_member_id,
          v_grp.requester_member_id, 'unknown_threshold_hold',
          CASE WHEN v_grp.key_scope = 'team' THEN 'workspace_admins' ELSE 'key_owner' END,
          v_hold_id, NULL, 'hold:' || v_hold_id::text,
          v_grp.pending_count, v_unknown_reserved
        )
        ON CONFLICT (workspace_id, dedup_key) DO NOTHING;
      END LOOP;
    END LOOP;
  END IF;

  PERFORM pg_catalog.set_config('app.workspace_id', COALESCE(v_prior_ws, ''), true);
END $$;
-- BACKFILL_END model-key-unknown-hold

-- ── 5. 역할 잠금 블록 ────────────────────────────────────────────────────────

-- BEGIN model-key-unknown-hold-lockdown (#7792; ADR-0147 증보 D2 5·6 · ADR-0228 D3 로18-2-후속).
-- Identical in 300_model_key_unknown_hold.sql, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Both new ledger tables stay sealed from every
-- BYPASSRLS role and PUBLIC; momo_app holds SELECT/UPDATE on model_key_unknown_hold and SELECT
-- only on model_key_unknown_alert (no INSERT/DELETE); momo_key_ledger_definer holds narrow table
-- access for the worker-only SECURITY DEFINER functions (EXECUTE exclusively to
-- momo_key_ledger_worker). Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  f text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_key_ref_definer'
  ];
  worker_fns text[] := ARRAY[
    'public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)',
    'public.model_key_ledger_unknown_hold_state(uuid, uuid, uuid)',
    'public.model_key_ledger_record_shortfall_alert(uuid, uuid, text, uuid, uuid, timestamptz, bigint)'
  ];
BEGIN
  FOREACH t IN ARRAY ARRAY['model_key_unknown_hold', 'model_key_unknown_alert'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'model_key_unknown_hold' THEN ARRAY['SELECT', 'UPDATE']
        WHEN r = 'momo_app' AND t = 'model_key_unknown_alert' THEN ARRAY['SELECT']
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
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      IF t = 'model_key_unknown_hold' THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO momo_key_ledger_definer', t);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO momo_key_ledger_definer', t);
      END IF;
    END IF;
  END LOOP;

  FOREACH f IN ARRAY worker_fns LOOP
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
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_key_ledger_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
    END LOOP;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-key-unknown-hold-lockdown
