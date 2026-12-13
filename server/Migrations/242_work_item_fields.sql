-- 업무에 하위 상태 · 기한 · 설명 칸 셋을 더한다 (#7264).
-- =============================================================================
-- 242_work_item_fields.sql — #7264 (ADR-0222 증보 2026-12-14 「업무」 H5 · H7 · H10, 칸 엔1 · W9-A1)
--
-- 업무(work_item)에 사람이 고치는 칸 셋을 더한다. 새 표 · 새 정책 · 새 역할 권한은 없다(칸만 더하므로
-- 187 의 RLS 정책 ws_isolation 과 197 의 work-item-lockdown 블록이 그대로 덮는다).
--
--   open_status   열린 업무의 하위 상태: 'planned'(예정) | 'in_progress'(진행 중). 닫힌 업무(done ·
--                 cancelled)에서는 반드시 NULL 이다(work_item_open_status_ck). 열린 업무의 NULL 은
--                 「예정」으로 읽는다 — 옛 열린 행은 고치지 않고 예정으로 읽힌다(되채우기 없음).
--                 그래서 state · closed_at · closed_by_member_id(187 work_item_closed_ck)와 어긋날 수 없다:
--                 닫힌 행에 하위 상태가 남는 쓰기는 check_violation 이다. 닫기 경로는 이 칸을 NULL 로 비운다.
--   due_on        기한. 날짜 하나(시각 없음), NULL 허용.
--   description   설명. 사람이 쓴 일반 텍스트, NULL 허용. 다듬은 뒤 1~4000자, 줄바꿈(\n)만 더 받고
--                 제목과 같은 제어 · 보이지 않는 · 방향 문자 금지(work_item_description_ck). Rust 쪽 규칙
--                 (routes/work_items.rs checked_description)이 이 CHECK 를 포함하므로 CHECK 가 먼저 터지지 않는다.
--
-- 우선순위 칸은 넣지 않는다(증보 H7). 담당 칸(NOT NULL · 사람만)은 그대로다(담당 비우기는 이 칸 밖).
--
-- LOCK NOTE: ALTER TABLE 은 커밋까지 ACCESS EXCLUSIVE 를 쥔다. 기본값 없는 NULL 허용 칸 추가는 메타데이터만
-- 바꾸고, 새 CHECK 셋은 새 칸만 보므로(옛 행은 모두 NULL 이라 참) 한 번 훑는 비용뿐이다(지금 규모에서 짧다).
-- schema_v0.sql 은 건드리지 않는다.
-- =============================================================================

ALTER TABLE work_item
  ADD COLUMN open_status text,
  ADD COLUMN due_on      date,
  ADD COLUMN description text;

ALTER TABLE work_item
  ADD CONSTRAINT work_item_open_status_ck CHECK (
    open_status IS NULL
    OR (state = 'open' AND open_status IN ('planned', 'in_progress'))),
  ADD CONSTRAINT work_item_description_ck CHECK (
    description IS NULL
    OR (description = btrim(description)
        AND char_length(description) BETWEEN 1 AND 4000
        AND replace(description, E'\n', '') !~ '[[:cntrl:]\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'));

COMMENT ON COLUMN work_item.open_status IS
  '#7264 ADR-0222 증보 H5: 열린 업무의 예정(planned) · 진행 중(in_progress). 닫힌 업무는 NULL, 열린 업무의 NULL 은 예정.';
COMMENT ON COLUMN work_item.due_on IS
  '#7264 ADR-0222 증보 H7: 기한(날짜 하나, NULL 허용).';
COMMENT ON COLUMN work_item.description IS
  '#7264 ADR-0222 증보 H7: 설명(사람이 쓴 일반 텍스트, 1~4000자, 줄바꿈만 더 받음, NULL 허용).';
