import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.56. 순서는 `notes/README.md`, 등록은 `notes/index.ts`.
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0156.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.55 승격 뒤 두 트랙에 착륙한 것 가운데 사용자에게 보이는 것만 골랐다.
//   1. assistantLive: #8609(#8092, #8126).
//   2. groupTalk: #8593 · #8594 · #8597(#5394 · #5395 · #5396, ADR-0221). **서버의 `MOMO_GROUP_DM_ENABLED`가 켜져 있어야 보인다.**
//   3. askCard: #8567 · #8572(#8126).
//   4. teamMemory: #8574 · #8592(#8120, ADR-0196). 관리자만 정한다. 폰은 인박스의 카드에서 연다.
//   5. workNews: #8607 · #8611(#8080, ADR-0236). 업무를 켠 서버에서만 보이고, 채널은 웹 · 맥에서 이끄는 사람이 고른다.
//   6. unreadSummary: #8610(#8097). 폰에만 있다.
//   7. setUpTools: #8579 · #8580 · #8587 · #8589(#8091, ADR-0190 · ADR-0193). 맥 앱에만 있다.
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8565 · #8571(#8126), Line2 #8558 · #8562(#8126), Line3 #8575 · #8578(#8097).
//   agents: Line1 #8584(#8097), Line2 #8602(#8097), Line3 #8595 · #8601(#8591, 설치 운영자에게만).
//   look: Line1 #8568(#8097), Line2 #8603 · #8609(#8126).
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3121. v0.1.56을 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않는다.**
//   · `releasedOn`: 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.56`.
// =============================================================================

export const RELEASE_NOTE_0_1_56: ReleaseNote = {
  version: "0.1.56",
  releasedOn: "2027-01-01",
  phoneBuild: 3121,
  desktopFrom: ["0.1.56"],
  summary: "releaseNotes.v0156.summary",
  items: [
    {
      id: "assistantLive",
      surfaces: ["phone", "desktop"],
      icon: "bot",
      title: "releaseNotes.v0156.assistantLiveTitle",
      changed: "releaseNotes.v0156.assistantLiveChanged",
      tryIt: "releaseNotes.v0156.assistantLiveTryIt",
    },
    {
      id: "groupTalk",
      surfaces: ["phone", "desktop"],
      icon: "users",
      title: "releaseNotes.v0156.groupTalkTitle",
      changed: "releaseNotes.v0156.groupTalkChanged",
      tryIt: "releaseNotes.v0156.groupTalkTryIt",
    },
    {
      id: "askCard",
      surfaces: ["phone", "desktop"],
      icon: "list-checks",
      title: "releaseNotes.v0156.askCardTitle",
      changed: "releaseNotes.v0156.askCardChanged",
      tryIt: "releaseNotes.v0156.askCardTryIt",
    },
    {
      id: "teamMemory",
      surfaces: ["phone", "desktop"],
      icon: "settings",
      title: "releaseNotes.v0156.teamMemoryTitle",
      changed: "releaseNotes.v0156.teamMemoryChanged",
      tryIt: "releaseNotes.v0156.teamMemoryTryIt",
    },
    {
      id: "workNews",
      surfaces: ["phone", "desktop"],
      icon: "flag",
      title: "releaseNotes.v0156.workNewsTitle",
      changed: "releaseNotes.v0156.workNewsChanged",
      tryIt: "releaseNotes.v0156.workNewsTryIt",
      requires: ["projects"],
    },
    {
      id: "unreadSummary",
      surfaces: ["phone"],
      title: "releaseNotes.v0156.unreadSummaryTitle",
      changed: "releaseNotes.v0156.unreadSummaryChanged",
      tryIt: "releaseNotes.v0156.unreadSummaryTryIt",
    },
    {
      id: "setUpTools",
      surfaces: ["desktop"],
      icon: "square-terminal",
      title: "releaseNotes.v0156.setUpToolsTitle",
      changed: "releaseNotes.v0156.setUpToolsChanged",
      tryIt: "releaseNotes.v0156.setUpToolsTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0156.conversationsLine1",
        "releaseNotes.v0156.conversationsLine2",
        "releaseNotes.v0156.conversationsLine3",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0156.agentsLine1",
        "releaseNotes.v0156.agentsLine2",
        "releaseNotes.v0156.agentsLine3",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0156.lookTopic",
      lines: [
        "releaseNotes.v0156.lookLine1",
        "releaseNotes.v0156.lookLine2",
        "releaseNotes.v0156.lookLine3",
      ],
    },
  ],
};
