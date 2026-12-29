-- 부르지 않아도 답하는 에이전트 하나, 그리고 「물을 것」 한 줄 (#8097, ADR-0217 증보 3)
-- =============================================================================
-- 348_dm_listen.sql
--
--   dm_speaker      (공간, 대화)마다 많아야 한 줄: 부르지 않아도 답하는 에이전트. 줄이 없거나 에이전트가 비어 있으면 없다.
--                   since      지금의 에이전트를 켠 때. 그 뒤에 쓴 글만 AI 회사로 간다. 껐다 켜면 새로 찍힌다.
--                   chosen_by  마지막으로 켜거나 끈 사람.
--                   그 대화의 누구나 고르고 누구나 끈다. 바뀔 때마다 대화에 한 줄이 선다. 사람이나 그 에이전트가 since 뒤에
--                   들고 났으면 줄이 있어도 켜져 있지 않다.
--
--   dm_listen_due   (공간, 대화, 에이전트)마다 많아야 한 줄: 아무도 부르지 않은 글이 있어서 답할지 물어볼 대화. 글은 담지
--                   않는다. 물을 때가 되면 워커가 줄을 지우며 집고, 새 글이 오면 api 가 다시 만든다.
--
-- 새 표 둘뿐이라 지금 있는 표를 다시 쓰지 않는다. schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE dm_speaker (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL,
  agent_member_id  uuid,
  since            timestamptz,
  chosen_by        uuid,
  PRIMARY KEY (workspace_id, channel_id),
  CONSTRAINT dm_speaker_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT dm_speaker_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE SET NULL (agent_member_id),
  CONSTRAINT dm_speaker_chosen_by_fk FOREIGN KEY (workspace_id, chosen_by)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE SET NULL (chosen_by),
  CONSTRAINT dm_speaker_ck CHECK ((agent_member_id IS NULL) = (since IS NULL))
);

-- 복합 외래 키가 에이전트 번호를 비울 때 켠 시각도 함께 비워요.
CREATE FUNCTION dm_speaker_clear_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.since := NULL;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION dm_speaker_clear_since() FROM PUBLIC;
CREATE TRIGGER dm_speaker_clear_since BEFORE UPDATE OF agent_member_id ON dm_speaker
  FOR EACH ROW WHEN (NEW.agent_member_id IS NULL) EXECUTE FUNCTION dm_speaker_clear_since();

-- 에이전트가, 고른 사람이 공간을 떠날 때 비울 줄을 찾아간다.
CREATE INDEX dm_speaker_agent_idx ON dm_speaker (workspace_id, agent_member_id) WHERE agent_member_id IS NOT NULL;
CREATE INDEX dm_speaker_chosen_by_idx ON dm_speaker (workspace_id, chosen_by) WHERE chosen_by IS NOT NULL;

COMMENT ON TABLE dm_speaker IS
  '#8097 ADR-0217 증보 3: 두 사람이 쓰는 DM 에서 부르지 않아도 답하는 에이전트. 한 대화에 하나. 줄이 없거나 agent_member_id 가 NULL 이면 없다. 부르기 · 읽기의 권한은 이 표를 읽지 않는다.';
COMMENT ON COLUMN dm_speaker.since IS
  '지금의 에이전트를 켠 때. 이보다 앞에 쓴 글은 어느 AI 회사로도 가지 않는다. 그 뒤에 들고 난 사람이 있으면 켜져 있지 않은 것이다.';

ALTER TABLE dm_speaker ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_speaker FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON dm_speaker
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- 보내기 한 문장 안에서 고르는 창과 같은 요약 연결을 확인해요. 함수가 끝날 때 발신자 설정도 돌아와요.
CREATE FUNCTION dm_listen_has_model(sender uuid, env_link boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp SET app.member_id = ''
AS $$
DECLARE
  own_key boolean;
BEGIN
  SELECT bool_or(enabled AND revoked_at IS NULL AND use_automated_work) INTO own_key
    FROM public.workspace_provider_link WHERE workspace_id = current_setting('app.workspace_id')::uuid;
  IF own_key IS NOT NULL THEN
    RETURN own_key;
  END IF;
  PERFORM set_config('app.member_id', sender::text, true);
  RETURN COALESCE((SELECT endpoint_label <> '' FROM public.mem_summary_provider()), env_link);
END
$$;
REVOKE ALL ON FUNCTION dm_listen_has_model(uuid, boolean) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_app') THEN
    GRANT EXECUTE ON FUNCTION dm_listen_has_model(uuid, boolean) TO momo_app;
  END IF;
END
$$;

CREATE TABLE dm_listen_due (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL,
  agent_member_id  uuid NOT NULL,
  first_at         timestamptz NOT NULL,
  ask_at           timestamptz NOT NULL,
  last_message_id  uuid NOT NULL,
  PRIMARY KEY (workspace_id, channel_id, agent_member_id),
  CONSTRAINT dm_listen_due_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT dm_listen_due_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE CASCADE,
  CONSTRAINT dm_listen_due_ck CHECK (ask_at >= first_at)
);

-- 물을 때가 된 줄을 찾아간다.
CREATE INDEX dm_listen_due_ask_idx ON dm_listen_due (ask_at);
-- 에이전트가 떠날 때 지울 줄을 찾아간다.
CREATE INDEX dm_listen_due_agent_idx ON dm_listen_due (workspace_id, agent_member_id);

COMMENT ON TABLE dm_listen_due IS
  '#8097 ADR-0217 증보 3: 아무도 부르지 않은 글이 있어서 답할지 물어볼 대화. 처음 표시한 때 · 물을 때 · 마지막 글의 번호뿐이고 글은 없다. 누가 답하는지와 권한은 이 표를 읽지 않는다.';
COMMENT ON COLUMN dm_listen_due.last_message_id IS
  '표시한 마지막 글. 외래 키가 아니다: 집을 때 그 글이 없거나 지워졌으면 묻지 않는다.';

ALTER TABLE dm_listen_due ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_listen_due FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON dm_listen_due
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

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
