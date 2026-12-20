-- =============================================================================
-- workspace_dev_access_policy — #6695 (ADR-0216 D3 · 증보 D16)
--
-- 워크스페이스마다 「명령줄 · AI 도구 접근」 스위치(`policy`)와 연결에 허락하는 범위 상한
-- (`allowed_scopes`)을 저장하는 테넌트 표.
--
-- 설계 규칙:
--   1) 기본 키 `workspace_id`: 한 워크스페이스당 최대 1행. 아무것도 바꾸지 않은 워크스페이스는
--      행이 없으며, 런타임은 `policy = 'admins'`, `allowed_scopes = NULL`(모두 허락)으로 읽는다.
--   2) `policy`: `'admins'` | `'members'` | `'off'` 닫힌 세 값(CHECK).
--   3) `allowed_scopes`: NULL이면 상한 없음(현재 발급 가능한 `dev:` 범위 모두 허락).
--      값이 있으면 `dev:` 어휘의 부분집합이며 `dev:identity`(내 연결 확인 · 스스로 끊기)를
--      반드시 포함한다(CHECK).
--   4) `updated_by`: 마지막으로 바꾼 워크스페이스 멤버(같은 워크스페이스의 멤버임을 복합 FK로
--      보장하며, 멤버가 하드 삭제되어도 `workspace_id`는 유지하고 `updated_by`만 NULL로 둔다).
--   5) 일반 설정 표(`workspace.settings`)와 분리된 전용 표이며, 전용 라우트
--      `PATCH /v1/workspaces/{ws}/dev-access`(공간 주인 · 관리자의 앱 사람 세션)만 쓴다.
--   6) RLS: `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
--      세션 값 `app.workspace_id`가 빈 문자열일 때 오류가 아니라 0행이 나오도록
--      `NULLIF(current_setting('app.workspace_id', true), '')::uuid`를 쓴다.
--   7) 역할 잠금(`dev-access-policy-lockdown`): RLS를 받는 API 역할(`momo_app`)만
--      SELECT/INSERT/UPDATE를 갖고 DELETE는 갖지 않는다. BYPASSRLS 역할(`momo_relay`,
--      `momo_worker`, `momo_notifier`, `momo_platform_admin`)과 `SET ROLE` 대상
--      (`momo_helper_read`, `momo_memory`) 및 `PUBLIC`의 권한은 0이다.
--   8) `schema_v0.sql`과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS workspace_dev_access_policy (
  workspace_id    uuid        PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  policy          text        NOT NULL DEFAULT 'admins',
  allowed_scopes  text[]      NULL,
  updated_by      uuid        NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_dev_access_policy_updated_by_fk
    FOREIGN KEY (workspace_id, updated_by)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (updated_by),
  CONSTRAINT workspace_dev_access_policy_value_ck
    CHECK (policy IN ('admins', 'members', 'off')),
  CONSTRAINT workspace_dev_access_policy_allowed_scopes_ck
    CHECK (
      allowed_scopes IS NULL
      OR (
        allowed_scopes <@ ARRAY[
          'dev:identity',
          'dev:channels:read',
          'dev:messages:read',
          'dev:messages:write',
          'dev:inbox:read'
        ]::text[]
        AND 'dev:identity' = ANY(allowed_scopes)
      )
    )
);

COMMENT ON TABLE workspace_dev_access_policy IS
  'ADR-0216 D3 & amendment D16 (#6695): per-workspace developer-access switch (admins|members|off) and allowed scope ceiling. Absent row means admins + all dev scopes allowed. FORCE RLS binds workspace_id; privileges locked to momo_app (SELECT, INSERT, UPDATE) alone.';
COMMENT ON COLUMN workspace_dev_access_policy.policy IS
  'ADR-0216 D3: admins | members | off. Evaluated on every issuance and use; narrowing/off revokes affected developer tokens and pending browser logins in the same transaction.';
COMMENT ON COLUMN workspace_dev_access_policy.allowed_scopes IS
  'ADR-0216 amendment D16: NULL means all dev scopes allowed; otherwise a subset of dev scopes that always includes dev:identity. Evaluated on every issuance and use without revoking existing credentials.';
COMMENT ON COLUMN workspace_dev_access_policy.updated_by IS
  'Workspace owner/admin human member who last changed the policy or scope cap via PATCH /v1/workspaces/{ws}/dev-access.';

ALTER TABLE workspace_dev_access_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_dev_access_policy FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON workspace_dev_access_policy;
CREATE POLICY ws_isolation ON workspace_dev_access_policy
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN dev-access-policy-lockdown (#6695; ADR-0216 D3 · 증보 D16). Identical in the
-- workspace_dev_access_policy migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on workspace_dev_access_policy (SELECT,
-- INSERT, UPDATE — no DELETE; workspace cascade runs as the table owner). Every BYPASSRLS runtime
-- role (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every SET ROLE target
-- (momo_helper_read, momo_memory) holds zero privileges. Idempotent and order-proof: a pass before
-- the table or roles exist finishes what it can, and the pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_dev_access_policy'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END dev-access-policy-lockdown
