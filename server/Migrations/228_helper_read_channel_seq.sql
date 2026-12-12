-- helper read channel_seq
-- =============================================================================
-- helper_read_channel_seq — #6870 (ADR-0221 증보 2026-12-11 D8-a)
--
-- 팀 AI 읽기 도구는 사람 검색 함수(momo_messaging::search_messages)를
-- `SET LOCAL ROLE momo_helper_read`로 부른다. 그 검색은 빈 그룹 DM을 만든 사람 밖에서
-- 숨기려고 channel_seq.last_readable_seq를 읽는다(ADR-0221 D8). 138이 이 역할에 준 표
-- 목록에 channel_seq가 없어 팀 AI의 글 찾기가 permission denied로 막혀 있었다(닫힌 쪽 실패).
--
-- 바꾸는 것: momo_helper_read 에 channel_seq 의 열 셋(channel_id, workspace_id,
-- last_readable_seq)만 SELECT 로 준다.
--
-- 불변식:
--   * last_seq 는 주지 않는다. 표 단위 권한 · 쓰기(INSERT/UPDATE/DELETE/TRUNCATE/
--     REFERENCES/TRIGGER)는 0이다.
--   * channel_seq 의 RLS(ENABLE · FORCE)와 ws_isolation 정책은 그대로다. 이 역할은
--     NOBYPASSRLS 라 자기 공간(app.workspace_id)의 행만 읽는다.
--   * 다른 역할의 권한은 건드리지 않는다. 새 표 · 새 역할 · 새 BYPASSRLS 역할은 0개다.
--   * 아래 helper-read-channel-seq 블록은 두 역할 SQL 파일과 글자 그대로 같다.
--   * schema_v0.sql 과 기존 migration 은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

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
