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

-- Keep the answer even if the agent is later removed. Automatic revocations
-- (return, inheritance, non-admin registration) are not a person's choice.
CREATE INDEX IF NOT EXISTS audit_agent_memory_choice_idx ON public.audit_log (workspace_id)
 WHERE action IN ('memory.agent_grant.granted', 'memory.agent_grant.revoked')
   AND COALESCE(detail->>'reason','person') = 'person';

CREATE OR REPLACE FUNCTION public.agent_memory_ask_open(ws uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT FROM public.workspace_agent_memory_default WHERE workspace_id = ws)
     AND NOT EXISTS (SELECT FROM public.audit_log WHERE workspace_id = ws
                      AND action IN ('memory.agent_grant.granted','memory.agent_grant.revoked')
                      AND COALESCE(detail->>'reason','person') = 'person')
     AND EXISTS (SELECT FROM public.agent_team_memory_rollout WHERE workspace_id = ws
                  AND ask_started_at > now() - interval '30 days')
     AND EXISTS (SELECT FROM public.member m JOIN public.agent a
                  ON a.workspace_id=m.workspace_id AND a.member_id=m.id
                  WHERE m.workspace_id=ws AND m.kind='agent'
                    AND m.deleted_at IS NULL AND m.status <> 'deleted')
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
