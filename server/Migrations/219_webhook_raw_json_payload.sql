-- webhook raw json payload
-- =============================================================================
-- webhook_raw_json_payload.sql — #6711 (ADR-0115 증보 · 새 ADR 「신호」)
--
-- 들어오는 웹훅의 셋째 받는 꼴(`raw_json`)을 위한 제약 확장과
-- 가린 원문 별도 보관 표(`webhook_raw_payload`)를 추가한다.
--
-- 변경 요약:
--   1) 기존 `webhook_installation` · `webhook_secret_key` · `webhook_receipt`의
--      mode/shape CHECK 제약에 `'raw_json'`을 더한다. (`native` · `slack_compatible`
--      행과 기존 색인은 그대로 유지한다.)
--   2) `webhook_installation (workspace_id, id)` · `webhook_receipt (workspace_id, id)`
--      복합 유일 제약과 `webhook_receipt_raw_json_uniq` 부분 유일 색인을 추가한다.
--   3) 새 테넌트 표 `webhook_raw_payload`:
--      - 가리기 + 단일 문자열 자르기를 거친 JSON 원문(`payload_json`)만 보관한다.
--      - `workspace_id` + `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` +
--        `ws_isolation` 정책(빈 세션 값에서 오류가 아니라 0행이 나오도록
--        `NULLIF(current_setting('app.workspace_id', true), '')::uuid` 사용).
--      - 모든 외래 키에 `workspace_id`를 포함해 서로 다른 워크스페이스 행 연결을 DB 층에서 차단한다.
--      - `expires_at`이 지난 행은 읽기에서 즉시 제외되고 만료 스윕이 RLS 바인드 `momo_app`으로 삭제한다.
--   4) `webhook-raw-payload-lockdown` 블록:
--      - `momo_app`(NOBYPASSRLS)에만 `SELECT, INSERT, DELETE` 부여(`UPDATE` 없음).
--      - `momo_notifier`(BYPASSRLS)에는 만료 워크스페이스 탐색용 컬럼 권한
--        `SELECT (workspace_id, expires_at)`만 부여(`payload_json` 읽기 및 쓰기·삭제 불가).
--      - `momo_relay`, `momo_worker`, `momo_platform_admin`, `momo_helper_read`,
--        `momo_memory`, `PUBLIC`에는 권한 0(나가는 이벤트·기억 만들기·에이전트 워커 DB 층 차단).
--      - 새 BYPASSRLS 역할은 0개이며, `schema_v0.sql`과 기존 migration은 수정하지 않는다.
-- =============================================================================

ALTER TABLE webhook_installation
  DROP CONSTRAINT IF EXISTS webhook_installation_mode_ck,
  ADD CONSTRAINT webhook_installation_mode_ck
    CHECK (mode IN ('native', 'slack_compatible', 'raw_json'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.webhook_installation'::regclass
       AND conname = 'webhook_installation_workspace_id_uniq'
  ) THEN
    ALTER TABLE webhook_installation
      ADD CONSTRAINT webhook_installation_workspace_id_uniq UNIQUE (workspace_id, id);
  END IF;
END $$;

ALTER TABLE webhook_secret_key
  DROP CONSTRAINT IF EXISTS webhook_secret_key_mode_ck,
  ADD CONSTRAINT webhook_secret_key_mode_ck
    CHECK (mode IN ('native', 'slack_compatible', 'raw_json')),
  DROP CONSTRAINT IF EXISTS webhook_secret_key_material_ck,
  ADD CONSTRAINT webhook_secret_key_material_ck CHECK (
    (mode = 'native' AND secret_ref IS NOT NULL AND token_hash IS NULL)
    OR
    (mode IN ('slack_compatible', 'raw_json') AND secret_ref IS NULL AND token_hash IS NOT NULL)
  );

ALTER TABLE webhook_receipt
  DROP CONSTRAINT IF EXISTS webhook_receipt_mode_ck,
  ADD CONSTRAINT webhook_receipt_mode_ck
    CHECK (mode IN ('native', 'slack_compatible', 'raw_json')),
  DROP CONSTRAINT IF EXISTS webhook_receipt_shape_ck,
  ADD CONSTRAINT webhook_receipt_shape_ck CHECK (
    (mode = 'native' AND delivery_id IS NOT NULL AND dedupe_window_start IS NULL)
    OR
    (mode IN ('slack_compatible', 'raw_json') AND delivery_id IS NULL AND dedupe_window_start IS NOT NULL)
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.webhook_receipt'::regclass
       AND conname = 'webhook_receipt_workspace_id_uniq'
  ) THEN
    ALTER TABLE webhook_receipt
      ADD CONSTRAINT webhook_receipt_workspace_id_uniq UNIQUE (workspace_id, id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS webhook_receipt_raw_json_uniq
  ON webhook_receipt (workspace_id, installation_id, body_sha256, dedupe_window_start)
  WHERE mode = 'raw_json';

CREATE TABLE IF NOT EXISTS webhook_raw_payload (
  workspace_id            uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                      uuid        NOT NULL DEFAULT uuidv7(),
  channel_id              uuid        NOT NULL,
  installation_id         uuid        NOT NULL,
  receipt_id              uuid        NOT NULL,
  message_id              uuid        NOT NULL,
  payload_json            jsonb       NOT NULL,
  payload_bytes           integer     NOT NULL,
  redacted_count          integer     NOT NULL DEFAULT 0,
  truncated_string_count  integer     NOT NULL DEFAULT 0,
  created_at              timestamptz NOT NULL DEFAULT now(),
  expires_at              timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT webhook_raw_payload_message_uniq UNIQUE (workspace_id, message_id),
  CONSTRAINT webhook_raw_payload_receipt_uniq UNIQUE (workspace_id, receipt_id),
  CONSTRAINT webhook_raw_payload_payload_object_ck CHECK (jsonb_typeof(payload_json) = 'object'),
  CONSTRAINT webhook_raw_payload_bytes_ck CHECK (payload_bytes BETWEEN 1 AND 262144),
  CONSTRAINT webhook_raw_payload_redacted_ck CHECK (redacted_count >= 0),
  CONSTRAINT webhook_raw_payload_truncated_ck CHECK (truncated_string_count >= 0),
  CONSTRAINT webhook_raw_payload_expiry_ck CHECK (expires_at > created_at),
  CONSTRAINT webhook_raw_payload_channel_fkey FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_raw_payload_installation_fkey FOREIGN KEY (workspace_id, installation_id)
    REFERENCES webhook_installation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_raw_payload_receipt_fkey FOREIGN KEY (workspace_id, receipt_id)
    REFERENCES webhook_receipt (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_raw_payload_message_fkey FOREIGN KEY (workspace_id, message_id)
    REFERENCES message (workspace_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE webhook_raw_payload IS
  '#6711: Redacted raw JSON payload stored outside message.body for raw_json incoming webhooks. FORCE RLS + workspace-keyed composite FKs + retention expiry; momo_app reads/inserts/deletes, momo_notifier sees only (workspace_id, expires_at) for retention discovery.';

CREATE INDEX IF NOT EXISTS webhook_raw_payload_expires_idx
  ON webhook_raw_payload (expires_at, workspace_id);

ALTER TABLE webhook_raw_payload ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_raw_payload FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON webhook_raw_payload;
CREATE POLICY ws_isolation ON webhook_raw_payload
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN webhook-raw-payload-lockdown (#6711). Identical in the webhook_raw_json_payload
-- migration, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers. Only the RLS-bound API role (momo_app) holds table
-- privileges on webhook_raw_payload (SELECT, INSERT, DELETE — no UPDATE). momo_notifier holds
-- column-level SELECT on (workspace_id, expires_at) alone so the two-pool retention sweep can find
-- expired workspaces without ever reading payload_json or deleting under BYPASSRLS. Every other
-- BYPASSRLS runtime role (momo_relay, momo_worker, momo_platform_admin) and SET ROLE target
-- (momo_helper_read, momo_memory) holds zero privileges. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  c text;
  allowed text[];
  want boolean;
BEGIN
  IF to_regclass('public.webhook_raw_payload') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'REVOKE ALL ON TABLE public.webhook_raw_payload FROM PUBLIC';
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.webhook_raw_payload FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.webhook_raw_payload TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_notifier' THEN
      EXECUTE format('GRANT SELECT (workspace_id, expires_at) ON TABLE public.webhook_raw_payload TO %I', r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.webhook_raw_payload', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on webhook_raw_payload',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    FOR c IN SELECT a.attname::text FROM pg_attribute a
              WHERE a.attrelid = 'public.webhook_raw_payload'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
        want := p = ANY (allowed)
                OR (p = 'SELECT' AND r = 'momo_notifier' AND c IN ('workspace_id', 'expires_at'));
        IF has_column_privilege(r, 'public.webhook_raw_payload', c, p) IS DISTINCT FROM want THEN
          RAISE EXCEPTION 'role % must % % on webhook_raw_payload.%',
            r, CASE WHEN want THEN 'hold' ELSE 'not hold' END, p, c;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END webhook-raw-payload-lockdown
