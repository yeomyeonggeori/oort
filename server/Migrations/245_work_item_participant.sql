-- =============================================================================
-- 245_work_item_participant.sql — #7263 (ADR-0222 증보 2026-12-14 「업무」 H2 · H10, 칸 W9-A4 「함께 표 · 더하기」)
--
-- 업무 하나에 담당(사람) 말고도 함께하는 사람 · 에이전트를 여럿 붙이는 표와, 서버가 사람 이름으로 쓰는 틀 글의
-- 보내기 경로 표지(message.sent_via = 'server_template', 검수 r1 M3).
--
--   work_item_participant   (workspace_id, work_item_id, member_id) 한 행 = 그 업무에 함께하는 멤버 하나.
--                           member_id     사람이나 에이전트(같은 워크스페이스, 복합 FK).
--                           added_by      더한 사람 — 사람만(이 표 전용 트리거 work_item_participant_guard).
--                           added_at      더한 시각.
--                           행은 고치지 않는다(UPDATE 는 트리거가 거절하고 권한도 없다). 빼기는 DELETE 이고 그
--                           사실은 업무 진행 기록의 출처 server 줄로 남는다.
--   message.sent_via        NULL(사람 세션) · 'dev'(개발자 토큰, 152) 에 'server_template' 을 더한다. 값은 서버만
--                           쓴다(요청 본문에 칸이 없다). 이 표지가 붙은 글이 트리거인 run 은 요청자를 유도하는
--                           자리에서 「요청자 없음」으로 읽는다(H2 · H12-7). 이 파일은 그 자리 가운데 DB 함수
--                           mem_serve_requester(103, 기억 서빙의 요청자)를 닫는다.
--
-- 불변식
--   * 새 표는 workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation. 쓰기 경로 BYPASSRLS 없음.
--   * 모든 FK 는 workspace_id 를 포함한 복합 FK 다(다른 워크스페이스를 가리키지 못한다).
--   * 더한 사람은 사람이다(앱 검사를 빼도 DB 가 check_violation 으로 거절한다).
--   * 잠금(work-item-participant-lockdown): momo_app 만 SELECT · INSERT · DELETE.
--   * 함께 표의 행은 권한을 주지 않는다 — 어떤 권한 판정도 이 표를 읽지 않는다(H2 「함께하는 사람은 권한을
--     얻지 않는다」). 이 파일은 그런 판정을 더하지 않는다.
--
-- LOCK NOTE: message 의 CHECK 를 바꾸는 동안 ALTER TABLE 이 ACCESS EXCLUSIVE 를 잠깐 쥔다. 새 CHECK 는
-- NOT VALID 로 걸어 옛 행을 훑지 않고, 따로 VALIDATE 한다(SHARE UPDATE EXCLUSIVE — 쓰기를 막지 않는다).
-- 넓히는 쪽이라 옛 행은 모두 통과한다.
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

-- ---- message.sent_via: 서버 틀 글 표지 ---------------------------------------------
ALTER TABLE message DROP CONSTRAINT message_sent_via_ck;
ALTER TABLE message
  ADD CONSTRAINT message_sent_via_ck
  CHECK (sent_via IS NULL OR sent_via IN ('dev', 'server_template')) NOT VALID;
ALTER TABLE message VALIDATE CONSTRAINT message_sent_via_ck;

COMMENT ON COLUMN message.sent_via IS
  'ADR-0216 D8: dev = 개발자 토큰으로 보낸 글. #7263 ADR-0222 증보 H2: server_template = 서버가 사람 이름으로 쓴 틀 글(요청자 없음). NULL = 앱 · 에이전트 · 서버의 그 밖의 글. 서버만 쓴다.';

-- ---- 함께하는 사람 · 에이전트 ---------------------------------------------------------
CREATE TABLE work_item_participant (
  workspace_id        uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  work_item_id        uuid NOT NULL,
  member_id           uuid NOT NULL,
  added_by_member_id  uuid NOT NULL,
  added_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, work_item_id, member_id),
  CONSTRAINT work_item_participant_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_participant_member_fk FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_participant_added_by_fk FOREIGN KEY (workspace_id, added_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_participant IS
  '#7263 ADR-0222 증보 H2: 업무에 함께하는 사람 · 에이전트. 더한 사람은 사람만(트리거), 행은 고치지 않는다. 권한을 주지 않는다.';

CREATE INDEX work_item_participant_member_idx
  ON work_item_participant (workspace_id, member_id);

-- 더한 사람은 같은 워크스페이스의 사람이다. 행은 고치지 않는다.
CREATE FUNCTION work_item_participant_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'work_item_participant rows do not change (ADR-0222 증보 H10)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.added_by_member_id) THEN
    RAISE EXCEPTION 'work_item_participant added_by must be a human member of the workspace (ADR-0222 증보 H2)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_participant_guard
  BEFORE INSERT OR UPDATE ON work_item_participant
  FOR EACH ROW EXECUTE FUNCTION work_item_participant_guard();

ALTER TABLE work_item_participant ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_participant FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_participant
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- ---- 요청자 유도: 서버 틀 글은 요청자가 아니다 (H2 · M3) ------------------------------------
-- 103 의 mem_serve_requester 를 글자 그대로 다시 만들고 마지막 조인에 한 줄만 더한다: 트리거 글이
-- 서버 틀 글(sent_via = 'server_template')이면 그 글쓴이를 요청자로 읽지 않는다. 틀 글은 run_id 가
-- 없고 그 run 은 뿌리 run 이라 사슬이 더 오르지 않으므로 결과는 NULL(요청자 없음)이다 — 요청자가
-- 없으면 기억 서빙은 아무것도 싣지 않는다(103 머리말). 권한 · 소유자는 CREATE OR REPLACE 가 그대로 둔다.
CREATE OR REPLACE FUNCTION mem_serve_requester(p_run_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH RECURSIVE chain (run_id, trigger_message_id, parent_run_id, depth) AS (
    SELECT r.id, r.trigger_message_id, r.parent_run_id, 0
      FROM public.agent_run r
     WHERE r.id = p_run_id
       AND r.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    UNION ALL
    SELECT n.id, n.trigger_message_id, n.parent_run_id, c.depth + 1
      FROM chain c
      JOIN public.agent_run n
        ON n.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
       AND n.id = COALESCE(
             c.parent_run_id,
             (SELECT tm.run_id FROM public.message tm
               WHERE tm.id = c.trigger_message_id
                 AND tm.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid))
     WHERE c.depth < 8
  )
  SELECT m.author_member_id
    FROM chain c
    JOIN public.message m
      ON m.id = c.trigger_message_id
     AND m.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
     AND m.sent_via IS DISTINCT FROM 'server_template'
    JOIN public.member mm
      ON mm.id = m.author_member_id
     AND mm.workspace_id = m.workspace_id
     AND mm.kind = 'human' AND mm.status = 'active' AND mm.deleted_at IS NULL
   ORDER BY c.depth
   LIMIT 1
$$;

-- BEGIN work-item-participant-lockdown (#7263; ADR-0222 증보 2026-12-14 H2 · H10). Identical in
-- 245_work_item_participant.sql, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql.
-- Only the api (momo_app) reads, adds and removes work_item_participant rows (SELECT, INSERT, DELETE — no UPDATE:
-- a row is a fact of who was added by whom and when; removing is a DELETE that leaves its trace in the work
-- item's progress log). All other runtime roles (including BYPASSRLS roles and SET ROLE targets) and PUBLIC hold
-- no privileges. A workspace cascade runs as the table owner and is not affected. Idempotent, and it fails
-- loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_participant') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_participant FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_participant FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_participant TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_participant', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_participant',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-participant-lockdown
