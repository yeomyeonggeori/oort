-- =============================================================================
-- 213_file_collections_read.sql — #6648 (ADR-0231 D1 · D6 · D7 · 묶1)
--
-- 파일 묶음의 첫 조각: 채널/공간 묶음과 항목 참조의 두 테넌트 표를 더한다.
-- 원본 첨부 본문은 기존 `attachment` · Drive 저장소에 한 벌만 두고,
-- 묶음 항목(`file_collection_item`)은 원본 첨부를 `(workspace_id, attachment_id)`로
-- 가리키기만 한다.
--
-- 새 테넌트 표 둘:
--   1) `file_collection`      채널 또는 공간 보관함에 딸린 묶음 하나
--                             (scope: 'channel' | 'workspace', 만든 사람, 이름,
--                              kind: 'manual' | 'rule' | 'inferred', rule_json, 수정 차례).
--   2) `file_collection_item` 묶음이 가리키는 원본 첨부 하나
--                             (같은 공간·묶음·첨부의 짝은 유일: file_collection_item_unique_pair).
--
-- 규칙을 DB가 쥐는 곳:
--   * 모든 PK·FK에 `workspace_id`를 포함한다:
--       - `file_collection (workspace_id, channel_id) -> channel (workspace_id, id)`
--       - `file_collection (workspace_id, created_by_member_id) -> member (workspace_id, id)`
--       - `file_collection_item (workspace_id, collection_id) -> file_collection (workspace_id, id)`
--       - `file_collection_item (workspace_id, attachment_id) -> attachment (workspace_id, id)`
--       - `file_collection_item (workspace_id, added_by_member_id) -> member (workspace_id, id)`
--       - `file_collection_item (workspace_id, confirmed_by_member_id) -> member (workspace_id, id)`
--     PostgreSQL 외래 키 검사는 RLS를 거치지 않으므로, 복합 FK의 `workspace_id`가
--     서로 다른 공간의 묶음·첨부·채널·멤버를 한 행으로 잇는 쓰기를 DB 층에서 차단한다.
--   * 같은 묶음에 같은 첨부 중복 금지: `UNIQUE (workspace_id, collection_id, attachment_id)`.
--     같은 첨부를 서로 다른 두 묶음에 담는 참조는 허용한다(원본 1개, 참조 N개).
--   * 묶음을 지우면 항목 참조만 함께 사라지고(`ON DELETE CASCADE`), 원본 첨부와 원글은 남는다.
--   * `file_collection_item_attachment_fkey`는 `infra/rust/sql/attachment_reclaim_check.sql`
--     4절의 알려진 FK 목록에 등록한다.
--
-- RLS와 역할 경계:
--   * 두 표 모두 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` +
--     `ws_isolation` 정책(USING · WITH CHECK 모두 `app.workspace_id`).
--   * 아래 `file-collections-lockdown` 블록은 `momo_app`(NOBYPASSRLS)에만 표 권한을
--     부여하고, BYPASSRLS 역할(`momo_relay`, `momo_worker`, `momo_notifier`,
--     `momo_platform_admin`) 및 `SET ROLE` 대상(`momo_helper_read`, `momo_memory`)에는
--     권한을 0으로 둔다. 새 BYPASSRLS 역할은 0개다.
--   * `schema_v0.sql`과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS file_collection (
  workspace_id          uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                    uuid        NOT NULL DEFAULT uuidv7(),
  scope                 text        NOT NULL,
  channel_id            uuid,
  name                  text        NOT NULL,
  kind                  text        NOT NULL DEFAULT 'manual',
  rule_json             jsonb,
  created_by_member_id  uuid        NOT NULL,
  revision              bigint      NOT NULL DEFAULT 1,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT file_collection_scope_ck CHECK (
    (scope = 'channel' AND channel_id IS NOT NULL)
    OR (scope = 'workspace' AND channel_id IS NULL)
  ),
  CONSTRAINT file_collection_kind_ck CHECK (
    kind IN ('manual', 'rule', 'inferred')
    AND NOT (scope = 'workspace' AND kind = 'inferred')
  ),
  CONSTRAINT file_collection_rule_json_ck CHECK (
    (kind = 'rule'
      AND rule_json IS NOT NULL
      AND jsonb_typeof(rule_json) = 'object'
      AND octet_length(rule_json::text) <= 4096)
    OR (kind <> 'rule' AND rule_json IS NULL)
  ),
  CONSTRAINT file_collection_name_ck CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 80
    AND name !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'
  ),
  CONSTRAINT file_collection_revision_ck CHECK (revision >= 1),
  CONSTRAINT file_collection_channel_fkey FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_creator_fkey FOREIGN KEY (workspace_id, created_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE file_collection IS
  'ADR-0231 D1/D7 (#6648): channel-scoped or workspace-vault file collection header (creator, name, manual/rule/inferred kind, revision). FORCE RLS + workspace-keyed composite FKs; privileges locked to momo_app alone.';

CREATE INDEX IF NOT EXISTS file_collection_channel_idx
  ON file_collection (workspace_id, channel_id, updated_at DESC, id DESC)
  WHERE scope = 'channel';

CREATE INDEX IF NOT EXISTS file_collection_workspace_idx
  ON file_collection (workspace_id, updated_at DESC, id DESC)
  WHERE scope = 'workspace';

CREATE TABLE IF NOT EXISTS file_collection_item (
  workspace_id            uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                      uuid        NOT NULL DEFAULT uuidv7(),
  collection_id           uuid        NOT NULL,
  attachment_id           uuid        NOT NULL,
  added_by_member_id      uuid        NOT NULL,
  confirmed_by_member_id  uuid,
  reason                  text,
  added_at                timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT file_collection_item_unique_pair UNIQUE (workspace_id, collection_id, attachment_id),
  CONSTRAINT file_collection_item_collection_fkey FOREIGN KEY (workspace_id, collection_id)
    REFERENCES file_collection (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_item_attachment_fkey FOREIGN KEY (workspace_id, attachment_id)
    REFERENCES attachment (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT file_collection_item_added_by_fkey FOREIGN KEY (workspace_id, added_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT file_collection_item_confirmed_by_fkey FOREIGN KEY (workspace_id, confirmed_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT file_collection_item_reason_ck CHECK (
    reason IS NULL
    OR (
      char_length(btrim(reason)) BETWEEN 1 AND 200
      AND reason !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'
    )
  )
);

COMMENT ON TABLE file_collection_item IS
  'ADR-0231 D1/D7 (#6648): reference pairing one file_collection with one original attachment row (single-copy storage; unique per workspace+collection+attachment). Composite FKs prevent cross-workspace links; FORCE RLS + momo_app-only lockdown.';

CREATE INDEX IF NOT EXISTS file_collection_item_collection_added_idx
  ON file_collection_item (workspace_id, collection_id, added_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS file_collection_item_attachment_idx
  ON file_collection_item (workspace_id, attachment_id);

-- 채널 파일 목록(모든 완료·원글 연결 첨부) 읽기용 부분 색인.
-- 기존 글(message_seq 미기록 행 포함)과 새 글을 모두 덮도록 message_id IS NOT NULL 조건을 쓴다.
CREATE INDEX IF NOT EXISTS attachment_channel_complete_bound_idx
  ON attachment (workspace_id, channel_id, message_seq DESC, id DESC)
  WHERE status = 'complete' AND message_id IS NOT NULL;

ALTER TABLE file_collection ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_collection FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON file_collection;
CREATE POLICY ws_isolation ON file_collection
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE file_collection_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_collection_item FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON file_collection_item;
CREATE POLICY ws_isolation ON file_collection_item
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN file-collections-lockdown (#6648; ADR-0231 D6 · D7). Identical in the file_collections
-- migration, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers. Only the RLS-bound API role (momo_app) holds table
-- privileges on file_collection and file_collection_item (SELECT, INSERT, UPDATE, DELETE). Every
-- BYPASSRLS runtime role (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every
-- SET ROLE target (momo_helper_read, momo_memory) holds zero privileges. Idempotent and
-- order-proof: a pass before the tables or roles exist finishes what it can, and the pass after
-- lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['file_collection', 'file_collection_item'] LOOP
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
-- END file-collections-lockdown
