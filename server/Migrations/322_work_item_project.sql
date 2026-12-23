-- 업무의 주인을 프로젝트나 집 채널 가운데 하나로, 프로젝트 업무의 우선순위와 받은 때 (#8191, ADR-0236 WV-2b)
-- =============================================================================
-- 322_work_item_project.sql — #8191 (ADR-0236 「프로젝트와 흐름」 D1 · D2 · D6 · D8 · 데이터 계약, Accepted 2026-12-22)
--
--   home_channel_id   비울 수 있게 한다. 값이 있으면 채널 업무이고 규칙은 지금 그대로다.
--   project_id        주인인 프로젝트. 집 채널과 둘 가운데 정확히 하나만 값이 있다(work_item_owner_ck).
--   priority          urgent · high · normal · low. NULL = 없음. 프로젝트 업무에만 있다(D6).
--   accepted_at       받은 때. NULL 인 프로젝트 업무는 제안이다(D8). 사람이 앱에서 만든 업무는 만들 때 적힌다. 받는 길은 WV-3a.
--
-- 불변식
--   * 이미 있는 행은 모두 채널 업무로 남는다. 되채우기도 옮기기도 없다.
--   * 담당은 그 프로젝트의 project_member 행을 가리킨다(한 번도 멤버가 아니었던 사람은 DB 가 거절한다). 지금도 멤버인지는
--     라우트가 프로젝트 행을 잡고 본다.
--   * 채널 글에서 온 제목(308 의 출처 칸)은 프로젝트 업무에 없다: 글을 못 읽는 멤버를 가르는 판정이 프로젝트에는 없어서다(D11-2).
--   * 프로젝트 업무의 완료는 마지막 단계를 지나는 것 하나뿐이다(D6). 단계가 아직 없으므로 여기서는 완료를 모두 거절하고,
--     WV-3a 의 migration 이 closed_via = 'flow' 를 더하면서 work_item_project_state_ck 를 그 규칙으로 바꾼다.
--   * 주인은 바꾸지 못한다(work_item_people_guard). 「채널 → 프로젝트 한 번」 은 옮기는 길을 여는 WV-7 이 태어난 채널 칸과 함께 연다.
--
-- 다른 칸이 더하는 것: 묶음 · 지금 단계 · 건너뛸 단계 · 담당이 받은 때(WV-3a), 태어난 채널(WV-7).
--
-- 역할 권한: 표가 아니라 칸만 더하므로 197 의 work-item-lockdown 블록이 그대로 덮는다. 새 표 · 새 정책은 없다.
-- LOCK NOTE: 에이전트 실행의 쓰기도 FK 로 work_item 을 읽는다. 그래서 표를 앱과 같은 차례(project → project_member →
-- work_item)로 맨 앞에서 잡고, 5초 안에 못 잡으면 통째로 되돌아간다(308 과 같다). 다시 돌리면 된다. 새 칸은 기본값 없는 NULL
-- 이고, 새 CHECK 는 작은 표를 한 번 훑는다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE project, project_member IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item IN ACCESS EXCLUSIVE MODE;

ALTER TABLE work_item
  ALTER COLUMN home_channel_id DROP NOT NULL,
  ADD COLUMN project_id  uuid,
  ADD COLUMN priority    text,
  ADD COLUMN accepted_at timestamptz;

ALTER TABLE work_item
  ADD CONSTRAINT work_item_owner_ck CHECK (num_nonnulls(home_channel_id, project_id) = 1),
  ADD CONSTRAINT work_item_priority_ck CHECK (
    priority IS NULL OR priority IN ('urgent', 'high', 'normal', 'low')),
  ADD CONSTRAINT work_item_project_only_ck CHECK (
    project_id IS NOT NULL OR (priority IS NULL AND accepted_at IS NULL)),
  ADD CONSTRAINT work_item_project_title_ck CHECK (project_id IS NULL OR title_source IS NULL),
  ADD CONSTRAINT work_item_project_state_ck CHECK (
    project_id IS NULL OR (state <> 'done' AND closed_via IS NULL)),
  ADD CONSTRAINT work_item_project_fk FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id),
  ADD CONSTRAINT work_item_project_assignee_fk FOREIGN KEY (workspace_id, project_id, assignee_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id);

COMMENT ON COLUMN work_item.project_id IS
  '#8191 ADR-0236 D1: 업무의 주인인 프로젝트. 집 채널과 둘 가운데 정확히 하나. 보는 사람은 그 프로젝트의 지금 사람 멤버뿐이다.';
COMMENT ON COLUMN work_item.priority IS
  '#8191 ADR-0236 D6: 프로젝트 업무의 우선순위(urgent · high · normal · low). NULL = 없음. 사람이 앱에서만 바꾼다.';
COMMENT ON COLUMN work_item.accepted_at IS
  '#8191 ADR-0236 D8: 사람이 받은 때. NULL 인 프로젝트 업무는 제안이라 수에 들지 않는다. 응답에 때를 싣지 않는다.';

CREATE INDEX work_item_project_idx ON work_item (workspace_id, project_id, number DESC)
  WHERE project_id IS NOT NULL;

-- 308 의 함수에 불변 칸 하나(프로젝트)만 더한다. 나머지 판정은 글자 그대로다.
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
    IF NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      RAISE EXCEPTION 'work_item owner cannot change (ADR-0236 D1)'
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
