-- =============================================================================
-- 205_agent_classification.sql — #6470 (ADR-0229 D1-2 · R01 · R02 · 아10,
--                                       ADR-0198 증보 3 D8, ADR-0228 D1)
--
-- 기존 에이전트 행에 개인 · 팀 분류와 「분류 보류」 상태를 담는 가산 열을 추가하고,
-- 등록 근거 표(ADR-0198 증보 3 D8)에 따라 기존 행을 공간별로 멱등 이관한다.
--
-- 추가 열(모두 기존 `agent` 테이블에 가산):
--   * classification                'personal' | 'team' | NULL(보류)
--   * classification_status         'classified' | 'pending' (DEFAULT 'pending')
--   * classification_source         분류 근거 닫힌 목록(확정 행에만 non-NULL)
--   * classification_pending_reason 보류 사유 닫힌 목록(보류 행에만 선택 기록)
--   * registered_by_member_id       새 등록 시 등록한 사람(member.id)
--   * co_managing_owner_id          팀 에이전트를 함께 관리하는 주인(team 행에만)
--   * classified_at                 분류 확정 시각(확정 행에만 non-NULL)
--
-- 불변식:
--   * `agent`는 001_init.sql의 테넌트 테이블이며 ENABLE + FORCE RLS와
--     `ws_isolation` 정책을 그대로 유지한다(정책 지문 · NON_TENANT_TABLES 무변경).
--   * `schema_v0.sql`과 기존 migration 001..204는 고치지 않는다.
--   * `agent_owner_only_final_guard`(089/117)가 감시하는 열(invocation_scope,
--     owner_human_id, subscription_harness, uses_owner_key)은 수정하지 않는다.
--   * 주인 불명(owner_human_id IS NULL) 행은 CHECK와 백필 모두에서 personal이
--     될 수 없다. 근거가 비거나 어긋난 행은 classification=NULL,
--     classification_status='pending', co_managing_owner_id=NULL로 보존한다.
--   * 멤버 · 연결 · 옛 글 · DM · 일감 번호와 기존 호출 제한(invocation_scope)은
--     건드리지 않는다.
--   * 멱등: 같은 백필을 두 번 실행해도 둘째 실행이 바꾸는 행은 0개다.
-- =============================================================================

ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS classification text,
  ADD COLUMN IF NOT EXISTS classification_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS classification_source text,
  ADD COLUMN IF NOT EXISTS classification_pending_reason text,
  ADD COLUMN IF NOT EXISTS registered_by_member_id uuid REFERENCES member(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS co_managing_owner_id uuid REFERENCES member(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS classified_at timestamptz;

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_ck CHECK (
    classification IS NULL OR classification IN ('personal', 'team')
  );

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_status_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_status_ck CHECK (
    classification_status IN ('classified', 'pending')
  );

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_source_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_source_ck CHECK (
    classification_source IS NULL OR classification_source IN (
      'self_registration',
      'team_registration',
      'assigned_key_registration',
      'legacy_personal_alias',
      'legacy_assigned_key',
      'legacy_owner_subscription',
      'legacy_team_registration',
      'legacy_cohosted_hermes',
      'legacy_team_hosted'
    )
  );

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_pending_reason_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_pending_reason_ck CHECK (
    classification_pending_reason IS NULL OR classification_pending_reason IN (
      'missing_evidence',
      'missing_owner',
      'owner_mismatch',
      'proxy_registration',
      'conflicting_signals',
      'non_admin_team_evidence'
    )
  );

-- 확정(classified) ⇔ classification · classification_source · classified_at 모두 존재,
-- 보류 사유 없음. 보류(pending) ⇔ classification · classification_source ·
-- co_managing_owner_id · classified_at 모두 NULL.
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_shape_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_shape_ck CHECK (
    (
      classification_status = 'classified'
      AND classification IS NOT NULL
      AND classification_source IS NOT NULL
      AND classification_pending_reason IS NULL
      AND classified_at IS NOT NULL
    )
    OR (
      classification_status = 'pending'
      AND classification IS NULL
      AND classification_source IS NULL
      AND co_managing_owner_id IS NULL
      AND classified_at IS NULL
    )
  );

-- 함께 관리하는 주인은 팀 에이전트에만 존재한다.
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_co_managing_owner_team_only_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_co_managing_owner_team_only_ck CHECK (
    co_managing_owner_id IS NULL OR classification = 'team'
  );

-- 주인 불명 행은 개인으로 분류할 수 없다.
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_personal_requires_owner_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_personal_requires_owner_ck CHECK (
    classification IS DISTINCT FROM 'personal' OR owner_human_id IS NOT NULL
  );

CREATE INDEX IF NOT EXISTS agent_ws_classification_idx
  ON agent (workspace_id, classification_status, classification);

COMMENT ON COLUMN agent.classification IS
  '#6470 ADR-0229 D1-2 · ADR-0198 증보 3 D8: 등록 근거로 정해진 소유 분류(personal | team). 분류 보류 중에는 NULL. 호출 범위(invocation_scope)나 구독 로그인 유무로 계산하지 않는다.';
COMMENT ON COLUMN agent.classification_status IS
  '#6470 ADR-0198 증보 3 D8: classified(분류 확정) | pending(분류 보류). 근거가 비거나 어긋난 행은 pending으로 남으며 새 소유권 행사 · 호출 확대 · 개인 비용 실행을 멈춘다.';
COMMENT ON COLUMN agent.classification_source IS
  '#6470 ADR-0198 증보 3 D8: 분류를 정한 등록 · 이관 근거 닫힌 값.';
COMMENT ON COLUMN agent.classification_pending_reason IS
  '#6470 ADR-0198 증보 3 D8: 분류 보류 사유 닫힌 값(pending 행에만 기록).';
COMMENT ON COLUMN agent.registered_by_member_id IS
  '#6470 ADR-0229 R01 · R02: 새 등록 시 에이전트를 등록한 사람(member.id).';
COMMENT ON COLUMN agent.co_managing_owner_id IS
  '#6470 ADR-0198 증보 3 D8: 팀 에이전트를 함께 관리하는 주인(member.id, team 행에만 허용).';
COMMENT ON COLUMN agent.classified_at IS
  '#6470: 분류가 확정된 시각. 보류 행은 NULL.';

-- 같은 공간의 사람(kind='human')만 registered_by_member_id · co_managing_owner_id에
-- 적을 수 있다. ON DELETE SET NULL로 NULL이 되는 갱신은 막지 않는다.
CREATE OR REPLACE FUNCTION agent_classification_people_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.registered_by_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.registered_by_member_id
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'agent registered_by_member_id must be a human in the same workspace (ADR-0229 R01/R02)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.co_managing_owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.co_managing_owner_id
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'agent co_managing_owner_id must be a human in the same workspace (ADR-0198 D8)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_classification_people_guard ON agent;
CREATE TRIGGER agent_classification_people_guard
  BEFORE INSERT OR UPDATE OF registered_by_member_id, co_managing_owner_id ON agent
  FOR EACH ROW EXECUTE FUNCTION agent_classification_people_guard();

-- =============================================================================
-- 기존 행의 공간별 멱등 이관 (ADR-0198 증보 3 D8)
--
-- 백필 본문을 SECURITY INVOKER + 고정 search_path 함수
-- `public.backfill_workspace_agent_classifications(uuid)` 한 곳에 두고,
-- 이 파일의 DO 블록과 격리 PG 시험이 같은 함수를 부른다.
-- 호출자는 트랜잭션 안에 `app.workspace_id = p_workspace_id`를 미리 설정해야
-- 하며, FORCE RLS 아래에서 자기 공간 행만 읽고 갱신한다.
-- 이미 classified인 행은 건드리지 않으며, pending 행도 사유가 같으면
-- UPDATE하지 않으므로 재실행 시 변경 행은 0개다.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.backfill_workspace_agent_classifications(p_workspace_id uuid)
RETURNS TABLE (newly_classified bigint, pending_marked bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_classified bigint := 0;
  v_pending    bigint := 0;
BEGIN
  IF pg_catalog.current_setting('app.workspace_id', true) IS DISTINCT FROM p_workspace_id::text THEN
    RAISE EXCEPTION
      'backfill_workspace_agent_classifications requires app.workspace_id = %',
      p_workspace_id
      USING ERRCODE = '42501';
  END IF;

  WITH evidence AS (
      SELECT
        a.member_id,
        a.workspace_id,
        a.invocation_scope,
        a.subscription_harness,
        a.personal_agent,
        a.uses_owner_key,
        (a.subscription_retired_at IS NOT NULL) AS subscription_retired,
        a.owner_human_id,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.member om
             WHERE om.workspace_id = a.workspace_id
               AND om.id = a.owner_human_id
               AND om.kind = 'human'
          )
        ) AS owner_is_workspace_human,
        a.registered_by_member_id,
        (
          a.registered_by_member_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.workspace_membership wm
             WHERE wm.workspace_id = a.workspace_id
               AND wm.member_id = a.registered_by_member_id
               AND wm.role IN ('owner', 'admin')
          )
        ) AS registered_by_is_admin,
        COALESCE(a.config->>'execution_mode', '') AS execution_mode,
        COALESCE(a.config->'team_ai' = 'true'::jsonb, false) AS is_team_ai,
        a.base_url,
        EXISTS (
          SELECT 1 FROM public.agent_provider_pin p
           WHERE p.workspace_id = a.workspace_id
             AND p.agent_member_id = a.member_id
             AND p.kind = 'operator_env'
        ) AS has_operator_env_pin,
        EXISTS (
          SELECT 1 FROM public.agent_provider_pin p
           WHERE p.workspace_id = a.workspace_id
             AND p.agent_member_id = a.member_id
             AND p.kind = 'team_link'
        ) AS has_team_link_pin,
        EXISTS (
          SELECT 1 FROM public.agent_card_registration acr
           WHERE acr.workspace_id = a.workspace_id
             AND acr.agent_member_id = a.member_id
             AND acr.status = 'confirmed'
        ) AS has_confirmed_card,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.personal_provider_link ppl
             WHERE ppl.workspace_id = a.workspace_id
               AND ppl.owner_member_id = a.owner_human_id
          )
        ) AS has_matching_personal_key_for_owner,
        EXISTS (
          SELECT 1 FROM public.audit_log al
           WHERE al.workspace_id = a.workspace_id
             AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
             AND al.action = 'agent.created'
             AND al.detail ? 'personal_link_id'
             AND COALESCE(al.detail->>'personal_link_id', '') <> ''
             AND NOT EXISTS (
               SELECT 1 FROM public.personal_provider_link ppl
                WHERE ppl.workspace_id = a.workspace_id
                  AND ppl.id::text = al.detail->>'personal_link_id'
                  AND ppl.owner_member_id = a.owner_human_id
             )
        ) AS has_mismatched_recorded_personal_link,
        (
          SELECT count(*) FROM public.hosted_agent_connection hc
           WHERE hc.workspace_id = a.workspace_id
             AND hc.agent_member_id = a.member_id
        ) AS hosted_connection_count,
        COALESCE((
          SELECT EXISTS (
            SELECT 1 FROM public.workspace_membership wm
             WHERE wm.workspace_id = a.workspace_id
               AND wm.member_id = hc.created_by
               AND wm.role IN ('owner', 'admin')
          )
            FROM public.hosted_agent_connection hc
           WHERE hc.workspace_id = a.workspace_id
             AND hc.agent_member_id = a.member_id
           ORDER BY hc.created_at ASC, hc.id ASC
           LIMIT 1
        ), false) AS earliest_hosted_creator_is_admin,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.hosted_agent_connection hc
             WHERE hc.workspace_id = a.workspace_id
               AND hc.agent_member_id = a.member_id
               AND hc.created_by IS DISTINCT FROM a.owner_human_id
          )
        ) AS any_hosted_created_by_non_owner,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.hosted_agent_connection hc
             WHERE hc.workspace_id = a.workspace_id
               AND hc.agent_member_id = a.member_id
               AND hc.confirmed_by IS NOT NULL
               AND hc.confirmed_by IS DISTINCT FROM a.owner_human_id
          )
        ) AS any_hosted_confirmed_by_non_owner,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.audit_log al
             WHERE al.workspace_id = a.workspace_id
               AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
               AND al.action IN (
                 'personal_agent.enabled',
                 'personal_agent.converted',
                 'subscription_agent.registered',
                 'hosted_agent.connection.created',
                 'agent.created'
               )
               AND al.actor_member_id = a.owner_human_id
          )
        ) AS has_self_personal_audit,
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.audit_log al
             WHERE al.workspace_id = a.workspace_id
               AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
               AND al.action IN (
                 'personal_agent.enabled',
                 'personal_agent.converted',
                 'subscription_agent.registered',
                 'hosted_agent.connection.created',
                 'agent.created'
               )
               AND al.actor_member_id IS NOT NULL
               AND al.actor_member_id IS DISTINCT FROM a.owner_human_id
          )
        ) AS has_proxy_registration_audit,
        EXISTS (
          SELECT 1 FROM public.audit_log al
            JOIN public.workspace_membership wm
              ON wm.workspace_id = a.workspace_id
             AND wm.member_id = al.actor_member_id
             AND wm.role IN ('owner', 'admin')
           WHERE al.workspace_id = a.workspace_id
             AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
             AND al.action = 'agent.created'
             AND COALESCE(al.detail->>'brain', '') <> 'owner_key'
             AND COALESCE(al.detail->>'classification', '') <> 'personal'
        ) AS has_admin_team_create_audit,
        EXISTS (
          SELECT 1 FROM public.audit_log al
           WHERE al.workspace_id = a.workspace_id
             AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
             AND al.action = 'agent.created'
             AND al.actor_member_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM public.workspace_membership wm
                WHERE wm.workspace_id = a.workspace_id
                  AND wm.member_id = al.actor_member_id
                  AND wm.role IN ('owner', 'admin')
             )
        ) AS has_non_admin_create_audit
      FROM public.agent a
     WHERE a.workspace_id = p_workspace_id
       AND a.classification_status = 'pending'
    ),
    verdicts AS (
      SELECT
        e.member_id,
        e.workspace_id,
        CASE
          -- 0. 충돌 신호 / 잘못된 주인
          WHEN (e.personal_agent AND e.uses_owner_key)
            OR ((e.personal_agent OR e.uses_owner_key OR e.subscription_harness IS NOT NULL)
                AND e.invocation_scope <> 'owner_only')
            OR (e.invocation_scope = 'owner_only' AND NOT e.uses_owner_key AND e.subscription_harness IS NULL)
            OR (e.uses_owner_key AND e.subscription_harness IS NOT NULL)
            THEN 'pending'
          WHEN e.owner_human_id IS NOT NULL AND NOT e.owner_is_workspace_human
            THEN 'pending'
          -- 1. 개인 계열 (owner_only)
          WHEN e.invocation_scope = 'owner_only' THEN
            CASE
              WHEN e.owner_human_id IS NULL OR NOT e.owner_is_workspace_human THEN 'pending'
              -- ① 내 컴퓨터 별칭
              WHEN e.personal_agent THEN
                CASE
                  WHEN e.subscription_harness IS NULL OR e.subscription_retired THEN 'pending'
                  WHEN (e.registered_by_member_id IS NOT NULL
                        AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                    OR (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                    THEN 'pending'
                  ELSE 'classified'
                END
              -- ② 종전 배정 키
              WHEN e.uses_owner_key THEN
                CASE
                  WHEN e.has_mismatched_recorded_personal_link
                    OR NOT e.has_matching_personal_key_for_owner
                    THEN 'pending'
                  ELSE 'classified'
                END
              -- ③ 주인 전용 구독
              WHEN e.subscription_harness IS NOT NULL THEN
                CASE
                  WHEN (e.registered_by_member_id IS NOT NULL
                        AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                    OR e.any_hosted_created_by_non_owner
                    OR e.any_hosted_confirmed_by_non_owner
                    OR (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                    THEN 'pending'
                  WHEN (e.hosted_connection_count > 0 AND NOT e.any_hosted_created_by_non_owner)
                    OR e.has_self_personal_audit
                    OR e.registered_by_member_id = e.owner_human_id
                    THEN 'classified'
                  ELSE 'pending'
                END
              ELSE 'pending'
            END
          -- 2. 팀 계열 (workspace)
          WHEN e.invocation_scope = 'workspace' THEN
            CASE
              -- ④ 같은 서버의 공동 Hermes
              WHEN (e.has_operator_env_pin OR e.base_url = 'https://cohosted-agent.invalid/v1')
                AND e.execution_mode <> 'hosted_dial_in'
                AND e.hosted_connection_count = 0 THEN
                CASE
                  WHEN e.has_non_admin_create_audit AND NOT e.has_admin_team_create_audit
                    THEN 'pending'
                  ELSE 'classified'
                END
              -- ⑤ 관리자가 팀용으로 만든 바깥 연결
              WHEN e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0 THEN
                CASE
                  WHEN e.hosted_connection_count = 0 THEN 'pending'
                  WHEN NOT e.earliest_hosted_creator_is_admin THEN 'pending'
                  ELSE 'classified'
                END
              -- ⑥ 기존 팀 등록
              WHEN e.has_admin_team_create_audit
                OR e.is_team_ai
                OR e.has_team_link_pin
                OR e.has_confirmed_card
                OR e.registered_by_is_admin
                THEN 'classified'
              ELSE 'pending'
            END
          ELSE 'pending'
        END AS next_status,
        CASE
          WHEN (e.personal_agent AND e.uses_owner_key)
            OR ((e.personal_agent OR e.uses_owner_key OR e.subscription_harness IS NOT NULL)
                AND e.invocation_scope <> 'owner_only')
            OR (e.invocation_scope = 'owner_only' AND NOT e.uses_owner_key AND e.subscription_harness IS NULL)
            OR (e.uses_owner_key AND e.subscription_harness IS NOT NULL)
            OR (e.owner_human_id IS NOT NULL AND NOT e.owner_is_workspace_human)
            THEN NULL
          WHEN e.invocation_scope = 'owner_only' THEN
            CASE
              WHEN e.owner_human_id IS NULL OR NOT e.owner_is_workspace_human THEN NULL
              WHEN e.personal_agent
                AND e.subscription_harness IS NOT NULL
                AND NOT e.subscription_retired
                AND NOT (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                AND NOT (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                THEN 'personal'
              WHEN e.uses_owner_key
                AND NOT e.has_mismatched_recorded_personal_link
                AND e.has_matching_personal_key_for_owner
                THEN 'personal'
              WHEN e.subscription_harness IS NOT NULL
                AND NOT e.personal_agent
                AND NOT e.uses_owner_key
                AND NOT (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                AND NOT e.any_hosted_created_by_non_owner
                AND NOT e.any_hosted_confirmed_by_non_owner
                AND NOT (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                AND ((e.hosted_connection_count > 0 AND NOT e.any_hosted_created_by_non_owner)
                     OR e.has_self_personal_audit
                     OR e.registered_by_member_id = e.owner_human_id)
                THEN 'personal'
              ELSE NULL
            END
          WHEN e.invocation_scope = 'workspace' THEN
            CASE
              WHEN (e.has_operator_env_pin OR e.base_url = 'https://cohosted-agent.invalid/v1')
                AND e.execution_mode <> 'hosted_dial_in'
                AND e.hosted_connection_count = 0
                AND NOT (e.has_non_admin_create_audit AND NOT e.has_admin_team_create_audit)
                THEN 'team'
              WHEN (e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0)
                AND e.hosted_connection_count > 0
                AND e.earliest_hosted_creator_is_admin
                THEN 'team'
              WHEN NOT (e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0)
                AND (e.has_admin_team_create_audit
                     OR e.is_team_ai
                     OR e.has_team_link_pin
                     OR e.has_confirmed_card
                     OR e.registered_by_is_admin)
                THEN 'team'
              ELSE NULL
            END
          ELSE NULL
        END AS next_classification,
        CASE
          WHEN (e.personal_agent AND e.uses_owner_key)
            OR ((e.personal_agent OR e.uses_owner_key OR e.subscription_harness IS NOT NULL)
                AND e.invocation_scope <> 'owner_only')
            OR (e.invocation_scope = 'owner_only' AND NOT e.uses_owner_key AND e.subscription_harness IS NULL)
            OR (e.uses_owner_key AND e.subscription_harness IS NOT NULL)
            OR (e.owner_human_id IS NOT NULL AND NOT e.owner_is_workspace_human)
            THEN NULL
          WHEN e.invocation_scope = 'owner_only' THEN
            CASE
              WHEN e.owner_human_id IS NULL OR NOT e.owner_is_workspace_human THEN NULL
              WHEN e.personal_agent
                AND e.subscription_harness IS NOT NULL
                AND NOT e.subscription_retired
                AND NOT (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                AND NOT (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                THEN 'legacy_personal_alias'
              WHEN e.uses_owner_key
                AND NOT e.has_mismatched_recorded_personal_link
                AND e.has_matching_personal_key_for_owner
                THEN 'legacy_assigned_key'
              WHEN e.subscription_harness IS NOT NULL
                AND NOT e.personal_agent
                AND NOT e.uses_owner_key
                AND NOT (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                AND NOT e.any_hosted_created_by_non_owner
                AND NOT e.any_hosted_confirmed_by_non_owner
                AND NOT (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                AND ((e.hosted_connection_count > 0 AND NOT e.any_hosted_created_by_non_owner)
                     OR e.has_self_personal_audit
                     OR e.registered_by_member_id = e.owner_human_id)
                THEN 'legacy_owner_subscription'
              ELSE NULL
            END
          WHEN e.invocation_scope = 'workspace' THEN
            CASE
              WHEN (e.has_operator_env_pin OR e.base_url = 'https://cohosted-agent.invalid/v1')
                AND e.execution_mode <> 'hosted_dial_in'
                AND e.hosted_connection_count = 0
                AND NOT (e.has_non_admin_create_audit AND NOT e.has_admin_team_create_audit)
                THEN 'legacy_cohosted_hermes'
              WHEN (e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0)
                AND e.hosted_connection_count > 0
                AND e.earliest_hosted_creator_is_admin
                THEN 'legacy_team_hosted'
              WHEN NOT (e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0)
                AND (e.has_admin_team_create_audit
                     OR e.is_team_ai
                     OR e.has_team_link_pin
                     OR e.has_confirmed_card
                     OR e.registered_by_is_admin)
                THEN 'legacy_team_registration'
              ELSE NULL
            END
          ELSE NULL
        END AS next_source,
        CASE
          WHEN (e.personal_agent AND e.uses_owner_key)
            OR ((e.personal_agent OR e.uses_owner_key OR e.subscription_harness IS NOT NULL)
                AND e.invocation_scope <> 'owner_only')
            OR (e.invocation_scope = 'owner_only' AND NOT e.uses_owner_key AND e.subscription_harness IS NULL)
            OR (e.uses_owner_key AND e.subscription_harness IS NOT NULL)
            THEN 'conflicting_signals'
          WHEN e.owner_human_id IS NOT NULL AND NOT e.owner_is_workspace_human
            THEN 'owner_mismatch'
          WHEN e.invocation_scope = 'owner_only' THEN
            CASE
              WHEN e.owner_human_id IS NULL OR NOT e.owner_is_workspace_human THEN 'missing_owner'
              WHEN e.personal_agent THEN
                CASE
                  WHEN e.subscription_harness IS NULL OR e.subscription_retired THEN 'conflicting_signals'
                  WHEN (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                    OR (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                    THEN 'proxy_registration'
                  ELSE NULL
                END
              WHEN e.uses_owner_key THEN
                CASE
                  WHEN e.has_mismatched_recorded_personal_link OR NOT e.has_matching_personal_key_for_owner
                    THEN 'owner_mismatch'
                  ELSE NULL
                END
              WHEN e.subscription_harness IS NOT NULL THEN
                CASE
                  WHEN (e.registered_by_member_id IS NOT NULL AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                    OR e.any_hosted_created_by_non_owner
                    OR e.any_hosted_confirmed_by_non_owner
                    OR (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                    THEN 'proxy_registration'
                  WHEN (e.hosted_connection_count > 0 AND NOT e.any_hosted_created_by_non_owner)
                    OR e.has_self_personal_audit
                    OR e.registered_by_member_id = e.owner_human_id
                    THEN NULL
                  ELSE 'missing_evidence'
                END
              ELSE 'conflicting_signals'
            END
          WHEN e.invocation_scope = 'workspace' THEN
            CASE
              WHEN (e.has_operator_env_pin OR e.base_url = 'https://cohosted-agent.invalid/v1')
                AND e.execution_mode <> 'hosted_dial_in'
                AND e.hosted_connection_count = 0 THEN
                CASE
                  WHEN e.has_non_admin_create_audit AND NOT e.has_admin_team_create_audit
                    THEN 'non_admin_team_evidence'
                  ELSE NULL
                END
              WHEN e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0 THEN
                CASE
                  WHEN e.hosted_connection_count = 0 THEN 'missing_evidence'
                  WHEN NOT e.earliest_hosted_creator_is_admin THEN 'non_admin_team_evidence'
                  ELSE NULL
                END
              WHEN e.has_admin_team_create_audit
                OR e.is_team_ai
                OR e.has_team_link_pin
                OR e.has_confirmed_card
                OR e.registered_by_is_admin
                THEN NULL
              WHEN e.has_non_admin_create_audit
                THEN 'non_admin_team_evidence'
              ELSE 'missing_evidence'
            END
          ELSE 'conflicting_signals'
        END AS next_pending_reason,
        CASE
          WHEN e.invocation_scope = 'workspace' AND e.owner_is_workspace_human
            THEN e.owner_human_id
          ELSE NULL
        END AS team_co_managing_owner_id
      FROM evidence e
    ),
    updated_classified AS (
      UPDATE public.agent a
         SET classification = v.next_classification,
             classification_status = 'classified',
             classification_source = v.next_source,
             classification_pending_reason = NULL,
             co_managing_owner_id = CASE
               WHEN v.next_classification = 'team' THEN v.team_co_managing_owner_id
               ELSE NULL
             END,
             classified_at = now()
        FROM verdicts v
       WHERE a.workspace_id = p_workspace_id
         AND a.member_id = v.member_id
         AND v.next_status = 'classified'
         AND a.classification_status = 'pending'
      RETURNING 1
    ),
    updated_pending AS (
      UPDATE public.agent a
         SET classification_pending_reason = v.next_pending_reason
        FROM verdicts v
       WHERE a.workspace_id = p_workspace_id
         AND a.member_id = v.member_id
         AND v.next_status = 'pending'
         AND a.classification_status = 'pending'
         AND a.classification_pending_reason IS DISTINCT FROM v.next_pending_reason
      RETURNING 1
    )
    SELECT
      (SELECT count(*) FROM updated_classified),
      (SELECT count(*) FROM updated_pending)
      INTO v_classified, v_pending;

  newly_classified := v_classified;
  pending_marked := v_pending;
  RETURN NEXT;
END $$;

-- 공간 목록 읽기 자리만 row_security=off(186 표준): 행 보안을 우회하지 못하는
-- 역할에서는 FORCE RLS로 인해 조용히 0개로 끝나지 않고 오류로 멈춘다.
-- 각 공간 행 처리는 원래 row_security 설정 아래에서 공간마다 app.workspace_id를
-- 설정하고 위 함수를 부른다.
DO $$
DECLARE
  v_prior_rls     text := pg_catalog.current_setting('row_security');
  v_prior_ws      text := pg_catalog.current_setting('app.workspace_id', true);
  v_workspace_ids uuid[];
  v_ws_id         uuid;
  v_total_ws      bigint := 0;
  v_classified    bigint := 0;
  v_pending       bigint := 0;
  v_step_rows     bigint := 0;
  v_step_pend     bigint := 0;
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT COALESCE(pg_catalog.array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_workspace_ids
    FROM public.workspace w;
  PERFORM pg_catalog.set_config('row_security', v_prior_rls, true);

  IF pg_catalog.cardinality(v_workspace_ids) > 0 THEN
    FOREACH v_ws_id IN ARRAY v_workspace_ids LOOP
      v_total_ws := v_total_ws + 1;
      PERFORM pg_catalog.set_config('app.workspace_id', v_ws_id::text, true);
      SELECT b.newly_classified, b.pending_marked
        INTO v_step_rows, v_step_pend
        FROM public.backfill_workspace_agent_classifications(v_ws_id) AS b;
      v_classified := v_classified + v_step_rows;
      v_pending := v_pending + v_step_pend;
    END LOOP;
  END IF;

  IF v_prior_ws IS NOT NULL AND v_prior_ws <> '' THEN
    PERFORM pg_catalog.set_config('app.workspace_id', v_prior_ws, true);
  END IF;

  RAISE NOTICE '205 agent classification backfill: workspaces=% newly_classified=% pending_marked=%',
    v_total_ws, v_classified, v_pending;
END $$;
