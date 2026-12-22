import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.49 (#8203). v0.1.48(#8028)과 같은 절차의 파일이다(순서는 `notes/README.md`, 등록은 `notes/index.ts`).
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0149.…`
// 키에 일곱 언어로 있다.
//
// 근거: v0.1.48 승격(main 504c45753) 뒤 track/uxui에 착륙했거나 이번 판에 싣기로 한 PR에서, 설치자가 아무 값도 바꾸지 않았을 때
// 사용자에게 보이는 것만 골랐다. 화면 낱말은 사전과 화면 코드에서 가져왔다. 항목마다 고른 PR:
//   1. emoticonRow: 웹 · 데스크탑 #8131(#8109), 폰 #8184(#8110), 뜻으로 맞추기 #8103(#8101). 추천 줄 자체는 v0.1.44부터 있어서 「제때 뜬다」 ·
//      「뜻이 맞는다」 · 「크게 본다」만 말한다. ↑는 웹 · 데스크탑만이다(`composerKeys.ts`).
//   2. requestCard: #8088(#8075). 웹 · 데스크탑만(폰은 이 장을 쓰지 않는다). 짧은 답에는 서지 않아서(`requestCardEarned`) 「여러 단계로
//      일하거나 물어볼 것이 있으면」으로 좁혔다. 한 줄에 안 들어가는 물음은 「열어서 결정」이다.
//   3. firstScreen: #8190(이슈 #8155). 웹 · 데스크탑만이고, 비밀번호를 정한 다음의 팀 이름 · 프로필 화면은 아직 옛 틀이라 말하지 않는다.
//   4. findInChat: #8132(#6676). 두 글자부터(`SEARCH_MIN_CHARS`), 맥이 아니면 Ctrl+F(`useFindShortcut.ts`). 스레드 답글 결과로는 아직 옮겨 가지
//      못해서 스레드는 말하지 않는다.
//   5. twoMenus: #8116(#8081). 「업무」의 점은 내가 답할 것이 있을 때만 선다.
//   6. agentDm: #8186(#8124). 「멤버 추가」의 에이전트는 멤버 이상에게 선다(`AddMemberDialog`).
//   7. vaultView: #8130(#8102). v0.1.48이 말한 「내 금고」 · 「팀 금고」가 「내가 맡긴 것」 · 「팀이 함께 쓰는 것」이 되었다. 팀 칸은 소유자 · 관리자만.
//   8. newCometto: #8189(#8179). 웹 · 데스크탑만이고 폰의 그림은 그대로다. 줄마다 서는 얼굴은 움직이지 않는다(`DefaultIdentityFace`).
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #8076(#8066, 부른 글의 장이 다 보이는 동안에는 비킨다). Line2 #8048(#8043). Line3 #8040(#8030).
//   agents: Line1 #8186(#8170, 서버가 확인한 사실에만 붙는다: `verifiedAgentBrand`). Line2 #8166(#8108).
//   updates: Line1 · Line2 #8128(#8115). 한 시간마다 묻는 것은 #6014부터라 새것은 「돌아올 때 더 자주」(30분 → 10분)다. Line3 #8044(#8029, 웹에서만
//     잰 값이라 웹만 말한다).
//   look: Line1 #8157(#8107). Line2 #8149(#8119). Line3 #8201(#8126) — **이 PR이 이번 판에 못 들어가면 이 줄(키 lookLine3)만 뺀다.**
// 싣지 않은 것: 기본으로 꺼진 것(맡긴 일에서 저절로 생기는 업무 #8087), 운영자 · 관리자 몫(Hermes 로그인 #8166, 에이전트 연결 #8045 #8073, 웹훅 이름과 팀 API
// 키 로고 #8040), 서버 수리 #8049. CHANGELOG 몫이다.
//
// 핵심 항목은 8개이고 앞이 더 중요하다. 첫 실행 창에는 요약과 그 화면의 앞 넷 제목이, 데스크탑 업데이트 카드에는 데스크탑 앞 셋 제목이 나온다.
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3066. 앞 소식 v0.1.48의 3065보다 크고 이 소식을 처음 담는 폰 빌드의 번호 이하면 된다.
//   · `releasedOn`: 승격 예정일 2026-12-23. 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.49`.
// =============================================================================

export const RELEASE_NOTE_0_1_49: ReleaseNote = {
  version: "0.1.49",
  releasedOn: "2026-12-23",
  phoneBuild: 3066,
  desktopFrom: ["0.1.49"],
  summary: "releaseNotes.v0149.summary",
  items: [
    {
      id: "emoticonRow",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0149.emoticonRowTitle",
      changed: "releaseNotes.v0149.emoticonRowChanged",
      tryIt: "releaseNotes.v0149.emoticonRowTryIt",
    },
    {
      id: "requestCard",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.requestCardTitle",
      changed: "releaseNotes.v0149.requestCardChanged",
      tryIt: "releaseNotes.v0149.requestCardTryIt",
    },
    {
      id: "firstScreen",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.firstScreenTitle",
      changed: "releaseNotes.v0149.firstScreenChanged",
      tryIt: "releaseNotes.v0149.firstScreenTryIt",
    },
    {
      id: "findInChat",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.findInChatTitle",
      changed: "releaseNotes.v0149.findInChatChanged",
      tryIt: "releaseNotes.v0149.findInChatTryIt",
    },
    {
      id: "twoMenus",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.twoMenusTitle",
      changed: "releaseNotes.v0149.twoMenusChanged",
      tryIt: "releaseNotes.v0149.twoMenusTryIt",
    },
    {
      id: "agentDm",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.agentDmTitle",
      changed: "releaseNotes.v0149.agentDmChanged",
      tryIt: "releaseNotes.v0149.agentDmTryIt",
    },
    {
      id: "vaultView",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.vaultViewTitle",
      changed: "releaseNotes.v0149.vaultViewChanged",
      tryIt: "releaseNotes.v0149.vaultViewTryIt",
    },
    {
      id: "newCometto",
      surfaces: ["desktop"],
      title: "releaseNotes.v0149.newComettoTitle",
      changed: "releaseNotes.v0149.newComettoChanged",
      tryIt: "releaseNotes.v0149.newComettoTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0149.conversationsLine1",
        "releaseNotes.v0149.conversationsLine2",
        "releaseNotes.v0149.conversationsLine3",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0149.agentsLine1",
        "releaseNotes.v0149.agentsLine2",
      ],
    },
    {
      id: "updates",
      title: "releaseNotes.v0149.updatesTopic",
      lines: [
        "releaseNotes.v0149.updatesLine1",
        "releaseNotes.v0149.updatesLine2",
        "releaseNotes.v0149.updatesLine3",
      ],
    },
    {
      id: "look",
      title: "releaseNotes.v0149.lookTopic",
      lines: [
        "releaseNotes.v0149.lookLine1",
        "releaseNotes.v0149.lookLine2",
        "releaseNotes.v0149.lookLine3",
      ],
    },
  ],
};
