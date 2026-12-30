-- #8120 / ADR-0196 MG5–10. No default or grant backfill. Reuse the tenant-bound,
-- immutable rollout clock (253) and the same notifier column ACL.
SET LOCAL lock_timeout = '5s';

-- Old rollout recipients get a fresh thirty days, even on a long-running installation.
ALTER TABLE public.agent_team_memory_rollout
  ADD COLUMN IF NOT EXISTS ask_started_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.agent_team_memory_notification
  DROP CONSTRAINT IF EXISTS agent_team_memory_notification_kind_ck,
  DROP CONSTRAINT IF EXISTS agent_team_memory_notification_kind_shape_ck,
  ADD CONSTRAINT agent_team_memory_notification_kind_shape_ck CHECK (
    (kind IN ('rollout_required', 'agent_default_ask') AND agent_member_id IS NULL AND actor_member_id IS NULL)
    OR (kind = 'teammate_call_enabled' AND agent_member_id IS NOT NULL AND actor_member_id IS NOT NULL)
    OR (kind = 'agent_default_reading' AND agent_member_id IS NOT NULL)
  );

CREATE OR REPLACE FUNCTION public.agent_memory_ask_open(ws uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
  -- A pre-MG7 marker can predate the first agent. Keep the earliest arrival
  -- even if that agent leaves later: a second arrival must not restart the clock.
  WITH ask AS (
    SELECT greatest(r.ask_started_at, min(a.created_at)) AS ask_started_at
      FROM public.agent_team_memory_rollout r
      JOIN public.agent a ON a.workspace_id = r.workspace_id
      JOIN public.member m ON m.workspace_id = r.workspace_id AND m.id = a.member_id
     WHERE r.workspace_id = ws AND m.kind = 'agent'
       AND (m.deleted_at IS NULL OR m.deleted_at >= r.ask_started_at OR a.created_at >= r.ask_started_at)
     GROUP BY r.ask_started_at
    HAVING bool_or(m.deleted_at IS NULL AND m.status <> 'deleted')
  )
  SELECT NOT EXISTS (SELECT FROM public.workspace_agent_memory_default WHERE workspace_id = ws)
     AND EXISTS (
       SELECT FROM ask WHERE ask_started_at > now() - interval '30 days'
         AND NOT EXISTS (SELECT FROM public.audit_log l
                          WHERE l.workspace_id = ws AND l.created_at >= ask.ask_started_at
                            AND l.action IN ('memory.agent_grant.granted','memory.agent_grant.revoked')
                            AND COALESCE(l.detail->>'reason','person') = 'person'))
$$;

-- Shared predicate for the list, unread badge and mark-read paths, including old apps.
CREATE OR REPLACE FUNCTION public.agent_memory_notice_visible(ws uuid, recipient uuid, notice_kind text, seen timestamptz)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT notice_kind <> 'rollout_required'
     AND (notice_kind <> 'agent_default_ask' OR (seen IS NULL AND public.agent_memory_ask_open(ws)))
     AND EXISTS (SELECT FROM public.member m JOIN public.workspace_membership w
                  ON w.workspace_id=m.workspace_id AND w.member_id=m.id
                  WHERE m.workspace_id=ws AND m.id=recipient AND m.kind='human'
                    AND m.status='active' AND m.deleted_at IS NULL AND w.role IN ('owner','admin'))
$$;

-- Both first-owner paths test the same history before issuing the first session.
CREATE OR REPLACE FUNCTION public.agent_memory_first_owner_eligible(ws uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.workspace w WHERE w.id = ws
       AND NOT (COALESCE(w.settings, '{}'::jsonb) ?| ARRAY[
             'team_ai_agent_member_id', 'team_ai_fast_path', 'team_ai_default_identity_member_id'])
       AND NOT EXISTS (
             SELECT FROM public.token t JOIN public.member tm
               ON tm.id = t.actor_member_id AND tm.workspace_id = t.workspace_id
              WHERE t.workspace_id = w.id AND tm.kind = 'human'))
$$;

-- Share creation and its single actorless audit across REST, claim and first-password SQL.
CREATE OR REPLACE FUNCTION public.initialize_agent_memory_default(ws uuid)
RETURNS void LANGUAGE sql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
  WITH created AS (
    INSERT INTO public.workspace_agent_memory_default (workspace_id, default_on, set_place)
    VALUES (ws, true, 'creation') ON CONFLICT DO NOTHING RETURNING workspace_id
  )
  INSERT INTO public.audit_log (workspace_id, action, target_type, target_id, detail)
    SELECT workspace_id, 'memory.agent_default.changed', 'workspace', workspace_id,
           jsonb_build_object('schema','momo.memory.agent_default.v1','previous',NULL,
                              'default_on',true,'seq',1,'set_place','creation','kept_off_count',0)
      FROM created
$$;

-- BEGIN channel-file-policy-lockdown (#7679 · #8120, ADR-0231 D5 · D7, ADR-0196 MG4).
DO $$
DECLARE
  r text;
BEGIN
  IF to_regclass('public.channel_file_policy') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.channel_file_policy FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN (
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker', 'mem_definer'
  ) LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.channel_file_policy FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE ON TABLE public.channel_file_policy TO momo_app;
    ELSIF r = 'mem_definer' THEN
      GRANT SELECT (workspace_id, is_confidential) ON public.channel_file_policy TO mem_definer;
      IF has_table_privilege(r,'public.channel_file_policy','SELECT,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
         OR has_any_column_privilege(r,'public.channel_file_policy','INSERT,UPDATE,REFERENCES')
         OR EXISTS (SELECT FROM pg_attribute
                     WHERE attrelid='public.channel_file_policy'::regclass AND attnum>0 AND NOT attisdropped
                       AND has_column_privilege(r,attrelid,attnum,'SELECT')
                           IS DISTINCT FROM (attname IN ('workspace_id','is_confidential'))) THEN
        RAISE EXCEPTION 'unexpected mem_definer access to channel_file_policy';
      END IF;
    END IF;
  END LOOP;
END $$;
-- END channel-file-policy-lockdown

-- MG4 until MG-2. Never infer safety from a missing policy in another tenant.
CREATE OR REPLACE FUNCTION public.agent_memory_default_available(ws uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT EXISTS (SELECT FROM public.channel_file_policy
                      WHERE workspace_id = ws AND is_confidential)
$$;

-- ADR-0196 #8097. Only a yes/no answer, including retired identities. Keep
-- mem_definer out of the private schema and the dedicated roster (351).
CREATE OR REPLACE FUNCTION public.agent_memory_is_dedicated(ws uuid, agent_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.dedicated_cometto
                  WHERE workspace_id = ws AND member_id = agent_id)
$$;
GRANT CREATE ON SCHEMA public TO momo_cometto_definer;
ALTER FUNCTION public.agent_memory_is_dedicated(uuid,uuid) OWNER TO momo_cometto_definer;
REVOKE CREATE ON SCHEMA public FROM momo_cometto_definer;

-- BEGIN agent-memory-eligibility-lockdown (#8120, ADR-0196 MG4 · #8097).
DO $$
DECLARE
  f text;
  r text;
BEGIN
  FOREACH f IN ARRAY ARRAY['agent_memory_default_available(uuid)', 'agent_memory_is_dedicated(uuid,uuid)'] LOOP
    CONTINUE WHEN to_regprocedure('public.' || f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname,'momo_') OR rolname='mem_definer' LOOP
      CONTINUE WHEN r = 'momo_cometto_definer' AND f = 'agent_memory_is_dedicated(uuid,uuid)';
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', f, r);
      IF r IN ('momo_app','mem_definer') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO %I', f, r);
      END IF;
      IF has_function_privilege(r,'public.' || f,'EXECUTE') IS DISTINCT FROM (r IN ('momo_app','mem_definer')) THEN
        RAISE EXCEPTION 'unexpected memory eligibility function privilege: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END agent-memory-eligibility-lockdown

-- Reuse 351's tenant-bound identity guard even for writes from an older server.
-- A revocation remains possible if a stale grant predates the guard.
DROP TRIGGER IF EXISTS cometto_memory_grant ON public.agent_team_memory_grant;
CREATE TRIGGER cometto_memory_grant BEFORE INSERT OR UPDATE ON public.agent_team_memory_grant
  FOR EACH ROW WHEN (NEW.granted_at IS NOT NULL AND NEW.revoked_at IS NULL)
  EXECUTE FUNCTION momo_cometto_private.no_external();

-- Replace the two 324 functions in place, preserving ownership and EXECUTE ACLs.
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
     AND public.agent_memory_default_available(p_workspace_id)
     AND NOT public.agent_memory_is_dedicated(p_workspace_id, p_agent_member_id)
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

  -- 전용 코메토는 직접 허용 줄이 있어도 MG2보다 먼저 제외한다.
  IF public.agent_memory_is_dedicated(p_workspace_id, p_agent_member_id) THEN
    step := 1;
    reason := 'dedicated_cometto';
    RETURN NEXT;
    RETURN;
  END IF;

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
    reason := CASE WHEN NOT public.agent_memory_default_available(p_workspace_id)
                   THEN 'confidential_channel' ELSE 'needs_grant' END;
  END IF;
  RETURN NEXT;
END
$function$;

-- Store provenance at insert time, never infer it later from today's grant.
-- mem_record_serving has already checked the run with the caller's switch.
ALTER TABLE public.mem_serving ADD COLUMN IF NOT EXISTS grant_reason text
  CHECK (grant_reason IN ('direct_grant','workspace_default','workspace_default_owner_calls'));
CREATE OR REPLACE FUNCTION public.agent_memory_receipt_reason()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  SELECT v.reason INTO NEW.grant_reason
    FROM public.agent_run r CROSS JOIN LATERAL public.mem_agent_memory_verdict(
      r.workspace_id, r.agent_member_id, public.mem_serve_requester(r.id), false, true) v
   WHERE r.workspace_id=NEW.workspace_id AND r.id=NEW.run_id AND v.allowed;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS agent_memory_receipt_reason ON public.mem_serving;
CREATE TRIGGER agent_memory_receipt_reason BEFORE INSERT ON public.mem_serving
  FOR EACH ROW WHEN (current_user = 'mem_definer') EXECUTE FUNCTION public.agent_memory_receipt_reason();
