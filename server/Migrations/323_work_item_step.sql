-- 업무의 단계 줄 · 앞 업무 · 업무마다의 맡는 쪽, 그리고 마지막 단계를 지나는 완료 (#8191, ADR-0236 WV-3a)
-- =============================================================================
-- 323_work_item_step.sql — #8191 (ADR-0236 「프로젝트와 흐름」 D5 ~ D8 · 데이터 계약, Accepted 2026-12-22)
--
--   work_item_step          업무가 단계에 선 한 번에 한 줄. 열릴 때의 단계 이름 · 차례 · 「누가」 · 확인할 사람을 얼린다. 업무마다 열린
--                           줄은 많아야 하나다. 쥔 쪽 · 증표의 해시 칸은 WV-3b 의 쥐기 · 넘기기가 쓴다. 쪽지 넷과 까닭은 끝날 때 적는다.
--   work_item_need          앞 업무. 떼면 removed_at 을 적고, 다시 이으면 비운다. 고리는 트리거가 거절한다.
--   work_item_stage_choice  (업무, 단계)마다 덮어쓴 맡는 쪽(에이전트 단계)이나 다시 정한 확인할 사람(사람 단계). 바꾸거나 지우면 옛 행에
--                           replaced_at 을 적고 새 행을 넣는다: 누가 누구에서 누구로 바꿨는지가 업무의 이력이다(D5).
--   work_item 새 칸          milestone_id(묶음) · stage_id(지금 선 단계) · halt(열린 줄 없이 선 까닭) · skip_stage_ids(건너뛸 에이전트
--                           단계) · confirmed_step_ids(지금 살아 있는 사람 확인 줄) · assignee_accepted_at(담당이 받은 때).
--   project_stage           removed_at. 뺀 단계는 position 을 비운다(차례의 유일 제약은 미룰 수 있어야 해서 부분 색인으로 못 바꾼다).
--                           place_rev: 단계가 선 자리의 판. 다른 단계와 앞뒤가 바뀌거나 「누가」 가 바뀌면 트리거가 하나 올린다.
--
-- 살아 있는 확인
--   끝난 줄은 바뀌지 않으므로 「지금도 치는 확인」 은 업무의 confirmed_step_ids 가 든다. 서버는 줄을 열 때마다 그 단계보다 앞선
--   사람 단계의 것만 남긴다. 되돌아가면 그 뒤의 확인이 빠지고, 뒤에 흐름의 차례가 바뀌어도 되살아나지 않는다.
--   확인은 그것이 지킨 자리에 묶인다: 줄은 열릴 때 단계의 place_rev 를 얼리고, 그 값이 지금 단계의 것과 같을 때만 친다. 앞뒤가 바뀐
--   두 단계의 옛 확인은 열린 업무에서도 완료한 업무에서도 치지 않는다. 바뀐 것이 이름 · 확인할 사람 · 앞에 새로 넣은 단계뿐이면 그대로 친다.
--
-- 불변식 (서버의 검사를 빼도 DB 가 거절한다)
--   * 사람 단계의 줄은 앱에서 사람이 끝낸다. 넘김과 건너뜀은 얼린 확인할 사람만. 되돌림은 그 사람이거나 서버가 까닭(reason_code)을
--     적은 것이다. 연결 · 실행의 길로는 끝나지 않는다.
--   * 에이전트 단계의 넘김은 연결 · 실행의 길에만 있다(앱에서 옮긴 것은 moved 다). 끝낸 이는 그 줄을 쥔 쪽이다.
--   * 자리가 바뀐 뒤에는 열려 있던 사람 단계의 줄을 넘기거나 건너뛰지 못한다. 서버는 바꾸기 전에 되돌림으로 끝낸다.
--   * 끝난 줄은 가리기 한 번 말고는 고치지 못하고 지우지 못한다. 끝난 줄에는 증표가 없다.
--   * 지금 흐름에서 앞선 사람 단계에 살아 있는 확인이 없으면 그 뒤 단계의 줄을 열지 못한다. 멈춘 업무(halt)에도 못 연다. 그래서 쓰는
--     차례는 늘 「줄 끝내기 → work_item 고치기 → 새 줄 열기」다.
--   * 업무는 한 번 받으면 제안으로 돌아가지 않고, 안 받은 앞 업무를 둔 채 받지 못한다.
--   * 프로젝트 업무의 완료는 closed_via = 'flow' 하나뿐이고, 열린 줄이 없고 지금 흐름의 사람 단계마다 살아 있는 확인이 있어야
--     한다(work_item_flow_guard). 닫은 사람이 비는 것은 에이전트 보고로 끝난 때다.
--   * 앞 업무는 같은 프로젝트의 것이고 고리를 이루지 않는다. 프로젝트마다 자문 잠금으로 한 줄로 세워 본다: 앱이 프로젝트 행을 FOR SHARE
--     로 쥔 채 여기서 더 센 행 잠금을 잡으면 두 쓰기가 서로 기다린다.
--   * 줄의 id 는 무작위다(gen_random_uuid). v7 은 만든 때를 드러내고, 연결이 일한 때는 그 주인만 안다(D8).
--   * 새 표마다 workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation, 공간을 포함한 복합 FK. DELETE 권한 없음.
--
-- 이미 있는 업무: 322 뒤에 생긴 받은 열린 프로젝트 업무는 첫 단계의 줄을 열어 준다. 채널 업무는 건드리지 않는다.
-- 잠금 차례: workspace → member → project → project_member → project_stage → project_milestone → work_item (앱과 같다). 새 표의 FK 가
-- 잡을 것까지 맨 앞에서 가장 센 꼴로 잡는다. 5초 안에 못 잡으면 되돌아간다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE workspace, member, project, project_member IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE project_stage IN ACCESS EXCLUSIVE MODE;
LOCK TABLE project_milestone IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item IN ACCESS EXCLUSIVE MODE;

-- ---- 뺀 단계 -------------------------------------------------------------------------
ALTER TABLE project_stage
  ADD COLUMN removed_at timestamptz,
  ADD COLUMN place_rev integer NOT NULL DEFAULT 1,
  ALTER COLUMN position DROP NOT NULL;
ALTER TABLE project_stage
  ADD CONSTRAINT project_stage_removed_ck CHECK ((removed_at IS NULL) = (position IS NOT NULL));

COMMENT ON COLUMN project_stage.removed_at IS
  '#8191 ADR-0236 D5: 흐름에서 뺀 때. 지난 줄이 가리키므로 행은 남고 position 이 빈다.';
COMMENT ON COLUMN project_stage.place_rev IS
  '#8191 ADR-0236 D5 · D6: 단계가 선 자리의 판. 트리거만 올린다. 이 판에서 받은 확인만 친다.';

-- 적은 쪽이 넣은 값은 쓰지 않는다. 「누가」 를 바꾸거나 뺐다가 되살린 단계는 여기서, 앞뒤가 바뀐 단계는 아래 문장 트리거에서 올린다.
CREATE FUNCTION project_stage_place_rev()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  NEW.place_rev := OLD.place_rev
    + CASE WHEN NEW.actor IS DISTINCT FROM OLD.actor
             OR (NEW.removed_at IS NULL) IS DISTINCT FROM (OLD.removed_at IS NULL) THEN 1 ELSE 0 END;
  RETURN NEW;
END $$;

CREATE TRIGGER project_stage_place_rev
  BEFORE UPDATE ON project_stage
  FOR EACH ROW EXECUTE FUNCTION project_stage_place_rev();

-- 한 문장이 차례를 어떻게 고치든, 그 앞뒤로 다른 단계와의 순서가 뒤집힌 단계를 모두 찾는다.
CREATE FUNCTION project_stage_order_changed()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NULL;
  END IF;
  WITH place AS (
    SELECT c.id, c.workspace_id, c.project_id, c.position AS now_at,
           CASE WHEN o.id IS NULL THEN c.position ELSE o.position END AS was_at
      FROM public.project_stage c
      LEFT JOIN old_stage o ON o.id = c.id
     WHERE c.position IS NOT NULL
       AND (c.workspace_id, c.project_id) IN (SELECT n.workspace_id, n.project_id FROM old_stage n)
  )
  UPDATE public.project_stage s SET place_rev = s.place_rev + 1
    FROM place a
   WHERE s.id = a.id
     AND EXISTS (SELECT 1 FROM place b
                  WHERE b.workspace_id = a.workspace_id AND b.project_id = a.project_id AND b.id <> a.id
                    AND (a.was_at < b.was_at) <> (a.now_at < b.now_at));
  RETURN NULL;
END $$;

CREATE TRIGGER project_stage_order_changed
  AFTER UPDATE ON project_stage
  REFERENCING OLD TABLE AS old_stage
  FOR EACH STATEMENT EXECUTE FUNCTION project_stage_order_changed();

-- ---- work_item: 새 칸과 완료의 규칙 ------------------------------------------------------
ALTER TABLE work_item
  ADD COLUMN milestone_id         uuid,
  ADD COLUMN stage_id             uuid,
  ADD COLUMN halt                 text,
  ADD COLUMN skip_stage_ids       uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN confirmed_step_ids   uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN assignee_accepted_at timestamptz;

ALTER TABLE work_item DROP CONSTRAINT work_item_project_only_ck;
ALTER TABLE work_item DROP CONSTRAINT work_item_project_state_ck;
ALTER TABLE work_item DROP CONSTRAINT work_item_dev_origin_ck;
ALTER TABLE work_item DROP CONSTRAINT work_item_closed_ck;
ALTER TABLE work_item
  ADD CONSTRAINT work_item_ws_project_id_uk UNIQUE (workspace_id, project_id, id),
  ADD CONSTRAINT work_item_project_only_ck CHECK (
    project_id IS NOT NULL
    OR (priority IS NULL AND accepted_at IS NULL AND milestone_id IS NULL AND stage_id IS NULL
        AND halt IS NULL AND assignee_accepted_at IS NULL
        AND cardinality(skip_stage_ids) = 0 AND cardinality(confirmed_step_ids) = 0)),
  -- 멈춤은 받은 열린 업무에만: ask = 담당의 「다음으로」, flow = 이끄는 사람이 단계를 정함, returns = 담당이 단계를 정함(WV-3b).
  ADD CONSTRAINT work_item_halt_ck CHECK (
    halt IS NULL
    OR (halt IN ('ask', 'flow', 'returns') AND state = 'open' AND accepted_at IS NOT NULL)),
  ADD CONSTRAINT work_item_dev_origin_ck CHECK (
    (created_via IS NULL OR created_via IN ('dev', 'run'))
    AND (closed_via IS NULL
         OR (closed_via = 'dev' AND state IN ('done', 'cancelled'))
         OR (closed_via = 'run' AND state IN ('done', 'cancelled')
             AND created_via IS NOT DISTINCT FROM 'run')
         OR (closed_via = 'flow' AND state = 'done' AND project_id IS NOT NULL))),
  ADD CONSTRAINT work_item_project_state_ck CHECK (
    project_id IS NULL
    OR closed_via IS NOT DISTINCT FROM (CASE WHEN state = 'done' THEN 'flow' END)),
  ADD CONSTRAINT work_item_closed_ck CHECK (
    (state = 'open') = (closed_at IS NULL)
    AND CASE
          WHEN state = 'open' OR closed_via IS NOT DISTINCT FROM 'run' THEN closed_by_member_id IS NULL
          WHEN closed_via IS NOT DISTINCT FROM 'flow' THEN true
          ELSE closed_by_member_id IS NOT NULL
        END),
  ADD CONSTRAINT work_item_milestone_fk FOREIGN KEY (workspace_id, project_id, milestone_id)
    REFERENCES project_milestone (workspace_id, project_id, id),
  ADD CONSTRAINT work_item_stage_fk FOREIGN KEY (workspace_id, project_id, stage_id)
    REFERENCES project_stage (workspace_id, project_id, id);

COMMENT ON COLUMN work_item.confirmed_step_ids IS
  '#8191 ADR-0236 D6: 지금도 치는 사람 확인(넘김 · 건너뜀)의 줄. 줄을 열 때 그 단계보다 앞선 것만 남긴다. 응답에 싣지 않는다.';
COMMENT ON COLUMN work_item.halt IS
  '#8191 ADR-0236 D5 · D8: 열린 줄 없이 선 까닭(ask · flow · returns). 멈춘 업무는 연결이 쥐지 못한다.';
COMMENT ON COLUMN work_item.assignee_accepted_at IS
  '#8191 ADR-0236 D8: 담당이 이 업무를 받은 때. 남이 담당을 정하거나 글을 고치면 빈다. 때는 응답에 싣지 않는다.';

-- ---- 단계 줄 -------------------------------------------------------------------------
CREATE TABLE work_item_step (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id             uuid NOT NULL,
  work_item_id           uuid NOT NULL,
  -- 트리거가 정한다(업무마다 1부터). INSERT 가 무엇을 넣든 덮어쓴다.
  seq                    integer NOT NULL,
  stage_id               uuid NOT NULL,
  -- 열릴 때 얼린 것
  stage_name             text NOT NULL,
  stage_position         smallint NOT NULL,
  -- 트리거가 얼린다: 이 줄이 열린 때의 project_stage.place_rev.
  stage_place_rev        integer NOT NULL,
  actor                  text NOT NULL,
  reviewer_member_id     uuid,
  reviewer_is_assignee   boolean NOT NULL DEFAULT false,
  opened_at              timestamptz NOT NULL DEFAULT now(),
  -- 쥔 쪽 (WV-3b)
  holder_member_id       uuid,
  holder_via             text,
  holder_connection_id   uuid,
  holder_session_name    text,
  token_hash             text,
  taken_at               timestamptz,
  -- 끝
  ended_at               timestamptz,
  outcome                text,
  ended_by_member_id     uuid,
  ended_via              text,
  reason_code            text,
  reason                 text,
  note_done              text,
  note_results           text,
  note_left              text,
  note_caution           text,
  redacted_at            timestamptz,
  redacted_by_member_id  uuid,
  CONSTRAINT work_item_step_seq_uk UNIQUE (workspace_id, work_item_id, seq),
  CONSTRAINT work_item_step_seq_ck CHECK (seq >= 1),
  CONSTRAINT work_item_step_actor_ck CHECK (
    (actor = 'person' AND reviewer_member_id IS NOT NULL)
    OR (actor = 'agent' AND reviewer_member_id IS NULL AND NOT reviewer_is_assignee)),
  -- 쥔 쪽의 칸은 함께 있거나 함께 없고, 증표는 열린 줄에만 있다. 사람 단계는 쥐지 않는다.
  CONSTRAINT work_item_step_holder_ck CHECK (
    (holder_member_id IS NULL) = (holder_via IS NULL)
    AND (holder_member_id IS NULL) = (taken_at IS NULL)
    AND (holder_via IS NULL OR holder_via IN ('connection', 'run'))
    AND (holder_connection_id IS NOT NULL) = (holder_via IS NOT DISTINCT FROM 'connection')
    AND (holder_session_name IS NULL OR holder_via IS NOT NULL)
    AND (actor = 'agent' OR holder_member_id IS NULL)
    AND (token_hash IS NOT NULL) = (holder_member_id IS NOT NULL AND ended_at IS NULL)
    AND (token_hash IS NULL OR token_hash COLLATE "C" ~ '^[0-9a-f]{64}$')),
  CONSTRAINT work_item_step_ended_ck CHECK (
    (ended_at IS NULL) = (outcome IS NULL)
    AND (ended_at IS NULL) = (ended_by_member_id IS NULL)
    AND (ended_at IS NULL) = (ended_via IS NULL)
    AND (ended_at IS NOT NULL
         OR (reason_code IS NULL AND reason IS NULL AND note_done IS NULL AND note_results IS NULL
             AND note_left IS NULL AND note_caution IS NULL AND redacted_at IS NULL))),
  CONSTRAINT work_item_step_outcome_ck CHECK (
    outcome IS NULL OR outcome IN ('handed_on', 'returned', 'skipped', 'moved', 'cancelled')),
  CONSTRAINT work_item_step_via_ck CHECK (
    ended_via IS NULL OR ended_via IN ('app', 'connection', 'run')),
  CONSTRAINT work_item_step_reason_code_ck CHECK (
    reason_code IS NULL
    OR (reason_code IN ('flow_changed', 'reviewer_changed')
        AND outcome IS NOT DISTINCT FROM 'returned' AND ended_via IS NOT DISTINCT FROM 'app')),
  -- 사람 단계: 앱에서만, 넘김과 건너뜀은 얼린 확인할 사람만, 되돌림은 그 사람이거나 서버가 까닭을 적은 것.
  CONSTRAINT work_item_step_person_ck CHECK (
    actor <> 'person' OR ended_at IS NULL
    OR (ended_via IS NOT DISTINCT FROM 'app'
        AND CASE outcome
              WHEN 'cancelled' THEN true
              WHEN 'returned' THEN reason_code IS NOT NULL OR ended_by_member_id = reviewer_member_id
              WHEN 'handed_on' THEN ended_by_member_id = reviewer_member_id
              WHEN 'skipped' THEN ended_by_member_id = reviewer_member_id
              ELSE false
            END)),
  -- 에이전트 단계: 넘김은 쥔 쪽의 길(연결 · 실행)에만, 앱에서 끝내면 옮김 · 취소 · 서버가 남긴 되돌림.
  CONSTRAINT work_item_step_agent_ck CHECK (
    actor <> 'agent' OR ended_at IS NULL
    OR CASE
         WHEN ended_via = 'app' THEN outcome IN ('moved', 'cancelled')
                                     OR (outcome = 'returned' AND reason_code IS NOT NULL)
         ELSE outcome IN ('handed_on', 'returned')
              AND holder_member_id IS NOT NULL
              AND ended_via = holder_via
              AND ended_by_member_id = holder_member_id
       END),
  -- 되돌림에는 까닭이, 에이전트의 넘김에는 한 일이 있다. 가린 줄은 글이 모두 빈다.
  CONSTRAINT work_item_step_words_ck CHECK (
    CASE
      WHEN redacted_at IS NOT NULL THEN
        reason IS NULL AND note_done IS NULL AND note_results IS NULL AND note_left IS NULL
        AND note_caution IS NULL AND holder_session_name IS NULL
      WHEN outcome = 'returned' THEN reason IS NOT NULL OR reason_code IS NOT NULL
      WHEN outcome = 'handed_on' AND actor = 'agent' THEN note_done IS NOT NULL
      ELSE true
    END),
  CONSTRAINT work_item_step_redacted_ck CHECK (
    (redacted_at IS NULL) = (redacted_by_member_id IS NULL)),
  CONSTRAINT work_item_step_reason_text_ck CHECK (
    reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 200
      AND reason !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_session_text_ck CHECK (
    holder_session_name IS NULL OR (holder_session_name = btrim(holder_session_name) AND char_length(holder_session_name) BETWEEN 1 AND 80
      AND holder_session_name !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_note_done_ck CHECK (
    note_done IS NULL OR (note_done = btrim(note_done) AND char_length(note_done) BETWEEN 1 AND 1000
      AND replace(note_done, E'\n', '') !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_note_results_ck CHECK (
    note_results IS NULL OR (note_results = btrim(note_results) AND char_length(note_results) BETWEEN 1 AND 1000
      AND replace(note_results, E'\n', '') !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_note_left_ck CHECK (
    note_left IS NULL OR (note_left = btrim(note_left) AND char_length(note_left) BETWEEN 1 AND 1000
      AND replace(note_left, E'\n', '') !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_note_caution_ck CHECK (
    note_caution IS NULL OR (note_caution = btrim(note_caution) AND char_length(note_caution) BETWEEN 1 AND 1000
      AND replace(note_caution, E'\n', '') !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT work_item_step_item_fk FOREIGN KEY (workspace_id, project_id, work_item_id)
    REFERENCES work_item (workspace_id, project_id, id),
  CONSTRAINT work_item_step_stage_fk FOREIGN KEY (workspace_id, project_id, stage_id)
    REFERENCES project_stage (workspace_id, project_id, id),
  CONSTRAINT work_item_step_reviewer_fk FOREIGN KEY (workspace_id, project_id, reviewer_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_step_holder_fk FOREIGN KEY (workspace_id, project_id, holder_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_step_ended_by_fk FOREIGN KEY (workspace_id, ended_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_step_redacted_by_fk FOREIGN KEY (workspace_id, redacted_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_step IS
  '#8191 ADR-0236 D5 ~ D8: 업무가 단계에 선 줄. 끝난 줄은 가리기 말고 고치지 못한다. 열고 끝난 때는 쥔 연결의 주인이나 확인할 사람 본인에게만 보인다.';

CREATE UNIQUE INDEX work_item_step_open_uk ON work_item_step (workspace_id, work_item_id)
  WHERE ended_at IS NULL;
-- 내 확인 차례 · 흐름을 고칠 때 그 단계에 선 업무.
CREATE INDEX work_item_step_waiting_idx ON work_item_step (workspace_id, reviewer_member_id)
  WHERE ended_at IS NULL AND actor = 'person';
CREATE INDEX work_item_step_stage_open_idx ON work_item_step (workspace_id, project_id, stage_id)
  WHERE ended_at IS NULL;

CREATE FUNCTION work_item_step_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- 가리기가 비우거나 적는 칸, 열린 줄이 바꿀 수 있는 칸.
  redaction constant text[] := ARRAY['reason', 'note_done', 'note_results', 'note_left', 'note_caution',
                                     'holder_session_name', 'redacted_at', 'redacted_by_member_id'];
  mutable constant text[] := redaction || ARRAY['holder_member_id', 'holder_via', 'holder_connection_id',
                                                'token_hash', 'taken_at', 'ended_at', 'outcome',
                                                'ended_by_member_id', 'ended_via', 'reason_code'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.workspace w WHERE w.id = OLD.workspace_id) THEN
      RAISE EXCEPTION 'work_item_step rows are history and are not deleted (ADR-0236 D8)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.ended_at IS NOT NULL OR NEW.holder_member_id IS NOT NULL THEN
      RAISE EXCEPTION 'work_item_step opens unheld and not ended (ADR-0236 D8)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM public.project_stage s
          WHERE s.workspace_id = NEW.workspace_id AND s.project_id = NEW.project_id AND s.id = NEW.stage_id
            AND s.removed_at IS NULL AND s.actor = NEW.actor AND s.position = NEW.stage_position
            AND s.name = NEW.stage_name) THEN
      RAISE EXCEPTION 'work_item_step freezes a stage of the flow as it is now (ADR-0236 D8)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM public.work_item w
          WHERE w.workspace_id = NEW.workspace_id AND w.id = NEW.work_item_id
            AND w.state = 'open' AND w.accepted_at IS NOT NULL AND w.halt IS NULL) THEN
      RAISE EXCEPTION 'work_item_step opens on an open, accepted work item that is not halted (ADR-0236 D8)'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT g.place_rev INTO NEW.stage_place_rev FROM public.project_stage g
     WHERE g.workspace_id = NEW.workspace_id AND g.id = NEW.stage_id;
    IF EXISTS (
         SELECT 1 FROM public.project_stage g
          WHERE g.workspace_id = NEW.workspace_id AND g.project_id = NEW.project_id
            AND g.removed_at IS NULL AND g.actor = 'person' AND g.position < NEW.stage_position
            AND NOT EXISTS (
              SELECT 1 FROM public.work_item_step s
                JOIN public.work_item w ON w.workspace_id = s.workspace_id AND w.id = s.work_item_id
               WHERE s.workspace_id = NEW.workspace_id AND s.work_item_id = NEW.work_item_id
                 AND s.stage_id = g.id AND s.stage_place_rev = g.place_rev
                 AND s.id = ANY (w.confirmed_step_ids)
                 AND s.actor = 'person' AND s.outcome IN ('handed_on', 'skipped'))) THEN
      RAISE EXCEPTION 'a stage does not open past a person stage that is not confirmed (ADR-0236 D6)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reviewer_member_id IS NOT NULL
       AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.reviewer_member_id) THEN
      RAISE EXCEPTION 'work_item_step reviewer must be a human member of the workspace (ADR-0236 D7)'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT COALESCE(max(s.seq), 0) + 1 INTO NEW.seq
      FROM public.work_item_step s
     WHERE s.workspace_id = NEW.workspace_id AND s.work_item_id = NEW.work_item_id;
    RETURN NEW;
  END IF;

  IF OLD.ended_at IS NOT NULL THEN
    IF OLD.redacted_at IS NOT NULL OR NEW.redacted_at IS NULL
       OR (to_jsonb(NEW) - redaction) IS DISTINCT FROM (to_jsonb(OLD) - redaction) THEN
      RAISE EXCEPTION 'an ended work_item_step only has its words taken out, once (ADR-0236 D8)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.redacted_by_member_id) THEN
      RAISE EXCEPTION 'work_item_step words are taken out by a human member (ADR-0236 D8)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.redacted_at IS NOT NULL
     OR (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'what a work_item_step froze when it opened does not change (ADR-0236 D8)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- 끝내면서 쥔 쪽을 바꾸지 못한다: 누가 쥐었다가 끝났는지가 기록이다.
  IF NEW.ended_at IS NOT NULL AND (
       NEW.holder_member_id IS DISTINCT FROM OLD.holder_member_id
       OR NEW.holder_via IS DISTINCT FROM OLD.holder_via
       OR NEW.holder_connection_id IS DISTINCT FROM OLD.holder_connection_id
       OR NEW.taken_at IS DISTINCT FROM OLD.taken_at) THEN
    RAISE EXCEPTION 'a work_item_step ends with the holder it had (ADR-0236 D8)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.actor = 'person' AND NEW.outcome IN ('handed_on', 'skipped') AND NOT EXISTS (
       SELECT 1 FROM public.project_stage g
        WHERE g.workspace_id = NEW.workspace_id AND g.id = NEW.stage_id AND g.removed_at IS NULL
          AND g.place_rev = NEW.stage_place_rev) THEN
    RAISE EXCEPTION 'a confirmation counts for the place its stage had when it opened (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.ended_via IS NOT DISTINCT FROM 'app'
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.ended_by_member_id) THEN
    RAISE EXCEPTION 'a work_item_step is ended in the app by a human member (ADR-0236 D7)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_step_guard
  BEFORE INSERT OR UPDATE OR DELETE ON work_item_step
  FOR EACH ROW EXECUTE FUNCTION work_item_step_guard();

-- ---- 앞 업무 -------------------------------------------------------------------------
CREATE TABLE work_item_need (
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id            uuid NOT NULL,
  work_item_id          uuid NOT NULL,
  needs_work_item_id    uuid NOT NULL,
  added_by_member_id    uuid NOT NULL,
  removed_at            timestamptz,
  removed_by_member_id  uuid,
  PRIMARY KEY (workspace_id, work_item_id, needs_work_item_id),
  CONSTRAINT work_item_need_self_ck CHECK (work_item_id <> needs_work_item_id),
  CONSTRAINT work_item_need_removed_ck CHECK ((removed_at IS NULL) = (removed_by_member_id IS NULL)),
  CONSTRAINT work_item_need_item_fk FOREIGN KEY (workspace_id, project_id, work_item_id)
    REFERENCES work_item (workspace_id, project_id, id),
  CONSTRAINT work_item_need_needs_fk FOREIGN KEY (workspace_id, project_id, needs_work_item_id)
    REFERENCES work_item (workspace_id, project_id, id),
  CONSTRAINT work_item_need_added_by_fk FOREIGN KEY (workspace_id, added_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_need_removed_by_fk FOREIGN KEY (workspace_id, removed_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_need IS
  '#8191 ADR-0236 D6: 앞 업무. 앞이 모두 완료여야 시작할 수 있다. 같은 프로젝트끼리만, 업무마다 20개까지, 고리 금지.';

CREATE INDEX work_item_need_needs_idx ON work_item_need (workspace_id, needs_work_item_id)
  WHERE removed_at IS NULL;

CREATE FUNCTION work_item_need_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
       OR NEW.needs_work_item_id IS DISTINCT FROM OLD.needs_work_item_id) THEN
    RAISE EXCEPTION 'work_item_need rows do not move (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.removed_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  -- 프로젝트마다 하나씩. 잠금을 얻은 뒤의 문장은 앞선 트랜잭션이 넣은 줄을 본다(READ COMMITTED).
  PERFORM pg_advisory_xact_lock(hashtextextended('work-need:' || NEW.project_id::text, 0));
  -- 받은 업무는 제안을 기다리지 않는다: 아무도 받지 않은 것이 남의 일을 막지 못한다.
  IF EXISTS (
       SELECT 1 FROM public.work_item i
         JOIN public.work_item n ON n.workspace_id = i.workspace_id AND n.id = NEW.needs_work_item_id
        WHERE i.workspace_id = NEW.workspace_id AND i.id = NEW.work_item_id
          AND i.accepted_at IS NOT NULL AND n.accepted_at IS NULL) THEN
    RAISE EXCEPTION 'an accepted work item does not wait for a proposal (ADR-0236 D6)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'work_item_need_proposal';
  END IF;
  IF (SELECT count(*) FROM public.work_item_need n
       WHERE n.workspace_id = NEW.workspace_id AND n.work_item_id = NEW.work_item_id
         AND n.removed_at IS NULL AND n.needs_work_item_id <> NEW.needs_work_item_id) >= 20 THEN
    RAISE EXCEPTION 'a work item needs at most 20 others (ADR-0236 D6)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'work_item_need_limit';
  END IF;
  IF EXISTS (
       WITH RECURSIVE before (id) AS (
         SELECT NEW.needs_work_item_id
         UNION
         SELECT n.needs_work_item_id
           FROM before b
           JOIN public.work_item_need n
             ON n.workspace_id = NEW.workspace_id AND n.work_item_id = b.id AND n.removed_at IS NULL)
       SELECT 1 FROM before WHERE id = NEW.work_item_id) THEN
    RAISE EXCEPTION 'work items may not wait for each other in a circle (ADR-0236 D6)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'work_item_need_cycle';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_need_guard
  BEFORE INSERT OR UPDATE ON work_item_need
  FOR EACH ROW EXECUTE FUNCTION work_item_need_guard();

-- ---- 업무마다의 맡는 쪽 · 확인할 사람 --------------------------------------------------------
CREATE TABLE work_item_stage_choice (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id                  uuid NOT NULL,
  work_item_id                uuid NOT NULL,
  stage_id                    uuid NOT NULL,
  handler                     text,
  agent_member_id             uuid,
  connection_owner_member_id  uuid,
  connection_tool             text,
  reviewer_member_id          uuid,
  chosen_by_member_id         uuid NOT NULL,
  chosen_at                   timestamptz NOT NULL DEFAULT clock_timestamp(),
  replaced_at                 timestamptz,
  -- 모두 비면 「흐름을 따른다」로 되돌린 것. NULL 이 섞인 비교는 CHECK 를 지나가므로 칸마다 IS [NOT] NULL 로 적는다.
  CONSTRAINT work_item_stage_choice_shape_ck CHECK (
    (handler IS NULL AND agent_member_id IS NULL
      AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
    OR (handler IS NOT NULL AND reviewer_member_id IS NULL AND (
      (handler = 'any' AND agent_member_id IS NULL
        AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
      OR (handler = 'agent' AND agent_member_id IS NOT NULL
        AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
      OR (handler = 'connection' AND agent_member_id IS NULL
        AND connection_owner_member_id IS NOT NULL AND connection_tool IS NOT NULL
        AND connection_tool IN ('claude_code', 'codex', 'cli', 'other', 'grok_build', 'antigravity'))))),
  CONSTRAINT work_item_stage_choice_item_fk FOREIGN KEY (workspace_id, project_id, work_item_id)
    REFERENCES work_item (workspace_id, project_id, id),
  CONSTRAINT work_item_stage_choice_stage_fk FOREIGN KEY (workspace_id, project_id, stage_id)
    REFERENCES project_stage (workspace_id, project_id, id),
  CONSTRAINT work_item_stage_choice_agent_fk FOREIGN KEY (workspace_id, project_id, agent_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_stage_choice_owner_fk FOREIGN KEY (workspace_id, project_id, connection_owner_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_stage_choice_reviewer_fk FOREIGN KEY (workspace_id, project_id, reviewer_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_stage_choice_chosen_by_fk FOREIGN KEY (workspace_id, chosen_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_stage_choice IS
  '#8191 ADR-0236 D5: (업무, 단계)마다 덮어쓴 맡는 쪽이나 다시 정한 확인할 사람. 다른 단계에는 닿지 않는다. 지금 것은 replaced_at 이 빈 행 하나이고, 나머지는 이력이다.';

CREATE UNIQUE INDEX work_item_stage_choice_current_uk
  ON work_item_stage_choice (workspace_id, work_item_id, stage_id) WHERE replaced_at IS NULL;

CREATE FUNCTION work_item_stage_choice_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  stage_actor text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.replaced_at IS NOT NULL OR NEW.replaced_at IS NULL
       OR (to_jsonb(NEW) - 'replaced_at') IS DISTINCT FROM (to_jsonb(OLD) - 'replaced_at') THEN
      RAISE EXCEPTION 'a work_item_stage_choice is replaced, not changed (ADR-0236 D5)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT s.actor INTO stage_actor FROM public.project_stage s
   WHERE s.workspace_id = NEW.workspace_id AND s.id = NEW.stage_id;
  IF (NEW.handler IS NOT NULL AND stage_actor IS DISTINCT FROM 'agent')
     OR (NEW.reviewer_member_id IS NOT NULL AND stage_actor IS DISTINCT FROM 'person') THEN
    RAISE EXCEPTION 'a work item does not turn a person stage into an agent stage or back (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.reviewer_member_id IS NOT NULL
      AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.reviewer_member_id))
     OR (NEW.connection_owner_member_id IS NOT NULL
         AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.connection_owner_member_id))
     OR NOT public.work_item_member_is_human(NEW.workspace_id, NEW.chosen_by_member_id) THEN
    RAISE EXCEPTION 'a reviewer, a connection owner and the chooser are human members (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- FK 가 같은 프로젝트의 멤버임을 보므로, 사람이 아니면 에이전트다.
  IF NEW.agent_member_id IS NOT NULL
     AND public.work_item_member_is_human(NEW.workspace_id, NEW.agent_member_id) THEN
    RAISE EXCEPTION 'work_item_stage_choice agent must be an agent member (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_stage_choice_guard
  BEFORE INSERT OR UPDATE ON work_item_stage_choice
  FOR EACH ROW EXECUTE FUNCTION work_item_stage_choice_guard();

-- ---- 닫힘의 문 ------------------------------------------------------------------------
-- 닫힌 프로젝트 업무에는 열린 줄이 없고, 완료에는 지금 흐름의 사람 단계마다 살아 있는 확인이 있다.
CREATE FUNCTION work_item_flow_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'a project''s work item starts open (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.work_item_step s
              WHERE s.workspace_id = NEW.workspace_id AND s.work_item_id = NEW.id AND s.ended_at IS NULL) THEN
    RAISE EXCEPTION 'a closed work item has no open step (ADR-0236 D8)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'done' AND EXISTS (
       SELECT 1 FROM public.project_stage g
        WHERE g.workspace_id = NEW.workspace_id AND g.project_id = NEW.project_id
          AND g.removed_at IS NULL AND g.actor = 'person'
          AND NOT EXISTS (
            SELECT 1 FROM public.work_item_step s
             WHERE s.workspace_id = NEW.workspace_id AND s.work_item_id = NEW.id AND s.stage_id = g.id
               AND s.stage_place_rev = g.place_rev AND s.id = ANY (NEW.confirmed_step_ids)
               AND s.actor = 'person' AND s.outcome IN ('handed_on', 'skipped'))) THEN
    RAISE EXCEPTION 'a work item is done only when every person stage of the flow is confirmed (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_flow_guard_insert
  BEFORE INSERT ON work_item
  FOR EACH ROW WHEN (NEW.project_id IS NOT NULL AND NEW.state <> 'open')
  EXECUTE FUNCTION work_item_flow_guard();
CREATE TRIGGER work_item_flow_guard_update
  BEFORE UPDATE ON work_item
  FOR EACH ROW WHEN (NEW.project_id IS NOT NULL AND NEW.state <> 'open'
                     AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION work_item_flow_guard();

-- 받기는 한 번이고, 받은 업무는 안 받은 것을 기다리지 않는다. AFTER ROW 라 한 문장에서 함께 받은 업무를 모두 본다.
CREATE FUNCTION work_item_accept_check()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.accepted_at IS NULL THEN
    RAISE EXCEPTION 'an accepted work item does not become a proposal again (ADR-0236 D8)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.work_item_need n
         JOIN public.work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id
        WHERE n.workspace_id = NEW.workspace_id AND n.work_item_id = NEW.id AND n.removed_at IS NULL
          AND b.accepted_at IS NULL) THEN
    RAISE EXCEPTION 'an accepted work item does not wait for a proposal (ADR-0236 D6)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'work_item_need_proposal';
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER work_item_accept_check
  AFTER UPDATE OF accepted_at ON work_item
  FOR EACH ROW WHEN (NEW.project_id IS NOT NULL
                     AND (OLD.accepted_at IS NULL) IS DISTINCT FROM (NEW.accepted_at IS NULL))
  EXECUTE FUNCTION work_item_accept_check();

-- ---- RLS --------------------------------------------------------------------------
ALTER TABLE work_item_step ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_step FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_step
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE work_item_need ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_need FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_need
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE work_item_stage_choice ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_stage_choice FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_stage_choice
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- ---- 이미 있는 프로젝트 업무 -------------------------------------------------------------
-- work_item 은 FORCE RLS 다. row_security = off 면 정책에 가려질 읽기가 조용한 0줄이 아니라 오류가 된다(088 · 186 · 265 와 같다).
DO $$
DECLARE
  prior_rls text := pg_catalog.current_setting('row_security', true);
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  WITH opened AS (
    INSERT INTO work_item_step (workspace_id, project_id, work_item_id, seq, stage_id, stage_name,
                                stage_position, actor, reviewer_member_id, reviewer_is_assignee)
    SELECT w.workspace_id, w.project_id, w.id, 1, g.id, g.name, g.position, g.actor,
           CASE WHEN g.actor = 'person' THEN COALESCE(g.reviewer_member_id, w.assignee_member_id) END,
           g.actor = 'person' AND g.reviewer_member_id IS NULL
      FROM work_item w
      JOIN LATERAL (SELECT s.* FROM project_stage s
                     WHERE s.workspace_id = w.workspace_id AND s.project_id = w.project_id
                     ORDER BY s.position LIMIT 1) g ON true
     WHERE w.project_id IS NOT NULL AND w.state = 'open' AND w.accepted_at IS NOT NULL
    RETURNING workspace_id, work_item_id, stage_id
  )
  UPDATE work_item w SET stage_id = o.stage_id
    FROM opened o
   WHERE w.workspace_id = o.workspace_id AND w.id = o.work_item_id;
  -- 만든 사람이 담당인 업무는 받은 것이다. 322 는 누가 담당을 바꿨는지 적지 않아서, 나머지는 담당이 앱에서 받는다.
  UPDATE work_item SET assignee_accepted_at = accepted_at
   WHERE project_id IS NOT NULL AND accepted_at IS NOT NULL AND assignee_member_id = created_by_member_id;
  IF EXISTS (
       SELECT 1 FROM work_item w
        WHERE w.project_id IS NOT NULL AND w.state = 'open' AND w.accepted_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM work_item_step s
                           WHERE s.workspace_id = w.workspace_id AND s.work_item_id = w.id
                             AND s.ended_at IS NULL)) THEN
    RAISE EXCEPTION '323: an open, accepted project work item stands on no stage';
  END IF;
  PERFORM pg_catalog.set_config('row_security', COALESCE(prior_rls, 'on'), true);
END $$;

-- BEGIN work-step-lockdown (#8191; ADR-0236 WV-3a 데이터 계약). Identical in 323_work_item_step.sql, bootstrap_roles.sql
-- and bootstrap_runtime_roles.sql; tests compare the text between the markers. The three tables say which stage a
-- project's work item stands on, who confirmed it and what it waits for, and the BYPASSRLS roles skip RLS, so table
-- privileges are what keeps a forged confirmation away from a role with no business touching one. Only the api uses
-- them: momo_app reads, creates and updates (SELECT, INSERT, UPDATE) and deletes nothing (an ended step is history, a
-- need and a choice are marked, not removed). Nobody else holds anything, PUBLIC included. A cascade from workspace runs
-- as the table owner and is not affected. Idempotent and order-proof (a pass before the tables or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_step', 'work_item_need', 'work_item_stage_choice'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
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
-- END work-step-lockdown
