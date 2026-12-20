-- agent_channel_access_request & agent_channel_access_notification — #7663 (ADR-0229 R23 · R24 · D3)
-- =============================================================================
-- (ADR-0229 R23 · R24 · D3 「읽는 단계」 · 위협 표 「팀 기록에서 개인 자료나
--  채널 내용이 드러남」)
-- =============================================================================

-- ---- 1. agent_channel_read_grant.grant_source에 'access_request' 허용 추가 --------
ALTER TABLE agent_channel_read_grant
  DROP CONSTRAINT agent_channel_read_grant_source_ck;

ALTER TABLE agent_channel_read_grant
  ADD CONSTRAINT agent_channel_read_grant_source_ck CHECK (
    grant_source IN ('legacy_team_migration', 'direct_channel_add', 'access_request')
  );

-- ---- 2. 채널 안 접근 요청 카드 표 ---------------------------------------------------
CREATE TABLE agent_channel_access_request (
  id                      uuid        PRIMARY KEY DEFAULT uuidv7(),
  workspace_id            uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id              uuid        NOT NULL,
  agent_member_id         uuid        NOT NULL,
  requested_tier          text        NOT NULL,
  requester_kind          text        NOT NULL,
  requested_by_member_id  uuid        NOT NULL,
  run_id                  uuid,
  card_message_id         uuid,
  status                  text        NOT NULL DEFAULT 'pending',
  decided_by_member_id    uuid,
  decided_at              timestamptz,
  approved_grant_id       uuid,
  decided_as_fallback     boolean     NOT NULL DEFAULT false,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agent_channel_access_request_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT agent_channel_access_request_tier_ck CHECK (
    requested_tier IN ('since_approved', 'history')
  ),
  CONSTRAINT agent_channel_access_request_requester_kind_ck CHECK (
    requester_kind IN ('human', 'agent')
  ),
  CONSTRAINT agent_channel_access_request_requester_shape_ck CHECK (
    (requester_kind = 'agent' AND run_id IS NOT NULL AND requested_by_member_id = agent_member_id)
    OR (requester_kind = 'human' AND run_id IS NULL AND requested_by_member_id <> agent_member_id)
  ),
  CONSTRAINT agent_channel_access_request_status_ck CHECK (
    status IN ('pending', 'approved', 'declined')
  ),
  CONSTRAINT agent_channel_access_request_decided_ck CHECK (
    (status = 'pending') = (decided_at IS NULL)
    AND (status = 'pending') = (decided_by_member_id IS NULL)
    AND (status = 'approved') = (approved_grant_id IS NOT NULL)
  ),
  CONSTRAINT agent_channel_access_request_channel_fk
    FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id),
  CONSTRAINT agent_channel_access_request_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_channel_access_request_requested_by_fk
    FOREIGN KEY (workspace_id, requested_by_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_channel_access_request_run_fk
    FOREIGN KEY (workspace_id, run_id) REFERENCES agent_run (workspace_id, id),
  CONSTRAINT agent_channel_access_request_card_msg_fk
    FOREIGN KEY (workspace_id, card_message_id) REFERENCES message (workspace_id, id),
  CONSTRAINT agent_channel_access_request_decided_by_fk
    FOREIGN KEY (workspace_id, decided_by_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_channel_access_request_grant_fk
    FOREIGN KEY (workspace_id, approved_grant_id) REFERENCES agent_channel_read_grant (workspace_id, id)
);

COMMENT ON TABLE agent_channel_access_request IS
  '#7663 ADR-0229 R23 · R24 · D3: 에이전트 채널 읽기 단계 요청 카드와 승인·거절 상태. 열린(pending) 카드는 (workspace_id, channel_id, agent_member_id, requested_tier)당 최대 1건이며, 카드만으로는 읽기 범위가 넓어지지 않는다.';

CREATE UNIQUE INDEX agent_channel_access_request_one_pending_uq
  ON agent_channel_access_request (workspace_id, channel_id, agent_member_id, requested_tier)
  WHERE status = 'pending';

CREATE INDEX agent_channel_access_request_latest_idx
  ON agent_channel_access_request (
    workspace_id, channel_id, agent_member_id, requested_tier, created_at DESC, id DESC
  );

CREATE FUNCTION agent_channel_access_request_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending'
       OR NEW.decided_at IS NOT NULL
       OR NEW.decided_by_member_id IS NOT NULL
       OR NEW.approved_grant_id IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_channel_access_request must start pending (ADR-0229 R23)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.channel c
       WHERE c.workspace_id = NEW.workspace_id
         AND c.id = NEW.channel_id
         AND c.kind IN ('public', 'private')
         AND c.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_channel_access_request requires an active public or private channel in the same workspace (ADR-0229 R23)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.agent a
          ON a.workspace_id = m.workspace_id
         AND a.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.agent_member_id
         AND m.kind = 'agent'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_channel_access_request target must be an active agent in the same workspace (ADR-0229 R23)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.requester_kind = 'human' AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.requested_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'human requester must be an active non-guest human in the same workspace (ADR-0229 R23)'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.requested_tier IS DISTINCT FROM OLD.requested_tier
     OR NEW.requester_kind IS DISTINCT FROM OLD.requester_kind
     OR NEW.requested_by_member_id IS DISTINCT FROM OLD.requested_by_member_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_channel_access_request identity columns are immutable (ADR-0229 R23/R24)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.card_message_id IS NOT NULL AND NEW.card_message_id IS DISTINCT FROM OLD.card_message_id THEN
    RAISE EXCEPTION 'agent_channel_access_request card_message_id is immutable once attached (#7663)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'settled agent_channel_access_request is immutable (ADR-0229 R24)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.decided_by_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.member m
      JOIN public.workspace_membership wm
        ON wm.workspace_id = m.workspace_id
       AND wm.member_id = m.id
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.decided_by_member_id
       AND m.kind = 'human'
       AND m.status = 'active'
       AND m.deleted_at IS NULL
       AND wm.role <> 'guest'
  ) THEN
    RAISE EXCEPTION 'agent_channel_access_request decider must be an active non-guest human in the same workspace (ADR-0229 R24)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER agent_channel_access_request_guard_trg
  BEFORE INSERT OR UPDATE ON agent_channel_access_request
  FOR EACH ROW EXECUTE FUNCTION agent_channel_access_request_guard();

ALTER TABLE agent_channel_access_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_channel_access_request FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_channel_access_request
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 3. 채널 접근 관리자 알림 표 ----------------------------------------------------
CREATE TABLE agent_channel_access_notification (
  id                   uuid        PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  recipient_member_id  uuid        NOT NULL,
  kind                 text        NOT NULL,
  channel_id           uuid        NOT NULL,
  agent_member_id      uuid        NOT NULL,
  request_id           uuid,
  grant_id             uuid,
  requested_tier       text,
  execution_place      text,
  dedup_key            text        NOT NULL,
  summary_line         text        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  read_at              timestamptz,

  CONSTRAINT agent_channel_access_notification_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_channel_access_notification_channel_fk
    FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT agent_channel_access_notification_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_channel_access_notification_request_fk
    FOREIGN KEY (workspace_id, request_id)
    REFERENCES agent_channel_access_request (workspace_id, id),
  CONSTRAINT agent_channel_access_notification_grant_fk
    FOREIGN KEY (workspace_id, grant_id)
    REFERENCES agent_channel_read_grant (workspace_id, id),

  CONSTRAINT agent_channel_access_notification_kind_ck CHECK (
    kind IN ('fallback_decision_needed', 'execution_place_moved_outside')
  ),
  CONSTRAINT agent_channel_access_notification_shape_ck CHECK (
    (kind = 'fallback_decision_needed'
       AND request_id IS NOT NULL
       AND grant_id IS NULL
       AND requested_tier IN ('since_approved', 'history')
       AND execution_place IS NULL)
    OR (kind = 'execution_place_moved_outside'
       AND request_id IS NULL
       AND grant_id IS NOT NULL
       AND requested_tier IS NULL
       AND execution_place IN ('local_machine', 'external_connection'))
  ),
  CONSTRAINT agent_channel_access_notification_dedup_key_ck CHECK (
    octet_length(dedup_key) BETWEEN 1 AND 200
  ),
  CONSTRAINT agent_channel_access_notification_summary_line_ck CHECK (
    char_length(summary_line) BETWEEN 1 AND 280
    AND octet_length(summary_line) <= 512
  ),
  CONSTRAINT agent_channel_access_notification_read_at_ck CHECK (
    read_at IS NULL OR read_at >= created_at
  ),
  CONSTRAINT agent_channel_access_notification_dedup_uq
    UNIQUE (workspace_id, recipient_member_id, kind, dedup_key)
);

COMMENT ON TABLE agent_channel_access_notification IS
  '#7663 ADR-0229 R24: 채널 밖 대리 결정 알림 및 승인 뒤 실행 자리 서버 밖 이동 알림. 채널 이름과 글 본문을 싣지 않는다.';

CREATE INDEX agent_channel_access_notification_inbox_idx
  ON agent_channel_access_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE FUNCTION agent_channel_access_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.read_at IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_channel_access_notification must start unread (#7663)'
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
      RAISE EXCEPTION 'agent_channel_access_notification recipient must be an active non-guest human in the same workspace (#7663)'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.request_id IS DISTINCT FROM OLD.request_id
     OR NEW.grant_id IS DISTINCT FROM OLD.grant_id
     OR NEW.requested_tier IS DISTINCT FROM OLD.requested_tier
     OR NEW.execution_place IS DISTINCT FROM OLD.execution_place
     OR NEW.dedup_key IS DISTINCT FROM OLD.dedup_key
     OR NEW.summary_line IS DISTINCT FROM OLD.summary_line
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_channel_access_notification payload columns are immutable (#7663)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    RAISE EXCEPTION 'agent_channel_access_notification read_at is monotonic (#7663)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER agent_channel_access_notification_guard_trg
  BEFORE INSERT OR UPDATE ON agent_channel_access_notification
  FOR EACH ROW EXECUTE FUNCTION agent_channel_access_notification_guard();

ALTER TABLE agent_channel_access_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_channel_access_notification FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_channel_access_notification
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 4. 역할 잠금 -------------------------------------------------------------------
-- BEGIN agent-channel-access-request-lockdown (#7663; ADR-0229 R23 · R24 · D3).
-- Identical in the agent_channel_access_request migration, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- Only the RLS-bound application role (momo_app) holds minimal privileges: SELECT/INSERT/UPDATE
-- on agent_channel_access_request and agent_channel_access_notification (no DELETE). PUBLIC,
-- all BYPASSRLS runtime roles, and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_channel_access_request', 'agent_channel_access_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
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
-- END agent-channel-access-request-lockdown
