-- =============================================================================
-- <NNN>_mem_topic_read_followup.sql — #6544 (#6504 보안 검수 후속)
--   근거: ADR-0196 증보(2026-12-02, 불변식 1~3 · 기1) · ADR-0219 D2·D8 · ADR-0221 D1
--
-- #6504(207_mem_topic_read.sql)의 보안 검수 Medium 2건과 기록 1건을 닫는다.
--
--   1) Acceptance 1 — 공간 전체·채널 주제 목록의 요청당 판정 비용 상한과 다음 쪽 넘김:
--        * mem_item 에 주제 배정·현재 유효(미퇴역·미종결·미노후) 부분 색인 3개 추가.
--        * mem_read_topics_core 가 전체 주제/항목을 다 훑지 않고 최근 유효 항목부터
--          내림차순으로 훑으며 요청당 주제 후보 60개 · 항목 가시성 판정 300회 상한에서
--          깨끗한 (recorded_at, topic_id) 경계로 끊고 다음 쪽 워터마크(next_before_at,
--          next_before_id)를 돌려준다. 상한을 넘는 나머지는 다음 쪽으로 이어지며,
--          API 계층이 워터마크를 AEAD 봉인 커서로 감싸 숨긴 주제 ID·시각·수를 노출하지 않는다.
--        * mem_read_topic_evidence_core 도 단일 주제의 조상 경로만 상향(최대 4홉) 확인하고
--          미퇴역·미종결·미노후 항목으로 선좁히기한다.
--
--   2) Acceptance 2 — 워커의 「제한된 실행」 표지를 DB가 agent_run 행에서 유도:
--        * agent_run.restricted boolean NOT NULL DEFAULT false 가산 열 추가(PG 11+ 메타데이터 전용).
--        * mem_serve_topics · mem_serve_topic_evidence 가 agent_run 행(r.restricted ·
--          r.parent_run_id IS NOT NULL · r.depth > 0 · 직접 사람 트리거 여부)에서 제한 실행
--          여부를 DB가 직접 유도한다.
--        * 기존 시그니처의 p_restricted boolean DEFAULT false 는 하위 호환·단조 축소(true로
--          더 좁히기만 가능)로만 남기며, 호출자가 false를 넘겨도 DB가 유도한 제한 실행을
--          절대 넓히지 않는다.
--
--   3) Acceptance 3 — 방 하한 계산 재검토 주석 기록:
--        * mem_item_audience_ok · mem_topic_item_visible 의 방 하한(v_answer_floor) 계산 자리에
--          「일반 멤버에게 공유 방 읽기 하한이 생기는 길이 새로 생기면 방 하한 계산을 다시 본다」
--          는 경계 주석과 COMMENT ON FUNCTION 을 기록한다.
--
-- 기존 함수 시그니처(oid::regprocedure) · 소유자(mem_definer) · L-9 허용 목록(87개) ·
-- 기존 사보타주 치환 문자열(mem_item_conformance_pg 등)을 보존한다.
-- schema_v0.sql 과 기존 마이그레이션(001..207)은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. agent_run.restricted 가산 열 (#6544 Acceptance 2) ─────────────────────────────────
-- LOCK NOTE (운영): agent_run 의 ALTER TABLE 은 커밋까지 ACCESS EXCLUSIVE 를 쥔다.
-- NOT NULL DEFAULT false 는 PG 11+ 메타데이터 전용이며 기존 행은 모두 false다.
ALTER TABLE agent_run
  ADD COLUMN IF NOT EXISTS restricted boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN agent_run.restricted IS
  '#6544 (ADR-0196 증보 불변식 2·3, ADR-0219 D8): 서버가 실행을 만들 때 기록하는 제한 실행 표지. 참이면 1:1 DM에서도 답 채널 밖 기억으로 넓히지 않는다.';

-- ── 2. 주제 읽기 유한 스캔용 부분 색인 (#6544 Acceptance 1) ────────────────────────────────
CREATE INDEX IF NOT EXISTS mem_item_topic_open_recent_idx
  ON mem_item (workspace_id, recorded_at DESC, topic_id DESC, id DESC)
  WHERE topic_id IS NOT NULL AND retired_at IS NULL AND valid_to IS NULL AND NOT stale;

CREATE INDEX IF NOT EXISTS mem_item_topic_open_channel_recent_idx
  ON mem_item (workspace_id, channel_id, recorded_at DESC, topic_id DESC, id DESC)
  WHERE topic_id IS NOT NULL AND retired_at IS NULL AND valid_to IS NULL AND NOT stale;

CREATE INDEX IF NOT EXISTS mem_item_topic_open_by_topic_idx
  ON mem_item (workspace_id, topic_id, recorded_at DESC, id DESC)
  WHERE topic_id IS NOT NULL AND retired_at IS NULL AND valid_to IS NULL AND NOT stale;

-- ── 3. 방 하한 재검토 주석 기록: mem_item_audience_ok (#6544 Acceptance 3) ──────────────────
-- 본문 로직과 기존 사보타주 치환 문자열은 207_mem_topic_read.sql 과 동일하게 유지한다.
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

COMMENT ON FUNCTION public.mem_item_audience_ok(uuid, uuid, uuid) IS
  '#6544 기록: 방 하한(v_answer_floor)은 현재 요청자와 답 방 활성 게스트의 history_from_seq만 집계한다. 일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면 방 하한 계산을 다시 본다.';

-- ── 4. 방 하한 재검토 주석 기록: mem_topic_item_visible (#6544 Acceptance 3) ───────────────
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

COMMENT ON FUNCTION public.mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean) IS
  '#6544 기록: 방 하한(v_answer_floor)은 현재 요청자와 답 방 활성 게스트의 history_from_seq만 집계한다. 일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면 방 하한 계산을 다시 본다.';

-- ── 5. 유한 판정 상한 주제 읽기 본체 (#6544 Acceptance 1) ──────────────────────────────────
-- 반환 열에 다음 쪽 봉인 워터마크(next_before_at, next_before_id)를 더하므로 DROP 후 재생성한다.
-- 인자 시그니처(oid::regprocedure)는 207과 동일하게 유지된다.
DROP FUNCTION IF EXISTS public.mem_read_topics(uuid, uuid, timestamptz, uuid, integer);
DROP FUNCTION IF EXISTS public.mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer);

CREATE FUNCTION public.mem_read_topics_core(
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
  evidence           jsonb,
  next_before_at     timestamptz,
  next_before_id     uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws                uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_limit             integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
  v_before_id         uuid := COALESCE(p_before_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_restr             boolean := COALESCE(p_restricted, false);
  -- #6544 Acceptance 1: 요청 1회당 판정 비용 상한 (가장 작은 보수적 기본값).
  -- 주제 수백 · 항목 수천 공간에서도 한 요청이 돌리는 판정 횟수와 시간을 상수로 묶는다.
  v_topic_scan_cap    integer := 60;
  v_judgment_cap      integer := 300;
  v_target_ch         uuid := p_channel_id;
  v_ans_is_dm         boolean := false;
  v_ans_is_1to1       boolean := false;
  v_ans_guest         boolean := false;
  v_ans_can_widen     boolean := false;
  v_viewer_channels   uuid[];
  v_seen_topics       uuid[] := ARRAY[]::uuid[];
  v_valid_topic_ids   uuid[] := ARRAY[]::uuid[];
  v_valid_parents     uuid[] := ARRAY[]::uuid[];
  v_valid_depths      smallint[] := ARRAY[]::smallint[];
  v_valid_labels      text[] := ARRAY[]::text[];
  v_valid_paths       jsonb[] := ARRAY[]::jsonb[];
  v_valid_idx         integer;
  v_topics_checked    integer := 0;
  v_judgments         integer := 0;
  v_emitted           integer := 0;
  v_has_more          boolean := false;
  v_next_at           timestamptz := NULL;
  v_next_id           uuid := NULL;
  v_last_emitted_at   timestamptz := NULL;
  v_last_emitted_id   uuid := NULL;
  v_cur_pair_at       timestamptz := NULL;
  v_cur_pair_id       uuid := NULL;
  v_prev_pair_at      timestamptz := NULL;
  v_prev_pair_id      uuid := NULL;
  v_cand              record;
  v_node              record;
  v_prev_item         record;
  v_ti                record;
  v_cur_node_id       uuid;
  v_hops              integer;
  v_chain_ok          boolean;
  v_path              text[];
  v_leaf_parent       uuid;
  v_leaf_depth        smallint;
  v_leaf_label        text;
  v_earlier_visible   boolean;
  v_raw_open_cnt      integer;
  v_vis_ids           uuid[];
  v_item_ok           boolean;
  v_topic_latest      timestamptz;
  v_sum_body          text;
  v_sum_at            timestamptz;
  v_ev_json           jsonb;
  v_out_topic_ids     uuid[] := ARRAY[]::uuid[];
  v_out_channel_ids   uuid[] := ARRAY[]::uuid[];
  v_out_parent_ids    uuid[] := ARRAY[]::uuid[];
  v_out_depths        smallint[] := ARRAY[]::smallint[];
  v_out_labels        text[] := ARRAY[]::text[];
  v_out_paths         jsonb[] := ARRAY[]::jsonb[];
  v_out_item_counts   integer[] := ARRAY[]::integer[];
  v_out_summaries     text[] := ARRAY[]::text[];
  v_out_sum_ats       timestamptz[] := ARRAY[]::timestamptz[];
  v_out_latest_ats    timestamptz[] := ARRAY[]::timestamptz[];
  v_out_evidences     jsonb[] := ARRAY[]::jsonb[];
  v_idx               integer;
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
  END IF;

  IF p_answer_channel_id IS NOT NULL THEN
    -- 답 자리(채널 답 / 제한 실행 / 진짜 1:1 DM): 넓힐 수 없으면 답 채널로 미리 좁힌다.
    IF NOT public.mem_channel_switch(p_answer_channel_id)
       OR NOT public.mem_member_can_read(p_answer_channel_id, p_viewer)
       OR EXISTS (
         SELECT 1 FROM public.mem_settings s
          WHERE s.workspace_id = v_ws AND s.scope = 'member'
            AND s.member_id = p_viewer AND s.paused
       ) THEN
      RETURN;
    END IF;
    SELECT (ac.kind = 'dm'),
           (ac.kind = 'dm'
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
      INTO v_ans_is_dm, v_ans_is_1to1
      FROM public.channel ac
     WHERE ac.id = p_answer_channel_id AND ac.workspace_id = v_ws;
    IF NOT FOUND OR (v_ans_is_dm AND NOT COALESCE(v_ans_is_1to1, false)) THEN
      RETURN;
    END IF;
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
    ) INTO v_ans_guest;
    v_ans_can_widen := COALESCE(v_ans_is_1to1, false) AND NOT v_restr AND NOT COALESCE(v_ans_guest, false);
    IF NOT v_ans_can_widen THEN
      IF v_target_ch IS NOT NULL AND v_target_ch <> p_answer_channel_id THEN
        RETURN;
      END IF;
      v_target_ch := p_answer_channel_id;
    END IF;
  END IF;

  -- 뷰어가 현재 활성 멤버인 채널만 후보로 좁힌다(비멤버 채널은 스캔·예산에서 아예 제외).
  SELECT COALESCE(pg_catalog.array_agg(ms.channel_id), ARRAY[]::uuid[])
    INTO v_viewer_channels
    FROM public.membership ms
   WHERE ms.workspace_id = v_ws
     AND ms.member_id = p_viewer
     AND ms.left_at IS NULL
     AND (v_target_ch IS NULL OR ms.channel_id = v_target_ch);
  IF pg_catalog.cardinality(v_viewer_channels) = 0 THEN
    RETURN;
  END IF;

  -- 현재 유효(미퇴역·미종결·미노후)하고 주제에 배정된 항목을 최신순으로 훑으며
  -- 권한·이름 근거·항목 수를 선판정한다.
  <<scan_loop>>
  FOR v_cand IN
    SELECT i.id AS item_id,
           i.topic_id AS cand_topic_id,
           i.channel_id AS cand_channel_id,
           i.owner_member_id AS cand_owner_id,
           i.recorded_at AS cand_recorded_at
      FROM public.mem_item i
     WHERE i.workspace_id = v_ws
       AND i.topic_id IS NOT NULL
       AND (p_topic_id IS NULL OR i.topic_id = p_topic_id)
       AND i.retired_at IS NULL
       AND i.valid_to IS NULL
       AND NOT i.stale
       AND i.source_count > 0
       AND i.space_kind IN ('channel', 'personal')
       AND i.channel_id = ANY(v_viewer_channels)
       AND (i.owner_member_id IS NULL OR i.owner_member_id = p_viewer)
       AND (p_topic_id IS NOT NULL
            OR p_before_at IS NULL
            OR (i.recorded_at, i.topic_id) < (p_before_at, v_before_id))
     ORDER BY i.recorded_at DESC, i.topic_id DESC, i.id DESC
  LOOP
    -- 이미 이번 쪽에서 확정(반환/거절/앞쪽 기노출)된 주제의 후속 항목은 판정 0회로 건너뛴다.
    IF v_cand.cand_topic_id = ANY(v_seen_topics) THEN
      CONTINUE;
    END IF;

    -- 깨끗한 (recorded_at, topic_id) 경계 추적: 새 경계로 내려갈 때만 판정 상한을 검사해
    -- 같은 (recorded_at, topic_id) 쌍 안의 항목이 누락되지 않게 한다.
    IF v_cur_pair_at IS NULL
       OR (v_cand.cand_recorded_at, v_cand.cand_topic_id) < (v_cur_pair_at, v_cur_pair_id) THEN
      IF v_cur_pair_at IS NOT NULL THEN
        v_prev_pair_at := v_cur_pair_at;
        v_prev_pair_id := v_cur_pair_id;
      END IF;
      v_cur_pair_at := v_cand.cand_recorded_at;
      v_cur_pair_id := v_cand.cand_topic_id;

      IF p_topic_id IS NULL
         AND v_prev_pair_at IS NOT NULL
         AND (v_judgments >= v_judgment_cap OR v_topics_checked >= v_topic_scan_cap) THEN
        v_has_more := true;
        v_next_at := v_prev_pair_at;
        v_next_id := v_prev_pair_id;
        EXIT;
      END IF;
    END IF;

    -- 주제 검증(주제당 1회): 다음 쪽이면 앞쪽 기노출 여부를 먼저 확인하고, 조상 경로·이름 근거를 상향 확인(최대 4홉).
    v_valid_idx := pg_catalog.array_position(v_valid_topic_ids, v_cand.cand_topic_id);
    IF v_valid_idx IS NULL THEN
      v_topics_checked := v_topics_checked + 1;

      -- 다음 쪽 조회 시 앞쪽에서 이미 노출된 주제(커서 이상 시각에 보이는 항목이 있는 주제)는 중복 제외한다.
      IF p_topic_id IS NULL AND p_before_at IS NOT NULL THEN
        v_earlier_visible := false;
        FOR v_prev_item IN
          SELECT pj.id
            FROM public.mem_item pj
           WHERE pj.workspace_id = v_ws
             AND pj.topic_id = v_cand.cand_topic_id
             AND pj.channel_id = v_cand.cand_channel_id
             AND pj.owner_member_id IS NOT DISTINCT FROM v_cand.cand_owner_id
             AND pj.retired_at IS NULL
             AND pj.valid_to IS NULL
             AND NOT pj.stale
             AND pj.source_count > 0
             AND (pj.recorded_at, v_cand.cand_topic_id) >= (p_before_at, v_before_id)
           ORDER BY pj.recorded_at DESC, pj.id DESC
        LOOP
          IF p_topic_id IS NULL
             AND v_prev_pair_at IS NOT NULL
             AND v_judgments >= v_judgment_cap THEN
            v_has_more := true;
            v_next_at := v_prev_pair_at;
            v_next_id := v_prev_pair_id;
            EXIT scan_loop;
          END IF;
          v_judgments := v_judgments + 1;
          IF public.mem_topic_item_visible(
               v_prev_item.id, p_viewer, p_answer_channel_id, v_restr, true) THEN
            v_earlier_visible := true;
            EXIT;
          END IF;
        END LOOP;
        IF v_earlier_visible THEN
          v_seen_topics := pg_catalog.array_append(v_seen_topics, v_cand.cand_topic_id);
          CONTINUE;
        END IF;
      END IF;

      v_cur_node_id := v_cand.cand_topic_id;
      v_path := ARRAY[]::text[];
      v_chain_ok := false;
      v_hops := 0;
      v_leaf_parent := NULL;
      v_leaf_depth := NULL;
      v_leaf_label := NULL;

      LOOP
        v_hops := v_hops + 1;
        IF v_hops > 4 THEN
          v_chain_ok := false;
          EXIT;
        END IF;

        SELECT t.id, t.channel_id, t.parent_id, t.depth, t.owner_member_id, t.label, t.created_by_item_id
          INTO v_node
          FROM public.mem_topic t
         WHERE t.id = v_cur_node_id
           AND t.workspace_id = v_ws;
        IF NOT FOUND THEN
          v_chain_ok := false;
          EXIT;
        END IF;
        IF v_hops = 1 THEN
          v_leaf_parent := v_node.parent_id;
          v_leaf_depth := v_node.depth;
          v_leaf_label := v_node.label;
        END IF;

        IF v_node.channel_id <> v_cand.cand_channel_id
           OR v_node.owner_member_id IS DISTINCT FROM v_cand.cand_owner_id
           OR v_node.depth > 3
           OR (v_node.owner_member_id IS NOT NULL AND v_node.owner_member_id <> p_viewer)
           OR v_node.created_by_item_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM public.mem_item ci
              WHERE ci.id = v_node.created_by_item_id
                AND ci.workspace_id = v_ws
                AND ci.channel_id = v_node.channel_id
                AND ci.owner_member_id IS NOT DISTINCT FROM v_node.owner_member_id
           ) THEN
          v_chain_ok := false;
          EXIT;
        END IF;

        IF p_topic_id IS NULL
           AND v_prev_pair_at IS NOT NULL
           AND v_judgments >= v_judgment_cap THEN
          v_has_more := true;
          v_next_at := v_prev_pair_at;
          v_next_id := v_prev_pair_id;
          EXIT scan_loop;
        END IF;
        v_judgments := v_judgments + 1;
        IF NOT public.mem_topic_item_visible(
                 v_node.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false) THEN
          v_chain_ok := false;
          EXIT;
        END IF;

        v_path := pg_catalog.array_prepend(v_node.label, v_path);
        IF v_node.parent_id IS NULL THEN
          v_chain_ok := (v_node.depth = 0);
          EXIT;
        END IF;
        v_cur_node_id := v_node.parent_id;
      END LOOP;

      IF NOT v_chain_ok THEN
        v_seen_topics := pg_catalog.array_append(v_seen_topics, v_cand.cand_topic_id);
        CONTINUE;
      END IF;

      v_valid_topic_ids := pg_catalog.array_append(v_valid_topic_ids, v_cand.cand_topic_id);
      v_valid_parents := pg_catalog.array_append(v_valid_parents, v_leaf_parent);
      v_valid_depths := pg_catalog.array_append(v_valid_depths, v_leaf_depth);
      v_valid_labels := pg_catalog.array_append(v_valid_labels, v_leaf_label);
      v_valid_paths := pg_catalog.array_append(v_valid_paths, pg_catalog.to_jsonb(v_path));
      v_valid_idx := pg_catalog.cardinality(v_valid_topic_ids);
    END IF;

    -- 후보 항목 자체의 가시성 판정(선판정).
    IF p_topic_id IS NULL
       AND v_prev_pair_at IS NOT NULL
       AND v_judgments >= v_judgment_cap THEN
      v_has_more := true;
      v_next_at := v_prev_pair_at;
      v_next_id := v_prev_pair_id;
      EXIT scan_loop;
    END IF;
    v_judgments := v_judgments + 1;
    IF NOT public.mem_topic_item_visible(
             v_cand.item_id, p_viewer, p_answer_channel_id, v_restr, true) THEN
      CONTINUE;
    END IF;

    -- 이미 v_limit 개를 채운 뒤 (v_limit + 1)번째 보이는 주제를 찾았으므로 즉시 멈추고 다음 쪽을 연다.
    IF p_topic_id IS NULL AND v_emitted >= v_limit THEN
      v_has_more := true;
      v_next_at := v_last_emitted_at;
      v_next_id := v_last_emitted_id;
      EXIT;
    END IF;

    -- 이미 1개 이상 반환한 상태에서 이 주제의 남은 항목 집계가 상한을 넘기면 다음 쪽으로 넘긴다.
    IF p_topic_id IS NULL AND v_emitted > 0 AND v_prev_pair_at IS NOT NULL THEN
      SELECT pg_catalog.count(*)::integer
        INTO v_raw_open_cnt
        FROM public.mem_item mi
       WHERE mi.workspace_id = v_ws
         AND mi.topic_id = v_cand.cand_topic_id
         AND mi.channel_id = v_cand.cand_channel_id
         AND mi.owner_member_id IS NOT DISTINCT FROM v_cand.cand_owner_id
         AND mi.retired_at IS NULL
         AND mi.valid_to IS NULL
         AND NOT mi.stale
         AND mi.source_count > 0;
      IF v_judgments + GREATEST(v_raw_open_cnt - 1, 0) > v_judgment_cap THEN
        v_has_more := true;
        v_next_at := v_prev_pair_at;
        v_next_id := v_prev_pair_id;
        EXIT;
      END IF;
    END IF;

    -- 수: 지금 유효하고 보여 줄 수 있는 항목만 선판정해 집계한다.
    v_vis_ids := ARRAY[]::uuid[];
    v_topic_latest := NULL;
    FOR v_ti IN
      SELECT mi.id, mi.recorded_at
        FROM public.mem_item mi
       WHERE mi.workspace_id = v_ws
         AND mi.topic_id = v_cand.cand_topic_id
         AND mi.channel_id = v_cand.cand_channel_id
         AND mi.owner_member_id IS NOT DISTINCT FROM v_cand.cand_owner_id
         AND mi.retired_at IS NULL
         AND mi.valid_to IS NULL
         AND NOT mi.stale
         AND mi.source_count > 0
       ORDER BY mi.recorded_at DESC, mi.id DESC
    LOOP
      IF v_ti.id = v_cand.item_id THEN
        v_item_ok := true;
      ELSE
        v_judgments := v_judgments + 1;
        v_item_ok := public.mem_topic_item_visible(
          v_ti.id, p_viewer, p_answer_channel_id, v_restr, true);
      END IF;
      IF v_item_ok THEN
        v_vis_ids := pg_catalog.array_append(v_vis_ids, v_ti.id);
        IF v_topic_latest IS NULL OR v_ti.recorded_at > v_topic_latest THEN
          v_topic_latest := v_ti.recorded_at;
        END IF;
      END IF;
    END LOOP;

    v_seen_topics := pg_catalog.array_append(v_seen_topics, v_cand.cand_topic_id);
    IF pg_catalog.cardinality(v_vis_ids) = 0 THEN
      CONTINUE;
    END IF;

    -- 요약: 리프 주제이고 요약 근거 항목 전부가 위 선판정 집합(v_vis_ids)에 들 때만 내놓는다.
    v_sum_body := NULL;
    v_sum_at := NULL;
    SELECT s.body, s.created_at
      INTO v_sum_body, v_sum_at
      FROM public.mem_topic_summary s
     WHERE s.topic_id = v_cand.cand_topic_id
       AND s.workspace_id = v_ws
       AND s.channel_id = v_cand.cand_channel_id
       AND NOT EXISTS (
             SELECT 1 FROM public.mem_topic child
              WHERE child.parent_id = v_cand.cand_topic_id
                AND child.workspace_id = v_ws
           )
       AND pg_catalog.cardinality(s.item_ids) >= 1
       AND NOT EXISTS (
             SELECT 1
               FROM pg_catalog.unnest(s.item_ids) AS si(id)
              WHERE NOT (si.id = ANY(v_vis_ids))
           );

    -- 근거: 허용된 현재 항목의 생존 원문 참조만 모은다(최대 200건).
    SELECT COALESCE(
             (SELECT pg_catalog.jsonb_agg(ev_obj ORDER BY ev_at DESC, ev_seq DESC, ev_msg_id)
                FROM (
                  SELECT pg_catalog.jsonb_build_object(
                           'itemId', mi.id,
                           'messageId', ev.message_id,
                           'channelId', ev.channel_id,
                           'seq', m.seq
                         ) AS ev_obj,
                         mi.recorded_at AS ev_at,
                         m.seq AS ev_seq,
                         ev.message_id AS ev_msg_id
                    FROM public.mem_item mi
                    JOIN public.mem_evidence ev
                      ON ev.item_id = mi.id
                     AND ev.workspace_id = v_ws
                    JOIN public.message m
                      ON m.id = ev.message_id
                     AND m.channel_id = ev.channel_id
                     AND m.workspace_id = ev.workspace_id
                     AND m.deleted_at IS NULL
                     AND m.state <> 'deleted'
                   WHERE mi.workspace_id = v_ws
                     AND mi.id = ANY(v_vis_ids)
                   ORDER BY mi.recorded_at DESC, m.seq DESC, ev.message_id
                   LIMIT 200
                ) ev_rows),
             '[]'::jsonb
           )
      INTO v_ev_json;

    v_emitted := v_emitted + 1;
    v_out_topic_ids := pg_catalog.array_append(v_out_topic_ids, v_cand.cand_topic_id);
    v_out_channel_ids := pg_catalog.array_append(v_out_channel_ids, v_cand.cand_channel_id);
    v_out_parent_ids := pg_catalog.array_append(v_out_parent_ids, v_valid_parents[v_valid_idx]);
    v_out_depths := pg_catalog.array_append(v_out_depths, v_valid_depths[v_valid_idx]);
    v_out_labels := pg_catalog.array_append(v_out_labels, v_valid_labels[v_valid_idx]);
    v_out_paths := pg_catalog.array_append(v_out_paths, v_valid_paths[v_valid_idx]);
    v_out_item_counts := pg_catalog.array_append(v_out_item_counts, pg_catalog.cardinality(v_vis_ids)::integer);
    v_out_summaries := pg_catalog.array_append(v_out_summaries, v_sum_body);
    v_out_sum_ats := pg_catalog.array_append(v_out_sum_ats, v_sum_at);
    v_out_latest_ats := pg_catalog.array_append(v_out_latest_ats, v_topic_latest);
    v_out_evidences := pg_catalog.array_append(v_out_evidences, v_ev_json);

    v_last_emitted_at := v_topic_latest;
    v_last_emitted_id := v_cand.cand_topic_id;

    IF p_topic_id IS NOT NULL THEN
      EXIT;
    END IF;
  END LOOP;

  IF v_emitted > 0 THEN
    FOR v_idx IN 1..v_emitted LOOP
      topic_id           := v_out_topic_ids[v_idx];
      channel_id         := v_out_channel_ids[v_idx];
      parent_id          := v_out_parent_ids[v_idx];
      depth              := v_out_depths[v_idx];
      label              := v_out_labels[v_idx];
      path               := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_out_paths[v_idx]));
      item_count         := v_out_item_counts[v_idx];
      summary            := v_out_summaries[v_idx];
      summary_created_at := v_out_sum_ats[v_idx];
      latest_item_at     := v_out_latest_ats[v_idx];
      evidence           := v_out_evidences[v_idx];
      next_before_at     := CASE WHEN v_has_more THEN v_next_at ELSE NULL END;
      next_before_id     := CASE WHEN v_has_more THEN v_next_id ELSE NULL END;
      RETURN NEXT;
    END LOOP;
  ELSIF v_has_more AND p_topic_id IS NULL THEN
    -- 상한 때문에 이번 창에서 멈췄으나 뒤에 남은 후보가 있을 때:
    -- 숨긴 주제 수나 ID를 드러내지 않도록 서버가 봉인할 다음 쪽 워터마크만 돌려준다.
    topic_id           := NULL;
    channel_id         := NULL;
    parent_id          := NULL;
    depth              := NULL;
    label              := NULL;
    path               := NULL;
    item_count         := NULL;
    summary            := NULL;
    summary_created_at := NULL;
    latest_item_at     := NULL;
    evidence           := NULL;
    next_before_at     := v_next_at;
    next_before_id     := v_next_id;
    RETURN NEXT;
  END IF;
END
$$;

-- ── 6. 주제 근거 참조 다시 열기 본체 보강 (상향 4홉 검증 + 유효 항목 선좁히기) ─────────────
CREATE OR REPLACE FUNCTION public.mem_read_topic_evidence_core(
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
  v_ws           uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_restr        boolean := COALESCE(p_restricted, false);
  v_target_ch    uuid;
  v_target_owner uuid;
  v_cur_node_id  uuid;
  v_hops         integer := 0;
  v_chain_ok     boolean := false;
  v_node         record;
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
  SELECT x.channel_id, x.owner_member_id
    INTO v_target_ch, v_target_owner
    FROM public.mem_topic x
   WHERE x.id = p_topic_id AND x.workspace_id = v_ws;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.membership ms
     WHERE ms.workspace_id = v_ws
       AND ms.channel_id = v_target_ch
       AND ms.member_id = p_viewer
       AND ms.left_at IS NULL
  ) THEN
    RETURN;
  END IF;
  IF v_target_owner IS NOT NULL AND v_target_owner <> p_viewer THEN
    RETURN;
  END IF;

  -- 대상 주제부터 루트까지 상향(최대 4홉)으로만 이름 근거를 확인한다.
  v_cur_node_id := p_topic_id;
  LOOP
    v_hops := v_hops + 1;
    IF v_hops > 4 THEN
      RETURN;
    END IF;
    SELECT t.id, t.channel_id, t.parent_id, t.depth, t.owner_member_id, t.created_by_item_id
      INTO v_node
      FROM public.mem_topic t
     WHERE t.id = v_cur_node_id AND t.workspace_id = v_ws;
    IF NOT FOUND
       OR v_node.channel_id <> v_target_ch
       OR v_node.owner_member_id IS DISTINCT FROM v_target_owner
       OR v_node.depth > 3
       OR v_node.created_by_item_id IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public.mem_item ci
          WHERE ci.id = v_node.created_by_item_id
            AND ci.workspace_id = v_ws
            AND ci.channel_id = v_node.channel_id
            AND ci.owner_member_id IS NOT DISTINCT FROM v_node.owner_member_id
       )
       OR NOT public.mem_topic_item_visible(
                v_node.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false) THEN
      RETURN;
    END IF;
    IF v_node.parent_id IS NULL THEN
      v_chain_ok := (v_node.depth = 0);
      EXIT;
    END IF;
    v_cur_node_id := v_node.parent_id;
  END LOOP;

  IF NOT v_chain_ok THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT p_topic_id, i.id, ev.message_id, ev.channel_id, m.seq
    FROM public.mem_item i
    JOIN public.mem_evidence ev
      ON ev.item_id = i.id
     AND ev.workspace_id = v_ws
    JOIN public.message m
      ON m.id = ev.message_id
     AND m.channel_id = ev.channel_id
     AND m.workspace_id = ev.workspace_id
     AND m.deleted_at IS NULL
     AND m.state <> 'deleted'
   WHERE i.workspace_id = v_ws
     AND i.topic_id = p_topic_id
     AND i.channel_id = v_target_ch
     AND i.owner_member_id IS NOT DISTINCT FROM v_target_owner
     AND i.retired_at IS NULL
     AND i.valid_to IS NULL
     AND NOT i.stale
     AND i.source_count > 0
     AND (p_item_id IS NULL OR i.id = p_item_id)
     AND (p_message_id IS NULL OR ev.message_id = p_message_id)
     AND public.mem_topic_item_visible(
           i.id, p_viewer, p_answer_channel_id, v_restr, true)
   ORDER BY i.recorded_at DESC, m.seq DESC, ev.message_id
   LIMIT 200;
END
$$;

-- ── 7. API 진입점 (momo_app 전용, session_user 가드 + 다음 쪽 워터마크 전달) ─────────────
CREATE FUNCTION public.mem_read_topics(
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
  evidence           jsonb,
  next_before_at     timestamptz,
  next_before_id     uuid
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

-- ── 8. 워커(에이전트 답) 진입점: 제한 실행 표지를 agent_run 행에서 DB가 유도 (#6544 Acceptance 2) ──
CREATE OR REPLACE FUNCTION public.mem_serve_topics(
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
$$;

CREATE OR REPLACE FUNCTION public.mem_serve_topic_evidence(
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
$$;

-- ── 9. 재생성 함수 소유자 · 실행 권한 재잠금 (207과 동일 계약 유지) ────────────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer)',
    'mem_read_topics(uuid, uuid, timestamptz, uuid, integer)'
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
    'mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer)'
  ];
  api_only text[] := ARRAY[
    'mem_read_topics(uuid, uuid, timestamptz, uuid, integer)'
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
