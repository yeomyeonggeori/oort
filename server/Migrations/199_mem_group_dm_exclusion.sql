-- =============================================================================
-- 199_mem_group_dm_exclusion.sql — #6364 (라13) / ADR-0221 D1 · ADR-0196 증보 불변식 2
--
-- 그룹으로 시작한 DM(`dm_key LIKE 'group:%'`, `dm_key LIKE 'admitted:%'`, 또는
-- 누적 membership 행이 3개 이상인 DM)은 인원이 「사람 1 + 활성 에이전트 1」로 줄어들어도
-- 팀 기억 v2의 수집·쓰기·답 사용에서 계속 제외한다.
--
-- 기존 함수 5개만 CREATE OR REPLACE 하므로 소유자(mem_definer)·EXECUTE 권한·허용 목록이
-- 그대로 유지된다. schema_v0.sql과 기존 마이그레이션 파일은 고치지 않는다.
-- =============================================================================

-- 1. 수집·쓰기·제안·정리·주제 공용 게이트 (102_mem_worker.sql 교체)
CREATE OR REPLACE FUNCTION mem_channel_eligible(p_channel_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT public.mem_channel_switch(c.id)
       AND c.archived_at IS NULL
       AND (
         c.kind <> 'dm'
         OR (
           (SELECT pg_catalog.count(*) FROM public.membership x
              WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                AND x.left_at IS NULL) = 2
           AND c.dm_key NOT LIKE 'group:%'
           AND c.dm_key NOT LIKE 'admitted:%'
           AND (SELECT pg_catalog.count(*) FROM public.membership x
                 WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
           AND (SELECT pg_catalog.count(*) FROM public.membership x
                  JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                 WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                   AND x.left_at IS NULL
                   AND mm.kind = 'agent' AND mm.status = 'active' AND mm.deleted_at IS NULL) = 1
           AND (SELECT pg_catalog.count(*) FROM public.membership x
                  JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                 WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                   AND x.left_at IS NULL AND mm.kind <> 'agent') = 1
           AND NOT EXISTS (
             SELECT 1 FROM public.membership x
               JOIN public.mem_settings s
                 ON s.workspace_id = x.workspace_id AND s.scope = 'member'
                AND s.member_id = x.member_id AND s.paused
              WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                AND x.left_at IS NULL)
         )
       )
      FROM public.channel c
     WHERE c.id = p_channel_id
       AND c.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- 2. 요약 서빙 청중 규칙 (100_mem_digest.sql 교체)
CREATE OR REPLACE FUNCTION mem_digest_audience_ok(
  p_digest_id uuid, p_answer_channel_id uuid, p_requester_member_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_home uuid;
  v_stale boolean;
  v_dm boolean;
BEGIN
  IF v_ws IS NULL OR p_requester_member_id IS NULL THEN
    RETURN false;
  END IF;
  SELECT d.channel_id, d.stale INTO v_home, v_stale
    FROM public.mem_digest d
   WHERE d.id = p_digest_id AND d.workspace_id = v_ws;
  IF NOT FOUND OR v_stale THEN
    RETURN false;
  END IF;
  IF NOT public.mem_digest_live(p_digest_id) THEN
    RETURN false;
  END IF;
  -- 요청자는 답이 올라갈 채널을 읽을 수 있어야 한다.
  IF NOT public.mem_member_can_read(p_answer_channel_id, p_requester_member_id) THEN
    RETURN false;
  END IF;
  SELECT (c.kind = 'dm'
          AND c.dm_key NOT LIKE 'group:%'
          AND c.dm_key NOT LIKE 'admitted:%'
          AND (SELECT pg_catalog.count(*) FROM public.membership x
                WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
          AND (SELECT pg_catalog.count(*) FROM public.membership x
                WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                  AND x.left_at IS NULL) = 2
          AND EXISTS (SELECT 1 FROM public.membership x
                        JOIN public.member mm ON mm.id = x.member_id
                       WHERE x.channel_id = c.id AND x.left_at IS NULL
                         AND x.member_id = p_requester_member_id AND mm.kind = 'human')
          AND EXISTS (SELECT 1 FROM public.membership x
                        JOIN public.member mm ON mm.id = x.member_id
                       WHERE x.channel_id = c.id AND x.left_at IS NULL
                         AND mm.kind = 'agent' AND mm.status = 'active'
                         AND mm.deleted_at IS NULL))
    INTO v_dm
    FROM public.channel c
   WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws;
  IF v_dm IS NULL THEN
    RETURN false;
  END IF;
  -- 그룹 DM·줄어든 그룹 DM·사람끼리 DM은 답 자리에서 기억을 사용하지 않는다.
  IF NOT v_dm AND EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws
       AND c.kind = 'dm'
       AND NOT (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.status = 'active' AND mm.kind = 'agent'
                               AND mm.deleted_at IS NULL))
  ) THEN
    RETURN false;
  END IF;
  -- 원천 채널이 그룹 DM·줄어든 그룹 DM·사람끼리 DM이면 어떤 답 자리에서도 꺼내지 않는다.
  IF NOT EXISTS (
    SELECT 1 FROM public.channel sc
     WHERE sc.id = v_home AND sc.workspace_id = v_ws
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
  ) THEN
    RETURN false;
  END IF;
  -- 저장 채널
  IF NOT (v_home = p_answer_channel_id
          OR (v_dm AND public.mem_member_can_read(v_home, p_requester_member_id))) THEN
    RETURN false;
  END IF;
  -- 근거 채널에 그룹 DM·줄어든 그룹 DM·사람끼리 DM이 섞여 있으면 꺼내지 않는다.
  IF EXISTS (
    SELECT 1 FROM public.mem_evidence ev
      JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
     WHERE ev.digest_id = p_digest_id AND ev.workspace_id = v_ws
       AND ec.kind = 'dm'
       AND NOT (ec.dm_key NOT LIKE 'group:%'
                AND ec.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                        AND mm.kind = 'agent') = 1
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                        AND mm.kind = 'human') = 1)
  ) THEN
    RETURN false;
  END IF;
  -- 모든 근거 채널
  RETURN NOT EXISTS (
    SELECT 1 FROM public.mem_evidence ev
     WHERE ev.digest_id = p_digest_id AND ev.workspace_id = v_ws
       AND NOT (ev.channel_id = p_answer_channel_id
                OR (v_dm AND public.mem_member_can_read(ev.channel_id, p_requester_member_id)))
  );
END
$$;

-- 3. 항목 서빙 청중 규칙 (104_mem_item.sql 교체; 기존 사보타주 치환 문자열 보존)
CREATE OR REPLACE FUNCTION mem_item_audience_ok(
  p_item_id uuid, p_answer_channel_id uuid, p_requester_member_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_home uuid;
  v_stale boolean;
  v_retired timestamptz;
  v_space text;
  v_owner uuid;
  v_dm boolean;
BEGIN
  IF v_ws IS NULL OR p_requester_member_id IS NULL THEN
    RETURN false;
  END IF;
  SELECT i.channel_id, i.stale, i.retired_at, i.space_kind, i.owner_member_id
    INTO v_home, v_stale, v_retired, v_space, v_owner
    FROM public.mem_item i
   WHERE i.id = p_item_id AND i.workspace_id = v_ws;
  IF NOT FOUND OR v_stale OR v_retired IS NOT NULL THEN
    RETURN false;
  END IF;
  IF v_space = 'personal' AND v_owner IS DISTINCT FROM p_requester_member_id THEN
    RETURN false;
  END IF;
  IF NOT public.mem_item_live(p_item_id) THEN
    RETURN false;
  END IF;
  IF NOT public.mem_channel_switch(v_home) THEN
    RETURN false;
  END IF;
  -- M-3: 서빙의 스위치는 mem_serve_candidates(103)와 같다 — 답 채널의 워크스페이스·채널 스위치와
  -- 요청자 개인 일시정지.
  IF NOT public.mem_channel_switch(p_answer_channel_id) THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT 1 FROM public.mem_settings s
              WHERE s.workspace_id = v_ws AND s.scope = 'member'
                AND s.member_id = p_requester_member_id AND s.paused) THEN
    RETURN false;
  END IF;
  IF NOT public.mem_member_can_read(p_answer_channel_id, p_requester_member_id) THEN
    RETURN false;
  END IF;
  SELECT (c.kind = 'dm'
          AND c.dm_key NOT LIKE 'group:%'
          AND c.dm_key NOT LIKE 'admitted:%'
          AND (SELECT pg_catalog.count(*) FROM public.membership x
                WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
          AND (SELECT pg_catalog.count(*) FROM public.membership x
                WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                  AND x.left_at IS NULL) = 2
          AND EXISTS (SELECT 1 FROM public.membership x
                        JOIN public.member mm ON mm.id = x.member_id
                       WHERE x.channel_id = c.id AND x.left_at IS NULL
                         AND x.member_id = p_requester_member_id AND mm.kind = 'human')
          AND EXISTS (SELECT 1 FROM public.membership x
                        JOIN public.member mm ON mm.id = x.member_id
                       WHERE x.channel_id = c.id AND x.left_at IS NULL
                         AND mm.kind = 'agent' AND mm.status = 'active'
                         AND mm.deleted_at IS NULL))
    INTO v_dm
    FROM public.channel c
   WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws;
  IF v_dm IS NULL THEN
    RETURN false;
  END IF;
  IF NOT v_dm AND EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws
       AND c.kind = 'dm'
       AND NOT (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.status = 'active' AND mm.kind = 'agent'
                               AND mm.deleted_at IS NULL))
  ) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.channel sc
     WHERE sc.id = v_home AND sc.workspace_id = v_ws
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
  ) THEN
    RETURN false;
  END IF;
  IF NOT (v_home = p_answer_channel_id
          OR (v_dm AND public.mem_member_can_read(v_home, p_requester_member_id))) THEN
    RETURN false;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.mem_evidence ev
      JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
     WHERE ev.item_id = p_item_id AND ev.workspace_id = v_ws
       AND ec.kind = 'dm'
       AND NOT (ec.dm_key NOT LIKE 'group:%'
                AND ec.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                        AND mm.kind = 'agent') = 1
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                        AND mm.kind = 'human') = 1)
  ) THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM public.mem_evidence ev
     WHERE ev.item_id = p_item_id AND ev.workspace_id = v_ws
       AND NOT (ev.channel_id = p_answer_channel_id
                OR (v_dm AND public.mem_member_can_read(ev.channel_id, p_requester_member_id)))
  );
END
$$;

-- 4. 요약 서빙 후보 (103_mem_serving.sql 교체: 그룹 DM 답 자리 0행·원천 제외)
CREATE OR REPLACE FUNCTION mem_serve_candidates(
  p_run_id uuid, p_before_seq bigint, p_limit integer, p_body_max integer)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  digest_id           uuid,
  digest_channel_id   uuid,
  thread_root_id      uuid,
  level               text,
  from_seq            bigint,
  to_seq              bigint,
  covered_from        timestamptz,
  covered_to          timestamptz,
  body                text,
  withheld_count      integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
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
$$;

-- 5. 항목 서빙 공용 게이트 (107_mem_item_embedding.sql 교체; 기존 사보타주 치환 문자열 보존)
CREATE OR REPLACE FUNCTION mem_serve_gate(p_run_id uuid)
RETURNS TABLE (g_requester uuid, g_channel uuid, g_query text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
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
$$;
