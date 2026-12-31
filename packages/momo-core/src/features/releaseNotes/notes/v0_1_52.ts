import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.52. 순서는 `notes/README.md`, 등록은 `notes/index.ts`.
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0152.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.51 승격 뒤 두 트랙에 착륙한 것 가운데 사용자에게 보이는 것만 골랐다.
//   1. workSteps: 웹 · 데스크탑의 프로젝트 화면(#8202)과 폰의 「내 업무」 #8303 · #8329. **서버의 `MOMO_PROJECTS_ENABLED`가 켜져 있어야 보인다.**
//   2. workArrives: 화면 #8349, 서버 #8337(#8202). 같은 스위치를 따른다.
//   3. phoneHome: #8341(#8126, ADR-0239 증보 1).
//   4. inviteAgent: 화면 #8281 · #8344, 서버 #8336(#8079, #8153). **서버의 `MOMO_AGENT_INVITES_ENABLED`가 켜져 있어야 보인다.** 만드는 곳은 웹과 데스크탑이다.
//   5. glassTalk: #8309(#8126). 웹 · 데스크탑의 넓은 창.
//   6. findInTalk: #8308(#8126).
//   7. macIcon: #8350(#8158, ADR-0240). 맥 앱에만 있다. 만들기 창은 다음 판이다.
//   8. shortTalk(고침): #8332(#8126).
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8319. attachments: Line1 #8328(#6589). agents: Line1 #8343 · #8351 · #8352, Line2 #8312(#8080, 업무가 켜진 서버).
//   settings: Line1 #8331(#8095), Line2 #8174(ADR-0238, 폰과 맥). **Line2는 서버의 `MOMO_APP_RUNS`가 켜져 있어야 카드와 스위치가 보인다.**
//   look: Line1 #8326(#8158).
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3116. v0.1.52를 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않는다.**
//   · `releasedOn`: 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.52`.
// =============================================================================

export const RELEASE_NOTE_0_1_52: ReleaseNote = {
  version: "0.1.52",
  releasedOn: "2026-12-25",
  phoneBuild: 3116,
  desktopFrom: ["0.1.52"],
  summary: "releaseNotes.v0152.summary",
  items: [
    {
      id: "workSteps",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0152.workStepsTitle",
      changed: "releaseNotes.v0152.workStepsChanged",
      tryIt: "releaseNotes.v0152.workStepsTryIt",
      requires: ["projects"],
    },
    {
      id: "workArrives",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0152.workArrivesTitle",
      changed: "releaseNotes.v0152.workArrivesChanged",
      tryIt: "releaseNotes.v0152.workArrivesTryIt",
      requires: ["projects"],
    },
    {
      id: "phoneHome",
      surfaces: ["phone"],
      title: "releaseNotes.v0152.phoneHomeTitle",
      changed: "releaseNotes.v0152.phoneHomeChanged",
      tryIt: "releaseNotes.v0152.phoneHomeTryIt",
    },
    {
      id: "inviteAgent",
      surfaces: ["desktop"],
      title: "releaseNotes.v0152.inviteAgentTitle",
      changed: "releaseNotes.v0152.inviteAgentChanged",
      tryIt: "releaseNotes.v0152.inviteAgentTryIt",
      requires: ["agentInvites"],
    },
    {
      id: "glassTalk",
      surfaces: ["desktop"],
      title: "releaseNotes.v0152.glassTalkTitle",
      changed: "releaseNotes.v0152.glassTalkChanged",
      tryIt: "releaseNotes.v0152.glassTalkTryIt",
    },
    {
      id: "findInTalk",
      surfaces: ["phone"],
      title: "releaseNotes.v0152.findInTalkTitle",
      changed: "releaseNotes.v0152.findInTalkChanged",
      tryIt: "releaseNotes.v0152.findInTalkTryIt",
    },
    {
      id: "macIcon",
      surfaces: ["desktop"],
      title: "releaseNotes.v0152.macIconTitle",
      changed: "releaseNotes.v0152.macIconChanged",
      tryIt: "releaseNotes.v0152.macIconTryIt",
    },
    {
      id: "shortTalk",
      kind: "fix",
      surfaces: ["phone"],
      title: "releaseNotes.v0152.shortTalkTitle",
      changed: "releaseNotes.v0152.shortTalkChanged",
      tryIt: "releaseNotes.v0152.shortTalkTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0152.conversationsLine1",
        "releaseNotes.v0152.conversationsLine2",
      ],
    },
    {
      id: "attachments",
      title: "releaseNotes.topic.attachments",
      lines: [
        "releaseNotes.v0152.attachmentsLine1",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0152.agentsLine1",
        "releaseNotes.v0152.agentsLine2",
      ],
    },
    {
      id: "settings",
      title: "releaseNotes.topic.settings",
      lines: [
        "releaseNotes.v0152.settingsLine1",
        "releaseNotes.v0152.settingsLine2",
        "releaseNotes.v0152.settingsLine3",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0152.lookTopic",
      lines: [
        "releaseNotes.v0152.lookLine1",
      ],
    },
  ],
};
