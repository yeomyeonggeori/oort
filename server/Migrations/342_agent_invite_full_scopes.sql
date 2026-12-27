-- 초대가 바로 줄 수 있는 권한 묶음 둘 — 닫힌 다섯과 연결이 가질 수 있는 전부 (#8092, ADR-0162 증보 20 SY1)
-- =============================================================================
-- 342_agent_invite_full_scopes.sql
--
-- agent_invite_scopes_ck 하나를 바꾼다. 바로 들어오는 초대(entry = 'direct')의 권한은 둘 가운데 하나와 정확히 같다.
--   다섯   처음 값. 321과 같은 묶음
--   여덟   초대한 사람이 그 초대에서 고른 전 권한. hosted_agent_connection_scopes_ck(154)의 어휘 전부
-- 둘 사이의 묶음은 없다. 번호 맞추기(entry = 'number')의 줄은 321 그대로다.
--
-- 승인한 권한은 만든 뒤 바뀌지 않으므로(agent_invite_guard_trg) 있던 초대는 넓어지지 않는다. 있던 줄은 모두 다섯이다.
-- 서버가 여는 길이라 이 파일만으로 넓어지는 초대는 0이다. 서버를 되돌리면 여덟짜리 초대가 새로 생기지 않는다.
-- LOCK NOTE: 작은 표 하나의 CHECK 교체. 표를 한 번 훑는다.
-- =============================================================================
SET LOCAL lock_timeout = '5s';

ALTER TABLE agent_invite
  DROP CONSTRAINT agent_invite_scopes_ck,
  ADD CONSTRAINT agent_invite_scopes_ck CHECK (
    (entry = 'direct'
      AND ((cardinality(approved_scopes) = 5
          AND approved_scopes @> ARRAY['agent:port:connect', 'agent:inbox:read', 'agent:jobs:read',
                                       'agent:runs:callback', 'messages:write']::text[])
        OR (cardinality(approved_scopes) = 8
          AND approved_scopes @> ARRAY['agent:port:connect', 'agent:inbox:read', 'messages:read',
                                       'messages:write', 'agent:jobs:read', 'agent:runs:callback',
                                       'workspace:propose', 'workspace:initiate']::text[])))
    OR (entry = 'number'
      AND 'agent:port:connect' = ANY (approved_scopes)
      AND approved_scopes <@ ARRAY['agent:port:connect', 'agent:inbox:read', 'messages:read',
                                   'messages:write', 'agent:jobs:read', 'agent:runs:callback',
                                   'workspace:propose', 'workspace:initiate']::text[]));
