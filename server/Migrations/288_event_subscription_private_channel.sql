-- 비공개 채널 단일 구독 전달 허용과 서버 안내 줄 제외를 반영해요 (#7732, ADR-0233 D4 · 불변식 3).
CREATE OR REPLACE FUNCTION event_subscription_scope_allows(
  p_workspace_id uuid,
  p_subscription_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_workspace_id IS NOT NULL
     AND p_subscription_id IS NOT NULL
     AND p_channel_id IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM public.event_subscription s
         JOIN public.channel c
           ON c.workspace_id = p_workspace_id
          AND c.id = p_channel_id
        WHERE s.workspace_id = p_workspace_id
          AND s.id = p_subscription_id
          AND c.archived_at IS NULL
          AND (
            (s.scope = 'workspace' AND c.kind = 'public'::public.channel_kind)
            OR (
              s.scope = 'channels'
              AND (
                (c.kind = 'public'::public.channel_kind AND p_channel_id = ANY(s.channel_ids))
                OR (
                  c.kind = 'private'::public.channel_kind
                  AND cardinality(s.channel_ids) = 1
                  AND s.channel_ids[1] = p_channel_id
                )
              )
            )
          )
     )
$$;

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
         AND EXISTS (
           SELECT 1
             FROM public.channel c
            WHERE c.workspace_id = p_workspace_id
              AND c.id = p_channel_id
              AND c.kind IN ('public'::public.channel_kind, 'private'::public.channel_kind)
              AND c.archived_at IS NULL
         )
         AND (p_message_id IS NULL OR p_message_id = p_event_id)
         AND EXISTS (
           SELECT 1
             FROM public.message m
            WHERE m.workspace_id = p_workspace_id
              AND m.id = p_event_id
              AND m.channel_id = p_channel_id
              AND m.deleted_at IS NULL
              AND m.type <> 'system'::public.message_type
              AND COALESCE(m.props ->> 'kind', '') <> 'event_subscription_channel_notice'
              AND NOT public.event_subscription_message_has_connector_marker(m.props)
         )
       WHEN p_event_kind = 'work.status_changed' THEN
         p_channel_id IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM public.channel c
            WHERE c.workspace_id = p_workspace_id
              AND c.id = p_channel_id
              AND c.kind IN ('public'::public.channel_kind, 'private'::public.channel_kind)
              AND c.archived_at IS NULL
         )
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
         AND EXISTS (
           SELECT 1
             FROM public.channel c
            WHERE c.workspace_id = p_workspace_id
              AND c.id = p_channel_id
              AND c.kind IN ('public'::public.channel_kind, 'private'::public.channel_kind)
              AND c.archived_at IS NULL
         )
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
