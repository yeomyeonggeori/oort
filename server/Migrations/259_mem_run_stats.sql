-- 259_mem_run_stats.sql — #7415: 실행마다 문맥 · 기억 서빙 숫자 한 줄(내부 집계용, 본문 없음 · 90일 보존)
--   근거: ADR-0196 증보 2026-12-14 (기억의 문 · 결과 제안 · 도구 글 보존, Accepted) D28
--
-- 에이전트 실행(run_id)마다 문맥 크기 · 잘려 나간 턴 수 · 자동 서빙된 요약/항목 건수와 글자 수 ·
-- 기억 도구 호출 수만 숫자 한 줄로 기록한다.
--   1) public.mem_run_stats:
--      * 열 12개(모두 uuid / integer / timestamptz) — 본문 · 검색어 · 채널 이름 · 가려진 수 · 토큰 열 0.
--      * PK (workspace_id, run_id) -> 재시도에도 ON CONFLICT DO UPDATE 로 실행당 1줄 유지.
--      * agent_run (workspace_id, id) ON DELETE CASCADE · member (workspace_id, id) ON DELETE CASCADE.
--      * RLS ENABLE + FORCE, 단일 정책 ws_isolation(workspace_id = app.workspace_id AND current_user = 'mem_definer').
--      * PUBLIC · 모든 런타임 역할(momo_app 포함) · momo_memory 권한 0. mem_definer 단독 읽기/쓰기/정리.
--   2) 워커 전용 SECURITY DEFINER 함수 2개(소유자 mem_definer · NOBYPASSRLS · search_path 고정 · momo_memory 단독 EXECUTE):
--      * public.mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer)
--      * public.mem_purge_expired_run_stats(integer, integer) — 기본 90일 보존 정리(FOR UPDATE SKIP LOCKED)
--
-- schema_v0.sql 과 기존 마이그레이션은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 표: 실행별 문맥 · 기억 서빙 숫자 (본문 · 검색어 · 채널 이름 · 가려진 수 · 토큰 열 없음) ──
CREATE TABLE IF NOT EXISTS public.mem_run_stats (
  workspace_id            uuid        NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  run_id                  uuid        NOT NULL,
  agent_member_id         uuid        NOT NULL,
  window_message_count    integer     NOT NULL DEFAULT 0,
  dropped_turn_count      integer     NOT NULL DEFAULT 0,
  context_chars           integer     NOT NULL DEFAULT 0,
  served_digest_count     integer     NOT NULL DEFAULT 0,
  served_digest_chars     integer     NOT NULL DEFAULT 0,
  served_item_count       integer     NOT NULL DEFAULT 0,
  served_item_chars       integer     NOT NULL DEFAULT 0,
  memory_tool_call_count  integer     NOT NULL DEFAULT 0,
  recorded_at             timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, run_id),

  CONSTRAINT mem_run_stats_run_fk
    FOREIGN KEY (workspace_id, run_id)
    REFERENCES public.agent_run (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mem_run_stats_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES public.member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mem_run_stats_non_negative_ck
    CHECK (
      window_message_count >= 0
      AND dropped_turn_count >= 0
      AND context_chars >= 0
      AND served_digest_count >= 0
      AND served_digest_chars >= 0
      AND served_item_count >= 0
      AND served_item_chars >= 0
      AND memory_tool_call_count >= 0
    )
);

COMMENT ON TABLE public.mem_run_stats IS
  '#7415 (ADR-0196 증보 D28): 실행별 문맥 크기·잘린 턴·자동 서빙 요약/항목·기억 도구 호출 숫자 한 줄(내부 운영 집계 전용). 본문·검색어·채널 이름·가려진 수·토큰을 담지 않으며 usage_ledger와 (workspace_id, run_id)로 이어진다. FORCE RLS + mem_definer 단독 접근, 90일 보존.';

CREATE INDEX IF NOT EXISTS mem_run_stats_ws_recorded_idx
  ON public.mem_run_stats (workspace_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS mem_run_stats_ws_agent_recorded_idx
  ON public.mem_run_stats (workspace_id, agent_member_id, recorded_at DESC);

-- ── 2. RLS 및 테이블 권한 잠금 ──────────────────────────────────────────────────────────────────
ALTER TABLE public.mem_run_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mem_run_stats FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ws_isolation ON public.mem_run_stats;
CREATE POLICY ws_isolation ON public.mem_run_stats
  USING (
    workspace_id = NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND current_user = 'mem_definer'
  )
  WITH CHECK (
    workspace_id = NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND current_user = 'mem_definer'
  );

DO $$
DECLARE
  r text;
BEGIN
  REVOKE ALL ON TABLE public.mem_run_stats FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_memory'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.mem_run_stats FROM %I', r);
    END IF;
  END LOOP;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mem_run_stats TO mem_definer;
END $$;

-- ── 3. 워커 전용 기록 함수: 실행별 문맥 · 기억 서빙 숫자 1줄 (재시도 멱등 upsert) ───────────────
CREATE OR REPLACE FUNCTION public.mem_record_run_stats(
  p_run_id uuid,
  p_window_message_count integer,
  p_dropped_turn_count integer,
  p_context_chars integer,
  p_served_digest_count integer,
  p_served_digest_chars integer,
  p_served_item_count integer,
  p_served_item_chars integer,
  p_memory_tool_call_count integer
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_agent_member_id uuid;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_record_run_stats: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'mem_record_run_stats: run_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_window_message_count IS NULL OR p_window_message_count < 0
     OR p_dropped_turn_count IS NULL OR p_dropped_turn_count < 0
     OR p_context_chars IS NULL OR p_context_chars < 0
     OR p_served_digest_count IS NULL OR p_served_digest_count < 0
     OR p_served_digest_chars IS NULL OR p_served_digest_chars < 0
     OR p_served_item_count IS NULL OR p_served_item_count < 0
     OR p_served_item_chars IS NULL OR p_served_item_chars < 0
     OR p_memory_tool_call_count IS NULL OR p_memory_tool_call_count < 0 THEN
    RAISE EXCEPTION 'mem_record_run_stats: counts must be non-negative integers' USING ERRCODE = '22023';
  END IF;

  SELECT r.agent_member_id
    INTO v_agent_member_id
    FROM public.agent_run r
   WHERE r.id = p_run_id
     AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_record_run_stats: run not in workspace' USING ERRCODE = '23503';
  END IF;

  INSERT INTO public.mem_run_stats (
    workspace_id,
    run_id,
    agent_member_id,
    window_message_count,
    dropped_turn_count,
    context_chars,
    served_digest_count,
    served_digest_chars,
    served_item_count,
    served_item_chars,
    memory_tool_call_count,
    recorded_at
  ) VALUES (
    v_ws,
    p_run_id,
    v_agent_member_id,
    p_window_message_count,
    p_dropped_turn_count,
    p_context_chars,
    p_served_digest_count,
    p_served_digest_chars,
    p_served_item_count,
    p_served_item_chars,
    p_memory_tool_call_count,
    pg_catalog.now()
  )
  ON CONFLICT (workspace_id, run_id) DO UPDATE SET
    agent_member_id        = EXCLUDED.agent_member_id,
    window_message_count   = EXCLUDED.window_message_count,
    dropped_turn_count     = EXCLUDED.dropped_turn_count,
    context_chars          = EXCLUDED.context_chars,
    served_digest_count    = EXCLUDED.served_digest_count,
    served_digest_chars    = EXCLUDED.served_digest_chars,
    served_item_count      = EXCLUDED.served_item_count,
    served_item_chars      = EXCLUDED.served_item_chars,
    memory_tool_call_count = EXCLUDED.memory_tool_call_count,
    recorded_at            = EXCLUDED.recorded_at;
END
$$;

COMMENT ON FUNCTION public.mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer) IS
  '#7415 (ADR-0196 D28): 실행(run_id)의 문맥·기억 서빙 숫자 한 줄을 mem_run_stats에 멱등 upsert한다(재시도에도 1줄). momo_memory 전용.';

-- ── 4. 워커 전용 보존 정리 함수 (기본 90일, FOR UPDATE SKIP LOCKED) ─────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_purge_expired_run_stats(
  p_retention_days integer DEFAULT 90,
  p_batch integer DEFAULT 1000
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_limit integer;
  v_deleted integer := 0;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_purge_expired_run_stats: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'mem_purge_expired_run_stats: retention_days must be at least 1' USING ERRCODE = '22023';
  END IF;
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'mem_purge_expired_run_stats: batch must be at least 1' USING ERRCODE = '22023';
  END IF;
  v_limit := LEAST(p_batch, 5000);

  WITH doomed AS (
    SELECT s.workspace_id, s.run_id
      FROM public.mem_run_stats s
     WHERE s.workspace_id = v_ws
       AND s.recorded_at < pg_catalog.now() - pg_catalog.make_interval(days => p_retention_days)
     ORDER BY s.recorded_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.mem_run_stats t
   USING doomed d
   WHERE t.workspace_id = d.workspace_id
     AND t.run_id = d.run_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;

COMMENT ON FUNCTION public.mem_purge_expired_run_stats(integer, integer) IS
  '#7415 (ADR-0196 D28): 현재 워크스페이스에서 보존 기간(기본 90일)이 지난 mem_run_stats 행을 묶음 단위로 정리한다. momo_memory 전용.';

-- ── 5. 소유자 · 실행 권한 잠금 (mem_definer 소유, momo_memory 단독 EXECUTE) ─────────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer) OWNER TO mem_definer;
ALTER FUNCTION public.mem_purge_expired_run_stats(integer, integer) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text;
  worker_funcs text[] := ARRAY[
    'mem_record_run_stats(uuid, integer, integer, integer, integer, integer, integer, integer, integer)',
    'mem_purge_expired_run_stats(integer, integer)'
  ];
BEGIN
  FOREACH f IN ARRAY worker_funcs LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
    END IF;
  END LOOP;
END $$;

-- ── 6. 자체 점검 ──────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  f text;
  r text;
BEGIN
  IF NOT (
    SELECT c.relrowsecurity AND c.relforcerowsecurity
      FROM pg_catalog.pg_class c
     WHERE c.oid = 'public.mem_run_stats'::regclass
  ) THEN
    RAISE EXCEPTION 'mem_run_stats must have RLS enabled and FORCEd (#7415)';
  END IF;
  IF has_table_privilege('public', 'public.mem_run_stats', 'SELECT') THEN
    RAISE EXCEPTION 'PUBLIC must not read mem_run_stats (#7415)';
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_memory'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
       AND (has_table_privilege(r, 'public.mem_run_stats', 'SELECT')
            OR has_table_privilege(r, 'public.mem_run_stats', 'INSERT')) THEN
      RAISE EXCEPTION 'role % must have zero direct privileges on mem_run_stats (#7415)', r;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'mem_record_run_stats(uuid,integer,integer,integer,integer,integer,integer,integer,integer)',
    'mem_purge_expired_run_stats(integer,integer)'
  ] LOOP
    IF pg_catalog.pg_get_userbyid(
         (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = ('public.' || f)::regprocedure)
       ) <> 'mem_definer' THEN
      RAISE EXCEPTION '% must be owned by mem_definer (#7415)', f;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p,
        pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
       WHERE p.oid = ('public.' || f)::regprocedure
         AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'PUBLIC must not execute % (#7415)', f;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
       AND has_function_privilege('momo_app', ('public.' || f)::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'momo_app must not execute % (#7415)', f;
    END IF;
  END LOOP;
END $$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처; 254 것 88개 + 255 것 1개 + 257 것 3개 + 이 파일 2개 = 94개) ──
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
