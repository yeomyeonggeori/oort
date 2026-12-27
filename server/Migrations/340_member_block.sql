-- 사람 차단: 본인만 읽는 줄 하나와, 1:1의 문이 묻는 참 · 거짓 하나 (#8175, ADR-0241 D6 · 5절의 ②).
--
-- 불변식:
--   * 누가 누구를 차단했는지는 차단한 본인만 읽어요. 관리자 · 상대 · 다른 역할에게는 줄도 수도 없어요.
--   * 글을 넣는 역할 셋은 dm_blocked로 「이 DM이 차단 때문에 막혔는지」만 알아요. 누가 했는지는 돌려주지 않고, 떠남과 멈춤은 서버의
--     dm_unavailable이 더해서 봐요.
--   * 차단의 답이 간 뒤 그 둘의 방에 들어가는 새 글은 0이에요. 넣는 쪽은 두 사람 짝의 잠금을 나눠 쥔 다음에 줄을 읽고, 차단하는 쪽은 같은
--     잠금을 혼자 쥔 다음에 줄을 넣어요. 방이 아니라 짝의 잠금이라, 방금 열린 1:1과 방금 둘만 남은 그룹도 걸려요.
--   * 공간 값이 비거나 다르면 「안 막힘」이 아니라 오류예요.
--   * 차단한 사람이 공간을 떠나면 줄이 지워지고, 차단된 사람이 떠나면 남아요. 자기 자신과 에이전트는 차단하지 못해요.
--   * schema_v0.sql과 지난 migration은 고치지 않아요.
--
-- 새 표 하나뿐이라 있는 표를 다시 쓰지 않아요. 외래 키 때문에 workspace · workspace_membership · member의 쓰기를 잠깐 막아요.

SET LOCAL lock_timeout = '5s';

-- ---- 1. 표 ------------------------------------------------------------------------------------------------
CREATE TABLE public.member_block (
  workspace_id  uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  blocker_id    uuid NOT NULL,
  blocked_id    uuid NOT NULL,
  blocked_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, blocker_id, blocked_id),
  CONSTRAINT member_block_not_self_ck CHECK (blocker_id <> blocked_id),
  CONSTRAINT member_block_blocker_fk FOREIGN KEY (workspace_id, blocker_id)
    REFERENCES public.workspace_membership (workspace_id, member_id) ON DELETE CASCADE,
  CONSTRAINT member_block_blocked_fk FOREIGN KEY (workspace_id, blocked_id)
    REFERENCES public.member (workspace_id, id) ON DELETE CASCADE
);
-- 멤버의 줄이 지워질 때 지울 줄을 찾아요. 문은 두 방향 모두 기본 키로 찾아요.
CREATE INDEX member_block_blocked_idx ON public.member_block (workspace_id, blocked_id);

COMMENT ON TABLE public.member_block IS
  'ADR-0241 D6 (#8175): who a person does not want to hear from, in this workspace. Read by that person only. Gone when they leave the workspace; kept when the other one leaves.';

-- ---- 2. 함수의 역할 ------------------------------------------------------------------------------------------
-- 표의 정책은 요청자를 봐요. 막힌 쪽이 보낼 때도 줄이 보여야 하니까, 함수의 역할에는 공간으로만 거르는 정책과 읽는 열을 따로 줘요. 이것을 빠뜨리면
-- 차단된 사람에게는 문이 열려 있어요.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_block_definer') THEN
    CREATE ROLE momo_block_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_block_definer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

GRANT USAGE ON SCHEMA public TO momo_block_definer;
GRANT SELECT (workspace_id, blocker_id, blocked_id) ON public.member_block TO momo_block_definer;
GRANT SELECT (id, workspace_id, kind) ON public.channel TO momo_block_definer;
GRANT SELECT (workspace_id, channel_id, member_id, left_at) ON public.membership TO momo_block_definer;
GRANT SELECT (id, workspace_id, kind, status, deleted_at) ON public.member TO momo_block_definer;
GRANT SELECT (workspace_id, member_id, owner_human_id, registered_by_member_id, classification, classification_status)
  ON public.agent TO momo_block_definer;
GRANT SELECT (workspace_id, agent_member_id, confirmed_by, created_by) ON public.hosted_agent_connection TO momo_block_definer;

ALTER TABLE public.member_block ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_block FORCE ROW LEVEL SECURITY;
CREATE POLICY member_block_owner ON public.member_block
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND blocker_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND blocker_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  );
CREATE POLICY member_block_functions ON public.member_block FOR SELECT TO momo_block_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 3. 함수 ------------------------------------------------------------------------------------------------
CREATE SCHEMA momo_block_private;
REVOKE ALL ON SCHEMA momo_block_private FROM PUBLIC;
GRANT USAGE ON SCHEMA momo_block_private TO momo_block_definer;

-- 두 사람 짝의 잠금 번호. 누가 먼저 적혀도 같아요. 안에서만 불러요.
CREATE FUNCTION momo_block_private.pair_key(p_workspace_id uuid, p_one uuid, p_other uuid)
RETURNS bigint
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT hashtextextended('momo.member_pair:' || p_workspace_id::text || ':' || least(p_one, p_other)::text || ':' || greatest(p_one, p_other)::text, 0)
$$;

-- 줄을 넣기 전에 둘 다 사람인지 보고, 짝의 잠금을 혼자 쥐어요. 이미 넣고 있던 글이 끝나기를 기다렸다가 넣는다는 뜻이에요. 트리거라서 줄을 넣는
-- 어느 길도 이 잠금을 빠뜨리지 못해요.
CREATE FUNCTION momo_block_private.member_block_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (SELECT count(*) FROM public.member AS m
       WHERE m.workspace_id = NEW.workspace_id AND m.id IN (NEW.blocker_id, NEW.blocked_id) AND m.kind = 'human') <> 2 THEN
    RAISE EXCEPTION 'a row here names two people of this workspace (ADR-0241 D6)' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(momo_block_private.pair_key(NEW.workspace_id, NEW.blocker_id, NEW.blocked_id));
  RETURN NEW;
END $$;

CREATE TRIGGER member_block_guard
  BEFORE INSERT OR UPDATE ON public.member_block
  FOR EACH ROW EXECUTE FUNCTION momo_block_private.member_block_guard();

-- 이 DM이 차단 때문에 막혔나. 직접 앉은 활성 사람만 세요.
--   둘         그 둘 가운데 어느 쪽이든 상대를 차단했으면 막혀요. 함께 앉은 에이전트는 안 봐요
--   나 하나     나와, 앉은 개인 에이전트의 활성인 주인 가운데 한 사람이라도 차단 관계면 막혀요. 개인인지 아직 안 정해진 에이전트는 주인으로 보이는
--              사람(주인 · 등록한 사람 · 바깥 연결을 만들거나 확인한 사람)을 모두 봐요. 팀 에이전트의 주인은 안 봐요
--   그 밖       안 막혀요
-- 짝의 잠금을 나눠 쥐는 문장과 줄을 읽는 문장이 따로이고 VOLATILE이에요. 하나로 합치거나 STABLE로 두면 기다린 뒤에도 기다리기 전의 줄을 읽어요.
-- REPEATABLE READ에서도 같아서 거절해요. 부르는 쪽은 channel_seq를 쓸 거래면 그 줄을 먼저 잠가요.
CREATE FUNCTION momo_block_private.dm_blocked(p_workspace_id uuid, p_channel_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_people uuid[];
  v_others uuid[];
  v_other  uuid;
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'this question is asked inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'this question needs READ COMMITTED: it reads again after it waited' USING ERRCODE = 'invalid_transaction_state';
  END IF;

  SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}') INTO v_people
    FROM public.channel AS c
    JOIN public.membership AS s ON s.workspace_id = c.workspace_id AND s.channel_id = c.id AND s.left_at IS NULL
    JOIN public.member AS m ON m.workspace_id = s.workspace_id AND m.id = s.member_id
   WHERE c.workspace_id = p_workspace_id AND c.id = p_channel_id AND c.kind = 'dm'
     AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL;

  IF cardinality(v_people) = 2 THEN
    v_others := v_people[2:2];
  ELSIF cardinality(v_people) = 1 THEN
    SELECT coalesce(array_agg(DISTINCT o.id ORDER BY o.id), '{}') INTO v_others
      FROM public.membership AS s
      JOIN public.member AS m ON m.workspace_id = s.workspace_id AND m.id = s.member_id
      JOIN public.agent AS a ON a.workspace_id = m.workspace_id AND a.member_id = m.id
     CROSS JOIN LATERAL (
             SELECT a.owner_human_id WHERE a.classification = 'personal' OR a.classification_status = 'pending'
              UNION ALL
             SELECT a.registered_by_member_id WHERE a.classification_status = 'pending'
              UNION ALL
             SELECT unnest(ARRAY[h.confirmed_by, h.created_by])
               FROM public.hosted_agent_connection AS h
              WHERE h.workspace_id = a.workspace_id AND h.agent_member_id = a.member_id AND a.classification_status = 'pending'
           ) AS behind(person_id)
      JOIN public.member AS o ON o.workspace_id = a.workspace_id AND o.id = behind.person_id
     WHERE s.workspace_id = p_workspace_id AND s.channel_id = p_channel_id AND s.left_at IS NULL
       AND m.kind = 'agent' AND m.status <> 'deleted' AND m.deleted_at IS NULL
       AND o.kind = 'human' AND o.status = 'active' AND o.deleted_at IS NULL AND o.id <> v_people[1];
  ELSE
    RETURN false;
  END IF;

  FOREACH v_other IN ARRAY v_others LOOP
    PERFORM pg_advisory_xact_lock_shared(momo_block_private.pair_key(p_workspace_id, v_people[1], v_other));
  END LOOP;
  RETURN EXISTS (
    SELECT 1 FROM public.member_block AS b
     WHERE b.workspace_id = p_workspace_id
       AND ((b.blocker_id = v_people[1] AND b.blocked_id = ANY (v_others))
            OR (b.blocker_id = ANY (v_others) AND b.blocked_id = v_people[1])));
END $$;

-- 이 사람이 고른 사람들 가운데 누구와든 차단 관계인가. 그룹을 만들기 바로 앞에 만드는 사람으로 물어요. 누구인지는 돌려주지 않아요. 고른 사람끼리의
-- 차단은 안 봐요. 거절하면 만드는 사람이 알게 돼요. 새 글의 약속은 dm_blocked가 지켜서 여기서는 잠그지 않아요.
CREATE FUNCTION momo_block_private.blocked_with_any(p_workspace_id uuid, p_member_id uuid, p_others uuid[])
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
  RETURN EXISTS (
    SELECT 1 FROM public.member_block AS b
     WHERE b.workspace_id = p_workspace_id
       AND ((b.blocker_id = p_member_id AND b.blocked_id = ANY (p_others))
            OR (b.blocker_id = ANY (p_others) AND b.blocked_id = p_member_id)));
END $$;

COMMENT ON FUNCTION momo_block_private.dm_blocked(uuid, uuid) IS
  'ADR-0241 D6 (#8175): may the people of this DM not talk to each other because of a row in member_block. Yes or no, never who. Holds the pair''s lock (shared) until the transaction ends.';
COMMENT ON FUNCTION momo_block_private.blocked_with_any(uuid, uuid, uuid[]) IS
  'ADR-0241 D6 (#8175): is there a row in member_block between this person and any of the others, either way. Yes or no, never who.';

-- 주인을 바꾸려면 잠깐 스키마의 CREATE가 있어야 해요.
GRANT CREATE ON SCHEMA momo_block_private TO momo_block_definer;
ALTER FUNCTION momo_block_private.pair_key(uuid, uuid, uuid) OWNER TO momo_block_definer;
ALTER FUNCTION momo_block_private.member_block_guard() OWNER TO momo_block_definer;
ALTER FUNCTION momo_block_private.dm_blocked(uuid, uuid) OWNER TO momo_block_definer;
ALTER FUNCTION momo_block_private.blocked_with_any(uuid, uuid, uuid[]) OWNER TO momo_block_definer;
REVOKE CREATE ON SCHEMA momo_block_private FROM momo_block_definer;

-- ---- 4. 역할 열이 무엇을 만지나 ------------------------------------------------------------------------------
-- BEGIN member-block-lockdown (#8175; ADR-0241 section 5). Identical in 340_member_block.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. Who keeps away from whom is told to nobody but the
-- person who said so, and the BYPASSRLS roles skip RLS, so what each of the ten runtime roles may do is written here in full.
-- momo_app reads, adds and removes a person's own rows under a policy that binds them, and never rewrites one. The three roles
-- that write messages ask one question about one room and get yes or no; only momo_app asks the one before a group is made.
-- The functions belong to a NOLOGIN NOBYPASSRLS role that reads the ids of the pairs of one workspace. dm_blocked must stay
-- VOLATILE: only then does it read again after it waited. Idempotent and order-proof (a pass before the table, a function or
-- the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is
-- written here.
DO $$
DECLARE
  asked_by_writers text := 'momo_block_private.dm_blocked(uuid, uuid)';
  asked_by_app text := 'momo_block_private.blocked_with_any(uuid, uuid, uuid[])';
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
  IF EXISTS (SELECT 1 FROM pg_proc q WHERE q.oid = to_regprocedure(asked_by_writers) AND q.provolatile <> 'v') THEN
    RAISE EXCEPTION '% must be VOLATILE: it reads after it waited for a lock', asked_by_writers;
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
      may := CASE f WHEN asked_by_writers THEN r IN ('momo_app', 'momo_worker', 'momo_notifier')
                    WHEN asked_by_app THEN r = 'momo_app'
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
