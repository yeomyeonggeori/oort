-- 코딩 도구의 진행 보고: 도구 보고 표 · 링크를 붙인 길 (#8080, ADR-0222 증보 2026-12-22 K5).
-- =============================================================================
-- 327_work_item_tool_report.sql — #8080 (ADR-0222 증보 2026-12-22 K5 · 데이터 계약, 칸 DW-8. ADR-0236 D8 「진행 한 줄과 링크」)
--
--   work_item_link.attached_via 붙인 길(NULL · 'dev'). 'dev' 는 사람의 개발자 연결이 붙인 링크로, 사람이 앱에서 확인하기
--                               전까지 업무 신호를 움직이지 않는다. 붙인 뒤에는 바꾸지 못한다(트리거).
--   work_item_tool_report       연결로 남긴 줄. 진행 기록(work_item_event)과 다른 표라서 줄도 순번도 진행 기록에 남지
--                               않는다. 출처 칸이 없다: 이 표에 있는 것이 곧 「에이전트 보고」다. 단계의 쪽지(work_item_step)도
--                               아니다: 쪽지는 이력이라 남고, 이 줄은 최근 것만 남는다.
--                                 kind   status(예정 ↔ 진행 중을 바꿈, 채널 업무만) · note(한 줄) · link(링크를 붙임)
--                                 body   note 에만, 1~200자 · 진행 기록과 같은 글자 규칙
--                                 한 요청의 줄은 client_request_id · request_hash 가 같고 종류마다 하나까지다.
--                               고치지 못한다(UPDATE 권한 없음). 업무 · 쓴 사람마다 최근 200줄만 남기고 요청 단위로 굴린다(서버).
--                               쓴 본인은 앱에서 note 한 줄을 지울 수 있다(비밀이 적혔을 때).
--
-- 범위 dev:work:report 의 어휘는 326 이 넣었다. 여기서는 건드리지 않는다.
-- 내보내는 순번 칸을 두지 않는다. created_at 은 서버가 업무 행을 잡은 뒤의 시각을 적어 업무 안에서 순서가 선다.
--
-- 잠금: 앱의 차례(업무 → 링크)대로 앞의 것부터 잡는다. work_item_link 의 새 칸은 기본값 없는 NULL 칸이라 표를 다시 쓰지 않는다.
-- 5초 안에 못 잡으면 되돌아간다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
LOCK TABLE workspace, member, work_item IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE work_item_link IN ACCESS EXCLUSIVE MODE;

-- ---- work_item_link.attached_via ------------------------------------------------------
ALTER TABLE work_item_link ADD COLUMN attached_via text;
ALTER TABLE work_item_link
  ADD CONSTRAINT work_item_link_attached_via_ck CHECK (
    attached_via IS NULL OR (attached_via = 'dev' AND attached_by_kind = 'human'));

COMMENT ON COLUMN work_item_link.attached_via IS
  '#8080 ADR-0222 증보 K5: dev = 사람의 개발자 연결이 붙였다. 사람이 앱에서 확인하기 전까지 에이전트가 붙인 링크처럼 다룬다. 바꾸지 못한다.';

-- 262 의 함수에 「attached_via 는 바꾸지 못한다」 한 줄만 더한다. 나머지는 글자 그대로다.
CREATE OR REPLACE FUNCTION work_item_link_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT m.kind INTO v_kind
      FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.attached_by_member_id;
    IF v_kind IS NULL
       OR (NEW.attached_by_kind = 'human'
           AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.attached_by_member_id))
       OR (NEW.attached_by_kind = 'agent' AND v_kind <> 'agent') THEN
      RAISE EXCEPTION 'work_item_link attached_by_kind must match the attaching member (ADR-0222 링크)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.detached_at IS NOT NULL THEN
      RAISE EXCEPTION 'work_item_link cannot be inserted detached'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.detached_at IS NOT NULL THEN
      RAISE EXCEPTION 'a detached work_item_link does not change (ADR-0222 링크)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
       OR NEW.system IS DISTINCT FROM OLD.system
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.url IS DISTINCT FROM OLD.url
       OR NEW.attached_by_kind IS DISTINCT FROM OLD.attached_by_kind
       OR NEW.attached_by_member_id IS DISTINCT FROM OLD.attached_by_member_id
       OR NEW.attached_via IS DISTINCT FROM OLD.attached_via
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR (OLD.confirmed_by_member_id IS NOT NULL
           AND (NEW.confirmed_by_member_id IS DISTINCT FROM OLD.confirmed_by_member_id
                OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)) THEN
      RAISE EXCEPTION 'work_item_link identity and confirmation columns are immutable (ADR-0222 링크)'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  -- 확인한 사람은 사람만 (담당자와 같은 판정)
  IF NEW.confirmed_by_member_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.confirmed_by_member_id IS NULL)
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.confirmed_by_member_id) THEN
    RAISE EXCEPTION 'work_item_link confirmed_by must be a human member (ADR-0222 링크)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 상태 출처 external 은 서명을 확인한 GitHub 수신 경로만 쓴다 (ADR-0205 D4)
  IF NEW.state_origin = 'external'
     AND (TG_OP = 'INSERT'
          OR NEW.state IS DISTINCT FROM OLD.state
          OR NEW.state_origin IS DISTINCT FROM OLD.state_origin
          OR NEW.state_at IS DISTINCT FROM OLD.state_at
          OR NEW.state_event_id IS DISTINCT FROM OLD.state_event_id)
     AND current_setting('app.github_ingress', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'work_item_link external state is written only by the signed GitHub receiver (ADR-0222 링크)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END $$;

-- ---- work_item_tool_report ------------------------------------------------------------
CREATE TABLE work_item_tool_report (
  workspace_id      uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  work_item_id      uuid NOT NULL,
  author_member_id  uuid NOT NULL,
  kind              text NOT NULL,
  body              text,
  link_id           uuid,
  client_request_id text NOT NULL,
  request_hash      text NOT NULL,
  created_at        timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT work_item_tool_report_request_uq
    UNIQUE (workspace_id, work_item_id, author_member_id, client_request_id, kind),
  CONSTRAINT work_item_tool_report_kind_ck CHECK (kind IN ('status', 'note', 'link')),
  CONSTRAINT work_item_tool_report_shape_ck CHECK (
    (kind = 'note') = (body IS NOT NULL) AND (kind = 'link') = (link_id IS NOT NULL)),
  CONSTRAINT work_item_tool_report_body_ck CHECK (
    body IS NULL
    OR (
      body = btrim(body)
      AND char_length(body) BETWEEN 1 AND 200
      AND body !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'
    )),
  CONSTRAINT work_item_tool_report_request_ck CHECK (
    client_request_id COLLATE "C" ~ '^[A-Za-z0-9_-]{1,128}$'
    AND request_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT work_item_tool_report_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_tool_report_author_fk FOREIGN KEY (workspace_id, author_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_tool_report_link_fk FOREIGN KEY (workspace_id, work_item_id, link_id)
    REFERENCES work_item_link (workspace_id, work_item_id, id)
);

COMMENT ON TABLE work_item_tool_report IS
  '#8080 ADR-0222 증보 K5: 담당 본인의 코딩 도구가 업무에 남긴 줄. 표 자체가 「에이전트 보고」다. created_at 과 줄 수는 쓴 본인 말고는 어느 응답에도 싣지 않는다.';

-- 「지금」 한 줄(업무 · 담당의 가장 최근 note)과 굴리기
CREATE INDEX work_item_tool_report_recent_idx
  ON work_item_tool_report (workspace_id, work_item_id, author_member_id, created_at DESC);

-- 쓴 사람은 사람만 (담당자와 같은 판정)
CREATE FUNCTION work_item_tool_report_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.author_member_id) THEN
    RAISE EXCEPTION 'work_item_tool_report author must be a human member (ADR-0222 K5)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_tool_report_guard_trg
  BEFORE INSERT OR UPDATE ON work_item_tool_report
  FOR EACH ROW EXECUTE FUNCTION work_item_tool_report_guard();

ALTER TABLE work_item_tool_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_tool_report FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_tool_report
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN work-item-tool-report-lockdown (#8080; ADR-0222 증보 2026-12-22 K5 · 데이터 계약). Identical in
-- 327_work_item_tool_report.sql, infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api
-- (momo_app) reads, adds and rolls the lines a person's coding tool left on a work item (SELECT, INSERT, DELETE — no
-- UPDATE: a line is never rewritten). When each line was written is the writer's own (the routes keep it from everyone
-- else), so no worker, relay, notifier or operator role reads the table. Idempotent, and it fails loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_tool_report') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_tool_report FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_tool_report FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_tool_report TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_tool_report', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_tool_report',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-tool-report-lockdown
