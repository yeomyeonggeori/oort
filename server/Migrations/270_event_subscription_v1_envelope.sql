-- 구독별 봉투 판을 고정하고 전달 분배 전에 발생 id를 한 번 발급해요 (#7660, ADR-0233).
ALTER TABLE event_subscription
  ADD COLUMN envelope_version text NOT NULL DEFAULT 'v0',
  ADD CONSTRAINT event_subscription_envelope_version_ck CHECK (envelope_version IN ('v0', 'v1'));
ALTER TABLE event_subscription ALTER COLUMN envelope_version SET DEFAULT 'v1';

CREATE FUNCTION keep_event_subscription_version() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.envelope_version IS DISTINCT FROM OLD.envelope_version THEN
    RAISE EXCEPTION 'immutable envelope version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER event_subscription_version_fixed BEFORE UPDATE OF envelope_version
  ON event_subscription FOR EACH ROW EXECUTE FUNCTION keep_event_subscription_version();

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
  IF message_key !~* uuid_pattern THEN RETURN; END IF;
  IF public.event_subscription_delivery_eligible(event_workspace_id, event_kind,
      event_id, channel_key::uuid, message_key::uuid) IS NOT TRUE THEN RETURN; END IF;

  occurrence_id := gen_random_uuid();
  INSERT INTO public.outbox (workspace_id, kind, method, payload, partition_key)
  SELECT s.workspace_id, 'webhook_delivery', 'post', jsonb_build_object(
    'schema','momo.webhook_delivery.v1', 'subscription_id',s.id, 'occurrence_id',occurrence_id,
    'event',jsonb_build_object('schema','momo.event.v0', 'id',event_id, 'kind',event_kind,
      'workspace_id',event_workspace_id, 'occurred_at',event_occurred_at, 'data',event_data)), s.id
  FROM public.event_subscription s
  WHERE s.workspace_id = event_workspace_id AND s.enabled AND event_kind = ANY(s.event_kinds);
END;
$$;
