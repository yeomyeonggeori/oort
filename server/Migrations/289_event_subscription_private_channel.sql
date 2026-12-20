-- 비공개 채널 단일 구독 승인 · 사후 전환 차단 · 생성 멱등 · 서버 안내 줄 제외를 반영해요 (#7732, ADR-0233 D4 · 불변식 3).
ALTER TABLE event_subscription
  ADD COLUMN IF NOT EXISTS approved_private_channel_id uuid,
  ADD COLUMN IF NOT EXISTS client_request_id text,
  ADD COLUMN IF NOT EXISTS client_request_fingerprint text;

ALTER TABLE event_subscription
  DROP CONSTRAINT IF EXISTS event_subscription_private_approval_ck;
ALTER TABLE event_subscription
  ADD CONSTRAINT event_subscription_private_approval_ck CHECK (
    approved_private_channel_id IS NULL
    OR (
      scope = 'channels'
      AND cardinality(channel_ids) = 1
      AND channel_ids[1] = approved_private_channel_id
    )
  );

ALTER TABLE event_subscription
  DROP CONSTRAINT IF EXISTS event_subscription_client_request_ck;
ALTER TABLE event_subscription
  ADD CONSTRAINT event_subscription_client_request_ck CHECK (
    (client_request_id IS NULL AND client_request_fingerprint IS NULL)
    OR (
      client_request_id IS NOT NULL
      AND client_request_fingerprint IS NOT NULL
      AND client_request_id COLLATE "C" ~ '^[A-Za-z0-9_-]{1,128}$'
      AND client_request_fingerprint COLLATE "C" ~ '^[0-9a-f]{64}$'
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS event_subscription_client_request_uq
  ON event_subscription (workspace_id, created_by, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION invalidate_event_subscription_private_approval()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.kind IS DISTINCT FROM NEW.kind THEN
    UPDATE public.event_subscription
       SET approved_private_channel_id = NULL
     WHERE workspace_id = NEW.workspace_id
       AND approved_private_channel_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS channel_kind_invalidate_event_subscription_approval_trg ON public.channel;
CREATE TRIGGER channel_kind_invalidate_event_subscription_approval_trg
  AFTER UPDATE OF kind ON public.channel
  FOR EACH ROW
  WHEN (OLD.kind IS DISTINCT FROM NEW.kind)
  EXECUTE FUNCTION public.invalidate_event_subscription_private_approval();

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
                (
                  c.kind = 'public'::public.channel_kind
                  AND p_channel_id = ANY(s.channel_ids)
                  AND s.approved_private_channel_id IS NULL
                )
                OR (
                  c.kind = 'private'::public.channel_kind
                  AND cardinality(s.channel_ids) = 1
                  AND s.channel_ids[1] = p_channel_id
                  AND s.approved_private_channel_id = p_channel_id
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
