-- Live Activity per-device activity token registration (#7520)
-- =============================================================================
-- live_activity_registration — #7520 (ADR-0204 증보 8, LA-E1)
--
-- 폰에서 사용자가 직접 고른 내 작업 하나만 잠금 화면과 다이내믹 아일랜드에 실시간
-- 표시(iOS Live Activity)하기 위해, 활동별 업데이트 토큰(activity_push_token)을
-- 7축(공간 · 기기 · 세션 · 요청자 · 실행 · 활동 · APNs 환경)에 결속해 저장한다.
--
-- 불변식:
--   * 테넌트 표: workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation 정책
--     (NULLIF(current_setting('app.workspace_id', true), '')::uuid).
--   * 소유자 권한 실행 함수 0개, 새 BYPASSRLS 역할 0개.
--   * 한 폰(workspace_id, device_id)당 활성 행 최대 1개(live_activity_device_active_uniq).
--   * 한 번 ended_at IS NOT NULL로 닫힌 activity_id는 같은 (workspace_id, device_id)에서
--     재사용/부활 불가(live_activity_device_activity_uniq).
--   * 전 테넌트 활성 활동 토큰 유일성(live_activity_token_active_uniq): 타 공간·타 멤버·
--     타 기기의 활성 토큰 탈취/중복 등록 차단.
--   * 종료된 행은 activity_push_token = NULL 소거 가능하며, 활성 행은 non-null hex 토큰 필수.
--   * 역할 잠금(live-activity-registration-lockdown): LA-E1 범위에서는 momo_app만
--     SELECT/INSERT/UPDATE/DELETE를 가지며 PUBLIC과 다른 모든 런타임 역할은 권한 0이다.
--     (후속 LA-E2에서 momo-notifier 2풀 스위프를 도입할 때 최소 열 SELECT만 별도 확장한다.)
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
-- =============================================================================

CREATE TABLE IF NOT EXISTS live_activity_registration (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  device_id           uuid        NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  member_id           uuid        NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  session_id          uuid        NOT NULL,
  run_id              uuid        NOT NULL REFERENCES agent_run(id) ON DELETE CASCADE,
  channel_id          uuid        NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  activity_id         text        NOT NULL
    CHECK (char_length(activity_id) BETWEEN 1 AND 128 AND activity_id !~ '[[:space:][:cntrl:]]'),
  activity_push_token text
    CHECK (
      activity_push_token IS NULL
      OR (char_length(activity_push_token) BETWEEN 16 AND 512 AND activity_push_token ~ '^[0-9a-f]+$')
    ),
  token_suffix        text        NOT NULL
    CHECK (char_length(token_suffix) = 8 AND token_suffix ~ '^[0-9a-f]{8}$'),
  apns_env            push_env    NOT NULL,
  apns_topic          text        NOT NULL
    CHECK (char_length(apns_topic) BETWEEN 1 AND 256 AND apns_topic !~ '[[:space:][:cntrl:]]'),
  selected_at         timestamptz NOT NULL DEFAULT now(),
  last_confirmed_at   timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  ended_at            timestamptz,
  end_reason          text
    CHECK (
      end_reason IS NULL
      OR end_reason IN (
        'run_finished',
        'stopped_by_user',
        'replaced',
        'session_ended',
        'permission_revoked',
        'device_revoked',
        'ttl_expired',
        'apns_invalidated'
      )
    ),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CHECK (expires_at > selected_at),
  CHECK (
    (ended_at IS NULL AND end_reason IS NULL AND activity_push_token IS NOT NULL)
    OR (ended_at IS NOT NULL AND end_reason IS NOT NULL)
  )
);

COMMENT ON TABLE live_activity_registration IS
  '#7520 ADR-0204 증보 8 LA-E1: 폰 기기별 실시간 표시(Live Activity) 활동 토큰 등록 표. FORCE RLS + 한 폰 활성 1개 부분 유니크 + 닫힌 활동 부활 차단.';

-- 한 폰당 활성 Live Activity 최대 1개 강제.
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_device_active_uniq
  ON live_activity_registration (workspace_id, device_id)
  WHERE ended_at IS NULL;

-- 같은 기기 · 활동 ID의 회전 매칭 및 닫힌 구 활동 부활 차단.
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_device_activity_uniq
  ON live_activity_registration (workspace_id, device_id, activity_id);

-- 전 테넌트 활성 활동 토큰 유일성(타 공간/타 멤버/타 기기 중복/탈취 등록 차단).
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_token_active_uniq
  ON live_activity_registration (activity_push_token, apns_env)
  WHERE activity_push_token IS NOT NULL AND ended_at IS NULL;

-- 멤버당 활성 상한 정리 및 세션/채널/실행 권한 회수 조회 색인.
CREATE INDEX IF NOT EXISTS live_activity_member_active_idx
  ON live_activity_registration (workspace_id, member_id, selected_at ASC, id ASC)
  WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS live_activity_session_active_idx
  ON live_activity_registration (workspace_id, member_id, session_id)
  WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS live_activity_channel_active_idx
  ON live_activity_registration (workspace_id, channel_id, member_id)
  WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS live_activity_run_active_idx
  ON live_activity_registration (workspace_id, run_id)
  WHERE ended_at IS NULL;

-- 종료 행 7일 물리 삭제 스위프(LA-E2)용 색인.
CREATE INDEX IF NOT EXISTS live_activity_ended_retention_idx
  ON live_activity_registration (ended_at, workspace_id)
  WHERE ended_at IS NOT NULL;

ALTER TABLE live_activity_registration ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_activity_registration FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON live_activity_registration;
CREATE POLICY ws_isolation ON live_activity_registration
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN live-activity-registration-lockdown (#7520; ADR-0204 증보 8 LA2-1 · LA2-2).
-- Identical in the live_activity_registration migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE/DELETE. PUBLIC and every
-- other runtime role hold zero privileges in LA-E1. Idempotent and order-proof.
DO $$
DECLARE
  t CONSTANT text := 'live_activity_registration';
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
      WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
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
-- END live-activity-registration-lockdown
