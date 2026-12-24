-- 앱이 꺼진 수와 쓴 횟수 — 하루치 숫자 표, 받은 묶음 표, 정의자 함수 셋 (#8174, ADR-0238 D3 · D5 · D6).
--
-- 불변식:
--   * 두 표 어느 줄에도 보낸 사람 · 기기 · 워크스페이스를 알 수 있는 칸이 없어요. 설치의 표라 workspace_id도 RLS도 없고,
--     momo-db의 NON_TENANT_TABLES에 까닭과 함께 올려요.
--   * 로그인하는 역할은 누구도(momo_app 포함) 두 표를 직접 읽거나 쓰거나 지우지 못해요. momo_app이 아래 함수 셋만 불러요.
--   * 더하기는 묶음 번호와 숫자가 거래 하나예요. 한 줄이라도 틀리면 아무것도 안 남고, 이미 받은 묶음은 다시 더하지 않아요.
--   * 지우기가 하루 한 번 두 표를 통째로 새로 써요. 줄에 남는 거래 번호(xmin)를 같은 때의 로그인 줄과 맞춰 보낸 사람을
--     되짚지 못하게요. 마지막으로 지운 뒤에 온 것에는 다음 지우기까지 번호가 남아요(ADR-0238 6절).
--   * 날짜는 모두 UTC예요. 부르는 세션의 TimeZone에 따라 답이 달라지는 것(CURRENT_DATE · date_trunc)을 쓰지 않아요.

SET LOCAL lock_timeout = '5s';

CREATE TABLE public.app_run_daily (
  surface       text   NOT NULL,
  app_version   text   NOT NULL,
  build         text   NOT NULL,
  day           date   NOT NULL,
  sessions      bigint NOT NULL,
  crashed       bigint NOT NULL,
  ended_unknown bigint NOT NULL,
  screen_lost   bigint NOT NULL,
  PRIMARY KEY (surface, app_version, build, day),
  CONSTRAINT app_run_daily_surface_ck CHECK (surface IN ('ios', 'macos')),
  -- 숫자와 점만, 또는 서버만 쓰는 『그 밖의 판』 한 줄.
  CONSTRAINT app_run_daily_version_ck CHECK (
    (app_version ~ '^[0-9]+(\.[0-9]+)*$' AND length(app_version) <= 32
      AND build ~ '^[0-9]+(\.[0-9]+)*$' AND length(build) <= 32)
    OR (app_version = 'other' AND build = 'other')
  ),
  CONSTRAINT app_run_daily_counts_ck CHECK (
    -- 쓴 횟수가 0인 줄은 없어요. 숫자 없이 『그 밖의 판』 줄만 만들어 그 주를 못 쓰게 하지 못하게요.
    sessions > 0 AND crashed >= 0 AND ended_unknown >= 0 AND screen_lost >= 0
    AND crashed + ended_unknown + screen_lost <= sessions
  )
);

CREATE TABLE public.app_run_batch (
  batch       uuid PRIMARY KEY,
  received_on date NOT NULL,
  -- UUIDv4만. 만든 때가 드러나는 꼴(v1 · v6 · v7)은 받지 않아요.
  CONSTRAINT app_run_batch_v4_ck CHECK (batch::text ~ '^.{14}4.{4}[89ab]')
);

COMMENT ON TABLE public.app_run_daily IS
  'ADR-0238 D6 (#8174): installation-wide counts per (surface, version, build, UTC day). No sender, device or workspace. No role that logs in holds a table privilege.';
COMMENT ON TABLE public.app_run_batch IS
  'ADR-0238 D6 (#8174): batch ids already counted and the UTC day they arrived, so that a resend is not counted twice. Kept 30 days.';

-- ---- 함수의 주인: 이 두 표만 만지는, 로그인하지 않는 역할 (308번과 같은 꼴) -----------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app_runs_definer') THEN
    CREATE ROLE momo_app_runs_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_app_runs_definer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

GRANT USAGE ON SCHEMA public TO momo_app_runs_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.app_run_daily TO momo_app_runs_definer;
GRANT SELECT, INSERT, DELETE ON TABLE public.app_run_batch TO momo_app_runs_definer;

CREATE SCHEMA momo_app_runs_private;
REVOKE ALL ON SCHEMA momo_app_runs_private FROM PUBLIC;

-- 더하기. 누가 보냈는지는 받지 않고, 그 사람에게 오늘 남은 몫(쓴 횟수 · 새 판)만 받아요. 셈은 서버의 메모리에 있어요.
--   added            더했어요. new_versions는 이번에 처음 생긴 판의 수예요
--   already_received 이미 받은 묶음이라 더하지 않았어요 (내용이 달라도 같아요)
--   over_sessions    남은 쓴 횟수를 넘어서 아무것도 안 했어요
CREATE FUNCTION momo_app_runs_private.add_app_runs(
  p_batch uuid, p_lines jsonb, p_sessions_left integer, p_new_versions_left integer
)
RETURNS TABLE (outcome text, new_versions integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  today date := (now() AT TIME ZONE 'UTC')::date;
  sessions_left integer := least(greatest(coalesce(p_sessions_left, 0), 0), 200);
  versions_left integer := least(greatest(coalesce(p_new_versions_left, 0), 0), 3);
  total bigint := 0;
  admitted integer := 0;
  l record;
BEGIN
  IF (p_batch::text ~ '^.{14}4.{4}[89ab]') IS NOT TRUE THEN
    RAISE EXCEPTION 'app run batch must be a UUIDv4' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 14 THEN
    RAISE EXCEPTION 'app run batch must have 1 to 14 lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR l IN
    SELECT x.* FROM jsonb_array_elements(p_lines) AS e(line),
      jsonb_to_record(e.line) AS x(day date, surface text, app_version text, build text,
                                   sessions integer, crashed integer, ended_unknown integer, screen_lost integer)
  LOOP
    -- 빈 칸(NULL)이 하나라도 있으면 전체가 TRUE가 아니라 거절이에요.
    IF (l.day BETWEEN today - 14 AND today + 1
        AND l.surface IN ('ios', 'macos')
        AND l.app_version ~ '^[0-9]+(\.[0-9]+)*$' AND length(l.app_version) <= 32
        AND l.build ~ '^[0-9]+(\.[0-9]+)*$' AND length(l.build) <= 32
        AND l.sessions BETWEEN 1 AND 200
        AND l.crashed >= 0 AND l.ended_unknown >= 0 AND l.screen_lost >= 0
        AND l.crashed::bigint + l.ended_unknown + l.screen_lost <= l.sessions) IS NOT TRUE THEN
      RAISE EXCEPTION 'app run line is out of range' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    total := total + l.sessions;
  END LOOP;
  IF total > 200 THEN
    RAISE EXCEPTION 'app run batch adds up to more than 200 sessions' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 한 번에 하나씩. 겹친 두 요청이 같은 판을 둘 다 「새 판」으로 세지 않게요.
  PERFORM pg_advisory_xact_lock(hashtextextended('momo.app_runs.add', 0));

  IF EXISTS (SELECT 1 FROM public.app_run_batch b WHERE b.batch = p_batch) THEN
    RETURN QUERY SELECT 'already_received'::text, 0;
    RETURN;
  END IF;
  IF total > sessions_left THEN
    RETURN QUERY SELECT 'over_sessions'::text, 0;
    RETURN;
  END IF;
  INSERT INTO public.app_run_batch (batch, received_on) VALUES (p_batch, today);

  FOR l IN
    SELECT x.*, x.app_version AS as_version, x.build AS as_build
      FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS e(line, ord),
        jsonb_to_record(e.line) AS x(day date, surface text, app_version text, build text,
                                     sessions integer, crashed integer, ended_unknown integer, screen_lost integer)
     ORDER BY e.ord
  LOOP
    -- 새 판은 표면 · 판 · 빌드가 어느 날짜로도 표에 없는 것이에요. 날짜로는 세지 않아요.
    IF NOT EXISTS (SELECT 1 FROM public.app_run_daily d
                    WHERE d.surface = l.surface AND d.app_version = l.app_version AND d.build = l.build) THEN
      IF admitted < versions_left THEN
        admitted := admitted + 1;
      ELSE
        l.as_version := 'other';
        l.as_build := 'other';
      END IF;
    END IF;
    INSERT INTO public.app_run_daily AS d
      (surface, app_version, build, day, sessions, crashed, ended_unknown, screen_lost)
    VALUES
      (l.surface, l.as_version, l.as_build, l.day, l.sessions, l.crashed, l.ended_unknown, l.screen_lost)
    ON CONFLICT (surface, app_version, build, day) DO UPDATE
      SET sessions = d.sessions + EXCLUDED.sessions,
          crashed = d.crashed + EXCLUDED.crashed,
          ended_unknown = d.ended_unknown + EXCLUDED.ended_unknown,
          screen_lost = d.screen_lost + EXCLUDED.screen_lost;
  END LOOP;

  RETURN QUERY SELECT 'added'::text, admitted;
END $$;

COMMENT ON FUNCTION momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer) IS
  'ADR-0238 D6 add (#8174): one batch in one transaction, counted once. Takes what is left of the sender''s daily share, never who the sender is.';

-- 합치기. 끝난 주 하나(UTC 월요일 ~ 일요일)의 합만 줘요. 하루씩 밀어 두 번 읽고 빼는 길을 여기서도 막아요.
CREATE FUNCTION momo_app_runs_private.sum_app_runs_week(p_from date, p_to date)
RETURNS TABLE (surface text, app_version text, build text,
               sessions bigint, crashed bigint, ended_unknown bigint, screen_lost bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (extract(isodow FROM p_from) = 1
      AND p_to = p_from + 6
      AND p_to < (now() AT TIME ZONE 'UTC')::date) IS NOT TRUE THEN
    RAISE EXCEPTION 'app runs are read one finished UTC week at a time, Monday to Sunday'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT d.surface, d.app_version, d.build,
           sum(d.sessions)::bigint, sum(d.crashed)::bigint, sum(d.ended_unknown)::bigint, sum(d.screen_lost)::bigint
      FROM public.app_run_daily AS d
     WHERE d.day BETWEEN p_from AND p_to
     GROUP BY d.surface, d.app_version, d.build
     ORDER BY d.surface, (d.app_version = 'other'), d.app_version, d.build;
END $$;

COMMENT ON FUNCTION momo_app_runs_private.sum_app_runs_week(date, date) IS
  'ADR-0238 D5 read (#8174): sums of one finished UTC week per (surface, version, build). Any other period is refused here too.';

-- 지우기. 기간을 받지 않아요. 끝난 지 90일이 넘은 주를 주째로, 받은 지 30일이 넘은 묶음을 지워요.
-- 그다음 남은 줄을 거래 하나로 모두 빼고 다시 넣어요. PostgreSQL은 줄마다 그 줄을 쓴 거래의 번호를 남겨서, 앱이 열릴 때
-- 함께 써지는 로그인 줄과 번호를 맞추면 보낸 사람이 드러나요. 다시 넣으면 번호가 지우기의 것 하나가 되고, 키 차례로
-- 넣어서 줄이 놓인 자리에서도 온 차례가 없어져요. UPDATE로 고쳐 쓰면 자리의 차례가 남고 권한도 하나 더 있어야 해요.
-- 앱은 지난날의 몫을 오늘 보내니 날짜로 고르지 않고 두 표를 모두 새로 써요.
CREATE FUNCTION momo_app_runs_private.purge_app_runs()
RETURNS TABLE (daily_rows bigint, batches bigint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  today date := (now() AT TIME ZONE 'UTC')::date;
  -- 90일 전이 든 주의 월요일. 그 앞의 주들은 모두 일요일이 90일보다 더 지났어요. 주의 가운데를 자르지 않아요.
  keep_from date := (today - 90) - (extract(isodow FROM today - 90)::integer - 1);
BEGIN
  -- 더하기와 같은 잠금을 먼저 잡아요. 같은 줄들을 서로 다른 차례로 만지다 교착에 빠지지 않게요.
  PERFORM pg_advisory_xact_lock(hashtextextended('momo.app_runs.add', 0));
  DELETE FROM public.app_run_daily AS d WHERE d.day < keep_from;
  GET DIAGNOSTICS daily_rows = ROW_COUNT;
  DELETE FROM public.app_run_batch AS b WHERE b.received_on < today - 30;
  GET DIAGNOSTICS batches = ROW_COUNT;

  WITH kept AS (
    DELETE FROM public.app_run_daily AS d
    RETURNING d.surface, d.app_version, d.build, d.day, d.sessions, d.crashed, d.ended_unknown, d.screen_lost
  )
  INSERT INTO public.app_run_daily
    (surface, app_version, build, day, sessions, crashed, ended_unknown, screen_lost)
  SELECT k.surface, k.app_version, k.build, k.day, k.sessions, k.crashed, k.ended_unknown, k.screen_lost
    FROM kept AS k ORDER BY k.surface, k.app_version, k.build, k.day;
  WITH kept AS (DELETE FROM public.app_run_batch AS b RETURNING b.batch, b.received_on)
  INSERT INTO public.app_run_batch (batch, received_on)
  SELECT k.batch, k.received_on FROM kept AS k ORDER BY k.batch;
  RETURN NEXT;
END $$;

COMMENT ON FUNCTION momo_app_runs_private.purge_app_runs() IS
  'ADR-0238 D6 purge (#8174): whole weeks that ended more than 90 days ago and batch ids older than 30 days. Then writes what is left anew in one transaction, so that no row keeps the transaction id of the send that wrote it. Takes no period.';

GRANT CREATE ON SCHEMA momo_app_runs_private TO momo_app_runs_definer;
ALTER FUNCTION momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer) OWNER TO momo_app_runs_definer;
ALTER FUNCTION momo_app_runs_private.sum_app_runs_week(date, date) OWNER TO momo_app_runs_definer;
ALTER FUNCTION momo_app_runs_private.purge_app_runs() OWNER TO momo_app_runs_definer;
REVOKE CREATE ON SCHEMA momo_app_runs_private FROM momo_app_runs_definer;
REVOKE ALL ON FUNCTION momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION momo_app_runs_private.sum_app_runs_week(date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION momo_app_runs_private.purge_app_runs() FROM PUBLIC;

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
