-- 모델 금고 새 봉투(형식 2) 전환 이력을 행 생존 여부와 분리해 단조 기록하는 설치 전역 표를 추가해요 (#7759, ADR-0228 D4).
--
-- 불변식:
--   * 팀 기본·예비 키가 v2로 등록된 뒤 DELETE로 회수되어 세 표의 비레거시 행이 0건이 되어도,
--     전환 이력 행(id = true)이 남아 스위치 끄기 뒤 등록·갱신 보류(503 model_vault_write_held)를
--     유지해요.
--   * 테넌트 데이터가 없는 설치 전역 단조 스위치 표이며, RLS 대신 역할 권한으로 잠가요:
--     momo_worker만 SELECT/INSERT를 보유하고(UPDATE/DELETE/TRUNCATE 0), momo_app 및 기타 모든
--     런타임 역할과 PUBLIC은 권한 0이에요. momo-db의 NON_TENANT_TABLES에 등록해요.

CREATE TABLE IF NOT EXISTS public.model_vault_cutover_state (
  id                  boolean     PRIMARY KEY DEFAULT true,
  first_v2_written_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_vault_cutover_state_singleton_ck CHECK (id = true)
);

COMMENT ON TABLE public.model_vault_cutover_state IS
  'ADR-0228 D4 (#7759): installation-wide monotonic latch recording that at least one non-legacy model vault envelope was written (no tenant data; momo_worker SELECT/INSERT only).';

-- 이미 비레거시 봉투가 존재하는 설치는 마이그레이션 시점에 전환 이력을 채워요.
INSERT INTO public.model_vault_cutover_state (id)
SELECT true
 WHERE EXISTS (SELECT 1 FROM public.provider_link WHERE envelope_format <> 1)
    OR EXISTS (SELECT 1 FROM public.provider_link_chain WHERE envelope_format <> 1)
    OR EXISTS (SELECT 1 FROM public.personal_provider_link WHERE envelope_format <> 1)
ON CONFLICT (id) DO NOTHING;

-- BEGIN model-vault-cutover-state-lockdown (#7759, ADR-0228 D4).
DO $$
DECLARE
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.model_vault_cutover_state') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.model_vault_cutover_state FROM PUBLIC;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('public', 'public.model_vault_cutover_state', p) THEN
      RAISE EXCEPTION 'PUBLIC must not hold % on model_vault_cutover_state', p;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory', 'momo_key_ledger_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_worker' THEN ARRAY['SELECT', 'INSERT']
      ELSE ARRAY[]::text[]
    END;
    EXECUTE format('REVOKE ALL ON TABLE public.model_vault_cutover_state FROM %I', r);
    IF cardinality(allowed) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE public.model_vault_cutover_state TO %I', array_to_string(allowed, ', '), r);
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.model_vault_cutover_state', p) IS DISTINCT FROM (p = ANY (allowed)) THEN
        RAISE EXCEPTION 'role % must % % on model_vault_cutover_state',
          r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END model-vault-cutover-state-lockdown
