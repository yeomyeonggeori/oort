-- agent team memory notifications
-- =============================================================================
-- agent_team_memory_rollout & agent_team_memory_notification — #7381
-- (ADR-0196 증보 2026-12-02 「배포 날의 자동 싣기」 · 「허용 뒤 팀원 호출을 켬」 ·
--  ADR-0229 D2 · D3)
--
-- 에이전트별 팀 기억 허용이 서빙에 물린 날 공간 관리자에게 한 번 가는 알림과,
-- 허용된 개인 에이전트의 주인이 팀원 호출을 켰을 때 허용한 관리자에게 가는 알림을
-- 저장하는 테넌트 표 두 개를 추가한다.
--
-- 추가 표(모두 테넌트 표: workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation):
--   * agent_team_memory_rollout      공간당 최대 1행(불변). 올리는 날 알림이 한 번
--                                    발행됐음을 기록해 재배포 · 워커 재기동에도 중복이
--                                    생기지 않게 한다. 에이전트가 0개인 공간에는 행을
--                                    만들지 않는다.
--   * agent_team_memory_notification 공간 관리자에게 가는 알림(rollout_required,
--                                    teammate_call_enabled). 기존 받은함 읽기/읽음
--                                    길로 전달되며 기억 제목 · 본문 · 수를 싣지 않는다.
--
-- 불변식:
--   * 이 migration은 agent_team_memory_grant 행을 단 한 건도 자동으로 만들지 않는다.
--   * schema_v0.sql과 기존 migration은 고치지 않는다.
--   * 새 SECURITY DEFINER 함수는 0개다(트리거 함수 2개 모두 SECURITY INVOKER +
--     search_path 고정).
--   * 모든 FK는 (workspace_id, id) 복합 FK라 다른 공간의 사람/에이전트를 가리키지
--     못한다.
--   * RLS 정책은 app.workspace_id가 빈 문자열일 때도 오류가 아니라 0행이 나오도록
--     NULLIF(current_setting('app.workspace_id', true), '')::uuid 꼴을 쓴다.
--   * 역할 잠금(agent-team-memory-notification-lockdown): momo_app만
--     agent_team_memory_notification(SELECT/INSERT/UPDATE, DELETE 없음)과
--     agent_team_memory_rollout(SELECT/INSERT)에 접근하고, momo_notifier는
--     agent_team_memory_rollout의 workspace_id 열 SELECT만 갖는다(BYPASSRLS 쓰기 0).
--   * 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS agent_team_memory_rollout (
  workspace_id          uuid        PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  notified_admin_count  integer     NOT NULL DEFAULT 0,
  notified_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agent_team_memory_rollout_count_ck CHECK (notified_admin_count >= 0)
);

COMMENT ON TABLE agent_team_memory_rollout IS
  '#7381 ADR-0196 증보 「배포 날의 자동 싣기」: 공간별 1회 팀 기억 허용 롤아웃 관리자 알림 발행 완료 표식(불변). FORCE RLS + momo_app SELECT/INSERT, momo_notifier workspace_id 열 SELECT 전용.';
COMMENT ON COLUMN agent_team_memory_rollout.notified_admin_count IS
  '롤아웃 알림을 발행한 시점의 활성 공간 관리자 수(0 이상).';

CREATE OR REPLACE FUNCTION agent_team_memory_rollout_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_team_memory_rollout rows are immutable once recorded (#7381)'
    USING ERRCODE = 'check_violation';
END $$;

DROP TRIGGER IF EXISTS agent_team_memory_rollout_immutable_trg ON agent_team_memory_rollout;
CREATE TRIGGER agent_team_memory_rollout_immutable_trg
  BEFORE UPDATE ON agent_team_memory_rollout
  FOR EACH ROW EXECUTE FUNCTION agent_team_memory_rollout_immutable();

ALTER TABLE agent_team_memory_rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_team_memory_rollout FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_team_memory_rollout;
CREATE POLICY ws_isolation ON agent_team_memory_rollout
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS agent_team_memory_notification (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  recipient_member_id  uuid        NOT NULL,
  kind                 text        NOT NULL,
  agent_member_id      uuid,
  actor_member_id      uuid,
  dedup_key            text        NOT NULL,
  summary_line         text        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  read_at              timestamptz,

  CONSTRAINT agent_team_memory_notification_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_team_memory_notification_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_team_memory_notification_actor_fk
    FOREIGN KEY (workspace_id, actor_member_id)
    REFERENCES member (workspace_id, id),

  CONSTRAINT agent_team_memory_notification_kind_ck CHECK (
    kind IN ('rollout_required', 'teammate_call_enabled')
  ),
  CONSTRAINT agent_team_memory_notification_kind_shape_ck CHECK (
    (kind = 'rollout_required' AND agent_member_id IS NULL AND actor_member_id IS NULL)
    OR (kind = 'teammate_call_enabled' AND agent_member_id IS NOT NULL AND actor_member_id IS NOT NULL)
  ),
  CONSTRAINT agent_team_memory_notification_dedup_key_ck CHECK (
    octet_length(dedup_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT agent_team_memory_notification_summary_line_ck CHECK (
    char_length(summary_line) BETWEEN 1 AND 280
    AND octet_length(summary_line) <= 512
  ),
  CONSTRAINT agent_team_memory_notification_read_at_ck CHECK (
    read_at IS NULL OR read_at >= created_at
  ),
  CONSTRAINT agent_team_memory_notification_dedup_uq
    UNIQUE (workspace_id, recipient_member_id, kind, dedup_key)
);

COMMENT ON TABLE agent_team_memory_notification IS
  '#7381 ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3: 팀 기억 허용 롤아웃 및 허용 뒤 팀원 호출 켬 관리자 알림. 기존 받은함 길로 전달되며 기억 제목·본문·수를 싣지 않는다. FORCE RLS + momo_app 최소 권한(SELECT/INSERT/UPDATE).';
COMMENT ON COLUMN agent_team_memory_notification.summary_line IS
  '에이전트 이름과 바뀐 사실만 담은 짧은 안내 문구(기억 내용 금지, 최대 280자).';

CREATE INDEX IF NOT EXISTS agent_team_memory_notification_inbox_idx
  ON agent_team_memory_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS agent_team_memory_notification_unread_idx
  ON agent_team_memory_notification (workspace_id, recipient_member_id)
  WHERE read_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS agent_team_memory_notification_rollout_once_idx
  ON agent_team_memory_notification (workspace_id, recipient_member_id)
  WHERE kind = 'rollout_required';

CREATE OR REPLACE FUNCTION agent_team_memory_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.read_at IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_team_memory_notification must start unread (#7381)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.recipient_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_notification recipient must be an active human workspace admin in the same workspace (#7381)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.agent_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.agent a
          ON a.workspace_id = m.workspace_id
         AND a.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.agent_member_id
         AND m.kind = 'agent'
         AND m.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_notification agent_member_id must be an agent in the same workspace (#7381)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.actor_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.actor_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_notification actor_member_id must be an active human in the same workspace (#7381)'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: read_at 단조 전환(NULL -> NOT NULL) 외 모든 열 불변.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.actor_member_id IS DISTINCT FROM OLD.actor_member_id
     OR NEW.dedup_key IS DISTINCT FROM OLD.dedup_key
     OR NEW.summary_line IS DISTINCT FROM OLD.summary_line
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_team_memory_notification payload columns are immutable (#7381)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    RAISE EXCEPTION 'agent_team_memory_notification read_at is monotonic (#7381)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_team_memory_notification_guard_trg ON agent_team_memory_notification;
CREATE TRIGGER agent_team_memory_notification_guard_trg
  BEFORE INSERT OR UPDATE ON agent_team_memory_notification
  FOR EACH ROW EXECUTE FUNCTION agent_team_memory_notification_guard();

ALTER TABLE agent_team_memory_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_team_memory_notification FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_team_memory_notification;
CREATE POLICY ws_isolation ON agent_team_memory_notification
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-team-memory-notification-lockdown (#7381; ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3).
-- Identical in the agent_team_memory_notifications migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE on agent_team_memory_notification (no
-- DELETE) and SELECT/INSERT on agent_team_memory_rollout (immutable). momo_notifier holds
-- column-only SELECT (workspace_id) on agent_team_memory_rollout for the two-pool rollout sweep
-- (zero BYPASSRLS writes). PUBLIC, every other runtime role, and every SET ROLE target hold zero
-- privileges. Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  c text;
  allowed text[];
  want boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_team_memory_notification', 'agent_team_memory_rollout'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN t = 'agent_team_memory_notification' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN t = 'agent_team_memory_rollout' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      IF t = 'agent_team_memory_rollout' AND r = 'momo_notifier' THEN
        EXECUTE format('GRANT SELECT (workspace_id) ON TABLE public.%I TO %I', t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
      IF t = 'agent_team_memory_rollout' THEN
        FOR c IN SELECT a.attname::text FROM pg_attribute a
                  WHERE a.attrelid = ('public.' || t)::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
          FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
            want := p = ANY (allowed)
                    OR (p = 'SELECT' AND r = 'momo_notifier' AND c = 'workspace_id');
            IF has_column_privilege(r, 'public.' || t, c, p) IS DISTINCT FROM want THEN
              RAISE EXCEPTION 'role % must % % on %.%',
                r, CASE WHEN want THEN 'hold' ELSE 'not hold' END, p, t, c;
            END IF;
          END LOOP;
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-team-memory-notification-lockdown
