-- 주인 없는 구독 알림 · 비공개 채널 관리자 0명 자동 멈춤 알림 표를 더해요 (#7733, ADR-0233 D4 · ADR-0229 R19 · R24 · R33 · R83).
-- 채널 이름 · 채널 id · 받는 주소 · 서명 비밀 · 글 본문 열을 두지 않아 구조적으로 비노출을 보장해요.
CREATE TABLE IF NOT EXISTS event_subscription_notice (
  id                  uuid        PRIMARY KEY DEFAULT uuidv7(),
  workspace_id        uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  subscription_id     uuid        NOT NULL REFERENCES event_subscription(id) ON DELETE CASCADE,
  recipient_member_id uuid        NOT NULL,
  kind                text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  read_at             timestamptz,

  CONSTRAINT event_subscription_notice_recipient_fk
    FOREIGN KEY (workspace_id, recipient_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT event_subscription_notice_kind_ck CHECK (
    kind IN ('orphaned', 'auto_paused_no_channel_admin')
  ),
  CONSTRAINT event_subscription_notice_read_at_ck CHECK (
    read_at IS NULL OR read_at >= created_at
  )
);

COMMENT ON TABLE event_subscription_notice IS
  '#7733 (ADR-0233 D4 · ADR-0229 R19/R24/R33/R83): admin inbox notices for orphaned subscriptions and auto-paused private-channel subscriptions. Carries no channel name, channel id, destination URL, signing secret, or message body. FORCE RLS + momo_app SELECT/INSERT/UPDATE.';

CREATE UNIQUE INDEX IF NOT EXISTS event_subscription_notice_orphaned_uq
  ON event_subscription_notice (workspace_id, subscription_id, recipient_member_id)
  WHERE kind = 'orphaned';

CREATE INDEX IF NOT EXISTS event_subscription_notice_inbox_idx
  ON event_subscription_notice (workspace_id, recipient_member_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS event_subscription_notice_unread_idx
  ON event_subscription_notice (workspace_id, recipient_member_id)
  WHERE read_at IS NULL;

ALTER TABLE event_subscription_notice ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscription_notice FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON event_subscription_notice;
CREATE POLICY ws_isolation ON event_subscription_notice
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN event-subscription-notice-lockdown (#7733, ADR-0233 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.event_subscription_notice') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.event_subscription_notice FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.event_subscription_notice FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.event_subscription_notice TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.event_subscription_notice', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on event_subscription_notice',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END event-subscription-notice-lockdown
