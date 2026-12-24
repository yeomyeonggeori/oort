-- 남이 프로젝트에 넣었고 아직 열어 보지 않았다 (#8202, ADR-0236 증보 「업무가 나에게 왔을 때」 가3)
-- =============================================================================
-- 337_project_entry_unseen.sql
--
--   project_member.entry_unseen   인박스의 「들어감」 한 줄. 남이 넣을 때 참이 되고, 본인이 앱에서 열어 보면 거짓이 된다.
--
-- 왜 칸이 필요한가: 맡음과 되돌아옴은 지금 있는 칸으로 셈하지만, 「열어 봤다」를 적는 자리는 어디에도 없다.
-- 때가 아니라 참 · 거짓이다: 언제 열어 봤는지를 남기면 사람의 활동 기록이 된다(ADR-0202 D5). 어느 응답에도 싣지 않는다.
-- 처음 값이 거짓이라 지금 프로젝트에 있는 사람에게는 새로 뜨지 않는다. 되채우기는 없다.
--
-- 표가 아니라 칸만 더하므로 320 의 RLS(ENABLE · FORCE · ws_isolation)와 project-lockdown 권한이 그대로 덮는다. 새 색인 없음:
-- 읽는 길은 그 사람의 지금 자리(project_member_current_idx)에서 시작한다.
-- LOCK NOTE: 업무와 인박스의 읽기가 모두 이 표를 본다. 5초 안에 못 잡으면 되돌아가고, 다시 돌리면 된다. 상수 기본값이라 행을 다시
-- 쓰지 않는다.
-- schema_v0.sql 과 지난 migration 은 고치지 않는다.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE project_member ADD COLUMN entry_unseen boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN project_member.entry_unseen IS
  '#8202 ADR-0236 증보 가3: 남이 넣었고 본인이 아직 열어 보지 않음. 본인의 인박스에만 쓰고 누구의 응답에도 싣지 않는다. 때는 남기지 않는다.';
