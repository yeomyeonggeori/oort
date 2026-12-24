-- 개발자 연결이 업무를 읽고 쓴 호출도 호출 기록에 남는다 (#7453, ADR-0216 D25)
-- =============================================================================
-- 334_dev_credential_call_work_names.sql
--
--   dev_credential_call.name   266 의 이름 스물여섯을 그대로 두고, 업무 길 넷과 도구 넷을 더한다.
--
-- 왜: 266 은 그날의 이름만 적었고 업무 길과 도구는 그 뒤에 생겼다(267). 서버는 그 호출을 적으려 했지만 이 목록에 없어
-- 줄마다 거절됐다. 답은 정상이고 기록만 없어서 아무도 몰랐다. 이제 코드의 이름과 이 목록이 같은지를 시험이 본다
-- (`momo-server` 의 `dev_calls`).
--
-- 넣지 않는 것: 진행 보고 · 시작 · 링크 · 가져가기 · 넘기기. 사람의 도구가 언제 일했는지는 그 사람만의 것이라 코드도
-- 적지 않고 이 표도 받지 않는다(ADR-0222 증보 K5 · ADR-0236 D8).
--
-- 새 표 · 새 열 · 새 권한 없음. schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE dev_credential_call DROP CONSTRAINT IF EXISTS dev_credential_call_name_check;
ALTER TABLE dev_credential_call ADD CONSTRAINT dev_credential_call_name_check CHECK (name IN (
    'GET /v1/workspaces/{ws}/dev-access/self',
    'DELETE /v1/workspaces/{ws}/dev-access/self',
    'GET /v1/workspaces/{ws}/channels',
    'GET /v1/workspaces/{ws}/channels/{ch}/messages',
    'GET /v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies',
    'POST /v1/workspaces/{ws}/channels/{ch}/messages',
    'GET /v1/workspaces/{ws}/inbox',
    'POST /v1/mcp/me',
    'GET /v1/workspaces/{ws}/search/messages',
    'PUT /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}',
    'DELETE /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}',
    'POST /v1/workspaces/{ws}/dms',
    'PUT /v1/workspaces/{ws}/channels/{ch}/read-state',
    'PUT /v1/workspaces/{ws}/inbox/{item}/read',
    'GET /v1/workspaces/{ws}/roster',
    'GET /v1/workspaces/{ws}/work-items',
    'GET /v1/workspaces/{ws}/work-items/{number}',
    'POST /v1/workspaces/{ws}/work-items',
    'POST /v1/workspaces/{ws}/work-items/{number}/close',
    'oort_me_whoami',
    'oort_me_channels',
    'oort_me_read',
    'oort_me_post',
    'oort_me_inbox',
    'oort_me_search',
    'oort_me_dm_open',
    'oort_me_members',
    'oort_me_react',
    'oort_me_mark_read',
    'oort_me_inbox_mark_read',
    'oort_me_work_list',
    'oort_me_work_get',
    'oort_me_work_create',
    'oort_me_work_close'
));
