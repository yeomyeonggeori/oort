-- =============================================================================
-- 196_huddle_record_message.sql — #2762 (ADR-0122 증보 2026-09-26 D-H5, H-6)
--
-- 허들마다 채널에 남는 기록 글 하나(type='system', props.kind='huddle')를 허들 행에서 가리키는 열.
-- 시작 tx 가 기록 글을 쓰고(channel_seq 증가 + message INSERT + outbox INSERT) 같은 tx 에서 이 열을
-- 채운다. 끝나는 tx(사람의 나가기 · 유령 정리 스윕 둘 다 같은 끝 경로)가 이 열로 같은 글의 props 를
-- 「끝남」으로 고치고 message.edited 를 outbox 에 낸다. 새 글은 쓰지 않는다.
--
-- 무엇
--   - 열 huddle.record_message_id uuid(NULL 허용), message(id) 를 가리키는 FK(ON DELETE SET NULL).
--     이 migration 전에 시작한 허들과 열이 비어 있는 행은 끝날 때 아무것도 고치지 않는다.
--   - 부분 유일 색인 하나: 기록 글 하나는 허들 하나에만 묶인다. FK 의 역참조(글 행 삭제)도 이 색인을 쓴다.
--
-- 새 표가 아니라 새 RLS 정책 대상이 없다. huddle 은 016 에서 ENABLE + FORCE RLS(ws_isolation)이고
-- 그 정책 · 표 단위 권한은 그대로다. schema_v0.sql 은 불변.
--
-- 다시 돌려도 안전하다(멱등): IF NOT EXISTS.
-- 되돌리는 길: DROP INDEX huddle_record_message_uniq; ALTER TABLE huddle DROP COLUMN record_message_id;
-- =============================================================================

ALTER TABLE huddle
  ADD COLUMN IF NOT EXISTS record_message_id uuid REFERENCES message(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS huddle_record_message_uniq
  ON huddle (record_message_id)
  WHERE record_message_id IS NOT NULL;
