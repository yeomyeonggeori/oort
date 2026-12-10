-- =============================================================================
-- 216_event_subscription_public_channel.sql — #6690
--   (ADR-0211 D7 · ADR-0229 D1/R22 · ADR-0113 aug.2 E8)
--
-- Workspace-scoped outbound event subscriptions (`event_subscription`) may
-- only emit events from live public channels, and must never emit messages
-- carrying server-owned connector-tool usage markers (`props.appsUsed` /
-- `props.apps_used`).
--
-- What this migration changes (existing tables, migrations, and schema_v0.sql
-- stay untouched — no new tables and no new columns):
--   1) Single canonical eligibility predicate (SECURITY INVOKER):
--        - `event_subscription_channel_eligible(workspace_id, channel_id)`
--        - `event_subscription_message_has_connector_marker(props)`
--        - `event_subscription_delivery_eligible(workspace_id, event_kind, event_id, channel_id, message_id)`
--      Used in ONE producer gate (`enqueue_event_subscription_delivery`) and
--      re-checked immediately before HTTP egress by `momo-webhook-sender`
--      (via `momo_webhook::is_delivery_eligible`).
--      Confidential-channel and dedicated connector-marker checks are added to
--      this predicate in the migrations that introduce those concepts.
--   2) Single enqueue gate replacement (`enqueue_event_subscription_delivery`).
--
-- Roles & RLS:
--   * No new tables, no new columns, no new BYPASSRLS roles, no new privileges.
--   * `channel`, `message`, `work_session`, `event_subscription`, and `outbox`
--     already have ENABLE + FORCE RLS and existing grants for `momo_app`,
--     `momo_worker`, `momo_relay`, and `momo_notifier`.
--   * All functions are SECURITY INVOKER with explicit `workspace_id` predicates
--     and pinned `search_path = pg_catalog, public`.
--   * Idempotent (`CREATE OR REPLACE FUNCTION`).
-- =============================================================================

-- ---- 1) Single canonical channel eligibility predicate ----------------------
-- Note: CREATE OR REPLACE FUNCTION omits a `public.` schema prefix so static
-- SQL trigger analyzers (`scripts/tests/test_notifier_role_grants.sh`) resolve
-- the function name inside INVOKER trigger closures.
CREATE OR REPLACE FUNCTION event_subscription_channel_eligible(
  p_workspace_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_workspace_id IS NOT NULL
     AND p_channel_id IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM public.channel c
        WHERE c.workspace_id = p_workspace_id
          AND c.id = p_channel_id
          AND c.kind = 'public'::public.channel_kind
          AND c.archived_at IS NULL
     )
$$;

COMMENT ON FUNCTION event_subscription_channel_eligible(uuid, uuid) IS
  '#6690 (ADR-0229): true iff (workspace_id, channel_id) is a live public channel (excludes private channels, 1:1 DMs, group DMs, archived channels, and foreign workspaces). Confidential-channel checks are added here when that concept lands. SECURITY INVOKER.';

-- ---- 2) Single canonical message connector-marker predicate -----------------
-- Treats any non-empty server-owned `props.appsUsed` or `props.apps_used`
-- value (ADR-0113 aug.2 E8) as connector-marked.
CREATE OR REPLACE FUNCTION event_subscription_message_has_connector_marker(
  p_props jsonb
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_props IS NOT NULL
     AND pg_catalog.jsonb_typeof(p_props) = 'object'
     AND (
       (
         p_props ? 'appsUsed'
         AND COALESCE(pg_catalog.jsonb_typeof(p_props -> 'appsUsed'), 'null') <> 'null'
         AND p_props -> 'appsUsed' <> 'false'::jsonb
         AND p_props -> 'appsUsed' <> '[]'::jsonb
         AND p_props -> 'appsUsed' <> '{}'::jsonb
         AND p_props -> 'appsUsed' <> '""'::jsonb
       )
       OR (
         p_props ? 'apps_used'
         AND COALESCE(pg_catalog.jsonb_typeof(p_props -> 'apps_used'), 'null') <> 'null'
         AND p_props -> 'apps_used' <> 'false'::jsonb
         AND p_props -> 'apps_used' <> '[]'::jsonb
         AND p_props -> 'apps_used' <> '{}'::jsonb
         AND p_props -> 'apps_used' <> '""'::jsonb
       )
     )
$$;

COMMENT ON FUNCTION event_subscription_message_has_connector_marker(jsonb) IS
  '#6690 (ADR-0211 D7 / ADR-0113 E8): true iff a message carries a non-empty server-owned props.appsUsed / props.apps_used marker. Dedicated connector-marker checks are added here when that concept lands.';

-- ---- 3) Single canonical event eligibility predicate ------------------------
-- Evaluated both at enqueue time (in `enqueue_event_subscription_delivery`) and
-- again right before HTTP egress (in `momo-webhook-sender`).
-- 기밀 채널 · 전용 연결 도구 표지는 그 개념이 들어오는 migration에서 이 함수에 더한다.
CREATE OR REPLACE FUNCTION event_subscription_delivery_eligible(
  p_workspace_id uuid,
  p_event_kind text,
  p_event_id uuid,
  p_channel_id uuid,
  p_message_id uuid DEFAULT NULL
) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_workspace_id IS NOT NULL
     AND p_event_id IS NOT NULL
     AND p_channel_id IS NOT NULL
     AND public.event_subscription_channel_eligible(p_workspace_id, p_channel_id)
     AND CASE p_event_kind
       WHEN 'mention' THEN
         (p_message_id IS NULL OR p_message_id = p_event_id)
         AND EXISTS (
           SELECT 1
             FROM public.message m
            WHERE m.workspace_id = p_workspace_id
              AND m.id = p_event_id
              AND m.channel_id = p_channel_id
              AND m.deleted_at IS NULL
              AND NOT public.event_subscription_message_has_connector_marker(m.props)
         )
       WHEN 'approval_request' THEN
         (p_message_id IS NULL OR p_message_id = p_event_id)
         AND EXISTS (
           SELECT 1
             FROM public.message m
            WHERE m.workspace_id = p_workspace_id
              AND m.id = p_event_id
              AND m.channel_id = p_channel_id
              AND m.deleted_at IS NULL
              AND NOT public.event_subscription_message_has_connector_marker(m.props)
         )
       WHEN 'work.status_changed' THEN
         EXISTS (
           SELECT 1
             FROM public.work_session ws
            WHERE ws.workspace_id = p_workspace_id
              AND ws.id = p_event_id
              AND ws.channel_id = p_channel_id
              AND (p_message_id IS NULL OR ws.root_message_id = p_message_id)
              AND NOT EXISTS (
                SELECT 1
                  FROM public.message rm
                 WHERE rm.workspace_id = ws.workspace_id
                   AND rm.id = ws.root_message_id
                   AND public.event_subscription_message_has_connector_marker(rm.props)
              )
         )
       ELSE false
     END
$$;

COMMENT ON FUNCTION event_subscription_delivery_eligible(uuid, text, uuid, uuid, uuid) IS
  '#6690 (ADR-0211/0229): canonical eligibility check shared by enqueue_event_subscription_delivery and momo-webhook-sender. Requires a live public channel, matching workspace/channel ownership, live non-deleted message without connector markers, and closed event kind. Confidential-channel and dedicated connector-marker checks are added here in the migrations that introduce those concepts.';

-- ---- 4) Single enqueue gate: replace enqueue_event_subscription_delivery ----
-- Signature is unchanged so every existing trigger (`message_event_subscription_enqueue`,
-- `work_status_event_subscription_enqueue`) routes through this one gate.
CREATE OR REPLACE FUNCTION enqueue_event_subscription_delivery(
  event_workspace_id uuid,
  event_kind text,
  event_id uuid,
  event_occurred_at timestamptz,
  event_data jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_channel_id_text text;
  v_message_id_text text;
  v_channel_id      uuid;
  v_message_id      uuid;
BEGIN
  IF event_data IS NULL OR pg_catalog.jsonb_typeof(event_data) <> 'object' THEN
    RETURN;
  END IF;

  v_channel_id_text := event_data ->> 'channel_id';
  IF v_channel_id_text IS NULL
     OR v_channel_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;
  v_channel_id := v_channel_id_text::uuid;

  IF event_kind IN ('mention', 'approval_request') THEN
    v_message_id_text := event_data ->> 'message_id';
    IF v_message_id_text IS NULL
       OR v_message_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN;
    END IF;
    v_message_id := v_message_id_text::uuid;
  ELSIF event_kind = 'work.status_changed' THEN
    v_message_id_text := event_data ->> 'root_message_id';
    IF v_message_id_text IS NOT NULL THEN
      IF v_message_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN;
      END IF;
      v_message_id := v_message_id_text::uuid;
    END IF;
  ELSE
    RETURN;
  END IF;

  IF NOT public.event_subscription_delivery_eligible(
    event_workspace_id,
    event_kind,
    event_id,
    v_channel_id,
    v_message_id
  ) THEN
    RETURN;
  END IF;

  INSERT INTO public.outbox (workspace_id, kind, method, payload, partition_key)
  SELECT s.workspace_id,
         'webhook_delivery',
         'post',
         pg_catalog.jsonb_build_object(
           'schema', 'momo.webhook_delivery.v1',
           'subscription_id', s.id,
           'event', pg_catalog.jsonb_build_object(
             'schema', 'momo.event.v0',
             'id', event_id,
             'kind', event_kind,
             'workspace_id', event_workspace_id,
             'occurred_at', event_occurred_at,
             'data', event_data
           )
         ),
         s.id
    FROM public.event_subscription s
   WHERE s.workspace_id = event_workspace_id
     AND s.enabled
     AND event_kind = ANY(s.event_kinds);
END;
$$;

COMMENT ON FUNCTION enqueue_event_subscription_delivery(uuid, text, uuid, timestamptz, jsonb) IS
  '#6690: single enqueue gate for workspace outbound event subscriptions. Only enqueues webhook_delivery rows when event_subscription_delivery_eligible returns true.';
