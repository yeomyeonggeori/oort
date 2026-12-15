-- 업무 링크 표: 업무에 PR · 이슈 주소를 붙이고, 확인 · 상태 출처를 DB가 지키게 해요 (#7265)
-- =============================================================================
-- 244_work_item_link.sql — #7265 (ADR-0222 데이터 계약 「링크」 · D2 · D3 · D11, ADR-0205 D4 · D6)
--
-- 업무에 붙이는 바깥 링크(GitHub PR · 이슈 …, Linear 이슈). 바깥 이슈는 정본이 아니고 링크다(D2).
--
--   system            github | linear
--   kind              pr | branch | commit | issue | release (linear 는 issue 만)
--   url               https, 호스트가 시스템별 허용 호스트(github.com · linear.app)와 정확히 같다.
--                     서버가 정규형(퍼센트 풀기 뒤 비예약 글자만, 점 조각 · 이중 빗금 없음, GitHub 소유자 ·
--                     저장소는 소문자)으로 쓰고 CHECK 가 한 번 더 막는다(사용자 정보 · 포트 · 다른 호스트 · % ·
--                     점 조각 0).
--   attached_by_kind  human | agent — 붙인 멤버의 member.kind 와 같아야 한다(트리거).
--   confirmed_by      확인한 사람(사람만, 트리거). 한 번 정하면 바뀌지 않는다.
--   state             open | awaiting_review | ci_passed | ci_failed | merged | closed | deployed (NULL = 모름)
--   state_origin      agent | external. external 은 서명을 확인한 GitHub 수신 경로(app.github_ingress)만
--                     쓴다(트리거). deployed 는 agent 로만 들어온다(D11, CHECK).
--   state_event_id    external 일 때만, GitHub 전달 ID(X-GitHub-Delivery).
--   detached_*        떼기는 지우지 않고 표시한다(진행 기록 줄이 이 행을 가리키고 그 줄은 고치지 못한다).
--
-- 불변식
--   * workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation. 쓰기 경로 BYPASSRLS 없음.
--   * 모든 FK 는 workspace_id 를 포함한 복합 FK 다.
--   * work_item_event.ref_link_id 는 (workspace_id, work_item_id, ref_link_id) 로 같은 업무의 링크만 가리킨다.
--   * 업무 · 시스템 · 종류 · URL · 붙인 쪽 · 붙인 멤버는 고치지 못한다. 뗀 링크는 더 바뀌지 않는다.
--   * 잠금(work-item-link-lockdown): momo_app 만 SELECT · INSERT · UPDATE.
--
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

CREATE TABLE work_item_link (
  workspace_id           uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                     uuid NOT NULL DEFAULT gen_random_uuid(),
  work_item_id           uuid NOT NULL,
  system                 text NOT NULL,
  kind                   text NOT NULL,
  url                    text NOT NULL,
  attached_by_kind       text NOT NULL,
  attached_by_member_id  uuid NOT NULL,
  confirmed_by_member_id uuid,
  confirmed_at           timestamptz,
  state                  text,
  state_origin           text,
  state_at               timestamptz,
  state_event_id         text,
  detached_at            timestamptz,
  detached_by_member_id  uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT work_item_link_item_id_uq UNIQUE (workspace_id, work_item_id, id),
  CONSTRAINT work_item_link_system_ck CHECK (system IN ('github', 'linear')),
  CONSTRAINT work_item_link_kind_ck CHECK (
    kind IN ('pr', 'branch', 'commit', 'issue', 'release')
    AND (system <> 'linear' OR kind = 'issue')
  ),
  CONSTRAINT work_item_link_url_ck CHECK (
    char_length(url) <= 512
    AND (
      (system = 'github' AND url ~ '^https://github\.com/[A-Za-z0-9._~/-]+$')
      OR (system = 'linear' AND url ~ '^https://linear\.app/[A-Za-z0-9._~/-]+$')
    )
    AND url !~ '//.*//'
    AND url !~ '/\.\.?(/|$)'
  ),
  CONSTRAINT work_item_link_attached_by_kind_ck CHECK (attached_by_kind IN ('human', 'agent')),
  CONSTRAINT work_item_link_confirmed_ck CHECK (
    (confirmed_by_member_id IS NULL) = (confirmed_at IS NULL)
  ),
  CONSTRAINT work_item_link_state_ck CHECK (
    state IS NULL
    OR state IN ('open', 'awaiting_review', 'ci_passed', 'ci_failed', 'merged', 'closed', 'deployed')
  ),
  CONSTRAINT work_item_link_state_origin_ck CHECK (
    state_origin IS NULL OR state_origin IN ('agent', 'external')
  ),
  CONSTRAINT work_item_link_state_all_or_none_ck CHECK (
    (state IS NULL) = (state_origin IS NULL) AND (state IS NULL) = (state_at IS NULL)
  ),
  CONSTRAINT work_item_link_external_event_ck CHECK (
    (state_origin IS NOT DISTINCT FROM 'external') = (state_event_id IS NOT NULL)
  ),
  CONSTRAINT work_item_link_external_github_ck CHECK (
    state_origin IS DISTINCT FROM 'external' OR system = 'github'
  ),
  CONSTRAINT work_item_link_deployed_agent_ck CHECK (
    state IS DISTINCT FROM 'deployed' OR state_origin = 'agent'
  ),
  CONSTRAINT work_item_link_event_id_ck CHECK (
    state_event_id IS NULL OR state_event_id ~ '^[A-Za-z0-9-]{1,100}$'
  ),
  CONSTRAINT work_item_link_detached_ck CHECK (
    (detached_at IS NULL) = (detached_by_member_id IS NULL)
  ),
  CONSTRAINT work_item_link_item_fk FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id),
  CONSTRAINT work_item_link_attached_by_fk FOREIGN KEY (workspace_id, attached_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_link_confirmed_by_fk FOREIGN KEY (workspace_id, confirmed_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT work_item_link_detached_by_fk FOREIGN KEY (workspace_id, detached_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE work_item_link IS
  '#7265 ADR-0222 데이터 계약 「링크」: 업무에 붙인 바깥 링크. external 상태는 서명된 GitHub 수신만, deployed 는 agent 만.';

-- 한 업무에 같은 URL 은 살아 있는 링크 하나
CREATE UNIQUE INDEX work_item_link_live_url_uq
  ON work_item_link (workspace_id, work_item_id, url) WHERE detached_at IS NULL;

-- 수신이 URL 로 찾는 색인
CREATE INDEX work_item_link_live_github_url_idx
  ON work_item_link (workspace_id, url) WHERE detached_at IS NULL AND system = 'github';

-- 진행 기록의 링크 대상은 같은 업무의 링크다
ALTER TABLE work_item_event
  ADD CONSTRAINT work_item_event_link_fk FOREIGN KEY (workspace_id, work_item_id, ref_link_id)
    REFERENCES work_item_link (workspace_id, work_item_id, id);

-- BEFORE INSERT · UPDATE: 붙인 쪽 · 확인한 사람 · 고칠 수 없는 칸 · external 출처
CREATE FUNCTION work_item_link_guard()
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

CREATE TRIGGER work_item_link_guard_trg
  BEFORE INSERT OR UPDATE ON work_item_link
  FOR EACH ROW EXECUTE FUNCTION work_item_link_guard();

ALTER TABLE work_item_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_link FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON work_item_link
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN work-item-link-lockdown (#7265; ADR-0222 데이터 계약 「링크」). Identical in 244_work_item_link.sql,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql. Only the api (momo_app)
-- reads, attaches and updates work_item_link (SELECT, INSERT, UPDATE — no DELETE: detaching is a soft
-- detached_at, because immutable progress rows point at the link). All other runtime roles (including
-- BYPASSRLS roles and SET ROLE targets) and PUBLIC hold no privileges. A workspace cascade runs as the
-- table owner and is not affected. Idempotent, and it fails loudly on any drift.
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.work_item_link') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.work_item_link FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE'] ELSE ARRAY[]::text[] END;
    EXECUTE format('REVOKE ALL ON TABLE public.work_item_link FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.work_item_link TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.work_item_link', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on work_item_link',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END work-item-link-lockdown
