-- =============================================================================
-- 194_message_ref.sql — #6184 (ADR-0226 D1 · D2 · D3, Accepted 2026-12-01)
--
-- 왜
--   에이전트가 run 에 묶여 요청받은 자리 밖에 올린 글에, 서버가 「어느 요청에서 · 누구 요청으로」를 적는다.
--   에이전트는 이 값을 꾸밀 수 없다(D3). 이 파일은 그 기록을 둘 표 하나를 더한다.
--
-- 무엇
--   message_ref  글에 딸린 참조 줄. 줄 하나 = 역할 · 종류 · 대상 id.
--     role   'origin'(출처 — 서버만 적는다) | 'mention'(에이전트가 고르는 참조 — 다음 걸음, 지금은 쓰는 코드가 없다)
--     kind   'message' | 'channel' (닫힌 목록. 다른 종류는 뒤 칸이 migration 으로 더한다)
--     target_id                대상 글 또는 대화의 id
--     run_id                   출처 줄에만: 그 글을 올린 run
--     on_behalf_of_member_id   출처 줄에만: 대신한 사람(뿌리 run 의 값)
--   이름 · 발췌 · 대상의 시각 · 채널 이름을 담는 칸은 없다. 글자를 담는 칸은 role · kind(닫힌 낱말)뿐이다(I1 ①).
--
-- 규칙을 DB가 쥐는 곳(앱 코드가 틀려도 지켜지는 것)
--   * 글 하나에 출처 줄은 많아야 하나: 출처는 순서 0 하나뿐이고 (글, 순서)가 유일하다.
--   * 글 하나의 줄 수 상한: 순서는 0..5 — 출처 1 + 고른 참조 5(D10).
--   * 출처 줄은 run 과 대신한 사람을 반드시 갖고, 고른 참조 줄은 둘 다 갖지 않는다.
--   * 대신한 사람은 사람만: 작업 원장의 판정 함수(work_item_member_is_human, 187)를 그대로 쓴다.
--   * 글 · 대상 · run · 대신한 사람은 같은 워크스페이스: (workspace_id, …) 외래 키. 대상은 종류마다 계산 열로
--     message 또는 channel 을 가리킨다 — 외래 키 검사는 RLS 를 지나지 않으므로 읽는 주체의 제한 정책과 무관하게
--     「같은 워크스페이스에 있는가」만 본다.
--   * 덧붙이기만: 아래 message-ref-lockdown — momo_app 은 SELECT · INSERT 뿐(고치기 · 지우기 없음).
--
-- 외래 키와 연쇄
--   글 · run · 워크스페이스가 지워지면 줄도 지워진다(ON DELETE CASCADE — 연쇄는 표 주인 권한으로 돈다). 글은 지금
--   지워지지 않고(지운 글은 상태만 바뀐다) 줄은 남되 어디에도 실리지 않는다(D2).
--
-- RLS
--   ENABLE + FORCE + ws_isolation(158 · 189 · 192 와 같은 꼴). 쓰기는 비우회 역할 momo_app 이 그 워크스페이스로 묶은
--   tx(SET LOCAL app.workspace_id)에서만 한다. 새 BYPASSRLS 쓰기 길은 없다.
--
-- 바뀌지 않는 것
--   message · agent_run 의 칸과 트리거. message.run_id 의 뜻(D2 — 출처는 이 표의 run_id 에만 적는다).
--   schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

CREATE TABLE message_ref (
  workspace_id            uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id                      uuid NOT NULL DEFAULT uuidv7(),
  message_id              uuid NOT NULL,
  ordinal                 smallint NOT NULL,
  role                    text NOT NULL CHECK (role IN ('origin', 'mention')),
  kind                    text NOT NULL CHECK (kind IN ('message', 'channel')),
  target_id               uuid NOT NULL,
  target_message_id       uuid GENERATED ALWAYS AS (CASE WHEN kind = 'message' THEN target_id END) STORED,
  target_channel_id       uuid GENERATED ALWAYS AS (CASE WHEN kind = 'channel' THEN target_id END) STORED,
  run_id                  uuid,
  on_behalf_of_member_id  uuid,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT message_ref_ordinal_uq UNIQUE (workspace_id, message_id, ordinal),
  CONSTRAINT message_ref_ordinal_ck CHECK (ordinal BETWEEN 0 AND 5),
  CONSTRAINT message_ref_origin_ordinal_ck CHECK ((role = 'origin') = (ordinal = 0)),
  CONSTRAINT message_ref_origin_facts_ck CHECK (
    (role = 'origin' AND run_id IS NOT NULL AND on_behalf_of_member_id IS NOT NULL)
    OR (role <> 'origin' AND run_id IS NULL AND on_behalf_of_member_id IS NULL)),
  CONSTRAINT message_ref_message_fk FOREIGN KEY (workspace_id, message_id)
    REFERENCES message (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT message_ref_target_message_fk FOREIGN KEY (workspace_id, target_message_id)
    REFERENCES message (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT message_ref_target_channel_fk FOREIGN KEY (workspace_id, target_channel_id)
    REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT message_ref_run_fk FOREIGN KEY (workspace_id, run_id)
    REFERENCES agent_run (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT message_ref_on_behalf_of_fk FOREIGN KEY (workspace_id, on_behalf_of_member_id)
    REFERENCES member (workspace_id, id)
);

COMMENT ON TABLE message_ref IS
  '#6184 (ADR-0226 D1/D2): structured references a message carries. role origin = written only by the server from a sealed lease handle (the run that posted it and the person its root run acts for); role mention = an agent-chosen reference (a later step). No name, excerpt or time of the target. Append-only: momo_app holds SELECT and INSERT alone.';

-- run 하나가 출처를 단 글 수를 같은 tx 안에서 센다(D10). 「보낸 곳」 카드(다음 걸음)도 run 에서 거꾸로 읽는다.
CREATE INDEX message_ref_run_idx ON message_ref (workspace_id, run_id) WHERE run_id IS NOT NULL;
CREATE INDEX message_ref_target_message_idx ON message_ref (workspace_id, target_message_id)
  WHERE target_message_id IS NOT NULL;
CREATE INDEX message_ref_target_channel_idx ON message_ref (workspace_id, target_channel_id)
  WHERE target_channel_id IS NOT NULL;

-- 출처 줄의 대신한 사람은 사람만(작업 원장과 같은 판정 함수).
CREATE FUNCTION message_ref_on_behalf_of_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.on_behalf_of_member_id IS NOT NULL
     AND NOT public.work_item_member_is_human(NEW.workspace_id, NEW.on_behalf_of_member_id) THEN
    RAISE EXCEPTION 'message_ref on-behalf-of must be a human member of the workspace (ADR-0226 D2)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER message_ref_on_behalf_of_guard
  BEFORE INSERT ON message_ref
  FOR EACH ROW EXECUTE FUNCTION message_ref_on_behalf_of_guard();

ALTER TABLE message_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_ref FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON message_ref
  USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid);

-- BEGIN message-ref-lockdown (#6184; ADR-0226 D2). Identical in the message_ref migration, bootstrap_roles.sql and
-- bootstrap_runtime_roles.sql; tests compare the text between the markers. A row of message_ref is a server-written
-- fact ("this message was posted by a run a person asked for") and the BYPASSRLS roles skip RLS, so table privileges
-- are what keeps a forged, edited or deleted row away from a role with no business touching one. Rows are append-only
-- (ADR-0226 D2): only the api writes them, inside the Agent Port send transaction, and reads them — momo_app holds
-- SELECT and INSERT, no UPDATE and no DELETE. Nobody else holds anything — not the worker, relay, notifier,
-- platform_admin, nor the two roles the worker may SET ROLE to (the helper's read role and momo_memory; named because
-- a membership granted WITH INHERIT FALSE is invisible to has_table_privilege). A cascade from message, agent_run or
-- workspace runs as the table owner and is not affected. Idempotent and order-proof (a pass before the table or the
-- roles exist finishes what it can, the pass after lands the rest), and it fails loudly if the result is not what is
-- written here.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['message_ref'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']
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
-- END message-ref-lockdown
