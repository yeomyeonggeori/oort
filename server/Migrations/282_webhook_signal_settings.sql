-- 들어오는 웹훅 주소에 담당 에이전트 · 신호 종류 · 중요도 · 묶는 열쇠 경로 · 자동 단계 칸을 더해요 (#7729, ADR-0235 D2).
ALTER TABLE webhook_installation
  ADD COLUMN assigned_agent_id uuid,
  ADD COLUMN signal_type text NOT NULL DEFAULT 'other',
  ADD COLUMN signal_severity text NOT NULL DEFAULT 'normal',
  ADD COLUMN group_key_path text[],
  ADD COLUMN automation_stage text NOT NULL DEFAULT 'notify_only';

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_assigned_agent_fk
    FOREIGN KEY (workspace_id, assigned_agent_id)
    REFERENCES agent (workspace_id, member_id) ON DELETE SET NULL (assigned_agent_id),
  ADD CONSTRAINT webhook_installation_signal_type_ck
    CHECK (signal_type IN ('feedback', 'support', 'alert', 'other')),
  ADD CONSTRAINT webhook_installation_signal_severity_ck
    CHECK (signal_severity IN ('info', 'normal', 'urgent')),
  ADD CONSTRAINT webhook_installation_group_key_path_ck
    CHECK (
      group_key_path IS NULL OR (
        COALESCE(array_ndims(group_key_path), 0) = 1
        AND cardinality(group_key_path) BETWEEN 1 AND 8
        AND array_position(group_key_path, NULL) IS NULL
        AND array_position(group_key_path, '') IS NULL
      )
    ),
  ADD CONSTRAINT webhook_installation_automation_stage_ck
    CHECK (automation_stage IN ('notify_only', 'open_work', 'pull_request'));
