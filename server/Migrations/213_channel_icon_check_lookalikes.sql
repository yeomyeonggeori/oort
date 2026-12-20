-- =============================================================================
-- 213_channel_icon_check_lookalikes.sql — #6599 (ADR-0225 증보 2026-11-30 I1·I3 후속 3)
--
-- 211_channel_icon_check.sql의 `channel_icon_valid_ck` 제약을 #6599 결정에 맞춰 조인다:
--   1) 공개·비공개 채널에서만 비-NULL 허용(DM/그룹 DM 금지)
--   2) 반드시 JSON 객체(jsonb_typeof = 'object')이고 256 UTF-8 바이트 이하
--      - 256바이트 단위: `octet_length(icon::text)`는 PostgreSQL `jsonb`의 정규
--        글자 꼴(키 정렬 + `:` · `,` 뒤 빈칸 포함)의 UTF-8 바이트 길이를 잰다
--        (서버는 wire compact JSON의 UTF-8 바이트 <= 256을 독립 검사한다).
--   3) `kind` 키 필수(문자열), 닫힌 3종('emoji' · 'icon' · 'expression')만 허용
--   4) 종류별 닫힌 키 집합(여분 키 금지 · 필수 키 필수)과 값 타입·범위:
--      - 'emoji'     : {'kind','value'}, value 문자열 1..=32 UTF-8 바이트,
--                      자물쇠·열쇠·옛 열쇠·방패 닮은꼴 코드 포인트 7종
--                      (U+1F50F..U+1F513, U+1F5DD, U+1F6E1) 거절,
--                      태그 글자(U+E0000..U+E007F)는 정해진 3개 태그 깃발
--                      (잉글랜드 gbeng · 스코틀랜드 gbsct · 웨일스 gbwls)만 허용
--      - 'icon'      : {'kind','name','tone'}, name 문자열 [a-z0-9]+(-[a-z0-9]+)* (1..=40B),
--                      tone 문자열 ∈ ('default','signal','agent','ok','warn','danger')
--      - 'expression': {'kind','id'}, id는 정규 소문자 UUID
--                      (^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)
--
-- 참고:
--   - 이모지 전체 유니코드 문법(Extended_Pictographic · ZWJ · VS16 · 피부색 · 키캡),
--     아이콘 이름 허용 목록, 팀 이모지 활성 여부는 서버 쓰기/읽기 판정
--     (`parse_channel_icon_json`, `decode_channel_icon_column`, `CHANNEL_VISIBLE_ICON_SQL`)이
--     정본으로 집행한다.
--   - 채널 아이콘은 아직 출시 전이라 기존 행을 고치는 UPDATE는 넣지 않는다.
--     이미 저장된 값이 새 규칙에 걸리더라도 읽기 길의 `decode_channel_icon_column`이
--     500 대신 아이콘 없음(`None`)으로 떨어뜨린다.
--   - 새 표가 아니라 새 RLS 정책 대상이 없다(`channel`은 이미 ENABLE + FORCE RLS).
--   - `schema_v0.sql`과 기존 migration(208, 211 포함)은 불변 — 이 파일이 유일한 DDL이다.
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
          AND COALESCE(
            (icon->>'value') !~ '[\U0001F50F-\U0001F513\U0001F5DD\U0001F6E1]',
            false
          )
          AND COALESCE(
            (icon->>'value') !~ '[\U000E0000-\U000E007F]'
            OR (icon->>'value') IN (
              E'\U0001F3F4\U000E0067\U000E0062\U000E0065\U000E006E\U000E0067\U000E007F',
              E'\U0001F3F4\U000E0067\U000E0062\U000E0073\U000E0063\U000E0074\U000E007F',
              E'\U0001F3F4\U000E0067\U000E0062\U000E0077\U000E006C\U000E0073\U000E007F'
            ),
            false
          )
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
          AND COALESCE(
            (icon->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
            false
          )
        ELSE false
      END
    )
  );

COMMENT ON COLUMN channel.icon IS
  'ADR-0225 증보 2026-11-30 I1·I3 (#6548, #6575, #6599): closed channel icon visible to every member (emoji, curated icon + theme tone, or workspace expression id). Public/private channels only, closed kind and per-kind key set, <= 256 UTF-8 bytes of jsonb::text, lookalike emojis refused, tag chars restricted to England/Scotland/Wales tag flags, canonical lowercase UUID for expression.id (channel_icon_valid_ck).';
