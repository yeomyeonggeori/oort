-- 팀 에이전트 쉬게 하기 · 보관 · 되살리기 상태 표와 주인 알림 액션 확장 (#7658, ADR-0229 D1-8 · R17 · R18 · D3)
-- =============================================================================
-- #7658 (보1) — 팀 에이전트 수명 주기 표 `team_agent_lifecycle` (RLS FORCE · 역할 잠금)
-- 및 `agent_owner_notification.action` 제약 확장.
--
-- 불변식:
--   * `schema_v0.sql`과 기존 migration은 수정하지 않는다.
--   * 쓰기 경로 BYPASSRLS 없음, SECURITY DEFINER 없음, 새 BYPASSRLS 역할 0개.
--   * `archived` 전환은 `agent.classification_status = 'classified' AND agent.classification = 'team'`
--     행에만 허용한다(트리거로 DB 층에서도 봉인).
-- =============================================================================

CREATE TABLE IF NOT EXISTS team_agent_lifecycle (
  workspace_id     uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  agent_member_id  uuid NOT NULL,
  state            text NOT NULL DEFAULT 'active',
  archived_at      timestamptz,
  archived_by      uuid,
  restored_at      timestamptz,
  restored_by      uuid,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid,
  PRIMARY KEY (workspace_id, agent_member_id),
  CONSTRAINT team_agent_lifecycle_state_ck
    CHECK (state IN ('active', 'resting', 'archived')),
  CONSTRAINT team_agent_lifecycle_archive_shape_ck
    CHECK (
      (state = 'archived' AND archived_at IS NOT NULL AND archived_by IS NOT NULL)
      OR (state <> 'archived' AND archived_at IS NULL AND archived_by IS NULL)
    ),
  CONSTRAINT team_agent_lifecycle_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT team_agent_lifecycle_archived_by_fk
    FOREIGN KEY (workspace_id, archived_by) REFERENCES member (workspace_id, id),
  CONSTRAINT team_agent_lifecycle_restored_by_fk
    FOREIGN KEY (workspace_id, restored_by) REFERENCES member (workspace_id, id),
  CONSTRAINT team_agent_lifecycle_updated_by_fk
    FOREIGN KEY (workspace_id, updated_by) REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE team_agent_lifecycle IS
  '#7658 ADR-0229 D1-8 · R17 · R18: 팀 에이전트의 일하는 중/쉬는 중/보관 수명 주기 상태. 보관은 자리·옛 글·연결을 보존한 채 사용만 닫는다.';

CREATE INDEX IF NOT EXISTS team_agent_lifecycle_archived_idx
  ON team_agent_lifecycle (workspace_id, agent_member_id)
  WHERE archived_at IS NOT NULL;

CREATE OR REPLACE FUNCTION team_agent_lifecycle_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.agent a
      JOIN public.member m
        ON m.workspace_id = a.workspace_id AND m.id = a.member_id
     WHERE a.workspace_id = NEW.workspace_id
       AND a.member_id = NEW.agent_member_id
       AND m.kind = 'agent'
       AND a.classification_status = 'classified'
       AND a.classification = 'team'
  ) THEN
    RAISE EXCEPTION 'team_agent_lifecycle applies to classified team agents only (#7658)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.archived_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.archived_by AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'team_agent_lifecycle archived_by must be a human in the same workspace (#7658)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.restored_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.restored_by AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'team_agent_lifecycle restored_by must be a human in the same workspace (#7658)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.updated_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.updated_by AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'team_agent_lifecycle updated_by must be a human in the same workspace (#7658)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS team_agent_lifecycle_guard_trg ON team_agent_lifecycle;
CREATE TRIGGER team_agent_lifecycle_guard_trg
  BEFORE INSERT OR UPDATE ON team_agent_lifecycle
  FOR EACH ROW EXECUTE FUNCTION team_agent_lifecycle_guard();

ALTER TABLE team_agent_lifecycle ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_agent_lifecycle FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON team_agent_lifecycle;
CREATE POLICY ws_isolation ON team_agent_lifecycle
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- Extend agent_owner_notification.action to record team-agent wake/archive/restore notices (#7658).
ALTER TABLE agent_owner_notification
  DROP CONSTRAINT IF EXISTS agent_owner_notification_action_ck;
ALTER TABLE agent_owner_notification
  ADD CONSTRAINT agent_owner_notification_action_ck
    CHECK (action IN ('paused', 'resumed', 'archived', 'restored', 'suspended', 'removed'));

-- BEGIN team-agent-lifecycle-lockdown (#7658; ADR-0229 D1-8 · R17 · R18 · D3). Identical in
-- the team_agent_lifecycle migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes lifecycle state (no DELETE),
-- momo_worker reads to close archived runs/models/tools, momo_relay reads to stop outbound
-- events/doorbells for archived agents, and momo_helper_read reads for roster filtering.
-- All other runtime roles (including momo_notifier) hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['team_agent_lifecycle'] LOOP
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
        WHEN r IN ('momo_worker', 'momo_relay', 'momo_helper_read') THEN ARRAY['SELECT']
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
-- END team-agent-lifecycle-lockdown
