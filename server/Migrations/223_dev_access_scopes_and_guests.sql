-- 220 (#6817 · ADR-0216 증보 D13 · D15 · D16 · D29): 사람용 연결의 새 범위 다섯 · 표시용 도구 둘 · 「게스트의 연결 허용」 열 · 스위치 기본값 members.
--
-- 바꾸는 것(더하기만, 기존 migration · schema_v0.sql은 그대로):
--   1) token_dev_scopes_ck — dev 행이 가질 수 있는 범위에 dev:search · dev:reactions:write ·
--      dev:dms:open · dev:read-state:write · dev:members:read 를 더한다. 업무 범위(dev:work:*)는
--      업무 화면과 같은 승격의 자기 migration 몫이라 여기에 없다(증보 D19 · R35).
--   2) token_dev_tool_ck — 표시용 도구 값에 grok_build · antigravity 를 더한다(판정에 쓰지 않음, F-37).
--   3) dev_login_authorization_scope_ck — 브라우저 로그인의 요청 · 승인 범위도 같은 어휘로 넓힌다.
--   4) workspace_dev_access_policy_allowed_scopes_ck — 관리자 상한이 새 범위를 이름으로 가질 수 있게 넓힌다.
--   5) workspace_dev_access_policy.guests_allowed — 「게스트의 연결 허용」(처음 값 켬, 증보 D16 · D29).
--      끄면 폐기하지 않고 다음 요청부터 거절한다(런타임 판정). 열은 전용 라우트
--      PATCH /v1/workspaces/{ws}/dev-access 만 쓴다. 표의 RLS FORCE · 역할 잠금(217)은 표 단위라 그대로다.
--   6) workspace_dev_access_policy.policy 의 기본값 'members'(증보 D13 · O6). 런타임은 행이 없을 때도
--      members 로 읽는다(momo-auth FIXED_POLICY).
-- 범위 · 도구 밖의 값은 계속 DB가 거절한다. 다시 돌려도 안전하다(멱등).

ALTER TABLE token DROP CONSTRAINT IF EXISTS token_dev_scopes_ck;
ALTER TABLE token
  ADD CONSTRAINT token_dev_scopes_ck
    CHECK (
      kind::text <> 'dev'
      OR (scopes <@ ARRAY['dev:identity', 'dev:channels:read', 'dev:messages:read',
                          'dev:messages:write', 'dev:inbox:read', 'dev:search',
                          'dev:reactions:write', 'dev:dms:open', 'dev:read-state:write',
                          'dev:members:read']::text[]
          AND 'dev:identity' = ANY(scopes))
    );

ALTER TABLE token DROP CONSTRAINT IF EXISTS token_dev_tool_ck;
ALTER TABLE token
  ADD CONSTRAINT token_dev_tool_ck
    CHECK (
      kind::text <> 'dev'
      OR (dev_tool IS NOT NULL
          AND dev_tool IN ('claude_code', 'codex', 'cli', 'other', 'grok_build', 'antigravity'))
    );

ALTER TABLE dev_login_authorization DROP CONSTRAINT IF EXISTS dev_login_authorization_scope_ck;
ALTER TABLE dev_login_authorization
  ADD CONSTRAINT dev_login_authorization_scope_ck CHECK (
    requested_scopes <@ ARRAY[
      'dev:identity', 'dev:channels:read', 'dev:messages:read', 'dev:messages:write',
      'dev:inbox:read', 'dev:search', 'dev:reactions:write', 'dev:dms:open',
      'dev:read-state:write', 'dev:members:read'
    ]::text[]
    AND 'dev:identity' = ANY(requested_scopes)
    AND approved_scopes <@ requested_scopes
    AND (status = 'denied' OR 'dev:identity' = ANY(approved_scopes))
  );

ALTER TABLE workspace_dev_access_policy
  DROP CONSTRAINT IF EXISTS workspace_dev_access_policy_allowed_scopes_ck;
ALTER TABLE workspace_dev_access_policy
  ADD CONSTRAINT workspace_dev_access_policy_allowed_scopes_ck
    CHECK (
      allowed_scopes IS NULL
      OR (
        allowed_scopes <@ ARRAY[
          'dev:identity',
          'dev:channels:read',
          'dev:messages:read',
          'dev:messages:write',
          'dev:inbox:read',
          'dev:search',
          'dev:reactions:write',
          'dev:dms:open',
          'dev:read-state:write',
          'dev:members:read'
        ]::text[]
        AND 'dev:identity' = ANY(allowed_scopes)
      )
    );

ALTER TABLE workspace_dev_access_policy
  ADD COLUMN IF NOT EXISTS guests_allowed boolean NOT NULL DEFAULT true;

ALTER TABLE workspace_dev_access_policy
  ALTER COLUMN policy SET DEFAULT 'members';

COMMENT ON TABLE workspace_dev_access_policy IS
  'ADR-0216 D3 & amendment D13/D16/D29 (#6695, #6817): per-workspace developer-access switch (admins|members|off), allowed scope ceiling and guests-allowed toggle. Absent row means members + all dev scopes allowed + guests allowed. FORCE RLS binds workspace_id; privileges locked to momo_app (SELECT, INSERT, UPDATE) alone.';
COMMENT ON COLUMN workspace_dev_access_policy.guests_allowed IS
  'ADR-0216 amendment D16/D29: whether a guest member may hold and use a developer connection (read scopes only). Turning it off revokes nothing; guests are refused from their next request. Changed only via PATCH /v1/workspaces/{ws}/dev-access.';
