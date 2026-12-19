-- 나가는 이벤트 구독에 message.created 종류와 본문 싣기(include_body) 칸을 더해요 (#7720, ADR-0233 D2 · D3 · D4).
ALTER TABLE event_subscription
  ADD COLUMN include_body boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT event_subscription_event_kinds_ck,
  ADD CONSTRAINT event_subscription_event_kinds_ck CHECK (
    cardinality(event_kinds) BETWEEN 1 AND 4
    AND event_kinds <@ ARRAY['mention','approval_request','work.status_changed','message.created']::text[]
    AND (NOT ('message.created' = ANY(event_kinds)) OR (envelope_version = 'v1' AND format = 'oort'))
  );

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
     AND CASE
       WHEN p_event_kind IN ('mention', 'approval_request', 'message.created') THEN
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
       WHEN p_event_kind = 'work.status_changed' THEN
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
