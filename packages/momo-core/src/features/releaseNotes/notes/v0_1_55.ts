import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.55. 순서는 `notes/README.md`, 등록은 `notes/index.ts`.
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0155.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.53 승격 뒤 두 트랙에 착륙한 것 가운데 사용자에게 보이는 것만 골랐다.
//   1. workspaces: #8486 · #8503(#4289, ADR-0227). 폰에서 새로 만들기는 서버 운영자만 쓸 수 있다.
//   2. phoneList: #8476 · #8512(#8126, ADR-0239). 고정 대화는 목록 위쪽에 핀 표시가 붙은 두 줄로 선다.
//   3. dmAnswers: #8485 · #8491 · #8493(#8097, ADR-0201 · ADR-0217). 2인 이하 DM의 이어 답하기(「태그 없이도 답하기」 토글은 이번 소식에 싣지 않는다).
//   4. talkTop: #8479 · #8482 · #8505 · #8511 · #8514(#8126, ADR-0217). 폰과 웹/데스크탑 모두.
//   5. bringAssistant: #8451 · #8457 · #8465 · #8466 · #8471 · #8473 · #8478 · #8487 · #8490 · #8495 · #8506 · #8510 · #8538 · #8541(#8092, ADR-0162). **관리자 권한과 서버 설정이 켜져 있어야 보인다.**
//   6. askByVoice: #8469 · #8475(#8098, #8126, ADR-0232). 폰 기기 안에서만 글로 바꾼다.
//   7. askAgain: #8480 · #8494 · #8497 · #8501 · #8513(#8126, #8097, ADR-0217). 1일 뒤 만료되면 요청한 사람에게 「다시 요청」이 뜬다.
//   8. updateWindow: #8481(#8126). 맥 앱에만 있다.
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8488(#8126), Line2 #8468(#8126), Line3 #8509(#8126), Line4 #8472(#8126).
//   agents: Line1 #8470(#8126), Line2 #8474 · #8515(#8097), Line3 #8515 · #8478(#8097, #8092), Line4 #8441(#8091, 맥 앱 프로젝트).
//   look: Line1 #8475 · #8509(#8126), Line2 #8476 · #8509(#8126), Line3 #8502(#8126), Line4 #8462(#8126).
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3120. v0.1.55를 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않는다.**
//   · `releasedOn`: 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.55`.
// =============================================================================

export const RELEASE_NOTE_0_1_55: ReleaseNote = {
  version: "0.1.55",
  releasedOn: "2026-12-30",
  phoneBuild: 3120,
  desktopFrom: ["0.1.55"],
  summary: "releaseNotes.v0155.summary",
  items: [
    {
      id: "workspaces",
      surfaces: ["phone"],
      title: "releaseNotes.v0155.workspacesTitle",
      changed: "releaseNotes.v0155.workspacesChanged",
      tryIt: "releaseNotes.v0155.workspacesTryIt",
    },
    {
      id: "phoneList",
      surfaces: ["phone"],
      title: "releaseNotes.v0155.phoneListTitle",
      changed: "releaseNotes.v0155.phoneListChanged",
      tryIt: "releaseNotes.v0155.phoneListTryIt",
    },
    {
      id: "dmAnswers",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0155.dmAnswersTitle",
      changed: "releaseNotes.v0155.dmAnswersChanged",
      tryIt: "releaseNotes.v0155.dmAnswersTryIt",
    },
    {
      id: "talkTop",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0155.talkTopTitle",
      changed: "releaseNotes.v0155.talkTopChanged",
      tryIt: "releaseNotes.v0155.talkTopTryIt",
    },
    {
      id: "bringAssistant",
      surfaces: ["desktop"],
      title: "releaseNotes.v0155.bringAssistantTitle",
      changed: "releaseNotes.v0155.bringAssistantChanged",
      tryIt: "releaseNotes.v0155.bringAssistantTryIt",
      requires: ["agentInvites"],
    },
    {
      id: "askByVoice",
      surfaces: ["phone"],
      title: "releaseNotes.v0155.askByVoiceTitle",
      changed: "releaseNotes.v0155.askByVoiceChanged",
      tryIt: "releaseNotes.v0155.askByVoiceTryIt",
    },
    {
      id: "askAgain",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0155.askAgainTitle",
      changed: "releaseNotes.v0155.askAgainChanged",
      tryIt: "releaseNotes.v0155.askAgainTryIt",
    },
    {
      id: "updateWindow",
      surfaces: ["desktop"],
      title: "releaseNotes.v0155.updateWindowTitle",
      changed: "releaseNotes.v0155.updateWindowChanged",
      tryIt: "releaseNotes.v0155.updateWindowTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0155.conversationsLine1",
        "releaseNotes.v0155.conversationsLine2",
        "releaseNotes.v0155.conversationsLine3",
        "releaseNotes.v0155.conversationsLine4",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0155.agentsLine1",
        "releaseNotes.v0155.agentsLine2",
        "releaseNotes.v0155.agentsLine3",
        "releaseNotes.v0155.agentsLine4",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0155.lookTopic",
      lines: [
        "releaseNotes.v0155.lookLine1",
        "releaseNotes.v0155.lookLine2",
        "releaseNotes.v0155.lookLine3",
        "releaseNotes.v0155.lookLine4",
      ],
    },
  ],
};
