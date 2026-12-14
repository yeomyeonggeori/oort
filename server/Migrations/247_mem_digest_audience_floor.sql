-- 247_mem_digest_audience_floor.sql — #7352: 채널 요약을 에이전트 답에 실을 때도 항목 길과 같은 청중 · 기록 시작점 술어를 쓴다
--   근거: ADR-0196(팀 기억 v2) 청중 규칙 · ADR-0196 증보 불변식 2·3 · ADR-0219 D2·D8
--
-- 항목(mem_item_audience_ok)은 답이 올라갈 자리의 청중 규칙 두 가지를 지켰지만, 채널 요약 서빙
-- (mem_serve_candidates · mem_digest_audience_ok · mem_record_serving)에는 같은 규칙이 없었다.
--   ① 기록 시작점: 답 방의 요청자 · 활성 사람 게스트의 history_from_seq 가운데 가장 늦은 값 앞의 글,
--      다른 방에서는 요청자 자신의 history_from_seq 앞의 글에서 나온 기억은 싣지 않는다.
--   ② 게스트 청중: 요청자가 게스트이거나 답 방에 게스트가 있으면 1:1 에이전트 DM에서도 요청자 권한
--      합집합으로 넓히지 않는다(다른 채널 기억을 싣지 않는다).
--
-- 이 파일은 두 판정을 공용 함수 둘로 옮기고(본문은 209 의 mem_item_audience_ok 그대로), 항목 · 요약 두 길이
-- 같은 함수를 부르게 한다.
--   1) mem_answer_guest_in_audience(uuid, uuid) · mem_answer_floor_ok(uuid, uuid, uuid, uuid) 신설.
--      SECURITY INVOKER — 정의자 함수 안에서만 불리고 정의자(mem_definer)의 권한으로 돈다.
--      EXECUTE 는 mem_definer 에게만, search_path 고정. 정의자 허용 목록(L-9, 87개)은 그대로다.
--   2) mem_item_audience_ok: 같은 판정을 공용 함수 호출로 바꾼다(결과 동일). 기존 사보타주 치환 문자열 ·
--      #6544 방 하한 재검토 주석은 그대로 둔다.
--   3) mem_digest_audience_ok: 게스트 청중이면 1:1 DM 합집합을 끄고, 기록 시작점 술어를 건다.
--      mem_record_serving 은 이 함수를 다시 부르므로 서빙 기록도 같은 판정을 받는다.
--   4) mem_serve_candidates: 시작점 앞 근거의 요약은 후보에서 빼고 보류 수에도 세지 않는다
--      (보류 수가 있으면 서빙 기록이 남고, 그 자체가 숨은 글이 있다는 신호가 되므로).
--
-- 사람이 HTTP 로 요약을 읽는 길(mem_digest_sel 정책 · mem_digest_evidence_ok)은 바꾸지 않는다.
-- 기존 함수는 CREATE OR REPLACE 만 하므로 시그니처 · 소유자(mem_definer) · EXECUTE 권한이 그대로다.
-- schema_v0.sql 과 기존 마이그레이션은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 공용 술어: 답 자리 청중의 게스트 여부 (항목 · 요약 공용) ─────────────────────────────────
-- 요청자가 게스트이거나, 답 방에 활성 사람 게스트가 있으면 참. 참이면 1:1 에이전트 DM에서도 요청자 권한
-- 합집합으로 넓히지 않는다(ADR-0196 증보 불변식 2·3, ADR-0219 D8). 판정 본문은 209 의
-- mem_item_audience_ok 에 있던 것을 그대로 옮겼다.
-- SECURITY INVOKER: 정의자 함수(mem_item_audience_ok · mem_digest_audience_ok · mem_serve_candidates)
-- 안에서만 불리며 그 정의자(mem_definer)의 권한으로 돈다. EXECUTE 는 mem_definer 에게만 있다.
CREATE OR REPLACE FUNCTION mem_answer_guest_in_audience(
  p_answer_channel_id uuid, p_requester_member_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_in boolean;
BEGIN
  IF v_ws IS NULL OR p_answer_channel_id IS NULL OR p_requester_member_id IS NULL THEN
    -- 판정할 수 없으면 「게스트가 있다」 쪽(더 좁은 쪽)으로 본다.
    RETURN true;
  END IF;
  SELECT (
    EXISTS (
      SELECT 1 FROM public.workspace_membership wm
       WHERE wm.workspace_id = v_ws AND wm.member_id = p_requester_member_id AND wm.role = 'guest'
    )
    OR EXISTS (
      SELECT 1 FROM public.membership gm
       WHERE gm.workspace_id = v_ws AND gm.channel_id = p_answer_channel_id
         AND gm.member_id = p_requester_member_id AND gm.left_at IS NULL AND gm.role = 'guest'
    )
    OR EXISTS (
      SELECT 1 FROM public.membership gm
        JOIN public.member gmm
          ON gmm.id = gm.member_id AND gmm.workspace_id = gm.workspace_id
       WHERE gm.workspace_id = v_ws AND gm.channel_id = p_answer_channel_id
         AND gm.left_at IS NULL AND gmm.kind = 'human'
         AND gmm.status = 'active' AND gmm.deleted_at IS NULL
         AND (
           gm.role = 'guest'
           OR EXISTS (
             SELECT 1 FROM public.workspace_membership gwm
              WHERE gwm.workspace_id = gm.workspace_id
                AND gwm.member_id = gm.member_id
                AND gwm.role = 'guest'
           )
         )
    )
  ) INTO v_in;
  RETURN COALESCE(v_in, true);
END
$$;

-- ── 2. 공용 술어: 청중 기록 시작점 (항목 · 요약 공용) ──────────────────────────────────────────
-- 항목(p_item_id) 또는 요약(p_digest_id) 하나의 근거가 이 답 자리의 청중 하한을 지키면 참.
--   * 답 방 근거: 요청자와 답 방 활성 사람 게스트의 history_from_seq 가운데 가장 늦은 값 앞이면 거짓.
--   * 다른 방 근거: 그 방에서 요청자 자신의 history_from_seq 앞이면 거짓.
-- 둘 중 정확히 하나만 줘야 한다(아니면 거짓). 판정 본문은 209 의 mem_item_audience_ok 에 있던 것을 그대로
-- 옮겼다 — 요청자 GUC(app.requester_member_id)에 기대지 않으므로 워커 연결(빈 GUC)에서도 같다.
CREATE OR REPLACE FUNCTION mem_answer_floor_ok(
  p_item_id uuid, p_digest_id uuid, p_answer_channel_id uuid, p_requester_member_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_answer_floor bigint;
BEGIN
  IF v_ws IS NULL OR p_answer_channel_id IS NULL OR p_requester_member_id IS NULL
     OR (p_item_id IS NULL) = (p_digest_id IS NULL) THEN
    RETURN false;
  END IF;
  -- 청중 읽기 하한(ADR-0219 D2·D8): 요청자와 답 방의 활성 게스트 하한 가운데 가장 늦은 하한을 적용한다.
  -- 기록(#6544): 현행 계약에서는 일반 멤버에게 공유 방 읽기 하한(membership.history_from_seq)이
  -- 생기지 않으므로(1:1 DM 나가기 하한은 사람끼리 DM에만 적용되며 기억 대상 밖) 요청자와 활성 게스트만
  -- 집계한다. 일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면 이 방 하한 계산을 반드시 다시 본다.
  SELECT pg_catalog.max(ms.history_from_seq)
    INTO v_answer_floor
    FROM public.membership ms
    JOIN public.member mm
      ON mm.id = ms.member_id AND mm.workspace_id = ms.workspace_id
   WHERE ms.workspace_id = v_ws
     AND ms.channel_id = p_answer_channel_id
     AND ms.left_at IS NULL
     AND mm.status = 'active'
     AND mm.deleted_at IS NULL
     AND ms.history_from_seq IS NOT NULL
     AND (
       ms.member_id = p_requester_member_id
       OR (
         mm.kind = 'human'
         AND (
           ms.role = 'guest'
           OR EXISTS (
             SELECT 1 FROM public.workspace_membership wm
              WHERE wm.workspace_id = ms.workspace_id
                AND wm.member_id = ms.member_id
                AND wm.role = 'guest'
           )
         )
       )
     );
  RETURN NOT EXISTS (
    SELECT 1
      FROM (
        -- 항목 · 요약 근거를 각자의 부분 색인(mem_evidence_item_idx · mem_evidence_digest_idx)으로 읽는다.
        SELECT e.message_id, e.channel_id, e.workspace_id FROM public.mem_evidence e
         WHERE e.item_id = p_item_id AND e.workspace_id = v_ws
        UNION ALL
        SELECT e.message_id, e.channel_id, e.workspace_id FROM public.mem_evidence e
         WHERE e.digest_id = p_digest_id AND e.workspace_id = v_ws
      ) ev
      JOIN public.message m
        ON m.id = ev.message_id
       AND m.channel_id = ev.channel_id
       AND m.workspace_id = ev.workspace_id
     WHERE (
         (ev.channel_id = p_answer_channel_id
          AND v_answer_floor IS NOT NULL
          AND m.seq < v_answer_floor)
         OR (ev.channel_id <> p_answer_channel_id
             AND EXISTS (
               SELECT 1 FROM public.membership mf
                WHERE mf.workspace_id = ev.workspace_id
                  AND mf.channel_id = ev.channel_id
                  AND mf.member_id = p_requester_member_id
                  AND mf.left_at IS NULL
                  AND mf.history_from_seq IS NOT NULL
                  AND m.seq < mf.history_from_seq
             ))
       )
  );
END
$$;

COMMENT ON FUNCTION public.mem_answer_guest_in_audience(uuid, uuid) IS
  '#7352 (ADR-0196 청중 규칙): 답 자리 청중에 게스트가 있는가 — mem_item_audience_ok · mem_digest_audience_ok 공용 술어. SECURITY INVOKER, EXECUTE 는 mem_definer 만.';
COMMENT ON FUNCTION public.mem_answer_floor_ok(uuid, uuid, uuid, uuid) IS
  '#7352 (ADR-0196 청중 규칙 · ADR-0219 D2·D8): 항목 또는 요약의 근거가 답 자리 청중 기록 시작점을 지키는가 — 항목 · 요약 서빙 공용 술어. 일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면 방 하한 계산을 다시 본다. SECURITY INVOKER, EXECUTE 는 mem_definer 만.';

REVOKE ALL ON FUNCTION public.mem_answer_guest_in_audience(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mem_answer_floor_ok(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mem_answer_guest_in_audience(uuid, uuid) TO mem_definer;
GRANT EXECUTE ON FUNCTION public.mem_answer_floor_ok(uuid, uuid, uuid, uuid) TO mem_definer;

-- ── 3. 항목 서빙 청중 규칙: 공용 술어 호출로 (209 교체, 결과 동일) ──────────────────────────────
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
  v_answer_is_dm boolean;
  v_is_1to1_dm boolean;
  v_req_is_human boolean;
  v_dm boolean;
  v_guest_in_audience boolean;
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
  v_guest_in_audience := public.mem_answer_guest_in_audience(p_answer_channel_id, p_requester_member_id);

  SELECT (c.kind = 'dm'),
         (c.kind = 'dm'
          AND c.dm_key NOT LIKE 'group:%'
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
                         AND mm.kind = 'agent' AND mm.status = 'active'
                         AND mm.deleted_at IS NULL)),
         EXISTS (SELECT 1 FROM public.membership x
                   JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                  WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                    AND x.member_id = p_requester_member_id AND mm.kind = 'human')
    INTO v_answer_is_dm, v_is_1to1_dm, v_req_is_human
    FROM public.channel c
   WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws;
  IF NOT FOUND OR v_is_1to1_dm IS NULL THEN
    RETURN false;
  END IF;
  v_dm := v_is_1to1_dm AND v_req_is_human AND NOT v_guest_in_audience;
  -- 개인 항목은 다른 독자가 있는 답(1:1 에이전트 DM 밖)에 싣지 않는다(ADR-0196 증보 불변식 2).
  IF v_space = 'personal' AND NOT v_is_1to1_dm THEN
    RETURN false;
  END IF;
  IF v_answer_is_dm AND NOT v_is_1to1_dm THEN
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
  -- 청중 읽기 하한(ADR-0219 D2·D8): 요청자와 답 방의 활성 게스트 하한 가운데 가장 늦은 하한을 적용한다.
  -- 기록(#6544): 현행 계약에서는 일반 멤버에게 공유 방 읽기 하한(membership.history_from_seq)이
  -- 생기지 않으므로(1:1 DM 나가기 하한은 사람끼리 DM에만 적용되며 기억 대상 밖) 요청자와 활성 게스트만
  -- 집계한다. 일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면 이 방 하한 계산을 반드시 다시 본다.
  IF NOT public.mem_answer_floor_ok(p_item_id, NULL, p_answer_channel_id, p_requester_member_id) THEN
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

-- ── 4. 요약 서빙 청중 규칙: 게스트 청중 · 기록 시작점 (199 교체) ────────────────────────────────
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
  -- 게스트가 청중에 있으면(요청자가 게스트이거나 답 방에 활성 게스트) 1:1 DM에서도 합집합으로 넓히지 않는다
  -- (#7352: 항목 길과 같은 공용 술어).
  v_dm := v_dm
          AND NOT public.mem_answer_guest_in_audience(p_answer_channel_id, p_requester_member_id);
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
  -- 청중 기록 시작점(#7352: 항목 길과 같은 공용 술어). 시작점 앞 글에서 나온 요약은 싣지 않는다.
  IF NOT public.mem_answer_floor_ok(NULL, p_digest_id, p_answer_channel_id, p_requester_member_id) THEN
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

-- ── 5. 요약 서빙 후보: 시작점 앞 근거의 요약은 후보 · 보류 수에서 뺀다 (199 교체) ─────────────────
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
$$;
