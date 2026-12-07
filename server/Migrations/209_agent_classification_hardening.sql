-- =============================================================================
-- #6521: 에이전트 분류 이관 후속 잠금 (ADR-0229 D1-2 · R01 · R02, ADR-0198 증보 3 D8)
--
-- 209_agent_classification_hardening.sql
--
-- 하는 일:
-- 1. `agent_classification_people_guard()` 트리거를 좁혀 `registered_by_member_id`와
--    `co_managing_owner_id`를 새로 적거나 바꿀 때 같은 공간의 「활성 · 비삭제 · 비게스트 · 사람」
--    (`member.kind = 'human' AND status = 'active' AND deleted_at IS NULL` +
--    `workspace_membership.role <> 'guest'`)만 허용한다.
-- 2. `public.backfill_workspace_agent_classifications(uuid)`가 팀 에이전트의
--    `co_managing_owner_id`를 채울 때도 활성 · 비삭제 · 비게스트 · 사람만 복사한다.
--    (참고: `has_matching_personal_key_for_owner`의 "주인에게 개인 키가 하나라도 있다" 판정은
--    키를 에이전트에 따로 묶는 후속 칸에서 다시 검토한다.)
-- 3. 이미 `team`으로 분류된 행 중 `co_managing_owner_id`가 정지 · 탈퇴 · 게스트 · 비사람을
--    가리키는 행이 있으면 공간별 `app.workspace_id` 아래에서 NULL로 정리한다.
-- 4. `public.backfill_workspace_agent_classifications(uuid)`의 PUBLIC EXECUTE 권한을 회수하고,
--    RLS 적용 역할(`momo_app`)과 함수 소유자만 실행할 수 있게 잠근다.
--    (`infra/rust/sql/bootstrap_roles.sql` · `bootstrap_runtime_roles.sql`과 동일한 블록)
-- =============================================================================

-- 1. 쓰기 시점 사람 자격 가드 좁히기 (활성 · 비삭제 · 비게스트 · 사람)
CREATE OR REPLACE FUNCTION agent_classification_people_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.registered_by_member_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.registered_by_member_id IS DISTINCT FROM OLD.registered_by_member_id)
     AND NOT EXISTS (
       SELECT 1
         FROM public.member m
         JOIN public.workspace_membership wm
           ON wm.workspace_id = m.workspace_id
          AND wm.member_id = m.id
        WHERE m.workspace_id = NEW.workspace_id
          AND m.id = NEW.registered_by_member_id
          AND m.kind = 'human'
          AND m.status = 'active'
          AND m.deleted_at IS NULL
          AND wm.role <> 'guest'
     ) THEN
    RAISE EXCEPTION 'agent registered_by_member_id must be an active non-guest human in the same workspace (ADR-0229 R01/R02)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.co_managing_owner_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.co_managing_owner_id IS DISTINCT FROM OLD.co_managing_owner_id)
     AND NOT EXISTS (
       SELECT 1
         FROM public.member m
         JOIN public.workspace_membership wm
           ON wm.workspace_id = m.workspace_id
          AND wm.member_id = m.id
        WHERE m.workspace_id = NEW.workspace_id
          AND m.id = NEW.co_managing_owner_id
          AND m.kind = 'human'
          AND m.status = 'active'
          AND m.deleted_at IS NULL
          AND wm.role <> 'guest'
     ) THEN
    RAISE EXCEPTION 'agent co_managing_owner_id must be an active non-guest human in the same workspace (ADR-0198 D8)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

-- 2. 백필 함수: 팀 행의 co_managing_owner_id를 활성 · 비삭제 · 비게스트 · 사람으로 좁힘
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
        (
          a.owner_human_id IS NOT NULL
          AND EXISTS (
            SELECT 1
              FROM public.member om
              JOIN public.workspace_membership owm
                ON owm.workspace_id = om.workspace_id
               AND owm.member_id = om.id
             WHERE om.workspace_id = a.workspace_id
               AND om.id = a.owner_human_id
               AND om.kind = 'human'
               AND om.status = 'active'
               AND om.deleted_at IS NULL
               AND owm.role <> 'guest'
          )
        ) AS owner_is_active_non_guest_human,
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
        -- 참고(#6521): 키를 에이전트에 따로 묶는 후속 칸에서 주인 단위 키 존재 판정을 재검토한다.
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
          WHEN (e.personal_agent AND e.uses_owner_key)
            OR ((e.personal_agent OR e.uses_owner_key OR e.subscription_harness IS NOT NULL)
                AND e.invocation_scope <> 'owner_only')
            OR (e.invocation_scope = 'owner_only' AND NOT e.uses_owner_key AND e.subscription_harness IS NULL)
            OR (e.uses_owner_key AND e.subscription_harness IS NOT NULL)
            THEN 'pending'
          WHEN e.owner_human_id IS NOT NULL AND NOT e.owner_is_workspace_human
            THEN 'pending'
          WHEN e.invocation_scope = 'owner_only' THEN
            CASE
              WHEN e.owner_human_id IS NULL OR NOT e.owner_is_workspace_human THEN 'pending'
              WHEN e.personal_agent THEN
                CASE
                  WHEN e.subscription_harness IS NULL OR e.subscription_retired THEN 'pending'
                  WHEN (e.registered_by_member_id IS NOT NULL
                        AND e.registered_by_member_id IS DISTINCT FROM e.owner_human_id)
                    OR (e.has_proxy_registration_audit AND NOT e.has_self_personal_audit)
                    THEN 'pending'
                  ELSE 'classified'
                END
              WHEN e.uses_owner_key THEN
                CASE
                  WHEN e.has_mismatched_recorded_personal_link
                    OR NOT e.has_matching_personal_key_for_owner
                    THEN 'pending'
                  ELSE 'classified'
                END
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
          WHEN e.invocation_scope = 'workspace' THEN
            CASE
              WHEN (e.has_operator_env_pin OR e.base_url = 'https://cohosted-agent.invalid/v1')
                AND e.execution_mode <> 'hosted_dial_in'
                AND e.hosted_connection_count = 0 THEN
                CASE
                  WHEN e.has_non_admin_create_audit AND NOT e.has_admin_team_create_audit
                    THEN 'pending'
                  ELSE 'classified'
                END
              WHEN e.execution_mode = 'hosted_dial_in' OR e.hosted_connection_count > 0 THEN
                CASE
                  WHEN e.hosted_connection_count = 0 THEN 'pending'
                  WHEN NOT e.earliest_hosted_creator_is_admin THEN 'pending'
                  ELSE 'classified'
                END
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
          WHEN e.invocation_scope = 'workspace' AND e.owner_is_active_non_guest_human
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

-- 3. 이미 team으로 분류된 행 중 자격을 잃은 co_managing_owner_id 정리 (멱등)
DO $$
DECLARE
  v_ws_ids uuid[];
  v_ws_id  uuid;
  v_prev_ws text := pg_catalog.current_setting('app.workspace_id', true);
  v_prev_rls text := pg_catalog.current_setting('row_security', true);
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT COALESCE(array_agg(w.id ORDER BY w.created_at ASC, w.id ASC), ARRAY[]::uuid[])
    INTO v_ws_ids
    FROM public.workspace w;
  PERFORM pg_catalog.set_config('row_security', COALESCE(v_prev_rls, 'on'), true);

  FOREACH v_ws_id IN ARRAY v_ws_ids LOOP
    PERFORM pg_catalog.set_config('app.workspace_id', v_ws_id::text, true);
    UPDATE public.agent a
       SET co_managing_owner_id = NULL
     WHERE a.workspace_id = v_ws_id
       AND a.co_managing_owner_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.member m
           JOIN public.workspace_membership wm
             ON wm.workspace_id = m.workspace_id
            AND wm.member_id = m.id
          WHERE m.workspace_id = a.workspace_id
            AND m.id = a.co_managing_owner_id
            AND m.kind = 'human'
            AND m.status = 'active'
            AND m.deleted_at IS NULL
            AND wm.role <> 'guest'
       );
  END LOOP;

  PERFORM pg_catalog.set_config('app.workspace_id', COALESCE(v_prev_ws, ''), true);
END $$;

-- 4. 백필 함수 실행 권한 잠금 (PUBLIC 회수)
-- BEGIN agent-classification-backfill-lockdown (#6521; ADR-0229 D1-2 · ADR-0198 증보 3 D8).
-- Identical in the follow-up migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Revokes PUBLIC EXECUTE on
-- public.backfill_workspace_agent_classifications(uuid) and keeps EXECUTE closed to the
-- RLS-bound application role (momo_app) and the function owner; all BYPASSRLS runtime roles
-- and SET ROLE targets hold no EXECUTE privilege.
DO $$
DECLARE
  r text;
  f text := 'public.backfill_workspace_agent_classifications(uuid)';
BEGIN
  IF to_regprocedure(f) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
  END IF;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
    END IF;
    IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
    END IF;
  END LOOP;
END $$;
-- END agent-classification-backfill-lockdown
