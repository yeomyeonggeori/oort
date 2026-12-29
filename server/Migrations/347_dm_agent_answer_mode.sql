-- 둘이 쓰는 대화에서 에이전트가 언제 답하는지: 대화 × 에이전트마다 한 줄 (#8097, ADR-0217 증보 2026-12-28)
-- =============================================================================
-- 347_dm_agent_answer_mode.sql
--
--   dm_agent_answer_mode   (공간, 대화, 에이전트)마다 많아야 한 줄. 줄이 없으면 처음 값(follow_up)이다.
--                          follow_up    이름으로 부르거나, 에이전트의 글을 인용하거나, 그 답에 이어 쓰면 답한다.
--                          called_only  부를 때만 답한다(@ 와 이름).
--
-- 앉은 활성 사람이 둘 이하인 DM 에서만 읽는다. 사람이 셋 이상인 대화와 채널은 줄이 있어도 언제나 부를 때만 답한다.
-- 누가 바꿨는지는 담지 않는다. 대화의 시스템 줄과 감사에 있다. 에이전트가 공간을 떠나면(workspace_membership 의 줄이
-- 지워지면) 줄도 지워진다.
--
-- 새 표 하나뿐이라 지금 있는 표를 다시 쓰지 않는다. schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE dm_agent_answer_mode (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL,
  agent_member_id  uuid NOT NULL,
  mode             text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, agent_member_id),
  CONSTRAINT dm_agent_answer_mode_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT dm_agent_answer_mode_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES workspace_membership (workspace_id, member_id) ON DELETE CASCADE,
  CONSTRAINT dm_agent_answer_mode_ck CHECK (mode IN ('follow_up', 'called_only'))
);

-- 에이전트가 떠날 때 지울 줄을 찾아간다.
CREATE INDEX dm_agent_answer_mode_agent_idx ON dm_agent_answer_mode (workspace_id, agent_member_id);

COMMENT ON TABLE dm_agent_answer_mode IS
  '#8097 ADR-0217 증보 2026-12-28: 앉은 활성 사람이 둘 이하인 DM 에서 에이전트가 이어 쓴 글에도 답하는지. 줄이 없으면 follow_up. 부르기 · 읽기의 권한은 이 표를 읽지 않는다.';

ALTER TABLE dm_agent_answer_mode ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_agent_answer_mode FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON dm_agent_answer_mode
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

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
