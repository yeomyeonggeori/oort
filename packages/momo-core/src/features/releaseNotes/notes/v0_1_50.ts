import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.50. v0.1.49(#8203)와 같은 절차의 파일이다(순서는 `notes/README.md`, 등록은 `notes/index.ts`).
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0150.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.49 승격(main 93e230c65) 뒤 track/uxui에 착륙했거나 이번 판에 싣기로 한 것에서, 사용자에게 보이는 것만 골랐다. 화면 낱말은
// 사전과 화면 코드에서 가져왔다. 항목마다 고른 PR:
//   1. findOrAsk: #8199(#8125). 웹 · 데스크탑만이고 폰(#8213)은 이번 판에 없다. 이름이면 가고 문장이면 시킨다(`looksLikeAsk`). 코메토에 AI가
//      붙어 있어야 답한다.
//   2. pressMenu: #8254(#8126). 폰만.
//   3. wordEmoticon: 화면 #8169, 서버 #8160(#8136). 웹 · 데스크탑만이고 폰은 아직 사진이 있어야 한다. 그림이 카드로 오는 것은 운영자가 agent-worker에
//      `OORT_HOSTED_MEDIA_STRICT=1`(기본 꺼짐, 정확히 `1`)을 켜고 같은 서버 Hermes에 그림을 만들 수 있는 구독이 붙은 곳에서만 되므로 조건을 「써
//      보세요」에 적었다. 꺼져 있으면 글로 된 답만 온다. `OORT_COHOSTED_AGENT_IMAGE_TOOL`은 코메토가 Hermes에 맡기는 다른 길이다.
//   4. channelArchive: #8257(#8100). 웹 · 데스크탑, 소유자 · 관리자. 기본 채널은 보관하지 못한다. 서버의 `MOMO_CHANNEL_ARCHIVE_ENABLED`
//      (기본 꺼짐)가 켜져 있어야 해서 조건을 「써 보세요」에 적었다. 꺼진 서버에서는 「채널 보관」 줄과 「보관됨」이 서지 않는다(#8126).
//   5. memoryByChannel: #8257(#8100). 웹 · 데스크탑. 채널별 정리는 스위치 없이 되고, 주제와 요약은 `MEMORY_TOPIC_READ_ENABLED`(기본 꺼짐)를
//      켠 서버에서만 선다.
//   6. nightIcon: #8230(#8158). 아이콘 고르기 · 만들기는 아직 없어서 말하지 않는다.
//   7. dmAlerts(고침): #8251(#8126). 데스크탑과, 사람이 알림을 켠 브라우저 탭(`DesktopNotifications`의 `canNotify`).
//   8. rightPlace(고침): 앞 문장은 #8249(#8183, 착륙). **뒷 문장(검색 결과 · 알림에서 들어가기)과 「써 보세요」는 #8183의 다음 PR이다. 그 PR이
//      이번 판에 못 들어가면 둘을 바꾼다.**
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8254. Line2 #8229(#8185). **Line3은 #8183의 다음 PR이다(`useIdleWorkspaceStates`). 못 들어가면 뺀다.**
//   agents: Line1 화면 #8211, 서버 #8196(#8164). 소유자 · 관리자에게만, 코메토가 없는 곳에서만 선다.
//   emoticons: Line1 · Line2 #8169(#8136).
//   look: Line1 #8246(#8097). 움직임 줄이기를 켜면 멈춘 그림이다.
// 싣지 않은 것: 꺼진 채 나가는 업무 화면(#8203 #8232), 관리자의 Hermes 로그인 길(#8211), 서버 안쪽 일.
//
// 핵심 항목은 8개이고 앞이 더 중요하다. 첫 실행 창에는 요약과 그 화면의 앞 넷 제목이, 데스크탑 업데이트 카드에는 데스크탑 앞 셋 제목이 나온다.
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3114. v0.1.50을 처음 담는 폰 빌드의 번호다. **그 빌드가 이보다 작은 번호를 받으면 소식이 뜨지 않으니** 그때는 함께 낮춘다.
//     앞 소식들의 3058 ~ 3066은 그때 올린 빌드보다 작지만(v0.1.49는 3113), 「이하」로 견주므로 맞게 붙는다.
//   · `releasedOn`: 2026-12-23. 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.50`.
// =============================================================================

export const RELEASE_NOTE_0_1_50: ReleaseNote = {
  version: "0.1.50",
  releasedOn: "2026-12-23",
  phoneBuild: 3114,
  desktopFrom: ["0.1.50"],
  summary: "releaseNotes.v0150.summary",
  items: [
    {
      id: "findOrAsk",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.findOrAskTitle",
      changed: "releaseNotes.v0150.findOrAskChanged",
      tryIt: "releaseNotes.v0150.findOrAskTryIt",
    },
    {
      id: "pressMenu",
      surfaces: ["phone"],
      title: "releaseNotes.v0150.pressMenuTitle",
      changed: "releaseNotes.v0150.pressMenuChanged",
      tryIt: "releaseNotes.v0150.pressMenuTryIt",
    },
    {
      id: "wordEmoticon",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.wordEmoticonTitle",
      changed: "releaseNotes.v0150.wordEmoticonChanged",
      tryIt: "releaseNotes.v0150.wordEmoticonTryIt",
    },
    {
      id: "channelArchive",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.channelArchiveTitle",
      changed: "releaseNotes.v0150.channelArchiveChanged",
      tryIt: "releaseNotes.v0150.channelArchiveTryIt",
    },
    {
      id: "memoryByChannel",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.memoryByChannelTitle",
      changed: "releaseNotes.v0150.memoryByChannelChanged",
      tryIt: "releaseNotes.v0150.memoryByChannelTryIt",
    },
    {
      id: "nightIcon",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0150.nightIconTitle",
      changed: "releaseNotes.v0150.nightIconChanged",
      tryIt: "releaseNotes.v0150.nightIconTryIt",
    },
    {
      id: "dmAlerts",
      kind: "fix",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.dmAlertsTitle",
      changed: "releaseNotes.v0150.dmAlertsChanged",
      tryIt: "releaseNotes.v0150.dmAlertsTryIt",
    },
    {
      id: "rightPlace",
      kind: "fix",
      surfaces: ["desktop"],
      title: "releaseNotes.v0150.rightPlaceTitle",
      changed: "releaseNotes.v0150.rightPlaceChanged",
      tryIt: "releaseNotes.v0150.rightPlaceTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0150.conversationsLine1",
        "releaseNotes.v0150.conversationsLine2",
        "releaseNotes.v0150.conversationsLine3",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0150.agentsLine1",
      ],
    },
    {
      id: "emoticons",
      title: "releaseNotes.v0150.emoticonsTopic",
      lines: [
        "releaseNotes.v0150.emoticonsLine1",
        "releaseNotes.v0150.emoticonsLine2",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0150.lookTopic",
      lines: [
        "releaseNotes.v0150.lookLine1",
      ],
    },
  ],
};
