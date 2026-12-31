-- ADR-0250 D10 (#8091). 칸을 거두는 일은 칸의 표를 쓸 수 있는 역할(API)의 쓰기에서만 해요.
-- 이 함수는 부른 역할의 권한으로 돌아요. 멤버 · 자리 · 기기 줄은 다른 서비스 역할도 고칠 수 있어서,
-- 칸의 표에 권한이 없는 역할이면 제 쓰기를 그대로 마치게 하고 넘어가요(222의 사건 구독 트리거와 같은 규칙).
-- 멤버를 멈추거나 내보내고 기기를 거두는 제품의 길은 모두 API라서 거두기는 지금처럼 같은 거래에서 끝나요.
CREATE OR REPLACE FUNCTION public.withdraw_project_panes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE who uuid; project_key uuid; host_key uuid;
BEGIN
  IF NOT (has_table_privilege(current_user, 'public.project_pane', 'SELECT')
      AND has_table_privilege(current_user, 'public.project_pane', 'UPDATE')
      AND has_table_privilege(current_user, 'public.pane_stop', 'SELECT')
      AND has_table_privilege(current_user, 'public.pane_stop', 'UPDATE')) THEN
    RETURN NULL;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'project_member' THEN who := OLD.member_id; project_key := OLD.project_id;
    WHEN 'member' THEN who := OLD.id;
    WHEN 'work_host' THEN who := OLD.owner_member_id; host_key := OLD.id;
    ELSE who := OLD.member_id;
  END CASE;
  WITH withdrawn AS (
    UPDATE project_pane SET state='withdrawn',withdrawn_at=clock_timestamp(),version=version+1,
      label=NULL,host_alias=NULL,activity=NULL,activity_outbox_id=NULL
    WHERE workspace_id=OLD.workspace_id AND owner_id=who AND withdrawn_at IS NULL AND ended_at IS NULL
      AND (project_key IS NULL OR project_id=project_key) AND (host_key IS NULL OR host_id=host_key)
    RETURNING workspace_id,id
  )
  UPDATE pane_stop s SET outcome='withdrawn' FROM withdrawn w
    WHERE s.workspace_id=w.workspace_id AND s.pane_id=w.id AND s.outcome IS NULL;
  RETURN NULL;
END $$;
