-- 함께 관리하는 주인의 팀 양도 · 개인으로 되돌리기 · 양도 후 본인 연결 해제 및 관리자 알림 표 (#7787 · 승3, ADR-0229 D1-4 · R16 · 위협/수용 기준, ADR-0198 증보 3 D9, ADR-0228 D1/위협)
-- =============================================================================
-- 불변식:
--   * `schema_v0.sql`과 기존 migration 001..296은 수정하지 않는다.
--   * 쓰기 경로 BYPASSRLS 없음, SECURITY DEFINER 없음, 새 BYPASSRLS 역할 0개.
--   * 모든 신규 테넌트 표는 workspace_id NOT NULL + (workspace_id, id) 복합 FK +
--     ENABLE/FORCE RLS + ws_isolation 정책을 가진다.
--   * `agent_owner_only_final_guard`(089/117)와 `agent_provider_pin` RLS 정책은 유지한다.
-- =============================================================================

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_source_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_source_ck CHECK (
    classification_source IS NULL OR classification_source IN (
      'self_registration',
      'team_registration',
      'assigned_key_registration',
      'legacy_personal_alias',
      'legacy_assigned_key',
      'legacy_owner_subscription',
      'legacy_team_registration',
      'legacy_cohosted_hermes',
      'legacy_team_hosted',
      'promoted_from_personal',
      'reverted_from_team'
    )
  );

CREATE TABLE IF NOT EXISTS agent_ownership_transition (
  id                           uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                 uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  agent_member_id              uuid NOT NULL,
  transition_seq               integer NOT NULL,
  transition_kind              text NOT NULL,
  actor_member_id              uuid NOT NULL,
  previous_co_owner_member_id  uuid,
  connection_owner_member_id   uuid,
  source_promotion_proposal_id uuid,
  personal_subscription_state  text NOT NULL,
  personal_key_state           text NOT NULL,
  personal_app_state           text NOT NULL,
  owner_pays_confirmed         boolean NOT NULL DEFAULT false,
  retained_personal_link_id    uuid,
  created_at                   timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT agent_ownership_transition_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT agent_ownership_transition_seq_uq UNIQUE (workspace_id, agent_member_id, transition_seq),
  CONSTRAINT agent_ownership_transition_seq_ck CHECK (transition_seq >= 1),
  CONSTRAINT agent_ownership_transition_kind_ck CHECK (
    transition_kind IN ('transfer_to_team', 'revert_to_personal', 'detach_personal_connection')
  ),
  CONSTRAINT agent_ownership_transition_sub_state_ck CHECK (
    personal_subscription_state IN ('none', 'detached', 'retained')
  ),
  CONSTRAINT agent_ownership_transition_key_state_ck CHECK (
    personal_key_state IN ('none', 'detached', 'retained')
  ),
  CONSTRAINT agent_ownership_transition_app_state_ck CHECK (
    personal_app_state IN ('none', 'detached', 'retained_suspended', 'restored')
  ),
  CONSTRAINT agent_ownership_transition_kind_shape_ck CHECK (
    (
      transition_kind = 'transfer_to_team'
      AND previous_co_owner_member_id IS NOT NULL
      AND personal_app_state IN ('none', 'detached')
    )
    OR (
      transition_kind = 'revert_to_personal'
      AND previous_co_owner_member_id IS NOT NULL
      AND source_promotion_proposal_id IS NOT NULL
      AND personal_app_state IN ('none', 'detached', 'restored')
    )
    OR (
      transition_kind = 'detach_personal_connection'
      AND previous_co_owner_member_id IS NULL
      AND connection_owner_member_id IS NOT NULL
      AND personal_app_state IN ('none', 'detached', 'retained_suspended')
    )
  ),
  CONSTRAINT agent_ownership_transition_owner_pays_ck CHECK (
    (
      personal_subscription_state <> 'retained'
      AND personal_key_state <> 'retained'
    )
    OR owner_pays_confirmed
  ),
  CONSTRAINT agent_ownership_transition_retained_key_ck CHECK (
    personal_key_state <> 'retained'
    OR (retained_personal_link_id IS NOT NULL AND connection_owner_member_id IS NOT NULL)
  ),
  CONSTRAINT agent_ownership_transition_retained_sub_ck CHECK (
    personal_subscription_state <> 'retained'
    OR connection_owner_member_id IS NOT NULL
  ),
  CONSTRAINT agent_ownership_transition_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_ownership_transition_actor_fk
    FOREIGN KEY (workspace_id, actor_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_ownership_transition_prev_co_owner_fk
    FOREIGN KEY (workspace_id, previous_co_owner_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_ownership_transition_conn_owner_fk
    FOREIGN KEY (workspace_id, connection_owner_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_ownership_transition_proposal_fk
    FOREIGN KEY (workspace_id, source_promotion_proposal_id) REFERENCES agent_promotion_proposal (workspace_id, id),
  CONSTRAINT agent_ownership_transition_retained_link_fk
    FOREIGN KEY (retained_personal_link_id) REFERENCES personal_provider_link (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_ownership_transition_one_revert_per_promotion_uq
  ON agent_ownership_transition (workspace_id, source_promotion_proposal_id)
  WHERE transition_kind = 'revert_to_personal' AND source_promotion_proposal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_ownership_transition_agent_latest_idx
  ON agent_ownership_transition (workspace_id, agent_member_id, transition_seq DESC);

CREATE INDEX IF NOT EXISTS agent_ownership_transition_proposal_latest_idx
  ON agent_ownership_transition (workspace_id, source_promotion_proposal_id, transition_seq DESC)
  WHERE source_promotion_proposal_id IS NOT NULL;

COMMENT ON TABLE agent_ownership_transition IS
  '#7787 ADR-0229 D1-4 · R16 · ADR-0198 증보 3 D9: 함께 관리하는 주인의 팀 양도 · 개인으로 되돌리기 · 양도 후 본인 개인 연결 해제의 불변 이력 장부.';

CREATE OR REPLACE FUNCTION agent_ownership_transition_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prop_owner uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'agent_ownership_transition rows are immutable once recorded (#7787)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.source_promotion_proposal_id IS NOT NULL THEN
    SELECT p.owner_member_id
      INTO v_prop_owner
      FROM public.agent_promotion_proposal p
     WHERE p.workspace_id = NEW.workspace_id
       AND p.id = NEW.source_promotion_proposal_id
       AND p.agent_member_id = NEW.agent_member_id
       AND p.status = 'promoted';

    IF v_prop_owner IS NULL THEN
      RAISE EXCEPTION 'agent_ownership_transition source_promotion_proposal_id must reference a promoted proposal for the same agent (#7787)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.transition_kind = 'revert_to_personal'
       AND (v_prop_owner IS DISTINCT FROM NEW.actor_member_id
            OR NEW.previous_co_owner_member_id IS DISTINCT FROM NEW.actor_member_id) THEN
      RAISE EXCEPTION 'revert_to_personal requires the promoted co-managing owner (#7787)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.retained_personal_link_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.personal_provider_link l
     WHERE l.id = NEW.retained_personal_link_id
       AND l.workspace_id = NEW.workspace_id
       AND l.owner_member_id = NEW.connection_owner_member_id
       AND l.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'retained_personal_link_id must belong to connection_owner_member_id in the same workspace (#7787)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_ownership_transition_guard_trg ON agent_ownership_transition;
CREATE TRIGGER agent_ownership_transition_guard_trg
  BEFORE INSERT OR UPDATE ON agent_ownership_transition
  FOR EACH ROW EXECUTE FUNCTION agent_ownership_transition_guard();

ALTER TABLE agent_ownership_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_ownership_transition FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_ownership_transition;
CREATE POLICY ws_isolation ON agent_ownership_transition
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS agent_ownership_transition_notification (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id        uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  transition_id       uuid NOT NULL,
  recipient_member_id uuid NOT NULL,
  agent_member_id     uuid NOT NULL,
  transition_kind     text NOT NULL,
  team_memory_allowed boolean NOT NULL,
  remaining_grants    jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary_line        text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  read_at             timestamptz,
  CONSTRAINT agent_ownership_transition_notification_dedup_uq
    UNIQUE (workspace_id, transition_id, recipient_member_id),
  CONSTRAINT agent_ownership_transition_notification_kind_ck CHECK (
    transition_kind IN ('transfer_to_team', 'revert_to_personal')
  ),
  CONSTRAINT agent_ownership_transition_notification_grants_ck CHECK (
    jsonb_typeof(remaining_grants) = 'array'
    AND octet_length(remaining_grants::text) <= 16384
  ),
  CONSTRAINT agent_ownership_transition_notification_summary_ck CHECK (
    char_length(summary_line) BETWEEN 1 AND 280
    AND octet_length(summary_line) <= 512
  ),
  CONSTRAINT agent_ownership_transition_notification_read_at_ck CHECK (
    read_at IS NULL OR read_at >= created_at
  ),
  CONSTRAINT agent_ownership_transition_notification_transition_fk
    FOREIGN KEY (workspace_id, transition_id) REFERENCES agent_ownership_transition (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_ownership_transition_notification_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id) REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_ownership_transition_notification_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS agent_ownership_transition_notification_inbox_idx
  ON agent_ownership_transition_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

COMMENT ON TABLE agent_ownership_transition_notification IS
  '#7787 ADR-0198 증보 3 D9 · ADR-0229 R16: 팀 양도 · 개인 되돌리기와 같은 거래에 공간 관리자와 채널 승인 관리자에게 남기는 알림. 남는 승인의 자리·단계(볼 수 없는 비공개 채널 이름·번호 가림)와 팀 기억 허용 여부만 담는다.';

CREATE OR REPLACE FUNCTION agent_ownership_transition_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.read_at IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_ownership_transition_notification must start unread (#7787)'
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
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_ownership_transition_notification recipient must be an active non-guest human member (#7787)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.transition_id IS DISTINCT FROM OLD.transition_id
     OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.transition_kind IS DISTINCT FROM OLD.transition_kind
     OR NEW.team_memory_allowed IS DISTINCT FROM OLD.team_memory_allowed
     OR NEW.remaining_grants IS DISTINCT FROM OLD.remaining_grants
     OR NEW.summary_line IS DISTINCT FROM OLD.summary_line
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_ownership_transition_notification payload columns are immutable (#7787)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    RAISE EXCEPTION 'agent_ownership_transition_notification read_at is monotonic (#7787)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_ownership_transition_notification_guard_trg
  ON agent_ownership_transition_notification;
CREATE TRIGGER agent_ownership_transition_notification_guard_trg
  BEFORE INSERT OR UPDATE ON agent_ownership_transition_notification
  FOR EACH ROW EXECUTE FUNCTION agent_ownership_transition_notification_guard();

ALTER TABLE agent_ownership_transition_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_ownership_transition_notification FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_ownership_transition_notification;
CREATE POLICY ws_isolation ON agent_ownership_transition_notification
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-ownership-transition-lockdown (#7787; ADR-0229 D1-4 · R16 · ADR-0198 증보 3 D9). Identical in
-- 298_agent_ownership_transitions.sql, infra/rust/sql/bootstrap_roles.sql, and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes append-only transitions and
-- notifications (no DELETE); momo_worker reads agent_ownership_transition to enforce detached
-- personal keys and reverted team provider pins. All other runtime roles and PUBLIC hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_ownership_transition', 'agent_ownership_transition_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'agent_ownership_transition' THEN ARRAY['SELECT', 'INSERT']
        WHEN r = 'momo_app' AND t = 'agent_ownership_transition_notification' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'agent_ownership_transition' THEN ARRAY['SELECT']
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
-- END agent-ownership-transition-lockdown
