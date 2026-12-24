---
name: "Chore (빌드/툴링/문서/잡일)"
about: "기능 외 작업: 빌드·CI·툴링·문서·리팩터·운영. 이슈 본문이 곧 작업 goal이 된다."
title: "[chore] <한 줄 목표>"
labels: ["type:chore", "status:ready", "agent:codex-ok"]
---

> 기능 변경이 아닌 유지보수/툴링/문서/운영 작업. 무관한 리팩터를 끼워넣지 말 것(AGENTS.md: 한 이슈 = 한 goal = 한 PR).
> 문서 위주면 `type:docs`로, CI면 `area:ci`로 라벨을 보정한다. Acceptance에 검증 등급(`[ci]=syntax/lint, [infra]=파일 존재+정합, [manual]=사람 1회` 등)을 명시.

## Goal
<!-- 한 문장. 예: .github/workflows/pr-ci.yml 의 node 레인에 lint 단계 추가 + actionlint 통과. -->

## Context
<!-- 근거 경로/링크. 예: docs/cicd/00-apple-cicd-pipeline.md CI2 티켓, ROADMAP MOMO-050. -->
- Milestone: M_
- Spine 티켓(ROADMAP): MOMO-NNN
- 관련 문서: docs/planning/ROADMAP.md / docs/planning/BUILD_TICKETS.md

## Acceptance (검증 등급 + 체크박스)
- [ ] [ci]/[infra]/[manual] <검증 명령 또는 산출 파일>
- [ ] 기존 빌드/워크플로우 안 깨짐 (`make build` green 유지)
- [ ] (release 관련이면) 🔒 `release-desktop.yml`·`publish_next_build.sh`는 dry-run 외 실행을 증거 빌드 owner 승인 또는 해당 M7 등급 PASS + 배포 건마다 owner 승인 뒤에만 한다. next 채널 발행도 M7-I PASS + 건별 owner 승인 뒤에만
- [ ] 관련 docs 갱신(증거는 PR 본문)

## Depends on
<!-- 선행 이슈/티켓. 예: Depends on #NN -->

## Out of scope
<!-- 스코프 밖. 필요하면 새 이슈로. -->
