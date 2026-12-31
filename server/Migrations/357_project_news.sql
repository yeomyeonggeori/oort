-- 357_project_news.sql (#8080, ADR-0236 §1)
-- LOCK NOTE: FK 대상은 작업 순서대로 먼저 잡고 글 쓰기와 맞닿는 message는 마지막에 잡아요.
-- project_channel 쓰기를 막은 채 중복을 확인하고 색인을 만들어요. 잠금 대기가 5초를
-- 넘으면 거래를 되돌려 다시 시도해요. 이미 겹친 연결은 운영자가 먼저 확인해야 해요.
SET LOCAL lock_timeout = '5s';
LOCK TABLE workspace, project_channel, work_item, work_item_step, message IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM project_channel WHERE unlinked_at IS NULL
    GROUP BY workspace_id, project_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'project_channel has multiple active links for one project; resolve duplicate links before retrying 357_project_news.sql';
  END IF;
END $$;

CREATE UNIQUE INDEX project_channel_live_uk ON project_channel (workspace_id, project_id)
  WHERE unlinked_at IS NULL;

-- ADR-0236 (#8080). The channel line carries no project content. Resolve these references on read.
CREATE TABLE project_news (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL, message_id uuid NOT NULL, message_seq bigint NOT NULL,
  project_id uuid NOT NULL, linked_at timestamptz NOT NULL, work_item_id uuid NOT NULL,
  title_hash text NOT NULL CHECK (title_hash ~ '^[0-9a-f]{64}$'),
  confirm_seq integer NOT NULL, note_seq integer, done boolean NOT NULL,
  PRIMARY KEY (workspace_id, message_id),
  UNIQUE (workspace_id, work_item_id, confirm_seq),
  CHECK (note_seq IS NULL OR note_seq < confirm_seq),
  FOREIGN KEY (workspace_id, message_id, channel_id, message_seq)
    REFERENCES message (workspace_id, id, channel_id, seq) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, project_id, channel_id)
    REFERENCES project_channel (workspace_id, project_id, channel_id),
  FOREIGN KEY (workspace_id, project_id, work_item_id)
    REFERENCES work_item (workspace_id, project_id, id),
  FOREIGN KEY (workspace_id, work_item_id, confirm_seq)
    REFERENCES work_item_step (workspace_id, work_item_id, seq),
  FOREIGN KEY (workspace_id, work_item_id, note_seq)
    REFERENCES work_item_step (workspace_id, work_item_id, seq)
);
CREATE INDEX project_news_link_idx ON project_news (workspace_id, project_id, channel_id, linked_at);
ALTER TABLE project_news ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_news FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project_news
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN project-news-lockdown (#8080, ADR-0236). Only the app reads and appends card references.
DO $$
DECLARE
  r text;
  p text;
BEGIN
  IF to_regclass('public.project_news') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.project_news FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.project_news FROM %I', r);
    IF r = 'momo_app' THEN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r AND (rolbypassrls OR rolsuper)) THEN
        RAISE EXCEPTION 'project_news requires a tenant-bound application role';
      END IF;
      GRANT SELECT, INSERT ON TABLE public.project_news TO momo_app;
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.project_news', p)
         IS DISTINCT FROM (r = 'momo_app' AND p IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'unexpected project_news privilege for role % (%): check grants', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END project-news-lockdown
