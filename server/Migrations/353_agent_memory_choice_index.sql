-- #8120 / ADR-0196 MG7. Separate transaction: release the DDL locks of 352
-- before scanning audit_log. The migration runner wraps each file in a transaction.
SET LOCAL lock_timeout = '5s';

-- Keep the answer even if the agent is later removed. Automatic revocations
-- (return, inheritance, non-admin registration) are not a person's choice.
CREATE INDEX IF NOT EXISTS audit_agent_memory_choice_idx ON public.audit_log (workspace_id, created_at)
 WHERE action IN ('memory.agent_grant.granted', 'memory.agent_grant.revoked')
   AND COALESCE(detail->>'reason','person') = 'person';
