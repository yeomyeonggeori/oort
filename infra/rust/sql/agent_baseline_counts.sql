-- =============================================================================
-- agent_baseline_counts.sql — #8053: 에이전트 들이기와 맡긴 일의 기준값 (읽기 전용 셈)
--
-- 무엇을 하나
--   이미 저장된 시각으로 두 가지를 센다: 에이전트를 연결해서 첫 글이 나올 때까지, 사람이 부른 일이 끝나고
--   읽힐 때까지. 아무것도 쓰지 않는다(READ ONLY · REPEATABLE READ, 마지막에 ROLLBACK).
--
-- 어떻게 돌리나
--   psql "$URL" -X -A -F '|' -f infra/rust/sql/agent_baseline_counts.sql          (최근 28일)
--   psql "$URL" -X -A -F '|' -v days=14 -f infra/rust/sql/agent_baseline_counts.sql
--   scripts/measure_agent_baseline.sh [--days N] [--env FILE]                      (같은 SQL, 연결만 찾아 준다)
--   쓰기 권한은 필요 없지만 RLS를 지나는 역할(슈퍼유저 또는 BYPASSRLS + 표 읽기)이어야 한다. momo_app 처럼 RLS에
--   걸리는 역할이면 모든 수가 0이 되므로, 0을 내지 않고 오류로 멈춘다.
--   마이그레이션이 도는 동안에는 돌리지 않는다: 읽기만 해도 끝날 때까지 ACCESS SHARE 락을 쥐어 DDL이 기다린다.
--   마이그레이션 186 까지의 표와 칸만 쓴다. 그래서 v0.1.47 스키마에서도 그 뒤에서도 같은 셈이 돈다.
--
-- 출력  key | n | of | pct | p50_s | p90_s | what
--   n = 맞는 수, of = 본 수(분모), pct = n/of, p50_s·p90_s = 맞는 것들의 걸린 초(가운데값 · 열에 아홉).
--   걸린 시간은 「맞는 것만」의 값이다. 답이 없던 것은 시간에 안 들어가므로 언제나 n/of 와 함께 읽는다.
--   글자가 나오는 칸은 key 와 what 둘이고 둘 다 아래 catalog 의 고정 글이다. DB에서 읽은 글자는 어느 칸에도 나가지
--   않는다. 셈이 catalog 에 없는 이름을 내면 그 줄은 버려지고 meta.unlisted 가 0이 아니게 된다.
--   measured 가 아닌 줄(na.*)은 지금 자료로 셀 수 없는 것이다.
--
-- 말의 뜻
--   연결    hosted_agent_connection 한 행. 「window」는 최근 days 일에 만든 것, 「all」은 전부.
--           걸음은 상태가 아니라 시각이 있는지로 본다. 끊긴 연결도 어디까지 갔는지 남는다. 연결 정보를 다시 발급하면
--           뒤 걸음의 시각이 지워지고 만든 때는 그대로라, 다시 발급한 연결은 마지막 시도의 걸음과 처음부터의 시간이다.
--           다시 발급했는지는 기한으로 안다: 처음 기한은 만든 때 + 15분(HOSTED_PAIRING_TTL_SECONDS)이고 다시 발급하면
--           늦춰진다. 감사 기록은 다시 발급하는 길 셋 가운데 하나에만 남아서 쓰지 않는다.
--           주소로 연결(OAuth)은 접속과 승인이 같은 순간이라 confirmed 의 시간이 0초다.
--   첫 글   그 에이전트가 쓴 첫 text·artifact 글. 서버가 에이전트 이름으로 쓴 안내(subscription_notice)는 뺀다.
--   부름    사람이 직접 부른 뿌리 실행(멘션 · 1:1 · 작업 요청). 스레드 답글로 깨운 것, 에이전트가 부른 것, 신호, 환영,
--           에이전트가 먼저 꺼낸 것, 채널·대화 허락 카드로 시작한 것은 부름이 아니다(work.runs_* 에 수만 나온다).
--           부른 때 = 실행이 만들어진 때.
--   맡긴 일  부름 가운데 작업 요청이거나, 단계·승인·결과물이 있거나, 60초를 넘긴 것(작업 화면의 규칙, ADR-0202 D3).
--   걸음    agent_run_event 의 stage·activity·plan. 밖에서 연결한 에이전트와 팀 AI 의 작업 모드만 남긴다. 그 밖의 서버
--           에이전트는 단계를 알려도 시각이 없어서 ③에서 늘 「안 보임」이 된다(그래서 ③을 둘로 나눠 함께 낸다). 이 기록은 실행이 끝나고 30일 뒤에 지워진다. 읽은 알림(inbox_item)도
--           읽고 30일 뒤에 지워진다. 그래서 days 는 30을 넘을 수 없다.
--   팀      워크스페이스 하나. 시작은 첫 사람 멤버가 만들어진 때.
-- =============================================================================

\set ON_ERROR_STOP on
\if :{?days}
\else
  \set days 28
\endif

BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '3s';
SET LOCAL baseline.days = :'days';

DO $$
DECLARE
  t text;
BEGIN
  IF current_setting('baseline.days') !~ '^([1-9]|[12][0-9]|30)$' THEN
    RAISE EXCEPTION 'days 는 1부터 30까지예요(걸음과 읽음 기록은 30일 뒤에 지워져요).';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'member', 'channel', 'message', 'agent_run', 'agent_run_event', 'approval', 'inbox_item',
    'audit_log', 'hosted_agent_connection', 'hosted_agent_doorbell'
  ] LOOP
    IF row_security_active(('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'RLS 에 걸리는 역할이라 모두 0으로 나와요. 슈퍼유저나 BYPASSRLS 읽기 역할로 돌려 주세요.';
    END IF;
  END LOOP;
END $$;

WITH
params AS (
  SELECT now() AS t_now, now() - make_interval(days => current_setting('baseline.days')::int) AS win_start
),
-- ---- 고정 글: 나갈 수 있는 key 와 what 의 전부 ---------------------------------------------
catalog(ord, key, what) AS (
  VALUES
    (100, 'meta.days',                     '재는 기간(일)'),
    (101, 'meta.workspaces',               '워크스페이스 수'),
    (102, 'meta.unlisted',                 '목록에 없는 셈(0이어야 함)'),

    (200, 'onboard.window.created',        '[기간] 만든 연결(시간 = 만든 때부터 첫 글까지)'),
    (201, 'onboard.window.created_oauth',  '[기간] 그중 주소로 연결(OAuth)'),
    (202, 'onboard.window.repaired',       '[기간] 그중 연결 정보를 다시 발급한 것'),
    (203, 'onboard.window.detected',       '[기간] 상대가 접속함(만든 때부터)'),
    (204, 'onboard.window.confirmed',      '[기간] 사람이 승인함(접속부터)'),
    (205, 'onboard.window.proved',         '[기간] 정식 자격으로 처음 접속함(승인부터)'),
    (206, 'onboard.window.first_text',     '[기간] 첫 글을 씀(정식 접속부터)'),
    (207, 'onboard.window.first_text_1h',  '[기간] 만든 지 1시간 안에 첫 글(1시간 지난 연결 중)'),
    (208, 'onboard.window.stop_created',   '[기간] 멈춘 곳: 만들고 접속 없음(1시간 지난 연결 중)'),
    (209, 'onboard.window.stop_detected',  '[기간] 멈춘 곳: 접속하고 승인 없음'),
    (210, 'onboard.window.stop_confirmed', '[기간] 멈춘 곳: 승인하고 정식 접속 없음'),
    (211, 'onboard.window.stop_proved',    '[기간] 멈춘 곳: 정식 접속하고 첫 글 없음'),
    (212, 'onboard.window.first_call',     '[기간] 사람의 첫 부름에 답함'),
    (213, 'onboard.window.first_call_60s_bell',    '[기간] 첫 부름에 60초 안에 답함 — 깨우는 주소 있음'),
    (214, 'onboard.window.first_call_60s_no_bell', '[기간] 첫 부름에 60초 안에 답함 — 깨우는 주소 없음'),
    (215, 'onboard.window.removed_24h',    '[기간] 들어온 지 24시간 안에 끊음(24시간 지난 연결 중)'),

    (300, 'onboard.all.created',           '[전부] 만든 연결(시간 = 만든 때부터 첫 글까지)'),
    (301, 'onboard.all.created_oauth',     '[전부] 그중 주소로 연결(OAuth)'),
    (302, 'onboard.all.repaired',          '[전부] 그중 연결 정보를 다시 발급한 것'),
    (303, 'onboard.all.detected',          '[전부] 상대가 접속함(만든 때부터)'),
    (304, 'onboard.all.confirmed',         '[전부] 사람이 승인함(접속부터)'),
    (305, 'onboard.all.proved',            '[전부] 정식 자격으로 처음 접속함(승인부터)'),
    (306, 'onboard.all.first_text',        '[전부] 첫 글을 씀(정식 접속부터)'),
    (307, 'onboard.all.first_text_1h',     '[전부] 만든 지 1시간 안에 첫 글(1시간 지난 연결 중)'),
    (308, 'onboard.all.stop_created',      '[전부] 멈춘 곳: 만들고 접속 없음(1시간 지난 연결 중)'),
    (309, 'onboard.all.stop_detected',     '[전부] 멈춘 곳: 접속하고 승인 없음'),
    (310, 'onboard.all.stop_confirmed',    '[전부] 멈춘 곳: 승인하고 정식 접속 없음'),
    (311, 'onboard.all.stop_proved',       '[전부] 멈춘 곳: 정식 접속하고 첫 글 없음'),
    (312, 'onboard.all.first_call',        '[전부] 사람의 첫 부름에 답함'),
    (313, 'onboard.all.first_call_60s_bell',    '[전부] 첫 부름에 60초 안에 답함 — 깨우는 주소 있음'),
    (314, 'onboard.all.first_call_60s_no_bell', '[전부] 첫 부름에 60초 안에 답함 — 깨우는 주소 없음'),
    (315, 'onboard.all.removed_24h',       '[전부] 들어온 지 24시간 안에 끊음(24시간 지난 연결 중)'),

    (400, 'work.runs_call',                '실행 가운데 사람이 직접 부름'),
    (401, 'work.runs_held',                '실행 가운데 허락 카드로 시작함'),
    (402, 'work.runs_thread_reply',        '실행 가운데 스레드 답글이 깨움'),
    (403, 'work.runs_sub',                 '실행 가운데 에이전트가 부름'),
    (404, 'work.runs_signal',              '실행 가운데 신호가 깨움'),
    (405, 'work.runs_welcome',             '실행 가운데 환영'),
    (406, 'work.runs_agent_first',         '실행 가운데 에이전트가 먼저 꺼냄'),
    (407, 'work.runs_other',               '실행 가운데 그 밖(부른 사람을 모르는 것 포함)'),

    (420, 'work.call_ended',               '부름이 끝남(부름부터 끝까지)'),
    (421, 'work.call_succeeded',           '부름이 성공으로 끝남'),
    (422, 'work.call_failed',              '부름이 실패로 끝남'),
    (423, 'work.call_timed_out',           '부름이 시간 초과로 끝남'),
    (424, 'work.call_cancelled',           '부름이 취소로 끝남'),
    (425, 'work.call_open',                '아직 안 끝난 부름(시간 = 지금까지)'),

    (430, 'work.first_response',           '② 첫 응답이 옴(단계 · 답 · 물음)'),
    (431, 'work.first_response_10s',       '② 10초 안에 첫 응답'),
    (432, 'work.first_response_hosted',    '② 첫 응답이 옴 — 밖에서 연결한 에이전트'),
    (433, 'work.first_response_server',    '② 첫 응답이 옴 — 서버가 돌리는 에이전트'),
    (434, 'work.progress_first_60s',       '③ 60초 넘은 부름에서 다시 묻기 전, 첫 60초 안에 단계나 물음'),

    (435, 'work.progress_first_60s_hosted', '③ 같은 것 — 밖에서 연결한 에이전트'),
    (436, 'work.progress_first_60s_server', '③ 같은 것 — 서버가 돌리는 에이전트(단계의 시각은 작업 모드만 남음)'),

    (440, 'work.job',                      '부름 가운데 맡긴 일'),
    (441, 'work.job_ended',                '맡긴 일이 끝남(부름부터 끝까지)'),
    (442, 'work.job_done_24h',             '① 24시간 안에 성공(24시간 지난 맡긴 일 중)'),
    (443, 'work.job_done_24h_evidence',    '① 24시간 안에 성공하고 결과물이나 링크가 있음'),
    (444, 'work.job_done_24h_evidence_kept', '① 그리고 끝난 뒤 24시간 안에 같은 스레드에서 다시 부르지 않음(48시간 지난 맡긴 일 중)'),

    (450, 'work.approval_decided',         '승인 요청을 사람이 결정함(요청부터 결정까지)'),
    (451, 'work.approval_approved',        '승인함'),
    (452, 'work.approval_rejected',        '거부함'),
    (453, 'work.approval_expired',         '시간이 지나 닫힘'),
    (454, 'work.approval_cancelled',       '결정 전에 취소됨'),
    (455, 'work.approval_pending',         '아직 기다림(시간 = 지금까지)'),
    (456, 'work.approval_decided_tool_call',        '사람이 결정함 — 도구 실행'),
    (457, 'work.approval_decided_workspace_action', '사람이 결정함 — 워크스페이스 바꾸기'),
    (458, 'work.approval_decided_work_spawn',       '사람이 결정함 — 작업 시작'),
    (459, 'work.approval_decided_question',         '사람이 결정함 — 질문'),
    (460, 'work.approval_decided_other',            '사람이 결정함 — 그 밖'),
    (461, 'work.approval_done_at_once',    '승인 가운데 결정하는 순간 서버가 끝낸 것'),
    (462, 'work.approval_resumed_60s',     '④ 나머지 승인에서 60초 안에 다음 단계'),

    (470, 'work.answer_tracked',           '끝난 부름의 답 가운데 읽음 기록이 있는 것'),
    (471, 'work.answer_read',              '그 답을 부른 사람이 읽음(끝난 때부터)'),
    (472, 'work.answer_read_24h',          '끝난 지 24시간 안에 읽음(24시간 지난 답 중)'),
    (473, 'work.asked_again_running',      '⑦ 도는 중에 같은 대화에서 같은 에이전트를 다시 부름(사람의 부름과 답글 중)'),

    (500, 'team.pair_first_day',           '⑤ 첫 24시간에 한 사람이 부르고 다른 사람이 결정하거나 이어받은 팀(전부)'),
    (501, 'team.pair_week4',               '⑥ 첫 주에 그렇게 한 팀 가운데 22~28일에 이틀 이상 또 한 팀(전부)'),
    (502, 'team.call_week4',               '⑥ 참고: 첫 주에 부른 팀 가운데 22~28일에 이틀 이상 부른 팀(전부)'),

    (900, 'na.onboard_hands',              '셀 수 없음: 누르기 · 붙여넣기 수(브라우저 시험이 셈)'),
    (901, 'na.onboard_second_use',         '셀 수 없음: 초대를 두 번째로 쓴 수(초대가 아직 없음)'),
    (902, 'na.work_accepted',              '셀 수 없음: 사람이 결과를 받아들임(기록이 없어 다시 부르지 않은 것으로 대신 셈)'),
    (903, 'na.work_shown_on_screen',       '셀 수 없음: 화면에 뜬 시각(서버에 닿은 시각만 있음)'),
    (904, 'na.approval_place',             '셀 수 없음: 어느 화면에서 결정했는지'),
    (905, 'na.status_questions_to_us',     '셀 수 없음: 우리가 받은 진척 물음(요청 원장에서 셈)')
),
ws AS (
  SELECT id FROM workspace WHERE deleted_at IS NULL
),
person AS (
  SELECT m.id, m.workspace_id, m.created_at FROM member m JOIN ws ON ws.id = m.workspace_id WHERE m.kind = 'human'
),
-- ---- 에이전트가 쓴 글 (본문은 읽지 않는다) -------------------------------------------------
agent_message AS MATERIALIZED (
  SELECT m.id, m.workspace_id, m.channel_id, m.author_member_id, m.run_id, m.root_id, m.reply_to_id,
         m.created_at, m.seq, m.type IN ('text', 'artifact') AS is_answer
    FROM message m
    JOIN member a ON a.id = m.author_member_id AND a.workspace_id = m.workspace_id AND a.kind = 'agent'
    JOIN ws ON ws.id = m.workspace_id
   WHERE m.type IN ('text', 'artifact', 'tool_call', 'tool_result')
     AND NOT (m.props ? 'subscription_notice')
),
-- ---- 실행 ------------------------------------------------------------------------------------
run_base AS (
  SELECT r.id, r.workspace_id, r.agent_member_id, r.channel_id, r.trigger_message_id, r.status::text AS status,
         r.created_at, r.finished_at,
         r.finished_at IS NOT NULL AND r.status IN ('succeeded', 'failed', 'cancelled', 'timed_out') AS ended,
         ch.kind = 'dm' AS is_dm,
         COALESCE(tm.root_id, tm.id) AS thread_root,
         jsonb_typeof(r.output -> 'artifacts') = 'object' AND r.output -> 'artifacts' <> '{}'::jsonb AS has_evidence,
         jsonb_typeof(r.output -> 'stages') = 'array' AND r.output -> 'stages' <> '[]'::jsonb AS has_stages,
         CASE
           WHEN r.parent_run_id IS NOT NULL THEN 'sub'
           WHEN r.input ->> 'hold' = 'channel_grant' THEN 'held'
           WHEN r.idempotency_key LIKE 'mention:%' THEN 'mention'
           WHEN r.idempotency_key LIKE 'work:%' THEN 'work'
           WHEN r.idempotency_key LIKE 'thread\_reply:%' THEN 'thread_reply'
           WHEN r.idempotency_key LIKE 'signal:%' THEN 'signal'
           WHEN r.idempotency_key LIKE 'welcome:%' THEN 'welcome'
           WHEN r.idempotency_key LIKE 'agent\_initiated:%' THEN 'agent_first'
           ELSE 'other'
         END AS origin,
         -- 부른 사람: 글로 부른 것은 그 글을 쓴 사람(서버 틀 글은 제외), 작업 요청은 열쇠에 적힌 사람
         CASE
           WHEN tm.id IS NOT NULL THEN
             CASE WHEN tm.sent_via IS DISTINCT FROM 'server_template' THEN tm.author_member_id END
           WHEN r.idempotency_key ~* '^work:[0-9a-f-]{36}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
             THEN split_part(r.idempotency_key, ':', 3)::uuid
         END AS asked_by
    FROM agent_run r
    JOIN ws ON ws.id = r.workspace_id
    JOIN channel ch ON ch.id = r.channel_id
    LEFT JOIN message tm ON tm.id = r.trigger_message_id AND tm.workspace_id = r.workspace_id
),
run AS MATERIALIZED (
  SELECT b.*, p.id AS requester_id,
         CASE
           WHEN b.origin IN ('mention', 'work') AND p.id IS NOT NULL THEN 'call'
           WHEN b.origin IN ('mention', 'work') THEN 'other'
           ELSE b.origin
         END AS class,
         CASE WHEN b.is_dm THEN b.channel_id ELSE b.thread_root END AS conversation
    FROM run_base b
    LEFT JOIN person p ON p.id = b.asked_by AND p.workspace_id = b.workspace_id
),
-- 사람이 한 부름과 스레드 답글: 「다시 부름」을 찾는 쪽
human_ask AS MATERIALIZED (
  SELECT id, workspace_id, agent_member_id, channel_id, conversation, thread_root, requester_id, created_at, finished_at, ended
    FROM run
   WHERE requester_id IS NOT NULL AND class IN ('call', 'thread_reply')
),
-- 같은 대화에서 같은 에이전트를 부른 다른 때와 견준 것
neighbor AS MATERIALIZED (
  SELECT h.id,
         min(o.created_at) FILTER (WHERE o.created_at > h.created_at) AS next_ask_at,
         bool_or(o.thread_root = h.thread_root AND o.created_at > h.finished_at
                   AND o.created_at <= h.finished_at + interval '24 hours') AS asked_again_24h,
         bool_or(o.created_at < h.created_at AND (NOT o.ended OR o.finished_at > h.created_at)) AS while_running
    FROM human_ask h
    JOIN human_ask o ON o.workspace_id = h.workspace_id AND o.agent_member_id = h.agent_member_id
                    AND o.conversation = h.conversation AND o.id <> h.id
   GROUP BY h.id
),
-- 실행의 답: 그 실행으로 쓴 글과, 실행 중에 같은 자리에 실행 표시 없이 쓴 글(포트의 글쓰기 도구)
run_answer AS MATERIALIZED (
  SELECT r.id AS run_id, m.id AS message_id, m.created_at, m.seq
    FROM run r
    JOIN agent_message m ON m.run_id = r.id AND m.is_answer AND m.author_member_id = r.agent_member_id
   WHERE r.class = 'call'
  UNION ALL
  SELECT r.id, m.id, m.created_at, m.seq
    FROM run r
    JOIN agent_message m
      ON m.channel_id = r.channel_id AND m.author_member_id = r.agent_member_id AND m.run_id IS NULL AND m.is_answer
     AND m.created_at >= r.created_at
     AND (r.finished_at IS NULL OR m.created_at <= r.finished_at)
     AND (r.is_dm OR m.reply_to_id = r.trigger_message_id OR m.root_id = r.thread_root)
   WHERE r.class = 'call'
),
answer AS MATERIALIZED (
  SELECT run_id, min(created_at) AS first_at, (array_agg(message_id ORDER BY seq DESC))[1] AS last_message_id
    FROM run_answer GROUP BY run_id
),
progress AS MATERIALIZED (
  SELECT e.run_id, min(e.created_at) AS first_at
    FROM agent_run_event e
   WHERE e.kind IN ('stage', 'activity', 'plan')
   GROUP BY e.run_id
),
-- 실행과 같은 순간에 서버가 세운 카드는 에이전트의 물음이 아니다
question AS MATERIALIZED (
  SELECT a.run_id, min(a.created_at) FILTER (WHERE a.created_at > r.created_at) AS first_at
    FROM approval a JOIN run r ON r.id = a.run_id
   GROUP BY a.run_id
),
call AS MATERIALIZED (
  SELECT r.*,
         ans.first_at AS answer_at, ans.last_message_id,
         LEAST(pr.first_at, q.first_at) AS shown_at,
         LEAST(ans.first_at, pr.first_at, q.first_at) AS response_at,
         EXISTS (SELECT 1 FROM hosted_agent_connection hc
                  WHERE hc.workspace_id = r.workspace_id AND hc.agent_member_id = r.agent_member_id) AS hosted,
         r.origin = 'work' OR pr.run_id IS NOT NULL OR q.run_id IS NOT NULL OR r.has_evidence IS TRUE OR r.has_stages IS TRUE
           OR COALESCE(r.finished_at, p.t_now) - r.created_at >= interval '60 seconds' AS is_job,
         nb.next_ask_at, nb.asked_again_24h IS TRUE AS asked_again_24h
    FROM run r
    CROSS JOIN params p
    LEFT JOIN answer ans ON ans.run_id = r.id
    LEFT JOIN progress pr ON pr.run_id = r.id
    LEFT JOIN question q ON q.run_id = r.id
    LEFT JOIN neighbor nb ON nb.id = r.id
   WHERE r.class = 'call'
),
recent_call AS (
  SELECT c.*, p.t_now FROM call c CROSS JOIN params p WHERE c.created_at >= p.win_start
),
-- ---- 들이기 ----------------------------------------------------------------------------------
connection_base AS (
  SELECT c.id, c.workspace_id, c.agent_member_id, c.auth_mode, c.created_at, c.detected_at, c.confirmed_at, c.proved_at,
         c.auth_mode = 'static_bearer' AND c.pairing_expires_at > c.created_at + interval '15 minutes 1 second' AS repaired,
         lead(c.created_at) OVER (PARTITION BY c.workspace_id, c.agent_member_id ORDER BY c.created_at, c.id) AS next_at
    FROM hosted_agent_connection c JOIN ws ON ws.id = c.workspace_id
),
connection AS MATERIALIZED (
  SELECT c.*, txt.first_text_at,
         CASE WHEN txt.first_text_at IS NOT NULL THEN 4 WHEN c.proved_at IS NOT NULL THEN 3
              WHEN c.confirmed_at IS NOT NULL THEN 2 WHEN c.detected_at IS NOT NULL THEN 1 ELSE 0 END AS reached,
         (SELECT min(a.created_at) FROM audit_log a
           WHERE a.workspace_id = c.workspace_id AND a.target_type = 'hosted_agent_connection' AND a.target_id = c.id
             AND a.action = 'hosted_agent.connection.disconnect_started') AS removed_at
    FROM connection_base c
    LEFT JOIN LATERAL (
      SELECT min(m.created_at) AS first_text_at FROM agent_message m
       WHERE m.author_member_id = c.agent_member_id AND m.workspace_id = c.workspace_id AND m.is_answer
         AND m.created_at >= c.created_at AND (c.next_at IS NULL OR m.created_at < c.next_at)
    ) txt ON true
),
first_call AS (
  SELECT DISTINCT ON (c.id) c.id AS connection_id, k.created_at AS asked_at, k.answer_at,
         EXISTS (SELECT 1 FROM hosted_agent_doorbell d
                  WHERE d.connection_id = c.id AND d.registered_at <= k.created_at) AS has_bell
    FROM connection c
    JOIN call k ON k.workspace_id = c.workspace_id AND k.agent_member_id = c.agent_member_id
               AND k.created_at >= c.created_at AND (c.next_at IS NULL OR k.created_at < c.next_at)
   ORDER BY c.id, k.created_at, k.id
),
connection_scope AS (
  SELECT 'onboard.window.' AS prefix, c.*, p.t_now FROM connection c CROSS JOIN params p WHERE c.created_at >= p.win_start
  UNION ALL
  SELECT 'onboard.all.', c.*, p.t_now FROM connection c CROSS JOIN params p
),
-- ---- 승인 ------------------------------------------------------------------------------------
recent_approval AS MATERIALIZED (
  SELECT a.id, a.run_id, a.status::text AS status, a.created_at, a.decided_at, p.t_now,
         a.status IN ('approved', 'rejected') AND a.decided_at IS NOT NULL AS decided,
         CASE a.action_type WHEN 'tool_call' THEN 'tool_call' WHEN 'workspace_action' THEN 'workspace_action'
              WHEN 'work.spawn' THEN 'work_spawn' WHEN 'question' THEN 'question' ELSE 'other' END AS sort,
         r.status = 'succeeded' AND r.finished_at BETWEEN a.decided_at - interval '1 second'
                                                      AND a.decided_at + interval '1 second' AS done_at_once
    FROM approval a JOIN run r ON r.id = a.run_id CROSS JOIN params p
   WHERE a.created_at >= p.win_start
),
-- 결정 시각은 api 의 시계, 기록 시각은 DB 의 시계라 1초를 봐준다
approval_next AS (
  SELECT a.id, min(s.at) AS next_at
    FROM recent_approval a
    JOIN (
      SELECT e.run_id, e.created_at AS at FROM agent_run_event e
       WHERE e.kind IN ('started', 'resumed', 'stage', 'activity', 'plan', 'tool_call', 'succeeded')
      UNION ALL
      SELECT m.run_id, m.created_at FROM agent_message m
      UNION ALL
      SELECT r.id, r.finished_at FROM run r WHERE r.status = 'succeeded'
    ) s ON s.run_id = a.run_id
   WHERE a.status = 'approved' AND s.at >= a.decided_at - interval '1 second'
   GROUP BY a.id
),
-- ---- 팀 --------------------------------------------------------------------------------------
team AS (
  SELECT p.workspace_id, min(p.created_at) AS start_at FROM person p GROUP BY p.workspace_id
),
pair AS MATERIALIZED (
  SELECT c.workspace_id, a.decided_at AS at
    FROM call c JOIN approval a ON a.run_id = c.id
    JOIN person d ON d.id = a.decided_by
   WHERE a.status IN ('approved', 'rejected') AND a.decided_at IS NOT NULL AND a.decided_by <> c.requester_id
  UNION ALL
  SELECT c.workspace_id, h.created_at
    FROM call c JOIN human_ask h
      ON h.workspace_id = c.workspace_id AND h.agent_member_id = c.agent_member_id AND h.thread_root = c.thread_root
     AND h.created_at > c.created_at AND h.requester_id <> c.requester_id
),
team_day AS (
  SELECT t.workspace_id, t.start_at, p.t_now,
         EXISTS (SELECT 1 FROM pair x WHERE x.workspace_id = t.workspace_id AND x.at >= t.start_at
                    AND x.at <= t.start_at + interval '24 hours') AS pair_day1,
         EXISTS (SELECT 1 FROM pair x WHERE x.workspace_id = t.workspace_id AND x.at >= t.start_at
                    AND x.at < t.start_at + interval '7 days') AS pair_week1,
         EXISTS (SELECT 1 FROM call c WHERE c.workspace_id = t.workspace_id AND c.created_at >= t.start_at
                    AND c.created_at < t.start_at + interval '7 days') AS call_week1,
         (SELECT count(DISTINCT floor(extract(epoch FROM x.at - t.start_at) / 86400)) FROM pair x
           WHERE x.workspace_id = t.workspace_id AND x.at >= t.start_at + interval '21 days'
             AND x.at < t.start_at + interval '28 days') AS pair_days_week4,
         (SELECT count(DISTINCT floor(extract(epoch FROM c.created_at - t.start_at) / 86400)) FROM call c
           WHERE c.workspace_id = t.workspace_id AND c.created_at >= t.start_at + interval '21 days'
             AND c.created_at < t.start_at + interval '28 days') AS call_days_week4
    FROM team t CROSS JOIN params p
),
-- ---- 본 것 하나에 한 줄: key, 맞는가, 걸린 시간 ----------------------------------------------
obs(key, hit, took) AS (
  SELECT 'meta.workspaces', true, NULL::interval FROM ws

  UNION ALL SELECT prefix || 'created', true, first_text_at - created_at FROM connection_scope
  UNION ALL SELECT prefix || 'created_oauth', auth_mode = 'oauth', NULL FROM connection_scope
  UNION ALL SELECT prefix || 'repaired', repaired, NULL FROM connection_scope
  UNION ALL SELECT prefix || 'detected', reached >= 1, detected_at - created_at FROM connection_scope
  UNION ALL SELECT prefix || 'confirmed', reached >= 2, confirmed_at - detected_at FROM connection_scope
  UNION ALL SELECT prefix || 'proved', reached >= 3, proved_at - confirmed_at FROM connection_scope
  UNION ALL SELECT prefix || 'first_text', reached >= 4, first_text_at - proved_at FROM connection_scope
  UNION ALL SELECT prefix || 'first_text_1h', first_text_at - created_at <= interval '1 hour', first_text_at - created_at
              FROM connection_scope WHERE created_at <= t_now - interval '1 hour'
  UNION ALL SELECT prefix || s.name, c.reached = s.step, NULL
              FROM connection_scope c
              CROSS JOIN (VALUES ('stop_created', 0), ('stop_detected', 1), ('stop_confirmed', 2), ('stop_proved', 3)) s(name, step)
             WHERE c.created_at <= c.t_now - interval '1 hour'
  UNION ALL SELECT c.prefix || 'first_call', f.answer_at IS NOT NULL, f.answer_at - f.asked_at
              FROM connection_scope c JOIN first_call f ON f.connection_id = c.id
  UNION ALL SELECT c.prefix || CASE WHEN f.has_bell THEN 'first_call_60s_bell' ELSE 'first_call_60s_no_bell' END,
                   f.answer_at - f.asked_at <= interval '60 seconds', f.answer_at - f.asked_at
              FROM connection_scope c JOIN first_call f ON f.connection_id = c.id
             WHERE f.asked_at <= c.t_now - interval '60 seconds'
  UNION ALL SELECT prefix || 'removed_24h', removed_at - proved_at <= interval '24 hours', removed_at - proved_at
              FROM connection_scope WHERE proved_at <= t_now - interval '24 hours'

  UNION ALL SELECT 'work.runs_' || k.class, r.class = k.class, NULL
              FROM run r CROSS JOIN params p
              CROSS JOIN (VALUES ('call'), ('held'), ('thread_reply'), ('sub'), ('signal'), ('welcome'), ('agent_first'), ('other')) k(class)
             WHERE r.created_at >= p.win_start

  UNION ALL SELECT 'work.call_ended', ended, finished_at - created_at FROM recent_call
  UNION ALL SELECT 'work.call_' || k.status, ended AND c.status = k.status, finished_at - created_at
              FROM recent_call c CROSS JOIN (VALUES ('succeeded'), ('failed'), ('timed_out'), ('cancelled')) k(status)
  UNION ALL SELECT 'work.call_open', NOT ended, t_now - created_at FROM recent_call

  UNION ALL SELECT 'work.first_response', response_at IS NOT NULL, response_at - created_at FROM recent_call
  UNION ALL SELECT 'work.first_response_10s', response_at - created_at <= interval '10 seconds', response_at - created_at
              FROM recent_call WHERE created_at <= t_now - interval '10 seconds'
  UNION ALL SELECT CASE WHEN hosted THEN 'work.first_response_hosted' ELSE 'work.first_response_server' END,
                   response_at IS NOT NULL, response_at - created_at FROM recent_call
  UNION ALL SELECT 'work.progress_first_60s' || k.suffix,
                   shown_at - created_at <= interval '60 seconds' AND (next_ask_at IS NULL OR shown_at <= next_ask_at),
                   shown_at - created_at
              FROM recent_call
              JOIN (VALUES ('', NULL), ('_hosted', true), ('_server', false)) k(suffix, hosted)
                ON k.hosted IS NULL OR k.hosted = recent_call.hosted
             WHERE COALESCE(finished_at, t_now) - created_at > interval '60 seconds'

  UNION ALL SELECT 'work.job', is_job, NULL FROM recent_call
  UNION ALL SELECT 'work.job_ended', ended, finished_at - created_at FROM recent_call WHERE is_job
  UNION ALL SELECT 'work.job_done_24h',
                   ended AND status = 'succeeded' AND finished_at - created_at <= interval '24 hours', finished_at - created_at
              FROM recent_call WHERE is_job AND created_at <= t_now - interval '24 hours'
  UNION ALL SELECT 'work.job_done_24h_evidence',
                   ended AND status = 'succeeded' AND finished_at - created_at <= interval '24 hours' AND has_evidence IS TRUE,
                   finished_at - created_at
              FROM recent_call WHERE is_job AND created_at <= t_now - interval '24 hours'
  UNION ALL SELECT 'work.job_done_24h_evidence_kept',
                   ended AND status = 'succeeded' AND finished_at - created_at <= interval '24 hours' AND has_evidence IS TRUE
                     AND NOT asked_again_24h,
                   finished_at - created_at
              FROM recent_call WHERE is_job AND created_at <= t_now - interval '48 hours'

  UNION ALL SELECT 'work.approval_decided', decided, decided_at - created_at FROM recent_approval
  UNION ALL SELECT 'work.approval_' || k.status, a.status = k.status,
                   CASE WHEN k.status = 'pending' THEN t_now - created_at WHEN decided THEN decided_at - created_at END
              FROM recent_approval a
              CROSS JOIN (VALUES ('approved'), ('rejected'), ('expired'), ('cancelled'), ('pending')) k(status)
  UNION ALL SELECT 'work.approval_decided_' || sort, decided, decided_at - created_at FROM recent_approval
  UNION ALL SELECT 'work.approval_done_at_once', done_at_once, NULL FROM recent_approval WHERE status = 'approved'
  UNION ALL SELECT 'work.approval_resumed_60s', n.next_at - a.decided_at <= interval '60 seconds', n.next_at - a.decided_at
              FROM recent_approval a LEFT JOIN approval_next n ON n.id = a.id
             WHERE a.status = 'approved' AND a.done_at_once IS NOT TRUE AND a.decided_at <= a.t_now - interval '60 seconds'

  UNION ALL SELECT 'work.answer_tracked', i.id IS NOT NULL, NULL
              FROM recent_call c LEFT JOIN inbox_item i ON i.message_id = c.last_message_id AND i.member_id = c.requester_id
             WHERE c.ended AND c.last_message_id IS NOT NULL
  UNION ALL SELECT 'work.answer_read', i.read_at IS NOT NULL, i.read_at - c.finished_at
              FROM recent_call c JOIN inbox_item i ON i.message_id = c.last_message_id AND i.member_id = c.requester_id
             WHERE c.ended
  UNION ALL SELECT 'work.answer_read_24h', i.read_at - c.finished_at <= interval '24 hours', i.read_at - c.finished_at
              FROM recent_call c JOIN inbox_item i ON i.message_id = c.last_message_id AND i.member_id = c.requester_id
             WHERE c.ended AND c.finished_at <= c.t_now - interval '24 hours'
  UNION ALL SELECT 'work.asked_again_running', nb.while_running, NULL
              FROM human_ask h CROSS JOIN params p LEFT JOIN neighbor nb ON nb.id = h.id
             WHERE h.created_at >= p.win_start

  UNION ALL SELECT 'team.pair_first_day', pair_day1, NULL FROM team_day WHERE start_at <= t_now - interval '24 hours'
  UNION ALL SELECT 'team.pair_week4', pair_days_week4 >= 2, NULL
              FROM team_day WHERE pair_week1 AND start_at <= t_now - interval '28 days'
  UNION ALL SELECT 'team.call_week4', call_days_week4 >= 2, NULL
              FROM team_day WHERE call_week1 AND start_at <= t_now - interval '28 days'
),
-- 맞는 것의 시간만, 시계 차이로 음수가 되면 0초로. 시간이 없는 것은 0초가 아니라 빈칸이다(GREATEST 는 NULL 을 건너뛴다)
timed AS (
  SELECT key, hit IS TRUE AS hit,
         CASE WHEN hit AND took IS NOT NULL THEN GREATEST(extract(epoch FROM took), 0)::double precision END AS secs
    FROM obs
),
tally AS (
  SELECT key, count(*) FILTER (WHERE hit) AS n, count(*) AS total,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS p50, percentile_cont(0.9) WITHIN GROUP (ORDER BY secs) AS p90
    FROM timed GROUP BY key
)
SELECT c.key,
       CASE c.key
         WHEN 'meta.days' THEN current_setting('baseline.days')::bigint
         WHEN 'meta.unlisted' THEN (SELECT count(*) FROM tally x WHERE NOT EXISTS (SELECT 1 FROM catalog y WHERE y.key = x.key))
         ELSE CASE WHEN c.key NOT LIKE 'na.%' THEN COALESCE(t.n, 0) END
       END AS n,
       CASE WHEN c.key NOT LIKE 'na.%' AND c.key NOT LIKE 'meta.%' THEN COALESCE(t.total, 0) END AS "of",
       CASE WHEN c.key NOT LIKE 'meta.%' AND t.total > 0 THEN round(100.0 * t.n / t.total, 1) END AS pct,
       round(t.p50::numeric, 1) AS p50_s,
       round(t.p90::numeric, 1) AS p90_s,
       c.what
  FROM catalog c LEFT JOIN tally t ON t.key = c.key
 ORDER BY c.ord;

ROLLBACK;
