import type { ReleaseNote } from "../model";

// =============================================================================
// 업데이트 소식 v0.1.48 (#8028). v0.1.47(#5968)과 같은 절차의 파일이다(순서는 `notes/README.md`, 등록은 `notes/index.ts`).
//
// 이 파일에는 글이 없다: 번호·빌드·**사전 키 목록**이다. 글은 `i18n/catalogs/<언어>/releaseNotes.json`의 `releaseNotes.v0148.…`
// 키에 있다. 이번부터 일곱 언어를 모두 쓴다(소식 화면의 머리말 · 단추 · 공용 주제 이름도 다섯 언어에 채웠다). 앱이 지금 고르게
// 하는 언어는 한국어와 영어뿐이라(`availableLocales`), 나머지 다섯은 그 언어가 열릴 때부터 보인다.
//
// 근거: v0.1.47 승격(main 36eb367f3) 뒤 track/uxui(4381ded5a)와 track/engine(719fa4562)에 착륙한 PR에서, 설치자가 아무 값도 바꾸지
// 않았을 때 사용자에게 보이는 것만 골랐다. 화면 낱말은 사전과 화면 코드에서 가져왔다. 항목마다 고른 PR 묶음:
//   1. myBubbles: 폰 #6218 #6274 #6393 #6418 #6962 #6973, 웹·데스크탑 #6945 #6950 #6969 #6997 #7007. 말풍선이 기본이고 줄 보기를 저장한
//      사람은 그대로라(`messageLayoutOf`) 「말풍선으로 보는 대화에서」로 좁혔다.
//   2. phoneSearch: #7534 #7548(검색 탭 묶음) #7652 #7694 #7708(대화 안 사람 · 날짜 · 총수).
//   3. inboxDecide: #7518 #7535. 단추 글자는 「승인」 · 「거부」, 탭 이름은 「인박스」, 칩은 「처리할 일」이다. 카드에서 열어야 하는 요청은
//      줄에 「열기」만 서서 「바로 결정할 수 있는 요청」이라고 했다.
//   4. photoSave: #6216 #7782 #7863 #7964. 한 번에 30개(`CHANNEL_MEDIA_SELECTION_MAX_COUNT`), 실패한 것만 다시.
//   5. switchWorkspace: #6669 #7203 #7181 #7218 #6878. 다른 서버의 초대는 여전히 로그아웃(웹은 새 탭)이라 「같은 서버의」로 좁혔다.
//   6. myLook: 웹·데스크탑 #6209 #7672, 폰 #6615 #7706.
//   7. notifyAgain: #7533 #7547. 한 사람만 멘션한 고치지 않은 내 원글, 24시간 뒤부터 7일 전까지 한 번(`mentionRenotify.ts`).
//   8. aiOverview: #7433 #7698(세 명까지) #6642 #6779(「확인할 일」은 줄이 있을 때만 선다).
// 그 밖에 바뀐 점(others):
//   conversations: Line1 #6509 #6584 #6595 #6658 #7329. Line2 #6818 #6819 #6845 #6922. Line3 #6925.
//   attachments: Line1 #7001. Line2 #6415. Line3 #6199. Line4 #7355 #7358 #7363 #7371 — 웹·데스크탑은 HEIC를, 폰은 「파일」에서 고른 것을
//     원본 그대로 올려서(`imageSanitize.ts` · `pickDocument`) 그 예외를 함께 적었다. Line5 #7358.
//   notifications: Line1 #7498. Line2 #6091 #6140. Line3 #5744(「작업」의 「응답 필요」 구간).
//   agents: Line1 #6120 #6171(설정하지 않은 워크스페이스는 상태 반응이 켜짐. 내 컴퓨터의 에이전트까지 붙는지는 확인하지 못해
//     「팀 에이전트」로 좁혔다). Line2 #6759 #6776 #6799. Line3 #6637.
//   settings: Line1 #6662 #6721. Line2 #7709(금고는 AI 화면이 아니라 설정 › 보안에 있다). Line3 #6095 #6100 #6128 #6143 #6144 #6229 #6269(고를 수 있는 언어가 한국어 ·
//     영어뿐이라 영어 화면만 말한다).
//   start: Line1 #6204 #6508 #6553 #7333. Line2 #6766 #6825 #7439. Line3 #6791 #6803.
//   brand: Line1 #8010 #8011(표기만 말한다. 이미 있는 워크스페이스의 팀 AI 핸들은 바꾸지 않는다). Line2 #7646.
// 싣지 않은 것: 기본으로 꺼진 것(허들 · 새 업무 화면 · 기억 주제 읽기 · 팀 에이전트 빠른 추가 · 아이폰 실시간 활동 · 초인종 · 외부 연결의
// OAuth), 관리자 · 운영자 전용(개발자 연결 정책 · 웹훅 기록 · 공간 기본 모양), 보안 수리 세부. CHANGELOG 몫이다.
//
// 핵심 항목은 8개이고 앞이 더 중요하다. 첫 실행 창에는 요약과 그 화면의 앞 넷 제목이, 데스크탑 업데이트 카드에는 데스크탑 앞 셋 제목이 나온다.
//
// 번호 (승격 때 통합자가 확정한다):
//   · `phoneBuild`: 3065. 앞 소식 v0.1.47의 3064보다 크고 이 소식을 처음 담는 폰 빌드의 번호 이하면 된다. 앞 소식들처럼 앞 소식 + 1을
//     적었다. 2026-12-22 빌드가 받을 번호는 3112다(`archive-release.sh --print-build-number`).
//   · `releasedOn`: 승격 예정일 2026-12-22. 승격 당일로 맞춘다.
//   · `desktopFrom`: release 채널 `0.1.48`.
// =============================================================================

export const RELEASE_NOTE_0_1_48: ReleaseNote = {
  version: "0.1.48",
  releasedOn: "2026-12-22",
  phoneBuild: 3065,
  desktopFrom: ["0.1.48"],
  summary: "releaseNotes.v0148.summary",
  items: [
    {
      id: "myBubbles",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0148.myBubblesTitle",
      changed: "releaseNotes.v0148.myBubblesChanged",
      tryIt: "releaseNotes.v0148.myBubblesTryIt",
    },
    {
      id: "phoneSearch",
      surfaces: ["phone"],
      title: "releaseNotes.v0148.phoneSearchTitle",
      changed: "releaseNotes.v0148.phoneSearchChanged",
      tryIt: "releaseNotes.v0148.phoneSearchTryIt",
    },
    {
      id: "inboxDecide",
      surfaces: ["phone"],
      title: "releaseNotes.v0148.inboxDecideTitle",
      changed: "releaseNotes.v0148.inboxDecideChanged",
      tryIt: "releaseNotes.v0148.inboxDecideTryIt",
    },
    {
      id: "photoSave",
      surfaces: ["phone"],
      title: "releaseNotes.v0148.photoSaveTitle",
      changed: "releaseNotes.v0148.photoSaveChanged",
      tryIt: "releaseNotes.v0148.photoSaveTryIt",
    },
    {
      id: "switchWorkspace",
      surfaces: ["desktop"],
      title: "releaseNotes.v0148.switchWorkspaceTitle",
      changed: "releaseNotes.v0148.switchWorkspaceChanged",
      tryIt: "releaseNotes.v0148.switchWorkspaceTryIt",
    },
    {
      id: "myLook",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0148.myLookTitle",
      changed: "releaseNotes.v0148.myLookChanged",
      tryIt: "releaseNotes.v0148.myLookTryIt",
    },
    {
      id: "notifyAgain",
      surfaces: ["phone", "desktop"],
      title: "releaseNotes.v0148.notifyAgainTitle",
      changed: "releaseNotes.v0148.notifyAgainChanged",
      tryIt: "releaseNotes.v0148.notifyAgainTryIt",
    },
    {
      id: "aiOverview",
      surfaces: ["desktop"],
      title: "releaseNotes.v0148.aiOverviewTitle",
      changed: "releaseNotes.v0148.aiOverviewChanged",
      tryIt: "releaseNotes.v0148.aiOverviewTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: [
        "releaseNotes.v0148.conversationsLine1",
        "releaseNotes.v0148.conversationsLine2",
        "releaseNotes.v0148.conversationsLine3",
      ],
    },
    {
      id: "attachments",
      title: "releaseNotes.topic.attachments",
      lines: [
        "releaseNotes.v0148.attachmentsLine1",
        "releaseNotes.v0148.attachmentsLine2",
        "releaseNotes.v0148.attachmentsLine3",
        "releaseNotes.v0148.attachmentsLine4",
        "releaseNotes.v0148.attachmentsLine5",
      ],
    },
    {
      id: "notifications",
      title: "releaseNotes.topic.notifications",
      lines: [
        "releaseNotes.v0148.notificationsLine1",
        "releaseNotes.v0148.notificationsLine2",
        "releaseNotes.v0148.notificationsLine3",
      ],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: [
        "releaseNotes.v0148.agentsLine1",
        "releaseNotes.v0148.agentsLine2",
        "releaseNotes.v0148.agentsLine3",
      ],
    },
    {
      id: "settings",
      title: "releaseNotes.topic.settings",
      lines: [
        "releaseNotes.v0148.settingsLine1",
        "releaseNotes.v0148.settingsLine2",
        "releaseNotes.v0148.settingsLine3",
      ],
    },
    {
      id: "start",
      title: "releaseNotes.v0148.startTopic",
      lines: [
        "releaseNotes.v0148.startLine1",
        "releaseNotes.v0148.startLine2",
        "releaseNotes.v0148.startLine3",
      ],
    },
    {
      id: "brand",
      title: "releaseNotes.v0148.brandTopic",
      lines: [
        "releaseNotes.v0148.brandLine1",
        "releaseNotes.v0148.brandLine2",
      ],
    },
  ],
};
