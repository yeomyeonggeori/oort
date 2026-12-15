-- 253_mem_run_read_scope.sql — #7380: 실행이 읽은 범위 ①(표와 기록: 창 · 자동 싣기 · 도구 · 보존 정리)
--   근거: ADR-0196 증보 2026-12-02(채널별 주제 읽기와 에이전트의 기억 찾기, Accepted) ·
--         ADR-0229 D2 · D3 — 불변식 3(읽은 근거 참조는 실행과 답 자리에 묶고 게시 직전에 다시 검사한다)
--
-- 실행이 실제로 읽은 자료(답 창 글 · 자동으로 실린 요약/항목과 그 근거 글 · 도구로 읽은 자료)를
-- 본문 · 검색어 없이 식별자(id)와 닫힌 어휘만으로 기록한다.
--
--   1) public.mem_run_read_scope:
--      * 열 7개(workspace_id, run_id, kind, ref_id, channel_id, source, recorded_at) — 본문·검색어 열 없음.
--      * PK (workspace_id, run_id, kind, ref_id, source) -> 재시도 시 ON CONFLICT DO NOTHING 으로 중복 0.
--      * agent_run (workspace_id, id) ON DELETE CASCADE -> 실행 행이 지워지면 함께 지워진다.
--      * RLS ENABLE + FORCE, 단일 정책 ws_isolation(workspace_id = app.workspace_id 이고 current_user 가 mem_definer 일 때만).
--      * PUBLIC · 모든 런타임 역할 · momo_memory 권한 0. mem_definer 는 SELECT, INSERT, DELETE 만(UPDATE 없음).
--   2) public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) (SECURITY INVOKER, mem_definer 단독 EXECUTE):
--      * mem_record_serving 내부에서 호출해 요약 · 항목과 mem_evidence 의 근거 글을 원자적으로 기록한다.
--   3) public.mem_record_serving(...) (250 판 기반 교체, 동작·영수증 불변):
--      * 250(#7353)의 mem_run_team_memory_ok 판정을 그대로 보존하고, mem_serving INSERT 직후 같은 tx 에서
--        mem_record_auto_serve_reads 를 호출한다. 기록 실패 시 전체 tx 가 롤백된다.
--   4) 워커 전용 SECURITY DEFINER 함수 3개(mem_definer 소유, momo_memory 단독 EXECUTE, search_path 고정):
--      * public.mem_record_run_window_reads(uuid, uuid[])            답 창 글 기록(source = 'window')
--      * public.mem_record_run_tool_reads(uuid, text, uuid[])        도구 읽기 기록(source = 'tool', 뒤 칸 호출용)
--      * public.mem_purge_expired_run_read_scope(integer, integer)   완료 실행 30일 보존 정리
--
-- schema_v0.sql 과 기존 마이그레이션은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 표: 실행이 읽은 범위 (id · 닫힌 어휘만, 본문 · 검색어 열 없음) ─────────────────────────────
CREATE TABLE IF NOT EXISTS public.mem_run_read_scope (
  workspace_id  uuid        NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  run_id        uuid        NOT NULL,
  kind          text        NOT NULL,
  ref_id        uuid        NOT NULL,
  channel_id    uuid        NOT NULL,
  source        text        NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, run_id, kind, ref_id, source),

  CONSTRAINT mem_run_read_scope_run_fk
    FOREIGN KEY (workspace_id, run_id)
    REFERENCES public.agent_run (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT mem_run_read_scope_channel_fk
    FOREIGN KEY (channel_id, workspace_id)
    REFERENCES public.channel (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT mem_run_read_scope_kind_ck
    CHECK (kind IN ('message', 'digest', 'item', 'topic')),
  CONSTRAINT mem_run_read_scope_source_ck
    CHECK (source IN ('window', 'auto_serve', 'tool'))
);

COMMENT ON TABLE public.mem_run_read_scope IS
  '#7380 (ADR-0196 증보 불변식 3 · ADR-0229 D2·D3): 실행이 읽은 자료의 식별자·채널·길 기록. 본문·검색어를 담지 않으며 사람·API 역할에 비공개다. FORCE RLS + mem_definer 전용 쓰기/읽기.';

CREATE INDEX IF NOT EXISTS mem_run_read_scope_channel_idx
  ON public.mem_run_read_scope (workspace_id, channel_id);

-- ── 2. RLS 및 테이블 권한 잠금 ──────────────────────────────────────────────────────────────────
ALTER TABLE public.mem_run_read_scope ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mem_run_read_scope FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ws_isolation ON public.mem_run_read_scope;
CREATE POLICY ws_isolation ON public.mem_run_read_scope
  USING (
    workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND current_user = 'mem_definer'
  )
  WITH CHECK (
    workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND current_user = 'mem_definer'
  );

REVOKE ALL ON TABLE public.mem_run_read_scope FROM PUBLIC;
DO $$
DECLARE
  r text;
  blocked text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_memory', 'momo_helper_read'
  ];
BEGIN
  FOREACH r IN ARRAY blocked LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.mem_run_read_scope FROM %I', r);
    END IF;
  END LOOP;
END
$$;
GRANT SELECT, INSERT, DELETE ON TABLE public.mem_run_read_scope TO mem_definer;

-- ── 3. 내부 헬퍼: 자동 실린 요약 · 항목과 그 근거 글 기록 (SECURITY INVOKER, mem_definer 단독) ──
CREATE OR REPLACE FUNCTION public.mem_record_auto_serve_reads(
  p_run_id uuid,
  p_digest_ids uuid[],
  p_item_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_digests uuid[] := COALESCE(p_digest_ids, '{}');
  v_items uuid[] := COALESCE(p_item_ids, '{}');
  v_n integer := 0;
  v_part integer := 0;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_record_auto_serve_reads: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'mem_record_auto_serve_reads: run not in workspace' USING ERRCODE = '23503';
  END IF;

  IF pg_catalog.cardinality(v_digests) > 0 THEN
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'digest', d.id, d.channel_id, 'auto_serve'
      FROM public.mem_digest d
     WHERE d.workspace_id = v_ws
       AND d.id = ANY (v_digests)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_n := v_n + v_part;

    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'message', ev.message_id, ev.channel_id, 'auto_serve'
      FROM public.mem_evidence ev
     WHERE ev.workspace_id = v_ws
       AND ev.digest_id = ANY (v_digests)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_n := v_n + v_part;
  END IF;

  IF pg_catalog.cardinality(v_items) > 0 THEN
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'item', i.id, i.channel_id, 'auto_serve'
      FROM public.mem_item i
     WHERE i.workspace_id = v_ws
       AND i.id = ANY (v_items)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_n := v_n + v_part;

    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'message', ev.message_id, ev.channel_id, 'auto_serve'
      FROM public.mem_evidence ev
     WHERE ev.workspace_id = v_ws
       AND ev.item_id = ANY (v_items)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_n := v_n + v_part;
  END IF;

  RETURN v_n;
END
$$;

COMMENT ON FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) IS
  '#7380: mem_record_serving 내부 전용 헬퍼. 자동으로 실린 요약·항목과 그 근거 글을 mem_run_read_scope(source=auto_serve)에 기록한다. SECURITY INVOKER, mem_definer 단독 EXECUTE.';

-- ── 4. 서빙 기록 (250 판 기반 교체: 영수증 + 읽은 범위 원자적 기록) ────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_record_serving(
  p_run_id uuid,
  p_requester_member_id uuid,
  p_digest_ids uuid[],
  p_item_ids uuid[],
  p_withheld_count integer,
  p_budget_chars integer,
  p_used_chars integer
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
  -- #7380: 자동으로 실린 요약·항목과 그 근거 글을 실행의 읽은 범위에 원자적으로 기록한다.
  PERFORM public.mem_record_auto_serve_reads(p_run_id, v_digests, v_items);
  RETURN v_id;
END
$function$;

-- ── 5. 워커 전용 기록 함수: 답 창 글 (source = 'window') ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_record_run_window_reads(
  p_run_id uuid,
  p_message_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_msgs uuid[] := COALESCE(p_message_ids, '{}');
  v_distinct bigint;
  v_matched bigint;
  v_inserted integer := 0;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_record_run_window_reads: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'mem_record_run_window_reads: run not in workspace' USING ERRCODE = '23503';
  END IF;
  IF pg_catalog.cardinality(v_msgs) = 0 THEN
    RETURN 0;
  END IF;
  IF pg_catalog.cardinality(v_msgs) > 500 THEN
    RAISE EXCEPTION 'mem_record_run_window_reads: too many messages' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_msgs) AS x(id) WHERE x.id IS NULL) THEN
    RAISE EXCEPTION 'mem_record_run_window_reads: null message id' USING ERRCODE = '23503';
  END IF;

  SELECT pg_catalog.count(DISTINCT x) INTO v_distinct FROM pg_catalog.unnest(v_msgs) AS x;
  SELECT pg_catalog.count(*) INTO v_matched
    FROM public.message m
   WHERE m.workspace_id = v_ws
     AND m.id = ANY (v_msgs);
  IF v_matched <> v_distinct THEN
    RAISE EXCEPTION 'mem_record_run_window_reads: unknown or cross-workspace message' USING ERRCODE = '23503';
  END IF;

  INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
  SELECT v_ws, p_run_id, 'message', m.id, m.channel_id, 'window'
    FROM public.message m
   WHERE m.workspace_id = v_ws
     AND m.id = ANY (v_msgs)
  ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted;
END
$$;

COMMENT ON FUNCTION public.mem_record_run_window_reads(uuid, uuid[]) IS
  '#7380: 답 창에 실린 글 전부(id·원본 채널)를 mem_run_read_scope(source=window)에 멱등 기록한다. momo_memory 전용.';

-- ── 6. 워커 전용 기록 함수: 도구로 읽은 자료 (source = 'tool', 뒤 칸 호출용) ────────────────────
CREATE OR REPLACE FUNCTION public.mem_record_run_tool_reads(
  p_run_id uuid,
  p_kind text,
  p_ref_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_refs uuid[] := COALESCE(p_ref_ids, '{}');
  v_distinct bigint;
  v_matched bigint;
  v_inserted integer := 0;
  v_part integer := 0;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_record_run_tool_reads: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agent_run r WHERE r.id = p_run_id AND r.workspace_id = v_ws
  ) THEN
    RAISE EXCEPTION 'mem_record_run_tool_reads: run not in workspace' USING ERRCODE = '23503';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('message', 'digest', 'item', 'topic') THEN
    RAISE EXCEPTION 'mem_record_run_tool_reads: invalid kind' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.cardinality(v_refs) = 0 THEN
    RETURN 0;
  END IF;
  IF pg_catalog.cardinality(v_refs) > 200 THEN
    RAISE EXCEPTION 'mem_record_run_tool_reads: too many references' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_refs) AS x(id) WHERE x.id IS NULL) THEN
    RAISE EXCEPTION 'mem_record_run_tool_reads: null ref_id' USING ERRCODE = '23503';
  END IF;

  SELECT pg_catalog.count(DISTINCT x) INTO v_distinct FROM pg_catalog.unnest(v_refs) AS x;

  IF p_kind = 'message' THEN
    SELECT pg_catalog.count(*) INTO v_matched
      FROM public.message m WHERE m.workspace_id = v_ws AND m.id = ANY (v_refs);
    IF v_matched <> v_distinct THEN
      RAISE EXCEPTION 'mem_record_run_tool_reads: unknown message' USING ERRCODE = '23503';
    END IF;
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'message', m.id, m.channel_id, 'tool'
      FROM public.message m
     WHERE m.workspace_id = v_ws AND m.id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;

  ELSIF p_kind = 'digest' THEN
    SELECT pg_catalog.count(*) INTO v_matched
      FROM public.mem_digest d WHERE d.workspace_id = v_ws AND d.id = ANY (v_refs);
    IF v_matched <> v_distinct THEN
      RAISE EXCEPTION 'mem_record_run_tool_reads: unknown digest' USING ERRCODE = '23503';
    END IF;
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'digest', d.id, d.channel_id, 'tool'
      FROM public.mem_digest d
     WHERE d.workspace_id = v_ws AND d.id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_inserted := v_inserted + v_part;

    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'message', ev.message_id, ev.channel_id, 'tool'
      FROM public.mem_evidence ev
     WHERE ev.workspace_id = v_ws AND ev.digest_id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_inserted := v_inserted + v_part;

  ELSIF p_kind = 'item' THEN
    SELECT pg_catalog.count(*) INTO v_matched
      FROM public.mem_item i WHERE i.workspace_id = v_ws AND i.id = ANY (v_refs);
    IF v_matched <> v_distinct THEN
      RAISE EXCEPTION 'mem_record_run_tool_reads: unknown item' USING ERRCODE = '23503';
    END IF;
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'item', i.id, i.channel_id, 'tool'
      FROM public.mem_item i
     WHERE i.workspace_id = v_ws AND i.id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_inserted := v_inserted + v_part;

    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'message', ev.message_id, ev.channel_id, 'tool'
      FROM public.mem_evidence ev
     WHERE ev.workspace_id = v_ws AND ev.item_id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_part = ROW_COUNT;
    v_inserted := v_inserted + v_part;

  ELSE -- 'topic'
    SELECT pg_catalog.count(*) INTO v_matched
      FROM public.mem_topic t WHERE t.workspace_id = v_ws AND t.id = ANY (v_refs);
    IF v_matched <> v_distinct THEN
      RAISE EXCEPTION 'mem_record_run_tool_reads: unknown topic' USING ERRCODE = '23503';
    END IF;
    INSERT INTO public.mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source)
    SELECT v_ws, p_run_id, 'topic', t.id, t.channel_id, 'tool'
      FROM public.mem_topic t
     WHERE t.workspace_id = v_ws AND t.id = ANY (v_refs)
    ON CONFLICT (workspace_id, run_id, kind, ref_id, source) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN v_inserted;
END
$$;

COMMENT ON FUNCTION public.mem_record_run_tool_reads(uuid, text, uuid[]) IS
  '#7380: 도구로 읽은 자료(message/digest/item/topic; digest·item은 근거 글 포함)를 mem_run_read_scope(source=tool)에 멱등 기록한다. momo_memory 전용.';

-- ── 7. 워커 전용 보존 정리 함수 (실행 기록과 같은 기한: 기본 30일) ────────────────
CREATE OR REPLACE FUNCTION public.mem_purge_expired_run_read_scope(
  p_retention_days integer DEFAULT 30,
  p_batch integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_deleted integer := 0;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_purge_expired_run_read_scope: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'mem_purge_expired_run_read_scope: retention_days and batch must be >= 1' USING ERRCODE = '22023';
  END IF;

  WITH doomed AS MATERIALIZED (
    SELECT s.workspace_id, s.run_id, s.kind, s.ref_id, s.source
      FROM public.mem_run_read_scope s
      JOIN public.agent_run r
        ON r.workspace_id = s.workspace_id
       AND r.id = s.run_id
     WHERE s.workspace_id = v_ws
       AND r.finished_at IS NOT NULL
       AND r.finished_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(days => p_retention_days)
     ORDER BY r.finished_at, s.run_id
     LIMIT LEAST(p_batch, 5000)
  )
  DELETE FROM public.mem_run_read_scope t
   USING doomed d
   WHERE t.workspace_id = d.workspace_id
     AND t.run_id = d.run_id
     AND t.kind = d.kind
     AND t.ref_id = d.ref_id
     AND t.source = d.source;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;

COMMENT ON FUNCTION public.mem_purge_expired_run_read_scope(integer, integer) IS
  '#7380: 완료된 실행(finished_at IS NOT NULL) 중 보존 기한(기본 30일, RUN_EVENT_RETENTION_DAYS와 동일)을 넘긴 mem_run_read_scope 행을 정리한다. momo_memory 전용.';

-- ── 8. 소유자(mem_definer) 및 EXECUTE 잠금 ─────────────────────────────────────────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) OWNER TO mem_definer;
ALTER FUNCTION public.mem_record_run_window_reads(uuid, uuid[]) OWNER TO mem_definer;
ALTER FUNCTION public.mem_record_run_tool_reads(uuid, text, uuid[]) OWNER TO mem_definer;
ALTER FUNCTION public.mem_purge_expired_run_read_scope(integer, integer) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text;
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read'
  ];
  worker_only text[] := ARRAY[
    'mem_record_run_window_reads(uuid, uuid[])',
    'mem_record_run_tool_reads(uuid, text, uuid[])',
    'mem_purge_expired_run_read_scope(integer, integer)'
  ];
BEGIN
  -- 내부 헬퍼: PUBLIC · 모든 런타임 역할 · momo_memory 회수, mem_definer 만 EXECUTE.
  REVOKE ALL ON FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) FROM PUBLIC;
  FOREACH r IN ARRAY runtime_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) FROM %I', r
      );
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'momo_memory') THEN
    REVOKE ALL ON FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) FROM momo_memory;
  END IF;
  GRANT EXECUTE ON FUNCTION public.mem_record_auto_serve_reads(uuid, uuid[], uuid[]) TO mem_definer;

  -- 워커 전용 정의자 함수 3개: PUBLIC · 런타임 역할 회수, momo_memory 만 EXECUTE.
  FOREACH f IN ARRAY worker_only LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'momo_memory') THEN
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
    END IF;
  END LOOP;
END
$$;

-- ── 9. 자체 점검 ────────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer)',
    'public.mem_record_auto_serve_reads(uuid, uuid[], uuid[])',
    'public.mem_record_run_window_reads(uuid, uuid[])',
    'public.mem_record_run_tool_reads(uuid, text, uuid[])',
    'public.mem_purge_expired_run_read_scope(integer, integer)'
  ] LOOP
    IF pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = f::regprocedure)) <> 'mem_definer' THEN
      RAISE EXCEPTION '% must be owned by mem_definer (#7380)', f;
    END IF;
    IF pg_catalog.has_function_privilege('public', f::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not execute % (#7380)', f;
    END IF;
  END LOOP;

  IF (SELECT p.prosecdef FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.mem_record_auto_serve_reads(uuid, uuid[], uuid[])'::regprocedure) THEN
    RAISE EXCEPTION 'mem_record_auto_serve_reads must remain SECURITY INVOKER (#7380)';
  END IF;
END
$$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처; 트랙 254·255 것 포함 89개 + 이 파일 3개 = 92개) ──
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
    'mem_read_topic_evidence(uuid,uuid,uuid)',
    'mem_read_topic_evidence_core(uuid,uuid,uuid,uuid,uuid,boolean)',
    'mem_read_topics(uuid,uuid,timestamp with time zone,uuid,integer)',
    'mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamp with time zone,uuid,integer)',
    'mem_record_run_tool_reads(uuid,text,uuid[])',
    'mem_record_run_window_reads(uuid,uuid[])',
    'mem_record_serving(uuid,uuid,uuid[],uuid[],integer,integer,integer)', 'mem_reject_proposal(uuid)',
    'mem_reset_workspace(bigint)', 'mem_summary_provider()',
    'mem_reserve_tokens(bigint,bigint)', 'mem_revert_consolidation(uuid)',
    'mem_search_items(text,integer,uuid,text)',
    'mem_search_items_core(uuid,text,integer,uuid,boolean,uuid,text)',
    'mem_search_items_for(uuid,text,integer,uuid)',
    'mem_search_items_fused(uuid,text,integer,uuid,text,text,real,real)',
    'mem_run_read_tools_gate(uuid,boolean,boolean,uuid)',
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
