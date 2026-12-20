-- #7681: 팀 에이전트 프로필 변경 주인 알림 action('profile_changed') 추가 (ADR-0186 증보 v11 Q2 · ADR-0229 R10 · D3)
-- 새 표 0개 · 기존 행 변경 0건. migration 272가 6종으로 확장한 agent_owner_notification.action 닫힌 CHECK를
-- 7종('paused', 'resumed', 'archived', 'restored', 'suspended', 'removed', 'profile_changed')으로 확장한다.
-- RLS · 트리거(agent_owner_notification_guard) · 권한 잠금(agent-owner-notification-lockdown)은 migration 231 그대로 유지된다.

ALTER TABLE agent_owner_notification
  DROP CONSTRAINT IF EXISTS agent_owner_notification_action_ck;

ALTER TABLE agent_owner_notification
  ADD CONSTRAINT agent_owner_notification_action_ck
  CHECK (action IN ('paused', 'resumed', 'archived', 'restored', 'suspended', 'removed', 'profile_changed'))
  NOT VALID;

ALTER TABLE agent_owner_notification
  VALIDATE CONSTRAINT agent_owner_notification_action_ck;

COMMENT ON TABLE agent_owner_notification IS
  '#6651/#7658/#7681 ADR-0229 D1-3 · D1-8 · R06 · R10 · R17 · R18 · D3 · ADR-0186 증보 v11 Q2: 개인 에이전트 관리자 멈춤·내보내기 또는 팀 에이전트 수명 주기·관리자 프로필 변경 때 실제 변경·감사와 같은 거래에 남기는 주인 알림 한 줄. 지시·모델·연결 비밀은 절대 싣지 않는다.';
