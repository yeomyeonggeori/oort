-- 새로 설치한 서버의 agent-lab 채널 소개에 남아 있던 시연용 문장을 쓰는 사람을 위한 한 줄로 바꾼다 (#8079).
--
-- 002_seed 가 넣은 「에이전트 실험실 — 김인턴 데모(D/B/C)」는 초대받은 사람과 에이전트가 처음 보는 글이 된다.
--
--   - 소개가 그 문장과 글자 하나까지 같은 채널만 바꾼다. 사람이 고친 소개와 비운 소개는 그대로다.
--   - 다시 돌려도 안전하다: 바뀐 뒤에는 같은 문장이 없어 0행이다.
--   - 행 보안을 우회하지 못하는 역할이면 조용히 0행이 되지 않고 UPDATE 에서 멈춘다(186 과 같은 꼴).
--
-- 되돌리는 길: DDL 이 없다. 이 파일이 바꾼 소개를 되돌리려면 새 문장과 같은 소개를 UPDATE 하면 된다.
-- 새 표가 아니라 새 RLS 정책 대상이 없다. schema_v0.sql 과 002_seed.sql 은 불변 — 데이터만 만진다.

DO $$
DECLARE
  prior text := current_setting('row_security');
BEGIN
  PERFORM set_config('row_security', 'off', true);

  UPDATE channel
     SET topic = '에이전트와 함께 써 보는 곳이에요'
   WHERE topic = '에이전트 실험실 — 김인턴 데모(D/B/C)';

  PERFORM set_config('row_security', prior, true);
END $$;
