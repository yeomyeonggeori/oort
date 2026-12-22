-- 프로젝트 · 멤버 · 단계 · 묶음 · 이은 채널 표와 역할 잠금 (#8123, ADR-0236 WV-2a)
-- =============================================================================
-- 320_project.sql — #8123 (ADR-0236 「프로젝트와 흐름」 D2 ~ D6 · D10 · 데이터 계약, Accepted 2026-12-22)
--
-- 업무의 주인이 될 수 있는 프로젝트와 그 안의 사람 · 쓸 에이전트 · 단계 · 묶음. work_item 은 이 파일이 건드리지 않는다
-- (프로젝트가 업무의 주인이 되는 것은 WV-2b 의 migration).
--
--   project            이름 · 목표 한 줄 · 상태(active · archived) · 한 번에 도는 수(1~10, 처음 3) · 멈춤 · 저절로 시작
--                      (처음 꺼짐 — 켜는 길은 아직 없다, D12).
--   project_member     (프로젝트, 멤버)마다 한 행. 사람과 「쓸 에이전트」가 함께 산다. 나가면 행을 지우지 않고 left_at 을
--                      적는다. 다시 넣으면 같은 행의 left_at 을 비운다. connections_blocked_* 는 「이 사람의 연결을 쓰지
--                      않기」(D4)이고 연결이 아니라 사람에 걸려서, 새로 만든 연결에도 다시 들어온 뒤에도 남는다.
--   project_stage      흐름의 단계. 누가(agent · person)와 맡는 쪽(정한 에이전트 하나 / 연결 주인 + 도구 종류 / 비는 쪽),
--                      사람 단계의 확인할 사람(비면 그 업무의 담당), 끝나면(바로 · 물어보고).
--   project_milestone  묶음. 이름 · 차례 · 날짜(비울 수 있음).
--   project_channel    이은 채널. 표만 둔다 — 잇는 길은 WV-4 가 연다.
--
-- 불변식
--   * 새 표마다 workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation. 쓰기 경로 BYPASSRLS 없음.
--   * 모든 FK 는 workspace_id 를 포함한 복합 FK 다. 단계의 에이전트 · 연결 주인 · 확인할 사람은 같은 프로젝트의
--     project_member 행을 가리킨다(한 번도 멤버가 아니었던 쪽은 DB 가 거절한다).
--   * 이끄는 사람 · 넣은 사람 · 만든 사람 · 확인할 사람 · 연결의 주인은 사람만, 단계의 에이전트는 에이전트만(트리거).
--   * 떠난 행은 이끄는 사람이 아니다(CHECK). 떠났다 다시 들어온 사람이 저절로 이끄는 사람이 되지 않는다.
--   * 확인할 사람이 떠나거나 정지 · 게스트가 돼도 이 칸을 비우지 않는다: NULL 은 「그 업무의 담당」이라는 다른 뜻이라,
--     비우면 확인이 저절로 담당에게 넘어간다(D5). 지금 맡을 수 있는지는 읽을 때 셈한다.
--   * 지우지 않는다: momo_app 에 DELETE 가 없다(project-lockdown 블록). 프로젝트는 보관하고 자리는 left_at 으로 닫는다.
--   * 「활성 이끄는 사람이 늘 한 명 이상」은 DB 제약이 아니다 — 공간 퇴장 · 정지 · 게스트 전환은 막지 못하므로(D3) 프로젝트
--     행을 잡고 라우트가 센다.
--
-- 잠금 차례(ADR-0236 「잠금 순서」): 공간 멤버십 잠금 → membership → member → project → project_member → work_item.
-- LOCK NOTE: 새 빈 표뿐이다. FK 를 만들 때 가리키는 표(workspace · member · channel)에 SHARE ROW EXCLUSIVE 가 이 파일이
-- 끝날 때까지 걸린다(훑을 행은 0).
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

-- ---- 프로젝트 ----------------------------------------------------------------------
CREATE TABLE project (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  goal                  text,
  state                 text NOT NULL DEFAULT 'active',
  max_active_steps      smallint NOT NULL DEFAULT 3,
  paused                boolean NOT NULL DEFAULT false,
  auto_start            boolean NOT NULL DEFAULT false,
  created_by_member_id  uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  archived_at           timestamptz,
  archived_by_member_id uuid,
  CONSTRAINT project_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT project_name_ck CHECK (
    name = btrim(name)
    AND char_length(name) BETWEEN 1 AND 100
    AND name !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'),
  CONSTRAINT project_goal_ck CHECK (goal IS NULL OR (
    goal = btrim(goal)
    AND char_length(goal) BETWEEN 1 AND 200
    AND goal !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]')),
  CONSTRAINT project_state_ck CHECK (state IN ('active', 'archived')),
  CONSTRAINT project_archived_ck CHECK (
    (state = 'archived') = (archived_at IS NOT NULL)
    AND (state = 'archived') = (archived_by_member_id IS NOT NULL)),
  CONSTRAINT project_max_active_steps_ck CHECK (max_active_steps BETWEEN 1 AND 10),
  CONSTRAINT project_created_by_fk FOREIGN KEY (workspace_id, created_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT project_archived_by_fk FOREIGN KEY (workspace_id, archived_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE project IS
  '#8123 ADR-0236: 업무의 주인이 되는 프로젝트. 보는 사람은 project_member 의 지금 사람 멤버뿐이다. 지우지 않고 보관한다.';
COMMENT ON COLUMN project.auto_start IS
  'ADR-0236 D12: 저절로 시작. 처음 꺼짐이고 켜는 길은 WV-10 이 보안 검수를 따로 받은 뒤에 연다.';

-- ---- 멤버(사람과 쓸 에이전트) ----------------------------------------------------------
CREATE TABLE project_member (
  workspace_id                    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id                      uuid NOT NULL,
  member_id                       uuid NOT NULL,
  role                            text NOT NULL DEFAULT 'member',
  added_by_member_id              uuid NOT NULL,
  joined_at                       timestamptz NOT NULL DEFAULT now(),
  left_at                         timestamptz,
  connections_blocked_at          timestamptz,
  connections_blocked_by_member_id uuid,
  PRIMARY KEY (workspace_id, project_id, member_id),
  CONSTRAINT project_member_role_ck CHECK (role IN ('lead', 'member')),
  CONSTRAINT project_member_left_not_lead_ck CHECK (left_at IS NULL OR role = 'member'),
  CONSTRAINT project_member_blocked_ck CHECK (
    (connections_blocked_at IS NULL) = (connections_blocked_by_member_id IS NULL)),
  CONSTRAINT project_member_project_fk FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id),
  CONSTRAINT project_member_member_fk FOREIGN KEY (workspace_id, member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT project_member_added_by_fk FOREIGN KEY (workspace_id, added_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT project_member_blocked_by_fk FOREIGN KEY (workspace_id, connections_blocked_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE project_member IS
  '#8123 ADR-0236 D3 · D4: 프로젝트의 사람과 쓸 에이전트. 나간 행은 left_at 으로 남는다. 들어도 권한이 늘지 않는다.';
COMMENT ON COLUMN project_member.connections_blocked_at IS
  'ADR-0236 D4 「이 프로젝트에서 쓰지 않기」: 이 사람의 개발자 연결 전부에 걸리고, 나갔다 다시 들어와도 이끄는 사람이 풀 때까지 남는다.';

-- 내 프로젝트 목록과 공간 퇴장(그 멤버의 지금 자리 모두)이 읽는 색인.
CREATE INDEX project_member_current_idx ON project_member (workspace_id, member_id, project_id)
  WHERE left_at IS NULL;

-- ---- 흐름의 단계 ---------------------------------------------------------------------
CREATE TABLE project_stage (
  id                          uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id                  uuid NOT NULL,
  position                    smallint NOT NULL,
  name                        text NOT NULL,
  actor                       text NOT NULL,
  handler                     text,
  agent_member_id             uuid,
  connection_owner_member_id  uuid,
  connection_tool             text,
  reviewer_member_id          uuid,
  on_done                     text NOT NULL DEFAULT 'continue',
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_stage_project_id_uk UNIQUE (workspace_id, project_id, id),
  CONSTRAINT project_stage_position_uk UNIQUE (workspace_id, project_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT project_stage_position_ck CHECK (position >= 1),
  CONSTRAINT project_stage_name_ck CHECK (
    name = btrim(name)
    AND char_length(name) BETWEEN 1 AND 40
    AND name !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'),
  CONSTRAINT project_stage_actor_ck CHECK (actor IN ('agent', 'person')),
  CONSTRAINT project_stage_on_done_ck CHECK (on_done IN ('continue', 'ask')),
  -- 「누가」와 맡는 쪽의 모양. NULL 이 섞인 비교는 CHECK 를 지나가므로 칸마다 IS [NOT] NULL 로 적는다.
  CONSTRAINT project_stage_handler_ck CHECK (
    (actor = 'person'
      AND handler IS NULL AND agent_member_id IS NULL
      AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
    OR (actor = 'agent' AND reviewer_member_id IS NULL AND handler IS NOT NULL AND (
      (handler = 'any' AND agent_member_id IS NULL
        AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
      OR (handler = 'agent' AND agent_member_id IS NOT NULL
        AND connection_owner_member_id IS NULL AND connection_tool IS NULL)
      OR (handler = 'connection' AND agent_member_id IS NULL
        AND connection_owner_member_id IS NOT NULL AND connection_tool IS NOT NULL
        AND connection_tool IN ('claude_code', 'codex', 'cli', 'other', 'grok_build', 'antigravity'))))),
  CONSTRAINT project_stage_project_fk FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id),
  CONSTRAINT project_stage_agent_fk FOREIGN KEY (workspace_id, project_id, agent_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT project_stage_connection_owner_fk FOREIGN KEY (workspace_id, project_id, connection_owner_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id),
  CONSTRAINT project_stage_reviewer_fk FOREIGN KEY (workspace_id, project_id, reviewer_member_id)
    REFERENCES project_member (workspace_id, project_id, member_id)
);

COMMENT ON TABLE project_stage IS
  '#8123 ADR-0236 D5: 프로젝트 흐름의 단계. 연결은 토큰이 아니라 (주인, 도구 종류)로 적는다. 도구 종류는 주인이 고른 값이지 확인된 사실이 아니다.';
COMMENT ON COLUMN project_stage.reviewer_member_id IS
  'ADR-0236 D5: 사람 단계의 확인할 사람. NULL = 그 업무의 담당. 정한 사람이 떠나도 비우지 않는다(비우면 확인이 담당에게 넘어간다).';

-- ---- 묶음 -------------------------------------------------------------------------
CREATE TABLE project_milestone (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id          uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id            uuid NOT NULL,
  position              smallint NOT NULL,
  name                  text NOT NULL,
  due_on                date,
  created_by_member_id  uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_milestone_project_id_uk UNIQUE (workspace_id, project_id, id),
  CONSTRAINT project_milestone_position_uk UNIQUE (workspace_id, project_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT project_milestone_position_ck CHECK (position >= 1),
  CONSTRAINT project_milestone_name_ck CHECK (
    name = btrim(name)
    AND char_length(name) BETWEEN 1 AND 100
    AND name !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'),
  CONSTRAINT project_milestone_project_fk FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id),
  CONSTRAINT project_milestone_created_by_fk FOREIGN KEY (workspace_id, created_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE project_milestone IS
  '#8123 ADR-0236 D6: 로드맵의 묶음. 이름 · 차례 · 날짜(비울 수 있음).';

-- ---- 이은 채널(표만 — 길은 WV-4) ------------------------------------------------------
CREATE TABLE project_channel (
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  project_id           uuid NOT NULL,
  channel_id           uuid NOT NULL,
  linked_by_member_id  uuid NOT NULL,
  is_workplace         boolean NOT NULL DEFAULT false,
  linked_at            timestamptz NOT NULL DEFAULT now(),
  unlinked_at          timestamptz,
  PRIMARY KEY (workspace_id, project_id, channel_id),
  CONSTRAINT project_channel_unlinked_ck CHECK (unlinked_at IS NULL OR NOT is_workplace),
  CONSTRAINT project_channel_project_fk FOREIGN KEY (workspace_id, project_id)
    REFERENCES project (workspace_id, id),
  CONSTRAINT project_channel_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT project_channel_linked_by_fk FOREIGN KEY (workspace_id, linked_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE project_channel IS
  '#8123 ADR-0236 D10: 프로젝트에 이은 채널. 이어도 보는 사람은 늘지 않는다. 쓰는 길은 WV-4 가 연다.';

-- 일하는 곳은 하나.
CREATE UNIQUE INDEX project_channel_workplace_uk ON project_channel (workspace_id, project_id)
  WHERE is_workplace;

-- ---- 사람만 · 바꾸지 못하는 칸 ----------------------------------------------------------
-- 같은 워크스페이스의 사람인지는 187 의 work_item_member_is_human 한 함수로 본다.
CREATE FUNCTION project_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.id IS DISTINCT FROM OLD.id
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.created_by_member_id IS DISTINCT FROM OLD.created_by_member_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'project identity, workspace and creator cannot change (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.created_by_member_id) THEN
    RAISE EXCEPTION 'project creator must be a human member of the workspace (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.archived_by_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.archived_by_member_id) THEN
    RAISE EXCEPTION 'project archiver must be a human member of the workspace (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_guard
  BEFORE INSERT OR UPDATE ON project
  FOR EACH ROW EXECUTE FUNCTION project_guard();

CREATE FUNCTION project_member_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_human boolean := public.work_item_member_is_human(NEW.workspace_id, NEW.member_id);
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.member_id IS DISTINCT FROM OLD.member_id) THEN
    RAISE EXCEPTION 'project_member rows do not move (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.role = 'lead' AND NOT is_human THEN
    RAISE EXCEPTION 'project lead must be a human member of the workspace (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.connections_blocked_at IS NOT NULL AND NOT is_human THEN
    RAISE EXCEPTION 'only a human member has developer connections to block (ADR-0236 D4)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.added_by_member_id)
     OR (NEW.connections_blocked_by_member_id IS NOT NULL
         AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.connections_blocked_by_member_id)) THEN
    RAISE EXCEPTION 'project_member actor must be a human member of the workspace (ADR-0236 D3)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_member_guard
  BEFORE INSERT OR UPDATE ON project_member
  FOR EACH ROW EXECUTE FUNCTION project_member_guard();

CREATE FUNCTION project_stage_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.id IS DISTINCT FROM OLD.id
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    RAISE EXCEPTION 'project_stage rows do not move between projects (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.reviewer_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.reviewer_member_id) THEN
    RAISE EXCEPTION 'project_stage reviewer must be a human member of the workspace (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.connection_owner_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.connection_owner_member_id) THEN
    RAISE EXCEPTION 'project_stage connection owner must be a human member of the workspace (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- FK 가 같은 프로젝트의 멤버임을 보므로, 사람이 아니면 에이전트다.
  IF NEW.agent_member_id IS NOT NULL
     AND public.work_item_member_is_human(NEW.workspace_id, NEW.agent_member_id) THEN
    RAISE EXCEPTION 'project_stage agent must be an agent member (ADR-0236 D5)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_stage_guard
  BEFORE INSERT OR UPDATE ON project_stage
  FOR EACH ROW EXECUTE FUNCTION project_stage_guard();

CREATE FUNCTION project_milestone_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.id IS DISTINCT FROM OLD.id
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.created_by_member_id IS DISTINCT FROM OLD.created_by_member_id) THEN
    RAISE EXCEPTION 'project_milestone rows do not move between projects (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.created_by_member_id) THEN
    RAISE EXCEPTION 'project_milestone creator must be a human member of the workspace (ADR-0236 D6)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_milestone_guard
  BEFORE INSERT OR UPDATE ON project_milestone
  FOR EACH ROW EXECUTE FUNCTION project_milestone_guard();

CREATE FUNCTION project_channel_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.channel_id IS DISTINCT FROM OLD.channel_id) THEN
    RAISE EXCEPTION 'project_channel rows do not move (ADR-0236 D10)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.linked_by_member_id) THEN
    RAISE EXCEPTION 'project_channel linker must be a human member of the workspace (ADR-0236 D10)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_channel_guard
  BEFORE INSERT OR UPDATE ON project_channel
  FOR EACH ROW EXECUTE FUNCTION project_channel_guard();

-- ---- RLS --------------------------------------------------------------------------
ALTER TABLE project ENABLE ROW LEVEL SECURITY;
ALTER TABLE project FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE project_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_member FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project_member
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE project_stage ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_stage FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project_stage
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE project_milestone ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_milestone FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project_milestone
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

ALTER TABLE project_channel ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_channel FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON project_channel
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN project-lockdown (#8123; ADR-0236 데이터 계약). Identical in 320_project.sql, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. The five project tables say who sees a
-- project, who leads it and who confirms its stages, and the BYPASSRLS roles skip RLS, so table privileges are what
-- keeps a forged seat or a changed reviewer away from a role with no business touching one. Only the api uses them, on a
-- person's app session: momo_app reads, creates and updates (SELECT, INSERT, UPDATE) and deletes nothing (projects are
-- archived, seats are marked left). Nobody else holds anything, PUBLIC included. A cascade from workspace runs as the
-- table owner and is not affected. Idempotent and order-proof (a pass before the tables or the roles exist finishes
-- what it can, the pass after lands the rest), and it fails loudly if the result is not what is written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['project', 'project_member', 'project_stage', 'project_milestone', 'project_channel'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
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
  END LOOP;
END $$;
-- END project-lockdown
