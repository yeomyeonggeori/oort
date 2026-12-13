-- 옛 OAuth 링크(ADR-0147)의 가린 종류를 담을 수 있게 provider_link의 종류 CHECK를 넓힌다 (#7248)
-- 넓히기만 하므로 기존 행은 모두 통과한다. 예비 키(provider_link_chain)는 OAuth를 담지 않아 그대로 둔다.
ALTER TABLE provider_link DROP CONSTRAINT provider_link_bearer_kind_ck;
ALTER TABLE provider_link
  ADD CONSTRAINT provider_link_bearer_kind_ck
    CHECK (bearer_kind IS NULL OR bearer_kind IN ('bearer', 'anthropic-key', 'oauth-openai'));
COMMENT ON COLUMN provider_link.bearer_kind IS
  '#7235 · #7248 ADR-0228 D4: 봉인 · 채우기 때 담당이 기록한 자격 종류(bearer|anthropic-key|oauth-openai). NULL = 가린 상태 없는 행.';
