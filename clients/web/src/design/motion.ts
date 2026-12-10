/**
 * ADR-0179 D4·D5 — 공용 모션 클래스 상수.
 *
 * 숫자는 `motion.css`(사다리 + 모달 200/150)에만 산다. 이 파일은 그 유틸을
 * 조립한다. 표면은 `\d+ms` 나 `duration-[0-9]+` 를 직접 적지 않는다.
 * UX-R1a 소비: dialog · popover · dropdown-menu · context-menu.
 * UX-R1b 소비: 390 드로어 스크림 · 스레드 패널 · ⌘K 팔레트.
 *
 * `data-[state=closed]:pointer-events-none` is the owner on nodes we write
 * (thread panel, 390 scrim). Radix `DialogOverlay` writes
 * `pointer-events: auto` inline; the overlay/content closed class uses
 * Tailwind's `!` so the compiled rule is `pointer-events: none !important`
 * and beats that layer without an inline style (#1997 H-1).
 */

export const MODAL_OVERLAY_MOTION =
  "data-[state=open]:motion-modal-enter data-[state=closed]:motion-modal-exit data-[state=closed]:pointer-events-none! motion-reduce:animate-none";

export const MODAL_CONTENT_MOTION =
  "origin-center data-[state=open]:motion-modal-enter-zoom data-[state=closed]:motion-modal-exit-zoom data-[state=closed]:pointer-events-none! motion-reduce:animate-none";

/**
 * 이미지 라이트박스의 무대 (#4751). 화면 전체가 뷰어라서 패널처럼 줌하지 않고 **불투명도만** 움직인다: 열림은 사다리의
 * standard(`motion-enter`), 닫힘은 fast(`motion-exit`). 새 시간·곡선 값을 만들지 않고 사다리 유틸을 그대로 쓴다.
 * 동작 줄이기에서는 사다리가 0이고 `animate-none`도 함께 건다(D9).
 */
export const STAGE_MOTION =
  "data-[state=open]:motion-enter data-[state=closed]:motion-exit data-[state=closed]:pointer-events-none! motion-reduce:animate-none";

/** 허들 참가자 판(#2765): 줄에서 위로 자라 펼침 200, 닫힘 150. */
export const HUDDLE_PANEL_MOTION =
  "data-[state=open]:motion-panel-grow data-[state=closed]:motion-panel-shrink data-[state=closed]:pointer-events-none motion-reduce:animate-none";

export const POPOVER_MOTION =
  "data-[state=open]:pointer-events-auto data-[state=closed]:pointer-events-none data-[state=open]:motion-enter data-[state=closed]:motion-exit motion-reduce:animate-none";

/** 390 드로어 스크림. enter/exit 대칭 `--motion-fast`.
 * Enter fill is `backwards` (`motion-fast-enter`) so a finished fade does
 * not pin opacity over `.scrim-press:active` (#1997 R12). */
export const DRAWER_SCRIM_MOTION =
  "data-[state=open]:motion-fast-enter data-[state=closed]:motion-fast-exit data-[state=closed]:pointer-events-none motion-reduce:animate-none";

/** 스레드 패널. 열림 standard 우측 슬라이드, 닫힘 fast. */
export const PANEL_MOTION =
  "data-[state=open]:motion-slide-in-end data-[state=closed]:motion-slide-out-end data-[state=closed]:pointer-events-none motion-reduce:animate-none";

/** D5. `active:scale-[0.98]` 은 arbitrary 금지와 충돌하므로 `.press`. */
export const PRESS_CLASS = "press";

/** ADR-0179 D3. Class is the @utility; animationName is the keyframe. */
export const ENTER_CONVERSATION_CLASS = "enter-conversation";
export const ENTER_CONVERSATION_ANIMATION_NAME = "motion-enter-conversation";

/**
 * 큰 이모지가 튄다(R-9, #6768). 방금(`BIG_EMOJI_RECENT_WINDOW_MS` 안) 도착한, 이모지만 보낸 글에서 한 번. 클래스는 `motion.css` 의
 * @utility, 애니메이션 이름은 그 키프레임이다. 스프링은 반응 칩과 같은 값이고 표본은 `motion.css` 에 산다.
 * 값 칸(#6738)이 트랙에 서면 `REACTION_MOTION.bigEmojiPop` · `BIG_EMOJI_POP_FROM` · `REACTION_SPRING` ·
 * `REACTION_PAUSE_DELAY_MS` · `REACTION_RECENT_WINDOW_MS` 로 바꾸고 이 다섯 이름을 지운다.
 */
export const BIG_EMOJI_ARRIVE_CLASS = "motion-big-emoji-arrive";
export const BIG_EMOJI_ARRIVE_ANIMATION_NAME = "motion-big-emoji-arrive";
/** 튐이 출발하는 크기(70%). `@keyframes motion-big-emoji-arrive` 의 첫 표본이다. */
export const BIG_EMOJI_ARRIVE_FROM = 0.7;
/** 반응 스프링. 감쇠비 31 / (2·√900) ≈ 0.517 — 일부러 넘친다(70% → 100%에서 약 104.5%). */
export const BIG_EMOJI_SPRING = { stiffness: 900, damping: 31, mass: 1 } as const;
/** 늦춤 — 글 줄이 뜨기 시작하고 이모지가 튀기까지. 길이가 아니다(표면이 `--motion-delay` 로 내려 쓴다). */
export const BIG_EMOJI_ARRIVE_DELAY_MS = 80;
/** 「방금」의 창 — 도착한 지 이 안에 처음 그려진 글만 튄다. */
export const BIG_EMOJI_RECENT_WINDOW_MS = 1000;

/** #2817 / ADR-0193 D11. 첫 대화 킥오프 띠의 접힘(line-slide). Fill `both`라 접힌
 * 끝이 React가 노드를 걷을 때까지 남는다. keyframe은 tokens.css(온보딩 650ms 자리). */
export const WELCOME_KICKOFF_EXIT_CLASS = "welcome-kickoff-exit";
export const WELCOME_KICKOFF_EXIT_ANIMATION_NAME = "motion-welcome-band-collapse";

/** 공용 툴팁 (#4324, #5192). 처음 가리켜서 뜨는 지연. 키보드 초점은 지연 없이 즉시 뜬다.
 * 숫자는 여기 한 곳이다: 표면은 `\d+`ms를 직접 적지 않는다.
 *
 * 사다리의 instant 단(`--motion-instant`, 피드백 — 눌림·색·툴팁)과 같은 수다: 새 숫자를 만들지 않는다. 처음 뜨는 지연은 이 값이
 * 「지나가는 포인터를 걸러 내는 규칙」도 겸한다: 트리거 위에 이만큼 머물러야 타이머가 끝나고, 그 전에 나가면 타이머가 취소된다
 * (빠른 통과는 따로 속도를 재지 않아도 안 뜬다). 예전 값은 500(Buzz `delayDuration`)이었고 owner가 느리다고 했다(#5192, 목표 ≤ 150). */
export const TOOLTIP_DELAY_MS = 120;

/** 툴팁이 떠 있거나 이만큼 안에 방금 닫혔으면, 다른 트리거로 옮겨 가는 툴팁은 지연 없이 바로 뜬다(옮겨 다니며 읽는 동작).
 * Radix `skipDelayDuration` 기본과 같은 수다. 이보다 오래 쉬면 다시 처음 지연부터다(`tooltipGroup.ts`).
 *
 * 분류: **움직임의 길이가 아니라 머무는 시간**이다. 그래서 사다리(120·180·240·500, 모달 200/150) 밖의 값이어도 사다리를 늘리지
 * 않는다(아무것도 움직이지 않고, 기억이 이만큼 남는다). 손가락 하나가 단추 둘 사이를 건너는 시간보다 길고 사람이 도구 막대를
 * 한 번 훑어 읽는 시간보다 짧아야 해서 지연(120)보다 길게 잡았다. */
export const TOOLTIP_SKIP_DELAY_MS = 300;

/** 대화 목록이 바닥을 떠난 뒤 「최신 메시지로 이동」이 서기까지 (#5575, 검수 N1). 사다리의 standard 단(`--motion-standard`)과 같은
 * 수다: 새 숫자를 만들지 않는다. 사람이 올려 읽는 몸짓에는 느껴지지 않을 만큼(실측: 휠로 올리면 바닥을 떠난 뒤 약 300ms에 선다),
 * 목록이 한두 프레임 밀렸다 돌아오는 동안에는 서지 않을 만큼이다. 바닥에 닿으면 늦춤 없이 걷는다. */
export const JUMP_LATEST_SHOW_DELAY_MS = 240;

/** 대화 이동 알약의 사라짐 시간 (#6505, 시안 7 D1). 사다리의 instant 단(`--motion-instant`)과 같은 수다:
 * `animationend`가 오지 않는 환경의 정리 타이머가 이 상수를 읽는다. 표면은 숫자를 직접 적지 않는다. */
export const UNREAD_PILL_EXIT_MS = 120;

/** 대화 이동 알약 (#6505, 시안 7 D1). 6px 올라오며 180ms(`--motion-fast`)로 서고 120ms(`--motion-instant`)로 사라진다.
 * 떠나는 동안 포인터를 통과시킨다. 정지(`motion-reduce`)면 애니메이션 없이 즉시 선다. */
export const UNREAD_PILL_MOTION =
  "data-[state=open]:motion-pill-enter data-[state=closed]:motion-pill-exit data-[state=closed]:pointer-events-none motion-reduce:animate-none";

/** 툴팁 나타남. 정지(`motion-reduce`)면 애니메이션 없이 즉시 선다. */
export const TOOLTIP_MOTION = "motion-tooltip-enter motion-reduce:animate-none";

/** Photo/decision stage (#4775): existing phone VIEWER_SNAP_SPRING (260ms, bounce .14).
 * WAAPI samples the same damped spring within the ladder's arrival window. No motion library. */
export const STAGE_HERO_SPRING = { stiffness: 584, damping: 41.6, mass: 1 } as const;
export const STAGE_HERO_WINDOW_MS = 500;
