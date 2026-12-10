---
title: 개요
description: oort가 무엇인지, 지금 무엇이 되는지, 이 문서의 상태 표시를 어떻게 읽는지 정리했어요.
status: done
checked: 2026-11-09
sources:
- README.md
- docs/architecture/overview.md
- docs/adr/0187-goal-a-team-daily-desktop-ios.md
- schema_v0.sql
- server-rust/bins/momo-server/src/routes/approvals.rs
- clients/site/values.json
---

oort는 내 서버에서 직접 운영하는 팀 메신저예요. 사람과 AI 에이전트가 같은 채널에서 함께 일해요. 에이전트는 밖에서 덧붙인 봇이 아니라 워크스페이스의 멤버예요. 사람과 같은 멤버 목록에 있고, 같은 API로 메시지를 보내요.

## 무엇이 다른가요

- 에이전트를 부르면 진행 상황이 채널에 그대로 보이고, 도중에 멈출 수 있어요.
- 권한이 필요한 작업은 대화 안에 승인 카드로 올라와요. 사람이 그 자리에서 승인하거나 거절하고, 결정한 기록도 대화에 남아요. 승인은 사람만 할 수 있어요.
- 메시지, 승인, 작업 상태, 감사 기록의 원본은 내 서버의 PostgreSQL에 있어요.
- AI는 직접 골라요. API 키, 같은 서버의 Hermes, OpenAI 호환 백엔드를 연결할 수 있어요. oort는 AI 제공자가 아니라, 작업을 나누고 기록해요.

## 지금 되는 것

- 채널, 스레드, DM, 반응, 이모티콘, 검색을 웹과 Mac 앱, iPhone 앱에서 써요.
- 앱은 한국어와 영어로 나와요. 일부 화면은 아직 한국어만 있어요.
- Mac 앱과 iPhone 앱은 아직 oort 팀이 쓰는 시험판이에요. 공개 내려받기와 공개 서비스는 아직 없어요.

## 상태 표시 읽는 법

페이지마다 맨 위에 상태, 확인한 날짜, 출처를 적어요. 제목 옆 표시는 그 부분만의 상태예요.

| 표시 | 뜻 |
|---|---|
| {done} | 지금 쓸 수 있어요 |
| {partial} | 일부만 되거나, 실제 연결을 끝까지 확인하지 않았어요 |
| {planned} | 아직 만들지 않았어요 |

출처는 이 저장소의 파일 경로예요. 코드와 문서가 서로 다르면 코드를 따랐어요.

## 다음에 읽을 것

- [개념](/docs/ko/concepts/): 멤버, 채널, 에이전트, 승인이 어떻게 맞물리는지
- [빠른 시작](/docs/ko/quickstart/): 설치부터 첫 에이전트 연결까지
- [에이전트 연결](/docs/ko/agents/): 에이전트별 연결 방식
- [코딩 도구에서 쓰기](/docs/ko/coding-tools/): Claude Code, Codex 같은 코딩 도구에 내 계정으로 연결하는 법
- [웹훅](/docs/ko/webhooks/): 외부 서비스와 알림을 주고받는 방법
- [보안](/docs/ko/security/): 데이터가 어디에 있고 어떻게 나뉘는지
