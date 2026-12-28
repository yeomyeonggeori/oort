-- 요약에 쓸 AI를 아무도 고르지 않았을 때에도, 팀 기억 고지가 글이 실제로 가는 곳을 말해요 (#8097, ADR-0196 증보 2026-12-28).
--
--   mem_summary_provider()                  팀원이 읽는 고지가 부르는 함수예요. 반환 열 둘 · 소유자 · 실행 권한은 110번 그대로고, 돌려주는
--                                           줄만 요약 워커가 쓰는 차례로 바꿔요: 고른 summary 줄 → 코메토의 team_agent 줄 → 서버의 팀 연결.
--                                           0줄은 「저장된 팀 연결이 없다」예요. 그때 서버 환경의 연결을 보는 것은 API예요.
--   momo_vault_private.team_link_origin()   서버의 팀 연결이 가는 곳을 scheme://host로만 말해요. 부르는 곳은 위 함수 하나예요.
--
-- 불변식:
--   * 팀원의 거래에서 app.provider_link_admin을 켜지 않아요(ADR-0196 D9). mem_definer는 provider_link의 열을 여전히 하나도 못 읽어요. 그 표는
--     참조 열만 읽는 momo_vault_ref_definer(212번)가 읽고, 계정 · 포트 · 경로 · 쿼리는 DB 밖으로 나가지 않아요. 그 역할에 더하는 것은 「자리
--     표시 키인가」를 적은 참 · 거짓 열(238번) 하나예요.
--   * 회사는 모두에게, 코메토의 줄(team_agent)이 답할 때의 모델은 이 공간의 주인 · 관리자에게만 말해요(ADR-0229 D-3과 같은 경계). 고른 summary
--     줄의 모델은 전처럼 모두에게 보여요.
--   * 고른 줄의 연결이 그 뒤에 바뀌었어도 다음 줄로 넘어가지 않아요. 워커는 그 줄에서 멈추고, 고지는 지금처럼 저장된 이름을 말해요.
--   * 로그인하는 역할의 권한은 그대로예요. 새 표 · 새 역할도 없어요. schema_v0.sql과 지난 migration은 고치지 않아요.
SET LOCAL lock_timeout = '5s';

-- ---- 1. 서버의 팀 연결이 가는 곳 -------------------------------------------------------------------------------
GRANT SELECT (bearer_unsafe) ON public.provider_link TO momo_vault_ref_definer;

-- NULL: 저장된 연결이 없거나 주소가 비었어요. 빈 글: 연결은 있는데 그 키나 주소로는 부를 수 없어요. 가린 상태를 적기 전에 봉인한 키는 알 수
-- 없으니 부를 수 있다고 봐요. 안 가는 곳을 말하는 것보다 가는 곳을 숨기는 것이 나빠요.
CREATE FUNCTION momo_vault_private.team_link_origin()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN p.bearer_unsafe OR at.part IS NULL THEN ''
           ELSE pg_catalog.lower(at.part[1] || '://' || at.part[2])
         END
    FROM public.provider_link p
   CROSS JOIN LATERAL (
         SELECT pg_catalog.regexp_match(
                  pg_catalog.btrim(p.base_url),
                  '^(https?)://(?:[^/?#]*@)?(\[[0-9A-Fa-f:.]+\]|[^:/?#@%\[\][:space:]]+)(?::[0-9]{1,5})?(?:[/?#]|$)',
                  'i')
       ) AS at (part)
   WHERE p.id
     AND pg_catalog.btrim(p.base_url) <> ''
$$;

COMMENT ON FUNCTION momo_vault_private.team_link_origin() IS
  '#8097 ADR-0196 증보 2026-12-28: 서버의 팀 연결(provider_link)이 가는 곳, scheme://host만. NULL = 저장된 연결 없음, 빈 글 = 부를 수 없는 연결. mem_summary_provider()만 부른다.';

-- 만들 때 PUBLIC에 저절로 붙는 실행 권한을 걷어요. 이 스키마는 momo_app도 볼 수 있어요. mem_definer는 로그인하지 않고 속한 역할도 없어서, 부르는
-- 길은 부른 사람을 확인하는 mem_summary_provider()뿐이에요.
REVOKE ALL ON FUNCTION momo_vault_private.team_link_origin() FROM PUBLIC;
GRANT USAGE ON SCHEMA momo_vault_private TO mem_definer;
GRANT EXECUTE ON FUNCTION momo_vault_private.team_link_origin() TO mem_definer;

-- 함수의 새 주인은 스키마의 CREATE 권한이 있어야 해요. 바로 걷어요 (212번과 같은 차례).
GRANT CREATE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
ALTER FUNCTION momo_vault_private.team_link_origin() OWNER TO momo_vault_ref_definer;
REVOKE CREATE ON SCHEMA momo_vault_private FROM momo_vault_ref_definer;

-- ---- 2. 요약이 가는 곳 ----------------------------------------------------------------------------------------
DROP POLICY provider_default_ai_summary_mem ON public.provider_default_ai;
CREATE POLICY provider_default_ai_summary_mem ON public.provider_default_ai FOR SELECT TO mem_definer
  USING (role IN ('summary', 'team_agent'));

-- 차례는 momo_settings::answering_row와 같아요. 시험이 워커 · 운영자의 읽기 · 고지의 답을 견줘요(provider_probe_conformance_pg).
CREATE OR REPLACE FUNCTION public.mem_summary_provider()
RETURNS TABLE (endpoint_label text, model_id text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_actor uuid := nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid;
BEGIN
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text), false) THEN
    RAISE EXCEPTION 'mem_summary_provider: only the API role may read this' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR v_actor IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.member m
        WHERE m.id = v_actor AND m.workspace_id = v_ws AND m.kind = 'human'
          AND m.status = 'active' AND m.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'mem_summary_provider: the acting member must be an active human' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT d.link_endpoint_label,
           CASE WHEN d.role = 'summary' OR EXISTS (
                  SELECT 1 FROM public.workspace_membership wm
                   WHERE wm.workspace_id = v_ws AND wm.member_id = v_actor AND wm.role IN ('owner', 'admin'))
                THEN d.model_id END
      FROM public.provider_default_ai d
     WHERE d.role IN ('summary', 'team_agent')
     ORDER BY (d.role = 'summary') DESC
     LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY
      SELECT l.origin, NULL::text
        FROM momo_vault_private.team_link_origin() AS l (origin)
       WHERE l.origin IS NOT NULL;
  END IF;
END
$$;

-- ---- 3. 바꾼 뒤에도 문은 그대로인지 봐요 (다르면 멈춰요) ------------------------------------------------------------
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['public', 'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
    CONTINUE WHEN r <> 'public' AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, 'momo_vault_private.team_link_origin()', 'EXECUTE') THEN
      RAISE EXCEPTION 'role % must not execute momo_vault_private.team_link_origin()', r;
    END IF;
  END LOOP;
  IF has_any_column_privilege('mem_definer', 'public.provider_link', 'SELECT') THEN
    RAISE EXCEPTION 'mem_definer must not read provider_link';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
        WHERE p.oid = 'public.mem_summary_provider()'::regprocedure AND p.prosecdef AND o.rolname = 'mem_definer'
     ) THEN
    RAISE EXCEPTION 'mem_summary_provider() must stay SECURITY DEFINER owned by mem_definer';
  END IF;
END
$$;
