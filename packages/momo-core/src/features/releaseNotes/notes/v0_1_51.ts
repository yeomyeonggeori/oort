import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.51. 순서는 `notes/README.md`, 등록은 `notes/index.ts`.
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0151.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.50 승격(main c74161ff6) 뒤 track/uxui에 착륙한 것 가운데 사용자에게 보이는 것만 골랐다.
//   1. askOnPhone: #8290(#8125). 하단 막대 가운데 얼굴. 코메토에 AI가 붙어 있어야 답한다.
//   2. wideTalk · 3. infoPage · 4. cancelRequest: #8290(#8126). 폰만. 요청 취소는 에이전트가 아직 거두지 않은 요청에만 선다(`roomCancelRunId`).
//   5. clearButtons: 웹 · 데스크탑 #8287, 폰 화면 #8295(#8126, ADR-0189 증보 9).
//   6. mentionAlerts(고침): 화면 #8280, 서버 #8276(#8126, ADR-0199 증보 4). 데스크탑과 알림을 켠 웹.
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8290. settings: Line1 #8290(새 버전 안내 A).
//   look: Line1 웹 · 데스크탑 #8283(#8097), 폰 #8290. Line2 #8290.
// 싣지 않은 것: 꺼진 채 나가는 것(에이전트 초대 화면 #8281, 업무 화면의 새 낱말, 앱 아이콘 만들기 #8273, 새 폰 홈 배치)과 서버 안쪽 일.
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3115. v0.1.51을 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않는다.** 날짜 규칙은
//     2026-12-24에 3114(이미 올린 번호)를 주므로, 그날 만들면 3115로 못박는다.
//   · `releasedOn`: 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.51`.
// =============================================================================

export const RELEASE_NOTE_0_1_51: ReleaseNote = {
  version: "0.1.51",
  releasedOn: "2026-12-24",
  phoneBuild: 3115,
  desktopFrom: ["0.1.51"],
  summary: "releaseNotes.v0151.summary",
  items: [
    {
      id: "askOnPhone",
      surfaces: ["phone"],
      title: "releaseNotes.v0151.askOnPhoneTitle",
      changed: "releaseNotes.v0151.askOnPhoneChanged",
      tryIt: "releaseNotes.v0151.askOnPhoneTryIt",
    },
    {
      id: "wideTalk",
      surfaces: ["phone"],
      title: "releaseNotes.v0151.wideTalkTitle",
      changed: "releaseNotes.v0151.wideTalkChanged",
      tryIt: "releaseNotes.v0151.wideTalkTryIt",
    },
    {
      id: "infoPage",
      surfaces: ["phone"],
      title: "releaseNotes.v0151.infoPageTitle",
      changed: "releaseNotes.v0151.infoPageChanged",
      tryIt: "releaseNotes.v0151.infoPageTryIt",
    },
    {
      id: "cancelRequest",
      surfaces: ["phone"],
      title: "releaseNotes.v0151.cancelRequestTitle",
      changed: "releaseNotes.v0151.cancelRequestChanged",
      tryIt: "releaseNotes.v0151.cancelRequestTryIt",
    },
    {
      id: "clearButtons",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0151.clearButtonsTitle",
      changed: "releaseNotes.v0151.clearButtonsChanged",
      tryIt: "releaseNotes.v0151.clearButtonsTryIt",
    },
    {
      id: "mentionAlerts",
      kind: "fix",
      surfaces: ["desktop"],
      title: "releaseNotes.v0151.mentionAlertsTitle",
      changed: "releaseNotes.v0151.mentionAlertsChanged",
      tryIt: "releaseNotes.v0151.mentionAlertsTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0151.conversationsLine1",
      ],
    },
    {
      id: "settings",
      title: "releaseNotes.topic.settings",
      lines: [
        "releaseNotes.v0151.settingsLine1",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0151.lookTopic",
      lines: [
        "releaseNotes.v0151.lookLine1",
        "releaseNotes.v0151.lookLine2",
      ],
    },
  ],
};
