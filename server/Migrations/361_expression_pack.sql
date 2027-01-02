-- 361_expression_pack.sql (#8090, ADR-0218 §23.3)
--
-- 세트를 더하는 것은 평소의 이모티콘 등록을 여러 번 하는 일이에요. 그림은 그대로 expression · expression_image에 있고,
-- 여기에는 「어느 세트의 몇 번째 그림에서 왔는지」와 「고르개에 보이는지」만 적어요.
--
--   expression_pack       공간에 더한 세트 하나에 한 줄. 빼기는 지우는 것이 아니라 in_picker를 내리는 것이에요.
--   expression_pack_item  더한 그림 하나에 한 줄. 기본 열쇠가 같은 그림을 두 번 넣지 못하게 해요. 고치지도 지우지도 않아요.
--   expression_catalog.stickers_blocked_rev  그 공간에 마지막으로 맞춘 차단 목록(비어 있으면 아직 맞춘 적이 없어요).
--
-- LOCK NOTE: expression_catalog에 기본값 없는 열 하나를 더해요(표를 다시 쓰지 않아요). 잠금을 5초 넘게 기다리면 되돌려요.
SET LOCAL lock_timeout = '5s';

CREATE TABLE expression_pack (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  pack_id      text NOT NULL CHECK (pack_id ~ '^[a-z0-9-]{2,30}$'),
  in_picker    boolean NOT NULL DEFAULT true,
  added_by     uuid NOT NULL,
  added_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, pack_id),
  FOREIGN KEY (workspace_id, added_by) REFERENCES member(workspace_id, id)
);

CREATE TABLE expression_pack_item (
  workspace_id  uuid NOT NULL,
  pack_id       text NOT NULL,
  item_no       integer NOT NULL CHECK (item_no > 0),
  item_rev      integer NOT NULL CHECK (item_rev > 0),
  expression_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, pack_id, item_no, item_rev),
  -- 읽을 때의 차단은 그림에서 세트를 찾아요.
  UNIQUE (workspace_id, expression_id),
  FOREIGN KEY (workspace_id, pack_id) REFERENCES expression_pack(workspace_id, pack_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, expression_id) REFERENCES expression(workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE expression_catalog ADD COLUMN stickers_blocked_rev text;

ALTER TABLE expression_pack ENABLE ROW LEVEL SECURITY;
ALTER TABLE expression_pack FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON expression_pack
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);
ALTER TABLE expression_pack_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE expression_pack_item FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON expression_pack_item
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN expression-pack-lockdown (#8090, ADR-0218 §23.3). Identical in the migration that makes the tables and in the
-- two role bootstrap files; a check compares the text between the markers. Only the tenant-bound API role reads and
-- appends sticker set links, and it changes two columns of a set: whether the picker shows it and when that changed.
-- The notifier reads which workspace the shared block list was last applied to, and nothing in these two tables.
DO $$
DECLARE
  t text;
  r text;
  p text;
  c text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['expression_pack', 'expression_pack_item'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_cometto_worker', 'momo_key_ledger_worker', 'momo_workspace_key_worker',
      'momo_github_signal_pr_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT'] ELSE ARRAY[]::text[] END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO momo_app', t);
        IF t = 'expression_pack' THEN
          GRANT UPDATE (in_picker, changed_at) ON TABLE public.expression_pack TO momo_app;
        END IF;
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
      FOR c IN SELECT a.attname::text FROM pg_attribute a
                WHERE a.attrelid = ('public.' || t)::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
        FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
          IF has_column_privilege(r, 'public.' || t, c, p) IS DISTINCT FROM (p = ANY (allowed)
              OR (p = 'UPDATE' AND r = 'momo_app' AND t = 'expression_pack' AND c IN ('in_picker', 'changed_at'))) THEN
            RAISE EXCEPTION 'unexpected % privilege for role % on %.%', p, r, t, c;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.expression_catalog')
              AND attname = 'stickers_blocked_rev' AND NOT attisdropped)
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier') THEN
    GRANT SELECT (workspace_id, stickers_blocked_rev) ON expression_catalog TO momo_notifier;
  END IF;
END $$;
-- END expression-pack-lockdown
