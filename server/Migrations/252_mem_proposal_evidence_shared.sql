-- 252_mem_proposal_evidence_shared.sql — #7378: 제안 수락의 근거 검증을 공용 함수로 떼기(동작 불변)
--   근거: ADR-0196 D7(제안과 수락) — 뒤 칸(작업 결과 근거 및 후속 올리기 길)의 공통 선행
--
-- 그동안 제안을 수락할 때의 근거 메시지 검증(제안 채널 소속 · 살아 있음 · 판정자 읽기 가능 ·
-- DM 합류 이후 · 기준 시각 뒤 수정 없음 · 사람 작성)이 mem_accept_proposal 안에 인라인으로 들어 있었다.
-- 뒤 칸들이 같은 검증을 쓰려고 각자 mem_accept_proposal 을 고치면 서로 충돌하므로, 검증 본체를
-- 공용 함수 한 자리로 먼저 분리한다. 동작(SQLSTATE · 오류 메시지 · 락 순서 · 부작용)은 바꾸지 않는다.
--
--   1) public.mem_verify_proposal_evidence(uuid[], uuid, timestamptz, uuid, text) 신설.
--      * 필수 인자 셋: (근거 목록, 판정할 사람, 기준 시각). 뒤 칸이 인자만 달리해 부를 수 있다.
--      * 선택 인자 둘: p_channel_id(채널 일치 벽; NULL 이면 생략), p_error_prefix(기본 'mem_accept_proposal').
--      * SECURITY INVOKER + search_path 고정: 정의자 함수(mem_accept_proposal 등) 안에서만 불리며
--        그 정의자(mem_definer)의 권한으로 돈다. EXECUTE 는 mem_definer 에게만 남기고 PUBLIC 과
--        모든 런타임 역할 · momo_memory 에서 회수한다. 정의자 허용 목록(L-9, 87개)은 불변이다.
--   2) public.mem_accept_proposal(uuid) 교체(108_mem_consolidate.sql 기준):
--      인라인 근거 검증 블록을 공용 함수 호출 하나로 바꾼다. 시그니처 · 소유자(mem_definer) ·
--      SECURITY DEFINER · EXECUTE 권한(momo_app 만, 147) · 나머지 본문은 그대로 보존된다.
--
-- schema_v0.sql 과 기존 마이그레이션은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 공용 근거 검증 함수 (mem_definer 전용, SECURITY INVOKER) ──────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_verify_proposal_evidence(
  p_evidence_message_ids uuid[],
  p_viewer uuid,
  p_as_of timestamptz,
  p_channel_id uuid DEFAULT NULL,
  p_error_prefix text DEFAULT 'mem_accept_proposal'
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_n integer := COALESCE(pg_catalog.cardinality(p_evidence_message_ids), 0);
  v_prefix text := COALESCE(nullif(pg_catalog.btrim(p_error_prefix), ''), 'mem_accept_proposal');
BEGIN
  IF v_ws IS NULL OR p_viewer IS NULL OR p_as_of IS NULL OR v_n < 1 THEN
    RAISE EXCEPTION '%: an evidence message is gone or not readable by the accepter', v_prefix
      USING ERRCODE = '23503';
  END IF;

  -- 판정할 사람이 근거를 전부 읽을 수 있어야 한다. 저장된 값을 믿지 않고 다시 확인한다:
  --   ① (채널이 지정되면) 메시지가 그 채널의 것이고 ② 지금 살아 있고(삭제 없음)
  --   ③ 판정할 사람이 그 메시지의 채널을 읽을 수 있고 ④ 작성자가 사람이며 ⑤ DM 이면 합류 이후.
  --   ①과 ③은 서로 독립된 벽이다.
  IF (SELECT pg_catalog.count(*) FROM public.message m
       WHERE m.id = ANY (p_evidence_message_ids)
         AND m.workspace_id = v_ws
         AND (p_channel_id IS NULL OR m.channel_id = p_channel_id)
         AND m.deleted_at IS NULL AND m.state <> 'deleted'
         AND public.mem_member_can_read(m.channel_id, p_viewer)
         AND (NOT EXISTS (SELECT 1 FROM public.channel dc WHERE dc.id = m.channel_id AND dc.kind = 'dm')
              OR m.created_at >= (
                   SELECT pg_catalog.max(x.joined_at) FROM public.membership x
                    WHERE x.channel_id = m.channel_id AND x.workspace_id = m.workspace_id
                      AND x.left_at IS NULL))
     ) <> v_n THEN
    RAISE EXCEPTION '%: an evidence message is gone or not readable by the accepter', v_prefix
      USING ERRCODE = '23503';
  END IF;
  IF EXISTS (SELECT 1 FROM public.message m
              WHERE m.id = ANY (p_evidence_message_ids)
                AND m.workspace_id = v_ws
                AND m.edited_at IS NOT NULL AND m.edited_at > p_as_of) THEN
    RAISE EXCEPTION '%: evidence was edited after it was proposed', v_prefix
      USING ERRCODE = '40001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.message m
               JOIN public.member au ON au.id = m.author_member_id AND au.workspace_id = m.workspace_id
              WHERE m.id = ANY (p_evidence_message_ids)
                AND m.workspace_id = v_ws
                AND au.kind <> 'human') THEN
    RAISE EXCEPTION '%: evidence written by an agent or bot cannot support a memory', v_prefix
      USING ERRCODE = '23514';
  END IF;
END
$$;

COMMENT ON FUNCTION public.mem_verify_proposal_evidence(uuid[], uuid, timestamptz, uuid, text) IS
  '#7378 (ADR-0196 D7): 제안 수락 · 후속 올리기 길 공용 근거 메시지 검증(살아 있음 · 판정자 읽기 가능 · 기준 시각 뒤 수정 없음 · 사람 작성 · DM 합류 이후 · 선택 채널 일치). SECURITY INVOKER, EXECUTE 는 mem_definer 만.';

-- 권한 잠금: PUBLIC 과 모든 런타임 역할 · momo_memory 회수, mem_definer 만 실행 허용.
REVOKE ALL ON FUNCTION public.mem_verify_proposal_evidence(uuid[], uuid, timestamptz, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r text;
  blocked text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_memory'
  ];
BEGIN
  FOREACH r IN ARRAY blocked LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.mem_verify_proposal_evidence(uuid[], uuid, timestamptz, uuid, text) FROM %I',
        r
      );
    END IF;
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION public.mem_verify_proposal_evidence(uuid[], uuid, timestamptz, uuid, text) TO mem_definer;

-- ── 2. 제안 수락 함수: 근거 검증을 공용 함수 호출로 교체 (108_mem_consolidate.sql 교체, 동작 불변) ──
CREATE OR REPLACE FUNCTION public.mem_accept_proposal(p_proposal_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_viewer uuid := public.mem_proposal_decider(p_proposal_id);
  v_p public.mem_proposal%ROWTYPE;
  v_n integer;
  v_ckind public.channel_kind;
  v_space text := 'channel';
  v_owner uuid;
  v_valid_from timestamptz;
  v_norm text;
  v_hash text;
  v_old uuid;
  v_old_body text;
  v_item uuid;
  v_new boolean := false;
BEGIN
  PERFORM public.mem_op('accept_proposal');
  SELECT * INTO v_p FROM public.mem_proposal p
   WHERE p.id = p_proposal_id AND p.workspace_id = v_ws FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_accept_proposal: not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_p.status <> 'pending' THEN
    RAISE EXCEPTION 'mem_accept_proposal: already decided' USING ERRCODE = '55000';
  END IF;
  IF v_p.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'mem_accept_proposal: the proposal expired' USING ERRCODE = '55000';
  END IF;
  -- #3172: 정리 잡이 만든 병합·기간 닫기 제안은 새 항목을 만들지 않고 두 항목에 적용한다.
  -- M-7: 정리 제안(merge/close)은 카드(UI, #3174)가 붙기 전까지 API 로는 결정할 수 없다. 적용 알맹이(mem_cons_accept)는 있고
  -- 자기 검사(활성 사람·게스트 아님·읽을 수 있는 채널·정리 대상 채널·락 순서)를 갖췄지만 아직 여기서 열지 않는다.
  IF v_p.op <> 'add' THEN
    RAISE EXCEPTION 'mem_accept_proposal: this proposal cannot be decided yet' USING ERRCODE = '55000';
  END IF;
  v_n := pg_catalog.cardinality(v_p.evidence_message_ids);

  -- 락 순서: 메시지 행 → 채널 advisory(102 H-1).
  PERFORM 1 FROM public.message m
   WHERE m.id = ANY (v_p.evidence_message_ids) AND m.workspace_id = v_ws
   ORDER BY m.id
   FOR KEY SHARE;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('mem_digest:' || v_p.channel_id::text, 0));
  IF NOT public.mem_channel_eligible(v_p.channel_id) THEN
    RAISE EXCEPTION 'mem_accept_proposal: memory is disabled, paused, excluded or not allowed for this channel'
      USING ERRCODE = '55000';
  END IF;

  -- #7378: 근거 메시지 검증은 공용 함수 한 자리에서 수행한다(동작 불변).
  PERFORM public.mem_verify_proposal_evidence(
    v_p.evidence_message_ids,
    v_viewer,
    v_p.created_at,
    v_p.channel_id
  );
  IF public.mem_looks_like_secret(v_p.body) OR public.mem_looks_like_secret(COALESCE(v_p.subject_key, '')) THEN
    RAISE EXCEPTION 'mem_accept_proposal: body looks like a credential' USING ERRCODE = '23514';
  END IF;

  SELECT c.kind INTO v_ckind FROM public.channel c WHERE c.id = v_p.channel_id AND c.workspace_id = v_ws;
  IF v_ckind = 'dm' THEN
    -- mem_channel_eligible 가 사람 정확히 1명 + 활성 에이전트 1명인 DM 만 통과시켰다.
    v_space := 'personal';
    SELECT x.member_id INTO STRICT v_owner
      FROM public.membership x
      JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
     WHERE x.channel_id = v_p.channel_id AND x.workspace_id = v_ws AND x.left_at IS NULL AND mm.kind = 'human';
  END IF;

  SELECT pg_catalog.max(m.created_at) INTO v_valid_from
    FROM public.message m WHERE m.id = ANY (v_p.evidence_message_ids);
  v_norm := pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(v_p.body), '[[:space:]]+', ' ', 'g'));
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_p.kind || ':' || v_norm, 'UTF8')), 'hex');
  -- #3208 M-5: 잊은 내용의 제안은 수락할 수 없다(삽입 트리거가 조용히 건너뛰면 아래가 NULL 로 이어져 알 수 없는
  -- 오류가 되므로 먼저 분명히 거절한다. 55000 → API 409, 다른 「더는 결정할 수 없음」 거절과 같은 매핑).
  IF EXISTS (SELECT 1 FROM public.mem_suppress s
              WHERE s.workspace_id = v_ws AND s.channel_id = v_p.channel_id AND s.content_hash = v_hash) THEN
    RAISE EXCEPTION 'mem_accept_proposal: this memory was forgotten' USING ERRCODE = '55000';
  END IF;

  -- 같은 내용의 살아 있는 항목이 이미 있으면 그것을 가리킨다(추가만: 고치지 않는다). 죽은 옛 행이면 stale 로 내리고 새로 넣는다.
  SELECT i.id, i.body INTO v_old, v_old_body FROM public.mem_item i
   WHERE i.workspace_id = v_ws AND i.channel_id = v_p.channel_id AND i.content_hash = v_hash
     AND i.retired_at IS NULL AND NOT i.stale
   FOR UPDATE;
  IF FOUND THEN
    IF pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(v_old_body), '[[:space:]]+', ' ', 'g')) <> v_norm THEN
      RAISE EXCEPTION 'mem_accept_proposal: content hash collision' USING ERRCODE = '23514';
    END IF;
    IF public.mem_item_live(v_old) THEN
      v_item := v_old;
    ELSE
      UPDATE public.mem_item SET stale = true WHERE id = v_old;
    END IF;
  END IF;

  IF v_item IS NULL THEN
    INSERT INTO public.mem_item
      (workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, subject_key,
       valid_from, confidence, forget_after, content_hash, extractor_version, model, source_count)
    VALUES
      (v_ws, v_space, v_p.channel_id, v_owner, v_p.kind, 'confirmed', pg_catalog.btrim(v_p.body),
       v_p.subject_key, v_valid_from, 1, NULL, v_hash, 'proposal-v1', NULL, v_n)
    RETURNING id INTO v_item;
    INSERT INTO public.mem_evidence (workspace_id, item_id, message_id, channel_id, created_at)
    SELECT v_ws, v_item, e, v_p.channel_id, v_p.created_at
      FROM pg_catalog.unnest(v_p.evidence_message_ids) AS e;
    INSERT INTO public.mem_event (workspace_id, target_kind, target_id, action, channel_id, owner_member_id, detail)
    VALUES (v_ws, 'item', v_item, 'created', v_p.channel_id, v_owner,
            pg_catalog.jsonb_build_object(
              'kind', v_p.kind, 'space', v_space, 'origin', 'confirmed', 'proposal_id', p_proposal_id,
              'source_count', v_n, 'extractor_version', 'proposal-v1'));
    v_new := true;
  END IF;
  INSERT INTO public.mem_event (workspace_id, target_kind, target_id, action, actor_member_id,
                                channel_id, owner_member_id, detail)
  VALUES (v_ws, 'item', v_item, 'confirmed', v_viewer, v_p.channel_id, v_owner,
          pg_catalog.jsonb_build_object(
            'proposal_id', p_proposal_id, 'agent_member_id', v_p.agent_member_id,
            'run_id', v_p.run_id, 'duplicate', NOT v_new));
  UPDATE public.mem_proposal
     SET status = 'accepted', body = NULL, subject_key = NULL, evidence_message_ids = '{}',
         decided_by = v_viewer, decided_at = pg_catalog.now(), item_id = v_item
   WHERE id = p_proposal_id;
  RETURN v_item;
END
$$;

-- ── 3. 자기 검사 ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_fn regprocedure := 'public.mem_verify_proposal_evidence(uuid[], uuid, timestamp with time zone, uuid, text)'::regprocedure;
  v_definer boolean;
  v_config text[];
  r text;
  blocked text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_memory'
  ];
BEGIN
  SELECT p.prosecdef, COALESCE(p.proconfig, '{}')
    INTO v_definer, v_config
    FROM pg_catalog.pg_proc p
   WHERE p.oid = v_fn;
  IF v_definer THEN
    RAISE EXCEPTION 'mem_verify_proposal_evidence must be SECURITY INVOKER';
  END IF;
  IF NOT ('search_path=pg_catalog, public, pg_temp' = ANY (v_config)) THEN
    RAISE EXCEPTION 'mem_verify_proposal_evidence must pin search_path';
  END IF;
  IF pg_catalog.has_function_privilege('public', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute mem_verify_proposal_evidence';
  END IF;
  FOREACH r IN ARRAY blocked LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r)
       AND pg_catalog.has_function_privilege(r, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'role % must not execute mem_verify_proposal_evidence', r;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('mem_definer', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'mem_definer must be able to execute mem_verify_proposal_evidence';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'public.mem_accept_proposal(uuid)'::regprocedure
       AND p.prosecdef
       AND pg_catalog.pg_get_userbyid(p.proowner) = 'mem_definer'
  ) THEN
    RAISE EXCEPTION 'mem_accept_proposal(uuid) must remain SECURITY DEFINER owned by mem_definer';
  END IF;
END
$$;
