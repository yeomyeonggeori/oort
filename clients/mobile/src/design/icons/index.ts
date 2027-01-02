import type {ImageSourcePropType} from 'react-native';

// =============================================================================
// 셸 아이콘 네 개 — 시안 A의 `<symbol>`을 그대로 래스터로 옮긴 것 (DS2-2 #2714).
//
// 경로는 시안 `claudedocs/design-2.0/mockups.html`의 `#home`·`#inbox`·`#search`·
// `#plus`·`#x`이고, 그 경로의 출처는 Lucide(ISC, 웹이 `lucide-react`로 이미 쓰는 같은
// 집합)다. 폰에는 SVG 렌더러가 없다(`react-native-svg`는 새 네이티브 의존이라
// ADR 사항이다, ADR-0137 D1). 그래서 시안과 같은 선 굵기(1.8, viewBox 24)로
// 1x·2x·3x PNG를 만들어 두고 `tintColor`로 칠한다 — 모양은 시안, 색은 팔레트다.
//
// 다시 만드는 법(rsvg-convert): viewBox `0 0 24 24`, `stroke-width="1.8"`,
// `stroke-linecap/linejoin="round"`, 탭 아이콘 24pt · FAB 26pt · 시트 닫기 20pt, 각 1·2·3배.
// =============================================================================

export const SHELL_ICONS = {
  home: require('./home.png') as ImageSourcePropType,
  // 「내 업무」 탭 (#8126, 확정 시안 phone-home-3). 업무의 표지 `layers`(Lucide, ISC — 아래 `HOME_ICONS.layers` 와 같은 경로)를 탭 크기 24pt 로 옮겨 담았다.
  work: require('./layers24.png') as ImageSourcePropType,
  inbox: require('./inbox.png') as ImageSourcePropType,
  search: require('./search.png') as ImageSourcePropType,
  plus: require('./plus.png') as ImageSourcePropType,
  x: require('./x.png') as ImageSourcePropType,
} as const;

export type ShellIconName = keyof typeof SHELL_ICONS;

/** 시안 `.ic.s24`(탭)와 `.ic.s26`(FAB). */
export const SHELL_ICON_SIZE: Readonly<Record<ShellIconName, number>> = {
  home: 24,
  work: 24,
  inbox: 24,
  search: 24,
  plus: 26,
  /** 시안 `.a-cbtn` 안의 `.ic`(20). */
  x: 20,
};

// ---- 홈 아이콘 여섯 (DS2-3 #2715) --------------------------------------------
// 같은 시안의 `#hash`·`#lock`·`#dms`·`#more`·`#down`·`#bot`, 같은 레시피(선 1.8,
// viewBox 24). 크기는 시안이 그 아이콘을 쓰는 자리의 `.ic.s*`다.

export const HOME_ICONS = {
  hash: require('./hash.png') as ImageSourcePropType,
  lock: require('./lock.png') as ImageSourcePropType,
  dms: require('./dms.png') as ImageSourcePropType,
  more: require('./more.png') as ImageSourcePropType,
  down: require('./down.png') as ImageSourcePropType,
  bot: require('./bot.png') as ImageSourcePropType,
  // 상대를 알아볼 수 없는 DM(「나간 멤버」)의 기본 아바타 글리프 (#4252). 웹 `DmAvatar` 의 Lucide `user`
  // (16)와 같은 모양이고 같은 레시피(선 1.8, viewBox 24, 18pt 의 1·2·3배)다.
  user: require('./user18.png') as ImageSourcePropType,
  // 섹션 머리 「채널」 전용 (#4979, owner 11-01). 머리가 줄과 같은 `#`(hash)라 줄 하나처럼 읽혔다 — 여러 채널이 겹친 묶음으로
  // 읽히는 Lucide `layers`(ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로: path 셋)로 바꾼다. 같은 레시피(선 1.8, viewBox 24,
  // 22pt 의 1·2·3배: `rsvg-convert -w <22|44|66> -h <22|44|66>`). 줄의 `hash`·`lock`은 그대로다(#4953).
  layers: require('./layers22.png') as ImageSourcePropType,
} as const;

export type HomeIconName = keyof typeof HOME_ICONS;

/**
 * 시안 `.a-sec-h .ic.s22`·`.a-row .ic.s22`(행·머리 22), `.ctl .ic`(20),
 * `.a-now .a-ag .ic.s18`(카드 18). 행 안 에이전트 사각의 글리프는 `.ic.s16`이라
 * 그 자리는 18 래스터를 16으로 줄여 그린다(`HOME.rowAgentGlyph`).
 */
export const HOME_ICON_SIZE: Readonly<Record<HomeIconName, number>> = {
  hash: 22,
  lock: 22,
  dms: 22,
  more: 20,
  down: 20,
  bot: 18,
  user: 18,
  layers: 22,
};

// ---- 대화 아이콘 아홉 (DS2-4 #2716 · 시계 #4455 · 답글 #4869) -----------------
// 같은 레시피(선 1.8, viewBox 24, 1·2·3배). `left`·`up`·`check`·`file`·`plus`·`x`는
// 시안 `<symbol>`이고, `kebab`(세로 점 셋)은 시안에 없어 Lucide `ellipsis-vertical`
// 이다 — DS2-4 규격의 Buzz 머리 오른쪽 「⋮」. 이름이 셸의 `plus`·`x`와 겹치는
// 둘은 크기가 달라(20·14) 따로 굽는다.
//
// 허들 헤드폰(#6423)은 아래 표의 `headphones`(20) · `micOff`(14)다. 둘 다 Lucide(ISC, 웹의 `lucide-react` 0.454.0 과 같은 집합 —
// `headphones` · `mic-off` 경로 그대로)를 같은 레시피(선 1.8, 둥근 끝, viewBox 24, 색 `#000` — 폰이 `tintColor` 로 칠한다)로 **옮겨 담았다**. 새로
// 그린 것이 아니다. 굽는 법: `rsvg-convert -w <pt|2pt|3pt> <svg> -o <이름>[@2x|@3x].png`(headphones 20 · 40 · 60, mic-off14 14 · 28 · 42). 같은 절차가
// 기존 `bell.png` 를 바이트까지 되살리는 것을 확인했다. 자리는 `ConversationHeader`의 `huddle` prop이 지고, 폰의 통화 상태(#2768)가 값을 채운다.

export const CONV_ICONS = {
  left: require('./left.png') as ImageSourcePropType,
  kebab: require('./kebab.png') as ImageSourcePropType,
  plus: require('./plus20.png') as ImageSourcePropType,
  up: require('./up.png') as ImageSourcePropType,
  check: require('./check.png') as ImageSourcePropType,
  cross: require('./cross.png') as ImageSourcePropType,
  file: require('./file.png') as ImageSourcePropType,
  // 오래 걸리는 전송의 표지 (#4455). Lucide `clock`(ISC) — 같은 레시피(선 1.8, viewBox 24, 12pt 의
  // 1·2·3배). 시각 글자(`font.meta` 12)와 같은 크기라 이름 줄 옆에서 글자보다 튀지 않는다.
  clock: require('./clock.png') as ImageSourcePropType,
  // 밀어서 답글(#4869)의 문턱 표지. Lucide `reply`(ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로 — polyline `9 17 4 12 9 7` +
  // path `M20 18v-2a4 4 0 0 0-4-4H4`), 같은 레시피(선 1.8, viewBox 24, 20pt 의 1·2·3배: `rsvg-convert -w <20|40|60>`).
  reply: require('./reply20.png') as ImageSourcePropType,
  // 인용 머리 「{이름}에게 답장」의 표지(#5381 Q4). Lucide `corner-up-left`(ISC, 웹 `lucide-react` 0.454.0 의 `CornerUpLeft` 경로 그대로 —
  // polyline `9 14 4 9 9 4` + path `M20 20v-7a4 4 0 0 0-4-4H4`)를 같은 레시피(선 1.8, viewBox 24, 12pt 의 1·2·3배: `rsvg-convert -w <12|24|36>`)로
  // **옮겨 담았다**. 새로 그린 것이 아니다. 웹 인용 머리와 같은 도형이라 두 기기가 같은 표지를 쓴다(`reply` 는 밀어서 답글의 문턱 표지다).
  quoteReply: require('./corner-up-left12.png') as ImageSourcePropType,
  // 스레드 머리의 「따라가기」 단추(#4890). Lucide `bell`·`bell-off`(ISC, 웹이 `lucide-react` 0.454.0 으로 쓰는 같은 집합 — 경로 그대로)를
  // 같은 레시피(선 1.8, viewBox 24, `rsvg-convert`, 20pt 의 1·2·3배)로 **옮겨 담았다**. 새로 그린 것이 아니다. 켜짐은 `bell`,
  // 꺼짐은 빗금이 있는 `bell-off`.
  bell: require('./bell.png') as ImageSourcePropType,
  bellOff: require('./bell-off.png') as ImageSourcePropType,
  // 대화 안 검색(#5364). 머리의 돋보기 원·검색 줄·이동 막대의 「목록」·위(`chevronUp`) 화살표·최근 검색 줄의 시계(`recent`). 전부 Lucide(ISC, 웹이
  // `lucide-react` 0.454.0 으로 쓰는 같은 집합 — 경로 그대로 `search`·`list`·`chevron-up`·`clock`)를 같은 레시피(선 1.8, viewBox 24,
  // `rsvg-convert -w <pt|2pt|3pt>`)로 **옮겨 담았다**. 새로 그린 것이 아니다. 아래 화살표는 홈의 `down`(`HOME_ICONS.down`, chevron-down 20pt)을 그대로 쓴다.
  search: require('./search20.png') as ImageSourcePropType,
  list: require('./list20.png') as ImageSourcePropType,
  chevronUp: require('./chevron-up20.png') as ImageSourcePropType,
  // 최근 검색 줄 앞 시계 18pt. 위 `clock`(12pt, 시각 글자 옆)을 키우면 흐려져서(`bot22` 사례) 따로 굽는다.
  recent: require('./clock18.png') as ImageSourcePropType,
  // 대화 안 검색 날짜로 찾기(#6028). Lucide `calendar`(ISC, 웹 `lucide-react` 0.454.0 경로 그대로)를 같은 레시피(선 1.8, viewBox 24, 18pt 1·2·3배)로 옮겨 담았다.
  calendar: require('./calendar18.png') as ImageSourcePropType,
  // 허들 헤드폰(#6423, 시안 19 U9). 머리 묶음의 첫 칸과 허들 칩의 얼굴 — Lucide `headphones`(위 굽는 법). 칩 안 마이크 꺼짐 표지는 `mic-off`(14pt).
  headphones: require('./headphones.png') as ImageSourcePropType,
  micOff: require('./mic-off14.png') as ImageSourcePropType,
  // 글 꼬리 「명령줄에서」 표지(#7454, ADR-0216 D8 · S7). Lucide `terminal`(ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로 —
  // polyline `4 17 10 11 4 5` + line `12,19→20,19`)을 같은 레시피(선 1.8, viewBox 24, 12pt 의 1·2·3배: `rsvg-convert -w <12|24|36>`)로 옮겨 담았다.
  terminal: require('./terminal12.png') as ImageSourcePropType,
  // 에이전트를 부른 줄의 표지(#8126): 거부는 Lucide `ban`, 만료는 `clock`(들어옴은 위 `check`). ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로를 같은
  // 레시피(선 1.8, viewBox 24, 14pt 의 1·2·3배)로 옮겨 담았다.
  ban: require('./ban14.png') as ImageSourcePropType,
  late: require('./clock14.png') as ImageSourcePropType,
  // 꾹 누르기 메뉴(#8126, 확정 시안 phone-ui-a). Lucide `message-square` · `copy` · `pencil` · `ellipsis` · `pin` · `pin-off` · `trash-2` ·
  // `chevron-left` · 신호 글의 `pause` · `hand` · `undo-2`(20pt)와 `smile-plus`(18pt, 스레드 원글의 반응 더하기). ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로를 같은 레시피(선 1.8,
  // viewBox 24, `rsvg-convert` 1·2·3배)로 옮겨 담았다.
  thread: require('./message-square20.png') as ImageSourcePropType,
  copy: require('./copy20.png') as ImageSourcePropType,
  pencil: require('./pencil20.png') as ImageSourcePropType,
  more: require('./ellipsis20.png') as ImageSourcePropType,
  pin: require('./pin20.png') as ImageSourcePropType,
  unpin: require('./pin-off20.png') as ImageSourcePropType,
  trash: require('./trash20.png') as ImageSourcePropType,
  back: require('./chevron-left20.png') as ImageSourcePropType,
  pause: require('./pause20.png') as ImageSourcePropType,
  takeOver: require('./hand20.png') as ImageSourcePropType,
  revert: require('./undo20.png') as ImageSourcePropType,
  smilePlus: require('./smile-plus18.png') as ImageSourcePropType,
  // 더 보기 메뉴(#8126, 확정 시안 phone-sheets A). Lucide `info` · `link` · `type` · `fingerprint` · `mail` · `mail-open` · `eye-off` · `list-todo` · `log-out`. 위와 같은
  // 출처 · 같은 레시피(20pt)로 옮겨 담았다. 복사 · 읽음 · 숨기기의 낱말은 웹 줄 메뉴(`channelActions.tsx`)와 같은 도형이다.
  info: require('./info20.png') as ImageSourcePropType,
  link: require('./link20.png') as ImageSourcePropType,
  letters: require('./type20.png') as ImageSourcePropType,
  fingerprint: require('./fingerprint20.png') as ImageSourcePropType,
  mail: require('./mail20.png') as ImageSourcePropType,
  mailOpen: require('./mail-open20.png') as ImageSourcePropType,
  hide: require('./eye-off20.png') as ImageSourcePropType,
  delegate: require('./list-todo20.png') as ImageSourcePropType,
  leave: require('./log-out20.png') as ImageSourcePropType,
  // 「알림 끄기」의 한 시간 · 내일 아침까지(#4344). Lucide `clock` · `sunrise`, 위와 같은 출처 · 같은 레시피(20pt).
  hour: require('./clock20.png') as ImageSourcePropType,
  morning: require('./sunrise20.png') as ImageSourcePropType,
  // 얼굴 카드의 단추(#8126, 확정 시안 phone-sheets A). Lucide `message-circle` · `at-sign` · `user`(20pt), 위와 같은 출처 · 같은 레시피.
  message: require('./message-circle20.png') as ImageSourcePropType,
  mention: require('./at-sign20.png') as ImageSourcePropType,
  person: require('./user20.png') as ImageSourcePropType,
  // 메시지 메뉴 · 얼굴 카드의 「신고하기」(ADR-0241). 굽는 법은 `moderationIcons.ts`.
  flag: require('./flag20.png') as ImageSourcePropType,
  // 「차단하기」(ADR-0241 D11). 굽는 법은 `moderationIcons.ts`.
  block: require('./ban20.png') as ImageSourcePropType,
  // 처리함의 「내보내기」. Lucide `user-minus`.
  removePerson: require('./user-minus20.png') as ImageSourcePropType,
  // 프로필 고치기(확정 시안 3 A). 얼굴의 카메라와 메뉴의 `camera` · `images`(20pt), 저장 못 함의 `circle-alert`(16pt). Lucide, 위와 같은 출처 · 같은 레시피.
  camera: require('./camera20.png') as ImageSourcePropType,
  photos: require('./images20.png') as ImageSourcePropType,
  alert: require('./circle-alert16.png') as ImageSourcePropType,
  // 이모티콘 추천 줄과 고른 그림의 판(#8110). Lucide `arrow-left-right`(18pt, 다음 묶음) · `star`(16pt, 즐겨찾기. 켜짐은 같은 경로를 채웠다). 위와 같은 출처 · 같은 레시피.
  swap: require('./arrow-left-right18.png') as ImageSourcePropType,
  star: require('./star16.png') as ImageSourcePropType,
  starOn: require('./star-filled16.png') as ImageSourcePropType,
} as const;

export type ConvIconName = keyof typeof CONV_ICONS;

/**
 * 시안 `.a-cbtn .ic.s22`(뒤로 22), `.ic`(⋮·+ 20), `.a-send .ic.s18`(↑ 18),
 * `.a-step .ic.s14`(단계 표지 14), `.a-file .ic.s18`(파일 타일 18).
 */
export const CONV_ICON_SIZE: Readonly<Record<ConvIconName, number>> = {
  left: 22,
  kebab: 20,
  plus: 20,
  up: 18,
  check: 14,
  cross: 14,
  file: 18,
  clock: 12,
  reply: 20,
  quoteReply: 12,
  bell: 20,
  bellOff: 20,
  search: 20,
  list: 20,
  chevronUp: 20,
  recent: 18,
  calendar: 18,
  headphones: 20,
  micOff: 14,
  terminal: 12,
  ban: 14,
  late: 14,
  thread: 20,
  copy: 20,
  pencil: 20,
  more: 20,
  pin: 20,
  unpin: 20,
  trash: 20,
  back: 20,
  pause: 20,
  takeOver: 20,
  revert: 20,
  smilePlus: 18,
  info: 20,
  link: 20,
  letters: 20,
  fingerprint: 20,
  mail: 20,
  mailOpen: 20,
  hide: 20,
  delegate: 20,
  leave: 20,
  hour: 20,
  morning: 20,
  message: 20,
  mention: 20,
  person: 20,
  flag: 20,
  block: 20,
  removePerson: 20,
  camera: 20,
  photos: 20,
  alert: 16,
  swap: 18,
  star: 16,
  starOn: 16,
};

// ---- 「시키기」 층의 아이콘 셋 (#8126, 확정 시안 phone-1228 1 A) ---------------------
// 이름 알약의 `chevron-down`(16) · 목록에서 고른 줄의 `check`(20) · 입력칸의 `mic`(20). Lucide(ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로)를 같은 레시피(선 1.8,
// 둥근 끝, viewBox 24, 색 `#000` — `tintColor` 로 칠한다)로 **옮겨 담았다**. 새로 그린 것이 아니다. 굽는 법: `rsvg-convert -w <pt|2pt|3pt> -h <pt|2pt|3pt>`.

export const ASK_ICONS = {
  open: require('./chevron-down16.png') as ImageSourcePropType,
  chosen: require('./check20.png') as ImageSourcePropType,
  mic: require('./mic20.png') as ImageSourcePropType,
} as const;
export const ASK_ICON_SIZE: Readonly<Record<keyof typeof ASK_ICONS, number>> = {open: 16, chosen: 20, mic: 20};

// ---- + 메뉴 아이콘 넷 (DS2-2b #2750) -----------------------------------------
// 같은 시안의 `#dms`·`#hash`·`#bot`·`#activity`, 같은 레시피(선 1.8, viewBox 24),
// 22pt(Buzz 메뉴 아이콘 실측 ≈21). `dms`·`hash` 는 홈의 22 래스터를 그대로 쓰고,
// `bot` 은 홈의 18 래스터를 늘리면 흐려지므로 22 로 따로 굽는다(`bot22`).

export const MENU_ICONS = {
  dm: require('./dms.png') as ImageSourcePropType,
  channel: require('./hash.png') as ImageSourcePropType,
  agent: require('./bot22.png') as ImageSourcePropType,
  work: require('./activity.png') as ImageSourcePropType,
} as const;

export type MenuIconName = keyof typeof MENU_ICONS;

export const MENU_ICON_SIZE = 22;

// ---- 업무 상세의 글자 옆 아이콘 셋 (#8202) ------------------------------------------
// 확정 시안 B의 링크 줄(`git-pull-request` · `link-2`)과 단계 기록의 `arrow-right`. Lucide(ISC, 웹 `lucide-react` 0.454.0 의 경로 그대로)를
// 같은 레시피(선 1.8, 둥근 끝, viewBox 24, 색 `#000` — `tintColor` 로 칠한다)로 **옮겨 담았다**. 새로 그린 것이 아니다. 굽는 법:
// `rsvg-convert -w <14|28|42> -h <14|28|42>`.
export const WORK_ITEM_ICONS = {
  pullRequest: require('./git-pull-request14.png') as ImageSourcePropType,
  link: require('./link14.png') as ImageSourcePropType,
  arrow: require('./arrow-right14.png') as ImageSourcePropType,
} as const;
export const WORK_ITEM_ICON_SIZE = 14;

// ---- AI 연결 제안 아이콘 둘 (#2948 GC-7) --------------------------------------
// 시안 `claudedocs/chat-genui-connect/mockups.html`의 `#i-plug`(한 줄 머리)·
// `#i-laptop`(「맥에서 해요」 줄), 같은 레시피(선 1.8, viewBox 24, 1·2·3배), 14pt
// (시안 `.oneline .ic`·`.pnote .ic` 14px).
export const AI_CONNECT_ICONS = {
  plug: require('./plug.png') as ImageSourcePropType,
  laptop: require('./laptop.png') as ImageSourcePropType,
} as const;

export const AI_CONNECT_ICON_SIZE = 14;

// ---- 프로젝트의 기기 고르기 아이콘 둘 (#8091) ----------------------------------
// Lucide `monitor-smartphone` · `laptop`(ISC, 웹 0.454.0의 경로 그대로), 같은 레시피
// (선 1.8, viewBox 24, 1·2·3배) 22pt. 14pt로 구운 위 노트북을 키우면 흐려진다.
export const DEVICE_ICONS = {
  all: require('./devices22.png') as ImageSourcePropType,
  one: require('./laptop22.png') as ImageSourcePropType,
} as const;

// ---- 첨부 메뉴 아이콘 셋 (#4180) ----------------------------------------------
// Lucide `camera`·`image`·`file`(ISC, 웹이 `lucide-react`로 쓰는 같은 집합 — 웹 0.454.0의
// 경로 그대로), 같은 레시피(선 1.8, viewBox 24, 1·2·3배). 22pt(`MENU_ICON_SIZE`)는 + 메뉴 아이콘과 같은 크기다 —
// Buzz 글리프(≈15pt)보다 20~40% 크지만 한글 라벨(22pt)과의 비율을 맞춘 의도한 차이다(design-review 2차).
// 다시 만드는 법: `rsvg-convert -w <22|44|66> -h <22|44|66>` 로 위 레시피의 SVG를 래스터.
export const ATTACH_MENU_ICONS = {
  camera: require('./camera22.png') as ImageSourcePropType,
  photo: require('./image22.png') as ImageSourcePropType,
  file: require('./file22.png') as ImageSourcePropType,
} as const;

export type AttachMenuIconName = keyof typeof ATTACH_MENU_ICONS;

// ---- 시트·페이지 머리와 행 아이콘 넷 (#4318) ----------------------------------
// 같은 레시피(viewBox 24, round, 1·2·3배)이고 경로의 출처도 Lucide(ISC)다. 머리 단추의 닫기·확정
// (`x22`·`check22`)은 Buzz 실측에 맞춰 선을 2.0 으로 한 단 굵게 굽고, 복사·셰브론은 1.8 이다. 14pt
// 로 구운 `check`(대화 단계 표지)를 키우면 흐려지므로(위 `bot22` 사례) 22pt 로 따로 굽는다.

export const SHEET_ICONS = {
  close: require('./x22.png') as ImageSourcePropType,
  check: require('./check22.png') as ImageSourcePropType,
  copy: require('./copy22.png') as ImageSourcePropType,
  chevron: require('./chevron18.png') as ImageSourcePropType,
} as const;

type SheetIconName = keyof typeof SHEET_ICONS;

/** 머리 단추 글리프(닫기·확정) 22 — Buzz 22, 행 오른쪽 복사 22, 셰브론 18. */
export const SHEET_ICON_SIZE: Readonly<Record<SheetIconName, number>> = {
  close: 22,
  check: 22,
  copy: 22,
  chevron: 18,
};

// ---- 사진 뷰어 아이콘 둘 (#4297) ---------------------------------------------
// Lucide `download`·`share`(ISC, 웹이 `lucide-react` 로 쓰는 같은 집합 — 경로 그대로), 같은 레시피(선 1.8, viewBox 24,
// 22pt 의 1·2·3배). 뷰어 맨 아래 둥근 유리 [저장]·[공유] 안에 선다. 「share」는 iOS 의 공유 글리프(네모 + 위 화살표)와
// 같은 뜻이라 시스템 공유 시트가 뜬다는 예고가 된다. 다시 만드는 법: `rsvg-convert -w <22|44|66> -h <22|44|66>`.

export const VIEWER_ICONS = {
  download: require('./download22.png') as ImageSourcePropType,
  share: require('./share22.png') as ImageSourcePropType,
} as const;

/** 둥근 유리 단추 안 글리프 22 — 뒤로(`CONV_ICON_SIZE.left`)와 같은 크기라 세 단추의 글리프가 한 무게로 읽힌다. */
export const VIEWER_ICON_SIZE = 22;

// ---- 영상 아이콘 여섯 (#5208) -------------------------------------------------
// Lucide `play`·`pause`·`volume-2`·`volume-x`·`video`(ISC, 웹이 `lucide-react` 0.454.0 으로 쓰는 같은 집합 — 경로 그대로),
// 같은 레시피(선 1.8, viewBox 24). 새 모양을 그리지 않고 **기존 묶음에서 옮겨 담았다**. `play`·`pause`는 재생 단추의 관례대로
// 안을 채웠다(`fill`만 더했다 — 경로는 그대로다). 크기는 쓰는 자리의 1·2·3배다: 유리 단추 글리프 22, 카드 한가운데 재생 표지 28,
// 파일 카드 타일 안 영상기 18. 다시 만드는 법: `rsvg-convert -w <pt|2pt|3pt> -h <pt|2pt|3pt>`.

export const VIDEO_ICONS = {
  play: require('./play22.png') as ImageSourcePropType,
  pause: require('./pause22.png') as ImageSourcePropType,
  volume: require('./volume22.png') as ImageSourcePropType,
  volumeOff: require('./volumeoff22.png') as ImageSourcePropType,
  /** 카드 한가운데의 재생 표지. */
  playMark: require('./play28.png') as ImageSourcePropType,
  /** 파일 카드 타일 안의 영상기 — 포스터가 없는 영상이 문서 아이콘으로 서지 않게 한다. */
  video: require('./video18.png') as ImageSourcePropType,
} as const;

type VideoIconName = keyof typeof VIDEO_ICONS;

export const VIDEO_ICON_SIZE: Readonly<Record<VideoIconName, number>> = {
  play: 22,
  pause: 22,
  volume: 22,
  volumeOff: 22,
  playMark: 28,
  video: 18,
};

// ---- 링크 카드의 지구 (#4883) -------------------------------------------------
// Lucide `globe`(ISC, 웹이 `lucide-react` 로 쓰는 같은 집합 — 경로 그대로), 같은 레시피(선 1.8, viewBox 24,
// 24pt 의 1·2·3배). 서버가 사이트 아이콘을 주지 못한 카드의 **기본 아이콘**이다(코어 `unfurlCardModel`:
// `iconUrl` 이 없으면 지구). 주소 줄에서는 16으로, 그림 칸의 타일에서는 24로 그린다(큰 래스터를 줄여 그린다).
// 다시 만드는 법: `rsvg-convert -w <24|48|72> -h <24|48|72>`, 경로는
// `<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>`.

export const LINK_CARD_ICONS = {
  globe: require('./globe24.png') as ImageSourcePropType,
} as const;
