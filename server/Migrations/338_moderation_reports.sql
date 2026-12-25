-- 신고와 처리함의 표 넷, 신고를 받고 비우는 함수, 옛 이모티콘 신고 옮기기 (#8175, ADR-0241 5절의 ①).
--
-- 불변식:
--   * 신고한 사람의 번호는 moderation_reporter에만 있어요. 사건 · 사본 · 감사 · 오류 글에는 적지 않아요.
--   * 누가 사건을 보는지는 정책이 정해요: 지금 활성인 사람 소유자 · 관리자이고, hidden_from에 없고, only_for가 있으면 그 안의
--     사람이에요. 요청자 값이 비면 0줄이에요. 서버의 검사가 빠져도 얽힌 사람에게는 0줄이에요.
--   * momo_app은 네 표를 읽기만 해요. 넣고 고치고 지우는 것은 아래 정의자 함수뿐이에요. hidden_from과 only_for는 momo_app도 못
--     읽어요. 이름을 가린 사건에서 hidden_from에 빠진 관리자가 있으면 그 사람이 신고한 사람이라서예요.
--   * 함수는 공간 값이 비거나 다르면 0줄이 아니라 오류예요. 모든 공간을 보는 것은 due_cases 하나이고 번호만 돌려줘요.
--   * 앞 신고가 있었는지에 따라, 신고한 사람이 받는 답과 그 사람에게 보이는 줄이 달라지지 않아요(place_report).
--   * 이름을 가린 신고에서는, 누가 신고했는지에 따라 볼 사람에게 보이는 줄이 달라지지 않아요. 그래서 신고마다 사건이 따로예요.
--   * schema_v0.sql과 지난 migration은 고치지 않아요.
--
-- 잠그는 차례: 이모티콘 목록(expression_catalog) → 신고한 사람 → 대상 → 사건 줄 → 신고한 사람들의 줄. 이모티콘을 되살리거나 지우는 쪽도
-- 목록을 먼저 잠가야 신고하기와 서로 기다리지 않아요.

SET LOCAL lock_timeout = '5s';
-- 정책을 우회하지 못하는 역할로 돌면 조용히 0줄을 옮기는 대신 오류로 멈춰요 (151번과 같아요).
SET LOCAL row_security = off;

-- 앞 판의 서버가 이모티콘을 신고받고 있으면 끝나기를 기다려요. 목록부터 잠가요. 앞 판도 이모티콘을 바꿀 때 이모티콘의 줄보다 목록을 먼저
-- 잠가서, 새로 온 신고는 여기서 기다릴 것을 쥐지 않은 채 목록 앞에서 기다려요. 옛 표만 잠그면, 이모티콘의 줄을 쥔 채 옛 표에 넣으려는
-- 신고와 그 줄을 가리키는 사건을 만들려는 9번이 서로 기다려요. 아래 외래 키가 expression을 잠그기 전에 잡아요.
-- MOVE LOCK START
LOCK TABLE public.expression_catalog IN EXCLUSIVE MODE;
LOCK TABLE public.expression_report IN SHARE ROW EXCLUSIVE MODE;
-- MOVE LOCK END

-- ---- 1. 쌓인 감사 ---------------------------------------------------------------------------------------
-- 이모티콘을 숨긴 것은 신고뿐이라, 이 줄의 행위자가 곧 신고한 사람이에요. 행위자는 두 열(actor · subject)에 똑같이 적혀 있어요.
-- 표를 통째로 훑으니, 아래 외래 키가 message와 member를 잠그기 전에 해요.
-- AUDIT SCRUB START
UPDATE public.audit_log
   SET actor_member_id = NULL, subject_member_id = NULL, via_token_id = NULL, ip_addr = NULL
 WHERE action = 'expression.hidden'
   AND num_nonnulls(actor_member_id, subject_member_id, via_token_id, ip_addr) > 0;
-- AUDIT SCRUB END

-- ---- 2. 표 넷 -------------------------------------------------------------------------------------------
CREATE TABLE public.moderation_case (
  -- 무작위 번호예요. 사이가 빈 것으로 안 보이는 사건이 있는지 알 수 없어요.
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  message_id    uuid,
  member_id     uuid,
  expression_id uuid,
  target_id     uuid GENERATED ALWAYS AS (coalesce(message_id, member_id, expression_id)) STORED,
  hidden_from   uuid[] NOT NULL,
  only_for      uuid[],
  names_shown   boolean NOT NULL,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  remind_at     timestamptz,
  closed_at     timestamptz,
  outcome       text,
  closed_by     uuid,
  purged_at     timestamptz,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES public.message (workspace_id, id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES public.member (workspace_id, id),
  FOREIGN KEY (workspace_id, expression_id) REFERENCES public.expression (workspace_id, id),
  FOREIGN KEY (workspace_id, closed_by) REFERENCES public.member (workspace_id, id),
  CONSTRAINT moderation_case_target_ck CHECK (num_nonnulls(message_id, member_id, expression_id) = 1),
  -- 볼 사람이 없으면 사건을 열지 않으니 빈 명단은 없어요.
  CONSTRAINT moderation_case_only_for_ck CHECK (only_for IS NULL OR cardinality(only_for) > 0),
  CONSTRAINT moderation_case_outcome_ck CHECK (outcome IN (
    'kept', 'message_deleted', 'member_removed', 'message_deleted_member_removed',
    'expression_restored', 'expression_deleted', 'account_erased', 'expired'
  )),
  -- 끝난 사건에는 결과가 꼭 있고, 서버가 닫은 둘에만 사람이 없어요.
  CONSTRAINT moderation_case_closed_ck CHECK (
    (closed_at IS NULL) = (outcome IS NULL)
    AND (closed_by IS NOT NULL) = (outcome IS NOT NULL AND outcome NOT IN ('account_erased', 'expired'))
  ),
  CONSTRAINT moderation_case_remind_ck CHECK (remind_at IS NULL OR closed_at IS NULL),
  CONSTRAINT moderation_case_purged_ck CHECK (purged_at IS NULL OR closed_at IS NOT NULL)
);
-- 이름을 보여도 되는 사건은, 대상과 두 명단이 모두 같으면 열린 것이 하나예요. 안 굳힌 것끼리도 같은 것으로 봐요(NULLS NOT DISTINCT).
-- 이름을 가린 사건은 신고마다 하나라서 여기에 안 들어가요(place_report의 「잇기」).
-- 명단은 해시로 넣어요. btree 한 줄에는 번호가 160개쯤밖에 안 들어가서, 관리자가 많은 공간의 신고가 저장되지 않아요.
CREATE UNIQUE INDEX moderation_case_open_uq ON public.moderation_case
  (workspace_id, target_id, hash_array_extended(hidden_from, 0), hash_array_extended(only_for, 0))
  NULLS NOT DISTINCT WHERE closed_at IS NULL AND names_shown;
CREATE INDEX moderation_case_target_idx ON public.moderation_case (workspace_id, target_id);
CREATE INDEX moderation_case_unpurged_idx ON public.moderation_case (workspace_id, opened_at) WHERE purged_at IS NULL;
CREATE INDEX moderation_case_remind_idx ON public.moderation_case (remind_at) WHERE remind_at IS NOT NULL;

CREATE TABLE public.moderation_report (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  case_id         uuid NOT NULL,
  reason          text NOT NULL,
  note            text,
  reported_at     timestamptz NOT NULL,
  -- 여기부터 신고한 때의 사본이에요. 이름은 글쓴이 · 신고된 멤버 · 이모티콘의 것이에요.
  subject_name    text NOT NULL,
  message_type    text,
  body            text,
  card_words      text[] NOT NULL DEFAULT '{}',
  edited          boolean NOT NULL DEFAULT false,
  -- 베끼지 않고 쥐어요. 이 줄이 있는 동안 두 청소가 그 파일을 지우지 않아요(holds_file).
  attachment_ids  uuid[] NOT NULL DEFAULT '{}',
  avatar_media_id uuid REFERENCES public.member_avatar_media(id) ON DELETE SET NULL,
  -- 지우거나 바꾸면 바로 없어지는 그림은 베껴요. 이모티콘의 그림은 바뀌지 않아서 한 사건에 한 번만 담아요.
  image           bytea,
  image_mime      text,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, case_id) REFERENCES public.moderation_case (workspace_id, id),
  CONSTRAINT moderation_report_reason_ck CHECK (reason IN (
    'harassment', 'sexual', 'spam', 'violence', 'privacy', 'copyright', 'face', 'other'
  )),
  CONSTRAINT moderation_report_note_ck CHECK (char_length(note) BETWEEN 1 AND 500),
  CONSTRAINT moderation_report_image_ck CHECK ((image IS NULL) = (image_mime IS NULL))
);
CREATE INDEX moderation_report_case_idx ON public.moderation_report (workspace_id, case_id);
CREATE INDEX moderation_report_avatar_idx ON public.moderation_report (avatar_media_id) WHERE avatar_media_id IS NOT NULL;

CREATE TABLE public.moderation_reporter (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  -- workspace_membership이 아니라 member를 가리켜서, 공간을 떠나도 남아요. 계정을 지울 때 그 사람이 적은 한 줄을 이 줄로 찾아요.
  reporter_id     uuid NOT NULL,
  message_id      uuid,
  member_id       uuid,
  expression_id   uuid,
  target_id       uuid GENERATED ALWAYS AS (coalesce(message_id, member_id, expression_id)) STORED,
  -- 겨눈 사람(글쓴이나 신고된 멤버). 한 사람을 겨눈 신고를 하루 다섯까지만 받으려고 세요. 이모티콘이면 비어요.
  aimed_member_id uuid,
  state           text NOT NULL,
  reported_at     timestamptz NOT NULL,
  report_id       uuid,
  FOREIGN KEY (workspace_id, reporter_id) REFERENCES public.member (workspace_id, id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES public.message (workspace_id, id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES public.member (workspace_id, id),
  FOREIGN KEY (workspace_id, expression_id) REFERENCES public.expression (workspace_id, id),
  FOREIGN KEY (workspace_id, aimed_member_id) REFERENCES public.member (workspace_id, id),
  FOREIGN KEY (workspace_id, report_id) REFERENCES public.moderation_report (workspace_id, id) ON DELETE SET NULL (report_id),
  CONSTRAINT moderation_reporter_target_ck CHECK (num_nonnulls(message_id, member_id, expression_id) = 1),
  CONSTRAINT moderation_reporter_state_ck CHECK (state IN ('received', 'handled', 'no_viewer', 'expired'))
);
-- 한 사람이 한 대상에 열어 둔 줄은 하나예요.
CREATE UNIQUE INDEX moderation_reporter_live_uq ON public.moderation_reporter (workspace_id, reporter_id, target_id)
  WHERE state IN ('received', 'no_viewer');
CREATE INDEX moderation_reporter_day_idx ON public.moderation_reporter (workspace_id, reporter_id, reported_at);
CREATE INDEX moderation_reporter_report_idx ON public.moderation_reporter (workspace_id, report_id);

CREATE TABLE public.moderation_action (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  case_id         uuid NOT NULL,
  actor_id        uuid NOT NULL,
  action          text NOT NULL,
  message_deleted boolean NOT NULL DEFAULT false,
  note            text,
  -- 거래의 때(now())예요. expression_immutable()이 같은 거래의 되살리기인지를 이것으로 봐요.
  acted_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, case_id) REFERENCES public.moderation_case (workspace_id, id),
  FOREIGN KEY (workspace_id, actor_id) REFERENCES public.member (workspace_id, id),
  CONSTRAINT moderation_action_word_ck CHECK (action IN (
    'keep', 'delete_message', 'remove_member', 'restore_expression', 'delete_expression', 'note'
  )),
  CONSTRAINT moderation_action_message_ck CHECK (NOT message_deleted OR action = 'remove_member')
);
-- 끝내는 줄은 한 사건에 하나이고, 그대로 둔 사건에만 하나 더예요. 그 차례는 끝내는 함수가 사건을 잠그고 봐요.
CREATE UNIQUE INDEX moderation_action_keep_uq ON public.moderation_action (workspace_id, case_id) WHERE action = 'keep';
CREATE UNIQUE INDEX moderation_action_end_uq ON public.moderation_action (workspace_id, case_id)
  WHERE action NOT IN ('keep', 'note');
CREATE INDEX moderation_action_case_idx ON public.moderation_action (workspace_id, case_id);

COMMENT ON TABLE public.moderation_case IS
  'ADR-0241 D2 · D7 (#8175): one reported thing and who may see it. hidden_from and only_for never leave the database: in a case that hides names, an administrator missing from hidden_from is the reporter.';
COMMENT ON TABLE public.moderation_report IS
  'ADR-0241 D3 (#8175): what one report said and the copy taken at that moment. Never the id of the person who reported. Deleted when the case is purged.';
COMMENT ON TABLE public.moderation_reporter IS
  'ADR-0241 D4 (#8175): who reported what. The only place that holds a reporter id. Read by that person, and by the viewers of a case that may show names. The answer of "my reports" must still filter on reporter_id.';
COMMENT ON TABLE public.moderation_action IS
  'ADR-0241 D7 (#8175): what an administrator did, in fixed words. Only added to, never rewritten; only the note is blanked when the case is purged.';

-- ---- 3. 함수의 역할 둘 ------------------------------------------------------------------------------------
-- 하나는 한 공간 안에서 신고를 넣고 비워요. 다른 하나는 비울 때가 된 사건의 번호를 모든 공간에서 읽기만 해요. 둘을 합치면 앞의 함수들이 남의
-- 공간의 줄까지 보게 돼요. 둘 다 RLS를 받는 역할이라, 제약에 걸려도 PostgreSQL이 어긋난 줄(신고한 사람과 한 줄)을 오류와 로그에 적지 않아요.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['momo_moderation_definer', 'momo_moderation_due_definer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION', r);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO momo_moderation_definer, momo_moderation_due_definer;
GRANT SELECT (id, workspace_id, opened_at, closed_at, purged_at) ON public.moderation_case TO momo_moderation_due_definer;

GRANT SELECT, INSERT ON public.moderation_case TO momo_moderation_definer;
GRANT UPDATE (remind_at, closed_at, outcome, purged_at) ON public.moderation_case TO momo_moderation_definer;
GRANT SELECT, INSERT, DELETE ON public.moderation_report TO momo_moderation_definer;
GRANT UPDATE (reason, note) ON public.moderation_report TO momo_moderation_definer;
GRANT SELECT, INSERT, DELETE ON public.moderation_reporter TO momo_moderation_definer;
GRANT UPDATE (state, reported_at, report_id) ON public.moderation_reporter TO momo_moderation_definer;
GRANT SELECT ON public.moderation_action TO momo_moderation_definer;
GRANT UPDATE (note) ON public.moderation_action TO momo_moderation_definer;

GRANT SELECT (id, workspace_id, kind, status, deleted_at, display_name, avatar_media_id, avatar_image_id)
  ON public.member TO momo_moderation_definer;
GRANT SELECT (workspace_id, member_id, role) ON public.workspace_membership TO momo_moderation_definer;
GRANT SELECT (workspace_id, member_id, owner_human_id, registered_by_member_id, classification, classification_status)
  ON public.agent TO momo_moderation_definer;
GRANT SELECT (workspace_id, agent_member_id) ON public.hosted_agent_connection TO momo_moderation_definer;
GRANT SELECT (id, workspace_id, channel_id, author_member_id, type, state, body, edited_at, deleted_at)
  ON public.message TO momo_moderation_definer;
GRANT SELECT (id, workspace_id, kind) ON public.channel TO momo_moderation_definer;
GRANT SELECT (workspace_id, channel_id, is_confidential) ON public.channel_file_policy TO momo_moderation_definer;
-- history_from_seq는 message의 정책 dm_leave_history_floor가 읽어요.
GRANT SELECT (workspace_id, channel_id, member_id, left_at, history_from_seq) ON public.membership TO momo_moderation_definer;
GRANT SELECT (id, workspace_id, message_id) ON public.attachment TO momo_moderation_definer;
GRANT SELECT (workspace_id, id, display_name, created_by, proposed_by, grant_id, status)
  ON public.expression TO momo_moderation_definer;
GRANT SELECT (workspace_id, expression_id, variant, mime, bytes) ON public.expression_image TO momo_moderation_definer;
GRANT SELECT (id, workspace_id, mime, bytes) ON public.agent_avatar_image TO momo_moderation_definer;

CREATE SCHEMA momo_moderation_private;
REVOKE ALL ON SCHEMA momo_moderation_private FROM PUBLIC;

-- ---- 4. 누가 보나 -----------------------------------------------------------------------------------------
-- 지금 볼 수 있는 자리에 있는 사람: 활성인 사람 소유자 · 관리자. 번호 차례예요. 안에서만 불러요.
CREATE FUNCTION momo_moderation_private.admins_of(p_workspace_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}')
    FROM public.workspace_membership AS w
    JOIN public.member AS m ON m.workspace_id = w.workspace_id AND m.id = w.member_id
   WHERE w.workspace_id = p_workspace_id
     AND w.role IN ('owner', 'admin')
     AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
$$;

-- 사건의 정책이 묻는 하나: 지금 요청한 사람이 이 공간의 활성인 사람 소유자 · 관리자인가. 누구인지는 받지도 돌려주지도 않아요. 정의자로 둔 것은,
-- 이 정책이 멤버 표를 못 읽는 due_cases의 역할에도 걸려서예요. 그때는 요청자가 없으니 거짓이에요.
CREATE FUNCTION momo_moderation_private.requester_is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN NULLIF(current_setting('app.workspace_id', true), '') IS NULL
      OR NULLIF(current_setting('app.requester_member_id', true), '') IS NULL THEN false
    ELSE current_setting('app.requester_member_id', true)::uuid
         = ANY (momo_moderation_private.admins_of(current_setting('app.workspace_id', true)::uuid))
  END
$$;

ALTER TABLE public.moderation_case ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_case FORCE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_report FORCE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_reporter ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_reporter FORCE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moderation_action FORCE ROW LEVEL SECURITY;

CREATE POLICY moderation_case_viewer ON public.moderation_case FOR SELECT
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND NOT (NULLIF(current_setting('app.requester_member_id', true), '')::uuid = ANY (hidden_from))
    AND (only_for IS NULL OR NULLIF(current_setting('app.requester_member_id', true), '')::uuid = ANY (only_for))
    AND (SELECT momo_moderation_private.requester_is_admin())
  );
-- 아래 셋은 사건의 정책을 그대로 물려받아요: 그 사건이 안 보이는 사람에게는 사본도 처리 기록도 0줄이에요.
CREATE POLICY moderation_report_viewer ON public.moderation_report FOR SELECT
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.moderation_case AS c
                 WHERE c.workspace_id = moderation_report.workspace_id AND c.id = moderation_report.case_id)
  );
CREATE POLICY moderation_action_viewer ON public.moderation_action FOR SELECT
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.moderation_case AS c
                 WHERE c.workspace_id = moderation_action.workspace_id AND c.id = moderation_action.case_id)
  );
CREATE POLICY moderation_reporter_reader ON public.moderation_reporter FOR SELECT
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    AND (
      reporter_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
      OR EXISTS (SELECT 1 FROM public.moderation_report AS r
                   JOIN public.moderation_case AS c ON c.workspace_id = r.workspace_id AND c.id = r.case_id
                  WHERE r.workspace_id = moderation_reporter.workspace_id AND r.id = moderation_reporter.report_id
                    AND c.names_shown)
    )
  );

-- 위의 정책은 요청자를 봐요. 함수의 역할에는 공간으로만 거르는 정책을 따로 줘요. 쓰기의 정책은 이 역할에만 있어서, 다른 역할은 권한이 잘못
-- 붙어도 한 줄도 못 써요.
CREATE POLICY moderation_case_functions ON public.moderation_case TO momo_moderation_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY moderation_report_functions ON public.moderation_report TO momo_moderation_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY moderation_reporter_functions ON public.moderation_reporter TO momo_moderation_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY moderation_action_functions ON public.moderation_action TO momo_moderation_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
-- due_cases의 역할에는 비울 때가 된 사건만 보여요.
CREATE POLICY moderation_case_due ON public.moderation_case FOR SELECT TO momo_moderation_due_definer
  USING (purged_at IS NULL AND (opened_at <= now() - interval '180 days' OR closed_at <= now() - interval '30 days'));

-- 멤버 하나의 뒤에 있는 사람. 사람이면 그 사람, 개인 에이전트면 그 주인이에요. 팀 에이전트의 주인은 얽힌 사람이 아니라서 비어요.
-- 「모름」은 둘이에요: 개인인지 아직 안 정해졌는데 주인으로 보이는 표시(주인 · 등록한 사람 · 바깥 연결)가 하나라도 있을 때, 에이전트의 줄이 없는
-- 멤버(웹훅과 GitHub의 이름)일 때. 미리 묻는 길(check)도 이 함수로 물어요. 그래야 신고할 때와 답이 같아요.
CREATE FUNCTION momo_moderation_private.behind_member(p_workspace_id uuid, p_member_id uuid)
RETURNS TABLE (person_id uuid, is_unknown boolean)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN m.kind = 'human' THEN m.id
              WHEN a.classification = 'personal' THEN a.owner_human_id END,
         m.kind = 'agent' AND (
           a.member_id IS NULL
           OR (a.classification_status = 'pending' AND (
                 a.owner_human_id IS NOT NULL
                 OR a.registered_by_member_id IS NOT NULL
                 OR EXISTS (SELECT 1 FROM public.hosted_agent_connection AS h
                             WHERE h.workspace_id = m.workspace_id AND h.agent_member_id = m.id)))
         )
    FROM public.member AS m
    LEFT JOIN public.agent AS a ON a.workspace_id = m.workspace_id AND a.member_id = m.id
   WHERE m.workspace_id = p_workspace_id AND m.id = p_member_id
$$;

-- ---- 5. 신고 받기 -----------------------------------------------------------------------------------------
-- 180일이 되도록 열린 사건을 「기간이 지남」으로 닫아요. 안에서만 불러요. 부르는 쪽이 사건 줄을 이미 잠갔어요.
CREATE FUNCTION momo_moderation_private.expire_cases(p_workspace_id uuid, p_case_ids uuid[])
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE public.moderation_reporter AS l SET state = 'expired'
    FROM public.moderation_report AS r
   WHERE r.workspace_id = p_workspace_id AND r.case_id = ANY (p_case_ids)
     AND l.workspace_id = r.workspace_id AND l.report_id = r.id AND l.state = 'received';
  UPDATE public.moderation_case AS c SET closed_at = now(), outcome = 'expired', remind_at = NULL
   WHERE c.workspace_id = p_workspace_id AND c.id = ANY (p_case_ids) AND c.closed_at IS NULL;
$$;

-- 신고 하나를 넣어요. 안에서만 불러요: file_report와, 옛 표의 줄을 옮기는 migration이요. p_moved_at은 옮기는 줄의 원래 때예요. 그런 줄은
-- 하루 한도에 걸리지 않고 알림도 예약하지 않아요.
CREATE FUNCTION momo_moderation_private.place_report(
  p_workspace_id uuid, p_reporter_id uuid, p_target_kind text, p_target_id uuid, p_reason text, p_note text,
  p_entangled uuid[], p_unknown boolean, p_card_words text[], p_moved_at timestamptz
)
RETURNS TABLE (result text, name_hidden boolean, note_dropped boolean, hide_expression boolean, viewer_ids uuid[])
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_note       text := NULLIF(btrim(p_note, E' \t\r\n'), '');
  v_unknown    boolean := coalesce(p_unknown, true);
  v_people     uuid[] := coalesce(p_entangled, '{}');
  v_aimed      uuid;
  v_name       text;
  v_type       text;
  v_body       text;
  v_edited     boolean := false;
  v_channel    uuid;
  v_in_dm      boolean := false;
  v_files      uuid[] := '{}';
  v_media      uuid;
  v_picture    uuid;
  v_image      bytea;
  v_mime       text;
  v_uploader   uuid;
  v_proposer   uuid;
  v_gone       boolean := false;
  v_hide       boolean := false;
  v_expired    uuid[];
  v_line       record;
  v_admins     uuid[];
  v_hidden     uuid[];
  v_viewers    uuid[];
  v_roster     uuid[];
  v_today      record;
  v_case       uuid;
  v_report     uuid;
BEGIN
  -- 신고된 것의 지금 모습. 없는 것 · 지워진 것 · 이 사람이 못 읽는 것의 답은 하나예요.
  IF p_target_kind = 'message' THEN
    -- 끝난 뒤에 고친 에이전트의 글은 여기서도 모름이에요. 서버가 얽힌 사람을 찾은 뒤에 에이전트가 고치면, 사본은 새 말인데 찾은 사람은 옛 말의
    -- 것이라 어긋나요. 본문과 한 문장에서 읽어서 둘이 갈리지 않아요.
    SELECT m.author_member_id, author.display_name, m.type::text, m.body, m.edited_at IS NOT NULL, m.channel_id, ch.kind = 'dm',
           v_unknown OR (author.kind = 'agent' AND m.edited_at IS NOT NULL),
           CASE WHEN fp.is_confidential THEN '{}'::uuid[]
                ELSE ARRAY(SELECT t.id FROM public.attachment AS t
                            WHERE t.workspace_id = m.workspace_id AND t.message_id = m.id ORDER BY t.id) END
      INTO v_aimed, v_name, v_type, v_body, v_edited, v_channel, v_in_dm, v_unknown, v_files
      FROM public.message AS m
      JOIN public.member AS author ON author.workspace_id = m.workspace_id AND author.id = m.author_member_id
      JOIN public.channel AS ch ON ch.workspace_id = m.workspace_id AND ch.id = m.channel_id
      LEFT JOIN public.channel_file_policy AS fp ON fp.workspace_id = m.workspace_id AND fp.channel_id = m.channel_id
     WHERE m.workspace_id = p_workspace_id AND m.id = p_target_id
       AND m.state <> 'deleted' AND m.deleted_at IS NULL
       -- 읽을 수 있는지는 서버가 먼저 봐요. 여기서는 서버의 검사가 빠져도 남의 방을 못 건드리게만 해요: 그 방에 앉았거나, 게스트가 아니고 공개 채널.
       AND (EXISTS (SELECT 1 FROM public.membership AS s
                     WHERE s.workspace_id = m.workspace_id AND s.channel_id = m.channel_id
                       AND s.member_id = p_reporter_id AND s.left_at IS NULL)
            OR (ch.kind = 'public' AND EXISTS (SELECT 1 FROM public.workspace_membership AS s
                                                WHERE s.workspace_id = m.workspace_id AND s.member_id = p_reporter_id
                                                  AND s.role <> 'guest')));
  ELSIF p_target_kind = 'member' THEN
    SELECT m.id, m.display_name, m.avatar_media_id, m.avatar_image_id
      INTO v_aimed, v_name, v_media, v_picture
      FROM public.member AS m
     WHERE m.workspace_id = p_workspace_id AND m.id = p_target_id AND m.status <> 'deleted' AND m.deleted_at IS NULL;
  ELSIF p_target_kind = 'expression' THEN
    SELECT e.display_name, e.created_by, e.proposed_by, e.status = 'deleted', v_unknown OR e.grant_id IS NOT NULL
      INTO v_name, v_uploader, v_proposer, v_gone, v_unknown
      FROM public.expression AS e
     WHERE e.workspace_id = p_workspace_id AND e.id = p_target_id;
  ELSE
    RAISE EXCEPTION 'a report names a message, a member or an expression' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_name IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, false, false, false, '{}'::uuid[];
    RETURN;
  END IF;
  IF v_aimed = p_reporter_id THEN
    RETURN QUERY SELECT 'own'::text, false, false, false, '{}'::uuid[];
    RETURN;
  END IF;

  -- 한 사람의 신고는 하나씩 세고, 한 대상의 사건은 하나씩 열어요. 그다음 이 대상의 열린 사건을 모두 잠가요. 아래의 문장들은 잠근 뒤에 새로 읽어서,
  -- 기다리는 사이에 끝난 사건에는 이어지지 않아요. 옮기는 쪽은 표를 통째로 잠가서, 줄마다 권고 잠금을 쌓지 않아요.
  IF p_moved_at IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('momo.moderation.reporter:' || p_workspace_id || p_reporter_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('momo.moderation.target:' || p_workspace_id || p_target_id, 0));
  END IF;
  PERFORM 1 FROM public.moderation_case AS c
    WHERE c.workspace_id = p_workspace_id AND c.target_id = p_target_id AND c.closed_at IS NULL
    ORDER BY c.opened_at, c.id FOR UPDATE;
  v_expired := ARRAY(SELECT c.id FROM public.moderation_case AS c
                      WHERE c.workspace_id = p_workspace_id AND c.target_id = p_target_id AND c.closed_at IS NULL
                        AND c.opened_at <= now() - interval '180 days');
  IF v_expired <> '{}' THEN
    PERFORM momo_moderation_private.expire_cases(p_workspace_id, v_expired);
  END IF;

  -- 저작권과 얼굴은 늘 바로 숨어요. 「그 밖」은 관리자가 되살린 적이 있으면 숨기지 않아요.
  IF p_target_kind = 'expression' THEN
    v_hide := p_reason IN ('copyright', 'face') OR NOT EXISTS (
      SELECT 1 FROM public.moderation_action AS a
        JOIN public.moderation_case AS c ON c.workspace_id = a.workspace_id AND c.id = a.case_id
       WHERE c.workspace_id = p_workspace_id AND c.target_id = p_target_id AND a.action = 'restore_expression');
  END IF;

  -- 열려 있는 내 신고를 또 하면 줄은 하나이고 답도 같아요. 명단이 달라졌어도 새로 열지 않아요. 뒤에 세운 관리자에게 이름이 보이게 되니까요.
  -- 이어진 사건이 앞사람의 신고부터 센 180일에 먼저 끝났으면, 본인에게는 아직 열려 있는 신고예요(my_reports_in_tx). 새 줄을 만들면 내 목록에
  -- 둘이 되어 앞 신고가 있었던 것이 드러나니, 그 줄을 지금의 사건에 다시 이어요. 신고한 때와 하루 한도도 처음 것 그대로예요.
  SELECT l.id, l.state, l.report_id, c.names_shown INTO v_line
    FROM public.moderation_reporter AS l
    LEFT JOIN public.moderation_report AS r ON r.workspace_id = l.workspace_id AND r.id = l.report_id
    LEFT JOIN public.moderation_case AS c ON c.workspace_id = r.workspace_id AND c.id = r.case_id
   WHERE l.workspace_id = p_workspace_id AND l.reporter_id = p_reporter_id AND l.target_id = p_target_id
     AND (l.state IN ('received', 'no_viewer') OR (l.state = 'expired' AND l.reported_at > now() - interval '180 days'));
  IF v_line.state = 'received' THEN
    -- 「그 밖」으로 신고한 이모티콘을 저작권이나 얼굴로 다시 신고하면 까닭을 올려요. 「그 밖」뿐이면 되살릴 수 있어서, 두면 그 말이 묻혀요.
    IF p_target_kind = 'expression' AND p_reason IN ('copyright', 'face') THEN
      UPDATE public.moderation_report AS r
         SET reason = p_reason, note = CASE WHEN v_line.names_shown THEN coalesce(v_note, r.note) END
       WHERE r.workspace_id = p_workspace_id AND r.id = v_line.report_id AND r.reason = 'other';
    END IF;
    RETURN QUERY SELECT 'sent'::text, NOT v_line.names_shown, v_note IS NOT NULL AND NOT v_line.names_shown, v_hide, '{}'::uuid[];
    RETURN;
  END IF;

  -- 얽힌 사람: 서버가 찾은 사람에 글쓴이(이모티콘이면 올린 사람)와 개인 에이전트의 주인을 더해요. 사람만 남겨요.
  SELECT v_people || v_uploader || array_agg(b.person_id), v_unknown OR coalesce(bool_or(b.is_unknown), false)
    INTO v_people, v_unknown
    FROM momo_moderation_private.behind_member(p_workspace_id, coalesce(v_aimed, v_proposer)) AS b;
  IF v_unknown AND v_in_dm THEN
    -- 누가 시켰는지 모르는 DM의 글이면, 그 방에 앉은 소유자 · 관리자가 시켰을 수 있어요. 신고한 본인도 여기서는 넣어요. 빼면 방의 하나뿐인
    -- 관리자가 신고했을 때만 명단을 안 굳혀서, 뒤에 세운 관리자에게 사건이 보이는지로 누가 신고했는지 알게 돼요. 본인은 바로 아래에서 빼요.
    v_people := v_people || ARRAY(
      SELECT s.member_id FROM public.membership AS s
        JOIN public.workspace_membership AS w ON w.workspace_id = s.workspace_id AND w.member_id = s.member_id
       WHERE s.workspace_id = p_workspace_id AND s.channel_id = v_channel AND s.left_at IS NULL
         AND w.role IN ('owner', 'admin'));
  END IF;
  v_people := ARRAY(SELECT m.id FROM public.member AS m
                     WHERE m.workspace_id = p_workspace_id AND m.kind = 'human' AND m.id = ANY (v_people) ORDER BY m.id);
  -- 신고한 본인은 얽혀 있어도 빼지 않아요.
  v_hidden := array_remove(v_people, p_reporter_id);
  v_admins := momo_moderation_private.admins_of(p_workspace_id);
  v_viewers := ARRAY(SELECT a FROM unnest(v_admins) AS a WHERE NOT (a = ANY (v_hidden)) ORDER BY a);
  -- 얽힌 사람에 소유자나 관리자가 있으면 지금의 명단으로 굳혀요. 그 사람이 제 편을 관리자로 세워 들여다보지 못하게요.
  IF EXISTS (SELECT 1 FROM public.workspace_membership AS w
              WHERE w.workspace_id = p_workspace_id AND w.member_id = ANY (v_people) AND w.role IN ('owner', 'admin')) THEN
    v_roster := v_viewers;
  END IF;

  IF v_line.id IS NOT NULL AND v_viewers = '{}' AND NOT v_gone THEN
    RETURN QUERY SELECT 'no_viewer'::text, v_unknown, false, v_hide, '{}'::uuid[];
    RETURN;
  END IF;

  IF p_moved_at IS NULL AND v_line.state IS DISTINCT FROM 'expired' THEN
    SELECT count(*) AS mine, count(*) FILTER (WHERE l.aimed_member_id = v_aimed) AS aimed INTO v_today
      FROM public.moderation_reporter AS l
     WHERE l.workspace_id = p_workspace_id AND l.reporter_id = p_reporter_id
       AND l.reported_at > now() - interval '1 day' AND l.id IS DISTINCT FROM v_line.id;
    IF v_today.mine >= 20 OR v_today.aimed >= 5 THEN
      RETURN QUERY SELECT 'over_limit'::text, false, false, false, '{}'::uuid[];
      RETURN;
    END IF;
  END IF;

  IF v_viewers <> '{}' AND NOT v_gone THEN
    -- 잇기. 얽힌 사람과 굳힌 명단이 글자까지 같은 열린 사건에만 이어요(색인이 하나로 지켜요). 명단을 「지금도 볼 수 있는 사람」끼리 견주면 안 돼요.
    -- 명단에 있다가 잠깐 내려간 관리자가 돌아왔을 때 그 사이의 신고를 보게 되고, 그 신고가 어느 사건으로 갔는지로 앞 신고가 있었는지도 알게 돼요.
    -- 이름을 가린 신고는 잇지 않고 늘 따로 열어요. 신고한 본인은 얽힌 사람에서 빠져서, 물은 사람이 신고하면 명단이 다른 사람의 것과 달라요. 같은
    -- 명단끼리 이으면, 관리자가 같은 글을 신고해 보고 사건이 하나인지 둘인지로 물은 사람이 신고했는지를 알아내요.
    SELECT c.id INTO v_case
      FROM public.moderation_case AS c
     WHERE c.workspace_id = p_workspace_id AND c.target_id = p_target_id AND c.closed_at IS NULL
       AND c.names_shown AND NOT v_unknown AND c.hidden_from = v_hidden AND c.only_for IS NOT DISTINCT FROM v_roster;
    IF v_case IS NULL THEN
      INSERT INTO public.moderation_case AS c
        (workspace_id, message_id, member_id, expression_id, hidden_from, only_for, names_shown, remind_at)
      VALUES
        (p_workspace_id, CASE WHEN p_target_kind = 'message' THEN p_target_id END,
         CASE WHEN p_target_kind = 'member' THEN p_target_id END, CASE WHEN p_target_kind = 'expression' THEN p_target_id END,
         v_hidden, v_roster, NOT v_unknown, CASE WHEN p_moved_at IS NULL THEN now() + interval '20 hours' END)
      RETURNING c.id INTO v_case;
    ELSIF p_moved_at IS NULL THEN
      -- 앞 신고부터 센 때는 늦추지 않아요. 이미 알려서 비어 있으면 이 신고부터 다시 세요.
      UPDATE public.moderation_case AS c SET remind_at = now() + interval '20 hours'
       WHERE c.workspace_id = p_workspace_id AND c.id = v_case AND c.remind_at IS NULL;
    END IF;

    IF p_target_kind = 'expression' THEN
      SELECT i.bytes, i.mime INTO v_image, v_mime
        FROM public.expression_image AS i
       WHERE i.workspace_id = p_workspace_id AND i.expression_id = p_target_id
         AND NOT EXISTS (SELECT 1 FROM public.moderation_report AS r
                          WHERE r.workspace_id = p_workspace_id AND r.case_id = v_case AND r.image IS NOT NULL)
       ORDER BY array_position(ARRAY['large', 'still', 'thumb', 'small'], i.variant) LIMIT 1;
    ELSIF v_picture IS NOT NULL THEN
      SELECT i.bytes, i.mime INTO v_image, v_mime
        FROM public.agent_avatar_image AS i WHERE i.workspace_id = p_workspace_id AND i.id = v_picture;
    END IF;
    INSERT INTO public.moderation_report AS r
      (workspace_id, case_id, reason, note, reported_at, subject_name, message_type, body, card_words, edited,
       attachment_ids, avatar_media_id, image, image_mime)
    VALUES
      (p_workspace_id, v_case, p_reason, CASE WHEN NOT v_unknown THEN v_note END, coalesce(p_moved_at, now()), v_name, v_type,
       v_body, CASE WHEN p_target_kind = 'message' THEN coalesce(p_card_words, '{}') ELSE '{}' END, v_edited,
       v_files, v_media, v_image, v_mime)
    RETURNING r.id INTO v_report;
  END IF;

  -- 지운 이모티콘은 볼 것이 없어서 사건을 열지 않고, 내 줄만 처리된 것으로 남겨요.
  IF v_line.id IS NOT NULL THEN
    UPDATE public.moderation_reporter AS l
       SET state = CASE WHEN v_gone THEN 'handled' ELSE 'received' END,
           reported_at = CASE WHEN v_line.state = 'expired' THEN l.reported_at ELSE coalesce(p_moved_at, now()) END,
           report_id = v_report
     WHERE l.workspace_id = p_workspace_id AND l.id = v_line.id;
  ELSE
    INSERT INTO public.moderation_reporter
      (workspace_id, reporter_id, message_id, member_id, expression_id, aimed_member_id, state, reported_at, report_id)
    VALUES
      (p_workspace_id, p_reporter_id, CASE WHEN p_target_kind = 'message' THEN p_target_id END,
       CASE WHEN p_target_kind = 'member' THEN p_target_id END, CASE WHEN p_target_kind = 'expression' THEN p_target_id END,
       v_aimed, CASE WHEN v_gone THEN 'handled' WHEN v_report IS NULL THEN 'no_viewer' ELSE 'received' END,
       coalesce(p_moved_at, now()), v_report);
  END IF;
  RETURN QUERY SELECT CASE WHEN v_gone OR v_report IS NOT NULL THEN 'sent' ELSE 'no_viewer' END, v_unknown,
    v_note IS NOT NULL AND v_unknown, v_hide, CASE WHEN v_report IS NULL THEN '{}'::uuid[] ELSE v_viewers END;
END $$;

-- 신고하기. 신고한 사람은 인자가 아니라 요청자 값에서 읽어요. 부르는 쪽은 이모티콘이면 expression_catalog를 먼저 잠가요.
--   result          sent         보냈어요(열려 있는 내 신고를 또 한 때도 같아요)
--                   no_viewer    볼 사람이 없어요. 가리기에 쓸 내 줄만 남아요
--                   over_limit   하루 20 또는 같은 사람을 겨눈 것 5를 넘었어요. 아무것도 안 남아요
--                   not_found    없거나, 지워졌거나, 읽을 수 없어요
--                   own          내 글이거나 나예요
--   name_hidden     이름을 가린 신고예요
--   note_dropped    이름을 가려서 한 줄을 저장하지 않았어요
--   hide_expression 이 신고로 이모티콘을 숨겨요. 이미 숨었는지는 부르는 쪽이 봐요
--   viewer_ids      새 신고를 볼 사람이에요(신고한 본인이 들어 있을 수 있어요). 알림에만 쓰고, 신고한 사람의 답에는 싣지 않아요
-- 오류는 셋이에요: 42501 공간이나 요청자가 어긋남, 22023 까닭 · 한 줄 · 대상의 종류가 아님, 55P03 잠금을 5초 안에 못 잡음(다시 부르면 돼요).
CREATE FUNCTION momo_moderation_private.file_report(
  p_workspace_id uuid, p_target_kind text, p_target_id uuid, p_reason text, p_note text,
  p_entangled uuid[], p_unknown boolean, p_card_words text[]
)
RETURNS TABLE (result text, name_hidden boolean, note_dropped boolean, hide_expression boolean, viewer_ids uuid[])
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_me uuid := NULLIF(current_setting('app.requester_member_id', true), '')::uuid;
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'file_report runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM public.member AS m
         JOIN public.workspace_membership AS w ON w.workspace_id = m.workspace_id AND w.member_id = m.id
        WHERE m.workspace_id = p_workspace_id AND m.id = v_me
          AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
     ) THEN
    RAISE EXCEPTION 'only a signed-in person of the workspace reports' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- 한 줄은 「그 밖」에서만이에요. 이모티콘은 까닭 셋에 모두 붙일 수 있어요.
  IF (CASE WHEN p_target_kind = 'expression' THEN p_reason IN ('copyright', 'face', 'other')
           ELSE p_reason IN ('harassment', 'sexual', 'spam', 'violence', 'privacy', 'other')
                AND (p_note IS NULL OR p_reason = 'other') END
      AND coalesce(char_length(p_note), 0) <= 500) IS NOT TRUE THEN
    RAISE EXCEPTION 'the reason or the note of the report is not accepted' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY SELECT * FROM momo_moderation_private.place_report(
    p_workspace_id, v_me, p_target_kind, p_target_id, p_reason, p_note, p_entangled, p_unknown, p_card_words, NULL);
END $$;

-- ---- 6. 비우기 · 다시 알리기 · 쥔 파일 ------------------------------------------------------------------------
-- 비울 때가 된 사건. 공간마다 25개까지 오래된 차례로 고르고 공간을 번갈아 돌려줘요(145번과 같은 꼴). 공간 값 없이 불러요.
CREATE FUNCTION momo_moderation_private.due_cases(p_limit integer)
RETURNS TABLE (workspace_id uuid, case_id uuid)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT d.workspace_id, d.id
    FROM (
      SELECT c.workspace_id, c.id, c.opened_at,
             row_number() OVER (PARTITION BY c.workspace_id ORDER BY c.opened_at, c.id) AS rn
        FROM public.moderation_case AS c
       WHERE c.purged_at IS NULL
         AND (c.opened_at <= now() - interval '180 days' OR c.closed_at <= now() - interval '30 days')
    ) AS d
   WHERE d.rn <= 25
   ORDER BY d.rn, d.opened_at, d.id
   LIMIT least(greatest(p_limit, 1), 200);
$$;

-- 비우기. 닫힌 뒤 30일과 연 날부터 180일 가운데 먼저 오는 날이 된 사건만 비워요. 기간은 인자로 안 받아요. 180일이 되도록 열려 있으면 먼저
-- 「기간이 지남」으로 닫아요. 남는 것은 사건의 줄과 처리 기록(번호와 정해진 낱말), 신고한 사람의 가리기 줄이에요.
--   purged        이번에 비웠어요. 때가 안 됐거나 이미 비웠으면 거짓이에요
--   message_files 신고된 글을 처리함에서 지웠으면 그 글의 첨부 번호예요. 저장소에서 지우기 전에 줄을 잠그고 holds_file로 다시 물어요. 다른
--                 사건이 쥐고 있으면 그 사건을 비울 때 다시 돌려줘요
CREATE FUNCTION momo_moderation_private.purge_due(p_workspace_id uuid, p_case_id uuid)
RETURNS TABLE (purged boolean, message_files uuid[])
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_case record;
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'purge_due runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.message_id, c.closed_at, least(c.opened_at + interval '180 days', c.closed_at + interval '30 days') AS due_at
    INTO v_case
    FROM public.moderation_case AS c
   WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id AND c.purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR v_case.due_at > now() THEN
    RETURN QUERY SELECT false, '{}'::uuid[];
    RETURN;
  END IF;
  IF v_case.closed_at IS NULL THEN
    PERFORM momo_moderation_private.expire_cases(p_workspace_id, ARRAY[p_case_id]);
  END IF;

  -- 사본이 없어지면 외래 키가 「누가」 줄의 이어짐을 비워요. 그러고 나서 떠난 사람의 이어진 것 없는 줄을 지워요. 이 공간의 다른 사건에서 이미
  -- 이어짐이 없어진 줄도 함께 지워요. 다른 비우기가 쥔 줄은 그쪽이 지워요.
  DELETE FROM public.moderation_report AS r WHERE r.workspace_id = p_workspace_id AND r.case_id = p_case_id;
  DELETE FROM public.moderation_reporter AS l
   WHERE l.id IN (
     SELECT x.id FROM public.moderation_reporter AS x
      WHERE x.workspace_id = p_workspace_id AND x.report_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.workspace_membership AS w
                         WHERE w.workspace_id = x.workspace_id AND w.member_id = x.reporter_id)
      FOR UPDATE SKIP LOCKED);
  UPDATE public.moderation_action AS a SET note = NULL
   WHERE a.workspace_id = p_workspace_id AND a.case_id = p_case_id AND a.note IS NOT NULL;
  UPDATE public.moderation_case AS c SET purged_at = now() WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;

  RETURN QUERY SELECT true, ARRAY(
    SELECT t.id FROM public.attachment AS t
     WHERE t.workspace_id = p_workspace_id AND t.message_id = v_case.message_id
       AND EXISTS (SELECT 1 FROM public.moderation_action AS a
                     JOIN public.moderation_case AS c ON c.workspace_id = a.workspace_id AND c.id = a.case_id
                    WHERE c.workspace_id = p_workspace_id AND c.target_id = v_case.message_id
                      AND (a.action = 'delete_message' OR a.message_deleted))
     ORDER BY t.id);
END $$;

-- 다시 알리기. 열려 있고 「다음에 알릴 때」가 지났으면 그 칸을 비우고 지금 볼 사람을 돌려줘요. 두 번째로 부르면 0줄이라 한 번만 알려요. 알림을
-- 거는 쪽은 같은 거래에서 걸어요.
CREATE FUNCTION momo_moderation_private.remind_case(p_workspace_id uuid, p_case_id uuid)
RETURNS TABLE (viewer_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_case record;
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'remind_case runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.moderation_case AS c SET remind_at = NULL
   WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id AND c.closed_at IS NULL AND c.remind_at <= now()
  RETURNING c.hidden_from, c.only_for INTO v_case;
  IF FOUND THEN
    RETURN QUERY
      SELECT a FROM unnest(momo_moderation_private.admins_of(p_workspace_id)) AS a
       WHERE NOT (a = ANY (v_case.hidden_from)) AND (v_case.only_for IS NULL OR a = ANY (v_case.only_for))
       ORDER BY a;
  END IF;
END $$;

-- 그 첨부나 사진을 아직 안 비운 사건이 쥐고 있나. 청소는 요청자 없이 돌아서 표를 바로 보면 0줄이고, 안 쥔 것으로 읽혀요. VOLATILE이라 부르는
-- 문장이 줄 잠금을 기다린 뒤에도 지금의 줄을 봐요.
CREATE FUNCTION momo_moderation_private.holds_file(p_workspace_id uuid, p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'holds_file runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.moderation_report AS r
                  WHERE r.workspace_id = p_workspace_id
                    AND (r.avatar_media_id = p_file_id OR p_file_id = ANY (r.attachment_ids)));
END $$;

COMMENT ON FUNCTION momo_moderation_private.requester_is_admin() IS
  'ADR-0241 D2 (#8175): is the person who asks an active human owner or administrator of the bound workspace. Used by the policy of moderation_case.';
COMMENT ON FUNCTION momo_moderation_private.behind_member(uuid, uuid) IS
  'ADR-0241 D2 (#8175): the person behind one member and whether that is unknown. SECURITY INVOKER; shared by file_report and by the check that asks before reporting.';
COMMENT ON FUNCTION momo_moderation_private.file_report(uuid, text, uuid, text, text, uuid[], boolean, text[]) IS
  'ADR-0241 D1 - D3 · D10 (#8175): file one report as the bound requester. Its answer does not depend on reports filed by others.';
COMMENT ON FUNCTION momo_moderation_private.due_cases(integer) IS
  'ADR-0241 D3 (#8175): the cases to purge as (workspace, case) ids, at most 25 per workspace, workspaces interleaved. The only function that looks across workspaces.';
COMMENT ON FUNCTION momo_moderation_private.purge_due(uuid, uuid) IS
  'ADR-0241 D3 (#8175): empty one case whose time has come. Takes no period.';
COMMENT ON FUNCTION momo_moderation_private.remind_case(uuid, uuid) IS
  'ADR-0241 D7 (#8175): take the one pending reminder of an open case and answer who may see it now.';
COMMENT ON FUNCTION momo_moderation_private.holds_file(uuid, uuid) IS
  'ADR-0241 D3 (#8175): does a case that is not purged yet hold this attachment or avatar media.';

-- 함수의 주인을 정해요. 주인을 바꾸려면 잠깐 스키마의 CREATE가 있어야 해요.
GRANT CREATE ON SCHEMA momo_moderation_private TO momo_moderation_definer, momo_moderation_due_definer;
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature, p.proname FROM pg_proc AS p
            WHERE p.pronamespace = 'momo_moderation_private'::regnamespace LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', f.signature,
      CASE WHEN f.proname = 'due_cases' THEN 'momo_moderation_due_definer' ELSE 'momo_moderation_definer' END);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA momo_moderation_private FROM momo_moderation_definer, momo_moderation_due_definer;
-- file_report가 안의 함수를 부르고, 사건의 정책이 due_cases의 역할에도 걸려요.
GRANT USAGE ON SCHEMA momo_moderation_private TO momo_moderation_definer;
GRANT EXECUTE ON FUNCTION momo_moderation_private.requester_is_admin() TO momo_moderation_due_definer;

-- ---- 7. 역할 열이 무엇을 만지나 ------------------------------------------------------------------------------
-- 끝내는 함수(close_case)를 만드는 migration은 이 블록에 그 함수를 더해 다시 내고, 역할 파일 넷에도 똑같이 옮겨요. 처리 기록을 넣는 권한과
-- closed_by를 고치는 권한도 그때 줘요.
-- BEGIN moderation-lockdown (#8175; ADR-0241 section 5). Identical in the migration that last issued it,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. These tables say who
-- reported whom, so what each of the ten runtime roles may do is written here in full. momo_app reads them through their
-- policies and writes nothing: it calls the functions listed first below. Two columns are kept even from momo_app, the
-- ones that decide who may see a case (hidden_from, only_for): a policy needs no privilege to use a column, and in a case
-- that hides names those two would name the reporter. momo_notifier skips RLS and reads four columns: which case is due a
-- reminder, and which pictures a report holds. The other eight hold nothing. The functions belong to two NOLOGIN
-- NOBYPASSRLS roles; the one that looks across workspaces reads ids and times of due cases only. Idempotent and
-- order-proof (a pass before the tables or the roles exist finishes what it can, the pass after lands the rest), and it
-- fails loudly if the result is not what is written here.
DO $$
DECLARE
  tables text[] := ARRAY['moderation_case', 'moderation_report', 'moderation_reporter', 'moderation_action'];
  app_functions text[] := ARRAY[
    'momo_moderation_private.requester_is_admin()',
    'momo_moderation_private.behind_member(uuid, uuid)',
    'momo_moderation_private.file_report(uuid, text, uuid, text, text, uuid[], boolean, text[])',
    'momo_moderation_private.due_cases(integer)',
    'momo_moderation_private.purge_due(uuid, uuid)',
    'momo_moderation_private.remind_case(uuid, uuid)',
    'momo_moderation_private.holds_file(uuid, uuid)'
  ];
  inner_functions text[] := ARRAY[
    'momo_moderation_private.admins_of(uuid)',
    'momo_moderation_private.expire_cases(uuid, uuid[])',
    'momo_moderation_private.place_report(uuid, uuid, text, uuid, text, text, uuid[], boolean, text[], timestamptz)'
  ];
  t text;
  f text;
  r text;
  p text;
BEGIN
  IF to_regclass('public.moderation_case') IS NULL THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
  END LOOP;
  REVOKE ALL ON SCHEMA momo_moderation_private FROM PUBLIC;
  FOREACH f IN ARRAY app_functions || inner_functions LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
          WHERE q.oid = to_regprocedure(f) AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
            AND o.rolname = CASE WHEN f LIKE '%.due_cases(%' THEN 'momo_moderation_due_definer' ELSE 'momo_moderation_definer' END
       ) THEN
      RAISE EXCEPTION '% must be owned by its own NOLOGIN NOSUPERUSER NOBYPASSRLS role', f;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY[
    'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
    'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'momo_github_signal_pr_worker'
  ] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF pg_has_role(r, 'momo_moderation_definer', 'MEMBER') OR pg_has_role(r, 'momo_moderation_due_definer', 'MEMBER') THEN
      RAISE EXCEPTION 'runtime role % must not be a member of a moderation function role', r;
    END IF;
    FOREACH t IN ARRAY tables LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
    END LOOP;
    EXECUTE format('REVOKE ALL ON SCHEMA momo_moderation_private FROM %I', r);
    IF r = 'momo_app' THEN
      GRANT SELECT ON TABLE public.moderation_report, public.moderation_reporter, public.moderation_action TO momo_app;
      GRANT SELECT (id, workspace_id, message_id, member_id, expression_id, target_id, names_shown, opened_at, remind_at,
                    closed_at, outcome, closed_by, purged_at) ON public.moderation_case TO momo_app;
      GRANT USAGE ON SCHEMA momo_moderation_private TO momo_app;
    ELSIF r = 'momo_notifier' THEN
      GRANT SELECT (id, workspace_id, remind_at) ON public.moderation_case TO momo_notifier;
      GRANT SELECT (avatar_media_id) ON public.moderation_report TO momo_notifier;
    END IF;
    FOREACH t IN ARRAY tables LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p)
           IS DISTINCT FROM (r = 'momo_app' AND p = 'SELECT' AND t <> 'moderation_case') THEN
          RAISE EXCEPTION 'role % does not hold exactly what is written here: % on %', r, p, t;
        END IF;
      END LOOP;
      IF has_any_column_privilege(r, 'public.' || t, 'INSERT, UPDATE, REFERENCES')
         OR has_any_column_privilege(r, 'public.' || t, 'SELECT') IS DISTINCT FROM
            (r = 'momo_app' OR (r = 'momo_notifier' AND t IN ('moderation_case', 'moderation_report'))) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: columns of %', r, t;
      END IF;
    END LOOP;
    IF has_schema_privilege(r, 'momo_moderation_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may use schema momo_moderation_private, not %', r;
    END IF;
    FOREACH f IN ARRAY app_functions || inner_functions LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF r = 'momo_app' AND f = ANY (app_functions) THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO momo_app', f);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM (r = 'momo_app' AND f = ANY (app_functions)) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: running %', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END moderation-lockdown

-- ---- 8. 숨긴 이모티콘을 되살리는 길 하나 ------------------------------------------------------------------------
-- 167번의 몸통에서 hidden → active 갈래만 바꿔요.
CREATE OR REPLACE FUNCTION expression_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- A tenant deletion may cascade; a living tenant's names never disappear.
    IF EXISTS (SELECT 1 FROM workspace WHERE id=OLD.workspace_id) THEN
      RAISE EXCEPTION 'expression name tombstones are permanent' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  ELSIF TG_TABLE_NAME IN ('expression_image','expression_draft_image') THEN
    RAISE EXCEPTION 'expression pixels are immutable' USING ERRCODE = '23514';
  ELSIF TG_TABLE_NAME = 'expression' THEN
    IF (to_jsonb(NEW) - ARRAY['display_name','tags','status','version','hidden_at','deleted_at']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['display_name','tags','status','version','hidden_at','deleted_at']) OR
       (OLD.status = 'deleted' AND NEW.status <> 'deleted') THEN
      RAISE EXCEPTION 'expression identity is immutable' USING ERRCODE = '23514';
    END IF;
    -- A hidden expression comes back in one way only (#8175): an administrator restored it from its case in this same
    -- transaction. Nested on purpose, so that a role without access to the case tables can still make every other change.
    IF OLD.status = 'hidden' AND NEW.status = 'active' THEN
      IF NOT EXISTS (SELECT 1 FROM public.moderation_action AS a
                       JOIN public.moderation_case AS c ON c.workspace_id = a.workspace_id AND c.id = a.case_id
                      WHERE c.workspace_id = OLD.workspace_id AND c.expression_id = OLD.id
                        AND a.action = 'restore_expression' AND a.acted_at = now()) THEN
        RAISE EXCEPTION 'expression identity is immutable' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    -- A draft: everything but revision/state/code/submission/receipt is fixed once inserted, and
    -- `origin` moves in exactly one way (167): when the draft is `expired`, the agent's words in
    -- it are blanked. The new origin must be the old one with `prompt` set to JSON null, nothing else.
    IF OLD.state = 'activated' OR
       (to_jsonb(NEW) - ARRAY['revision','state','code','submitted_by','submitted_revision','submitted_sha256','receipt','origin']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['revision','state','code','submitted_by','submitted_revision','submitted_sha256','receipt','origin']) OR
       (NEW.origin IS DISTINCT FROM OLD.origin AND NOT
         (NEW.state = 'expired' AND NEW.origin = jsonb_set(OLD.origin, '{prompt}', 'null'::jsonb))) THEN
      RAISE EXCEPTION 'draft identity and receipt are immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- ---- 9. 옛 이모티콘 신고 옮기기 ------------------------------------------------------------------------------
-- 이 구간은 다시 돌려도 돼요. 옛 표는 앞 판으로 되돌릴 때를 위해 한 판 남겨요. 버리는 migration이 맨 앞의 두 잠금(MOVE LOCK)부터 잡고, 그
-- 사이에 쌓인 줄을 이 구간으로, 감사를 1번 구간으로 한 번 더 옮기고 비워요. 그때는 신고가 들어오고 있으니 사건 표를 잠가요. 신고하기는 모두
-- 사건 표의 줄 잠금을 지나서 여기서 기다려요.
-- 에이전트가 제안한 것은 처음 시킨 사람을 SQL이 알 수 없어서 「모름」이에요(이름과 한 줄 0). 지운 이모티콘은 볼 것이 없어서 신고한 사람의 줄만
-- 처리된 것으로 옮겨요. 알림은 예약하지 않아요. 비우는 날은 옮긴 날부터 세요.
-- MOVE START
LOCK TABLE public.moderation_case IN EXCLUSIVE MODE;
DO $$
DECLARE
  o record;
BEGIN
  FOR o IN
    SELECT r.workspace_id, r.reporter_id, r.expression_id, r.reason, r.detail, r.created_at, e.proposed_by IS NOT NULL AS by_agent
      FROM public.expression_report AS r
      JOIN public.expression AS e ON e.workspace_id = r.workspace_id AND e.id = r.expression_id
     ORDER BY r.workspace_id, r.created_at, r.id
  LOOP
    PERFORM momo_moderation_private.place_report(
      o.workspace_id, o.reporter_id, 'expression', o.expression_id, o.reason, o.detail, '{}', o.by_agent, NULL, o.created_at);
  END LOOP;
  DELETE FROM public.expression_report;
END $$;
-- MOVE END
