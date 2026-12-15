-- hosted team quick-add preview token one-time consumption ledger (#7505)
-- =============================================================================
-- hosted_quick_add_preview_consumption — #7505 (ADR-0162 증보 17 QA2 §4 · QA3 §2)
--
-- 이미 연결한 팀 에이전트를 일감 없이 한 채널에 추가할 때 서버가 발급한 1회용
-- `previewToken`의 `jti`를 승인 성공 트랜잭션 안에서 소비 기록해, 5분 수명 안의
-- 재전송(예: 승인 -> 채널 제거 -> 같은 표지 재제출)을 서버 재기동 · 다중 인스턴스
-- 환경에서도 DB 수준으로 차단한다.
--
-- 불변식:
--   * 테넌트 표: workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation 정책
--     (NULLIF(current_setting('app.workspace_id', true), '')::uuid).
--   * 소유자 권한 실행 함수 0개, 새 BYPASSRLS 역할 0개.
--   * 소비된 행은 불변(UPDATE 거절 트리거)이며, 만료 시각 전에는 DELETE도 거절해
--     살아 있는 jti가 삭제되어 다시 쓰이는 길을 막는다(만료 행 정리만 허용).
--   * 역할 잠금(hosted-quick-add-preview-lockdown): momo_app만 SELECT/INSERT/DELETE
--     최소 권한을 가지며 PUBLIC과 다른 모든 런타임 역할은 권한 0이다.
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS hosted_quick_add_preview_consumption (
  workspace_id  uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  jti           uuid        NOT NULL,
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, jti)
);

COMMENT ON TABLE hosted_quick_add_preview_consumption IS
  '#7505 ADR-0162 증보 17 QA2 §4: 팀 에이전트 채널 빠른 추가 1회용 previewToken jti 소비 원장. FORCE RLS + momo_app 최소 권한(SELECT/INSERT/DELETE, 미만료 행 DELETE 차단 트리거).';

CREATE INDEX IF NOT EXISTS hosted_quick_add_preview_consumption_expires_idx
  ON hosted_quick_add_preview_consumption (workspace_id, expires_at);

CREATE OR REPLACE FUNCTION hosted_quick_add_preview_consumption_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'hosted_quick_add_preview_consumption rows are immutable once consumed (#7505)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.expires_at >= now() THEN
      RAISE EXCEPTION 'cannot delete unexpired hosted_quick_add_preview_consumption jti (#7505)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS hosted_quick_add_preview_consumption_guard_trg
  ON hosted_quick_add_preview_consumption;
CREATE TRIGGER hosted_quick_add_preview_consumption_guard_trg
  BEFORE UPDATE OR DELETE ON hosted_quick_add_preview_consumption
  FOR EACH ROW EXECUTE FUNCTION hosted_quick_add_preview_consumption_guard();

ALTER TABLE hosted_quick_add_preview_consumption ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted_quick_add_preview_consumption FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON hosted_quick_add_preview_consumption;
CREATE POLICY ws_isolation ON hosted_quick_add_preview_consumption
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN hosted-quick-add-preview-lockdown (#7505; ADR-0162 증보 17 QA2 §4 · QA3 §2).
-- Identical in the hosted_quick_add_preview_consumption migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/DELETE (unexpired DELETE refused by
-- trigger). PUBLIC and every other runtime role hold zero privileges. Idempotent and order-proof.
DO $$
DECLARE
  t CONSTANT text := 'hosted_quick_add_preview_consumption';
  r text;
  p text;
  allowed text[];
BEGIN
  IF to_regclass('public.' || t) IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
    'momo_platform_admin', 'momo_helper_read', 'momo_memory',
    'momo_key_ledger_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    allowed := CASE
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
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
END $$;
-- END hosted-quick-add-preview-lockdown
