-- 개인 에이전트 → 팀 승격 제안과 두 자격 동의 기록 표 (#7756 · 승2, ADR-0229 D1-4 · R13~R15 · D3, ADR-0228 D1, ADR-0198 증보 3 D9)
-- =============================================================================
-- 불변식:
--   * `schema_v0.sql`과 기존 migration 001..287은 수정하지 않는다.
--   * 쓰기 경로 BYPASSRLS 없음, SECURITY DEFINER 없음, 새 BYPASSRLS 역할 0개.
--   * 모든 신규 테넌트 표는 workspace_id NOT NULL + (workspace_id, id) 복합 FK +
--     ENABLE/FORCE RLS + ws_isolation 정책을 가진다.
--   * `agent_owner_only_final_guard`(089/117)는 유지한다.
-- =============================================================================

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_classification_source_ck;
ALTER TABLE agent
  ADD CONSTRAINT agent_classification_source_ck CHECK (
    classification_source IS NULL OR classification_source IN (
      'self_registration',
      'team_registration',
      'assigned_key_registration',
      'legacy_personal_alias',
      'legacy_assigned_key',
      'legacy_owner_subscription',
      'legacy_team_registration',
      'legacy_cohosted_hermes',
      'legacy_team_hosted',
      'promoted_from_personal'
    )
  );

CREATE TABLE IF NOT EXISTS agent_promotion_proposal (
  id                          uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  agent_member_id             uuid NOT NULL,
  owner_member_id             uuid NOT NULL,
  proposed_by_member_id       uuid NOT NULL,
  proposed_role               text NOT NULL,
  status                      text NOT NULL DEFAULT 'pending',
  keep_personal_subscription  boolean NOT NULL DEFAULT false,
  keep_personal_key           boolean NOT NULL DEFAULT false,
  keep_personal_app           boolean NOT NULL DEFAULT false,
  owner_pays_confirmed        boolean NOT NULL DEFAULT false,
  personal_subscription_state text,
  personal_key_state          text,
  personal_app_state          text,
  retained_personal_link_id   uuid,
  retained_app_owner_id       uuid,
  sole_admin_self_promotion   boolean NOT NULL DEFAULT false,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  settled_at                  timestamptz,
  CONSTRAINT agent_promotion_proposal_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT agent_promotion_proposal_role_ck CHECK (
    proposed_role IN ('owner', 'workspace_admin')
  ),
  CONSTRAINT agent_promotion_proposal_status_ck CHECK (
    status IN ('pending', 'promoted', 'rejected')
  ),
  CONSTRAINT agent_promotion_proposal_owner_pays_ck CHECK (
    NOT (keep_personal_subscription OR keep_personal_key OR keep_personal_app)
    OR owner_pays_confirmed
  ),
  CONSTRAINT agent_promotion_proposal_sub_state_ck CHECK (
    personal_subscription_state IS NULL
    OR personal_subscription_state IN ('none', 'detached', 'retained')
  ),
  CONSTRAINT agent_promotion_proposal_key_state_ck CHECK (
    personal_key_state IS NULL
    OR personal_key_state IN ('none', 'detached', 'retained')
  ),
  CONSTRAINT agent_promotion_proposal_app_state_ck CHECK (
    personal_app_state IS NULL
    OR personal_app_state IN ('none', 'detached', 'retained_suspended')
  ),
  CONSTRAINT agent_promotion_proposal_settled_shape_ck CHECK (
    (
      status = 'pending'
      AND settled_at IS NULL
      AND personal_subscription_state IS NULL
      AND personal_key_state IS NULL
      AND personal_app_state IS NULL
      AND retained_personal_link_id IS NULL
      AND retained_app_owner_id IS NULL
    )
    OR (
      status = 'rejected'
      AND settled_at IS NOT NULL
      AND personal_subscription_state IS NULL
      AND personal_key_state IS NULL
      AND personal_app_state IS NULL
      AND retained_personal_link_id IS NULL
      AND retained_app_owner_id IS NULL
    )
    OR (
      status = 'promoted'
      AND settled_at IS NOT NULL
      AND personal_subscription_state IS NOT NULL
      AND personal_key_state IS NOT NULL
      AND personal_app_state IS NOT NULL
      AND (personal_key_state <> 'retained' OR (retained_personal_link_id IS NOT NULL AND owner_pays_confirmed))
      AND (personal_app_state <> 'retained_suspended' OR (retained_app_owner_id IS NOT NULL AND owner_pays_confirmed))
      AND (personal_subscription_state <> 'retained' OR owner_pays_confirmed)
    )
  ),
  CONSTRAINT agent_promotion_proposal_agent_fk
    FOREIGN KEY (workspace_id, agent_member_id) REFERENCES member (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_promotion_proposal_owner_fk
    FOREIGN KEY (workspace_id, owner_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_promotion_proposal_proposer_fk
    FOREIGN KEY (workspace_id, proposed_by_member_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_promotion_proposal_retained_app_owner_fk
    FOREIGN KEY (workspace_id, retained_app_owner_id) REFERENCES member (workspace_id, id),
  CONSTRAINT agent_promotion_proposal_retained_link_fk
    FOREIGN KEY (retained_personal_link_id) REFERENCES personal_provider_link (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_promotion_proposal_one_pending_uq
  ON agent_promotion_proposal (workspace_id, agent_member_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS agent_promotion_proposal_agent_promoted_idx
  ON agent_promotion_proposal (workspace_id, agent_member_id, settled_at DESC)
  WHERE status = 'promoted';

COMMENT ON TABLE agent_promotion_proposal IS
  '#7756 ADR-0229 D1-4 · R13~R15 · ADR-0228 D1: 개인 에이전트 팀 승격 제안과 연결 처리 결과. 열린 제안은 에이전트당 최대 1건이며 양쪽 자격이 같은 제안에 동의해야만 promoted로 마감한다.';

CREATE TABLE IF NOT EXISTS agent_promotion_decision (
  workspace_id               uuid NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  proposal_id                uuid NOT NULL,
  decision_role              text NOT NULL,
  decided_by_member_id       uuid NOT NULL,
  decision                   text NOT NULL,
  keep_personal_subscription boolean NOT NULL DEFAULT false,
  keep_personal_key          boolean NOT NULL DEFAULT false,
  keep_personal_app          boolean NOT NULL DEFAULT false,
  owner_pays_confirmed       boolean NOT NULL DEFAULT false,
  decided_at                 timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, proposal_id, decision_role),
  CONSTRAINT agent_promotion_decision_role_ck CHECK (
    decision_role IN ('owner', 'workspace_admin')
  ),
  CONSTRAINT agent_promotion_decision_kind_ck CHECK (
    decision IN ('approve', 'reject')
  ),
  CONSTRAINT agent_promotion_decision_owner_only_keep_ck CHECK (
    decision_role = 'owner'
    OR (
      NOT keep_personal_subscription
      AND NOT keep_personal_key
      AND NOT keep_personal_app
      AND NOT owner_pays_confirmed
    )
  ),
  CONSTRAINT agent_promotion_decision_owner_pays_ck CHECK (
    NOT (keep_personal_subscription OR keep_personal_key OR keep_personal_app)
    OR (decision = 'approve' AND owner_pays_confirmed)
  ),
  CONSTRAINT agent_promotion_decision_proposal_fk
    FOREIGN KEY (workspace_id, proposal_id) REFERENCES agent_promotion_proposal (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_promotion_decision_actor_fk
    FOREIGN KEY (workspace_id, decided_by_member_id) REFERENCES member (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS agent_promotion_decision_actor_idx
  ON agent_promotion_decision (workspace_id, decided_by_member_id);

COMMENT ON TABLE agent_promotion_decision IS
  '#7756 ADR-0229 R14 · R15: 같은 승격 제안에 대한 주인(owner)과 공간 관리자(workspace_admin) 각각의 결정 기록. 유일한 관리자가 주인이면 두 자격의 행을 각각 남긴다.';

CREATE OR REPLACE FUNCTION agent_promotion_proposal_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'new agent_promotion_proposal must start pending (#7756)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.agent_member_id IS DISTINCT FROM OLD.agent_member_id
     OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id
     OR NEW.proposed_by_member_id IS DISTINCT FROM OLD.proposed_by_member_id
     OR NEW.proposed_role IS DISTINCT FROM OLD.proposed_role
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'agent_promotion_proposal identity columns are immutable (#7756)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'settled agent_promotion_proposal is immutable (#7756)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status = 'promoted' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.agent_promotion_decision d
       WHERE d.workspace_id = NEW.workspace_id
         AND d.proposal_id = NEW.id
         AND d.decision_role = 'owner'
         AND d.decision = 'approve'
    ) OR NOT EXISTS (
      SELECT 1 FROM public.agent_promotion_decision d
       WHERE d.workspace_id = NEW.workspace_id
         AND d.proposal_id = NEW.id
         AND d.decision_role = 'workspace_admin'
         AND d.decision = 'approve'
    ) THEN
      RAISE EXCEPTION 'agent_promotion_proposal cannot promote without both owner and workspace_admin approvals on the same proposal (#7756)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.retained_personal_link_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.personal_provider_link l
       WHERE l.id = NEW.retained_personal_link_id
         AND l.workspace_id = NEW.workspace_id
         AND l.owner_member_id = NEW.owner_member_id
         AND l.revoked_at IS NULL
    ) THEN
      RAISE EXCEPTION 'retained_personal_link_id must belong to the agent owner in the same workspace (#7756)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_promotion_proposal_guard_trg ON agent_promotion_proposal;
CREATE TRIGGER agent_promotion_proposal_guard_trg
  BEFORE INSERT OR UPDATE ON agent_promotion_proposal
  FOR EACH ROW EXECUTE FUNCTION agent_promotion_proposal_guard();

CREATE OR REPLACE FUNCTION agent_promotion_decision_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_owner  uuid;
  v_other_actor uuid;
  v_admin_count bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'agent_promotion_decision rows are immutable once recorded (#7756)'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT p.status, p.owner_member_id
    INTO v_status, v_owner
    FROM public.agent_promotion_proposal p
   WHERE p.workspace_id = NEW.workspace_id
     AND p.id = NEW.proposal_id;

  IF v_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'cannot record decision on a closed promotion proposal (#7756)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.decision_role = 'owner' AND NEW.decided_by_member_id IS DISTINCT FROM v_owner THEN
    RAISE EXCEPTION 'owner promotion decision must be recorded by the agent owner (#7756)'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT d.decided_by_member_id
    INTO v_other_actor
    FROM public.agent_promotion_decision d
   WHERE d.workspace_id = NEW.workspace_id
     AND d.proposal_id = NEW.proposal_id
     AND d.decision_role <> NEW.decision_role;

  IF v_other_actor IS NOT NULL AND v_other_actor = NEW.decided_by_member_id THEN
    SELECT count(*)
      INTO v_admin_count
      FROM public.member m
      JOIN public.workspace_membership wm
        ON wm.workspace_id = m.workspace_id
       AND wm.member_id = m.id
     WHERE m.workspace_id = NEW.workspace_id
       AND m.kind = 'human'
       AND m.status = 'active'
       AND m.deleted_at IS NULL
       AND wm.role IN ('owner', 'admin');

    IF v_admin_count <> 1 OR NEW.decided_by_member_id IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'same person may decide both promotion roles only when they are the sole active workspace admin and agent owner (#7756)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS agent_promotion_decision_guard_trg ON agent_promotion_decision;
CREATE TRIGGER agent_promotion_decision_guard_trg
  BEFORE INSERT OR UPDATE ON agent_promotion_decision
  FOR EACH ROW EXECUTE FUNCTION agent_promotion_decision_guard();

ALTER TABLE agent_promotion_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_promotion_proposal FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_promotion_proposal;
CREATE POLICY ws_isolation ON agent_promotion_proposal
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE agent_promotion_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_promotion_decision FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON agent_promotion_decision;
CREATE POLICY ws_isolation ON agent_promotion_decision
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN agent-promotion-lockdown (#7756; ADR-0229 D1-4 · R13~R15 · D3). Identical in
-- 288_agent_promotion.sql, infra/rust/sql/bootstrap_roles.sql, and
-- infra/rust/sql/bootstrap_runtime_roles.sql. Only momo_app writes proposals and decisions
-- (no DELETE); momo_worker reads agent_promotion_proposal to check retained personal key/app
-- boundaries. All other runtime roles and PUBLIC hold zero privileges.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_promotion_proposal', 'agent_promotion_decision'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        WHEN r = 'momo_worker' AND t = 'agent_promotion_proposal' THEN ARRAY['SELECT']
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
-- END agent-promotion-lockdown
