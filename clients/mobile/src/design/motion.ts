import {Easing} from 'react-native';

// =============================================================================
// 움직임 값 — 한 곳에서 이름으로 (#3580, emil `animate-expo` §5).
//
// 근사값을 쓰지 않는다: 곡선과 시간은 이 표에서만 온다. 코어 `Animated` +
// `useNativeDriver` 로 transform·opacity 만 움직이므로 JS 스레드가 바빠도 돈다
// (Reanimated 는 들이지 않았다 — PR 본문 「왜 Reanimated 가 아닌가」).
// =============================================================================

/** UI 진입·퇴장의 강한 ease-out. `ease-in` 은 쓰지 않는다 — 보는 순간을 늦춘다. */
export const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

/**
 * 손가락을 **놓아 던진** 표면이 나가는 곡선 (#4612). 시작 기울기가 1 이다 — 시간을 `거리 ÷ 놓은 속도`로 잡으면
 * (`sheetModel.releaseSlideMs`) 첫 순간의 속도가 정확히 손가락의 속도라 끊김 없이 이어지고, 가운데서 최대 1.29 배까지
 * 빨라졌다가 끝에서 가라앉는다. `EASE_OUT` 은 시작 기울기가 ≈4.3 이라 정지에서 튀어 나가는 곡선이어서 던진 속도를 잇지
 * 못한다(어떤 시간을 줘도 손가락보다 4 배 빠르게 출발한다). 값은 시작 기울기 1 을 지키는 `(a, a, x2, 1)` 꼴 중 최대 기울기가
 * 1.3 안쪽인 것을 골랐다 — 시험이 시작 기울기를 잰다(`sheetDrag.test.tsx`).
 */
export const FLING_OUT = Easing.bezier(0.4, 0.4, 0.7, 1);

/** 탭 콘텐츠가 드러나는 시간. 하루 수백 번 보는 전환이라 150ms 를 넘기지 않는다. */
export const TAB_FADE_MS = 150;

/**
 * 스크롤 컨테이너 안 눌림 면(메시지 행·채널 목록 행·사진 칸)을 **늦춰 칠하는** 시간 (#4664).
 *
 * 왜 늦추나. iOS 의 RN `ScrollView` 는 `delaysContentTouches = NO` 라 손이 닿는 순간 `Pressable` 이 곧바로 칠하고,
 * 스크롤이 터치를 가져가도 `minPressDuration`(130ms)을 채울 때까지 풀지 않는다. 스크롤하려고 손만 댄 행이 눌림 색으로
 * 번쩍였다(owner 10-27 요청: 눌림은 길게 누를 때만 보이고 스크롤할 때는 그대로). `Pressable` 의 `unstable_pressDelay`(= `Pressability` 의
 * `delayPressIn`)로 이 시간 안에는 `onPressIn` 자체를 부르지 않는다. 지연 안에 스크롤이 터치를 가져가면(`onResponderTerminate`)
 * 눌림 프레임이 0 이고, 지연보다 짧은 탭은 뗄 때 「활성 + 해제」가 한 번에 돌아 뗀 뒤 `minPressDuration` 동안 번쩍인다.
 *
 * **짝이 있다.** `Pressability` 는 길게 누르기 타이머를 `delayLongPress + delayPressIn` 로 세운다(`Pressability.js:478`).
 * 지연만 더하면 시트가 `LONG_PRESS_MS + 이 값` 에 열려 `tapDismiss.TAP_MAX_MS` 와 어긋난다. 그래서 `delayLongPress` 에서 이 값을
 * 빼 벽시계 250ms 를 지킨다 — 그 뺄셈은 `useLongPress` 한 곳에서만 하고 두 값을 한 쌍(`pressTiming`)으로 내보낸다.
 *
 * 값은 선례의 범위 안이다: Android `TAP_TIMEOUT` 100 · Flutter `kPressTimeout` 100 · UIKit `delaysContentTouches` 약 150.
 * 100~150 의 어디가 손에 맞는지는 실기 실측이 정한다(`runtime-unverified`) — 되돌릴 숫자는 이것이다.
 * 사다리의 `instant`(120ms)와 우연히 같을 뿐 그 값이 아니다: 사다리는 눌림 **채움이 전이하는 길이**이고 이것은 칠하기 **전에
 * 기다리는 시간**이다. 머리 단추·FAB·탭바·시트 X 처럼 스크롤 밖의 눌림 면은 늦추지 않는다(Android `isInScrollingContainer` 와 같은 구분).
 */
export const PRESS_VISUAL_DELAY_MS = 120;

/**
 * 착지 틴트("방금 여기로 왔다")가 물러나는 시간 (#3921). 곡선은 `EASE_OUT`.
 *
 * 오르트 구름의 모션 사다리 `standard`(웹 `--motion-standard` 240ms — 「상태 변화」)다.
 * 행이 「방금 도착한 행」에서 「평범한 행」이 되는 상태 변화로 읽었다. 사다리 밖 값은
 * 들이지 않는다.
 *
 * 알아 둘 것 둘.
 *   - 눈에 남는 페이드는 240ms 가 아니라 앞쪽이다. 강한 ease-out 은 앞에서 많이 빠져
 *     (60ms 에 77%, 90ms 에 91%, 120ms 에 97%) 나머지는 보이지 않는 꼬리다. 이 요소가 색
 *     변화에 가깝다고 읽으면 한 칸 아래 `instant`(120ms, 「눌림·색·툴팁」)가 맞고, 그러면 눈에
 *     남는 길이는 60ms 안팎이 된다. 「부드럽게」가 이슈의 말이라 `standard` 를 택했다. 길이를
 *     바꾸고 싶으면 사다리의 다른 칸을 고르는 판단이지 값을 새로 지어내는 일이 아니다.
 *     다만 이 틴트는 바닥과의 대비가 1.11~1.30:1 로 옅어 눈에 남는 앞 60~90ms 가 사실상
 *     전부다 — 「부드럽게」보다 「빠른 꺼짐」으로 읽힐 수 있다(실기기 미확인).
 *   - 사다리의 「사라짐은 나타남보다 짧다」(비대칭 문단, 모달 열림 200 / 닫힘 150)는 이
 *     요소에서 **반대로 간다.** 이 틴트의 나타남은 0ms 스냅이다 — 표시를 먼저 세우고
 *     스크롤한다(`Timeline` 점프 효과). 0 들어옴 / 240 나감이다. 그 문단은 모달 한 쌍을 사례로
 *     드는 일반문이고, 나타남이 스냅인 표시는 다루지 않는다 — 그래서 이 값은 비대칭 규칙에서
 *     나온 것이 아니라 표의 `standard` 칸을 그대로 쓴 것이다. 폰 모션 값은 기계가 재지 않는다
 *     (README 「폰 모션·밀도 값 파생 + 바이트 대조」, M1a 미완). 「사다리 밖 값은 들이지 않는다」는
 *     검사가 아니라 이 주석의 약속이고, 240 은 손으로 쓴 숫자다.
 *
 * 「동작 줄이기」면 이 시간이 0 이 된다 — 사다리 D9(「모션을 끄는 것이 아니라 0으로
 * 만든다, 상태는 착지한다」). 머무는 시간은 그대로다(`LandedTintFade`).
 */
export const LANDED_TINT_FADE_MS = 240;

/** 켜는 화면의 밝은 바탕이 걷히며 앱의 틀이 드러나는 시간 (#8097, 확정 시안 logo-motion). 사다리의 `standard` 다. */
export const LAUNCH_COVER_MS = 240;

/**
 * 맨 아래에서 부른 새로고침이 끝날 때 (#8097, 확정 시안 logo-motion B 「맨 아래에서」): 로더가 먼저 옅어지고 틈이 뒤따라 닫힌다. 곡선은 `EASE_OUT`.
 * 위에서 부른 것은 표준 컨트롤이 제 박자로 닫는다.
 */
export const PULL_FOOT = {fadeDelay: 60, fade: 140, closeDelay: 180, close: 320} as const;
export const PULL_FOOT_CLOSE_MS = PULL_FOOT.closeDelay + PULL_FOOT.close;

/** 연 대화의 글이 나타나는 시간과 떠오르는 거리(pt) (#8097, 확정 시안 logo-motion 「대화 열 때」). 곡선은 `EASE_OUT`. */
export const ENTRY_RISE = {ms: 180, from: 12} as const;

// =============================================================================
// 첨부 메뉴 (#4180) — + 원에서 카드가 펼쳐지고, 접혀 들어간다.
//
// 크기·불투명도를 **스프링 하나**(진행값 0→1)가 끈다. 곡선이 아니라 물리라서 열리는 도중에
// 닫아도 속도가 이어진다(`Animated.spring` 은 현재 속도에서 출발한다). 값은 시간표(사다리)가
// 아니라 감쇠비로 정한다: 감쇠비 1(임계감쇠)이면 넘침이 없고, 눈에 보이는 길이는 98% 에
// 닿는 때다 — ωt ≈ 5.83, ω = √(stiffness/mass).
//
//   열림   380 / 39 / 1 → ω 19.5 → 98% 에 ≈ 300ms. 탭 캡슐(`CAPSULE_SPRING`)과 같은 값이라
//          앱의 「자리를 옮기는 스프링」이 한 가지 느낌이다. 이슈의 「겉보기 ~250–350ms」 안이다.
//   닫힘   680 / 52 / 1 → ω 26.1 → 98% 에 ≈ 225ms. 사다리의 「사라짐은 나타남보다 짧다」.
//
// 감쇠비는 시험이 잰다: damping / (2·√(stiffness·mass)) ≥ 0.99 (`attachMenu.test.tsx`).
// 그래도 `overshootClamping` 을 켠다 — 값이 1 을 넘으면 카드가 제 크기보다 커진다.
// =============================================================================

/** 메뉴가 펼쳐질 때의 스프링. 감쇠비 1: 2·√380 ≈ 39. */
export const MENU_OPEN_SPRING = {stiffness: 380, damping: 39, mass: 1} as const;

/** 메뉴가 접힐 때의 스프링. 감쇠비 ≈ 0.997: 2·√680 ≈ 52. */
export const MENU_CLOSE_SPRING = {stiffness: 680, damping: 52, mass: 1} as const;

/**
 * 접힘이 「끝났다」고 알리는 문턱. 기본값(0.001)이면 눈에 안 보이는 꼬리를 ≈ 640ms 까지
 * 기다린다 — 그 뒤에야 Modal 이 내려가고 picker 가 뜨므로 사람이 느끼는 지연이 된다. 진행값이
 * 0.02 밑이면 카드는 시작 크기의 2% 안이고 불투명도는 이미 7% 밑이다.
 */
export const MENU_CLOSE_REST = {
  restDisplacementThreshold: 0.02,
  restSpeedThreshold: 0.5,
} as const;

/**
 * 「동작 줄이기」의 페이드 길이 — 크기 애니메이션 없이 불투명도만. 사다리 `fast`(180ms,
 * 「작은 표면 — 팝오버·드롭다운·칩」)다. 곡선은 `EASE_OUT`. 사다리 D9(「0 으로 만든다, 상태는 착지한다」)와
 * 다른 선택이다: 이슈(#4180)가 「크기 애니메이션 없이 **페이드만**」을 지시했다.
 */
export const MENU_FADE_MS = 180;

// =============================================================================
// 꾹 누르기 메뉴 (#8126, 확정 시안 phone-ui-a — owner 2026-12-23). 누른 글 곁에서 띠와 메뉴가 자라고, 닫힘은 더 빠르다.
// 시안의 메뉴 곡선은 조금 넘쳤다가 돌아오지만 메뉴는 넘치지 않는다(ADR-0179 증보 2026-12-10 O2 의 닫힌 목록) — 곡선은 `EASE_OUT` 이고
// 넘침은 이모지에만 `REACTION_SPRING` 으로 있다.
// =============================================================================

export const PRESS_MENU_OPEN_MS = 200;
export const PRESS_MENU_CLOSE_MS = 130;
/** 「더 보기」로 줄이 바뀔 때 새 줄이 들어오는 길이와 거리. */
export const PRESS_MENU_SWAP_MS = 160;
export const PRESS_MENU_SWAP_OFFSET = 12;
/** 이모지가 글에 가까운 쪽부터 하나씩 나오는 간격과 첫 이모지까지의 틈. */
export const PRESS_EMOJI_STAGGER_MS = 22;
export const PRESS_EMOJI_DELAY_MS = 30;
/** 누르는 동안 둘레가 어두워지고 걷히는 길이. */
export const HOLD_DIM_IN_MS = 200;
export const HOLD_DIM_OUT_MS = 160;
/** 홈의 고정한 줄을 끄는 동안 다른 줄이 비켜서고, 놓은 줄이 제자리에 앉는 길이(확정 시안 phone-home-3). */
export const PIN_SLIDE_MS = 200;

/**
 * 접힘 애니메이션의 **상한**. 네이티브 구동 스프링이 끝났다고 말하지 않는 일(앱이 백그라운드로
 * 간 사이·시험)이 있어도 Modal 이 화면을 덮은 채 남지 않게, 이 시간이 지나면 내린다.
 * 접힘의 눈에 보이는 길이(≈ 225ms)의 두 배 남짓이다.
 */
export const MENU_CLOSE_WATCHDOG_MS = 500;

// =============================================================================
// 사진 뷰어 (#4293) — 아래로 쓸어 닫다 모자라 놓았을 때 제자리로 돌아온다.
//
// Buzz `media_viewer_page.dart` 의 `SpringDescription.withDurationAndBounce(duration:
// 260ms, bounce: 0.14)` 를 질량 1 의 스프링으로 옮긴 값이다. 감쇠비 ζ = 1 - bounce = 0.86,
// 고유각 ω = 2π / 0.26s ≈ 24.17 → 강성 ω² ≈ 584, 감쇠 2·ζ·ω ≈ 41.6. 넘침은 0.5% 안팎이라
// (사진이 위로 1pt 도 안 간다) `overshootClamping` 을 켜 둔다 — 끄는 값은 0 밑으로 내려가면
// 안 되는 거리다(`followY`).
//
// 「동작 줄이기」에서는 이 스프링이 돌지 않는다. 제자리로 즉시 돌아온다(사다리 D9, 「0 으로
// 만든다, 상태는 착지한다」).
// =============================================================================

/** 쓸어 닫기를 놓았는데 모자랄 때의 복귀 스프링. 감쇠비 ≈ 0.86. */
export const VIEWER_SNAP_SPRING = {stiffness: 584, damping: 41.6, mass: 1} as const;

/**
 * 사진을 한 번 누르면 위·아래 조작이 사라지고 다시 나타난다 (#4297). **불투명도만** 움직인다 — 크기·위치는 그대로다.
 * 곡선은 `EASE_OUT`.
 *
 * 사다리의 칸을 그대로 쓴다(값을 새로 짓지 않는다): 나타남은 `standard` 240(「상태 변화」), 사라짐은 `fast` 180 이다.
 * 「사라짐은 나타남보다 짧다」(사다리 비대칭)를 따른 것이다 — 사진을 보려고 누른 사람은 조작이 빨리 비켜 주길 바란다.
 *
 * 「동작 줄이기」에서는 0 이다(사다리 D9, 「0 으로 만든다, 상태는 착지한다」). 뷰어의 조작은 **GlassView(리퀴드)를 쓰지
 * 않는다**: 이 두 값으로 조상의 불투명도가 움직이는 동안 UIKit 이 리퀴드 효과를 건너뛴다(`design/glass.tsx` 머리말).
 */
export const VIEWER_CHROME_SHOW_MS = 240;
export const VIEWER_CHROME_HIDE_MS = 180;

// =============================================================================
// 입력창 펼침·접힘 (#4456 → #4518) — 손이 닿는 순간 한 줄 알약이 넓은 편집기로 자라기 시작하고(포커스가 서면 이어 가고), 포커스를 잃으면 줄어든다.
//
// Buzz `compose_bar_widget.dart` 의 `SpringDescription.withDurationAndBounce(duration: 220ms, bounce: 0.08)` 를 질량 1 의 스프링으로 옮긴 값이다(위
// `VIEWER_SNAP_SPRING` 과 같은 산식). Buzz 의 `composerExpansionController` 는 펼칠 때도 접을 때도 같은 스프링을 쓴다.
// 감쇠비 ζ = 1 - bounce = 0.92, 고유각 ω = 2π / 0.22s ≈ 28.56 → 강성 ω² ≈ 816, 감쇠 2·ζ·ω ≈ 52.55.
//
// **왜 160ms ease-out 이 아닌가.** #4305 에서는 첫 글자를 칠 때 펼쳤으므로 키보드가 이미 떠 있었고 160ms `Easing.out(Easing.cubic)` 이 맞았다.
// 이제 펼침은 **키보드와 함께 또는 그보다 앞서** 시작한다(#4456: 포커스 이벤트에 맞춰 — 키보드보다 39~120ms 늦게 닿았다. #4518: 포커스 이벤트를 기다리지 않고 손이 닿는 순간 건다 —
// 포커스는 손을 뗀 뒤에야 JS 에 닿는다. 아래 「#4518 실측」). 알약의 아래는 키보드 윗면에 붙어 있어서 윗면은 키보드와 함께
// 오르면서 펼침만큼 더 오른다. 두 움직임이 한 동작으로 읽히려면 모양과 끝나는 때가 같아야 한다. 키보드 곡선(`useKeyboard.ts` `KEYBOARD_EASING`
// = bezier(0.38, 0.7, 0.125, 1), 길이는 `keyboardWillShow` 이벤트가 준다)과 두 후보를 같은 표로 쟀다(진행값 0→1, 16ms 표본). **키보드 길이는
// 기본값(250ms)이 아니다**: iOS 26.5 시뮬레이터가 준 값은 383ms 다(`measure/steady.tsx` `focus` 장면의 표식 `keyboardWillShow-h335-d383`). 두 길이를 다
// 적는다:
//
//                          t50     t90     t98    시작 속도(44pt)   키보드와 최대 모양차 (383ms · 250ms)
//   160ms easeOutCubic    33ms    86ms   117ms     822pt/s          0.409 · 0.222
//   이 스프링             56ms   123ms   172ms       9pt/s          0.205 · 0.073
//   키보드 383ms          80ms   170ms   261ms
//   키보드 250ms          53ms   111ms   170ms
//
// ease-out 은 첫 프레임(16ms)에 이미 27%(12pt)를 가고 키보드보다 한참 먼저 끝난다 — 알약이 먼저 튀어 오른 뒤 키보드가 뒤따르는 모양이다. 이
// 스프링은 첫 프레임에 8%(3.5pt)로 출발해 키보드의 첫 프레임(383ms 기준 8%)과 같고, 두 길이 어느 쪽에서도 키보드와의 모양 차가 ease-out 의
// 절반 안팎 이하다. 다만 383ms 키보드보다 ~90ms 먼저 끝난다 — 맞추려면 이 스프링을 느리게 해야 하는데 그건 Buzz 값이 아니다(이슈가 고르라고 한 두 후보는
// 이 스프링과 160ms ease-out 이다). 이 숫자는 **곡선**의 것이다. 포커스 이벤트가 JS 에 닿기까지의 지연은 곡선과 무관하다(`useKeyboard.ts` 머리말:
// 애니메이션을 거는 이벤트는 여전히 JS 콜백이다) — 녹화에서 「늦다」가 보여도 이 선택의 탓이 아니다.
//
// **#4518 실측**(시뮬레이터 16 Pro·SE, Debug 빌드; `maestro/111-press-steady.yaml` 의 합성 탭은 손이 닿는 시간이 ≥170ms 로 사람 탭보다 길고, idb 짧은 탭은 JS 쪽 닿음→뗌이 57~88ms 로 사람 탭에 가깝다).
// 펼침 첫 변화는 닿은 뒤 22~49ms(1~2프레임)이고 ≈170~200ms 에 98% 에 닿는다. **긴 탭**에서는 `keyboardWillShow` 보다 123~188ms 앞서서 키보드가 오르기 전에 펼침이 거의 끝나고 목록이 두 구간으로
// 움직인다(녹화로 본 선행 163~200ms — 두 박자). **짧은 탭**에서는 자판이 시작할 때 펼침이 31~61% 에 와 있고(선행 63~82ms, 기준 15~67ms) 목록이 한 구간으로 움직여 한 동작으로 읽힌다.
// 키보드를 올리는 메인 스레드 준비가 펼침과 겹쳐서 긴 탭의 녹화 프레임 간격이 최대 33~60ms 까지 벌어진다(앞당기기 전 17~20ms; 짧은 탭은 18~33ms, 기준 15~28ms).
// 도크가 먼저 자라면 목록이 따라오는 길(`onLayout` → `scrollToEnd`)이 2~3프레임 늦어 마지막 말풍선의 아랫줄이 가려졌다 돌아왔다(짧은 탭 3프레임·활동 줄과의 간격 −15pt) — 그래서 컴포저가
// 자라는 프레임마다 목록에게 직접 알린다(`dockFollow.ts`; 수리 뒤 간격 변화 0~3px). 위 표는 펼침과 키보드가 같은 때 시작한다는 전제로 쟀다 — 값(Buzz 스프링)은 owner 가 정한 그대로라 바꾸지 않았고,
// 긴 탭의 두 박자가 받아들일 만한지는 design-review·owner 의 판단이다(PR #4518).
//
// 감쇠비 0.92 의 자유 스프링은 0.063%(44pt 에서 0.03pt) 넘친다. 눈에는 안 보이지만 진행값이 1 을 넘으면 도구 줄이 제 높이보다 커지고 글 칸 양옆
// 여백이 음수가 된다 — 그래서 부르는 쪽이 `overshootClamping` 을 켠다(값이 1 을 처음 넘는 ≈245ms 에서 1 에 놓고 끝낸다. 대화 목록이 출렁일 길을
// 수학으로 닫는다).
//
// 이 스프링을 타는 것은 **펼침**과 **포커스를 잃어서(또는 앞당겨 편 누름이 포커스로 이어지지 않아서) 접히는 움직임**이다. 접힘을 스냅으로 두면 자판이 내려가기 시작하는 프레임에 알약이 44pt 한
// 번에 줄어 그 위 대화가 통째로 튄다(시뮬레이터 녹화에서 알약 윗면이 한 프레임에 58pt 움직였고 이웃 프레임은 22~41pt 였다). 포커스 없이 글이 비어서
// 접힐 때(포커스 없이 보냄·지움)는 **같은 프레임**이다 — 보낸 뒤 높이가 남던 결함(owner 10-24)을 애니메이션으로 가리지 않는다. 「동작 줄이기」에서는
// 어느 쪽도 이 스프링이 돌지 않고 즉시 바뀐다(사다리 D9, 「0 으로 만든다, 상태는 착지한다」). 다만 프레임별 알림도 없으니 펼침은 값을 바꾼 **직후** 목록에게 한 번 알린다 — 앱을 켜고 처음 누른
// 짧은 탭에서 이 한 번이 없으면 마지막 말풍선의 아랫줄이 1~8프레임 가려졌다(시뮬레이터: 알림이 없으면 8번 모두, 알리면 28번 중 2번 — 한가할 때 1번(68ms)·부하 속 1번(30ms)). 접힘은 알리지 않는다(녹화 6번에서 목록과 활동 줄의 간격 변화 ≤1px).
// =============================================================================

/** 입력창이 펼쳐지고 (포커스를 잃어서) 접힐 때의 스프링. 감쇠비 ≈ 0.92(bounce 0.08). `overshootClamping` 은 부르는 쪽이 켠다. */
export const COMPOSER_EXPAND_SPRING = {stiffness: 816, damping: 52.55, mass: 1} as const;

// =============================================================================
// 보낸 메시지의 등장 (#4383 → #4455) — 입력창 밑에서 쫀득하게 올라와 자리에 앉는다.
//
// 값은 Buzz 소스(Apache-2.0)의 것이다: `local_message_send_transition.dart`(300ms ·
// `Curves.easeOutCubic` · 시작 거리 = 자기 높이 × 1.5, 작성자 머리가 서는 행은 × 2.5 ·
// 오름만, 불투명도·크기는 그대로)와 `local_message_send_animation_provider.dart`(보낸 지 1초 안에
// 그려진 것만 움직인다). 목록은 입력창 위에서 끝나고 스크롤뷰가 자기 아래 가장자리에서 행을
// 자르므로(`ConversationLayout`), 자기 높이의 1.5배 아래에서 출발한 행은 가장자리 밑에서 보이지
// 않다가 솟아오른다 — 페이드를 따로 두지 않는다(#4383 의 0→1 페이드는 14pt 짜리 짧은 오름을
// 가리려던 것이었다).
//
// **이 300ms 는 사다리의 전용 칸이다** (planner 결정 2026-10-25, #4455). 사다리의 `standard` 240
// (상태 변화)과 `arrival` 500(합성 도착) 사이에 「보낸 메시지 등장」 칸 `send-arrive` 를 더했다
// (README §2.6 표). 근거: 기준 Buzz 의 300ms easeOutCubic, 텔레그램 iOS 기본값도 300ms, 그리고
// 탄력 있는 등장감 — 같은 곡선을 standard 240 에 얹으면 끝에 닿는 때가 ≈ 185ms 로 빨라져 등장감이
// 줄어든다. 웹 짝은 `--motion-send-arrive`(웹 `motion.ts` `SEND_ARRIVE_*`, #7006)로 값이 같다.
// `designSystem.test.ts`가 길이 · 곡선 · 높이 배수 · 시작 크기를 웹과 대조한다(README §6).
// `sendArrival.test.tsx`는 standard < 300 < arrival, 등장 < 자격 창 < 느린 전송 기준을 확인한다.
//
// ## 곡선인가 스프링인가 — 재서 골랐다 (이어지는 행 52pt × 1.5 = 78pt 기준. 머리 행 76pt × 2.5 =
// 190pt 는 넘침·속도가 2.4배)
//
//   후보                                  98% 에 닿는 때  넘침          눈에 남는 정지   최대 속도
//   A  Buzz easeOutCubic 300ms  (채택)    231ms           0            259ms           738pt/s
//   D  스프링 220ms · bounce .08          172ms           0.05pt       200ms           866pt/s
//      (Buzz 입력창 펼침의 값: k=816, c=52.6, ζ=.92)
//   E  스프링 300ms · bounce .20          179ms           1.2pt  1.5%  332ms           693pt/s
//      (k=439, c=33.5, ζ=.80)
//   F  스프링 k300 · c26 (ζ=.75)          197ms           2.2pt  2.8%  404ms           595pt/s
//      (텔레그램 iOS 세로 스프링 — 소스에서 디버그 스위치 뒤, 기본 아님. 머리 행 5.4pt)
//
// 고른 까닭. (1) 기준(Buzz)과 텔레그램 iOS 의 **기본값**이 둘 다 300ms 베지어다. (2) D 는 튀지
// 않는다 — 넘침 0.05pt 는 곡선과 구별되지 않고 70ms 빠를 뿐이라 「쫀득」을 더하지 못한다. (3) 눈에
// 보이게 튀는 E·F 는 1~5pt 넘치고 330~440ms 까지 혼자 움직인다. 목록 글라이드(UIKit ≈ 300ms)가
// 내려앉은 뒤에도 행이 출렁이는 것이고, 그것이 #4331·#4383 이 못 박은 「목록 출렁임 0」이다.
// 위 행의 하단과 겹치기도 한다. (4) 시간이 정해진 곡선이라 프레임 측정·녹화에서 끝나는 때가
// 결정적이다(스프링은 정지 문턱에 따라 끝이 달라진다). 사진 행(260pt × 1.5)에서도 최대 속도가
// 3.7kpt/s 로, 옛 180ms 곡선에 같은 배율을 주었을 때(9.4kpt/s)의 반 안쪽이다.
// 더 튀는 쪽이 필요하면 E 가 눈에 보이는 가장 작은 튐이다(수치는 위 표).
//
// 「동작 줄이기」면 움직이지 않고 처음부터 자리에 선다(사다리 D9, 「0 으로 만든다, 상태는 착지한다」).
// =============================================================================

/** 등장 길이. 사다리 전용 칸 `send-arrive` — Buzz `localMessageSendTransitionDuration`(위 설명). */
export const SEND_ARRIVE_MS = 300;

/** S-3. 반응 스프링의 진행률을 이 크기에서 원래 크기까지 옮긴다. */
export const SEND_BUBBLE_START_SCALE = 0.85;

/** 등장 곡선. Flutter `Curves.easeOutCubic` = `cubic-bezier(0.215, 0.61, 0.355, 1)` 그대로. */
export const SEND_ARRIVE_EASE = Easing.bezier(0.215, 0.61, 0.355, 1);

/**
 * 시작 위치가 자리보다 **아래**인 거리, 자기 높이의 배수. Buzz `localMessageSendTransitionStartOffset`.
 * 입력창이 바로 아래에 있으므로 「입력창 밑에서 올라온다」는 이 만큼의 오름이다. 크기·높이는
 * 건드리지 않는다 — 행 높이가 바뀌면 바닥 추적이 흔들린다(오름은 transform 이라 레이아웃 비용이 0).
 */
export const SEND_ARRIVE_RISE_FACTOR = 1.5;

/** 작성자 머리(아바타·이름 줄)가 서는 행의 배수. Buzz `…AvatarStartOffset`. 머리 행은 그만큼 키가 크다. */
export const SEND_ARRIVE_RISE_FACTOR_HEAD = 2.5;

/**
 * 자격 창. 보낸 지 이 시간 안에 그려진 메아리만 움직인다. Buzz
 * `_localMessageSendAnimationClaimWindow`. 늦게 그려진 내 메시지(방을 늦게 열었거나 복원된 전송)가
 * 방금 보낸 것처럼 보이면 안 된다. 기준은 마운트 시각이 아니라 **보낸 시각**(`createdAtMs`)이다.
 */
export const SEND_ARRIVE_WINDOW_MS = 1000;

/**
 * 확정본이 등장 도중에 와도 메아리를 자리에 두는 시간 = `SEND_ARRIVE_MS` + 이 값(ms) (#4455 H1, `sendArrival.ts`).
 * 네이티브 구동 애니메이션은 마운트보다 5~25ms 늦게 시작하고 마지막 프레임이 프레임 간격(≈17ms)에 걸려서 정확히
 * 300ms 에 끝나지 않는다. 이 여유가 끝난 뒤에야 서버 사본으로 바뀌므로, 바뀌는 순간 transform 은 이미 0 이다.
 */
export const SEND_ARRIVE_HOLD_SLACK_MS = 60;

/**
 * 첫 레이아웃 이벤트가 오기 전(한두 프레임)에 오프셋을 계산하는 **가정 높이**(pt). 목록의 어느
 * 행보다 크게 잡아, 높이를 재기 전에 행이 자리에 선 채 한 프레임 보이는 일이 없게 한다. 가림은
 * 스크롤뷰의 아래 가장자리가 한다. 재고 나면 실제 높이로 바뀐다.
 */
export const SEND_ARRIVE_UNMEASURED_HEIGHT = 1000;

// =============================================================================
// 층(layer)의 진입·퇴장 (#4457, planner 결정 4) — 설정 첫 장은 아래에서 올라오고, 안쪽 장은 오른쪽에서 밀려
// 들어온다.
//
// 값은 전부 **사다리 안**이다(README §2.6, 「이 목록 말고 사다리 밖 값을 늘리지 마라」). 새 값을 짓지 않고
// 그 자리에 맞는 칸을 골랐다. 곡선은 `EASE_OUT`(UI 진입·퇴장의 강한 ease-out — `ease-in` 은 보는 순간을 늦춘다).
//
//   모달 페이지(설정 첫 장)  올라옴 200 = `modal-open`   내려감 150 = `modal-close`   (사다리의 모달 한 쌍)
//   안쪽 장(스택 push)      밀려 들어옴 240 = `standard`   물러남 180 = `fast`         (상태 변화 → 작은 표면)
//   대화 · 스레드(#6150)    안쪽 장과 같은 두 값(`enter="push"`). 알림으로 들어올 때는 들어옴만 0 이다(`enterStill`).
//
// 「사라짐은 나타남보다 짧다」(사다리 비대칭 문단)가 두 쌍 모두에서 지켜진다. 안쪽 장은 화면 폭 전체를 가로지르는
// 이동이라 모달 쌍(200/150)보다 한 칸 길게 `standard`/`fast` 를 골랐다.
//
// 「동작 줄이기」면 움직이지 않고 처음부터 자리에 서고(진입), 누르면 바로 걷힌다(퇴장) — 사다리 D9(「0 으로
// 만든다, 상태는 착지한다」). 가장자리 밀기는 손가락을 따라가는 별개의 길이고(`nav/EdgeSwipeBack.tsx`) 이 값을 쓰지 않는다.
//
// **재지 않는 것**: 이 곡선들이 손에 어떻게 느껴지는지. 시험은 어떤 값으로 움직이라고 시켰는지·동작 줄이기에서
// 움직임이 0 인지를 재고, 감촉은 실기기에서만 본다(PR runtime-unverified).
// =============================================================================

/** 모달 페이지가 아래에서 올라오는 시간. 사다리 `modal-open`. */
export const LAYER_RISE_MS = 200;

/** 모달 페이지가 아래로 내려가는 시간. 사다리 `modal-close` — 사라짐이 나타남보다 짧다. */
export const LAYER_SINK_MS = 150;

/** 안쪽 장이 오른쪽에서 밀려 들어오는 시간. 사다리 `standard`. */
export const LAYER_PUSH_MS = 240;

/** 안쪽 장이 오른쪽으로 물러나는 시간. 사다리 `fast` — 사라짐이 나타남보다 짧다. */
export const LAYER_POP_MS = 180;

// =============================================================================
// 허들 칩 (#6423, 시안 19 U9-3 · U9-5) — 앱에서 처음으로 **일부러 넘치는** 스프링.
//
// 이 파일의 다른 스프링은 전부 감쇠비 1(임계감쇠) 이고 시험이 0.99 이상을 잰다. 헤드폰이 묶음에서 말랑하게
// 빠져나오는 장면은 미세한 오버슈트가 있는 탄성 곡선(정할 것 25, 2026-12-03 확정)을 쓴다:
//
//   360 / 26 / 1 → 감쇠비 26 / (2·√360) ≈ 0.685, 넘침 약 5%, 첫 꼭대기 약 230ms 뒤, 98% 에 약 325ms.
//   80ms 부풂 + 약 325ms = 합쳐 약 405ms.
//
// 그래서 `overshootClamping` 을 **켜지 않는다**(켜면 넘침이 사라져 이 값이 있을 이유가 없다). 시험이 감쇠비가
// 0.6~0.75 안인지, 클램프가 꺼져 있는지 잰다(`huddleChip.test.tsx`). 다른 곳에서 이 이름을 가져다 쓰지 않는다.
// 넘침이 맞는 자리는 이 칩과 ADR-0179 증보 2026-12-10 O2 의 닫힌 목록(반응 — 아래 「반응 움직임」)뿐이다. 반응은 이 값이 아니라
// `REACTION_SPRING` 을 쓴다.
// =============================================================================

/** 칩이 묶음에서 빠져나오는 스프링. 감쇠비 ≈ 0.685(일부러 넘침). */
export const HUDDLE_CHIP_SPRING = {stiffness: 360, damping: 26, mass: 1} as const;

/** 스프링 앞의 부풂 — 누른 칸이 살짝 커진다. */
export const HUDDLE_CHIP_SWELL_MS = 80;

/** 부풂의 크기(배). 시안 ① 「80ms 동안 헤드폰 칸이 살짝 부풀며」. */
export const HUDDLE_CHIP_SWELL_SCALE = 1.08;

/** 나가거나 허들이 끝났을 때 칩이 묶음으로 돌아가는 시간. 사라짐은 나타남(≈405)보다 짧다. 곡선은 `EASE_OUT`. */
export const HUDDLE_CHIP_RETURN_MS = 300;

/** 「동작 줄이기」 — 움직임 없이 칩 안쪽 내용만 150ms 겹쳐 바뀐다(유리 조상에는 불투명도를 걸지 않는다). */
export const HUDDLE_CHIP_REDUCED_MS = 150;

// =============================================================================
// 「시키기」 층과 코메토 (#8126, 확정 시안 ask-cometto B — ADR-0179 증보 2026-12-25). 길이는 시안의 원본에 적힌 값이다.
//
// 넘치는 것은 코메토의 몸 하나다: 하단 줄에서 뛰어나와 자리에 앉을 때, 답이 와서 자리를 옮길 때 한 번씩. 값은 허들 칩과 같지만 이름은 따로다 —
// 한쪽을 고쳐도 다른 쪽이 따라 움직이지 않는다. 말풍선 · 카드 · 입력칸은 넘치지 않는다(`EASE_OUT`).
// 「동작 줄이기」면 아무것도 옮겨 다니지 않고 `ASK_REDUCED_MS` 동안 나타나고 사라지기만 한다.
// =============================================================================

/** 코메토가 자리를 옮기는 스프링. 감쇠비 ≈ 0.685(일부러 한 번 넘침). */
export const COMETTO_SPRING = {stiffness: 360, damping: 26, mass: 1} as const;
/** 닫을 때 하단 줄로 돌아가는 길이와 곡선. 층이 걷히는 길이도 이것이다. */
export const COMETTO_RETURN_MS = 240;
export const COMETTO_RETURN_EASE = Easing.bezier(0.4, 0, 0.2, 1);
/** 톡톡에서 굴리기로 바꿀 때의 폴짝: 길이와 높이(그림 칸의 몫). 그림은 꼭대기에서 바뀐다. */
export const COMETTO_HOP_MS = 260;
export const COMETTO_HOP_RISE = 0.07;
/** 입력칸이 올라오는 길이 · 거리 · 나타나는 길이. */
export const ASK_BOX_MS = 260;
export const ASK_BOX_RISE = 34;
export const ASK_BOX_FADE_MS = 160;
/**
 * 머리 알약: 코메토가 자리에 닿아 한 번 넘친 뒤에 나타난다(코메토는 약 230ms 에 가장 높다). 넘치지 않는 스프링이고, 자리의 90% 에서(약 240ms) 나타나기
 * 시작해 98.5% 에서(약 390ms) 다 보인다.
 *
 * 길이로 도는 움직임(`timing`)이 아닌 까닭: 첫 그림에서 화면이 멈칫하면 네이티브의 스프링은 64ms 만 나아가고 길이로 도는 것은 멈춘 만큼 건너뛴다. 그러면
 * 코메토가 닿기 전에 이름이 떠 있다. 같은 시계로 돌아야 순서가 지켜진다.
 */
export const ASK_TAG_SPRING = {stiffness: 256, damping: 32, mass: 1} as const;
export const ASK_TAG_SEEN = [0.9, 0.985] as const;
/** 내 말이 입력칸에서 올라오는 길이 · 새 답이 나타나는 길이와 늦춤과 거리 · 있던 글이 새 자리로 옮기는 길이. */
export const ASK_SAID_MS = 440;
export const ASK_ANSWER_MS = 260;
export const ASK_ANSWER_DELAY_MS = 150;
export const ASK_ANSWER_RISE = 14;
export const ASK_SHIFT_MS = 300;
/** 복사하지 않은 연결 코드를 두고 닫으려 할 때 카드가 한 번 흔들린다: 길이와 가로 자리(pt). */
export const ASK_SHAKE_MS = 340;
export const ASK_SHAKE_X = [0, -7, 6, -4, 3, 0] as const;
/** 「동작 줄이기」에서 나타나고 사라지는 길이. */
export const ASK_REDUCED_MS = 120;

// ---- 다른 에이전트의 얼굴 판 (#8126, 확정 시안 ask-other 「얼굴에 숨」) ----------------------
// 되풀이하는 것은 셋이다: 숨 · 둘레를 도는 빛 · 뒤로 번지는 빛. 모두 옮기기 · 키우기 · 돌리기 · 투명도라 네이티브가 돌린다.

/** 숨 한 번: 쉴 때 · 일할 때 · 아직 받지 않았을 때. 판의 키에 대한 오르는 몫과 부푸는 몫. */
export const PLATE_BREATH_MS = {rest: 3400, work: 2600, late: 5200} as const;
export const PLATE_BREATH = {rise: 0.04, swell: 0.012} as const;
/** 뒤로 번지는 빛의 숨: 가장 클 때와 가장 옅을 때. */
export const PLATE_HAZE_BREATH = {swell: 1.09, least: 0.74} as const;
/** 빛이 둘레를 한 바퀴 도는 길이. */
export const PLATE_TURN_MS = 2100;
/** 빛이 켜지고 꺼지는 길이 · 답이 와서 번쩍 퍼지는 길이. */
export const PLATE_LIGHT_MS = 300;
export const PLATE_FLASH_MS = 1400;
/** 글을 치는 동안 입력칸 쪽으로 기울어 있는 시간(마지막 글자에서) · 기우는 각도와 거리. */
export const PLATE_LEAN_HOLD_MS = 1300;
export const PLATE_LEAN = {deg: 20, y: 5} as const;

/**
 * 판이 한 번 하는 움직임. 시안의 글쇠 값 그대로다(112 판에서의 pt — 작은 판은 그만큼 줄인다).
 *   push   보낼 때: 글쇠처럼 눌렸다가 튀어 오른다
 *   cheer  답이 왔을 때: 폴짝 뛰며 갸웃한다
 *   nod    글자 하나마다 살짝
 *   land   고른 얼굴이 내려앉는 무게
 */
export const PLATE_BEATS = {
  push: {ms: 560, at: [0, 0.26, 0.56, 0.82, 1], y: [0, 3, -15, 2, 0], sx: [1, 1.02, 0.985, 1, 1], sy: [1, 0.97, 1.02, 1, 1], deg: [0, 0, 0, 0, 0]},
  cheer: {ms: 820, at: [0, 0.14, 0.36, 0.6, 0.78, 1], y: [0, 4, -20, 0, -6, 0], sx: [1, 1.04, 1, 1, 1, 1], sy: [1, 0.95, 1, 1, 1, 1], deg: [0, 0, -5, 4, -2, 0]},
  nod: {ms: 170, at: [0, 0.4, 1], y: [0, 2.4, 0], sx: [1, 1, 1], sy: [1, 1, 1], deg: [0, 0, 0]},
  land: {ms: 380, at: [0, 0.36, 1], y: [0, 6, 0], sx: [1, 1.03, 1], sy: [1, 0.95, 1], deg: [0, 0, 0]},
} as const;
/** 새로 고른 얼굴이 들어오는 자리와 늦춤 · 있던 얼굴이 비켜나는 자리와 길이. */
export const SEAT_ENTER = {x: 58, y: -46, deg: 14, scale: 0.66, delayMs: 90, fadeMs: 125} as const;
export const SEAT_LEAVE = {x: -74, y: -10, deg: -10, scale: 0.6, ms: 230} as const;
export const SEAT_LAND_DELAY_MS = 300;
/** 고르는 줄: 일하는 얼굴의 테두리가 숨 쉬는 길이와 가장 짙을 때 · 옅을 때, 쉬는 까닭이 펼쳐져 있는 시간. */
export const WHO_RING_MS = 1400;
export const WHO_RING_OPACITY = [0.55, 0.12] as const;
export const WHO_WHY_MS = 2600;

// ---- 하단 줄에서 고개 내밀기 (#8126, 확정 시안 ask-cometto 「고개 내밀기」 · ask-other 「그 얼굴」) ---------
/** 솟을 때의 거리와 크기(스프링은 `COMETTO_SPRING`) · 내려갈 때의 길이와 거리. */
export const PEEK_RISE = {y: 24, scale: 0.86} as const;
export const PEEK_SINK_MS = 260;
/** 일하는 동안 좌우로 한 번 흔들리는 길이와 각도 · 오른쪽 끝에서 떠오르는 만큼 · 흔들리기 시작하고 똑바로 서는 길이. */
export const PEEK_SWAY_MS = 2700;
export const PEEK_SWAY_DEG = 6;
export const PEEK_SWAY_RISE = 2;
export const PEEK_TILT_MS = 260;
/** 답이 오면: 반기기 한 번의 길이 · 몇 번 · 점이 서는 때 · 내려가기 시작하는 때. */
export const PEEK_HELLO_MS = 720;
export const PEEK_HELLO_TIMES = 3;
export const PEEK_DOT_MS = 1300;
export const PEEK_GREET_MS = 2250;
/** 하단 줄에서 계속 움직이는 가장 긴 시간. 오래 걸리는 일이면 그 뒤로는 고개를 내민 채 서 있다. */
export const PEEK_BUSY_MS = 60_000;

// =============================================================================
// 1:1에서 하는 일을 맨 아래 줄 하나가 말할 때 (#8126, 확정 시안 「일하는 코메토」의 대화). 사다리의 「보통」 240이고 곡선은 `EASE_OUT` 이다.
// 여는 쪽은 움직이지 않는다: 답과 같은 커밋에 서야 읽던 글이 한 번만 옮는다. 「동작 줄이기」면 접는 쪽도 바로다.
// =============================================================================

/** 일이 시작되면 부른 글 아래 줄의 칸이 접히는 시간. */
export const REQUEST_SLOT_FOLD_MS = 240;
/** 마지막 모습까지 마친 하는 일 줄이 접히는 시간. */
export const WORKING_ROW_FOLD_MS = 240;

// =============================================================================
// 대화 「작성 중」 띠 (#6149, 시안 1 P1) — 짧은 세로 이동만, 불투명도 애니메이션 0건.
//
// 올려 읽는 중 띠 바탕이 `GlassSurface`(iOS 26 `GlassView`)이므로 조상에 알파를 걸지 않는다
// (`glass.tsx`). 사다리 `modal-close`/`TAB_FADE_MS`(150ms) · `EASE_OUT` 으로 `translateY` 만
// 짧게 올라와 앉고, 「동작 줄이기」에서는 애니메이션 없이 바로 선다.
// =============================================================================

/** 「작성 중」 띠가 서는 짧은 이동 시간(ms). */
export const TYPING_BAND_ENTER_MS = 150;

/** 「작성 중」 띠가 올라오는 짧은 거리(pt). */
export const TYPING_BAND_ENTER_OFFSET = 8;

// =============================================================================
// 이모티콘 추천 줄 (#8110, 시안 「치는 동안 뜨는 이모티콘」). 입력창 바로 위에 떠서 짧게 올라오고 내려간다 — 자리를 먹지 않으므로 입력창과 대화는
// 움직이지 않는다. 길이는 사다리의 칸(`modal-close` 150 · 「즉시」 120), 곡선은 `EASE_OUT`. 「동작 줄이기」면 움직임 없이 서고 걷힌다.
// =============================================================================

export const SUGGEST_ROW_ENTER_MS = 150;
/** 저절로 질 때만 돈다. 사람이 닫으면(고르기 · 끄기 · 쓸어내리기) 바로 걷힌다. */
export const SUGGEST_ROW_LEAVE_MS = 120;
/** 줄이 올라오고 내려가는 거리(pt). */
export const SUGGEST_ROW_OFFSET = 8;
/** 꾹 눌러 크게 보는 카드가 커지는 시간과 시작 배율. */
export const SUGGEST_PEEK_MS = 150;
export const SUGGEST_PEEK_START_SCALE = 0.86;

// =============================================================================
// 보내기 표시 (#6838, 보내기 시안 12-10 3판 「움직임」). 자리도 줄 높이도 움직이지 않고 불투명도만 바뀐다. 곡선은 `EASE_OUT`.
// 길이는 오르트 구름 사다리의 칸이다: 「빠름」 180 · 「보통」 240 · 「즉시」 120(웹 `motion.css` 와 같은 수).
// 「동작 줄이기」면 바뀜은 0ms이고 점 셋은 가만히 서 있다(사다리 D9 — 상태는 그대로 바뀐다).
// =============================================================================

/** 시계 · 점이 나타나는 시간(사다리 「빠름」). */
export const SEND_MARK_APPEAR_MS = 180;
/** S-3. 앞 말풍선의 보낸 쪽 아래 모서리도 같은 fast 박자다. */
export const SEND_CORNER_MS = SEND_MARK_APPEAR_MS;
/** 보내지거나 실패로 바뀔 때 시계 · 점이 사라지는 시간(사다리 「빠름」 — 사라짐은 나타남보다 길지 않다). */
export const SEND_MARK_LEAVE_MS = 180;
/** 실패로 바뀔 때 아이콘 둘이 나타나는 시간(사다리 「보통」 — 상태 변화). */
export const SEND_FAIL_APPEAR_MS = 240;
/** 내 말풍선의 보내기 상태가 바뀔 때 채움 전환. */
export const SEND_BUBBLE_TONE_MS = 240;
/** 점 셋이 차오르는 한 바퀴(「답하는 중」 점과 같은 1.2초). 셋이 다 차면 처음으로. */
export const SEND_DOTS_CYCLE_MS = 1200;
/** 다음 점이 켜지기까지(한 바퀴 ÷ 3). */
export const SEND_DOT_STEP_MS = SEND_DOTS_CYCLE_MS / 3;
/** 한 점이 켜지는 시간(사다리 「즉시」). */
export const SEND_DOT_FILL_MS = 120;

// =============================================================================
// 반응 움직임 (#6738, ADR-0179 증보 2026-12-10 O1 ~ O4) — 값과 이름만. 칩 · 시트 화면은 뒤 칸이 이 이름을 쓴다.
//
// 웹 짝이 있는 값이다: 스프링 · 길이(웹 사다리 칸) · 모양 · 어긋남 값 모두 웹 `clients/web/src/design/motion.ts` ·
// `motion.css` 와 바이트로 같고 `__tests__/designSystem.test.ts` 「움직임 — 반응 값의 웹 짝」이 대조한다(README §6 「폰에 값을 더할 때」).
//
// 넘침이 이 값의 목적이다: 반응 스프링은 감쇠비 ≈ 0.517 로 60% → 100% 에서 약 106%(첫 꼭대기 약 122ms) 넘친다. 그래서
// `overshootClamping` 을 **끈 채로** 값에 적어 둔다(스프레드하면 꺼진 채 들어간다). 넘침 상한은 칩 +6% · 이모지 +22%(O2).
// 박자는 시안이 본이다: 스프링은 `REACTION_SPRING` + `REACTION_SPRING_REST`(웹 240ms 창과 같은 때에 끝남), 모양은 `REACTION_SHAPE_EASING`
// 을 움직임 전체에. 두 표면의 꼭대기 시각 · 넘침 · 끝나는 때가 한 프레임(16ms) 안인지 `__tests__/designSystem.test.ts` 가 잰다.
// 쓰는 자리는 R-1 첫 칩 · R-8 ✅ · R-9 큰 이모지뿐이다. 「동작 줄이기」에서는 돌지 않고 자리에 선다(D9).
//
// 길이는 웹 사다리의 칸(120 · 180 · 240)과 같은 수이고 새 칸이 아니다. 어긋남 값(15 · 40 · 60 · 80 · 1000)은 길이가 아니다.
// =============================================================================

/** 반응 스프링(O1). 강성 900 · 감쇠 31 · 질량 1 — 감쇠비 31 / (2·√900) ≈ 0.517. 일부러 넘친다. */
export const REACTION_SPRING = {stiffness: 900, damping: 31, mass: 1, overshootClamping: false} as const;

/**
 * 반응 스프링이 「끝났다」고 알리는 문턱 — 웹이 스프링을 자르는 240ms 창(사다리 standard)과 같은 때에 끝나게 한다.
 * **진행값 0 → 1 에 걸고 크기는 `interpolate` 로 만든다**(문턱은 그 진행값의 단위다 — 크기 0.6 → 1 에 바로 걸면 출발 크기마다 끝나는 때가 달라진다).
 * 기본값(0.001)이면 눈에 안 보이는 꼬리를 약 600ms 까지 기다린다. 첫 골(약 245ms)에서 진행값은 끝값의 2.2% 안이고 속도가 0 을 지나므로,
 * 속도 0.4/s · 거리 0.025 안이면 약 229ms 부터 줄곧 조건이 참이라 그 뒤 첫 프레임에 끝값으로 선다(60Hz 229 ~ 245ms · 120Hz 229 ~ 237ms — 240 ± 16ms, 시험이 잰다).
 * 속도 문턱이 0.25 이면 조건이 234 ~ 261ms 에만 참이어서 프레임 하나를 놓치면 끝이 330ms 쯤으로 밀린다. 되튐 속도의 최댓값(약 0.364)보다 10% 위인 0.4 로 둔다.
 * 꼭대기(약 122ms)에서는 속도가 0 이어도 거리가 0.15 라 멈추지 않는다.
 */
export const REACTION_SPRING_REST = {restDisplacementThreshold: 0.025, restSpeedThreshold: 0.4} as const;

/**
 * 스프링이 아닌 모양(이모지 튐 · 시트 누름)의 가감속 — 웹 사다리 `--motion-ease-standard` 와 같은 점이다.
 * 시안처럼 **움직임 전체**에 건다: `Animated.timing(진행값, {duration, easing: REACTION_SHAPE_EASING})` 에
 * `interpolate(REACTION_EMOJI_BUMP)` 처럼 모양 표를 붙인다. 그래서 모양의 지점은 시간의 비율이 아니라 가감속을 지난 진행값의 자리다
 * (이모지 튐 122% 는 약 24ms, 시트 누름 120% 는 약 38ms). 웹은 같은 진행값을 표본으로 뜬 키프레임이다.
 */
export const REACTION_SHAPE_BEZIER = [0.25, 1, 0.5, 1] as const;
export const REACTION_SHAPE_EASING = Easing.bezier(...REACTION_SHAPE_BEZIER);

/** 칩 튀어 나옴(R-1) · ✅ 앉음(R-8)이 출발하는 크기. 웹 `REACTION_POP_FROM`. */
export const REACTION_POP_FROM = 0.6;

/** 큰 이모지 튐(R-9)이 출발하는 크기. 웹 `BIG_EMOJI_POP_FROM`. */
export const BIG_EMOJI_POP_FROM = 0.7;

/** 튀어 나온 칩의 불투명도 0 → 1(R-1). 웹 사다리 instant 칸. */
export const REACTION_POP_FADE_MS = 120;

/** 칩 사라짐 100% · 1 → 90% · 0(R-3), 👀 빠짐 100% · 1 → 60% · 0(R-8). 웹 사다리 instant 칸. */
export const REACTION_LEAVE_MS = 120;

/** 칩 조용히 뜸 90% · 0 → 100% · 1(R-4). 웹 사다리 fast 칸. */
export const REACTION_ARRIVE_MS = 180;

/** 숫자 한 칸 넘어감(R-2 · R-3 · R-4, O3) — 자기 높이만큼 · 불투명도. 웹 사다리 fast 칸. 여러 칸을 굴리지 않는다. */
export const REACTION_COUNT_MS = 180;

/** 이모지 튐(R-2). 웹 사다리 standard 칸. 모양은 `REACTION_EMOJI_BUMP`. */
export const REACTION_EMOJI_BUMP_MS = 240;

/** 시트의 빠른 반응 하나가 8pt 아래에서 올라오며 뜸(R-6, 하나마다). 웹 사다리 fast 칸. */
export const REACTION_SHEET_ITEM_MS = 180;

/** 시트의 빠른 반응이 올라오는 거리(pt, R-6). */
export const REACTION_SHEET_ITEM_RISE = 8;

/** 시트에서 누른 이모지(R-6). 웹 사다리 standard 칸. 모양은 `REACTION_SHEET_EMOJI_PRESS`. */
export const REACTION_SHEET_EMOJI_PRESS_MS = 240;

/** 칩 조용히 뜸이 출발하는 크기 · 사라짐이 끝나는 크기(R-4 · R-3). */
export const REACTION_SETTLE_SCALE = 0.9;

/** 👀가 빠지며 줄어드는 크기(R-8). */
export const REACTION_EMOJI_OUT_SCALE = 0.6;

/** 이모지 튐의 모양(R-2): 진행값 0 · 0.35 · 0.7 · 1 에서 크기 100% · 122% · 97% · 100%. 진행값은 `REACTION_SHAPE_EASING` 을 지난 값이다
 * (가감속은 움직임 전체에 — 꼭대기 약 24ms). 웹 `REACTION_EMOJI_BUMP_SHAPE` 와 같은 값이고, 웹 표본 키프레임과의 박자는 짝 시험이 시각으로 잰다. */
export const REACTION_EMOJI_BUMP = {inputRange: [0, 0.35, 0.7, 1], outputRange: [1, 1.22, 0.97, 1]} as const;

/** 시트에서 누른 이모지의 모양(R-6): 진행값 0 · 0.5 · 1 에서 크기 100% · 120% · 100%(가감속은 움직임 전체에 — 120% 가 약 38ms). 웹 짝 없음(시트는 폰 전용). */
export const REACTION_SHEET_EMOJI_PRESS = {inputRange: [0, 0.5, 1], outputRange: [1, 1.2, 1]} as const;

/** 차례 간격 — 시트의 빠른 반응 여섯(R-6). 길이가 아니다. */
export const REACTION_SHEET_STAGGER_MS = 15;

/** 차례 간격 — 동시에 움직이는 반응 칩 셋(R-4). 길이가 아니다. */
export const REACTION_CHIP_STAGGER_MS = 40;

/** 늦춤 — 👀가 빠지기 시작하고 ✅가 앉기까지(R-8) · 시트가 뜨기 시작하고 첫 이모지까지(R-6). 길이가 아니다. */
export const REACTION_FOLLOW_DELAY_MS = 60;

/** 늦춤 — 시트의 이모지를 누르고 시트가 내려가기까지(R-6) · 큰 이모지 튐의 시작(R-9). 길이가 아니다. */
export const REACTION_PAUSE_DELAY_MS = 80;

/** 「방금」의 창 — 변화가 생긴 지 이 안에 그려진 것만 움직인다. `SEND_ARRIVE_WINDOW_MS` 와 같은 값이다. */
export const REACTION_RECENT_WINDOW_MS = 1000;

// =============================================================================
// 폰 첫 화면의 장면 (#8126, owner 확정 시안 「하늘 가득」 · ADR-0193 증보 2026-12-25). 온보딩의 늘 도는 움직임(ADR-0159의 예외)이다.
//
// 빠르기와 박자는 웹의 같은 장면에서 왔다: 위성은 웹 `skyStage.ts`, 숨 · 눈 · 깜박임은 웹 `perchMotion.ts`. 웹은 몸을 부위마다 휘지만 폰은
// 몸 한 장이라, 몸은 숨 하나로만 움직인다. 모두 옮기기 · 키우기 · 투명도이고 네이티브가 돌린다. 「동작 줄이기」 · 앱이 뒤에 있을 때 · 카메라가
// 덮은 동안에는 아무것도 돌지 않는다.
// =============================================================================

/** 그림이 모두 준비된 뒤 장면이 켤 때의 한 색 바탕 위로 고르게 차오르는 길이. 불투명도뿐이라 「동작 줄이기」에서도 같다. */
export const ENTRY_APPEAR_MS = 200;
/** 위성이 고리를 한 바퀴 도는 길이. */
export const ENTRY_MOON_MS = 179_400;
/** 큰 별이 한 번 밝아졌다 어두워지는 길이. 별마다 다섯 가운데 하나라 함께 깜박이지 않는다. */
export const ENTRY_STAR_MS = [11_424, 8_727, 7_060, 5_928, 5_108] as const;
/** 별의 밝기: 가운데와 오르내리는 폭. */
export const ENTRY_STAR_GLOW = {middle: 0.62, swing: 0.38} as const;
/** 숨 한 번의 길이 · 들이쉬는 몫과 내쉬기를 마치는 자리(나머지는 멈춤) · 앉은 자리 위로 커지는 몫(머리끝에서 약 1.7pt). */
export const ENTRY_BREATH_MS = 4_200;
export const ENTRY_BREATH = {inhaled: 0.4, exhaled: 0.9, swell: 0.0088} as const;
/** 눈: 한곳을 보는 시간 · 옮기는 시간. 보는 곳은 얼굴 창에 대한 비율이고 앞의 것일수록 자주 고른다. */
export const ENTRY_LOOK_MS = {hold: [1_400, 4_200], move: 110} as const;
export const ENTRY_LOOKS = [
  [0, 0],
  [0.03, 0.02],
  [-0.045, 0.01],
  [0.022, -0.012],
  [-0.03, -0.04],
  [0.008, 0.034],
] as const;
/** 깜박임: 사이의 시간 · 감고(빠르게) 뜨는(느리게) 시간 · 감은 눈의 남은 높이 · 이어서 한 번 더 깜박일 몫과 그 사이. */
export const ENTRY_BLINK_MS = {gap: [2_100, 7_400], shut: 70, open: 110, again: 120} as const;
export const ENTRY_BLINK = {shut: 0.06, again: 0.16} as const;
/** 표정이 바뀔 때 새 눈이 나타나는 길이(웹 `--motion-instant`). */
export const ENTRY_EYES_MS = 120;
