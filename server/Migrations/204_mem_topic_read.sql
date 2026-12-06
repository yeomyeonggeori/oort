-- =============================================================================
-- 204_mem_topic_read.sql — #6504 (기1) / ADR-0196 증보(2026-12-02) · ADR-0219 D2·D8 · ADR-0221 D1 · ADR-0229 R53
--
-- 권한에 맞는 기억 주제 읽기(이름 · 수 · 요약 · 근거)의 단일 DB 판정 계층.
-- 사람 혼자 여는 화면, 채널 답, 진짜 1:1 DM 답(제한 실행 포함)이 모두 같은 핵심 함수를 쓴다.
--
--   1) 기존 함수 보강 (시그니처 · 소유자 · 기존 사보타주 치환 문자열 보존):
--        mem_item_readable_by(uuid, uuid)         뷰어 자신의 membership.history_from_seq 하한 적용
--        mem_item_audience_ok(uuid, uuid, uuid)   게스트 청중 시 1:1 확장 차단(제한 실행) · 다중 독자 답에서
--                                                 개인 항목 차단 · 청중 읽기 하한(audience_history_floor) 적용
--        mem_topic_summary_ok(uuid)               리프 한정 · 현재 유효(미폐기 · 미종결) 항목 검사 보강
--
--   2) 신규 SECURITY DEFINER 함수 7개 (모두 소유자 mem_definer, 기존 권한 규칙 준수):
--        [소유자 전용 — PUBLIC · 런타임 역할 · momo_memory 모두 EXECUTE 회수]
--          mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean)
--          mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer)
--          mem_read_topic_evidence_core(uuid, uuid, uuid, uuid, uuid, boolean)
--        [API 전용 — momo_app 에만 EXECUTE, 함수 내부 session_user 가드 + app.member_id GUC]
--          mem_read_topics(uuid, uuid, timestamptz, uuid, integer)
--          mem_read_topic_evidence(uuid, uuid, uuid)
--        [워커 전용 — momo_memory 에만 EXECUTE, agent_run 행에서 요청자·답 채널 유도]
--          mem_serve_topics(uuid, integer, boolean)
--          mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)
--
-- mem_topic · mem_topic_summary 의 직접 테이블 SELECT 는 momo_app 에 열지 않는다(B-4 유지):
-- 모든 주제 읽기는 위 정의자 함수를 통해서만 네 필드 판정(이름 근거 · 수 · 요약 전체 근거 · 근거 참조)을 지난다.
-- schema_v0.sql 과 기존 마이그레이션 파일은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 기존 항목 읽기 도우미 보강: 뷰어별 history_from_seq 하한 적용 (201 교체) ────────────
CREATE OR REPLACE FUNCTION mem_item_readable_by(p_item_id uuid, p_viewer uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT NOT i.stale
       AND i.source_count > 0
       -- L-2: 「틀렸다·잊었다」로 내린 항목은 이력 화면에서도 보이지 않는다(edited·merged 등은 이력으로 남는다).
       AND (i.retired_reason IS NULL OR i.retired_reason NOT IN ('forgotten', 'wrong'))
       AND (i.space_kind = 'channel'
            OR (i.space_kind = 'personal' AND i.owner_member_id = p_viewer))
       AND public.mem_member_can_read(i.channel_id, p_viewer)
       AND (SELECT pg_catalog.count(*) FROM public.mem_evidence ev
             WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id) >= i.source_count
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
          WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
            AND NOT (
              public.mem_member_can_read(ev.channel_id, p_viewer)
              AND EXISTS (
                SELECT 1 FROM public.message m
                 WHERE m.id = ev.message_id
                   AND m.channel_id = ev.channel_id
                   AND m.workspace_id = ev.workspace_id
                   AND m.deleted_at IS NULL
                   AND m.state <> 'deleted'
                   AND (m.edited_at IS NULL OR m.edited_at <= ev.created_at)
                   AND NOT EXISTS (
                     SELECT 1 FROM public.membership mf
                      WHERE mf.workspace_id = ev.workspace_id
                        AND mf.channel_id = ev.channel_id
                        AND mf.member_id = p_viewer
                        AND mf.left_at IS NULL
                        AND mf.history_from_seq IS NOT NULL
                        AND m.seq < mf.history_from_seq
                   )
              )
            )
       )
       AND EXISTS (
         SELECT 1 FROM public.channel sc
          WHERE sc.id = i.channel_id AND sc.workspace_id = i.workspace_id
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
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
           JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
          WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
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
       )
      FROM public.mem_item i
     WHERE i.id = p_item_id
       AND i.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- ── 2. 기존 항목 서빙 청중 규칙 보강: 게스트 제한 실행 · 개인 항목 다중 독자 차단 · 청중 하한 (199 교체) ──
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
  v_is_1to1_dm boolean;
  v_guest_in_audience boolean;
  v_answer_floor bigint;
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
  ) INTO v_guest_in_audience;

  SELECT (c.kind = 'dm'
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
         (c.kind = 'dm'
          AND NOT v_guest_in_audience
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
    INTO v_is_1to1_dm, v_dm
    FROM public.channel c
   WHERE c.id = p_answer_channel_id AND c.workspace_id = v_ws;
  IF v_dm IS NULL THEN
    RETURN false;
  END IF;
  -- 개인 항목은 다른 독자가 있는 답(1:1 에이전트 DM 밖)에 싣지 않는다(ADR-0196 증보 불변식 2).
  IF v_space = 'personal' AND NOT v_is_1to1_dm THEN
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
  -- 청중 읽기 하한(ADR-0219 D2·D8): 요청자와 답 방의 활성 게스트 하한 가운데 가장 늦은 하한을 적용한다.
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
  IF EXISTS (
    SELECT 1 FROM public.mem_evidence ev
      JOIN public.message m
        ON m.id = ev.message_id
       AND m.channel_id = ev.channel_id
       AND m.workspace_id = ev.workspace_id
     WHERE ev.item_id = p_item_id AND ev.workspace_id = v_ws
       AND (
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

-- ── 3. 기존 주제 요약 판정 도우미 보강: 리프 · 현재 유효 항목 검사 (109 교체; 기존 사보타주 문자열 보존) ──
CREATE OR REPLACE FUNCTION mem_topic_summary_ok(p_topic_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT (t.owner_member_id IS NULL
            OR t.owner_member_id = nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid)
       AND (SELECT pg_catalog.count(*) FROM public.mem_topic ch
             WHERE ch.parent_id = s.topic_id AND ch.workspace_id = s.workspace_id) = 0
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.unnest(s.item_ids) AS x(id)
          WHERE NOT (
            EXISTS (
              SELECT 1 FROM public.mem_item mi
               WHERE mi.id = x.id
                 AND mi.workspace_id = s.workspace_id
                 AND mi.topic_id = s.topic_id
                 AND mi.retired_at IS NULL
                 AND mi.valid_to IS NULL
            )
            AND public.mem_item_readable_by(
                  x.id, nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid)
          )
       )
      FROM public.mem_topic_summary s
      JOIN public.mem_topic t ON t.id = s.topic_id AND t.workspace_id = s.workspace_id
     WHERE s.topic_id = p_topic_id
       AND s.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- ── 4. 주제 읽기 핵심 항목 가시성 판정 (소유자 전용 — 세 독자 자리 공용) ─────────────────
-- p_answer_channel_id IS NULL     -> 사람 혼자 화면(독자 = p_viewer 한 사람, 본인 채널 하한 적용)
-- p_answer_channel_id IS NOT NULL -> 에이전트 답 자리(채널 답 / 제한 실행 / 진짜 1:1 DM, 청중 하한 적용)
-- p_require_open = true           -> 현재 유효 항목(수 · 요약 근거 · 근거 참조: valid_to IS NULL)
-- p_require_open = false          -> 이름 생성 근거 항목(미폐기 · 생존 · 두 경계 및 하한 통과)
CREATE OR REPLACE FUNCTION mem_topic_item_visible(
  p_item_id           uuid,
  p_viewer            uuid,
  p_answer_channel_id uuid,
  p_restricted        boolean,
  p_require_open      boolean
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws                uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_home              uuid;
  v_stale             boolean;
  v_retired           timestamptz;
  v_valid_to          timestamptz;
  v_space             text;
  v_owner             uuid;
  v_source_count      integer;
  v_is_true_1to1_dm   boolean := false;
  v_guest_in_audience boolean := false;
  v_can_widen         boolean := false;
  v_answer_floor      bigint;
BEGIN
  IF v_ws IS NULL OR p_viewer IS NULL OR p_item_id IS NULL THEN
    RETURN false;
  END IF;
  -- 불변식 1: 사람 요청자(활성 · 미삭제 human)를 확인할 수 없으면 결과는 0건.
  IF NOT EXISTS (
    SELECT 1 FROM public.member vm
     WHERE vm.id = p_viewer
       AND vm.workspace_id = v_ws
       AND vm.kind = 'human'
       AND vm.status = 'active'
       AND vm.deleted_at IS NULL
  ) THEN
    RETURN false;
  END IF;

  SELECT i.channel_id, i.stale, i.retired_at, i.valid_to, i.space_kind, i.owner_member_id, i.source_count
    INTO v_home, v_stale, v_retired, v_valid_to, v_space, v_owner, v_source_count
    FROM public.mem_item i
   WHERE i.id = p_item_id
     AND i.workspace_id = v_ws;
  IF NOT FOUND
     OR v_stale
     OR v_retired IS NOT NULL
     OR (COALESCE(p_require_open, true) AND v_valid_to IS NOT NULL)
     OR v_source_count <= 0 THEN
    RETURN false;
  END IF;
  IF v_space NOT IN ('channel', 'personal') THEN
    RETURN false;
  END IF;
  IF v_space = 'personal' AND v_owner IS DISTINCT FROM p_viewer THEN
    RETURN false;
  END IF;
  -- 저장 채널은 그룹 출신 DM · 사람끼리 DM이 아니어야 한다(ADR-0221 D1).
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
  IF NOT public.mem_member_can_read(v_home, p_viewer) THEN
    RETURN false;
  END IF;

  IF p_answer_channel_id IS NOT NULL THEN
    -- 답 자리(채널 답 / 진짜 1:1 DM 답): 스위치 · 요청자 읽기 · 그룹 DM 제외 · 게스트 제한 · 청중 하한.
    IF NOT public.mem_channel_switch(v_home)
       OR NOT public.mem_channel_switch(p_answer_channel_id) THEN
      RETURN false;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.mem_settings s
       WHERE s.workspace_id = v_ws AND s.scope = 'member'
         AND s.member_id = p_viewer AND s.paused
    ) THEN
      RETURN false;
    END IF;
    IF NOT public.mem_member_can_read(p_answer_channel_id, p_viewer) THEN
      RETURN false;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.channel ac
       WHERE ac.id = p_answer_channel_id AND ac.workspace_id = v_ws
         AND (ac.kind <> 'dm'
              OR (ac.dm_key NOT LIKE 'group:%'
                  AND ac.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id
                          AND x.left_at IS NULL) = 2
                  AND EXISTS (SELECT 1 FROM public.membership x
                                JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                               WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id AND x.left_at IS NULL
                                 AND x.member_id = p_viewer AND mm.kind = 'human')
                  AND EXISTS (SELECT 1 FROM public.membership x
                                JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                               WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id AND x.left_at IS NULL
                                 AND mm.kind = 'agent' AND mm.status = 'active' AND mm.deleted_at IS NULL)))
    ) THEN
      RETURN false;
    END IF;

    SELECT (ac.kind = 'dm'
            AND ac.dm_key NOT LIKE 'group:%'
            AND ac.dm_key NOT LIKE 'admitted:%'
            AND (SELECT pg_catalog.count(*) FROM public.membership x
                  WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id) = 2
            AND (SELECT pg_catalog.count(*) FROM public.membership x
                  WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id
                    AND x.left_at IS NULL) = 2
            AND EXISTS (SELECT 1 FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id AND x.left_at IS NULL
                           AND x.member_id = p_viewer AND mm.kind = 'human')
            AND EXISTS (SELECT 1 FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ac.id AND x.workspace_id = ac.workspace_id AND x.left_at IS NULL
                           AND mm.kind = 'agent' AND mm.status = 'active' AND mm.deleted_at IS NULL))
      INTO v_is_true_1to1_dm
      FROM public.channel ac
     WHERE ac.id = p_answer_channel_id AND ac.workspace_id = v_ws;

    -- 개인 항목은 다른 독자가 있는 답(1:1 에이전트 DM 밖)에 싣지 않는다.
    IF v_space = 'personal' AND NOT v_is_true_1to1_dm THEN
      RETURN false;
    END IF;

    -- 요청자가 게스트이거나 답 방에 활성 게스트가 있으면 제한 실행이다.
    SELECT (
      EXISTS (
        SELECT 1 FROM public.workspace_membership wm
         WHERE wm.workspace_id = v_ws AND wm.member_id = p_viewer AND wm.role = 'guest'
      )
      OR EXISTS (
        SELECT 1 FROM public.membership gm
         WHERE gm.workspace_id = v_ws AND gm.channel_id = p_answer_channel_id
           AND gm.member_id = p_viewer AND gm.left_at IS NULL AND gm.role = 'guest'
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
    ) INTO v_guest_in_audience;

    v_can_widen := v_is_true_1to1_dm AND NOT COALESCE(p_restricted, false) AND NOT v_guest_in_audience;

    IF NOT (v_home = p_answer_channel_id OR v_can_widen) THEN
      RETURN false;
    END IF;

    -- 청중 읽기 하한(ADR-0219 D2·D8): 요청자와 답 방의 활성 게스트 하한 가운데 가장 늦은 값.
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
         ms.member_id = p_viewer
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
  END IF;

  IF (SELECT pg_catalog.count(*) FROM public.mem_evidence ev
       WHERE ev.item_id = p_item_id AND ev.workspace_id = v_ws) < v_source_count THEN
    RETURN false;
  END IF;

  -- 모든 근거가 채널 자격 · 뷰어 읽기 · 답 자리 경계 · 원문 생존 · 미수정 · 읽기 하한을 전부 통과해야 한다.
  RETURN NOT EXISTS (
    SELECT 1 FROM public.mem_evidence ev
     WHERE ev.item_id = p_item_id AND ev.workspace_id = v_ws
       AND NOT (
         public.mem_member_can_read(ev.channel_id, p_viewer)
         AND (p_answer_channel_id IS NULL OR public.mem_channel_switch(ev.channel_id))
         AND (p_answer_channel_id IS NULL OR ev.channel_id = p_answer_channel_id OR v_can_widen)
         AND EXISTS (
           SELECT 1 FROM public.channel ec
            WHERE ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
              AND (ec.kind <> 'dm'
                   OR (ec.dm_key NOT LIKE 'group:%'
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
                               AND mm.kind = 'human') = 1))
         )
         AND EXISTS (
           SELECT 1 FROM public.message m
            WHERE m.id = ev.message_id
              AND m.channel_id = ev.channel_id
              AND m.workspace_id = ev.workspace_id
              AND m.deleted_at IS NULL
              AND m.state <> 'deleted'
              AND (m.edited_at IS NULL OR m.edited_at <= ev.created_at)
              AND (
                CASE
                  WHEN p_answer_channel_id IS NOT NULL AND ev.channel_id = p_answer_channel_id THEN
                    v_answer_floor IS NULL OR m.seq >= v_answer_floor
                  ELSE
                    NOT EXISTS (
                      SELECT 1 FROM public.membership mf
                       WHERE mf.workspace_id = ev.workspace_id
                         AND mf.channel_id = ev.channel_id
                         AND mf.member_id = p_viewer
                         AND mf.left_at IS NULL
                         AND mf.history_from_seq IS NOT NULL
                         AND m.seq < mf.history_from_seq
                    )
                END
              )
         )
       )
  );
END
$$;

-- ── 5. 주제 읽기 본체 (소유자 전용 — 권한·유효성 선판정 → 묶기·세기 → 정렬·자르기 → 요약·근거) ──
CREATE OR REPLACE FUNCTION mem_read_topics_core(
  p_viewer            uuid,
  p_channel_id        uuid,
  p_topic_id          uuid,
  p_answer_channel_id uuid,
  p_restricted        boolean,
  p_before_at         timestamptz,
  p_before_id         uuid,
  p_limit             integer
)
RETURNS TABLE (
  topic_id           uuid,
  channel_id         uuid,
  parent_id          uuid,
  depth              smallint,
  label              text,
  path               text[],
  item_count         integer,
  summary            text,
  summary_created_at timestamptz,
  latest_item_at     timestamptz,
  evidence           jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws        uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_limit     integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 101);
  v_before_id uuid := COALESCE(p_before_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_restr     boolean := COALESCE(p_restricted, false);
  v_target_ch uuid;
BEGIN
  IF v_ws IS NULL OR p_viewer IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.member vm
     WHERE vm.id = p_viewer
       AND vm.workspace_id = v_ws
       AND vm.kind = 'human'
       AND vm.status = 'active'
       AND vm.deleted_at IS NULL
  ) THEN
    RETURN;
  END IF;
  IF p_topic_id IS NOT NULL THEN
    SELECT x.channel_id INTO v_target_ch
      FROM public.mem_topic x
     WHERE x.id = p_topic_id AND x.workspace_id = v_ws;
    IF NOT FOUND THEN
      RETURN;
    END IF;
    IF p_channel_id IS NOT NULL AND p_channel_id <> v_target_ch THEN
      RETURN;
    END IF;
  ELSE
    v_target_ch := p_channel_id;
  END IF;

  RETURN QUERY
  WITH RECURSIVE valid_topics (
    id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, path
  ) AS (
    -- 루트 주제(depth=0): 이름을 낳은 항목(created_by_item_id)이 존재하고 두 경계·하한 안에 있어야 한다.
    SELECT t.id, t.workspace_id, t.channel_id, t.parent_id, t.depth,
           t.owner_member_id, t.label, ARRAY[t.label]::text[]
      FROM public.mem_topic t
     WHERE t.workspace_id = v_ws
       AND t.parent_id IS NULL
       AND t.depth = 0
       AND (v_target_ch IS NULL OR t.channel_id = v_target_ch)
       AND t.channel_id IN (
         SELECT ms.channel_id FROM public.membership ms
          WHERE ms.workspace_id = v_ws AND ms.member_id = p_viewer AND ms.left_at IS NULL
       )
       AND (t.owner_member_id IS NULL OR t.owner_member_id = p_viewer)
       AND t.created_by_item_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.mem_item ci
          WHERE ci.id = t.created_by_item_id
            AND ci.workspace_id = t.workspace_id
            AND ci.channel_id = t.channel_id
            AND ci.owner_member_id IS NOT DISTINCT FROM t.owner_member_id
       )
       AND public.mem_topic_item_visible(
             t.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false)
    UNION ALL
    -- 하위 주제(depth 1..3): 조상 이름과 자기 이름 근거(created_by_item_id) 모두 확인돼야 통과.
    -- 근거가 없는 분할 하위 주제(created_by_item_id IS NULL)와 그 하위 경로는 숨긴다.
    SELECT c.id, c.workspace_id, c.channel_id, c.parent_id, c.depth,
           c.owner_member_id, c.label, vt.path || c.label
      FROM public.mem_topic c
      JOIN valid_topics vt
        ON vt.id = c.parent_id
       AND vt.workspace_id = c.workspace_id
       AND vt.channel_id = c.channel_id
       AND vt.owner_member_id IS NOT DISTINCT FROM c.owner_member_id
     WHERE c.depth <= 3
       AND c.created_by_item_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.mem_item ci
          WHERE ci.id = c.created_by_item_id
            AND ci.workspace_id = c.workspace_id
            AND ci.channel_id = c.channel_id
            AND ci.owner_member_id IS NOT DISTINCT FROM c.owner_member_id
       )
       AND public.mem_topic_item_visible(
             c.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false)
  ),
  -- 선판정: 묶기 · 세기 · 정렬 · 자르기 전에 권한과 현재 유효성을 DB에서 먼저 판정한다.
  visible_items AS (
    SELECT i.id, i.topic_id, i.channel_id, i.recorded_at
      FROM public.mem_item i
      JOIN valid_topics vt
        ON vt.id = i.topic_id
       AND vt.workspace_id = i.workspace_id
       AND vt.channel_id = i.channel_id
       AND vt.owner_member_id IS NOT DISTINCT FROM i.owner_member_id
     WHERE i.workspace_id = v_ws
       AND (p_topic_id IS NULL OR vt.id = p_topic_id)
       AND public.mem_topic_item_visible(
             i.id, p_viewer, p_answer_channel_id, v_restr, true)
  ),
  -- 수: 지금 유효하고 보여 줄 수 있는 항목만 센다. 0개인 주제는 제외한다.
  counted_topics AS (
    SELECT vt.id, vt.channel_id, vt.parent_id, vt.depth, vt.owner_member_id, vt.label, vt.path,
           pg_catalog.count(vi.id)::integer AS item_count,
           pg_catalog.max(vi.recorded_at) AS latest_item_at
      FROM valid_topics vt
      JOIN visible_items vi ON vi.topic_id = vt.id
     GROUP BY vt.id, vt.channel_id, vt.parent_id, vt.depth, vt.owner_member_id, vt.label, vt.path
    HAVING pg_catalog.count(vi.id) > 0
  ),
  -- 순서와 자르기는 선판정 · 집계 뒤에 적용한다.
  paged_topics AS (
    SELECT ct.*
      FROM counted_topics ct
     WHERE (p_topic_id IS NOT NULL
            OR p_before_at IS NULL
            OR (ct.latest_item_at, ct.id) < (p_before_at, v_before_id))
     ORDER BY ct.latest_item_at DESC, ct.id DESC
     LIMIT v_limit
  )
  SELECT pt.id,
         pt.channel_id,
         pt.parent_id,
         pt.depth,
         pt.label,
         pt.path,
         pt.item_count,
         sm.body,
         sm.created_at,
         pt.latest_item_at,
         COALESCE(
           (SELECT pg_catalog.jsonb_agg(ev_obj ORDER BY ev_at DESC, ev_seq DESC, ev_msg_id)
              FROM (
                SELECT pg_catalog.jsonb_build_object(
                         'itemId', vi.id,
                         'messageId', ev.message_id,
                         'channelId', ev.channel_id,
                         'seq', m.seq
                       ) AS ev_obj,
                       vi.recorded_at AS ev_at,
                       m.seq AS ev_seq,
                       ev.message_id AS ev_msg_id
                  FROM visible_items vi
                  JOIN public.mem_evidence ev
                    ON ev.item_id = vi.id
                   AND ev.workspace_id = v_ws
                  JOIN public.message m
                    ON m.id = ev.message_id
                   AND m.channel_id = ev.channel_id
                   AND m.workspace_id = ev.workspace_id
                   AND m.deleted_at IS NULL
                   AND m.state <> 'deleted'
                 WHERE vi.topic_id = pt.id
                 ORDER BY vi.recorded_at DESC, m.seq DESC, ev.message_id
                 LIMIT 200
              ) ev_rows),
           '[]'::jsonb
         )
    FROM paged_topics pt
    -- 요약: 요약에 쓰인 항목과 그 근거 전부가 두 경계를 통과하고 지금도 유효해야 한다. 하나라도 빠지면 비운다.
    LEFT JOIN LATERAL (
      SELECT s.body, s.created_at
        FROM public.mem_topic_summary s
       WHERE s.topic_id = pt.id
         AND s.workspace_id = v_ws
         AND s.channel_id = pt.channel_id
         AND NOT EXISTS (
               SELECT 1 FROM public.mem_topic child
                WHERE child.parent_id = pt.id AND child.workspace_id = v_ws
             )
         AND pg_catalog.cardinality(s.item_ids) >= 1
         AND NOT EXISTS (
               SELECT 1
                 FROM pg_catalog.unnest(s.item_ids) AS si(id)
                WHERE NOT (
                  EXISTS (
                    SELECT 1 FROM public.mem_item mi
                     WHERE mi.id = si.id
                       AND mi.workspace_id = v_ws
                       AND mi.topic_id = pt.id
                       AND mi.channel_id = pt.channel_id
                       AND mi.owner_member_id IS NOT DISTINCT FROM pt.owner_member_id
                  )
                  AND public.mem_topic_item_visible(
                        si.id, p_viewer, p_answer_channel_id, v_restr, true)
                )
             )
    ) sm ON true
   ORDER BY pt.latest_item_at DESC, pt.id DESC;
END
$$;

-- ── 6. 주제 근거 참조 다시 열기 본체 (소유자 전용 — 열 때도 같은 판정을 다시 적용) ───────
CREATE OR REPLACE FUNCTION mem_read_topic_evidence_core(
  p_viewer            uuid,
  p_topic_id          uuid,
  p_item_id           uuid,
  p_message_id        uuid,
  p_answer_channel_id uuid,
  p_restricted        boolean
)
RETURNS TABLE (
  topic_id   uuid,
  item_id    uuid,
  message_id uuid,
  channel_id uuid,
  seq        bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws        uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_restr     boolean := COALESCE(p_restricted, false);
  v_target_ch uuid;
BEGIN
  IF v_ws IS NULL OR p_viewer IS NULL OR p_topic_id IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.member vm
     WHERE vm.id = p_viewer
       AND vm.workspace_id = v_ws
       AND vm.kind = 'human'
       AND vm.status = 'active'
       AND vm.deleted_at IS NULL
  ) THEN
    RETURN;
  END IF;
  SELECT x.channel_id INTO v_target_ch
    FROM public.mem_topic x
   WHERE x.id = p_topic_id AND x.workspace_id = v_ws;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH RECURSIVE valid_topics (
    id, workspace_id, channel_id, parent_id, depth, owner_member_id
  ) AS (
    SELECT t.id, t.workspace_id, t.channel_id, t.parent_id, t.depth, t.owner_member_id
      FROM public.mem_topic t
     WHERE t.workspace_id = v_ws
       AND t.parent_id IS NULL
       AND t.depth = 0
       AND t.channel_id = v_target_ch
       AND t.channel_id IN (
         SELECT ms.channel_id FROM public.membership ms
          WHERE ms.workspace_id = v_ws AND ms.member_id = p_viewer AND ms.left_at IS NULL
       )
       AND (t.owner_member_id IS NULL OR t.owner_member_id = p_viewer)
       AND t.created_by_item_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.mem_item ci
          WHERE ci.id = t.created_by_item_id
            AND ci.workspace_id = t.workspace_id
            AND ci.channel_id = t.channel_id
            AND ci.owner_member_id IS NOT DISTINCT FROM t.owner_member_id
       )
       AND public.mem_topic_item_visible(
             t.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false)
    UNION ALL
    SELECT c.id, c.workspace_id, c.channel_id, c.parent_id, c.depth, c.owner_member_id
      FROM public.mem_topic c
      JOIN valid_topics vt
        ON vt.id = c.parent_id
       AND vt.workspace_id = c.workspace_id
       AND vt.channel_id = c.channel_id
       AND vt.owner_member_id IS NOT DISTINCT FROM c.owner_member_id
     WHERE c.depth <= 3
       AND c.created_by_item_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.mem_item ci
          WHERE ci.id = c.created_by_item_id
            AND ci.workspace_id = c.workspace_id
            AND ci.channel_id = c.channel_id
            AND ci.owner_member_id IS NOT DISTINCT FROM c.owner_member_id
       )
       AND public.mem_topic_item_visible(
             c.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false)
  )
  SELECT vt.id, i.id, ev.message_id, ev.channel_id, m.seq
    FROM valid_topics vt
    JOIN public.mem_item i
      ON i.topic_id = vt.id
     AND i.workspace_id = vt.workspace_id
     AND i.channel_id = vt.channel_id
     AND i.owner_member_id IS NOT DISTINCT FROM vt.owner_member_id
    JOIN public.mem_evidence ev
      ON ev.item_id = i.id
     AND ev.workspace_id = v_ws
    JOIN public.message m
      ON m.id = ev.message_id
     AND m.channel_id = ev.channel_id
     AND m.workspace_id = ev.workspace_id
     AND m.deleted_at IS NULL
     AND m.state <> 'deleted'
   WHERE vt.id = p_topic_id
     AND (p_item_id IS NULL OR i.id = p_item_id)
     AND (p_message_id IS NULL OR ev.message_id = p_message_id)
     AND public.mem_topic_item_visible(
           i.id, p_viewer, p_answer_channel_id, v_restr, true)
   ORDER BY i.recorded_at DESC, m.seq DESC, ev.message_id
   LIMIT 200;
END
$$;

-- ── 7. API 진입점 (momo_app 전용, session_user 가드 + app.member_id GUC) ──────────────────
CREATE OR REPLACE FUNCTION mem_read_topics(
  p_channel_id uuid        DEFAULT NULL,
  p_topic_id   uuid        DEFAULT NULL,
  p_before_at  timestamptz DEFAULT NULL,
  p_before_id  uuid        DEFAULT NULL,
  p_limit      integer     DEFAULT 20
)
RETURNS TABLE (
  topic_id           uuid,
  channel_id         uuid,
  parent_id          uuid,
  depth              smallint,
  label              text,
  path               text[],
  item_count         integer,
  summary            text,
  summary_created_at timestamptz,
  latest_item_at     timestamptz,
  evidence           jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text), false) THEN
    RAISE EXCEPTION 'mem_read_topics: only the API role may read topics' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT * FROM public.mem_read_topics_core(
    nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid,
    p_channel_id,
    p_topic_id,
    NULL,
    false,
    p_before_at,
    p_before_id,
    p_limit
  );
END
$$;

CREATE OR REPLACE FUNCTION mem_read_topic_evidence(
  p_topic_id   uuid,
  p_item_id    uuid DEFAULT NULL,
  p_message_id uuid DEFAULT NULL
)
RETURNS TABLE (
  topic_id   uuid,
  item_id    uuid,
  message_id uuid,
  channel_id uuid,
  seq        bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text), false) THEN
    RAISE EXCEPTION 'mem_read_topic_evidence: only the API role may read topic evidence' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT * FROM public.mem_read_topic_evidence_core(
    nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid,
    p_topic_id,
    p_item_id,
    p_message_id,
    NULL,
    false
  );
END
$$;

-- ── 8. 워커(에이전트 답) 진입점 (momo_memory 전용, agent_run 행에서 요청자·답 채널 유도) ──
CREATE OR REPLACE FUNCTION mem_serve_topics(
  p_run_id     uuid,
  p_limit      integer DEFAULT 10,
  p_restricted boolean DEFAULT false
)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  topic_id            uuid,
  channel_id          uuid,
  parent_id           uuid,
  depth               smallint,
  label               text,
  path                text[],
  item_count          integer,
  summary             text,
  summary_created_at  timestamptz,
  latest_item_at      timestamptz,
  evidence            jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws      uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_req     uuid;
  v_limit   integer := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topics: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id INTO v_channel
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topics: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT v_req, v_channel, c.topic_id, c.channel_id, c.parent_id, c.depth,
         c.label, c.path, c.item_count, c.summary, c.summary_created_at,
         c.latest_item_at, c.evidence
    FROM public.mem_read_topics_core(
           v_req, NULL, NULL, v_channel, COALESCE(p_restricted, false), NULL, NULL, v_limit
         ) c;
END
$$;

CREATE OR REPLACE FUNCTION mem_serve_topic_evidence(
  p_run_id     uuid,
  p_topic_id   uuid,
  p_item_id    uuid    DEFAULT NULL,
  p_message_id uuid    DEFAULT NULL,
  p_restricted boolean DEFAULT false
)
RETURNS TABLE (
  topic_id   uuid,
  item_id    uuid,
  message_id uuid,
  channel_id uuid,
  seq        bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws      uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_req     uuid;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id INTO v_channel
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT c.topic_id, c.item_id, c.message_id, c.channel_id, c.seq
    FROM public.mem_read_topic_evidence_core(
           v_req, p_topic_id, p_item_id, p_message_id, v_channel, COALESCE(p_restricted, false)
         ) c;
END
$$;

-- ── 9. 소유자 · 실행 권한 잠금 (기존 104 · 109 · 110 · 147 규칙과 동일) ───────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean)',
    'mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer)',
    'mem_read_topic_evidence_core(uuid, uuid, uuid, uuid, uuid, boolean)',
    'mem_read_topics(uuid, uuid, timestamptz, uuid, integer)',
    'mem_read_topic_evidence(uuid, uuid, uuid)',
    'mem_serve_topics(uuid, integer, boolean)',
    'mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION public.%s OWNER TO mem_definer', f);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text;
  runtime_roles text[] := ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
  owner_only text[] := ARRAY[
    'mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean)',
    'mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer)',
    'mem_read_topic_evidence_core(uuid, uuid, uuid, uuid, uuid, boolean)'
  ];
  api_only text[] := ARRAY[
    'mem_read_topics(uuid, uuid, timestamptz, uuid, integer)',
    'mem_read_topic_evidence(uuid, uuid, uuid)'
  ];
  worker_only text[] := ARRAY[
    'mem_serve_topics(uuid, integer, boolean)',
    'mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)'
  ];
BEGIN
  FOREACH f IN ARRAY owner_only LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM momo_memory', f);
    END IF;
  END LOOP;

  FOREACH f IN ARRAY api_only LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM momo_memory', f);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
    END IF;
  END LOOP;

  FOREACH f IN ARRAY worker_only LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
    END IF;
  END LOOP;
END
$$;

-- ── 자기 검사 ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOR f IN SELECT p.proname FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = current_schema() AND p.prosecdef AND p.proname LIKE 'mem\_%'
              AND pg_get_userbyid(p.proowner) <> 'mem_definer' LOOP
    RAISE EXCEPTION 'SECURITY DEFINER function % is not owned by mem_definer', f;
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'mem_read_topics(uuid,uuid,timestamp with time zone,uuid,integer)',
    'mem_read_topic_evidence(uuid,uuid,uuid)',
    'mem_serve_topics(uuid,integer,boolean)',
    'mem_serve_topic_evidence(uuid,uuid,uuid,uuid,boolean)',
    'mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)',
    'mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamp with time zone,uuid,integer)',
    'mem_read_topic_evidence_core(uuid,uuid,uuid,uuid,uuid,boolean)'
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_proc p, pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
       WHERE p.oid = to_regprocedure('public.' || f) AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'PUBLIC can still execute %', f;
    END IF;
  END LOOP;
END $$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처; 110 것 80개 + 이 파일 7개 = 87개) ──
DO $$
DECLARE
  f text;
  allow text[] := ARRAY[
    'mem_accept_proposal(uuid)', 'mem_add_item(uuid,text,text,text,uuid[],real,boolean,text,text)',
    'mem_adjust_tokens(bigint)', 'mem_advance_cursor(uuid,bigint,uuid,timestamp with time zone)',
    'mem_apply_digest(uuid,uuid,text,bigint,bigint,text,uuid[],text,text,text,uuid[],timestamp with time zone[],timestamp with time zone)',
    'mem_channel_eligible(uuid)', 'mem_channel_switch(uuid)', 'mem_cons_accept(uuid,uuid)',
    'mem_cons_apply(uuid,uuid,text)', 'mem_cons_begin(uuid,uuid,double precision,timestamp with time zone)',
    'mem_cons_close_item(uuid,uuid,uuid,uuid)', 'mem_cons_decay(uuid,integer)',
    'mem_cons_defer(uuid,uuid,text)', 'mem_cons_defer_pair(uuid,uuid)',
    'mem_cons_finish(uuid,uuid,boolean,integer)', 'mem_cons_merge_items(uuid,uuid,uuid,uuid)',
    'mem_cons_note_pair(uuid,uuid,text)', 'mem_cons_pairs(uuid,real,real,integer)',
    'mem_cons_propose(text,uuid,uuid)', 'mem_cons_purge_proposals(uuid)', 'mem_cons_reconcile(uuid)',
    'mem_cons_release(uuid[],text)', 'mem_cons_renew(uuid,uuid,double precision)',
    'mem_cons_retention(uuid,integer,integer,integer)', 'mem_cons_retire_dead(uuid,integer)',
    'mem_cons_revert(uuid)', 'mem_cons_revert_core(uuid,uuid)', 'mem_cursor_state(uuid)',
    'mem_digest_audience_ok(uuid,uuid,uuid)', 'mem_digest_evidence_ok(uuid)',
    'mem_digest_index(uuid,text,bigint)', 'mem_digest_live(uuid)',
    'mem_digest_rollup_inputs(uuid,uuid,text,bigint,bigint)', 'mem_drop_digest(uuid)',
    'mem_edit_item(uuid,text,text)', 'mem_embedding_stats(text)', 'mem_forget_item(uuid)',
    'mem_item_audience_ok(uuid,uuid,uuid)', 'mem_item_embedding_cleanup()', 'mem_item_evidence_ok(uuid)',
    'mem_item_guest_authored(uuid)', 'mem_item_live(uuid)', 'mem_item_readable_by(uuid,uuid)',
    'mem_items_to_embed(text,integer)', 'mem_message_changed()', 'mem_proposal_decider(uuid)',
    'mem_proposal_evidence_ok(uuid)', 'mem_propose_item(uuid,text,text,text,uuid[])',
    'mem_read_topic_evidence(uuid,uuid,uuid)',
    'mem_read_topic_evidence_core(uuid,uuid,uuid,uuid,uuid,boolean)',
    'mem_read_topics(uuid,uuid,timestamp with time zone,uuid,integer)',
    'mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamp with time zone,uuid,integer)',
    'mem_record_serving(uuid,uuid,uuid[],uuid[],integer,integer,integer)', 'mem_reject_proposal(uuid)',
    'mem_reset_workspace(bigint)', 'mem_summary_provider()',
    'mem_reserve_tokens(bigint,bigint)', 'mem_revert_consolidation(uuid)',
    'mem_search_items(text,integer,uuid,text)',
    'mem_search_items_core(uuid,text,integer,uuid,boolean,uuid,text)',
    'mem_search_items_for(uuid,text,integer,uuid)',
    'mem_search_items_fused(uuid,text,integer,uuid,text,text,real,real)',
    'mem_serve_candidates(uuid,bigint,integer,integer)', 'mem_serve_gate(uuid)',
    'mem_serve_items(uuid,integer,integer)',
    'mem_serve_items_fused(uuid,integer,integer,text,text,real,real)', 'mem_serve_query(uuid)',
    'mem_serve_requester(uuid)',
    'mem_serve_topic_evidence(uuid,uuid,uuid,uuid,boolean)',
    'mem_serve_topics(uuid,integer,boolean)',
    'mem_serving_of(uuid)', 'mem_serving_record_of(uuid)',
    'mem_set_item_embedding(uuid,text,text)', 'mem_stale_digests(integer,integer)',
    'mem_suppressed_messages(uuid,uuid[])', 'mem_token_budget(bigint)',
    'mem_topic_assign(uuid,uuid,text,integer)', 'mem_topic_gc(uuid)',
    'mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)',
    'mem_topic_leaves(uuid)',
    'mem_topic_revert(uuid)', 'mem_topic_set_summary(uuid,text,uuid[],text,text)',
    'mem_topic_split_apply(uuid,text[],uuid[],integer[],integer)',
    'mem_topic_split_candidates(uuid,integer,integer)', 'mem_topic_summary_ok(uuid)',
    'mem_topic_summary_work(uuid,integer,integer,integer)', 'mem_topic_unassigned(uuid,integer)'
  ];
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p
            WHERE p.prosecdef AND pg_get_userbyid(p.proowner) = 'mem_definer'
              AND p.oid::regprocedure::text <> ALL (allow) LOOP
    RAISE EXCEPTION 'SECURITY DEFINER function % owned by mem_definer is not in the allow-list', f;
  END LOOP;
END $$;
