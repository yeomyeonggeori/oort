-- 맡긴 일에서 저절로 생기는 업무: 실행의 도장 · 업무의 새 칸 · 따라갈 실행의 대기 표 (#8071).
-- =============================================================================
-- 308_work_item_from_run.sql — #8071 (ADR-0222 증보 2026-12-22 K1 · K2 · K3 · K7 · 데이터 계약, 칸 DW-5a)
--
--   agent_run.called_via        앱의 온전한 사람 세션이 그때 부른 실행이라는 서버의 도장(NULL · 'app'). 실행을 만드는
--                               INSERT 만 적고 뒤에 바꾸지 못한다(트리거). 도장이 없으면 업무가 생기지도 붙지도 않는다.
--                               어느 응답 · 프레임 · 감사에도 싣지 않고 권한을 넓히는 데 쓰지 않는다.
--   work_item 새 칸 다섯        source_root_message_id(열쇠의 스레드 뿌리, 바꾸지 못함) · title_message_id ·
--                               title_message_seq(제목이 온 글과 그 순번. 순번은 글이 지워져도 남아 기록 시작점 판정에
--                               쓰인다) · title_source(message · request · blank · removed, 사람이 정한 제목은 NULL) ·
--                               status_set_at(사람이 상태를 바꾼 때 — 그 뒤로 서버가 따라가지 않는다).
--                               다섯 모두 created_via = 'run' 인 행에만 값이 있다.
--   created_via · closed_via    값 'run' 을 더한다. 서버가 닫은 행(closed_via = 'run')만 닫은 사람이 비고, 반드시 빈다.
--   work_item_run_source_uk     살아 있는(열렸거나 서버가 닫은) 업무는 (스레드 뿌리, 부른 사람)에 하나.
--   agent_run_work_item_guard   업무 칸은 NULL 에서 값으로만, 사슬 전체를 한 문장에서 옮길 때만 바뀐다(증보 H10 · M12).
--                               값에서 다른 값 · NULL 은 늘 거절. 자식을 넣을 때 부모 행을 KEY SHARE 로 잡고 읽어서, 부모를
--                               붙이는 중에 생긴 자식이 빈 채로 남지 않는다(부모를 붙이는 쪽은 사슬을 FOR UPDATE 로 잡는다).
--   work_item_follow_signal     API 가 뒤따라 맞출 실행의 목록. agent_run · agent_run_event(단계 · 계획) · approval 의 AFTER
--                               트리거가 같은 트랜잭션에서 한 줄을 넣는다. 트리거는 그 일만 한다: 실행 쪽 쓰기를 실패시킬 수
--                               있는 자리라서다. 업무를 읽거나 쓰지 않고, 켜고 끄는 값도 모른다.
--
-- 대기 줄은 무엇이 넣었는지(reason · event_seq · approval_id)를 함께 적는다. 만들기는 그 줄 자체가 신호일 때만 하므로
-- (K7 「소급하지 않는다」), 꺼진 동안 단계를 낸 실행이 켠 뒤 다시 가져가지며 시작 보고만 남긴 줄로는 만들지 않는다.
--
-- 실행에 FK 를 걸지 않는다(128번 M-A 와 같은 까닭: KEY SHARE 가 실행 행의 FOR UPDATE 와 엇갈린다). 유일 제약도 두지
-- 않는다(같은 실행의 두 쓰기가 서로 기다리지 않게). 순번은 IDENTITY 라 넣는 역할에 시퀀스 권한이 필요 없다.
--
-- LOCK NOTE: 글을 쓰거나 실행이 도는 서버 옆에서 돈다. 그래서 잠글 표를 맨 앞에서 한꺼번에 잡고(글 보내기와 같은 차례:
-- message → agent_run), 5초 안에 못 잡으면 통째로 되돌아간다. 다시 돌리면 된다. message 를 먼저 기다리므로, 누가 message 를 오래
-- 쥐고 있어도 그동안 agent_run 은 막히지 않는다. 게이트웨이의 끝 보고처럼 실행을 쥔 채 글을 넣는 쪽과는 교착이 될 수 있고,
-- 그때도 한쪽만 되돌아간다. 잡은 뒤에 하는 일은 카탈로그 변경뿐이다.
-- agent_run · agent_run_event · approval · message 의 카탈로그 변경은 커밋까지 센 잠금을 쥔다. agent_run 의 새
-- 칸은 기본값 없는 NULL 칸이고 CHECK 는 NOT VALID(옛 행은 모두 NULL)라 훑지 않는다. work_item 은 작은 표라 CHECK 를 바로
-- 확인한다. 새 색인은 모두 새 칸이나 새 표의 것이라 담을 옛 행이 없다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE message IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE agent_run IN ACCESS EXCLUSIVE MODE;
LOCK TABLE approval, agent_run_event, workspace IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item IN ACCESS EXCLUSIVE MODE;

-- ---- agent_run.called_via ----------------------------------------------------------
ALTER TABLE agent_run ADD COLUMN called_via text;
ALTER TABLE agent_run
  ADD CONSTRAINT agent_run_called_via_ck CHECK (called_via IS NULL OR called_via = 'app') NOT VALID;

COMMENT ON COLUMN agent_run.called_via IS
  '#8071 ADR-0222 증보 K1: app = 앱의 온전한 사람 세션이 그때 부른 실행(글 보내기 · 「지금 보내기」 · 「맡기기」). NULL = 그 밖 모두. 서버만 INSERT 에서 적고 바꾸지 못한다. 응답 · 프레임 · 감사에 싣지 않는다.';

CREATE FUNCTION agent_run_called_via_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_run.called_via is written when the run is created and never changes (ADR-0222 K1)'
    USING ERRCODE = 'check_violation';
END $$;

CREATE TRIGGER agent_run_called_via_immutable_trg
  BEFORE UPDATE OF called_via ON agent_run
  FOR EACH ROW WHEN (OLD.called_via IS DISTINCT FROM NEW.called_via)
  EXECUTE FUNCTION agent_run_called_via_immutable();

-- ---- work_item: 새 칸과 새 값 ----------------------------------------------------------
ALTER TABLE work_item
  ADD COLUMN source_root_message_id uuid,
  ADD COLUMN title_message_id       uuid,
  ADD COLUMN title_message_seq      bigint,
  ADD COLUMN title_source           text,
  ADD COLUMN status_set_at          timestamptz;

ALTER TABLE work_item DROP CONSTRAINT work_item_dev_origin_ck;
ALTER TABLE work_item ADD CONSTRAINT work_item_dev_origin_ck CHECK (
  (created_via IS NULL OR created_via IN ('dev', 'run'))
  AND (closed_via IS NULL
       OR (closed_via = 'dev' AND state IN ('done', 'cancelled'))
       OR (closed_via = 'run' AND state IN ('done', 'cancelled')
           AND created_via IS NOT DISTINCT FROM 'run'))
);

-- 닫은 사람이 비는 것은 열린 행과 서버가 닫은 행뿐이고, 서버가 닫은 행은 반드시 빈다.
ALTER TABLE work_item DROP CONSTRAINT work_item_closed_ck;
ALTER TABLE work_item ADD CONSTRAINT work_item_closed_ck CHECK (
  (state = 'open') = (closed_at IS NULL)
  AND (state = 'open' OR closed_via IS NOT DISTINCT FROM 'run') = (closed_by_member_id IS NULL)
);

ALTER TABLE work_item
  ADD CONSTRAINT work_item_run_fields_ck CHECK (
    created_via IS NOT DISTINCT FROM 'run'
    OR (source_root_message_id IS NULL AND title_message_id IS NULL AND title_message_seq IS NULL
        AND title_source IS NULL AND status_set_at IS NULL)),
  ADD CONSTRAINT work_item_title_source_ck CHECK (
    CASE
      WHEN title_source IS NULL THEN title_message_id IS NULL AND title_message_seq IS NULL
      WHEN title_source = 'message' THEN title_message_id IS NOT NULL AND title_message_seq IS NOT NULL
      WHEN title_source = 'request' THEN title_message_id IS NULL AND title_message_seq IS NULL
      WHEN title_source = 'blank' THEN (title_message_id IS NULL) = (title_message_seq IS NULL)
      WHEN title_source = 'removed' THEN title_message_id IS NULL AND title_message_seq IS NOT NULL
      ELSE false
    END),
  ADD CONSTRAINT work_item_source_root_message_fk FOREIGN KEY (workspace_id, source_root_message_id)
    REFERENCES message (workspace_id, id),
  ADD CONSTRAINT work_item_title_message_fk FOREIGN KEY (workspace_id, title_message_id)
    REFERENCES message (workspace_id, id);

COMMENT ON COLUMN work_item.title_message_seq IS
  '#8071 ADR-0222 증보 K2-4: 제목이 온 글의 순번. 기록 시작점이 이보다 뒤인 멤버에게는 이 업무가 없는 것과 같다. 글이 지워져도 남고, 사람이 제목을 고치면 비운다.';
COMMENT ON COLUMN work_item.status_set_at IS
  '#8071 ADR-0222 증보 K3: 따라가기가 아닌 쓰기가 상태를 바꾼 때. 값이 있으면 서버가 상태를 옮기지 않는다. 응답에 싣지 않는다.';

CREATE UNIQUE INDEX work_item_run_source_uk
  ON work_item (workspace_id, source_root_message_id, created_by_member_id)
  WHERE created_via = 'run' AND source_root_message_id IS NOT NULL
    AND (state = 'open' OR closed_via = 'run');
CREATE INDEX work_item_title_message_idx
  ON work_item (workspace_id, title_message_id) WHERE title_message_id IS NOT NULL;
-- 하루 상한(K1)을 INSERT 앞에서 세는 읽기.
CREATE INDEX work_item_run_created_idx
  ON work_item (workspace_id, home_channel_id, created_at) WHERE created_via = 'run';

-- 197 의 함수에 불변 칸 둘(만든 길 · 스레드 뿌리)만 더한다. 나머지 판정은 글자 그대로다.
CREATE OR REPLACE FUNCTION work_item_people_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.home_channel_id IS DISTINCT FROM OLD.home_channel_id
       OR NEW.requested_by_member_id IS DISTINCT FROM OLD.requested_by_member_id
       OR NEW.on_behalf_of_member_id IS DISTINCT FROM OLD.on_behalf_of_member_id
       OR NEW.created_by_member_id IS DISTINCT FROM OLD.created_by_member_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'work_item number, workspace, home channel, requester, on-behalf-of and creator cannot change (ADR-0222 D2)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_via IS DISTINCT FROM OLD.created_via
       OR NEW.source_root_message_id IS DISTINCT FROM OLD.source_root_message_id THEN
      RAISE EXCEPTION 'work_item origin and source thread cannot change (ADR-0222 K1)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.assignee_member_id) THEN
    RAISE EXCEPTION 'work_item assignee must be a human member of the workspace (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.on_behalf_of_member_id) THEN
    RAISE EXCEPTION 'work_item on-behalf-of must be a human member of the workspace (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.work_item_member_is_human(NEW.workspace_id, NEW.requested_by_member_id)
     AND NEW.on_behalf_of_member_id IS DISTINCT FROM NEW.requested_by_member_id THEN
    RAISE EXCEPTION 'work_item on-behalf-of must equal a human requester (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---- agent_run 의 업무 칸: 사슬 전체를 한 문장에서만 ------------------------------------------
-- 187 의 함수에서 바뀐 것은 셋이다: ① 자식 INSERT 가 부모 행을 KEY SHARE 로 잡고 읽는다(어차피 이 문장의 parent_run_id FK 가
-- 잡는 잠금이다. 먼저 잡아서, 부모를 붙이는 트랜잭션이 끝난 뒤의 값을 읽는다) ② 값이 있는 칸은 바꾸지 못한다 ③ NULL → 값은
-- 여기서 막지 않고, 문장이 끝난 뒤 agent_run_work_item_chain_check 가 사슬이 어긋나지 않았는지 본다.
CREATE OR REPLACE FUNCTION agent_run_work_item_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  parent_item uuid;
  attaching boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.work_item_id IS DISTINCT FROM OLD.work_item_id THEN
    IF OLD.work_item_id IS NOT NULL THEN
      RAISE EXCEPTION 'agent_run already in a work item, or with child runs cannot change its work item (ADR-0222 H10)'
        USING ERRCODE = 'check_violation';
    END IF;
    attaching := true;
  END IF;
  IF NEW.parent_run_id IS NOT NULL AND NOT attaching THEN
    IF TG_OP = 'INSERT' THEN
      SELECT p.work_item_id INTO parent_item
        FROM public.agent_run p
       WHERE p.id = NEW.parent_run_id AND p.workspace_id = NEW.workspace_id
         FOR KEY SHARE;
    ELSE
      SELECT p.work_item_id INTO parent_item
        FROM public.agent_run p
       WHERE p.id = NEW.parent_run_id AND p.workspace_id = NEW.workspace_id;
    END IF;
    IF NEW.work_item_id IS NULL THEN
      NEW.work_item_id := parent_item;
    ELSIF NEW.work_item_id IS DISTINCT FROM parent_item THEN
      RAISE EXCEPTION 'agent_run work item must equal its parent run''s (ADR-0222 D2)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.on_behalf_of_member_id IS NOT NULL THEN
    IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.on_behalf_of_member_id) THEN
      RAISE EXCEPTION 'agent_run on-behalf-of must be a human member of the workspace (ADR-0222 D2)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.requested_by_member_id IS NOT NULL
       AND public.work_item_member_is_human(NEW.workspace_id, NEW.requested_by_member_id)
       AND NEW.on_behalf_of_member_id IS DISTINCT FROM NEW.requested_by_member_id THEN
      RAISE EXCEPTION 'agent_run on-behalf-of must equal a human requester (ADR-0222 D2)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION agent_run_work_item_chain_check()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.parent_run_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.agent_run p
        WHERE p.workspace_id = NEW.workspace_id AND p.id = NEW.parent_run_id
          AND p.work_item_id IS NOT DISTINCT FROM NEW.work_item_id) THEN
    RAISE EXCEPTION 'agent_run work item must equal its parent run''s (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.agent_run c
              WHERE c.workspace_id = NEW.workspace_id AND c.parent_run_id = NEW.id
                AND c.work_item_id IS DISTINCT FROM NEW.work_item_id) THEN
    RAISE EXCEPTION 'agent_run with child runs cannot change its work item without them (ADR-0222 H10)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

-- AFTER ROW 는 문장이 끝난 뒤 돌아서, 한 문장에서 함께 옮긴 행을 모두 본다.
CREATE TRIGGER agent_run_work_item_chain_check_trg
  AFTER UPDATE OF work_item_id ON agent_run
  FOR EACH ROW WHEN (OLD.work_item_id IS DISTINCT FROM NEW.work_item_id)
  EXECUTE FUNCTION agent_run_work_item_chain_check();

-- ---- 대기 표 -----------------------------------------------------------------------
CREATE TABLE work_item_follow_signal (
  seq             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  run_id          uuid NOT NULL,
  reason          text NOT NULL,
  -- 그 줄을 넣은 사실. 단계 · 계획은 agent_run_event.seq, 물음은 approval.id. 테넌트 밖으로 나가지 않는다.
  event_seq       bigint,
  approval_id     uuid,
  enqueued_at     timestamptz NOT NULL DEFAULT now(),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_item_follow_signal_reason_ck CHECK (reason IN (
    'stage', 'plan', 'approval', 'run_created', 'run_started', 'run_changed', 'run_ended')),
  CONSTRAINT work_item_follow_signal_ref_ck CHECK (
    (reason IN ('stage', 'plan')) = (event_seq IS NOT NULL)
    AND (reason = 'approval') = (approval_id IS NOT NULL)),
  CONSTRAINT work_item_follow_signal_attempts_ck CHECK (attempts >= 0)
);

COMMENT ON TABLE work_item_follow_signal IS
  '#8071 ADR-0222 증보 K7: API 가 업무를 뒤따라 맞출 실행의 목록(id 와 까닭만, 글 없음). AFTER 트리거가 실행 쪽 트랜잭션에서 넣고 momo_app 이 비운다. attempts 가 5 이상이면 멈춘 줄(oort doctor 가 수만 알린다).';

CREATE INDEX work_item_follow_signal_run_idx ON work_item_follow_signal (workspace_id, run_id, seq);
CREATE INDEX work_item_follow_signal_due_idx ON work_item_follow_signal (next_attempt_at) WHERE attempts < 5;

ALTER TABLE work_item_follow_signal ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_follow_signal FORCE ROW LEVEL SECURITY;
-- NULLIF: 테넌트를 고르는 읽기는 테넌트 트랜잭션 밖의 연결에서 돌고, 그 연결의 값은 빈 글자일 수 있다(145번과 같다).
CREATE POLICY ws_isolation ON work_item_follow_signal
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 세 트리거 함수는 줄 하나를 넣는 일만 한다(불변식 4). SECURITY INVOKER 라 부른 역할의 INSERT 권한과 RLS 를 그대로 따른다.
CREATE FUNCTION work_item_follow_on_run()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.work_item_follow_signal (workspace_id, run_id, reason)
  VALUES (NEW.workspace_id, NEW.id, CASE
    WHEN TG_OP = 'INSERT' THEN 'run_created'
    WHEN NEW.status::text IN ('succeeded', 'failed', 'timed_out', 'cancelled') THEN 'run_ended'
    WHEN OLD.status::text = 'queued' AND NEW.status::text = 'running' THEN 'run_started'
    ELSE 'run_changed'
  END);
  RETURN NULL;
END $$;

CREATE FUNCTION work_item_follow_on_run_event()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.work_item_follow_signal (workspace_id, run_id, reason, event_seq)
  VALUES (NEW.workspace_id, NEW.run_id, NEW.kind, NEW.seq);
  RETURN NULL;
END $$;

CREATE FUNCTION work_item_follow_on_approval()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.work_item_follow_signal (workspace_id, run_id, reason, approval_id)
  VALUES (NEW.workspace_id, NEW.run_id, 'approval', NEW.id);
  RETURN NULL;
END $$;

-- 도장도 업무도 없는 실행의 상태는 따라갈 것이 없다(K1 조건 2 · K3). 그런 실행의 쓰기에는 줄이 없다.
CREATE TRIGGER work_item_follow_run_ins_trg
  AFTER INSERT ON agent_run
  FOR EACH ROW WHEN (NEW.called_via IS NOT NULL OR NEW.work_item_id IS NOT NULL)
  EXECUTE FUNCTION work_item_follow_on_run();
CREATE TRIGGER work_item_follow_run_upd_trg
  AFTER UPDATE OF status ON agent_run
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status
                     AND (NEW.called_via IS NOT NULL OR NEW.work_item_id IS NOT NULL))
  EXECUTE FUNCTION work_item_follow_on_run();
CREATE TRIGGER work_item_follow_run_event_trg
  AFTER INSERT ON agent_run_event
  FOR EACH ROW WHEN (NEW.kind IN ('stage', 'plan'))
  EXECUTE FUNCTION work_item_follow_on_run_event();
CREATE TRIGGER work_item_follow_approval_trg
  AFTER INSERT ON approval
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL)
  EXECUTE FUNCTION work_item_follow_on_approval();

-- ---- 테넌트를 고르는 읽기: id 만 돌려주는 정의자 함수 (145번과 같은 꼴) ---------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_work_follow_definer') THEN
    CREATE ROLE momo_work_follow_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_work_follow_definer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

GRANT USAGE ON SCHEMA public TO momo_work_follow_definer;
GRANT SELECT (seq, workspace_id, run_id, attempts, next_attempt_at)
  ON work_item_follow_signal TO momo_work_follow_definer;
CREATE POLICY work_item_follow_signal_definer ON work_item_follow_signal
  FOR SELECT TO momo_work_follow_definer
  USING (attempts < 5 AND next_attempt_at <= now());

CREATE SCHEMA momo_work_follow_private;
REVOKE ALL ON SCHEMA momo_work_follow_private FROM PUBLIC;

-- 때가 된 실행. 공간마다 25개까지만 오래된 순으로 고르고 공간을 번갈아 돌려준다(한 공간의 밀린 줄이 다른 공간을 굶기지 않게).
CREATE FUNCTION momo_work_follow_private.due_work_item_runs(p_limit integer)
RETURNS TABLE (workspace_id uuid, run_id uuid)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT d.workspace_id, d.run_id
    FROM (
      SELECT g.workspace_id, g.run_id, g.first_seq,
             row_number() OVER (PARTITION BY g.workspace_id ORDER BY g.first_seq) AS rn
        FROM (
          SELECT s.workspace_id, s.run_id, min(s.seq) AS first_seq
            FROM public.work_item_follow_signal AS s
           WHERE s.attempts < 5 AND s.next_attempt_at <= now()
           GROUP BY s.workspace_id, s.run_id
        ) AS g
    ) AS d
   WHERE d.rn <= 25
   ORDER BY d.rn, d.first_seq
   LIMIT least(greatest(p_limit, 1), 200);
$$;

COMMENT ON FUNCTION momo_work_follow_private.due_work_item_runs(integer) IS
  'Work-item follow tick only (ADR-0222 K7): the runs with a due signal as (workspace, run) ids, at most 25 per workspace, workspaces interleaved.';

GRANT CREATE ON SCHEMA momo_work_follow_private TO momo_work_follow_definer;
ALTER FUNCTION momo_work_follow_private.due_work_item_runs(integer) OWNER TO momo_work_follow_definer;
REVOKE CREATE ON SCHEMA momo_work_follow_private FROM momo_work_follow_definer;
REVOKE ALL ON FUNCTION momo_work_follow_private.due_work_item_runs(integer) FROM PUBLIC;

-- BEGIN work-item-follow-lockdown (#8071; ADR-0222 증보 2026-12-22 K7). Identical in the migration that made the
-- table, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. The table is
-- the list of runs whose work item the api still has to follow. Its rows are put there by triggers (SECURITY INVOKER)
-- on agent_run, agent_run_event and approval, inside the transaction that changed them, so every role that writes those
-- facts must hold INSERT: without it the notifier's approval-expiry sweep, the worker's end of a turn or an agent's
-- report would fail with 42501 and roll back. INSERT is all they hold. Reading, backing off and emptying the list is the
-- api's (momo_app) alone, and work_item itself stays closed to them (work-item-lockdown). The cross-tenant look is one
-- definer function that returns ids only, owned by a NOLOGIN NOBYPASSRLS role that sees four columns of due rows.
-- Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands the
-- rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  f text := 'momo_work_follow_private.due_work_item_runs(integer)';
  s text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_follow_signal') IS NULL THEN
    RETURN;
  END IF;
  s := pg_get_serial_sequence('public.work_item_follow_signal', 'seq');
  REVOKE ALL ON TABLE public.work_item_follow_signal FROM PUBLIC;
  EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC', s);
  REVOKE ALL ON SCHEMA momo_work_follow_private FROM PUBLIC;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      WHEN r IN ('momo_relay', 'momo_worker', 'momo_notifier') THEN ARRAY['INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_follow_signal FROM %I', r);
    -- The identity column needs no sequence privilege; nobody may setval() it.
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON SCHEMA momo_work_follow_private FROM %I', r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_follow_signal TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_app' THEN
      GRANT USAGE ON SCHEMA momo_work_follow_private TO momo_app;
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_follow_signal', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_follow_signal',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    IF has_schema_privilege(r, 'momo_work_follow_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app')
       OR has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may call %, not %', f, r;
    END IF;
    IF pg_has_role(r, 'momo_work_follow_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_work_follow_definer', r;
    END IF;
  END LOOP;
  IF NOT EXISTS (
       SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
        WHERE q.oid = to_regprocedure(f) AND o.rolname = 'momo_work_follow_definer'
          AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
     ) THEN
    RAISE EXCEPTION '% must be owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_work_follow_definer', f;
  END IF;
  IF has_column_privilege('momo_work_follow_definer', 'public.work_item_follow_signal', 'reason', 'SELECT') THEN
    RAISE EXCEPTION 'momo_work_follow_definer reads ids and times only';
  END IF;
END $$;
-- END work-item-follow-lockdown
