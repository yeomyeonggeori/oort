import {
  DIVIDER_SPACE,
  ROW_SPACE,
} from "@momo/core/features/timeline/divider";

// =============================================================================
// 코어의 간격 판정을 Tailwind 클래스로 옮기는 다리 (U4-c · H-7).
//
// ## 왜 `style={{ paddingTop: … }}`가 아닌가
//
// 처음에는 코어의 숫자를 인라인 스타일로 그대로 걸었다 — 값이 한 벌로 남으니 그쪽이
// 옳아 보였다. **이 앱에서는 그게 실행되지 않는다**: CSP가 `style-src 'self'`이고,
// 레포의 eslint 규칙이 인라인 스타일을 아예 error로 막는다(`no-restricted-syntax`:
// "Inline style is blocked by CSP style-src 'self'"). 값이 화면에 닿는 길은 클래스뿐이다.
//
// 그래서 두 벌이 되는 것은 **피할 수 없다.** 피할 수 있는 것은 그 두 벌이 조용히
// 갈라지는 일이고, 그 일을 `spacing.test.ts`가 막는다 — 코어의 숫자를 고치면 여기
// 클래스도 같이 고칠 때까지 스위트가 붉다. 정본은 언제나 코어이고, 이 파일은 번역이다.
//
// ## 간격은 「행의 패딩」이 아니라 「행 사이의 거리」다
//
// 코어의 `ROW_SPACE`는 두 행 **사이에 남는 거리**를 말한다. 웹에서 그 거리는 위 행의
// `padding-bottom`과 아래 행의 `padding-top`의 합이므로, 클래스도 그 합으로 검산해야
// 한다. 테스트가 재는 것이 정확히 그 합이다.
//
// ## 번역이 실패하는 방식은 하나가 아니다 (U4-4R W-1·W-2)
//
// 1차는 이 다리를 놓고 `py-1.5`/`pb-1.5`를 적었다. 산수는 맞았고(6+6=12, 6+12=18)
// **그 클래스들이 존재하지 않았다.** 이 레포의 스케일은 고정이고(`tokens.css`의
// `--spacing: initial`), 하필 그 파일이 `py-1.5`를 「아예 컴파일되지 않는 예」로
// 이름 대어 적어 두었다. 결과는 묶음 안 간격 **0px** — 진단이 실측한 8px보다 나쁜
// 회귀였고, 화면은 그 상태로 머지됐다.
//
// 그 일을 막기로 한 가드는 초록이었다. 아래 표가 **Tailwind 기본 스케일**을 열거하고
// 있었기 때문이다 — 이 레포가 쓰는 표가 아니라 Tailwind가 기본으로 주는 표. 거기에는
// `1.5`가 있으므로 검산은 통과했고, 브라우저에는 그 클래스가 없었다.
//
// 그래서 이 파일은 이제 **이 레포의 표**만 말한다(아래 [`SPACING_SCALE_PX`]).
// 그리고 그 표가 진짜인지는 이 파일이 스스로 주장하지 않는다 — `spacing.test.ts`가
// `tokens.css`를 읽어 대조한다. 선언과 CSS가 갈라지면 스위트가 붉다.
// =============================================================================

/**
 * **이 레포의** 간격 표. `tokens.css`의 `@theme` 블록에 선언된 `--spacing-*`가 정본이고
 * 여기 있는 것은 그 사본이다 — `spacing.test.ts`가 그 파일을 파싱해 둘을 대조한다.
 *
 * Tailwind **기본** 스케일이 아니다. 이 레포는 `--spacing: initial`로 동적 배수를
 * 껐으므로 `py-1.5`·`p-5` 같은 격자 밖 클래스는 이름만 있고 규칙이 없다 —
 * 적어도 화면에 아무 일도 일어나지 않는다. 격자 밖 측정값이 필요하면 숫자가 아니라
 * **이름**으로 들어온다(`--spacing-row`, `--spacing-pane`…).
 *
 * 리듬 축만 담는다. 컨트롤 높이(`control*`)·패널 폭(`pane*`)·본문 측정값
 * (`diff-body`·`terminal-body`)은 간격이 아니라 다른 축이고, 행 패딩으로 쓸 일이
 * 없으므로 이 표에 넣지 않는다 — 넣으면 `py-pane`(320px)이 「유효한 간격」이 된다.
 */
export const SPACING_SCALE_PX: Record<string, number> = {
  "0": 0,
  px: 1,
  "1": 4,
  "2": 8,
  "3": 12,
  "4": 16,
  "6": 24,
  "8": 32,
  marker: 2,
  /**
   * 행 하나가 무는 세로 여백 = `ROW_SPACE.withinGroup`의 절반 (tokens.css). 이 줄과 아래 네 줄은
   * 「편하게」(기본) 단계 값이다. 대화 밀도가 `appearance/density.css`에서 같은 변수를 4·8로
   * 바꾸는 것은 `densityTokens.test.ts`가 코어 `DENSITY`와 대조한다.
   */
  row: 6,
  /** 묶음 머리 행의 위 여백. 위 행의 `row`(6)와 합쳐 `ROW_SPACE.betweenGroups`(18)가 된다. */
  "row-head": 12,
  /** 타임라인 메시지 아바타·거터의 한 변 = 코어 `AVATAR_SIZE`. */
  "message-avatar": 32,
  /** 마크다운 블록 사이 간격. */
  prose: 8,
  /** 목록 항목 사이 간격. 현행 0이고 여유롭게만 연다. */
  "list-item": 0,
};

/** 날짜 구분선 — 하루가 바뀌는 자리라 가장 크게 연다. */
export const DAY_DIVIDER_PAD_CLASS = "py-3";
/** 안읽음·복구 — 같은 날 안의 표지. */
export const MARKER_DIVIDER_PAD_CLASS = "py-2";

/**
 * 시스템 줄(`SystemLine`)의 글자를 **이웃 행 호버 툴바의 straddle 띠 밖**에 세우는 위·아래 여유 (#5173, README §6 행 액션 5번).
 *
 * ## 무엇이 겹쳤나
 * 툴바(키 42)는 행 위 경계를 걸치고(`hover-toolbar-straddle`: 자기 행 안으로 `--spacing-row`만 들어오고 나머지 `42 − row`는 **앞 칸**
 * 위에 얹힌다), 위쪽이 스크롤러에 막히면 행 아래 경계로 뒤집힌다(`-below`: 나머지가 **뒤 칸** 위에 얹힌다). 가운데 정렬의 시스템
 * 줄은 높이 34(글자 상자 15)라 두 경우 모두 띠 안에 통째로 들어오고, 툴바가 오른쪽 12에서 223 폭으로 서므로 열이 좁으면(390: 툴바
 * x 151~374, 글자 x 133~257) 글자가 툴바 밑에 선다. 줄이 `timeline-message`가 아니라서 겹침 단정이 이웃으로 세지 않아 초록이었다.
 *
 * ## 값
 * 띠가 이웃 칸에 들어오는 깊이 = `42 − --spacing-row`(밀도 촘촘 4 → 38 · 기본 6 → 36 · 여유 8 → 34). 글자 상자(Range)는 줄 상자에서
 * 위로 +1(`text-meta` 줄 높이 18 안의 15)·아래로 +2 들어가 있다. 루트의 `MARKER_DIVIDER_PAD_CLASS`(8) 위에 글줄을 감싼 안쪽 상자가 `py-8`(32)을
 * 더하면 줄 상자 가장자리에서 글자 상자까지 위 41 · 아래 42 — 가장 깊은 38보다 3~4 크다. 격자(4의 배수) 안의 값이고 새 이름은 없다
 * (`py-10`은 이 레포 스케일에 없다). 루트의 8 없이 `py-8` 하나만이면 글자 상자까지 위 33 · 아래 34라 기본 밀도(36)에서도 2~3이 모자란다 —
 * 합쳐서 40이어야 하는 이유다.
 *
 * ## 왜 호버가 되는 입력에서만 (`pointer-hover`)
 * 툴바는 JS가 `(hover: none)`이면 DOM 자체를 안 그린다(README §6 행 액션 4번). 손가락 기기에는 덮을 것이 없으니 줄은 34 그대로다.
 * 같은 이유로 **툴바가 서는 표면만** 이 여유를 받는다: 타임라인이 `SystemLine`에 `clearsToolbarBand`를 넘기고, 받은 편지함 맥락 창
 * (자기 행을 그려 호버 툴바가 없다)은 넘기지 않아 좁은 패널에서도 34 그대로다.
 *
 * ## 왜 좁은 열에서만 (`@max-2xl`)
 * 겹침은 **글자가 툴바 왼쪽 끝보다 오른쪽으로 올 때**만 난다. 가운데 글자의 오른쪽 끝(열 폭의 절반 + 글자 폭의 절반)이 툴바의 왼쪽
 * 끝(열 폭 − 12 − 223)을 넘는 열 폭은 산술로 한국어 한 줄(실측 124) 기준 약 600, 영어·스페인어 긴 문장(폭 ~190은 어림, 실측 아님)은 약 670이다. 그 위의 넓은 열(데스크탑
 * 보통 폭)은 가로로 이미 떨어져 있어 줄은 34 그대로 조용하다. 컨테이너 문턱 `@max-2xl`(42rem = 672)은 그 두 값을 덮는다. 문턱은
 * **글줄의 바깥 상자**(루트 `@container`)의 안쪽 폭을 묻는다 — 뷰포트가 아니라 사이드바를 뺀 대화 열이 기준이다.
 *
 * 이 값을 줄이면 `SystemLine.straddle.browser.test.ts`(실제 엔진·실제 툴바 마크업)와 캡처 레인 `capture-5173.mjs`가 붉어진다.
 */
export const SYSTEM_LINE_STRADDLE_CLEAR_CLASS = "pointer-hover:@max-2xl:py-8";
/** 이웃이 시스템 줄인 쪽에는 툴바가 서지 않으므로, 줄이 이어 서면(#8126) 바깥쪽만 비운다. */
export const SYSTEM_LINE_STRADDLE_CLEAR_ABOVE_CLASS = "pointer-hover:@max-2xl:pt-8";
export const SYSTEM_LINE_STRADDLE_CLEAR_BELOW_CLASS = "pointer-hover:@max-2xl:pb-8";
/** 라벨과 rule 사이. */
export const DIVIDER_GAP_CLASS = "gap-3";
/** rule 두께. */
export const DIVIDER_RULE_CLASS = "h-px";

/**
 * 저자 묶음의 **머리** 행. 위로 크게 열고 아래는 묶음 안 간격의 절반만 남긴다.
 * 앞 행의 `pb-row`와 합쳐 `ROW_SPACE.betweenGroups`(6+12=18)가 된다.
 *
 * 위 여백이 `pt-3`이 아니라 `pt-row-head`인 이유: 12가 밀도(AP-2a #4189)를 따라 8·16으로 움직여야 하는데, 리듬 단계
 * `--spacing-3`은 모든 곳에서 12여야 해서 덮어쓸 수 없다. 그래서 밀도가 바꾸는 이름 단계를 쓴다.
 */
export const ROW_GROUP_START_PAD_CLASS = "pt-row-head pb-row";
/**
 * 이어지는 행. 위아래가 대칭이라 두 연속 행 사이가 `ROW_SPACE.withinGroup`(6+6=12)이다.
 *
 * 대칭인 것은 우연이 아니다 — 행에는 `hover:bg-surface-hover`가 걸려 있고, 그 배경이
 * 칠해지는 상자가 곧 이 패딩 상자다. 위아래를 다르게 물리면 hover 띠가 글자 아래로
 * 처져 앉는다.
 */
export const ROW_CONTINUATION_PAD_CLASS = "py-row";

/**
 * 저자 묶음 머리 행의 **이름·시각 줄**. 트리거 메시지의 상태 칩(#4619)이 이 줄의 시각 옆에 서므로,
 * 칩이 서고 바뀌어도 줄의 높이가 변하지 않는다는 것을 시험이 이 클래스 그대로 실제 엔진에서 잰다.
 */
export const MESSAGE_HEAD_CLASS = "flex flex-wrap items-baseline gap-2";

/**
 * 칩이 서는 머리 줄(#4619 planner 결정 6): **줄이 바뀌지 않는다.** 칩이 있는 줄은 이름이 줄어들고
 * (`truncate`) 시각·칩은 줄지 않는다 — `flex-wrap`이면 이름이 길 때 칩이 혼자 다음 줄로 내려가 칩이 서고
 * 질 때마다 행 높이가 변했다(이름 13자부터, 최소 폭 368). `@container`는 칩이 좁은 폭에서 아이콘만 남기는
 * 기준(이 줄 자신의 폭)이다: 이름이 칩 때문에 너무 많이 잘리지 않게 한다.
 */
export const MESSAGE_HEAD_CHIP_CLASS = "@container flex items-baseline gap-2";
/** 칩이 서는 머리 줄의 시각: 줄 안에서 줄어들지 않고 줄바꿈하지 않는다(`flex-nowrap`이므로). */
export const MESSAGE_HEAD_CHIP_TIME_CLASS = "shrink-0 whitespace-nowrap";

/**
 * 타임라인 메시지 아바타와 그 거터의 한 변 (AP-2a #4189). 코어 `AVATAR_SIZE`(32)가 기본이고 대화
 * 밀도가 28·36으로 바꾼다. 공용 `Avatar`의 기본 `size-8`을 이 클래스가 이긴다(`cn`이 둘을
 * 같은 `size` 그룹으로 안다, `NAMED_MEASURES`) — 디렉터리·받은편지함의 아바타는 밀도를 따르지 않는다.
 * 거터는 아바타와 같은 한 변이어야 이니셜이 잘리지도, 본문이 이유 없이 밀리지도 않는다.
 */
export const MESSAGE_AVATAR_SIZE_CLASS = "size-message-avatar";
export const MESSAGE_AVATAR_GUTTER_CLASS = "w-message-avatar";

/**
 * 스레드 요약 줄의 겹친 얼굴 (#4878, owner 10-31): 한 변 20 · 겹침 6 · 바탕색 2px 링. 20과 6은 격자(4의 배수) 밖이라
 * 이름 단계(`--spacing-thread-face*`)로 들어온다 — `size-5`·`-ml-1.5`는 컴파일되지 않는다(U4-4R W-1). 코어의
 * `THREAD_FACE_SIZE.web`(20)·`THREAD_FACE_OVERLAP`(6)과 갈라지지 않는지는 `threadFaceTokens.test.ts`가 CSS를 읽어 묻는다.
 * 링 색은 타임라인 바탕(`--pane`)이다: 겹친 얼굴이 옆 얼굴을 도려내는 것이 링의 일이다.
 */
export const THREAD_FACE_SIZE_CLASS = "size-thread-face";
export const THREAD_FACE_OVERLAP_CLASS = "-ml-thread-face-overlap";
export const THREAD_FACE_RING_CLASS = "ring-2 ring-pane";

/**
 * 스레드 패널의 답글 목록 머리: **뒤집힌 루트 호버 툴바가 걸치는 띠** (#1753, 이름 붙여 실측으로 지킨다 #4878).
 *
 * 루트는 스크롤러의 맨 위 행이라 호버 툴바가 아래로 뒤집힌다(`hover-toolbar-straddle-below`). 뒤집힌 툴바는 키가 42이고
 * `--spacing-row` 한 칸을 뺀 36이 루트 행 **아래로** 내려와 첫 답글을 가린다. 캡처 레인의 가드(`assertThreadRootHoverToolbar`
 * 「글자 교차 0」)는 패널 안 모든 `data-row-body`의 글자를 재는데, 그 안에 답글의 **머리 줄(이름·시각)**이 든다. 그래서
 * 첫 답글의 머리 글자는 루트 행 아래 36 밖에서 시작해야 한다: `lead + pt-row-head(12) >= 36`.
 *
 * 격자의 값 중 이 식을 **밀도 세 단계에서** 지키는 가장 작은 것이 32다(`pt-6`=24는 기본 밀도에서 딱 닿고 촘촘히에서는
 * 겹친다). 앞 판의 `pt-8`이 우연이 아니었다는 뜻이다. 루트 아래 빈 공간이 큰 다른 원인은 이 띠가 아니라 **run 없는 스레드의
 * 24px 생각 줄 예약 자리**였고, 그것은 `ThreadPanel`이 조건을 달아 걷었다. 이 띠를 더 줄이려면 가드의 범위(패널 전체 →
 * 루트 자기 글자)나 툴바의 자리(루트 위 머리 여백)를 바꾸는 결정이 먼저다 — 값만 고치면 `threadSurface.browser.test.ts`가
 * 실제 엔진에서 붉어진다.
 */
export const THREAD_REPLIES_LEAD_CLASS = "pt-8";

/**
 * 마크다운 블록(문단·목록·코드) 사이 간격과 목록 항목 사이 간격 (AP-2a #4189). 설정 미리보기가
 * 같은 상수를 읽는다 — 미리보기가 타임라인과 다른 간격을 그리면 눌러 보는 사람에게 거짓말이 된다.
 */
export const MESSAGE_PROSE_GAP_CLASS = "gap-prose";
export const MESSAGE_LIST_ITEM_GAP_CLASS = "mt-list-item";

/**
 * 행 배너 「닫기」가 다음 행 호버 툴바 straddle 띠에 덮이지 않게 비우는 아래 여백.
 * 툴바 키(~control-sm + 테두리)에서 `--spacing-row` 겹침을 뺀 값에 가깝다.
 */
export const ROW_BANNER_STRADDLE_PAD_CLASS = "pb-8";

/** `py-row` → 6 같은 변환. 테스트와 이 파일이 같은 규칙을 쓰게 한다. */
export function spacingPx(className: string): number {
  const suffix = className.slice(className.indexOf("-") + 1);
  const value = SPACING_SCALE_PX[suffix];
  if (value === undefined) {
    // design-preflight-allow — 이 문구는 사람이 읽는 화면에 도달하지 않는다.
    // 개발자에게 던지는 진단이고, 근거는 둘이다: ① `spacingPx`를 부르는 자리는
    // 이 파일의 테스트뿐이다(`git grep spacingPx`), ② 그래도 렌더 중에 던져진다면
    // 받는 것은 `RenderErrorBoundary`인데 그 폴백은 자기 `message` prop을 그리고
    // `componentDidCatch`는 "intentionally avoids exposing application details in
    // UI"라고 적혀 있다 — `error.message`는 화면에 나가는 경로가 없다.
    // 그래서 문장을 고치는 대신 검토된 예외로 표시한다 (#1141).
    throw new Error(`MOMO_SPACING_SCALE_STEP_UNDEFINED:${className}:U4-4R_W-1`);
  }
  return value;
}

/** 이 파일이 코어와 어긋나지 않았는지. 테스트가 이 값을 읽는다. */
export const SPACING_BRIDGE = {
  dayDividerBlock: DIVIDER_SPACE.day,
  markerDividerBlock: DIVIDER_SPACE.marker,
  labelGap: DIVIDER_SPACE.labelGap,
  ruleThickness: DIVIDER_SPACE.ruleThickness,
  withinGroup: ROW_SPACE.withinGroup,
  betweenGroups: ROW_SPACE.betweenGroups,
} as const;
