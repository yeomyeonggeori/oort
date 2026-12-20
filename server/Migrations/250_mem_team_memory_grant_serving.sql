-- 250_mem_team_memory_grant_serving.sql — #7353: 에이전트별 팀 기억 허용을 워커 서빙 입구에 물린다(허용 전 · 회수 · 주인이 끈 에이전트에는 싣지도 기록하지도 않음)
--   근거: ADR-0196 증보(2026-12-02) 불변식 4 · D7 · 「배포 날의 자동 싣기」, ADR-0229 R55 · R56 · R57
--
-- 224(#6668)는 공간 안의 에이전트마다 팀 기억 읽기 허용(관리자 허용 · 회수, 주인의 끄기)을 저장만 했고,
-- 워커 서빙 SQL 은 그 표를 읽지 않았다. 이 파일은 판정을 함수 하나로 두고 서빙 입구 다섯 곳이 그것을 부르게 한다.
--   1) mem_run_team_memory_ok(run) 신설 — 실행(agent_run)의 에이전트 멤버 기준:
--        같은 워크스페이스의 활성 · 비삭제 에이전트 ∧ 관리자 허용 시각 · 허용자 있음 ∧ 회수 안 됨 ∧ 주인이 끄지 않음.
--      행이 없으면 거짓이다 — 배포 때 기존 에이전트도 관리자가 허용할 때까지 팀 기억 없이 시작한다(ADR 기본값).
--      SECURITY INVOKER · search_path 고정 · 소유자 mem_definer · EXECUTE 는 mem_definer 에게만(PUBLIC 회수).
--      정의자 함수 안에서만 불리므로 정의자 허용 목록(L-9)은 그대로다.
--   2) 허용 표 읽기: mem_definer(판정 함수의 소유 역할)에게 SELECT 만 준다. RLS(ws_isolation, FORCE)는 그대로 걸린다.
--      런타임 역할(momo_app 외)과 PUBLIC 의 권한 0, 잠금 블록(agent-team-memory-grant-lockdown)은 건드리지 않는다.
--   3) 서빙 입구 — 요청자 유도 바로 뒤에서 판정을 부른다(본문은 지금 DB 의 정의 그대로, 판정 줄만 더함):
--        mem_serve_candidates(249 판: #7352 의 청중 · 기록 시작점 술어 호출 그대로) — 요약 · 보류 수
--        mem_serve_gate(199 판) — 항목(mem_serve_items · mem_serve_items_fused · mem_serve_query)
--        mem_serve_topics · mem_serve_topic_evidence(209 판) — 주제 · 근거
--        mem_record_serving(105 판) — 서빙 기록: 판정이 거짓이면 42501 로 거절(빈 기록도 남기지 않음)
--   요청자 유도(mem_serve_requester)에는 걸지 않는다 — 기억 제안 · 정리 길도 그 함수를 쓴다.
--
-- 허용 표의 행은 고치지 않는다(이미 있는 허용 · 회수 · 끄기 행이 첫 서빙부터 그대로 판정을 정한다).
-- 기존 함수는 CREATE OR REPLACE 만 하므로 시그니처 · 소유자(mem_definer) · EXECUTE 권한이 그대로다.
-- schema_v0.sql 과 기존 마이그레이션은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 공용 판정: 실행의 에이전트에 팀 기억 읽기가 허용됐는가 ───────────────────────────────────
CREATE OR REPLACE FUNCTION mem_run_team_memory_ok(p_run_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.agent_run r
      JOIN public.member m
        ON m.workspace_id = r.workspace_id
       AND m.id = r.agent_member_id
      JOIN public.agent_team_memory_grant g
        ON g.workspace_id = m.workspace_id
       AND g.agent_member_id = m.id
     WHERE r.id = p_run_id
       AND r.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
       AND m.kind = 'agent'
       AND m.status = 'active'
       AND m.deleted_at IS NULL
       AND g.granted_at IS NOT NULL
       AND g.granted_by_member_id IS NOT NULL
       AND g.revoked_at IS NULL
       AND NOT g.owner_opted_out
  )
$$;

COMMENT ON FUNCTION public.mem_run_team_memory_ok(uuid) IS
  '#7353 (ADR-0196 증보 불변식 4 · ADR-0229 R55 · R56 · R57): 실행의 에이전트가 활성이고 관리자 허용이 유효하며 주인이 끄지 않았는가 — 워커 서빙 입구(요약 · 항목 · 주제 · 근거 · 서빙 기록) 공용 판정. 행이 없으면 거짓. SECURITY INVOKER, 소유자 · EXECUTE 는 mem_definer 만.';

GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_run_team_memory_ok(uuid) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;
REVOKE ALL ON FUNCTION public.mem_run_team_memory_ok(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mem_run_team_memory_ok(uuid) TO mem_definer;

-- ── 2. 허용 표 읽기: 판정 함수의 소유 역할(mem_definer)에게 SELECT 만 ─────────────────────────────
GRANT SELECT ON TABLE public.agent_team_memory_grant TO mem_definer;

-- ── 3. 요약 서빙 후보 (249 판 + 판정) ──
CREATE OR REPLACE FUNCTION public.mem_serve_candidates(p_run_id uuid, p_before_seq bigint, p_limit integer, p_body_max integer)
 RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, digest_id uuid, digest_channel_id uuid, thread_root_id uuid, level text, from_seq bigint, to_seq bigint, covered_from timestamp with time zone, covered_to timestamp with time zone, body text, withheld_count integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_trigger uuid;
  v_req uuid;
  v_root uuid;
  v_limit integer := least(greatest(COALESCE(p_limit, 12), 1), 50);
  v_body_max integer := least(greatest(COALESCE(p_body_max, 3000), 100), 20000);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_candidates: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.trigger_message_id INTO v_channel, v_trigger
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_candidates: run not in workspace' USING ERRCODE = '23503';
  END IF;

  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN  -- 입구: 요약 후보
    RETURN;
  END IF;
  -- 스위치(D9): 워크스페이스 · 답 채널 · 요청자 개인.
  IF NOT public.mem_channel_switch(v_channel) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.mem_settings s
              WHERE s.workspace_id = v_ws AND s.scope = 'member'
                AND s.member_id = v_req AND s.paused) THEN
    RETURN;
  END IF;
  IF NOT public.mem_member_can_read(v_channel, v_req) THEN
    RETURN;
  END IF;
  -- 그룹 DM·줄어든 그룹 DM·사람끼리 DM은 답 자리에서 기억을 싣지도 withheld 영수증을 남기지도 않는다.
  IF NOT EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = v_channel AND c.workspace_id = v_ws
       AND (c.kind <> 'dm'
            OR (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND x.member_id = v_req AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'agent' AND mm.status = 'active'
                               AND mm.deleted_at IS NULL)))
  ) THEN
    RETURN;
  END IF;
  -- 스레드 안에서 부른 run 이면 그 스레드(트리거 메시지의 root_id)를 먼저 싣는다.
  SELECT tm.root_id INTO v_root FROM public.message tm
   WHERE tm.id = v_trigger AND tm.workspace_id = v_ws;

  RETURN QUERY
  WITH cheap_home AS (
    -- F3: the answer channel's own digests are scanned on their own, so digests of other channels
    -- can never push them out of the window. Cheap predicates + LIMIT first (index
    -- mem_digest_home_idx); the heavy per-row checks run on at most 200 rows below.
    SELECT d.* FROM public.mem_digest d
     WHERE d.workspace_id = v_ws AND d.channel_id = v_channel AND NOT d.stale
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 200
  ), cheap_other AS (
    -- The requester's other channels (never the answer channel): the withheld count in a group
    -- channel, the served union in a 1:1 agent DM. Bounded to their 200 most recent non-stale
    -- digests (index mem_digest_home_idx, per channel). Digests of channels the requester is not in are not
    -- even looked at: RLS would hide them and D7 says hidden rows are not counted.
    SELECT d.* FROM public.mem_digest d
     WHERE d.workspace_id = v_ws AND NOT d.stale AND d.channel_id <> v_channel
       AND d.channel_id IN (SELECT ms.channel_id FROM public.membership ms
                             WHERE ms.workspace_id = v_ws AND ms.member_id = v_req
                               AND ms.left_at IS NULL)
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 200
  ), readable AS (
    SELECT c.* FROM (SELECT * FROM cheap_home UNION ALL SELECT * FROM cheap_other) c
      JOIN public.channel sc ON sc.id = c.channel_id AND sc.workspace_id = v_ws
     WHERE public.mem_member_can_read(c.channel_id, v_req)
       AND public.mem_channel_switch(c.channel_id)
       AND (sc.kind <> 'dm'
            OR (sc.dm_key NOT LIKE 'group:%'
                AND sc.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'agent') = 1
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'human') = 1))
       AND public.mem_digest_live(c.id)
       -- #7352: 청중 기록 시작점 앞 근거의 요약은 후보에서 빼고 보류 수에도 세지 않는다(항목 길과 같은 공용 술어).
       AND public.mem_answer_floor_ok(NULL, c.id, v_channel, v_req)
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
          WHERE ev.digest_id = c.id AND ev.workspace_id = v_ws
            AND NOT public.mem_member_can_read(ev.channel_id, v_req))
  ), scored AS (
    SELECT rd.*, public.mem_digest_audience_ok(rd.id, v_channel, v_req) AS servable
      FROM readable rd
  ), served AS (
    SELECT s.*,
           pg_catalog.row_number() OVER (
             ORDER BY (v_root IS NOT NULL AND s.thread_root_id IS NOT DISTINCT FROM v_root) DESC,
                      (s.channel_id = v_channel) DESC,
                      s.to_seq DESC, s.created_at DESC, s.id DESC) AS rn
      FROM scored s
     WHERE s.servable
       AND (s.channel_id <> v_channel OR p_before_seq IS NULL OR s.from_seq < p_before_seq)
       AND NOT EXISTS (SELECT 1 FROM scored x
                        WHERE x.servable AND s.id = ANY (x.source_digest_ids))
  ), top AS (
    SELECT * FROM served WHERE served.rn <= v_limit
  ), wh AS (
    SELECT pg_catalog.count(*)::integer AS n
      FROM scored s
     WHERE NOT s.servable
       AND NOT EXISTS (SELECT 1 FROM scored x
                        WHERE NOT x.servable AND s.id = ANY (x.source_digest_ids))
  )
  SELECT v_req, v_channel, t.id, t.channel_id, t.thread_root_id, t.level, t.from_seq, t.to_seq,
         (SELECT pg_catalog.min(m.created_at) FROM public.mem_evidence ev
            JOIN public.message m ON m.id = ev.message_id AND m.workspace_id = ev.workspace_id
           WHERE ev.digest_id = t.id AND ev.workspace_id = v_ws),
         (SELECT pg_catalog.max(m.created_at) FROM public.mem_evidence ev
            JOIN public.message m ON m.id = ev.message_id AND m.workspace_id = ev.workspace_id
           WHERE ev.digest_id = t.id AND ev.workspace_id = v_ws),
         pg_catalog.left(t.body, v_body_max),
         wh.n
    FROM wh LEFT JOIN top t ON true
   ORDER BY t.rn NULLS LAST;
END
$function$;

-- ── 4. 항목 서빙 게이트 (199 판 + 판정) — mem_serve_items · mem_serve_items_fused · mem_serve_query 가 부른다 ──
CREATE OR REPLACE FUNCTION public.mem_serve_gate(p_run_id uuid)
 RETURNS TABLE(g_requester uuid, g_channel uuid, g_query text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_trigger uuid;
  v_req uuid;
  v_query text;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_items: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.trigger_message_id INTO v_channel, v_trigger
    FROM public.agent_run r WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_items: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN  -- 입구: 항목 게이트
    RETURN;
  END IF;
  IF NOT public.mem_channel_switch(v_channel) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.mem_settings s
              WHERE s.workspace_id = v_ws AND s.scope = 'member'
                AND s.member_id = v_req AND s.paused) THEN
    RETURN;
  END IF;
  IF NOT public.mem_member_can_read(v_channel, v_req) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = v_channel AND c.workspace_id = v_ws
       AND (c.kind <> 'dm'
            OR (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND x.member_id = v_req AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'agent' AND mm.status = 'active'
                               AND mm.deleted_at IS NULL)))
  ) THEN
    RETURN;
  END IF;
  SELECT pg_catalog.regexp_replace(pg_catalog.left(COALESCE(tm.body, ''), 400), '@[^[:space:]]+', ' ', 'g')
    INTO v_query
    FROM public.message tm
   WHERE tm.id = v_trigger AND tm.workspace_id = v_ws AND tm.deleted_at IS NULL;
  IF v_query IS NULL OR pg_catalog.btrim(v_query) = '' THEN
    RETURN;
  END IF;
  g_requester := v_req;
  g_channel := v_channel;
  g_query := v_query;
  RETURN NEXT;
END
$function$;

-- ── 5. 주제 서빙 (209 판 + 판정) ──
CREATE OR REPLACE FUNCTION public.mem_serve_topics(p_run_id uuid, p_limit integer DEFAULT 10, p_restricted boolean DEFAULT false)
 RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, topic_id uuid, channel_id uuid, parent_id uuid, depth smallint, label text, path text[], item_count integer, summary text, summary_created_at timestamp with time zone, latest_item_at timestamp with time zone, evidence jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws                   uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel              uuid;
  v_run_restricted       boolean;
  v_parent_run_id        uuid;
  v_depth                integer;
  v_trigger_msg_id       uuid;
  v_req                  uuid;
  v_direct_human_trigger boolean;
  v_db_restricted        boolean;
  v_restricted           boolean;
  v_limit                integer := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topics: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.restricted, r.parent_run_id, r.depth, r.trigger_message_id
    INTO v_channel, v_run_restricted, v_parent_run_id, v_depth, v_trigger_msg_id
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topics: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN  -- 입구: 주제 목차
    RETURN;
  END IF;
  -- #6544 Acceptance 2: 제한 실행 표지는 호출자 인자가 아니라 agent_run 행에서 DB가 유도한다.
  -- 1) agent_run.restricted = true, 2) 하위 실행(parent_run_id IS NOT NULL 또는 depth > 0),
  -- 3) 사람이 직접 부른 트리거 메시지가 아닌 연쇄 실행이면 모두 제한 실행이다.
  -- 하위 호환 인자 p_restricted 는 true로 더 좁히기만 허용하고, false를 넘겨도 절대 넓히지 않는다.
  v_direct_human_trigger :=
    v_trigger_msg_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.message tm
       WHERE tm.id = v_trigger_msg_id
         AND tm.workspace_id = v_ws
         AND tm.author_member_id = v_req
    );
  v_db_restricted :=
    COALESCE(v_run_restricted, true)
    OR v_parent_run_id IS NOT NULL
    OR COALESCE(v_depth, 0) > 0
    OR NOT v_direct_human_trigger;
  v_restricted := v_db_restricted OR COALESCE(p_restricted, false);

  RETURN QUERY
  SELECT v_req, v_channel, c.topic_id, c.channel_id, c.parent_id, c.depth,
         c.label, c.path, c.item_count, c.summary, c.summary_created_at,
         c.latest_item_at, c.evidence
    FROM public.mem_read_topics_core(
           v_req, NULL, NULL, v_channel, v_restricted, NULL, NULL, v_limit
         ) c
   WHERE c.topic_id IS NOT NULL;
END
$function$;

-- ── 6. 주제 근거 서빙 (209 판 + 판정) ──
CREATE OR REPLACE FUNCTION public.mem_serve_topic_evidence(p_run_id uuid, p_topic_id uuid, p_item_id uuid DEFAULT NULL::uuid, p_message_id uuid DEFAULT NULL::uuid, p_restricted boolean DEFAULT false)
 RETURNS TABLE(topic_id uuid, item_id uuid, message_id uuid, channel_id uuid, seq bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws                   uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel              uuid;
  v_run_restricted       boolean;
  v_parent_run_id        uuid;
  v_depth                integer;
  v_trigger_msg_id       uuid;
  v_req                  uuid;
  v_direct_human_trigger boolean;
  v_db_restricted        boolean;
  v_restricted           boolean;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.restricted, r.parent_run_id, r.depth, r.trigger_message_id
    INTO v_channel, v_run_restricted, v_parent_run_id, v_depth, v_trigger_msg_id
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN  -- 입구: 주제 근거
    RETURN;
  END IF;
  -- #6544 Acceptance 2: mem_serve_topics 와 같은 DB 제한 실행 유도 규칙을 적용한다.
  v_direct_human_trigger :=
    v_trigger_msg_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.message tm
       WHERE tm.id = v_trigger_msg_id
         AND tm.workspace_id = v_ws
         AND tm.author_member_id = v_req
    );
  v_db_restricted :=
    COALESCE(v_run_restricted, true)
    OR v_parent_run_id IS NOT NULL
    OR COALESCE(v_depth, 0) > 0
    OR NOT v_direct_human_trigger;
  v_restricted := v_db_restricted OR COALESCE(p_restricted, false);

  RETURN QUERY
  SELECT c.topic_id, c.item_id, c.message_id, c.channel_id, c.seq
    FROM public.mem_read_topic_evidence_core(
           v_req, p_topic_id, p_item_id, p_message_id, v_channel, v_restricted
         ) c;
END
$function$;

-- ── 7. 서빙 기록 (105 판 + 판정: 거짓이면 42501) ──
CREATE OR REPLACE FUNCTION public.mem_record_serving(p_run_id uuid, p_requester_member_id uuid, p_digest_ids uuid[], p_item_ids uuid[], p_withheld_count integer, p_budget_chars integer, p_used_chars integer)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_digests uuid[] := COALESCE(p_digest_ids, '{}');
  v_items uuid[] := COALESCE(p_item_ids, '{}');
  v_id uuid;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_record_serving: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id INTO v_channel FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_record_serving: run not in workspace' USING ERRCODE = '23503';
  END IF;
  IF p_requester_member_id IS DISTINCT FROM public.mem_serve_requester(p_run_id) THEN
    RAISE EXCEPTION 'mem_record_serving: the requester is not the run''s' USING ERRCODE = '22023';
  END IF;
  -- #7353: 팀 기억 읽기가 허용되지 않은 에이전트의 실행에는 서빙 기록(빈 기록 포함)을 남기지 않는다.
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN  -- 입구: 서빙 기록
    RAISE EXCEPTION 'mem_record_serving: the run''s agent may not read team memory' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.cardinality(v_digests) > 50 OR pg_catalog.cardinality(v_items) > 50 THEN
    RAISE EXCEPTION 'mem_record_serving: too many entries' USING ERRCODE = '23514';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.mem_digest d
       WHERE d.id = ANY (v_digests) AND d.workspace_id = v_ws)
     <> (SELECT pg_catalog.count(DISTINCT x) FROM pg_catalog.unnest(v_digests) AS x) THEN
    RAISE EXCEPTION 'mem_record_serving: unknown digest' USING ERRCODE = '23503';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.mem_item i
       WHERE i.id = ANY (v_items) AND i.workspace_id = v_ws)
     <> (SELECT pg_catalog.count(DISTINCT x) FROM pg_catalog.unnest(v_items) AS x)
     OR (SELECT pg_catalog.count(DISTINCT x) FROM pg_catalog.unnest(v_items) AS x)
        <> pg_catalog.cardinality(v_items) THEN
    RAISE EXCEPTION 'mem_record_serving: unknown or repeated item' USING ERRCODE = '23503';
  END IF;
  -- 실은 요약·항목은 전부 이 답 채널의 청중 규칙(D6-4)을 통과해야 한다.
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_digests) AS x(id)
              WHERE NOT public.mem_digest_audience_ok(x.id, v_channel, p_requester_member_id)) THEN
    RAISE EXCEPTION 'mem_record_serving: a digest is not servable to this answer channel'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_items) AS x(id)
              WHERE NOT public.mem_item_audience_ok(x.id, v_channel, p_requester_member_id)) THEN
    RAISE EXCEPTION 'mem_record_serving: an item is not servable to this answer channel'
      USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.mem_serving
    (workspace_id, run_id, channel_id, digest_ids, item_ids, withheld_count, budget_chars, used_chars)
  VALUES
    (v_ws, p_run_id, v_channel, v_digests, v_items,
     COALESCE(p_withheld_count, 0), COALESCE(p_budget_chars, 0), COALESCE(p_used_chars, 0))
  RETURNING id INTO v_id;
  RETURN v_id;
END
$function$;

-- ── 8. 자체 점검: 입구 다섯 곳이 mem_definer 소유로 남고, 판정을 PUBLIC 이 부를 수 없다 ──────────────
-- (입구마다 판정을 부르는지는 시험이 입구별로 잰다 — 변조가 시험에 닿도록 여기서는 확인하지 않는다.)
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.mem_serve_candidates(uuid, bigint, integer, integer)',
    'public.mem_serve_gate(uuid)',
    'public.mem_serve_topics(uuid, integer, boolean)',
    'public.mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)',
    'public.mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer)'
  ] LOOP
    IF pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = f::regprocedure)) <> 'mem_definer' THEN
      RAISE EXCEPTION '% must stay owned by mem_definer (#7353)', f;
    END IF;
  END LOOP;
  IF pg_catalog.has_function_privilege('public', 'public.mem_run_team_memory_ok(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute mem_run_team_memory_ok (#7353)';
  END IF;
END $$;
