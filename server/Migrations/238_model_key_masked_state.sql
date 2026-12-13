-- 팀 키 읽기 응답이 봉투를 열지 않게, 봉인할 때 가린 상태(끝 네 글자 · 종류 · 자리 표시 여부)를 함께 저장할 칸 (#7235)
-- =============================================================================
-- server/Migrations/*_model_key_masked_state.sql — #7235 (ADR-0228 D4 금1 ②-2a)
--
-- 팀 기본 키(provider_link)와 예비 키(provider_link_chain)의 읽기 응답은 지금까지 API가 봉투를
-- 열어 끝 네 글자를 만들었다. 이 migration은 봉인 담당(momo-agent-worker)이 봉인할 때 이미 아는
-- 가린 상태를 저장할 칸 셋을 두 표에 더한다. API의 읽기 응답은 이 칸만 읽는다.
--
-- 불변식:
--   * bearer_kind IS NULL = 가린 상태가 기록되지 않은 옛 행. 읽기 응답은 「확인 필요」이고 열지 않는다.
--   * bearer_last4는 1..4자(가린 끝자리만). 8자 미만 키는 끝자리를 남기지 않는다(NULL).
--   * bearer_kind가 NULL이면 bearer_last4 · bearer_unsafe도 NULL이다(가린 상태는 한 묶음으로만 쓰인다).
--   * 두 표 모두 설치 소유(workspace_id 없음) 그대로이고, 기존 ENABLE + FORCE RLS 정책
--     (app.provider_link_admin GUC)을 그대로 상속한다. 새 정책 · 새 역할 · 새 권한 0개.
--     실행 역할의 열 권한은 bootstrap_*.sql의 ALL TABLES 부여가 그대로 덮는다.
--   * 비밀 값은 0이다: 평문 · 암호문 · 지문 · 마스터는 이 칸에 들어가지 않는다.
--   * schema_v0.sql과 기존 migration은 고치지 않는다.
-- =============================================================================

ALTER TABLE provider_link
  ADD COLUMN bearer_kind text,
  ADD COLUMN bearer_last4 text,
  ADD COLUMN bearer_unsafe boolean;

ALTER TABLE provider_link
  ADD CONSTRAINT provider_link_bearer_kind_ck
    CHECK (bearer_kind IS NULL OR bearer_kind IN ('bearer', 'anthropic-key')),
  ADD CONSTRAINT provider_link_bearer_last4_ck
    CHECK (bearer_last4 IS NULL OR char_length(bearer_last4) BETWEEN 1 AND 4),
  ADD CONSTRAINT provider_link_bearer_mask_whole_ck
    CHECK (bearer_kind IS NOT NULL OR (bearer_last4 IS NULL AND bearer_unsafe IS NULL));

COMMENT ON COLUMN provider_link.bearer_kind IS
  '#7235 ADR-0228 D4: 봉인할 때 담당이 기록한 자격 종류(bearer|anthropic-key). NULL = 가린 상태 없는 옛 행.';
COMMENT ON COLUMN provider_link.bearer_last4 IS
  '#7235 ADR-0228 D4: 봉인할 때 담당이 기록한 가린 끝 네 글자(8자 미만 키는 NULL). 비밀 아님.';
COMMENT ON COLUMN provider_link.bearer_unsafe IS
  '#7235 ADR-0228 D4: 봉인할 때 담당이 판정한 자리 표시 키 여부. 비밀 아님.';

ALTER TABLE provider_link_chain
  ADD COLUMN bearer_kind text,
  ADD COLUMN bearer_last4 text,
  ADD COLUMN bearer_unsafe boolean;

ALTER TABLE provider_link_chain
  ADD CONSTRAINT provider_link_chain_bearer_kind_ck
    CHECK (bearer_kind IS NULL OR bearer_kind IN ('bearer', 'anthropic-key')),
  ADD CONSTRAINT provider_link_chain_bearer_last4_ck
    CHECK (bearer_last4 IS NULL OR char_length(bearer_last4) BETWEEN 1 AND 4),
  ADD CONSTRAINT provider_link_chain_bearer_mask_whole_ck
    CHECK (bearer_kind IS NOT NULL OR (bearer_last4 IS NULL AND bearer_unsafe IS NULL));

COMMENT ON COLUMN provider_link_chain.bearer_kind IS
  '#7235 ADR-0228 D4: 봉인할 때 담당이 기록한 자격 종류. NULL = 가린 상태 없는 옛 행.';
COMMENT ON COLUMN provider_link_chain.bearer_last4 IS
  '#7235 ADR-0228 D4: 봉인할 때 담당이 기록한 가린 끝 네 글자(8자 미만 키는 NULL). 비밀 아님.';
COMMENT ON COLUMN provider_link_chain.bearer_unsafe IS
  '#7235 ADR-0228 D4: 자리 표시 키 여부(예비 칸은 판정하지 않아 NULL일 수 있음). 비밀 아님.';
