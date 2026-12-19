-- 274_mem_run_tools.sql — #7395 서버 실행의 기억 찾기·주제 목차와 내용 없는 호출 기록
-- ADR-0196 (2026-12-02, D17/D25), ADR-0229 R57
CREATE TABLE IF NOT EXISTS public.mem_tool_call (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  tool text NOT NULL CHECK (tool IN ('oort_memory_search', 'oort_memory_topics')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  code text NOT NULL CHECK (code IN ('ok', 'invalid_arguments', 'not_authorized', 'conflict')),
  result_count integer NOT NULL CHECK (result_count BETWEEN 0 AND 10),
  result_chars integer NOT NULL CHECK (result_chars BETWEEN 0 AND 3000),
  CHECK (code = 'ok' OR (result_count = 0 AND result_chars = 0)),
  FOREIGN KEY (workspace_id, run_id) REFERENCES public.agent_run(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mem_tool_call_run_idx ON public.mem_tool_call(workspace_id, run_id);
ALTER TABLE public.mem_tool_call ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mem_tool_call FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON public.mem_tool_call;
CREATE POLICY ws_isolation ON public.mem_tool_call
  USING (workspace_id = NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
         AND current_user = 'mem_definer')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
              AND current_user = 'mem_definer');
REVOKE ALL ON TABLE public.mem_tool_call FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE public.mem_tool_call TO mem_definer;

-- Two statements under one transaction lock. READ COMMITTED waiters see the previous
-- call's committed receipt before selecting any text. The worker supplies the address.
CREATE OR REPLACE FUNCTION public.mem_tool_candidates(
  p_run_id uuid, p_answer uuid, p_agent uuid, p_enabled boolean, p_tool text,
  p_query text, p_channel uuid, p_topic uuid, p_days integer
)
RETURNS TABLE(available integer, item_ids uuid[], topic_id uuid, entry jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_left integer;
BEGIN
  IF v_ws IS NULL OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'missing memory tool scope' USING ERRCODE = '42501';
  END IF;
  IF p_tool IS NULL OR p_tool NOT IN ('oort_memory_search', 'oort_memory_topics')
     OR (p_tool = 'oort_memory_search' AND
         (p_query IS NULL OR char_length(p_query) NOT BETWEEN 1 AND 200 OR btrim(p_query) = ''))
     OR (p_days IS NOT NULL AND p_days NOT IN (7, 30))
     OR (p_tool = 'oort_memory_topics' AND
         (p_query IS NOT NULL OR p_channel IS NOT NULL OR p_topic IS NOT NULL OR p_days IS NOT NULL))
  THEN
    RAISE EXCEPTION 'invalid memory tool arguments' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_run_id::text, 7395));
  SELECT CASE WHEN count(*) >= 3 THEN 0
              ELSE LEAST(3000, 6000 - COALESCE(sum(c.result_chars), 0))::integer END
    INTO v_left
    FROM public.mem_tool_call c WHERE c.workspace_id = v_ws AND c.run_id = p_run_id;
  IF v_left <= 0 THEN
    RETURN QUERY SELECT 0, NULL::uuid[], NULL::uuid, NULL::jsonb;
    RETURN;
  END IF;

  -- Gate and content use a single snapshot. Only server workers reach this function;
  -- co-hosted calls are rejected by the shared verdict before dispatch.
  IF p_tool = 'oort_memory_search' THEN
    RETURN QUERY
    WITH gate AS MATERIALIZED (
      SELECT g.requester_member_id AS viewer, g.answer_channel_id AS answer,
             NOT g.allow_outside_answer_channel AS restricted
        FROM public.mem_run_read_tools_gate(p_run_id, p_enabled, false, p_channel) g
        JOIN public.agent_run r ON r.workspace_id = v_ws AND r.id = p_run_id
         AND r.agent_member_id = p_agent AND r.channel_id = p_answer
       WHERE g.allowed AND g.code = 'allowed' AND g.answer_channel_id = p_answer
         AND g.requester_member_id IS NOT NULL
    )
    SELECT v_left, hit.iids, NULL::uuid, hit.data
      FROM gate g
      LEFT JOIN LATERAL (
        SELECT ARRAY[i.id] AS iids,
               jsonb_build_object('ref', i.id, 'channel_id', i.channel_id, 'text', i.body) AS data,
               i.recorded_at AS at_time, i.id AS sort_id
          FROM public.mem_item i
         WHERE i.workspace_id = v_ws
           AND i.retired_at IS NULL AND i.valid_to IS NULL AND NOT i.stale
           AND (p_channel IS NULL OR i.channel_id = p_channel)
           AND (p_days IS NULL OR i.recorded_at >= statement_timestamp() - p_days * interval '24 hours')
           AND (p_topic IS NULL OR (i.topic_id = p_topic AND EXISTS (
                 SELECT 1 FROM public.mem_read_topics_core(
                   g.viewer, p_channel, p_topic, g.answer, g.restricted, NULL, NULL, 1
                 ) t WHERE t.topic_id = p_topic)))
           AND strpos(lower(i.body), lower(p_query)) > 0
           AND public.mem_topic_item_visible(i.id, g.viewer, g.answer, g.restricted, true)
         ORDER BY i.recorded_at DESC, i.id DESC
         LIMIT 10
      ) hit ON true
     ORDER BY hit.at_time DESC, hit.sort_id DESC
     LIMIT 10;
  ELSE
    RETURN QUERY
    WITH gate AS MATERIALIZED (
      SELECT g.requester_member_id AS viewer, g.answer_channel_id AS answer,
             NOT g.allow_outside_answer_channel AS restricted
        FROM public.mem_run_read_tools_gate(p_run_id, p_enabled, false, p_channel) g
        JOIN public.agent_run r ON r.workspace_id = v_ws AND r.id = p_run_id
         AND r.agent_member_id = p_agent AND r.channel_id = p_answer
       WHERE g.allowed AND g.code = 'allowed' AND g.answer_channel_id = p_answer
         AND g.requester_member_id IS NOT NULL
    )
    SELECT v_left, hit.iids, hit.tid, hit.data
      FROM gate g
      LEFT JOIN LATERAL (
        SELECT ARRAY(
                 WITH RECURSIVE chain(id, parent_id, created_by_item_id, hops) AS (
                   SELECT mt.id, mt.parent_id, mt.created_by_item_id, 1
                     FROM public.mem_topic mt
                    WHERE mt.workspace_id = v_ws AND mt.id = t.topic_id
                   UNION ALL
                   SELECT p.id, p.parent_id, p.created_by_item_id, c.hops + 1
                     FROM chain c
                     JOIN public.mem_topic p ON p.workspace_id = v_ws AND p.id = c.parent_id
                    WHERE c.parent_id IS NOT NULL AND c.hops < 4
                 )
                 SELECT DISTINCT ref_id
                   FROM (
                     SELECT (t.evidence->0->>'itemId')::uuid AS ref_id
                     UNION ALL
                     SELECT c.created_by_item_id
                       FROM chain c
                      WHERE c.created_by_item_id IS NOT NULL
                     UNION ALL
                     SELECT si.id
                       FROM public.mem_topic_summary s
                       CROSS JOIN LATERAL pg_catalog.unnest(s.item_ids) AS si(id)
                      WHERE t.summary IS NOT NULL AND btrim(t.summary) <> ''
                        AND s.workspace_id = v_ws
                        AND s.topic_id = t.topic_id
                        AND s.channel_id = t.channel_id
                   ) refs
                  WHERE ref_id IS NOT NULL
                  ORDER BY ref_id
               ) AS iids,
               t.topic_id AS tid,
               jsonb_build_object('topic_id', t.topic_id, 'channel_id', t.channel_id,
                 'label', t.label, 'count', t.item_count, 'summary', t.summary,
                 'ref', t.evidence->0->>'itemId') AS data,
               t.latest_item_at AS at_time, t.topic_id AS sort_id
          FROM public.mem_read_topics_core(
            g.viewer, NULL, NULL, g.answer, g.restricted, NULL, NULL, 10
          ) t
         WHERE t.topic_id IS NOT NULL
           AND t.item_count > 0 AND t.evidence->0->>'itemId' IS NOT NULL
      ) hit ON true
     ORDER BY hit.at_time DESC, hit.sort_id DESC
     LIMIT 10;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.mem_log_tool_call(
  p_run_id uuid, p_tool text, p_code text, p_count integer, p_chars integer
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_n bigint;
  v_used bigint;
BEGIN
  IF v_ws IS NULL OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'missing memory tool scope' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_run_id::text, 7395));
  SELECT count(*), COALESCE(sum(c.result_chars), 0) INTO v_n, v_used
    FROM public.mem_tool_call c WHERE c.workspace_id = v_ws AND c.run_id = p_run_id;
  IF v_n >= 3 OR v_used >= 6000 OR v_used + p_chars > 6000 THEN
    RETURN false;
  END IF;
  INSERT INTO public.mem_tool_call(workspace_id, run_id, tool, code, result_count, result_chars)
  VALUES (v_ws, p_run_id, p_tool, p_code, p_count, p_chars);
  RETURN true;
END
$$;

GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer) OWNER TO mem_definer;
ALTER FUNCTION public.mem_log_tool_call(uuid,text,text,integer,integer) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;
DO $$
DECLARE
  r text;
  f text;
  funcs text[] := ARRAY[
    'mem_tool_candidates(uuid, uuid, uuid, boolean, text, text, uuid, uuid, integer)',
    'mem_log_tool_call(uuid, text, text, integer, integer)'
  ];
BEGIN
  FOREACH f IN ARRAY funcs LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app','momo_relay','momo_worker','momo_notifier',
                           'momo_platform_admin','momo_helper_read','momo_memory'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.mem_tool_call FROM %I', r);
      FOREACH f IN ARRAY funcs LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
        IF r = 'momo_memory' THEN
          EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- ── L-9: mem_definer 전체 시그니처 98개
DO $$
DECLARE
  f text;
  allow text[] := ARRAY[
    'mem_log_tool_call(uuid,text,text,integer,integer)',
    'mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer)',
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

