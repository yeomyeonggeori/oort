import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.53. 순서는 `notes/README.md`, 등록은 `notes/index.ts`.
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0153.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.52 승격 뒤 두 트랙에 착륙한 것 가운데 사용자에게 보이는 것만 골랐다.
//   1. terminalBeside: #8389(#8091). 맥 앱에만 있다.
//   2. askLayer: #8392(#8126, #8097).
//   3. inviteQr: 화면 #8398, 규칙 #8369, 페이지 #8388(#4253, ADR-0243). **초대 페이지는 서버의 `MOMO_JOIN_PAGE_ENABLED`가 켜져 있어야 보인다.**
//   4. reportMessage: 서버 #8374 · #8393, 화면은 #8175(ADR-0241).
//   5. aheadCount: 서버 #8403, 화면은 #8097(ADR-0245).
//   6. deleteStops: #8393(#8175, ADR-0241). 사람의 컴퓨터에서 이미 시작한 일은 멈추지 않는다.
//   7. adminInvite: 규칙 #8369, 화면 #8398(#4253, ADR-0243).
//   8. windowPlace: #8386(#8126). 맥 앱에만 있다.
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8408(#8097), Line2 #8375(#8126), Line3 #8412 · #8422(#5641), Line4 #8424(#8126). agents: Line1 #8390(#8126), Line2 #8419 · #8423 · #8424(#8097, #8126).
//   look: Line1 #8402(#8126), Line2 #8399(#8091), Line3 #8387(#8126), Line4 #8408(#8097).
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3117. v0.1.53을 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않는다.**
//   · `releasedOn`: 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.53`.
// =============================================================================

export const RELEASE_NOTE_0_1_53: ReleaseNote = {
  version: "0.1.53",
  releasedOn: "2026-12-28",
  phoneBuild: 3117,
  desktopFrom: ["0.1.53"],
  summary: "releaseNotes.v0153.summary",
  items: [
    {
      id: "terminalBeside",
      surfaces: ["desktop"],
      title: "releaseNotes.v0153.terminalBesideTitle",
      changed: "releaseNotes.v0153.terminalBesideChanged",
      tryIt: "releaseNotes.v0153.terminalBesideTryIt",
    },
    {
      id: "askLayer",
      surfaces: ["phone"],
      title: "releaseNotes.v0153.askLayerTitle",
      changed: "releaseNotes.v0153.askLayerChanged",
      tryIt: "releaseNotes.v0153.askLayerTryIt",
    },
    {
      id: "inviteQr",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0153.inviteQrTitle",
      changed: "releaseNotes.v0153.inviteQrChanged",
      tryIt: "releaseNotes.v0153.inviteQrTryIt",
    },
    {
      id: "reportMessage",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0153.reportMessageTitle",
      changed: "releaseNotes.v0153.reportMessageChanged",
      tryIt: "releaseNotes.v0153.reportMessageTryIt",
    },
    {
      id: "aheadCount",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0153.aheadCountTitle",
      changed: "releaseNotes.v0153.aheadCountChanged",
      tryIt: "releaseNotes.v0153.aheadCountTryIt",
    },
    {
      id: "deleteStops",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0153.deleteStopsTitle",
      changed: "releaseNotes.v0153.deleteStopsChanged",
      tryIt: "releaseNotes.v0153.deleteStopsTryIt",
    },
    {
      id: "adminInvite",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0153.adminInviteTitle",
      changed: "releaseNotes.v0153.adminInviteChanged",
      tryIt: "releaseNotes.v0153.adminInviteTryIt",
    },
    {
      id: "windowPlace",
      surfaces: ["desktop"],
      title: "releaseNotes.v0153.windowPlaceTitle",
      changed: "releaseNotes.v0153.windowPlaceChanged",
      tryIt: "releaseNotes.v0153.windowPlaceTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0153.conversationsLine1",
        "releaseNotes.v0153.conversationsLine2",
        "releaseNotes.v0153.conversationsLine3",
        "releaseNotes.v0153.conversationsLine4",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0153.agentsLine1",
        "releaseNotes.v0153.agentsLine2",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0153.lookTopic",
      lines: [
        "releaseNotes.v0153.lookLine1",
        "releaseNotes.v0153.lookLine2",
        "releaseNotes.v0153.lookLine3",
        "releaseNotes.v0153.lookLine4",
      ],
    },
  ],
};
