-- #7452 ADR-0216 D19 · D24, ADR-0222 G5. 업무 읽기·쓰기 범위와 생성 재시도 키, 생성·종료 경로.
ALTER TABLE token DROP CONSTRAINT IF EXISTS token_dev_scopes_ck;
ALTER TABLE token
  ADD CONSTRAINT token_dev_scopes_ck
    CHECK (
      kind::text <> 'dev'
      OR (scopes <@ ARRAY['dev:identity', 'dev:channels:read', 'dev:messages:read',
                          'dev:messages:write', 'dev:inbox:read', 'dev:search',
                          'dev:reactions:write', 'dev:dms:open', 'dev:read-state:write',
                          'dev:members:read', 'dev:work:read', 'dev:work:write']::text[]
          AND 'dev:identity' = ANY(scopes)
          AND (NOT (scopes @> ARRAY['dev:work:write']::text[])
               OR scopes @> ARRAY['dev:work:read']::text[]))
    );

ALTER TABLE dev_login_authorization DROP CONSTRAINT IF EXISTS dev_login_authorization_scope_ck;
ALTER TABLE dev_login_authorization
  ADD CONSTRAINT dev_login_authorization_scope_ck CHECK (
    requested_scopes <@ ARRAY[
      'dev:identity', 'dev:channels:read', 'dev:messages:read', 'dev:messages:write',
      'dev:inbox:read', 'dev:search', 'dev:reactions:write', 'dev:dms:open',
      'dev:read-state:write', 'dev:members:read', 'dev:work:read', 'dev:work:write'
    ]::text[]
    AND 'dev:identity' = ANY(requested_scopes)
    AND approved_scopes <@ requested_scopes
    AND (NOT (approved_scopes @> ARRAY['dev:work:write']::text[])
         OR approved_scopes @> ARRAY['dev:work:read']::text[])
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
          'dev:members:read', 'dev:work:read', 'dev:work:write'
        ]::text[]
        AND 'dev:identity' = ANY(allowed_scopes)
        AND (NOT (allowed_scopes @> ARRAY['dev:work:write']::text[])
             OR allowed_scopes @> ARRAY['dev:work:read']::text[])
      )
    );

ALTER TABLE work_item
  ADD COLUMN IF NOT EXISTS created_via text,
  ADD COLUMN IF NOT EXISTS closed_via text,
  ADD COLUMN IF NOT EXISTS client_request_id text,
  ADD COLUMN IF NOT EXISTS client_request_title_hash text;

ALTER TABLE work_item DROP CONSTRAINT IF EXISTS work_item_dev_origin_ck;
ALTER TABLE work_item ADD CONSTRAINT work_item_dev_origin_ck CHECK (
  (created_via IS NULL OR created_via = 'dev')
  AND (closed_via IS NULL OR (closed_via = 'dev' AND state IN ('done', 'cancelled')))
);

ALTER TABLE work_item DROP CONSTRAINT IF EXISTS work_item_client_request_ck;
ALTER TABLE work_item ADD CONSTRAINT work_item_client_request_ck CHECK (
  (client_request_id IS NULL AND client_request_title_hash IS NULL)
  OR (client_request_id IS NOT NULL AND client_request_title_hash IS NOT NULL
      AND client_request_id COLLATE "C" ~ '^[A-Za-z0-9_-]{1,128}$'
      AND client_request_title_hash COLLATE "C" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS work_item_client_request_uq
  ON work_item (workspace_id, created_by_member_id, client_request_id)
  WHERE client_request_id IS NOT NULL;
