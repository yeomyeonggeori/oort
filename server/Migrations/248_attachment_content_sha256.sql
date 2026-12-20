-- #7342 (ADR-0231 D1 · 공간 보관함 증보): attachment.content_sha256 열과 32바이트 길이 제약 추가
--
-- 저장 때 잰 파일 본문의 SHA-256 지문(32바이트 raw bytea, NULL 허용)을 담는 열만 더한다.
-- 기존 행은 NULL로 남고, 표를 다시 쓰지 않는다.
-- 길이 제약은 NOT VALID로 추가한 뒤 별도 문장에서 VALIDATE CONSTRAINT 한다(정합성 확인 문장을 나눈 것).
-- migration 러너가 파일 하나를 한 트랜잭션으로 돌리므로 잠금 시간을 줄이는 효과는 없다 —
-- 새 열은 모든 행이 NULL이라 확인은 표를 한 번 훑는 것뿐이고, lock_timeout이 기다림의 상한이다.
-- lock_timeout 상한 안에 잠금을 얻지 못하면 한 트랜잭션으로 실패해 열 · 제약이 하나도 생기지 않는다.
-- 워크스페이스 간 전역 비교를 구조로 막기 위해 유일 제약 · 유일 색인 · 지문 단독 색인을 두지 않는다.
-- attachment 표의 RLS 정책(ws_isolation) · FORCE RLS · 열 단위 역할 권한(momo_notifier)은 바꾸지 않는다.
-- schema_v0.sql과 기존 migration은 불변.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '3s', true);

  ALTER TABLE public.attachment
    ADD COLUMN IF NOT EXISTS content_sha256 bytea;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.attachment'::regclass
       AND conname = 'attachment_content_sha256_len_ck'
  ) THEN
    ALTER TABLE public.attachment
      ADD CONSTRAINT attachment_content_sha256_len_ck
      CHECK (content_sha256 IS NULL OR octet_length(content_sha256) = 32) NOT VALID;
  END IF;

  ALTER TABLE public.attachment
    VALIDATE CONSTRAINT attachment_content_sha256_len_ck;

  COMMENT ON COLUMN public.attachment.content_sha256 IS
    'ADR-0231 D1 · 공간 보관함 증보 (#7342): 저장 때 잰 파일 본문의 SHA-256 지문(32바이트 raw bytea, NULL=미기록). 워크스페이스 안에서만 뜻을 가지며 전역 비교 · 유일 제약 · 지문 단독 색인을 두지 않는다.';
END $$;
