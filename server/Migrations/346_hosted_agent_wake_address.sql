-- 연결마다 하나인 신호 주소의 표와, 연결이 끝나면 주소도 끝내는 트리거 (#8092, ADR-0162 증보 22 WK1 ~ WK5 · WK7)
-- =============================================================================
-- 346_hosted_agent_wake_address.sql
--
-- 신호 주소는 바깥 비서의 작은 스크립트가 보는 읽기 전용 주소다. 접속 열쇠가 아니고, 알아도 「기다리는 일이 있나」만 안다.
--
-- 1) hosted_agent_wake_address — 주소 하나에 한 줄. 주소의 원문은 없고 SHA-256만 둔다. 연결마다 산 줄은 하나다(부분 고유
--    색인). 끝난 줄은 바뀌지 않고 되살아나지 않으며, 연결 줄이 있는 동안 남아 「끝났다」를 답한다.
-- 2) 연결이 expired · cleanup_pending · disconnected가 되는 트랜잭션에서 산 주소를 끝내는 트리거. 들어오는 도중인
--    detected에는 걸리지 않는다. 지우지 않고 끝난 때와 까닭만 적는다. SECURITY INVOKER다: 연결의 상태를 바꾼 역할이 이 표에
--    권한이 없으면 건너뛰고, 문은 볼 때마다 연결의 상태를 다시 보므로 그 주소도 끝난 것으로 답한다.
-- 3) 사람이 정한 제안을 비서마다 찾는 색인. 문이 5초마다 보는 자리라 표를 훑지 않게 한다.
--
-- 스위치(MOMO_AGENT_WAKE_ENABLED)는 처음 값이 꺼짐이라 이 파일만으로 열리는 길은 0이다.
-- LOCK NOTE: 새 표 하나 · hosted_agent_connection의 트리거 하나 · approval의 부분 색인 하나(작은 표를 한 번 훑는다).
-- =============================================================================
SET LOCAL lock_timeout = '5s';

-- ---- 1. 주소 --------------------------------------------------------------------
CREATE TABLE hosted_agent_wake_address (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id      uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id     uuid NOT NULL,
  address_hash      bytea NOT NULL,
  made_via          text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  first_seen_at     timestamptz,
  last_seen_at      timestamptz,
  confirmed_at      timestamptz,
  quiet_until       timestamptz,
  told_decision_at  timestamptz,
  ended_at          timestamptz,
  end_reason        text,
  CONSTRAINT hosted_agent_wake_address_hash_uk UNIQUE (address_hash),
  CONSTRAINT hosted_agent_wake_address_connection_fk
    FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT hosted_agent_wake_address_hash_ck CHECK (octet_length(address_hash) = 32),
  CONSTRAINT hosted_agent_wake_address_made_via_ck CHECK (made_via IN ('invite', 'tool')),
  CONSTRAINT hosted_agent_wake_address_seen_ck CHECK ((first_seen_at IS NULL) = (last_seen_at IS NULL)),
  -- 주소를 보기 전에 한 요청은 확인이 아니다(WK5).
  CONSTRAINT hosted_agent_wake_address_confirmed_ck CHECK (confirmed_at IS NULL OR first_seen_at IS NOT NULL),
  CONSTRAINT hosted_agent_wake_address_end_ck CHECK (
    (ended_at IS NULL) = (end_reason IS NULL)
    AND (end_reason IS NULL OR end_reason IN ('remade', 'person', 'push', 'connection')))
);

COMMENT ON TABLE hosted_agent_wake_address IS
  '#8092 / ADR-0162 증보 22: 바깥 비서의 스크립트가 보는 읽기 전용 주소 한 줄. 원문은 없다(SHA-256만). 보는 요청은 본 때 둘만 적는다.';
COMMENT ON COLUMN hosted_agent_wake_address.address_hash IS
  '주소의 k 값 전체의 SHA-256. 원문은 만든 답에 한 번만 있고 어디에도 남지 않는다.';
COMMENT ON COLUMN hosted_agent_wake_address.made_via IS
  'invite = 초대 코드를 바꿔 준 답, tool = oort_wake_setup. 다시 만들기의 하루 상한은 tool만 센다.';
COMMENT ON COLUMN hosted_agent_wake_address.confirmed_at IS
  '주소를 한 번 본 뒤에 그 연결이 oort_job_start를 부른 때. 있으면 「첫 확인」 까닭이 끝난다.';
COMMENT ON COLUMN hosted_agent_wake_address.quiet_until IS
  '이때까지는 값이 null이다. 일을 받았거나 할 일이 더 있다는 답을 받은 비서를 또 깨우지 않는다. 비서의 POST만 적는다.';
COMMENT ON COLUMN hosted_agent_wake_address.told_decision_at IS
  '비서에게 전한 제안이 정해진 때(approval.decided_at) 가운데 가장 늦은 것. 이보다 늦게 정해진 것만 깨울 까닭이다.';
COMMENT ON COLUMN hosted_agent_wake_address.end_reason IS
  'remade = 다시 만듦, person = 사람이 끝냄, push = 밀어 주는 길(초인종 · 사건 구독)이 섬, connection = 연결이 끝남. connection만 connectionEnded true로 답한다.';

CREATE UNIQUE INDEX hosted_agent_wake_address_live_uniq
  ON hosted_agent_wake_address (workspace_id, connection_id) WHERE ended_at IS NULL;
CREATE INDEX hosted_agent_wake_address_connection_idx
  ON hosted_agent_wake_address (workspace_id, connection_id, created_at DESC);

ALTER TABLE hosted_agent_wake_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted_agent_wake_address FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON hosted_agent_wake_address
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE FUNCTION hosted_agent_wake_address_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'an ended hosted_agent_wake_address cannot change (#8092)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.address_hash IS DISTINCT FROM OLD.address_hash
     OR NEW.made_via IS DISTINCT FROM OLD.made_via
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.first_seen_at IS NOT NULL AND NEW.first_seen_at IS DISTINCT FROM OLD.first_seen_at) THEN
    RAISE EXCEPTION 'hosted_agent_wake_address identity columns are immutable (#8092)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER hosted_agent_wake_address_guard_trg
  BEFORE UPDATE ON hosted_agent_wake_address
  FOR EACH ROW EXECUTE FUNCTION hosted_agent_wake_address_guard();

-- ---- 2. 연결이 끝나면 주소도 끝난다 -----------------------------------------------
CREATE FUNCTION hosted_agent_wake_address_end_with_connection()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF has_table_privilege(current_user, 'public.hosted_agent_wake_address', 'SELECT')
     AND has_table_privilege(current_user, 'public.hosted_agent_wake_address', 'UPDATE') THEN
    UPDATE public.hosted_agent_wake_address
       SET ended_at = clock_timestamp(), end_reason = 'connection'
     WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.id AND ended_at IS NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER hosted_agent_wake_address_end_with_connection_trg
  AFTER UPDATE OF status ON hosted_agent_connection
  FOR EACH ROW
  WHEN (NEW.status IN ('expired', 'cleanup_pending', 'disconnected') AND NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION hosted_agent_wake_address_end_with_connection();

-- ---- 3. 사람이 정한 제안 ----------------------------------------------------------
CREATE INDEX approval_decided_proposal_idx
  ON approval (workspace_id, requested_by, decided_at)
  WHERE action_type = 'workspace_action' AND status IN ('approved', 'rejected');

-- BEGIN hosted-agent-wake-lockdown (#8092; ADR-0162 증보 22 「저장」). Identical in the migration that makes the table,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Only the api (momo_app, RLS-bound) reads, makes and updates the wake addresses. It deletes none: an ended row answers for
-- as long as its connection stands, and goes with it (the cascade runs as the table owner). PUBLIC and every other runtime
-- role hold nothing. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.hosted_agent_wake_address') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.hosted_agent_wake_address FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.hosted_agent_wake_address FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.hosted_agent_wake_address TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.hosted_agent_wake_address', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on hosted_agent_wake_address',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    IF NOT ('SELECT' = ANY (allowed))
       AND has_any_column_privilege(r, 'public.hosted_agent_wake_address', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'role % must hold no column of hosted_agent_wake_address', r;
    END IF;
  END LOOP;
END $$;
-- END hosted-agent-wake-lockdown
