-- 246_mem_topic_read_cap_followup.sql — #6597 (#6544 보안 검수 후속 2): 큰 주제 하나의 판정 상한 · 제한 실행 표지 쓰기 잠금
--   근거: ADR-0196 증보(2026-12-02, 불변식 1~3 · 기1) · ADR-0219 D8
--
--   1) mem_read_topics_core: 쪽의 첫 주제도 판정 횟수가 상한(300) 안이다.
--      * 항목 수 세기: 이미 보인다고 판정한 후보 항목부터 채우고 상한에 닿으면 멈춘다. item_count 는 실제로 보인다고
--        확인된 항목 수(하한값)만 내보낸다(상한 상수·숨긴 수가 값에 섞이지 않고, 보이는 주제는 절대 빠지지 않는다).
--      * 앞쪽 노출 확인: 첫 주제는 상한 직전에 멈춘다(뒤 쪽에 같은 주제가 한 번 더 나올 수 있을 뿐 누락·누설 없음).
--      * 쪽의 둘째 주제부터는 기존대로 경계에서 끊고 다음 쪽 워터마크로 넘긴다(굶주림 없음).
--      * 단건 조회(p_topic_id 지정)는 판정 1,500회(쪽 상한 300의 다섯 배)까지만 훑는다. 그때까지 보이는 항목을 못 찾으면 빈 결과(못 찾음과 같음),
--        찾은 뒤에는 확인된 만큼만 내보낸다.
--   2) agent_run: 런타임 역할이 제한 표지 열(restricted · parent_run_id · depth · trigger_message_id · channel_id · workspace_id · agent_member_id)을
--      바꾸지 못하게 BEFORE UPDATE 트리거로 막는다. 권한(GRANT)은 건드리지 않는다. 소유자·슈퍼유저 경로는 그대로다.
--   3) 색인(209의 mem_item_topic_open_*)은 마이그레이션이 한 트랜잭션이라 CONCURRENTLY 를 쓸 수 없다(028 선례).
--      mem_item 이 큰 인스턴스는 배포 전에 같은 이름으로 CREATE INDEX CONCURRENTLY IF NOT EXISTS 를 손으로 먼저 만들면
--      209가 건너뛴다. 이 파일은 색인을 더하지 않는다.
--
-- 함수 시그니처 · 소유자(mem_definer) · 실행 권한은 CREATE OR REPLACE 로 그대로 보존된다.

-- ── 1. 주제 읽기 본체: 첫 주제도 판정 상한 안 (#6597) ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_read_topics_core(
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
  -- #6597: 큰 주제 하나의 항목 수 세기·앞쪽 확인에도 상한 출구를 둔다.
  v_cut_topics        uuid[] := ARRAY[]::uuid[];
  v_first_reserve     integer := 6;
  -- #6597: 단건 조회(p_topic_id 지정)의 판정 상한 = 목록 한 쪽 상한(300)의 다섯 배.
  v_single_cap        integer := 1500;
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
          -- #6597: 쪽의 첫 주제는 미룰 수 없으므로(굶주림 방지) 앞쪽 확인만 상한 직전에 멈춘다.
          -- 멈추면 앞서 노출됐는지 모르는 채 내보낼 수 있어 뒤 쪽에 같은 주제가 한 번 더 나올 수 있다(누락·누설 없음).
          IF p_topic_id IS NULL
             AND v_prev_pair_at IS NULL
             AND v_judgments >= v_judgment_cap - v_first_reserve THEN
            v_cut_topics := pg_catalog.array_append(v_cut_topics, v_cand.cand_topic_id);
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
        -- 단건 조회 상한: 보인다고 확인된 항목이 아직 없으므로 아무것도 내지 않는다(못 찾음과 같은 모양).
        IF p_topic_id IS NOT NULL AND v_judgments >= v_single_cap THEN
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
    -- 단건 조회 상한(1,500회): 여기까지 보이는 항목을 못 찾았으면 못 찾음(404)과 구분되지 않게 빈 결과로 끝낸다.
    -- 보이는 항목을 찾은 뒤에는 이 줄에 다시 오지 않고(바로 내보냄) 아래 세기 루프가 확인된 만큼만 센다.
    IF p_topic_id IS NOT NULL AND v_judgments >= v_single_cap THEN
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

    -- 쪽의 첫 주제가 아니면(앞쪽에서 판정을 썼으면) 이 주제의 남은 항목 집계가 상한을 넘길 때 다음 쪽으로 넘긴다.
    -- 다음 쪽에서는 첫 주제로 새 예산 안에서 센다.
    IF p_topic_id IS NULL AND v_prev_pair_at IS NOT NULL THEN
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
    -- 후보 항목은 위에서 이미 보인다고 확인했으므로 먼저 채운다(세기 상한에 닿아도 이 주제는 빠지지 않는다).
    -- 후보보다 새 항목은 바깥 순회가 이미 숨김으로 판정했으므로 다시 세지 않는다(앞쪽 확인이 끊긴 주제만 예외).
    v_vis_ids := ARRAY[v_cand.item_id];
    v_topic_latest := v_cand.cand_recorded_at;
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
        CONTINUE;
      END IF;
      IF (v_ti.recorded_at, v_ti.id) > (v_cand.cand_recorded_at, v_cand.item_id)
         AND NOT (v_cand.cand_topic_id = ANY(v_cut_topics)) THEN
        CONTINUE;
      END IF;
      -- #6597: 첫 주제처럼 미룰 수 없는 큰 주제는 상한에서 세기를 멈춘다. 수는 지금까지 보인다고
      -- 확인된 항목 수(하한값)로만 내보내 숨긴 항목 수가 값에 섞이지 않게 한다.
      IF v_judgments >= v_judgment_cap THEN
        EXIT;
      END IF;
      v_judgments := v_judgments + 1;
      IF public.mem_topic_item_visible(
           v_ti.id, p_viewer, p_answer_channel_id, v_restr, true) THEN
        v_vis_ids := pg_catalog.array_append(v_vis_ids, v_ti.id);
        IF v_ti.recorded_at > v_topic_latest THEN
          v_topic_latest := v_ti.recorded_at;
        END IF;
      END IF;
    END LOOP;

    v_seen_topics := pg_catalog.array_append(v_seen_topics, v_cand.cand_topic_id);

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
    v_out_item_counts := pg_catalog.array_append(
      v_out_item_counts,
      pg_catalog.cardinality(v_vis_ids)::integer);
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


-- ── 2. agent_run 제한 표지 열을 런타임 역할이 바꾸지 못하게 ─────────────────────────────
CREATE OR REPLACE FUNCTION public.agent_run_restricted_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- 허용 목록: current_user 와 session_user 가 둘 다 슈퍼유저이거나 표 소유자일 때만 통과.
  -- (SET ROLE 은 current_user 만 바꾸므로 둘 다 봐야 하고, 새 런타임 역할도 기본이 거절이다.)
  IF NOT (
       EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
                WHERE r.rolname = current_user::text
                  AND (r.rolsuper OR r.oid = (SELECT c.relowner FROM pg_catalog.pg_class c
                                               WHERE c.oid = 'public.agent_run'::regclass)))
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
                    WHERE r.rolname = session_user::text
                      AND (r.rolsuper OR r.oid = (SELECT c.relowner FROM pg_catalog.pg_class c
                                                   WHERE c.oid = 'public.agent_run'::regclass)))
     )
     AND (NEW.restricted IS DISTINCT FROM OLD.restricted
          OR NEW.parent_run_id IS DISTINCT FROM OLD.parent_run_id
          OR NEW.depth IS DISTINCT FROM OLD.depth
          OR NEW.trigger_message_id IS DISTINCT FROM OLD.trigger_message_id
          OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
          OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
          OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id) THEN
    RAISE EXCEPTION 'agent_run: restriction columns are fixed at creation' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS agent_run_restricted_guard_trg ON agent_run;
CREATE TRIGGER agent_run_restricted_guard_trg
  BEFORE UPDATE OF restricted, parent_run_id, depth, trigger_message_id, channel_id, workspace_id, agent_member_id ON agent_run
  FOR EACH ROW EXECUTE FUNCTION public.agent_run_restricted_guard();
