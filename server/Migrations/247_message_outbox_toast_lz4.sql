-- #7339: message.body · message.props · outbox.payload 열의 TOAST 압축을 lz4로 바꾼다 (서버 지원 시, 신규 값부터)
--
-- 서버가 lz4 TOAST 압축을 지원하는지 pg_catalog.pg_settings(default_toast_compression.enumvals)로
-- 부작용 없이 확인한다. 지원하면 lock_timeout 상한 안에서 세 열의 attcompression 을 한 트랜잭션으로
-- lz4 로 설정한다(표 재작성 없음, 기존 행·열 형·제약·RLS 정책 그대로).
-- 지원하지 않으면 변경 없이 NOTICE 한 줄만 남기고 성공한다.
-- 「지원하지 않음」 외의 오류(lock_timeout 등)는 삼키지 않고 실패한다.
DO $$
DECLARE
  v_lz4_supported boolean;
BEGIN
  SELECT COALESCE('lz4' = ANY(enumvals), false)
    INTO v_lz4_supported
    FROM pg_catalog.pg_settings
   WHERE name = 'default_toast_compression';

  IF NOT COALESCE(v_lz4_supported, false) THEN
    RAISE NOTICE 'toast compression lz4 is not supported by this PostgreSQL server; skipping message.body, message.props, outbox.payload';
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('lock_timeout', '3s', true);

  ALTER TABLE public.message
    ALTER COLUMN body SET COMPRESSION lz4,
    ALTER COLUMN props SET COMPRESSION lz4;

  ALTER TABLE public.outbox
    ALTER COLUMN payload SET COMPRESSION lz4;
END $$;
