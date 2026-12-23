-- 팀 기억 허용의 공간 기본값 표와 판정 함수 하나, 기본값을 쳐도 되는지를 받는 입구 (#8222, ADR-0196 증보 MG-1)
-- =============================================================================
-- 324_mem_workspace_agent_default.sql — #8222 (ADR-0196 증보 2026-12-23 #8120 MG1 ~ MG3 · MG9 · MG10, Accepted)
--
-- 이 파일이 나가도 어느 공간의 동작도 바뀌지 않는다. 기본값의 줄을 하나도 만들지 않고, 줄을 만드는 길도 아직 없다
-- (MG-3 · MG-4). 줄이 없으면 판정은 301 과 같다.
--
--   1. workspace_agent_memory_default  공간마다 한 줄. 줄이 없음 = 정하지 않음.
--   2. agent_team_memory_grant         허용한 적 없는 에이전트도 끌 수 있게 제약과 가드를 바꾸고 끔의 까닭을 더한다.
--                                      있던 줄은 고치지 않는다(까닭이 빈 끔은 사람이 끈 것이다).
--   3. mem_agent_memory_verdict        허용 줄을 읽는 단 하나의 판정. 여섯 차례와 까닭을 돌려준다.
--      mem_agent_default_reach         기본값이 닿는 넷의 닫힌 목록.
--   4. 입구 열둘                       「기본값을 쳐도 되는가」를 받는 새 서명. 본문은 지금 판 그대로 옮기고 판정을
--                                      부르는 줄만 바꿨다. 옛 서명은 거짓을 넘기는 껍데기로 남는다.
--
-- LOCK NOTE: 새 빈 표 하나. agent_team_memory_grant 는 열 하나와 CHECK 셋을 바꾸며 표를 한 번 훑는다(에이전트마다 한 줄).
-- schema_v0.sql 과 있던 migration 은 고치지 않는다. 다시 돌려도 같다.
-- =============================================================================
SET LOCAL lock_timeout = '5s';

-- ── 1. 공간의 기본값 ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.workspace_agent_memory_default (
  workspace_id     uuid        PRIMARY KEY REFERENCES public.workspace (id) ON DELETE CASCADE,
  default_on       boolean     NOT NULL,
  seq              bigint      NOT NULL DEFAULT 1,
  set_by_member_id uuid,
  set_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  set_place        text        NOT NULL,
  last_all_off_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_agent_memory_default_set_by_fk
    FOREIGN KEY (workspace_id, set_by_member_id) REFERENCES public.member (workspace_id, id),
  CONSTRAINT workspace_agent_memory_default_seq_ck CHECK (seq >= 1),
  CONSTRAINT workspace_agent_memory_default_place_ck
    CHECK (set_place IN ('creation', 'onboarding', 'one_time_ask', 'settings')),
  -- 정한 사람이 빈 것은 공간을 만들 때의 처음 값뿐이다.
  CONSTRAINT workspace_agent_memory_default_initial_ck
    CHECK ((set_by_member_id IS NULL) = (set_place = 'creation'))
);
COMMENT ON TABLE public.workspace_agent_memory_default IS
  '#8222 (ADR-0196 증보 2026-12-23 MG1 · MG9): 에이전트의 팀 기억 읽기에 대한 공간 기본값. 공간마다 한 줄이고 줄이 없으면 정하지 않음(하나씩 허용한 에이전트만 읽음)이다. migration · 시드 · 워커는 줄을 만들지 않는다.';
COMMENT ON COLUMN public.workspace_agent_memory_default.seq IS
  '바꿀 때마다 1씩 오르는 차례 번호. 바꾸는 요청은 보던 번호를 함께 보낸다.';
COMMENT ON COLUMN public.workspace_agent_memory_default.set_place IS
  '정한 자리: creation(만들 때의 처음 값, 사람 없음) · onboarding · one_time_ask · settings.';
COMMENT ON COLUMN public.workspace_agent_memory_default.last_all_off_at IS
  '마지막 「모두 끄기」의 때. 허용한 때가 이보다 커야 그 허용이 유효하다(같으면 꺼짐). 뒤로만 간다.';

CREATE OR REPLACE FUNCTION public.workspace_agent_memory_default_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old_all_off timestamptz := NULL;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.seq <> 1 THEN
      RAISE EXCEPTION 'workspace_agent_memory_default starts at seq 1 (ADR-0196 MG9)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'workspace_agent_memory_default identity columns are immutable'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.seq <> OLD.seq + 1 THEN
      RAISE EXCEPTION 'workspace_agent_memory_default seq moves by exactly one (ADR-0196 MG9)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.set_by_member_id IS NULL THEN
      RAISE EXCEPTION 'only the initial workspace_agent_memory_default value may have no setter (ADR-0196 MG9)'
        USING ERRCODE = 'check_violation';
    END IF;
    v_old_all_off := OLD.last_all_off_at;
  END IF;

  IF NEW.last_all_off_at IS DISTINCT FROM v_old_all_off THEN
    IF NEW.last_all_off_at IS NULL
       OR NEW.last_all_off_at <= COALESCE(v_old_all_off, '-infinity'::timestamptz)
       OR NEW.last_all_off_at > pg_catalog.clock_timestamp() THEN
      RAISE EXCEPTION 'workspace_agent_memory_default last_all_off_at only moves forward, up to now (ADR-0196 MG9)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.default_on OR NEW.set_by_member_id IS NULL THEN
      RAISE EXCEPTION 'turning every agent off is a person setting the default to off (ADR-0196 MG2)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.set_by_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.set_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
    RAISE EXCEPTION 'workspace_agent_memory_default setter must be an active human workspace admin in the same workspace (ADR-0196 MG8)'
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.set_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS workspace_agent_memory_default_guard ON public.workspace_agent_memory_default;
CREATE TRIGGER workspace_agent_memory_default_guard
  BEFORE INSERT OR UPDATE ON public.workspace_agent_memory_default
  FOR EACH ROW EXECUTE FUNCTION public.workspace_agent_memory_default_guard();

ALTER TABLE public.workspace_agent_memory_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_agent_memory_default FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON public.workspace_agent_memory_default;
CREATE POLICY ws_isolation ON public.workspace_agent_memory_default
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ── 2. 허용한 적 없는 끔과 끔의 까닭 ───────────────────────────────────────────
ALTER TABLE public.agent_team_memory_grant
  ADD COLUMN IF NOT EXISTS revoked_reason text;
COMMENT ON COLUMN public.agent_team_memory_grant.revoked_reason IS
  '#8222 (ADR-0196 증보 2026-12-23 MG5 · MG9): 끔의 까닭. person(사람이 끔) · returned(내보냈다가 돌아옴) · inherited(같은 자리의 끔을 이어받음) · not_admin_added(관리자가 들이지 않음). 뒤의 둘만 끈 사람을 비울 수 있다. 이 열이 생기기 전의 끔은 비어 있고 person 과 같은 뜻이다.';
COMMENT ON COLUMN public.agent_team_memory_grant.owner_opted_out IS
  '에이전트 주인의 팀 기억 끄기 값(R56). true인 동안 판정은 거짓이다. 관리자가 끈 것이 아니면 주인이 언제든 false로 되돌리고, 그 뒤에 읽는지는 판정이 답한다(#8222).';

ALTER TABLE public.agent_team_memory_grant
  DROP CONSTRAINT IF EXISTS agent_team_memory_grant_revoke_pair_ck,
  DROP CONSTRAINT IF EXISTS agent_team_memory_grant_revoke_requires_grant_ck,
  DROP CONSTRAINT IF EXISTS agent_team_memory_grant_revoke_after_grant_ck,
  DROP CONSTRAINT IF EXISTS agent_team_memory_grant_revoked_reason_ck;
ALTER TABLE public.agent_team_memory_grant
  ADD CONSTRAINT agent_team_memory_grant_revoked_reason_ck CHECK (
    revoked_reason IS NULL OR revoked_reason IN ('person', 'returned', 'inherited', 'not_admin_added')
  ),
  ADD CONSTRAINT agent_team_memory_grant_revoke_pair_ck CHECK (
    (revoked_at IS NULL AND revoked_by_member_id IS NULL AND revoked_reason IS NULL)
    OR (revoked_at IS NOT NULL
        AND (revoked_by_member_id IS NOT NULL
             OR COALESCE(revoked_reason, 'person') IN ('inherited', 'not_admin_added')))
  ),
  ADD CONSTRAINT agent_team_memory_grant_revoke_after_grant_ck CHECK (
    revoked_at IS NULL OR granted_at IS NULL OR revoked_at >= granted_at
  );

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
  v_all_off_at            timestamptz := NULL;
  v_grant_ended           boolean := false;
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
    -- #8222 (ADR-0196 증보 2026-12-23 MG2): 허용한 적 없는 에이전트도 끈 채로 적을 수 있다. 허용과 거둠을 한 번에
    -- 넣는 줄은 지금처럼 거절한다.
    IF NEW.revoked_at IS NULL THEN
      NEW.revoked_reason := NULL;
    ELSE
      IF NEW.granted_at IS NOT NULL THEN
        RAISE EXCEPTION 'new agent_team_memory_grant cannot be inserted granted and already revoked (ADR-0229 R55)'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.revoked_reason := COALESCE(NEW.revoked_reason, 'person');
      IF (NEW.revoked_by_member_id IS NOT NULL
          OR NEW.revoked_reason NOT IN ('inherited', 'not_admin_added'))
         AND NOT EXISTS (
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

  -- 「모두 끄기」로 이미 효력을 잃은 허용인가(MG2의 4: 허용한 때가 모두 끈 때보다 커야 유효).
  SELECT d.last_all_off_at
    INTO v_all_off_at
    FROM public.workspace_agent_memory_default d
   WHERE d.workspace_id = NEW.workspace_id;
  v_grant_ended := COALESCE(OLD.granted_at <= v_all_off_at, false);

  -- 끔의 까닭: 끄지 않은 줄에는 없고, 까닭 없이 끈 줄(옛 판의 서버)은 사람이 끈 것이다.
  IF NEW.revoked_at IS NULL THEN
    NEW.revoked_reason := NULL;
  ELSIF OLD.revoked_at IS NULL THEN
    NEW.revoked_reason := COALESCE(NEW.revoked_reason, 'person');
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
    NEW.approved_execution_place := v_live_exec_place;
    NEW.approved_connection_id := v_live_conn_id;
    NEW.approved_device_id := v_live_device_id;
    NEW.approved_model_fingerprint := v_live_model_fp;
  -- 관리자 회수 · 끔 (끄지 않음 -> 끔): 허용한 적이 없어도 끌 수 있다(#8222 MG2). 기기 팀원 전달 별도 허용도 같은
  -- 거래에서 함께 닫는다.
  ELSIF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    IF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at THEN
      RAISE EXCEPTION 'revoking agent_team_memory_grant must preserve original grant metadata (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.revoked_by_member_id IS NOT NULL
        OR NEW.revoked_reason NOT IN ('inherited', 'not_admin_added'))
       AND NOT EXISTS (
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
  -- 유효 상태에서 실행 자리 · 연결 · 기기 · 모델이 바뀐 뒤 관리자가 새 대상을 다시 허용하는 전이(R57), 그리고
  -- 「모두 끄기」로 끝난 허용을 다시 주는 전이(#8222 MG2).
  ELSIF (OLD.granted_at IS NOT NULL AND OLD.revoked_at IS NULL)
     AND (NEW.granted_at IS NOT NULL AND NEW.revoked_at IS NULL)
     AND (v_site_changed OR v_grant_ended)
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
       AND (v_grant_ended
            OR OLD.teammate_device_delivery_device_id IS DISTINCT FROM v_live_device_id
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
     OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason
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
    -- 주인은 자기가 끈 것만 푼다. 관리자가 끈 것은 못 푼다(#8222 MG2). 푼 뒤에 읽는지는 판정이 다시 답한다.
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'owner cannot resume team memory while a workspace admin has turned it off (ADR-0229 R56)'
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
    IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL
       OR COALESCE(NEW.granted_at <= v_all_off_at, false) THEN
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

-- ── 3. 판정 하나 ─────────────────────────────────────────────────────────────
-- 판정이 새로 읽는 것뿐이다(쓰기 0). 나머지 열은 254 · 255 · 260 · 301 이 이미 주었다.
GRANT SELECT ON TABLE public.workspace_agent_memory_default TO mem_definer;
GRANT SELECT (base_url) ON TABLE public.agent TO mem_definer;
GRANT SELECT (workspace_id, agent_member_id) ON TABLE public.shared_runner_profile TO mem_definer;
GRANT SELECT (workspace_id, agent_member_id, kind) ON TABLE public.agent_provider_pin TO mem_definer;
GRANT SELECT (workspace_id, agent_member_id, status) ON TABLE public.agent_card_registration TO mem_definer;

-- 닿는 것 넷의 닫힌 목록(MG3). 넷 가운데 무엇인지를 돌려주고, 아니면 NULL 이다. 이름 · 핸들 · 소개는 보지 않는다.
-- SQL 의 「서버」(301)나 명부의 resolve_execution_place 를 다시 쓰지 않는다 — 둘 다 모르는 것을 안쪽으로 읽는다.
-- 하나를 더하려면 ADR-0196 의 증보가 먼저다.
CREATE OR REPLACE FUNCTION public.mem_agent_default_reach(p_workspace_id uuid, p_agent_member_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
           -- 1) 공간의 팀 AI: 서버가 앉힐 때 적은 표지. 실행 방식을 적지 않는다.
           WHEN COALESCE(a.config ->> 'execution_mode', '') = ''
                AND pg_catalog.lower(pg_catalog.btrim(w.settings ->> 'team_ai_agent_member_id')) = a.member_id::text
             THEN 'team_ai'
           -- 2) 공동 실행기의 개인 프로필: 실행 방식과 프로필 줄이 둘 다 있어야 한다.
           WHEN a.config ->> 'execution_mode' = 'shared_runner'
                AND EXISTS (SELECT 1 FROM public.shared_runner_profile sp
                             WHERE sp.workspace_id = a.workspace_id AND sp.agent_member_id = a.member_id)
             THEN 'shared_runner_profile'
           -- 3) 운영자가 고정한 같은 서버의 에이전트.
           WHEN COALESCE(a.config ->> 'execution_mode', '') = ''
                AND EXISTS (SELECT 1 FROM public.agent_provider_pin pin
                             WHERE pin.workspace_id = a.workspace_id AND pin.agent_member_id = a.member_id
                               AND pin.kind = 'operator_env')
             THEN 'operator_pinned'
           -- 4) 같은 서버의 Hermes: 서버가 정한 자리 표시 주소.
           WHEN COALESCE(a.config ->> 'execution_mode', '') = ''
                AND a.base_url = 'https://cohosted-agent.invalid/v1'
             THEN 'cohosted_hermes'
         END
    FROM public.agent a
    JOIN public.workspace w ON w.id = a.workspace_id
   WHERE a.workspace_id = p_workspace_id
     AND a.member_id = p_agent_member_id
     -- 분류가 정해지지 않은 것에는 닿지 않는다.
     AND a.classification_status = 'classified'
     AND a.classification IN ('team', 'personal')
     -- 서버 밖 신호가 하나라도 있으면 닿지 않는다(실행 방식 member_host · hosted_dial_in 은 위에서 이미 빠진다).
     AND NOT COALESCE(a.personal_agent, false)
     AND a.subscription_device_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.hosted_agent_connection hc
                      WHERE hc.workspace_id = a.workspace_id AND hc.agent_member_id = a.member_id)
     AND NOT EXISTS (SELECT 1 FROM public.agent_card_registration cr
                      WHERE cr.workspace_id = a.workspace_id AND cr.agent_member_id = a.member_id
                        AND cr.status = 'confirmed')
$$;
COMMENT ON FUNCTION public.mem_agent_default_reach(uuid, uuid) IS
  '#8222 (ADR-0196 증보 2026-12-23 MG3): 팀 기억 허용의 공간 기본값이 닿는 에이전트의 닫힌 목록. team_ai · shared_runner_profile · operator_pinned · cohosted_hermes 가운데 하나이거나 NULL(닿지 않음).';

-- 팀 기억을 읽어도 되는가 — 이 함수 하나가 답한다(MG2 · MG9). 허용 줄을 읽는 것은 이 함수와 쓰는 길 · 가드뿐이다.
--   p_anyone  참이면 「누구나」: 부른 사람의 조건을 보지 않는다(관리 화면 · 미리 보기). 실행 판정은 거짓과 요청자를 준다.
--   p_default_ok  기본값을 쳐도 되는가. NULL 과 거짓은 차례 5를 닫는다. 「모두 끄기」(차례 4)는 이 값과 무관하다.
--   reason  agent_not_found · agent_inactive · owner_off · admin_off · direct_grant · grant_site_changed ·
--           teammate_call_not_granted · workspace_default · workspace_default_owner_calls · needs_grant
--   teammate_device_delivery  주인 기기로 가는 팀원 호출의 별도 허용이 지금 자리에 살아 있는가(301 의 조건 그대로).
CREATE OR REPLACE FUNCTION public.mem_agent_memory_verdict(
  p_workspace_id     uuid,
  p_agent_member_id  uuid,
  p_requester        uuid,
  p_anyone           boolean,
  p_default_ok boolean
)
RETURNS TABLE (
  allowed                  boolean,
  step                     integer,
  reason                   text,
  teammate_device_delivery boolean,
  grant_row                public.agent_team_memory_grant
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_anyone           boolean := COALESCE(p_anyone, false);
  v_active           boolean;
  v_classification   text;
  v_owner_human      uuid;
  v_external_owner   uuid;
  v_is_local_machine boolean;
  v_device_id        text;
  v_model_fp         text;
  v_conn_id          uuid;
  v_place            text;
  v_default_on       boolean;
  v_all_off_at       timestamptz;
  v_live_grant       boolean;
  g                  public.agent_team_memory_grant;
BEGIN
  allowed := false;
  teammate_device_delivery := false;

  SELECT m.status = 'active', a.classification, a.owner_human_id, a.personal_external_owner_id,
         (COALESCE(a.personal_agent, false)
          OR a.subscription_device_id IS NOT NULL
          OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host'),
         a.subscription_device_id,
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
    INTO v_active, v_classification, v_owner_human, v_external_owner,
         v_is_local_machine, v_device_id, v_model_fp
    FROM public.member m
    JOIN public.agent a
      ON a.workspace_id = m.workspace_id
     AND a.member_id = m.id
   WHERE m.workspace_id = p_workspace_id
     AND m.id = p_agent_member_id
     AND m.kind = 'agent'
     AND m.deleted_at IS NULL;
  IF NOT FOUND THEN
    step := 1;
    reason := 'agent_not_found';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT tg.* INTO g
    FROM public.agent_team_memory_grant tg
   WHERE tg.workspace_id = p_workspace_id
     AND tg.agent_member_id = p_agent_member_id;
  IF FOUND THEN
    grant_row := g;
  END IF;

  SELECT d.default_on, d.last_all_off_at
    INTO v_default_on, v_all_off_at
    FROM public.workspace_agent_memory_default d
   WHERE d.workspace_id = p_workspace_id;

  SELECT hc.id
    INTO v_conn_id
    FROM public.hosted_agent_connection hc
   WHERE hc.workspace_id = p_workspace_id
     AND hc.agent_member_id = p_agent_member_id
     AND hc.status <> 'disconnected'
   ORDER BY CASE WHEN hc.status = 'active' THEN 0 ELSE 1 END,
            hc.proved_at DESC NULLS LAST,
            hc.id DESC
   LIMIT 1;
  v_device_id := CASE
    WHEN v_is_local_machine THEN COALESCE(NULLIF(pg_catalog.btrim(v_device_id), ''), 'member_host')
  END;
  v_place := CASE
    WHEN v_is_local_machine THEN 'local_machine'
    WHEN v_conn_id IS NOT NULL THEN 'external_connection'
    ELSE 'server'
  END;

  -- 살아 있는 허용: 거두지 않았고, 마지막 「모두 끄기」보다 뒤다(같으면 꺼짐).
  v_live_grant := g.granted_at IS NOT NULL
                  AND g.granted_by_member_id IS NOT NULL
                  AND g.revoked_at IS NULL
                  AND (v_all_off_at IS NULL OR g.granted_at > v_all_off_at);
  teammate_device_delivery := COALESCE(
    v_live_grant
    AND NOT g.owner_opted_out
    AND g.teammate_device_delivery_allowed
    AND g.teammate_device_delivery_device_id IS NOT DISTINCT FROM v_device_id
    AND g.teammate_device_delivery_model IS NOT DISTINCT FROM v_model_fp
    AND g.teammate_device_delivery_connection_id IS NOT DISTINCT FROM v_conn_id,
    false);

  -- 1. 활성이 아님
  IF NOT v_active THEN
    step := 1;
    reason := 'agent_inactive';
  -- 2. 주인이 껐음
  ELSIF COALESCE(g.owner_opted_out, false) THEN
    step := 2;
    reason := 'owner_off';
  -- 3. 관리자가 이 에이전트를 껐음(허용한 적이 없어도)
  ELSIF g.revoked_at IS NOT NULL THEN
    step := 3;
    reason := 'admin_off';
  -- 4. 관리자가 허용함. 서버 밖의 자리와 팀원 전달의 조건은 301 그대로다.
  ELSIF v_live_grant THEN
    step := 4;
    IF v_place <> 'server' AND NOT (
         g.approved_execution_place IS NOT DISTINCT FROM v_place
         AND g.approved_connection_id IS NOT DISTINCT FROM v_conn_id
         AND g.approved_device_id IS NOT DISTINCT FROM v_device_id
         AND g.approved_model_fingerprint IS NOT DISTINCT FROM v_model_fp
       ) THEN
      reason := 'grant_site_changed';
    ELSIF NOT v_anyone
          AND v_is_local_machine
          AND (v_classification = 'personal' OR (v_classification IS NULL AND v_owner_human IS NOT NULL))
          AND p_requester IS DISTINCT FROM COALESCE(v_external_owner, v_owner_human)
          AND NOT teammate_device_delivery THEN
      reason := 'teammate_call_not_granted';
    ELSE
      allowed := true;
      reason := 'direct_grant';
    END IF;
  -- 5. 공간의 기본값. 부르는 쪽이 값을 넘겼고, 켜져 있고, 닫힌 목록에 있어야 한다. 개인 에이전트는 주인이 부른 일만.
  ELSIF COALESCE(p_default_ok, false)
        AND COALESCE(v_default_on, false)
        AND public.mem_agent_default_reach(p_workspace_id, p_agent_member_id) IS NOT NULL THEN
    step := 5;
    IF v_classification = 'team' THEN
      allowed := true;
      reason := 'workspace_default';
    ELSE
      reason := 'workspace_default_owner_calls';
      allowed := v_owner_human IS NOT NULL
                 AND (v_anyone OR COALESCE(p_requester = v_owner_human, false));
    END IF;
  -- 6. 그 밖
  ELSE
    step := 6;
    reason := 'needs_grant';
  END IF;
  RETURN NEXT;
END
$function$;
COMMENT ON FUNCTION public.mem_agent_memory_verdict(uuid, uuid, uuid, boolean, boolean) IS
  '#8222 (ADR-0196 증보 2026-12-23 MG2 · MG9): 에이전트가 팀 기억을 읽어도 되는가의 단 하나의 판정. 여섯 차례 가운데 처음 맞는 줄과 까닭, 지금 허용 줄을 돌려준다. SECURITY INVOKER · momo_app 과 mem_definer 만 부른다.';

-- 실행 하나의 판정. 요청자는 실행에서 DB 가 정한다.
CREATE OR REPLACE FUNCTION public.mem_run_team_memory_ok(p_run_id uuid, p_default_ok boolean)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT v.allowed
      FROM public.agent_run r
      CROSS JOIN LATERAL public.mem_agent_memory_verdict(
        r.workspace_id, r.agent_member_id, public.mem_serve_requester(p_run_id), false, p_default_ok
      ) v
     WHERE r.id = p_run_id
       AND r.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- 옛 서명: 새 값을 모르는 부르는 쪽(옛 판의 서버 · 워커)이다. 차례 5가 닫힌 채 돈다.
CREATE OR REPLACE FUNCTION public.mem_run_team_memory_ok(p_run_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT public.mem_run_team_memory_ok(p_run_id, false) $$;

-- ── 4. 입구 열둘 ─────────────────────────────────────────────────────────────
-- 새 서명에는 기본 인자가 없다(옛 부르는 꼴이 어느 것인지 갈리지 않게). 이름 뒤의 번호는 본문을 옮긴 판이다.
-- mem_serve_candidates (250)
CREATE OR REPLACE FUNCTION public.mem_serve_candidates(p_run_id uuid, p_before_seq bigint, p_limit integer, p_body_max integer, p_default_ok boolean)
 RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, digest_id uuid, digest_channel_id uuid, thread_root_id uuid, level text, from_seq bigint, to_seq bigint, covered_from timestamp with time zone, covered_to timestamp with time zone, body text, withheld_count integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_trigger uuid;
  v_req uuid;
  v_root uuid;
  v_limit integer := least(greatest(COALESCE(p_limit, 12), 1), 50);
  v_body_max integer := least(greatest(COALESCE(p_body_max, 3000), 100), 20000);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_candidates: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.trigger_message_id INTO v_channel, v_trigger
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_candidates: run not in workspace' USING ERRCODE = '23503';
  END IF;

  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN  -- 입구: 요약 후보
    RETURN;
  END IF;
  -- 스위치(D9): 워크스페이스 · 답 채널 · 요청자 개인.
  IF NOT public.mem_channel_switch(v_channel) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.mem_settings s
              WHERE s.workspace_id = v_ws AND s.scope = 'member'
                AND s.member_id = v_req AND s.paused) THEN
    RETURN;
  END IF;
  IF NOT public.mem_member_can_read(v_channel, v_req) THEN
    RETURN;
  END IF;
  -- 그룹 DM·줄어든 그룹 DM·사람끼리 DM은 답 자리에서 기억을 싣지도 withheld 영수증을 남기지도 않는다.
  IF NOT EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = v_channel AND c.workspace_id = v_ws
       AND (c.kind <> 'dm'
            OR (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND x.member_id = v_req AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'agent' AND mm.status = 'active'
                               AND mm.deleted_at IS NULL)))
  ) THEN
    RETURN;
  END IF;
  -- 스레드 안에서 부른 run 이면 그 스레드(트리거 메시지의 root_id)를 먼저 싣는다.
  SELECT tm.root_id INTO v_root FROM public.message tm
   WHERE tm.id = v_trigger AND tm.workspace_id = v_ws;

  RETURN QUERY
  WITH cheap_home AS (
    -- F3: the answer channel's own digests are scanned on their own, so digests of other channels
    -- can never push them out of the window. Cheap predicates + LIMIT first (index
    -- mem_digest_home_idx); the heavy per-row checks run on at most 200 rows below.
    SELECT d.* FROM public.mem_digest d
     WHERE d.workspace_id = v_ws AND d.channel_id = v_channel AND NOT d.stale
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 200
  ), cheap_other AS (
    -- The requester's other channels (never the answer channel): the withheld count in a group
    -- channel, the served union in a 1:1 agent DM. Bounded to their 200 most recent non-stale
    -- digests (index mem_digest_home_idx, per channel). Digests of channels the requester is not in are not
    -- even looked at: RLS would hide them and D7 says hidden rows are not counted.
    SELECT d.* FROM public.mem_digest d
     WHERE d.workspace_id = v_ws AND NOT d.stale AND d.channel_id <> v_channel
       AND d.channel_id IN (SELECT ms.channel_id FROM public.membership ms
                             WHERE ms.workspace_id = v_ws AND ms.member_id = v_req
                               AND ms.left_at IS NULL)
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 200
  ), readable AS (
    SELECT c.* FROM (SELECT * FROM cheap_home UNION ALL SELECT * FROM cheap_other) c
      JOIN public.channel sc ON sc.id = c.channel_id AND sc.workspace_id = v_ws
     WHERE public.mem_member_can_read(c.channel_id, v_req)
       AND public.mem_channel_switch(c.channel_id)
       AND (sc.kind <> 'dm'
            OR (sc.dm_key NOT LIKE 'group:%'
                AND sc.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'agent') = 1
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'human') = 1))
       AND public.mem_digest_live(c.id)
       -- #7352: 청중 기록 시작점 앞 근거의 요약은 후보에서 빼고 보류 수에도 세지 않는다(항목 길과 같은 공용 술어).
       AND public.mem_answer_floor_ok(NULL, c.id, v_channel, v_req)
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
          WHERE ev.digest_id = c.id AND ev.workspace_id = v_ws
            AND NOT public.mem_member_can_read(ev.channel_id, v_req))
  ), scored AS (
    SELECT rd.*, public.mem_digest_audience_ok(rd.id, v_channel, v_req) AS servable
      FROM readable rd
  ), served AS (
    SELECT s.*,
           pg_catalog.row_number() OVER (
             ORDER BY (v_root IS NOT NULL AND s.thread_root_id IS NOT DISTINCT FROM v_root) DESC,
                      (s.channel_id = v_channel) DESC,
                      s.to_seq DESC, s.created_at DESC, s.id DESC) AS rn
      FROM scored s
     WHERE s.servable
       AND (s.channel_id <> v_channel OR p_before_seq IS NULL OR s.from_seq < p_before_seq)
       AND NOT EXISTS (SELECT 1 FROM scored x
                        WHERE x.servable AND s.id = ANY (x.source_digest_ids))
  ), top AS (
    SELECT * FROM served WHERE served.rn <= v_limit
  ), wh AS (
    SELECT pg_catalog.count(*)::integer AS n
      FROM scored s
     WHERE NOT s.servable
       AND NOT EXISTS (SELECT 1 FROM scored x
                        WHERE NOT x.servable AND s.id = ANY (x.source_digest_ids))
  )
  SELECT v_req, v_channel, t.id, t.channel_id, t.thread_root_id, t.level, t.from_seq, t.to_seq,
         (SELECT pg_catalog.min(m.created_at) FROM public.mem_evidence ev
            JOIN public.message m ON m.id = ev.message_id AND m.workspace_id = ev.workspace_id
           WHERE ev.digest_id = t.id AND ev.workspace_id = v_ws),
         (SELECT pg_catalog.max(m.created_at) FROM public.mem_evidence ev
            JOIN public.message m ON m.id = ev.message_id AND m.workspace_id = ev.workspace_id
           WHERE ev.digest_id = t.id AND ev.workspace_id = v_ws),
         pg_catalog.left(t.body, v_body_max),
         wh.n
    FROM wh LEFT JOIN top t ON true
   ORDER BY t.rn NULLS LAST;
END
$function$;

CREATE OR REPLACE FUNCTION public.mem_serve_candidates(p_run_id uuid, p_before_seq bigint, p_limit integer, p_body_max integer)
RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, digest_id uuid, digest_channel_id uuid, thread_root_id uuid, level text, from_seq bigint, to_seq bigint, covered_from timestamp with time zone, covered_to timestamp with time zone, body text, withheld_count integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_candidates(p_run_id, p_before_seq, p_limit, p_body_max, false) $$;

-- mem_serve_gate (250)
CREATE OR REPLACE FUNCTION public.mem_serve_gate(p_run_id uuid, p_default_ok boolean)
 RETURNS TABLE(g_requester uuid, g_channel uuid, g_query text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel uuid;
  v_trigger uuid;
  v_req uuid;
  v_query text;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_items: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.trigger_message_id INTO v_channel, v_trigger
    FROM public.agent_run r WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_items: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN  -- 입구: 항목 게이트
    RETURN;
  END IF;
  IF NOT public.mem_channel_switch(v_channel) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.mem_settings s
              WHERE s.workspace_id = v_ws AND s.scope = 'member'
                AND s.member_id = v_req AND s.paused) THEN
    RETURN;
  END IF;
  IF NOT public.mem_member_can_read(v_channel, v_req) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.channel c
     WHERE c.id = v_channel AND c.workspace_id = v_ws
       AND (c.kind <> 'dm'
            OR (c.dm_key NOT LIKE 'group:%'
                AND c.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
                        AND x.left_at IS NULL) = 2
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND x.member_id = v_req AND mm.kind = 'human')
                AND EXISTS (SELECT 1 FROM public.membership x
                              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id AND x.left_at IS NULL
                               AND mm.kind = 'agent' AND mm.status = 'active'
                               AND mm.deleted_at IS NULL)))
  ) THEN
    RETURN;
  END IF;
  SELECT pg_catalog.regexp_replace(pg_catalog.left(COALESCE(tm.body, ''), 400), '@[^[:space:]]+', ' ', 'g')
    INTO v_query
    FROM public.message tm
   WHERE tm.id = v_trigger AND tm.workspace_id = v_ws AND tm.deleted_at IS NULL;
  IF v_query IS NULL OR pg_catalog.btrim(v_query) = '' THEN
    RETURN;
  END IF;
  g_requester := v_req;
  g_channel := v_channel;
  g_query := v_query;
  RETURN NEXT;
END
$function$;

CREATE OR REPLACE FUNCTION public.mem_serve_gate(p_run_id uuid)
RETURNS TABLE(g_requester uuid, g_channel uuid, g_query text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_gate(p_run_id, false) $$;

-- mem_serve_query (107)
CREATE OR REPLACE FUNCTION public.mem_serve_query(p_run_id uuid, p_default_ok boolean)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT g.g_query FROM public.mem_serve_gate(p_run_id, p_default_ok) g
$$;

CREATE OR REPLACE FUNCTION public.mem_serve_query(p_run_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT public.mem_serve_query(p_run_id, false) $$;

-- mem_serve_items (107)
CREATE OR REPLACE FUNCTION public.mem_serve_items(p_run_id uuid, p_limit integer, p_body_max integer, p_default_ok boolean)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  item_id             uuid,
  item_channel_id     uuid,
  space_kind          text,
  kind                text,
  origin              text,
  body                text,
  valid_from          timestamptz,
  source_count        integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_req uuid;
  v_channel uuid;
  v_query text;
  v_limit integer := least(greatest(COALESCE(p_limit, 8), 1), 20);
  v_body_max integer := least(greatest(COALESCE(p_body_max, 600), 50), 600);
BEGIN
  SELECT g.g_requester, g.g_channel, g.g_query INTO v_req, v_channel, v_query
    FROM public.mem_serve_gate(p_run_id, p_default_ok) g;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT v_req, v_channel, s.id, s.channel_id, s.space_kind, s.kind,
         (SELECT i.origin FROM public.mem_item i WHERE i.id = s.id),
         pg_catalog.left(s.body, v_body_max), s.valid_from,
         (SELECT i.source_count FROM public.mem_item i WHERE i.id = s.id)
    FROM public.mem_search_items_for(v_req, v_query, v_limit, v_channel) s;
END
$$;

CREATE OR REPLACE FUNCTION public.mem_serve_items(p_run_id uuid, p_limit integer, p_body_max integer)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  item_id             uuid,
  item_channel_id     uuid,
  space_kind          text,
  kind                text,
  origin              text,
  body                text,
  valid_from          timestamptz,
  source_count        integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_items(p_run_id, p_limit, p_body_max, false) $$;

-- mem_serve_items_fused (107)
CREATE OR REPLACE FUNCTION public.mem_serve_items_fused(
  p_run_id uuid, p_limit integer, p_body_max integer,
  p_query_vec text, p_model text, p_min_similarity real, p_margin real,
  p_default_ok boolean
)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  item_id             uuid,
  item_channel_id     uuid,
  space_kind          text,
  kind                text,
  origin              text,
  body                text,
  valid_from          timestamptz,
  source_count        integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_req uuid;
  v_channel uuid;
  v_query text;
  v_limit integer := least(greatest(COALESCE(p_limit, 8), 1), 20);
  v_body_max integer := least(greatest(COALESCE(p_body_max, 600), 50), 600);
BEGIN
  SELECT g.g_requester, g.g_channel, g.g_query INTO v_req, v_channel, v_query
    FROM public.mem_serve_gate(p_run_id, p_default_ok) g;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT v_req, v_channel, s.id, s.channel_id, s.space_kind, s.kind,
         (SELECT i.origin FROM public.mem_item i WHERE i.id = s.id),
         pg_catalog.left(s.body, v_body_max), s.valid_from,
         (SELECT i.source_count FROM public.mem_item i WHERE i.id = s.id)
    FROM public.mem_search_items_fused(
           v_req, v_query, v_limit, v_channel, p_query_vec, p_model, p_min_similarity, p_margin) s;
END
$$;

CREATE OR REPLACE FUNCTION public.mem_serve_items_fused(
  p_run_id uuid, p_limit integer, p_body_max integer,
  p_query_vec text, p_model text, p_min_similarity real, p_margin real)
RETURNS TABLE (
  requester_member_id uuid,
  answer_channel_id   uuid,
  item_id             uuid,
  item_channel_id     uuid,
  space_kind          text,
  kind                text,
  origin              text,
  body                text,
  valid_from          timestamptz,
  source_count        integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_items_fused(p_run_id, p_limit, p_body_max, p_query_vec, p_model, p_min_similarity, p_margin, false) $$;

-- mem_serve_topics (250)
CREATE OR REPLACE FUNCTION public.mem_serve_topics(p_run_id uuid, p_limit integer, p_restricted boolean, p_default_ok boolean)
 RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, topic_id uuid, channel_id uuid, parent_id uuid, depth smallint, label text, path text[], item_count integer, summary text, summary_created_at timestamp with time zone, latest_item_at timestamp with time zone, evidence jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws                   uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel              uuid;
  v_run_restricted       boolean;
  v_parent_run_id        uuid;
  v_depth                integer;
  v_trigger_msg_id       uuid;
  v_req                  uuid;
  v_direct_human_trigger boolean;
  v_db_restricted        boolean;
  v_restricted           boolean;
  v_limit                integer := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topics: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.restricted, r.parent_run_id, r.depth, r.trigger_message_id
    INTO v_channel, v_run_restricted, v_parent_run_id, v_depth, v_trigger_msg_id
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topics: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN  -- 입구: 주제 목차
    RETURN;
  END IF;
  -- #6544 Acceptance 2: 제한 실행 표지는 호출자 인자가 아니라 agent_run 행에서 DB가 유도한다.
  -- 1) agent_run.restricted = true, 2) 하위 실행(parent_run_id IS NOT NULL 또는 depth > 0),
  -- 3) 사람이 직접 부른 트리거 메시지가 아닌 연쇄 실행이면 모두 제한 실행이다.
  -- 하위 호환 인자 p_restricted 는 true로 더 좁히기만 허용하고, false를 넘겨도 절대 넓히지 않는다.
  v_direct_human_trigger :=
    v_trigger_msg_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.message tm
       WHERE tm.id = v_trigger_msg_id
         AND tm.workspace_id = v_ws
         AND tm.author_member_id = v_req
    );
  v_db_restricted :=
    COALESCE(v_run_restricted, true)
    OR v_parent_run_id IS NOT NULL
    OR COALESCE(v_depth, 0) > 0
    OR NOT v_direct_human_trigger;
  v_restricted := v_db_restricted OR COALESCE(p_restricted, false);

  RETURN QUERY
  SELECT v_req, v_channel, c.topic_id, c.channel_id, c.parent_id, c.depth,
         c.label, c.path, c.item_count, c.summary, c.summary_created_at,
         c.latest_item_at, c.evidence
    FROM public.mem_read_topics_core(
           v_req, NULL, NULL, v_channel, v_restricted, NULL, NULL, v_limit
         ) c
   WHERE c.topic_id IS NOT NULL;
END
$function$;

CREATE OR REPLACE FUNCTION public.mem_serve_topics(p_run_id uuid, p_limit integer DEFAULT 10, p_restricted boolean DEFAULT false)
RETURNS TABLE(requester_member_id uuid, answer_channel_id uuid, topic_id uuid, channel_id uuid, parent_id uuid, depth smallint, label text, path text[], item_count integer, summary text, summary_created_at timestamp with time zone, latest_item_at timestamp with time zone, evidence jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_topics(p_run_id, p_limit, p_restricted, false) $$;

-- mem_serve_topic_evidence (250)
CREATE OR REPLACE FUNCTION public.mem_serve_topic_evidence(p_run_id uuid, p_topic_id uuid, p_item_id uuid, p_message_id uuid, p_restricted boolean, p_default_ok boolean)
 RETURNS TABLE(topic_id uuid, item_id uuid, message_id uuid, channel_id uuid, seq bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_ws                   uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_channel              uuid;
  v_run_restricted       boolean;
  v_parent_run_id        uuid;
  v_depth                integer;
  v_trigger_msg_id       uuid;
  v_req                  uuid;
  v_direct_human_trigger boolean;
  v_db_restricted        boolean;
  v_restricted           boolean;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  SELECT r.channel_id, r.restricted, r.parent_run_id, r.depth, r.trigger_message_id
    INTO v_channel, v_run_restricted, v_parent_run_id, v_depth, v_trigger_msg_id
    FROM public.agent_run r
   WHERE r.id = p_run_id AND r.workspace_id = v_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_serve_topic_evidence: run not in workspace' USING ERRCODE = '23503';
  END IF;
  v_req := public.mem_serve_requester(p_run_id);
  IF v_req IS NULL THEN
    RETURN;
  END IF;
  -- #7353: 실행의 에이전트에 팀 기억 읽기가 허용됐는가(공용 판정 하나, ADR-0196 증보 불변식 4).
  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN  -- 입구: 주제 근거
    RETURN;
  END IF;
  -- #6544 Acceptance 2: mem_serve_topics 와 같은 DB 제한 실행 유도 규칙을 적용한다.
  v_direct_human_trigger :=
    v_trigger_msg_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.message tm
       WHERE tm.id = v_trigger_msg_id
         AND tm.workspace_id = v_ws
         AND tm.author_member_id = v_req
    );
  v_db_restricted :=
    COALESCE(v_run_restricted, true)
    OR v_parent_run_id IS NOT NULL
    OR COALESCE(v_depth, 0) > 0
    OR NOT v_direct_human_trigger;
  v_restricted := v_db_restricted OR COALESCE(p_restricted, false);

  RETURN QUERY
  SELECT c.topic_id, c.item_id, c.message_id, c.channel_id, c.seq
    FROM public.mem_read_topic_evidence_core(
           v_req, p_topic_id, p_item_id, p_message_id, v_channel, v_restricted
         ) c;
END
$function$;

CREATE OR REPLACE FUNCTION public.mem_serve_topic_evidence(p_run_id uuid, p_topic_id uuid, p_item_id uuid DEFAULT NULL::uuid, p_message_id uuid DEFAULT NULL::uuid, p_restricted boolean DEFAULT false)
RETURNS TABLE(topic_id uuid, item_id uuid, message_id uuid, channel_id uuid, seq bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_serve_topic_evidence(p_run_id, p_topic_id, p_item_id, p_message_id, p_restricted, false) $$;

-- mem_record_serving (257)
CREATE OR REPLACE FUNCTION public.mem_record_serving(
  p_run_id uuid,
  p_requester_member_id uuid,
  p_digest_ids uuid[],
  p_item_ids uuid[],
  p_withheld_count integer,
  p_budget_chars integer,
  p_used_chars integer,
  p_default_ok boolean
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
  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN  -- 입구: 서빙 기록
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
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT public.mem_record_serving(p_run_id, p_requester_member_id, p_digest_ids, p_item_ids, p_withheld_count, p_budget_chars, p_used_chars, false) $$;

-- mem_run_read_scope_valid (269)
CREATE OR REPLACE FUNCTION public.mem_run_read_scope_valid(p_run_id uuid, p_answer_channel_id uuid, p_default_ok boolean)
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
    IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok)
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

CREATE OR REPLACE FUNCTION public.mem_run_read_scope_valid(p_run_id uuid, p_answer_channel_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT public.mem_run_read_scope_valid(p_run_id, p_answer_channel_id, false) $$;

-- mem_run_read_tools_gate (301)
CREATE OR REPLACE FUNCTION public.mem_run_read_tools_gate(
  p_run_id             uuid,
  p_read_tools_enabled boolean,
  p_is_cohosted_hermes boolean,
  p_target_channel_id  uuid,
  p_default_ok boolean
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
  v_execution_mode        text;
  v_is_personal           boolean;
  v_is_local_machine      boolean;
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

  IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN
    RETURN QUERY SELECT false, false, v_req, v_answer_channel_id, 'team_memory_not_granted'::text;
    RETURN;
  END IF;

  SELECT a.classification, a.classification_status, a.owner_human_id,
         a.personal_agent, a.subscription_device_id, a.config ->> 'execution_mode'
    INTO v_classification, v_classification_status, v_owner_human_id,
         v_personal_agent, v_sub_device_id, v_execution_mode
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

  IF v_is_personal AND (v_owner_human_id IS NULL OR v_owner_human_id IS DISTINCT FROM v_req) THEN
    IF NOT (
      v_is_local_machine
      AND v_classification_status = 'classified'
      AND COALESCE((
        -- #8222 MG9: 기기 전달 허용도 판정 함수의 답을 쓴다(허용 줄 직접 읽기 0).
        SELECT v.teammate_device_delivery
          FROM public.mem_agent_memory_verdict(v_ws, v_agent_id, v_req, false, p_default_ok) v
      ), false)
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
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_run_read_tools_gate(p_run_id, p_read_tools_enabled, p_is_cohosted_hermes, p_target_channel_id, false) $$;

-- mem_tool_candidates (277)
CREATE OR REPLACE FUNCTION public.mem_tool_candidates(
  p_run_id uuid, p_answer uuid, p_agent uuid, p_enabled boolean, p_tool text,
  p_query text, p_channel uuid, p_topic uuid, p_days integer,
  p_default_ok boolean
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
        FROM public.mem_run_read_tools_gate(p_run_id, p_enabled, false, p_channel, p_default_ok) g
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
        FROM public.mem_run_read_tools_gate(p_run_id, p_enabled, false, p_channel, p_default_ok) g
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

CREATE OR REPLACE FUNCTION public.mem_tool_candidates(
  p_run_id uuid, p_answer uuid, p_agent uuid, p_enabled boolean, p_tool text,
  p_query text, p_channel uuid, p_topic uuid, p_days integer
)
RETURNS TABLE(available integer, item_ids uuid[], topic_id uuid, entry jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_tool_candidates(p_run_id, p_answer, p_agent, p_enabled, p_tool, p_query, p_channel, p_topic, p_days, false) $$;

-- mem_agent_port_gate (301)
CREATE OR REPLACE FUNCTION public.mem_agent_port_gate(
  p_job_id                      bigint,
  p_lease_owner                 uuid,
  p_token_id                    uuid,
  p_read_tools_enabled          boolean,
  p_off_server_delivery_enabled boolean,
  p_default_ok boolean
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
         a.personal_agent, a.subscription_device_id,
         a.config ->> 'execution_mode'
    INTO v_conn_id, v_conn_agent_id, v_approved_scopes, v_token_scopes,
         v_personal_owner_id, v_classification, v_classification_status, v_owner_human_id,
         v_personal_agent, v_sub_device_id,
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
         AND COALESCE((
           -- #8222 MG9: 판정 함수의 답을 쓴다. v_conn_id는 활성 연결이고 에이전트마다 하나뿐이라 함수가 보는 연결과 같다.
           SELECT v.teammate_device_delivery
             FROM public.mem_agent_memory_verdict(v_ws, v_conn_agent_id, v_req, false, p_default_ok) v
         ), false)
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
  IF NOT public.mem_run_team_memory_ok(v_run_id, p_default_ok) THEN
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
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT * FROM public.mem_agent_port_gate(p_job_id, p_lease_owner, p_token_id, p_read_tools_enabled, p_off_server_delivery_enabled, false) $$;

COMMENT ON FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean, boolean) IS
  '#8222 (ADR-0196 증보 2026-12-23 MG9) · #7382 · #7788: 바깥 연결(Agent Port) 기억 진입 함수. 301 의 판정 차례 그대로이고, 허용은 mem_agent_memory_verdict 가 답한다. momo_app 만 부른다.';

-- ── 5. 소유와 실행 권한 ───────────────────────────────────────────────────────
GRANT CREATE ON SCHEMA public TO mem_definer;
ALTER FUNCTION public.mem_agent_default_reach(uuid, uuid) OWNER TO mem_definer;
ALTER FUNCTION public.mem_agent_memory_verdict(uuid, uuid, uuid, boolean, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_run_team_memory_ok(uuid, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_run_team_memory_ok(uuid) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_candidates(uuid, bigint, integer, integer, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_gate(uuid, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_query(uuid, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_items(uuid, integer, integer, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_items_fused(uuid, integer, integer, text, text, real, real, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_topics(uuid, integer, boolean, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_run_read_scope_valid(uuid, uuid, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_run_read_tools_gate(uuid, boolean, boolean, uuid, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_tool_candidates(uuid, uuid, uuid, boolean, text, text, uuid, uuid, integer, boolean) OWNER TO mem_definer;
ALTER FUNCTION public.mem_agent_port_gate(bigint, uuid, uuid, boolean, boolean, boolean) OWNER TO mem_definer;
REVOKE CREATE ON SCHEMA public FROM mem_definer;

DO $$
DECLARE
  r text;
  f text;
  worker_only text[] := ARRAY[
    'mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer, boolean)',
    'mem_run_read_scope_valid(uuid, uuid, boolean)',
    'mem_run_read_tools_gate(uuid, boolean, boolean, uuid, boolean)',
    'mem_serve_candidates(uuid, bigint, integer, integer, boolean)',
    'mem_serve_items(uuid, integer, integer, boolean)',
    'mem_serve_items_fused(uuid, integer, integer, text, text, real, real, boolean)',
    'mem_serve_query(uuid, boolean)',
    'mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean, boolean)',
    'mem_serve_topics(uuid, integer, boolean, boolean)',
    'mem_tool_candidates(uuid, uuid, uuid, boolean, text, text, uuid, uuid, integer, boolean)'
  ];
  definer_only text[] := ARRAY[
    'mem_run_team_memory_ok(uuid, boolean)',
    'mem_serve_gate(uuid, boolean)'
  ];
BEGIN
  FOREACH f IN ARRAY worker_only || definer_only LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
                             'momo_helper_read', 'momo_memory'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
        IF r = 'momo_memory' AND f = ANY (worker_only) THEN
          EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_memory', f);
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- BEGIN workspace-agent-memory-default-lockdown (#8222; ADR-0196 증보 2026-12-23 MG9). Identical in
-- 324_mem_workspace_agent_default.sql, bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text
-- between the markers. The row decides whether agents nobody granted one by one read team memory, and the BYPASSRLS
-- roles skip RLS, so table privileges are what keeps every role but the api away from it: momo_app reads, creates and
-- updates (no DELETE), and nobody else holds anything, PUBLIC included. The one verdict function and its closed list
-- run as the caller (SECURITY INVOKER) and return no memory text; only momo_app and mem_definer may call them.
-- Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass after lands
-- the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'workspace_agent_memory_default';
  f text;
  r text;
  p text;
  allowed text[];
  runtime_roles text[] := ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ];
BEGIN
  IF to_regclass('public.' || t) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
    END LOOP;
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'mem_agent_default_reach(uuid,uuid)',
    'mem_agent_memory_verdict(uuid,uuid,uuid,boolean,boolean)',
    'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)'
  ] LOOP
    CONTINUE WHEN to_regprocedure('public.' || f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOREACH r IN ARRAY runtime_roles LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO momo_app', f);
      END IF;
      IF has_function_privilege(r, 'public.' || f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % has the wrong EXECUTE on %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END workspace-agent-memory-default-lockdown

-- ── L-9: mem_definer 전체 시그니처 110개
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
    'mem_topic_summary_work(uuid,integer,integer,integer)', 'mem_topic_unassigned(uuid,integer)',
    -- #8222: 「기본값을 쳐도 되는가」를 받는 새 서명 열둘
    'mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)',
    'mem_record_serving(uuid,uuid,uuid[],uuid[],integer,integer,integer,boolean)',
    'mem_run_read_scope_valid(uuid,uuid,boolean)',
    'mem_run_read_tools_gate(uuid,boolean,boolean,uuid,boolean)',
    'mem_serve_candidates(uuid,bigint,integer,integer,boolean)',
    'mem_serve_gate(uuid,boolean)',
    'mem_serve_items(uuid,integer,integer,boolean)',
    'mem_serve_items_fused(uuid,integer,integer,text,text,real,real,boolean)',
    'mem_serve_query(uuid,boolean)',
    'mem_serve_topic_evidence(uuid,uuid,uuid,uuid,boolean,boolean)',
    'mem_serve_topics(uuid,integer,boolean,boolean)',
    'mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer,boolean)'
  ];
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p
            WHERE p.prosecdef AND pg_get_userbyid(p.proowner) = 'mem_definer'
              AND p.oid::regprocedure::text <> ALL (allow) LOOP
    RAISE EXCEPTION 'SECURITY DEFINER function % owned by mem_definer is not in the allow-list', f;
  END LOOP;
END $$;
