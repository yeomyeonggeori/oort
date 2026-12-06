-- =============================================================================
-- 204_model_vault_envelope.sql — #6456 (ADR-0228 D4 금1 ①)
--
-- 모델 키 새 봉투(형식 2) 저장 칸을 기존 세 표에 가산한다:
--   * provider_link           (039, 설치 전역 기본 팀 키, app.provider_link_admin RLS)
--   * provider_link_chain     (042, 설치 전역 예비 팀 키, app.provider_link_admin RLS)
--   * personal_provider_link  (117, 공간·사람별 종전 개인 배정 키, ws_isolation RLS)
--
-- 불변식:
--   * 기존 옛 형식(형식 1) 행은 DEFAULT 1 / sealed_envelope IS NULL 로 그대로 남고
--     bearer_ciphertext 바이트 변화는 0이다. 첫 새 쓰기 전 이전 바이너리로 되돌려도
--     기존 SELECT 열(bearer_ciphertext 등)만 읽어 옛 행 3종이 그대로 열린다.
--   * 첫 새 쓰기(형식 2 등록·교체·발급) 뒤에는 이전 판으로 되돌리지 않는다:
--     이전 판은 bearer_ciphertext가 NULL인 형식 2 행을 읽지 못하고, 형식 2 행 위에
--     옛 열을 덮어쓰는 갱신도 아래 CHECK 제약(envelope_format <> 1 AND bearer_ciphertext IS NULL)으로
--     거부된다. 새 쓰기를 끄고 두 형식을 모두 아는 호환판까지만 복귀한다(ADR-0228 「되돌리는 법」).
--   * 새 형식(형식 2)은 형식 번호(envelope_format), 본문 세대(envelope_body_generation),
--     포장 세대(envelope_wrap_generation), 마스터 참조(envelope_master_key_ref),
--     봉투 본문(sealed_envelope)을 따로 기록하고 bearer_ciphertext(옛 열)는 NULL로 둔다.
--   * provider_link 는 boolean singleton 이므로 변하지 않는 자격 행 식별자
--     credential_id(uuid)를 가산한다. provider_link_chain 은 기존 id(uuid)를 쓴다
--     (position 은 자격의 신원이 아니다).
--   * provider_link·provider_link_chain 은 설치 소유(workspace_id 없음) 그대로 유지하며
--     세 표 모두 기존 ENABLE + FORCE RLS 정책을 그대로 상속한다(정책 지문 무변경).
--   * schema_v0.sql 및 기존 migration 001..203은 고치지 않는다.
-- =============================================================================

-- ---- 1. provider_link (039, 설치 전역 기본 팀 키) ----------------------------

ALTER TABLE provider_link
  ADD COLUMN credential_id uuid NOT NULL DEFAULT uuidv7(),
  ADD COLUMN provider_format text,
  ADD COLUMN envelope_format smallint NOT NULL DEFAULT 1,
  ADD COLUMN envelope_body_generation integer,
  ADD COLUMN envelope_wrap_generation integer,
  ADD COLUMN envelope_master_key_ref text,
  ADD COLUMN sealed_envelope bytea;

ALTER TABLE provider_link
  ALTER COLUMN bearer_ciphertext DROP NOT NULL;

ALTER TABLE provider_link
  DROP CONSTRAINT provider_link_bearer_ck;

ALTER TABLE provider_link
  ADD CONSTRAINT provider_link_provider_format_ck
    CHECK (provider_format IS NULL OR provider_format IN ('openai', 'anthropic')),
  ADD CONSTRAINT provider_link_envelope_format_ck
    CHECK (envelope_format >= 1),
  ADD CONSTRAINT provider_link_envelope_body_gen_ck
    CHECK (envelope_body_generation IS NULL OR envelope_body_generation >= 1),
  ADD CONSTRAINT provider_link_envelope_wrap_gen_ck
    CHECK (envelope_wrap_generation IS NULL OR envelope_wrap_generation >= 1),
  ADD CONSTRAINT provider_link_envelope_master_ref_ck
    CHECK (
      envelope_master_key_ref IS NULL
      OR (
        length(btrim(envelope_master_key_ref)) BETWEEN 1 AND 128
        AND envelope_master_key_ref = btrim(envelope_master_key_ref)
        AND envelope_master_key_ref !~ '[[:cntrl:]]'
      )
    ),
  ADD CONSTRAINT provider_link_bearer_ck
    CHECK (
      (
        envelope_format = 1
        AND bearer_ciphertext IS NOT NULL
        AND octet_length(bearer_ciphertext) > 0
        AND sealed_envelope IS NULL
        AND envelope_body_generation IS NULL
        AND envelope_wrap_generation IS NULL
        AND envelope_master_key_ref IS NULL
      )
      OR (
        envelope_format <> 1
        AND bearer_ciphertext IS NULL
        AND sealed_envelope IS NOT NULL
        AND octet_length(sealed_envelope) > 0
        AND (
          envelope_format <> 2
          OR (
            envelope_body_generation IS NOT NULL
            AND envelope_wrap_generation IS NOT NULL
            AND envelope_master_key_ref IS NOT NULL
          )
        )
      )
    );

COMMENT ON COLUMN provider_link.credential_id IS
  'ADR-0228 D4 (#6456): 변하지 않는 자격 행 식별자. 봉투 v2 본문·포장 AAD에 묶인다.';
COMMENT ON COLUMN provider_link.provider_format IS
  'ADR-0228 D4 (#6456): 제공자 형식(openai|anthropic). 봉투 v2 AAD의 제공자 축으로 쓰인다.';
COMMENT ON COLUMN provider_link.envelope_format IS
  'ADR-0228 D4 (#6456): 봉투 형식 번호(1=옛 형식 미이전, 2=행 결합 봉투 v2).';
COMMENT ON COLUMN provider_link.envelope_body_generation IS
  'ADR-0228 D4 (#6456): 본문 키·평문 봉인 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN provider_link.envelope_wrap_generation IS
  'ADR-0228 D4 (#6456): 마스터 포장 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN provider_link.envelope_master_key_ref IS
  'ADR-0228 D4 (#6456): 포장에 쓴 마스터 키 참조 이름(비밀 값 아님).';
COMMENT ON COLUMN provider_link.sealed_envelope IS
  'ADR-0228 D4 (#6456): 행에 묶인 AES-256-GCM 봉투 v2 바이트열. 평문·DEK·마스터 없음.';

-- ---- 2. provider_link_chain (042, 설치 전역 예비 팀 키) ----------------------

ALTER TABLE provider_link_chain
  ADD COLUMN provider_format text,
  ADD COLUMN envelope_format smallint NOT NULL DEFAULT 1,
  ADD COLUMN envelope_body_generation integer,
  ADD COLUMN envelope_wrap_generation integer,
  ADD COLUMN envelope_master_key_ref text,
  ADD COLUMN sealed_envelope bytea;

ALTER TABLE provider_link_chain
  ALTER COLUMN bearer_ciphertext DROP NOT NULL;

ALTER TABLE provider_link_chain
  DROP CONSTRAINT provider_link_chain_bearer_ck;

ALTER TABLE provider_link_chain
  ADD CONSTRAINT provider_link_chain_provider_format_ck
    CHECK (provider_format IS NULL OR provider_format IN ('openai', 'anthropic')),
  ADD CONSTRAINT provider_link_chain_envelope_format_ck
    CHECK (envelope_format >= 1),
  ADD CONSTRAINT provider_link_chain_envelope_body_gen_ck
    CHECK (envelope_body_generation IS NULL OR envelope_body_generation >= 1),
  ADD CONSTRAINT provider_link_chain_envelope_wrap_gen_ck
    CHECK (envelope_wrap_generation IS NULL OR envelope_wrap_generation >= 1),
  ADD CONSTRAINT provider_link_chain_envelope_master_ref_ck
    CHECK (
      envelope_master_key_ref IS NULL
      OR (
        length(btrim(envelope_master_key_ref)) BETWEEN 1 AND 128
        AND envelope_master_key_ref = btrim(envelope_master_key_ref)
        AND envelope_master_key_ref !~ '[[:cntrl:]]'
      )
    ),
  ADD CONSTRAINT provider_link_chain_bearer_ck
    CHECK (
      (
        envelope_format = 1
        AND bearer_ciphertext IS NOT NULL
        AND octet_length(bearer_ciphertext) > 0
        AND sealed_envelope IS NULL
        AND envelope_body_generation IS NULL
        AND envelope_wrap_generation IS NULL
        AND envelope_master_key_ref IS NULL
      )
      OR (
        envelope_format <> 1
        AND bearer_ciphertext IS NULL
        AND sealed_envelope IS NOT NULL
        AND octet_length(sealed_envelope) > 0
        AND (
          envelope_format <> 2
          OR (
            envelope_body_generation IS NOT NULL
            AND envelope_wrap_generation IS NOT NULL
            AND envelope_master_key_ref IS NOT NULL
          )
        )
      )
    );

COMMENT ON COLUMN provider_link_chain.provider_format IS
  'ADR-0228 D4 (#6456): 예비 키 제공자 형식(openai|anthropic). 봉투 v2 AAD에 묶인다.';
COMMENT ON COLUMN provider_link_chain.envelope_format IS
  'ADR-0228 D4 (#6456): 봉투 형식 번호(1=옛 형식 미이전, 2=행 결합 봉투 v2).';
COMMENT ON COLUMN provider_link_chain.envelope_body_generation IS
  'ADR-0228 D4 (#6456): 본문 키·평문 봉인 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN provider_link_chain.envelope_wrap_generation IS
  'ADR-0228 D4 (#6456): 마스터 포장 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN provider_link_chain.envelope_master_key_ref IS
  'ADR-0228 D4 (#6456): 포장에 쓴 마스터 키 참조 이름(비밀 값 아님).';
COMMENT ON COLUMN provider_link_chain.sealed_envelope IS
  'ADR-0228 D4 (#6456): 행 id에 묶인 AES-256-GCM 봉투 v2 바이트열(position은 AAD 미포함).';

-- ---- 3. personal_provider_link (117, 공간·사람별 종전 개인 배정 키, FORCE RLS) --

ALTER TABLE personal_provider_link
  ADD COLUMN envelope_format smallint NOT NULL DEFAULT 1,
  ADD COLUMN envelope_body_generation integer,
  ADD COLUMN envelope_wrap_generation integer,
  ADD COLUMN envelope_master_key_ref text,
  ADD COLUMN sealed_envelope bytea;

ALTER TABLE personal_provider_link
  ALTER COLUMN bearer_ciphertext DROP NOT NULL;

ALTER TABLE personal_provider_link
  DROP CONSTRAINT personal_provider_link_bearer_ck;

ALTER TABLE personal_provider_link
  ADD CONSTRAINT personal_provider_link_envelope_format_ck
    CHECK (envelope_format >= 1),
  ADD CONSTRAINT personal_provider_link_envelope_body_gen_ck
    CHECK (envelope_body_generation IS NULL OR envelope_body_generation >= 1),
  ADD CONSTRAINT personal_provider_link_envelope_wrap_gen_ck
    CHECK (envelope_wrap_generation IS NULL OR envelope_wrap_generation >= 1),
  ADD CONSTRAINT personal_provider_link_envelope_master_ref_ck
    CHECK (
      envelope_master_key_ref IS NULL
      OR (
        length(btrim(envelope_master_key_ref)) BETWEEN 1 AND 128
        AND envelope_master_key_ref = btrim(envelope_master_key_ref)
        AND envelope_master_key_ref !~ '[[:cntrl:]]'
      )
    ),
  ADD CONSTRAINT personal_provider_link_bearer_ck
    CHECK (
      (
        envelope_format = 1
        AND bearer_ciphertext IS NOT NULL
        AND octet_length(bearer_ciphertext) > 0
        AND sealed_envelope IS NULL
        AND envelope_body_generation IS NULL
        AND envelope_wrap_generation IS NULL
        AND envelope_master_key_ref IS NULL
      )
      OR (
        envelope_format <> 1
        AND bearer_ciphertext IS NULL
        AND sealed_envelope IS NOT NULL
        AND octet_length(sealed_envelope) > 0
        AND (
          envelope_format <> 2
          OR (
            envelope_body_generation IS NOT NULL
            AND envelope_wrap_generation IS NOT NULL
            AND envelope_master_key_ref IS NOT NULL
          )
        )
      )
    );

COMMENT ON COLUMN personal_provider_link.envelope_format IS
  'ADR-0228 D4 (#6456): 봉투 형식 번호(1=옛 형식 미이전, 2=행·공간·사람 결합 봉투 v2).';
COMMENT ON COLUMN personal_provider_link.envelope_body_generation IS
  'ADR-0228 D4 (#6456): 본문 키·평문 봉인 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN personal_provider_link.envelope_wrap_generation IS
  'ADR-0228 D4 (#6456): 마스터 포장 세대(형식 2 이상에서 >= 1).';
COMMENT ON COLUMN personal_provider_link.envelope_master_key_ref IS
  'ADR-0228 D4 (#6456): 포장에 쓴 마스터 키 참조 이름(비밀 값 아님).';
COMMENT ON COLUMN personal_provider_link.sealed_envelope IS
  'ADR-0228 D4 (#6456): 행·공간·사람·목적지에 묶인 AES-256-GCM 봉투 v2 바이트열.';

-- 117의 단방향 불변 트리거를 새 봉투 열까지 확장(금2 재봉인 도입 전까지 임의 변경 차단;
-- revoked_by -> NULL 허용은 117 그대로 유지).
CREATE OR REPLACE FUNCTION personal_provider_link_immutable()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.owner_member_id IS DISTINCT FROM OLD.owner_member_id
     OR NEW.format IS DISTINCT FROM OLD.format
     OR NEW.base_url IS DISTINCT FROM OLD.base_url
     OR NEW.bearer_ciphertext IS DISTINCT FROM OLD.bearer_ciphertext
     OR NEW.key_fingerprint IS DISTINCT FROM OLD.key_fingerprint
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
     OR NEW.envelope_format IS DISTINCT FROM OLD.envelope_format
     OR NEW.envelope_body_generation IS DISTINCT FROM OLD.envelope_body_generation
     OR NEW.envelope_wrap_generation IS DISTINCT FROM OLD.envelope_wrap_generation
     OR NEW.envelope_master_key_ref IS DISTINCT FROM OLD.envelope_master_key_ref
     OR NEW.sealed_envelope IS DISTINCT FROM OLD.sealed_envelope THEN
    RAISE EXCEPTION 'personal_provider_link key, owner, origin and envelope cannot change; revoke and issue a new key (ADR-0147 / ADR-0228)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL
     AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
          OR (NEW.revoked_by IS DISTINCT FROM OLD.revoked_by AND NEW.revoked_by IS NOT NULL)) THEN
    RAISE EXCEPTION 'personal_provider_link revocation cannot be undone (ADR-0147 증보 2026-10-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
