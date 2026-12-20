-- 나가는 이벤트 구독의 받는 꼴(oort · Slack · Discord)과 Slack · Discord 주소의 봉인 저장 — event_subscription에 열 · CHECK만 더함 (#6714, ADR-0233 D9)
-- =============================================================================
-- Outbound event subscription formats (`oort` | `slack` | `discord`) and
-- AEAD-sealed webhook URLs for unsigned third-party formats (#6714 / ADR-0233 D9).
--
-- Invariants preserved:
--   1. Existing rows default to `format = 'oort'` and keep plaintext `url` and
--      non-secret `secret_ref` unchanged (zero behavioral change for legacy rows).
--   2. `slack` and `discord` rows store ONLY `url_sealed` (AES-256-GCM under
--      OUTBOUND_WEBHOOK_MASTER_KEY with domain separation + workspace/format AAD)
--      and `url_masked` (host + last 4 chars). `url` and `secret_ref` MUST be NULL.
--   3. Existing RLS policy (`ws_isolation`) + FORCE RLS on `event_subscription`
--      remains active. Existing triggers and `enqueue_event_subscription_delivery`
--      only read `(id, workspace_id, enabled, event_kinds)`, so they work
--      unchanged with `url IS NULL`.
--   4. `schema_v0.sql` and all prior migrations remain untouched.
-- =============================================================================

ALTER TABLE event_subscription
  ADD COLUMN format text NOT NULL DEFAULT 'oort',
  ADD COLUMN url_sealed bytea,
  ADD COLUMN url_masked text;

ALTER TABLE event_subscription
  ALTER COLUMN url DROP NOT NULL,
  ALTER COLUMN secret_ref DROP NOT NULL;

ALTER TABLE event_subscription
  DROP CONSTRAINT event_subscription_url_ck,
  DROP CONSTRAINT event_subscription_secret_ref_ck;

ALTER TABLE event_subscription
  ADD CONSTRAINT event_subscription_format_ck CHECK (
    format IN ('oort', 'slack', 'discord')
  ),
  ADD CONSTRAINT event_subscription_destination_shape_ck CHECK (
    (
      format = 'oort'
      AND url IS NOT NULL
      AND length(url) BETWEEN 1 AND 2048
      AND url_sealed IS NULL
      AND url_masked IS NULL
      AND secret_ref IS NOT NULL
      AND secret_ref ~ '^[A-Za-z0-9_-]{43}$'
    )
    OR (
      format IN ('slack', 'discord')
      AND url IS NULL
      AND url_sealed IS NOT NULL
      AND octet_length(url_sealed) BETWEEN 30 AND 2100
      AND url_masked IS NOT NULL
      AND length(url_masked) BETWEEN 1 AND 255
      AND secret_ref IS NULL
    )
  );

COMMENT ON COLUMN event_subscription.format IS
  'Outbound payload format: oort (signed envelope, default), slack, or discord (unsigned, sealed URL).';
COMMENT ON COLUMN event_subscription.url_sealed IS
  'AES-256-GCM sealed webhook URL for slack/discord subscriptions; NULL for oort. Plaintext never stored.';
COMMENT ON COLUMN event_subscription.url_masked IS
  'Non-secret display value (host and last 4 characters) for slack/discord subscriptions; NULL for oort.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = current_schema()
       AND tablename = 'event_subscription'
       AND policyname = 'ws_isolation'
  ) THEN
    RAISE EXCEPTION 'missing ws_isolation policy on event_subscription';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = 'event_subscription'
       AND c.relrowsecurity
       AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'RLS FORCE missing on event_subscription';
  END IF;
END $$;
