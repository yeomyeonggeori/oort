-- member_appearance: 멤버마다 내 기기끼리 맞추는 모양 문서 하나 (#6667, ADR-0174 증보 2026-11-30 S3)
-- =============================================================================
-- member_appearance — #6667 (ADR-0174 증보 2026-11-30 S1 ~ S4 · 증보 A S9 2)
--
-- 내 기기끼리 맞추기(동기화)를 켠 사람의 모양 문서 하나를 워크스페이스 멤버
-- 단위로 보관하는 테넌트 표.
--
-- 설계 규칙:
--   1) 기본 키 `(workspace_id, member_id)`: 한 워크스페이스 안의 한 사람당 최대 1행.
--      아무도 켜지 않은 공간에서는 0행이다(서버가 스스로 행을 만들지 않는다).
--   2) 복합 외래 키 `(workspace_id, member_id) -> member (workspace_id, id) ON DELETE CASCADE`:
--      서로 다른 공간의 멤버를 가리키는 쓰기를 DB 층에서 막고, 멤버 행이 지워지면
--      모양 행도 함께 지워진다.
--   3) `doc`는 반드시 JSON 객체(`jsonb_typeof(doc) = 'object'`)이고 직렬화 크기가
--      16,384바이트(16KB) 이하다. `rev`는 1 이상의 단조 증가 정수다.
--   4) RLS: `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
--      `member_appearance_owner` 정책은 `app.workspace_id`와 서버 인증 미들웨어가
--      묶는 `app.requester_member_id`를 모두 비교하며, 빈 문자열일 때 오류가 아니라
--      0행이 되도록 `NULLIF(..., '')::uuid`를 쓴다.
--   5) 역할 잠금(`member-appearance-lockdown`): RLS를 받는 API 역할(`momo_app`)만
--      SELECT/INSERT/UPDATE/DELETE를 갖고, BYPASSRLS 역할(`momo_relay`, `momo_worker`,
--      `momo_notifier`, `momo_platform_admin`)과 `SET ROLE` 대상(`momo_helper_read`,
--      `momo_memory`) 및 `PUBLIC`의 권한은 0이다. 새 BYPASSRLS 역할은 0개다.
--   6) 실시간 이벤트(outbox)와 감사 행은 만들지 않는다. `schema_v0.sql`과 기존
--      migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS member_appearance (
  workspace_id uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  member_id    uuid        NOT NULL,
  doc          jsonb       NOT NULL,
  rev          bigint      NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, member_id),
  CONSTRAINT member_appearance_member_fkey
    FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT member_appearance_doc_object_ck
    CHECK (jsonb_typeof(doc) = 'object'),
  CONSTRAINT member_appearance_doc_size_ck
    CHECK (octet_length(doc::text) <= 16384),
  CONSTRAINT member_appearance_rev_ck
    CHECK (rev >= 1)
);

COMMENT ON TABLE member_appearance IS
  'ADR-0174 S1-S4 (#6667): member-owned synced appearance document (closed values only, max 16KB, optimistic rev). FORCE RLS binds workspace_id and app.requester_member_id; privileges locked to momo_app alone.';
COMMENT ON COLUMN member_appearance.member_id IS
  'Owning human member. Composite FK to member(workspace_id, id) ON DELETE CASCADE; API exposes /members/me only.';
COMMENT ON COLUMN member_appearance.doc IS
  'Closed-schema appearance JSON object (<= 16384 bytes). No local photos, animated refs, glass, font names, user: themes, icons, or shortcuts.';
COMMENT ON COLUMN member_appearance.rev IS
  'Monotonic positive integer revision bumped on every CAS write; absent row behaves as rev 0 on the wire.';

ALTER TABLE member_appearance ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_appearance FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS member_appearance_owner ON member_appearance;
CREATE POLICY member_appearance_owner ON member_appearance
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND member_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND member_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  );

-- BEGIN member-appearance-lockdown (#6667; ADR-0174 S3 · S4 · S9 2). Identical in the
-- member_appearance migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on member_appearance (SELECT, INSERT,
-- UPDATE, DELETE). Every BYPASSRLS runtime role (momo_relay, momo_worker, momo_notifier,
-- momo_platform_admin) and every SET ROLE target (momo_helper_read, momo_memory) holds zero
-- privileges. Idempotent and order-proof: a pass before the table or roles exist finishes what it
-- can, and the pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['member_appearance'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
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
-- END member-appearance-lockdown
