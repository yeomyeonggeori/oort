-- 254_mem_agent_port_gate.sql — #7382: 바깥 연결(Agent Port) 기억 진입 함수 ① — 실행 · 연결 · 호출자 · 허용 · 스위치 판정 (기억 미조회)
--   근거: ADR-0196 증보 2026-12-02 불변식 1 · 3 · 4 (Accepted), ADR-0229 D2 · D3 (R55 · R56 · R57),
--         ADR-0162 증보 13 PX5 ② (팀원이 부른 일의 닫힌 도구 목록)
--
-- API 역할(momo_app)에는 워커 전용 기억 역할(momo_memory)이나 워커 기억 함수 실행권을 주지 않는다.
-- 대신 API 전용 SECURITY DEFINER 진입 함수 public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean)
-- 하나를 두어, 실행의 손잡이(outbox.id, lease_owner)와 호출 토큰(token.id)에서 실행 · 연결 · 에이전트 ·
-- 사람 요청자 · 답 자리를 DB가 직접 유도하고(멤버 번호 · 채널을 인자로 받지 않음), 통과 여부와 닫힌 코드만
-- 돌려준다. 이 칸은 기억 표(mem_digest · mem_item · mem_topic · mem_evidence · mem_serving)를 전혀 읽지
-- 않으며 기억 제목 · 본문 · 수를 돌려주는 길이 없다(②에서 기억 읽기 연결).
--
-- schema_v0.sql과 기존 migration은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 최소 열 단위 읽기 권한: mem_definer에게 SELECT만 (쓰기 0 · 비밀 해시 열 제외) ─────────────
GRANT SELECT (id, workspace_id, kind, status, method, payload, partition_key, lease_owner, lease_expires_at)
  ON TABLE public.outbox TO mem_definer;
GRANT SELECT (id, workspace_id, agent_member_id, status, audience, confirmed_by, approved_channel_ids, approved_dm_channel_ids, approved_scopes, active_token_id, proved_at)
  ON TABLE public.hosted_agent_connection TO mem_definer;
GRANT SELECT (id, workspace_id, kind, credential_class, hosted_connection_id, actor_member_id, audience, scopes, revoked_at, expires_at)
  ON TABLE public.token TO mem_definer;
GRANT SELECT (member_id, workspace_id, owner_human_id, invocation_scope, personal_external_owner_id)
  ON TABLE public.agent TO mem_definer;
GRANT SELECT (workspace_id, agent_member_id, paused)
  ON TABLE public.agent_profile TO mem_definer;
GRANT SELECT (workspace_id, channel_id, agent_member_id, connection_id, admitted_at, revoked_at, admitted_after_seq, trigger_message_id)
  ON TABLE public.dm_agent_admission TO mem_definer;

-- ── 2. 바깥 연결 기억 진입 함수 ① (momo_app 전용, 판정 · 닫힌 코드만 반환) ────────────────────────
CREATE OR REPLACE FUNCTION public.mem_agent_port_gate(
  p_job_id                      bigint,
  p_lease_owner                 uuid,
  p_token_id                    uuid,
  p_read_tools_enabled          boolean,
  p_off_server_delivery_enabled boolean
)
RETURNS TABLE (
  allowed boolean,
  code    text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_ws                  uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_outbox_status       text;
  v_outbox_lease_owner  uuid;
  v_outbox_partition    uuid;
  v_payload             jsonb;
  v_run_id_text         text;
  v_run_id              uuid;
  v_run_agent_id        uuid;
  v_answer_channel_id   uuid;
  v_trigger_msg_id      uuid;
  v_parent_run_id       uuid;
  v_depth               integer;
  v_run_status          text;
  v_run_finished_at     timestamptz;
  v_conn_id             uuid;
  v_conn_agent_id       uuid;
  v_approved_scopes     text[];
  v_token_scopes        text[];
  v_personal_owner_id   uuid;
  v_req                 uuid;
  v_payload_author      text;
BEGIN
  -- API 역할 외 직접 호출 방어(EXECUTE 잠금 + 함수 안 session_user 이중 벽).
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text), false) THEN
    RAISE EXCEPTION 'mem_agent_port_gate: only the API role may call this function' USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_agent_port_gate: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;

  -- 1) 손잡이 존재 및 실행(agent_run) 유도.
  IF p_job_id IS NULL OR p_lease_owner IS NULL THEN
    RETURN QUERY SELECT false, 'handle_missing'::text;
    RETURN;
  END IF;

  SELECT o.status::text, o.lease_owner, o.partition_key, o.payload
    INTO v_outbox_status, v_outbox_lease_owner, v_outbox_partition, v_payload
    FROM public.outbox o
   WHERE o.workspace_id = v_ws
     AND o.id = p_job_id
     AND o.kind = 'agent_job'
     AND o.method = 'gateway';
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'handle_missing'::text;
    RETURN;
  END IF;

  v_run_id_text := pg_catalog.btrim(COALESCE(v_payload ->> 'run_id', ''));
  IF v_run_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN QUERY SELECT false, 'handle_missing'::text;
    RETURN;
  END IF;
  v_run_id := v_run_id_text::uuid;

  SELECT r.agent_member_id, r.channel_id, r.trigger_message_id, r.parent_run_id,
         r.depth, r.status::text, r.finished_at
    INTO v_run_agent_id, v_answer_channel_id, v_trigger_msg_id, v_parent_run_id,
         v_depth, v_run_status, v_run_finished_at
    FROM public.agent_run r
   WHERE r.workspace_id = v_ws
     AND r.id = v_run_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'handle_missing'::text;
    RETURN;
  END IF;

  -- 2) 호출 연결 · 자격 · 에이전트 · 개인 연결 주인의 현재 활성 상태 확인.
  IF p_token_id IS NULL THEN
    RETURN QUERY SELECT false, 'connection_inactive'::text;
    RETURN;
  END IF;

  SELECT hc.id, hc.agent_member_id, hc.approved_scopes, t.scopes, a.personal_external_owner_id
    INTO v_conn_id, v_conn_agent_id, v_approved_scopes, v_token_scopes, v_personal_owner_id
    FROM public.token t
    JOIN public.hosted_agent_connection hc
      ON hc.workspace_id = t.workspace_id
     AND hc.id = t.hosted_connection_id
     AND hc.active_token_id = t.id
    JOIN public.member m
      ON m.workspace_id = hc.workspace_id
     AND m.id = hc.agent_member_id
    JOIN public.workspace_membership wm
      ON wm.workspace_id = hc.workspace_id
     AND wm.member_id = hc.agent_member_id
    JOIN public.agent_profile ap
      ON ap.workspace_id = hc.workspace_id
     AND ap.agent_member_id = hc.agent_member_id
    JOIN public.agent a
      ON a.workspace_id = hc.workspace_id
     AND a.member_id = hc.agent_member_id
   WHERE t.workspace_id = v_ws
     AND t.id = p_token_id
     AND t.kind = 'agent_bearer'
     AND t.credential_class IN ('hosted_active', 'hosted_oauth_access')
     AND t.revoked_at IS NULL
     AND (t.expires_at IS NULL OR t.expires_at > pg_catalog.now())
     AND t.actor_member_id = hc.agent_member_id
     AND t.audience = '/v1/mcp/agent-port'
     AND hc.status = 'active'
     AND hc.proved_at IS NOT NULL
     AND m.kind = 'agent'
     AND m.status = 'active'
     AND m.deleted_at IS NULL
     AND ap.paused = false;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'connection_inactive'::text;
    RETURN;
  END IF;

  -- 개인 바깥 연결 주인이 활성 비게스트 사람 멤버가 아니면 연결이 답하지 않는다(PX1).
  IF v_personal_owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.member po
      JOIN public.workspace_membership pwm
        ON pwm.workspace_id = po.workspace_id
       AND pwm.member_id = po.id
     WHERE po.workspace_id = v_ws
       AND po.id = v_personal_owner_id
       AND po.kind = 'human'
       AND po.status = 'active'
       AND po.deleted_at IS NULL
       AND pwm.role <> 'guest'
  ) THEN
    RETURN QUERY SELECT false, 'connection_inactive'::text;
    RETURN;
  END IF;

  -- 3) 이 연결이 이 실행과 임대를 맡고 있는지 확인.
  IF v_outbox_lease_owner IS NULL
     OR v_outbox_lease_owner IS DISTINCT FROM p_lease_owner
     OR v_outbox_partition IS DISTINCT FROM v_conn_agent_id
     OR pg_catalog.lower(COALESCE(v_payload ->> 'agent_member_id', '')) <> pg_catalog.lower(v_conn_agent_id::text)
     OR v_run_agent_id IS DISTINCT FROM v_conn_agent_id THEN
    RETURN QUERY SELECT false, 'run_not_owned_by_connection'::text;
    RETURN;
  END IF;

  -- 4) 실행이 진행 중인지 확인(끝난 실행 · 승인 대기 · 일시정지 · 완료된 일감 거절).
  IF v_outbox_status <> 'pending'
     OR v_run_status NOT IN ('queued', 'running')
     OR v_run_finished_at IS NOT NULL THEN
    RETURN QUERY SELECT false, 'run_not_active'::text;
    RETURN;
  END IF;

  -- 5) 맡겨진 하위 실행 거절(ADR-0196 증보 불변식 3).
  IF v_parent_run_id IS NOT NULL OR COALESCE(v_depth, 0) > 0 THEN
    RETURN QUERY SELECT false, 'subrun_not_allowed'::text;
    RETURN;
  END IF;

  -- 6) 사람 요청자 유도(ADR-0196 증보 불변식 1 — 직접 부른 활성 human 작성자).
  IF v_trigger_msg_id IS NULL THEN
    RETURN QUERY SELECT false, 'no_human_requester'::text;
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
     AND tm.run_id IS NULL
     AND rm.kind = 'human'
     AND rm.status = 'active'
     AND rm.deleted_at IS NULL;
  IF NOT FOUND OR v_req IS NULL THEN
    RETURN QUERY SELECT false, 'no_human_requester'::text;
    RETURN;
  END IF;

  -- 7) 팀원이 부른 개인 바깥 연결 일감 거절(ADR-0162 증보 13 PX5 ②).
  IF v_personal_owner_id IS NOT NULL THEN
    v_payload_author := NULLIF(pg_catalog.btrim(COALESCE(v_payload ->> 'author_member_id', '')), '');
    IF COALESCE(v_payload ->> 'invoker_relation', '') = 'teammate'
       OR (v_payload_author IS NOT NULL
           AND pg_catalog.lower(v_payload_author) <> pg_catalog.lower(v_personal_owner_id::text))
       OR v_req IS DISTINCT FROM v_personal_owner_id THEN
      RETURN QUERY SELECT false, 'teammate_job_closed'::text;
      RETURN;
    END IF;
  END IF;

  -- 8) 접속 범위(agent:port:connect)와 읽기 범위(messages:read) 확인(토큰 · 연결 모두).
  IF NOT ('agent:port:connect' = ANY (v_token_scopes)
          AND 'agent:port:connect' = ANY (v_approved_scopes)) THEN
    RETURN QUERY SELECT false, 'connect_scope_missing'::text;
    RETURN;
  END IF;

  IF NOT ('messages:read' = ANY (v_token_scopes)
          AND 'messages:read' = ANY (v_approved_scopes)) THEN
    RETURN QUERY SELECT false, 'read_scope_missing'::text;
    RETURN;
  END IF;

  -- 9) 답 채널의 현재 에이전트 멤버십 · 연결 승인 채널 유효성 확인(ADR-0196 증보 불변식 4).
  IF NOT EXISTS (
    SELECT 1
      FROM public.membership ams
     WHERE ams.workspace_id = v_ws
       AND ams.channel_id = v_answer_channel_id
       AND ams.member_id = v_conn_agent_id
       AND ams.left_at IS NULL
  ) OR NOT (v_answer_channel_id = ANY (public.hosted_connection_channel_ids(v_ws, v_conn_id))) THEN
    RETURN QUERY SELECT false, 'channel_not_approved'::text;
    RETURN;
  END IF;

  -- 10) 에이전트별 팀 기억 허용 공용 판정(#7353 mem_run_team_memory_ok 재사용).
  IF NOT public.mem_run_team_memory_ok(v_run_id) THEN
    RETURN QUERY SELECT false, 'team_memory_not_granted'::text;
    RETURN;
  END IF;

  -- 11) 운영 스위치 둘 확인(#7377: 기억 도구 · 서버 밖 전달).
  IF NOT COALESCE(p_read_tools_enabled, false) THEN
    RETURN QUERY SELECT false, 'read_tools_disabled'::text;
    RETURN;
  END IF;

  IF NOT COALESCE(p_off_server_delivery_enabled, false) THEN
    RETURN QUERY SELECT false, 'off_server_delivery_disabled'::text;
    RETURN;
  END IF;

  -- 12) 판정 통과(이 칸은 기억 제목 · 본문 · 수를 돌려주지 않음).
  RETURN QUERY SELECT true, 'allowed'::text;
END
$function$;

COMMENT ON FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean) IS
  '#7382 (ADR-0196 증보 불변식 1 · 3 · 4 · ADR-0229 R55~R57 · ADR-0162 증보 13 PX5 ②): 바깥 연결(Agent Port) 기억 진입 함수 ① — 손잡이와 토큰에서 실행 · 연결 · 에이전트 · 사람 요청자 · 답 자리를 유도하고 통과 여부와 닫힌 코드만 돌려줌(기억 표 미조회). SECURITY DEFINER · 소유자 mem_definer · EXECUTE 는 momo_app 단독.';

-- ── 3. 소유자 · 실행 권한 잠금 (momo_app 단독 EXECUTE; PUBLIC · 기타 역할 · momo_memory 0) ──────
GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text := 'mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean)';
BEGIN
  EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
  FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_memory'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
  END IF;
END $$;

-- ── 4. 자체 점검 ───────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  f text := 'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)';
BEGIN
  IF pg_catalog.pg_get_userbyid(
       (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = ('public.' || f)::regprocedure)
     ) <> 'mem_definer' THEN
    RAISE EXCEPTION '% must be owned by mem_definer (#7382)', f;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p,
      pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     WHERE p.oid = ('public.' || f)::regprocedure
       AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not execute % (#7382)', f;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    IF pg_has_role('momo_app', 'momo_memory', 'MEMBER')
       OR pg_has_role('momo_app', 'mem_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'momo_app must not be a member of momo_memory or mem_definer (#7382)';
    END IF;
  END IF;
END $$;

-- ── L-9: mem_definer 소유 SECURITY DEFINER 함수 허용 목록 (전체 시그니처; 207 것 87개 + 이 파일 1개 = 88개) ──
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
