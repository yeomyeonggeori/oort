-- 공간별 팀 제공자 키 원장 표(금고 v2 행 결합 · 청구 조직 · 허용 모델 · 단가표 판 · 세 용도 플래그)와 역할·열 잠금 (#7794 · 발1, ADR-0228 D3·D4)
-- =============================================================================
-- 불변식:
--   * 설치 전역 키(provider_link · provider_link_chain)와 완전히 분리된 공간 소유 테넌트 표예요.
--   * 모든 행은 workspace_id NOT NULL + ENABLE/FORCE ROW LEVEL SECURITY + ws_isolation 정책을 가져요.
--   * 모든 키는 봉투 v2(envelope_format >= 2, sealed_envelope NOT NULL)로만 봉인하며,
--     목적지(base_url)는 공개 HTTPS(^https://)만 허용하고 등록 뒤 변경할 수 없어요(회수 후 재등록).
--   * 회수(revoked_at)는 단방향 불변이에요(한 번 회수되면 되살리거나 enabled=true로 바꿀 수 없어요).
--   * 세 용도 플래그(use_team_agent_reply · use_automated_work · use_voice_transcription)는
--     기본 true로 시작하고 키별로 독립 전환할 수 있어요.
--   * 전 테넌트 폴링용 BYPASSRLS momo_worker는 이 표의 직접 권한이 0이에요.
--     워커 금고·조회는 NOLOGIN NOSUPERUSER NOBYPASSRLS 역할 momo_workspace_key_worker로
--     SET LOCAL ROLE + SET LOCAL app.workspace_id 거래 안에서만 SELECT/INSERT를 수행해요(UPDATE/DELETE 0).
--     momo_app은 비비밀 메타데이터 열의 SELECT와 변경 가능 비비밀 열의 UPDATE만 가지며
--     sealed_envelope 열 권한과 INSERT/DELETE 권한은 0이에요. 새 BYPASSRLS 역할 · SECURITY DEFINER 0개.
--   * schema_v0.sql과 기존 migration은 고치지 않아요.
-- =============================================================================

-- 최소 권한 워커 금고 역할(NOLOGIN NOSUPERUSER NOBYPASSRLS, FORCE RLS 적용).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    CREATE ROLE momo_workspace_key_worker
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

ALTER ROLE momo_workspace_key_worker
  WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

CREATE TABLE IF NOT EXISTS public.workspace_provider_link (
  id                       uuid        PRIMARY KEY DEFAULT uuidv7(),
  workspace_id             uuid        NOT NULL REFERENCES public.workspace (id) ON DELETE CASCADE,
  slot_kind                text        NOT NULL,
  position                 integer     NOT NULL,
  provider                 text        NOT NULL,
  provider_format          text        NOT NULL,
  base_url                 text        NOT NULL,
  is_direct_url            boolean     NOT NULL DEFAULT false,
  billing_org              text        NOT NULL,
  allowed_models           text[]      NOT NULL DEFAULT '{}'::text[],
  pricing_version          text,
  key_source               text        NOT NULL DEFAULT 'workspace_team',
  use_team_agent_reply     boolean     NOT NULL DEFAULT true,
  use_automated_work       boolean     NOT NULL DEFAULT true,
  use_voice_transcription  boolean     NOT NULL DEFAULT true,
  enabled                  boolean     NOT NULL DEFAULT true,
  envelope_format          smallint    NOT NULL DEFAULT 2,
  envelope_body_generation integer     NOT NULL,
  envelope_wrap_generation integer     NOT NULL,
  envelope_master_key_ref  text        NOT NULL,
  sealed_envelope          bytea       NOT NULL,
  bearer_kind              text        NOT NULL,
  bearer_last4             text,
  bearer_unsafe            boolean     NOT NULL DEFAULT false,
  revision                 integer     NOT NULL DEFAULT 1,
  idempotency_key          text,
  created_by               uuid,
  updated_by               uuid,
  revoked_by               uuid,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  revoked_at               timestamptz,
  CONSTRAINT workspace_provider_link_ws_id_uk UNIQUE (workspace_id, id),
  CONSTRAINT workspace_provider_link_slot_kind_ck
    CHECK (slot_kind IN ('primary', 'fallback')),
  CONSTRAINT workspace_provider_link_position_ck
    CHECK (
      (slot_kind = 'primary' AND position = 0)
      OR (slot_kind = 'fallback' AND position BETWEEN 1 AND 8)
    ),
  CONSTRAINT workspace_provider_link_provider_ck
    CHECK (provider IN ('openai', 'anthropic', 'xai', 'google', 'openrouter', 'custom')),
  CONSTRAINT workspace_provider_link_provider_format_ck
    CHECK (provider_format IN ('openai', 'anthropic')),
  CONSTRAINT workspace_provider_link_base_url_ck
    CHECK (
      length(btrim(base_url)) BETWEEN 1 AND 2048
      AND base_url = btrim(base_url)
      AND base_url ~ '^https://'
      AND base_url !~ '[[:cntrl:][:space:]]'
    ),
  CONSTRAINT workspace_provider_link_billing_org_ck
    CHECK (
      length(btrim(billing_org)) BETWEEN 1 AND 120
      AND billing_org = lower(btrim(billing_org))
      AND billing_org !~ '[[:cntrl:]]'
    ),
  CONSTRAINT workspace_provider_link_pricing_version_ck
    CHECK (
      pricing_version IS NULL
      OR (
        length(btrim(pricing_version)) BETWEEN 1 AND 64
        AND pricing_version = btrim(pricing_version)
        AND pricing_version !~ '[[:cntrl:]]'
      )
    ),
  CONSTRAINT workspace_provider_link_key_source_ck
    CHECK (key_source = 'workspace_team'),
  CONSTRAINT workspace_provider_link_envelope_format_ck
    CHECK (envelope_format >= 2),
  CONSTRAINT workspace_provider_link_envelope_body_gen_ck
    CHECK (envelope_body_generation >= 1),
  CONSTRAINT workspace_provider_link_envelope_wrap_gen_ck
    CHECK (envelope_wrap_generation >= 1),
  CONSTRAINT workspace_provider_link_envelope_master_ref_ck
    CHECK (
      length(btrim(envelope_master_key_ref)) BETWEEN 1 AND 128
      AND envelope_master_key_ref = btrim(envelope_master_key_ref)
      AND envelope_master_key_ref !~ '[[:cntrl:]]'
    ),
  CONSTRAINT workspace_provider_link_sealed_envelope_ck
    CHECK (octet_length(sealed_envelope) > 0),
  CONSTRAINT workspace_provider_link_bearer_kind_ck
    CHECK (bearer_kind IN ('bearer', 'anthropic-key')),
  CONSTRAINT workspace_provider_link_bearer_last4_ck
    CHECK (bearer_last4 IS NULL OR char_length(bearer_last4) BETWEEN 1 AND 4),
  CONSTRAINT workspace_provider_link_revision_ck
    CHECK (revision >= 1),
  CONSTRAINT workspace_provider_link_idempotency_key_ck
    CHECK (
      idempotency_key IS NULL
      OR (
        length(btrim(idempotency_key)) BETWEEN 1 AND 128
        AND idempotency_key = btrim(idempotency_key)
        AND idempotency_key !~ '[[:cntrl:]]'
      )
    ),
  CONSTRAINT workspace_provider_link_revoked_disabled_ck
    CHECK (revoked_at IS NULL OR enabled = false),
  CONSTRAINT workspace_provider_link_created_by_fk
    FOREIGN KEY (workspace_id, created_by) REFERENCES public.member (workspace_id, id),
  CONSTRAINT workspace_provider_link_updated_by_fk
    FOREIGN KEY (workspace_id, updated_by) REFERENCES public.member (workspace_id, id),
  CONSTRAINT workspace_provider_link_revoked_by_fk
    FOREIGN KEY (workspace_id, revoked_by) REFERENCES public.member (workspace_id, id)
);

COMMENT ON TABLE public.workspace_provider_link IS
  'ADR-0228 D3/D4 발1 (#7794): workspace-scoped team provider keys (distinct from installation provider_link). Row-bound v2 sealed envelopes, billing org, allowed models, rate card version, and per-key usage switches under FORCE RLS.';

-- 같은 공간 · 같은 제공자 안에서 활성 슬롯(기본 0, 예비 1..8)은 하나뿐이에요.
CREATE UNIQUE INDEX IF NOT EXISTS workspace_provider_link_active_slot_uq
  ON public.workspace_provider_link (workspace_id, provider, position)
  WHERE revoked_at IS NULL;

-- 같은 공간 · 같은 멱등 키의 동시 등록은 한 번만 효력을 가져요.
CREATE UNIQUE INDEX IF NOT EXISTS workspace_provider_link_idem_uq
  ON public.workspace_provider_link (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS workspace_provider_link_ws_active_idx
  ON public.workspace_provider_link (workspace_id, provider, position)
  WHERE revoked_at IS NULL AND enabled = true;

-- 불변 열(공간·식별자·슬롯 종류·제공자·목적지·직접 주소 여부·출처·멱등 키)과 단방향 회수 가드.
CREATE OR REPLACE FUNCTION public.workspace_provider_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.slot_kind IS DISTINCT FROM OLD.slot_kind
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_format IS DISTINCT FROM OLD.provider_format
     OR NEW.base_url IS DISTINCT FROM OLD.base_url
     OR NEW.is_direct_url IS DISTINCT FROM OLD.is_direct_url
     OR NEW.key_source IS DISTINCT FROM OLD.key_source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'workspace_provider_link immutable identity/destination fields cannot be changed (#7794)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'workspace_provider_link revocation is monotonic and cannot be modified (#7794)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.revoked_at IS NOT NULL AND NEW.enabled IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'revoked workspace_provider_link must set enabled = false (#7794)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.revision < OLD.revision THEN
    RAISE EXCEPTION 'workspace_provider_link revision must be monotonic (#7794)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS workspace_provider_link_guard_trg ON public.workspace_provider_link;
CREATE TRIGGER workspace_provider_link_guard_trg
  BEFORE UPDATE ON public.workspace_provider_link
  FOR EACH ROW EXECUTE FUNCTION public.workspace_provider_link_guard();

ALTER TABLE public.workspace_provider_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_provider_link FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON public.workspace_provider_link;
CREATE POLICY ws_isolation ON public.workspace_provider_link
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN workspace-provider-link-lockdown (#7794, ADR-0228 D3/D4 발1). Identical in
-- 306_workspace_team_provider_link.sql, infra/rust/sql/bootstrap_roles.sql,
-- infra/rust/sql/bootstrap_runtime_roles.sql, and infra/rust/sql/roles/{dev,runtime}/bootstrap.sql.in.
-- BYPASSRLS momo_worker holds zero privileges on workspace_provider_link; worker vault writes and
-- reads drop via `SET LOCAL ROLE momo_workspace_key_worker` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS,
-- INHERIT FALSE, SET TRUE) inside a tenant transaction under FORCE RLS.
-- momo_workspace_key_worker holds table-level SELECT/INSERT on workspace_provider_link (no UPDATE,
-- no DELETE) plus narrow column-level SELECT on workspace_membership/member, column-level INSERT
-- and SELECT(id) on audit_log, and SELECT on model_pricing (all under FORCE RLS).
-- momo_app holds column-level SELECT on non-secret metadata and column-level UPDATE on mutable
-- non-secret columns under FORCE RLS (zero sealed_envelope privilege, zero INSERT/DELETE).
-- All other runtime roles and PUBLIC hold zero privileges. Zero new BYPASSRLS roles.
DO $$
DECLARE
  r text;
  p text;
  t text;
  rel regclass;
  sel_cols text;
  upd_cols text;
  allowed text[];
BEGIN
  rel := to_regclass('public.workspace_provider_link');
  IF rel IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must exist when workspace_provider_link exists';
  END IF;
  IF (SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'momo_workspace_key_worker') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;

  GRANT USAGE ON SCHEMA public TO momo_workspace_key_worker;
  REVOKE CREATE ON SCHEMA public FROM momo_workspace_key_worker;
  IF has_schema_privilege('momo_workspace_key_worker', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must not hold CREATE on schema public';
  END IF;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_notifier', 'momo_platform_admin',
    'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      EXECUTE format('REVOKE momo_workspace_key_worker FROM %I', r);
    END IF;
    IF pg_has_role(r, 'momo_workspace_key_worker', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of momo_workspace_key_worker', r;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_worker') THEN
    GRANT momo_workspace_key_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
    IF pg_has_role('momo_worker', 'momo_workspace_key_worker', 'USAGE') THEN
      RAISE EXCEPTION 'momo_worker must hold momo_workspace_key_worker with INHERIT FALSE (SET only)';
    END IF;
  END IF;

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO sel_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'id', 'workspace_id', 'slot_kind', 'position', 'provider', 'provider_format',
       'base_url', 'is_direct_url', 'billing_org', 'allowed_models', 'pricing_version',
       'key_source', 'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'envelope_format', 'envelope_body_generation', 'envelope_wrap_generation',
       'envelope_master_key_ref', 'bearer_kind', 'bearer_last4', 'bearer_unsafe',
       'revision', 'idempotency_key', 'created_by', 'updated_by', 'revoked_by',
       'created_at', 'updated_at', 'revoked_at'
     );

  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO upd_cols
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND attname IN (
       'position', 'billing_org', 'allowed_models', 'pricing_version',
       'use_team_agent_reply', 'use_automated_work', 'use_voice_transcription',
       'enabled', 'revision', 'updated_by', 'updated_at', 'revoked_by', 'revoked_at'
     );

  REVOKE ALL ON TABLE public.workspace_provider_link FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.workspace_provider_link', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on workspace_provider_link', p;
    END IF;
  END LOOP;

  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker', 'momo_workspace_key_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.workspace_provider_link FROM %I', r);
    allowed := CASE
      WHEN r = 'momo_workspace_key_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.workspace_provider_link TO %I', array_to_string(allowed, ', '), r);
    END IF;
    IF r = 'momo_app' THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.workspace_provider_link TO momo_app', sel_cols);
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_app', upd_cols);
    END IF;

    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.workspace_provider_link', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % table-level % on workspace_provider_link',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;

    IF has_column_privilege(r, rel, 'sealed_envelope', 'SELECT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope SELECT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'INSERT') IS DISTINCT FROM (r = 'momo_workspace_key_worker') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope INSERT for % on workspace_provider_link', r;
    END IF;
    IF has_column_privilege(r, rel, 'sealed_envelope', 'UPDATE') THEN
      RAISE EXCEPTION 'unexpected sealed_envelope UPDATE for % on workspace_provider_link', r;
    END IF;
  END LOOP;

  REVOKE ALL ON TABLE public.workspace_membership, public.member, public.audit_log, public.model_pricing
    FROM momo_workspace_key_worker;
  GRANT SELECT (workspace_id, member_id, role)
    ON TABLE public.workspace_membership TO momo_workspace_key_worker;
  GRANT SELECT (id, workspace_id, kind, status, deleted_at)
    ON TABLE public.member TO momo_workspace_key_worker;
  GRANT INSERT (
    workspace_id, actor_member_id, subject_member_id, action,
    target_type, target_id, via_token_id, run_id, detail
  ) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT (id) ON TABLE public.audit_log TO momo_workspace_key_worker;
  GRANT SELECT ON TABLE public.model_pricing TO momo_workspace_key_worker;

  FOREACH t IN ARRAY ARRAY['workspace_membership', 'member', 'audit_log', 'model_pricing'] LOOP
    FOREACH p IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('momo_workspace_key_worker', 'public.' || t, p) THEN
        RAISE EXCEPTION 'momo_workspace_key_worker must not hold % on %', p, t;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.audit_log'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> 'id'
       AND has_column_privilege('momo_workspace_key_worker', a.attrelid, a.attnum, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'momo_workspace_key_worker must hold SELECT only on audit_log(id)';
  END IF;
END $$;
-- END workspace-provider-link-lockdown
