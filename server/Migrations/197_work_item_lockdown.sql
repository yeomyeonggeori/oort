-- =============================================================================
-- 197_work_item_lockdown.sql — #6101 (ADR-0222 원장-1, #6066 보안 검수 r1 L2 · L10 후속)
--
-- 187 의 두 표(work_item · work_item_counter)를 두 군데서 좁힌다. 새 표 · 새 칸 · 새 정책은 없다.
--
--   1. 바꾸지 못하는 칸에 집 채널 · 대신한 사람을 더한다. work_item_people_guard 를 187 과 같은 꼴로 다시 만들고
--      UPDATE 의 불변 목록에 두 칸만 더한다(나머지 판정은 글자 그대로).
--      ADR-0222 D2 · 데이터 계약: 대신한 사람은 서버가 만들 때 쓰고(「요청 본문에서 받지 않는다」), 집 채널은
--      작업이 누구에게 보이는지를 정한다. 두 칸을 바꾸는 라우트는 없다. 요청한 사람이 사람인 행은 「대신한 사람 =
--      요청한 사람」 규칙 때문에 이미 대신한 사람을 바꾸지 못했지만, 요청한 사람이 사람이 아닌 행(증보 E4 의
--      「에이전트가 연 작업」)에서는 열려 있었다.
--   2. 역할 권한(work-item-lockdown 블록): 두 표를 쓰는 것은 api 뿐이다. momo_app 은 SELECT · INSERT · UPDATE 만
--      갖고 DELETE 는 없다 — 187 머리말의 「작업은 지우지 않는다」가 FK 와 「지우는 경로 없음」에 더해 권한으로도
--      DB 사실이 된다. 전 테넌트 역할(BYPASSRLS 의 relay · worker · notifier)과 그 밖의 런타임 역할은 아무것도
--      갖지 않는다. 같은 블록이 부트스트랩 역할 파일 둘에 글자 그대로 있다(배포마다 다시 돈다).
--
-- 다시 돌려도 같은 결과다: CREATE OR REPLACE, 블록은 REVOKE 한 뒤 GRANT 하고 결과를 스스로 확인한다.
-- LOCK NOTE: CREATE OR REPLACE FUNCTION 은 트리거를 다시 만들지 않는다(표 잠금 없음). 블록의 REVOKE · GRANT 는
-- 두 표의 카탈로그만 고친다.
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

-- 담당자 · 대신한 사람은 사람만, 요청한 사람이 사람이면 대신한 사람은 같은 사람(D2 · 데이터 계약).
-- UPDATE 에서는 번호 · 워크스페이스 · 집 채널 · 요청한 사람 · 대신한 사람 · 만든 이 · 만든 시각을 바꾸지 못한다.
CREATE OR REPLACE FUNCTION work_item_people_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.home_channel_id IS DISTINCT FROM OLD.home_channel_id
       OR NEW.requested_by_member_id IS DISTINCT FROM OLD.requested_by_member_id
       OR NEW.on_behalf_of_member_id IS DISTINCT FROM OLD.on_behalf_of_member_id
       OR NEW.created_by_member_id IS DISTINCT FROM OLD.created_by_member_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'work_item number, workspace, home channel, requester, on-behalf-of and creator cannot change (ADR-0222 D2)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.assignee_member_id) THEN
    RAISE EXCEPTION 'work_item assignee must be a human member of the workspace (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.on_behalf_of_member_id) THEN
    RAISE EXCEPTION 'work_item on-behalf-of must be a human member of the workspace (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.work_item_member_is_human(NEW.workspace_id, NEW.requested_by_member_id)
     AND NEW.on_behalf_of_member_id IS DISTINCT FROM NEW.requested_by_member_id THEN
    RAISE EXCEPTION 'work_item on-behalf-of must equal a human requester (ADR-0222 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- BEGIN work-item-lockdown (#6101; ADR-0222 D2, #6066 security review L2). Identical in 197_work_item_lockdown.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. A work_item row is a
-- server-written fact (the number, the requester, the on-behalf-of person, the assignee) and work_item_counter is where
-- every number comes from, and the BYPASSRLS roles skip RLS, so table privileges are what keeps a forged, renumbered or
-- deleted row away from a role with no business touching one. Only the api uses these tables, on a person's session:
-- momo_app reads, creates and updates (SELECT, INSERT, UPDATE on both — the numbering trigger runs as the inserting role
-- and bumps the counter with INSERT ... ON CONFLICT DO UPDATE ... RETURNING) and deletes nothing (work items are not
-- deleted, migration 187). Nobody else holds anything — not the worker, relay, notifier, platform_admin, nor the two
-- roles the worker may SET ROLE to (the helper's read role and momo_memory; named because a membership granted WITH
-- INHERIT FALSE is invisible to has_table_privilege). A cascade from workspace runs as the table owner and is not
-- affected. Idempotent and order-proof (a pass before the tables or the roles exist finishes what it can, the pass after
-- lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item', 'work_item_counter'] LOOP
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
-- END work-item-lockdown
