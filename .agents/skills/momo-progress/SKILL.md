---
name: momo-progress
description: oort의 진척을 세거나 보고하기 전에 사용한다 — 「어디까지 됐나」 · 「얼마나 남았나」를 답할 때, 브리핑 직전, 승격 묶음의 칸 수를 다시 셀 때, 범위가 바뀐 뒤.
---

# 진척 — 정본과 세는 걸음

숫자는 기억에서 옮기지 않고 그때마다 도구로 다시 센다. 보고의 꼴은 [기획 운영](../../../docs/planning/README.md)의 「보고·문서 수명」을 따른다.

## 정본
| 물음 | 정본 |
|---|---|
| 방향 · 이정표 | [ROADMAP](../../../docs/planning/ROADMAP.md) |
| 묶음(이번 승격에 든 것) | GitHub 마일스톤 — 승격 묶음마다 하나([PIPELINE](../../../docs/planning/PIPELINE.md) §5) |
| 칸 하나의 계약 · 상태 | 이슈. 본문 머리의 `Cell:` 줄이 칸의 표시다 |
| 지금 · 다음 | [CURRENT_STATE](../../../docs/planning/CURRENT_STATE.md) |
| 나간 것 | [CHANGELOG](../../../CHANGELOG.md), 증거는 PR 본문 |

## 걸음
1. 센다: `scripts/goal_ledger.py progress --milestone <승격 마일스톤>`. 아직 발행하지 않은 칸까지 세려면 로컬 계획 표를 `--plan <계획 표>`로 더한다.
2. 어긋남을 본다: `scripts/goal_ledger.py sweep --milestone <승격 마일스톤>`. 「1. 닫아야 할 것」이 있으면 [momo-cleanup](../momo-cleanup/SKILL.md)부터 하고 다시 센다.
3. 적는다: 도구가 낸 상태별 수(착륙 · 일부 착륙 · PR 열림 · 작업 중 · 이슈만 · 미발행), 계획 없음 수, 센 시각. 칸이 아닌 일(검수 후속 · 수리 · 운영)은 따로 적는다.
4. 범위가 바뀌었으면(칸이 늘거나 갈라지거나 넘어감) 마일스톤 설명의 `cells-planned: <수>; as-of: <날짜>` 줄을 고친다. CURRENT_STATE는 [AGENTS](../../../AGENTS.md)가 정한 때에만 고친다.

## 끝 조건
- 보고의 숫자가 이번에 돌린 도구 출력과 같고 센 시각이 적혀 있다.
- 계획 표 없이 셌으면 「미발행은 `cells-planned`와의 차이」라고 적는다.

## 하지 않는 것
- 일부 착륙을 착륙에 넣지 않는다. 착륙은 닫힌(완료) 이슈뿐이다.
- 이 스킬이나 다른 문서에 센 숫자의 사본을 남기지 않는다.
- 세는 동안 이슈 · 라벨 · 마일스톤을 고치지 않는다(도구는 읽기만 한다).
