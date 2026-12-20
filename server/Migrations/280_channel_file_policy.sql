-- #7679 ADR-0231 D2 · D4 · D5 · D7: 채널 파일 규칙 표(channel_file_policy) 추가 및 변경 기록(file_collection_event)에 policy_changed 종류 확장.
--
-- 규칙을 DB가 쥐는 곳:
--   * 채널 하나당 한 행: PRIMARY KEY (workspace_id, channel_id).
--   * 복합 FK: (workspace_id, channel_id) -> channel (workspace_id, id),
--              (workspace_id, organizer_agent_member_id) -> member (workspace_id, id) ON DELETE SET NULL (organizer_agent_member_id),
--              (workspace_id, updated_by_member_id) -> member (workspace_id, id) ON DELETE SET NULL (updated_by_member_id).
--   * 닫힌 값 CHECK: export_scope, content_read_ceiling, organize_mode, 기밀-값 일관성, revision >= 1.
--   * RLS ENABLE + FORCE + ws_isolation(NULLIF(..., '')::uuid)로 세션 값 없이 읽으면 0행.
--   * momo_app(NOBYPASSRLS)에만 SELECT/INSERT/UPDATE 부여, 새 BYPASSRLS 역할 0개.

CREATE TABLE IF NOT EXISTS channel_file_policy (
  workspace_id                  uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id                    uuid        NOT NULL,
  export_scope                  text        NOT NULL DEFAULT 'workspace',
  content_read_ceiling          text        NOT NULL DEFAULT 'granted_collections',
  is_confidential               boolean     NOT NULL DEFAULT false,
  organize_mode                 text        NOT NULL DEFAULT 'suggest_confirm',
  organizer_agent_member_id     uuid,
  new_attachment_metadata_read  boolean     NOT NULL DEFAULT false,
  allow_exception_requests      boolean     NOT NULL DEFAULT false,
  weekly_digest_enabled         boolean     NOT NULL DEFAULT false,
  revision                      bigint      NOT NULL DEFAULT 1,
  updated_by_member_id          uuid,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id),
  CONSTRAINT channel_file_policy_channel_fkey FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_file_policy_organizer_agent_fkey FOREIGN KEY (workspace_id, organizer_agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (organizer_agent_member_id),
  CONSTRAINT channel_file_policy_updated_by_fkey FOREIGN KEY (workspace_id, updated_by_member_id)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (updated_by_member_id),
  CONSTRAINT channel_file_policy_export_scope_ck CHECK (
    export_scope IN ('workspace', 'channel_only')
  ),
  CONSTRAINT channel_file_policy_content_read_ck CHECK (
    content_read_ceiling IN ('none', 'granted_collections', 'all_attachments')
  ),
  CONSTRAINT channel_file_policy_organize_mode_ck CHECK (
    organize_mode IN ('off', 'on_ask', 'suggest_confirm', 'auto_collect', 'suggest_by_name')
  ),
  CONSTRAINT channel_file_policy_confidential_invariants_ck CHECK (
    (NOT is_confidential AND organize_mode <> 'suggest_by_name')
    OR (
      is_confidential
      AND export_scope = 'channel_only'
      AND content_read_ceiling = 'none'
      AND organize_mode IN ('off', 'on_ask', 'suggest_by_name')
    )
  ),
  CONSTRAINT channel_file_policy_revision_ck CHECK (revision >= 1)
);

COMMENT ON TABLE channel_file_policy IS
  'ADR-0231 D2/D4/D5/D7 (#7679): per-channel file policy (export scope, content read ceiling, confidential flag, organize mode, organizer agent, metadata read, exception requests, weekly digest, revision). FORCE RLS + workspace-keyed composite FKs; privileges locked to momo_app alone.';

ALTER TABLE channel_file_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_file_policy FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON channel_file_policy;
CREATE POLICY ws_isolation ON channel_file_policy
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- file_collection_event에 규칙 변경('policy_changed') 기록을 위한 열과 종류 값을 더한다.
ALTER TABLE file_collection_event
  ALTER COLUMN attachment_id DROP NOT NULL;

ALTER TABLE file_collection_event
  ADD COLUMN IF NOT EXISTS channel_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.file_collection_event'::regclass
       AND conname = 'file_collection_event_channel_fkey'
  ) THEN
    ALTER TABLE file_collection_event
      ADD CONSTRAINT file_collection_event_channel_fkey
      FOREIGN KEY (workspace_id, channel_id)
      REFERENCES channel (workspace_id, id) ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE file_collection_event
  DROP CONSTRAINT IF EXISTS file_collection_event_kind_ck;
ALTER TABLE file_collection_event
  ADD CONSTRAINT file_collection_event_kind_ck CHECK (
    event_kind IN ('item_added', 'item_removed', 'original_deleted', 'policy_changed')
  );

ALTER TABLE file_collection_event
  DROP CONSTRAINT IF EXISTS file_collection_event_shape_ck;
ALTER TABLE file_collection_event
  ADD CONSTRAINT file_collection_event_shape_ck CHECK (
    (
      event_kind IN ('item_added', 'item_removed')
      AND collection_id IS NOT NULL
      AND attachment_id IS NOT NULL
      AND channel_id IS NULL
      AND cardinality(closed_collection_ids) = 0
    )
    OR (
      event_kind = 'original_deleted'
      AND collection_id IS NULL
      AND attachment_id IS NOT NULL
      AND vault_original_id IS NOT NULL
      AND version_no IS NOT NULL
      AND channel_id IS NULL
    )
    OR (
      event_kind = 'policy_changed'
      AND channel_id IS NOT NULL
      AND collection_id IS NULL
      AND attachment_id IS NULL
      AND vault_original_id IS NULL
      AND version_no IS NULL
      AND cardinality(closed_collection_ids) = 0
    )
  );

CREATE INDEX IF NOT EXISTS file_collection_event_channel_idx
  ON file_collection_event (workspace_id, channel_id, created_at DESC, id DESC)
  WHERE channel_id IS NOT NULL;

-- BEGIN channel-file-policy-lockdown (#7679, ADR-0231 D5 · D7).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.channel_file_policy') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.channel_file_policy FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.channel_file_policy FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.channel_file_policy TO momo_app;
    END IF;
  END LOOP;
END $$;
-- END channel-file-policy-lockdown
