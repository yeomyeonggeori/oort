-- =============================================================================
-- 207_channel_icon.sql — #6548 (ADR-0225 증보 2026-11-30 I1·I3)
--
-- channel 표에 모두에게 보이는 채널 아이콘 열 `icon` 하나를 가산으로 더한다.
--
--   1) channel.icon          닫힌 값(이모지 · 정해진 아이콘+색 역할 · 팀 이모지 id)을
--                            담는 jsonb NULL 열. 없으면 NULL(기본 표식).
--   2) channel_icon_valid_ck 공개·비공개 채널에서만 비-NULL 허용(DM/그룹 DM 금지),
--                            반드시 JSON 객체(jsonb_typeof = 'object', JSON 'null' 거절),
--                            직렬화 바이트 상한 256바이트 이하(octet_length(icon::text) <= 256).
--
-- 보관 여부(archived_at)는 CHECK에 넣지 않는다: 이미 아이콘이 있는 채널을 보관할 때
-- 아이콘 값을 보존해야 하며, 보관된 채널에 대한 쓰기 거절은 PATCH 경로가 판정한다(184 전례).
--
-- 새 표가 아니라 새 RLS 정책 대상이 없다(channel은 이미 ENABLE + FORCE RLS, ws_isolation).
-- 기존 행의 기본값이 NULL이라 메타데이터만 바뀌며 표를 다시 쓰지 않는다.
-- schema_v0.sql과 기존 migration은 불변 — 이 파일이 유일한 DDL이다.
-- 다시 돌려도 안전하다(멱등).
-- =============================================================================

ALTER TABLE channel ADD COLUMN IF NOT EXISTS icon jsonb NULL;

COMMENT ON COLUMN channel.icon IS
  'ADR-0225 증보 2026-11-30 I1·I3 (#6548): closed channel icon visible to every member (emoji, curated icon + theme tone, or workspace expression id). Public/private channels only, JSON object <= 256 UTF-8 bytes (channel_icon_valid_ck).';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'channel'::regclass AND conname = 'channel_icon_valid_ck'
  ) THEN
    ALTER TABLE channel
      ADD CONSTRAINT channel_icon_valid_ck CHECK (
        icon IS NULL
        OR (
          kind IN ('public', 'private')
          AND jsonb_typeof(icon) = 'object'
          AND octet_length(icon::text) <= 256
        )
      );
  END IF;
END $$;
