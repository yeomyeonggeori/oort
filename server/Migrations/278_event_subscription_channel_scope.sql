-- 구독 범위(워크스페이스 · 공개 채널 목록)와 전달 판정을 더해요 (#7719, ADR-0233).
ALTER TABLE event_subscription
  ADD COLUMN scope text NOT NULL DEFAULT 'workspace',
  ADD COLUMN channel_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD CONSTRAINT event_subscription_scope_ck CHECK (scope IN ('workspace', 'channels')),
  ADD CONSTRAINT event_subscription_scope_channels_ck CHECK (
    (scope = 'workspace' AND cardinality(channel_ids) = 0)
    OR (
      scope = 'channels'
      AND cardinality(channel_ids) BETWEEN 1 AND 20
      AND array_ndims(channel_ids) = 1
      AND array_position(channel_ids, NULL) IS NULL
    )
  );

CREATE OR REPLACE FUNCTION event_subscription_scope_allows(
  p_workspace_id uuid, p_subscription_id uuid, p_channel_id uuid
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public AS $$
  SELECT p_workspace_id IS NOT NULL AND p_subscription_id IS NOT NULL AND p_channel_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.event_subscription s
        WHERE s.workspace_id = p_workspace_id AND s.id = p_subscription_id
          AND (s.scope = 'workspace' OR (s.scope = 'channels' AND p_channel_id = ANY(s.channel_ids)))
     )
$$;

CREATE OR REPLACE FUNCTION enqueue_event_subscription_delivery(
  event_workspace_id uuid, event_kind text, event_id uuid, event_occurred_at timestamptz, event_data jsonb
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  channel_key text;
  message_key text;
  occurrence_id uuid;
BEGIN
  IF event_data IS NULL OR pg_catalog.jsonb_typeof(event_data) <> 'object' THEN RETURN; END IF;
  channel_key := event_data->>'channel_id';
  IF channel_key IS NULL OR channel_key !~* uuid_pattern THEN RETURN; END IF;
  IF event_kind IN ('mention','approval_request') THEN
    message_key := event_data->>'message_id';
    IF message_key IS NULL THEN RETURN; END IF;
  ELSIF event_kind = 'work.status_changed' THEN
    message_key := event_data->>'root_message_id';
  ELSE RETURN;
  END IF;
  IF message_key IS NOT NULL AND message_key !~* uuid_pattern THEN RETURN; END IF;
  IF public.event_subscription_delivery_eligible(event_workspace_id, event_kind,
      event_id, channel_key::uuid, message_key::uuid) IS NOT TRUE THEN RETURN; END IF;

  occurrence_id := gen_random_uuid();
  INSERT INTO public.outbox (workspace_id, kind, method, payload, partition_key)
  SELECT s.workspace_id, 'webhook_delivery', 'post', jsonb_build_object(
    'schema','momo.webhook_delivery.v1', 'subscription_id',s.id, 'occurrence_id',occurrence_id,
    'event',jsonb_build_object('schema','momo.event.v0', 'id',event_id, 'kind',event_kind,
      'workspace_id',event_workspace_id, 'occurred_at',event_occurred_at, 'data',event_data)), s.id
  FROM public.event_subscription s
  WHERE s.workspace_id = event_workspace_id AND s.enabled AND event_kind = ANY(s.event_kinds)
    AND (s.scope = 'workspace' OR pg_catalog.current_setting('app.event_subscription_channel_scope_enabled', true) = 'true')
    AND public.event_subscription_scope_allows(s.workspace_id, s.id, channel_key::uuid);
END;
$$;
