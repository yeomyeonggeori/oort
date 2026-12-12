-- 밖으로 보내는 알림의 전달 기록 표 · 서명 비밀 겹침 참조 · 전달 기록 역할 잠금 (#6746)
-- =============================================================================
-- server/Migrations/*_event_subscription_delivery.sql — #6746 밖으로 보내는 알림의 운영 길
--
-- 1. event_subscription 에 「겹치는 동안의 옛 서명 비밀」 참조를 더한다. 비밀 자체가
--    아니라 033 과 같은 파생 참조(43자)이고, 겹침이 끝나면 sender 가 더 이상 읽지 않는다.
-- 2. event_subscription_delivery — 구독마다의 전달 기록. **본문 · 주소 · 비밀 칸이
--    없다**(063 과 같은 규율: 실을 자리가 없으면 실리지 않는다). 시각 · 이벤트 종류 ·
--    이벤트 id · 시도 수 · HTTP 상태 · 걸린 시간 · 결과 · 실패 갈래만.
--    sender(BYPASSRLS, workspace_id 명시)가 시도마다 고쳐 쓰고, api(momo_app)는
--    시험 보내기 · 다시 보내기 때 pending 줄을 넣고 관리자 읽기에 쓴다.
-- 3. 역할 잠금(event-subscription-delivery-lockdown, 보안 검수 r1 M1): api(momo_app)는 읽기 ·
--    넣기만, sender(momo_relay)만 쓰기 · 고치기 · 지우기, 그 밖의 런타임 역할은 0.
-- 기존 migration · schema_v0.sql 수정 0. 새 테넌트 표는 RLS FORCE + ws_isolation.
-- =============================================================================

ALTER TABLE event_subscription
  ADD COLUMN previous_secret_ref text,
  ADD COLUMN previous_secret_expires_at timestamptz,
  ADD CONSTRAINT event_subscription_previous_secret_ck CHECK (
    (previous_secret_ref IS NULL AND previous_secret_expires_at IS NULL)
    OR (previous_secret_ref ~ '^[A-Za-z0-9_-]{43}$'
        AND previous_secret_expires_at IS NOT NULL)
  );

COMMENT ON COLUMN event_subscription.previous_secret_ref IS
  'Derivation reference of the signing secret replaced by the last rotation; signs alongside the current one until previous_secret_expires_at (#6746). Not a secret.';

CREATE TABLE event_subscription_delivery (
  outbox_id        bigint PRIMARY KEY,
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  subscription_id  uuid NOT NULL REFERENCES event_subscription(id) ON DELETE CASCADE,
  event_kind       text NOT NULL,
  event_id         uuid,
  redelivery_of    bigint,
  is_test          boolean NOT NULL DEFAULT false,
  outcome          text NOT NULL DEFAULT 'pending',
  attempts         integer NOT NULL DEFAULT 0,
  http_status      integer,
  duration_ms      integer,
  failure_class    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_attempt_at  timestamptz,
  finished_at      timestamptz,
  CONSTRAINT event_subscription_delivery_kind_ck CHECK (
    event_kind ~ '^[a-z][a-z0-9_.]{0,63}$'
  ),
  CONSTRAINT event_subscription_delivery_outcome_ck CHECK (
    outcome IN ('pending', 'delivered', 'retrying', 'failed', 'skipped')
  ),
  CONSTRAINT event_subscription_delivery_failure_class_ck CHECK (
    failure_class IS NULL OR failure_class IN
      ('gone', 'client_error', 'timeout', 'connect', 'server_error', 'refused', 'rate_limited')
  ),
  CONSTRAINT event_subscription_delivery_attempts_ck CHECK (attempts >= 0),
  CONSTRAINT event_subscription_delivery_status_ck CHECK (
    http_status IS NULL OR http_status BETWEEN 100 AND 599
  ),
  CONSTRAINT event_subscription_delivery_duration_ck CHECK (
    duration_ms IS NULL OR duration_ms >= 0
  ),
  CONSTRAINT event_subscription_delivery_finished_ck CHECK (
    (outcome IN ('delivered', 'failed', 'skipped')) = (finished_at IS NOT NULL)
  )
);

CREATE INDEX event_subscription_delivery_recent_idx
  ON event_subscription_delivery (subscription_id, created_at DESC, outbox_id DESC);
CREATE INDEX event_subscription_delivery_finished_idx
  ON event_subscription_delivery (finished_at)
  WHERE finished_at IS NOT NULL;
CREATE INDEX event_subscription_delivery_redelivery_idx
  ON event_subscription_delivery (workspace_id, redelivery_of)
  WHERE redelivery_of IS NOT NULL;

COMMENT ON TABLE event_subscription_delivery IS
  'Per-delivery log of outbound event-subscription webhooks (#6746). Metadata only: no message body, no destination URL, no secret. Finished lines are purged after the retention window by the webhook sender.';

ALTER TABLE event_subscription_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscription_delivery FORCE ROW LEVEL SECURITY;
-- NULLIF: a connection whose earlier transaction bound the tenant reads the setting back as ''
-- afterwards; that must mean "no tenant, no rows", not a uuid cast error.
CREATE POLICY ws_isolation ON event_subscription_delivery
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- outbox 의 webhook_delivery 끝난 줄 정리(보관 기간 뒤)를 위한 인덱스.
CREATE INDEX outbox_webhook_delivery_finished_idx
  ON outbox (processed_at, id)
  WHERE kind = 'webhook_delivery' AND status IN ('done', 'failed');

-- BEGIN event-subscription-delivery-lockdown (#6746 security review r1 M1). Identical in the
-- event_subscription_delivery migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. The
-- delivery log is tenant data and the BYPASSRLS roles skip RLS, so table privileges are what keeps
-- a forged, rewritten or deleted log line away from a role with no business touching one. Two
-- writers, each with only what its code does:
--   * momo_app (the api, FORCE RLS) reads the log (list_deliveries, load_delivery,
--     recent_test_sends, redelivery_in_flight) and inserts the pending line of a test ping or a
--     re-delivery (insert_pending_delivery, a plain INSERT): SELECT, INSERT. No UPDATE, no DELETE.
--   * momo_relay (the webhook sender's credential, BYPASSRLS, the drain crosses every tenant)
--     writes and advances a line per attempt (record_delivery_attempt, INSERT ... ON CONFLICT DO
--     UPDATE ... WHERE) and deletes finished lines past retention (purge_delivery_log):
--     SELECT, INSERT, UPDATE, DELETE.
-- Nobody else holds anything — not the worker, notifier, platform_admin, nor the two roles the
-- worker may SET ROLE to. A cascade from workspace or event_subscription runs as the table owner
-- and is not affected. Idempotent and order-proof (a pass before the table or the roles exist
-- finishes what it can, the pass after lands the rest), and it fails loudly if the result is not
-- what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['event_subscription_delivery'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN t = 'event_subscription_delivery' AND r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
        WHEN t = 'event_subscription_delivery' AND r = 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END event-subscription-delivery-lockdown
