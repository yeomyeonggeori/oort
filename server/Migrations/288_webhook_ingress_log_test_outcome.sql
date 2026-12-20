-- webhook_ingress_log.outcome에 시험 신호('test') 값을 허용해요 (#7754, ADR-0115 증보 1 · ADR-0235 D10).
ALTER TABLE webhook_ingress_log
  DROP CONSTRAINT IF EXISTS webhook_ingress_log_outcome_ck;
ALTER TABLE webhook_ingress_log
  ADD CONSTRAINT webhook_ingress_log_outcome_ck CHECK (
    outcome IN ('accepted', 'paused', 'body_too_large', 'rate_limited', 'duplicate', 'invalid_payload', 'test')
  );
