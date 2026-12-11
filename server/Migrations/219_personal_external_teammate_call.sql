-- 개인 바깥 연결의 팀원 호출: 주인 열 · 채널마다 호출 값 · 확인 뒤 전달 요청 · 앉히기 요청 (#6760)
-- =============================================================================
-- 219_personal_external_teammate_call — #6760
--   (ADR-0162 증보 13 PX1 ~ PX6 · ADR-0193 D19 증보 T1 · T3 · T5 · ADR-0229 R87 ~ R92)
--
-- 멤버가 자기 것으로 붙인 바깥 연결(「개인 바깥 연결」)의 상태를 연다:
--   * agent.personal_external_owner_id   개인 바깥 연결의 주인(만든 사람). NULL = 그 밖의 모든 에이전트.
--   * hosted_channel_call_policy         채널마다의 팀원 호출 값(주인만 · 팀원도 · 확인 뒤 전달).
--                                        행이 없으면 「주인만」(앉은 처음 값).
--   * hosted_teammate_forward            「확인 뒤 전달」 요청(주인이 넘기기 전에는 일감 0).
--                                        요청 때의 본문 해시를 담아, 넘길 때 글이 바뀌었으면 일감 0.
--   * hosted_seat_request                주인의 채널 앉히기 요청(승인 전 대기 행일 뿐 — 승인 집합을
--                                        쓰는 함수는 confirm · consent · grant 셋 그대로).
--
-- 불변식:
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 089의 owner_only 모양 제약 · 한 방향 트리거,
--     139, 205/210의 분류 제약은 그 행들에 그대로 남는다. 개인 바깥 연결은 invocation_scope =
--     'workspace' · classification = 'personal'로 저장되고, 주인의 자리는 새 열이 맡는다.
--   * 새 열은 「주인 = owner_human_id · 분류 개인 · 저장 범위 workspace」일 때만 값을 가진다(CHECK).
--   * 세 새 표는 테넌트 표다: workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation,
--     모든 FK는 (workspace_id, id) 복합 FK라 다른 공간의 행을 가리키지 못한다.
--   * 역할 잠금(personal-external-teammate-call-lockdown): momo_app만 SELECT/INSERT/UPDATE(DELETE 없음),
--     momo_worker · momo_notifier는 hosted_channel_call_policy SELECT만(그 역할이 이미 도는 술어가 그
--     표를 읽는다 — 블록 주석의 코드 자리), 그 밖의 역할 · PUBLIC은 0. 새 BYPASSRLS 역할 0개.
-- =============================================================================

-- ---- 1. 개인 바깥 연결의 주인 ------------------------------------------------------
ALTER TABLE agent ADD COLUMN personal_external_owner_id uuid;
ALTER TABLE agent
  ADD CONSTRAINT agent_personal_external_owner_fk
    FOREIGN KEY (workspace_id, personal_external_owner_id) REFERENCES member (workspace_id, id);
ALTER TABLE agent
  ADD CONSTRAINT agent_personal_external_owner_ck CHECK (
    personal_external_owner_id IS NULL
    OR (owner_human_id IS NOT NULL
        AND personal_external_owner_id = owner_human_id
        AND classification = 'personal'
        AND invocation_scope = 'workspace')
  );
CREATE INDEX agent_personal_external_owner_idx
  ON agent (workspace_id, personal_external_owner_id)
  WHERE personal_external_owner_id IS NOT NULL;
COMMENT ON COLUMN agent.personal_external_owner_id IS
  '#6760 ADR-0162 증보 13 PX1: non-NULL = a member''s own external connection. Its owner calls it; a teammate only where hosted_channel_call_policy lets them in. NULL for every other agent.';

-- ---- 2. 채널마다의 팀원 호출 값 -------------------------------------------------------
CREATE TABLE hosted_channel_call_policy (
  workspace_id      uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id   uuid NOT NULL,
  channel_id        uuid NOT NULL,
  value             text NOT NULL,
  set_by_member_id  uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hosted_channel_call_policy_pk PRIMARY KEY (workspace_id, agent_member_id, channel_id),
  CONSTRAINT hosted_channel_call_policy_value_ck CHECK (
    value IN ('owner_only', 'teammates', 'confirm_first')
  ),
  CONSTRAINT hosted_channel_call_policy_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT hosted_channel_call_policy_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT hosted_channel_call_policy_set_by_fk FOREIGN KEY (workspace_id, set_by_member_id)
    REFERENCES member (workspace_id, id)
);
COMMENT ON TABLE hosted_channel_call_policy IS
  '#6760 ADR-0193 D19 증보 T1: a personal external connection''s per-channel teammate-call value. No row = owner_only (the seated default). Its owner alone changes it; every change is audited.';
ALTER TABLE hosted_channel_call_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted_channel_call_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON hosted_channel_call_policy
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 3. 「확인 뒤 전달」 요청 ----------------------------------------------------------
CREATE TABLE hosted_teammate_forward (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id       uuid NOT NULL,
  connection_id         uuid NOT NULL,
  channel_id            uuid NOT NULL,
  message_id            uuid NOT NULL,
  root_id               uuid,
  requester_member_id   uuid NOT NULL,
  -- 요청 때의 부른 글 본문 해시(sha256). 넘길 때 지금 본문의 해시와 다르면 넘기지 않는다 —
  -- 주인이 확인한 글과 바깥으로 나가는 글이 같다.
  body_sha256           bytea NOT NULL,
  status                text NOT NULL DEFAULT 'pending',
  expires_at            timestamptz NOT NULL,
  decided_at            timestamptz,
  decided_by_member_id  uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hosted_teammate_forward_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT hosted_teammate_forward_once_uk UNIQUE (workspace_id, agent_member_id, message_id),
  CONSTRAINT hosted_teammate_forward_status_ck CHECK (
    status IN ('pending', 'forwarded', 'declined', 'expired', 'cancelled')
  ),
  CONSTRAINT hosted_teammate_forward_decided_ck CHECK ((status = 'pending') = (decided_at IS NULL)),
  CONSTRAINT hosted_teammate_forward_body_sha256_ck CHECK (octet_length(body_sha256) = 32),
  CONSTRAINT hosted_teammate_forward_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT hosted_teammate_forward_connection_fk FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection (workspace_id, id),
  CONSTRAINT hosted_teammate_forward_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT hosted_teammate_forward_requester_fk FOREIGN KEY (workspace_id, requester_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT hosted_teammate_forward_decided_by_fk FOREIGN KEY (workspace_id, decided_by_member_id)
    REFERENCES member (workspace_id, id)
);
CREATE INDEX hosted_teammate_forward_pending_idx
  ON hosted_teammate_forward (workspace_id, agent_member_id, channel_id)
  WHERE status = 'pending';
COMMENT ON TABLE hosted_teammate_forward IS
  '#6760 ADR-0193 D19 증보 T3: a teammate''s call waiting for the owner. Before a forward no job, inbox row or signal exists; a forward makes exactly one job (the trigger''s run key).';
ALTER TABLE hosted_teammate_forward ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted_teammate_forward FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON hosted_teammate_forward
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 4. 채널 앉히기 요청 --------------------------------------------------------------
CREATE TABLE hosted_seat_request (
  id                      uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id            uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id           uuid NOT NULL,
  agent_member_id         uuid NOT NULL,
  channel_id              uuid NOT NULL,
  requested_by_member_id  uuid NOT NULL,
  status                  text NOT NULL DEFAULT 'pending',
  decided_by_member_id    uuid,
  decided_at              timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hosted_seat_request_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT hosted_seat_request_status_ck CHECK (
    status IN ('pending', 'approved', 'declined', 'withdrawn', 'cancelled')
  ),
  CONSTRAINT hosted_seat_request_decided_ck CHECK ((status = 'pending') = (decided_at IS NULL)),
  -- 자기 승인 0 (PX2): 요청한 사람은 그 요청을 결정하지 못한다. 주인 확인은 라우트가 한다.
  CONSTRAINT hosted_seat_request_not_self_ck CHECK (
    decided_by_member_id IS NULL OR decided_by_member_id <> requested_by_member_id
  ),
  CONSTRAINT hosted_seat_request_connection_fk FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection (workspace_id, id),
  CONSTRAINT hosted_seat_request_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT hosted_seat_request_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT hosted_seat_request_requested_by_fk FOREIGN KEY (workspace_id, requested_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT hosted_seat_request_decided_by_fk FOREIGN KEY (workspace_id, decided_by_member_id)
    REFERENCES member (workspace_id, id)
);
-- 같은 연결 · 같은 채널의 대기 요청은 하나.
CREATE UNIQUE INDEX hosted_seat_request_one_pending_uq
  ON hosted_seat_request (workspace_id, connection_id, channel_id)
  WHERE status = 'pending';
COMMENT ON TABLE hosted_seat_request IS
  '#6760 ADR-0162 증보 13 PX2 · ADR-0229 R91 · R92: a personal external connection''s owner asks for a seat in one channel. A pending row writes no approval; a workspace admin who is an active member of that channel (never the owner) decides it.';
ALTER TABLE hosted_seat_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted_seat_request FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON hosted_seat_request
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 5. 역할 잠금 ----------------------------------------------------------------------
-- BEGIN personal-external-teammate-call-lockdown (#6760; ADR-0162 증보 13 PX1 ~ PX6 · ADR-0229 R87 ~ R92).
-- Identical in the personal_external_teammate_call migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The RLS-bound application role (momo_app) holds
-- SELECT/INSERT/UPDATE on the three tables (no DELETE). Two cross-tenant runtime roles read ONE
-- table, because a predicate they already run reads it: momo_worker SELECTs
-- hosted_channel_call_policy (momo_agent::load_mention_candidates_in_tx, called by
-- bins/momo-agent-worker/src/a2a.rs for an agent's mention) and momo_notifier SELECTs
-- hosted_channel_call_policy (momo_outbox::teammate_call_stop_sql!, embedded in
-- lock_woken_job_facts_in_tx, called by bins/momo-notifier/src/run_stall_sweep.rs). PUBLIC, every
-- other runtime role and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles are created.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['hosted_channel_call_policy', 'hosted_teammate_forward', 'hosted_seat_request'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r IN ('momo_worker', 'momo_notifier') AND t = 'hosted_channel_call_policy' THEN ARRAY['SELECT']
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
-- END personal-external-teammate-call-lockdown
