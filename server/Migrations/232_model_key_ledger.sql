-- 키마다 금액 한도 · 월 기간 잔액 · 시도 장부 표와 워커 전용 장부 함수 · 팀 키 참조 확인 함수 · 역할 잠금 (#6510)
-- =============================================================================
-- server/Migrations/*_model_key_ledger.sql — #6510 (ADR-0147 증보 2026-12-02 D1·D2 · 로18 ①,
-- ADR-0228 D3 「발급과 장부의 최소 기록」·「보내기 전」·「응답 뒤」)
--
-- 키마다 고른 금액 한도(정수 micro-USD, 0원과 한도 없음 구별, 순번과 독립된 key_ref_id)와
-- 공간 시간대 기준 월 기간 잔액, 그리고 모델 호출 시도 장부를 저장해요.
--
-- 세 표(모두 workspace_id + ENABLE/FORCE ROW LEVEL SECURITY + ws_isolation):
--   1. model_key_limit           — 키 참조별 선택 한도(NULL = 없음, 0..=1e12 micro-USD)와 기간 시간대.
--   2. model_key_period_balance  — 키 참조별 기간 확정액·진행 중 예약액·불명 예약액(② 조각 준비)·
--                                  단가 미상 시도 건수. 열린 기간의 [period_start, period_end)는 불변.
--   3. model_key_attempt         — 시도 장부(공간·작업·호출 차례·시도 번호·중복 방지 번호·키 참조·
--                                  모델·단가표 판·기간·최대 예약액·실제 사용액·상태·시각).
--
-- 권한·격리 경계 (ADR-0147 증보 D1, #6510 AC8):
--   * 기존 BYPASSRLS 워커 역할(momo_worker)과 relay/notifier/platform_admin/helper_read/memory에는
--     세 표의 직접 읽기·쓰기 권한을 일절 주지 않아요(model-key-ledger-lockdown 블록).
--   * 대신 워커는 거래 안에서 `SET LOCAL ROLE momo_key_ledger_worker` + `SET LOCAL app.workspace_id`
--     후 작업(agent_run)과 시도에 묶인 좁은 SECURITY DEFINER 함수 넷만 호출해요.
--   * 장부 정의자 역할 `momo_key_ledger_definer`는 NOLOGIN NOSUPERUSER NOBYPASSRLS라 FORCE RLS가
--     함수 안에서도 그대로 작동하고, 매 쓰기마다 app.workspace_id와 agent_run.workspace_id를 대조해요.
--   * 팀 키 참조 확인 전용 역할 `momo_key_ref_definer`(NOLOGIN NOSUPERUSER NOBYPASSRLS)는
--     `provider_link(id, credential_id)`와 `provider_link_chain(id, enabled)`의 열 단위 SELECT만 갖고
--     비밀 열과 모든 쓰기 권한은 0이에요. `model_key_team_ref_exists(uuid, boolean)`가 불리언만
--     돌려주며 PUBLIC EXECUTE를 회수하고 `momo_app`에만 EXECUTE를 줘서, 공간 관리자 거래에서
--     운영자용 세션 값(`app.provider_link_admin`)을 켜지 않아요.
--   * API 역할 `momo_app`(NOBYPASSRLS)은 `model_key_limit`의 SELECT/INSERT/UPDATE와
--     `model_key_period_balance`·`model_key_attempt`의 SELECT, 그리고 `model_key_team_ref_exists`의
--     EXECUTE만 갖고, 워커 SECURITY DEFINER 함수의 EXECUTE 권한은 갖지 않아요.
--   * 키 원문·암호문·지문 컬럼은 세 표와 함수 어디에도 없어요.
--
-- schema_v0.sql 과 기존 migration 은 건드리지 않아요.
-- =============================================================================

-- ── 1. 최소 권한 역할 (정의자 둘 · 워커 호출용; 모두 NOLOGIN NOSUPERUSER NOBYPASSRLS) ──
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
    CREATE ROLE momo_key_ledger_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_worker') THEN
    CREATE ROLE momo_key_ledger_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
    CREATE ROLE momo_key_ref_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

ALTER ROLE momo_key_ledger_definer
  WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE momo_key_ledger_worker
  WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE momo_key_ref_definer
  WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

REVOKE CREATE ON SCHEMA public FROM momo_key_ledger_definer, momo_key_ledger_worker, momo_key_ref_definer;
GRANT USAGE ON SCHEMA public TO momo_key_ledger_definer, momo_key_ledger_worker, momo_key_ref_definer;

-- ── 1b. 팀 키 참조 존재 확인 전용 정의자 권한 · 좁은 SELECT 정책 · 함수 ───────────
-- 운영자용 세션 값(app.provider_link_admin)은 설치 운영자 거래에서만 켜요.
-- 조회 전용 역할 momo_key_ref_definer 는 provider_link(id, credential_id) 와
-- provider_link_chain(id, enabled) 의 열 단위 SELECT 만 갖고, 비밀 열과 모든 쓰기 권한은 0이에요.
REVOKE ALL ON TABLE public.provider_link FROM momo_key_ref_definer;
GRANT SELECT (id, credential_id) ON TABLE public.provider_link TO momo_key_ref_definer;
DROP POLICY IF EXISTS provider_link_key_ref_read ON public.provider_link;
CREATE POLICY provider_link_key_ref_read ON public.provider_link
  FOR SELECT TO momo_key_ref_definer
  USING (true);

REVOKE ALL ON TABLE public.provider_link_chain FROM momo_key_ref_definer;
GRANT SELECT (id, enabled) ON TABLE public.provider_link_chain TO momo_key_ref_definer;
DROP POLICY IF EXISTS provider_link_chain_key_ref_read ON public.provider_link_chain;
CREATE POLICY provider_link_chain_key_ref_read ON public.provider_link_chain
  FOR SELECT TO momo_key_ref_definer
  USING (true);

CREATE OR REPLACE FUNCTION public.model_key_team_ref_exists(
  p_key_ref_id uuid,
  p_require_enabled boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_require_enabled boolean := COALESCE(p_require_enabled, true);
BEGIN
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text), false) THEN
    RAISE EXCEPTION 'model_key_team_ref_exists: only the API role may check team key references'
      USING ERRCODE = '42501';
  END IF;
  IF p_key_ref_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM public.provider_link pl
     WHERE pl.id = true
       AND pl.credential_id = p_key_ref_id
  ) OR EXISTS (
    SELECT 1
      FROM public.provider_link_chain plc
     WHERE plc.id = p_key_ref_id
       AND (NOT v_require_enabled OR plc.enabled = true)
  );
END $$;

COMMENT ON FUNCTION public.model_key_team_ref_exists(uuid, boolean) IS
  '#6510: 설치 팀 키 참조(provider_link.credential_id / provider_link_chain.id)의 존재 여부를 불리언으로만 확인해요. 운영자 세션 값을 켜지 않고 비밀 열을 읽지 않아요.';

GRANT CREATE ON SCHEMA public TO momo_key_ref_definer;
ALTER FUNCTION public.model_key_team_ref_exists(uuid, boolean) OWNER TO momo_key_ref_definer;
REVOKE CREATE ON SCHEMA public FROM momo_key_ref_definer;
REVOKE ALL ON FUNCTION public.model_key_team_ref_exists(uuid, boolean) FROM PUBLIC;

-- ── 2. 표 정의 ────────────────────────────────────────────────────────────────

-- 2a) 키 참조(순번과 독립)별 선택 한도와 기간 시간대
CREATE TABLE IF NOT EXISTS model_key_limit (
  workspace_id             uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  key_ref_id               uuid NOT NULL,
  key_scope                text NOT NULL,
  owner_member_id          uuid REFERENCES member(id) ON DELETE CASCADE,
  -- NULL = 한도 없음; 0 = 0원 한도 (서로 다른 값). 최대 1,000,000 USD = 1,000,000,000,000 micro-USD.
  optional_limit_micro_usd bigint,
  period_tz                text NOT NULL DEFAULT 'UTC',
  limit_version            bigint NOT NULL DEFAULT 1,
  updated_by               uuid REFERENCES member(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key_ref_id),
  CONSTRAINT model_key_limit_scope_ck
    CHECK (key_scope IN ('team', 'personal')),
  CONSTRAINT model_key_limit_owner_ck
    CHECK ((key_scope = 'team' AND owner_member_id IS NULL)
           OR (key_scope = 'personal' AND owner_member_id IS NOT NULL)),
  CONSTRAINT model_key_limit_amount_ck
    CHECK (optional_limit_micro_usd IS NULL
           OR (optional_limit_micro_usd >= 0 AND optional_limit_micro_usd <= 1000000000000)),
  CONSTRAINT model_key_limit_tz_ck
    CHECK (length(btrim(period_tz)) BETWEEN 1 AND 64),
  CONSTRAINT model_key_limit_version_ck
    CHECK (limit_version >= 1)
);

COMMENT ON TABLE model_key_limit IS
  '#6510 ADR-0147 증보 D1·D2(로18 ①): 순번과 독립된 key_ref_id별 선택 금액 한도(정수 micro-USD, NULL=없음 vs 0)와 공간 기간 시간대. 키 원문·지문 없음.';

CREATE INDEX IF NOT EXISTS model_key_limit_ws_scope_idx
  ON model_key_limit (workspace_id, key_scope, owner_member_id);

CREATE OR REPLACE FUNCTION model_key_limit_guard()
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

  -- 실제 키 기록 없이는 한도 행이 생길 수 없어요(팀 키는 좁은 조회 정의자 함수, 개인 키는 개인 키 표 대조).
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

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_limit_guard_trg ON model_key_limit;
CREATE TRIGGER model_key_limit_guard_trg
  BEFORE INSERT OR UPDATE
  ON model_key_limit
  FOR EACH ROW EXECUTE FUNCTION model_key_limit_guard();

-- 2b) 키 참조별 기간 확정액·예약액 잔액 (열린 기간의 시작·끝은 불변)
CREATE TABLE IF NOT EXISTS model_key_period_balance (
  workspace_id               uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  key_ref_id                 uuid NOT NULL,
  period_tz                  text NOT NULL,
  period_start               timestamptz NOT NULL,
  period_end                 timestamptz NOT NULL,
  confirmed_spent_micro_usd  bigint NOT NULL DEFAULT 0,
  active_reserved_micro_usd  bigint NOT NULL DEFAULT 0,
  unknown_reserved_micro_usd bigint NOT NULL DEFAULT 0,
  unpriced_attempt_count     integer NOT NULL DEFAULT 0,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key_ref_id, period_start),
  CONSTRAINT model_key_period_balance_tz_ck
    CHECK (length(btrim(period_tz)) BETWEEN 1 AND 64),
  CONSTRAINT model_key_period_balance_span_ck
    CHECK (period_end > period_start),
  CONSTRAINT model_key_period_balance_nonneg_ck
    CHECK (confirmed_spent_micro_usd >= 0
           AND active_reserved_micro_usd >= 0
           AND unknown_reserved_micro_usd >= 0
           AND unpriced_attempt_count >= 0)
);

COMMENT ON TABLE model_key_period_balance IS
  '#6510 ADR-0147 증보 D2(로18 ①): 이 공간에서 기록한 키 참조별 월 기간 확정액·예약액(정수 micro-USD). 외부 사용액 포함 실제 공급자 잔액이 아님.';

CREATE INDEX IF NOT EXISTS model_key_period_balance_open_idx
  ON model_key_period_balance (workspace_id, key_ref_id, period_start DESC);

CREATE OR REPLACE FUNCTION model_key_period_balance_span_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.key_ref_id IS DISTINCT FROM OLD.key_ref_id
     OR NEW.period_tz IS DISTINCT FROM OLD.period_tz
     OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.period_end IS DISTINCT FROM OLD.period_end THEN
    RAISE EXCEPTION 'model_key_period_balance open period bounds cannot change (ADR-0228 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_period_balance_span_trg ON model_key_period_balance;
CREATE TRIGGER model_key_period_balance_span_trg
  BEFORE UPDATE ON model_key_period_balance
  FOR EACH ROW EXECUTE FUNCTION model_key_period_balance_span_immutable();

-- 2c) 시도 장부 (공간·작업·호출 차례·시도 번호·중복 방지 번호·키 참조·모델·단가표 판·기간·최대 예약액·실제 사용액·상태·시각)
CREATE TABLE IF NOT EXISTS model_key_attempt (
  id                              uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  run_id                          uuid NOT NULL REFERENCES agent_run(id) ON DELETE CASCADE,
  call_seq                        integer NOT NULL,
  attempt_no                      integer NOT NULL,
  idempotency_key                 text NOT NULL,
  settlement_idempotency_key      text,
  key_ref_id                      uuid NOT NULL,
  key_scope                       text NOT NULL,
  model                           text NOT NULL,
  pricing_version                 text,
  pricing_row_id                  uuid REFERENCES model_pricing(id) ON DELETE SET NULL,
  input_pico_usd_per_token        bigint,
  output_pico_usd_per_token       bigint,
  cache_write_pico_usd_per_token  bigint,
  cache_read_pico_usd_per_token   bigint,
  reasoning_pico_usd_per_token    bigint,
  applied_limit_version           bigint,
  applied_limit_micro_usd         bigint,
  period_tz                       text NOT NULL,
  period_start                    timestamptz NOT NULL,
  period_end                      timestamptz NOT NULL,
  max_output_tokens               integer NOT NULL DEFAULT 0,
  cost_state                      text NOT NULL,
  max_reserved_micro_usd          bigint,
  actual_cost_micro_usd           bigint,
  overage_micro_usd               bigint NOT NULL DEFAULT 0,
  prompt_tokens                   integer,
  completion_tokens               integer,
  cache_write_tokens              integer,
  cached_tokens                   integer,
  reasoning_tokens                integer,
  tool_cost_micro_usd             bigint,
  status                          text NOT NULL,
  reserved_at                     timestamptz NOT NULL DEFAULT now(),
  settled_at                      timestamptz,
  released_at                     timestamptz,
  created_at                      timestamptz NOT NULL DEFAULT now(),
  updated_at                      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_key_attempt_period_fk
    FOREIGN KEY (workspace_id, key_ref_id, period_start)
    REFERENCES model_key_period_balance (workspace_id, key_ref_id, period_start)
    ON DELETE CASCADE,
  CONSTRAINT model_key_attempt_slot_uniq
    UNIQUE (workspace_id, run_id, call_seq, attempt_no),
  CONSTRAINT model_key_attempt_idem_uniq
    UNIQUE (workspace_id, idempotency_key),
  CONSTRAINT model_key_attempt_call_seq_ck CHECK (call_seq >= 1),
  CONSTRAINT model_key_attempt_attempt_no_ck CHECK (attempt_no >= 1),
  CONSTRAINT model_key_attempt_idem_ck CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 256),
  CONSTRAINT model_key_attempt_settle_idem_ck
    CHECK (settlement_idempotency_key IS NULL OR length(btrim(settlement_idempotency_key)) BETWEEN 1 AND 256),
  CONSTRAINT model_key_attempt_scope_ck CHECK (key_scope IN ('team', 'personal')),
  CONSTRAINT model_key_attempt_model_ck CHECK (length(btrim(model)) BETWEEN 1 AND 256),
  CONSTRAINT model_key_attempt_pricing_ver_ck
    CHECK (pricing_version IS NULL OR length(btrim(pricing_version)) BETWEEN 1 AND 256),
  CONSTRAINT model_key_attempt_rates_nonneg_ck
    CHECK ((input_pico_usd_per_token IS NULL OR input_pico_usd_per_token >= 0)
           AND (output_pico_usd_per_token IS NULL OR output_pico_usd_per_token >= 0)
           AND (cache_write_pico_usd_per_token IS NULL OR cache_write_pico_usd_per_token >= 0)
           AND (cache_read_pico_usd_per_token IS NULL OR cache_read_pico_usd_per_token >= 0)
           AND (reasoning_pico_usd_per_token IS NULL OR reasoning_pico_usd_per_token >= 0)),
  CONSTRAINT model_key_attempt_applied_limit_ck
    CHECK ((applied_limit_version IS NULL OR applied_limit_version >= 1)
           AND (applied_limit_micro_usd IS NULL
                OR (applied_limit_micro_usd >= 0 AND applied_limit_micro_usd <= 1000000000000))),
  CONSTRAINT model_key_attempt_period_tz_ck CHECK (length(btrim(period_tz)) BETWEEN 1 AND 64),
  CONSTRAINT model_key_attempt_span_ck CHECK (period_end > period_start),
  CONSTRAINT model_key_attempt_max_out_ck CHECK (max_output_tokens >= 0),
  CONSTRAINT model_key_attempt_amounts_nonneg_ck
    CHECK ((max_reserved_micro_usd IS NULL OR max_reserved_micro_usd >= 0)
           AND (actual_cost_micro_usd IS NULL OR actual_cost_micro_usd >= 0)
           AND overage_micro_usd >= 0
           AND (prompt_tokens IS NULL OR prompt_tokens >= 0)
           AND (completion_tokens IS NULL OR completion_tokens >= 0)
           AND (cache_write_tokens IS NULL OR cache_write_tokens >= 0)
           AND (cached_tokens IS NULL OR cached_tokens >= 0)
           AND (reasoning_tokens IS NULL OR reasoning_tokens >= 0)
           AND (tool_cost_micro_usd IS NULL OR tool_cost_micro_usd >= 0)),
  CONSTRAINT model_key_attempt_cost_state_ck
    CHECK (
      (cost_state = 'priced'
        AND pricing_version IS NOT NULL
        AND input_pico_usd_per_token IS NOT NULL
        AND output_pico_usd_per_token IS NOT NULL
        AND cache_write_pico_usd_per_token IS NOT NULL
        AND cache_read_pico_usd_per_token IS NOT NULL
        AND max_reserved_micro_usd IS NOT NULL
        AND (status <> 'settled' OR actual_cost_micro_usd IS NOT NULL))
      OR
      (cost_state = 'unknown_unpriced'
        AND key_scope = 'personal'
        AND pricing_version IS NULL
        AND max_reserved_micro_usd IS NULL
        AND actual_cost_micro_usd IS NULL
        AND overage_micro_usd = 0
        AND applied_limit_micro_usd IS NULL)
    ),
  CONSTRAINT model_key_attempt_status_ck
    CHECK (status IN ('reserved', 'settled', 'released', 'unknown')),
  CONSTRAINT model_key_attempt_status_ts_ck
    CHECK ((status = 'settled') = (settled_at IS NOT NULL)
           AND (status = 'released') = (released_at IS NOT NULL)
           AND NOT (settled_at IS NOT NULL AND released_at IS NOT NULL))
);

COMMENT ON TABLE model_key_attempt IS
  '#6510 ADR-0147 증보 D2(로18 ①): 모델 호출 시도 장부. 작업(agent_run)과 시도에 묶인 예약·정산 기록. 키 원문·지문 없음.';

CREATE UNIQUE INDEX IF NOT EXISTS model_key_attempt_settle_idem_uniq
  ON model_key_attempt (workspace_id, settlement_idempotency_key)
  WHERE settlement_idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS model_key_attempt_run_idx
  ON model_key_attempt (workspace_id, run_id, call_seq, attempt_no);

CREATE INDEX IF NOT EXISTS model_key_attempt_key_period_idx
  ON model_key_attempt (workspace_id, key_ref_id, period_start, reserved_at DESC);

CREATE OR REPLACE FUNCTION model_key_attempt_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- 매 쓰기마다 작업(agent_run)의 공간과 행의 공간을 대조해요.
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = NEW.run_id
       AND r.workspace_id = NEW.workspace_id
  ) THEN
    RAISE EXCEPTION 'model_key_attempt run_id must belong to the same workspace (#6510)'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.run_id IS DISTINCT FROM OLD.run_id
       OR NEW.call_seq IS DISTINCT FROM OLD.call_seq
       OR NEW.attempt_no IS DISTINCT FROM OLD.attempt_no
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.key_ref_id IS DISTINCT FROM OLD.key_ref_id
       OR NEW.key_scope IS DISTINCT FROM OLD.key_scope
       OR NEW.model IS DISTINCT FROM OLD.model
       OR NEW.pricing_version IS DISTINCT FROM OLD.pricing_version
       OR NEW.input_pico_usd_per_token IS DISTINCT FROM OLD.input_pico_usd_per_token
       OR NEW.output_pico_usd_per_token IS DISTINCT FROM OLD.output_pico_usd_per_token
       OR NEW.cache_write_pico_usd_per_token IS DISTINCT FROM OLD.cache_write_pico_usd_per_token
       OR NEW.cache_read_pico_usd_per_token IS DISTINCT FROM OLD.cache_read_pico_usd_per_token
       OR NEW.reasoning_pico_usd_per_token IS DISTINCT FROM OLD.reasoning_pico_usd_per_token
       OR NEW.period_tz IS DISTINCT FROM OLD.period_tz
       OR NEW.period_start IS DISTINCT FROM OLD.period_start
       OR NEW.period_end IS DISTINCT FROM OLD.period_end
       OR NEW.cost_state IS DISTINCT FROM OLD.cost_state
       OR NEW.max_reserved_micro_usd IS DISTINCT FROM OLD.max_reserved_micro_usd
       OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at THEN
      RAISE EXCEPTION 'model_key_attempt core reservation fields are immutable (#6510)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status IN ('settled', 'released') THEN
      RAISE EXCEPTION 'model_key_attempt terminal state (%) cannot be modified (#6510)', OLD.status
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS model_key_attempt_guard_trg ON model_key_attempt;
CREATE TRIGGER model_key_attempt_guard_trg
  BEFORE INSERT OR UPDATE OF
    workspace_id, run_id, call_seq, attempt_no, idempotency_key, settlement_idempotency_key,
    key_ref_id, key_scope, model, pricing_version,
    input_pico_usd_per_token, output_pico_usd_per_token, cache_write_pico_usd_per_token,
    cache_read_pico_usd_per_token, reasoning_pico_usd_per_token,
    period_tz, period_start, period_end, cost_state, max_reserved_micro_usd,
    actual_cost_micro_usd, overage_micro_usd, status, reserved_at, settled_at, released_at
  ON model_key_attempt
  FOR EACH ROW EXECUTE FUNCTION model_key_attempt_guard();

-- ── 3. RLS FORCE (세 표 모두 workspace_id = app.workspace_id) ─────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ws_isolation ON public.%I', t);
    EXECUTE format($p$
      CREATE POLICY ws_isolation ON public.%I
        USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
        WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
    $p$, t);
  END LOOP;
END $$;

-- ── 4. 기간 경계 헬퍼 (SECURITY INVOKER — 테이블 읽기 없음) ──────────────────
CREATE OR REPLACE FUNCTION public.model_key_ledger_period_bounds(
  p_tz text,
  p_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS TABLE (
  period_start timestamptz,
  period_end timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_local_start timestamp;
BEGIN
  IF p_tz IS NULL OR pg_catalog.length(pg_catalog.btrim(p_tz)) = 0
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names tz WHERE tz.name = p_tz) THEN
    RAISE EXCEPTION 'model_key_ledger_period_bounds: unknown time zone %', p_tz
      USING ERRCODE = '22023';
  END IF;
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_period_bounds: timestamp is required'
      USING ERRCODE = '22004';
  END IF;

  v_local_start := pg_catalog.date_trunc('month', p_at AT TIME ZONE p_tz);
  RETURN QUERY
    SELECT (v_local_start AT TIME ZONE p_tz) AS period_start,
           ((v_local_start + interval '1 month') AT TIME ZONE p_tz) AS period_end;
END $$;

COMMENT ON FUNCTION public.model_key_ledger_period_bounds(text, timestamptz) IS
  '#6510 ADR-0147 증보 D2: 공간 시간대(IANA) 기준 매달 1일 0시 반열림 구간 [period_start, period_end).';

-- ── 5. 워커 전용 좁은 SECURITY DEFINER 함수 (소유자 momo_key_ledger_definer, NOBYPASSRLS) ──

-- 5a) 같은 거래 안에서 잔액 확인 · 잠금 · 예약 · 시도 기록을 원자적으로 수행
CREATE OR REPLACE FUNCTION public.model_key_ledger_reserve(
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
  next_candidate_allowed boolean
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

  -- 작업(agent_run)의 공간과 요청 공간을 대조해요.
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r
     WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'model_key_ledger_reserve: run does not belong to workspace'
      USING ERRCODE = '23503';
  END IF;

  -- 고정된 잠금 순서: 공간 상한 → 작업 상한 → 키 참조(교착 방지 + 동시 초과 예약 차단).
  IF p_workspace_limit_micro_usd IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('momo.model_key_ws:' || v_ws::text, 0)
    );
  END IF;
  IF p_task_limit_micro_usd IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('momo.model_key_task:' || v_ws::text || ':' || p_run_id::text, 0)
    );
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('momo.model_key_ref:' || v_ws::text || ':' || p_key_ref_id::text, 0)
  );

  -- 1) 중복 예약(idempotency_key 또는 (run_id, call_seq, attempt_no)) 확인
  SELECT a.id, a.run_id, a.call_seq, a.attempt_no, a.idempotency_key,
         a.key_ref_id, a.cost_state, a.pricing_version,
         a.period_tz, a.period_start, a.period_end,
         a.applied_limit_micro_usd, a.max_reserved_micro_usd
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
      false;
    RETURN;
  END IF;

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

    -- 시간대가 뒤로 바뀌어 직전 열린 기간과 겹치면 새 기간 시작을 직전 끝으로 맞춰 겹침을 막아요.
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
                   OR (p_task_limit_micro_usd IS NOT NULL)
                   OR (p_workspace_limit_micro_usd IS NOT NULL);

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
    -- AC6: 단가가 없을 때 키·작업·공간 상한 중 하나라도 걸리거나 팀 키이면 예약 거절(0원 셈 금지).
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
        false;
      RETURN;
    END IF;
    -- 금액 한도가 전혀 없는 개인 키만 단가 없이 시도·사용량을 남기고 금액은 모름(NULL)으로 기록해요.
    v_cost_state := 'unknown_unpriced';
    v_pricing_row_id := NULL;
    v_pricing_version := NULL;
    v_max_reserved := NULL;
  END IF;

  -- 5) 작업·공간 상한을 먼저 확인해요(어느 키로도 넘길 수 없어요: next_candidate_allowed = false).
  IF p_workspace_limit_micro_usd IS NOT NULL THEN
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
    IF p_workspace_limit_micro_usd <= 0
       OR v_ws_confirmed >= p_workspace_limit_micro_usd::numeric
       OR (v_ws_confirmed + v_ws_reserved + v_max_reserved::numeric) > p_workspace_limit_micro_usd::numeric THEN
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
        false;
      RETURN;
    END IF;
  END IF;

  IF p_task_limit_micro_usd IS NOT NULL THEN
    SELECT COALESCE(SUM(a.actual_cost_micro_usd) FILTER (WHERE a.status = 'settled'), 0)::bigint,
           COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'reserved'), 0)::bigint,
           COALESCE(SUM(a.max_reserved_micro_usd) FILTER (WHERE a.status = 'unknown'), 0)::bigint
      INTO v_db_run_confirmed, v_db_run_reserved, v_db_run_unknown
      FROM public.model_key_attempt a
     WHERE a.workspace_id = v_ws AND a.run_id = p_run_id;

    v_task_confirmed := GREATEST(v_db_run_confirmed::numeric, p_task_prior_confirmed_micro_usd::numeric);
    v_task_reserved := GREATEST((v_db_run_reserved::numeric + v_db_run_unknown::numeric), p_task_prior_reserved_micro_usd::numeric);
    IF p_task_limit_micro_usd <= 0
       OR v_task_confirmed >= p_task_limit_micro_usd::numeric
       OR (v_task_confirmed + v_task_reserved + v_max_reserved::numeric) > p_task_limit_micro_usd::numeric THEN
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
        false;
      RETURN;
    END IF;
  END IF;

  -- 6) 키별 선택 한도 판정 (ADR-0147 증보 D2 전송 전 비교 표)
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
        true;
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
        true;
      RETURN;
    END IF;

    IF (v_confirmed::numeric + v_active_reserved::numeric + v_unknown_reserved::numeric + v_max_reserved::numeric) > v_opt_limit::numeric THEN
      RETURN QUERY SELECT
        CASE WHEN v_unknown_reserved > 0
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
        false;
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
    false;
END $$;

-- 5b) 시도 정산 (시도마다 한 번, 중복 방지 번호당 한 번, 달이 바뀌어도 원래 예약 기간에 반영)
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

  -- reserve와 같은 잠금 순서(key_ref → period_balance FOR UPDATE → attempt FOR UPDATE)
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

  -- 같은 공간에서 동일한 사용 기록 중복 방지 번호가 이미 정산됐으면 한 번만 정산해요.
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

  IF v_attempt.status = 'released' THEN
    RAISE EXCEPTION 'model_key_ledger_settle: cannot settle a released attempt'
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

    -- 원래 예약한 기간(v_attempt.period_start)에서 예약을 풀고 실제액(차액 포함)을 확정해요.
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
    -- 단가 없는 무제한 개인 키: 토큰 사용량만 남기고 금액은 NULL(모름), 0원으로 셈하지 않아요.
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

-- 5c) 미전송·처리 전 미청구 확인 시 예약 전액 해제 (정산 완료 시도는 해제 불가)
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
  IF v_attempt.status = 'settled' THEN
    RAISE EXCEPTION 'model_key_ledger_release: cannot release a settled attempt'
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

-- 5d) 워커용 현재 기간 스냅샷 읽기 (후보 판정에 전달할 값만, 직접 표 권한 없이 조회)
CREATE OR REPLACE FUNCTION public.model_key_ledger_period_state(
  p_workspace_id uuid,
  p_key_ref_id uuid,
  p_fallback_period_tz text DEFAULT 'UTC'
)
RETURNS TABLE (
  key_scope text,
  optional_limit_micro_usd bigint,
  limit_version bigint,
  period_tz text,
  period_start timestamptz,
  period_end timestamptz,
  confirmed_spent_micro_usd bigint,
  active_reserved_micro_usd bigint,
  unknown_reserved_micro_usd bigint,
  unpriced_attempt_count integer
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
  v_limit_row RECORD;
  v_key_scope text := NULL;
  v_opt_limit bigint := NULL;
  v_limit_version bigint := NULL;
  v_tz text;
  v_bal RECORD;
  v_ps timestamptz;
  v_pe timestamptz;
BEGIN
  IF v_ws IS NULL OR p_workspace_id IS NULL OR v_ws IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'model_key_ledger_period_state: app.workspace_id mismatch'
      USING ERRCODE = '42501';
  END IF;
  IF p_key_ref_id IS NULL THEN
    RAISE EXCEPTION 'model_key_ledger_period_state: key_ref_id is required'
      USING ERRCODE = '22004';
  END IF;

  SELECT l.key_scope, l.optional_limit_micro_usd, l.period_tz, l.limit_version
    INTO v_limit_row
    FROM public.model_key_limit l
   WHERE l.workspace_id = v_ws AND l.key_ref_id = p_key_ref_id;

  IF FOUND THEN
    v_key_scope := v_limit_row.key_scope;
    v_opt_limit := v_limit_row.optional_limit_micro_usd;
    v_limit_version := v_limit_row.limit_version;
    v_tz := v_limit_row.period_tz;
  ELSE
    v_tz := COALESCE(NULLIF(pg_catalog.btrim(p_fallback_period_tz), ''), 'UTC');
  END IF;

  SELECT b.period_tz, b.period_start, b.period_end,
         b.confirmed_spent_micro_usd, b.active_reserved_micro_usd,
         b.unknown_reserved_micro_usd, b.unpriced_attempt_count
    INTO v_bal
    FROM public.model_key_period_balance b
   WHERE b.workspace_id = v_ws
     AND b.key_ref_id = p_key_ref_id
     AND b.period_start <= v_now
     AND v_now < b.period_end
   ORDER BY b.period_start DESC
   LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT
      v_key_scope, v_opt_limit, v_limit_version,
      v_bal.period_tz, v_bal.period_start, v_bal.period_end,
      v_bal.confirmed_spent_micro_usd, v_bal.active_reserved_micro_usd,
      v_bal.unknown_reserved_micro_usd, v_bal.unpriced_attempt_count;
  ELSE
    SELECT pb.period_start, pb.period_end
      INTO v_ps, v_pe
      FROM public.model_key_ledger_period_bounds(v_tz, v_now) pb;
    RETURN QUERY SELECT
      v_key_scope, v_opt_limit, v_limit_version,
      v_tz, v_ps, v_pe,
      0::bigint, 0::bigint, 0::bigint, 0::integer;
  END IF;
END $$;

-- 5e) 함수 소유자를 최소 권한 정의자 역할(momo_key_ledger_definer)로 고정
ALTER FUNCTION public.model_key_ledger_reserve(
  uuid, uuid, integer, integer, text, uuid, text, uuid, text,
  bigint, bigint, bigint, integer, bigint, bigint,
  text, bigint, bigint, bigint, bigint, bigint, bigint
) OWNER TO momo_key_ledger_definer;

ALTER FUNCTION public.model_key_ledger_settle(
  uuid, uuid, uuid, text, integer, integer, integer, integer, integer, bigint
) OWNER TO momo_key_ledger_definer;

ALTER FUNCTION public.model_key_ledger_release(
  uuid, uuid, uuid
) OWNER TO momo_key_ledger_definer;

ALTER FUNCTION public.model_key_ledger_period_state(
  uuid, uuid, text
) OWNER TO momo_key_ledger_definer;

-- ── 6. 역할 권한 잠금 (bootstrap_roles.sql · bootstrap_runtime_roles.sql 과 글자 그대로 동일) ──

-- BEGIN model-key-ledger-lockdown (#6510; ADR-0147 증보 2026-12-02 D1·D2 로18 ①). Identical in
-- the model_key_ledger migration, infra/rust/sql/bootstrap_roles.sql and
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
-- zero writes). `momo_app` holds SELECT/INSERT/UPDATE on model_key_limit, SELECT only on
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
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt', 'agent_run', 'model_pricing', 'personal_provider_link'] LOOP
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
