-- 들어오는 웹훅 주소에 실행 위치(서버 밖 본문 반출)와 요청별 도구 제한 불가의 관리자 확인 칸을 더해요 (#7761, ADR-0235 D2 · D4 · D8).
ALTER TABLE webhook_installation
  ADD COLUMN execution_site_confirmed_agent_id uuid,
  ADD COLUMN external_payload_confirmed_at timestamptz,
  ADD COLUMN external_payload_confirmed_by uuid,
  ADD COLUMN unrestricted_tools_confirmed_at timestamptz,
  ADD COLUMN unrestricted_tools_confirmed_by uuid;

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_exec_site_agent_fk
    FOREIGN KEY (workspace_id, execution_site_confirmed_agent_id)
    REFERENCES agent (workspace_id, member_id) ON DELETE SET NULL (execution_site_confirmed_agent_id),
  ADD CONSTRAINT webhook_installation_external_payload_by_fk
    FOREIGN KEY (workspace_id, external_payload_confirmed_by)
    REFERENCES member (workspace_id, id),
  ADD CONSTRAINT webhook_installation_unrestricted_tools_by_fk
    FOREIGN KEY (workspace_id, unrestricted_tools_confirmed_by)
    REFERENCES member (workspace_id, id),
  ADD CONSTRAINT webhook_installation_external_payload_pair_ck
    CHECK (
      (external_payload_confirmed_at IS NULL AND external_payload_confirmed_by IS NULL)
      OR
      (external_payload_confirmed_at IS NOT NULL AND external_payload_confirmed_by IS NOT NULL)
    ),
  ADD CONSTRAINT webhook_installation_unrestricted_tools_pair_ck
    CHECK (
      (unrestricted_tools_confirmed_at IS NULL AND unrestricted_tools_confirmed_by IS NULL)
      OR
      (unrestricted_tools_confirmed_at IS NOT NULL AND unrestricted_tools_confirmed_by IS NOT NULL)
    );
