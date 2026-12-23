-- 미리 승인한 에이전트 초대 표 · 연결의 들어온 길 · 주인 알림 행동 둘 (#8079, ADR-0162 증보 18)
-- =============================================================================
-- 321_agent_invites.sql — 미리 승인한 초대 (#8079, ADR-0162 증보 18 IV1 ~ IV7, Accepted 2026-12-22)
--
-- 1) hosted_agent_connection.entry_path ('pairing' | 'invite'). 초대로 만든 연결은 연결 값이 없다
--    (해시 NULL). 만든 뒤에는 바뀌지 않는다.
-- 2) agent_invite — 채널 하나 · 권한 · 초대한 사람 · 만료를 담은 승인 한 줄. 코드는 SHA-256만 둔다.
--    담긴 승인은 만든 뒤 바뀌지 않고, 끝난 초대는 되살아나지 않는다(트리거).
-- 3) agent_owner_notification 행동 둘(invite_entered · invite_reused)과 행위자 가드.
--
-- 번호 맞추기(IV8, 다음 조각)가 쓸 ticket_hash · match_number 칸과 'number_pending' · 'number' 값은
-- 증보 18 「저장」대로 자리만 둔다. 지금 쓰는 길은 없다.
-- 스위치(MOMO_AGENT_INVITES_ENABLED)는 처음 값이 꺼짐이라 이 파일만으로 열리는 길은 0이다.
-- =============================================================================

-- ---- 1. 연결의 들어온 길 --------------------------------------------------------
ALTER TABLE hosted_agent_connection
  ADD COLUMN entry_path text NOT NULL DEFAULT 'pairing'
    CONSTRAINT hosted_agent_connection_entry_path_ck CHECK (entry_path IN ('pairing', 'invite'));

COMMENT ON COLUMN hosted_agent_connection.entry_path IS
  '#8079 / ADR-0162 증보 18: pairing = 연결 값 · 동의로 들어오는 길, invite = 미리 승인한 초대. 만든 뒤 바뀌지 않고, invite에는 연결 값 해시가 없다.';

ALTER TABLE hosted_agent_connection
  DROP CONSTRAINT hosted_agent_connection_pairing_shape_ck,
  ADD CONSTRAINT hosted_agent_connection_pairing_shape_ck CHECK (
    status <> 'pairing_pending'
    OR (auth_mode = 'static_bearer' AND entry_path = 'pairing'
      AND pairing_challenge_hash IS NOT NULL
      AND pairing_expires_at IS NOT NULL AND pairing_consumed_at IS NULL)
    OR (auth_mode = 'static_bearer' AND entry_path = 'invite'
      AND pairing_challenge_hash IS NULL
      AND pairing_expires_at IS NOT NULL AND pairing_consumed_at IS NULL)
    OR (auth_mode = 'oauth' AND pairing_challenge_hash IS NULL
      AND pairing_consumed_at IS NULL)
  ),
  ADD CONSTRAINT hosted_agent_connection_invite_shape_ck CHECK (
    entry_path <> 'invite'
    OR (auth_mode = 'static_bearer' AND pairing_challenge_hash IS NULL)
  );

CREATE FUNCTION hosted_agent_connection_entry_path_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.entry_path IS DISTINCT FROM OLD.entry_path THEN
    RAISE EXCEPTION 'hosted_agent_connection.entry_path cannot change (#8079)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER hosted_agent_connection_entry_path_guard_trg
  BEFORE UPDATE ON hosted_agent_connection
  FOR EACH ROW EXECUTE FUNCTION hosted_agent_connection_entry_path_guard();

-- ---- 2. 초대 --------------------------------------------------------------------
CREATE TABLE agent_invite (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id         uuid NOT NULL,
  agent_member_id       uuid NOT NULL,
  channel_id            uuid NOT NULL,
  invited_by_member_id  uuid NOT NULL,
  approved_scopes       text[] NOT NULL,
  entry                 text NOT NULL DEFAULT 'direct',
  status                text NOT NULL DEFAULT 'pending',
  closed_reason         text,
  code_hash             bytea NOT NULL,
  ticket_hash           bytea,
  match_number          text,
  credential_token_id   uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  redeemed_at           timestamptz,
  entered_at            timestamptz,
  reused_at             timestamptz,
  ended_at              timestamptz,
  CONSTRAINT agent_invite_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT agent_invite_code_hash_uk UNIQUE (code_hash),
  CONSTRAINT agent_invite_connection_fk
    FOREIGN KEY (workspace_id, connection_id, agent_member_id)
    REFERENCES hosted_agent_connection (workspace_id, id, agent_member_id) ON DELETE CASCADE,
  CONSTRAINT agent_invite_channel_fk
    FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_invite_inviter_fk
    FOREIGN KEY (workspace_id, invited_by_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_invite_credential_fk
    FOREIGN KEY (workspace_id, credential_token_id) REFERENCES token (workspace_id, id),
  CONSTRAINT agent_invite_entry_ck CHECK (entry IN ('direct', 'number')),
  CONSTRAINT agent_invite_status_ck CHECK (
    status IN ('pending', 'number_pending', 'redeemed', 'entered', 'expired', 'cancelled', 'closed')),
  CONSTRAINT agent_invite_closed_reason_ck CHECK (
    (status = 'closed') = (closed_reason IS NOT NULL)
    AND (closed_reason IS NULL OR closed_reason IN (
      'reused_before_entry', 'first_connect_timeout', 'inviter_not_eligible',
      'channel_not_eligible', 'agent_not_eligible', 'number_declined', 'disabled'))),
  -- 바로 들어오는 초대의 권한은 닫힌 다섯과 정확히 같다(IV6). 다른 묶음은 번호 맞추기(IV8)만.
  CONSTRAINT agent_invite_scopes_ck CHECK (
    (entry = 'direct'
      AND cardinality(approved_scopes) = 5
      AND approved_scopes @> ARRAY['agent:port:connect', 'agent:inbox:read', 'agent:jobs:read',
                                   'agent:runs:callback', 'messages:write']::text[])
    OR (entry = 'number'
      AND 'agent:port:connect' = ANY (approved_scopes)
      AND approved_scopes <@ ARRAY['agent:port:connect', 'agent:inbox:read', 'messages:read',
                                   'messages:write', 'agent:jobs:read', 'agent:runs:callback',
                                   'workspace:propose', 'workspace:initiate']::text[])),
  CONSTRAINT agent_invite_code_hash_ck CHECK (octet_length(code_hash) = 32),
  CONSTRAINT agent_invite_expiry_ck CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  CONSTRAINT agent_invite_progress_ck CHECK (
    (status <> 'number_pending' OR (entry = 'number' AND ticket_hash IS NOT NULL AND match_number IS NOT NULL))
    AND (status NOT IN ('redeemed', 'entered') OR (redeemed_at IS NOT NULL AND credential_token_id IS NOT NULL))
    AND ((status = 'entered') = (entered_at IS NOT NULL))
    AND (reused_at IS NULL OR redeemed_at IS NOT NULL)
    AND ((status IN ('expired', 'cancelled', 'closed')) = (ended_at IS NOT NULL)))
);

COMMENT ON TABLE agent_invite IS
  '#8079 / ADR-0162 증보 18: 사람이 미리 승인한 에이전트 초대 한 장. 코드 · 자격 원문은 없다(SHA-256만). 승인한 내용은 만든 뒤 바뀌지 않고 끝난 초대는 되살아나지 않는다.';

CREATE UNIQUE INDEX agent_invite_connection_open_uniq
  ON agent_invite (workspace_id, connection_id)
  WHERE status IN ('pending', 'number_pending', 'redeemed');
CREATE INDEX agent_invite_connection_idx ON agent_invite (workspace_id, connection_id, created_at DESC, id DESC);
CREATE INDEX agent_invite_inviter_idx ON agent_invite (workspace_id, invited_by_member_id, created_at DESC, id DESC);
CREATE INDEX agent_invite_channel_idx ON agent_invite (workspace_id, channel_id, created_at DESC, id DESC);
CREATE INDEX agent_invite_agent_idx ON agent_invite (workspace_id, agent_member_id);

CREATE FUNCTION agent_invite_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.invited_by_member_id IS DISTINCT FROM OLD.invited_by_member_id
     OR NEW.approved_scopes IS DISTINCT FROM OLD.approved_scopes
     OR NEW.entry IS DISTINCT FROM OLD.entry
     OR NEW.code_hash IS DISTINCT FROM OLD.code_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'agent_invite approval columns are immutable (#8079)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('entered', 'expired', 'cancelled', 'closed')
     AND (NEW.status IS DISTINCT FROM OLD.status
          OR NEW.closed_reason IS DISTINCT FROM OLD.closed_reason) THEN
    RAISE EXCEPTION 'an ended or entered agent_invite cannot change state (#8079)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.reused_at IS NOT NULL AND NEW.reused_at IS DISTINCT FROM OLD.reused_at)
     OR (OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at)
     OR (OLD.credential_token_id IS NOT NULL
         AND NEW.credential_token_id IS DISTINCT FROM OLD.credential_token_id) THEN
    RAISE EXCEPTION 'agent_invite use columns cannot change once set (#8079)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER agent_invite_guard_trg
  BEFORE UPDATE ON agent_invite
  FOR EACH ROW EXECUTE FUNCTION agent_invite_guard();

ALTER TABLE agent_invite ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_invite FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_invite
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-invite-lockdown (#8079; ADR-0162 증보 18). Identical in the agent_invites migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql.
-- Only the api (momo_app, RLS-bound) reads, creates and updates agent_invite (no DELETE: the row is
-- the record of who approved what). PUBLIC and every other runtime role hold no privilege.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_invite'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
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
-- END agent-invite-lockdown

-- ---- 3. 주인 알림의 새 행동 둘 ----------------------------------------------------
ALTER TABLE agent_owner_notification
  DROP CONSTRAINT IF EXISTS agent_owner_notification_action_ck;
ALTER TABLE agent_owner_notification
  ADD CONSTRAINT agent_owner_notification_action_ck
  CHECK (action IN ('paused', 'resumed', 'archived', 'restored', 'suspended', 'removed', 'profile_changed',
                    'invite_entered', 'invite_reused'))
  NOT VALID;
ALTER TABLE agent_owner_notification
  VALIDATE CONSTRAINT agent_owner_notification_action_ck;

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

  -- 초대 행동 둘(#8079, ADR-0162 증보 18 IV7)은 행위자가 이 줄의 전용 에이전트일 때만, 나머지 행동은
  -- 전처럼 사람일 때만 받는다. 에이전트가 관리자의 멈춤 · 내보내기를 지어내거나 사람이 초대 알림을
  -- 지어낼 수 없다.
  IF NEW.action IN ('invite_entered', 'invite_reused') THEN
    IF NEW.actor_member_id IS DISTINCT FROM NEW.agent_member_id THEN
      RAISE EXCEPTION 'agent_owner_notification invite actions are recorded by the invited agent itself (#8079)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NOT EXISTS (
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
