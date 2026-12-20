-- 관리형 워커가 모델 문맥을 만들기 직전에 저장된 채널 읽기 단계를 읽는 정의자 함수 하나와 역할 잠금 (#7023)
-- =============================================================================
-- server/Migrations/*_agent_channel_read_floor_worker.sql — #7023 (ADR-0229 D1-5 · D3 ·
-- 검증 표 「접근 회수·기록」)
--
-- 서버 안 관리형 워커(momo_worker, BYPASSRLS)는 agent_channel_read_grant 표에 권한이 0이다
-- (agent-channel-read-grant-lockdown). 그래서 워커가 모델에 넘기는 대화 문맥은 저장된 읽기
-- 단계를 따르지 못했다. 이 migration은 표 권한을 주지 않고, 한 자리(공간 × 채널 × 에이전트)의
-- 단계만 돌려주는 정의자 함수 하나를 더한다.
--
-- 불변식:
--   * 함수는 SECURITY DEFINER · STABLE · search_path = pg_catalog, public, pg_temp(고정)이다.
--   * 부르는 거래의 app.workspace_id가 p_workspace_id와 같아야 한다. 다르거나 비어 있으면
--     42501로 거절한다(빈 결과는 「단계 없음」으로 읽히므로 조용히 비우지 않는다).
--   * 모든 조회는 workspace_id = p_workspace_id로 묶여 다른 공간의 행을 읽지 못한다. 소유자가
--     FORCE RLS를 받는 역할이면 ws_isolation이 같은 값으로 한 번 더 막는다.
--   * 돌려주는 값은 살아 있는 단계 · 승인 시각 · 회수 기록 유무뿐이다(승인한 사람 · 행 id 없음).
--   * EXECUTE는 momo_worker에만 있다. PUBLIC과 다른 실행 역할은 0이고, momo_worker의 표 권한은
--     계속 0이다(agent-channel-read-floor-worker-lockdown 블록이 강제한다).
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 새 표 · 새 역할 · 새 BYPASSRLS 역할 0개.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.agent_channel_read_floor_for_worker(
  p_workspace_id uuid,
  p_channel_id uuid,
  p_agent_member_id uuid
)
RETURNS TABLE (live_tier text, live_approved_at timestamptz, has_revoked boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR pg_catalog.current_setting('app.workspace_id', true) IS DISTINCT FROM p_workspace_id::text THEN
    RAISE EXCEPTION
      'agent_channel_read_floor_for_worker requires app.workspace_id = %',
      p_workspace_id
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT g.tier,
         g.approved_at,
         EXISTS (
           SELECT 1
             FROM public.agent_channel_read_grant r
            WHERE r.workspace_id = p_workspace_id
              AND r.channel_id = p_channel_id
              AND r.agent_member_id = p_agent_member_id
              AND r.revoked_at IS NOT NULL
         )
    FROM (SELECT 1) AS one
    LEFT JOIN public.agent_channel_read_grant g
      ON g.workspace_id = p_workspace_id
     AND g.channel_id = p_channel_id
     AND g.agent_member_id = p_agent_member_id
     AND g.revoked_at IS NULL;
END $$;

COMMENT ON FUNCTION public.agent_channel_read_floor_for_worker(uuid, uuid, uuid) IS
  '#7023 ADR-0229 D3: 관리형 워커가 한 자리(공간 × 채널 × 에이전트)의 살아 있는 읽기 단계 · 승인 시각 · 회수 기록 유무만 읽는 정의자 함수. app.workspace_id가 p_workspace_id와 같아야 한다. EXECUTE는 momo_worker에만.';

REVOKE ALL ON FUNCTION public.agent_channel_read_floor_for_worker(uuid, uuid, uuid) FROM PUBLIC;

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
