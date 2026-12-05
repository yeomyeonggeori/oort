-- =============================================================================
-- 200_work_item_event.sql — #6070 (ADR-0222 원장-2, Accepted 2026-11-09 · 증보 2026-11-12)
--
-- 작업마다 「무슨 일이 있었는지」를 적는 진행 기록(work_item_event)과 작업별 순번 카운터
-- (work_item_event_counter). agent_run_event 는 복사하지 않고 읽을 때 합친다(D3).
--
--   work_item_event_counter  작업마다 마지막으로 준 진행 기록 순번(1부터).
--                            work_item_event_01_assign_seq 트리거만 올린다.
--   work_item_event          진행 기록 한 줄.
--                              kind:           prompt | thought | action | elicitation | response | error
--                              origin:         server | agent | human | external (NOT NULL + CHECK, 빈 줄 0)
--                              is_intermediate: 중간 과정 칸 (agent + intermediate 는 작업당 최근 200줄 트림)
--                              framed:         얇은 실시간 프레임(work_item.event) 전송 여부(2초 제한 판정용)
--
-- 불변식
--   * 새 표 둘은 workspace_id NOT NULL + RLS ENABLE·FORCE + ws_isolation. 쓰기 경로 BYPASSRLS 없음.
--   * 모든 FK는 (workspace_id, id) 복합 FK라 다른 워크스페이스를 가리키지 못한다.
--   * origin 은 빈 값·공백·NULL·알 수 없는 값을 CHECK/NOT NULL로 거절한다.
--   * prompt 는 origin IN ('human', 'server') 만 허용하며, actor가 있으면 사람이어야 한다(트리거).
--   * origin='human' 은 사람 actor 필수, origin='agent' 는 에이전트 actor 필수(트리거).
--   * thought 는 origin='agent' AND is_intermediate=true AND body IS NULL (ADR-0200 7-4).
--   * elicitation · response · error 는 is_intermediate=false (보존).
--   * origin='external' 은 ref_link_id 필수.
--   * 행은 UPDATE 로 고치지 못한다(work_item_event_immutable_trg, ERRCODE 23001).
--   * DELETE 는 (origin='agent' AND is_intermediate=true) 트림과 워크스페이스 CASCADE 만 허용한다
--     (work_item_event_delete_guard_trg, ERRCODE 23001).
--   * 역할 잠금(work-item-event-lockdown): momo_app 만 work_item_event(SELECT/INSERT/DELETE)와
--     work_item_event_counter(SELECT/INSERT/UPDATE), work_item_event_trim(EXECUTE)을 갖고
--     BYPASSRLS 포함 다른 모든 런타임 역할은 권한이 없다.
--
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

-- ---- 작업별 진행 기록 순번 카운터 ------------------------------------------------
CREATE TABLE work_item_event_counter (
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  work_item_id  uuid NOT NULL,
  last_seq      bigint NOT NULL CHECK (last_seq >= 1),
  PRIMARY KEY (workspace_id, work_item_id),
  CONSTRAINT work_item_event_counter_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE work_item_event_counter IS
  '#6070 ADR-0222 D3: 작업마다 마지막으로 준 진행 기록 순번. work_item_event_01_assign_seq 트리거만 올린다.';

ALTER TABLE work_item_event_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_event_counter FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_event_counter
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- ---- 작업 진행 기록 --------------------------------------------------------------
CREATE TABLE work_item_event (
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  work_item_id     uuid NOT NULL,
  -- 트리거(work_item_event_01_assign_seq)가 카운터에서 정한다. INSERT가 무엇을 넣든 덮어쓴다.
  seq              bigint NOT NULL,
  run_id           uuid,
  kind             text NOT NULL,
  origin           text NOT NULL,
  is_intermediate  boolean NOT NULL DEFAULT false,
  actor_member_id  uuid,
  body             text,
  code             text,
  ref_approval_id  uuid,
  ref_link_id      uuid,
  ref_message_id   uuid,
  supersedes_seq   bigint,
  retry_info       jsonb,
  framed           boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, work_item_id, seq),
  CONSTRAINT work_item_event_seq_ck CHECK (seq >= 1),
  CONSTRAINT work_item_event_kind_ck CHECK (
    kind IN ('prompt', 'thought', 'action', 'elicitation', 'response', 'error')
  ),
  CONSTRAINT work_item_event_origin_ck CHECK (
    origin IN ('server', 'agent', 'human', 'external')
  ),
  CONSTRAINT work_item_event_prompt_origin_ck CHECK (
    kind <> 'prompt' OR (origin IN ('human', 'server') AND NOT is_intermediate)
  ),
  CONSTRAINT work_item_event_thought_ck CHECK (
    kind <> 'thought' OR (origin = 'agent' AND is_intermediate AND body IS NULL)
  ),
  CONSTRAINT work_item_event_durable_kind_ck CHECK (
    kind NOT IN ('elicitation', 'response', 'error') OR NOT is_intermediate
  ),
  CONSTRAINT work_item_event_actor_required_ck CHECK (
    origin NOT IN ('human', 'agent') OR actor_member_id IS NOT NULL
  ),
  CONSTRAINT work_item_event_external_link_ck CHECK (
    origin <> 'external' OR ref_link_id IS NOT NULL
  ),
  CONSTRAINT work_item_event_body_ck CHECK (
    body IS NULL
    OR (
      body = btrim(body)
      AND char_length(body) BETWEEN 1 AND 200
      AND body !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'
    )
  ),
  CONSTRAINT work_item_event_code_ck CHECK (
    code IS NULL OR code ~ '^[a-z][a-z0-9_]{0,63}$'
  ),
  CONSTRAINT work_item_event_supersedes_ck CHECK (
    supersedes_seq IS NULL OR (supersedes_seq >= 1 AND supersedes_seq < seq)
  ),
  CONSTRAINT work_item_event_retry_info_ck CHECK (
    retry_info IS NULL
    OR (
      origin = 'server'
      AND kind = 'action'
      AND NOT is_intermediate
      AND jsonb_typeof(retry_info) = 'object'
      AND (retry_info->>'trigger') IN ('auto', 'orchestrator', 'human')
      AND jsonb_typeof(retry_info->'changed') = 'array'
      AND jsonb_typeof(retry_info->'counted') = 'boolean'
      AND jsonb_typeof(retry_info->'countReset') = 'boolean'
    )
  ),
  CONSTRAINT work_item_event_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_event_run_fk FOREIGN KEY (workspace_id, run_id)
    REFERENCES agent_run (workspace_id, id),
  CONSTRAINT work_item_event_actor_fk FOREIGN KEY (workspace_id, actor_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_event_approval_fk FOREIGN KEY (workspace_id, ref_approval_id)
    REFERENCES approval (workspace_id, id),
  CONSTRAINT work_item_event_message_fk FOREIGN KEY (workspace_id, ref_message_id)
    REFERENCES message (workspace_id, id)
);

COMMENT ON TABLE work_item_event IS
  '#6070 ADR-0222 D3·R1: 작업 진행 기록. 출처(origin) 필수, 불변(UPDATE 거절), agent+중간 행만 200줄 트림.';

-- 합쳐 읽기 시간순 + 쪽 넘김 색인
CREATE INDEX work_item_event_timeline_idx
  ON work_item_event (workspace_id, work_item_id, created_at ASC, seq ASC);

-- 중간 과정 200줄 트림용 부분 색인
CREATE INDEX work_item_event_agent_intermediate_idx
  ON work_item_event (workspace_id, work_item_id, seq DESC)
  WHERE origin = 'agent' AND is_intermediate = true;

-- 중간 프레임 2초 제한 판정용 부분 색인
CREATE INDEX work_item_event_intermediate_framed_idx
  ON work_item_event (workspace_id, work_item_id, created_at DESC)
  WHERE is_intermediate = true AND framed = true;

-- R1 재시도 카운트 조회용 부분 색인
CREATE INDEX work_item_event_retry_idx
  ON work_item_event (workspace_id, work_item_id, seq ASC)
  WHERE code = 'subwork_retried' AND retry_info IS NOT NULL;

-- 1) BEFORE INSERT (이름순 01): 카운터 잠금으로 작업별 seq 1..N 배정
CREATE FUNCTION work_item_event_assign_seq()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.work_item_event_counter AS c (workspace_id, work_item_id, last_seq)
  VALUES (NEW.workspace_id, NEW.work_item_id, 1)
  ON CONFLICT (workspace_id, work_item_id) DO UPDATE SET last_seq = c.last_seq + 1
  RETURNING c.last_seq INTO NEW.seq;
  RETURN NEW;
END $$;

CREATE TRIGGER work_item_event_01_assign_seq
  BEFORE INSERT ON work_item_event
  FOR EACH ROW EXECUTE FUNCTION work_item_event_assign_seq();

-- 2) BEFORE INSERT (이름순 02): 행위자 종류·run 소속·supersedes 대상 검증
CREATE FUNCTION work_item_event_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.origin = 'human' THEN
    IF NEW.actor_member_id IS NULL
       OR NOT public.work_item_member_is_human(NEW.workspace_id, NEW.actor_member_id) THEN
      RAISE EXCEPTION 'work_item_event origin=human requires a human member of the workspace (ADR-0222 D3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.kind = 'prompt' AND NEW.actor_member_id IS NOT NULL THEN
    IF NOT public.work_item_member_is_human(NEW.workspace_id, NEW.actor_member_id) THEN
      RAISE EXCEPTION 'work_item_event kind=prompt actor must be a human member (ADR-0222 D3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.origin = 'agent' THEN
    IF NEW.actor_member_id IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public.member m
          WHERE m.workspace_id = NEW.workspace_id
            AND m.id = NEW.actor_member_id
            AND m.kind = 'agent'
       ) THEN
      RAISE EXCEPTION 'work_item_event origin=agent requires an agent member of the workspace (ADR-0222 D3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.run_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.agent_run r
       WHERE r.workspace_id = NEW.workspace_id
         AND r.id = NEW.run_id
         AND r.work_item_id = NEW.work_item_id
    ) THEN
      RAISE EXCEPTION 'work_item_event run_id must belong to the same work item (ADR-0222 D3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.supersedes_seq IS NOT NULL THEN
    IF NEW.supersedes_seq >= NEW.seq
       OR NOT EXISTS (
         SELECT 1 FROM public.work_item_event e
          WHERE e.workspace_id = NEW.workspace_id
            AND e.work_item_id = NEW.work_item_id
            AND e.seq = NEW.supersedes_seq
       ) THEN
      RAISE EXCEPTION 'work_item_event supersedes_seq must reference an earlier event on the same item'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER work_item_event_02_guard
  BEFORE INSERT ON work_item_event
  FOR EACH ROW EXECUTE FUNCTION work_item_event_guard();

-- 3) BEFORE UPDATE: 진행 기록 행은 고치지 못한다 (슈퍼유저 포함)
CREATE FUNCTION work_item_event_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'work_item_event rows are immutable (ADR-0222 D3)'
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER work_item_event_immutable_trg
  BEFORE UPDATE ON work_item_event
  FOR EACH ROW EXECUTE FUNCTION work_item_event_immutable();

-- 4) BEFORE DELETE: agent+중간 행 트림과 워크스페이스 삭제 CASCADE 만 허용
CREATE FUNCTION work_item_event_delete_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (OLD.origin = 'agent' AND OLD.is_intermediate = true)
     OR NOT EXISTS (SELECT 1 FROM public.workspace w WHERE w.id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'only agent intermediate work_item_event rows may be deleted (ADR-0222 D3)'
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER work_item_event_delete_guard_trg
  BEFORE DELETE ON work_item_event
  FOR EACH ROW EXECUTE FUNCTION work_item_event_delete_guard();

-- 5) 작업당 agent+중간 행 최근 200줄 유지 (SECURITY INVOKER — RLS와 호출 역할 권한을 그대로 따른다)
CREATE FUNCTION work_item_event_trim(p_workspace_id uuid, p_work_item_id uuid)
RETURNS integer LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  WITH doomed AS (
    SELECT e.seq
      FROM public.work_item_event e
     WHERE e.workspace_id = p_workspace_id
       AND e.work_item_id = p_work_item_id
       AND e.origin = 'agent'
       AND e.is_intermediate = true
     ORDER BY e.seq DESC
     OFFSET 200
  )
  DELETE FROM public.work_item_event e
   USING doomed d
   WHERE e.workspace_id = p_workspace_id
     AND e.work_item_id = p_work_item_id
     AND e.seq = d.seq;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

ALTER TABLE work_item_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_event FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_event
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN work-item-event-lockdown (#6070; ADR-0222 D3 · R1). Identical in 200_work_item_event.sql,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api
-- (momo_app) reads/appends/trims work_item_event (SELECT, INSERT, DELETE — no UPDATE; durable deletes
-- are blocked by trigger) and bumps work_item_event_counter (SELECT, INSERT, UPDATE — no DELETE).
-- All other runtime roles (including BYPASSRLS roles and SET ROLE targets) hold no privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
  f text := 'public.work_item_event_trim(uuid, uuid)';
BEGIN
  FOREACH t IN ARRAY ARRAY['work_item_event', 'work_item_event_counter'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'work_item_event' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN r = 'momo_app' AND t = 'work_item_event_counter' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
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

  IF to_regprocedure(f) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'role % function EXECUTE mismatch on %', r, f;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END work-item-event-lockdown
