-- agent team memory grant
-- =============================================================================
-- agent_team_memory_grant — #6668 (ADR-0196 증보 2026-12-02 불변식 4 · R55 · R56,
--                                  ADR-0229 R55 · R56)
--
-- 공간 안의 에이전트 하나마다 팀 기억 읽기 허용 상태(공간 관리자의 허용 · 회수와
-- 주인의 끄기)를 저장하는 테넌트 표를 추가한다.
--
-- 추가 표(테넌트 표: workspace_id NOT NULL + 복합 PK + RLS ENABLE · FORCE + ws_isolation):
--   * agent_team_memory_grant  (workspace_id, agent_member_id)당 최대 1행.
--                              행이 없거나, 관리자 허용 시각이 없거나, 회수 시각이
--                              있거나, 주인이 끈 동안에는 팀 기억 읽기 판정이 거짓이다.
--                              새로 넣은 개인 · 팀 에이전트는 행이 없어 기본 거짓으로 시작한다.
--
-- 불변식:
--   * schema_v0.sql과 기존 migration은 고치지 않는다.
--   * 모든 FK는 (workspace_id, id) 복합 FK라 다른 공간의 에이전트나 사람을 가리키지 못한다.
--   * 관리자 허용 · 회수는 같은 공간의 활성 · 비삭제 사람 공간 관리자(owner/admin)만
--     기록할 수 있고, 주인의 다시 받기(owner_opted_out: true -> false)는 관리자 허용이
--     현재 유효할 때(granted_at IS NOT NULL AND revoked_at IS NULL)만 허용한다(트리거).
--   * RLS 정책은 app.workspace_id가 빈 문자열일 때도 오류가 아니라 0행이 나오도록
--     NULLIF(current_setting('app.workspace_id', true), '')::uuid 꼴을 쓴다.
--   * 역할 잠금(agent-team-memory-grant-lockdown): RLS를 받는 API 역할(momo_app)만
--     SELECT/INSERT/UPDATE(DELETE 없음)를 갖고, PUBLIC과 모든 BYPASSRLS 역할
--     (momo_relay, momo_worker, momo_notifier, momo_platform_admin) 및 SET ROLE 대상
--     (momo_helper_read, momo_memory)은 권한 0이다. 새 BYPASSRLS 역할은 0개다.
--   * 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS agent_team_memory_grant (
  workspace_id           uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_member_id        uuid        NOT NULL,
  granted_by_member_id   uuid,
  granted_at             timestamptz,
  revoked_by_member_id   uuid,
  revoked_at             timestamptz,
  owner_opted_out        boolean     NOT NULL DEFAULT false,
  owner_opted_out_by     uuid,
  owner_opted_out_at     timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, agent_member_id),

  CONSTRAINT agent_team_memory_grant_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_team_memory_grant_granted_by_fk
    FOREIGN KEY (workspace_id, granted_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT agent_team_memory_grant_revoked_by_fk
    FOREIGN KEY (workspace_id, revoked_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT agent_team_memory_grant_owner_opted_out_by_fk
    FOREIGN KEY (workspace_id, owner_opted_out_by)
    REFERENCES member (workspace_id, id),

  CONSTRAINT agent_team_memory_grant_grant_pair_ck CHECK (
    (granted_by_member_id IS NULL) = (granted_at IS NULL)
  ),
  CONSTRAINT agent_team_memory_grant_revoke_pair_ck CHECK (
    (revoked_by_member_id IS NULL) = (revoked_at IS NULL)
  ),
  CONSTRAINT agent_team_memory_grant_revoke_requires_grant_ck CHECK (
    revoked_at IS NULL OR (granted_at IS NOT NULL AND revoked_at >= granted_at)
  ),
  CONSTRAINT agent_team_memory_grant_owner_opt_out_ck CHECK (
    (owner_opted_out = false AND owner_opted_out_by IS NULL AND owner_opted_out_at IS NULL)
    OR (owner_opted_out = true AND owner_opted_out_by IS NOT NULL AND owner_opted_out_at IS NOT NULL)
  )
);

COMMENT ON TABLE agent_team_memory_grant IS
  '#6668 ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56: 공간 안 에이전트별 팀 기억 읽기 허용(공간 관리자 허용·회수)과 주인의 끄기 상태. 행 없음 또는 회수/끄기 중에는 판정이 거짓이다. FORCE RLS + momo_app 최소 권한(SELECT/INSERT/UPDATE).';
COMMENT ON COLUMN agent_team_memory_grant.granted_by_member_id IS
  '팀 기억 읽기를 허용한 같은 공간의 활성 사람 공간 관리자(owner/admin) member.id.';
COMMENT ON COLUMN agent_team_memory_grant.granted_at IS
  '마지막으로 공간 관리자가 팀 기억 읽기를 허용한 시각. NULL이면 허용된 적 없음.';
COMMENT ON COLUMN agent_team_memory_grant.revoked_by_member_id IS
  '팀 기억 읽기 허용을 회수한 같은 공간의 활성 사람 공간 관리자(owner/admin) member.id.';
COMMENT ON COLUMN agent_team_memory_grant.revoked_at IS
  '공간 관리자가 허용을 회수한 시각. NULL이면 현재 허용이 유효(granted_at NOT NULL일 때).';
COMMENT ON COLUMN agent_team_memory_grant.owner_opted_out IS
  '에이전트 주인의 팀 기억 끄기 값(R56). true인 동안 판정은 거짓이며, false로 되돌리려면 관리자 허용이 현재 유효해야 한다.';

CREATE INDEX IF NOT EXISTS agent_team_memory_grant_live_idx
  ON agent_team_memory_grant (workspace_id, agent_member_id)
  WHERE granted_at IS NOT NULL AND revoked_at IS NULL AND owner_opted_out = false;

CREATE OR REPLACE FUNCTION agent_team_memory_grant_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by_member_id IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_team_memory_grant cannot be inserted already revoked (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.agent a
          ON a.workspace_id = m.workspace_id
         AND a.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.agent_member_id
         AND m.kind = 'agent'
         AND m.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant target must be an agent in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.granted_by_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.granted_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant granter must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.owner_opted_out_by IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.owner_opted_out_by
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner_opted_out_by must be an active non-guest human in the same workspace (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: 식별 열과 생성 시각은 불변이다.
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_team_memory_grant identity columns are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.granted_at IS NOT NULL AND NEW.granted_at IS NULL THEN
    RAISE EXCEPTION 'agent_team_memory_grant cannot clear grant history; revoke instead (ADR-0229 R55)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 관리자 허용 / 재허용 (비유효 -> 유효)
  IF (OLD.granted_at IS NULL OR OLD.revoked_at IS NOT NULL)
     AND (NEW.granted_at IS NOT NULL AND NEW.revoked_at IS NULL) THEN
    IF NEW.granted_by_member_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.granted_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant granter must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
  -- 관리자 회수 (유효 -> 회수)
  ELSIF (OLD.granted_at IS NOT NULL AND OLD.revoked_at IS NULL)
     AND NEW.revoked_at IS NOT NULL THEN
    IF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at THEN
      RAISE EXCEPTION 'revoking agent_team_memory_grant must preserve original grant metadata (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.revoked_by_member_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.revoked_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant revoker must be an active human workspace admin in the same workspace (ADR-0229 R55)'
        USING ERRCODE = 'check_violation';
    END IF;
  -- 관리자 상태가 바뀌지 않은 갱신에서는 기존 관리자 메타를 덮어쓰지 못한다.
  ELSIF NEW.granted_by_member_id IS DISTINCT FROM OLD.granted_by_member_id
     OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
     OR NEW.revoked_by_member_id IS DISTINCT FROM OLD.revoked_by_member_id
     OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'agent_team_memory_grant admin metadata cannot change without a grant or revoke transition (ADR-0229 R55)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 주인의 끄기 / 다시 받기 (R56)
  IF OLD.owner_opted_out = false AND NEW.owner_opted_out = true THEN
    IF NEW.owner_opted_out_by IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.owner_opted_out_by
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner_opted_out_by must be an active non-guest human in the same workspace (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.owner_opted_out = true AND NEW.owner_opted_out = false THEN
    IF NEW.granted_at IS NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'owner cannot resume team memory without a live workspace admin grant (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.owner_opted_out = true AND NEW.owner_opted_out = true THEN
    IF NEW.owner_opted_out_by IS DISTINCT FROM OLD.owner_opted_out_by
       OR NEW.owner_opted_out_at IS DISTINCT FROM OLD.owner_opted_out_at THEN
      RAISE EXCEPTION 'agent_team_memory_grant owner opt-out metadata is immutable while opted out (ADR-0229 R56)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_team_memory_grant_guard_trg ON agent_team_memory_grant;
CREATE TRIGGER agent_team_memory_grant_guard_trg
  BEFORE INSERT OR UPDATE ON agent_team_memory_grant
  FOR EACH ROW EXECUTE FUNCTION agent_team_memory_grant_guard();

ALTER TABLE agent_team_memory_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_team_memory_grant FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_team_memory_grant;
CREATE POLICY ws_isolation ON agent_team_memory_grant
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-team-memory-grant-lockdown (#6668; ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56).
-- Identical in the agent_team_memory_grant migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the text between the markers. Only the
-- RLS-bound API role (momo_app) holds table privileges on agent_team_memory_grant (SELECT, INSERT,
-- UPDATE — no DELETE: grant/revocation history is preserved). Every BYPASSRLS runtime role
-- (momo_relay, momo_worker, momo_notifier, momo_platform_admin) and every SET ROLE target
-- (momo_helper_read, momo_memory) plus PUBLIC holds zero privileges. Zero new BYPASSRLS roles.
-- Idempotent and order-proof: a pass before the table or roles exist finishes what it can, and the
-- pass after lands the rest.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_team_memory_grant'] LOOP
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
-- END agent-team-memory-grant-lockdown
