-- 들어오는 웹훅 주소에 담당 사람(수락 시각)과 수락 대기 후보 칸을 더해요 (#7760, ADR-0235 D2 · D4 · D9).
ALTER TABLE webhook_installation
  ADD COLUMN assignee_member_id uuid,
  ADD COLUMN assignee_accepted_at timestamptz,
  ADD COLUMN pending_assignee_member_id uuid,
  ADD COLUMN pending_assignee_nominated_at timestamptz,
  ADD COLUMN pending_assignee_nominated_by uuid;

UPDATE webhook_installation wi
   SET assignee_member_id = wi.created_by,
       assignee_accepted_at = wi.created_at
 WHERE wi.assignee_member_id IS NULL
   AND EXISTS (
     SELECT 1
       FROM member m
       JOIN workspace_membership wm
         ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id
       JOIN membership ms
         ON ms.workspace_id = m.workspace_id
        AND ms.channel_id = wi.channel_id
        AND ms.member_id = m.id
       JOIN channel c
         ON c.workspace_id = m.workspace_id AND c.id = ms.channel_id
      WHERE m.workspace_id = wi.workspace_id
        AND m.id = wi.created_by
        AND m.kind = 'human'
        AND m.status = 'active'
        AND m.deleted_at IS NULL
        AND wm.role <> 'guest'::membership_role
        AND ms.left_at IS NULL
        AND ms.role <> 'guest'::membership_role
        AND c.archived_at IS NULL
   );

-- NO ACTION (same as created_by/revoked_by in 014 and actor FK in 073): ON DELETE SET NULL on
-- a single column would contradict the paired timestamp/nominator CHECK constraints below, and
-- workspace teardown still cascades cleanly because webhook_installation rows cascade away first.
ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_assignee_member_fk
    FOREIGN KEY (workspace_id, assignee_member_id)
    REFERENCES member (workspace_id, id),
  ADD CONSTRAINT webhook_installation_pending_assignee_fk
    FOREIGN KEY (workspace_id, pending_assignee_member_id)
    REFERENCES member (workspace_id, id),
  ADD CONSTRAINT webhook_installation_pending_nominated_by_fk
    FOREIGN KEY (workspace_id, pending_assignee_nominated_by)
    REFERENCES member (workspace_id, id),
  ADD CONSTRAINT webhook_installation_assignee_accepted_ck
    CHECK (
      (assignee_member_id IS NULL AND assignee_accepted_at IS NULL)
      OR
      (assignee_member_id IS NOT NULL AND assignee_accepted_at IS NOT NULL)
    ),
  ADD CONSTRAINT webhook_installation_pending_assignee_ck
    CHECK (
      (pending_assignee_member_id IS NULL AND pending_assignee_nominated_at IS NULL AND pending_assignee_nominated_by IS NULL)
      OR
      (pending_assignee_member_id IS NOT NULL AND pending_assignee_nominated_at IS NOT NULL AND pending_assignee_nominated_by IS NOT NULL)
    ),
  ADD CONSTRAINT webhook_installation_pending_diff_ck
    CHECK (
      pending_assignee_member_id IS NULL
      OR assignee_member_id IS NULL
      OR pending_assignee_member_id <> assignee_member_id
    );

CREATE INDEX webhook_installation_assignee_active_idx
  ON webhook_installation (workspace_id, assignee_member_id)
  WHERE revoked_at IS NULL AND assignee_member_id IS NOT NULL;

CREATE INDEX webhook_installation_pending_assignee_active_idx
  ON webhook_installation (workspace_id, pending_assignee_member_id)
  WHERE revoked_at IS NULL AND pending_assignee_member_id IS NOT NULL;
