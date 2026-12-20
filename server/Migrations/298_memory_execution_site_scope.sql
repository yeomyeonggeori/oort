-- 298_memory_execution_site_scope.sql — #7788 (접4): 실행 위치별 기억 허용 범위 · 주인 기기 팀원 전달 별도 허용 · 자리/기기/모델/연결 결합 재허용 · 바깥 임대/열람권/보관 재확인
--   근거: ADR-0229 D2 (R32 · R55 · R56 · R57) · D3 · 검증 표, ADR-0228 265줄(로5 · 주인 컴퓨터로 가는 팀 기억),
--         ADR-0196 증보 262-263 · 312 · 434-440줄
--
-- 1) agent_team_memory_grant에:
--    - 관리자가 허용 시점에 확인한 실행 자리 · 연결 · 기기 · 모델 결합 열 4개
--      (approved_execution_place, approved_connection_id, approved_device_id, approved_model_fingerprint)
--    - 주인 기기(local_machine) 팀원 호출 전달 별도 허용 + 기기 · 모델 · 연결 결합 열 6개
--      (teammate_device_delivery_allowed, _by, _at, _device_id, _model, _connection_id)
--    를 추가한다. 본 허용 회수 또는 자리/기기/모델/연결 변경 재허용 시 기존 기기 팀원 전달은 닫힌다.
-- 2) mem_run_team_memory_ok(uuid)가 서버 밖(주인 기기 · 바깥 연결) 실행에 대해
--    확인된 자리 · 연결 · 기기 · 모델 결합을 검사하고, 주인 기기 개인 에이전트 팀원 호출은
--    현재 기기 · 모델 · 연결에 묶인 별도 허용이 살아 있을 때만 참을 반환한다.
-- 3) mem_run_read_tools_gate(uuid,boolean,boolean,uuid)가 기존 서버 개인 에이전트 팀원 거절을
--    보존하면서, 확인된 주인 기기 개인 에이전트에 현재 기기 · 모델 · 연결로 묶인 별도 허용이
--    살아 있을 때만 도구 조회를 통과시킨다.
-- 4) mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)가 만료된 임대(lease_expires_at <= now()),
--    호출자의 답 채널 열람권 상실(mem_member_can_read), 보관된 채널(archived_at IS NOT NULL)을 거절하고,
--    주인 기기 개인 에이전트의 팀원 호출은 현재 기기 · 모델 · 연결에 묶인 별도 허용이 살아 있을 때만
--    통과시킨다(응답은 allowed/code만, 본문 0자).
--
-- schema_v0.sql과 기존 297개 migration은 고치지 않는다. 재실행 가능한 문장만 쓴다.
-- =============================================================================

-- ── 1. 실행 자리 · 기기 · 모델 · 연결 결합 및 주인 기기 팀원 전달 별도 허용 열 · 제약 · 트리거 ───────
ALTER TABLE public.agent_team_memory_grant
  ADD COLUMN IF NOT EXISTS approved_execution_place text,
  ADD COLUMN IF NOT EXISTS approved_connection_id uuid,
  ADD COLUMN IF NOT EXISTS approved_device_id text,
  ADD COLUMN IF NOT EXISTS approved_model_fingerprint text,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_by uuid,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_at timestamptz,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_device_id text,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_model text,
  ADD COLUMN IF NOT EXISTS teammate_device_delivery_connection_id uuid;

COMMENT ON COLUMN public.agent_team_memory_grant.approved_execution_place IS
  '#7788 (ADR-0196:262 · ADR-0229 R57): 관리자가 팀 기억을 허용할 때 확인한 실행 자리(server | local_machine | external_connection). 서버 밖으로 옮기면 재허용이 필요하다.';
COMMENT ON COLUMN public.agent_team_memory_grant.approved_connection_id IS
  '#7788 (ADR-0196:262 · ADR-0229 R57): 관리자가 팀 기억을 허용할 때 확인한 활성/감지 hosted_agent_connection id. 새 연결로 바뀌면 재허용 전까지 서버 밖 전달을 멈춘다.';
COMMENT ON COLUMN public.agent_team_memory_grant.teammate_device_delivery_allowed IS
  '#7788 (ADR-0228 로5 · ADR-0229 R55/R57): 주인 기기(local_machine) 개인 에이전트에 팀원이 부른 일의 팀 기억 전달을 공간 관리자가 별도 허용했는지 여부. 기본 false.';
COMMENT ON COLUMN public.agent_team_memory_grant.teammate_device_delivery_device_id IS
  '#7788 (ADR-0196:263 · ADR-0229 R57): 별도 허용 시점에 확인한 주인 기기 식별자(subscription_device_id 또는 member_host). 기기가 바뀌면 재허용 전까지 전달을 닫는다.';
COMMENT ON COLUMN public.agent_team_memory_grant.teammate_device_delivery_model IS
  '#7788 (ADR-0196:263 · ADR-0229 R57): 별도 허용 시점에 확인한 하네스/모델 지문. 모델 또는 하네스가 바뀌면 재허용 전까지 전달을 닫는다.';
COMMENT ON COLUMN public.agent_team_memory_grant.teammate_device_delivery_connection_id IS
  '#7788 (ADR-0196:262-263 · ADR-0229 R57): 별도 허용 시점에 확인한 호스티드 연결 id. 연결이 바뀌면 재허용 전까지 전달을 닫는다.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_team_memory_grant_approved_place_ck'
  ) THEN
    ALTER TABLE public.agent_team_memory_grant
      ADD CONSTRAINT agent_team_memory_grant_approved_place_ck CHECK (
        approved_execution_place IS NULL
        OR approved_execution_place IN ('server', 'local_machine', 'external_connection')
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_team_memory_grant_teammate_device_by_fk'
  ) THEN
    ALTER TABLE public.agent_team_memory_grant
      ADD CONSTRAINT agent_team_memory_grant_teammate_device_by_fk
        FOREIGN KEY (workspace_id, teammate_device_delivery_by)
        REFERENCES public.member (workspace_id, id);
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_team_memory_grant_teammate_device_ck'
  ) THEN
    ALTER TABLE public.agent_team_memory_grant
      DROP CONSTRAINT agent_team_memory_grant_teammate_device_ck;
  END IF;
  ALTER TABLE public.agent_team_memory_grant
    ADD CONSTRAINT agent_team_memory_grant_teammate_device_ck CHECK (
      (teammate_device_delivery_allowed = false
       AND teammate_device_delivery_by IS NULL
       AND teammate_device_delivery_at IS NULL
       AND teammate_device_delivery_device_id IS NULL
       AND teammate_device_delivery_model IS NULL
       AND teammate_device_delivery_connection_id IS NULL)
      OR (teammate_device_delivery_allowed = true
          AND teammate_device_delivery_by IS NOT NULL
          AND teammate_device_delivery_at IS NOT NULL
          AND teammate_device_delivery_device_id IS NOT NULL
          AND teammate_device_delivery_model IS NOT NULL)
    );
END $$;

CREATE OR REPLACE FUNCTION public.agent_team_memory_grant_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_is_local_machine      boolean := false;
  v_is_personal_classified boolean := false;
  v_live_conn_id          uuid := NULL;
  v_live_exec_place       text := 'server';
  v_live_device_id        text := NULL;
  v_live_model_fp         text := 'unknown';
  v_site_changed          boolean := false;
  v_device_binding_changed boolean := false;
BEGIN
  -- 대상 에이전트의 현재 실행 자리 · 연결 · 기기 · 모델 지문을 한 번 읽어 결합 검증에 쓴다.
  SELECT (COALESCE(a.personal_agent, false)
          OR a.subscription_device_id IS NOT NULL
          OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host'),
         (a.classification_status = 'classified' AND a.classification = 'personal'),
         CASE
           WHEN COALESCE(a.personal_agent, false)
                OR a.subscription_device_id IS NOT NULL
                OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host'
           THEN COALESCE(NULLIF(pg_catalog.btrim(a.subscription_device_id), ''), 'member_host')
           ELSE NULL
         END,
         COALESCE(
           NULLIF(
             pg_catalog.concat_ws(
               ':',
               NULLIF(pg_catalog.btrim(a.subscription_harness), ''),
               NULLIF(pg_catalog.btrim(a.model), '')
             ),
             ''
           ),
           'unknown'
         )
    INTO v_is_local_machine, v_is_personal_classified, v_live_device_id, v_live_model_fp
    FROM public.agent a
   WHERE a.workspace_id = NEW.workspace_id
     AND a.member_id = NEW.agent_member_id;

  SELECT hc.id
    INTO v_live_conn_id
    FROM public.hosted_agent_connection hc
   WHERE hc.workspace_id = NEW.workspace_id
     AND hc.agent_member_id = NEW.agent_member_id
     AND hc.status <> 'disconnected'
   ORDER BY CASE WHEN hc.status = 'active' THEN 0 ELSE 1 END,
            hc.proved_at DESC NULLS LAST,
            hc.id DESC
   LIMIT 1;

  v_live_exec_place := CASE
    WHEN COALESCE(v_is_local_machine, false) THEN 'local_machine'
    WHEN v_live_conn_id IS NOT NULL THEN 'external_connection'
    ELSE 'server'
  END;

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

    IF NEW.granted_at IS NOT NULL THEN
      NEW.approved_execution_place := v_live_exec_place;
      NEW.approved_connection_id := v_live_conn_id;
      NEW.approved_device_id := v_live_device_id;
      NEW.approved_model_fingerprint := v_live_model_fp;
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
      IF NOT (COALESCE(v_is_local_machine, false) AND COALESCE(v_is_personal_classified, false)) THEN
        RAISE EXCEPTION 'teammate device delivery requires a confirmed personal local_machine agent (ADR-0228)'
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
      NEW.teammate_device_delivery_device_id := v_live_device_id;
      NEW.teammate_device_delivery_model := v_live_model_fp;
      NEW.teammate_device_delivery_connection_id := v_live_conn_id;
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

  v_site_changed :=
    (OLD.approved_execution_place IS DISTINCT FROM v_live_exec_place)
    OR (OLD.approved_connection_id IS DISTINCT FROM v_live_conn_id)
    OR (OLD.approved_device_id IS DISTINCT FROM v_live_device_id)
    OR (OLD.approved_model_fingerprint IS DISTINCT FROM v_live_model_fp);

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
    NEW.approved_execution_place := v_live_exec_place;
    NEW.approved_connection_id := v_live_conn_id;
    NEW.approved_device_id := v_live_device_id;
    NEW.approved_model_fingerprint := v_live_model_fp;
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
    NEW.teammate_device_delivery_device_id := NULL;
    NEW.teammate_device_delivery_model := NULL;
    NEW.teammate_device_delivery_connection_id := NULL;
  -- 유효 상태에서 실행 자리 · 연결 · 기기 · 모델이 바뀐 뒤 관리자가 새 대상을 다시 허용하는 전이(R57).
  ELSIF (OLD.granted_at IS NOT NULL AND OLD.revoked_at IS NULL)
     AND (NEW.granted_at IS NOT NULL AND NEW.revoked_at IS NULL)
     AND v_site_changed
     AND (NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
          OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
          OR NEW.approved_execution_place IS DISTINCT FROM OLD.approved_execution_place
          OR NEW.approved_connection_id IS DISTINCT FROM OLD.approved_connection_id
          OR NEW.approved_device_id IS DISTINCT FROM OLD.approved_device_id
          OR NEW.approved_model_fingerprint IS DISTINCT FROM OLD.approved_model_fingerprint) THEN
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
    NEW.approved_execution_place := v_live_exec_place;
    NEW.approved_connection_id := v_live_conn_id;
    NEW.approved_device_id := v_live_device_id;
    NEW.approved_model_fingerprint := v_live_model_fp;
    IF NEW.teammate_device_delivery_allowed
       AND (OLD.teammate_device_delivery_device_id IS DISTINCT FROM v_live_device_id
            OR OLD.teammate_device_delivery_model IS DISTINCT FROM v_live_model_fp
            OR OLD.teammate_device_delivery_connection_id IS DISTINCT FROM v_live_conn_id)
       AND NEW.teammate_device_delivery_at IS NOT DISTINCT FROM OLD.teammate_device_delivery_at THEN
      NEW.teammate_device_delivery_allowed := false;
      NEW.teammate_device_delivery_by := NULL;
      NEW.teammate_device_delivery_at := NULL;
      NEW.teammate_device_delivery_device_id := NULL;
      NEW.teammate_device_delivery_model := NULL;
      NEW.teammate_device_delivery_connection_id := NULL;
    END IF;
  -- 관리자 상태와 결합 대상이 바뀌지 않은 갱신에서는 기존 관리자 메타를 덮어쓰지 못한다.
  ELSIF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
     OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
     OR NEW.revoked_by_member_id IS DISTINCT FROM OLD.revoked_by_member_id
     OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     OR NEW.approved_execution_place IS DISTINCT FROM OLD.approved_execution_place
     OR NEW.approved_connection_id IS DISTINCT FROM OLD.approved_connection_id
     OR NEW.approved_device_id IS DISTINCT FROM OLD.approved_device_id
     OR NEW.approved_model_fingerprint IS DISTINCT FROM OLD.approved_model_fingerprint THEN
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
  v_device_binding_changed :=
    (OLD.teammate_device_delivery_device_id IS DISTINCT FROM v_live_device_id)
    OR (OLD.teammate_device_delivery_model IS DISTINCT FROM v_live_model_fp)
    OR (OLD.teammate_device_delivery_connection_id IS DISTINCT FROM v_live_conn_id);

  IF (OLD.teammate_device_delivery_allowed = false AND NEW.teammate_device_delivery_allowed = true)
     OR (OLD.teammate_device_delivery_allowed = true
         AND NEW.teammate_device_delivery_allowed = true
         AND v_device_binding_changed
         AND (NEW.teammate_device_delivery_by IS DISTINCT FROM OLD.teammate_device_delivery_by
              OR NEW.teammate_device_delivery_at IS DISTINCT FROM OLD.teammate_device_delivery_at
              OR NEW.teammate_device_delivery_device_id IS DISTINCT FROM OLD.teammate_device_delivery_device_id
              OR NEW.teammate_device_delivery_model IS DISTINCT FROM OLD.teammate_device_delivery_model
              OR NEW.teammate_device_delivery_connection_id IS DISTINCT FROM OLD.teammate_device_delivery_connection_id)) THEN
    IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'teammate device delivery requires a live workspace admin team memory grant (ADR-0228)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (COALESCE(v_is_local_machine, false) AND COALESCE(v_is_personal_classified, false)) THEN
      RAISE EXCEPTION 'teammate device delivery requires a confirmed personal local_machine agent (ADR-0228)'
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
    NEW.teammate_device_delivery_device_id := v_live_device_id;
    NEW.teammate_device_delivery_model := v_live_model_fp;
    NEW.teammate_device_delivery_connection_id := v_live_conn_id;
  ELSIF OLD.teammate_device_delivery_allowed = true AND NEW.teammate_device_delivery_allowed = true THEN
    IF NEW.teammate_device_delivery_by IS DISTINCT FROM OLD.teammate_device_delivery_by
       OR NEW.teammate_device_delivery_at IS DISTINCT FROM OLD.teammate_device_delivery_at
       OR NEW.teammate_device_delivery_device_id IS DISTINCT FROM OLD.teammate_device_delivery_device_id
       OR NEW.teammate_device_delivery_model IS DISTINCT FROM OLD.teammate_device_delivery_model
       OR NEW.teammate_device_delivery_connection_id IS DISTINCT FROM OLD.teammate_device_delivery_connection_id THEN
      RAISE EXCEPTION 'teammate device delivery metadata is immutable while enabled'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- ── 2. mem_definer 최소 열 읽기 권한 추가 (실행 자리 · 기기 · 모델 지문 판별용, 쓰기 0) ────────────
GRANT SELECT (personal_agent, subscription_device_id, subscription_harness, model, config)
  ON TABLE public.agent TO mem_definer;

-- ── 3. 공용 팀 기억 허용 판정 갱신 (서버 밖 자리/연결/기기/모델 결합 + 주인 기기 팀원 별도 허용) ──
CREATE OR REPLACE FUNCTION public.mem_run_team_memory_ok(p_run_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH run_ctx AS (
    SELECT r.workspace_id,
           m.id AS agent_member_id,
           a.classification,
           a.owner_human_id,
           a.personal_external_owner_id,
           a.personal_agent,
           a.subscription_device_id,
           a.subscription_harness,
           a.model,
           a.config,
           (COALESCE(a.personal_agent, false)
            OR a.subscription_device_id IS NOT NULL
            OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host') AS is_local_machine,
           (SELECT hc.id
              FROM public.hosted_agent_connection hc
             WHERE hc.workspace_id = r.workspace_id
               AND hc.agent_member_id = m.id
               AND hc.status <> 'disconnected'
             ORDER BY CASE WHEN hc.status = 'active' THEN 0 ELSE 1 END,
                      hc.proved_at DESC NULLS LAST,
                      hc.id DESC
             LIMIT 1) AS live_conn_id,
           g.approved_execution_place,
           g.approved_connection_id,
           g.approved_device_id,
           g.approved_model_fingerprint,
           g.teammate_device_delivery_allowed,
           g.teammate_device_delivery_device_id,
           g.teammate_device_delivery_model,
           g.teammate_device_delivery_connection_id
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
  ),
  site AS (
    SELECT rc.*,
           CASE
             WHEN rc.is_local_machine THEN 'local_machine'
             WHEN rc.live_conn_id IS NOT NULL THEN 'external_connection'
             ELSE 'server'
           END AS live_exec_place,
           CASE
             WHEN rc.is_local_machine THEN
               COALESCE(NULLIF(pg_catalog.btrim(rc.subscription_device_id), ''), 'member_host')
             ELSE NULL
           END AS live_device_id,
           COALESCE(
             NULLIF(
               pg_catalog.concat_ws(
                 ':',
                 NULLIF(pg_catalog.btrim(rc.subscription_harness), ''),
                 NULLIF(pg_catalog.btrim(rc.model), '')
               ),
               ''
             ),
             'unknown'
           ) AS live_model_fp
      FROM run_ctx rc
  )
  SELECT EXISTS (
    SELECT 1
      FROM site s
     WHERE (
       s.live_exec_place = 'server'
       OR (
         s.approved_execution_place = s.live_exec_place
         AND s.approved_connection_id IS NOT DISTINCT FROM s.live_conn_id
         AND s.approved_device_id IS NOT DISTINCT FROM s.live_device_id
         AND s.approved_model_fingerprint IS NOT DISTINCT FROM s.live_model_fp
       )
     )
     AND (
       NOT (
         (s.classification = 'personal'
          OR (s.classification IS NULL AND s.owner_human_id IS NOT NULL))
         AND s.is_local_machine
       )
       OR public.mem_serve_requester(p_run_id) IS NOT DISTINCT FROM COALESCE(s.personal_external_owner_id, s.owner_human_id)
       OR (
         s.teammate_device_delivery_allowed
         AND s.teammate_device_delivery_device_id IS NOT DISTINCT FROM s.live_device_id
         AND s.teammate_device_delivery_model IS NOT DISTINCT FROM s.live_model_fp
         AND s.teammate_device_delivery_connection_id IS NOT DISTINCT FROM s.live_conn_id
       )
     )
  )
$$;

-- ── 4. 워커 기억 읽기 도구 공용 판정 갱신 (서버 개인 팀원 거절 유지 · 주인 기기 별도 허용 결합 반영) ──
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
  v_personal_agent        boolean;
  v_sub_device_id         text;
  v_sub_harness           text;
  v_model                 text;
  v_execution_mode        text;
  v_is_personal           boolean;
  v_is_local_machine      boolean;
  v_live_conn_id          uuid;
  v_live_device_id        text;
  v_live_model_fp         text;
  v_answer_is_dm          boolean;
  v_is_true_1to1_dm       boolean;
  v_guest_in_audience     boolean;
  v_allow_outside         boolean;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_run_read_tools_gate: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;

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

  IF NOT COALESCE(p_read_tools_enabled, false) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'read_tools_disabled'::text;
    RETURN;
  END IF;

  IF COALESCE(p_is_cohosted_hermes, false) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'cohosted_hermes_closed'::text;
    RETURN;
  END IF;

  SELECT w.settings ->> 'team_ai_agent_member_id'
    INTO v_team_ai_id_text
    FROM public.workspace w
   WHERE w.id = v_ws;
  IF v_team_ai_id_text IS NOT NULL
     AND pg_catalog.lower(pg_catalog.btrim(v_team_ai_id_text)) = pg_catalog.lower(v_agent_id::text) THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'team_ai_closed'::text;
    RETURN;
  END IF;

  IF v_parent_run_id IS NOT NULL OR COALESCE(v_depth, 0) > 0 THEN
    RETURN QUERY SELECT false, false, NULL::uuid, v_answer_channel_id, 'subrun_not_allowed'::text;
    RETURN;
  END IF;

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

  IF NOT public.mem_run_team_memory_ok(p_run_id) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'team_memory_not_granted'::text;
    RETURN;
  END IF;

  SELECT a.classification, a.classification_status, a.owner_human_id,
         a.personal_agent, a.subscription_device_id, a.subscription_harness,
         a.model, a.config ->> 'execution_mode'
    INTO v_classification, v_classification_status, v_owner_human_id,
         v_personal_agent, v_sub_device_id, v_sub_harness,
         v_model, v_execution_mode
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
  v_is_local_machine := COALESCE(v_personal_agent, false)
                        OR v_sub_device_id IS NOT NULL
                        OR COALESCE(v_execution_mode, '') = 'member_host';
  SELECT hc.id
    INTO v_live_conn_id
    FROM public.hosted_agent_connection hc
   WHERE hc.workspace_id = v_ws
     AND hc.agent_member_id = v_agent_id
     AND hc.status <> 'disconnected'
   ORDER BY CASE WHEN hc.status = 'active' THEN 0 ELSE 1 END,
            hc.proved_at DESC NULLS LAST,
            hc.id DESC
   LIMIT 1;
  v_live_device_id := CASE
    WHEN v_is_local_machine THEN COALESCE(NULLIF(pg_catalog.btrim(v_sub_device_id), ''), 'member_host')
    ELSE NULL
  END;
  v_live_model_fp := COALESCE(
    NULLIF(
      pg_catalog.concat_ws(
        ':',
        NULLIF(pg_catalog.btrim(v_sub_harness), ''),
        NULLIF(pg_catalog.btrim(v_model), '')
      ),
      ''
    ),
    'unknown'
  );

  IF v_is_personal AND (v_owner_human_id IS NULL OR v_owner_human_id IS DISTINCT FROM v_req) THEN
    IF NOT (
      v_is_local_machine
      AND v_classification_status = 'classified'
      AND EXISTS (
        SELECT 1
          FROM public.agent_team_memory_grant g
         WHERE g.workspace_id = v_ws
           AND g.agent_member_id = v_agent_id
           AND g.granted_at IS NOT NULL
           AND g.revoked_at IS NULL
           AND NOT g.owner_opted_out
           AND g.teammate_device_delivery_allowed
           AND g.teammate_device_delivery_device_id IS NOT DISTINCT FROM v_live_device_id
           AND g.teammate_device_delivery_model IS NOT DISTINCT FROM v_live_model_fp
           AND g.teammate_device_delivery_connection_id IS NOT DISTINCT FROM v_live_conn_id
      )
    ) THEN
      RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'teammate_personal_agent_closed'::text;
      RETURN;
    END IF;
  END IF;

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

-- ── 5. 바깥 연결 · 주인 기기 기억 진입 함수 재정의 (만료 임대 · 열람권 · 보관 · 결합 재확인) ──────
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
  v_sub_harness           text;
  v_model                 text;
  v_execution_mode        text;
  v_is_personal           boolean;
  v_is_local_machine      boolean;
  v_live_device_id        text;
  v_live_model_fp         text;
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
         a.personal_agent, a.subscription_device_id, a.subscription_harness, a.model,
         a.config ->> 'execution_mode'
    INTO v_conn_id, v_conn_agent_id, v_approved_scopes, v_token_scopes,
         v_personal_owner_id, v_classification, v_classification_status, v_owner_human_id,
         v_personal_agent, v_sub_device_id, v_sub_harness, v_model,
         v_execution_mode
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

  -- 7) 팀원이 부른 개인 에이전트 일감 판정(ADR-0196 D26 · D32 · 262-263 · ADR-0228 로5).
  v_is_personal := (v_classification = 'personal')
                   OR (v_classification IS NULL AND v_owner_human_id IS NOT NULL);
  v_is_local_machine := COALESCE(v_personal_agent, false)
                        OR v_sub_device_id IS NOT NULL
                        OR COALESCE(v_execution_mode, '') = 'member_host';
  v_live_device_id := CASE
    WHEN v_is_local_machine THEN COALESCE(NULLIF(pg_catalog.btrim(v_sub_device_id), ''), 'member_host')
    ELSE NULL
  END;
  v_live_model_fp := COALESCE(
    NULLIF(
      pg_catalog.concat_ws(
        ':',
        NULLIF(pg_catalog.btrim(v_sub_harness), ''),
        NULLIF(pg_catalog.btrim(v_model), '')
      ),
      ''
    ),
    'unknown'
  );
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
              AND g.teammate_device_delivery_device_id IS NOT DISTINCT FROM v_live_device_id
              AND g.teammate_device_delivery_model IS NOT DISTINCT FROM v_live_model_fp
              AND g.teammate_device_delivery_connection_id IS NOT DISTINCT FROM v_conn_id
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
ALTER FUNCTION public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid) OWNER TO mem_definer;
ALTER FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f_port text := 'mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean)';
  f_tools text := 'mem_run_read_tools_gate(uuid, boolean, boolean, uuid)';
BEGIN
  REVOKE ALL ON FUNCTION public.mem_run_team_memory_ok(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.mem_run_team_memory_ok(uuid) TO mem_definer;

  EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f_port);
  FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_memory', 'momo_helper_read'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f_port, r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f_port);
  END IF;

  EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f_tools);
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f_tools, r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_memory') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f_tools);
  END IF;
END $$;
