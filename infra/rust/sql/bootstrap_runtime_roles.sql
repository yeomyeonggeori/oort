-- MOMO-554 production runtime role provisioning.
--
-- Run as the database owner before migrations on every install/upgrade. Secrets
-- arrive only through process environment and psql \getenv; the role passwords
-- never appear in argv, stdout, or this file. Re-running rotates them and
-- restores the least-privilege posture.
--
-- momo-migrate applies this file twice on the self-host path: once before
-- migrations (CREATE ROLE + DEFAULT PRIVILEGES for app/relay/worker) and once
-- after (table-scoped GRANTs for momo_notifier, which need relations).

\getenv app_password MOMO_APP_POSTGRES_PASSWORD
\getenv relay_password RELAY_POSTGRES_PASSWORD
\getenv worker_password WORKER_POSTGRES_PASSWORD
\getenv notifier_password NOTIFIER_POSTGRES_PASSWORD

-- One transaction (#6184 code review High 1): the ALL TABLES grants below and the lockdown blocks
-- after them become visible together, and a failure anywhere leaves every earlier ACL as it was.
-- Without it each statement commits on its own, so a reader on another connection saw the broad grant
-- before the lockdown revoked it, and a stop in between left it standing.
BEGIN;

-- One role file at a time per cluster (#7331). Roles (pg_authid) are cluster-wide, so two
-- applications of a role file against different databases of one cluster collide on the same role
-- rows ("tuple concurrently updated"). An advisory lock cannot serialize that (its key space is per
-- database), so the lock is taken on the shared catalog itself: SHARE ROW EXCLUSIVE on pg_authid
-- conflicts with the ROW EXCLUSIVE that every CREATE/ALTER ROLE takes and with itself, in every
-- database of the cluster. It is the first statement after BEGIN, so it covers every role / ACL
-- change up to COMMIT (this file is one transaction) and releases itself on COMMIT or ROLLBACK.
-- Both role files do exactly this. Readers (logins, ACL checks) are not blocked. A session without
-- UPDATE on pg_authid (not a superuser) cannot take it; such a session cannot set BYPASSRLS below
-- either, so the lock is skipped there rather than failing earlier.
DO $lock$
BEGIN
  IF has_table_privilege('pg_catalog.pg_authid', 'UPDATE') THEN
    LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE;
  END IF;
END
$lock$;

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'momo_app', :'app_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
\gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'momo_relay', :'relay_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_relay')
\gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'momo_worker', :'worker_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker')
\gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'momo_notifier', :'notifier_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier')
\gexec

ALTER ROLE momo_app
  WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_password';
ALTER ROLE momo_relay
  WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS
  PASSWORD :'relay_password';
ALTER ROLE momo_worker
  WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS
  PASSWORD :'worker_password';
-- Cross-tenant push drain (claim has no workspace predicate). BYPASSRLS is
-- the documented exception for background consumers; tables stay FORCE RLS.
-- Table grants below are SELECT/INSERT/UPDATE only — no DELETE, no owner.
ALTER ROLE momo_notifier
  WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS
  PASSWORD :'notifier_password';

SELECT format(
  'GRANT CONNECT ON DATABASE %I TO momo_app, momo_relay, momo_worker, momo_notifier',
  current_database()
) \gexec

GRANT USAGE ON SCHEMA public TO momo_app, momo_relay, momo_worker, momo_notifier;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
  TO momo_app, momo_relay, momo_worker;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public
  TO momo_app, momo_relay, momo_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO momo_app, momo_relay, momo_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO momo_app, momo_relay, momo_worker;

-- BEGIN mem-lockdown (#3161 / #3186; ADR-0196 D6-6). Identical in 101_mem_lockdown_hardening.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Runs after the runtime roles exist and after any ALL TABLES grant. Worker-only functions:
-- EXECUTE for momo_memory only; the BYPASSRLS roles never touch mem_* rows; momo_app reads (RLS)
-- and edits only its settings (no TRUNCATE / REFERENCES / TRIGGER even there). Tables, views and
-- materialized views named mem_* are all walked, so a later one is locked by default.
DO $$
DECLARE
  r text;
  t text;
  f text;
  runtime_roles text[] := ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
  worker_only text[] := ARRAY[
    'mem_add_item(uuid, text, text, text, uuid[], real, boolean, text, text)',
    'mem_adjust_tokens(bigint)',
    'mem_advance_cursor(uuid, bigint, uuid, timestamptz)',
    'mem_apply_digest(uuid, uuid, text, bigint, bigint, text, uuid[], text, text, text, uuid[], timestamptz[], timestamptz)',
    'mem_channel_eligible(uuid)',
    'mem_channel_switch(uuid)',
    'mem_cons_apply(uuid, uuid, text)',
    'mem_cons_begin(uuid, uuid, double precision, timestamptz)',
    'mem_cons_decay(uuid, integer)',
    'mem_cons_defer_pair(uuid, uuid)',
    'mem_cons_finish(uuid, uuid, boolean, integer)',
    'mem_cons_pairs(uuid, real, real, integer)',
    'mem_cons_purge_proposals(uuid)',
    'mem_cons_reconcile(uuid)',
    'mem_cons_renew(uuid, uuid, double precision)',
    'mem_cons_retention(uuid, integer, integer, integer)',
    'mem_cons_retire_dead(uuid, integer)',
    'mem_cons_revert(uuid)',
    'mem_cursor_state(uuid)',
    'mem_digest_audience_ok(uuid, uuid, uuid)',
    'mem_digest_index(uuid, text, bigint)',
    'mem_digest_live(uuid)',
    'mem_digest_rollup_inputs(uuid, uuid, text, bigint, bigint)',
    'mem_drop_digest(uuid)',
    'mem_embedding_stats(text)',
    'mem_item_audience_ok(uuid, uuid, uuid)',
    'mem_item_live(uuid)',
    'mem_item_readable_by(uuid, uuid)',
    'mem_items_to_embed(text, integer)',
    'mem_log_tool_call(uuid, text, text, integer, integer)',
    'mem_propose_item(uuid, text, text, text, uuid[])',
    'mem_purge_expired_run_read_scope(integer, integer)',
    'mem_purge_expired_run_stats(integer, integer)',
    'mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer)',
    'mem_record_run_tool_reads(uuid, text, uuid[])',
    'mem_record_run_window_reads(uuid, uuid[])',
    'mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer)',
    'mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer, boolean)',
    'mem_reserve_tokens(bigint, bigint)',
    'mem_run_read_outside_answer(uuid)',
    'mem_run_read_scope_valid(uuid, uuid)',
    'mem_run_read_scope_valid(uuid, uuid, boolean)',
    'mem_run_read_tools_gate(uuid, boolean, boolean, uuid)',
    'mem_run_read_tools_gate(uuid, boolean, boolean, uuid, boolean)',
    'mem_search_items_for(uuid, text, integer, uuid)',
    'mem_serve_candidates(uuid, bigint, integer, integer)',
    'mem_serve_candidates(uuid, bigint, integer, integer, boolean)',
    'mem_serve_items_fused(uuid, integer, integer, text, text, real, real)',
    'mem_serve_items_fused(uuid, integer, integer, text, text, real, real, boolean)',
    'mem_serve_items(uuid, integer, integer)',
    'mem_serve_items(uuid, integer, integer, boolean)',
    'mem_serve_query(uuid)',
    'mem_serve_query(uuid, boolean)',
    'mem_serve_requester(uuid)',
    'mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)',
    'mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean, boolean)',
    'mem_serve_topics(uuid, integer, boolean)',
    'mem_serve_topics(uuid, integer, boolean, boolean)',
    'mem_serving_of(uuid)',
    'mem_serving_record_of(uuid)',
    'mem_set_item_embedding(uuid, text, text)',
    'mem_stale_digests(integer, integer)',
    'mem_suppressed_messages(uuid, uuid[])',
    'mem_token_budget(bigint)',
    'mem_tool_candidates(uuid, uuid, uuid, boolean, text, text, uuid, uuid, integer)',
    'mem_tool_candidates(uuid, uuid, uuid, boolean, text, text, uuid, uuid, integer, boolean)',
    'mem_topic_assign(uuid, uuid, text, integer)',
    'mem_topic_gc(uuid)',
    'mem_topic_leaves(uuid)',
    'mem_topic_revert(uuid)',
    'mem_topic_set_summary(uuid, text, uuid[], text, text)',
    'mem_topic_split_apply(uuid, text[], uuid[], integer[], integer)',
    'mem_topic_split_candidates(uuid, integer, integer)',
    'mem_topic_summary_work(uuid, integer, integer, integer)',
    'mem_topic_unassigned(uuid, integer)'
  ];
BEGIN
  IF to_regclass('public.mem_digest') IS NULL THEN
    RETURN;
  END IF;
  FOR t IN SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname LIKE 'mem\_%' LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF r = 'momo_app' AND t = 'mem_settings' THEN
        EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I', t, r);
      ELSIF r = 'momo_app' AND t IN ('mem_topic', 'mem_topic_summary', 'mem_run_read_scope', 'mem_run_stats', 'mem_tool_call') THEN
        -- #3172 B-4 / #7380 / #7415 / #7395: no API read route exists, so the API role has no SELECT on these tables either.
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      ELSIF r = 'momo_app' THEN
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I', t, r);
      ELSE
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      END IF;
    END LOOP;
  END LOOP;
  FOREACH f IN ARRAY worker_only LOOP
    -- L-9 (#3200): the list names every worker-only function of every migration; an older database that
    -- has not run a later migration yet simply does not have some of them.
    CONTINUE WHEN to_regprocedure(format('public.%s', f)) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mem_definer') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
         AND pg_has_role(r, 'mem_definer', 'MEMBER') THEN
        EXECUTE format('REVOKE mem_definer FROM %I', r);
      END IF;
    END LOOP;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      IF r <> 'momo_worker' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
         AND pg_has_role(r, 'momo_memory', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_memory FROM %I', r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
      GRANT momo_memory TO momo_worker WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END
$$;

-- Membership self-check (fails loudly): no runtime role may be a member of mem_definer, and
-- momo_worker is the only one that may reach momo_memory (SET only, no inheritance). PUBLIC
-- cannot be a role member, so it is covered by the privilege matrix instead.
DO $$
DECLARE
  r text;
  runtime_roles text[] := ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
BEGIN
  IF to_regclass('public.mem_digest') IS NULL THEN
    RETURN;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mem_definer')
       AND pg_has_role(r, 'mem_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of mem_definer', r;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      IF r <> 'momo_worker' AND pg_has_role(r, 'momo_memory', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_memory', r;
      END IF;
      IF r = 'momo_worker' AND pg_has_role(r, 'momo_memory', 'USAGE') THEN
        RAISE EXCEPTION 'momo_worker must hold momo_memory with INHERIT FALSE (SET only)';
      END IF;
    END IF;
  END LOOP;
END
$$;
-- END mem-lockdown

-- BEGIN cloud-box-lockdown (#3500 security review M1; ADR-0197 D10). Identical in bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; idempotent (re-applied on every pre-deploy, and a no-op before migration 118).
-- The BYPASSRLS roles (relay/worker/notifier) never touch box rows: a runner polls inside a tenant tx as momo_app.
-- momo_app may SELECT/INSERT/UPDATE only; rows are never deleted by the API role (a box row is a tombstone
-- until `deleted`, and `deleted` rows are kept).
DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cloud_box', 'cloud_box_control', 'cloud_box_runner'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM momo_app', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO momo_app', t);
    END IF;
  END LOOP;
  IF to_regclass('public.cloud_box_control_seq_seq') IS NOT NULL THEN
    FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SEQUENCE public.cloud_box_control_seq_seq FROM %I', r);
    END LOOP;
  END IF;
END
$$;
-- END cloud-box-lockdown

-- BEGIN scheduled-message-lockdown (#4214; ADR-0208 D3·D6). Identical in 145_scheduled_message.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Idempotent and order-proof: a pass before the migration (no tables, no functions) or before the runtime
-- roles exist finishes what it can; the pass after lands the rest. The BYPASSRLS roles skip RLS, so their
-- table privileges are what keeps a pending body away from them. momo_app keeps all four (the tick and the
-- retention sweep DELETE as momo_app). Then the self-check fails loudly: without it the tick would read
-- nothing and report nothing.
DO $$
DECLARE
  t text;
  r text;
  f text;
  sealed text[] := ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
BEGIN
  FOREACH t IN ARRAY ARRAY['scheduled_message', 'scheduled_message_attachment'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM momo_app', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO momo_app', t);
    END IF;
  END LOOP;
  IF to_regnamespace('momo_schedule_private') IS NOT NULL THEN
    REVOKE ALL ON SCHEMA momo_schedule_private FROM PUBLIC;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SCHEMA momo_schedule_private FROM %I', r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      GRANT USAGE ON SCHEMA momo_schedule_private TO momo_app;
    END IF;
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'momo_schedule_private.due_scheduled_messages(integer)',
    'momo_schedule_private.expired_scheduled_messages(integer)'
  ] LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
  END LOOP;
END
$$;

DO $$
DECLARE
  t text;
  r text;
  f text;
  p text;
  sealed text[] := ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
BEGIN
  FOREACH t IN ARRAY ARRAY['scheduled_message', 'scheduled_message_attachment'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, format('public.%I', t), p) THEN
          RAISE EXCEPTION 'role % must hold no % on %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
        IF NOT has_table_privilege('momo_app', format('public.%I', t), p) THEN
          RAISE EXCEPTION 'momo_app must hold % on %', p, t;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF to_regnamespace('momo_schedule_private') IS NOT NULL THEN
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_schema_privilege(r, 'momo_schedule_private', 'USAGE') THEN
        RAISE EXCEPTION 'role % must not use schema momo_schedule_private', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_schema_privilege('momo_app', 'momo_schedule_private', 'USAGE') THEN
      RAISE EXCEPTION 'momo_app must use schema momo_schedule_private';
    END IF;
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'momo_schedule_private.due_scheduled_messages(integer)',
    'momo_schedule_private.expired_scheduled_messages(integer)'
  ] LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'role % must not execute %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_function_privilege('momo_app', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_app must execute %', f;
    END IF;
    -- 소유자 posture: 최소 권한 정의자 역할, 본문 열 권한 없음, 어느 런타임 역할의 멤버도 아님.
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid = to_regprocedure(f)
            AND o.rolname = 'momo_sched_definer'
            AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
       ) THEN
      RAISE EXCEPTION '% must be owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_sched_definer', f;
    END IF;
    IF has_column_privilege('momo_sched_definer', 'public.scheduled_message', 'body', 'SELECT') THEN
      RAISE EXCEPTION 'momo_sched_definer must not read scheduled_message.body';
    END IF;
    FOREACH r IN ARRAY (sealed || ARRAY['momo_app']) LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_sched_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_sched_definer', r;
      END IF;
    END LOOP;
  END LOOP;
END
$$;
-- END scheduled-message-lockdown

-- BEGIN vault-workspace-server-keys-lockdown (#6517; ADR-0228 D5). Identical in the migration,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Idempotent and order-proof: a pass before the migration (no schema, no function) or before the
-- runtime roles exist finishes what it can; the pass after lands the rest. Only momo_app may call
-- the function; PUBLIC and every BYPASSRLS role hold zero privileges on the schema or function.
DO $$
DECLARE
  r text;
  f text := 'momo_vault_private.workspace_visible_server_team_keys()';
  sealed text[] := ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
  forbidden_col text;
BEGIN
  IF to_regnamespace('momo_vault_private') IS NOT NULL THEN
    REVOKE ALL ON SCHEMA momo_vault_private FROM PUBLIC;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SCHEMA momo_vault_private FROM %I', r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      GRANT USAGE ON SCHEMA momo_vault_private TO momo_app;
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
  END IF;

  -- Self-checks (fail closed).
  IF to_regnamespace('momo_vault_private') IS NOT NULL THEN
    IF has_schema_privilege('public', 'momo_vault_private', 'USAGE') THEN
      RAISE EXCEPTION 'PUBLIC must not use schema momo_vault_private';
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_schema_privilege(r, 'momo_vault_private', 'USAGE') THEN
        RAISE EXCEPTION 'role % must not use schema momo_vault_private', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_schema_privilege('momo_app', 'momo_vault_private', 'USAGE') THEN
      RAISE EXCEPTION 'momo_app must use schema momo_vault_private';
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'role % must not execute %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_function_privilege('momo_app', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_app must execute %', f;
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid = to_regprocedure(f)
            AND p.prosecdef
            AND o.rolname = 'momo_vault_ref_definer'
            AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
       ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_vault_ref_definer', f;
    END IF;
    FOREACH forbidden_col IN ARRAY ARRAY[
      'bearer_ciphertext', 'sealed_envelope', 'mode', 'updated_by',
      'credential_id', 'provider_format', 'envelope_format',
      'envelope_body_generation', 'envelope_wrap_generation', 'envelope_master_key_ref'
    ] LOOP
      IF EXISTS (
           SELECT 1 FROM pg_attribute
            WHERE attrelid = 'public.provider_link'::regclass
              AND attname = forbidden_col
              AND NOT attisdropped
         )
         AND has_column_privilege('momo_vault_ref_definer', 'public.provider_link', forbidden_col, 'SELECT') THEN
        RAISE EXCEPTION 'momo_vault_ref_definer must not read provider_link.%', forbidden_col;
      END IF;
      IF EXISTS (
           SELECT 1 FROM pg_attribute
            WHERE attrelid = 'public.provider_link_chain'::regclass
              AND attname = forbidden_col
              AND NOT attisdropped
         )
         AND has_column_privilege('momo_vault_ref_definer', 'public.provider_link_chain', forbidden_col, 'SELECT') THEN
        RAISE EXCEPTION 'momo_vault_ref_definer must not read provider_link_chain.%', forbidden_col;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY (sealed || ARRAY['momo_app']) LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_vault_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_vault_ref_definer', r;
      END IF;
    END LOOP;
  END IF;
END
$$;
-- END vault-workspace-server-keys-lockdown

-- #3212 (migration 110): the memory reset and the team-notice read are API entry points reserved for momo_app
-- (not PUBLIC). Migration 110 can run before the runtime roles exist, so reassert the grant here.
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['mem_reset_workspace(bigint)', 'mem_summary_provider()'] LOOP
    IF to_regprocedure('public.' || f) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
    END IF;
  END LOOP;
END $$;

-- #4381 (migration 147): the ten API-side mem_* definer functions (six API entry points and the four RLS
-- policy helpers) are executable by momo_app only, not PUBLIC. Migration 147 can run before the runtime roles exist,
-- so reassert the grant here.
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_accept_proposal(uuid)', 'mem_digest_evidence_ok(uuid)', 'mem_edit_item(uuid,text,text)',
    'mem_forget_item(uuid)', 'mem_item_evidence_ok(uuid)', 'mem_proposal_evidence_ok(uuid)',
    'mem_reject_proposal(uuid)', 'mem_revert_consolidation(uuid)',
    'mem_search_items(text,integer,uuid,text)', 'mem_topic_summary_ok(uuid)'
  ] LOOP
    IF to_regprocedure('public.' || f) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
    END IF;
  END LOOP;
END $$;

-- #6504 (기1): the topic-read API entry points are executable by momo_app only, not PUBLIC.
-- The migration can run before the runtime roles exist, so reassert the grant here.
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_read_topics(uuid,uuid,timestamptz,uuid,integer)',
    'mem_read_topic_evidence(uuid,uuid,uuid)'
  ] LOOP
    IF to_regprocedure('public.' || f) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
    END IF;
  END LOOP;
END $$;

-- #7382 (바깥 연결 기억 진입 함수 ①): API-only entry gate executable by momo_app only, not PUBLIC or any
-- other runtime/memory role. The migration can run before the runtime roles exist, so reassert here.
DO $$
DECLARE
  r text;
  f text := 'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)';
BEGIN
  IF to_regprocedure('public.' || f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_memory'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
    END IF;
  END IF;
END $$;

-- #4494 (migration 172): the work-hours time-zone helper (ADR-0206 D13) is executable by momo_app only, not
-- PUBLIC. It reads no table. Migration 172 can run before the runtime roles exist, so reassert the grant here.
-- momo_notifier gets its own EXECUTE from the slice whose judgment tail calls it (N7), not before.
DO $$
BEGIN
  IF to_regprocedure('public.notification_local_time(text,timestamptz)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.notification_local_time(text, timestamptz) FROM PUBLIC';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.notification_local_time(text, timestamptz) TO momo_app';
  END IF;
END $$;

-- BEGIN catalog-readonly-lockdown (#4372; SEC-04 follow-up). Identical in bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- plugin_registry (013), schema_migrations (momo_db::migrate / migrate.sh) and work_cloud_host_transition
-- (053/057) carry no tenant rows and no RLS, and only migrations (the schema owner) ever write them: the
-- routes read plugin_registry, the T3 trigger only SELECTs the transition table. The ALL TABLES grant above
-- (and DEFAULT PRIVILEGES for tables a migration creates later) hands every runtime role DML on them, so a
-- compromised API session could add a plugin, rewrite the migration ledger or open an illegal host
-- transition. Revoke every write-class verb; SELECT stays. Reasserted on both passes of momo-migrate.
DO $$
DECLARE
  r text;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['plugin_registry', 'schema_migrations', 'work_cloud_host_transition'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I', t, r);
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END catalog-readonly-lockdown

-- BEGIN self-media-token-lockdown (#4820 C2a security review L6; ADR-0218 G4). Identical in
-- 160_self_media_token.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. A row of this table opens one requester's attachment to whoever presents the
-- token, and the BYPASSRLS roles skip RLS, so their table privileges are what keeps a forged row (any
-- run, requester and attachment) away from a role with no business writing one. Each runtime role gets
-- exactly what the flow uses: momo_worker mints (INSERT) and sweeps day-old rows (DELETE) and reads what
-- it writes (SELECT); momo_app spends a token (UPDATE ... RETURNING, so SELECT too) and never creates or
-- deletes one; relay, notifier and platform_admin do not touch it at all. A foreign-key cascade (attachment,
-- run, workspace) runs as the table's owner, so deleting a parent still clears its rows. Idempotent and
-- order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands the
-- rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.self_media_token') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.self_media_token FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'UPDATE']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.self_media_token FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.self_media_token TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.self_media_token', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on self_media_token',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END self-media-token-lockdown

-- BEGIN team-ai-task-lockdown (#4967 security review r1 M1; ADR-0201 증보 v3 B13-I7; v2 = #5370, ADR-0201
-- 증보 v4 P4·I6). Identical in 177_team_ai_task_delegation.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. A row's note is model-written
-- text that may carry what the helper read for one requester, and a delegating row's request sentence is
-- the one sentence the helper hands to Hermes; the BYPASSRLS roles skip RLS, so their table privileges are
-- what keeps every tenant's notes away from a role with no business reading them. Each runtime role gets
-- exactly what the code does: momo_worker runs the task (INSERT starts one, UPDATE claims, commits, ends
-- and sweeps, SELECT reads it, the request sentence included — it is the only role that sends it);
-- momo_app counts the concurrency slot and reads the marker (SELECT of every column but the request
-- sentence: delegation_request is NOT in its column list) and ends the task a cancel stops (UPDATE, which
-- clears the sentence); nobody deletes a row (an ended row is kept, its note and its sentence gone — a
-- foreign-key cascade from the run or the workspace runs as the table's owner, so deleting a parent still
-- clears its rows); relay, notifier and platform_admin do not touch it at all. Idempotent and order-proof
-- (a pass before the table or the roles exist finishes what it can; a pass before the delegation columns
-- exist — a deploy runs the roles file BEFORE the migrations, so on schema 176 — still locks what is there
-- the same way: momo_app's column grant is the list below INTERSECTED with the columns the table has, so
-- no table-level SELECT or DELETE survives the ALL TABLES grant before it; the pass after the migration
-- lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  c text;
  allowed text[];
  app_columns text[] := ARRAY[
    'workspace_id', 'run_id', 'agent_member_id', 'state', 'end_reason', 'steps_done', 'model_calls',
    'tool_calls', 'web_searches', 'plan', 'note', 'claim_token', 'claim_until', 'started_at',
    'updated_at', 'ended_at', 'delegation_kind', 'delegation_state', 'delegation_called_at',
    'delegation_target'];
BEGIN
  IF to_regclass('public.team_ai_task') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.team_ai_task FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['UPDATE']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.team_ai_task FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.team_ai_task TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_app' THEN
      EXECUTE format(
        'GRANT SELECT (%s) ON TABLE public.team_ai_task TO %I',
        (SELECT string_agg(quote_ident(x), ', ') FROM unnest(app_columns) AS x
          WHERE EXISTS (SELECT 1 FROM pg_attribute
                         WHERE attrelid = to_regclass('public.team_ai_task')
                           AND attname = x AND NOT attisdropped)), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.team_ai_task', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on team_ai_task',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    FOR c IN SELECT attname::text FROM pg_attribute
              WHERE attrelid = 'public.team_ai_task'::regclass AND attnum > 0 AND NOT attisdropped LOOP
      IF has_column_privilege(r, 'public.team_ai_task', c, 'SELECT')
         IS DISTINCT FROM (r = 'momo_worker' OR (r = 'momo_app' AND c = ANY (app_columns))) THEN
        RAISE EXCEPTION 'role % must % SELECT on team_ai_task.%',
          r,
          CASE WHEN r = 'momo_worker' OR (r = 'momo_app' AND c = ANY (app_columns)) THEN 'hold' ELSE 'not hold' END,
          c;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END team-ai-task-lockdown

-- BEGIN attachment-media-lockdown (#4673 C5; ADR-0151 증보 5 D5). Identical in
-- 173_attachment_media.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. The poster is one frame of a member's video and the BYPASSRLS roles skip RLS, so their
-- table privileges are what keeps every tenant's frames away from a role with no business reading them. Each
-- runtime role gets exactly what the code uses: momo_app writes the row (INSERT, and UPDATE for the idempotent
-- replace) and reads it (SELECT: the poster route and the projection's LEFT JOIN); momo_helper_read, the
-- role the team AI's read tools run as, reads every column but the poster bytes (the page statements it
-- runs join this table for the media summary and never select the bytes); nobody deletes a row (a foreign-key
-- cascade from the attachment, channel or workspace runs as the table's owner, so deleting a parent still
-- clears its rows); relay, worker, notifier and platform_admin do not touch it at all. Idempotent and
-- order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands the
-- rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  c text;
  allowed text[];
BEGIN
  IF to_regclass('public.attachment_media') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.attachment_media FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.attachment_media FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.attachment_media TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_helper_read' THEN
      EXECUTE format(
        'GRANT SELECT (workspace_id, attachment_id, duration_ms, width, height, poster_mime, poster_width, poster_height, created_at) ON TABLE public.attachment_media TO %I',
        r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.attachment_media', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on attachment_media',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    FOREACH c IN ARRAY ARRAY['workspace_id', 'attachment_id', 'duration_ms', 'width', 'height', 'poster_mime', 'poster_width', 'poster_height', 'poster_bytes', 'created_at'] LOOP
      IF has_column_privilege(r, 'public.attachment_media', c, 'SELECT')
         IS DISTINCT FROM (r = 'momo_app' OR (r = 'momo_helper_read' AND c <> 'poster_bytes')) THEN
        RAISE EXCEPTION 'role % must % SELECT on attachment_media.%',
          r, CASE WHEN r = 'momo_app' OR (r = 'momo_helper_read' AND c <> 'poster_bytes') THEN 'hold' ELSE 'not hold' END, c;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END attachment-media-lockdown

-- BEGIN attachment-write-token-lockdown (#5371; ADR-0151 증보 8 W1, security review M2; re-issued by #5530,
-- ADR-0151 증보 8 보충). Identical in 179_agent_picture_mark.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. 175 carries the first copy (an
-- applied file is not edited) and this one, applied after it, wins. A row of this table lets whoever presents
-- the token write one re-encoded picture into an in-flight run's conversation as that run's agent, and the
-- BYPASSRLS roles skip RLS, so their table privileges are what keeps a forged row away from a role with no
-- business writing one. Each runtime role gets exactly what the flow uses: momo_worker mints (INSERT) and
-- reads what it writes and the attachment ids a run recorded (SELECT) and no longer deletes (it could free
-- its own spent slot that way; the day-old sweep moved to the api); momo_app spends a token and records the
-- attachment it made (UPDATE ... RETURNING, so SELECT too) and sweeps the rows a day past their expiry
-- (DELETE, in the spend's own transaction) and never creates one; relay, notifier and platform_admin do not
-- touch it at all. A foreign-key cascade (run, channel, workspace) runs as the table's owner, so deleting a
-- parent still clears its rows: this table is therefore not where the daily ceiling is counted
-- (agent_picture_mark is). Idempotent and order-proof (a pass before the table or the roles exist finishes
-- what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.attachment_write_token') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.attachment_write_token FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.attachment_write_token FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.attachment_write_token TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.attachment_write_token', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on attachment_write_token',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END attachment-write-token-lockdown

-- BEGIN expression-set-lockdown (#5459 S1a; ADR-0218 증보 6 §12 L10.1, threat T20). Identical in
-- 176_expression_set.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. The set tables hold what the team AI planned and made before any person approved
-- it (a prompt, scene text, up to 24 MiB of pictures per set), the writer is the BYPASSRLS momo_worker, and
-- every BYPASSRLS role skips RLS, so their table privileges are what keeps a forged or foreign row away
-- from a role with no business writing one. Each runtime role gets exactly what the code does:
-- momo_worker stages (INSERT), closes slots and heads (UPDATE) and takes pixels back (DELETE on the images);
-- momo_app decides and reclaims (moves the head, deletes the pixels, and blanks the scene text through a
-- column grant, UPDATE (scene), on the slot: it can never close or re-plan a slot) and records
-- the first notice a member saw; momo_notifier only discovers which tenants hold an expired staging set,
-- through three columns and never the prompt; nobody deletes a head, a slot or a notice (a foreign-key
-- cascade from the workspace runs as the table's owner, so deleting a parent still clears its rows) and
-- nobody changes a pixel or a notice. relay, platform_admin and the helper's read role do not touch the
-- tables at all. Idempotent and order-proof (a pass before the tables or the roles exist finishes what it
-- can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  c text;
  allowed text[];
  want boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['expression_set', 'expression_set_slot', 'expression_set_image', 'expression_set_notice'] LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE t || '/' || r
        WHEN 'expression_set/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN 'expression_set/momo_app' THEN ARRAY['SELECT', 'UPDATE']
        WHEN 'expression_set_slot/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN 'expression_set_slot/momo_app' THEN ARRAY['SELECT']
        WHEN 'expression_set_image/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN 'expression_set_image/momo_app' THEN ARRAY['SELECT', 'DELETE']
        WHEN 'expression_set_notice/momo_worker' THEN ARRAY['SELECT']
        WHEN 'expression_set_notice/momo_app' THEN ARRAY['SELECT', 'INSERT']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
    END LOOP;
  END LOOP;
  -- the one cross-tenant read: the TTL sweep finds the tenants whose staging set is due (workspace ids only)
  IF to_regclass('public.expression_set') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier') THEN
    GRANT SELECT (workspace_id, state, expires_at) ON expression_set TO momo_notifier;
  END IF;
  -- the one slot write the decision side makes: blank the scene text of an ended set (column-level, so
  -- a slot's state, code and plan stay out of this role's reach)
  IF to_regclass('public.expression_set_slot') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    GRANT UPDATE (scene) ON expression_set_slot TO momo_app;
  END IF;
  FOREACH t IN ARRAY ARRAY['expression_set', 'expression_set_slot', 'expression_set_image', 'expression_set_notice'] LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE t || '/' || r
        WHEN 'expression_set/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN 'expression_set/momo_app' THEN ARRAY['SELECT', 'UPDATE']
        WHEN 'expression_set_slot/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN 'expression_set_slot/momo_app' THEN ARRAY['SELECT']
        WHEN 'expression_set_image/momo_worker' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN 'expression_set_image/momo_app' THEN ARRAY['SELECT', 'DELETE']
        WHEN 'expression_set_notice/momo_worker' THEN ARRAY['SELECT']
        WHEN 'expression_set_notice/momo_app' THEN ARRAY['SELECT', 'INSERT']
        ELSE ARRAY[]::text[]
      END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, format('public.%I', t), p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
      FOR c IN SELECT a.attname::text FROM pg_attribute a
                WHERE a.attrelid = format('public.%I', t)::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
        FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          want := p = ANY (allowed)
                  OR (p = 'SELECT' AND t = 'expression_set' AND r = 'momo_notifier'
                      AND c IN ('workspace_id', 'state', 'expires_at'))
                  OR (p = 'UPDATE' AND t = 'expression_set_slot' AND r = 'momo_app' AND c = 'scene');
          IF has_column_privilege(r, format('public.%I', t), c, p) IS DISTINCT FROM want THEN
            RAISE EXCEPTION 'role % must % % on %.%',
              r, CASE WHEN want THEN 'hold' ELSE 'not hold' END, p, t, c;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END expression-set-lockdown

-- BEGIN agent-picture-mark-lockdown (#5530; ADR-0151 증보 8 보충, security review M-1 (b)). Identical in
-- 179_agent_picture_mark.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. One row per picture the api wrote for an agent is what the api's daily ceiling counts,
-- and the BYPASSRLS roles skip RLS, so their table privileges are what keeps today's number out of reach of a
-- worker compromised at the database level: momo_worker, relay, notifier, platform_admin and the two roles the
-- worker may SET ROLE to (the helper's read role and momo_memory) hold nothing on it (a row of theirs, rewritten
-- or deleted, is what the old count could not survive). Those two are named here because a membership granted
-- WITH INHERIT FALSE is invisible to has_table_privilege('momo_worker', ...): a stray grant to either would
-- pass a block that did not name it and still be the worker's (#5530 implementation review M-1).
-- momo_app counts (SELECT), writes the row in the transaction that writes the attachment (INSERT) and sweeps
-- rows older than twice the window (DELETE; a trigger refuses a row inside the window whoever asks); nobody
-- updates or truncates a row (the same trigger refuses both, the owner included). The table has no foreign key
-- in either direction on purpose: a cascade runs as the table's owner, so a key to a run, channel, attachment
-- or workspace would hand a role that may delete a parent the delete the privileges withhold. Idempotent and
-- order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands the
-- rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.agent_picture_mark') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_picture_mark FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.agent_picture_mark FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.agent_picture_mark TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.agent_picture_mark', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on agent_picture_mark',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-picture-mark-lockdown

-- momo_notifier: table-scoped GRANTs only (no ALL TABLES, no DELETE).
-- Relations are absent on the pre-migrate pass; the post-migrate re-apply
-- of this file is what actually lands these grants (#2193).
-- Doctor `roles.momo_notifier` and scripts/tests/test_notifier_role_grants.sh
-- parse every `GRANT … ON TABLE <name> TO momo_notifier` line below — keep
-- that shape (one table per GRANT, no DELETE).
DO $$
BEGIN
  IF to_regclass('public.expression_draft') IS NOT NULL THEN
    GRANT SELECT (workspace_id,state,expires_at) ON expression_draft TO momo_notifier;
  END IF;
  -- ADR-0218 G3.6 (#4820 C1b): the held assemblies' TTL is swept with the drafts', so the
  -- notifier discovers the tenants with something expired from the same three columns.
  IF to_regclass('public.expression_assembly') IS NOT NULL THEN
    GRANT SELECT (workspace_id,state,expires_at) ON expression_assembly TO momo_notifier;
  END IF;
  IF to_regclass('public.outbox') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE outbox TO momo_notifier;
  END IF;
  IF to_regclass('public.outbox_id_seq') IS NOT NULL THEN
    GRANT USAGE, SELECT ON SEQUENCE outbox_id_seq TO momo_notifier;
  END IF;
  IF to_regclass('public.push_dispatch_log') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE push_dispatch_log TO momo_notifier;
  END IF;
  IF to_regclass('public.device') IS NOT NULL THEN
    GRANT SELECT ON TABLE device TO momo_notifier;
  END IF;
  IF to_regclass('public.push_token') IS NOT NULL THEN
    GRANT SELECT ON TABLE push_token TO momo_notifier;
    -- ADR-0204 D9 / #3930: APNs 410 / BadDeviceToken / DeviceTokenNotForTopic
    -- invalidate the token (`UPDATE push_token SET invalidated_at = now(),
    -- updated_at = now() WHERE id = $1 AND workspace_id = $2 AND invalidated_at IS
    -- NULL`, settled with the dispatch receipt). Two COLUMNS, never the table: the
    -- notifier must not be able to rewrite `apns_token`, `member_id` or `device_id`.
    -- The WHERE columns are covered by the table-level SELECT above. The dev file
    -- hands the notifier every verb on every table, so only the production-role
    -- suite (scripts/verify_notifier_prod_roles.sh) can see this line go missing.
    -- Column shape (no `ON TABLE`): the doctor's table parser must not read it as a
    -- table grant; scripts/tests/test_notifier_role_grants.sh judges it per column.
    GRANT UPDATE (invalidated_at, updated_at) ON push_token TO momo_notifier;
  END IF;
  IF to_regclass('public.message') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE message TO momo_notifier;
  END IF;
  -- ADR-0199 / #3680: the message INSERT above fires the inbox projection trigger
  -- (migration 126, SECURITY INVOKER), which upserts inbox_item as the writer.
  -- Without this the notifier's own message writes would die with
  -- `permission denied for table inbox_item`. No DELETE: retention runs on the
  -- RLS-bound momo_app pool.
  IF to_regclass('public.inbox_item') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE inbox_item TO momo_notifier;
  END IF;
  IF to_regclass('public.channel') IS NOT NULL THEN
    GRANT SELECT ON TABLE channel TO momo_notifier;
  END IF;
  IF to_regclass('public.membership') IS NOT NULL THEN
    GRANT SELECT ON TABLE membership TO momo_notifier;
  END IF;
  IF to_regclass('public.dm_agent_admission') IS NOT NULL THEN
    GRANT SELECT ON TABLE dm_agent_admission TO momo_notifier;
  END IF;
  IF to_regclass('public.member') IS NOT NULL THEN
    GRANT SELECT ON TABLE member TO momo_notifier;
  END IF;
  IF to_regclass('public.notification_pref') IS NOT NULL THEN
    GRANT SELECT ON TABLE notification_pref TO momo_notifier;
  END IF;
  IF to_regclass('public.notification_rule') IS NOT NULL THEN
    GRANT SELECT ON TABLE notification_rule TO momo_notifier;
  END IF;
  IF to_regclass('public.approval') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE approval TO momo_notifier;
  END IF;
  IF to_regclass('public.channel_seq') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE channel_seq TO momo_notifier;
  END IF;
  IF to_regclass('public.read_state') IS NOT NULL THEN
    GRANT SELECT ON TABLE read_state TO momo_notifier;
  END IF;
  -- ADR-0204 증보 3 / #4018: the push judgment reads the presence heartbeat.
  IF to_regclass('public.channel_viewing') IS NOT NULL THEN
    GRANT SELECT ON TABLE channel_viewing TO momo_notifier;
  END IF;
  -- ADR-0206 D4 / #4497 (migration 174): the push judgment's tail reads the member's desktop-activity
  -- stamp and holds a phone push while it is fresh. SELECT only — `momo_app` writes the row (the
  -- `PUT …/presence/activity` heartbeat), the notifier never does.
  IF to_regclass('public.member_activity') IS NOT NULL THEN
    GRANT SELECT ON TABLE member_activity TO momo_notifier;
  END IF;
  -- ADR-0206 증보 1 F1 / #4889 2단계 (migration 165): the `thread_reply` arm of the push
  -- judgment reads who follows the thread. SELECT only — the rows are made by momo_app
  -- (follow API) and momo_worker (the agent worker's send), never by the notifier: its own
  -- message writes are ThreadPolicy::Skip and never reach the automatic follow.
  IF to_regclass('public.thread_follow') IS NOT NULL THEN
    GRANT SELECT ON TABLE thread_follow TO momo_notifier;
  END IF;
  IF to_regclass('public.agent_run') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE agent_run TO momo_notifier;
  END IF;
  -- ADR-0200 / #3740: the approval-expiry sweep's UPDATE of approval/agent_run fires
  -- the run-event ledger triggers (migration 128, SECURITY INVOKER), which append to
  -- agent_run_event as the writer. Without this the sweep would die with
  -- `permission denied for table agent_run_event`. No UPDATE/DELETE: only the stage
  -- cap (momo_app) deletes.
  IF to_regclass('public.agent_run_event') IS NOT NULL THEN
    GRANT SELECT, INSERT ON TABLE agent_run_event TO momo_notifier;
  END IF;
  IF to_regclass('public.agent_run_event_seq') IS NOT NULL THEN
    GRANT USAGE, SELECT ON SEQUENCE agent_run_event_seq TO momo_notifier;
  END IF;
  -- ADR-0200 증보 2026-10-15 / #3840: the run-event retention sweep's cross-tenant
  -- read (`workspaces_with_expired_run_events`) also finds a finished run by its oort
  -- tool-call tally. SELECT only — the tally DELETE runs on the RLS-bound momo_app pool.
  IF to_regclass('public.agent_run_tool_tally') IS NOT NULL THEN
    GRANT SELECT ON TABLE agent_run_tool_tally TO momo_notifier;
  END IF;
  -- ADR-0200 증보 7 / #4656 (migration 168): the same sweep read also finds a finished run by the
  -- agent's ended-unit total. SELECT only — the DELETE runs on the RLS-bound momo_app pool.
  IF to_regclass('public.agent_run_activity_tally') IS NOT NULL THEN
    GRANT SELECT ON TABLE agent_run_activity_tally TO momo_notifier;
  END IF;
  IF to_regclass('public.agent') IS NOT NULL THEN
    GRANT SELECT ON TABLE agent TO momo_notifier;
  END IF;
  IF to_regclass('public.audit_log') IS NOT NULL THEN
    GRANT SELECT, INSERT ON TABLE audit_log TO momo_notifier;
  END IF;
  IF to_regclass('public.display_control_window') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE display_control_window TO momo_notifier;
  END IF;
  -- `workspace` is not on the notifier call graph (#2448). The only
  -- `SELECT … FROM workspace` in momo-t3 is `topup_credit_in_tx`
  -- (billing.rs), called from momo-server credits — not from
  -- momo-notifier. Do not re-add without a cited reachable statement.
  IF to_regclass('public.work_cloud_host') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE work_cloud_host TO momo_notifier;
  END IF;
  -- INVOKER trigger `enforce_work_cloud_host_transition` (053:49-70) SELECTs
  -- this table on every `UPDATE work_cloud_host` (declare_destroy_intent /
  -- t3_terminate / confirm). Without SELECT the T3 stale sweep dies:
  -- `permission denied for table work_cloud_host_transition` (#2448 R2 F-1).
  IF to_regclass('public.work_cloud_host_transition') IS NOT NULL THEN
    GRANT SELECT ON TABLE work_cloud_host_transition TO momo_notifier;
  END IF;
  IF to_regclass('public.work_session') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE work_session TO momo_notifier;
  END IF;
  IF to_regclass('public.work_control') IS NOT NULL THEN
    GRANT SELECT ON TABLE work_control TO momo_notifier;
  END IF;
  -- #5594 / #5614 M1·M2: the work-permission expiry sweep's ONE cross-tenant read
  -- (`workspaces_with_lapsed_permission_requests`) names these three columns and nothing else.
  -- Column-scoped: the owner-only `preview` (ADR-0188 D5), its hash and the decision columns stay
  -- unreadable to this BYPASSRLS role, and there is no UPDATE — every close and every line runs
  -- per workspace on the RLS-bound momo_app pool (two pools, ADR-0122 D-H4). The tier sweep (the
  -- settlement path) does not touch the table, so a missing grant cannot stop it.
  IF to_regclass('public.work_permission_request') IS NOT NULL THEN
    GRANT SELECT (workspace_id,status,expires_at) ON work_permission_request TO momo_notifier;
  END IF;
  -- #8126 (ADR-0186 R-f, ADR-0204 D7): eligible_spawn_defaults_in_tx checks the
  -- tool's launch command and arguments before notifying anyone about a default host.
  -- Only these columns are read. Guarded by prod_role_conformance_pg::
  -- an_approval_audience_is_judged_as_the_production_notifier_role.
  IF to_regclass('public.work_tool_profile') IS NOT NULL THEN
    GRANT SELECT (workspace_id,tool_key,launch_template) ON work_tool_profile TO momo_notifier;
  END IF;
  -- #8126 (ADR-0186 R-f, ADR-0204 D7): the approval audience checks the official
  -- install policy and digest, the proposer's pause state and the expression add policy.
  -- prod_role_conformance_pg exercises all three as momo_notifier.
  IF to_regclass('public.plugin_registry') IS NOT NULL THEN
    GRANT SELECT (plugin_id,manifest,official,revoked_at,manifest_digest) ON plugin_registry TO momo_notifier;
  END IF;
  IF to_regclass('public.agent_profile') IS NOT NULL THEN
    GRANT SELECT (workspace_id,agent_member_id,paused) ON agent_profile TO momo_notifier;
  END IF;
  IF to_regclass('public.expression_catalog') IS NOT NULL THEN
    GRANT SELECT (workspace_id,add_policy) ON expression_catalog TO momo_notifier;
  END IF;
  IF to_regclass('public.work_host') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE work_host TO momo_notifier;
  END IF;
  IF to_regclass('public.work_host_usage') IS NOT NULL THEN
    GRANT SELECT, UPDATE ON TABLE work_host_usage TO momo_notifier;
  END IF;
  IF to_regclass('public.work_host_usage_interval') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE work_host_usage_interval TO momo_notifier;
  END IF;
  -- `work_pool` is not on the notifier call graph (#2448).
  -- `acquire_row_ladder` INSERT/SELECT is behind `lock_work_pool`; every
  -- notifier ladder is `T3LockLadder::host` or `.with_workspace_credit()`
  -- (`lock_work_pool = false`). Slot admission (`reserve_provisioning_slot_in_tx`,
  -- `acquire_slot_in_tx`) is REST / agent-worker. Do not re-add without a
  -- cited reachable statement.
  IF to_regclass('public.work_tier_policy') IS NOT NULL THEN
    GRANT SELECT ON TABLE work_tier_policy TO momo_notifier;
  END IF;
  -- SELECT FOR UPDATE: terminate ladder (`acquire_row_ladder` when
  -- `lock_workspace_credit`, plus `t3_terminate` 058). INSERT+UPDATE:
  -- `apply_credit_entry` (045:122-136) runs as the invoker on
  -- `credit_entry` INSERT from `t3_terminate`. PostgreSQL requires INSERT
  -- for `INSERT … ON CONFLICT DO UPDATE` even when the existing row takes
  -- the UPDATE path — do not drop INSERT.
  IF to_regclass('public.workspace_credit') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE workspace_credit TO momo_notifier;
  END IF;
  IF to_regclass('public.credit_entry') IS NOT NULL THEN
    GRANT INSERT ON TABLE credit_entry TO momo_notifier;
  END IF;
  -- INVOKER 033: work_session status UPDATE (T3 stale sweep) and message
  -- INSERT/props UPDATE call enqueue_event_subscription_delivery, which
  -- `SELECT … FROM event_subscription`. Zero matching rows still need SELECT.
  IF to_regclass('public.event_subscription') IS NOT NULL THEN
    GRANT SELECT ON TABLE event_subscription TO momo_notifier;
  END IF;
  -- INVOKER 079: AFTER INSERT ON message → enqueue_unfurl_job may
  -- `INSERT INTO unfurl_job`. Privilege is checked if the body matches.
  IF to_regclass('public.unfurl_job') IS NOT NULL THEN
    GRANT INSERT ON TABLE unfurl_job TO momo_notifier;
  END IF;
  -- #3377 (v0.1.16 incident). The cross-tenant candidate READS of the two-pool
  -- sweeps run on the notifier pool; every write of those sweeps goes through the
  -- RLS-bound `momo_app` pool, so none of these is more than SELECT — and where
  -- the read touches a few columns of a table that also holds names or labels,
  -- the grant is column-level (parsed by test_notifier_role_grants.sh as
  -- `GRANT SELECT (cols) ON <table>`, a shape the table-grant parsers skip).
  --  * share retention (#2862): workspaces_with_expired_shares joins
  --    work_session_share to work_session (granted above) on workspace_id and
  --    session_id; repo_label / branch / PR / stage markers stay unreadable.
  --  * avatar reclaim (#3284): candidate_sql scans member_avatar_media and
  --    workspace_avatar_media (ids, status, timestamps, drive_file_id — not the
  --    file name, mime or member); the "is it somebody's current avatar" test
  --    reads member (granted above) and workspace.avatar_media_id, the one
  --    column of `workspace` the notifier may read (#2448: no table SELECT).
  --  * huddle ghost sweep (#2758): active_huddles_for_sweep selects huddle and
  --    huddle_participant (ids and timestamps). Latent since v0.1.10: it only
  --    runs with LiveKit configured on the notifier, which is why no deploy
  --    tripped on it yet.
  --  * hosted work-run existence test (#3553, v0.1.18): the push judgment's
  --    `wrun` arm (judgment.rs, #3517) and migration 120's `agent_run` status
  --    trigger (fired by the approval-expiry and control-window sweeps' UPDATEs)
  --    both ask only `EXISTS (… hc.workspace_id = … AND hc.agent_member_id = …)`.
  --    The table also holds pairing_challenge_hash, active_token_id and the
  --    cleanup manifest, so the grant is exactly those two columns.
  IF to_regclass('public.work_session_share') IS NOT NULL THEN
    GRANT SELECT (workspace_id, session_id) ON work_session_share TO momo_notifier;
  END IF;
  IF to_regclass('public.member_avatar_media') IS NOT NULL THEN
    GRANT SELECT (id, workspace_id, drive_file_id, status, created_at, drive_reclaimed_at)
      ON member_avatar_media TO momo_notifier;
  END IF;
  IF to_regclass('public.workspace_avatar_media') IS NOT NULL THEN
    GRANT SELECT (id, workspace_id, drive_file_id, status, created_at, drive_reclaimed_at)
      ON workspace_avatar_media TO momo_notifier;
  END IF;
  IF to_regclass('public.workspace') IS NOT NULL THEN
    GRANT SELECT (avatar_media_id) ON workspace TO momo_notifier;
  END IF;
  --  * attachment reclaim (#4443, ADR-0151 증보 2): workspaces_with_reclaim_candidates asks
  --    `attachment` ONE cross-tenant question — which workspaces hold a completed file no
  --    message and no schedule holds — and answers workspace ids only (`GROUP BY
  --    workspace_id`). It reads the status, the message link, the two reservation columns
  --    migration 150 mirrors from the owner-scoped scheduled_message_attachment, and the
  --    upload time. Not the attachment id, drive_file_id, name, mime, size or the
  --    uploader: the momo_app tenant transactions list, count (files and bytes), re-check
  --    and delete. The reservation table itself stays sealed from this role (ADR-0208 D3).
  --    This file also runs BEFORE a release's migrations (Railway pre-deploy, compose
  --    `runtime-roles`), and `reserved` / `unreserved_at` arrive in migration 150: on an
  --    upgrade that first pass finds the table but not the columns, and naming them would
  --    stop the whole file (ON_ERROR_STOP). So the grant waits for the columns; migration
  --    150 grants them as it adds them, and the second pass repeats it.
  IF EXISTS (SELECT 1 FROM pg_attribute
              WHERE attrelid = to_regclass('public.attachment')
                AND attname = 'unreserved_at' AND NOT attisdropped) THEN
    GRANT SELECT (workspace_id, status, message_id, reserved, unreserved_at, created_at)
      ON attachment TO momo_notifier;
  END IF;
  --  * woken-not-collected verdict (ADR-0200 증보 3 E7, #4284): the run stall sweep reads,
  --    per candidate run and ONLY as column grants, what `woken_uncollected_verdict`
  --    needs. No write, no DELETE.
  --      hosted_agent_connection: `id`, `status` (active connection), `approved_scopes`
  --        (the job's `agent:jobs:read`), and `approved_channel_ids`,
  --        `approved_dm_channel_ids`, `confirmed_by`, which the INVOKER function
  --        `hosted_connection_channel_ids()` reads for the run's channel.
  --      hosted_agent_liveness: the work signals and the last refusal. Not
  --        `agent_member_id`, `last_tool_call_at`, `last_tool_error_code`.
  --      hosted_agent_doorbell_ring: when a person last asked to wake the agent again.
  --      agent_provider_pin: `kind` (the trial stop clause, `trial_members_stop_sql!`).
  --    NOT granted, on purpose: `token` (a BYPASSRLS role never reads a credential — the
  --    verdict drops the token conditions of the claim predicate for this reason) and
  --    `hosted_agent_doorbell` (`url`, `secret_sealed`; the verdict needs no fire time).
  IF to_regclass('public.hosted_agent_connection') IS NOT NULL THEN
    GRANT SELECT (workspace_id, agent_member_id, id, status, approved_scopes,
                  approved_channel_ids, approved_dm_channel_ids, confirmed_by)
      ON hosted_agent_connection TO momo_notifier;
  END IF;
  IF to_regclass('public.hosted_agent_liveness') IS NOT NULL THEN
    GRANT SELECT (workspace_id, connection_id, last_inbox_read_at, last_claim_at,
                  last_run_event_at, last_ping_at, last_ping_state, last_tool_error_at)
      ON hosted_agent_liveness TO momo_notifier;
  END IF;
  IF to_regclass('public.hosted_agent_doorbell_ring') IS NOT NULL THEN
    GRANT SELECT (workspace_id, connection_id, requested_at)
      ON hosted_agent_doorbell_ring TO momo_notifier;
  END IF;
  IF to_regclass('public.agent_provider_pin') IS NOT NULL THEN
    GRANT SELECT (workspace_id, agent_member_id, kind)
      ON agent_provider_pin TO momo_notifier;
  END IF;
  -- ADR-0204 D7 / #3928: an approval's push goes to the people who MAY approve it,
  -- and "may" starts with the workspace role. `momo_messaging::active_workspace_role`
  -- — the very read the decision route's `require_admin` makes — selects `role`
  -- where `workspace_id` and `member_id` match (and joins `member`, already
  -- granted). Exactly those three columns; `joined_at` / `updated_at` are not read.
  IF to_regclass('public.workspace_membership') IS NOT NULL THEN
    GRANT SELECT (workspace_id, member_id, role) ON workspace_membership TO momo_notifier;
  END IF;
  IF to_regclass('public.huddle') IS NOT NULL THEN
    GRANT SELECT ON TABLE huddle TO momo_notifier;
  END IF;
  IF to_regclass('public.huddle_participant') IS NOT NULL THEN
    GRANT SELECT ON TABLE huddle_participant TO momo_notifier;
  END IF;
  -- ADR-0234 D2 (#6713): installation-wide worker heartbeat (no tenant data).
  -- Upserted by momo_notifier on its own 'notifier' row; locked to SELECT/INSERT/UPDATE
  -- (no DELETE/TRUNCATE) in worker-heartbeat-lockdown below.
  IF to_regclass('public.worker_heartbeat') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE worker_heartbeat TO momo_notifier;
  END IF;
  IF to_regprocedure('acquire_t3_lifecycle_lock(uuid)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION acquire_t3_lifecycle_lock(uuid) TO momo_notifier';
  END IF;
  IF to_regprocedure('t3_claim_lifecycle_operation(uuid, interval)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION t3_claim_lifecycle_operation(uuid, interval) TO momo_notifier';
  END IF;
  IF to_regprocedure('t3_lifecycle_intent_is_current(uuid, uuid, bigint, text)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION t3_lifecycle_intent_is_current(uuid, uuid, bigint, text) TO momo_notifier';
  END IF;
  IF to_regprocedure('t3_terminate(uuid, uuid, text)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION t3_terminate(uuid, uuid, text) TO momo_notifier';
  END IF;
END
$$;

DO $$
BEGIN
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'momo_app') THEN
    RAISE EXCEPTION 'momo_app must be NOSUPERUSER NOBYPASSRLS';
  END IF;
  IF NOT (SELECT rolbypassrls AND NOT rolsuper FROM pg_roles WHERE rolname = 'momo_relay') THEN
    RAISE EXCEPTION 'momo_relay must be NOSUPERUSER BYPASSRLS';
  END IF;
  IF NOT (SELECT rolbypassrls AND NOT rolsuper FROM pg_roles WHERE rolname = 'momo_worker') THEN
    RAISE EXCEPTION 'momo_worker must be NOSUPERUSER BYPASSRLS';
  END IF;
  IF NOT (SELECT rolbypassrls AND NOT rolsuper FROM pg_roles WHERE rolname = 'momo_notifier') THEN
    RAISE EXCEPTION 'momo_notifier must be NOSUPERUSER BYPASSRLS';
  END IF;
END
$$;

-- BEGIN helper-read (#3894; ADR-0201 증보 v2 H4-2). Identical in bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; a no-op before migration 138. The team AI's read tools run as the
-- worker with `SET LOCAL ROLE momo_helper_read` (NOBYPASSRLS, SELECT only), so momo_worker may SET
-- that role but never inherits it, and no other runtime role is a member.
DO $$
DECLARE
  r text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_helper_read') THEN
    RETURN;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_notifier'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
       AND pg_has_role(r, 'momo_helper_read', 'MEMBER') THEN
      EXECUTE format('REVOKE momo_helper_read FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    GRANT momo_helper_read TO momo_worker WITH INHERIT FALSE, SET TRUE;
    IF pg_has_role('momo_worker', 'momo_helper_read', 'USAGE') THEN
      RAISE EXCEPTION 'momo_worker must hold momo_helper_read with INHERIT FALSE (SET only)';
    END IF;
  END IF;
  IF (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'momo_helper_read') THEN
    RAISE EXCEPTION 'momo_helper_read must be NOSUPERUSER NOBYPASSRLS';
  END IF;
END
$$;
-- END helper-read

-- BEGIN agent-upload-token-lockdown (#6013; ADR-0151 증보 10 P2, PA13). Identical in 189_agent_upload_token.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. A row of this
-- table lets whoever presents the token upload one re-encoded picture as an Agent Port agent into one approved
-- channel, and it is also the source of that agent's daily issue count, live-token count and unlinked-picture
-- count, and the BYPASSRLS roles skip RLS, so their table privileges are what keeps a forged or deleted row away
-- from a role with no business touching one. Only the api uses this table: momo_app issues (INSERT), counts and
-- reads (SELECT), spends a token and records the attachment it made (UPDATE) and sweeps the rows a day past their
-- expiry (DELETE). Nobody else holds anything — not the worker (unlike attachment_write_token, this path's tokens
-- are never minted by the worker), relay, notifier, platform_admin, nor the two roles the worker may SET ROLE to
-- (the helper's read role and momo_memory; named because a membership granted WITH INHERIT FALSE is invisible to
-- has_table_privilege('momo_worker', ...)). The table has no foreign key in either direction on purpose (a cascade
-- runs as the table's owner). Idempotent and order-proof (a pass before the table or the roles exist finishes what
-- it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.agent_upload_token') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_upload_token FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.agent_upload_token FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.agent_upload_token TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.agent_upload_token', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on agent_upload_token',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-upload-token-lockdown

-- BEGIN expression-agent-grant-lockdown (#6069; ADR-0218 증보 13 §19 Y2.1 · Y2.3). Identical in
-- 192_expression_agent_grant.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between
-- the markers. A row of expression_agent_grant lets one agent register team expressions nobody looks at first, and
-- expression_agent_call is the source of that agent's daily, attempt and 30-day counts, and the BYPASSRLS roles skip
-- RLS, so their table privileges are what keeps a forged, widened or deleted row away from a role with no business
-- touching one. Only the api uses these tables, on a person's session (grant, revoke, read) and on the Agent Port
-- register tool (count, record): momo_app reads and writes grants (SELECT, INSERT, UPDATE — a revoked grant is kept,
-- never deleted) and calls (SELECT, INSERT, UPDATE, DELETE — the 45-day sweep). Nobody else holds anything — not the
-- worker, relay, notifier, platform_admin, nor the two roles the worker may SET ROLE to (the helper's read role and
-- momo_memory; named because a membership granted WITH INHERIT FALSE is invisible to has_table_privilege). Idempotent
-- and order-proof (a pass before the tables or the roles exist finishes what it can, the pass after lands the rest),
-- and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['expression_agent_grant', 'expression_agent_call'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'expression_agent_grant' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END expression-agent-grant-lockdown


-- BEGIN message-ref-lockdown (#6184; ADR-0226 D2). Identical in the message_ref migration, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. A row of message_ref is a server-written
-- fact ("this message was posted by a run a person asked for") and the BYPASSRLS roles skip RLS, so table privileges
-- are what keeps a forged, edited or deleted row away from a role with no business touching one. Rows are append-only
-- (ADR-0226 D2): only the api writes them, inside the Agent Port send transaction, and reads them — momo_app holds
-- SELECT and INSERT, no UPDATE and no DELETE. Nobody else holds anything — not the worker, relay, notifier,
-- platform_admin, nor the two roles the worker may SET ROLE to (the helper's read role and momo_memory; named because
-- a membership granted WITH INHERIT FALSE is invisible to has_table_privilege). A cascade from message, agent_run or
-- workspace runs as the table owner and is not affected. Idempotent and order-proof (a pass before the table or the
-- roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is
-- written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['message_ref'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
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
-- END message-ref-lockdown

-- BEGIN work-item-lockdown (#6101; ADR-0222 D2, #6066 security review L2). Identical in 197_work_item_lockdown.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. A work_item row is a
-- server-written fact (the number, the requester, the on-behalf-of person, the assignee) and work_item_counter is where
-- every number comes from, and the BYPASSRLS roles skip RLS, so table privileges are what keeps a forged, renumbered or
-- deleted row away from a role with no business touching one. Only the api uses these tables, on a person's session:
-- momo_app reads, creates and updates (SELECT, INSERT, UPDATE on both — the numbering trigger runs as the inserting role
-- and bumps the counter with INSERT ... ON CONFLICT DO UPDATE ... RETURNING) and deletes nothing (work items are not
-- deleted, migration 187). Nobody else holds anything — not the worker, relay, notifier, platform_admin, nor the two
-- roles the worker may SET ROLE to (the helper's read role and momo_memory; named because a membership granted WITH
-- INHERIT FALSE is invisible to has_table_privilege). A cascade from workspace runs as the table owner and is not
-- affected. Idempotent and order-proof (a pass before the tables or the roles exist finishes what it can, the pass after
-- lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item', 'work_item_counter'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END work-item-lockdown

-- BEGIN work-item-event-lockdown (#6070; ADR-0222 D3 · R1). Identical in 200_work_item_event.sql,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api
-- (momo_app) reads/appends/trims work_item_event (SELECT, INSERT, DELETE — no UPDATE; durable deletes
-- are blocked by trigger) and bumps work_item_event_counter (SELECT, INSERT, UPDATE — no DELETE).
-- All other runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
  f text := 'public.work_item_event_trim(uuid, uuid)';
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_event', 'work_item_event_counter'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'work_item_event' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN r = 'momo_app' AND t = 'work_item_event_counter' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END work-item-event-lockdown

-- BEGIN work-item-handoff-lockdown (#6499; ADR-0222 F1 · ADR-0229 R61·R62·R71). Identical in
-- the work_item_handoff migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app) reads, creates and updates
-- these three tables (SELECT, INSERT, UPDATE — no DELETE: handoff history is preserved). All other
-- runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_handoff', 'work_item_handoff_notification', 'work_item_held_question'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END work-item-handoff-lockdown

-- BEGIN agent-classification-backfill-lockdown (#6521; ADR-0229 D1-2 · ADR-0198 증보 3 D8).
-- Identical in the follow-up migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Revokes PUBLIC EXECUTE on
-- public.backfill_workspace_agent_classifications(uuid) and keeps EXECUTE closed to the
-- RLS-bound application role (momo_app) and the function owner; all BYPASSRLS runtime roles
-- and SET ROLE targets hold no EXECUTE privilege.
DO $$
DECLARE
  r text;
  f text := 'public.backfill_workspace_agent_classifications(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-backfill-lockdown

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

-- BEGIN agent-channel-read-grant-lockdown (#6646; ADR-0229 D1-5 · D3 · R24 · R30 · R31).
-- Identical in the agent_channel_read_grant migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the RLS-bound application role (momo_app)
-- holds minimal privileges: SELECT/INSERT/UPDATE on agent_channel_read_grant (no DELETE),
-- SELECT/INSERT on agent_channel_read_migration (no UPDATE/DELETE), and EXECUTE on
-- public.backfill_workspace_agent_channel_read_grants(uuid). PUBLIC, all BYPASSRLS runtime roles,
-- and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles are created.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
  f text := 'public.backfill_workspace_agent_channel_read_grants(uuid)';
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_channel_read_grant', 'agent_channel_read_migration'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'agent_channel_read_grant' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_app' AND t = 'agent_channel_read_migration' THEN ARRAY['SELECT', 'INSERT']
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

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END agent-channel-read-grant-lockdown

-- BEGIN dev-access-policy-lockdown (#6695; ADR-0216 D3 · 증보 D16). Identical in the
-- workspace_dev_access_policy migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on workspace_dev_access_policy (SELECT,
-- INSERT, UPDATE — no DELETE; workspace cascade runs as the table owner). Every BYPASSRLS runtime
-- role (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every SET ROLE target
-- (momo_helper_read, momo_memory) holds zero privileges. Idempotent and order-proof: a pass before
-- the table or roles exist finishes what it can, and the pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_dev_access_policy'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END dev-access-policy-lockdown

-- BEGIN worker-heartbeat-lockdown (#6713; ADR-0234 D2 · H5). Identical in the worker_heartbeat
-- migration, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers. Only the three worker DB roles (momo_relay,
-- momo_worker, momo_notifier) may upsert their own row (SELECT, INSERT, UPDATE — no DELETE or
-- TRUNCATE); the RLS-bound API role (momo_app) holds SELECT only so GET /v1/status can read
-- heartbeats without gaining write privileges on a non-tenant table. Every other runtime role
-- (momo_platform_admin, momo_helper_read, momo_memory) and PUBLIC hold zero privileges.
-- Idempotent and order-proof: a pass before the table or roles exist finishes what it can, and
-- the pass after lands the rest.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.worker_heartbeat') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.worker_heartbeat FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.worker_heartbeat', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on worker_heartbeat', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT']
      WHEN 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN 'momo_notifier' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.worker_heartbeat FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.worker_heartbeat TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.worker_heartbeat', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on worker_heartbeat',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END worker-heartbeat-lockdown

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

-- BEGIN agent-team-memory-grant-lockdown (#6668; ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56).
-- Identical in the agent_team_memory_grant migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on agent_team_memory_grant (SELECT, INSERT,
-- UPDATE — no DELETE: grant/revocation history is preserved). Every BYPASSRLS runtime role
-- (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every SET ROLE target
-- (momo_helper_read, momo_memory) plus PUBLIC holds zero privileges. Zero new BYPASSRLS roles.
-- Idempotent and order-proof: a pass before the table or roles exist finishes what it can, and the
-- pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_team_memory_grant'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END agent-team-memory-grant-lockdown

-- BEGIN agent-team-memory-notification-lockdown (#7381; ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3).
-- Identical in the agent_team_memory_notifications migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE on agent_team_memory_notification (no
-- DELETE) and SELECT/INSERT on agent_team_memory_rollout (immutable). momo_notifier holds
-- column-only SELECT (workspace_id) on agent_team_memory_rollout for the two-pool rollout sweep
-- (zero BYPASSRLS writes). PUBLIC, every other runtime role, and every SET ROLE target hold zero
-- privileges. Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  c text;
  allowed text[];
  want boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_team_memory_notification', 'agent_team_memory_rollout'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN t = 'agent_team_memory_notification' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN t = 'agent_team_memory_rollout' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      IF t = 'agent_team_memory_rollout' AND r = 'momo_notifier' THEN
        EXECUTE format('GRANT SELECT (workspace_id) ON TABLE public.%I TO %I', t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
      IF t = 'agent_team_memory_rollout' THEN
        FOR c IN SELECT a.attname::text FROM pg_attribute a
                  WHERE a.attrelid = ('public.' || t)::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
          FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
            want := p = ANY (allowed)
                    OR (p = 'SELECT' AND r = 'momo_notifier' AND c = 'workspace_id');
            IF has_column_privilege(r, 'public.' || t, c, p) IS DISTINCT FROM want THEN
              RAISE EXCEPTION 'role % must % % on %.%',
                r, CASE WHEN want THEN 'hold' ELSE 'not hold' END, p, t, c;
            END IF;
          END LOOP;
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-team-memory-notification-lockdown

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

-- BEGIN personal-external-teammate-call-lockdown (#6760; ADR-0162 증보 13 PX1 ~ PX6 · ADR-0229 R87 ~ R92).
-- Identical in the personal_external_teammate_call migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The RLS-bound application role (momo_app) holds
-- SELECT/INSERT/UPDATE on the three tables (no DELETE). Two cross-tenant runtime roles read ONE
-- table, because a predicate they already run reads it: momo_worker SELECTs
-- hosted_channel_call_policy (momo_agent::load_mention_candidates_in_tx, called by
-- bins/momo-agent-worker/src/a2a.rs for an agent's mention) and momo_notifier SELECTs
-- hosted_channel_call_policy (momo_outbox::teammate_call_stop_sql!, embedded in
-- lock_woken_job_facts_in_tx, called by bins/momo-notifier/src/run_stall_sweep.rs). PUBLIC, every
-- other runtime role and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles are created.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['hosted_channel_call_policy', 'hosted_teammate_forward', 'hosted_seat_request'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r IN ('momo_worker', 'momo_notifier') AND t = 'hosted_channel_call_policy' THEN ARRAY['SELECT']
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
-- END personal-external-teammate-call-lockdown

-- BEGIN helper-read-channel-seq (#6870; ADR-0221 증보 2026-12-11 D8-a). Identical in the
-- helper_read_channel_seq migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. The team
-- AI's read tools run the member search as `SET LOCAL ROLE momo_helper_read` (NOBYPASSRLS), and that
-- search hides an empty group DM from everyone but its creator by reading
-- channel_seq.last_readable_seq (ADR-0221 D8). This role gets column SELECT on exactly channel_id,
-- workspace_id and last_readable_seq: not last_seq, no table-level privilege, no write. channel_seq
-- keeps FORCE RLS and its ws_isolation policy, so the role reads its own workspace's rows only. No
-- other role is touched here. Idempotent and order-proof (a pass before the role, the table or the
-- column exists does nothing; the pass after lands it), and it fails loudly if the result is not
-- what is written here.
DO $$
DECLARE
  p text;
  c text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_helper_read')
     OR NOT EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = to_regclass('public.channel_seq')
                       AND attname = 'last_readable_seq' AND NOT attisdropped) THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.channel_seq FROM momo_helper_read;
  GRANT SELECT (channel_id, workspace_id, last_readable_seq) ON TABLE public.channel_seq TO momo_helper_read;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('momo_helper_read', 'public.channel_seq', p) THEN
      RAISE EXCEPTION 'role momo_helper_read must not hold % on channel_seq', p;
    END IF;
  END LOOP;
  FOR c IN
    SELECT attname::text FROM pg_attribute
     WHERE attrelid = 'public.channel_seq'::regclass AND attnum > 0 AND NOT attisdropped
  LOOP
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_column_privilege('momo_helper_read', 'public.channel_seq', c, p)
         IS DISTINCT FROM (p = 'SELECT' AND c IN ('channel_id', 'workspace_id', 'last_readable_seq')) THEN
        RAISE EXCEPTION 'role momo_helper_read must % % on channel_seq.%',
          CASE WHEN p = 'SELECT' AND c IN ('channel_id', 'workspace_id', 'last_readable_seq')
               THEN 'hold' ELSE 'not hold' END, p, c;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END helper-read-channel-seq

-- BEGIN member-appearance-lockdown (#6667; ADR-0174 S3 · S4 · S9 2). Identical in the
-- member_appearance migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on member_appearance (SELECT, INSERT,
-- UPDATE, DELETE). Every BYPASSRLS runtime role (momo_relay, momo_worker, momo_notifier,
-- momo_platform_admin) and every SET ROLE target (momo_helper_read, momo_memory) holds zero
-- privileges. Idempotent and order-proof: a pass before the table or roles exist finishes what it
-- can, and the pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['member_appearance'] LOOP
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
-- END member-appearance-lockdown

-- BEGIN event-subscription-delivery-lockdown (#6746 security review r1 M1). Identical in the
-- event_subscription_delivery migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. The
-- delivery log is tenant data and the BYPASSRLS roles skip RLS, so table privileges are what keeps
-- a forged, rewritten or deleted log line away from a role with no business touching one. Two
-- writers, each with only what its code does:
--   * momo_app (the api, FORCE RLS) reads the log (list_deliveries, load_delivery,
--     recent_test_sends, redelivery_in_flight) and inserts the pending line of a test ping or a
--     re-delivery (insert_pending_delivery, a plain INSERT): SELECT, INSERT. No UPDATE, no DELETE.
--   * momo_relay (the webhook sender's credential, BYPASSRLS, the drain crosses every tenant)
--     writes and advances a line per attempt (record_delivery_attempt, INSERT ... ON CONFLICT DO
--     UPDATE ... WHERE) and deletes finished lines past retention (purge_delivery_log):
--     SELECT, INSERT, UPDATE, DELETE.
-- Nobody else holds anything — not the worker, notifier, platform_admin, nor the two roles the
-- worker may SET ROLE to. A cascade from workspace or event_subscription runs as the table owner
-- and is not affected. Idempotent and order-proof (a pass before the table or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not
-- what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['event_subscription_delivery'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN t = 'event_subscription_delivery' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
        WHEN t = 'event_subscription_delivery' AND r = 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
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
-- END event-subscription-delivery-lockdown

-- BEGIN agent-owner-notification-lockdown (#6651; ADR-0229 D1-3 · R06). Identical in
-- the personal_agent_management migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app) reads, creates and updates
-- agent_owner_notification (SELECT, INSERT, UPDATE — no DELETE: notification trail is preserved).
-- All other runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_owner_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END agent-owner-notification-lockdown

-- BEGIN model-key-ledger-lockdown (#6510; #6592; ADR-0147 증보 2026-12-02 D1·D2 로18 ①). Identical in
-- the latest model_key_ledger migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- The BYPASSRLS roles (momo_worker, momo_relay, momo_notifier) skip RLS, so revoking every table
-- privilege on model_key_limit, model_key_period_balance and model_key_attempt is what blocks
-- direct cross-tenant writes by the deployed worker role. The worker reaches only the narrow
-- run-bound SECURITY DEFINER functions via `SET LOCAL ROLE momo_key_ledger_worker` (INHERIT FALSE,
-- SET TRUE); those functions are owned by the NOBYPASSRLS role `momo_key_ledger_definer`, so FORCE
-- RLS and workspace/run checks still hold inside every statement. Team key reference existence is
-- checked without setting `app.provider_link_admin` via `public.model_key_team_ref_exists(uuid, boolean)`,
-- owned by the separate read-only NOBYPASSRLS role `momo_key_ref_definer` holding column-only SELECT
-- on `provider_link(id, credential_id)` and `provider_link_chain(id, enabled)` (zero secret columns,
-- zero writes, zero schema CREATE). `momo_app` holds SELECT/INSERT/UPDATE on model_key_limit, SELECT only on
-- model_key_period_balance and model_key_attempt, EXECUTE only on `model_key_team_ref_exists` and
-- `model_key_ledger_period_bounds`, and zero EXECUTE on the worker-only SECURITY DEFINER functions.
-- Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  f text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
  worker_definers text[] := ARRAY[
    'public.model_key_ledger_reserve(uuid, uuid, integer, integer, text, uuid, text, uuid, text, bigint, bigint, bigint, integer, bigint, bigint, text, bigint, bigint, bigint, bigint, bigint, bigint)',
    'public.model_key_ledger_settle(uuid, uuid, uuid, text, integer, integer, integer, integer, integer, bigint)',
    'public.model_key_ledger_release(uuid, uuid, uuid)',
    'public.model_key_ledger_period_state(uuid, uuid, text)'
  ];
  bounds_fn text := 'public.model_key_ledger_period_bounds(text, timestamptz)';
  team_ref_fn text := 'public.model_key_team_ref_exists(uuid, boolean)';
BEGIN
  IF to_regclass('public.model_key_attempt') IS NULL THEN
    RETURN;
  END IF;

  FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'model_key_limit' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_app' THEN ARRAY['SELECT']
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

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ledger_definer;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ledger_definer;
    IF has_schema_privilege('momo_key_ledger_definer', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      allowed := CASE
        WHEN t = 'model_key_limit' THEN ARRAY['SELECT']
        ELSE ARRAY['SELECT', 'INSERT', 'UPDATE']
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      EXECUTE format('GRANT %s ON TABLE public.%I TO momo_key_ledger_definer', array_to_string(allowed, ', '), t);
    END LOOP;
    FOREACH t IN ARRAY ARRAY['agent_run', 'model_pricing'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO momo_key_ledger_definer', t);
    END LOOP;
    IF to_regclass('public.workspace') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_attribute a
       WHERE a.attrelid = 'public.workspace'::regclass
         AND a.attname = 'model_key_monthly_cap_micro_usd'
         AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN
      EXECUTE 'REVOKE ALL ON TABLE public.workspace FROM momo_key_ledger_definer';
      EXECUTE 'GRANT SELECT (id, model_key_monthly_cap_micro_usd) ON TABLE public.workspace TO momo_key_ledger_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ledger_definer', 'public.workspace', p) THEN
          RAISE EXCEPTION 'momo_key_ledger_definer must not hold table-level % on workspace', p;
        END IF;
      END LOOP;
      IF EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = 'public.workspace'::regclass
           AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ledger_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'model_key_monthly_cap_micro_usd'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must hold SELECT only on workspace(id, model_key_monthly_cap_micro_usd)';
      END IF;
    END IF;
    FOREACH t IN ARRAY ARRAY['provider_link', 'provider_link_chain'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      IF has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'SELECT')
         OR has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'INSERT')
         OR has_any_column_privilege('momo_key_ledger_definer', 'public.' || t, 'UPDATE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'DELETE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'TRUNCATE')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'REFERENCES')
         OR has_table_privilege('momo_key_ledger_definer', 'public.' || t, 'TRIGGER') THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must not hold any privilege on %', t;
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ref_definer;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ref_definer;
    IF has_schema_privilege('momo_key_ref_definer', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH t IN ARRAY ARRAY['model_key_limit', 'model_key_period_balance', 'model_key_attempt', 'agent_run', 'model_pricing', 'personal_provider_link', 'workspace'] LOOP
      CONTINUE WHEN to_regclass('public.' || t) IS NULL;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ref_definer', t);
      IF has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'SELECT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.' || t, 'UPDATE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'DELETE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'TRUNCATE')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'REFERENCES')
         OR has_table_privilege('momo_key_ref_definer', 'public.' || t, 'TRIGGER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold any privilege on %', t;
      END IF;
    END LOOP;
    IF to_regclass('public.provider_link') IS NOT NULL THEN
      EXECUTE 'REVOKE ALL ON TABLE public.provider_link FROM momo_key_ref_definer';
      EXECUTE 'GRANT SELECT (id, credential_id) ON TABLE public.provider_link TO momo_key_ref_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ref_definer', 'public.provider_link', p) THEN
          RAISE EXCEPTION 'momo_key_ref_definer must not hold table-level % on provider_link', p;
        END IF;
      END LOOP;
      IF has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'UPDATE')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link', 'REFERENCES') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold write/reference column privileges on provider_link';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_attribute a
         WHERE a.attrelid = 'public.provider_link'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ref_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'credential_id'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ref_definer must hold SELECT only on provider_link(id, credential_id)';
      END IF;
    END IF;
    IF to_regclass('public.provider_link_chain') IS NOT NULL THEN
      EXECUTE 'REVOKE ALL ON TABLE public.provider_link_chain FROM momo_key_ref_definer';
      EXECUTE 'GRANT SELECT (id, enabled) ON TABLE public.provider_link_chain TO momo_key_ref_definer';
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege('momo_key_ref_definer', 'public.provider_link_chain', p) THEN
          RAISE EXCEPTION 'momo_key_ref_definer must not hold table-level % on provider_link_chain', p;
        END IF;
      END LOOP;
      IF has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'INSERT')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'UPDATE')
         OR has_any_column_privilege('momo_key_ref_definer', 'public.provider_link_chain', 'REFERENCES') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not hold write/reference column privileges on provider_link_chain';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_attribute a
         WHERE a.attrelid = 'public.provider_link_chain'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('momo_key_ref_definer', a.attrelid, a.attnum, 'SELECT')
               IS DISTINCT FROM (a.attname IN ('id', 'enabled'))
      ) THEN
        RAISE EXCEPTION 'momo_key_ref_definer must hold SELECT only on provider_link_chain(id, enabled)';
      END IF;
    END IF;
  END IF;

  IF to_regprocedure(bounds_fn) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', bounds_fn);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', bounds_fn, r);
      IF r IN ('momo_app', 'momo_key_ledger_worker') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', bounds_fn, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_key_ledger_definer', bounds_fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ref_definer', bounds_fn);
    END IF;
  END IF;

  IF to_regprocedure(team_ref_fn) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', team_ref_fn);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', team_ref_fn, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', team_ref_fn);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ledger_definer', team_ref_fn);
    END IF;
    IF has_function_privilege('public', team_ref_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', team_ref_fn;
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, team_ref_fn, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, team_ref_fn;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer')
       AND has_function_privilege('momo_key_ledger_definer', team_ref_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_key_ledger_definer must not execute %', team_ref_fn;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(team_ref_fn)
         AND o.rolname = 'momo_key_ref_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ref_definer', team_ref_fn;
    END IF;
  END IF;

  FOREACH f IN ARRAY worker_definers LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_key_ledger_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_key_ledger_worker', f);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM momo_key_ref_definer', f);
    END IF;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer')
       AND has_function_privilege('momo_key_ref_definer', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_key_ref_definer must not execute %', f;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(f)
         AND o.rolname = 'momo_key_ledger_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ledger_definer', f;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ledger_definer', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ledger_definer FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ledger_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ledger_definer', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_definer', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ledger_definer FROM momo_key_ref_definer';
      END IF;
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not be a member of momo_key_ledger_definer';
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ref_definer', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ref_definer FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ref_definer', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      IF pg_has_role('momo_key_ledger_definer', 'momo_key_ref_definer', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ref_definer FROM momo_key_ledger_definer';
      END IF;
      IF pg_has_role('momo_key_ledger_definer', 'momo_key_ref_definer', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ledger_definer must not be a member of momo_key_ref_definer';
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_worker') THEN
    GRANT USAGE ON SCHEMA public TO momo_key_ledger_worker;
    REVOKE CREATE ON SCHEMA public FROM momo_key_ledger_worker;
    IF has_schema_privilege('momo_key_ledger_worker', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_key_ledger_worker must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_key_ledger_worker') THEN
      RAISE EXCEPTION 'momo_key_ledger_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN r IN ('momo_worker', 'momo_key_ledger_worker') OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_key_ledger_worker', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_key_ledger_worker FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_key_ledger_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'runtime role % must not be a member of momo_key_ledger_worker', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ref_definer') THEN
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_worker', 'MEMBER') THEN
        EXECUTE 'REVOKE momo_key_ledger_worker FROM momo_key_ref_definer';
      END IF;
      IF pg_has_role('momo_key_ref_definer', 'momo_key_ledger_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'momo_key_ref_definer must not be a member of momo_key_ledger_worker';
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
      GRANT momo_key_ledger_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
      IF pg_has_role('momo_worker', 'momo_key_ledger_worker', 'USAGE') THEN
        RAISE EXCEPTION 'momo_worker must hold momo_key_ledger_worker with INHERIT FALSE (SET only)';
      END IF;
    END IF;
  END IF;
END $$;
-- END model-key-ledger-lockdown

-- BEGIN agent-channel-read-floor-worker-lockdown (#7023; ADR-0229 D1-5 · D3).
-- Identical in the agent_channel_read_floor_worker migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The managed worker (momo_worker, BYPASSRLS) reads an
-- agent's stored channel read tier only through the SECURITY DEFINER function
-- public.agent_channel_read_floor_for_worker(uuid, uuid, uuid): it alone holds EXECUTE; PUBLIC and
-- every other runtime role and SET ROLE target hold none. The worker keeps zero privileges on the
-- agent_channel_read_grant table itself (agent-channel-read-grant-lockdown). Idempotent and
-- order-proof: a pass before the function or roles exist finishes what it can.
DO $$
DECLARE
  r text;
  p text;
  f text := 'public.agent_channel_read_floor_for_worker(uuid, uuid, uuid)';
BEGIN
  IF to_regprocedure(f) IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr
       WHERE pr.oid = to_regprocedure(f)
         AND pr.prosecdef
         AND pr.proconfig IS NOT NULL
         AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
    ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER with search_path pinned to pg_catalog, public, pg_temp', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_worker') THEN
        RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END IF;

  IF to_regclass('public.agent_channel_read_grant') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('momo_worker', 'public.agent_channel_read_grant', p) THEN
        RAISE EXCEPTION 'momo_worker must reach agent_channel_read_grant only through %, not %', f, p;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END agent-channel-read-floor-worker-lockdown

-- BEGIN signal-state-lockdown (#7082; ADR-0235 D1). Identical in the signal_state migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the
-- text between the markers. signal_state is tenant data and the BYPASSRLS runtime roles skip RLS, so
-- only their table privileges keep them from reading or writing it (no BYPASSRLS write path beyond the
-- existing exceptions). momo_app (NOBYPASSRLS, FORCE RLS) keeps what the ALL TABLES grant and the
-- default privileges give it: this block only revokes. Every other runtime role and PUBLIC hold nothing.
-- A cascade from workspace, message, member or work_item runs as the table owner and is not affected.
-- Idempotent and order-proof, and it fails loudly if a revoked role still holds a privilege.
DO $$
DECLARE
  r text;
  p text;
BEGIN
  IF to_regclass('public.signal_state') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.signal_state FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.signal_state FROM %I', r);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.signal_state', p) THEN
        RAISE EXCEPTION 'role % must not hold % on signal_state', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END signal-state-lockdown

-- BEGIN work-item-link-lockdown (#7265; ADR-0222 데이터 계약 「링크」). Identical in 262_work_item_link.sql,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app)
-- reads, attaches and updates work_item_link (SELECT, INSERT, UPDATE — no DELETE: detaching is a soft
-- detached_at, because immutable progress rows point at the link). All other runtime roles (including
-- BYPASSRLS roles and SET ROLE targets) and PUBLIC hold no privileges. A workspace cascade runs as the
-- table owner and is not affected. Idempotent, and it fails loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_link') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_link FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_link FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_link TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_link', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_link',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-link-lockdown

-- BEGIN model-key-ledger-unknown-lockdown (#7119; ADR-0147 증보 2026-12-02 D2 4 · 6 로18 ②).
-- Identical in the model_key_ledger_unknown migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The worker moves one in-flight reservation into the
-- unknown balance only through public.model_key_ledger_mark_unknown(uuid, uuid, uuid): SECURITY
-- DEFINER, search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role
-- momo_key_ledger_definer, and executable only by momo_key_ledger_worker (momo_worker reaches it
-- through SET LOCAL ROLE only). PUBLIC and every other runtime role hold no EXECUTE. The worker's
-- zero table privileges on the ledger tables stay with model-key-ledger-lockdown. Idempotent and
-- order-proof: a pass before the function or roles exist finishes what it can.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_mark_unknown(uuid, uuid, uuid)';
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.oid = to_regprocedure(f)
       AND pr.prosecdef
       AND pr.proconfig IS NOT NULL
       AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
       AND o.rolname = 'momo_key_ledger_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_key_ledger_worker' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
  END LOOP;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
      RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END model-key-ledger-unknown-lockdown

-- BEGIN installation-alert-audit-lockdown (#7118; ADR-0234 D4 · H5). Identical in the
-- installation_alert_audit migration, infra/rust/sql/bootstrap_roles.sql and bootstrap_runtime_roles.sql.
-- momo_relay (the BYPASSRLS sender) holds column INSERT on (event, result) alone; momo_app holds SELECT,
-- opened by the FORCEd policy only under app.installation_alert_admin; PUBLIC and every other runtime
-- role hold zero. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  c text;
BEGIN
  IF to_regclass('public.installation_alert_audit') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.installation_alert_audit FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.installation_alert_audit FROM %I', r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT SELECT ON TABLE public.installation_alert_audit TO %I', r);
    ELSIF r = 'momo_relay' THEN
      EXECUTE format('GRANT INSERT (event, result) ON TABLE public.installation_alert_audit TO %I', r);
    END IF;
    FOR c, p IN SELECT a.attname::text, v.p FROM pg_attribute a, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS v(p)
                 WHERE a.attrelid = 'public.installation_alert_audit'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF has_column_privilege(r, 'public.installation_alert_audit', c, p) IS DISTINCT FROM
         ((r = 'momo_app' AND p = 'SELECT') OR (r = 'momo_relay' AND p = 'INSERT' AND c IN ('event', 'result'))) THEN
        RAISE EXCEPTION 'role % holds the wrong % on installation_alert_audit.%', r, p, c;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.installation_alert_audit', p) THEN
        RAISE EXCEPTION 'role % must not hold % on installation_alert_audit', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END installation-alert-audit-lockdown

-- BEGIN work-item-participant-lockdown (#7263; ADR-0222 증보 2026-12-14 H2 · H10). Identical in
-- 256_work_item_participant.sql, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql.
-- Only the api (momo_app) reads, adds and removes work_item_participant rows (SELECT, INSERT, DELETE — no UPDATE:
-- a row is a fact of who was added by whom and when; removing is a DELETE that leaves its trace in the work
-- item's progress log). All other runtime roles (including BYPASSRLS roles and SET ROLE targets) and PUBLIC hold
-- no privileges. A workspace cascade runs as the table owner and is not affected. Idempotent, and it fails
-- loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_participant') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_participant FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_participant FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_participant TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_participant', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_participant',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-participant-lockdown

-- BEGIN registration-switch-definer-lockdown (#7144; ADR-0200 증보 3 E7 증보 · ADR-0162 증보 13).
-- Identical in the notifier_registration_switch migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. The woken verdict (momo_notifier, BYPASSRLS) reads a
-- workspace's member registration switch only through public.notifier_personal_registration_on(uuid):
-- one boolean, SECURITY DEFINER with search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS
-- role momo_registration_switch_definer, whose only reach is SELECT (id, settings) on workspace under
-- ws_isolation. momo_notifier alone holds EXECUTE; PUBLIC and every other runtime role hold none, and
-- none is a member of the owner. Idempotent and order-proof: a pass before the function or the roles
-- exist finishes what it can.
DO $$
DECLARE
  r text;
  d constant text := 'momo_registration_switch_definer';
  f constant text := 'public.notifier_personal_registration_on(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
     WHERE p.oid = to_regprocedure(f) AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
       AND o.rolname = d AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER (search_path pg_catalog, pg_temp) owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role %', f, d;
  END IF;
  IF has_table_privilege(d, 'public.workspace', 'SELECT')
     OR NOT has_column_privilege(d, 'public.workspace', 'settings', 'SELECT') THEN
    RAISE EXCEPTION '% must read workspace (id, settings) by column, never the table', d;
  END IF;
  REVOKE ALL ON FUNCTION public.notifier_personal_registration_on(uuid) FROM PUBLIC;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_notifier' THEN
      GRANT EXECUTE ON FUNCTION public.notifier_personal_registration_on(uuid) TO momo_notifier;
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_notifier') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
    IF pg_has_role(r, d, 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of %', r, d;
    END IF;
  END LOOP;
END $$;
-- END registration-switch-definer-lockdown

-- BEGIN notifier-initiative-switches-lockdown (#8126, ADR-0186 R-f, ADR-0200 E7).
-- Same tenant-bound owner as the registration switch. Only the notifier may ask.
DO $$
DECLARE
  f constant text := 'public.notifier_initiative_switches(uuid)';
  r text;
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
     WHERE p.oid = to_regprocedure(f) AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
       AND o.rolname = 'momo_registration_switch_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'unsafe notifier initiative switch reader';
  END IF;
  REVOKE ALL ON FUNCTION public.notifier_initiative_switches(uuid) FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_notifier' THEN
      GRANT EXECUTE ON FUNCTION public.notifier_initiative_switches(uuid) TO momo_notifier;
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_notifier') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END notifier-initiative-switches-lockdown

-- BEGIN model-key-ledger-unknown-close-lockdown (#7252; ADR-0147 증보 2026-12-02 D2 5 · 6 로18 ④).
-- Identical in the model_key_ledger_unknown_close migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. A verified person closes one unknown attempt only through
-- public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint): SECURITY DEFINER,
-- search_path pinned, owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_key_ledger_definer, and
-- executable only by momo_app (the worker roles, momo_key_ledger_worker included, hold no EXECUTE, so
-- the automated path can never close an unknown amount). The definer gains column-only reads of who may
-- close (workspace_membership, member, the owner of a personal key; zero secret columns) and column-only
-- INSERT on audit_log. Idempotent and order-proof: a pass before the function exists does nothing.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint)';
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.oid = to_regprocedure(f)
       AND pr.prosecdef
       AND pr.proconfig IS NOT NULL
       AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
       AND o.rolname = 'momo_key_ledger_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
  END IF;
  REVOKE ALL ON TABLE public.workspace_membership, public.member, public.personal_provider_link,
    public.audit_log FROM momo_key_ledger_definer;
  GRANT SELECT (workspace_id, member_id, role) ON TABLE public.workspace_membership TO momo_key_ledger_definer;
  GRANT SELECT (id, workspace_id, kind, status, deleted_at) ON TABLE public.member TO momo_key_ledger_definer;
  GRANT SELECT (id, workspace_id, owner_member_id) ON TABLE public.personal_provider_link TO momo_key_ledger_definer;
  GRANT INSERT (workspace_id, actor_member_id, action, target_type, target_id, run_id, detail)
    ON TABLE public.audit_log TO momo_key_ledger_definer;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.personal_provider_link'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname NOT IN ('id', 'workspace_id', 'owner_member_id')
       AND has_column_privilege('momo_key_ledger_definer', a.attrelid, a.attnum, 'SELECT')
  ) OR has_any_column_privilege('momo_key_ledger_definer', 'public.audit_log', 'SELECT') THEN
    RAISE EXCEPTION 'momo_key_ledger_definer must read only id, workspace_id, owner_member_id of personal keys and no audit rows';
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
  END LOOP;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END model-key-ledger-unknown-close-lockdown

-- BEGIN agent-classification-cleanup-lockdown (#6581; ADR-0229 D1-2).
-- Identical in migration 252, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. PUBLIC and every BYPASSRLS runtime role hold no
-- EXECUTE on public.clear_unqualified_co_managing_owners(uuid); only the RLS-bound momo_app does.
DO $$
DECLARE
  r text;
  f text := 'public.clear_unqualified_co_managing_owners(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-cleanup-lockdown

-- BEGIN team-memory-default-ai-model-lockdown (#7462; ADR-0229 증보 2026-12-15 D-3). Identical in
-- the migration, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. Idempotent and order-proof: a pass before the migration (no schema, no
-- function) or before the runtime roles exist finishes what it can; the pass after lands the rest.
-- Only momo_app may call the function; PUBLIC and every non-API role hold zero privileges on the
-- schema or function.
DO $$
DECLARE
  r text;
  f text := 'momo_default_ai_private.workspace_admin_team_agent_model_id()';
  d text := 'momo_default_ai_model_definer';
  sealed text[] := ARRAY[
    'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker', 'mem_definer'
  ];
BEGIN
  IF to_regnamespace('momo_default_ai_private') IS NOT NULL THEN
    REVOKE ALL ON SCHEMA momo_default_ai_private FROM PUBLIC;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON SCHEMA momo_default_ai_private FROM %I', r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      GRANT USAGE ON SCHEMA momo_default_ai_private TO momo_app;
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
  END IF;

  -- Self-checks (fail closed).
  IF to_regnamespace('momo_default_ai_private') IS NOT NULL THEN
    IF has_schema_privilege('public', 'momo_default_ai_private', 'USAGE') THEN
      RAISE EXCEPTION 'PUBLIC must not use schema momo_default_ai_private';
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_schema_privilege(r, 'momo_default_ai_private', 'USAGE') THEN
        RAISE EXCEPTION 'role % must not use schema momo_default_ai_private', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_schema_privilege('momo_app', 'momo_default_ai_private', 'USAGE') THEN
      RAISE EXCEPTION 'momo_app must use schema momo_default_ai_private';
    END IF;
  END IF;

  IF to_regprocedure(f) IS NOT NULL THEN
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY sealed LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'role % must not execute %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND NOT has_function_privilege('momo_app', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_app must execute %', f;
    END IF;
    IF NOT EXISTS (
         SELECT 1
           FROM pg_proc p
           JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid = to_regprocedure(f)
            AND p.prosecdef
            AND p.proconfig IS NOT NULL
            AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
            AND o.rolname = d
            AND NOT (
              o.rolsuper OR o.rolbypassrls OR o.rolcanlogin
              OR o.rolcreatedb OR o.rolcreaterole OR o.rolreplication
            )
       ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER with search_path=pg_catalog, pg_temp owned by NOLOGIN NOSUPERUSER NOBYPASSRLS role %', f, d;
    END IF;
    IF EXISTS (
         SELECT 1
           FROM pg_attribute a
          WHERE a.attrelid = 'public.provider_default_ai'::regclass
            AND a.attnum > 0
            AND NOT a.attisdropped
            AND a.attname NOT IN ('role', 'model_id')
            AND has_column_privilege(d, a.attrelid, a.attnum, 'SELECT')
       ) THEN
      RAISE EXCEPTION '% must hold SELECT only on provider_default_ai(role, model_id)', d;
    END IF;
    IF has_table_privilege(d, 'public.provider_default_ai', 'INSERT')
       OR has_table_privilege(d, 'public.provider_default_ai', 'UPDATE')
       OR has_table_privilege(d, 'public.provider_default_ai', 'DELETE') THEN
      RAISE EXCEPTION '% must not hold write privileges on provider_default_ai', d;
    END IF;
    IF has_any_column_privilege(d, 'public.provider_link', 'SELECT')
       OR has_any_column_privilege(d, 'public.provider_link_chain', 'SELECT') THEN
      RAISE EXCEPTION '% must hold zero privileges on provider_link / provider_link_chain', d;
    END IF;
    FOREACH r IN ARRAY (sealed || ARRAY['momo_app']) LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, d, 'MEMBER') THEN
        RAISE EXCEPTION 'role % must not be a member of %', r, d;
      END IF;
    END LOOP;
  END IF;
END
$$;
-- END team-memory-default-ai-model-lockdown

-- BEGIN hosted-quick-add-preview-lockdown (#7505; ADR-0162 증보 17 QA2 §4 · QA3 §2).
-- Identical in the hosted_quick_add_preview_consumption migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/DELETE (unexpired DELETE refused by
-- trigger). PUBLIC and every other runtime role hold zero privileges. Idempotent and order-proof.
DO $$
DECLARE
  t CONSTANT text := 'hosted_quick_add_preview_consumption';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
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
END $$;
-- END hosted-quick-add-preview-lockdown

-- BEGIN agent-invite-lockdown (#8079; ADR-0162 증보 18). Identical in the agent_invites migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql.
-- Only the api (momo_app, RLS-bound) reads, creates and updates agent_invite (no DELETE: the row is
-- the record of who approved what). PUBLIC and every other runtime role hold no privilege.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_invite'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END agent-invite-lockdown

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

-- BEGIN live-activity-registration-lockdown (#7520; ADR-0204 증보 8 LA2-1 · LA2-2).
-- Identical in the live_activity_registration migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE/DELETE on
-- live_activity_registration and SELECT/INSERT on apns_token_purpose. PUBLIC and
-- every other runtime role hold zero privileges in LA-E1. Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['live_activity_registration', 'apns_token_purpose'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'live_activity_registration'
          THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_app' AND t = 'apns_token_purpose'
          THEN ARRAY['SELECT', 'INSERT']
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
-- END live-activity-registration-lockdown

-- BEGIN dev-credential-call-lockdown (#7453, ADR-0216 D25).
-- Repeat after the blanket grants and in the migration, in either order.
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.dev_credential_call') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.dev_credential_call FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.dev_credential_call FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, DELETE ON TABLE public.dev_credential_call TO momo_app;
    ELSIF r = 'momo_notifier' THEN
      -- Expiry discovery only. No credential id, name, result or writes.
      GRANT SELECT (workspace_id, called_at) ON public.dev_credential_call TO momo_notifier;
    END IF;
  END LOOP;
END $$;
-- END dev-credential-call-lockdown

-- BEGIN live-activity-discovery-lockdown (#7522, ADR-0204 LA1-4).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier')
     AND EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = to_regclass('public.live_activity_registration')
                    AND attname = 'delivery_check_at' AND NOT attisdropped) THEN
    GRANT SELECT (workspace_id, ended_at) ON public.live_activity_registration TO momo_notifier;
  END IF;
END $$;
-- END live-activity-discovery-lockdown

-- BEGIN agent-classification-confirmation-lockdown (#7659, ADR-0198 증보 3 D8).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.agent_classification_confirmation') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_classification_confirmation FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.agent_classification_confirmation FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_classification_confirmation TO momo_app;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-confirmation-lockdown

-- BEGIN team-agent-lifecycle-lockdown (#7658; ADR-0229 D1-8 · R17 · R18 · D3). Identical in
-- the team_agent_lifecycle migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes lifecycle state (no DELETE),
-- momo_worker reads to close archived runs/models/tools, momo_relay reads to stop outbound
-- events/doorbells for archived agents, and momo_helper_read reads for roster filtering.
-- All other runtime roles (including momo_notifier) hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['team_agent_lifecycle'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r IN ('momo_worker', 'momo_relay', 'momo_helper_read') THEN ARRAY['SELECT']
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
-- END team-agent-lifecycle-lockdown

-- BEGIN agent-teammate-call-lockdown (#7657, ADR-0229 R07/R08).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.agent_teammate_call') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.agent_teammate_call FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.agent_teammate_call FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_teammate_call TO momo_app;
    ELSIF r = 'momo_worker' THEN
      GRANT SELECT ON TABLE public.agent_teammate_call TO momo_worker;
    END IF;
  END LOOP;
END $$;
-- END agent-teammate-call-lockdown

-- BEGIN model-key-ledger-unknown-timing-lockdown (#7701; ADR-0147 증보 D2 4 · 6 로18 ③ 앞).
-- Identical in the model_key_ledger_unknown_timing migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql. Scoped unknown marking (recording immutable
-- unknown_marked_at and requester_member_id) and per-(workspace, key, requester) unknown-state
-- reads stay restricted to momo_key_ledger_worker (via SET LOCAL ROLE from momo_worker).
-- Owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer; PUBLIC and all other
-- runtime roles hold zero EXECUTE. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  f text;
  fns text[] := ARRAY[
    'public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)',
    'public.model_key_ledger_unknown_state(uuid, uuid, uuid)'
  ];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  FOREACH f IN ARRAY fns LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(f)
         AND pr.prosecdef
         AND pr.proconfig IS NOT NULL
         AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
         AND o.rolname = 'momo_key_ledger_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_key_ledger_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
    END LOOP;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-key-ledger-unknown-timing-lockdown

-- BEGIN agent-channel-access-request-lockdown (#7663; ADR-0229 R23 · R24 · D3).
-- Identical in the agent_channel_access_request migration, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- Only the RLS-bound application role (momo_app) holds minimal privileges: SELECT/INSERT/UPDATE
-- on agent_channel_access_request and agent_channel_access_notification (no DELETE). PUBLIC,
-- all BYPASSRLS runtime roles, and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_channel_access_request', 'agent_channel_access_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END agent-channel-access-request-lockdown

-- BEGIN channel-file-policy-lockdown (#7679 · #8120, ADR-0231 D5 · D7, ADR-0196 MG4).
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
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker', 'mem_definer'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.channel_file_policy FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.channel_file_policy TO momo_app;
    ELSIF r = 'mem_definer' THEN
      GRANT SELECT (workspace_id, is_confidential) ON public.channel_file_policy TO mem_definer;
      IF has_table_privilege(r,'public.channel_file_policy','SELECT,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
         OR has_any_column_privilege(r,'public.channel_file_policy','INSERT,UPDATE,REFERENCES')
         OR EXISTS (SELECT FROM pg_attribute
                     WHERE attrelid='public.channel_file_policy'::regclass AND attnum>0 AND NOT attisdropped
                       AND has_column_privilege(r,attrelid,attnum,'SELECT')
                           IS DISTINCT FROM (attname IN ('workspace_id','is_confidential'))) THEN
        RAISE EXCEPTION 'unexpected mem_definer access to channel_file_policy';
      END IF;
    END IF;
  END LOOP;
END $$;
-- END channel-file-policy-lockdown

-- BEGIN shared-runner-profile-creator-lockdown (#7702, ADR-0228 D2 · ADR-0229 R73).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.shared_runner_profile_creator') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.shared_runner_profile_creator FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.shared_runner_profile_creator FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.shared_runner_profile_creator TO momo_app;
    END IF;
  END LOOP;
END $$;
-- END shared-runner-profile-creator-lockdown

-- BEGIN model-vault-column-lockdown (#7662, ADR-0228 D4)
-- Replace blanket SELECT grants after each bootstrap. The pre-migration
-- pass may lack tables or individual columns, and a fresh DB may lack roles.
DO $vault$
DECLARE
  t text;
  r name;
  col text;
  rel regclass;
  metadata text;
BEGIN
  FOREACH t IN ARRAY ARRAY['provider_link', 'provider_link_chain', 'personal_provider_link'] LOOP
    rel := to_regclass('public.' || t);
    CONTINUE WHEN rel IS NULL;
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO metadata
      FROM pg_attribute
     WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
       AND attname IN (
         'key_expires_at', 'key_expiry_checked_at',
         'vault_status_format', 'id', 'credential_id', 'position', 'enabled', 'base_url',
         'mode', 'provider_format', 'updated_by', 'updated_at', 'created_at',
         'bearer_kind', 'bearer_last4', 'bearer_unsafe', 'envelope_format',
         'envelope_body_generation', 'envelope_wrap_generation', 'envelope_master_key_ref',
         'workspace_id', 'owner_member_id', 'format', 'label', 'issued_by', 'issued_at',
         'revoked_at', 'revoked_by'
       );
    EXECUTE format('REVOKE SELECT ON TABLE %s FROM PUBLIC', rel);
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('momo_app', 'momo_relay', 'momo_notifier', 'momo_worker') LOOP
      IF r = 'momo_worker' THEN
        EXECUTE format('GRANT SELECT ON TABLE %s TO momo_worker', rel);
      ELSE
        EXECUTE format('REVOKE SELECT ON TABLE %s FROM %I', rel, r);
        IF r = 'momo_app' THEN
          EXECUTE format('GRANT SELECT (%s) ON TABLE %s TO momo_app', metadata, rel);
        END IF;
      END IF;
      FOREACH col IN ARRAY ARRAY['bearer_ciphertext', 'sealed_envelope'] LOOP
        CONTINUE WHEN NOT EXISTS (SELECT FROM pg_attribute
          WHERE attrelid = rel AND attname = col AND NOT attisdropped);
        IF r <> 'momo_worker' THEN
          EXECUTE format('REVOKE SELECT (%I) ON TABLE %s FROM %I', col, rel, r);
        END IF;
        IF has_column_privilege(r, rel, col, 'SELECT') IS DISTINCT FROM (r = 'momo_worker') THEN
          RAISE EXCEPTION 'unexpected model vault SELECT for % on %.%', r, t, col;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $vault$;
-- END model-vault-column-lockdown

-- BEGIN github-gate-job-lockdown (#7676; ADR-0205 증보 2026-12-10 §2 · ADR-0211 D6).
-- Identical in 286_github_gate_job.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- momo_app enqueues and reads own-workspace rows (SELECT/INSERT only, RLS-bound); momo_worker leases,
-- completes, expires stale leases, and purges old completed rows (SELECT/UPDATE/DELETE). Every other
-- role and PUBLIC hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.github_gate_job') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.github_gate_job FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE r
      WHEN 'momo_app' THEN ARRAY['SELECT', 'INSERT']
      WHEN 'momo_worker' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.github_gate_job FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.github_gate_job TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.github_gate_job', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on github_gate_job',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END github-gate-job-lockdown

-- BEGIN webhook-ingress-log-lockdown (#7740, ADR-0115 증보 1 · ADR-0235 D10).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.webhook_ingress_log') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.webhook_ingress_log FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.webhook_ingress_log FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.webhook_ingress_log TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.webhook_ingress_log', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on webhook_ingress_log',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END webhook-ingress-log-lockdown

-- BEGIN team-subscription-turns-lockdown (#7757; ADR-0228 D3 · 로9 구독 차례). Identical in
-- 290_team_subscription_turns.sql, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'team_subscription_turn_policy',
    'team_subscription_login_state',
    'team_subscription_turn',
    'team_subscription_admin_notification'
  ] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'team_subscription_turn' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t IN ('team_subscription_turn_policy', 'team_subscription_login_state') THEN ARRAY['SELECT']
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
-- END team-subscription-turns-lockdown

-- BEGIN agent-promotion-lockdown (#7756; ADR-0229 D1-4 · R13~R15 · D3). Identical in
-- 295_agent_promotion.sql, infra/rust/sql/bootstrap_roles.sql, and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes proposals and decisions
-- (no DELETE); momo_worker reads agent_promotion_proposal to check retained personal key/app
-- boundaries. All other runtime roles and PUBLIC hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_promotion_proposal', 'agent_promotion_decision'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'agent_promotion_proposal' THEN ARRAY['SELECT']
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
-- END agent-promotion-lockdown

-- BEGIN model-vault-cutover-state-lockdown (#7759, ADR-0228 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.model_vault_cutover_state') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.model_vault_cutover_state FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.model_vault_cutover_state', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on model_vault_cutover_state', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.model_vault_cutover_state FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.model_vault_cutover_state TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.model_vault_cutover_state', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on model_vault_cutover_state',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-vault-cutover-state-lockdown

-- BEGIN github-signal-branch-pr-lockdown (#7772; ADR-0235 D8 · D9).
-- Identical in 299_github_signal_branch_pr.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- Both tables are sealed from every BYPASSRLS role (including momo_worker). The worker writes only
-- via `SET LOCAL ROLE momo_github_signal_pr_worker` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, INHERIT
-- FALSE, SET TRUE from momo_worker), so FORCE RLS + ws_isolation apply to every worker statement.
-- momo_app holds RLS-bound SELECT only; every other role and PUBLIC hold zero privileges.
-- Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  t text;
  allowed text[];
  checked_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_github_signal_pr_worker'
  ];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_github_signal_pr_worker') THEN
    GRANT USAGE ON SCHEMA public TO momo_github_signal_pr_worker;
    REVOKE CREATE ON SCHEMA public FROM momo_github_signal_pr_worker;
    IF has_schema_privilege('momo_github_signal_pr_worker', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'momo_github_signal_pr_worker must not hold CREATE on schema public';
    END IF;
    IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_github_signal_pr_worker') THEN
      RAISE EXCEPTION 'momo_github_signal_pr_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
    END IF;
    FOREACH r IN ARRAY checked_roles LOOP
      CONTINUE WHEN r IN ('momo_worker', 'momo_github_signal_pr_worker') OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF pg_has_role(r, 'momo_github_signal_pr_worker', 'MEMBER') THEN
        EXECUTE format('REVOKE momo_github_signal_pr_worker FROM %I', r);
      END IF;
      IF pg_has_role(r, 'momo_github_signal_pr_worker', 'MEMBER') THEN
        RAISE EXCEPTION 'role % must not be a member of momo_github_signal_pr_worker', r;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
      GRANT momo_github_signal_pr_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
      IF pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'USAGE') THEN
        RAISE EXCEPTION 'momo_worker must hold momo_github_signal_pr_worker with INHERIT FALSE (SET only)';
      END IF;
      IF NOT pg_has_role('momo_worker', 'momo_github_signal_pr_worker', 'SET') THEN
        RAISE EXCEPTION 'momo_worker must be able to SET ROLE momo_github_signal_pr_worker';
      END IF;
    END IF;
  END IF;

  FOREACH t IN ARRAY ARRAY['github_signal_branch_pr', 'github_signal_branch_pr_request'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY checked_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT']
        WHEN r = 'momo_github_signal_pr_worker' AND t = 'github_signal_branch_pr'
          THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_github_signal_pr_worker' AND t = 'github_signal_branch_pr_request'
          THEN ARRAY['SELECT', 'INSERT']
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
-- END github-signal-branch-pr-lockdown

-- BEGIN event-subscription-notice-lockdown (#7733, ADR-0233 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.event_subscription_notice') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.event_subscription_notice FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.event_subscription_notice FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.event_subscription_notice TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.event_subscription_notice', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on event_subscription_notice',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END event-subscription-notice-lockdown

-- BEGIN agent-ownership-transition-lockdown (#7787; ADR-0229 D1-4 · R16 · ADR-0198 증보 3 D9). Identical in
-- 300_agent_ownership_transitions.sql, infra/rust/sql/bootstrap_roles.sql, and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes append-only transitions and
-- notifications (no DELETE); momo_worker reads agent_ownership_transition to enforce detached
-- personal keys and reverted team provider pins. All other runtime roles and PUBLIC hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_ownership_transition', 'agent_ownership_transition_notification'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'agent_ownership_transition' THEN ARRAY['SELECT', 'INSERT']
        WHEN r = 'momo_app' AND t = 'agent_ownership_transition_notification' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'agent_ownership_transition' THEN ARRAY['SELECT']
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
-- END agent-ownership-transition-lockdown

-- BEGIN model-key-ledger-budget-totals-lockdown (#7790; ADR-0147 증보 D2 · ADR-0228 D3 로5).
-- Identical in the model_key_ledger_budget_totals migration, infra/rust/sql/bootstrap_roles.sql
-- and infra/rust/sql/bootstrap_runtime_roles.sql. Read-only workspace period and per-run task
-- budget total reads stay restricted to momo_key_ledger_worker (via SET LOCAL ROLE from
-- momo_worker). Owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer; PUBLIC and all
-- other runtime roles hold zero EXECUTE. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  f text := 'public.model_key_ledger_budget_totals(uuid, uuid)';
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ];
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.oid = to_regprocedure(f)
       AND pr.prosecdef
       AND pr.proconfig IS NOT NULL
       AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
       AND o.rolname = 'momo_key_ledger_definer'
       AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
  ) THEN
    RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_key_ledger_worker' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
  END LOOP;
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;
  FOREACH r IN ARRAY runtime_roles LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
      RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END model-key-ledger-budget-totals-lockdown

-- BEGIN model-vault-change-epoch-lockdown (#7793, ADR-0228 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.model_vault_change_epoch') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.model_vault_change_epoch FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.model_vault_change_epoch', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on model_vault_change_epoch', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.model_vault_change_epoch FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.model_vault_change_epoch TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.model_vault_change_epoch', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on model_vault_change_epoch',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-vault-change-epoch-lockdown

-- BEGIN model-key-unknown-hold-lockdown (#7792; ADR-0147 증보 D2 5·6 · ADR-0228 D3 로18-2-후속).
-- Identical in 304_model_key_unknown_hold.sql, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Both new ledger tables stay sealed from every
-- BYPASSRLS role and PUBLIC; momo_app holds SELECT/UPDATE on model_key_unknown_hold and SELECT
-- only on model_key_unknown_alert (no INSERT/DELETE); momo_key_ledger_definer holds narrow table
-- access for the worker-only SECURITY DEFINER functions (EXECUTE exclusively to
-- momo_key_ledger_worker). Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  f text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_key_ref_definer'
  ];
  worker_fns text[] := ARRAY[
    'public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)',
    'public.model_key_ledger_unknown_hold_state(uuid, uuid, uuid)',
    'public.model_key_ledger_record_shortfall_alert(uuid, uuid, text, uuid, uuid, timestamptz, bigint)'
  ];
BEGIN
  FOREACH t IN ARRAY ARRAY['model_key_unknown_hold', 'model_key_unknown_alert'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('public', 'public.' || t, p) THEN
        RAISE EXCEPTION 'PUBLIC must not hold % on %', p, t;
      END IF;
    END LOOP;
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'model_key_unknown_hold' THEN ARRAY['SELECT', 'UPDATE']
        WHEN r = 'momo_app' AND t = 'model_key_unknown_alert' THEN ARRAY['SELECT']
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
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_key_ledger_definer') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM momo_key_ledger_definer', t);
      IF t = 'model_key_unknown_hold' THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO momo_key_ledger_definer', t);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO momo_key_ledger_definer', t);
      END IF;
    END IF;
  END LOOP;

  FOREACH f IN ARRAY worker_fns LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = to_regprocedure(f)
         AND pr.prosecdef
         AND pr.proconfig IS NOT NULL
         AND 'search_path=pg_catalog, public, pg_temp' = ANY (pr.proconfig)
         AND o.rolname = 'momo_key_ledger_definer'
         AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
    ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER, search_path pinned, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ledger_definer', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_key_ledger_worker' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
    END LOOP;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_key_ledger_worker') THEN
        RAISE EXCEPTION 'role % EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-key-unknown-hold-lockdown

-- BEGIN shared-runner-profile-lockdown (#7791, ADR-0228 D2 · 로8).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.shared_runner_profile') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.shared_runner_profile FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.shared_runner_profile FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT ON TABLE public.shared_runner_profile TO momo_app;
    ELSIF r = 'momo_worker' THEN
      GRANT SELECT ON TABLE public.shared_runner_profile TO momo_worker;
    END IF;
  END LOOP;
END $$;
-- END shared-runner-profile-lockdown

-- BEGIN workspace-provider-link-lockdown (#7852, ADR-0228 D3/D4 발1 · 금2). Identical in
-- 307_workspace_team_key_epoch_revoke.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- BYPASSRLS momo_worker holds zero privileges on workspace_provider_link; worker vault writes,
-- reads, revocations, and restore reconciliations drop via `SET LOCAL ROLE momo_workspace_key_worker`
-- (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, INHERIT FALSE, SET TRUE) inside a tenant transaction under
-- FORCE RLS.
-- momo_workspace_key_worker holds table-level SELECT/INSERT and narrow revoke-only column-level
-- UPDATE (enabled, revision, updated_by, updated_at, revoked_by, revoked_at) on
-- workspace_provider_link (zero table-level UPDATE/DELETE, zero sealed_envelope UPDATE), plus
-- narrow column-level SELECT on workspace_membership/member, column-level INSERT and SELECT(id) on
-- audit_log, and SELECT on model_pricing (all under FORCE RLS).
-- momo_app holds column-level SELECT on non-secret metadata and column-level UPDATE on mutable
-- non-secret PATCH columns under FORCE RLS (zero sealed_envelope privilege, zero revoked_by/revoked_at
-- UPDATE, zero INSERT/DELETE).
-- All other runtime roles and PUBLIC hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  t text;
  rel regclass;
  sel_cols text;
  app_upd_cols text;
  worker_upd_cols text;
  allowed text[];
BEGIN
  rel := to_regclass('public.workspace_provider_link');
  IF rel IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must exist when workspace_provider_link exists';
  END IF;
  IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;

  GRANT USAGE ON SCHEMA public TO momo_workspace_key_worker;
  REVOKE CREATE ON SCHEMA public FROM momo_workspace_key_worker;
  IF has_schema_privilege('momo_workspace_key_worker', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must not hold CREATE on schema public';
  END IF;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      EXECUTE format('REVOKE momo_workspace_key_worker FROM %I', r);
    END IF;
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_workspace_key_worker', r;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    GRANT momo_workspace_key_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
    IF pg_has_role('momo_worker', 'momo_workspace_key_worker', 'USAGE') THEN
      RAISE EXCEPTION 'momo_worker must hold momo_workspace_key_worker with INHERIT FALSE (SET only)';
    END IF;
  END IF;

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO sel_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'id', 'workspace_id', 'slot_kind', 'position', 'provider', 'provider_format',
       'base_url', 'is_direct_url', 'billing_org', 'allowed_models', 'pricing_version',
       'key_source', 'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'envelope_format', 'envelope_body_generation', 'envelope_wrap_generation',
       'envelope_master_key_ref', 'bearer_kind', 'bearer_last4', 'bearer_unsafe',
       'revision', 'idempotency_key', 'created_by', 'updated_by', 'revoked_by',
       'created_at', 'updated_at', 'revoked_at'
     );

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO app_upd_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'position', 'billing_org', 'allowed_models', 'pricing_version',
       'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'revision', 'updated_by', 'updated_at'
     );

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO worker_upd_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'enabled', 'revision', 'updated_by', 'updated_at', 'revoked_by', 'revoked_at'
     );

  REVOKE ALL ON TABLE public.workspace_provider_link FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.workspace_provider_link', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on workspace_provider_link', p;
    END IF;
  END LOOP;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.workspace_provider_link FROM %I', r);
    allowed := CASE
      WHEN r = 'momo_workspace_key_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.workspace_provider_link TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_workspace_key_worker' THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_workspace_key_worker', worker_upd_cols);
    END IF;
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.workspace_provider_link TO momo_app', sel_cols);
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_app', app_upd_cols);
    END IF;

    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.workspace_provider_link', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % table-level % on workspace_provider_link',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;

    IF has_column_privilege(r, rel, 'sealed_envelope', 'SELECT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope SELECT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'INSERT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope INSERT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'UPDATE') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope UPDATE for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'revoked_at', 'UPDATE') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected revoked_at UPDATE for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'revoked_by', 'UPDATE') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected revoked_by UPDATE for % on workspace_provider_link', r;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname NOT IN ('enabled', 'revision', 'updated_by', 'updated_at', 'revoked_by', 'revoked_at')
       AND has_column_privilege('momo_workspace_key_worker', a.attrelid, a.attnum, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must hold UPDATE only on revoke columns of workspace_provider_link';
  END IF;

  REVOKE ALL ON TABLE public.workspace_membership, public.member, public.audit_log, public.model_pricing
    FROM momo_workspace_key_worker;
  GRANT SELECT (workspace_id, member_id, role)
    ON TABLE public.workspace_membership TO momo_workspace_key_worker;
  GRANT SELECT (id, workspace_id, kind, status, deleted_at)
    ON TABLE public.member TO momo_workspace_key_worker;
  GRANT INSERT (
    workspace_id, actor_member_id, subject_member_id, action,
    target_type, target_id, via_token_id, run_id, detail
  ) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT (id) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT ON TABLE public.model_pricing TO momo_workspace_key_worker;

  FOREACH t IN ARRAY ARRAY['workspace_membership', 'member', 'audit_log', 'model_pricing'] LOOP
    FOREACH p IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('momo_workspace_key_worker', 'public.' || t, p) THEN
        RAISE EXCEPTION 'momo_workspace_key_worker must not hold % on %', p, t;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.audit_log'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> 'id'
       AND has_column_privilege('momo_workspace_key_worker', a.attrelid, a.attnum, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must hold SELECT only on audit_log(id)';
  END IF;
END $$;
-- END workspace-provider-link-lockdown

-- BEGIN work-item-follow-lockdown (#8071; ADR-0222 증보 2026-12-22 K7). Identical in the migration that made the
-- table, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. The table is
-- the list of runs whose work item the api still has to follow. Its rows are put there by triggers (SECURITY INVOKER)
-- on agent_run, agent_run_event and approval, inside the transaction that changed them, so every role that writes those
-- facts must hold INSERT: without it the notifier's approval-expiry sweep, the worker's end of a turn or an agent's
-- report would fail with 42501 and roll back. INSERT is all they hold. Reading, backing off and emptying the list is the
-- api's (momo_app) alone, and work_item itself stays closed to them (work-item-lockdown). The cross-tenant look is one
-- definer function that returns ids only, owned by a NOLOGIN NOBYPASSRLS role that sees four columns of due rows.
-- Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands the
-- rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  r text;
  p text;
  f text := 'momo_work_follow_private.due_work_item_runs(integer)';
  s text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_follow_signal') IS NULL THEN
    RETURN;
  END IF;
  s := pg_get_serial_sequence('public.work_item_follow_signal', 'seq');
  REVOKE ALL ON TABLE public.work_item_follow_signal FROM PUBLIC;
  EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC', s);
  REVOKE ALL ON SCHEMA momo_work_follow_private FROM PUBLIC;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      WHEN r IN ('momo_relay', 'momo_worker', 'momo_notifier') THEN ARRAY['INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_follow_signal FROM %I', r);
    -- The identity column needs no sequence privilege; nobody may setval() it.
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON SCHEMA momo_work_follow_private FROM %I', r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_follow_signal TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_app' THEN
      GRANT USAGE ON SCHEMA momo_work_follow_private TO momo_app;
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_follow_signal', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_follow_signal',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    IF has_schema_privilege(r, 'momo_work_follow_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app')
       OR has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may call %, not %', f, r;
    END IF;
    IF pg_has_role(r, 'momo_work_follow_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_work_follow_definer', r;
    END IF;
  END LOOP;
  IF NOT EXISTS (
       SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
        WHERE q.oid = to_regprocedure(f) AND o.rolname = 'momo_work_follow_definer'
          AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
     ) THEN
    RAISE EXCEPTION '% must be owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_work_follow_definer', f;
  END IF;
  IF has_column_privilege('momo_work_follow_definer', 'public.work_item_follow_signal', 'reason', 'SELECT') THEN
    RAISE EXCEPTION 'momo_work_follow_definer reads ids and times only';
  END IF;
END $$;
-- END work-item-follow-lockdown

-- BEGIN project-lockdown (#8123; ADR-0236 데이터 계약). Identical in 320_project.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. The five project tables say who sees a
-- project, who leads it and who confirms its stages, and the BYPASSRLS roles skip RLS, so table privileges are what
-- keeps a forged seat or a changed reviewer away from a role with no business touching one. Only the api uses them, on a
-- person's app session: momo_app reads, creates and updates (SELECT, INSERT, UPDATE) and deletes nothing (projects are
-- archived, seats are marked left). Nobody else holds anything, PUBLIC included. A cascade from workspace runs as the
-- table owner and is not affected. Idempotent and order-proof (a pass before the tables or the roles exist finishes
-- what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['project', 'project_member', 'project_stage', 'project_milestone', 'project_channel'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END project-lockdown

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

-- BEGIN work-step-lockdown (#8191; ADR-0236 WV-3a 데이터 계약). Identical in 323_work_item_step.sql, bootstrap_roles.sql
-- and bootstrap_runtime_roles.sql; tests compare the text between the markers. The three tables say which stage a
-- project's work item stands on, who confirmed it and what it waits for, and the BYPASSRLS roles skip RLS, so table
-- privileges are what keeps a forged confirmation away from a role with no business touching one. Only the api uses
-- them: momo_app reads, creates and updates (SELECT, INSERT, UPDATE) and deletes nothing (an ended step is history, a
-- need and a choice are marked, not removed). Nobody else holds anything, PUBLIC included. A cascade from workspace runs
-- as the table owner and is not affected. Idempotent and order-proof (a pass before the tables or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_step', 'work_item_need', 'work_item_stage_choice'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END work-step-lockdown

-- BEGIN workspace-agent-memory-default-lockdown (#8222; ADR-0196 증보 2026-12-23 MG9). Identical in
-- 324_mem_workspace_agent_default.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. The row decides whether agents nobody granted one by one read team memory, and the BYPASSRLS
-- roles skip RLS, so table privileges are what keeps every role but the api away from it: momo_app reads, creates and
-- updates (no DELETE), and nobody else holds anything, PUBLIC included. The one verdict function and its closed list
-- run as the caller (SECURITY INVOKER) and return no memory text; only momo_app and mem_definer may call them.
-- Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands
-- the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'workspace_agent_memory_default';
  f text;
  r text;
  p text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ];
BEGIN
  IF to_regclass('public.' || t) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'mem_agent_default_reach(uuid,uuid)',
    'mem_agent_memory_verdict(uuid,uuid,uuid,boolean,boolean)',
    'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)'
  ] LOOP
    CONTINUE WHEN to_regprocedure('public.' || f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
      END IF;
      IF has_function_privilege(r, 'public.' || f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % has the wrong EXECUTE on %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END workspace-agent-memory-default-lockdown

-- BEGIN work-step-request-lockdown (#8191; ADR-0236 WV-3b 데이터 계약). Identical in 326_work_item_take.sql, bootstrap_roles.sql
-- and bootstrap_runtime_roles.sql; tests compare the text between the markers. The table remembers which request took or
-- handed on which step, so that a retry happens once, and it holds the hash of the hold the request gave. When a
-- person's connection asked is that person's alone, and the BYPASSRLS roles skip RLS, so table privileges are what keeps
-- the rows from everyone else. Only the api uses it: momo_app reads, adds and moves the hash on (SELECT, INSERT, UPDATE)
-- and deletes nothing. Nobody else holds anything, PUBLIC included. A cascade from workspace runs as the table owner and is
-- not affected. Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass
-- after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'work_item_step_request';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
END $$;
-- END work-step-request-lockdown

-- BEGIN agent-drawing-lockdown (#8158; ADR-0240 D1). Identical in 329_agent_drawing.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Whether an agent came back with a picture is
-- something only the worker sees, so only momo_worker writes it (SELECT, INSERT, UPDATE); momo_app reads it (SELECT) and
-- can never say it of an agent itself. Nobody deletes a row (the cascade that clears one when the agent leaves the
-- workspace runs as the table owner), and nobody else holds anything, PUBLIC included. Idempotent and order-proof (a pass
-- before the table or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the
-- result is not what is written here.
DO $$
DECLARE
  t text := 'agent_drawing';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT']
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
END $$;
-- END agent-drawing-lockdown

-- BEGIN member-main-agent-lockdown (#8125; ADR-0239 D7). Identical in 328_member_main_agent.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Which agent a person put on their button is
-- that person's own, and the BYPASSRLS roles skip RLS, so table privileges are what keeps the rows from everyone else.
-- Only the api uses it: momo_app reads, writes and clears it (SELECT, INSERT, UPDATE, DELETE) under a policy that binds the
-- owner. Nobody else holds anything, PUBLIC included. The cascade that clears a row when someone leaves the workspace
-- runs as the table owner and is not affected. Idempotent and order-proof (a pass before the table or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'member_main_agent';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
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
END $$;
-- END member-main-agent-lockdown

-- BEGIN work-item-tool-report-lockdown (#8080; ADR-0222 증보 2026-12-22 K5 · 데이터 계약). Identical in
-- 332_work_item_tool_report.sql, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api
-- (momo_app) reads, adds and rolls the lines a person's coding tool left on a work item (SELECT, INSERT, DELETE — no
-- UPDATE: a line is never rewritten). When each line was written is the writer's own (the routes keep it from everyone
-- else), so no worker, relay, notifier or operator role reads the table. Idempotent, and it fails loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_tool_report') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_tool_report FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_tool_report FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_tool_report TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_tool_report', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_tool_report',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-tool-report-lockdown

-- BEGIN app-runs-lockdown (#8174; ADR-0238 D6). Identical in 333_app_runs.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. How often the app was used and how often it
-- went down are the installation's numbers, not a tenant's, so there is no workspace_id and no RLS: table privileges are
-- what keeps them closed. No role that logs in holds anything on the two tables, momo_app included, and neither does
-- PUBLIC. The api adds, sums one finished week and purges through three definer functions that only momo_app may run,
-- owned by a NOLOGIN NOBYPASSRLS role that can touch these two tables and nothing else. Idempotent and order-proof (a
-- pass before the tables or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if
-- the result is not what is written here.
DO $$
DECLARE
  tables text[] := ARRAY['app_run_daily', 'app_run_batch'];
  functions text[] := ARRAY[
    'momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer)',
    'momo_app_runs_private.sum_app_runs_week(date, date)',
    'momo_app_runs_private.purge_app_runs()'
  ];
  t text;
  f text;
  r text;
  p text;
BEGIN
  IF to_regclass('public.app_run_daily') IS NULL THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  END LOOP;
  REVOKE ALL ON SCHEMA momo_app_runs_private FROM PUBLIC;
  FOREACH f IN ARRAY functions LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
          WHERE q.oid = to_regprocedure(f) AND q.prosecdef AND o.rolname = 'momo_app_runs_definer'
            AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
       ) THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER owned by the NOLOGIN NOSUPERUSER NOBYPASSRLS role momo_app_runs_definer', f;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_app_runs_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_app_runs_definer', r;
    END IF;
    FOREACH t IN ARRAY tables LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) THEN
          RAISE EXCEPTION 'role % must not hold % on %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    EXECUTE format('REVOKE ALL ON SCHEMA momo_app_runs_private FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT USAGE ON SCHEMA momo_app_runs_private TO momo_app;
    END IF;
    IF has_schema_privilege(r, 'momo_app_runs_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may use schema momo_app_runs_private, not %', r;
    END IF;
    FOREACH f IN ARRAY functions LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'only momo_app may run %, not %', f, r;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END app-runs-lockdown

-- BEGIN moderation-lockdown (#8175; ADR-0241 section 5). Identical in the migration that last issued it,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. These tables say who
-- reported whom, so what each of the ten runtime roles may do is written here in full. momo_app reads them through their
-- policies and writes nothing: it calls the functions listed first below. Two columns are kept even from momo_app, the
-- ones that decide who may see a case (hidden_from, only_for): a policy needs no privilege to use a column, and in a case
-- that hides names those two would name the reporter. momo_notifier skips RLS and reads one column: which pictures a report
-- holds. The other eight hold nothing. The functions belong to two NOLOGIN NOBYPASSRLS roles; the one that looks across
-- workspaces reads the ids of cases with something due and nothing else. Idempotent and order-proof (a pass before the
-- tables, a later function or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if
-- the result is not what is written here.
DO $$
DECLARE
  tables text[] := ARRAY['moderation_case', 'moderation_report', 'moderation_reporter', 'moderation_action'];
  app_functions text[] := ARRAY[
    'momo_moderation_private.requester_is_admin()',
    'momo_moderation_private.behind_member(uuid, uuid)',
    'momo_moderation_private.file_report(uuid, text, uuid, text, text, uuid[], boolean, text[])',
    'momo_moderation_private.due_cases(integer)',
    'momo_moderation_private.purge_due(uuid, uuid)',
    'momo_moderation_private.remind_case(uuid, uuid)',
    'momo_moderation_private.holds_file(uuid, uuid)',
    'momo_moderation_private.close_case(uuid, uuid, text, text, boolean, text)',
    'momo_moderation_private.who_takes_down(uuid, uuid)',
    'momo_moderation_private.freeze_cases(uuid, uuid)',
    'momo_moderation_private.due_reminders(integer)',
    'momo_moderation_private.due_files(integer)'
  ];
  inner_functions text[] := ARRAY[
    'momo_moderation_private.admins_of(uuid)',
    'momo_moderation_private.viewers_of(uuid, uuid[], uuid[])',
    'momo_moderation_private.own_report_allows(uuid, uuid, uuid)',
    'momo_moderation_private.expire_cases(uuid, uuid[])',
    'momo_moderation_private.place_report(uuid, uuid, text, uuid, text, text, uuid[], boolean, text[], timestamptz)'
  ];
  t text;
  f text;
  r text;
  p text;
BEGIN
  IF to_regclass('public.moderation_case') IS NULL THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  END LOOP;
  REVOKE ALL ON SCHEMA momo_moderation_private FROM PUBLIC;
  FOREACH f IN ARRAY app_functions || inner_functions LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
          WHERE q.oid = to_regprocedure(f) AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
            AND o.rolname = CASE WHEN f ~ '\.due_' THEN 'momo_moderation_due_definer' ELSE 'momo_moderation_definer' END
       ) THEN
      RAISE EXCEPTION '% must be owned by its own NOLOGIN NOSUPERUSER NOBYPASSRLS role', f;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_moderation_definer', 'MEMBER') OR pg_has_role(r, 'momo_moderation_due_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of a moderation function role', r;
    END IF;
    FOREACH t IN ARRAY tables LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    END LOOP;
    EXECUTE format('REVOKE ALL ON SCHEMA momo_moderation_private FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT ON TABLE public.moderation_report, public.moderation_reporter, public.moderation_action TO momo_app;
      GRANT SELECT (id, workspace_id, message_id, member_id, expression_id, target_id, names_shown, opened_at, remind_at,
                    closed_at, outcome, closed_by, purged_at) ON public.moderation_case TO momo_app;
      GRANT USAGE ON SCHEMA momo_moderation_private TO momo_app;
    ELSIF r = 'momo_notifier' THEN
      GRANT SELECT (avatar_media_id) ON public.moderation_report TO momo_notifier;
    END IF;
    FOREACH t IN ARRAY tables LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p)
           IS DISTINCT FROM (r = 'momo_app' AND p = 'SELECT' AND t <> 'moderation_case') THEN
          RAISE EXCEPTION 'role % does not hold exactly what is written here: % on %', r, p, t;
        END IF;
      END LOOP;
      IF has_any_column_privilege(r, 'public.' || t, 'INSERT, UPDATE, REFERENCES')
         OR has_any_column_privilege(r, 'public.' || t, 'SELECT') IS DISTINCT FROM
            (r = 'momo_app' OR (r = 'momo_notifier' AND t = 'moderation_report')) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: columns of %', r, t;
      END IF;
    END LOOP;
    IF has_schema_privilege(r, 'momo_moderation_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may use schema momo_moderation_private, not %', r;
    END IF;
    FOREACH f IN ARRAY app_functions || inner_functions LOOP
      CONTINUE WHEN to_regprocedure(f) IS NULL;
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' AND f = ANY (app_functions) THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app' AND f = ANY (app_functions)) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: running %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END moderation-lockdown

-- BEGIN dm-agent-answer-mode-lockdown (#8097; ADR-0217 증보 2026-12-28). Identical in 347_dm_agent_answer_mode.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. When an agent answers in
-- a conversation is said by a person who sits in it, through the api: momo_app reads it, writes it and changes it (SELECT,
-- INSERT, UPDATE). Nobody deletes a row (the cascades that clear one run as the table owner), and nobody else holds anything,
-- PUBLIC included. Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass
-- after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'dm_agent_answer_mode';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
END $$;
-- END dm-agent-answer-mode-lockdown

DO $$
BEGIN
  IF to_regprocedure('public.dm_listen_has_model(uuid,boolean)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.dm_listen_has_model(uuid, boolean) TO momo_app;
  END IF;
END
$$;

-- BEGIN dm-speaker-lockdown (#8097; ADR-0217 증보 3). Identical in 348_dm_listen.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Which agent answers in a conversation without being
-- called is said by a person who sits in it, through the api: momo_app reads it, writes it and changes it (SELECT, INSERT,
-- UPDATE). momo_worker only reads it (SELECT). Nobody deletes a row (the cascades that clear one run as the table
-- owner), and nobody else holds anything, PUBLIC included. Idempotent and order-proof (a pass before the table or the roles
-- exist finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'dm_speaker';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN r = 'momo_worker' THEN ARRAY['SELECT']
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
END $$;
-- END dm-speaker-lockdown

-- BEGIN dm-listen-due-lockdown (#8097; ADR-0217 증보 3). Identical in 348_dm_listen.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. That a conversation has something to be asked
-- about is written in the transaction of the message that says so: momo_app adds the row and moves its time (SELECT, INSERT,
-- UPDATE). momo_worker takes the row when it is time: it locks it (UPDATE is what FOR UPDATE asks for) and deletes it
-- (SELECT, UPDATE, DELETE), and makes none. Nobody else holds anything, PUBLIC included. Idempotent and order-proof (a pass
-- before the table or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the
-- result is not what is written here.
DO $$
DECLARE
  t text := 'dm_listen_due';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'UPDATE', 'DELETE']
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
END $$;
-- END dm-listen-due-lockdown

-- BEGIN member-block-lockdown (#8175; ADR-0241 section 5). Identical in 359_blocked_among.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Who keeps away from whom is told to nobody but the
-- person who said so, and the BYPASSRLS roles skip RLS, so what each of the ten runtime roles may do is written here in full.
-- momo_app reads, adds and removes a person's own rows under a policy that binds them, and never rewrites one. The three roles
-- that write messages ask one question about one room and get yes or no, and one about the people they are about to tell or call
-- for and get those who are to be left out. Only momo_app asks the one before a group is made, whether somebody has a list, and who first asked for a run.
-- The functions belong to a NOLOGIN NOBYPASSRLS role that reads the ids of the pairs of one workspace. dm_blocked must stay
-- VOLATILE: only then does it read again after it waited. Idempotent and order-proof (a pass before the table, a function or
-- the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is
-- written here.
DO $$
DECLARE
  reads_again text := 'momo_block_private.dm_blocked(uuid, uuid)';
  asked_by_writers text[] := ARRAY[
    'momo_block_private.dm_blocked(uuid, uuid)',
    'momo_block_private.blocked_among(uuid, uuid[], uuid[], uuid)'
  ];
  asked_by_app text[] := ARRAY[
    'momo_block_private.blocked_with_any(uuid, uuid, uuid[])',
    'momo_block_private.has_blocks(uuid, uuid)',
    'momo_block_private.first_person(uuid, uuid)'
  ];
  inner_functions text[] := ARRAY[
    'momo_block_private.pair_key(uuid, uuid, uuid)',
    'momo_block_private.member_block_guard()'
  ];
  f text;
  r text;
  p text;
  may boolean;
BEGIN
  IF to_regclass('public.member_block') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.member_block FROM PUBLIC;
  REVOKE ALL ON SCHEMA momo_block_private FROM PUBLIC;
  FOREACH f IN ARRAY inner_functions || asked_by_writers || asked_by_app LOOP
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
          WHERE q.oid = to_regprocedure(f) AND o.rolname = 'momo_block_definer'
            AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
       ) THEN
      RAISE EXCEPTION '% must be owned by its own NOLOGIN NOSUPERUSER NOBYPASSRLS role', f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc q WHERE q.oid = to_regprocedure(reads_again) AND q.provolatile <> 'v') THEN
    RAISE EXCEPTION '% must be VOLATILE: it reads after it waited for a lock', reads_again;
  END IF;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_block_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_block_definer', r;
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE public.member_block FROM %I', r);
    EXECUTE format('REVOKE ALL ON SCHEMA momo_block_private FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, DELETE ON TABLE public.member_block TO momo_app;
    END IF;
    IF r IN ('momo_app', 'momo_worker', 'momo_notifier') THEN
      EXECUTE format('GRANT USAGE ON SCHEMA momo_block_private TO %I', r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.member_block', p)
         IS DISTINCT FROM (r = 'momo_app' AND p IN ('SELECT', 'INSERT', 'DELETE')) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: % on member_block', r, p;
      END IF;
    END LOOP;
    IF has_any_column_privilege(r, 'public.member_block', 'UPDATE, REFERENCES')
       OR has_any_column_privilege(r, 'public.member_block', 'SELECT, INSERT') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % does not hold exactly what is written here: columns of member_block', r;
    END IF;
    IF has_schema_privilege(r, 'momo_block_private', 'USAGE')
       IS DISTINCT FROM (r IN ('momo_app', 'momo_worker', 'momo_notifier'))
       OR has_schema_privilege(r, 'momo_block_private', 'CREATE') THEN
      RAISE EXCEPTION 'role % does not hold exactly what is written here: schema momo_block_private', r;
    END IF;
    FOREACH f IN ARRAY inner_functions || asked_by_writers || asked_by_app LOOP
      CONTINUE WHEN to_regprocedure(f) IS NULL;
      may := CASE WHEN f = ANY (asked_by_writers) THEN r IN ('momo_app', 'momo_worker', 'momo_notifier')
                  WHEN f = ANY (asked_by_app) THEN r = 'momo_app'
                  ELSE false END;
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: running %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END member-block-lockdown

-- BEGIN hosted-agent-wake-lockdown (#8092; ADR-0162 증보 22 「저장」). Identical in the migration that makes the table,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers.
-- Only the api (momo_app, RLS-bound) reads, makes and updates the wake addresses. It deletes none: an ended row answers for
-- as long as its connection stands, and goes with it (the cascade runs as the table owner). PUBLIC and every other runtime
-- role hold nothing. Idempotent and order-proof.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.hosted_agent_wake_address') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.hosted_agent_wake_address FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.hosted_agent_wake_address FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.hosted_agent_wake_address TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.hosted_agent_wake_address', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on hosted_agent_wake_address',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
    IF NOT ('SELECT' = ANY (allowed))
       AND has_any_column_privilege(r, 'public.hosted_agent_wake_address', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'role % must hold no column of hosted_agent_wake_address', r;
    END IF;
  END LOOP;
END $$;
-- END hosted-agent-wake-lockdown

-- BEGIN dedicated-cometto-lockdown (#8097 · ADR-0249 D1). After every blanket grant.
DO $$
DECLARE
  d constant text := 'momo_cometto_definer';
  w constant text := 'momo_cometto_worker';
  reg constant text := 'momo_cometto_private.register(uuid,uuid,uuid,bytea,bigint,text,text,text,text,text,text)';
  op constant text := 'momo_cometto_private.operation()';
  judge constant text := 'momo_cometto_private.lock_role(uuid,uuid,bigint)';
  functions constant text[] := ARRAY[reg, op, judge, 'momo_cometto_private.registration_only()',
    'momo_cometto_private.exclude_default()', 'momo_cometto_private.keep_identity()', 'momo_cometto_private.no_external()'];
  tables constant text[] := ARRAY['public.dedicated_cometto','public.cometto_operation'];
  editable constant text[] := ARRAY['role_key','introduction','background_color','role_version','retired_at'];
  roles text[];
  r text;
  t text;
  f text;
  p text;
  col text;
  allowed boolean;
  support record;
BEGIN
  IF to_regclass(tables[1]) IS NULL AND to_regclass(tables[2]) IS NULL THEN
    RETURN; -- pre-migrate bootstrap
  END IF;
  IF (SELECT nspowner FROM pg_namespace WHERE nspname = 'momo_cometto_private')
      IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
    RAISE EXCEPTION 'unexpected cometto schema owner';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN (w,d)
        AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) <> 2 THEN
    RAISE EXCEPTION 'unsafe cometto roles';
  END IF;
  IF to_regrole('momo_worker') IS NOT NULL THEN
    GRANT momo_cometto_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members m
      WHERE (m.roleid IN (d::regrole,w::regrole) OR m.member IN (d::regrole,w::regrole))
        AND NOT (m.roleid = w::regrole AND m.member = coalesce(to_regrole('momo_worker')::oid,0)
                 AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option))
     OR (to_regrole('momo_worker') IS NOT NULL AND
         (NOT pg_has_role('momo_worker', w, 'SET') OR pg_has_role('momo_worker', w, 'USAGE'))) THEN
    RAISE EXCEPTION 'unexpected cometto membership';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE NOT rolsuper AND rolname NOT IN (w,d,'momo_worker')
               AND (pg_has_role(oid,w,'MEMBER') OR pg_has_role(oid,d,'MEMBER'))) THEN
    RAISE EXCEPTION 'unexpected indirect cometto membership';
  END IF;

  SELECT array_agg(rolname::text) INTO roles FROM pg_roles
    WHERE starts_with(rolname,'momo_') OR rolname = 'mem_definer';
  REVOKE ALL ON SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM PUBLIC;
  FOREACH r IN ARRAY roles LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA momo_cometto_private FROM %I', r);
    EXECUTE format('REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM %I', r);
    IF r <> d THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM %I', r);
    END IF;
  END LOOP;
  GRANT USAGE ON SCHEMA public, momo_cometto_private TO momo_cometto_definer, momo_cometto_worker;
  GRANT SELECT (singleton, enabled, operation_version), UPDATE (operation_version)
    ON public.cometto_operation TO momo_cometto_definer;
  GRANT SELECT (workspace_id, member_id, role_version, registered_by_member_id, request_id, content_hash, retired_at),
        INSERT (workspace_id, member_id, role_key, introduction, background_color, registered_by_member_id, request_id, content_hash),
        UPDATE (role_version) ON public.dedicated_cometto TO momo_cometto_definer;
  GRANT EXECUTE ON FUNCTION momo_cometto_private.operation(), momo_cometto_private.lock_role(uuid,uuid,bigint)
    TO momo_cometto_worker;
  IF to_regrole('momo_app') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA momo_cometto_private TO momo_app;
    GRANT SELECT, INSERT, UPDATE (role_key, introduction, background_color, role_version, retired_at)
      ON public.dedicated_cometto TO momo_app;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s, %s TO momo_app', op, reg);
  END IF;

  -- Registration and the existing invoker triggers need only these columns. The
  -- member insert fires member_handle_alias_release even when no alias matches.
  FOR support IN SELECT * FROM (VALUES
    ('workspace', 'id,settings,deleted_at', NULL, 'settings'),
    ('member', 'workspace_id,id,kind,status,deleted_at,handle,display_name', 'workspace_id,id,kind,status,display_name,handle', NULL),
    ('member_handle_alias', 'workspace_id,alias_norm,member_id', NULL, NULL),
    ('workspace_membership', 'workspace_id,member_id,role', 'workspace_id,member_id,role', NULL),
    ('agent', 'workspace_id,member_id,classification,classification_status',
      'workspace_id,member_id,model,base_url,model_source,classification,classification_status,classification_source,registered_by_member_id,classified_at', NULL),
    ('agent_profile', NULL, 'workspace_id,agent_member_id,instructions,updated_by', NULL),
    ('team_agent_lifecycle', NULL, 'workspace_id,agent_member_id,state,updated_by', NULL)
  ) AS required(rel, reads, writes, edits) LOOP
    t := 'public.' || support.rel;
    EXECUTE format('REVOKE ALL ON TABLE %s FROM momo_cometto_definer', t);
    IF support.rel = 'member_handle_alias' THEN
      GRANT DELETE ON public.member_handle_alias TO momo_cometto_definer;
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
      col := CASE p WHEN 'SELECT' THEN support.reads WHEN 'INSERT' THEN support.writes ELSE support.edits END;
      IF col IS NOT NULL THEN
        EXECUTE format('GRANT %s (%s) ON %s TO momo_cometto_definer',p,col,t);
      END IF;
      IF has_table_privilege(d,t,p) OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(d,t,a.attnum,p) IS DISTINCT FROM coalesce(a.attname = ANY(string_to_array(col,',')),false)
      ) THEN
        RAISE EXCEPTION 'cometto registration privilege drift: % %', t,p;
      END IF;
    END LOOP;
    IF has_table_privilege(d,t,'DELETE') IS DISTINCT FROM (support.rel = 'member_handle_alias')
       OR has_table_privilege(d,t,'TRIGGER,TRUNCATE,MAINTAIN') OR has_any_column_privilege(d,t,'REFERENCES') THEN
      RAISE EXCEPTION 'unexpected cometto registration privilege on %',t;
    END IF;
  END LOOP;

  -- Verify effective rights including inheritance and column-only grants, after all regrants.
  roles := array_append(roles,'public');
  FOREACH t IN ARRAY tables LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = t::regclass)
       IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
      RAISE EXCEPTION 'unexpected owner on %', t;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
        allowed := r = 'momo_app' AND t = tables[1] AND p IN ('SELECT','INSERT');
        IF has_table_privilege(r,t,p) IS DISTINCT FROM allowed THEN
          RAISE EXCEPTION 'cometto table privilege drift: % % %', r,t,p;
        END IF;
        CONTINUE WHEN p NOT IN ('SELECT','INSERT','UPDATE','REFERENCES');
        FOR col IN SELECT attname FROM pg_attribute WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped LOOP
          allowed := CASE
            WHEN r = 'momo_app' AND t = tables[1] THEN p IN ('SELECT','INSERT') OR (p = 'UPDATE' AND col = ANY(editable))
            WHEN r = d AND t = tables[2] THEN p = 'SELECT' OR (p = 'UPDATE' AND col = 'operation_version')
            WHEN r = d AND p = 'SELECT' THEN col IN ('workspace_id','member_id','role_version','registered_by_member_id','request_id','content_hash','retired_at')
            WHEN r = d AND p = 'INSERT' THEN col IN ('workspace_id','member_id','role_key','introduction','background_color','registered_by_member_id','request_id','content_hash')
            ELSE r = d AND p = 'UPDATE' AND col = 'role_version' END;
          IF has_column_privilege(r,t,col,p) IS DISTINCT FROM allowed THEN
            RAISE EXCEPTION 'cometto column privilege drift: % %.% %', r,t,col,p;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  FOREACH r IN ARRAY roles LOOP
    IF has_schema_privilege(r, 'momo_cometto_private', 'USAGE') IS DISTINCT FROM (r IN (d,w,'momo_app'))
       OR has_schema_privilege(r, 'momo_cometto_private', 'CREATE') THEN
      RAISE EXCEPTION 'cometto schema privilege drift: %', r;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY functions LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE oid = f::regprocedure AND proowner = d::regrole
        AND prosecdef = (proname <> 'registration_only') AND proconfig[1] = 'search_path=pg_catalog, pg_temp') THEN
      RAISE EXCEPTION 'unsafe cometto function %', f;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      allowed := r = d OR (r = 'momo_app' AND f IN (reg,op)) OR (r = w AND f IN (op,judge));
      IF has_function_privilege(r,f,'EXECUTE') IS DISTINCT FROM allowed THEN
        RAISE EXCEPTION 'cometto execute drift: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END dedicated-cometto-lockdown

-- BEGIN agent-memory-eligibility-lockdown (#8120, ADR-0196 MG4 · #8097).
DO $$
DECLARE
  f text;
  r text;
BEGIN
  FOREACH f IN ARRAY ARRAY['agent_memory_default_available(uuid)', 'agent_memory_is_dedicated(uuid,uuid)'] LOOP
    CONTINUE WHEN to_regprocedure('public.' || f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname,'momo_') OR rolname='mem_definer' LOOP
      CONTINUE WHEN r = 'momo_cometto_definer' AND f = 'agent_memory_is_dedicated(uuid,uuid)';
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      IF r IN ('momo_app','mem_definer') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO %I', f, r);
      END IF;
      IF has_function_privilege(r,'public.' || f,'EXECUTE') IS DISTINCT FROM (r IN ('momo_app','mem_definer')) THEN
        RAISE EXCEPTION 'unexpected memory eligibility function privilege: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-memory-eligibility-lockdown

-- BEGIN ai-consent-lockdown (#8177, ADR-0251 3절). 역할을 다시 만들어도 본인과 판정 함수만 읽어요.
DO $$
DECLARE
  boot text := 'public.ai_consent_start(boolean)';
  phase text := 'public.ai_consent_phase(uuid)';
  judge text := 'public.ai_consent_allows(uuid,uuid,text,integer)';
  tally text := 'public.ai_consent_answered(uuid,text[],integer[])';
  origins text := 'momo_vault_private.ai_consent_origins()';
  active_person text := 'public.ai_consent_active()';
  f text;
  r text;
  may boolean;
BEGIN
  IF to_regclass('public.ai_consent') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM PUBLIC;
  REVOKE ALL ON TABLE public.ai_consent_installation FROM momo_consent_definer;
  GRANT SELECT, UPDATE (started_at) ON public.ai_consent_installation TO momo_consent_definer;
  REVOKE ALL ON FUNCTION public.ai_consent_active() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.ai_consent_active() TO momo_consent_definer;
  REVOKE ALL ON FUNCTION momo_vault_private.ai_consent_origins() FROM PUBLIC;
  FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally] LOOP
    IF NOT EXISTS (SELECT FROM pg_proc p JOIN pg_roles o ON p.proowner = o.oid
                    WHERE p.oid = to_regprocedure(f) AND p.prosecdef AND o.rolname = 'momo_consent_definer'
                      AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)) THEN
      RAISE EXCEPTION '% 함수의 주인과 권한을 확인해 주세요', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
  REVOKE ALL ON TABLE public.ai_consent FROM momo_consent_definer;
  GRANT SELECT (workspace_id, member_id, recipient_key, allowed, notice_version)
    ON public.ai_consent TO momo_consent_definer;
  FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
    CONTINUE WHEN r = 'momo_consent_definer';
    IF pg_has_role(r, 'momo_consent_definer', 'MEMBER') THEN
      RAISE EXCEPTION '% 역할은 판정 함수의 주인이 될 수 없어요', r;
    END IF;
    -- 표 권한을 모두 거두면 그 표의 열 권한도 함께 거둬요.
    EXECUTE format('REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM %I', r);
    IF has_any_column_privilege(r, 'public.ai_consent_installation', 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_table_privilege(r, 'public.ai_consent_installation', 'DELETE, TRUNCATE, TRIGGER') THEN
      RAISE EXCEPTION '% 역할은 설치 시각 표를 직접 쓸 수 없어요', r;
    END IF;
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE (allowed, notice_version, locale, surface, decided_at)
        ON public.ai_consent TO momo_app;
    END IF;
    IF has_table_privilege(r, 'public.ai_consent', 'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(r, 'public.ai_consent', 'REFERENCES')
       OR has_column_privilege(r, 'public.ai_consent', 'member_id', 'UPDATE')
       OR has_any_column_privilege(r, 'public.ai_consent', 'SELECT, INSERT, UPDATE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION '% 역할의 허락 표 권한을 확인해 주세요', r;
    END IF;
    FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally, origins, active_person] LOOP
      CONTINUE WHEN f = origins AND r = 'momo_vault_ref_definer';
      may := r = 'momo_app' OR (f = active_person AND r = 'momo_vault_ref_definer')
          OR (f IN (judge, phase) AND r IN ('momo_worker', 'momo_helper_read', 'mem_definer'));
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION '% 역할의 % 실행 권한을 확인해 주세요', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END ai-consent-lockdown
-- BEGIN provider-key-state-lockdown (#8099, ADR-0135 증보 2027-01-02 KR). Identical in 363_provider_key_relay.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; a test compares the text between the markers.
-- 키의 차례 · 상태 · 모델 이름만 있어요. 앱 서버와 워커만 쓰고, 함수의 주인은 차례와 모델 이름만 읽어요.
DO $$
DECLARE
  t text;
  r text;
  p text;
  may boolean;
BEGIN
  IF to_regclass('public.provider_key_state') IS NULL OR to_regclass('public.provider_model_seen') IS NULL THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY ARRAY['provider_key_state', 'provider_model_seen'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
       'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'mem_definer') LOOP
      may := r IN ('momo_app', 'momo_worker');
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF may THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p)
           IS DISTINCT FROM (may AND p IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
          RAISE EXCEPTION 'unexpected % on % for %', p, t, r;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_vault_ref_definer') THEN
    REVOKE ALL ON TABLE public.provider_key_state, public.provider_model_seen FROM momo_vault_ref_definer;
    GRANT SELECT (key_id, sort_order, is_head, models, models_partial, models_read_at)
      ON public.provider_key_state TO momo_vault_ref_definer;
    GRANT SELECT (model_id) ON public.provider_model_seen TO momo_vault_ref_definer;
    -- 공간이 제 팀 키를 두었는지만 봐요.
    GRANT SELECT (workspace_id) ON public.workspace_provider_link TO momo_vault_ref_definer;
    -- 차례 함수는 같은 스키마의 주소 함수를 불러요.
    GRANT USAGE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
  END IF;
  IF to_regprocedure('momo_vault_private.provider_key_order()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION momo_vault_private.provider_key_order() FROM PUBLIC;
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
      CONTINUE WHEN r = 'momo_vault_ref_definer';
      EXECUTE format('REVOKE ALL ON FUNCTION momo_vault_private.provider_key_order() FROM %I', r);
      IF r = 'momo_app' THEN
        GRANT EXECUTE ON FUNCTION momo_vault_private.provider_key_order() TO momo_app;
      END IF;
      IF has_function_privilege(r, 'momo_vault_private.provider_key_order()', 'EXECUTE')
         IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'unexpected EXECUTE on provider_key_order() for %', r;
      END IF;
    END LOOP;
  END IF;
  IF to_regprocedure('public.team_key_models()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.team_key_models() FROM PUBLIC;
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
      CONTINUE WHEN r = 'momo_vault_ref_definer';
      may := r IN ('momo_app', 'momo_worker');
      EXECUTE format('REVOKE ALL ON FUNCTION public.team_key_models() FROM %I', r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.team_key_models() TO %I', r);
      END IF;
      IF has_function_privilege(r, 'public.team_key_models()', 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION 'unexpected EXECUTE on team_key_models() for %', r;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END provider-key-state-lockdown

-- BEGIN project-pane-lockdown (#8091, ADR-0250 D10). Only the API may use these tables.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['pane_stop', 'project_group', 'project_group_entry', 'project_pane'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_cometto_worker', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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
-- END project-pane-lockdown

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

COMMIT;