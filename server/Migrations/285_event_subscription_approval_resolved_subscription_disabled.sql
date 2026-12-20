-- 나가는 이벤트 구독에 approval.resolved · subscription.disabled 종류와 적격 판정을 더해요 (#7734, ADR-0233 D2 · D3 · D7).
ALTER TABLE event_subscription
  DROP CONSTRAINT event_subscription_event_kinds_ck,
  ADD CONSTRAINT event_subscription_event_kinds_ck CHECK (
    cardinality(event_kinds) BETWEEN 1 AND 6
    AND event_kinds <@ ARRAY['mention','approval_request','work.status_changed','message.created','approval.resolved','subscription.disabled']::text[]
    AND (
      NOT (event_kinds && ARRAY['message.created','approval.resolved','subscription.disabled']::text[])
      OR (envelope_version = 'v1' AND format = 'oort')
    )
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
     AND CASE
       WHEN p_event_kind IN ('mention', 'approval_request', 'message.created') THEN
         p_channel_id IS NOT NULL
         AND public.event_subscription_channel_eligible(p_workspace_id, p_channel_id)
         AND (p_message_id IS NULL OR p_message_id = p_event_id)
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
         p_channel_id IS NOT NULL
         AND public.event_subscription_channel_eligible(p_workspace_id, p_channel_id)
         AND EXISTS (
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
       WHEN p_event_kind = 'approval.resolved' THEN
         p_channel_id IS NOT NULL
         AND public.event_subscription_channel_eligible(p_workspace_id, p_channel_id)
         AND EXISTS (
           SELECT 1
             FROM public.approval a
            WHERE a.workspace_id = p_workspace_id
              AND a.id = p_event_id
              AND a.channel_id = p_channel_id
              AND a.status <> 'pending'::public.approval_status
              AND (p_message_id IS NULL OR a.request_message_id = p_message_id)
              AND NOT EXISTS (
                SELECT 1
                  FROM public.message rm
                 WHERE rm.workspace_id = a.workspace_id
                   AND rm.id = a.request_message_id
                   AND public.event_subscription_message_has_connector_marker(rm.props)
              )
         )
       WHEN p_event_kind = 'subscription.disabled' THEN
         p_channel_id IS NULL
         AND p_message_id IS NULL
         AND EXISTS (
           SELECT 1
             FROM public.event_subscription ds
            WHERE ds.workspace_id = p_workspace_id
              AND ds.id = p_event_id
              AND ds.disabled_reason IS DISTINCT FROM 'disabled_by_admin'
         )
       ELSE false
     END
$$;
