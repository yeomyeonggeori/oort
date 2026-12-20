-- 297_memory_execution_site_scope.sql — #7788 (접4): 실행 위치별 기억 허용 범위 · 주인 기기 팀원 전달 별도 허용 · 바깥 임대/열람권/보관 재확인
--   근거: ADR-0229 D2 (R32 · R55 · R56 · R57) · D3 · 검증 표, ADR-0228 265줄(로5 · 주인 컴퓨터로 가는 팀 기억)
--
-- 1) agent_team_memory_grant에 주인 기기(local_machine) 팀원 호출 전달 별도 허용 열 3개 추가
--    (기본 false; 공간 관리자만 유효한 팀 기억 허용 위에서 켜고 끌 수 있으며, 본 허용 회수 시 자동 해제).
-- 2) mem_run_team_memory_ok(uuid)가 주인 기기 개인 에이전트의 팀원 호출에서 별도 허용이 켜진 경우에만 참을 반환.
-- 3) mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)가 만료된 임대(lease_expires_at <= now()),
--    호출자의 답 채널 열람권 상실(mem_member_can_read), 보관된 채널(archived_at IS NOT NULL)을 거절하고,
--    주인 기기 개인 에이전트의 팀원 호출은 별도 허용이 살아 있을 때만 통과시킨다(응답은 allowed/code만, 본문 0자).
--
-- schema_v0.sql과 기존 296개 migration은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 주인 기기 팀원 전달 별도 허용 열 · 제약 · 트리거 ──────────────────────────────────────────
ALTER TABLE public.agent_team_memory_grant
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_by uuid,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_at timestamptz;

COMMENT ON COLUMN public.agent_team_memory_grant.teammate_device_delivery_allowed IS
  '#7788 (ADR-0228 로5 · ADR-0229 R55/R57): 주인 기기(local_machine) 개인 에이전트에 팀원이 부른 일의 팀 기억 전달을 공간 관리자가 별도 허용했는지 여부. 기본 false.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_team_memory_grant_teammate_device_by_fk'
  ) THEN
    ALTER TABLE public.agent_team_memory_grant
      ADD CONSTRAINT agent_team_memory_grant_teammate_device_by_fk
        FOREIGN KEY (workspace_id, teammate_device_delivery_by)
        REFERENCES public.member (workspace_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_team_memory_grant_teammate_device_ck'
  ) THEN
    ALTER TABLE public.agent_team_memory_grant
      ADD CONSTRAINT agent_team_memory_grant_teammate_device_ck CHECK (
        (teammate_device_delivery_allowed = false
         AND teammate_device_delivery_by IS NULL
         AND teammate_device_delivery_at IS NULL)
        OR (teammate_device_delivery_allowed = true
            AND teammate_device_delivery_by IS NOT NULL
            AND teammate_device_delivery_at IS NOT NULL)
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.agent_team_memory_grant_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by_member_id IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_team_memory_grant cannot be inserted already revoked (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.agent a
          ON a.workspace_id = m.workspace_id
         AND a.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.agent_member_id
         AND m.kind = 'agent'
         AND m.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant target must be an agent in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.granted_by_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.granted_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant granter must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.owner_opted_out_by IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.owner_opted_out_by
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner_opted_out_by must be an active non-guest human in the same workspace (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.teammate_device_delivery_allowed THEN
      IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'teammate device delivery requires a live workspace admin team memory grant (ADR-0228)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.teammate_device_delivery_by IS NULL OR NOT EXISTS (
        SELECT 1
          FROM public.member m
          JOIN public.workspace_membership wm
            ON wm.workspace_id = m.workspace_id
           AND wm.member_id = m.id
         WHERE m.workspace_id = NEW.workspace_id
           AND m.id = NEW.teammate_device_delivery_by
           AND m.kind = 'human'
           AND m.status = 'active'
           AND m.deleted_at IS NULL
           AND wm.role IN ('owner', 'admin')
      ) THEN
        RAISE EXCEPTION 'teammate_device_delivery_by must be an active human workspace admin in the same workspace (ADR-0229 R55)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: 식별 열과 생성 시각은 불변이다.
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_team_memory_grant identity columns are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.granted_at IS NOT NULL AND NEW.granted_at IS NULL THEN
    RAISE EXCEPTION 'agent_team_memory_grant cannot clear grant history; revoke instead (ADR-0229 R55)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 관리자 허용 / 재허용 (비유효 -> 유효)
  IF (OLD.granted_at IS NULL OR OLD.revoked_at IS NOT NULL)
     AND (NEW.granted_at IS NOT NULL AND NEW.revoked_at IS NULL) THEN
    IF NEW.granted_by_member_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.granted_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant granter must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
  -- 관리자 회수 (유효 -> 회수): 기기 팀원 전달 별도 허용도 같은 거래에서 함께 닫는다.
  ELSIF (OLD.granted_at IS NOT NULL AND OLD.revoked_at IS NULL)
     AND NEW.revoked_at IS NOT NULL THEN
    IF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at THEN
      RAISE EXCEPTION 'revoking agent_team_memory_grant must preserve original grant metadata (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.revoked_by_member_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.revoked_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant revoker must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.teammate_device_delivery_allowed := false;
    NEW.teammate_device_delivery_by := NULL;
    NEW.teammate_device_delivery_at := NULL;
  -- 관리자 상태가 바뀌지 않은 갱신에서는 기존 관리자 메타를 덮어쓰지 못한다.
  ELSIF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
     OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
     OR NEW.revoked_by_member_id IS DISTINCT FROM OLD.revoked_by_member_id
     OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'agent_team_memory_grant admin metadata cannot change without a grant or revoke transition (ADR-0229 R55)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 주인의 끄기 / 다시 받기 (R56)
  IF OLD.owner_opted_out = false AND NEW.owner_opted_out = true THEN
    IF NEW.owner_opted_out_by IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.owner_opted_out_by
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner_opted_out_by must be an active non-guest human in the same workspace (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.owner_opted_out = true AND NEW.owner_opted_out = false THEN
    IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'owner cannot resume team memory without a live workspace admin grant (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.owner_opted_out = true AND NEW.owner_opted_out = true THEN
    IF NEW.owner_opted_out_by IS DISTINCT FROM OLD.owner_opted_out_by
       OR NEW.owner_opted_out_at IS DISTINCT FROM OLD.owner_opted_out_at THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner opt-out metadata is immutable while opted out (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- 주인 기기 팀원 전달 별도 허용 전이 검증 (ADR-0228 로5 · ADR-0229 R55/R57)
  IF OLD.teammate_device_delivery_allowed = false AND NEW.teammate_device_delivery_allowed = true THEN
    IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'teammate device delivery requires a live workspace admin team memory grant (ADR-0228)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.teammate_device_delivery_by IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.teammate_device_delivery_by
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'teammate_device_delivery_by must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.teammate_device_delivery_allowed = true AND NEW.teammate_device_delivery_allowed = true THEN
    IF NEW.teammate_device_delivery_by IS DISTINCT FROM OLD.teammate_device_delivery_by
       OR NEW.teammate_device_delivery_at IS DISTINCT FROM OLD.teammate_device_delivery_at THEN
      RAISE EXCEPTION 'teammate device delivery metadata is immutable while enabled'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- ── 2. mem_definer 최소 열 읽기 권한 추가 (실행 자리 판별용 3열만, 쓰기 0) ────────────────────────
GRANT SELECT (personal_agent, subscription_device_id, config)
  ON TABLE public.agent TO mem_definer;

-- ── 3. 공용 팀 기억 허용 판정 갱신 (주인 기기 팀원 호출은 별도 허용 필수) ─────────────────────────
CREATE OR REPLACE FUNCTION public.mem_run_team_memory_ok(p_run_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.agent_run r
      JOIN public.member m
        ON m.workspace_id = r.workspace_id
       AND m.id = r.agent_member_id
      JOIN public.agent a
        ON a.workspace_id = m.workspace_id
       AND a.member_id = m.id
      JOIN public.agent_team_memory_grant g
        ON g.workspace_id = m.workspace_id
       AND g.agent_member_id = m.id
     WHERE r.id = p_run_id
       AND r.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
       AND m.kind = 'agent'
       AND m.status = 'active'
       AND m.deleted_at IS NULL
       AND g.granted_at IS NOT NULL
       AND g.granted_by_member_id IS NOT NULL
       AND g.revoked_at IS NULL
       AND NOT g.owner_opted_out
       AND (
         NOT (
           (a.classification = 'personal'
            OR (a.classification IS NULL AND a.owner_human_id IS NOT NULL))
           AND (a.personal_agent
                OR a.subscription_device_id IS NOT NULL
                OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host')
         )
         OR public.mem_serve_requester(p_run_id) IS NOT DISTINCT FROM COALESCE(a.personal_external_owner_id, a.owner_human_id)
         OR g.teammate_device_delivery_allowed
       )
  )
$$;

-- ── 4. 바깥 연결 · 주인 기기 기억 진입 함수 재정의 (만료 임대 · 호출자 열람권 · 보관 채널 · 주인 기기 팀원 전달) ──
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
  v_ws                    uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_outbox_status         text;
  v_outbox_lease_owner    uuid;
  v_outbox_lease_expires  timestamptz;
  v_outbox_partition      uuid;
  v_payload               jsonb;
  v_run_id_text           text;
  v_run_id                uuid;
  v_run_agent_id          uuid;
  v_answer_channel_id     uuid;
  v_trigger_msg_id        uuid;
  v_parent_run_id         uuid;
  v_depth                 integer;
  v_run_status            text;
  v_run_finished_at       timestamptz;
  v_conn_id               uuid;
  v_conn_agent_id         uuid;
  v_approved_scopes       text[];
  v_token_scopes          text[];
  v_personal_owner_id     uuid;
  v_classification        text;
  v_classification_status text;
  v_owner_human_id        uuid;
  v_personal_agent        boolean;
  v_sub_device_id         text;
  v_execution_mode        text;
  v_is_personal           boolean;
  v_is_local_machine      boolean;
  v_effective_owner_id    uuid;
  v_req                   uuid;
  v_payload_author        text;
BEGIN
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

  SELECT o.status::text, o.lease_owner, o.lease_expires_at, o.partition_key, o.payload
    INTO v_outbox_status, v_outbox_lease_owner, v_outbox_lease_expires, v_outbox_partition, v_payload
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

  SELECT hc.id, hc.agent_member_id, hc.approved_scopes, t.scopes,
         a.personal_external_owner_id, a.classification, a.classification_status, a.owner_human_id,
         a.personal_agent, a.subscription_device_id, a.config ->> 'execution_mode'
    INTO v_conn_id, v_conn_agent_id, v_approved_scopes, v_token_scopes,
         v_personal_owner_id, v_classification, v_classification_status, v_owner_human_id,
         v_personal_agent, v_sub_device_id, v_execution_mode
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

  -- 4) 실행과 임대가 아직 살아 있는지 확인(끝난 실행 · 만료된 임대 · 승인 대기 · 일시정지 거절).
  IF v_outbox_status <> 'pending'
     OR v_outbox_lease_expires IS NULL
     OR v_outbox_lease_expires <= pg_catalog.now()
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

  -- 6) 사람 요청자 유도 및 답 채널 열람권 확인(ADR-0196 불변식 1 · #7788).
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

  IF NOT public.mem_member_can_read(v_answer_channel_id, v_req) THEN
    RETURN QUERY SELECT false, 'requester_cannot_read_channel'::text;
    RETURN;
  END IF;

  -- 7) 팀원이 부른 개인 에이전트 일감 판정(ADR-0196 D26 · D32 · ADR-0162 PX5 ② · ADR-0228 로5).
  v_is_personal := (v_classification = 'personal')
                   OR (v_classification IS NULL AND v_owner_human_id IS NOT NULL);
  v_is_local_machine := COALESCE(v_personal_agent, false)
                        OR v_sub_device_id IS NOT NULL
                        OR COALESCE(v_execution_mode, '') = 'member_host';
  IF v_is_personal THEN
    v_effective_owner_id := COALESCE(v_personal_owner_id, v_owner_human_id);
    v_payload_author := NULLIF(pg_catalog.btrim(COALESCE(v_payload ->> 'author_member_id', '')), '');
    IF (v_effective_owner_id IS NULL
        OR COALESCE(v_payload ->> 'invoker_relation', '') = 'teammate'
        OR (v_payload_author IS NOT NULL
            AND pg_catalog.lower(v_payload_author) <> pg_catalog.lower(v_effective_owner_id::text))
        OR v_req IS DISTINCT FROM v_effective_owner_id)
       AND NOT (
         v_is_local_machine
         AND v_classification_status = 'classified'
         AND EXISTS (
           SELECT 1
             FROM public.agent_team_memory_grant g
            WHERE g.workspace_id = v_ws
              AND g.agent_member_id = v_conn_agent_id
              AND g.granted_at IS NOT NULL
              AND g.revoked_at IS NULL
              AND NOT g.owner_opted_out
              AND g.teammate_device_delivery_allowed
         )
       ) THEN
      RETURN QUERY SELECT false, 'teammate_job_closed'::text;
      RETURN;
    END IF;
  END IF;

  -- 7b) 분류 확인 전 에이전트는 주인이 불러도 서버 밖 전달을 닫는다(#7430).
  IF v_classification_status IS DISTINCT FROM 'classified'
     OR v_classification IS NULL THEN
    RETURN QUERY SELECT false, 'classification_pending'::text;
    RETURN;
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

  -- 9) 답 채널의 보관 여부 · 현재 에이전트 멤버십 · 연결 승인 채널 유효성 확인.
  IF EXISTS (
    SELECT 1
      FROM public.channel c
     WHERE c.workspace_id = v_ws
       AND c.id = v_answer_channel_id
       AND c.archived_at IS NOT NULL
  ) OR NOT EXISTS (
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

  -- 10) 에이전트별 팀 기억 허용 공용 판정(#7353 · #7788 mem_run_team_memory_ok 재사용).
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

  -- 12) 판정 통과(본문 0자 — allowed와 닫힌 코드만 반환).
  RETURN QUERY SELECT true, 'allowed'::text;
END
$function$;

GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_run_team_memory_ok(uuid) OWNER TO mem_definer;
ALTER FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text := 'mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean)';
BEGIN
  REVOKE ALL ON FUNCTION public.mem_run_team_memory_ok(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.mem_run_team_memory_ok(uuid) TO mem_definer;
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
