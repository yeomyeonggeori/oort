-- =============================================================================
-- agent_channel_read_grant — #6646 (ADR-0229 D1-5 · D3 · R24 ·
--                                             R25~R27 · R30 · R31)
--
-- 에이전트가 채널에서 어디까지 읽는지를 세 단계(① mention_thread, ② since_approved,
-- ③ history)로 저장하는 테넌트 표와 기존 팀 자리의 1회성 멱등 이관을 추가한다.
--
-- 추가 표(모두 테넌트 표: workspace_id NOT NULL + RLS ENABLE·FORCE + ws_isolation):
--   * agent_channel_read_grant      에이전트 × 채널마다 단계 · 승인 출처 · 승인한 사람 ·
--                                   승인 시각 · 회수한 사람 · 회수 시각.
--                                   살아 있는(revoked_at IS NULL) 행은 에이전트 × 채널당
--                                   최대 1건(부분 유니크).
--   * agent_channel_read_migration  공간별 1회성 이관 완료 기록(이관 뒤 새로 들어간
--                                   팀 자리에 이관 승인이 다시 생기지 않도록 워터마크).
--
-- 불변식:
--   * schema_v0.sql과 기존 migration은 고치지 않는다.
--   * 모든 FK는 (workspace_id, id) 복합 FK라 다른 공간의 행을 가리키지 못한다.
--   * approved_at · approved_by_member_id · grant_source 및 식별 열은 INSERT 뒤 불변이다.
--     단계만 바꾸는 UPDATE는 승인 시각을 바꿀 수 없고, UPDATE로 단계를 올릴 수 없다(트리거).
--   * 기존 팀 자리 이관은 분류 확정된 팀 에이전트(classification_status='classified' AND
--     classification='team')의 현재 살아 있는 public/private 채널 자리에만 관리 값 ③
--     ('history')을 기록한다. 개인 에이전트 · 분류 보류 에이전트 · DM · 이관 뒤 새로
--     들어간 팀 자리에는 이관 승인을 만들지 않는다. 두 번 돌려도 둘째 실행 변경 0행.
--   * 역할 잠금(agent-channel-read-grant-lockdown): momo_app만 최소 권한(grant 표
--     SELECT/INSERT/UPDATE, migration 표 SELECT/INSERT, 백필 함수 EXECUTE)을 가지며
--     PUBLIC 및 모든 BYPASSRLS 역할과 SET ROLE 대상은 권한 0. 새 BYPASSRLS 역할 0개.
-- =============================================================================

-- ---- 1. 에이전트 × 채널 읽기 단계 승인 표 ----------------------------------------
CREATE TABLE agent_channel_read_grant (
  id                     uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id           uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id             uuid NOT NULL,
  agent_member_id        uuid NOT NULL,
  tier                   text NOT NULL,
  grant_source           text NOT NULL,
  approved_by_member_id  uuid,
  approved_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by_member_id   uuid,
  revoked_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_channel_read_grant_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT agent_channel_read_grant_tier_ck CHECK (
    tier IN ('mention_thread', 'since_approved', 'history')
  ),
  CONSTRAINT agent_channel_read_grant_source_ck CHECK (
    grant_source IN ('legacy_team_migration', 'direct_channel_add')
  ),
  CONSTRAINT agent_channel_read_grant_approver_ck CHECK (
    (grant_source = 'legacy_team_migration' AND approved_by_member_id IS NULL)
    OR (grant_source <> 'legacy_team_migration' AND approved_by_member_id IS NOT NULL)
  ),
  CONSTRAINT agent_channel_read_grant_revoked_ck CHECK (
    revoked_by_member_id IS NULL OR revoked_at IS NOT NULL
  ),
  CONSTRAINT agent_channel_read_grant_time_order_ck CHECK (
    revoked_at IS NULL OR revoked_at >= approved_at
  ),
  CONSTRAINT agent_channel_read_grant_channel_fk FOREIGN KEY (workspace_id, channel_id)
    REFERENCES channel (workspace_id, id),
  CONSTRAINT agent_channel_read_grant_agent_fk FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT agent_channel_read_grant_approved_by_fk FOREIGN KEY (workspace_id, approved_by_member_id)
    REFERENCES member (workspace_id, id),
  CONSTRAINT agent_channel_read_grant_revoked_by_fk FOREIGN KEY (workspace_id, revoked_by_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE agent_channel_read_grant IS
  '#6646 ADR-0229 D1-5 · D3 · R24 · R25~R27 · R30 · R31: 에이전트 × 채널별 읽기 승인 단계(mention_thread | since_approved | history) · 승인자 · 승인 시각 · 회수 시각. 살아 있는 행은 (workspace_id, channel_id, agent_member_id)당 최대 1건.';

-- 살아 있는(회수되지 않은) 승인은 에이전트 × 채널당 최대 1건
CREATE UNIQUE INDEX agent_channel_read_grant_live_uq
  ON agent_channel_read_grant (workspace_id, channel_id, agent_member_id)
  WHERE revoked_at IS NULL;

-- 에이전트별 살아 있는 채널 승인 조회용 색인
CREATE INDEX agent_channel_read_grant_agent_idx
  ON agent_channel_read_grant (workspace_id, agent_member_id, channel_id)
  WHERE revoked_at IS NULL;

-- 회수 이력 조회용 색인
CREATE INDEX agent_channel_read_grant_revoked_idx
  ON agent_channel_read_grant (workspace_id, channel_id, agent_member_id, revoked_at DESC)
  WHERE revoked_at IS NOT NULL;

CREATE FUNCTION agent_channel_read_grant_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old_rank int;
  v_new_rank int;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by_member_id IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_channel_read_grant cannot be inserted already revoked (ADR-0229 D3)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.channel c
       WHERE c.workspace_id = NEW.workspace_id
         AND c.id = NEW.channel_id
         AND c.kind IN ('public', 'private')
    ) THEN
      RAISE EXCEPTION 'agent_channel_read_grant requires a public or private channel in the same workspace (ADR-0229 R24/R30)'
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
    ) THEN
      RAISE EXCEPTION 'agent_channel_read_grant target must be an agent in the same workspace (ADR-0229 R24/R30)'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.approved_by_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM public.member m
        JOIN public.workspace_membership wm
          ON wm.workspace_id = m.workspace_id
         AND wm.member_id = m.id
       WHERE m.workspace_id = NEW.workspace_id
         AND m.id = NEW.approved_by_member_id
         AND m.kind = 'human'
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND wm.role <> 'guest'
    ) THEN
      RAISE EXCEPTION 'agent_channel_read_grant approver must be an active non-guest human in the same workspace (ADR-0229 R24/R30)'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: 식별 열과 승인자 · 승인 시각은 불변이다.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.grant_source IS DISTINCT FROM OLD.grant_source
     OR NEW.approved_by_member_id IS DISTINCT FROM OLD.approved_by_member_id
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_channel_read_grant identity and approval timestamp are immutable (ADR-0229 D3)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'revoked agent_channel_read_grant is immutable and cannot be reopened (ADR-0229 D3)'
      USING ERRCODE = 'check_violation';
  END IF;

  v_old_rank := CASE OLD.tier
    WHEN 'mention_thread' THEN 1
    WHEN 'since_approved' THEN 2
    WHEN 'history' THEN 3
    ELSE 0
  END;
  v_new_rank := CASE NEW.tier
    WHEN 'mention_thread' THEN 1
    WHEN 'since_approved' THEN 2
    WHEN 'history' THEN 3
    ELSE 0
  END;
  IF v_new_rank > v_old_rank THEN
    RAISE EXCEPTION 'agent_channel_read_grant update cannot widen tier (ADR-0229 R24)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.revoked_by_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.member m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.id = NEW.revoked_by_member_id
       AND m.kind = 'human'
  ) THEN
    RAISE EXCEPTION 'agent_channel_read_grant revoker must be a human in the same workspace (ADR-0229 R28)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER agent_channel_read_grant_guard_trg
  BEFORE INSERT OR UPDATE ON agent_channel_read_grant
  FOR EACH ROW EXECUTE FUNCTION agent_channel_read_grant_guard();

ALTER TABLE agent_channel_read_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_channel_read_grant FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_channel_read_grant
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 2. 공간별 기존 팀 자리 이관 완료 워터마크 표 ---------------------------------
CREATE TABLE agent_channel_read_migration (
  workspace_id           uuid PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  migrated_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  legacy_grants_created  bigint NOT NULL DEFAULT 0 CHECK (legacy_grants_created >= 0)
);

COMMENT ON TABLE agent_channel_read_migration IS
  '#6646 ADR-0229 R31: 공간별 기존 팀 자리 채널 읽기 단계 이관 완료 기록. 한 번 기록된 공간은 재실행 시 0행이며 이관 뒤 새로 들어간 팀 자리에 이관 승인을 부여하지 않는다.';

ALTER TABLE agent_channel_read_migration ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_channel_read_migration FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON agent_channel_read_migration
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- ---- 3. 공간별 기존 팀 자리 1회성 멱등 이관 함수 (SECURITY INVOKER) -----------------
CREATE OR REPLACE FUNCTION public.backfill_workspace_agent_channel_read_grants(p_workspace_id uuid)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now      timestamptz;
  v_inserted bigint := 0;
BEGIN
  IF pg_catalog.current_setting('app.workspace_id', true) IS DISTINCT FROM p_workspace_id::text THEN
    RAISE EXCEPTION
      'backfill_workspace_agent_channel_read_grants requires app.workspace_id = %',
      p_workspace_id
      USING ERRCODE = '42501';
  END IF;

  -- 같은 공간의 동시 백필 호출을 직렬화한다.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_workspace_id::text, 6646));

  -- 이미 이관 완료된 공간이면 둘째 실행은 0행이며, 이관 뒤 새로 들어간 팀 자리에도
  -- 이관 승인을 부여하지 않는다.
  IF EXISTS (
    SELECT 1
      FROM public.agent_channel_read_migration m
     WHERE m.workspace_id = p_workspace_id
  ) THEN
    RETURN 0;
  END IF;

  v_now := pg_catalog.clock_timestamp();

  WITH inserted AS (
    INSERT INTO public.agent_channel_read_grant (
      workspace_id,
      channel_id,
      agent_member_id,
      tier,
      grant_source,
      approved_by_member_id,
      approved_at
    )
    SELECT
      ms.workspace_id,
      ms.channel_id,
      ms.member_id,
      'history',
      'legacy_team_migration',
      NULL,
      v_now
    FROM public.membership ms
    JOIN public.channel c
      ON c.workspace_id = ms.workspace_id
     AND c.id = ms.channel_id
     AND c.kind IN ('public', 'private')
    JOIN public.member m
      ON m.workspace_id = ms.workspace_id
     AND m.id = ms.member_id
     AND m.kind = 'agent'
     AND m.deleted_at IS NULL
    JOIN public.agent a
      ON a.workspace_id = m.workspace_id
     AND a.member_id = m.id
     AND a.classification_status = 'classified'
     AND a.classification = 'team'
    WHERE ms.workspace_id = p_workspace_id
      AND ms.left_at IS NULL
      AND NOT EXISTS (
        SELECT 1
          FROM public.agent_channel_read_grant g
         WHERE g.workspace_id = ms.workspace_id
           AND g.channel_id = ms.channel_id
           AND g.agent_member_id = ms.member_id
           AND g.revoked_at IS NULL
      )
    ON CONFLICT (workspace_id, channel_id, agent_member_id)
      WHERE revoked_at IS NULL
      DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::bigint INTO v_inserted FROM inserted;

  INSERT INTO public.agent_channel_read_migration (
    workspace_id,
    migrated_at,
    legacy_grants_created
  )
  VALUES (p_workspace_id, v_now, v_inserted);

  RETURN v_inserted;
END $$;

-- ---- 4. 올리는 날 이미 존재하던 공간별 백필 실행 -----------------------------------
DO $$
DECLARE
  v_prior_rls     text := pg_catalog.current_setting('row_security');
  v_prior_ws      text := pg_catalog.current_setting('app.workspace_id', true);
  v_workspace_ids uuid[];
  v_ws_id         uuid;
  v_total_ws      bigint := 0;
  v_total_grants  bigint := 0;
  v_step_grants   bigint := 0;
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT COALESCE(pg_catalog.array_agg(w.id ORDER BY w.id), ARRAY[]::uuid[])
    INTO v_workspace_ids
    FROM public.workspace w;
  PERFORM pg_catalog.set_config('row_security', v_prior_rls, true);

  IF pg_catalog.cardinality(v_workspace_ids) > 0 THEN
    FOREACH v_ws_id IN ARRAY v_workspace_ids LOOP
      v_total_ws := v_total_ws + 1;
      PERFORM pg_catalog.set_config('app.workspace_id', v_ws_id::text, true);
      SELECT public.backfill_workspace_agent_channel_read_grants(v_ws_id)
        INTO v_step_grants;
      v_total_grants := v_total_grants + v_step_grants;
    END LOOP;
  END IF;

  IF v_prior_ws IS NOT NULL AND v_prior_ws <> '' THEN
    PERFORM pg_catalog.set_config('app.workspace_id', v_prior_ws, true);
  END IF;

  RAISE NOTICE 'agent channel read grant backfill: workspaces=% legacy_grants=%',
    v_total_ws, v_total_grants;
END $$;

-- BEGIN agent-channel-read-grant-lockdown (#6646; ADR-0229 D1-5 · D3 · R24 · R30 · R31).
-- Identical in the agent_channel_read_grant migration, infra/rust/sql/bootstrap_roles.sql and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only the RLS-bound application role (momo_app)
-- holds minimal privileges: SELECT/INSERT/UPDATE on agent_channel_read_grant (no DELETE),
-- SELECT/INSERT on agent_channel_read_migration (no UPDATE/DELETE), and EXECUTE on
-- public.backfill_workspace_agent_channel_read_grants(uuid). PUBLIC, all BYPASSRLS runtime roles,
-- and SET ROLE targets hold zero privileges. Zero new BYPASSRLS roles are created.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
  f text := 'public.backfill_workspace_agent_channel_read_grants(uuid)';
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_channel_read_grant', 'agent_channel_read_migration'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'agent_channel_read_grant' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_app' AND t = 'agent_channel_read_migration' THEN ARRAY['SELECT', 'INSERT']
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
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on %', f;
    END IF;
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
-- END agent-channel-read-grant-lockdown
