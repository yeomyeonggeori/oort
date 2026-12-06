-- =============================================================================
-- 206_work_item_handoff.sql — #6499 (ADR-0222 증보 2026-12-02 F1 · ADR-0229 R61·R62·R71)
--
-- 담당자가 공간을 떠나거나 내보내질 때 아직 맡은 열린 일감마다 인계 대기를 남기고,
-- 홈 채널의 관리자에게 개별 알림을 보내며, 인계 대기 중 새 질문 카드를 보류했다가
-- 다음 담당이 정해지면 대기를 닫고 새 담당에게 한 번 보낸다.
--
--   work_item_handoff               일감당 열린('pending') 대기 최대 1건,
--                                   (workspace_id, departure_id, work_item_id) 멱등.
--   work_item_handoff_notification  홈 채널 관리자(채널 관리자 + 그 채널 안의 공간 관리자)
--                                   개별 알림. 제목·본문·채널 이름 컬럼 없음(ID만 저장).
--                                   (workspace_id, departure_id, work_item_id, recipient_member_id) 최대 1건.
--   work_item_held_question         인계 대기 중 보류된 E6 질문 카드.
--                                   보류 중 발송 0건(approval_id/sent_at/expires_at NULL),
--                                   재배정 뒤 새 담당에게 1건 발송하며 응답 기한은 발송 시각부터 계산.
--
-- 불변식
--   * 새 표 셋은 모두 workspace_id NOT NULL + RLS ENABLE·FORCE + ws_isolation.
--     쓰기 경로 BYPASSRLS 없음.
--   * 모든 FK는 (workspace_id, id) 복합 FK라 다른 워크스페이스를 가리키지 못한다.
--   * work_item_handoff.home_channel_id 는 work_item.home_channel_id 와 일치해야 하며(트리거),
--     reassigned_to_member_id · resolved_by_member_id 는 사람(kind='human')만 허용한다.
--   * work_item_handoff_notification 은 제목·본문·채널 이름을 저장하지 않고,
--     열 때와 전달할 때 홈 채널 멤버십을 다시 확인한다.
--   * 역할 잠금(work-item-handoff-lockdown): momo_app 만 세 표를 읽고 쓸 수 있고(DELETE 없음),
--     BYPASSRLS 역할(relay/worker/notifier)과 그 밖의 런타임 역할은 아무 권한도 갖지 않는다.
--     동일한 블록을 infra/rust/sql/bootstrap_roles.sql 과
--     infra/rust/sql/bootstrap_runtime_roles.sql 에 배치한다.
--
-- schema_v0.sql 과 기존 migration 은 건드리지 않는다.
-- =============================================================================

-- ---- 1. 일감 인계 대기 ------------------------------------------------------------
CREATE TABLE work_item_handoff (
  id                       uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id             uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  work_item_id             uuid NOT NULL,
  home_channel_id          uuid NOT NULL,
  departed_member_id       uuid NOT NULL,
  departure_id             uuid NOT NULL,
  departure_kind           text NOT NULL,
  status                   text NOT NULL DEFAULT 'pending',
  reassigned_to_member_id  uuid,
  resolved_by_member_id    uuid,
  resolved_at              timestamptz,
  fallback_message_id      uuid,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_item_handoff_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT work_item_handoff_departure_item_uk UNIQUE (workspace_id, departure_id, work_item_id),
  CONSTRAINT work_item_handoff_departure_kind_ck CHECK (
    departure_kind IN ('workspace_left', 'workspace_removed')
  ),
  CONSTRAINT work_item_handoff_status_ck CHECK (
    status IN ('pending', 'reassigned', 'closed')
  ),
  CONSTRAINT work_item_handoff_resolution_ck CHECK (
    (status = 'pending' AND resolved_at IS NULL AND resolved_by_member_id IS NULL AND reassigned_to_member_id IS NULL)
    OR (status = 'reassigned' AND resolved_at IS NOT NULL AND resolved_by_member_id IS NOT NULL AND reassigned_to_member_id IS NOT NULL)
    OR (status = 'closed' AND resolved_at IS NOT NULL AND resolved_by_member_id IS NOT NULL AND reassigned_to_member_id IS NULL)
  ),
  CONSTRAINT work_item_handoff_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_handoff_channel_fk FOREIGN KEY (workspace_id, home_channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT work_item_handoff_departed_fk FOREIGN KEY (workspace_id, departed_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_handoff_reassigned_to_fk FOREIGN KEY (workspace_id, reassigned_to_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_handoff_resolved_by_fk FOREIGN KEY (workspace_id, resolved_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_handoff_fallback_msg_fk FOREIGN KEY (workspace_id, fallback_message_id)
    REFERENCES message (workspace_id, id)
);

COMMENT ON TABLE work_item_handoff IS
  '#6499 ADR-0222 F1 · ADR-0229 R61/R62/R71: 공간 퇴장·내보내기로 열린 일감에 남긴 인계 대기. 일감당 열린 대기 최대 1건.';

-- 일감당 열린('pending') 인계 대기는 최대 1건
CREATE UNIQUE INDEX work_item_handoff_one_pending_per_item_idx
  ON work_item_handoff (workspace_id, work_item_id)
  WHERE status = 'pending';

-- 홈 채널별 열린 인계 대기 목록 조회용 색인
CREATE INDEX work_item_handoff_channel_pending_idx
  ON work_item_handoff (workspace_id, home_channel_id, created_at DESC, id DESC)
  WHERE status = 'pending';

CREATE FUNCTION work_item_handoff_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_item_channel uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
       OR NEW.home_channel_id IS DISTINCT FROM OLD.home_channel_id
       OR NEW.departed_member_id IS DISTINCT FROM OLD.departed_member_id
       OR NEW.departure_id IS DISTINCT FROM OLD.departure_id
       OR NEW.departure_kind IS DISTINCT FROM OLD.departure_kind
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'work_item_handoff identity columns are immutable (ADR-0222 F1)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'resolved work_item_handoff cannot reopen or change status (ADR-0222 F1)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT w.home_channel_id INTO v_item_channel
    FROM public.work_item w
   WHERE w.workspace_id = NEW.workspace_id
     AND w.id = NEW.work_item_id;
  IF v_item_channel IS NULL OR v_item_channel IS DISTINCT FROM NEW.home_channel_id THEN
    RAISE EXCEPTION 'work_item_handoff home_channel_id must match work_item.home_channel_id (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.departed_member_id) THEN
    RAISE EXCEPTION 'work_item_handoff departed_member_id must be a human member (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.reassigned_to_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.reassigned_to_member_id) THEN
    RAISE EXCEPTION 'work_item_handoff reassigned_to_member_id must be a human member (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.resolved_by_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.resolved_by_member_id) THEN
    RAISE EXCEPTION 'work_item_handoff resolved_by_member_id must be a human member (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER work_item_handoff_guard_trg
  BEFORE INSERT OR UPDATE ON work_item_handoff
  FOR EACH ROW EXECUTE FUNCTION work_item_handoff_guard();

ALTER TABLE work_item_handoff ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_handoff FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_handoff
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- ---- 2. 홈 채널 관리자 개별 알림 (ID만 보관, 제목·본문·채널 이름 0자) --------------
CREATE TABLE work_item_handoff_notification (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  handoff_id           uuid NOT NULL,
  work_item_id         uuid NOT NULL,
  home_channel_id      uuid NOT NULL,
  departure_id         uuid NOT NULL,
  recipient_member_id  uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  read_at              timestamptz,
  CONSTRAINT work_item_handoff_notif_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT work_item_handoff_notif_dedup_uk
    UNIQUE (workspace_id, departure_id, work_item_id, recipient_member_id),
  CONSTRAINT work_item_handoff_notif_handoff_fk FOREIGN KEY (workspace_id, handoff_id)
    REFERENCES work_item_handoff (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT work_item_handoff_notif_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_handoff_notif_channel_fk FOREIGN KEY (workspace_id, home_channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT work_item_handoff_notif_recipient_fk FOREIGN KEY (workspace_id, recipient_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_handoff_notification IS
  '#6499 ADR-0222 F1.4 · ADR-0229 R62: 홈 채널 안 관리자 개별 알림. 제목·본문·채널 이름을 저장하지 않고 열 때 홈 채널 멤버십을 재확인한다.';

CREATE INDEX work_item_handoff_notif_recipient_idx
  ON work_item_handoff_notification (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE INDEX work_item_handoff_notif_handoff_idx
  ON work_item_handoff_notification (workspace_id, handoff_id);

CREATE FUNCTION work_item_handoff_notification_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_handoff_item    uuid;
  v_handoff_channel uuid;
  v_handoff_dep     uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.handoff_id IS DISTINCT FROM OLD.handoff_id
       OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
       OR NEW.home_channel_id IS DISTINCT FROM OLD.home_channel_id
       OR NEW.departure_id IS DISTINCT FROM OLD.departure_id
       OR NEW.recipient_member_id IS DISTINCT FROM OLD.recipient_member_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'work_item_handoff_notification identity columns are immutable (ADR-0222 F1)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT h.work_item_id, h.home_channel_id, h.departure_id
    INTO v_handoff_item, v_handoff_channel, v_handoff_dep
    FROM public.work_item_handoff h
   WHERE h.workspace_id = NEW.workspace_id
     AND h.id = NEW.handoff_id;
  IF v_handoff_item IS NULL
     OR v_handoff_item IS DISTINCT FROM NEW.work_item_id
     OR v_handoff_channel IS DISTINCT FROM NEW.home_channel_id
     OR v_handoff_dep IS DISTINCT FROM NEW.departure_id THEN
    RAISE EXCEPTION 'work_item_handoff_notification must match its work_item_handoff row (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.recipient_member_id) THEN
    RAISE EXCEPTION 'work_item_handoff_notification recipient must be a human member (ADR-0222 F1)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER work_item_handoff_notification_guard_trg
  BEFORE INSERT OR UPDATE ON work_item_handoff_notification
  FOR EACH ROW EXECUTE FUNCTION work_item_handoff_notification_guard();

ALTER TABLE work_item_handoff_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_handoff_notification FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_handoff_notification
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- ---- 3. 인계 대기 중 보류한 E6 질문 카드 ------------------------------------------
CREATE TABLE work_item_held_question (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  work_item_id          uuid NOT NULL,
  handoff_id            uuid NOT NULL,
  run_id                uuid NOT NULL,
  channel_id            uuid NOT NULL,
  requested_by          uuid NOT NULL,
  question_text         text NOT NULL,
  payload               jsonb NOT NULL DEFAULT '{}'::jsonb,
  response_ttl_seconds  integer NOT NULL DEFAULT 3600 CHECK (response_ttl_seconds BETWEEN 60 AND 604800),
  status                text NOT NULL DEFAULT 'held',
  recipient_member_id   uuid,
  approval_id           uuid,
  request_message_id    uuid,
  sent_at               timestamptz,
  expires_at            timestamptz,
  idempotency_key       text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_item_held_question_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT work_item_held_question_idem_uk UNIQUE (workspace_id, work_item_id, idempotency_key),
  CONSTRAINT work_item_held_question_status_ck CHECK (
    status IN ('held', 'sent', 'cancelled')
  ),
  CONSTRAINT work_item_held_question_text_ck CHECK (
    question_text = btrim(question_text)
    AND char_length(question_text) BETWEEN 1 AND 500
    AND question_text !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'
  ),
  CONSTRAINT work_item_held_question_idem_ck CHECK (
    idempotency_key = btrim(idempotency_key)
    AND char_length(idempotency_key) BETWEEN 1 AND 128
  ),
  CONSTRAINT work_item_held_question_sent_ck CHECK (
    (status = 'held'
      AND recipient_member_id IS NULL
      AND approval_id IS NULL
      AND request_message_id IS NULL
      AND sent_at IS NULL
      AND expires_at IS NULL)
    OR (status = 'sent'
      AND recipient_member_id IS NOT NULL
      AND approval_id IS NOT NULL
      AND request_message_id IS NOT NULL
      AND sent_at IS NOT NULL
      AND expires_at IS NOT NULL
      AND expires_at > sent_at)
    OR (status = 'cancelled'
      AND approval_id IS NULL
      AND request_message_id IS NULL
      AND sent_at IS NULL
      AND expires_at IS NULL)
  ),
  CONSTRAINT work_item_held_question_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_held_question_handoff_fk FOREIGN KEY (workspace_id, handoff_id)
    REFERENCES work_item_handoff (workspace_id, id),
  CONSTRAINT work_item_held_question_run_fk FOREIGN KEY (workspace_id, run_id)
    REFERENCES agent_run (workspace_id, id),
  CONSTRAINT work_item_held_question_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT work_item_held_question_requester_fk FOREIGN KEY (workspace_id, requested_by)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_held_question_recipient_fk FOREIGN KEY (workspace_id, recipient_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_held_question_approval_fk FOREIGN KEY (workspace_id, approval_id)
    REFERENCES approval (workspace_id, id),
  CONSTRAINT work_item_held_question_msg_fk FOREIGN KEY (workspace_id, request_message_id)
    REFERENCES message (workspace_id, id)
);

COMMENT ON TABLE work_item_held_question IS
  '#6499 ADR-0222 F1.5: 인계 대기 중 보류한 새 질문 카드. 인계 전 발송 0건, 다음 담당 지정 뒤 새 담당에게 1건 발송(응답 기한은 발송 시각부터).';

CREATE INDEX work_item_held_question_handoff_held_idx
  ON work_item_held_question (workspace_id, handoff_id, created_at ASC, id ASC)
  WHERE status = 'held';

CREATE FUNCTION work_item_held_question_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_handoff_item    uuid;
  v_handoff_channel uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
       OR NEW.handoff_id IS DISTINCT FROM OLD.handoff_id
       OR NEW.run_id IS DISTINCT FROM OLD.run_id
       OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.question_text IS DISTINCT FROM OLD.question_text
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'work_item_held_question identity columns are immutable (ADR-0222 F1.5)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status <> 'held' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'settled work_item_held_question cannot transition again (ADR-0222 F1.5)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT h.work_item_id, h.home_channel_id
    INTO v_handoff_item, v_handoff_channel
    FROM public.work_item_handoff h
   WHERE h.workspace_id = NEW.workspace_id
     AND h.id = NEW.handoff_id;
  IF v_handoff_item IS NULL
     OR v_handoff_item IS DISTINCT FROM NEW.work_item_id
     OR v_handoff_channel IS DISTINCT FROM NEW.channel_id THEN
    RAISE EXCEPTION 'work_item_held_question must match its handoff work item and home channel (ADR-0222 F1.5)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.recipient_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.recipient_member_id) THEN
    RAISE EXCEPTION 'work_item_held_question recipient must be a human member (ADR-0222 F1.5)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER work_item_held_question_guard_trg
  BEFORE INSERT OR UPDATE ON work_item_held_question
  FOR EACH ROW EXECUTE FUNCTION work_item_held_question_guard();

ALTER TABLE work_item_held_question ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_held_question FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_held_question
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN work-item-handoff-lockdown (#6499; ADR-0222 F1 · ADR-0229 R61·R62·R71). Identical in
-- the work_item_handoff migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app) reads, creates and updates
-- these three tables (SELECT, INSERT, UPDATE — no DELETE: handoff history is preserved). All other
-- runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_handoff', 'work_item_handoff_notification', 'work_item_held_question'] LOOP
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
-- END work-item-handoff-lockdown
