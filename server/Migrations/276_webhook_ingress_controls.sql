-- 들어오는 웹훅 주소에 받기 상태(ingress_status)와 자동 실행 멈춤(automation_paused) 칸을 더해요 (#7675, ADR-0115 증보 1 · ADR-0235 D2).
ALTER TABLE webhook_installation
  ADD COLUMN ingress_status text NOT NULL DEFAULT 'active',
  ADD COLUMN automation_paused boolean NOT NULL DEFAULT false;

UPDATE webhook_installation
   SET ingress_status = 'revoked'
 WHERE revoked_at IS NOT NULL;

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_ingress_status_ck
    CHECK (ingress_status IN ('active', 'paused', 'revoked')),
  ADD CONSTRAINT webhook_installation_ingress_status_revoke_ck
    CHECK (
      (revoked_at IS NULL AND ingress_status IN ('active', 'paused'))
      OR
      (revoked_at IS NOT NULL AND ingress_status = 'revoked')
    );
