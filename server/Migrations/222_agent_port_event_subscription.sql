-- 에이전트 사건 구독: 연결마다 구독 · 처음 확인 · 시도 장부 · 공간 스위치의 네 테넌트 표, RLS FORCE · 역할 잠금 · 해제 트리거 (#6767, ADR-0162 증보 12)
-- =============================================================================
-- 222_agent_port_event_subscription.sql — ADR-0162 증보 12 · ADR-0171 #6744 증보 (#6767)
--
-- Agent Port event subscription: one subscription per active OAuth connection,
-- the attempt ledger for subscribe/verification caps (EV3), the pending first
-- verification the sender performs, and the workspace switch (EV8, off by
-- default). Secrets are AEAD-sealed (same framing as hosted_agent_doorbell);
-- the plaintext never enters a column.
--
-- No outbox producer: nothing here inserts into outbox or adds an enqueue_
-- helper (ADR-0171 D3). The triggers below only DELETE subscription rows when a
-- connection stops being eligible (EV6), in the transaction that made it so.
-- schema_v0.sql and existing migrations are untouched.
--
-- Role lock (agent-port-event-lockdown, the same text in both role bootstraps):
-- momo_app and momo_relay hold exactly the statements the code runs; every other
-- runtime role and PUBLIC hold nothing. The EV6 triggers are SECURITY INVOKER and
-- check the writer's privileges before they read or delete anything, so a role
-- that holds no privilege on these tables (worker, notifier, platform admin, the
-- migration owner under FORCE RLS without a tenant setting) is never broken by
-- them; the sender's send-time liveness join is the backstop for those writers.
-- =============================================================================

CREATE TABLE agent_port_event_switch (
  workspace_id  uuid PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  updated_by    uuid NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_port_event_switch_updated_by_fk
    FOREIGN KEY (workspace_id, updated_by) REFERENCES member(workspace_id, id)
);

CREATE TABLE agent_port_event_subscription (
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id         uuid NOT NULL,
  subscription_id       text NOT NULL,
  callback_url          text NOT NULL,
  callback_host         text NOT NULL,
  secret_sealed         bytea NOT NULL,
  expires_at            timestamptz NOT NULL,
  last_seen_inbox_seq   bigint NOT NULL DEFAULT 0 CHECK (last_seen_inbox_seq >= 0),
  pending_trailing      boolean NOT NULL DEFAULT false,
  window_started_at     timestamptz,
  recent_sent_at        timestamptz[] NOT NULL DEFAULT '{}',
  last_sent_at          timestamptz,
  last_result           text,
  consecutive_failures  integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  suspended_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id),
  CONSTRAINT agent_port_event_subscription_connection_fk
    FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_port_event_subscription_id_uniq UNIQUE (subscription_id),
  CONSTRAINT agent_port_event_subscription_id_ck CHECK (subscription_id ~ '^sub_[0-9a-f]{32}$'),
  CONSTRAINT agent_port_event_subscription_url_ck CHECK (
    length(callback_url) BETWEEN 1 AND 2048 AND callback_url LIKE 'https://%'),
  CONSTRAINT agent_port_event_subscription_host_ck CHECK (length(callback_host) BETWEEN 1 AND 253),
  CONSTRAINT agent_port_event_subscription_secret_ck CHECK (octet_length(secret_sealed) >= 29),
  CONSTRAINT agent_port_event_subscription_result_ck CHECK (
    last_result IS NULL OR last_result ~ '^[a-z0-9_]{1,32}$'),
  CONSTRAINT agent_port_event_subscription_sent_1d_ck CHECK (
    array_ndims(recent_sent_at) IS NULL OR array_ndims(recent_sent_at) = 1)
);

CREATE INDEX agent_port_event_subscription_workspace_idx
  ON agent_port_event_subscription (workspace_id, connection_id);

CREATE TABLE agent_port_event_verification (
  id               uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id    uuid NOT NULL,
  subscription_id  text NOT NULL CHECK (subscription_id ~ '^sub_[0-9a-f]{32}$'),
  callback_url     text NOT NULL CHECK (length(callback_url) BETWEEN 1 AND 2048 AND callback_url LIKE 'https://%'),
  secret_sealed    bytea NOT NULL CHECK (octet_length(secret_sealed) >= 29),
  challenge        text NOT NULL CHECK (challenge ~ '^chl_[0-9a-f]{32}$'),
  ttl_seconds      bigint NOT NULL CHECK (ttl_seconds BETWEEN 60 AND 86400),
  state            text NOT NULL CHECK (state IN ('pending','sending','verified','failed')),
  failure          text CHECK (failure IS NULL OR failure ~ '^[a-z_]{1,32}$'),
  deadline_at      timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_port_event_verification_connection_fk
    FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX agent_port_event_verification_pending_idx
  ON agent_port_event_verification (state, created_at);
CREATE INDEX agent_port_event_verification_connection_idx
  ON agent_port_event_verification (workspace_id, connection_id);

CREATE TABLE agent_port_event_attempt (
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('subscribe','verify')),
  ok             boolean,
  attempted_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_port_event_attempt_connection_fk
    FOREIGN KEY (workspace_id, connection_id)
    REFERENCES hosted_agent_connection(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX agent_port_event_attempt_window_idx
  ON agent_port_event_attempt (workspace_id, connection_id, kind, attempted_at DESC);

COMMENT ON TABLE agent_port_event_subscription IS
  'ADR-0162 증보 12 (#6767): one content-free event subscription per active OAuth connection. Secret AEAD-sealed; no outbox producer.';
COMMENT ON COLUMN agent_port_event_subscription.secret_sealed IS
  'AES-GCM sealed Standard Webhooks secret (whsec_). Plaintext never stored, never returned.';
COMMENT ON COLUMN agent_port_event_subscription.callback_host IS
  'Host name only, for status and audit. The path is never shown.';

-- RLS FORCE on every new tenant table.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_port_event_switch','agent_port_event_subscription',
                           'agent_port_event_verification','agent_port_event_attempt'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY ws_isolation ON %I '
      'USING (workspace_id = NULLIF(current_setting(''app.workspace_id'', true), '''')::uuid) '
      'WITH CHECK (workspace_id = NULLIF(current_setting(''app.workspace_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;


-- -----------------------------------------------------------------------------
-- EV6 — end the subscription in the transaction that makes the connection
-- ineligible. SECURITY INVOKER: every statement runs as the role that made the
-- change, under its own RLS. Each function first asks whether that role may
-- DELETE the two rows and read what it must read; a role that may not is skipped
-- (zero reads, zero deletes) instead of aborting the unrelated write. Writers
-- measured in code: momo_app (routes, hosted_disconnect, hosted_oauth,
-- subscription_transition — all RLS-bound tenant transactions), momo_relay
-- (BYPASSRLS, holds DELETE), and the migration owner (momo-migrate). For a skipped
-- writer the sender's send-time liveness join (LIVE_CONNECTION_SQL) re-reads
-- every condition before each request, so no signal leaves either way.
-- The helpers are inlined (no PERFORM of another function), so no EXECUTE
-- privilege of the writer is needed beyond the trigger itself.
-- -----------------------------------------------------------------------------

-- disconnect · cleanup_pending · expiry · suspension (status leaves active), a
-- channel approval taken back (approved_channel_ids or approved_dm_channel_ids
-- loses an element — hosted_dm.rs removes a 1:1 approval with array_remove),
-- and agent:inbox:read taken off the approval.
CREATE FUNCTION agent_port_event_connection_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (NEW.status IS DISTINCT FROM 'active'
          OR NOT (OLD.approved_channel_ids <@ NEW.approved_channel_ids)
          OR NOT (OLD.approved_dm_channel_ids <@ NEW.approved_dm_channel_ids)
          OR NOT ('agent:inbox:read' = ANY (NEW.approved_scopes))) THEN
    RETURN NULL;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_subscription', 'DELETE') THEN
    DELETE FROM public.agent_port_event_subscription
     WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.id;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_verification', 'DELETE') THEN
    DELETE FROM public.agent_port_event_verification
     WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER agent_port_event_connection_changed
  AFTER UPDATE OF status, approved_channel_ids, approved_dm_channel_ids, approved_scopes
  ON hosted_agent_connection
  FOR EACH ROW EXECUTE FUNCTION agent_port_event_connection_changed();

-- the dedicated agent paused.
CREATE FUNCTION agent_port_event_agent_paused() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (NEW.paused AND NOT OLD.paused) THEN
    RETURN NULL;
  END IF;
  IF NOT has_table_privilege(current_user, 'public.hosted_agent_connection', 'SELECT') THEN
    RETURN NULL;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_subscription', 'DELETE') THEN
    DELETE FROM public.agent_port_event_subscription s
     USING public.hosted_agent_connection hc
     WHERE s.workspace_id = NEW.workspace_id
       AND hc.workspace_id = s.workspace_id AND hc.id = s.connection_id
       AND hc.agent_member_id = NEW.agent_member_id;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_verification', 'DELETE') THEN
    DELETE FROM public.agent_port_event_verification v
     USING public.hosted_agent_connection hc
     WHERE v.workspace_id = NEW.workspace_id
       AND hc.workspace_id = v.workspace_id AND hc.id = v.connection_id
       AND hc.agent_member_id = NEW.agent_member_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER agent_port_event_agent_paused
  AFTER UPDATE OF paused ON agent_profile
  FOR EACH ROW EXECUTE FUNCTION agent_port_event_agent_paused();

-- the agent member suspended / removed.
CREATE FUNCTION agent_port_event_member_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (NEW.kind = 'agent'
          AND (NEW.status IS DISTINCT FROM 'active' OR NEW.deleted_at IS NOT NULL)) THEN
    RETURN NULL;
  END IF;
  IF NOT has_table_privilege(current_user, 'public.hosted_agent_connection', 'SELECT') THEN
    RETURN NULL;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_subscription', 'DELETE') THEN
    DELETE FROM public.agent_port_event_subscription s
     USING public.hosted_agent_connection hc
     WHERE s.workspace_id = NEW.workspace_id
       AND hc.workspace_id = s.workspace_id AND hc.id = s.connection_id
       AND hc.agent_member_id = NEW.id;
  END IF;
  IF has_table_privilege(current_user, 'public.agent_port_event_verification', 'DELETE') THEN
    DELETE FROM public.agent_port_event_verification v
     USING public.hosted_agent_connection hc
     WHERE v.workspace_id = NEW.workspace_id
       AND hc.workspace_id = v.workspace_id AND hc.id = v.connection_id
       AND hc.agent_member_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER agent_port_event_member_changed
  AFTER UPDATE OF status, deleted_at ON member
  FOR EACH ROW EXECUTE FUNCTION agent_port_event_member_changed();

-- OAuth grant revoked (incl. the bulk revoke). Deferred to commit: a refresh
-- rotation revokes the old refresh credential before it inserts the new one, so
-- only "no live refresh credential at commit" means the grant is gone.
CREATE FUNCTION agent_port_event_grant_revoked() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (NEW.credential_class = 'hosted_oauth_refresh' AND NEW.revoked_at IS NOT NULL
          AND NEW.hosted_connection_id IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  IF NOT has_table_privilege(current_user, 'public.agent_port_event_subscription', 'DELETE') THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.token t
              WHERE t.workspace_id = NEW.workspace_id
                AND t.hosted_connection_id = NEW.hosted_connection_id
                AND t.credential_class = 'hosted_oauth_refresh' AND t.revoked_at IS NULL) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.agent_port_event_subscription
   WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.hosted_connection_id;
  IF has_table_privilege(current_user, 'public.agent_port_event_verification', 'DELETE') THEN
    DELETE FROM public.agent_port_event_verification
     WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.hosted_connection_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER agent_port_event_grant_revoked
  AFTER UPDATE OF revoked_at ON token
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION agent_port_event_grant_revoked();

-- Self-check (same as 080): RLS FORCE + ws_isolation on all four.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_port_event_switch','agent_port_event_subscription',
                           'agent_port_event_verification','agent_port_event_attempt'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                    WHERE schemaname = current_schema() AND tablename = t AND policyname = 'ws_isolation') THEN
      RAISE EXCEPTION 'missing ws_isolation policy on %', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = current_schema() AND c.relname = t
                      AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'RLS FORCE missing on %', t;
    END IF;
  END LOOP;
END $$;

-- BEGIN agent-port-event-lockdown (#6767; ADR-0162 증보 12 EV2 · EV3 · EV6 · EV8, ADR-0171 #6744 증보).
-- Identical in the agent_port_event_subscription migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. The rows hold a
-- sealed signing secret and a callback address, and the BYPASSRLS roles skip RLS, so table privileges are
-- what keeps them away from every role that does not use them. Only two roles hold anything:
--   momo_app (the api, RLS-bound) —
--     agent_port_event_switch        SELECT, INSERT, UPDATE  (workspace_switch_in_tx · set_workspace_switch_in_tx
--                                                             upsert; door_open_in_tx join)
--     agent_port_event_subscription  SELECT, INSERT, UPDATE, DELETE  (finish_subscribe_in_tx upsert ·
--                                                             begin_subscribe_in_tx FOR UPDATE + refresh ·
--                                                             unsubscribe_in_tx · switch off · the EV6 triggers)
--     agent_port_event_verification  SELECT, INSERT, DELETE  (begin_subscribe_in_tx · verification_state_in_tx ·
--                                                             finish_subscribe_in_tx DELETE … RETURNING ·
--                                                             switch off · the EV6 triggers; no UPDATE)
--     agent_port_event_attempt       SELECT, INSERT, UPDATE, DELETE  (count_subscribe_attempt_in_tx ·
--                                                             record_attempt prune · finish_subscribe_in_tx ok)
--   momo_relay (momo-webhook-sender's DSN falls back to the relay credential) —
--     agent_port_event_switch        SELECT  (the liveness join of claim_event_batch / subscription_still_live)
--     agent_port_event_subscription  SELECT, UPDATE, DELETE  (claim FOR UPDATE · settle · consume ·
--                                                             record_event_delivery incl. 410 delete ·
--                                                             delete_expired_subscriptions)
--     agent_port_event_verification  SELECT, UPDATE, DELETE  (claim_verifications · record_verification_result ·
--                                                             delete_expired_subscriptions)
-- PUBLIC, momo_worker, momo_notifier, momo_platform_admin and the SET ROLE targets hold zero privileges.
-- Zero new BYPASSRLS roles are created.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_port_event_switch', 'agent_port_event_subscription',
                           'agent_port_event_verification', 'agent_port_event_attempt'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'agent_port_event_switch' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_app' AND t = 'agent_port_event_subscription' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_app' AND t = 'agent_port_event_verification' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN r = 'momo_app' AND t = 'agent_port_event_attempt' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_relay' AND t = 'agent_port_event_switch' THEN ARRAY['SELECT']
        WHEN r = 'momo_relay' AND t = 'agent_port_event_subscription' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_relay' AND t = 'agent_port_event_verification' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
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
-- END agent-port-event-lockdown
