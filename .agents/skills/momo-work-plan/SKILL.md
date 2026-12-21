---
name: momo-work-plan
description: oort의 새 요청 · 결정 · 검수 결과를 칸과 GitHub 이슈로 내릴 때 사용한다 — 이슈 초안을 쓸 때, 발행할 때, 칸을 조각으로 가를 때, 칸을 다음 승격으로 넘기거나 접을 때.
---

# 작업 계획 — 요청에서 이슈까지

계약의 크기는 [기획 운영](../../../docs/planning/README.md)의 표를, 언제 어느 묶음에 넣는지는 [PIPELINE](../../../docs/planning/PIPELINE.md) §5를 따른다. 여기는 걸음만 적는다.

## 걸음
1. 요청을 가른다. 요청마다 끝이 셋 가운데 하나여야 한다: 이슈 번호 / 답으로 끝남 / 넘김 · 접음(까닭 한 줄).
2. 먼저 정할 것을 본다: ADR이 필요한 변경([AGENTS](../../../AGENTS.md)), 화면이 바뀌면 시안 확정. 정해지기 전에는 구현 칸을 발행하지 않거나 본문에 무엇 뒤에 머지하는지 적는다.
3. 칸을 나눈다. 칸 = PR 하나로 닫히는 일. 조각으로 가르면 조각마다 이슈와 열쇠를 그 자리에서 준다. 「뒤 칸」 · 「후속」 · 「나중에」를 쓰는 줄에는 이슈 번호를 함께 적는다.
4. 차례와 트랙을 정한다. 같은 파일을 고치는 칸끼리는 `After:`로 차례를 적고, 트랙은 [TRACKS](../../../docs/TRACKS.md)의 소유 표로 고른다(`Base:`).
5. 본문을 쓴다. 본문 첫 12줄 안에 머리 줄을 한 줄에 하나씩 두고, 이어서 Goal / Acceptance / Out of scope / 검증. 꼴은 아래 글자 그대로다(`Base:` 값은 `main` · `track/engine` · `track/uxui` 가운데 하나, `lane` · `size`는 빠져도 된다).
   ```
   Base: track/engine
   Cell: <열쇠>; lane: <갈래>; size: <수>
   After: #<이슈> #<이슈>
   Roots: <요청 번호 · 시안 장면 · ADR 절>
   ```
   칸이 아닌 이슈(검수 후속 · 운영)는 `Cell:` 대신 `Followup-of: #<이슈>; when: pre-promotion`(또는 `when: later`)를 쓴다. `when:`은 빠지면 안 된다.
6. 발행 · 검사: 발행 전에 `scripts/goal_ledger.py lint --file <초안>`, 이슈를 만들고 승격 마일스톤에 넣은 뒤 `scripts/goal_ledger.py lint <이슈>`.
7. 넘김 · 접음: 넘기면 마일스톤을 다음 승격으로 옮기고 까닭을 코멘트로, 접으면 「계획 없음(not planned)」으로 닫고 까닭을 코멘트로 남긴다.

## 끝 조건
- 요청마다 끝이 적혀 있다.
- 발행한 이슈마다 `lint`가 통과하고, `scripts/goal_ledger.py progress --milestone <승격 마일스톤>`에 그 칸이 보인다.

## 하지 않는 것
- 이 저장소는 공개다. 이슈 · 코멘트에 사람 이름, 대화 원문, 기계 경로, 비공개 계획 글의 내용을 쓰지 않는다.
- 워커를 띄우거나 모델을 고르지 않는다([PIPELINE](../../../docs/planning/PIPELINE.md) · [실행 어댑터](../../../docs/planning/worker-adapters.md)).
