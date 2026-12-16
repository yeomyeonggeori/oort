-- Live Activity per-device activity token registration & APNs token purpose separation (#7520)
-- =============================================================================
-- live_activity_registration & apns_token_purpose — #7520 (ADR-0204 증보 8, LA-E1)
--
-- 폰에서 사용자가 직접 고른 내 작업 하나만 잠금 화면과 다이내믹 아일랜드에 실시간
-- 표시(iOS Live Activity)하기 위해, 활동별 업데이트 토큰(activity_push_token)을
-- 7축(공간 · 기기 · 세션 · 요청자 · 실행 · 활동 · APNs 환경)에 결속해 저장한다.
--
-- 불변식:
--   * 테넌트 표: workspace_id NOT NULL + RLS ENABLE · FORCE + ws_isolation 정책
--     (NULLIF(current_setting('app.workspace_id', true), '')::uuid).
--   * 소유자 권한 실행 함수 0개, 새 BYPASSRLS 역할 0개, 새 트리거 0개.
--   * 한 폰(workspace_id, device_id)당 활성 행 최대 1개(live_activity_device_active_uniq).
--   * 한 번 ended_at IS NOT NULL로 닫힌 activity_id는 같은 (workspace_id, device_id)에서
--     재사용/부활 불가(live_activity_device_activity_uniq).
--   * 전 테넌트 활성 활동 토큰 유일성(live_activity_token_active_uniq): SHA-256 해시
--     (token_hash, apns_env)에 유일 색인을 걸어 타 공간·타 멤버·타 기기 중복/탈취를
--     차단하고, 유일 충돌 DB 로그(DETAIL)에도 원시 토큰이 남지 않게 한다.
--   * 전 테넌트 일반 알림 vs 활동 토큰 용도 분리(apns_token_purpose):
--     PRIMARY KEY (token_hash, apns_env) + FORCE RLS로 일반 푸시(alert)와 활동
--     토큰(live_activity)의 교차·동시 등록을 타 공간 원문 조회 권한 없이 원자적으로
--     차단한다.
--   * 종료된 행은 activity_push_token = NULL, token_hash = NULL로 즉시 소거하며,
--     활성 행은 non-null hex 토큰과 32바이트 SHA-256 해시 필수.
--   * 역할 잠금(live-activity-registration-lockdown): LA-E1 범위에서는 momo_app만
--     live_activity_registration(SELECT/INSERT/UPDATE/DELETE)과
--     apns_token_purpose(SELECT/INSERT)를 가지며 PUBLIC과 다른 모든 런타임 역할은
--     권한 0이다. (후속 LA-E2에서 momo-notifier 2풀 스위프를 도입할 때 최소 열 SELECT만
--     별도 확장한다.)
--   * schema_v0.sql과 기존 migration은 고치지 않는다. 다시 돌려도 안전하다(멱등).
--
-- LOCK NOTE & ROLLBACK:
--   * live_activity_registration은 기존 표 5곳(workspace · device · member · agent_run ·
--     channel), apns_token_purpose는 1곳(workspace)에 외래 키를 건다. 파일 첫머리에서
--     SET LOCAL lock_timeout = '5s'로 잠금 대기 상한을 묶고, 각 외래 키는 새 빈 표에
--     NOT VALID로 추가한 뒤 즉시 VALIDATE CONSTRAINT 한다(재적용 시 pg_constraint 검사로
--     이미 있으면 건너뛰어 부모 표 SHARE ROW EXCLUSIVE 잠금을 잡지 않는다).
--   * 되돌릴 때는 서버 바이너리를 먼저 이전 판으로 내리고 두 표는 보존한다:
--     MOMO_LIVE_ACTIVITY_ENABLED=false 상태에서도 session_end.rs와 device.rs가 두 표를
--     참조하므로 표를 먼저 DROP하면 안 된다.
-- =============================================================================

DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END $$;

CREATE TABLE IF NOT EXISTS live_activity_registration (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid        NOT NULL,
  device_id           uuid        NOT NULL,
  member_id           uuid        NOT NULL,
  session_id          uuid        NOT NULL,
  run_id              uuid        NOT NULL,
  channel_id          uuid        NOT NULL,
  activity_id         text        NOT NULL
    CHECK (char_length(activity_id) BETWEEN 1 AND 128 AND activity_id !~ '[[:space:][:cntrl:]]'),
  activity_push_token text
    CHECK (
      activity_push_token IS NULL
      OR (char_length(activity_push_token) BETWEEN 16 AND 512 AND activity_push_token ~ '^[0-9a-f]+$')
    ),
  token_hash          bytea
    CHECK (token_hash IS NULL OR octet_length(token_hash) = 32),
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
    (ended_at IS NULL AND end_reason IS NULL AND activity_push_token IS NOT NULL AND token_hash IS NOT NULL)
    OR (ended_at IS NOT NULL AND end_reason IS NOT NULL)
  )
);

COMMENT ON TABLE live_activity_registration IS
  '#7520 ADR-0204 증보 8 LA-E1: 폰 기기별 실시간 표시(Live Activity) 활동 토큰 등록 표. FORCE RLS + 한 폰 활성 1개 부분 유니크 + 닫힌 활동 부활 차단 + 해시 유일 색인.';

-- 기존 표 5곳 외래 키: lock_timeout 상한 아래 NOT VALID 추가 후 즉시 VALIDATE(새 빈 표라 훑을 행 0).
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('live_activity_registration_workspace_fk', 'workspace_id', 'workspace'),
      ('live_activity_registration_device_fk',    'device_id',    'device'),
      ('live_activity_registration_member_fk',    'member_id',    'member'),
      ('live_activity_registration_run_fk',       'run_id',       'agent_run'),
      ('live_activity_registration_channel_fk',   'channel_id',   'channel')
    ) AS v(conname, colname, parent_table)
  LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM pg_constraint
       WHERE conrelid = 'public.live_activity_registration'::regclass
         AND conname = fk.conname
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.live_activity_registration ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I(id) ON DELETE CASCADE NOT VALID',
        fk.conname, fk.colname, fk.parent_table
      );
      EXECUTE format(
        'ALTER TABLE public.live_activity_registration VALIDATE CONSTRAINT %I',
        fk.conname
      );
    END IF;
  END LOOP;
END $$;

-- 한 폰당 활성 Live Activity 최대 1개 강제.
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_device_active_uniq
  ON live_activity_registration (workspace_id, device_id)
  WHERE ended_at IS NULL;

-- 같은 기기 · 활동 ID의 회전 매칭 및 닫힌 구 활동 부활 차단.
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_device_activity_uniq
  ON live_activity_registration (workspace_id, device_id, activity_id);

-- 전 테넌트 활성 활동 토큰 유일성(SHA-256 해시 기준 — DB 유일 충돌 로그에도 원문 비노출).
CREATE UNIQUE INDEX IF NOT EXISTS live_activity_token_active_uniq
  ON live_activity_registration (token_hash, apns_env)
  WHERE token_hash IS NOT NULL AND ended_at IS NULL;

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

-- 전 테넌트 APNs 토큰 용도 분리 표: 일반 알림(alert)과 Live Activity(live_activity) 토큰 혼용을
-- 타 공간 원문 조회 권한 없이 원자적으로 차단한다(PRIMARY KEY는 SHA-256 해시 + 환경).
CREATE TABLE IF NOT EXISTS apns_token_purpose (
  workspace_id uuid        NOT NULL,
  token_hash   bytea       NOT NULL CHECK (octet_length(token_hash) = 32),
  apns_env     push_env    NOT NULL,
  purpose      text        NOT NULL CHECK (purpose IN ('alert', 'live_activity')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (token_hash, apns_env)
);

COMMENT ON TABLE apns_token_purpose IS
  '#7520 ADR-0204 증보 8 LA-E1: 일반 알림(alert)과 활동(live_activity) APNs 토큰의 전 테넌트 원자적 용도 분리 표. SHA-256 해시만 저장하며 FORCE RLS로 타 공간 비가시.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'public.apns_token_purpose'::regclass
       AND conname = 'apns_token_purpose_workspace_fk'
  ) THEN
    ALTER TABLE public.apns_token_purpose
      ADD CONSTRAINT apns_token_purpose_workspace_fk
      FOREIGN KEY (workspace_id) REFERENCES public.workspace(id) ON DELETE CASCADE NOT VALID;
    ALTER TABLE public.apns_token_purpose
      VALIDATE CONSTRAINT apns_token_purpose_workspace_fk;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS apns_token_purpose_workspace_idx
  ON apns_token_purpose (workspace_id);

ALTER TABLE apns_token_purpose ENABLE ROW LEVEL SECURITY;
ALTER TABLE apns_token_purpose FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ws_isolation ON apns_token_purpose;
CREATE POLICY ws_isolation ON apns_token_purpose
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- 기존 push_token 행을 일반 알림(alert) 용도로 멱등 적재.
INSERT INTO apns_token_purpose (workspace_id, token_hash, apns_env, purpose)
SELECT workspace_id, sha256(convert_to(lower(apns_token), 'UTF8')), env, 'alert'
  FROM push_token
ON CONFLICT (token_hash, apns_env) DO NOTHING;

-- BEGIN live-activity-registration-lockdown (#7520; ADR-0204 증보 8 LA2-1 · LA2-2).
-- Identical in the live_activity_registration migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql;
-- tests compare the text between the markers.
-- momo_app (RLS-bound API role) holds SELECT/INSERT/UPDATE/DELETE on
-- live_activity_registration and SELECT/INSERT on apns_token_purpose. PUBLIC and
-- every other runtime role hold zero privileges in LA-E1. Idempotent and order-proof.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['live_activity_registration', 'apns_token_purpose'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier',
      'momo_platform_admin', 'momo_helper_read', 'momo_memory',
      'momo_key_ledger_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' AND t = 'live_activity_registration'
          THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN r = 'momo_app' AND t = 'apns_token_purpose'
          THEN ARRAY['SELECT', 'INSERT']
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
-- END live-activity-registration-lockdown
