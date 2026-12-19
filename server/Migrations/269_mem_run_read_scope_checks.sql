-- #7389 실행이 읽은 범위에서 답 채널 밖 자료와 현재 유효성을 판정한다.
-- ADR-0196 불변식 1~3 · D17, ADR-0229 D2 R55~57 · D3. 257의 기록은 그대로 둔다.

CREATE OR REPLACE FUNCTION public.mem_run_read_outside_answer(p_run_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_answer uuid;
BEGIN
  SELECT r.channel_id INTO v_answer
    FROM public.agent_run r
   WHERE r.workspace_id = v_ws AND r.id = p_run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_run_read_outside_answer: run not in workspace' USING ERRCODE = '23503';
  END IF;

  -- 자료가 지금도 보이는지와 무관하게, 한 번이라도 읽은 모든 길을 센다.
  RETURN EXISTS (
    SELECT 1 FROM public.mem_run_read_scope s
     WHERE s.workspace_id = v_ws AND s.run_id = p_run_id AND s.channel_id <> v_answer
  );
END
$$;

CREATE OR REPLACE FUNCTION public.mem_run_read_scope_valid(p_run_id uuid, p_answer_channel_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_answer uuid;
  v_agent uuid;
  v_req uuid;
  v_created timestamptz;
  v_dm boolean;
  v_restricted boolean;
  v_guest_floor bigint;
  v_has_memory boolean;
BEGIN
  -- 답 자리는 실행에서 정한다. 전달된 게시 목적지는 일치 여부만 확인한다.
  SELECT r.channel_id, r.agent_member_id, r.created_at, c.kind = 'dm',
         r.restricted OR r.parent_run_id IS NOT NULL OR r.depth > 0
    INTO v_answer, v_agent, v_created, v_dm, v_restricted
    FROM public.agent_run r
    JOIN public.channel c ON c.workspace_id = r.workspace_id AND c.id = r.channel_id
   WHERE r.workspace_id = v_ws AND r.id = p_run_id;
  IF NOT FOUND OR p_answer_channel_id IS DISTINCT FROM v_answer THEN
    RETURN false;
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL OR NOT public.mem_member_can_read(v_answer, v_req) THEN
    RETURN false;
  END IF;

  -- 자동 싣기와 기억 도구에는 근거 원문만 연 경우도 포함한다. 답 창만 읽으면 허용과 무관하다.
  SELECT EXISTS (
    SELECT 1 FROM public.mem_run_read_scope s
     WHERE s.workspace_id = v_ws AND s.run_id = p_run_id AND s.source <> 'window'
  ) INTO v_has_memory;
  IF v_has_memory THEN
    IF NOT public.mem_run_team_memory_ok(p_run_id)
       OR NOT public.mem_channel_eligible(v_answer)
       OR (v_dm AND NOT public.mem_member_can_read(v_answer, v_agent))
       OR EXISTS (SELECT 1 FROM public.mem_settings ms
                   WHERE ms.workspace_id = v_ws AND ms.scope = 'member'
                     AND ms.member_id = v_req AND ms.paused) THEN
      RETURN false;
    END IF;
  END IF;

  -- 답 자리 밖 자료는 제한 없는 직접 호출의 실제 1:1에서만 허용한다.
  IF public.mem_run_read_outside_answer(p_run_id) AND (
       NOT v_has_memory OR NOT v_dm OR v_restricted
       OR public.mem_answer_guest_in_audience(v_answer, v_req)
       OR NOT EXISTS (
         SELECT 1 FROM public.agent_run r
           JOIN public.message tm ON tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id
          WHERE r.workspace_id = v_ws AND r.id = p_run_id
            AND tm.channel_id = v_answer AND tm.author_member_id = v_req
            AND tm.deleted_at IS NULL AND tm.state <> 'deleted'
            AND tm.run_id IS NULL AND tm.sent_via IS DISTINCT FROM 'server_template'
       )
     ) THEN
    RETURN false;
  END IF;

  -- 249의 청중 하한을 항목에 속하지 않은 글에도 적용한다. 요청자 하한은 원문 채널별로 본다.
  SELECT pg_catalog.max(g.history_from_seq) INTO v_guest_floor
    FROM public.membership g
    JOIN public.member h ON h.workspace_id = g.workspace_id AND h.id = g.member_id
   WHERE g.workspace_id = v_ws AND g.channel_id = v_answer AND g.left_at IS NULL
     AND h.kind = 'human' AND h.status = 'active' AND h.deleted_at IS NULL
     AND (g.role = 'guest' OR EXISTS (
       SELECT 1 FROM public.workspace_membership wm
        WHERE wm.workspace_id = g.workspace_id AND wm.member_id = g.member_id AND wm.role = 'guest'
     ));

  -- 기록 쪽에서 시작해 사라진 참조도 실패로 센다. 기존 서빙의 항목·요약·주제 판정을 그대로 부른다.
  RETURN NOT EXISTS (
    SELECT 1 FROM public.mem_run_read_scope s
     WHERE s.workspace_id = v_ws AND s.run_id = p_run_id
       AND (CASE s.kind
         WHEN 'message' THEN EXISTS (
           SELECT 1 FROM public.message m
             JOIN public.channel src ON src.workspace_id = m.workspace_id AND src.id = m.channel_id
             JOIN public.membership reader
               ON reader.workspace_id = m.workspace_id AND reader.channel_id = m.channel_id
              AND reader.member_id = v_req AND reader.left_at IS NULL
            WHERE m.workspace_id = v_ws AND m.id = s.ref_id AND m.channel_id = s.channel_id
              AND m.deleted_at IS NULL AND m.state <> 'deleted'
              AND (m.edited_at IS NULL OR m.edited_at <= v_created)
              AND NOT EXISTS (SELECT 1 FROM public.mem_suppress_msg sm
                               WHERE sm.workspace_id = v_ws AND sm.message_id = m.id)
              AND (reader.history_from_seq IS NULL OR m.seq >= reader.history_from_seq)
              AND (m.channel_id <> v_answer OR v_guest_floor IS NULL OR m.seq >= v_guest_floor)
              AND ((s.source = 'window' AND m.channel_id = v_answer) OR (
                public.mem_channel_switch(m.channel_id)
                AND (src.kind <> 'dm' OR public.mem_channel_eligible(m.channel_id))
              ))
         )
         WHEN 'item' THEN EXISTS (
           SELECT 1 FROM public.mem_item i
            WHERE i.workspace_id = v_ws AND i.id = s.ref_id AND i.channel_id = s.channel_id
              AND public.mem_item_audience_ok(i.id, v_answer, v_req)
         )
         WHEN 'digest' THEN EXISTS (
           SELECT 1 FROM public.mem_digest d
            WHERE d.workspace_id = v_ws AND d.id = s.ref_id AND d.channel_id = s.channel_id
              AND public.mem_channel_switch(d.channel_id)
              AND public.mem_digest_audience_ok(d.id, v_answer, v_req)
         )
         WHEN 'topic' THEN EXISTS (
           SELECT 1 FROM public.mem_read_topics_core(
             v_req, s.channel_id, s.ref_id, v_answer, v_restricted, NULL, NULL, 1
           ) t
           WHERE t.topic_id = s.ref_id
             AND (
               t.summary IS NOT NULL
               OR NOT EXISTS (
                 SELECT 1 FROM public.mem_topic_summary ts
                  WHERE ts.workspace_id = v_ws
                    AND ts.channel_id = s.channel_id
                    AND ts.topic_id = s.ref_id
                    AND NOT EXISTS (
                      SELECT 1 FROM public.mem_topic child
                       WHERE child.workspace_id = v_ws AND child.parent_id = s.ref_id
                    )
               )
             )
         )
         ELSE false
       END) IS NOT TRUE
  );
END
$$;

GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_run_read_outside_answer(uuid) OWNER TO mem_definer;
ALTER FUNCTION public.mem_run_read_scope_valid(uuid, uuid) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  f text;
  r text;
BEGIN
  FOREACH f IN ARRAY ARRAY['mem_run_read_outside_answer(uuid)', 'mem_run_read_scope_valid(uuid, uuid)'] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_worker', 'momo_relay', 'momo_notifier',
                             'momo_platform_admin', 'momo_helper_read'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
  END LOOP;
END
$$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처, 259의 94개 + 2개) ──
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
    'mem_purge_expired_run_read_scope(integer,integer)',
    'mem_purge_expired_run_stats(integer,integer)',
    'mem_read_topic_evidence(uuid,uuid,uuid)',
    'mem_read_topic_evidence_core(uuid,uuid,uuid,uuid,uuid,boolean)',
    'mem_read_topics(uuid,uuid,timestamp with time zone,uuid,integer)',
    'mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamp with time zone,uuid,integer)',
    'mem_record_run_stats(uuid,integer,integer,integer,integer,integer,integer,integer,integer)',
    'mem_record_run_tool_reads(uuid,text,uuid[])',
    'mem_record_run_window_reads(uuid,uuid[])',
    'mem_record_serving(uuid,uuid,uuid[],uuid[],integer,integer,integer)', 'mem_reject_proposal(uuid)',
    'mem_reset_workspace(bigint)', 'mem_summary_provider()',
    'mem_reserve_tokens(bigint,bigint)', 'mem_revert_consolidation(uuid)',
    'mem_run_read_outside_answer(uuid)', 'mem_run_read_scope_valid(uuid,uuid)',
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
