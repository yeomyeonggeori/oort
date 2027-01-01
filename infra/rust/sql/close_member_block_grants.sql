-- =============================================================================
-- close_member_block_grants.sql — #8175 / ADR-0241 10절: 사람 차단 표의 권한을 다시 닫는다
--
-- 언제 돌리나
--   이 표(member_block, migration 340)를 모르는 앞 판의 역할 파일이 340 위에서 돈 뒤에. 역할 파일은 있는 표 전부에 권한을 준
--   다음 아는 표만 좁힌다. 역할 파일은 배포할 때마다 도니까, 앞 판을 다시 배포했으면 이것도 다시 돌린다.
--   이 표를 아는 판의 역할 파일은 같은 블록으로 스스로 닫는다. 그 판에서는 돌릴 일이 없다.
--
-- 어떻게 돌리나
--   슈퍼유저 접속으로. 앞 판의 나무에는 이 파일이 없으니 이것이 든 판의 태그에서 꺼낸다(docs/RELEASING.md 1.5절):
--     psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f infra/rust/sql/close_member_block_grants.sql
--   끝에 열 역할의 권한을 스스로 맞춰 본다. 하나라도 다르면 오류로 멈추고 아무것도 바꾸지 않는다. 여러 번 돌려도 같다.
--
-- 표식 사이는 두 역할 파일의 블록과 글자까지 같다. 블록을 고치는 칸은 여기도 함께 고친다(momo-db의 member_block_pg가 견준다).
-- =============================================================================
BEGIN;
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
COMMIT;
