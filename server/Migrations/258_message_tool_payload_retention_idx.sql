-- #7414: 내장 에이전트 도구 글(tool_call·tool_result) 30일 보존 정리용 부분 인덱스 (ADR-0196 증보 2026-12-14 D29, ADR-0200)
--
-- 내장 에이전트 도구 글의 보존 기한(기본 30일) 정리 스윕이 message 전체를 순차 스캔하지 않도록
-- 아직 비워지지 않은 tool_call · tool_result 행만 좁혀 인덱싱한다.
-- 승인 카드의 결과 줄(approval_id · momo.action_result · bundle_of · rejected/expired/cancelled)은
-- 처음부터 인덱스에서 제외하고, 정리 뒤 payload_expired=true 가 찍힌 행도 인덱스에서 빠진다.
-- 새 표 · 새 SECURITY DEFINER 함수 · schema_v0.sql 변경 없음; 기존 message RLS · 권한 그대로.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);

  CREATE INDEX IF NOT EXISTS message_tool_payload_retention_idx
    ON public.message (created_at, workspace_id, id)
    WHERE type IN ('tool_call'::public.message_type, 'tool_result'::public.message_type)
      AND NOT (props @> '{"payload_expired": true}'::jsonb)
      AND NOT (props ?| ARRAY['approval_id', 'momo.action_result', 'bundle_of'])
      AND COALESCE(props ->> 'status', '') NOT IN ('rejected', 'expired', 'cancelled')
      AND COALESCE(props ->> 'code', '') NOT IN ('approval_rejected', 'approval_expired', 'human_cancelled');
END $$;
