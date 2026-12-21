-- 들어오는 웹훅 주소별 시간당·하루 실행 횟수 상한과 하루 PR 상한 칸을 더해요 (#7786, ADR-0235 D2 · D5 · D9).
ALTER TABLE webhook_installation
  ADD COLUMN max_runs_per_hour integer NOT NULL DEFAULT 6,
  ADD COLUMN max_runs_per_day integer NOT NULL DEFAULT 30,
  ADD COLUMN max_prs_per_day integer NOT NULL DEFAULT 5;

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_max_runs_per_hour_ck
    CHECK (max_runs_per_hour BETWEEN 1 AND 6),
  ADD CONSTRAINT webhook_installation_max_runs_per_day_ck
    CHECK (max_runs_per_day BETWEEN 1 AND 30),
  ADD CONSTRAINT webhook_installation_max_prs_per_day_ck
    CHECK (max_prs_per_day BETWEEN 1 AND 5);

-- 원글(message.props)을 고치지 않고 담당 사람 받은함 1건(paused · failed · 미수거)을
-- 허용하도록 inbox_item 무결성 검사 함수를 확장해요 (ADR-0235 D1 · D5 · D9, #7786).
-- SECURITY INVOKER + search_path 고정 유지; 일반 멘션 판정을 먼저 수행해 signal_state 권한이
-- 없는 역할(momo_notifier 등)의 기존 경로를 깨지 않아요.
CREATE OR REPLACE FUNCTION inbox_item_reasons_consistent(
  p_workspace uuid, p_member uuid, p_message uuid, p_reasons text[]
) RETURNS boolean AS $$
DECLARE
  v_reason text;
  v_ok     boolean;
BEGIN
  IF p_reasons IS NULL OR cardinality(p_reasons) = 0 THEN
    RETURN false;
  END IF;

  FOREACH v_reason IN ARRAY p_reasons LOOP
    IF v_reason = 'dm' THEN
      SELECT EXISTS (
        SELECT 1
          FROM message m
          JOIN channel c
            ON c.id = m.channel_id
           AND c.workspace_id = m.workspace_id
         WHERE m.id = p_message
           AND m.workspace_id = p_workspace
           AND c.kind = 'dm'::channel_kind
      ) INTO v_ok;
    ELSIF v_reason = 'reply_to_me' THEN
      SELECT EXISTS (
        SELECT 1
          FROM message m
          JOIN message q
            ON q.id = m.reply_to_id
           AND q.channel_id = m.channel_id
         WHERE m.id = p_message
           AND m.workspace_id = p_workspace
           AND q.author_member_id = p_member
      ) INTO v_ok;
    ELSIF v_reason = 'thread_reply' THEN
      SELECT EXISTS (
        SELECT 1
          FROM message m
         WHERE m.id = p_message
           AND m.workspace_id = p_workspace
           AND m.root_id IS NOT NULL
      ) INTO v_ok;
    ELSIF v_reason = 'mention' THEN
      -- 1) Standard message mention recorded in props.mention_member_ids.
      SELECT EXISTS (
        SELECT 1
          FROM message m
         WHERE m.id = p_message
           AND m.workspace_id = p_workspace
           AND jsonb_typeof(m.props -> 'mention_member_ids') = 'array'
           AND EXISTS (
             SELECT 1
               FROM jsonb_array_elements_text(m.props -> 'mention_member_ids') AS e(v)
              WHERE lower(e.v) = p_member::text
           )
      ) INTO v_ok;

      -- 2) ADR-0235 D1 · D5 · D9 (#7786): signal needing its assigned person's attention
      --    without mutating the immutable signal message (`props.mention_member_ids`).
      IF NOT COALESCE(v_ok, false)
         AND pg_catalog.has_table_privilege('public.signal_state', 'SELECT')
         AND pg_catalog.has_table_privilege('public.webhook_receipt', 'SELECT')
         AND pg_catalog.has_table_privilege('public.webhook_installation', 'SELECT') THEN
        SELECT EXISTS (
          SELECT 1
            FROM message m
            JOIN signal_state ss
              ON ss.workspace_id = m.workspace_id
             AND ss.message_id = m.id
            JOIN webhook_receipt wr
              ON wr.workspace_id = m.workspace_id
             AND wr.message_id = m.id
            JOIN webhook_installation wi
              ON wi.workspace_id = wr.workspace_id
             AND wi.id = wr.installation_id
           WHERE m.id = p_message
             AND m.workspace_id = p_workspace
             AND m.deleted_at IS NULL
             AND ss.status IN ('received', 'paused', 'failed')
             AND wi.channel_id = m.channel_id
             AND wi.assignee_member_id = p_member
             AND wi.signal_severity <> 'info'
             AND wi.revoked_at IS NULL
        ) INTO v_ok;
      END IF;
    ELSE
      RETURN false;
    END IF;

    IF NOT COALESCE(v_ok, false) THEN
      RETURN false;
    END IF;
  END LOOP;

  RETURN true;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = public, pg_temp;
