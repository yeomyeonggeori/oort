-- ADR-0236 증보 WV-7 · 채널의 열린 업무를 한 번만 프로젝트로 옮겨요.
-- 되돌릴 때: 옮긴 업무가 한 건이라도 있으면 360 앞 판으로 내리기 **전에** MOMO_PROJECTS_ENABLED를 꺼요.
-- 앞 판은 옮긴 때의 읽기 경계를 몰라요. 다시 올린 뒤에 켜요. 두 판이 함께 도는 배포도 올리기 전에 끄고 모두 새 판이 된 뒤에 켜요.
-- 표와 칸, 옮긴 행은 그대로 둬요.
-- 197의 권한과 강제 RLS를 그대로 써요. 색인을 다시 만드는 동안 업무 표를 잠가요.
SET LOCAL lock_timeout = '5s';
LOCK TABLE channel IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item IN ACCESS EXCLUSIVE MODE;

ALTER TABLE work_item
  ADD COLUMN origin_channel_id uuid,
  ADD COLUMN keep_in_channel text,
  ADD COLUMN origin_last_event_seq bigint,
  ADD COLUMN transferred_at timestamptz,
  ADD COLUMN origin_title_message_seq bigint,
  ADD CONSTRAINT work_item_origin_channel_fk FOREIGN KEY (workspace_id, origin_channel_id)
    REFERENCES channel (workspace_id, id);

CREATE INDEX work_item_kept_idx ON work_item (workspace_id, origin_channel_id, number DESC)
  WHERE keep_in_channel IS NOT NULL;
DROP INDEX work_item_run_created_idx;
CREATE INDEX work_item_run_created_idx
  ON work_item (workspace_id, COALESCE(home_channel_id, origin_channel_id), created_at)
  WHERE created_via = 'run';

CREATE OR REPLACE FUNCTION work_item_people_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.origin_channel_id, NEW.keep_in_channel, NEW.origin_last_event_seq,
                    NEW.transferred_at, NEW.origin_title_message_seq) <> 0 THEN
      RAISE EXCEPTION 'work_item cannot start transferred' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.requested_by_member_id IS DISTINCT FROM OLD.requested_by_member_id
       OR NEW.on_behalf_of_member_id IS DISTINCT FROM OLD.on_behalf_of_member_id
       OR NEW.created_by_member_id IS DISTINCT FROM OLD.created_by_member_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_via IS DISTINCT FROM OLD.created_via
       OR NEW.source_root_message_id IS DISTINCT FROM OLD.source_root_message_id THEN
      RAISE EXCEPTION 'work_item identity cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.home_channel_id IS NOT NULL AND NEW.home_channel_id IS NULL THEN
      IF OLD.state <> 'open' OR NEW.state <> 'open' OR NEW.project_id IS NULL
         OR NEW.accepted_at IS NULL OR NEW.transferred_at IS NULL
         OR NEW.assignee_member_id IS DISTINCT FROM OLD.assignee_member_id
         OR NEW.origin_channel_id IS DISTINCT FROM OLD.home_channel_id
         OR NEW.origin_title_message_seq IS DISTINCT FROM OLD.title_message_seq
         OR NEW.origin_last_event_seq IS DISTINCT FROM COALESCE((
              SELECT last_seq FROM public.work_item_event_counter
               WHERE workspace_id = OLD.workspace_id AND work_item_id = OLD.id), 0)
         OR (NEW.keep_in_channel IS NOT NULL AND NEW.keep_in_channel <> NEW.title)
         OR (OLD.title_source IS DISTINCT FROM 'removed' AND NEW.title <> OLD.title)
         OR NEW.title_source IS NOT NULL OR NEW.title_message_id IS NOT NULL
         OR NEW.title_message_seq IS NOT NULL OR NEW.doer_member_id IS NOT NULL
         OR NEW.open_status IS NOT NULL
         OR (NEW.created_via IS NOT DISTINCT FROM 'run') <> (NEW.status_set_at IS NOT NULL) THEN
        RAISE EXCEPTION 'invalid work_item transfer' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF ROW(NEW.home_channel_id, NEW.project_id, NEW.origin_channel_id, NEW.keep_in_channel,
              NEW.origin_last_event_seq, NEW.transferred_at, NEW.origin_title_message_seq)
          IS DISTINCT FROM
          ROW(OLD.home_channel_id, OLD.project_id, OLD.origin_channel_id, OLD.keep_in_channel,
              OLD.origin_last_event_seq, OLD.transferred_at, OLD.origin_title_message_seq) THEN
      RAISE EXCEPTION 'work_item owner and transfer cannot change' USING ERRCODE = 'check_violation';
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

-- 옮긴 뒤에는 새 기록만 고쳐 쓸 수 있어요. 옛 기록은 그대로 둬요.
CREATE FUNCTION work_item_event_transfer_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.work_item
              WHERE workspace_id = NEW.workspace_id AND id = NEW.work_item_id
                AND NEW.supersedes_seq <= origin_last_event_seq) THEN
    RAISE EXCEPTION 'work_item event predates transfer' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_event_03_transfer_guard
  BEFORE INSERT ON work_item_event
  FOR EACH ROW WHEN (NEW.supersedes_seq IS NOT NULL)
  EXECUTE FUNCTION work_item_event_transfer_guard();
