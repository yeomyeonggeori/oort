---
name: momo-cleanup
description: oort에서 PR이 트랙에 착륙한 직후, 승격 직전 · 직후, 정기 훑기 때 사용한다 — 이슈 닫기, 작업 폴더 · 브랜치 회수, 검수 후속 묶기, 끝났는데 열린 이슈 찾기.
---

# 완료 뒤 정리

트랙 PR의 닫는 낱말(`Closes #N`)은 이슈를 닫지 않는다 — GitHub는 기본 브랜치로 가는 PR의 낱말만 따른다. 그래서 닫기는 통합자의 걸음이고, 워커는 닫지 않는다([기획 운영](../../../docs/planning/README.md) · [공유 워크트리 운영](../../../docs/MULTI_SESSION_OPS.md) 7절).

## 착륙 직후 (통합자, 머지와 같은 차례에)
1. 머지를 확인한다: `scripts/goal_release.sh --dry-run <이슈> --landed --pr <PR>`. 쓰기 전에 MERGED · 대상 브랜치 · 이슈와의 이어짐을 보고, 할 일만 보여 준다.
2. 닫는다: `scripts/goal_release.sh <이슈> --landed --pr <PR>`. 본문이 `Closes`면 닫고 `status:*`를 뗀다. `Refs`뿐이면 열어 둔 채 「일부 착륙」 코멘트만 남는다 — 남은 조각에 이슈 번호가 있는지 본다. 브랜치 이름으로만 이어졌으면 `--close`나 `--partial`을 골라 붙인다.
3. 회수한다: `scripts/worktree_janitor.sh --issue <이슈> --branches`로 먼저 본다. RECLAIM 줄만 `scripts/worktree_janitor.sh --issue <이슈> --branches --cleanup`으로 지운다. HOLD 줄은 지우지 않고 까닭을 기록에 남긴다.
4. 후속을 묶는다: 검수가 남긴 「승격 전에」 줄은 `Followup-of: #<이슈>; when: pre-promotion` 머리 줄을 단 이슈로 옮긴다([momo-work-plan](../momo-work-plan/SKILL.md) 5). 로컬 글에만 두지 않는다.
5. 로컬 장부(요청 원장 · 대기열 · 계획 표)가 있으면 닫힌 이슈를 거기서도 내린다.

## 승격 직전 · 직후
- 직전: `scripts/goal_ledger.py sweep --milestone <승격 마일스톤>`에서 「1. 닫아야 할 것」과 「6. Followup-of …; when: pre-promotion 인 열린 이슈」가 0이다. 남기면 까닭을 승격 PR 본문에 적는다.
- 직후: 바뀐 점은 [RELEASING](../../../docs/RELEASING.md) §1.2대로 옮긴다. 마일스톤에 남은 열린 이슈를 다음 승격으로 넘기거나 접고([momo-work-plan](../momo-work-plan/SKILL.md) 7) 마일스톤을 닫는다.

## 정기 훑기
- `scripts/goal_ledger.py sweep --since <YYYY-MM-DD>`: 닫아야 할 것 · 일부 착륙 · 라벨이 남은 닫힌 이슈 · 머리 줄 없는 마일스톤 이슈.
- `scripts/worktree_janitor.sh --branches --remote-branches`: 회수할 작업 폴더 · 브랜치(보고만).
- Docker 자원은 [회수 런북](../../../docs/runbooks/local-resource-reclaim.md).

## 끝 조건
- 착륙한 이슈가 닫혔거나 「일부 착륙」 코멘트와 남은 조각의 번호가 있다.
- 훑기의 「1. 닫아야 할 것」이 0이고, 남긴 HOLD 줄마다 까닭이 적혀 있다.

## 하지 않는 것
- 도구가 HOLD로 남긴 작업 폴더 · 브랜치를 손으로 지우지 않는다. 지우지 않는 것의 기준은 [공유 워크트리 운영](../../../docs/MULTI_SESSION_OPS.md) 1절 · 9절이다.
- 이 걸음에서 CURRENT_STATE · JOURNAL을 고치지 않는다. 고치는 때는 [AGENTS](../../../AGENTS.md)가 정한다.
