-- =============================================================================
-- 211_channel_icon_check.sql — #6575 (ADR-0225 증보 2026-11-30 I1·I3 후속)
--
-- 208_channel_icon.sql의 `channel_icon_valid_ck` 제약을 서버의 닫힌 값 규칙에
-- 가깝게 조인다:
--   1) 공개·비공개 채널에서만 비-NULL 허용(DM/그룹 DM 금지)
--   2) 반드시 JSON 객체(jsonb_typeof = 'object')이고 256 UTF-8 바이트 이하
--   3) `kind` 키 필수(문자열), 닫힌 3종('emoji' · 'icon' · 'expression')만 허용
--   4) 종류별 닫힌 키 집합(여분 키 금지 · 필수 키 필수)과 값 타입·범위:
--      - 'emoji'     : {'kind','value'}, value 문자열 1..=32 UTF-8 바이트
--      - 'icon'      : {'kind','name','tone'}, name 문자열 [a-z0-9]+(-[a-z0-9]+)* (1..=40B),
--                      tone 문자열 ∈ ('default','signal','agent','ok','warn','danger')
--      - 'expression': {'kind','id'}, id 비어 있지 않은 문자열
--
-- 참고:
--   - 이모지 유니코드 문법·자물쇠 거절 표·아이콘 이름 허용 목록·팀 이모지 활성 여부는
--     서버 쓰기/읽기 판정(`parse_channel_icon_json`, `CHANNEL_VISIBLE_ICON_SQL`)이
--     정본으로 집행한다.
--   - `expression.id`는 비어 있지 않은 문자열까지만 제약한다(UUID 형식 확인과
--     깨진 id의 안전한 무시 처리는 `CHANNEL_VISIBLE_ICON_SQL`과 읽기 재판정이 맡으며,
--     격리 PG 시험에서 깨진 `expression.id` 행을 DDL 조작 없이 직접 심어 목록 200을
--     검증한다).
--   - 새 표가 아니라 새 RLS 정책 대상이 없다(`channel`은 이미 ENABLE + FORCE RLS).
--   - `schema_v0.sql`과 기존 migration(208 포함)은 불변 — 이 파일이 유일한 DDL이다.
--   - 다시 돌려도 안전하다(멱등).
-- =============================================================================

ALTER TABLE channel DROP CONSTRAINT IF EXISTS channel_icon_valid_ck;

ALTER TABLE channel
  ADD CONSTRAINT channel_icon_valid_ck CHECK (
    icon IS NULL
    OR (
      kind IN ('public', 'private')
      AND jsonb_typeof(icon) = 'object'
      AND octet_length(icon::text) <= 256
      AND icon ? 'kind'
      AND jsonb_typeof(icon->'kind') = 'string'
      AND CASE icon->>'kind'
        WHEN 'emoji' THEN
          icon ? 'value'
          AND icon - ARRAY['kind', 'value']::text[] = '{}'::jsonb
          AND jsonb_typeof(icon->'value') = 'string'
          AND COALESCE(octet_length(icon->>'value') BETWEEN 1 AND 32, false)
        WHEN 'icon' THEN
          icon ? 'name'
          AND icon ? 'tone'
          AND icon - ARRAY['kind', 'name', 'tone']::text[] = '{}'::jsonb
          AND jsonb_typeof(icon->'name') = 'string'
          AND COALESCE(
            octet_length(icon->>'name') BETWEEN 1 AND 40
            AND icon->>'name' ~ '^[a-z0-9]+(-[a-z0-9]+)*$',
            false
          )
          AND jsonb_typeof(icon->'tone') = 'string'
          AND COALESCE(
            icon->>'tone' IN ('default', 'signal', 'agent', 'ok', 'warn', 'danger'),
            false
          )
        WHEN 'expression' THEN
          icon ? 'id'
          AND icon - ARRAY['kind', 'id']::text[] = '{}'::jsonb
          AND jsonb_typeof(icon->'id') = 'string'
          AND COALESCE(octet_length(icon->>'id') > 0, false)
        ELSE false
      END
    )
  );

COMMENT ON COLUMN channel.icon IS
  'ADR-0225 증보 2026-11-30 I1·I3 (#6548, #6575): closed channel icon visible to every member (emoji, curated icon + theme tone, or workspace expression id). Public/private channels only, closed kind and per-kind key set, <= 256 UTF-8 bytes (channel_icon_valid_ck).';
