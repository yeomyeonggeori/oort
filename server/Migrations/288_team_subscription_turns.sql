-- 팀 구독의 차례(요청자별 동시·시간 제한 · 로그인 상태 · 관리자 알림) (#7757, ADR-0228 D3 · 로9 구독 차례)
-- =============================================================================
-- #7757 (발5) — 팀 구독 로그인별 차례와 요청자별 동시·60분 실행 횟수 표 4개
-- (모두 workspace_id + ENABLE/FORCE ROW LEVEL SECURITY + ws_isolation + 역할 잠금).
--
-- 불변식:
--   * 구독 로그인 원문·토큰·자격·금액 예약 열은 0개다(로그인은 실행처에만 둔다).
--   * schema_v0.sql과 기존 migration은 수정하지 않는다.
--   * 새 SECURITY DEFINER 함수 0개, 새 BYPASSRLS 역할 0개.
--   * 모든 FK는 (workspace_id, id) 복합 FK로 교차 공간 참조를 막는다.
-- =============================================================================

-- 1. 공간별 팀 구독 차례 설정 (처음 값: 동시 1건 · 60분 20건, 0이면 막음)
CREATE TABLE IF NOT EXISTS team_subscription_turn_policy (
  workspace_id                 uuid PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  max_concurrent_per_requester integer NOT NULL DEFAULT 1,
  max_hourly_per_requester     integer NOT NULL DEFAULT 20,
  updated_by                   uuid,
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT team_subscription_turn_policy_concurrent_ck
    CHECK (max_concurrent_per_requester >= 0 AND max_concurrent_per_requester <= 100),
  CONSTRAINT team_subscription_turn_policy_hourly_ck
    CHECK (max_hourly_per_requester >= 0 AND max_hourly_per_requester <= 1000),
  CONSTRAINT team_subscription_turn_policy_updated_by_fk
    FOREIGN KEY (workspace_id, updated_by) REFERENCES member(workspace_id, id)
);

COMMENT ON TABLE team_subscription_turn_policy IS
  '#7757 ADR-0228 D3 구독의 차례: 공간 관리자가 정하는 팀 구독의 요청자별 동시 실행 수(기본 1)·60분 실행 수(기본 20). 0은 차단. 비밀·금액 열 0개.';

ALTER TABLE team_subscription_turn_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_subscription_turn_policy FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON team_subscription_turn_policy;
CREATE POLICY ws_isolation ON team_subscription_turn_policy
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 2. 팀 구독 로그인 담당자 · 연결 상태 (토큰·자격 원문 0개)
CREATE TABLE IF NOT EXISTS team_subscription_login_state (
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  login_key       text NOT NULL,
  owner_member_id uuid NOT NULL,
  owner_source    text NOT NULL,
  status          text NOT NULL DEFAULT 'active',
  stopped_reason  text,
  stopped_at      timestamptz,
  reconnected_by  uuid,
  reconnected_at  timestamptz,
  generation      bigint NOT NULL DEFAULT 1,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, login_key),
  CONSTRAINT team_subscription_login_state_key_ck
    CHECK (login_key ~ '^operator_env:[a-z0-9][a-z0-9._-]{0,63}$'),
  CONSTRAINT team_subscription_login_state_source_ck
    CHECK (owner_source IN ('login_relay', 'connection_register', 'admin_reconnect')),
  CONSTRAINT team_subscription_login_state_status_ck
    CHECK (status IN ('active', 'owner_unavailable')),
  CONSTRAINT team_subscription_login_state_stopped_reason_ck
    CHECK (stopped_reason IS NULL OR stopped_reason IN ('owner_left', 'owner_removed', 'owner_suspended')),
  CONSTRAINT team_subscription_login_state_shape_ck
    CHECK (
      (status = 'active' AND stopped_reason IS NULL AND stopped_at IS NULL)
      OR (status = 'owner_unavailable' AND stopped_reason IS NOT NULL AND stopped_at IS NOT NULL)
    ),
  CONSTRAINT team_subscription_login_state_generation_ck
    CHECK (generation >= 1),
  CONSTRAINT team_subscription_login_state_owner_fk
    FOREIGN KEY (workspace_id, owner_member_id) REFERENCES member(workspace_id, id),
  CONSTRAINT team_subscription_login_state_reconnected_by_fk
    FOREIGN KEY (workspace_id, reconnected_by) REFERENCES member(workspace_id, id)
);

COMMENT ON TABLE team_subscription_login_state IS
  '#7757 ADR-0228 D3 구독의 차례: 팀 구독 로그인별 담당자와 활성/중지 상태·세대 번호. 로그인 자격은 실행처에만 보관하며 이 표에는 비밀이 없다.';

CREATE INDEX IF NOT EXISTS team_subscription_login_state_owner_idx
  ON team_subscription_login_state (workspace_id, owner_member_id)
  WHERE status = 'active';

ALTER TABLE team_subscription_login_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_subscription_login_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON team_subscription_login_state;
CREATE POLICY ws_isolation ON team_subscription_login_state
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 3. 팀 구독 요청자별 차례·60분 실행 장부 (금액 예약 없음)
CREATE TABLE IF NOT EXISTS team_subscription_turn (
  workspace_id        uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  run_id              uuid NOT NULL,
  agent_member_id     uuid NOT NULL,
  channel_id          uuid NOT NULL,
  requester_member_id uuid NOT NULL,
  login_key           text NOT NULL,
  login_generation    bigint NOT NULL DEFAULT 1,
  status              text NOT NULL DEFAULT 'waiting',
  cancel_reason       text,
  queued_at           timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  finished_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, run_id),
  CONSTRAINT team_subscription_turn_key_ck
    CHECK (login_key ~ '^operator_env:[a-z0-9][a-z0-9._-]{0,63}$'),
  CONSTRAINT team_subscription_turn_generation_ck
    CHECK (login_generation >= 1),
  CONSTRAINT team_subscription_turn_status_ck
    CHECK (status IN ('waiting', 'running', 'completed', 'cancelled')),
  CONSTRAINT team_subscription_turn_cancel_reason_ck
    CHECK (cancel_reason IS NULL OR octet_length(cancel_reason) BETWEEN 1 AND 64),
  CONSTRAINT team_subscription_turn_run_fk
    FOREIGN KEY (workspace_id, run_id) REFERENCES agent_run(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT team_subscription_turn_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT team_subscription_turn_channel_fk
    FOREIGN KEY (workspace_id, channel_id) REFERENCES channel(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT team_subscription_turn_requester_fk
    FOREIGN KEY (workspace_id, requester_member_id) REFERENCES member(workspace_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE team_subscription_turn IS
  '#7757 ADR-0228 D3·로9 구독 차례: 같은 로그인에 물린 팀 에이전트들의 요청자별 동시 실행·대기 차례·지난 60분 실행 횟수 장부. 금액 예약 없음.';

CREATE INDEX IF NOT EXISTS team_subscription_turn_active_idx
  ON team_subscription_turn (workspace_id, login_key, requester_member_id, status)
  WHERE status IN ('waiting', 'running');

CREATE INDEX IF NOT EXISTS team_subscription_turn_window_idx
  ON team_subscription_turn (workspace_id, login_key, requester_member_id, created_at DESC)
  WHERE status IN ('waiting', 'running', 'completed');

CREATE INDEX IF NOT EXISTS team_subscription_turn_fairness_idx
  ON team_subscription_turn (workspace_id, login_key, requester_member_id, started_at DESC)
  WHERE started_at IS NOT NULL;

ALTER TABLE team_subscription_turn ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_subscription_turn FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON team_subscription_turn;
CREATE POLICY ws_isolation ON team_subscription_turn
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 4. 팀 구독 로그인 담당자 퇴장·정지 관리자 알림 (momo_app 전용, 비밀 0개)
CREATE TABLE IF NOT EXISTS team_subscription_admin_notification (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id             uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  recipient_member_id      uuid NOT NULL,
  login_key                text NOT NULL,
  departed_owner_member_id uuid NOT NULL,
  reason                   text NOT NULL,
  dedup_key                text NOT NULL,
  summary_line             text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  read_at                  timestamptz,
  CONSTRAINT team_subscription_admin_notification_key_ck
    CHECK (login_key ~ '^operator_env:[a-z0-9][a-z0-9._-]{0,63}$'),
  CONSTRAINT team_subscription_admin_notification_reason_ck
    CHECK (reason IN ('owner_left', 'owner_removed', 'owner_suspended')),
  CONSTRAINT team_subscription_admin_notification_dedup_ck
    CHECK (octet_length(dedup_key) BETWEEN 1 AND 200),
  CONSTRAINT team_subscription_admin_notification_summary_ck
    CHECK (char_length(summary_line) BETWEEN 1 AND 280 AND octet_length(summary_line) <= 512),
  CONSTRAINT team_subscription_admin_notification_read_at_ck
    CHECK (read_at IS NULL OR read_at >= created_at),
  CONSTRAINT team_subscription_admin_notification_dedup_uq
    UNIQUE (workspace_id, recipient_member_id, dedup_key),
  CONSTRAINT team_subscription_admin_notification_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id) REFERENCES member(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT team_subscription_admin_notification_owner_fk
    FOREIGN KEY (workspace_id, departed_owner_member_id) REFERENCES member(workspace_id, id)
);

COMMENT ON TABLE team_subscription_admin_notification IS
  '#7757 ADR-0228 D3 구독의 차례: 팀 구독 로그인 담당자 퇴장·정지 시 공간 관리자에게 남기는 알림 한 줄. 자격 원문·대화 내용은 싣지 않는다.';

CREATE INDEX IF NOT EXISTS team_subscription_admin_notification_inbox_idx
  ON team_subscription_admin_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION team_subscription_admin_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.read_at IS NOT NULL THEN
      RAISE EXCEPTION 'new team_subscription_admin_notification must start unread (#7757)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.recipient_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'team_subscription_admin_notification recipient must be an active human workspace admin (#7757)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
     OR NEW.login_key IS DISTINCT FROM OLD.login_key
     OR NEW.departed_owner_member_id IS DISTINCT FROM OLD.departed_owner_member_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.dedup_key IS DISTINCT FROM OLD.dedup_key
     OR NEW.summary_line IS DISTINCT FROM OLD.summary_line
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'team_subscription_admin_notification payload columns are immutable (#7757)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    RAISE EXCEPTION 'team_subscription_admin_notification read_at is monotonic (#7757)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS team_subscription_admin_notification_guard_trg
  ON team_subscription_admin_notification;
CREATE TRIGGER team_subscription_admin_notification_guard_trg
  BEFORE INSERT OR UPDATE ON team_subscription_admin_notification
  FOR EACH ROW EXECUTE FUNCTION team_subscription_admin_notification_guard();

ALTER TABLE team_subscription_admin_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_subscription_admin_notification FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON team_subscription_admin_notification;
CREATE POLICY ws_isolation ON team_subscription_admin_notification
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN team-subscription-turns-lockdown (#7757; ADR-0228 D3 · 로9 구독 차례). Identical in
-- 288_team_subscription_turns.sql, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'team_subscription_turn_policy',
    'team_subscription_login_state',
    'team_subscription_turn',
    'team_subscription_admin_notification'
  ] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'team_subscription_turn' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t IN ('team_subscription_turn_policy', 'team_subscription_login_state') THEN ARRAY['SELECT']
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
-- END team-subscription-turns-lockdown
