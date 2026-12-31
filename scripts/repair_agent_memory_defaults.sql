-- ADR-0196 MG10. After BOTH services return to the new version, still with
-- MOMO_AGENT_MEMORY_DEFAULT=false, run per workspace on the momo_app connection:
-- psql -X -v ws=UUID -v since=TIMESTAMPTZ -v until=TIMESTAMPTZ -f scripts/repair_agent_memory_defaults.sql
-- Review the count, then repeat with -v apply=on. Half-open interval [since,until).
\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply off
\endif
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('app.workspace_id', :'ws'::uuid::text, true);
DO $$
BEGIN
  IF current_user <> 'momo_app' OR EXISTS (
      SELECT FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)
  ) THEN RAISE EXCEPTION 'use the RLS-bound momo_app role'; END IF;
END $$;
SELECT id FROM workspace WHERE id=:'ws' FOR NO KEY UPDATE;
SELECT seq FROM workspace_agent_memory_default WHERE workspace_id=:'ws' FOR UPDATE;

-- A legacy registrar did not record MG5 approval. Keep the actual returning
-- administrator when still eligible. Preserve a later explicit decision.
CREATE TEMP TABLE memory_repair ON COMMIT DROP AS
WITH joined AS (
  SELECT member_id, created_at AS happened_at, NULL::uuid AS actor
    FROM agent WHERE workspace_id=:'ws'
  UNION ALL
  SELECT subject_member_id, created_at, actor_member_id FROM audit_log
   WHERE workspace_id=:'ws' AND action='team_ai.default_identity.returned'
     AND detail->>'was_removed'='true'
), latest AS (
  SELECT DISTINCT ON (member_id) * FROM joined
   WHERE happened_at >= :'since'::timestamptz AND happened_at < :'until'::timestamptz
   ORDER BY member_id,happened_at DESC
)
SELECT l.member_id, CASE WHEN EXISTS (
  SELECT FROM member h JOIN workspace_membership wm ON wm.workspace_id=h.workspace_id AND wm.member_id=h.id
   WHERE h.workspace_id=:'ws' AND h.id=l.actor AND h.kind='human' AND h.status='active'
     AND h.deleted_at IS NULL AND wm.role IN ('owner','admin')
) THEN l.actor END AS actor
FROM latest l JOIN member m ON m.id=l.member_id AND m.workspace_id=:'ws'
CROSS JOIN LATERAL mem_agent_memory_verdict(m.workspace_id,m.id,NULL,true,false) v
WHERE m.deleted_at IS NULL AND m.status <> 'deleted' AND m.kind='agent'
  AND (v.grant_row).revoked_at IS NULL
  AND COALESCE((v.grant_row).granted_at,'-infinity') <= l.happened_at;
SELECT count(*) AS to_turn_off FROM memory_repair;

\if :apply
WITH repaired AS (
  INSERT INTO agent_team_memory_grant (workspace_id,agent_member_id,revoked_at,revoked_by_member_id,revoked_reason)
    SELECT :'ws',member_id,clock_timestamp(),actor,
           CASE WHEN actor IS NULL THEN 'not_admin_added' ELSE 'returned' END FROM memory_repair
    ON CONFLICT (workspace_id,agent_member_id) DO UPDATE
      SET revoked_at=EXCLUDED.revoked_at, revoked_by_member_id=EXCLUDED.revoked_by_member_id,
          revoked_reason=EXCLUDED.revoked_reason, updated_at=clock_timestamp()
      WHERE agent_team_memory_grant.revoked_at IS NULL
    RETURNING workspace_id,agent_member_id,revoked_reason
)
INSERT INTO audit_log (workspace_id,subject_member_id,action,target_type,target_id,detail)
  SELECT workspace_id,agent_member_id,'memory.agent_grant.revoked','agent',agent_member_id,
         jsonb_build_object('schema','momo.memory.agent_grant.v1','reason',revoked_reason,'rollback_repair',true)
    FROM repaired;
COMMIT;
\else
ROLLBACK;
\endif
