-- 차단한 사람을 알림과 부르기에서 빼는 물음 (#8175, ADR-0241 D6 · 5절의 `blocked_among`).
--
-- 불변식:
--   * 누가 누구를 차단했는지는 여전히 차단한 본인만 읽어요. 여기서 나가는 것은 「지금 알리거나 부르려는 사람들 가운데 뺄 사람」뿐이고, 묻는 쪽은
--     서버예요. 상대에게 보이는 답 · 방의 통로 · 감사에 이 값을 싣지 않아요.
--   * 글마다 견주는 사람은 넷이에요: 쓴 사람, 쓴 것이 개인 에이전트면 그 주인, 출처 줄에 적힌 부탁한 사람, 에이전트의 실행을 처음 요청한 사람.
--     팀 에이전트의 주인은 안 봐요. 서버가 모르면 빼지 않아요.
--   * 공간 값이 비거나 다르면 「아무도 안 뺌」이 아니라 오류예요.
--   * 잠금을 쥐지 않아요. 1:1의 문(dm_blocked)과 달리, 차단하는 순간과 겹친 알림 하나는 갈 수 있어요.
--   * schema_v0.sql과 지난 migration은 고치지 않아요.
--
-- 새 표는 없어요. 열 하나와 그것을 지키는 트리거(1절), 함수 셋, 그 함수의 역할이 읽을 열뿐이에요.

SET LOCAL lock_timeout = '5s';

-- ---- 1. 도구로 올린 글이 어느 실행의 것인가 -------------------------------------------------------------------------
-- 에이전트가 확인된 일감 표를 들고 도구로 올린 글에만 있어요. 그 글은 run_id가 비어 있고(자동 답을 세는 쪽이 그 열을 봐요, ADR-0226 D2), 부탁받은
-- 자리에 올렸거나 부탁한 사람을 적지 않은 실행이면 출처 줄도 없어요. 그러면 누가 시킨 글인지 알 길이 없어서 차단한 사람이 시킨 글이 나를 울려요.
-- 서버 안에서 「처음 요청한 사람」을 찾을 때만 읽어요. 답 · 방의 통로 · 감사에 싣지 않고, run_id와 출처 줄의 뜻은 그대로예요.
-- 외래 키는 두지 않아요. 실행이 없어졌으면 first_person이 모른다고 답하고, 모르면 빼지 않아요.
ALTER TABLE public.message ADD COLUMN posted_in_run_id uuid;
COMMENT ON COLUMN public.message.posted_in_run_id IS
  'ADR-0241 D6 (#8175): 도구로 올린 글이면 올린 실행(서버가 확인한 것). 서버 안에서만 쓰고 답에 싣지 않아요. run_id와 달라요. 올리는 거래에서 한 번만 적어요.';

-- 이 값이 바뀌면 누구의 알림에서 뺄지가 바뀌어요. message에는 실행 역할 넷이 모두 쓸 수 있어서, 표 권한이 아니라 이 트리거가 지켜요.
--   * 적는 것은 momo_app뿐이에요(표의 주인과 그 역할을 가진 쪽은 시험과 되살리기에 써요). 다른 실행 역할은 42501이에요.
--   * 글을 올리는 거래에서 한 번만 적어요(created_at의 기본값은 거래가 시작한 때예요). 적힌 값은 바꾸거나 비우지 못해요.
--   * 같은 공간에 정말 있는, 그 글을 쓴 에이전트의 실행이어야 해요.
-- 부르는 쪽의 권한으로 돌아요. 보통 글은 이 열을 적지 않아서 함수가 한 번도 안 돌아요.
CREATE FUNCTION public.message_posted_in_run_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user <> 'momo_app'
     AND NOT pg_has_role(current_user, (SELECT c.relowner FROM pg_class AS c WHERE c.oid = TG_RELID), 'MEMBER') THEN
    RAISE EXCEPTION 'only the api says which run posted a message' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.posted_in_run_id IS NOT NULL OR OLD.created_at <> transaction_timestamp()) THEN
    RAISE EXCEPTION 'which run posted a message is written once, when it is posted' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.agent_run AS r
                  WHERE r.workspace_id = NEW.workspace_id AND r.id = NEW.posted_in_run_id
                    AND r.agent_member_id = NEW.author_member_id) THEN
    RAISE EXCEPTION 'the run that posted a message is one of its author in the same workspace' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.message_posted_in_run_guard() FROM PUBLIC;

CREATE TRIGGER message_posted_in_run_insert_guard
  BEFORE INSERT ON public.message
  FOR EACH ROW WHEN (NEW.posted_in_run_id IS NOT NULL)
  EXECUTE FUNCTION public.message_posted_in_run_guard();
CREATE TRIGGER message_posted_in_run_update_guard
  BEFORE UPDATE OF posted_in_run_id ON public.message
  FOR EACH ROW WHEN (OLD.posted_in_run_id IS DISTINCT FROM NEW.posted_in_run_id)
  EXECUTE FUNCTION public.message_posted_in_run_guard();

-- ---- 2. 함수의 역할이 읽는 열 ----------------------------------------------------------------------------------
-- 번호와 닫힌 낱말뿐이고 본문은 없어요.
GRANT SELECT (id, workspace_id, channel_id, author_member_id, run_id, posted_in_run_id, sent_via) ON public.message TO momo_block_definer;
GRANT SELECT (workspace_id, message_id, role, on_behalf_of_member_id) ON public.message_ref TO momo_block_definer;
-- message의 읽기 정책(대화 나가기의 바닥)이 이 열을 봐요. 아래 두 함수는 읽는 사람을 비우고 읽지만, 권한은 정책의 글에 적힌 대로 있어야 해요.
GRANT SELECT (history_from_seq) ON public.membership TO momo_block_definer;
GRANT SELECT (id, workspace_id, parent_run_id, channel_id, agent_member_id, trigger_message_id, requested_by_member_id, idempotency_key)
  ON public.agent_run TO momo_block_definer;

-- ---- 3. 함수 ------------------------------------------------------------------------------------------------
-- 글을 읽는 두 함수는 그동안 `app.requester_member_id`와 `app.agent_member_id`를 비워요. 읽는 사람마다 다른 바닥과 경계가 쪽을 가리면, 같은 글의
-- 답이 묻는 사람에 따라 달라져요. 함수가 끝나면 앞 값으로 돌아가요.
-- 이 실행을 처음 요청한 사람. 사람이 아니거나 서버가 모르면 NULL이에요. 표는 momo-agent의 first_person.rs(`judge_root`)와 같고, 시험이 부름의
-- 종류마다 둘을 견줘요. 뿌리까지 올라가는 걸음의 끝(4)도 같아요. 실행의 답에 시킨 사람 번호를 실을 때도 이것을 불러요. 차단은 안 봐요.
CREATE FUNCTION momo_block_private.first_person(p_workspace_id uuid, p_run_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET app.requester_member_id = ''
SET app.agent_member_id = ''
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'this question is asked inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN (
  WITH RECURSIVE chain AS (
    SELECT r.id, r.parent_run_id, 0 AS hop FROM public.agent_run AS r
     WHERE r.workspace_id = p_workspace_id AND r.id = p_run_id
    UNION ALL
    SELECT p.id, p.parent_run_id, c.hop + 1 FROM chain AS c
      JOIN public.agent_run AS p ON p.workspace_id = p_workspace_id AND p.id = c.parent_run_id
     WHERE c.hop < 4
  ), root AS (
    SELECT r.channel_id, r.agent_member_id, r.trigger_message_id, r.requested_by_member_id,
           string_to_array(lower(r.idempotency_key), ':') AS key
      FROM chain AS c JOIN public.agent_run AS r ON r.workspace_id = p_workspace_id AND r.id = c.id
     WHERE c.parent_run_id IS NULL
  ), asked AS (
    SELECT t.author_member_id AS person
      FROM root AS r
      JOIN public.message AS t ON t.workspace_id = p_workspace_id AND t.id = r.trigger_message_id AND t.channel_id = r.channel_id
     WHERE cardinality(r.key) = 3 AND r.key[1] IN ('mention', 'thread_reply')
       AND r.key[2] = r.trigger_message_id::text AND r.key[3] = r.agent_member_id::text
       AND (t.sent_via IS NULL OR t.sent_via = 'dev')
     UNION ALL
    SELECT CASE WHEN r.key[3] ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN r.key[3]::uuid END
      FROM root AS r
     WHERE cardinality(r.key) = 5 AND r.key[1] = 'work'
       AND r.key[2] = r.channel_id::text AND r.key[4] = r.agent_member_id::text
       AND (r.requested_by_member_id IS NULL OR r.requested_by_member_id::text = r.key[3])
  )
  SELECT m.id FROM asked AS a
    JOIN public.member AS m ON m.workspace_id = p_workspace_id AND m.id = a.person AND m.kind = 'human');
END $$;

-- 이 사람들(p_candidates) 가운데 이 글들의 쪽을 차단한 사람과, 그 글. 글이 없는 부름(작업 요청 · 맡기기 · 앉히기)은 부른 사람(p_asked_by)만 받고
-- message_id가 비어 나와요. 개인 에이전트의 주인 하나를 후보로 주면 「주인이 부른 사람을 차단했나」가 돼요.
-- shown은 그 사람이 글에 드러나 있나예요: 쓴 사람 · 개인 에이전트의 주인 · 출처 줄에 적힌 사람이면 참이고, 실행을 거슬러 올라가서만 안 사람이면
-- 거짓이에요. 알림 · 받은함 · 부르기 수는 둘 다 빼고, 글을 가리는 미리 보기는 참인 것만 가려요(D5).
-- 차단한 사람이 후보에 없으면 거기서 끝나요. 실행을 거슬러 오르는 값은 그다음에만 들어요.
CREATE FUNCTION momo_block_private.blocked_among(
  p_workspace_id uuid, p_candidates uuid[], p_message_ids uuid[], p_asked_by uuid DEFAULT NULL)
RETURNS TABLE (blocker_id uuid, message_id uuid, shown boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET app.requester_member_id = ''
SET app.agent_member_id = ''
AS $$
#variable_conflict use_column
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'this question is asked inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.member_block AS b
                  WHERE b.workspace_id = p_workspace_id AND b.blocker_id = ANY (p_candidates)) THEN
    RETURN;
  END IF;
  RETURN QUERY
    WITH said AS MATERIALIZED (
      SELECT m.id, m.author_member_id, COALESCE(m.run_id, m.posted_in_run_id) AS run_id, w.kind = 'agent' AS by_agent
        FROM public.message AS m
        JOIN public.member AS w ON w.workspace_id = m.workspace_id AND w.id = m.author_member_id
       WHERE m.workspace_id = p_workspace_id AND m.id = ANY (p_message_ids)
    ), side AS (
      SELECT s.id AS message_id, s.author_member_id AS person_id, true AS shown FROM said AS s
       UNION ALL
      SELECT s.id, a.owner_human_id, true FROM said AS s
        JOIN public.agent AS a ON a.workspace_id = p_workspace_id AND a.member_id = s.author_member_id
       WHERE s.by_agent AND a.classification = 'personal'
       UNION ALL
      SELECT s.id, o.on_behalf_of_member_id, true FROM said AS s
        JOIN public.message_ref AS o ON o.workspace_id = p_workspace_id AND o.message_id = s.id AND o.role = 'origin'
       WHERE s.by_agent
       UNION ALL
      SELECT s.id, momo_block_private.first_person(p_workspace_id, s.run_id), false FROM said AS s
       WHERE s.by_agent AND s.run_id IS NOT NULL
       UNION ALL
      SELECT NULL::uuid, p_asked_by, true WHERE p_asked_by IS NOT NULL
    )
    SELECT b.blocker_id, side.message_id, bool_or(side.shown)
      FROM side
      JOIN public.member_block AS b
        ON b.workspace_id = p_workspace_id AND b.blocked_id = side.person_id AND b.blocker_id = ANY (p_candidates)
     GROUP BY b.blocker_id, side.message_id;
END $$;

-- 이 사람이 누구라도 차단했나. 받은함과 다시 세기는 이것을 한 번 묻고, 아니면 글마다 묻지 않아요.
CREATE FUNCTION momo_block_private.has_blocks(p_workspace_id uuid, p_member_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'this question is asked inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.member_block AS b
                  WHERE b.workspace_id = p_workspace_id AND b.blocker_id = p_member_id);
END $$;

COMMENT ON FUNCTION momo_block_private.blocked_among(uuid, uuid[], uuid[], uuid) IS
  'ADR-0241 D6 (#8175): 알리거나 부르려는 사람들 가운데 그 글의 쪽(쓴 사람, 개인 에이전트의 주인, 부탁한 사람, 처음 요청한 사람)이나 부른 사람을 차단한 사람. 서버가 뺄 때만 쓰고 답에 싣지 않아요.';
COMMENT ON FUNCTION momo_block_private.has_blocks(uuid, uuid) IS
  'ADR-0241 D6 (#8175): 이 사람의 차단 목록에 줄이 있나. 참 · 거짓만.';

-- 주인을 바꾸려면 잠깐 스키마의 CREATE가 있어야 해요.
GRANT CREATE ON SCHEMA momo_block_private TO momo_block_definer;
ALTER FUNCTION momo_block_private.first_person(uuid, uuid) OWNER TO momo_block_definer;
ALTER FUNCTION momo_block_private.blocked_among(uuid, uuid[], uuid[], uuid) OWNER TO momo_block_definer;
ALTER FUNCTION momo_block_private.has_blocks(uuid, uuid) OWNER TO momo_block_definer;
REVOKE CREATE ON SCHEMA momo_block_private FROM momo_block_definer;

-- ---- 4. 역할 열이 무엇을 만지나 ------------------------------------------------------------------------------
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
