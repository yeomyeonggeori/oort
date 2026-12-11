-- file vault originals
-- =============================================================================
-- 220_file_vault_originals.sql — #6702 (ADR-0231 D1 · D7 · 증보 #6249 1절 · 파일 1)
--
-- 파일 묶음 ②: 채팅 글 없이 공간 보관함에 바로 올린 원본의 저장 · 판 · 변경 기록.
-- 원본 파일 바이트와 기본 메타데이터는 기존 `attachment` · Drive 저장소에 한 벌만 두고,
-- `file_vault_original`이 출처 · 기준 채널 · 판 · 게시 주체/시각 · 삭제 상태를 기록한다.
-- `file_collection_event`는 묶음 항목 담기/빼기와 원본 삭제의 주체 · 때 · 판을 남긴다.
--
-- 새 테넌트 표 둘:
--   1) `file_vault_original`   공간 하나 · 출처 하나 · 기준 채널 하나 · 판 하나에 속한
--                              원글 없는 보관함 원본 한 벌.
--                              출처 닫힌 값: 'direct_upload' | 'zip_extract' | 'drive_copy'.
--   2) `file_collection_event` 묶음 항목 담기/빼기 및 보관함 원본 삭제 변경 기록
--                              (주체 · 때 · 판; 파일 이름과 채널 이름은 싣지 않는다).
--
-- 규칙을 DB가 쥐는 곳:
--   * 모든 PK·FK에 `workspace_id`를 포함한다:
--       - `file_vault_original (workspace_id, attachment_id) -> attachment (workspace_id, id)`
--       - `file_vault_original (workspace_id, anchor_channel_id) -> channel (workspace_id, id)`
--       - `file_vault_original (workspace_id, published_by_member_id) -> member (workspace_id, id)`
--       - `file_vault_original (workspace_id, deleted_by_member_id) -> member (workspace_id, id)`
--       - `file_collection_event (workspace_id, collection_id) -> file_collection (workspace_id, id)`
--       - `file_collection_event (workspace_id, attachment_id) -> attachment (workspace_id, id)`
--       - `file_collection_event (workspace_id, vault_original_id) -> file_vault_original (workspace_id, id)`
--       - `file_collection_event (workspace_id, actor_member_id) -> member (workspace_id, id)`
--     복합 FK의 `workspace_id`가 서로 다른 공간의 행을 잇는 참조를 DB 층에서 차단한다.
--   * 한 첨부는 보관함 원본으로 한 번만 게시된다(`UNIQUE (workspace_id, attachment_id)`).
--   * `file_vault_original_attachment_fkey`(기본 NO ACTION)는 게시 원본이 임시 첨부 청소로
--     지워지지 않도록 DB 층에서도 방어한다(워크스페이스/채널 CASCADE 삭제는 문장 끝 검사로 통과).
--   * 두 FK(`file_vault_original_attachment_fkey`, `file_collection_event_attachment_fkey`)는
--     `infra/rust/sql/attachment_reclaim_check.sql` 4절의 알려진 FK 목록에 등록한다.
--
-- RLS와 역할 경계:
--   * 두 새 표 모두 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` +
--     `ws_isolation` 정책(세션 값이 비어 있을 때 오류가 아니라 0행이 나오도록
--     `NULLIF(current_setting('app.workspace_id', true), '')::uuid` 사용).
--   * 기존 `file_collection` · `file_collection_item`의 `ws_isolation` 정책도 같은
--     `NULLIF(..., '')::uuid` 꼴로 맞춘다.
--   * 아래 `file-vault-originals-lockdown` 블록은 `momo_app`(NOBYPASSRLS)에만 표 권한을
--     부여하고, BYPASSRLS 역할(`momo_relay`, `momo_worker`, `momo_notifier`,
--     `momo_platform_admin`) 및 `SET ROLE` 대상(`momo_helper_read`, `momo_memory`)에는
--     권한을 0으로 둔다. 새 BYPASSRLS 역할은 0개다.
--   * `schema_v0.sql`과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS file_vault_original (
  workspace_id            uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                      uuid        NOT NULL DEFAULT uuidv7(),
  attachment_id           uuid        NOT NULL,
  source                  text        NOT NULL,
  anchor_channel_id       uuid        NOT NULL,
  version_no              integer     NOT NULL DEFAULT 1,
  published_by_member_id  uuid        NOT NULL,
  published_at            timestamptz NOT NULL DEFAULT now(),
  deleted_at              timestamptz,
  deleted_by_member_id    uuid,
  deleted_via_fallback    boolean     NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT file_vault_original_attachment_uniq UNIQUE (workspace_id, attachment_id),
  CONSTRAINT file_vault_original_source_ck CHECK (
    source IN ('direct_upload', 'zip_extract', 'drive_copy')
  ),
  CONSTRAINT file_vault_original_version_ck CHECK (version_no >= 1),
  CONSTRAINT file_vault_original_delete_pair_ck CHECK (
    (deleted_at IS NULL AND deleted_by_member_id IS NULL AND NOT deleted_via_fallback)
    OR (deleted_at IS NOT NULL AND deleted_by_member_id IS NOT NULL)
  ),
  CONSTRAINT file_vault_original_attachment_fkey FOREIGN KEY (workspace_id, attachment_id)
    REFERENCES attachment (workspace_id, id),
  CONSTRAINT file_vault_original_anchor_channel_fkey FOREIGN KEY (workspace_id, anchor_channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_vault_original_publisher_fkey FOREIGN KEY (workspace_id, published_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT file_vault_original_deleter_fkey FOREIGN KEY (workspace_id, deleted_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE file_vault_original IS
  'ADR-0231 D1/D7/증보 #6249 (#6702): messageless original published directly into workspace file vault (source: direct_upload|zip_extract|drive_copy, anchor_channel_id, version_no, publisher, soft-delete tombstone). FORCE RLS + workspace-keyed composite FKs; privileges locked to momo_app alone.';

CREATE INDEX IF NOT EXISTS file_vault_original_active_list_idx
  ON file_vault_original (workspace_id, published_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS file_vault_original_anchor_channel_idx
  ON file_vault_original (workspace_id, anchor_channel_id, published_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS file_collection_event (
  workspace_id           uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                     uuid        NOT NULL DEFAULT uuidv7(),
  event_kind             text        NOT NULL,
  collection_id          uuid,
  attachment_id          uuid        NOT NULL,
  vault_original_id      uuid,
  version_no             integer,
  actor_member_id        uuid        NOT NULL,
  closed_collection_ids  uuid[]      NOT NULL DEFAULT '{}'::uuid[],
  detail                 jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT file_collection_event_kind_ck CHECK (
    event_kind IN ('item_added', 'item_removed', 'original_deleted')
  ),
  CONSTRAINT file_collection_event_shape_ck CHECK (
    (
      event_kind IN ('item_added', 'item_removed')
      AND collection_id IS NOT NULL
      AND cardinality(closed_collection_ids) = 0
    )
    OR (
      event_kind = 'original_deleted'
      AND collection_id IS NULL
      AND vault_original_id IS NOT NULL
      AND version_no IS NOT NULL
    )
  ),
  CONSTRAINT file_collection_event_version_ck CHECK (
    version_no IS NULL OR version_no >= 1
  ),
  CONSTRAINT file_collection_event_detail_ck CHECK (
    jsonb_typeof(detail) = 'object'
    AND octet_length(detail::text) <= 4096
  ),
  CONSTRAINT file_collection_event_collection_fkey FOREIGN KEY (workspace_id, collection_id)
    REFERENCES file_collection (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_event_attachment_fkey FOREIGN KEY (workspace_id, attachment_id)
    REFERENCES attachment (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_event_vault_original_fkey FOREIGN KEY (workspace_id, vault_original_id)
    REFERENCES file_vault_original (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_event_actor_fkey FOREIGN KEY (workspace_id, actor_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE file_collection_event IS
  'ADR-0231 D7/증보 #6249 (#6702): change log for collection item add/remove and vault original deletion (actor, timestamp, version; never stores file names or channel names). FORCE RLS + workspace-keyed composite FKs; privileges locked to momo_app alone.';

CREATE INDEX IF NOT EXISTS file_collection_event_collection_idx
  ON file_collection_event (workspace_id, collection_id, created_at DESC, id DESC)
  WHERE collection_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS file_collection_event_vault_original_idx
  ON file_collection_event (workspace_id, vault_original_id, created_at DESC, id DESC)
  WHERE vault_original_id IS NOT NULL;

ALTER TABLE file_vault_original ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_vault_original FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON file_vault_original;
CREATE POLICY ws_isolation ON file_vault_original
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE file_collection_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_collection_event FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON file_collection_event;
CREATE POLICY ws_isolation ON file_collection_event
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 기존 file_collection · file_collection_item 정책도 빈 문자열 세션 값에서 0행을 반환하도록 정렬.
DROP POLICY IF EXISTS ws_isolation ON file_collection;
CREATE POLICY ws_isolation ON file_collection
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS ws_isolation ON file_collection_item;
CREATE POLICY ws_isolation ON file_collection_item
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN file-vault-originals-lockdown (#6702; ADR-0231 D6 · D7 · 증보 #6249). Identical in the
-- file_vault_originals migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on file_vault_original and
-- file_collection_event (SELECT, INSERT, UPDATE, DELETE). Every BYPASSRLS runtime role
-- (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every SET ROLE target
-- (momo_helper_read, momo_memory) holds zero privileges. Idempotent and order-proof: a pass before
-- the tables or roles exist finishes what it can, and the pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['file_vault_original', 'file_collection_event'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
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
-- END file-vault-originals-lockdown
