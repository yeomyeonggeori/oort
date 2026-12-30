-- #8092, ADR-0193 D28 증보 2026-12-30. 사람이 고른 비서의 얼굴.
-- 기존 연결은 NULL 그대로 둔다. hosted_agent_connection의 RLS와 권한은 그대로다.
-- LOCK NOTE: 작은 연결 표에 기본값 없는 칸 하나를 더하고 CHECK를 검사한다.
SET LOCAL lock_timeout = '5s';

ALTER TABLE hosted_agent_connection
  ADD COLUMN product text NULL
    CONSTRAINT hosted_agent_connection_product_ck
    CHECK (product IN ('muse', 'dots', 'grokbot', 'pickle', 'hermes'));

COMMENT ON COLUMN hosted_agent_connection.product IS
  'ADR-0193 D28 #8092: 초대·연결한 사람이 고른 제품. 명부 얼굴에만 쓴다.';
