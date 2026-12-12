-- 개인 에이전트의 편집 권한 좁히기: 관리자 멈춤 구분 열과 주인 알림 테넌트 표(RLS FORCE · 역할 잠금) (#6651)
-- =============================================================================
-- #6651 — 개인 에이전트의 편집 권한 · 관리자 멈춤 구분 · 주인 알림 표
--
-- 근거:
--   * ADR-0229 D1-3 · R03 · R04 · R05 · R06 · 수용 기준 「아11·아12 · 개인 관리」
--   * ADR-0186 증보 v11 Q1 (개인 · 팀 에이전트의 이름과 프로필을 결정하는 사람)
--   * ADR-0198 증보 3 D9 (개인 관리와 팀 승격)
--
-- 내용:
--   1. `agent_profile` 가산 열:
--      * `paused_by_admin boolean NOT NULL DEFAULT false`
--      * `admin_paused_by uuid` (복합 FK `(workspace_id, admin_paused_by) -> member`)
--      * `admin_paused_at timestamptz`
--      관리자가 건 멈춤과 주인이 스스로 건 멈춤을 DB 층에서 구별한다.
--      `paused_by_admin = true`이면 반드시 `paused = true`, `admin_paused_by IS NOT NULL`,
--      `admin_paused_at IS NOT NULL`이며, `admin_paused_by`는 같은 공간의 사람(kind='human')만
--      허용한다(트리거). `upsert_agent_profile_in_tx`는 이 열을 건드리지 않으므로 주인의 프로필
--      편집으로 관리자 멈춤을 덮어쓸 수 없다.
--   2. 신규 테넌트 표 `agent_owner_notification`:
--      관리자가 남의 개인 에이전트를 멈추거나(paused / suspended) 내보낼(removed) 때
--      실제 변경 · 감사(`audit_log`)와 같은 거래에 주인 알림 한 줄을 남긴다.
--      * `workspace_id NOT NULL` + `ENABLE/FORCE ROW LEVEL SECURITY` + `ws_isolation`
--      * `CHECK (recipient_member_id <> actor_member_id)` — 자기 알림 DB 원천 차단
--      * `UNIQUE (workspace_id, audit_log_id, recipient_member_id)` — 감사당 중복 알림 0건
--      * 불변 · 테넌트 정합 트리거(`agent_owner_notification_guard`): 생성 뒤 식별 열·문구 불변,
--        `read_at`만 `NULL -> 시각` 단방향 허용, `audit_log.workspace_id = NEW.workspace_id` 확인.
--      * 역할 잠금(`agent-owner-notification-lockdown`): `momo_app`만 `SELECT/INSERT/UPDATE`
--        (DELETE 없음), BYPASSRLS 역할(`momo_relay`/`momo_worker`/`momo_notifier`) 및 그 밖의
--        런타임 역할은 권한 0. `infra/rust/sql/bootstrap_roles.sql` ·
--        `infra/rust/sql/bootstrap_runtime_roles.sql`과 동일한 블록.
--
-- 불변식:
--   * `schema_v0.sql`과 기존 migration(001..219)은 건드리지 않는다.
--   * 쓰기 경로 `BYPASSRLS` 없음, `SECURITY DEFINER` 없음.
-- =============================================================================

-- ---- 1. agent_profile 관리자 멈춤 표지 (ADR-0229 D1-3 · R05 · R06) ---------------
ALTER TABLE agent_profile
  ADD COLUMN IF NOT EXISTS paused_by_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS admin_paused_by uuid,
  ADD COLUMN IF NOT EXISTS admin_paused_at timestamptz;

ALTER TABLE agent_profile DROP CONSTRAINT IF EXISTS agent_profile_admin_paused_by_workspace_fk;
ALTER TABLE agent_profile
  ADD CONSTRAINT agent_profile_admin_paused_by_workspace_fk
    FOREIGN KEY (workspace_id, admin_paused_by)
    REFERENCES member (workspace_id, id);

ALTER TABLE agent_profile DROP CONSTRAINT IF EXISTS agent_profile_admin_pause_shape_ck;
ALTER TABLE agent_profile
  ADD CONSTRAINT agent_profile_admin_pause_shape_ck CHECK (
    (NOT paused_by_admin AND admin_paused_by IS NULL AND admin_paused_at IS NULL)
    OR (paused_by_admin AND paused AND admin_paused_by IS NOT NULL AND admin_paused_at IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS agent_profile_workspace_admin_paused_idx
  ON agent_profile (workspace_id, agent_member_id)
  WHERE paused_by_admin;

COMMENT ON COLUMN agent_profile.paused_by_admin IS
  '#6651 ADR-0229 D1-3 · R06: 관리자가 남의 개인 에이전트에 건 멈춤 표지. true이면 주인의 재개와 별칭 켜기가 거절된다.';
COMMENT ON COLUMN agent_profile.admin_paused_by IS
  '#6651: 관리자 멈춤을 건 같은 공간의 사람(member.id). paused_by_admin=false일 때 NULL.';
COMMENT ON COLUMN agent_profile.admin_paused_at IS
  '#6651: 관리자 멈춤을 건 시각. paused_by_admin=false일 때 NULL.';

CREATE OR REPLACE FUNCTION agent_profile_admin_pause_human_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.admin_paused_by IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.admin_paused_by IS DISTINCT FROM OLD.admin_paused_by)
     AND NOT EXISTS (
       SELECT 1
         FROM public.member m
        WHERE m.workspace_id = NEW.workspace_id
          AND m.id = NEW.admin_paused_by
          AND m.kind = 'human'
     ) THEN
    RAISE EXCEPTION 'agent_profile admin_paused_by must be a human in the same workspace (#6651)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_profile_admin_pause_human_guard ON agent_profile;
CREATE TRIGGER agent_profile_admin_pause_human_guard
  BEFORE INSERT OR UPDATE OF admin_paused_by ON agent_profile
  FOR EACH ROW EXECUTE FUNCTION agent_profile_admin_pause_human_guard();

-- ---- 2. 개인 에이전트 주인 알림 표 (ADR-0229 D1-3 · R06) -------------------------
CREATE TABLE IF NOT EXISTS agent_owner_notification (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id      uuid NOT NULL,
  recipient_member_id  uuid NOT NULL,
  actor_member_id      uuid NOT NULL,
  action               text NOT NULL,
  audit_log_id         uuid NOT NULL,
  summary_line         text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  read_at              timestamptz,
  CONSTRAINT agent_owner_notification_action_ck
    CHECK (action IN ('paused', 'suspended', 'removed')),
  CONSTRAINT agent_owner_notification_not_self_ck
    CHECK (recipient_member_id <> actor_member_id),
  CONSTRAINT agent_owner_notification_summary_ck
    CHECK (octet_length(summary_line) BETWEEN 1 AND 280),
  CONSTRAINT agent_owner_notification_audit_recipient_uk
    UNIQUE (workspace_id, audit_log_id, recipient_member_id),
  CONSTRAINT agent_owner_notification_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_owner_notification_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_owner_notification_actor_fk
    FOREIGN KEY (workspace_id, actor_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_owner_notification_audit_fk
    FOREIGN KEY (audit_log_id) REFERENCES audit_log (id)
);

COMMENT ON TABLE agent_owner_notification IS
  '#6651 ADR-0229 D1-3 · R06: 관리자가 남의 개인 에이전트를 멈추거나 내보낼 때 실제 변경·감사와 같은 거래에 남기는 주인 알림 한 줄. 지시·모델·연결 비밀은 절대 싣지 않는다.';

CREATE INDEX IF NOT EXISTS agent_owner_notification_recipient_idx
  ON agent_owner_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS agent_owner_notification_agent_idx
  ON agent_owner_notification (workspace_id, agent_member_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION agent_owner_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
       OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
       OR NEW.actor_member_id IS DISTINCT FROM OLD.actor_member_id
       OR NEW.action IS DISTINCT FROM OLD.action
       OR NEW.audit_log_id IS DISTINCT FROM OLD.audit_log_id
       OR NEW.summary_line IS DISTINCT FROM OLD.summary_line
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'agent_owner_notification identity columns are immutable (#6651)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
      RAISE EXCEPTION 'agent_owner_notification read_at cannot change once set (#6651)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.agent_member_id
       AND m.kind = 'agent'
  ) THEN
    RAISE EXCEPTION 'agent_owner_notification agent_member_id must be an agent in the same workspace (#6651)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.recipient_member_id
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'agent_owner_notification recipient_member_id must be a human in the same workspace (#6651)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.actor_member_id
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'agent_owner_notification actor_member_id must be a human in the same workspace (#6651)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.audit_log al
     WHERE al.id = NEW.audit_log_id
       AND al.workspace_id = NEW.workspace_id
  ) THEN
    RAISE EXCEPTION 'agent_owner_notification audit_log_id must belong to the same workspace (#6651)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_owner_notification_guard_trg ON agent_owner_notification;
CREATE TRIGGER agent_owner_notification_guard_trg
  BEFORE INSERT OR UPDATE ON agent_owner_notification
  FOR EACH ROW EXECUTE FUNCTION agent_owner_notification_guard();

ALTER TABLE agent_owner_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_owner_notification FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_owner_notification;
CREATE POLICY ws_isolation ON agent_owner_notification
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-owner-notification-lockdown (#6651; ADR-0229 D1-3 · R06). Identical in
-- the personal_agent_management migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app) reads, creates and updates
-- agent_owner_notification (SELECT, INSERT, UPDATE — no DELETE: notification trail is preserved).
-- All other runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_owner_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END agent-owner-notification-lockdown
