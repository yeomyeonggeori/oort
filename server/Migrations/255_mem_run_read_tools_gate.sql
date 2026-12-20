-- 255_mem_run_read_tools_gate.sql — #7394: 기억 읽기 도구(찾기 · 읽기 · 목차)가 어느 실행에 열리는지 판정하는 워커 전용 공용 함수 하나를 둔다
--   근거: ADR-0196 증보 2026-12-02 (Accepted) 불변식 1 · 2 · 3 · 4 · 「도구가 열리는 에이전트」,
--         ADR-0229 D2 · D3 (R55 · R56 · R57), 선행 확인 #7370(같은 서버 Hermes 「닿지 않음」)
--
-- 세 기억 읽기 도구는 조건을 각자 다시 적지 않고 워커 전용 SECURITY DEFINER 함수
-- public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid) 하나만 부른다.
--   1) 에이전트별 팀 기억 허용은 서빙(#7353)과 같은 공용 판정 public.mem_run_team_memory_ok(p_run_id)를
--      그대로 불러 쓴다.
--   2) 게스트 청중 여부는 서빙(#7352)과 같은 공용 술어 public.mem_answer_guest_in_audience를 그대로 불러 쓴다.
--   3) 운영 스위치(MEMORY_READ_TOOLS_ENABLED), 같은 서버 Hermes 닫힘, 팀 도우미 닫힘, 맡겨진 하위 실행 닫힘,
--      사람 직접 호출 필수, 팀원이 남의 개인 에이전트를 부른 실행 닫힘(주인 호출은 열림),
--      부른 사람의 답 채널 · 대상 채널 현재 읽기 권한, 답 채널 스위치 · 개인 일시정지 · 제외 DM을 모두 한 곳에서 판정한다.
--   4) 소유자는 mem_definer(NOBYPASSRLS), EXECUTE는 momo_memory 단독(PUBLIC · momo_app · momo_worker 등 0).
--      새 테이블이나 BYPASSRLS 쓰기 경로는 없다.
--
-- schema_v0.sql과 기존 migration은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 최소 열 단위 읽기 권한: mem_definer에게 SELECT만 (쓰기 0) ────────────────────────────────
-- workspace.ws_isolation · agent.ws_isolation(FORCE RLS)이 그대로 걸린다.
GRANT SELECT (id, settings)
  ON TABLE public.workspace TO mem_definer;
GRANT SELECT (classification, classification_status)
  ON TABLE public.agent TO mem_definer;

-- ── 2. 워커 전용 기억 읽기 도구 공용 판정 함수 (momo_memory 단독 EXECUTE) ────────────────────────
CREATE OR REPLACE FUNCTION public.mem_run_read_tools_gate(
  p_run_id             uuid,
  p_read_tools_enabled boolean,
  p_is_cohosted_hermes boolean,
  p_target_channel_id  uuid DEFAULT NULL
)
RETURNS TABLE (
  allowed                      boolean,
  allow_outside_answer_channel boolean,
  requester_member_id          uuid,
  answer_channel_id            uuid,
  code                         text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_ws                    uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_agent_id              uuid;
  v_answer_channel_id     uuid;
  v_trigger_msg_id        uuid;
  v_parent_run_id         uuid;
  v_depth                 integer;
  v_run_restricted        boolean;
  v_run_status            text;
  v_run_finished_at       timestamptz;
  v_team_ai_id_text       text;
  v_req                   uuid;
  v_classification        text;
  v_classification_status text;
  v_owner_human_id        uuid;
  v_is_personal           boolean;
  v_answer_is_dm          boolean;
  v_is_true_1to1_dm       boolean;
  v_guest_in_audience     boolean;
  v_allow_outside         boolean;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_run_read_tools_gate: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;

  -- 1) 실행(agent_run) 존재 및 활성 상태 확인.
  IF p_run_id IS NULL THEN
    RETURN QUERY SELECT false, false, NULL::uuid, NULL::uuid, 'run_not_active'::text;
    RETURN;
  END IF;

  SELECT r.agent_member_id, r.channel_id, r.trigger_message_id, r.parent_run_id,
         r.depth, r.restricted, r.status::text, r.finished_at
    INTO v_agent_id, v_answer_channel_id, v_trigger_msg_id, v_parent_run_id,
         v_depth, v_run_restricted, v_run_status, v_run_finished_at
    FROM public.agent_run r
   WHERE r.workspace_id = v_ws
     AND r.id = p_run_id;
  IF NOT FOUND
     OR v_run_status NOT IN ('queued', 'running')
     OR v_run_finished_at IS NOT NULL THEN
    RETURN QUERY SELECT false, false, NULL::uuid, NULL::uuid, 'run_not_active'::text;
    RETURN;
  END IF;

  -- 2) 운영 스위치(MEMORY_READ_TOOLS_ENABLED, #7377).
  IF NOT COALESCE(p_read_tools_enabled, false) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'read_tools_disabled'::text;
    RETURN;
  END IF;

  -- 3) 같은 서버 Hermes 닫힘(#7370 확인 결과 「닿지 않음」; 자동 기억 서빙은 불변).
  IF COALESCE(p_is_cohosted_hermes, false) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'cohosted_hermes_closed'::text;
    RETURN;
  END IF;

  -- 4) 팀 도우미(Team AI) 닫힘(ADR-0196 증보 · ADR-0229 D3).
  SELECT w.settings ->> 'team_ai_agent_member_id'
    INTO v_team_ai_id_text
    FROM public.workspace w
   WHERE w.id = v_ws;
  IF v_team_ai_id_text IS NOT NULL
     AND pg_catalog.lower(pg_catalog.btrim(v_team_ai_id_text)) = pg_catalog.lower(v_agent_id::text) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'team_ai_closed'::text;
    RETURN;
  END IF;

  -- 5) 맡겨진 하위 실행 닫힘(ADR-0196 증보 불변식 3).
  IF v_parent_run_id IS NOT NULL OR COALESCE(v_depth, 0) > 0 THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'subrun_not_allowed'::text;
    RETURN;
  END IF;

  -- 6) 사람이 직접 부르지 않은 실행 닫힘(ADR-0196 증보 불변식 1).
  IF v_trigger_msg_id IS NULL THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'no_human_requester'::text;
    RETURN;
  END IF;

  SELECT rm.id
    INTO v_req
    FROM public.message tm
    JOIN public.member rm
      ON rm.workspace_id = tm.workspace_id
     AND rm.id = tm.author_member_id
   WHERE tm.workspace_id = v_ws
     AND tm.id = v_trigger_msg_id
     AND tm.channel_id = v_answer_channel_id
     AND tm.deleted_at IS NULL
     AND tm.state <> 'deleted'
     AND tm.run_id IS NULL
     AND rm.kind = 'human'
     AND rm.status = 'active'
     AND rm.deleted_at IS NULL;
  IF NOT FOUND OR v_req IS NULL THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'no_human_requester'::text;
    RETURN;
  END IF;

  -- 7) 에이전트별 팀 기억 허용 — 서빙(#7353)과 같은 공용 판정 하나를 불러 쓴다.
  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'team_memory_not_granted'::text;
    RETURN;
  END IF;

  -- 8) 팀원이 남의 개인 에이전트를 부른 실행 닫힘(이 칸에서는 닫아 둠; 주인이 부르면 열림).
  SELECT a.classification, a.classification_status, a.owner_human_id
    INTO v_classification, v_classification_status, v_owner_human_id
    FROM public.agent a
   WHERE a.workspace_id = v_ws
     AND a.member_id = v_agent_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'agent_not_found'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.agent_profile ap
     WHERE ap.workspace_id = v_ws
       AND ap.agent_member_id = v_agent_id
       AND ap.paused = true
  ) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'agent_paused'::text;
    RETURN;
  END IF;

  v_is_personal := (v_classification = 'personal')
                   OR (v_classification IS NULL AND v_owner_human_id IS NOT NULL);
  IF v_is_personal AND (v_owner_human_id IS NULL OR v_owner_human_id IS DISTINCT FROM v_req) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'teammate_personal_agent_closed'::text;
    RETURN;
  END IF;

  -- 9) 부른 사람의 답 채널 읽기 권한 · 채널/개인 기억 스위치 · 제외 DM 확인.
  IF NOT public.mem_member_can_read(v_answer_channel_id, v_req) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'requester_cannot_read_channel'::text;
    RETURN;
  END IF;

  IF NOT public.mem_channel_switch(v_answer_channel_id) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'channel_memory_disabled'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.mem_settings s
     WHERE s.workspace_id = v_ws
       AND s.scope = 'member'
       AND s.member_id = v_req
       AND s.paused
  ) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'requester_memory_paused'::text;
    RETURN;
  END IF;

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
                        JOIN public.member mm
                          ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                       WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                         AND x.left_at IS NULL
                         AND x.member_id = v_req
                         AND mm.kind = 'human')
          AND EXISTS (SELECT 1 FROM public.membership x
                        JOIN public.member mm
                          ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                       WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                         AND x.left_at IS NULL
                         AND x.member_id = v_agent_id
                         AND mm.kind = 'agent'
                         AND mm.status = 'active'
                         AND mm.deleted_at IS NULL))
    INTO v_answer_is_dm, v_is_true_1to1_dm
    FROM public.channel c
   WHERE c.workspace_id = v_ws
     AND c.id = v_answer_channel_id;
  IF NOT FOUND OR (v_answer_is_dm AND NOT COALESCE(v_is_true_1to1_dm, false)) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'dm_not_eligible'::text;
    RETURN;
  END IF;

  -- 10) 게스트 청중(#7352 공용 술어) 및 답 채널 밖 허용 범위 판정(ADR-0196 증보 불변식 2).
  v_guest_in_audience := public.mem_answer_guest_in_audience(v_answer_channel_id, v_req);
  v_allow_outside := COALESCE(v_is_true_1to1_dm, false)
                     AND NOT COALESCE(v_run_restricted, true)
                     AND NOT v_guest_in_audience;

  IF p_target_channel_id IS NOT NULL AND p_target_channel_id IS DISTINCT FROM v_answer_channel_id THEN
    IF NOT v_allow_outside THEN
      IF v_guest_in_audience THEN
        RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'guest_outside_answer_channel_closed'::text;
      ELSE
        RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'outside_answer_channel_closed'::text;
      END IF;
      RETURN;
    END IF;
    IF NOT public.mem_member_can_read(p_target_channel_id, v_req) THEN
      RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'requester_cannot_read_target_channel'::text;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT true, v_allow_outside, v_req, v_answer_channel_id, 'allowed'::text;
END
$function$;

COMMENT ON FUNCTION public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid) IS
  '#7394 (ADR-0196 증보 불변식 1~4 · ADR-0229 D2 · D3 · R55~R57): 기억 읽기 도구(찾기 · 읽기 · 목차)가 어느 실행에 열리는지 판정하는 워커 전용 공용 함수 하나. 서빙의 mem_run_team_memory_ok · mem_answer_guest_in_audience를 그대로 불러 쓰며, SECURITY DEFINER · 소유자 mem_definer · EXECUTE는 momo_memory 단독.';

-- ── 3. 소유자 · 실행 권한 잠금 (momo_memory 단독 EXECUTE; PUBLIC · 기타 역할 0) ───────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text := 'mem_run_read_tools_gate(uuid, boolean, boolean, uuid)';
BEGIN
  EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
  END IF;
END $$;

-- ── 4. 자체 점검 ───────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  f text := 'mem_run_read_tools_gate(uuid,boolean,boolean,uuid)';
BEGIN
  IF pg_catalog.pg_get_userbyid(
       (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = ('public.' || f)::regprocedure)
     ) <> 'mem_definer' THEN
    RAISE EXCEPTION '% must be owned by mem_definer (#7394)', f;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p,
      pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     WHERE p.oid = ('public.' || f)::regprocedure
       AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not execute % (#7394)', f;
  END IF;
END $$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처; 254 것 88개 + 이 파일 1개 = 89개) ──
DO $$
DECLARE
  f text;
  allow text[] := ARRAY[
    'mem_accept_proposal(uuid)', 'mem_add_item(uuid,text,text,text,uuid[],real,boolean,text,text)',
    'mem_adjust_tokens(bigint)', 'mem_advance_cursor(uuid,bigint,uuid,timestamp with time zone)',
    'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)',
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
    'mem_run_read_tools_gate(uuid,boolean,boolean,uuid)',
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
