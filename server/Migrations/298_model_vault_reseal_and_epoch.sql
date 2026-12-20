-- =============================================================================
-- 298_model_vault_reseal_and_epoch.sql — #7793 (ADR-0228 D4 금2 · 재봉인 · 복원 대조)
--
-- 1. provider_link / provider_link_chain 의 vault_status_format 생성 열이
--    유효한 형식 2 봉투를 2로 판정하도록 확장해요(momo_app 은 여전히 봉인 바이트
--    열에 SELECT 권한이 없고 생성된 판정 숫자만 읽어요).
-- 2. personal_provider_link_immutable 트리거에 momo_worker 전용 단방향 재봉인
--    경로(app.model_vault_reseal = 'on')를 열어요:
--      * 활성 행(OLD.revoked_at IS NULL AND NEW.revoked_at IS NULL)에서만 허용
--      * 소유자·공간·제공자 형식·목적지·발급 시각은 불변 유지
--      * 형식 1 → 형식 2 또는 형식 2 세대 증가만 허용(2 → 1 형식 내리기 차단)
--      * 회수 행 변경과 회수 되돌리기는 계속 차단
-- 3. 설치 전역 변경 번호 표 public.model_vault_change_epoch 를 추가해요.
--    DB 밖 보호 영역의 변경 번호·최신 회수 장부와 대조해 과거 사본 복원 시
--    맞추기 전 외부 호출·진단을 0회로 막아요(테넌트 데이터 없음, momo_worker만
--    SELECT/INSERT/UPDATE 보유, momo_app 및 PUBLIC 권한 0).
-- =============================================================================

-- ---- 1. vault_status_format 확장 (형식 1=1, 형식 2=2, 알 수 없는 형식=0) ----
-- 30  = 1(ver) + 12(nonce) + 16(tag) + 1(min ct)
-- 101 = 11(fixed prefix) + 1(min ref) + 12(wrap nonce) + 48(wrapped dek) + 12(body nonce) + 17(min body ct)

ALTER TABLE public.provider_link DROP COLUMN IF EXISTS vault_status_format;
ALTER TABLE public.provider_link ADD COLUMN vault_status_format smallint
  GENERATED ALWAYS AS (CASE
    WHEN envelope_format = 1
     AND bearer_ciphertext IS NOT NULL
     AND octet_length(bearer_ciphertext) >= 30
     AND get_byte(bearer_ciphertext, 0) = 1
      THEN 1
    WHEN envelope_format = 2
     AND sealed_envelope IS NOT NULL
     AND octet_length(sealed_envelope) >= 101
     AND get_byte(sealed_envelope, 0) = 2
     AND envelope_body_generation IS NOT NULL
     AND envelope_body_generation >= 1
     AND envelope_wrap_generation IS NOT NULL
     AND envelope_wrap_generation >= 1
     AND envelope_master_key_ref IS NOT NULL
      THEN 2
    ELSE 0
  END) STORED;

ALTER TABLE public.provider_link_chain DROP COLUMN IF EXISTS vault_status_format;
ALTER TABLE public.provider_link_chain ADD COLUMN vault_status_format smallint
  GENERATED ALWAYS AS (CASE
    WHEN envelope_format = 1
     AND bearer_ciphertext IS NOT NULL
     AND octet_length(bearer_ciphertext) >= 30
     AND get_byte(bearer_ciphertext, 0) = 1
      THEN 1
    WHEN envelope_format = 2
     AND sealed_envelope IS NOT NULL
     AND octet_length(sealed_envelope) >= 101
     AND get_byte(sealed_envelope, 0) = 2
     AND envelope_body_generation IS NOT NULL
     AND envelope_body_generation >= 1
     AND envelope_wrap_generation IS NOT NULL
     AND envelope_wrap_generation >= 1
     AND envelope_master_key_ref IS NOT NULL
      THEN 2
    ELSE 0
  END) STORED;

-- 기존 DB에 마이그레이션만 적용해도 momo_app 의 메타데이터 열 권한을 유지해요.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app') THEN
    GRANT SELECT (vault_status_format) ON TABLE public.provider_link TO momo_app;
    GRANT SELECT (vault_status_format) ON TABLE public.provider_link_chain TO momo_app;
  END IF;
END $$;

-- ---- 2. personal_provider_link 단방향 재봉인 허용 (momo_worker 전용) ----------

CREATE OR REPLACE FUNCTION personal_provider_link_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  envelope_changed boolean;
  forward_reseal boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id
     OR NEW.format IS DISTINCT FROM OLD.format
     OR NEW.base_url IS DISTINCT FROM OLD.base_url
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
    RAISE EXCEPTION 'personal_provider_link key, owner, origin and issued_at cannot change; revoke and issue a new key (ADR-0147 / ADR-0228)'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.revoked_at IS NOT NULL
     AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
          OR (NEW.revoked_by IS DISTINCT FROM OLD.revoked_by AND NEW.revoked_by IS NOT NULL)) THEN
    RAISE EXCEPTION 'personal_provider_link revocation cannot be undone (ADR-0147 증보 2026-10-03)'
      USING ERRCODE = 'check_violation';
  END IF;

  envelope_changed :=
       NEW.bearer_ciphertext IS DISTINCT FROM OLD.bearer_ciphertext
    OR NEW.key_fingerprint IS DISTINCT FROM OLD.key_fingerprint
    OR NEW.envelope_format IS DISTINCT FROM OLD.envelope_format
    OR NEW.envelope_body_generation IS DISTINCT FROM OLD.envelope_body_generation
    OR NEW.envelope_wrap_generation IS DISTINCT FROM OLD.envelope_wrap_generation
    OR NEW.envelope_master_key_ref IS DISTINCT FROM OLD.envelope_master_key_ref
    OR NEW.sealed_envelope IS DISTINCT FROM OLD.sealed_envelope;

  IF envelope_changed THEN
    forward_reseal :=
      current_user = 'momo_worker'
      AND current_setting('app.model_vault_reseal', true) = 'on'
      AND OLD.revoked_at IS NULL
      AND NEW.revoked_at IS NULL
      AND NEW.envelope_format = 2
      AND NEW.bearer_ciphertext IS NULL
      AND NEW.sealed_envelope IS NOT NULL
      AND (
        OLD.envelope_format = 1
        OR (
          OLD.envelope_format = 2
          AND (
            NEW.envelope_wrap_generation > OLD.envelope_wrap_generation
            OR NEW.envelope_body_generation > OLD.envelope_body_generation
          )
        )
      );
    IF NOT forward_reseal THEN
      RAISE EXCEPTION 'personal_provider_link key, owner, origin and envelope cannot change; revoke and issue a new key (ADR-0147 / ADR-0228)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- ---- 3. 설치 전역 모델 금고 변경 번호·회수 대조 표 ----------------------------

CREATE TABLE IF NOT EXISTS public.model_vault_change_epoch (
  id                     boolean     PRIMARY KEY DEFAULT true,
  change_epoch           bigint      NOT NULL DEFAULT 0,
  last_revocation_digest text        NOT NULL DEFAULT '',
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_vault_change_epoch_singleton_ck CHECK (id = true),
  CONSTRAINT model_vault_change_epoch_nonneg_ck CHECK (change_epoch >= 0)
);

COMMENT ON TABLE public.model_vault_change_epoch IS
  'ADR-0228 D4 (#7793): installation-wide monotonic model vault change epoch and revocation digest checked against the DB-external ledger on calls/probes/restore (no tenant data; momo_worker SELECT/INSERT/UPDATE only).';

-- BEGIN model-vault-change-epoch-lockdown (#7793, ADR-0228 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.model_vault_change_epoch') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.model_vault_change_epoch FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.model_vault_change_epoch', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on model_vault_change_epoch', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.model_vault_change_epoch FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.model_vault_change_epoch TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.model_vault_change_epoch', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on model_vault_change_epoch',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-vault-change-epoch-lockdown
