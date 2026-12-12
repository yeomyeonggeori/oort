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

// =============================================================================
// 반응 움직임 (#6738, ADR-0179 증보 2026-12-10 O1 ~ O4) — 값과 이름만. 칩 · 고르개 화면은 뒤 칸이 이 이름을 쓴다.
//
// 길이는 사다리 칸(120 · 180 · 240)뿐이고 `motion.css` 의 `motion-reaction-*` · `motion-count-*` 유틸이 진다. 이 파일에는
// 스프링 값 · 표본 창 · 어긋남 값(길이가 아닌 수)만 산다. 어긋남 값은 움직임 CSS에 적지 않는다(`motion.test.ts` 「motion.css 의 ms
// 리터럴은 사다리 … 뿐이다」). CSS에서 늦춤이 필요하면 표면이 이 상수를 `--motion-delay` 변수로 내려 쓴다(CSSOM).
// 동작 줄이기에서는 그 늦춤도 0이 된다(`--motion-delay-scale`).
// =============================================================================

/** 반응 스프링(O1). 감쇠비 31 / (2·√900) ≈ 0.517 — 일부러 넘친다(60% → 100%에서 약 106%). 폰 `REACTION_SPRING` 과 같은 값이다. */
export const REACTION_SPRING = { stiffness: 900, damping: 31, mass: 1 } as const;

/** 반응 스프링을 표본으로 뜨는 창. 사다리 `--motion-standard` 와 같은 수다: 새 길이 칸이 아니다. 마지막 표본은 정확히 끝값이다. */
export const REACTION_SPRING_WINDOW_MS = 240;

/** 칩 튀어 나옴(R-1)과 ✅ 앉음(R-8)이 출발하는 크기. `@keyframes motion-reaction-spring` 이 이 값에서 출발한다. */
export const REACTION_POP_FROM = 0.6;

/** 큰 이모지 튐(R-9)이 출발하는 크기. `@keyframes motion-big-emoji-spring` 이 이 값에서 출발한다. */
export const BIG_EMOJI_POP_FROM = 0.7;

/** 차례 간격 — 폰 시트의 빠른 반응 여섯이 차례로 뜬다(R-6). 길이가 아니다. */
export const REACTION_SHEET_STAGGER_MS = 15;

/** 차례 간격 — 동시에 움직이는 반응 칩 셋(0 · 1 · 2번째)의 차례(R-4). 길이가 아니다. */
export const REACTION_CHIP_STAGGER_MS = 40;

/** 늦춤 — 앞 움직임이 시작하고 뒤따르는 움직임이 시작하기까지: 👀가 빠지기 시작하고 ✅가 앉기까지(R-8),
 * 시트가 뜨기 시작하고 첫 이모지까지(R-6). 길이가 아니다. */
export const REACTION_FOLLOW_DELAY_MS = 60;

/** 늦춤 — 한 박자 쉬는 자리: 시트의 이모지를 누르고 시트가 내려가기까지(R-6), 큰 이모지 튐의 시작(R-9). 길이가 아니다. */
export const REACTION_PAUSE_DELAY_MS = 80;

/** 「방금」의 창 — 변화가 생긴 지 이 안에 그려진 것만 움직인다. 폰 보낸 글 등장의 자격 창(`SEND_ARRIVE_WINDOW_MS`)과 같은 값이다. */
export const REACTION_RECENT_WINDOW_MS = 1000;

/** 반응 움직임 이름(`motion.css` 의 @utility). 표면은 이 이름을 쓰고 숫자를 들지 않는다.
 * 나타남은 채움이 `backwards` 라 끝난 뒤 변형을 남기지 않는다(`.press` 의 2% 눌림을 덮지 않는다). 사라짐은 `both` 다. */
export const REACTION_MOTION = {
  /** R-1 칩 튀어 나옴: 스프링 60% → 106% → 100%(240ms 창) + 불투명도 0 → 1(120ms).
   * R-8 ✅ 앉음도 이 이름이다: 같은 스프링에 불투명도는 사다리 instant 칸(`--motion-instant`, 120ms)이다(시안의 100ms 대신 있는 칸). */
  pop: "motion-reaction-pop",
  /** R-4 칩 조용히 뜸: 90% · 0 → 100% · 1(180ms). */
  arrive: "motion-reaction-arrive",
  /** R-3 칩 사라짐: 100% · 1 → 90% · 0(120ms). 자리는 끝난 뒤 닫는다. */
  leave: "motion-reaction-leave",
  /** R-2 · R-3 · R-4 숫자 한 칸(180ms). 오를 때 새 숫자는 아래에서, 옛 숫자는 위로. */
  countUpIn: "motion-count-up-in",
  countUpOut: "motion-count-up-out",
  /** 내릴 때 새 숫자는 위에서, 옛 숫자는 아래로. */
  countDownIn: "motion-count-down-in",
  countDownOut: "motion-count-down-out",
  /** R-2 이모지 튐: 0% 100% → 35% 122% → 70% 97% → 100%(240ms), 가감속은 움직임 전체에 — 꼭대기 약 24ms. */
  emojiBump: "motion-reaction-emoji-bump",
  /** R-5 이모지 올림: 가리키면 115%(120ms). 동작 줄이기에서는 커지지 않는다(바탕만 바뀐다). */
  emojiRaise: "motion-reaction-emoji-raise",
  /** R-5 이모지 누름: 115% → 40% 지점 90% → 115%(180ms), 가감속은 움직임 전체에 — 90% 가 약 21ms. */
  emojiPress: "motion-reaction-emoji-press",
  /** R-8 👀 빠짐: 100% · 1 → 60% · 0(120ms). */
  emojiOut: "motion-reaction-emoji-out",
  /** R-9 큰 이모지 튐: 스프링 70% → 104.5% → 100%(240ms 창). */
  bigEmojiPop: "motion-big-emoji-pop",
} as const;

/** 스프링이 아닌 모양(O2)의 가감속 — 사다리 `--motion-ease-standard` 와 같은 점이다. 시안처럼 **움직임 전체**에 건다:
 * 모양의 지점(`inputRange`)은 시간의 비율이 아니라 이 가감속을 지난 진행값의 자리다. CSS 키프레임은 가감속을 지점 사이마다 걸어
 * 박자가 늦어지므로(이모지 튐 꼭대기 약 84ms) `motion.css` 는 이 진행값을 표본으로 떠 linear 로 돈다. 폰 `REACTION_SHAPE_BEZIER` 와 같은 값이다. */
export const REACTION_SHAPE_EASE = [0.25, 1, 0.5, 1] as const;

/** R-2 이모지 튐의 모양(240ms): 진행값 0 · 0.35 · 0.7 · 1 에서 크기 1 · 1.22 · 0.97 · 1. 폰 `REACTION_EMOJI_BUMP` 와 같은 값이다. */
export const REACTION_EMOJI_BUMP_SHAPE = {
  inputRange: [0, 0.35, 0.7, 1],
  outputRange: [1, 1.22, 0.97, 1],
} as const;

/** R-5 고르개 이모지 누름의 모양(180ms): 진행값 0 · 0.4 · 1 에서 크기 1.15 · 0.9 · 1.15. 웹 · 데스크탑 전용(폰 짝 없음). */
export const REACTION_EMOJI_PRESS_SHAPE = {
  inputRange: [0, 0.4, 1],
  outputRange: [1.15, 0.9, 1.15],
} as const;

/** `cubic-bezier(x1, y1, x2, y2)` 의 진행값(0 → 1). `x` 는 시간의 비율. `motion.css` 의 모양 표본을 대조하는 시험이 쓴다. */
export function cubicBezierProgress(points: readonly [number, number, number, number], x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const [x1, y1, x2, y2] = points;
  const at = (a: number, b: number, s: number) => 3 * (1 - s) * (1 - s) * s * a + 3 * (1 - s) * s * s * b + s * s * s;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (at(x1, x2, mid) < x) lo = mid;
    else hi = mid;
  }
  return at(y1, y2, (lo + hi) / 2);
}

/** 모양 표(`inputRange` → `outputRange`)를 진행값에서 읽는다 — 지점 사이 linear(폰 `interpolate` 와 같다). */
export function shapeValue(
  shape: { inputRange: readonly number[]; outputRange: readonly number[] },
  progress: number
): number {
  const { inputRange, outputRange } = shape;
  for (let i = 1; i < inputRange.length; i += 1) {
    if (progress <= inputRange[i]) {
      const f = (progress - inputRange[i - 1]) / (inputRange[i] - inputRange[i - 1]);
      return outputRange[i - 1] + f * (outputRange[i] - outputRange[i - 1]);
    }
  }
  return outputRange[outputRange.length - 1];
}

/** 부족감쇠 질량-용수철-감쇠기의 진행값(0 → 1, 정지에서 출발). `tMs` 는 ms. `motion.css` 의 스프링 표본을 대조하는 시험이 쓴다. */
export function springProgress(
  spring: { stiffness: number; damping: number; mass: number },
  tMs: number
): number {
  const { stiffness, damping, mass } = spring;
  const omega = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  if (zeta >= 1) {
    throw new Error(`springProgress: damping ratio ${zeta}: only underdamped (overshooting) springs are supported`);
  }
  const t = tMs / 1000;
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  return (
    1 -
    Math.exp(-zeta * omega * t) *
      (Math.cos(omegaD * t) + ((zeta * omega) / omegaD) * Math.sin(omegaD * t))
  );
}

// =============================================================================
// 내 글 등장 (ADR-0189 증보 8 S-3, #7006) — 폰 `SEND_ARRIVE_*`(`clients/mobile/src/design/motion.ts`)의 오름을 웹 · 데스크탑에 옮긴다.
// 길이 · 곡선은 `motion.css` 의 `--motion-send-arrive` · `--motion-ease-send-arrive` 가 지고 이 파일의 수와 같다(`motion.test.ts`).
// 말풍선 튐은 반응 스프링(`REACTION_SPRING`, 표본 창 standard 240)을 그대로 쓰고 새 값은 시작 크기 하나다. 자격 · 이어 받기는
// `features/timeline/sendArrive.ts`.
// =============================================================================

/** 오름 길이 = `--motion-send-arrive`(사다리 칸 `send-arrive`). 폰 `SEND_ARRIVE_MS` 와 같은 값이다. */
export const SEND_ARRIVE_MS = 300;

/** 오름 곡선 = `--motion-ease-send-arrive`. 폰 `SEND_ARRIVE_EASE`(Flutter easeOutCubic)와 같은 점이다. */
export const SEND_ARRIVE_EASE = [0.215, 0.61, 0.355, 1] as const;

/** 시작 위치가 자리보다 아래인 거리, 자기 높이의 배수. 폰 `SEND_ARRIVE_RISE_FACTOR`. */
export const SEND_ARRIVE_RISE_FACTOR = 1.5;

/** 작성자 머리(이름 줄)가 서는 줄의 배수. 폰 `SEND_ARRIVE_RISE_FACTOR_HEAD`. 말풍선 꼴의 내 글은 머리가 없어 지금은 쓰는 줄이 없다. */
export const SEND_ARRIVE_RISE_FACTOR_HEAD = 2.5;

/** 자격 창: 보낸 지 이 안에 처음 그려진 내 글만 움직인다(늦게 그려진 글이 방금 보낸 것처럼 보이면 안 된다). 폰 `SEND_ARRIVE_WINDOW_MS`. */
export const SEND_ARRIVE_WINDOW_MS = 1000;

/** 오름이 끝난 뒤 줄의 표지를 걷기까지의 여유. 폰 `SEND_ARRIVE_HOLD_SLACK_MS` 와 같은 값이다. 길이가 아니다. */
export const SEND_ARRIVE_HOLD_SLACK_MS = 60;

/** 말풍선 튐이 출발하는 크기(`@keyframes motion-send-arrive-pop` 의 첫 표본). 반응 스프링으로 약 1.02를 지나 1에 선다. */
export const SEND_ARRIVE_POP_FROM = 0.85;
