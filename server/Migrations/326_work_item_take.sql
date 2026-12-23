-- 쥐기 · 넘기기: 새 범위 dev:work:report 와 요청 원장 (#8191, ADR-0236 WV-3b)
-- =============================================================================
-- 326_work_item_take.sql — #8191 (ADR-0236 「프로젝트와 흐름」 D8 · D9 · 데이터 계약, Accepted 2026-12-22)
--
--   세 CHECK                 token · dev_login_authorization · workspace_dev_access_policy 의 범위 목록에 dev:work:report 를
--                            더한다. dev:work:write 처럼 dev:work:read 가 함께 있어야 한다. 이미 발급한 연결과 좁힌 상한에는
--                            아무것도 더하지 않는다. #8080 의 314 와 글이 같아서 둘이 어느 차례로 돌아도 결과가 같다.
--   work_item_step_request   쥐기 · 넘기기 요청 한 번에 한 줄. 같은 키의 되풀이가 한 번만 일어나게 하고, 그 요청이 무엇을 끝냈고
--                            무엇을 쥐여 줬는지 적는다.
--                              request_hash          본문의 해시. 같은 키에 다른 본문을 가린다. 증표도 해시 안에만 있다.
--                              gave_token_hash       그 요청이 쥐여 준 증표의 해시. 열린 줄의 token_hash 와 같을 때만 「그 쥠 그대로」
--                                                    다. 되풀이가 새 증표를 주면 두 곳을 함께 바꾼다. 놓았다가 같은 연결이 다시
--                                                    쥔 것도 해시가 달라서, 옛 키로 죽은 쥠을 되살리지 못한다.
--                              returned_to_stage_id  되돌린 곳. 같은 두 단계를 세 번 되돌렸는지 여기서 센다.
--                            증표의 원래 값은 어디에도 두지 않는다. created_at 은 어느 응답에도 싣지 않는다(D8 「시각」).
--
-- 불변식 (서버의 검사를 빼도 DB 가 거절한다)
--   * 요청 줄은 한 번 적으면 gave_token_hash 말고는 고치지 못하고, 쥐여 준 것이 없던 줄에 나중에 채우지도 못한다.
--   * 쥐기에는 쥐여 준 줄이 있고 끝낸 줄이 없다. 넘기기에는 끝낸 줄이 있다.
--   * workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation, 공간을 포함한 복합 FK. DELETE 권한 없음.
--
-- 잠금: 앞의 셋은 옛 목록을 넓히기만 하지만 PostgreSQL 은 새 CHECK 를 확인하며 훑는다(267 · 325 와 같다). 앱의 차례(프로젝트 →
-- project_member → project_stage → 업무 → 단계 줄)와 부딪히지 않게 앞의 것부터 잡는다. 5초 안에 못 잡으면 되돌아간다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE workspace, project_member, project_stage IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item_step IN ACCESS EXCLUSIVE MODE;
LOCK TABLE token, dev_login_authorization, workspace_dev_access_policy IN ACCESS EXCLUSIVE MODE;

-- ---- 범위의 어휘 ------------------------------------------------------------------------
ALTER TABLE token DROP CONSTRAINT IF EXISTS token_dev_scopes_ck;
ALTER TABLE token
  ADD CONSTRAINT token_dev_scopes_ck
    CHECK (
      kind::text <> 'dev'
      OR (scopes <@ ARRAY[
        'dev:identity', 'dev:channels:read', 'dev:messages:read', 'dev:messages:write', 'dev:inbox:read',
        'dev:search', 'dev:reactions:write', 'dev:dms:open', 'dev:read-state:write',
        'dev:members:read', 'dev:work:read', 'dev:work:write', 'dev:work:report'
      ]::text[]
          AND 'dev:identity' = ANY(scopes)
          AND (NOT (scopes && ARRAY['dev:work:write', 'dev:work:report']::text[])
               OR scopes @> ARRAY['dev:work:read']::text[]))
    );

ALTER TABLE dev_login_authorization DROP CONSTRAINT IF EXISTS dev_login_authorization_scope_ck;
ALTER TABLE dev_login_authorization
  ADD CONSTRAINT dev_login_authorization_scope_ck CHECK (
    requested_scopes <@ ARRAY[
      'dev:identity', 'dev:channels:read', 'dev:messages:read', 'dev:messages:write', 'dev:inbox:read',
      'dev:search', 'dev:reactions:write', 'dev:dms:open', 'dev:read-state:write',
      'dev:members:read', 'dev:work:read', 'dev:work:write', 'dev:work:report'
    ]::text[]
    AND 'dev:identity' = ANY(requested_scopes)
    AND approved_scopes <@ requested_scopes
    AND (NOT (approved_scopes && ARRAY['dev:work:write', 'dev:work:report']::text[])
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
          'dev:identity', 'dev:channels:read', 'dev:messages:read', 'dev:messages:write', 'dev:inbox:read',
          'dev:search', 'dev:reactions:write', 'dev:dms:open', 'dev:read-state:write',
          'dev:members:read', 'dev:work:read', 'dev:work:write', 'dev:work:report'
        ]::text[]
        AND 'dev:identity' = ANY(allowed_scopes)
        AND (NOT (allowed_scopes && ARRAY['dev:work:write', 'dev:work:report']::text[])
             OR allowed_scopes @> ARRAY['dev:work:read']::text[])
      )
    );

-- ---- 요청 원장 --------------------------------------------------------------------------
ALTER TABLE work_item_step
  ADD CONSTRAINT work_item_step_ws_id_uk UNIQUE (workspace_id, id);

CREATE TABLE work_item_step_request (
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  -- 연결의 주인
  member_id             uuid NOT NULL,
  client_request_id     text NOT NULL,
  project_id            uuid NOT NULL,
  connection_id         uuid NOT NULL,
  kind                  text NOT NULL,
  request_hash          text NOT NULL,
  ended_step_id         uuid,
  returned_to_stage_id  uuid,
  gave_step_id          uuid,
  gave_token_hash       text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, member_id, client_request_id),
  CONSTRAINT work_item_step_request_kind_ck CHECK (
    CASE kind
      WHEN 'take' THEN gave_step_id IS NOT NULL AND ended_step_id IS NULL AND returned_to_stage_id IS NULL
      WHEN 'hand_off' THEN ended_step_id IS NOT NULL
      ELSE false
    END),
  CONSTRAINT work_item_step_request_gave_ck CHECK ((gave_step_id IS NULL) = (gave_token_hash IS NULL)),
  CONSTRAINT work_item_step_request_text_ck CHECK (
    client_request_id COLLATE "C" ~ '^[A-Za-z0-9_-]{1,128}$'
    AND request_hash COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND (gave_token_hash IS NULL OR gave_token_hash COLLATE "C" ~ '^[0-9a-f]{64}$')),
  CONSTRAINT work_item_step_request_seat_fk FOREIGN KEY (workspace_id, project_id, member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT work_item_step_request_ended_fk FOREIGN KEY (workspace_id, ended_step_id)
    REFERENCES work_item_step (workspace_id, id),
  CONSTRAINT work_item_step_request_gave_fk FOREIGN KEY (workspace_id, gave_step_id)
    REFERENCES work_item_step (workspace_id, id),
  CONSTRAINT work_item_step_request_stage_fk FOREIGN KEY (workspace_id, project_id, returned_to_stage_id)
    REFERENCES project_stage (workspace_id, project_id, id)
);

COMMENT ON TABLE work_item_step_request IS
  '#8191 ADR-0236 D8: 연결의 쥐기 · 넘기기 요청. 같은 키는 한 번만 일어난다. 증표는 해시만 있고, 언제 요청했는지는 어느 응답에도 싣지 않는다.';

-- 되돌린 횟수를 끝낸 줄에서 찾아간다.
CREATE UNIQUE INDEX work_item_step_request_ended_uk ON work_item_step_request (workspace_id, ended_step_id)
  WHERE ended_step_id IS NOT NULL;

CREATE FUNCTION work_item_step_request_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.gave_token_hash IS NULL
     OR (to_jsonb(NEW) - 'gave_token_hash') IS DISTINCT FROM (to_jsonb(OLD) - 'gave_token_hash') THEN
    RAISE EXCEPTION 'a work_item_step_request only moves on to the token its retry gave (ADR-0236 D8)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_step_request_guard
  BEFORE UPDATE ON work_item_step_request
  FOR EACH ROW EXECUTE FUNCTION work_item_step_request_guard();

ALTER TABLE work_item_step_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_step_request FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_step_request
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN work-step-request-lockdown (#8191; ADR-0236 WV-3b 데이터 계약). Identical in 326_work_item_take.sql, bootstrap_roles.sql
-- and bootstrap_runtime_roles.sql; tests compare the text between the markers. The table remembers which request took or
-- handed on which step, so that a retry happens once, and it holds the hash of the hold the request gave. When a
-- person's connection asked is that person's alone, and the BYPASSRLS roles skip RLS, so table privileges are what keeps
-- the rows from everyone else. Only the api uses it: momo_app reads, adds and moves the hash on (SELECT, INSERT, UPDATE)
-- and deletes nothing. Nobody else holds anything, PUBLIC included. A cascade from workspace runs as the table owner and is
-- not affected. Idempotent and order-proof (a pass before the table or the roles exist finishes what it can, the pass
-- after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text := 'work_item_step_request';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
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
END $$;
-- END work-step-request-lockdown
