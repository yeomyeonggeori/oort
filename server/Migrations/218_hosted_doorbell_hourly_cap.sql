-- 초인종 좁히기: 연결마다 시간당 울림 상한과 최근 울림 기록 (#6712, ADR-0171 증보)
-- =============================================================================
-- hosted_doorbell_hourly_cap — ADR-0171 증보 / #6712
--
-- Adds a per-connection sliding 1-hour fire timestamp array on
-- `hosted_agent_doorbell` so `momo-webhook-sender` can enforce a per-connection
-- hourly cap across restarts and multiple sender instances without adding a new
-- table, RLS policy, or outbox trigger (ADR-0171 D3).
--
-- Manual 「다시 깨우기」 (`hosted_agent_doorbell_ring`, ADR-0200 D4) keeps its
-- own 60 s / 5-per-hour abuse bound ledger untouched.
-- schema_v0.sql and existing migrations are untouched.
-- =============================================================================

ALTER TABLE hosted_agent_doorbell
  ADD COLUMN IF NOT EXISTS recent_fired_at timestamptz[] NOT NULL DEFAULT '{}';

ALTER TABLE hosted_agent_doorbell
  DROP CONSTRAINT IF EXISTS hosted_agent_doorbell_recent_fired_at_1d_ck;

ALTER TABLE hosted_agent_doorbell
  ADD CONSTRAINT hosted_agent_doorbell_recent_fired_at_1d_ck CHECK (
    array_ndims(recent_fired_at) IS NULL OR array_ndims(recent_fired_at) = 1
  );

COMMENT ON COLUMN hosted_agent_doorbell.recent_fired_at IS
  'ADR-0171 증보 (#6712): sliding 1-hour timestamps of automatic doorbell fires for per-connection hourly cap enforcement. Pruned on every automatic fire.';
