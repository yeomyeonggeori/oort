-- =============================================================================
-- 195_attachment_message_seq.sql — #6185 (ADR-0151 증보 11 VD9, 첫 걸음)
--
-- 한 대화의 사진 · 동영상을 글의 순번 차례로 훑는 읽기 길의 재료: 첨부를 실은 글의 순번 열 하나와
-- 대화 + 순번 부분 색인 하나. 올린 시각으로는 대화의 차례가 서지 않는다(예약 메시지의 파일은 올린 때와
-- 보낸 때가 크게 벌어진다).
--
-- 무엇
--   - 열 attachment.message_seq bigint(NULL 허용): 그 첨부를 실은 글의 message.seq. 묶는 문장
--     (momo-messaging link_attachments_in_tx)이 message_id 와 같은 UPDATE 에서 적는다. message.seq 는
--     바뀌지 않는 값이라 사본이 어긋날 길이 없다. 차례에만 쓴다 — 응답의 순번은 조인한 글 행에서 읽는다.
--   - 이미 묶인 행 채워 넣기(186 방식): 우회 스위치를 DO 블록 안에서 걸고, 행 보안을 우회하지 못하는
--     역할이면 첫 SELECT 에서 크게 멈춘다. 갱신 행 수 = 「묶였는데 순번이 없는 행」 수를 단정한다
--     (message_id 의 FK 가 글 행이 있음을 보장하므로 둘이 다르면 전체가 되돌아간다).
--   - 부분 색인 하나: (channel_id, message_seq DESC, id DESC), 조건절은 「순번이 있고, 완료됐고, mime 이
--     image/ 또는 video/ 로 시작」. SVG 제외는 질의가 한다. 목록 질의는 이 조건절을 글자 그대로 되풀이한다.
--
-- CHECK 는 여기에 없다(둘째 걸음). migration 은 새 api 가 뜨기 전에 따로 돌고, 그동안(배포가 겹치는 구간,
-- 서버를 앞 판으로 되돌린 동안) 순번을 적지 않는 옛 묶는 문장이 보내기 tx 안에서 돈다. 그 구간에 CHECK 가
-- 서 있으면 첨부가 달린 보내기가 통째로 되돌려진다. 그 사이 순번이 빈 행은 목록에서 빠질 뿐이다.
--
-- 다시 돌려도 안전하다(멱등): IF NOT EXISTS, 채워 넣기는 순번이 빈 묶인 행만 건드린다.
-- 되돌리는 길: DROP INDEX attachment_channel_media_seq_idx; ALTER TABLE attachment DROP COLUMN message_seq;
-- (둘째 걸음의 CHECK 가 서 있으면 그것을 먼저 내린다.)
--
-- 새 표가 아니라 새 RLS 정책 대상이 없다. 표 단위 권한 · 정책은 그대로다. schema_v0.sql 은 불변.
-- =============================================================================

ALTER TABLE attachment ADD COLUMN IF NOT EXISTS message_seq bigint;

DO $$
DECLARE
  prior     text := current_setting('row_security');
  expected  bigint;
  updated   bigint;
BEGIN
  -- 우회 스위치: 이 블록(= 한 트랜잭션) 안에서만. 우회 권한이 없는 역할은 아래 첫 SELECT 에서 멈춘다.
  PERFORM set_config('row_security', 'off', true);

  SELECT count(*) INTO expected
    FROM attachment a
   WHERE a.message_id IS NOT NULL
     AND a.message_seq IS NULL;

  UPDATE attachment a
     SET message_seq = m.seq
    FROM message m
   WHERE m.workspace_id = a.workspace_id
     AND m.id = a.message_id
     AND a.message_id IS NOT NULL
     AND a.message_seq IS NULL;
  GET DIAGNOSTICS updated = ROW_COUNT;

  IF updated <> expected THEN
    RAISE EXCEPTION '195 attachment message_seq fill: updated % rows but % bound attachments had no message_seq', updated, expected;
  END IF;

  PERFORM set_config('row_security', prior, true);
END $$;

CREATE INDEX IF NOT EXISTS attachment_channel_media_seq_idx
  ON attachment (channel_id, message_seq DESC, id DESC)
  WHERE message_seq IS NOT NULL
    AND status = 'complete'
    AND (mime LIKE 'image/%' OR mime LIKE 'video/%');
