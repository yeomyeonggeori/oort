-- 처리함의 함수: 끝내기 · 명단 굳히기 · 알릴 사건 찾기, 비우기가 저장소까지 끝내게 하기 (#8175, ADR-0241 5절의 ①에 이어서).
--
-- 불변식:
--   * 끝내기(close_case)는 사건을 잠근 다음 볼 사람인지 · 앱이 본 상태 그대로인지 · 안 비웠는지 · 신고한 본인의 조건을 다시 봐요. 볼 수
--     없는 사람의 답은 없는 사건과 같고, 그 사람은 잠금을 기다리지도 않아요.
--   * 처리 기록에는 실제로 한 것만 적어요. 무엇을 할지는 이 함수가 정해서 돌려주고, 글 지우기와 내보내기는 서버가 같은 거래에서 해요. 하나라도
--     거절되면 거래가 통째로 없던 일이 돼요.
--   * 사건을 못 봐야 할 사람이 소유자나 관리자가 되면, 그 순간의 볼 사람으로 명단을 굳혀요(freeze_cases). 신고가 그 사이에 들어와도 빠지지 않아요.
--   * 누가 시켰는지 모르는 1:1이나 그룹의 글이면, 그 방에 한 번이라도 앉았던 사람은 그 사건을 못 봐요. 나갔어도, 뒤에 관리자가 돼도 같아요.
--   * 저작권이나 얼굴로 신고된 적이 있는 이모티콘은 되살리지 않아요. 그 신고를 비워도, 볼 사람이 없던 신고여도 같아요(stays_hidden).
--   * 처리함에서 지운 글의 파일은, 저장소가 잠깐 안 돼도 다음 비우기가 다시 지워요. 끝내 안 지워지는 파일이 다른 파일을 막지 않아요(files_named_at).
--   * 이 함수들도 momo_app만 부르고, 표에 바로 쓰는 것은 아무도 못 해요. momo_notifier는 이제 사건 표를 안 읽어요.
--   * 글을 지울 때마다 그 글이 깨운 실행과 그 글인 승인 카드를 찾아요(D7 ④). 색인 둘이 그 자리예요.
--   * schema_v0.sql과 지난 migration은 고치지 않아요.
--
-- 잠그는 차례: 멤버십(내보낼 때와 역할을 바꿀 때) → 이모티콘 목록 → 명단(momo.moderation.roles) → 신고한 사람 → 대상 → 사건 줄 → 신고한
-- 사람들의 줄. 실행 · 승인 · 글 · 일감은 그 뒤예요.

SET LOCAL lock_timeout = '5s';
-- 정책을 우회하지 못하는 역할로 돌면 조용히 0줄을 채우는 대신 오류로 멈춰요 (338번과 같아요).
SET LOCAL row_security = off;

-- ---- 1. 열과 권한 ----------------------------------------------------------------------------------------
-- 쓴 사람이 지우는 길도 이 둘을 찾아서, 색인이 없으면 글 하나를 지울 때마다 모든 실행과 승인을 읽어요. 만드는 데 오래 걸릴 수 있어서, 읽기까지
-- 막는 아래의 잠금보다 먼저 해요.
CREATE INDEX agent_run_trigger_message_idx ON public.agent_run (trigger_message_id) WHERE trigger_message_id IS NOT NULL;
CREATE INDEX approval_request_message_idx ON public.approval (request_message_id) WHERE request_message_id IS NOT NULL;

-- 되살리지 않는 이모티콘이에요. 신고의 까닭은 사본과 함께 비우고, 볼 사람이 없는 신고는 까닭을 안 남겨서, 이모티콘의 줄에 적어 둬요. 참과 거짓
-- 하나예요. 누가 · 언제 · 어느 까닭으로 신고했는지는 없어요. 신고하기처럼 사건 표보다 먼저 잠가요.
ALTER TABLE public.expression ADD COLUMN stays_hidden boolean NOT NULL DEFAULT false;

-- 비운 사건인데 저장소에서 아직 못 지운 파일이 남았으면, 그 번호를 마지막으로 돌려준 때예요. 비우기가 세우고 내려요. 없으면 저장소가 잠깐 안 됐을
-- 때 그 파일을 다시 찾을 길이 없고, 때가 아니라 참 · 거짓이면 늘 같은 것부터 물어서 뒤의 것이 밀려요.
ALTER TABLE public.moderation_case ADD COLUMN files_named_at timestamptz;
ALTER TABLE public.moderation_case ADD CONSTRAINT moderation_case_files_named_ck CHECK (files_named_at IS NULL OR purged_at IS NOT NULL);
CREATE INDEX moderation_case_files_named_idx ON public.moderation_case (files_named_at) WHERE files_named_at IS NOT NULL;

COMMENT ON COLUMN public.moderation_case.only_for IS
  'ADR-0241 D2 (#8175): the roster this case is frozen to, NULL when it is not. A roster frozen after the case was opened also holds the id of the case itself (freeze_cases), so that it is never empty and never equal to another one. That id is nobody''s.';
COMMENT ON COLUMN public.moderation_case.files_named_at IS
  'ADR-0241 D3 (#8175): purged, and files of the message that was deleted from the desk are still in the archive: when purge_due last named them. NULL when none is left. due_files names the case again until they are gone, the longest waiting first.';
COMMENT ON COLUMN public.expression.stays_hidden IS
  'ADR-0241 D7 (#8175): reported at least once for its rights or a face, or by a report whose reason was not kept. The desk does not restore it. Set by place_report, never unset (expression_immutable). Says nothing about who, when or which.';

GRANT INSERT (workspace_id, case_id, actor_id, action, message_deleted, note) ON public.moderation_action TO momo_moderation_definer;
GRANT UPDATE (closed_by, only_for, files_named_at) ON public.moderation_case TO momo_moderation_definer;
GRANT SELECT (stays_hidden), UPDATE (stays_hidden) ON public.expression TO momo_moderation_definer;
GRANT SELECT (remind_at, files_named_at) ON public.moderation_case TO momo_moderation_due_definer;

-- 모든 공간을 보는 역할에는 할 일이 있는 사건만 보여요: 비울 때가 된 것 · 지울 파일이 남은 것 · 알릴 때가 된 것.
ALTER POLICY moderation_case_due ON public.moderation_case
  USING (
    (purged_at IS NULL AND (opened_at <= now() - interval '180 days' OR closed_at <= now() - interval '30 days'))
    OR files_named_at IS NOT NULL
    OR remind_at <= now()
  );

-- ---- 2. 누가 보고, 누가 지우나 ---------------------------------------------------------------------------------
-- 지금 이 사건을 볼 사람. 번호 차례예요. 안에서만 불러요.
CREATE FUNCTION momo_moderation_private.viewers_of(p_workspace_id uuid, p_hidden_from uuid[], p_only_for uuid[])
RETURNS uuid[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(array_agg(a ORDER BY a), '{}')
    FROM unnest(momo_moderation_private.admins_of(p_workspace_id)) AS a
   WHERE NOT (a = ANY (p_hidden_from)) AND (p_only_for IS NULL OR a = ANY (p_only_for));
$$;

-- 이 사람이 신고된 것을 치워도 되나(글 지우기와 이모티콘 되살리기). 스스로 신고한 것이 아니면 돼요. 스스로 신고했으면, 볼 사람이 자기 하나이고
-- 나를 뺀 얽힌 사람 가운데 나와 같거나 위 역할이 없을 때만이에요. 이 조건이 없으면 관리자가 스스로 신고해서 아무 글이나, 소유자의 글까지 혼자
-- 지울 수 있어요. 어느 사건으로 신고했는지는 안 가려요. 같은 글을 남이 또 신고했어도 내가 신고한 글이에요. 안에서만 불러요.
CREATE FUNCTION momo_moderation_private.own_report_allows(p_workspace_id uuid, p_case_id uuid, p_member_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.moderation_reporter AS l
                      WHERE l.workspace_id = c.workspace_id AND l.target_id = c.target_id AND l.reporter_id = p_member_id)
         OR (
           momo_moderation_private.viewers_of(c.workspace_id, c.hidden_from, c.only_for) = ARRAY[p_member_id]
           AND NOT EXISTS (
             SELECT 1 FROM public.workspace_membership AS other
               JOIN public.workspace_membership AS mine ON mine.workspace_id = other.workspace_id AND mine.member_id = p_member_id
              WHERE other.workspace_id = c.workspace_id AND other.member_id = ANY (c.hidden_from)
                AND (other.role = 'owner' OR (other.role = 'admin' AND mine.role = 'admin')))
         )
    FROM public.moderation_case AS c
   WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;
$$;

-- 지금 요청한 사람이 보는 이 사건에서, 신고된 것을 누가 치울 수 있나. 자세히를 그릴 때 묻고, 서버가 치우기 바로 앞에 한 번 더 물어요. close_case도
-- 같은 조건을 스스로 봐요.
--   you      요청한 사람이 할 수 있어요
--   another  스스로 신고한 것이라 이 사람은 못 해요. 이 사건을 볼 사람이 더 있어요
--   nobody   스스로 신고했고 볼 사람도 이 사람뿐이에요. 이 공간 안에서는 못 치워서, 화면이 서버 운영자의 문의처를 보여요
--   (NULL)   볼 수 없는 사건이에요. 없는 사건과 같아요
-- another는 볼 사람이 더 있다는 것만 말해요. 그 사람도 신고했는지는 말하지 않아요. 이름을 가린 신고에서는 그것이 곧 신고한 사람이에요.
CREATE FUNCTION momo_moderation_private.who_takes_down(p_workspace_id uuid, p_case_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_me uuid := NULLIF(current_setting('app.requester_member_id', true), '')::uuid;
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'who_takes_down runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN (
    SELECT CASE WHEN momo_moderation_private.own_report_allows(p_workspace_id, p_case_id, v_me) THEN 'you'
                WHEN cardinality(seen.by_whom) > 1 THEN 'another'
                ELSE 'nobody' END
      FROM (SELECT momo_moderation_private.viewers_of(c.workspace_id, c.hidden_from, c.only_for) AS by_whom
              FROM public.moderation_case AS c WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id) AS seen
     WHERE v_me = ANY (seen.by_whom));
END $$;

-- ---- 3. 끝내기 --------------------------------------------------------------------------------------------
-- 처리함에서 누른 것 하나. 처리한 사람은 인자가 아니라 요청자 값에서 읽어요. 부르는 쪽은 내보낼 때 멤버십을, 이모티콘이면 목록을 먼저 잠가요.
--   p_action          keep · delete_message · remove_member · restore_expression · delete_expression · note
--   p_seen            앱이 본 상태: open(열림) · kept(그대로 둠). note에는 안 봐요
--   p_delete_message  내보내며 「이 글도 지우기」. remove_member에만이에요
--   p_note            note에만, 500자까지
--   result            done              했어요. 아래의 할 일을 서버가 같은 거래에서 이어서 해요
--                     not_found         없거나, 볼 수 없는 사건이에요. 둘을 가르지 않아요
--                     case_closed       앱이 본 상태가 아니에요. 남이 먼저 끝냈거나 내용을 비웠어요
--                     wrong_target      이 사건에는 안 되는 일이에요
--                     own_report        스스로 신고한 것이라 이 사람 혼자서는 못 치워요
--                     other_reasons     저작권이나 얼굴로 신고된 적이 있어서 되살리지 못해요
--   now_ended_as      이 사건의 결과(moderation_case.outcome). 메모만 남긴 열린 사건이면 비어요
--   message_to_delete · member_to_remove · expression_to_change  서버가 이어서 할 일이에요
--   told              「다시 읽어요」를 받을 사람이에요: 볼 사람과 신고한 사람. 누가 신고했는지는 가르지 않아요
-- 신고된 사람이 이미 나갔으면 내보내기는 건너뛰고, 실제로 한 것만 적어요. 오류는 셋이에요: 42501 공간이 어긋남, 22023 받지 않는 값, 55P03 잠금을 5초
-- 안에 못 잡음(다시 부르면 돼요).
CREATE FUNCTION momo_moderation_private.close_case(
  p_workspace_id uuid, p_case_id uuid, p_action text, p_seen text, p_delete_message boolean, p_note text
)
RETURNS TABLE (
  result text, now_ended_as text, message_to_delete uuid, member_to_remove uuid, expression_to_change uuid, told uuid[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_me      uuid := NULLIF(current_setting('app.requester_member_id', true), '')::uuid;
  v_note    text := NULLIF(btrim(p_note, E' \t\r\n'), '');
  v_with    boolean := coalesce(p_delete_message, false);
  v_case    record;
  v_viewers uuid[];
  v_person  uuid;
  v_here    boolean := false;
  v_delete  boolean;
  v_word    text := p_action;
  v_outcome text;
  v_told    uuid[] := '{}';
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'close_case runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_action IN ('keep', 'delete_message', 'remove_member', 'restore_expression', 'delete_expression', 'note')
      AND (p_action = 'note' OR p_seen IN ('open', 'kept'))
      AND (NOT v_with OR p_action = 'remove_member')
      AND CASE WHEN p_action = 'note' THEN char_length(v_note) <= 500 ELSE p_note IS NULL END) IS NOT TRUE THEN
    RAISE EXCEPTION 'the desk does not take this action, state or note' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 역할 바꾸기는 굳힐 사건의 줄을 고쳐요. 그 줄을 여기서 쥐고 있으면, 역할을 바꾸는 사람이 기다린 시간이나 오류로 그 멤버의 사건이 있는지 알아요.
  -- 그래서 신고하기처럼 「명단」 잠금부터 나눠 쥐어요. 누구의 사건이든, 없는 사건이든 역할 바꾸기는 똑같이 기다려요.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('momo.moderation.roles:' || p_workspace_id, 0));

  -- 볼 수 없는 사람은 여기서 끝나요. 남이 이 사건을 처리하는 동안 기다린 시간으로도 사건이 있는지 알 수 없게, 잠그기 전에 봐요.
  SELECT momo_moderation_private.viewers_of(c.workspace_id, c.hidden_from, c.only_for) INTO v_viewers
    FROM public.moderation_case AS c WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;
  IF (v_me = ANY (v_viewers)) IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;
  -- 잠근 다음의 문장들은 새로 읽어요. 기다리는 사이에 끝났거나, 내가 내려갔거나, 명단이 굳었을 수 있어요.
  SELECT c.* INTO v_case
    FROM public.moderation_case AS c WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id FOR UPDATE;
  v_viewers := momo_moderation_private.viewers_of(p_workspace_id, v_case.hidden_from, v_case.only_for);
  IF (v_me = ANY (v_viewers)) IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;

  IF v_case.purged_at IS NOT NULL
     OR (p_action <> 'note' AND p_seen IS DISTINCT FROM CASE WHEN v_case.closed_at IS NULL THEN 'open' ELSE v_case.outcome END)
     OR (p_action = 'keep' AND v_case.closed_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'case_closed'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;
  IF p_action = 'note' THEN
    INSERT INTO public.moderation_action (workspace_id, case_id, actor_id, action, note)
      VALUES (p_workspace_id, p_case_id, v_me, 'note', v_note);
    RETURN QUERY SELECT 'done'::text, v_case.outcome, NULL::uuid, NULL::uuid, NULL::uuid, v_viewers;
    RETURN;
  END IF;

  IF v_case.message_id IS NOT NULL THEN
    -- 처리하는 사람이 그 방에 없거나, 나갔다 와서 앞의 글이 안 보이는 방일 수 있어요. 글의 정책은 요청자를 보니까 이 문장에서만 비워요.
    PERFORM set_config('app.requester_member_id', '', true);
    SELECT m.author_member_id INTO v_person
      FROM public.message AS m WHERE m.workspace_id = p_workspace_id AND m.id = v_case.message_id;
    PERFORM set_config('app.requester_member_id', v_me::text, true);
  END IF;
  -- 내보낼 수 있는 것은 사람뿐이에요. 에이전트 · 웹훅의 이름이 신고된 것이면 비어요.
  SELECT m.id INTO v_person
    FROM public.member AS m
   WHERE m.workspace_id = p_workspace_id AND m.id = coalesce(v_case.member_id, v_person) AND m.kind = 'human';
  IF NOT (CASE p_action
            WHEN 'delete_message' THEN v_case.message_id IS NOT NULL
            WHEN 'remove_member' THEN v_person IS NOT NULL
            WHEN 'delete_expression' THEN v_case.expression_id IS NOT NULL
            -- 지운 이모티콘은 되살릴 그림이 없어요.
            WHEN 'restore_expression' THEN EXISTS (
              SELECT 1 FROM public.expression AS e
               WHERE e.workspace_id = p_workspace_id AND e.id = v_case.expression_id AND e.status <> 'deleted')
            ELSE true
          END) THEN
    RETURN QUERY SELECT 'wrong_target'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;

  v_delete := v_case.message_id IS NOT NULL AND (p_action = 'delete_message' OR v_with);
  IF (v_delete OR p_action = 'restore_expression')
     AND momo_moderation_private.own_report_allows(p_workspace_id, p_case_id, v_me) IS NOT TRUE THEN
    RETURN QUERY SELECT 'own_report'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;
  -- 이 사건의 까닭이 아니라 이모티콘에 적어 둔 것을 봐요. 이 사건의 것만 보면, 올린 관리자가 제 이모티콘을 「그 밖」으로 신고해서 남의 저작권 신고를
  -- 되돌려요. 남아 있는 신고를 모두 봐도, 비운 신고와 볼 사람이 없던 신고의 까닭은 거기에 없어요.
  IF p_action = 'restore_expression' AND EXISTS (
       SELECT 1 FROM public.expression AS e
        WHERE e.workspace_id = p_workspace_id AND e.id = v_case.expression_id AND e.stays_hidden) THEN
    RETURN QUERY SELECT 'other_reasons'::text, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, '{}'::uuid[];
    RETURN;
  END IF;

  IF p_action = 'remove_member' THEN
    -- 부르는 쪽이 멤버십을 잠가서, 여기서 본 것이 내보낼 때까지 그대로예요.
    v_here := EXISTS (SELECT 1 FROM public.workspace_membership AS w
                       WHERE w.workspace_id = p_workspace_id AND w.member_id = v_person);
    v_word := CASE WHEN v_here THEN 'remove_member' WHEN v_delete THEN 'delete_message' ELSE 'keep' END;
  END IF;
  v_outcome := CASE v_word
    WHEN 'keep' THEN 'kept'
    WHEN 'delete_message' THEN 'message_deleted'
    WHEN 'remove_member' THEN CASE WHEN v_delete THEN 'message_deleted_member_removed' ELSE 'member_removed' END
    WHEN 'restore_expression' THEN 'expression_restored'
    WHEN 'delete_expression' THEN 'expression_deleted'
  END;
  -- 이미 그대로 둔 사건에서, 나간 사람을 내보내려 했고 지울 글도 없으면 한 일이 없어요. 줄도 결과도 그대로예요.
  IF NOT (v_word = 'keep' AND v_case.closed_at IS NOT NULL) THEN
    INSERT INTO public.moderation_action (workspace_id, case_id, actor_id, action, message_deleted)
      VALUES (p_workspace_id, p_case_id, v_me, v_word, v_word = 'remove_member' AND v_delete);
    -- 닫은 때는 처음 것 그대로예요. 비우는 날을 여기서 세요.
    UPDATE public.moderation_case AS c
       SET outcome = v_outcome, closed_by = v_me, closed_at = coalesce(c.closed_at, now()), remind_at = NULL
     WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;
    UPDATE public.moderation_reporter AS l SET state = 'handled'
      FROM public.moderation_report AS r
     WHERE r.workspace_id = p_workspace_id AND r.case_id = p_case_id
       AND l.workspace_id = r.workspace_id AND l.report_id = r.id AND l.state = 'received';
  END IF;

  v_told := ARRAY(
    SELECT unnest(v_viewers)
    UNION
    SELECT l.reporter_id FROM public.moderation_reporter AS l
      JOIN public.moderation_report AS r ON r.workspace_id = l.workspace_id AND r.id = l.report_id
     WHERE r.workspace_id = p_workspace_id AND r.case_id = p_case_id
     ORDER BY 1);
  RETURN QUERY SELECT 'done'::text, v_outcome, CASE WHEN v_delete THEN v_case.message_id END,
    CASE WHEN v_here THEN v_person END,
    CASE WHEN p_action IN ('restore_expression', 'delete_expression') THEN v_case.expression_id END, v_told;
END $$;

-- ---- 4. 명단 굳히기 ----------------------------------------------------------------------------------------
-- 이 멤버가 방금 소유자나 관리자가 됐어요. 이 사람을 뺀 사건 가운데 명단이 안 굳은 것을 지금 볼 사람으로 굳혀요. 굳히지 않으면 이 사람이 뒤에
-- 세운 관리자가 앞 사건을 봐요. 역할을 바꾸는 거래 안에서, 바꾼 다음에 불러요.
--   * 이름을 가린 사건은 이 사람이 신고한 것도 굳혀요. 얽힌 사람이 스스로 신고하면 그 사건의 hidden_from에서 빠져요. 그것만 안 굳으면, 뒤에
--     세운 관리자에게 보이는 사건이 곧 이 사람이 신고한 것이에요.
--   * 끝난 사건도 굳혀요. 내용을 비울 때까지 볼 수 있어서예요.
--   * 명단에 사건 자신의 번호를 함께 적어요. 볼 사람이 0명이어도 「안 굳힘」이 되지 않고, 이미 굳은 다른 사건과 같은 명단이 되어 역할 바꾸기가
--     유일 색인에 걸리지도 않아요. 그래서 뒤에 온 신고는 이 사건에 이어지지 않고 새 사건을 열어요.
--   * 돌려주는 것도 남기는 것도 없어요. 사건이 있었는지가 역할을 바꾼 사람에게 드러나지 않아요.
CREATE FUNCTION momo_moderation_private.freeze_cases(p_workspace_id uuid, p_member_id uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'freeze_cases runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- 역할을 읽고 있는 신고가 끝나기를 기다려요. 그 신고가 연 사건까지 아래 문장이 봐요. 처리함에서 누르고 있는 것도 모두 기다려서, 아래 문장이 이 멤버의
  -- 사건 때문에 더 기다리지 않아요.
  PERFORM pg_advisory_xact_lock(hashtextextended('momo.moderation.roles:' || p_workspace_id, 0));
  UPDATE public.moderation_case AS c
     SET only_for = momo_moderation_private.viewers_of(c.workspace_id, c.hidden_from, NULL) || c.id
   WHERE c.workspace_id = p_workspace_id AND c.only_for IS NULL
     AND (p_member_id = ANY (c.hidden_from)
          OR (NOT c.names_shown AND EXISTS (
                SELECT 1 FROM public.moderation_report AS r
                  JOIN public.moderation_reporter AS l ON l.workspace_id = r.workspace_id AND l.report_id = r.id
                 WHERE r.workspace_id = c.workspace_id AND r.case_id = c.id AND l.reporter_id = p_member_id)));
END $$;

-- ---- 5. 신고 받기 -----------------------------------------------------------------------------------------
-- 338번의 몸통에서 둘을 고쳐요. 하나, 저작권이나 얼굴로 신고하면 이모티콘에 적어 둬요(stays_hidden). 둘, 누가 시켰는지 모르는 DM의 글이면 그 방에
-- 한 번이라도 앉았던 사람을 모두 얽힌 사람으로 봐요. 338번은 지금 앉아 있는 소유자 · 관리자만 봤어요. 나머지는 338번의 설명 그대로예요.
CREATE OR REPLACE FUNCTION momo_moderation_private.place_report(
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
    -- 이모티콘에도 적어 둬요. 볼 사람이 없으면 까닭을 안 남기고, 남긴 것도 사건과 함께 비워요. 하루 한도를 넘은 신고면 부르는 쪽이 되돌려요.
    UPDATE public.expression AS e SET stays_hidden = true
     WHERE e.workspace_id = p_workspace_id AND e.id = p_target_id AND NOT e.stays_hidden AND p_reason IN ('copyright', 'face');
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
    -- 누가 시켰는지 모르는 DM의 글이면, 그 방에 앉은 사람 누구나 시켰을 수 있어요. 지금 앉아 있는지도 지금의 역할도 안 봐요. 신고하기 전에 나갈 수
    -- 있고, 뒤에 관리자가 될 수 있어서예요(그 순간 freeze_cases가 이 명단을 보고 굳혀요). 신고한 본인도 여기서는 넣어요. 빼면 방의 하나뿐인
    -- 관리자가 신고했을 때만 명단을 안 굳혀서, 뒤에 세운 관리자에게 사건이 보이는지로 누가 신고했는지 알게 돼요. 본인은 바로 아래에서 빼요.
    v_people := v_people || ARRAY(
      SELECT s.member_id FROM public.membership AS s
       WHERE s.workspace_id = p_workspace_id AND s.channel_id = v_channel);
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

-- 338번의 몸통에서 「명단」 잠금 한 줄만 더해요. 신고는 역할을 읽기 전에 이 잠금을 나눠 쥐고, 굳히기는 역할을 바꾼 다음에 혼자 쥐어요. 그래서 신고가
-- 옛 역할로 연 사건은 굳히기가 꼭 봐요. 나머지는 338번의 설명 그대로예요.
CREATE OR REPLACE FUNCTION momo_moderation_private.file_report(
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

  PERFORM pg_advisory_xact_lock_shared(hashtextextended('momo.moderation.roles:' || p_workspace_id, 0));
  RETURN QUERY SELECT * FROM momo_moderation_private.place_report(
    p_workspace_id, v_me, p_target_kind, p_target_id, p_reason, p_note, p_entangled, p_unknown, p_card_words, NULL);
END $$;

-- 338번의 몸통에서 stays_hidden을 세우는 것만 열어요. 내리는 것은 아무도 못 해요.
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
    IF (to_jsonb(NEW) - ARRAY['display_name','tags','status','version','hidden_at','deleted_at','stays_hidden']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['display_name','tags','status','version','hidden_at','deleted_at','stays_hidden']) OR
       (OLD.stays_hidden AND NOT NEW.stays_hidden) OR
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

-- 이미 있는 신고로 한 번 채워요. 사본이 없는 줄은 까닭을 몰라서(338번이 옮긴 것 가운데 볼 사람이 없던 것), 되살리지 않는 쪽으로 봐요.
-- FILL START
UPDATE public.expression AS e SET stays_hidden = true
 WHERE NOT e.stays_hidden
   AND (EXISTS (SELECT 1 FROM public.moderation_report AS r
                  JOIN public.moderation_case AS c ON c.workspace_id = r.workspace_id AND c.id = r.case_id
                 WHERE c.workspace_id = e.workspace_id AND c.expression_id = e.id AND r.reason <> 'other')
        OR EXISTS (SELECT 1 FROM public.moderation_reporter AS l
                    WHERE l.workspace_id = e.workspace_id AND l.expression_id = e.id AND l.report_id IS NULL));
-- FILL END

-- ---- 6. 비우기 · 알릴 사건 --------------------------------------------------------------------------------------
-- 비웠는데 저장소에 파일이 남은 사건. 번호를 돌려준 지 오래된 것부터예요. 그래서 끝내 안 지워지는 파일이 있어도 다른 파일의 차례가 와요. 새로 비울
-- 것은 338번의 due_cases가 따로 찾고, 부르는 쪽이 그것부터 해요. 공간 값 없이 부르고 번호만 돌려줘요.
CREATE FUNCTION momo_moderation_private.due_files(p_limit integer)
RETURNS TABLE (workspace_id uuid, case_id uuid)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.workspace_id, c.id
    FROM public.moderation_case AS c
   WHERE c.files_named_at IS NOT NULL
   ORDER BY c.files_named_at, c.id
   LIMIT least(greatest(p_limit, 1), 200);
$$;

-- 338번의 것에 셋을 더해요. 하나, 같은 대상의 비우기와 신고를 한 줄로 세워요. 나뉜 두 사건을 함께 비우면 서로 「저쪽이 파일을 쥐고 있다」고 보고 둘 다
-- 파일을 남겨요. 둘, 다른 사건이 쥔 파일은 돌려주지 않아요. 그 사건을 비울 때 나와요. 셋, 돌려준 파일이 저장소와 표에서 없어질 때까지
-- files_named_at에 돌려준 때를 적어 둬요. 이미 비운 사건도 그동안은 다시 불러서 남은 파일을 받아요.
--   purged        이번에 비웠어요. 때가 안 됐거나 이미 비웠으면 거짓이에요
--   message_files 저장소에서 지울 첨부 번호예요. 신고된 글을 처리함에서 지웠을 때만 있어요
CREATE OR REPLACE FUNCTION momo_moderation_private.purge_due(p_workspace_id uuid, p_case_id uuid)
RETURNS TABLE (purged boolean, message_files uuid[])
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_target uuid;
  v_case   record;
  v_files  uuid[];
BEGIN
  IF p_workspace_id IS NULL
     OR p_workspace_id IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN
    RAISE EXCEPTION 'purge_due runs inside the transaction of its own workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.target_id INTO v_target
    FROM public.moderation_case AS c WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('momo.moderation.target:' || p_workspace_id || v_target, 0));
  END IF;
  SELECT c.message_id, c.closed_at, c.purged_at, least(c.opened_at + interval '180 days', c.closed_at + interval '30 days') AS due_at
    INTO v_case
    FROM public.moderation_case AS c
   WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id AND (c.purged_at IS NULL OR c.files_named_at IS NOT NULL) FOR UPDATE;
  IF NOT FOUND OR (v_case.purged_at IS NULL AND v_case.due_at > now()) THEN
    RETURN QUERY SELECT false, '{}'::uuid[];
    RETURN;
  END IF;

  IF v_case.purged_at IS NULL THEN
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
  END IF;

  v_files := ARRAY(
    SELECT t.id FROM public.attachment AS t
     WHERE t.workspace_id = p_workspace_id AND t.message_id = v_case.message_id
       AND EXISTS (SELECT 1 FROM public.moderation_action AS a
                     JOIN public.moderation_case AS c ON c.workspace_id = a.workspace_id AND c.id = a.case_id
                    WHERE c.workspace_id = p_workspace_id AND c.target_id = v_case.message_id
                      AND (a.action = 'delete_message' OR a.message_deleted))
       AND NOT EXISTS (SELECT 1 FROM public.moderation_report AS r
                        WHERE r.workspace_id = p_workspace_id AND t.id = ANY (r.attachment_ids))
     ORDER BY t.id);
  UPDATE public.moderation_case AS c
     SET purged_at = coalesce(c.purged_at, now()), files_named_at = CASE WHEN v_files <> '{}' THEN now() END
   WHERE c.workspace_id = p_workspace_id AND c.id = p_case_id;
  RETURN QUERY SELECT v_case.purged_at IS NULL, v_files;
END $$;

-- 하루가 되기 전에 한 번 더 알릴 사건. 오래된 것부터예요. 공간 값 없이 부르고 번호만 돌려줘요. 알리는 쪽은 그 공간의 거래에서 remind_case로 다시
-- 묻고, 같은 거래에서 알림을 걸어요. remind_case가 「다음에 알릴 때」를 비워서, 알림을 걸지 않고 부르면 그 사건은 다시 안 알려요.
CREATE FUNCTION momo_moderation_private.due_reminders(p_limit integer)
RETURNS TABLE (workspace_id uuid, case_id uuid)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.workspace_id, c.id
    FROM public.moderation_case AS c
   WHERE c.closed_at IS NULL AND c.remind_at <= now()
   ORDER BY c.remind_at, c.id
   LIMIT least(greatest(p_limit, 1), 200);
$$;

COMMENT ON FUNCTION momo_moderation_private.close_case(uuid, uuid, text, text, boolean, text) IS
  'ADR-0241 D7 (#8175): judge one press on the desk under the lock of its case, write down what really happens and answer what the caller must do in the same transaction. Whoever may not see the case gets the answer of a missing one.';
COMMENT ON FUNCTION momo_moderation_private.who_takes_down(uuid, uuid) IS
  'ADR-0241 D7 (#8175): who may take down what this case is about, seen by the bound requester, who may have reported it themselves. The server asks right before it does; close_case judges the same by itself.';
COMMENT ON FUNCTION momo_moderation_private.freeze_cases(uuid, uuid) IS
  'ADR-0241 D2 (#8175): a member became an owner or an administrator; freeze the cases kept from them to those who may see them now. Answers nothing.';
COMMENT ON FUNCTION momo_moderation_private.due_reminders(integer) IS
  'ADR-0241 D7 (#8175): the open cases due their one more reminder, as (workspace, case) ids.';
COMMENT ON FUNCTION momo_moderation_private.due_files(integer) IS
  'ADR-0241 D3 (#8175): the purged cases whose files are still in the archive, as (workspace, case) ids: the ones named longest ago first.';
COMMENT ON FUNCTION momo_moderation_private.purge_due(uuid, uuid) IS
  'ADR-0241 D3 (#8175): empty one case whose time has come and name the files to delete. Asked again until none is left. Takes no period.';

-- 새 함수의 주인을 정해요. 주인을 바꾸려면 잠깐 스키마의 CREATE가 있어야 해요.
GRANT CREATE ON SCHEMA momo_moderation_private TO momo_moderation_definer, momo_moderation_due_definer;
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature, p.proname FROM pg_proc AS p
            WHERE p.pronamespace = 'momo_moderation_private'::regnamespace LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', f.signature,
      CASE WHEN f.proname ~ '^due_' THEN 'momo_moderation_due_definer' ELSE 'momo_moderation_definer' END);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA momo_moderation_private FROM momo_moderation_definer, momo_moderation_due_definer;

-- ---- 7. 역할 열이 무엇을 만지나 ------------------------------------------------------------------------------
-- 338번의 블록에 위의 함수를 더하고, 알림 역할이 사건 표를 읽던 권한을 뺐어요. 역할 파일 넷에도 똑같이 있어요.
-- BEGIN moderation-lockdown (#8175; ADR-0241 section 5). Identical in the migration that last issued it,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; tests compare the text between the markers. These tables say who
-- reported whom, so what each of the ten runtime roles may do is written here in full. momo_app reads them through their
-- policies and writes nothing: it calls the functions listed first below. Two columns are kept even from momo_app, the
-- ones that decide who may see a case (hidden_from, only_for): a policy needs no privilege to use a column, and in a case
-- that hides names those two would name the reporter. momo_notifier skips RLS and reads one column: which pictures a report
-- holds. The other eight hold nothing. The functions belong to two NOLOGIN NOBYPASSRLS roles; the one that looks across
-- workspaces reads the ids of cases with something due and nothing else. Idempotent and order-proof (a pass before the
-- tables, a later function or the roles exist finishes what it can, the pass after lands the rest), and it fails loudly if
-- the result is not what is written here.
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
    'momo_moderation_private.holds_file(uuid, uuid)',
    'momo_moderation_private.close_case(uuid, uuid, text, text, boolean, text)',
    'momo_moderation_private.who_takes_down(uuid, uuid)',
    'momo_moderation_private.freeze_cases(uuid, uuid)',
    'momo_moderation_private.due_reminders(integer)',
    'momo_moderation_private.due_files(integer)'
  ];
  inner_functions text[] := ARRAY[
    'momo_moderation_private.admins_of(uuid)',
    'momo_moderation_private.viewers_of(uuid, uuid[], uuid[])',
    'momo_moderation_private.own_report_allows(uuid, uuid, uuid)',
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
    CONTINUE WHEN to_regprocedure(f) IS NULL;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF NOT EXISTS (
         SELECT 1 FROM pg_proc q JOIN pg_roles o ON o.oid = q.proowner
          WHERE q.oid = to_regprocedure(f) AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
            AND o.rolname = CASE WHEN f ~ '\.due_' THEN 'momo_moderation_due_definer' ELSE 'momo_moderation_definer' END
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
            (r = 'momo_app' OR (r = 'momo_notifier' AND t = 'moderation_report')) THEN
        RAISE EXCEPTION 'role % does not hold exactly what is written here: columns of %', r, t;
      END IF;
    END LOOP;
    IF has_schema_privilege(r, 'momo_moderation_private', 'USAGE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION 'only momo_app may use schema momo_moderation_private, not %', r;
    END IF;
    FOREACH f IN ARRAY app_functions || inner_functions LOOP
      CONTINUE WHEN to_regprocedure(f) IS NULL;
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
