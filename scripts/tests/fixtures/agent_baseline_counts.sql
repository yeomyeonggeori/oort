-- Known sample for scripts/tests/test_agent_baseline_counts.sh (#8053).
-- Loaded into a disposable database that has the real migrations, with the real triggers on.
-- Times are relative to now(), so hand-computed durations hold on any day. Every free-text column
-- the tool could touch carries the word CANARY; the test proves it never comes out.
\set ON_ERROR_STOP on
BEGIN;
-- The seed workspace (migration 002) stays: on a real instance the first owner lives in it, so it counts.

CREATE TEMP SEQUENCE fx_seq;
CREATE FUNCTION pg_temp.u(label text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT md5('8053:' || label)::uuid $$;

CREATE FUNCTION pg_temp.add_member(p text, p_ws text, p_kind member_kind, p_at timestamptz, p_hosted boolean DEFAULT false)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO member (id, workspace_id, kind, status, display_name, handle, created_at)
  VALUES (pg_temp.u(p), pg_temp.u(p_ws), p_kind, 'active', 'CANARY_NAME ' || p, 'canary-handle-' || p, p_at);
  INSERT INTO human (member_id, workspace_id, email)
  SELECT pg_temp.u(p), pg_temp.u(p_ws), 'canary-' || p || '@example.test' WHERE p_kind = 'human';
  INSERT INTO agent (member_id, workspace_id, model, base_url, config)
  SELECT pg_temp.u(p), pg_temp.u(p_ws),
         CASE WHEN p_hosted THEN 'hosted-agent' ELSE 'CANARY_MODEL' END,
         CASE WHEN p_hosted THEN 'https://hosted-agent.invalid/disabled' ELSE 'https://canary.example.test/v1' END,
         CASE WHEN p_hosted THEN '{"execution_mode":"hosted_dial_in"}'::jsonb ELSE '{}'::jsonb END
   WHERE p_kind = 'agent';
$$;

-- Everyone of a workspace sits in its one channel.
CREATE FUNCTION pg_temp.add_channel(p text, p_ws text, p_kind channel_kind, p_members text[])
RETURNS void LANGUAGE sql AS $$
  INSERT INTO channel (id, workspace_id, kind, name, dm_key)
  VALUES (pg_temp.u(p), pg_temp.u(p_ws), p_kind, CASE WHEN p_kind <> 'dm' THEN 'canary-channel-' || p END,
          CASE WHEN p_kind = 'dm' THEN 'canary-dm-' || p END);
  INSERT INTO membership (workspace_id, channel_id, member_id)
  SELECT pg_temp.u(p_ws), pg_temp.u(p), pg_temp.u(m) FROM unnest(p_members) m
  ON CONFLICT DO NOTHING;
$$;

CREATE FUNCTION pg_temp.say(p text, p_ch text, p_by text, p_at timestamptz, p_root text DEFAULT NULL,
                            p_reply text DEFAULT NULL, p_run text DEFAULT NULL, p_props jsonb DEFAULT '{"note":"CANARY_PROPS"}')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props, root_id, reply_to_id, run_id, created_at)
  SELECT pg_temp.u(p), c.workspace_id, c.id, nextval('fx_seq'), 0, pg_temp.u(p_by), 'text', 'CANARY_BODY ' || p, p_props,
         pg_temp.u(p_root), pg_temp.u(p_reply), pg_temp.u(p_run), p_at
    FROM channel c WHERE c.id = pg_temp.u(p_ch);
$$;

-- One run. p_took NULL = still running. p_key is the idempotency key the server writes for the trigger.
CREATE FUNCTION pg_temp.add_run(p text, p_ch text, p_agent text, p_trigger text, p_key text, p_at timestamptz,
                                p_status run_status, p_took interval, p_evidence boolean DEFAULT false,
                                p_input jsonb DEFAULT '{}', p_parent text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, status, input,
                         output, error, idempotency_key, created_at, started_at, finished_at)
  SELECT pg_temp.u(p), c.workspace_id, pg_temp.u(p_agent), c.id, pg_temp.u(p_trigger), pg_temp.u(p_parent), p_status,
         '{"prompt":"CANARY_PROMPT"}'::jsonb || p_input,
         CASE WHEN p_evidence THEN '{"artifacts":{"prUrl":"https://canary.example.test/pull/1"}}'::jsonb
              ELSE '{"artifacts":{},"text":"CANARY_OUTPUT"}'::jsonb END,
         '{"reason":"CANARY_ERROR"}', p_key, p_at, p_at, p_at + p_took
    FROM channel c WHERE c.id = pg_temp.u(p_ch);
$$;

-- A person calls an agent: the message and its run at the same moment.
CREATE FUNCTION pg_temp.ask(p text, p_ch text, p_by text, p_agent text, p_at timestamptz, p_status run_status, p_took interval,
                            p_evidence boolean DEFAULT false, p_root text DEFAULT NULL, p_kind text DEFAULT 'mention',
                            p_input jsonb DEFAULT '{}')
RETURNS void LANGUAGE sql AS $$
  SELECT pg_temp.say('ask-' || p, p_ch, p_by, p_at, p_root);
  SELECT pg_temp.add_run(p, p_ch, p_agent, 'ask-' || p, upper(p_kind) || ':' || p, p_at, p_status, p_took, p_evidence, p_input);
  UPDATE agent_run SET idempotency_key = p_kind || ':' || upper(pg_temp.u('ask-' || p)::text) || ':' || upper(pg_temp.u(p_agent)::text)
   WHERE id = pg_temp.u(p);
$$;

CREATE FUNCTION pg_temp.stage(p_run text, p_at timestamptz) RETURNS void LANGUAGE sql AS $$
  INSERT INTO agent_run_event (workspace_id, run_id, kind, stage, created_at)
  SELECT workspace_id, id, 'stage', 'CANARY_STAGE', p_at FROM agent_run WHERE id = pg_temp.u(p_run);
$$;

CREATE FUNCTION pg_temp.approve(p_run text, p_type text, p_at timestamptz, p_status approval_status,
                                p_by text DEFAULT NULL, p_decided timestamptz DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, payload, status, decided_by, decided_at,
                        decision_reason, created_at)
  SELECT workspace_id, id, channel_id, agent_member_id, p_type, '{"note":"CANARY_PAYLOAD"}', p_status, pg_temp.u(p_by), p_decided,
         'CANARY_REASON', p_at FROM agent_run WHERE id = pg_temp.u(p_run);
$$;

-- Steps are seconds after the previous one's absolute base (created_at); NULL = never reached.
CREATE FUNCTION pg_temp.connect(p text, p_agent text, p_by text, p_at timestamptz, p_mode text,
                                p_detected int, p_confirmed int, p_proved int)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, auth_mode, detected_at, detected_by, detected_client_name,
                                       confirmed_by, confirmed_at, proved_at, proved_by, created_by, created_at, pairing_expires_at)
  SELECT pg_temp.u(p), a.workspace_id, a.member_id, 'expired', p_mode,
         p_at + make_interval(secs => p_detected), a.member_id, 'CANARY_CLIENT',
         CASE WHEN p_confirmed IS NOT NULL THEN pg_temp.u(p_by) END, p_at + make_interval(secs => p_confirmed),
         p_at + make_interval(secs => p_proved), CASE WHEN p_proved IS NOT NULL THEN a.member_id END, pg_temp.u(p_by), p_at,
         p_at + CASE p_mode WHEN 'oauth' THEN interval '1 hour' ELSE interval '15 minutes' END
    FROM agent a WHERE a.member_id = pg_temp.u(p_agent);
$$;

CREATE FUNCTION pg_temp.audit_connection(p text, p_action text, p_at timestamptz) RETURNS void LANGUAGE sql AS $$
  INSERT INTO audit_log (workspace_id, action, target_type, target_id, detail, created_at)
  SELECT workspace_id, p_action, 'hosted_agent_connection', id, '{"note":"CANARY_AUDIT"}', p_at
    FROM hosted_agent_connection WHERE id = pg_temp.u(p);
$$;

-- ---- workspaces and people ---------------------------------------------------------------------
-- w1: 70 days old, two people work together. w2: 35 days old, one call. w4: two hours old. w3: deleted, must not count.
INSERT INTO workspace (id, slug, name, deleted_at)
SELECT pg_temp.u(w), 'canary-' || w, 'CANARY_WORKSPACE ' || w, CASE WHEN w = 'w3' THEN now() END
  FROM unnest(ARRAY['w1', 'w2', 'w3', 'w4']) w;
SELECT pg_temp.add_member('h1', 'w1', 'human', now() - interval '70 days'),
       pg_temp.add_member('h2', 'w1', 'human', now() - interval '69 days 23 hours'),
       pg_temp.add_member('h3', 'w2', 'human', now() - interval '35 days'),
       pg_temp.add_member('h5', 'w3', 'human', now() - interval '35 days'),
       pg_temp.add_member('h6', 'w4', 'human', now() - interval '2 hours');
SELECT pg_temp.add_member('a' || n, 'w1', 'agent', now() - interval '70 days', true) FROM generate_series(1, 8) n;
SELECT pg_temp.add_member('m1', 'w1', 'agent', now() - interval '70 days'),
       pg_temp.add_member('m2', 'w2', 'agent', now() - interval '35 days'),
       pg_temp.add_member('a9', 'w3', 'agent', now() - interval '35 days', true);
SELECT pg_temp.add_channel('ch1', 'w1', 'public', ARRAY['h1', 'h2', 'm1', 'a1', 'a2', 'a8']),
       pg_temp.add_channel('dm1', 'w1', 'dm', ARRAY['h1', 'a2']),
       pg_temp.add_channel('ch2', 'w2', 'public', ARRAY['h3', 'm2']),
       pg_temp.add_channel('ch3', 'w3', 'public', ARRAY['h5', 'a9']);

-- ---- connections ---------------------------------------------------------------------------------
SELECT pg_temp.connect('c1', 'a1', 'h1', now() - interval '10 days', 'static_bearer', 120, 180, 300),
       pg_temp.connect('c2', 'a2', 'h1', now() - interval '9 days', 'oauth', 60, 60, 70),
       pg_temp.connect('c3', 'a3', 'h1', now() - interval '8 days', 'static_bearer', NULL, NULL, NULL),
       pg_temp.connect('c4', 'a4', 'h1', now() - interval '7 days', 'static_bearer', 30, NULL, NULL),
       pg_temp.connect('c5', 'a5', 'h1', now() - interval '6 days', 'static_bearer', 30, 90, NULL),
       pg_temp.connect('c6', 'a6', 'h1', now() - interval '5 days', 'static_bearer', 30, 60, 90),
       pg_temp.connect('c7', 'a7', 'h1', now() - interval '10 minutes', 'static_bearer', NULL, NULL, NULL),
       pg_temp.connect('c8', 'a8', 'h1', now() - interval '60 days', 'static_bearer', 10, 20, 30),
       pg_temp.connect('c9', 'a9', 'h5', now() - interval '6 days', 'static_bearer', 1, 2, 3);
-- c3 was issued again 20 minutes in: the server only moves the deadline
UPDATE hosted_agent_connection SET pairing_expires_at = pairing_expires_at + interval '20 minutes' WHERE id = pg_temp.u('c3');
SELECT pg_temp.audit_connection('c6', 'hosted_agent.connection.disconnect_started', now() - interval '5 days' + interval '2 hours 90 seconds');
INSERT INTO hosted_agent_doorbell (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_at, registered_by)
VALUES (pg_temp.u('w1'), pg_temp.u('c1'), 'https://canary.example.test/bell', decode(repeat('00', 32), 'hex'), 'CANARY_MASK',
        now() - interval '10 days' + interval '5 minutes', pg_temp.u('h1'));
-- A sentence the server wrote in the agent's name comes 30 seconds before the agent's own first text.
SELECT pg_temp.say('c1-notice', 'ch1', 'a1', now() - interval '10 days' + interval '330 seconds', NULL, NULL, NULL,
                   '{"subscription_notice":"CANARY_NOTICE"}');
SELECT pg_temp.say('c1-first', 'ch1', 'a1', now() - interval '10 days' + interval '360 seconds');
SELECT pg_temp.say('c2-first', 'ch1', 'a2', now() - interval '9 days' + interval '1 hour');              -- exactly one hour: inside
SELECT pg_temp.say('c8-first', 'ch1', 'a8', now() - interval '60 days' + interval '1 hour 1 second');    -- one second past: outside

-- ---- calls inside the window ---------------------------------------------------------------------
-- r1: stage 5s, answer 40s, done 50s with a link, read 100s after the end
SELECT pg_temp.ask('r1', 'ch1', 'h1', 'a1', now() - interval '9 days', 'succeeded', '50 seconds', true);
SELECT pg_temp.stage('r1', now() - interval '9 days' + interval '5 seconds');
SELECT pg_temp.say('r1-ans', 'ch1', 'a1', now() - interval '9 days' + interval '40 seconds', 'ask-r1', 'ask-r1', 'r1');
-- r2: nothing until the answer at 70s, done 90s, never read
SELECT pg_temp.ask('r2', 'ch1', 'h2', 'a2', now() - interval '8 days', 'succeeded', '90 seconds');
SELECT pg_temp.say('r2-ans', 'ch1', 'a2', now() - interval '8 days' + interval '70 seconds', 'ask-r2', 'ask-r2', 'r2');
-- r3: a short reply from a server-run agent, read 30 hours later
SELECT pg_temp.ask('r3', 'ch1', 'h1', 'm1', now() - interval '7 days', 'succeeded', '9 seconds');
SELECT pg_temp.say('r3-ans', 'ch1', 'm1', now() - interval '7 days' + interval '8 seconds', 'ask-r3', 'ask-r3', 'r3');
UPDATE agent_run SET output = '{"stages":["CANARY_STAGE"]}' WHERE id = pg_temp.u('r3');  -- a stage without a time still makes it a job
-- r4: asks at 20s, another person approves at 80s, next stage at 110s, done 200s with a link; asked again an hour later (r5)
SELECT pg_temp.ask('r4', 'ch1', 'h1', 'a1', now() - interval '6 days', 'succeeded', '200 seconds', true);
SELECT pg_temp.approve('r4', 'tool_call', now() - interval '6 days' + interval '20 seconds', 'approved', 'h2',
                       now() - interval '6 days' + interval '80 seconds');
SELECT pg_temp.stage('r4', now() - interval '6 days' + interval '110 seconds');
SELECT pg_temp.say('r4-ans', 'ch1', 'a1', now() - interval '6 days' + interval '200 seconds', 'ask-r4', 'ask-r4', 'r4');
-- r5: the answer carries no run mark (the port's plain write tool) and still belongs to the run
SELECT pg_temp.ask('r5', 'ch1', 'h1', 'a1', now() - interval '6 days' + interval '200 seconds 1 hour', 'succeeded', '5 seconds', false, 'ask-r4');
SELECT pg_temp.say('r5-ans', 'ch1', 'a1', now() - interval '6 days' + interval '204 seconds 1 hour', 'ask-r4');
-- r6: asked again after 30s (r7, stopped after 30s) and only then a stage at 50s; failed after 300s
SELECT pg_temp.ask('r6', 'ch1', 'h1', 'a1', now() - interval '3 days', 'failed', '300 seconds');
SELECT pg_temp.ask('r7', 'ch1', 'h1', 'a1', now() - interval '3 days' + interval '30 seconds', 'cancelled', '30 seconds', false, 'ask-r6');
SELECT pg_temp.stage('r6', now() - interval '3 days' + interval '50 seconds');
-- r8: still running for two hours, nothing shown
SELECT pg_temp.ask('r8', 'ch1', 'h1', 'a2', now() - interval '2 hours', 'running', NULL);
-- r9: a work request (no message), a question at 600s that expired, timed out after an hour
SELECT pg_temp.add_run('r9', 'ch1', 'a1', NULL, 'work:' || upper(pg_temp.u('ch1')::text) || ':' || upper(pg_temp.u('h2')::text) || ':'
                       || upper(pg_temp.u('a1')::text) || ':' || upper(pg_temp.u('r9-client')::text),
                       now() - interval '49 hours', 'timed_out', '1 hour', false, '{"type":"work","title":"CANARY_TITLE"}');
SELECT pg_temp.approve('r9', 'workspace_action', now() - interval '49 hours' + interval '600 seconds', 'expired', NULL, now() - interval '48 hours');
SELECT pg_temp.approve('r9', 'CANARY_ACTION', now() - interval '49 hours' + interval '700 seconds', 'cancelled', NULL, now() - interval '48 hours');
-- r18: a proposal at 10s; the approval at 30s ends the run in the same moment
SELECT pg_temp.ask('r18', 'ch1', 'h1', 'a1', now() - interval '4 days', 'succeeded', '30 seconds');
SELECT pg_temp.approve('r18', 'workspace_action', now() - interval '4 days' + interval '10 seconds', 'approved', 'h1',
                       now() - interval '4 days' + interval '30 seconds');
-- r20: a 1:1 conversation, the answer has neither run mark nor thread; its inbox row is gone
SELECT pg_temp.ask('r20', 'dm1', 'h1', 'a2', now() - interval '12 hours', 'succeeded', '4 seconds');
SELECT pg_temp.say('r20-ans', 'dm1', 'a2', now() - interval '12 hours' + interval '3 seconds');
DELETE FROM inbox_item WHERE message_id = pg_temp.u('r20-ans');

-- ---- runs that are not calls ---------------------------------------------------------------------
-- held: the server raised the consent card together with the run
SELECT pg_temp.ask('r10', 'ch1', 'h1', 'a2', now() - interval '30 minutes', 'awaiting_approval', NULL, false, NULL, 'mention', '{"hold":"channel_grant"}');
SELECT pg_temp.approve('r10', 'workspace_action', now() - interval '30 minutes', 'pending');
SELECT pg_temp.ask('r11', 'ch1', 'h1', 'a1', now() - interval '1 day', 'succeeded', '5 seconds', false, 'c1-first', 'thread_reply');
SELECT pg_temp.add_run('r12', 'ch1', 'a2', 'r1-ans', 'mention:sub', now() - interval '9 days' + interval '45 seconds', 'succeeded', '5 seconds',
                       false, '{}', 'r1');
SELECT pg_temp.ask('r13', 'ch1', 'm1', 'a1', now() - interval '5 days', 'succeeded', '5 seconds', false, NULL, 'signal');
SELECT pg_temp.add_run('r14', 'ch1', 'm1', NULL, 'welcome:x', now() - interval '5 days', 'succeeded', '5 seconds');
SELECT pg_temp.add_run('r15', 'ch1', 'a1', NULL, 'agent_initiated:x', now() - interval '5 days', 'cancelled', '600 seconds', false, '{"hold":"agent_initiated"}');
SELECT pg_temp.approve('r15', 'workspace_action', now() - interval '5 days', 'rejected', 'h1', now() - interval '5 days' + interval '600 seconds');
SELECT pg_temp.ask('r16', 'ch1', 'm1', 'a1', now() - interval '5 days', 'succeeded', '5 seconds');  -- an agent wrote the mention

-- ---- the first weeks of the teams (outside the window) ---------------------------------------------
SELECT pg_temp.ask('t1', 'ch1', 'h1', 'm1', now() - interval '69 days 12 hours', 'succeeded', '30 seconds');
SELECT pg_temp.approve('t1', 'tool_call', now() - interval '69 days 12 hours', 'approved', 'h2', now() - interval '69 days 11 hours');
SELECT pg_temp.ask('t2', 'ch1', 'h1', 'm1', now() - interval '48 days 12 hours', 'succeeded', '30 seconds');
SELECT pg_temp.ask('t3', 'ch1', 'h2', 'm1', now() - interval '48 days 11 hours', 'succeeded', '30 seconds', false, 'ask-t2');  -- the other person takes over
SELECT pg_temp.ask('t4', 'ch1', 'h1', 'm1', now() - interval '46 days 12 hours', 'succeeded', '30 seconds');
SELECT pg_temp.approve('t4', 'tool_call', now() - interval '46 days 12 hours', 'approved', 'h2', now() - interval '46 days 11 hours');
SELECT pg_temp.ask('t5', 'ch2', 'h3', 'm2', now() - interval '34 days', 'succeeded', '30 seconds');

-- ---- a deleted workspace: every row here would change the numbers if it counted --------------------
SELECT pg_temp.ask('x1', 'ch3', 'h5', 'a9', now() - interval '5 days', 'succeeded', '7 seconds', true);
SELECT pg_temp.say('x1-ans', 'ch3', 'a9', now() - interval '5 days' + interval '6 seconds', 'ask-x1', 'ask-x1', 'x1');
SELECT pg_temp.approve('x1', 'question', now() - interval '5 days' + interval '1 second', 'approved', 'h5', now() - interval '5 days' + interval '2 seconds');

UPDATE inbox_item SET read_at = now() - interval '9 days' + interval '150 seconds'
 WHERE message_id = pg_temp.u('r1-ans') AND member_id = pg_temp.u('h1');
UPDATE inbox_item SET read_at = now() - interval '7 days' + interval '9 seconds 30 hours'
 WHERE message_id = pg_temp.u('r3-ans') AND member_id = pg_temp.u('h1');

-- A fixed text the server wrote in a person's name asks for nobody (the mark exists from migration 256 on).
\if :with_server_template
SELECT pg_temp.ask('r17', 'ch1', 'h1', 'a1', now() - interval '5 days', 'succeeded', '5 seconds');
UPDATE message SET sent_via = 'server_template' WHERE id = pg_temp.u('ask-r17');
\endif
COMMIT;
