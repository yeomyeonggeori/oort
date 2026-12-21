-- 신호의 현재 상태를 원글과 따로 담는 테넌트 표 (#7082)
-- =============================================================================
-- server/Migrations/*_signal_state.sql — #7082 (ADR-0235 D1 「신호 상태 표」 · D5 단계와 상태)
--
-- 바깥에서 들어온 신호의 글(message)은 한 번 쓰면 바뀌지 않는다. 바뀌는 값(상태 · 집은
-- 에이전트 · 이어진 업무 · PR 번호)은 글에 덮어쓰지 않고 이 표에 둔다.
--
-- 불변식:
--   * 한 행 = 한 신호: 기본 키 (workspace_id, signal_id), 한 원글에 신호 상태 하나.
--   * 원글 · 담당 에이전트 · 업무는 workspace_id를 포함한 복합 외래 키로만 잇는다.
--   * 상태는 ADR-0235 D5의 11개 값만 받는다. FORCE RLS + ws_isolation 정책 하나.
--   * 기존 표의 행을 옮기거나 고치지 않는다(DML 0). 새 역할 · GRANT · BYPASSRLS 0개.
--   * signal-state-lockdown: BYPASSRLS 실행 역할(relay · worker · notifier · platform_admin)과
--     SET ROLE 대상(helper_read · memory) · PUBLIC의 표 권한을 모두 회수한다. momo_app은 기본 권한
--     그대로(회수만, 새 GRANT 없음). 같은 블록이 bootstrap 파일 둘에도 있다(나중에 도는 ALL TABLES
--     GRANT가 되돌리지 않게).
--   * 행 만들기(수신) · 상태 전환은 이 파일의 몫이 아니다.
-- =============================================================================

CREATE TABLE signal_state (
  workspace_id     uuid        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  signal_id        uuid        NOT NULL,
  message_id       uuid        NOT NULL,
  status           text        NOT NULL DEFAULT 'received',
  agent_member_id  uuid,
  work_item_id     uuid,
  pr_number        integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, signal_id),
  CONSTRAINT signal_state_message_uniq UNIQUE (workspace_id, message_id),
  CONSTRAINT signal_state_status_ck CHECK (status IN (
    'received', 'triaging', 'work_opened', 'working', 'pr_opened', 'awaiting_merge',
    'resolved', 'dismissed', 'handed_off', 'paused', 'failed'
  )),
  CONSTRAINT signal_state_pr_number_ck CHECK (pr_number IS NULL OR pr_number > 0),
  CONSTRAINT signal_state_message_fkey FOREIGN KEY (workspace_id, message_id)
    REFERENCES message (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT signal_state_agent_fkey FOREIGN KEY (workspace_id, agent_member_id)
    REFERENCES member (workspace_id, id) ON DELETE SET NULL (agent_member_id),
  CONSTRAINT signal_state_work_item_fkey FOREIGN KEY (workspace_id, work_item_id)
    REFERENCES work_item (workspace_id, id) ON DELETE SET NULL (work_item_id)
);

COMMENT ON TABLE signal_state IS
  '#7082 (ADR-0235 D1/D5): mutable state of an inbound signal, kept apart from its immutable message. One row per (workspace_id, signal_id), workspace-keyed composite FKs to message, member and work_item. FORCE RLS + ws_isolation.';

ALTER TABLE signal_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE signal_state FORCE ROW LEVEL SECURITY;
-- NULLIF: a connection whose earlier transaction bound the tenant reads the setting back as ''
-- afterwards; that must mean "no tenant, no rows", not a uuid cast error.
CREATE POLICY ws_isolation ON signal_state
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- BEGIN signal-state-lockdown (#7082; ADR-0235 D1). Identical in the signal_state migration,
-- infra/rust/sql/bootstrap_roles.sql and infra/rust/sql/bootstrap_runtime_roles.sql; tests compare the
-- text between the markers. signal_state is tenant data and the BYPASSRLS runtime roles skip RLS, so
-- only their table privileges keep them from reading or writing it (no BYPASSRLS write path beyond the
-- existing exceptions). momo_app (NOBYPASSRLS, FORCE RLS) keeps what the ALL TABLES grant and the
-- default privileges give it: this block only revokes. Every other runtime role and PUBLIC hold nothing.
-- A cascade from workspace, message, member or work_item runs as the table owner and is not affected.
-- Idempotent and order-proof, and it fails loudly if a revoked role still holds a privilege.
DO $$
DECLARE
  r text;
  p text;
BEGIN
  IF to_regclass('public.signal_state') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.signal_state FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON TABLE public.signal_state FROM %I', r);
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.signal_state', p) THEN
        RAISE EXCEPTION 'role % must not hold % on signal_state', r, p;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END signal-state-lockdown
