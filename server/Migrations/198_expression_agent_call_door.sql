-- =============================================================================
-- 198_expression_agent_call_door.sql — #6145 (ADR-0218 §19 Y3 증보 2026-11-30, Accepted 2026-12-01)
--
-- 왜
--   Y3 「하루 시도」(에이전트당 지난 24시간 6회)는 문 나(카드 없는 등록)만 셌다. 문 가(먼저 제안 카드)에서 디코더까지
--   간 그림은 어디에서도 세지 않았다. 증보부터 두 문을 합쳐 같은 6회에 세고, 기록 자리는 192 의 호출 기록이다.
--
-- 무엇
--   expression_agent_call.door        'register'(문 나, 지금까지의 모든 행) | 'initiate'(문 가). 기본값 'register' —
--                                     문 가의 행이 없으면 오늘과 같다.
--   expression_agent_call.grant_id    NULL 허용. 문 가의 행에는 승인 기록이 없다.
--   outcome 'attempted'               문 가의 행: 디코더까지 가는 시도 한 칸. 태어날 때 끝난 행이다(settled_at 있음,
--                                     사유 없음, 표현 id 없음). 192 의 트리거가 그 뒤의 모든 UPDATE 를 막는다.
--
-- 지킬 줄 셋 (증보의 「지킬 줄 셋」)
--   1. 승인 기록이 없는 행은 「등록됨」이 될 수 없다 — expression_agent_call_registered_grant_ck.
--      문 나의 행은 승인 기록이 있다는 192 의 NOT NULL 은 expression_agent_call_door_ck 가 대신 쥔다.
--   2. 두 문의 요청 id 가 섞이지 않는다 — (워크스페이스, 에이전트, 요청 id) 유일은 문 나의 행에만 건다(부분 유니크).
--      문 가는 같은 요청 id 로 다시 불러도 시도마다 한 행이다(디코드에 실패한 재시도도 센다). 문 나의 재생은
--      door = 'register' 인 행만 읽는다(api).
--   3. 문 가의 행에도 청소가 닿는다 — 45일 청소는 행의 문과 무관하게 워크스페이스의 오래된 행을 지운다(api).
--
-- 바뀌지 않는 것
--   표 권한(192 의 expression-agent-grant-lockdown 블록 그대로) · RLS(ENABLE + FORCE + ws_isolation 그대로) ·
--   reason 의 닫힌 낱말 · 192 의 트리거. 새 표 · 새 역할 · 새 definer 없음. 다시 돌려도 같은 결과다.
-- =============================================================================

ALTER TABLE expression_agent_call
  ADD COLUMN IF NOT EXISTS door text NOT NULL DEFAULT 'register';

ALTER TABLE expression_agent_call
  ALTER COLUMN grant_id DROP NOT NULL;

ALTER TABLE expression_agent_call
  DROP CONSTRAINT IF EXISTS expression_agent_call_outcome_check;
ALTER TABLE expression_agent_call
  ADD CONSTRAINT expression_agent_call_outcome_check
  CHECK (outcome IN ('pending', 'registered', 'refused', 'attempted'));

-- 문 나의 행 = 승인 기록이 있는 행, 문 가의 행 = 'attempted' 행.
ALTER TABLE expression_agent_call
  DROP CONSTRAINT IF EXISTS expression_agent_call_door_ck;
ALTER TABLE expression_agent_call
  ADD CONSTRAINT expression_agent_call_door_ck
  CHECK (door IN ('register', 'initiate')
         AND (door = 'register') = (grant_id IS NOT NULL)
         AND (door = 'initiate') = (outcome = 'attempted'));

-- 지킬 줄 1.
ALTER TABLE expression_agent_call
  DROP CONSTRAINT IF EXISTS expression_agent_call_registered_grant_ck;
ALTER TABLE expression_agent_call
  ADD CONSTRAINT expression_agent_call_registered_grant_ck
  CHECK (outcome <> 'registered' OR grant_id IS NOT NULL);

-- 지킬 줄 2: 192 의 유일 제약을 문 나의 행에만 거는 부분 유니크로 바꾼다(이름은 그대로).
ALTER TABLE expression_agent_call
  DROP CONSTRAINT IF EXISTS expression_agent_call_request_uq;
CREATE UNIQUE INDEX IF NOT EXISTS expression_agent_call_request_uq
  ON expression_agent_call (workspace_id, agent_member_id, client_request_id)
  WHERE door = 'register';

COMMENT ON COLUMN expression_agent_call.door IS
  '#6145 (ADR-0218 §19 Y3 증보 2026-11-30): register = the card-less register tool (a grant, unique request id, settles once); initiate = one attempt of an unasked expression.create card that reaches the decoder (no grant, outcome attempted, born settled). Both count toward the day''s six attempts.';
