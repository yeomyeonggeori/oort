-- 264_mention_renotify_request.sql — #7508 A1: 원글 재알림 요청 표(append-only, RLS FORCE, 24시간 유효 · 7일 보존) (ADR-0199 증보 3)
--
-- Privacy-preserving mention re-notification requests.
--
-- Keys and server timestamps only — zero recipient read/seen/suppressed state
-- and zero message body/note columns. Write-path eligibility and quota checks
-- never inspect recipient read/notification state; recipient-only visibility is
-- evaluated at read time on GET /v1/workspaces/{ws}/inbox.
--
-- Retention: retain_until = created_at + 7 days covers the full 7-day source
-- message eligibility window so UNIQUE (workspace_id, message_id) blocks a
-- second request for the same message forever. Expired rows (retain_until < now())
-- are swept via the two-pool pattern: momo_notifier discovers workspace_id using
-- column-only SELECT (workspace_id, retain_until), and RLS-bound momo_app runs
-- bounded id-subselect DELETE batches inside with_tenant_tx (no UPDATE privilege, so no FOR UPDATE).
--
-- Security:
--   * FORCE ROW LEVEL SECURITY with ws_isolation (app.workspace_id).
--   * SECURITY INVOKER BEFORE INSERT cross-tenant integrity guard + BEFORE UPDATE
--     append-only guard (REVOKE ALL FROM PUBLIC; SET search_path = public, pg_temp).
--   * Lockdown block (mention-renotify-lockdown): momo_app holds SELECT/INSERT/DELETE
--     only (no UPDATE), momo_notifier holds column-only SELECT (workspace_id, retain_until),
--     all other runtime roles and PUBLIC hold zero privileges.
-- =============================================================================

CREATE TABLE mention_renotify_request (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id        uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id          uuid NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  message_id          uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  requester_member_id uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  target_member_id    uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  client_request_id   uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  retain_until        timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  CONSTRAINT mention_renotify_request_message_uq
    UNIQUE (workspace_id, message_id),
  CONSTRAINT mention_renotify_request_client_req_uq
    UNIQUE (workspace_id, requester_member_id, client_request_id),
  CONSTRAINT mention_renotify_request_not_self_ck
    CHECK (requester_member_id <> target_member_id),
  CONSTRAINT mention_renotify_request_expires_at_ck
    CHECK (expires_at = created_at + interval '24 hours'),
  CONSTRAINT mention_renotify_request_retain_until_ck
    CHECK (retain_until = created_at + interval '7 days')
);

-- Requester 24-hour rolling cap (max 3 per workspace+requester).
CREATE INDEX mention_renotify_request_requester_created_idx
  ON mention_renotify_request (workspace_id, requester_member_id, created_at DESC);

-- Recipient-only latest valid lookup on GET /v1/workspaces/{ws}/inbox first page.
CREATE INDEX mention_renotify_request_target_created_idx
  ON mention_renotify_request (workspace_id, target_member_id, created_at DESC, id DESC);

-- Retention sweep discovery and workspace batch cleanup (retain_until < now()).
CREATE INDEX mention_renotify_request_retain_until_idx
  ON mention_renotify_request (retain_until);

COMMENT ON TABLE mention_renotify_request IS
  'ADR-0199 증보 3 (#7508): mention re-notification request keys and server timestamps only '
  '(no recipient read/suppression state, no body/note). Append-only (UPDATE forbidden); '
  'tenant boundary is RLS FORCE (ws_isolation), member boundary is enforced by API query predicates.';

ALTER TABLE mention_renotify_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE mention_renotify_request FORCE ROW LEVEL SECURITY;

CREATE POLICY ws_isolation ON mention_renotify_request
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- Cross-tenant referential integrity guard (BEFORE INSERT, SECURITY INVOKER).
-- Runs under the caller's RLS before single-column FKs so foreign tenant ids fail
-- closed with 23514 without cross-tenant FK probes.
CREATE FUNCTION mention_renotify_request_guard_insert() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM message m
      JOIN channel c
        ON c.id = m.channel_id
       AND c.workspace_id = NEW.workspace_id
      JOIN member req
        ON req.id = NEW.requester_member_id
       AND req.workspace_id = NEW.workspace_id
      JOIN member tgt
        ON tgt.id = NEW.target_member_id
       AND tgt.workspace_id = NEW.workspace_id
       AND tgt.kind = 'human'::member_kind
     WHERE m.id = NEW.message_id
       AND m.workspace_id = NEW.workspace_id
       AND m.channel_id = NEW.channel_id
       AND m.author_member_id = NEW.requester_member_id
  ) THEN
    RAISE EXCEPTION 'mention_renotify_request references must belong to its workspace'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

-- Append-only guard (BEFORE UPDATE, SECURITY INVOKER): rows are immutable after
-- INSERT; only retention DELETE and parent ON DELETE CASCADE remove rows.
CREATE FUNCTION mention_renotify_request_guard_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'mention_renotify_request is append-only; updates are forbidden'
    USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION mention_renotify_request_guard_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION mention_renotify_request_guard_update() FROM PUBLIC;

CREATE TRIGGER mention_renotify_request_guard_insert_trg
  BEFORE INSERT ON mention_renotify_request
  FOR EACH ROW EXECUTE FUNCTION mention_renotify_request_guard_insert();

CREATE TRIGGER mention_renotify_request_guard_update_trg
  BEFORE UPDATE ON mention_renotify_request
  FOR EACH ROW EXECUTE FUNCTION mention_renotify_request_guard_update();

-- BEGIN mention-renotify-lockdown (#7508; ADR-0199 증보 3 R5).
-- Identical in the mention_renotify_request migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT, INSERT, DELETE on mention_renotify_request (no
-- UPDATE — append-only, expiry via DELETE). momo_notifier holds column-only SELECT
-- (workspace_id, retain_until) for the two-pool retention sweep (zero BYPASSRLS writes).
-- PUBLIC, every other runtime role, and every SET ROLE target hold zero privileges.
-- Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  c text;
  allowed text[];
  want boolean;
BEGIN
  IF to_regclass('public.mention_renotify_request') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'REVOKE ALL ON TABLE public.mention_renotify_request FROM PUBLIC';
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.mention_renotify_request FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.mention_renotify_request TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_notifier' THEN
      EXECUTE format('GRANT SELECT (workspace_id, retain_until) ON TABLE public.mention_renotify_request TO %I', r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.mention_renotify_request', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on mention_renotify_request',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    FOR c IN SELECT a.attname::text FROM pg_attribute a
              WHERE a.attrelid = 'public.mention_renotify_request'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
        want := p = ANY (allowed)
                OR (p = 'SELECT' AND r = 'momo_notifier' AND c IN ('workspace_id', 'retain_until'));
        IF has_column_privilege(r, 'public.mention_renotify_request', c, p) IS DISTINCT FROM want THEN
          RAISE EXCEPTION 'role % must % % on mention_renotify_request.%',
            r, CASE WHEN want THEN 'hold' ELSE 'not hold' END, p, c;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END mention-renotify-lockdown
