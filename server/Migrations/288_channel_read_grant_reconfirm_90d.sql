-- =============================================================================
-- channel_read_grant_reconfirm_90d — #7758 (ADR-0229 D2 R29 · D3 「읽는 단계」)
--
-- agent_channel_access_notification에 90일 다시 확인 알림 종류('reconfirm_90d')를
-- 추가한다. 기존 표의 RLS FORCE, ws_isolation, dedup 유니크 색인, momo_app 전용
-- 역할 잠금은 그대로 유지한다.
-- =============================================================================

ALTER TABLE agent_channel_access_notification
  DROP CONSTRAINT agent_channel_access_notification_kind_ck;

ALTER TABLE agent_channel_access_notification
  ADD CONSTRAINT agent_channel_access_notification_kind_ck CHECK (
    kind IN ('fallback_decision_needed', 'execution_place_moved_outside', 'reconfirm_90d')
  );

ALTER TABLE agent_channel_access_notification
  DROP CONSTRAINT agent_channel_access_notification_shape_ck;

ALTER TABLE agent_channel_access_notification
  ADD CONSTRAINT agent_channel_access_notification_shape_ck CHECK (
    (kind = 'fallback_decision_needed'
       AND request_id IS NOT NULL
       AND grant_id IS NULL
       AND requested_tier IN ('since_approved', 'history')
       AND execution_place IS NULL)
    OR (kind = 'execution_place_moved_outside'
       AND request_id IS NULL
       AND grant_id IS NOT NULL
       AND requested_tier IS NULL
       AND execution_place IN ('local_machine', 'external_connection'))
    OR (kind = 'reconfirm_90d'
       AND request_id IS NULL
       AND grant_id IS NOT NULL
       AND requested_tier IN ('since_approved', 'history')
       AND execution_place IS NULL)
  );
