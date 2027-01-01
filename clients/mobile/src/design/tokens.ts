// =============================================================================
// The v0 shell's visual constants.
//
// These are not a new palette. They are the values `ConnectScreen` already shipped
// with in goal RN-C2, lifted out of that one file so the four screens this batch
// adds cannot each invent a slightly different grey. Nothing here is a guess about
// what the product should look like — that conversation belongs with owner and the
// design-taste skills, neither of which has an RN dialect yet.
//
// Two values below are NOT taste, they are constraints, and they are the reason
// this file exists rather than a handful of inline hex strings:
//
//   TOUCH_TARGET   44. The iOS HIG minimum, and the number every row, tab and
//                  button in this batch is measured against. A 32px row looks
//                  right in a screenshot and is missed by a thumb.
//   SAFE_GUTTER    the horizontal padding every screen shares, so that nothing
//                  in this app can produce a horizontal scroll — a list whose
//                  rows are 16px inset on one side and 24px on the other is how
//                  that starts.
// =============================================================================

import {
  contrast,
  fromOklch,
  mixOklab,
  normalizeHex,
  toOklch,
} from '@momo/core/design/color';
import {CONTROL_LOOK} from '@momo/core/design/controlLook';
import {ELEVATION, GLASS_FALLBACK_OPACITY} from '@momo/core/design/themes';
import {DEFAULT_THEME_ID, ds2Roles, type Mode, type ThemeModeTokens} from './ds2Tokens';
import type {ThemeRef} from '@momo/core/design/themeResolve';
import {isThemeId} from '@momo/core/design/themes';
import {phoneThemeMode} from './themeCatalog';
import type {SignalValues} from '@momo/core/design/signal';
import {
  BACKDROP_SCRIM_ALPHA,
  FIT_MARGIN,
  NON_TEXT_MIN_ON_BACKDROP,
  TEXT_MIN_ON_BACKDROP,
  blend,
  fitForeground,
  scrimColor,
  worstCaseBackdrops,
  minimumScrimAlpha,
  INK_MIN_ON_BACKDROP,
} from '@momo/core/design/scrim';

/** iOS HIG minimum tappable edge, in points. Not negotiable per-screen. */
export const TOUCH_TARGET = 44;

/**
 * 눌림 · 잠김 흐림. 화면마다 `opacity` 숫자를 적지 않고 이름으로 쓴다 (#6022).
 * 눌림 0.6 은 누르는 동안 몸통을 옅게 하는 값, 잠김 0.55 는 `sheetParts` 의
 * `rowDisabled` 와 같은 값(시험이 묶는다). 다른 흐림 값(0.85 · 0.8 · 0.5 …)은 아직
 * 화면마다 따로이고 `designSystemResidue.test.ts` 의 잔량 표에 남아 있다.
 */
export const PRESSED_OPACITY = 0.6;
export const DISABLED_OPACITY = 0.55;
/** 위험 채움과 낱말을 바탕에 합성한 뒤에도 대비 3:1을 지킨다. */
export const DANGER_DISABLED_OPACITY = 0.7;

/** Shared horizontal inset. One number, so no two surfaces disagree. */
export const SAFE_GUTTER = 16;

/**
 * 컴포저 첨부 트레이가 차지할 수 있는 최대 높이.
 *
 * 웹의 같은 첨부 트레이 측정 `--spacing-tray-max`와 240으로 짝을 이룬다. 행 수를
 * `TOUCH_TARGET`에서 곱해 얻은 값이 아니라, 컴포저가 대화를 먹지 않게 제한하고
 * 초과분을 스크롤로 알리는 두 표면의 공용 상한이다 (#1703).
 */
export const ATTACHMENT_TRAY_MAX_HEIGHT = 240;

/**
 * 첨부의 Buzz 식 이미지 측정 (#3820). 웹 `--spacing-inline-image-*` 와 같은 뜻의 짝이되
 * 폰 폭에 맞춰 줄였다: 한 장은 폭 280 · 높이 320 안에서 비율을 지키고, 격자 타일은
 * 정사각(둘 이상 136, 5장부터 88)이다. 칩 썸네일은 웹 `--spacing-tray-thumb`(64)와
 * 같은 값이다.
 */
export const ATTACHMENT_INLINE_IMAGE = {
  maxWidth: 280,
  maxHeight: 320,
  tile: 136,
  tileSmall: 88,
  /** A-2 격자 마지막 칸의 남은 사진 수. */
  moreCount: {fontSize: 18},
} as const;
export const ATTACHMENT_CHIP_THUMB = 64;

/**
 * 콘텐츠 상자 한 변을 `TOUCH_TARGET` 으로 채우는 `hitSlop` 값 (감사 M-14).
 *
 * ## 왜 함수인가 — 6·6·4·4 가 어떻게 29pt 가 되었나
 *
 * 이 앱의 누를 것들은 두 규율 중 하나를 따르고 있었다. 큰 것은 `minHeight:
 * TOUCH_TARGET` 을 깔고 앉고(시트·버튼), 작은 것은 「높이를 올리면 줄이 두꺼워
 * 진다」는 이유로 `hitSlop` 으로 44 를 만든다(반응 칩·코드 복사). 후자가 옳은
 * 거래인데, 슬롭 숫자를 **손으로 적어 놓아서** 그 산수를 아무도 다시 확인하지
 * 않았다: `↳ 답글`(12pt 한 줄 ≈ 17pt)에 위아래 6 을 얹으면 29pt 다. 44 가 아니다.
 * 감사가 넷을 셌다 — 답글 표식 29 · 스레드 롤업 29 · 행 오류 닫기 33 · 반응 칩은
 * 세로만 44 이고 가로 미보증.
 *
 * 그래서 슬롭은 이제 **콘텐츠 크기에서 도출된다.** 호출부는 자기 상자의 변 길이를
 * 말하고 44 는 이 함수가 진다. 산수가 한 자리에 있으면 `TOUCH_TARGET` 이 바뀌어도
 * 같이 움직이고, 무엇보다 **테스트가 셀 수 있다** —
 * `__tests__/conversationHygiene.test.tsx` 가 실제 렌더 트리에서 슬롭을 읽어
 * 상자와 더한다.
 *
 * 올림인 이유: 17 은 홀수라 (44−17)/2 = 13.5 다. 반으로 나눈 실수를 그대로 쓰면
 * 두 변의 합이 44 에 1pt 못 미치는 반올림이 어디선가 일어난다. 넘치는 쪽으로 1pt
 * 트는 비용은 0 이고, 모자라는 쪽의 비용은 손가락이 옆 메시지를 누르는 것이다.
 */
export function slopTo(size: number): number {
  return Math.max(0, Math.ceil((TOUCH_TARGET - size) / 2));
}

// =============================================================================
// 팔레트 — 두 스킴, 하나의 역할표, 원천은 core (ADR-0189 D5, DS2-2 #2714).
//
// 이 파일은 한때 웹 `tokens.css`(ADR-0174 여명 값)를 역할로 **번역한** 두 상수를
// 들었고, `paletteContrast.test.ts`가 그 CSS를 읽어 바이트로 맞췄다. 디자인 시스템
// 2.0에서 원천이 core 한 곳으로 모였다(`packages/momo-core/src/design/themes.ts`).
// 이제 두 팔레트는 손으로 적은 값이 아니라 core 표 **새벽하늘**(`dawnsky`, 기본
// 테마)의 두 모드에서 만들어진다. 웹을 거치지 않는다.
//
// ## 역할 대응
//
// 폰의 역할 이름은 그대로 두고(30개 파일의 `buildStyles`가 이 이름을 읽는다), 값의
// 출처만 core 역할로 바꾼다. 대응표는 `DS2_ROLE_MAP`에 **값으로** 있고, 시험이 같은
// 표를 읽어 core와 대조한다:
//
//   bg ← canvas-mid        surface ← surface          surfacePressed ← surface-pressed
//   border ← line          text ← ink                 textMuted ← ink-muted
//   textFaint ← line-strong
//   accent ← signal        accentText ← signal-text   accentSurface ← signal-soft
//   onAccent ← on-signal   agent ← agent              agentSurface ← agent-soft
//   warn ← warn            warnSurface ← warn-soft    danger ← danger
//   dangerSurface ← danger-soft                       dangerFill ← danger-fill
//   onDangerFill ← on-danger-fill                     ok ← ok     okSurface ← ok-soft
//   canvasTop/canvasBottom ← canvas-top/-bottom       surfaceMuted ← surface-muted
//   sheet ← sheet   icon ← icon   primary ← primary   onPrimary ← on-primary
//   glass ← glass   scrim ← scrim
//
// `accent`가 `signal`을 받는 것은 ADR-0189 D6의 이행 규칙 그대로다: 하나의
// `--accent`가 주 행동과 신호를 겸하던 것을 둘로 나누고, 이행 중에는 `accent`를
// `signal`의 별칭으로 둔다. 주 행동은 새 역할 `primary`(잉크)다.
//
// ## core에 짝이 없는 역할은 관계로 푼다 (발명 금지)
//
// `accentPressed`·`accentSurfaceStrong`·`warnBorder`·`dangerBorder`·`okBorder`·
// `dangerText`·`onWarn`은 core 표에 없다. 값을 손으로 고르지 않고 아래
// `derive*` 함수가 표의 값에서 계산한다 — 테마를 바꾸면 같이 움직인다:
//
//   accentPressed        signal의 색상각·채도 그대로, 명도 −0.0887(여명 때 두 스킴이
//                        같은 역할에 쓰던 걸음)
//   accentSurfaceStrong  signal-soft에서 signal 쪽으로 OKLab 25%
//   *Border              자기 soft에서 자기 tone 쪽으로 OKLab 35% — 채움보다 진하고
//                        tone보다 조용한, 채움을 끝내는 선
//   dangerText           danger에서 ink 쪽으로 OKLab 30% — 상자 안 문장은 상자 밖
//                        표식보다 한 단 더 읽힌다
//   onWarn               warn 채움 위에서 on-primary와 ink 중 대비가 큰 쪽(core가
//                        `on-danger-fill`을 고르는 규칙과 같다)
//
// 관계는 `paletteContrast.test.ts`가 두 스킴에서 같은 자로 잰다.
// =============================================================================

/**
 * 이 앱이 아는 색 역할의 전부. 두 팔레트가 **같은 키를 전부** 갖는다는 사실을
 * 타입이 진다 — 한쪽에만 있는 색은 컴파일되지 않는다.
 */
export interface Palette {
  /**
   * 이 팔레트가 서 있는 모드(라이트·다크). 색이 아니라 **분기용 사실**이다 — 모드마다
   * 갈라지는 몇 안 되는 자리(대화 바닥의 두 번째 정지점)가 팔레트 객체의 동일성을
   * 비교하던 것을 이 값으로 바꾼다. 테마가 셋이 되면서 「라이트 팔레트」는 하나가
   * 아니다.
   */
  mode: Mode;
  /**
   * 바닥이 **무엇 위에** 서는가 — `canvas`(기본, 테마의 그라데이션 바닥)와 `image`(사용자
   * 배경 뒤에 깔린 scrim, ADR-0189 증보 2). `image` 일 때 홈·대화의 바닥 스타일은 자기
   * 그라데이션과 불투명 채움을 걷고 `AppBackground` 가 바닥을 그린다. 글자 역할 색은
   * 이미 scrim 최악 합성 위 대비로 보정돼 있다(`paletteFrom` 의 `onImage`).
   */
  backdrop: 'canvas' | 'image';
  /**
   * scrim 면의 색 — 바닥색(`bg`)에 모드별 불투명도(`BACKDROP_SCRIM_ALPHA`)를 단 `#rrggbbaa`.
   * 사진·단색·그라데이션 **위에** 얹는다. 불투명도는 눈대중이 아니라 최악 입력(순흑·순백
   * 사진)에서 잉크 7:1 이 되는 최소값이다(`design/background/scrim.ts`).
   */
  backdropScrim: string;
  /** App background. */
  bg: string;
  /** Raised surface: cards, rows, the tab bar. 언제나 `bg` 보다 한 단 위다. */
  surface: string;
  /** A pressed surface, one step away from `surface` rather than a new hue. */
  surfacePressed: string;
  /** Hairlines and field borders. 배경 위에서 3:1 **아래** — 선이지 컨트롤이 아니다. */
  border: string;
  /** Primary body text. */
  text: string;
  /** Secondary text: labels, timestamps, the second line of a row. */
  textMuted: string;
  /**
   * Third-rank text: hints under a settled state, 그리고 인용의 규정선.
   *
   * 본문 AA(4.5)를 노리지 않는다 — 노리면 `textMuted` 와 같은 값이 된다. 대신
   * 웹이 컨트롤 테두리에 요구하는 **3:1** 을 지킨다(`--line-strong` 과 같은 자리).
   */
  textFaint: string;
  /**
   * 신호색(core `signal`) — 고른 것·안 읽음·경계·포커스 링. 커스텀 강조색(ADR-0174)이
   * 칠하는 것은 이 역할 계열(`accentText`·`accentSurface`·`onAccent`)이다.
   *
   * **주 버튼은 이 색이 아니다** — 주 행동은 `primary`(잉크)다. 옛 주석은 「the primary
   * button」이라 적었고 셸의 `PrimaryButton` 도 이 색이었다 — 같은 앱의 첫 화면·로그인·
   * 승인 알약(잉크)과 주 행동이 갈렸다(#5100).
   */
  accent: string;
  /** 눌린 accent 채움. */
  accentPressed: string;
  /** 배경 위에 **글자·글리프로** 서는 accent. 채움이 아니라 잉크다. */
  accentText: string;
  /**
   * accent 의 가장 부드러운 단. 내 반응 칩의 채움이 이 값이다 (감사 M-13).
   *
   * `surface`(중성 고도)와 뜻이 다르다: 이것은 **내가 참여했다**는 표시라 색을
   * 가진다. 칩이 서는 자리인 `surface` 위에서 다크 1.12:1 · 라이트 1.21:1.
   */
  accentSurface: string;
  /**
   * 같은 계열의 한 단 위. 검색 일치처럼 **찾아져야** 하는 강조에만 쓴다.
   *
   * 두 단을 두는 이유: `accentSurface` 는 이미 서 있는 칩을 물들이는 값이라
   * 조용해야 하고, 검색 일치는 사람이 눈으로 스캔해 찾아내야 하는 값이라
   * 조용하면 실패한다(`surface` 위 다크 1.36:1 대 1.12:1 · 라이트 1.41:1 대
   * 1.21:1). 웹의 `--line`/`--line-strong` 과 같은 종류의 쌍이다.
   */
  accentSurfaceStrong: string;
  /** accent 채움 위에 얹는 글자. */
  onAccent: string;
  /** Agent identity. Agents are members, and the product names them apart. */
  agent: string;
  /** 에이전트 태그의 채움 — `agent` 의 가장 부드러운 단. */
  agentSurface: string;
  /**
   * Something needs a person: unread counts, pending approvals.
   *
   * `accent` 와 같은 앰버 대역에 산다. 두 뜻(「여기를 보라」/「내가 한 것」)이 색으로
   * 얼마나 갈라지는지는 **웹이 정한다** — 두 값 다 웹 항이므로. 실측 색상각 차:
   * 다크 18.08° · 라이트 25.92°. 다크가 좁은 것은 웹 팔레트 자신의 성질이고
   * (`--warn` #d4a72c 대 `--accent` #f0a850), #1164 이전 폰 다크가 10.87° 로 그보다
   * 더 좁았던 것은 폰만의 결함이었다 (#1155 리뷰 N1).
   */
  warn: string;
  /**
   * 앰버의 가장 부드러운 단. 상태 칩(대기)의 채움이자 **인용 점프 착지 틴트**다
   * (#1076 — 색 선택 근거는 `MessageRow.tsx` 의 `rowLanded` 주석).
   */
  warnSurface: string;
  /** `warnSurface` 채움의 테두리. */
  warnBorder: string;
  /** 앰버 **채움** 위에 얹는 글자 — 멘션 배지의 숫자. */
  onWarn: string;
  /** A refusal or a failure. Never used for "not provided yet". */
  danger: string;
  dangerSurface: string;
  dangerBorder: string;
  /**
   * danger 상자 **안**의 글자 — `danger` 에서 배경 반대쪽으로 한 단 간 값.
   *
   * 상자 밖의 표식(「전송 실패」 한 낱말)과 상자 안의 문장(실패 사유 한 줄)은
   * 읽히는 시간이 다르다. 후자는 `dangerSurface` 위에서 다크 9.88:1 · 라이트
   * 7.59:1 이고 전자의 값(5.93 · 5.56)보다 위다 — 둘 다 AA 를 지나되 한 단 갈라 둔다.
   */
  dangerText: string;
  /**
   * 파괴 액션의 **채움** — 웹 `--danger-fill` (#1210 D2).
   *
   * `danger` 는 위험을 **말하는** 톤이고(글자·칩·점), 이것은 위험을 **실행하는**
   * 버튼의 바탕이다. 두 이름이 나뉜 것은 취향이 아니라 산술의 결과다: 웹이
   * `--danger-fill` 주석에 적어 둔 대로 전경 톤은 `warn` 보다 채도가 높아야 하고
   * 채움은 주 액션 `accent` 보다 낮아야 하는데, 다크에서 그 두 구간의 교집합이
   * 공집합이다.
   *
   * 이 역할이 폰에 없어서 무슨 일이 있었나 (감사 2026-08-09 §B-4 ②): 「거부 확정」
   * 과 「중단」 버튼이 쓸 채움이 없으니 **테두리 토큰**(`dangerBorder`)을 바탕으로
   * 썼다. 그 결과 다크에서 되돌릴 수 없는 거부 버튼이 카드 표면(`surface`) 위
   * 1.64:1 이고 그 옆의 승인 버튼(`accent`)이 8.12:1 이었다 — 파괴 쪽이 화면에서
   * 5배 조용했다(같은 두 값을 `bg` 위에서 재면 1.80 대 8.94다). 웹은
   * 같은 문제를 이 토큰의 신설로 닫았고(MOMO-642 R1 H-2), 폰의 동기화 가드는 그
   * 두 토큰을 **명시적으로 제외**한 채 통과하고 있었다. 가드가 자기 구멍을
   * 문서화하고 지나간 자리다.
   *
   * 값은 발명이 아니다 — core가 표에서 계산한 `danger-fill`이고(ADR-0189 D5),
   * `paletteContrast.test.ts` 가 core 표와 같은 값인지 대조한다.
   */
  dangerFill: string;
  /** 파괴 채움 위에 얹는 글자 — core `on-danger-fill`. */
  onDangerFill: string;
  /** A settled success. */
  ok: string;
  okSurface: string;
  okBorder: string;
  /**
   * 스크림 — 시트 뒤를 덮는 층.
   *
   * 색이 아니라 **방향**이다: 어느 스킴에서든 뒤를 어둡게 해서 앞의 시트가 앞으로
   * 나오게 한다. 그래서 라이트에서도 밝아지지 않는다 — 잉크를 알파와 함께 쓰고
   * (`text` 계열), `bg` 를 빌려 쓰지 않는다. `bg` 에 알파를 걸면 라이트에서
   * 스크림이 배경을 **밝혀** 시트가 뒤로 물러난다. 웹의 `--scrim` 이 같은 이유로
   * 자기 토큰을 갖는다.
   *
   * 알파가 스킴마다 다른 것도 웹과 같다: 밝은 종이를 24%(`3d`) 로 눌러 얻는 분리를
   * 이미 어두운 밤하늘에서 얻으려면 훨씬 짙어야 한다(62%, `9e`). 두 값 다 웹
   * `--scrim` 을 `#rrggbbaa` 로 옮긴 것이다 — RN 은 `rgb(… / …)` 를 모른다.
   *
   * 지켜야 하는 것은 비율이 아니라 **부호**이고, `paletteContrast.test.ts` 가 두
   * 스킴에서 그것을 합성해 잰다: 스크림은 모든 표면을 어둡게 하고, 스크림 걸린
   * 어떤 표면보다 시트(`surface`)가 밝다.
   */
  scrim: string;
  /** 그림자. 스킴과 무관하게 아래 방향이라 팔레트를 따라가지 않는다. */
  shadow: string;

  // ---- DS2에서 새로 생긴 역할 (ADR-0189 D1·D2) -----------------------------
  // 아래 열은 core 표의 역할을 이름만 camelCase로 옮긴 것이다. 셸(떠 있는 탭바·
  // FAB·페이지 시트)이 처음 쓰고, 홈·대화(DS2-3·DS2-4)가 뒤따른다.

  /** 바닥 그라데이션의 위 정지점(core `canvas-top`). `bg`가 가운데 정지점이다. */
  canvasTop: string;
  /** 바닥 그라데이션의 아래 정지점(core `canvas-bottom`). 홈의 맨 아래 흐림이 이 색으로 옅어진다. */
  canvasBottom: string;
  /** 표면 한 단 아래의 조용한 채움(core `surface-muted`). */
  surfaceMuted: string;
  /**
   * 눌리지 않는 꼬리표의 무채색 채움 — 잉크 6%(웹 `--tag-fill`, ADR-0189 증보 9). 반투명이라 바닥 · 카드 · 시트 어디에
   * 서도 바탕보다 한 단 짙다. `surfaceMuted` 는 밝은 바닥과 거의 같은 값이라 꼬리표가 묻힌다.
   */
  tagFill: string;
  /** 페이지 시트의 바탕(core `sheet`). */
  sheet: string;
  /** 글자 없는 아이콘(core `icon`). 비텍스트 3:1. */
  icon: string;
  /**
   * 주 행동의 채움 — 잉크(core `primary`). FAB·보내기·주 버튼(ADR-0189 D1).
   *
   * `accent`와 다른 역할이다. `accent`는 신호(안 읽음·멘션)이고, 주 행동은 테마와
   * 커스텀이 바꾸지 않는 잉크다(D3 「주 버튼 검정」).
   */
  primary: string;
  /** 잉크 채움 위의 글자·글리프(core `on-primary`). */
  onPrimary: string;
  /** 유리 재료의 틴트(core `glass`, `#rrggbbaa`). 블러 위에 한 겹 얹는다. */
  glass: string;
  /**
   * 블러를 못 쓸 때의 유리 — `surface` 94% 불투명(core `GLASS_FALLBACK_OPACITY`).
   * 투명도 줄이기가 켜지면 이것도 아니라 불투명 `surface`다(D7).
   */
  glassFallback: string;
  /** 유리의 가장자리 한 줄(시안 `--glassLine`). 테마 밖의 셸 상수다. */
  glassLine: string;
  /**
   * 고도 두 단(ADR-0179 D6) — RN `boxShadow` 문자열. 색이 아니라 그림자 레시피다.
   *
   * 라이트는 core `ELEVATION`의 두 레시피 그대로다. 다크는 시안 A `.A.dark`의
   * `--sh1`·`--sh2`다: core 는 「다크에서 윗면 하이라이트를 더한다」까지만 적고,
   * 따뜻한 갈색 그림자(`rgba(30,24,20,…)`)는 어두운 바닥 위에서 보이지 않으므로
   * 시안은 다크 그림자를 검정으로 짙게 다시 적었다. 시안을 따른다.
   */
  elevationRest: string;
  elevationFloat: string;
}


/** 팔레트 역할 → core 역할. 시험이 이 표를 그대로 읽어 core와 대조한다. */
export const DS2_ROLE_MAP = {
  bg: 'canvas-mid',
  canvasTop: 'canvas-top',
  canvasBottom: 'canvas-bottom',
  surface: 'surface',
  surfaceMuted: 'surface-muted',
  surfacePressed: 'surface-pressed',
  sheet: 'sheet',
  border: 'line',
  text: 'ink',
  textMuted: 'ink-muted',
  textFaint: 'line-strong',
  icon: 'icon',
  primary: 'primary',
  onPrimary: 'on-primary',
  accent: 'signal',
  accentText: 'signal-text',
  accentSurface: 'signal-soft',
  onAccent: 'on-signal',
  agent: 'agent',
  agentSurface: 'agent-soft',
  warn: 'warn',
  warnSurface: 'warn-soft',
  danger: 'danger',
  dangerSurface: 'danger-soft',
  dangerFill: 'danger-fill',
  onDangerFill: 'on-danger-fill',
  ok: 'ok',
  okSurface: 'ok-soft',
} as const satisfies Partial<Record<keyof Palette, string>>;

/** 시안 A `.A.dark`의 `--sh1`·`--sh2` (Palette 주석). */
const DARK_ELEVATION = {
  rest: 'inset 0 1px 0 rgba(255,255,255,.04), 0 10px 28px -12px rgba(0,0,0,.6)',
  float: 'inset 0 1px 0 rgba(255,255,255,.06), 0 18px 44px -12px rgba(0,0,0,.75)',
} as const;

/** 유리 한 줄(시안 `--glassLine`). 테마 표 밖이라 여기서 모드별로 든다. */
const GLASS_LINE: Readonly<Record<Mode, string>> = {
  light: 'rgba(255,255,255,.7)',
  dark: 'rgba(255,255,255,.07)',
};

/** 꼬리표 채움의 잉크 농도(웹 `--tag-fill` 의 6%와 같다). */
const TAG_FILL_OPACITY = 0.06;

/** `rgba(r,g,b,a)` → `#rrggbbaa`. 스크림과 유리를 폰의 표기로 옮긴다. */
export function rgbaToHex8(value: string): string {
  const found = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(
    value.trim(),
  );
  if (!found) throw new Error(`not an rgba() color: ${value}`);
  const byte = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return (
    '#' +
    byte(Number(found[1])) +
    byte(Number(found[2])) +
    byte(Number(found[3])) +
    byte(Number(found[4]) * 255)
  );
}

function lower(hex: string): string {
  return normalizeHex(hex);
}

/**
 * 한 테마 × 모드의 core 표에서 폰 팔레트를 만든다.
 *
 * `signal` 을 주면 core `resolveSignal` 이 보정한 신호 네 값이 표의 신호를 **덮는다**
 * (ADR-0189 D3: 커스텀은 `signal` 네 값만 바꾼다). 덮는 자리는 `accent` 계열 네 역할
 * 뿐이고 `primary`(잉크)는 그대로다. 파생 역할(`accentPressed`·`accentSurfaceStrong`)은
 * 덮은 뒤의 값에서 계산되므로 따로 손대지 않는다.
 */
export function paletteFrom(
  theme: ThemeRef | ThemeModeTokens,
  mode: Mode,
  signal?: SignalValues | null,
  onImage = false,
): Palette {
  if (typeof theme === 'string') mode = phoneThemeMode(theme, mode);
  const roles = ds2Roles(theme, mode);
  const role = (name: string): string => {
    const value = roles[name];
    if (value === undefined) throw new Error(`core ${theme}/${mode} 에 ${name} 이 없다`);
    return value;
  };
  const mapped = {} as Record<keyof typeof DS2_ROLE_MAP, string>;
  for (const [key, coreRole] of Object.entries(DS2_ROLE_MAP)) {
    mapped[key as keyof typeof DS2_ROLE_MAP] = lower(role(coreRole));
  }
  if (signal) {
    mapped.accent = lower(signal.signal);
    mapped.accentText = lower(signal['signal-text']);
    mapped.accentSurface = lower(signal['signal-soft']);
    mapped.onAccent = lower(signal['on-signal']);
  }
  const onPrimary = mapped.onPrimary;
  const ink = mapped.text;
  const bestInk = (fill: string) =>
    contrast(onPrimary, fill) >= contrast(ink, fill) ? onPrimary : ink;
  const firstParty = typeof theme === 'string' && isThemeId(theme);
  // RN은 알파를 8bit로 칠해요. 하한보다 얇아지지 않게 카탈로그는 올림해요.
  const backdropAlpha = firstParty ? BACKDROP_SCRIM_ALPHA[mode]
    : Math.ceil(minimumScrimAlpha(mapped.bg, ink, INK_MIN_ON_BACKDROP) * 255) / 255;
  // 사진이 3%도 남지 않는 테마는 기본 바닥으로 보여요(청사진 §5.6-c).
  const imageActive = onImage && backdropAlpha < 0.97;
  if (imageActive) {
    // 사용자 배경이 깔린 동안(ADR-0189 증보 2): 바닥 위에 **직접** 서는 글자·표식 색을
    // scrim 최악 합성(순흑·순백 사진) 위 대비로 맞춘다. 명도만 움직이고 색상각은 지킨다.
    // 잉크(`text`)는 scrim 불투명도 자체가 7:1 을 지키므로 손대지 않는다.
    const hosts = worstCaseBackdrops(mapped.bg, backdropAlpha);
    const fit = (hex: string, min: number) => fitForeground(hex, hosts, min, mode);
    for (const name of ['textMuted', 'accentText', 'agent', 'warn', 'danger', 'ok'] as const) {
      mapped[name] = fit(mapped[name], TEXT_MIN_ON_BACKDROP + FIT_MARGIN);
    }
    for (const name of ['textFaint', 'icon', 'accent'] as const) {
      mapped[name] = fit(mapped[name], NON_TEXT_MIN_ON_BACKDROP + FIT_MARGIN);
    }
    mapped.onAccent = bestInk(mapped.accent);
  }
  const signalFill = mapped.accent;
  const pressedFrom = toOklch(signalFill);

  return {
    ...mapped,
    mode,
    backdrop: imageActive ? 'image' : 'canvas',
    backdropScrim: scrimColor(mapped.bg, backdropAlpha),
    tagFill: ink + Math.round(TAG_FILL_OPACITY * 255).toString(16).padStart(2, '0'),
    accentPressed: fromOklch({...pressedFrom, L: pressedFrom.L - 0.0887}),
    accentSurfaceStrong: mixOklab(mapped.accentSurface, signalFill, 0.25),
    warnBorder: mixOklab(mapped.warnSurface, mapped.warn, 0.35),
    onWarn: bestInk(mapped.warn),
    dangerBorder: mixOklab(mapped.dangerSurface, mapped.danger, 0.35),
    dangerText: mixOklab(mapped.danger, ink, 0.3),
    okBorder: mixOklab(mapped.okSurface, mapped.ok, 0.35),
    scrim: rgbaToHex8(role('scrim')),
    glass: rgbaToHex8(role('glass')),
    glassFallback:
      mapped.surface +
      Math.round(GLASS_FALLBACK_OPACITY * 255)
        .toString(16)
        .padStart(2, '0'),
    glassLine: rgbaToHex8(GLASS_LINE[mode]),
    elevationRest: mode === 'light' ? ELEVATION.rest : DARK_ELEVATION.rest,
    elevationFloat: mode === 'light' ? ELEVATION.float : DARK_ELEVATION.float,
    shadow: '#000000',
  };
}

/**
 * 새벽하늘의 밤. core `THEMES.dawnsky.dark`에서 만든다(파일 머리 주석).
 *
 * 여명(ADR-0174)의 밤이 들던 값과 그것이 세 번에 걸쳐 온 길(#1153·#1155·#1164)은
 * git 이력에 있다. 그 판이 지키던 **관계**는 시험에 그대로 남아 새 값을 잰다.
 */
export const darkPalette: Palette = paletteFrom(DEFAULT_THEME_ID, 'dark');

/**
 * 새벽하늘의 낮. core `THEMES.dawnsky.light`에서 만든다.
 *
 * 순백(#ffffff)도 순흑(#000000)도 쓰지 않는다 — 종이의 흰색은 core의 `surface`
 * (`#fffefc`)다.
 */
export const lightPalette: Palette = paletteFrom(DEFAULT_THEME_ID, 'light');

/**
 * 다크 스킴의 **낱값**.
 *
 * 앱 코드는 이것을 읽지 않는다 — 화면에 그리는 색은 `useStyles(buildStyles)` 가
 * 그때의 스킴에서 고른다(`design/theme.tsx`). 이 별칭이 남아 있는 자리는 렌더
 * 밖에서 값 자체를 물어야 하는 곳뿐이다: 대비를 재는 테스트, 그리고 두 스킴을
 * 나란히 세우는 하네스.
 *
 * `src/` 안에서 이것을 다시 import 하면 그 화면만 스킴을 안 따라가게 된다.
 * 그래서 규칙은 취향이 아니라 기계다 — `__tests__/themeSwitch.test.tsx` 가
 * `src/` 전수를 훑어 이 이름의 import 를 0 으로 단정한다.
 */
export const color: Palette = darkPalette;

// 배경 표의 원천도 core 한 곳이에요(AP-6).
export {WALLPAPER_SOLIDS as BACKDROP_SOLIDS, WALLPAPER_PRESETS as BACKDROP_PRESETS} from '@momo/core/design/wallpaper';

export const space = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
} as const;

/**
 * 폰 반경 표 — 하나 (#6077, DS-07). 이름만 한 표로 모았고 값은 하나도 바꾸지 않았다.
 *
 * 예전에는 `radius`(여명 3단)와 `ds2Radius`(DS2 사다리)가 따로 살아 화면마다 다른 표를
 * 봤다. 이제 정의는 여기 하나이고, 옛 `ds2Radius` 는 이 표의 같은 이름을 가리키는 얇은
 * 별칭이다. ADR-0189 D6: 폰·웹 반경은 값을 대조하지 않고 이름만 공유한다.
 */
/**
 * Hermes 공식 그림 뒤의 판(#8170, 웹 `--agent-brand-plate`와 같은 값). 흰 판 위의 검은 그림이고 네 모서리만 투명해서,
 * 테마를 따라가면 어두운 화면에서 모서리가 어둡게 비친다. 그래서 `Palette` 밖의 값이고 다른 자리에는 쓰지 않는다.
 */
export const AGENT_BRAND_PLATE = '#FFFFFF';

export const radius = {
  sm: 6,
  md: 8,
  /** 배지·태그. */
  badge: 10,
  /** 행 선택·입력. */
  row: 14,
  /** 카드·묶음. */
  card: 20,
  /**
   * 컴포저 — 원 반경 18 + 원 ↔ 알약 가장자리 9 (#4179). 시안 A 의 26 이던 것을 Buzz 실측
   * (한 줄 높이 53.3pt)에 맞춰 올렸다: 두 원이 끝 반원과 동심이려면 반경이 원 반경 + 사방
   * 여백이어야 한다(`CONV.composerRadius`, 관계는 `composerPill.test.tsx`).
   */
  composer: 27,
  /** 페이지 시트 위 모서리. */
  sheet: 30,
  pill: 999,
} as const;

/** 옛 이름(DS2 사다리) — `radius` 의 같은 이름을 가리키는 별칭. 새 코드는 `radius` 를 쓴다. */
export const ds2Radius = {
  badge: radius.badge,
  row: radius.row,
  card: radius.card,
  composer: radius.composer,
  sheet: radius.sheet,
  pill: radius.pill,
} as const;

/**
 * 폰 타입 크기 — 역할 표 하나 (#3774, `docs/design-system/typography-proposal.md` §3.3).
 *
 * 예전에는 `font`(여명 6단)와 `ds2Type`(DS2 8단)이 따로 살며 17·18, 24·26, 12·12.5 처럼
 * 한 뜻에 두 값이 있었다. 이제 이 객체가 유일한 크기 표다. `body-strong` 은 크기 키가
 * 아니다 — `font.body` 에 `fontWeight: '600'` 을 얹는다. `code` 도 `font.meta` +
 * `fontFamily: 'Menlo'` + `line.code` 다.
 *
 * 본문 16 은 iOS Body(17)보다 한 단 작은 **메신저 밀도**로 고른 값이다(카카오톡·
 * Telegram 계열 본문 크기에 맞춤). 「iOS 입력창이 줌을 멈추는 크기」라는 예전 근거는
 * Safari/WebView 규칙이라 RN `TextInput` 에는 적용되지 않는다.
 *
 * 굵기는 600/700 만 쓴다(800 폐지). 상한 정책: 크롬(탭바·헤더·버튼)만
 * `maxFontSizeMultiplier` 를 갖고, 본문·메시지·입력은 상한이 없다(`atoms.tsx`).
 */
export const font = {
  /**
   * SAS 4자리처럼 두 화면 사이에서 비교하는 숫자 — 표면을 지배해야 한다. 홈 큰 제목.
   * 700, 자간 −0.02em.
   */
  display: 30,
  /** 화면·시트 제목. 700, 자간 −0.02em. */
  title: 22,
  /** 섹션 머리·행 제목. 600. */
  heading: 17,
  /** 본문·입력. 400(강조는 600). */
  body: 16,
  /** 라벨·보조 문장. 500~600. */
  label: 13,
  /** 시각·핸들·주석. 400. */
  meta: 12,
  /** 배지·태그·알약 안 글자. 500, 자간 +0.02em. */
  caption: 11,
} as const;

/** ADR-0189 증보 8 R-1. 면 폭과 겹침은 코어에서 읽는다. */
export const reactionPill = {
  faceHeight: 20,
  tailGap: 6,
  controlPadX: 5,
  rim: 2,
  emoji: {fontSize: 14},
  countGap: 3,
} as const;

/**
 * 줄 높이 스케일 (u44 리뷰 M-2).
 *
 * ## 왜 이름이 필요했나
 *
 * `font` 는 처음부터 있었지만 **줄 높이는 없었다.** 그래서 대화 표면에는
 * 17·18·19·22 가 손으로 적힌 채 흩어져 있었고, 리뷰가 그중 하나를 잡아냈다 —
 * 행 시각의 `lineHeight: 22` 가 「이 배치가 추가한 유일한 스케일 밖 숫자」이고
 * 같은 파일의 다른 보조 텍스트는 17/18 을 쓴다는 지적이다. 값 하나를 고치는
 * 것으로는 다음번에 같은 일이 다시 일어난다.
 *
 * ## 이 세 값이 하는 일은 정렬이다
 *
 * RN(iOS)은 `lineHeight` 가 붙은 `Text` 의 글자를 그 줄 상자 **가운데**에 놓는다.
 * 그래서 두 조각이 한 줄로 읽히려면 둘이 **선언된 같은 줄 상자**를 같은 y 에서
 * 시작해야 한다 — 폰에는 컨테이너를 건너뛰는 baseline 정렬이 없으므로(웹의
 * `align-items: baseline` 에 해당하는 것이 절대 배치된 형제에는 닿지 않는다),
 * 「같은 상자, 같은 원점」이 실제로 쓸 수 있는 가장 강한 규율이다. 행 시각이
 * 작성자 줄과 어긋났던 것이 정확히 이것을 안 지켰기 때문이고, 이제 두 쪽이 같은
 * 이름을 든다(`MessageRow` 의 `rowTime` 주석에 실측이 있다).
 *
 * 값은 #3774 역할 표(§3.3)다. 본문 문단·목록은 23, 카드 주석은 16, 코드는 17.
 */
export const line = {
  /**
   * **행의 머리줄** — 작성자 이름(13)과 행 시각(12)이 *한 줄로 읽혀야* 하는 자리.
   *
   * 이 값이 따로 있는 이유는 실측이다(iPhone 17 Pro, px/3, `u44-group.png`).
   * 두 조각을 같은 줄에 세우는 것은 **선언된 같은 상자를 공유하는 것**이지 그
   * 상자의 크기가 아니었다: 14·15·16·17·18 을 다 세워 봐도 어긋남은 언제나 같은
   * 값(광학 중심 +0.33pt)이고, 바뀌는 것은 **그룹 머리의 높이뿐**이었다
   * (본문 상단 300·303·306·308·311px). 선언하지 않으면 어긋남이 +2.67pt 로
   * 돌아온다 — 그것이 리뷰가 「2~3pt 아래」로 잰 값이다.
   *
   * 그래서 값은 「가장 싼 것」으로 고른다. 15 는 13pt 글자의 자연 줄 상자 바로
   * 위라 잘리지 않으면서, 그룹 머리에 **2pt** 만 더한다. `label`(18)을 그대로
   * 쓰면 같은 정렬을 얻고 4.67pt 를 낸다 — 이 제품이 세로를 두고 이미 여러 번
   * 치른 거래(절대 배치된 시각·32pt 칩·24pt 코드 복사)를 생각하면 그쪽이 비싸다.
   */
  head: 15,
  /** `font.meta`(12) 한 줄. 카드 주석·행 오류·누를 것의 라벨. 코드는 `code`. */
  meta: 16,
  /** `font.label`(13) 한 줄 **문장**. 묘비. */
  label: 18,
  /** `font.body`(16) 한 줄. 본문 문단·목록·「작업 중」. 22 → 23 (#3774, 1.44). */
  body: 23,
  /** `font.caption`(11) 한 줄. */
  caption: 14,
  /** `font.heading`(17) 한 줄. */
  heading: 22,
  /** `font.title`(22) 한 줄. */
  title: 28,
  /** `font.display`(30) 한 줄. */
  display: 36,
  /** Menlo 12 코드 — `meta`(16)와 뜻이 다르다: 고정폭이라 한 단 더 숨 쉰다. */
  code: 17,
} as const;

/**
 * 폰 단추 네 종류의 치수 (#6075, `docs/design-system/components.md` 「폰 단추」 절이 규격이다).
 *
 * 높이 44 · 38 은 폰에 이미 있던 두 값이다(`TOUCH_TARGET` · 작은 알약). 옆 여백 22 · 18 은 ADR-0189 증보 9가
 * 정한 값이라 `space` 의 단이 아니다 — 이름이 여기 하나뿐인 까닭이다. 작게는 그려지는 상자가
 * 38 이고 누르는 자리는 `slopTo(smallHeight)` 로 위아래를 채워 44 를 지킨다(손으로 적은 슬롭이 아니라 도출식).
 * 모서리는 언제나 `radius.pill` 이다 — 반경 표에 새 단을 들이지 않는다.
 */
export const BUTTON = {
  /** 기본 높이. 글자가 자라면 `minHeight` 라 함께 자란다. */
  height: TOUCH_TARGET,
  /** 작게 — 줄 안·카드 안의 단추. 누르는 자리는 44. */
  smallHeight: 38,
  /** 크게 — 시트에 하나뿐인 폭 가득한 단추(확정 시안 phone-update-sheet A). */
  largeHeight: TOUCH_TARGET + space.sm,
  /** 기본 옆 여백(ADR-0189 증보 9에서 20 → 22). */
  padX: 22,
  /** 작게의 옆 여백(증보 9에서 16 → 18). */
  smallPadX: 18,
  /** 표시기 · 아이콘과 낱말 사이. */
  gap: space.sm,
  /** 두 줄로 접힌 낱말이 알약 끝에 닿지 않게 두는 위아래 여백(한 줄이면 높이를 정하지 않는다). */
  padY: space.sm,
} as const;

/**
 * 보조 단추의 면과 테두리 (ADR-0189 증보 9, #8126). 비율은 core `CONTROL_LOOK` 이라 웹과 같다. 바닥 · 시트 · 카드 · 옅은 상자 어디에 서도 이
 * 한 벌이다 — 부르는 쪽이 바탕을 알려 줄 필요가 없다.
 */
export function controlLook(palette: Palette): {fill: string; line: string} {
  const share = CONTROL_LOOK[palette.mode];
  const fill = blend(palette.text, palette.surface, share.fill);
  return {fill, line: blend(palette.text, fill, share.line)};
}

// =============================================================================
// 시트·페이지 머리와 묶음 부품의 치수 (#4318).
//
// Buzz(Apache-2.0)의 `buzz_sheet_header.dart`·`buzz_navigation_metrics.dart`·
// `app_list_card.dart`·`app_list.dart`·`buzz_action_tile.dart`·`modal_presentation.dart` 에서
// 구조와 값만 읽어 우리 눈금으로 옮겼다(RN 으로 다시 짠다, 코드는 가져오지 않는다). 값은 이
// 한 곳에서 이름으로 나가고, 부품(`SheetChrome`·`sheetParts`)은 숫자를 새로 쓰지 않는다 —
// 간격·반경 스윕(`designSystem.test.ts`)이 새 파일의 격자 밖 리터럴을 0 으로 둔다.
//
// 색은 한 줄도 없다. 부품이 읽는 역할은 전부 `Palette` 다: 시트 바탕 `sheet` 위에 카드·입력·
// 원형 단추가 `surface` 로 선다(Buzz `utilitySurfaceThemeData` 가 시트와 컨테이너의 두 면을
// 맞바꾸는 것과 같은 구조).
// =============================================================================
export const SHEET = {
  /**
   * 머리 줄 높이. Buzz `buzzNavigationRowHeight` 56 에서 손잡이 띠(`PageSheet` 의 위 여백)가 이미
   * 들고 있는 몫을 덜어 `TOUCH_TARGET + space.sm`(52). 원 44(`headerParts.ts`)가 줄 가운데에 선다.
   */
  headerRow: TOUCH_TARGET + space.sm,
  /**
   * 머리 줄 아래에서 첫 내용까지 더하는 위 여백. 머리 줄(52)에서 원(44)이 위아래 4 만 남기므로 원 아래 끝에서 첫
   * 내용까지는 4 + 12 = 16 이다. 이 값이 없으면 원이 첫 카드의 모서리에 닿을 듯했다(design-review #4318 r1 M1).
   */
  bodyTop: space.md,
  /** 카드 안쪽 가로 여백 — Buzz `AppListCard._inset` 16. 우리 공용 여백과 같은 값이다. */
  cardInset: SAFE_GUTTER,
  /** 행 앞 아이콘 칸의 폭 — Buzz 22. 이모지도 같은 칸에 선다. */
  iconSlot: 22,
  /** 아이콘 칸과 글자 사이 — Buzz `Grid.xs` 16. */
  iconGap: space.lg,
  /**
   * 행의 최소 높이. Buzz 는 위아래 16 + 글자 한 줄이고, 우리는 본문 한 줄(23)에 위아래 12 를
   * 주고 `TOUCH_TARGET + space.sm` 아래로는 내려가지 않게 한다 — 실측 캡처의 한 줄 행(≈52pt).
   */
  rowMinHeight: TOUCH_TARGET + space.sm,
  /** 큰 행동 타일 최소 높이 — Buzz `BuzzActionTile` `68 + 8·2`. */
  tileMinHeight: 84,
  /** 입력 알약의 최소 높이 — Buzz 검색 칸 45, 우리는 눌림 최소 44. */
  pillMinHeight: TOUCH_TARGET,
  /** 안쪽 구분선 알파(16진 두 자리, 12%) — Buzz `onSurface.withValues(alpha: 0.12)`. 글자색에 얹어 두 모드에서 읽힌다. */
  dividerAlpha: '1f',
  /** 내용 맞춤 시트의 최대 높이(화면 비율) — 두 옛 시트가 쓰던 0.85. 넘치면 안에서 스크롤한다. */
  fitMaxRatio: 0.85,
  /** 중간 단의 높이(화면 비율) — Buzz `scrollControlDisabledMaxHeightRatio` 9/16. */
  mediumRatio: 9 / 16,
  /**
   * 키보드 윗변의 둥근 모서리 반경보다 큰 값(실측 쐐기가 24 에 맞는다, design-review #4318 r3 L1·r4 L2). 키보드 위에 앉은 시트는
   * 이만큼 더 아래(키보드 뒤)까지 `sheet` 색을 깐다 — 안 그러면 키보드 모서리 바깥으로 스크림이 쐐기 모양으로 비친다.
   */
  keyboardCorner: 28,
} as const;

// =============================================================================
// 사진 뷰어의 무대 (#4297) — 테마와 무관한 색 한 벌.
//
// 사진은 어두운 방에서 가장 잘 보인다(iOS 사진 앱·카카오톡이 라이트 모드에서도 검정 무대를 쓰는 이유). 그래서 이 표면은 라이트·다크
// 어느 테마에서도 같은 검정이고, 그 위의 글자·유리도 한 벌이다. `Palette` 의 역할(`bg`·`text`)을 읽으면 라이트 테마에서 흰 바닥에 흰
// 사진이 놓이거나 검정 바닥 위에 검정 글자가 선다 — 그래서 `Palette` 밖의 이름이다. 웹에 짝이 없는 폰 전용 값이라 **값이 아니라 지키는
// 관계**를 시험이 잰다(`docs/design-system/README.md` §6 「폰에 값을 더할 때」, `attachmentViewer.test.tsx` 「⑧ 검정 무대는 테마와
// 무관하다」): ① 무대는 두 테마에서 같다 ② 무대 위 글자·글리프는 무대와 7:1 이상 ③ 유리의 불투명·대체 면 위 글리프도 7:1 이상.
//
// hex 는 이 파일에만 둔다(`conversationHygiene.test.tsx` M-13). 보기 화면과 격자의 사진 위 글자에 쓴다.
// =============================================================================
export const photoStage = {
  /** 무대 바닥. 순흑. */
  bg: '#000000',
  /** 글리프·이름. 무대와 21:1. */
  ink: '#FFFFFF',
  /** 날짜·시각·캡션. 순흑 위 합성값이 ≈ #CCCCCC 이라 13:1 안팎이다. */
  inkMuted: 'rgba(255, 255, 255, 0.8)',
  /** 글자 곁의 가는 그림자 — 스크림(`scrim`)이 못 닿는 가장자리의 보조다. */
  inkShadow: 'rgba(0, 0, 0, 0.5)',
  /** 내려받기 실패 안내. 라이트 테마의 `danger`(진한 빨강)는 검정 위에서 어두워 따로 둔다. 순흑 위 9.6:1. */
  danger: '#FF8A80',
  /** 고른 썸네일의 테두리. 카카오톡 노랑은 쓰지 않는다 — 흰색이 어떤 사진 위에서도 선다. */
  ring: '#FFFFFF',
  /** 썸네일이 서기 전의 자리. */
  thumbPlaceholder: 'rgba(255, 255, 255, 0.14)',
  /** 유리 단추를 누르는 동안의 채움. */
  pressedFill: 'rgba(255, 255, 255, 0.18)',
  /** 유리 단추의 가는 테두리. */
  glassBorder: 'rgba(255, 255, 255, 0.22)',
  /**
   * 조작 뒤의 어두운 스크림 — 밝은 사진(스크린샷의 흰 바탕) 위에서도 글자가 읽히게 한다. 어두운 사진 위에서는 보이지 않는다. 새 의존이
   * 없다(`experimental_backgroundImage` 는 셸이 이미 쓴다, `ShellChrome.tsx`). 두 겹이다.
   *
   * ① **판**(`plateau`): 조작 덩어리 **안**(글자·단추가 서는 자리)을 가득 덮는다. 덩어리가 글자와 함께 자라므로(접근성 큰 글씨에서는
   *    이름·날짜 줄이 단추보다 높다) 글자가 어느 크기로 서든 판 위에 있다 — 대비가 기기·글자 크기의 산수에 안 걸린다.
   *    `[바깥 끝, 안쪽 끝]` 의 검정 불투명도다. 안쪽 끝(글자가 서는 가장 밝은 자리) 0.55 에서 순백 사진 위 흰 글자는 4.7:1, 날짜·캡션의
   *    80% 흰색은 3.7:1 이다(시험이 **그려지는 색**으로 잰다).
   * ② **자락**(`fade`): 덩어리 **밖**으로 풀린다. `[위치, 불투명도]` 마디 — 위치는 덩어리 끝이 0, 사라지는 곳이 1. 끝은 완만하게 0 으로
   *    눕는다(기울기가 0 에 닿는다): 선형으로 끊으면 밝은 사진 위에서 끝 선이 줄무늬(마하 띠)로 보인다.
   */
  scrim: {
    /** 스크림의 색 — 검정(`rgba()` 의 r, g, b). */
    rgb: '0, 0, 0',
    plateau: [0.6, 0.55],
    fade: [
      [0, 0.55],
      [0.3, 0.47],
      [0.55, 0.33],
      [0.75, 0.18],
      [0.9, 0.06],
      [0.97, 0.01],
      [1, 0],
    ],
  },
  /**
   * 무대 위 유리의 세 갈래 색(`design/glass.tsx` 의 `GlassTone`이 받는다). 어두운 틴트라 라이트 테마에서도 흰 글리프가 선다. 불투명
   * (투명도 줄이기)과 대체(블러 모듈 없음)도 밝은 `surface` 가 아니라 이 어두운 면이라 **밝은 면 위 밝은 글리프**가 되지 않는다.
   */
  glass: {
    tint: 'rgba(28, 28, 30, 0.55)',
    fallback: 'rgba(28, 28, 30, 0.94)',
    opaque: '#2C2C2E',
  },
} as const;

/**
 * 고른 이모티콘이 서는 판(#8110, 확정 시안 「떠 있는 판」). 어느 테마에서든 대화와 확실히 갈리는 어두운 반투명 면이고, 어두운 화면에서는 바탕보다 밝다.
 * `light`·`dark` 는 유리의 톤(`design/glass.tsx` 의 `GlassTone`)이다. 단추는 그 위의 더 어두운 원이라 글리프(흰색)가 그림 위에서도 선다. `on` 은 켜진 즐겨찾기 별이다.
 */
export const expressionPlate = {
  light: {scheme: 'dark', tint: 'rgba(24, 22, 20, 0.5)', fallback: 'rgba(24, 22, 20, 0.66)', opaque: photoStage.glass.opaque},
  dark: {scheme: 'dark', tint: 'rgba(62, 66, 76, 0.7)', fallback: 'rgba(62, 66, 76, 0.86)', opaque: '#3E424C'},
  button: 'rgba(20, 18, 16, 0.5)',
  ink: photoStage.ink,
  on: '#FF9A62',
} as const;

/** 사진 위 글자 전용. 흰 사진에서도 보기 화면의 가장 옅은 판과 같은 대비를 지킨다. */
export const photoCaption = {
  cover: `rgba(${photoStage.scrim.rgb}, ${photoStage.scrim.plateau[1]})`,
  ink: photoStage.ink,
} as const;

// E-5a · E-5a2
export const phoneEntry = {
  gap: 10, tile: 28, tileRadius: 8, plus: 16, laptop: 12, chipHeight: 20, inset: 14,
  stepsGap: 6, stepIndent: 20,
  meta: {fontSize: 12, lineHeight: 18},
  label: {fontSize: 14, lineHeight: 20},
  body: {fontSize: 15, lineHeight: 22},
} as const;

/**
 * 인박스 · 검색 공용 줄 · 칩 · 바탕 카드 규격 (#7511 IFS-1, 12-15 확정 시안 P1 규격).
 *
 * 색은 전부 기존 `Palette` 역할만 쓰고(새 색 0), 글자 크기는 기존 `font` · `line` 표만 쓴다.
 */
export const FEED_ROW = {
  /** 기본 글자에서 줄의 최소 높이(pt). */
  minHeight: 64,
  /** 바탕 카드 바깥 일반 줄의 좌우·상하 여백(pt): 시안 `.ir { padding: 10px 20px }`. */
  padX: 20,
  padY: 10,
  /** 바탕 카드 안 줄의 사방 여백(pt): 시안 `.well .ir { padding: 12px }`. */
  cardPad: space.md,
  /** 얼굴과 본문 사이 간격(pt): 시안 `.ir { gap: 12px }`. */
  leadGap: space.md,
  /** 얼굴 한 변(pt): 시안 `.lead` · `.av` 44pt. */
  face: TOUCH_TARGET,
  /** 처리할 일 · 에이전트 · 채널 타일 반경(pt): 시안 반경 13pt. */
  tileRadius: 13,
  /** 타일 안 아이콘 크기(pt): 시안 `.av .ico` 22pt. */
  tileIcon: 22,
  /** 그룹 DM 겹친 원 지름(pt): 시안 `.av.grp span` 28pt. */
  groupFace: 28,
  /** 그룹 DM 겹친 원 테두리 두께(pt): 시안 2pt. */
  groupRim: 2,
  /** 종류 배지 지름(pt) · 안쪽 글리프(pt) · 돌출 오프셋(pt) · 멘션 테두리(pt). */
  badgeSize: 20,
  badgeIcon: 12,
  badgeOffset: -space.xs,
  badgeSignalRim: 2,
  /** 본문 줄 사이 세로 틈(pt): 시안 `.rb { gap: 2px }`. */
  bodyGap: 2,
  /** 첫 줄(이름 · 출처 · 시각) 조각 사이 가로 틈(pt): 시안 `.r1 { gap: 6px }`. */
  headGap: 6,
  /** 출처 최소 폭(pt) — 긴 이름 옆에서도 출처가 완전히 사라지지 않게: 시안 `.src { min-width: 56px }`. */
  sourceMinWidth: 56,
  /** 이름이 줄을 바꾸는 줄에서 출처가 지키는 폭(pt). 온 업무의 시안 `.wn-one > small { max-width: 96px }`. */
  sourceMaxWidth: 96,
  /** 둘째 줄 미리보기와 오른쪽 표시 사이 간격(pt): 시안 `.r2 { gap: 8px }`. */
  previewGap: space.sm,
  /** 안 읽음 점 지름(pt): 시안 `.dot` 8pt. */
  dot: space.sm,
  /** 이동 줄 오른쪽 셰브런(pt): 시안 `.chev .ico` 18pt. */
  chevron: 18,
  /** 단추 줄 위 간격 · 단추 사이 간격(pt): 시안 `.acts` 8pt. */
  actionsGap: space.sm,
  actionsTop: space.sm,
  /** 바탕 카드 양옆 바깥 여백(pt)과 반경(pt): 시안 `.well` 12pt · 반경 20pt. */
  cardMarginX: space.md,
  cardRadius: radius.card,
  /** 칩 보이는 높이(pt) · 좌우 여백(pt) · 조각 간격(pt) · 아이콘(pt): 시안 `.cp` 36 · 14 · 5 · 16. */
  chipHeight: 36,
  chipPadX: 14,
  chipGap: 5,
  chipIcon: 16,
  /** 고른 칩 안 개수의 투명도: 시안 `.cp.on .n` 0.72. */
  chipCountOnOpacity: 0.72,
  /** 칩 줄 간격 · 여백(pt): 시안 `.chips` gap 8 · padding 12 16 4. */
  chipsGap: space.sm,
  chipsPadX: SAFE_GUTTER,
  chipsPadTop: space.md,
  chipsPadBottom: space.xs,
  /** 인박스 큰 제목 자간(pt): 시안 `.lt` 30/36 700 · −1.05(홈과 같음). */
  largeTitleTracking: -1.05,
  /** 묶음 머리 위아래 여백(pt): 시안 `.sh` padding 14 20 6. */
  sectionPadTop: 14,
  sectionPadBottom: 6,
  /** 빈 상태 타일(pt): 시안 `.empty .tile` 56 · 반경 18 · 아이콘 26 · 설명 최대 폭 280. */
  emptyTileSize: 56,
  emptyTileRadius: 18,
  emptyTileIcon: 26,
  emptyPadTop: 64,
  emptyPadX: 32,
  emptyMaxWidth: 280,
  /** 조용한 안내 아이콘 크기(pt): 시안 `.quiet .ico` 16. */
  quietIcon: 16,
} as const;

/**
 * + 메뉴 작은 팝오버 규격 (#7514 IFS-4, 12-15 확정 시안 P3-M1~M2 · Q15).
 *
 * `PlusMenu.tsx` 가 이 상수를 그대로 `PLUS_MENU` 로 재노출한다. 색은 `Palette` 역할만,
 * 글자 크기는 `font.body`(16) · `line.heading`(22) 만 쓴다.
 */
export const PLUS_MENU_CHROME = {
  /** 기본 팝오버 폭(pt). */
  width: 236,
  /** + 원 위쪽과의 틈(pt). */
  gap: space.sm,
  /** 그릇 안쪽 여백(pt): 시안 `.pop { padding: 6px }`. */
  padding: 6,
  /** 항목 줄 최소 높이(pt, 터치 44pt 이상): 시안 `.pop .mi { height: 48px }`. */
  rowHeight: 48,
  /** 항목 아이콘 크기(pt): 시안 `.pop .mi .ico` 20pt. */
  iconSize: 20,
  /** 열림 애니메이션 길이(ms). */
  appearMs: 140,
} as const;

/**
 * 찾기의 입력칸 · 최근/제안 · 빈 결과 규격 (#7513 IFS-3, 12-15 확정 시안 P2-1 ~ P2-5). 머리의 자리는 홈의 것이다(#8126).
 *
 * 색은 전부 기존 `Palette` 역할만 쓰고(새 색 0), 글자 크기는 기존 `font` · `line` 표만 쓴다.
 */
export const SEARCH_CHROME = {
  /** 입력칸 좌우 여백 · 앞 아이콘 · 칸 안 지우기 원과 X 글리프(시안 `.sf` 14 · 18 · 20 · 12). */
  fieldPadX: 14,
  fieldIcon: 18,
  clearBadge: 20,
  clearGlyph: 12,
  /** 섹션 머리 위 · 아래 여백(시안 `.sh` 14 · 6). */
  sectionPadTop: 14,
  sectionPadBottom: 6,
  /** 최근 연 대화 · 제안 사람 얼굴(52) · 칸 폭(68) · 둥근 네모 반경(16) · 이름 간격(6). */
  recentFace: TOUCH_TARGET + space.sm,
  recentItemWidth: TOUCH_TARGET + space.sm + space.lg,
  recentTileRadius: space.lg,
  faceGap: 6,
  /** 최근 검색 줄 최소 높이(시안 `.rs` 48). */
  recentRowMinHeight: TOUCH_TARGET + space.xs,
  /** 빈 결과 아이콘 타일 · 반경 · 아이콘 · 설명 최대 폭(시안 `.empty` 56 · 18 · 26 · 280). */
  emptyTop: TOUCH_TARGET + space.xs,
  emptyTileSize: 56,
  emptyTileRadius: 18,
  emptyTileIcon: 26,
  emptyDetailMaxWidth: 280,
} as const;

/** 워크스페이스 시트와 「추가」 장 (#4289, 확정 시안 phone-home-3). */
export const WORKSPACE_PANE = {
  /** 한 줄: 높이 · 위아래 여백 · 그림과 글자 사이. */
  rowHeight: 60,
  rowPadY: space.sm,
  rowGap: space.md,
  /** 줄의 그림과 그 모서리. 「추가」 의 점선 네모도 같은 크기다. */
  logo: 40,
  logoRadius: 13,
  dash: 1.5,
  /** 묶음 사이. */
  gap: space.md,
  /** 장의 큰 그림과 모서리. */
  hero: 84,
  heroRadius: 26,
  /** 시스템 「붙여 넣기」 단추의 폭. 글은 iOS 가 쓴다. */
  paste: 120,
  /** 이름과 값이 한 줄에 서는 칸의 높이. */
  field: 56,
  /** 홈의 한 줄 알림 앞에 겹쳐 서는 두 그림: 한 변 · 모서리 · 겹침 · 둘레. */
  pair: 30,
  pairRadius: 10,
  pairOverlap: -7,
  pairRing: 2,
} as const;

/** 「멤버 초대」 페이지 (ADR-0243 D13, 확정 시안 phone-home-3 의 초대 장, 2026-12-24). 색은 QR과 카드가 늘 밝은 종이인 것 말고 모두 `Palette` 역할이다. */
export const INVITE_PANE = {
  /** QR이 놓이는 종이의 한 변과 모서리. 아래의 카드 미리보기도 같은 폭이다. */
  paper: 272,
  paperRadius: 36,
  /** QR이 들어가는 칸. 종이에 남는 둘레가 QR의 빈 둘레(네 칸)를 넘긴다. */
  qr: 220,
  /** 가운데 로고를 두른 종이색 고리. */
  logoRing: 5,
  icon: 18,
  /** 아래 두 단추 사이. */
  actionGap: 10,
} as const;

/**
 * 일하는 코메토가 서는 자리 (#8097, 확정 시안 「일하는 코메토」). 셋 다 그림 칸의 한 변이다: 대화의 하는 일 줄 48 · 홈의 얼굴(44) 자리에 넘쳐 서는 62 ·
 * 내 업무의 하고 있음 카드 96. 나머지는 그 줄과 카드의 여백 그대로다.
 */
export const COMETTO_WORK = {
  talk: 48,
  home: 62,
  work: 96,
  /** 대화의 줄: 그림과 글 사이 · 위아래 · 왼쪽(말풍선이 서는 선 16에서 그림 칸의 빈 가장자리 4를 뺀 값). */
  gap: 6,
  top: space.md,
  bottom: 2,
  left: space.md,
  /** 카드: 그림과 글 사이 · 아래 다른 업무와의 틈. */
  cardGap: 14,
  cardBelow: 10,
  /** 단계 막대: 굵기 · 칸 사이. */
  bar: 4,
} as const;

/**
 * 폰 홈의 두 칸과 「답할 것」 카드 규격 (#8126, 확정 시안 phone-home-3 · 2026-12-29 두 줄 목록 A).
 *
 * 색은 전부 `Palette` 역할이다. `title`(26) · `preview`(15) · `small`(14)은 `font` 표에 없는 시안의 글자 크기라, 쓰는 세 파일이
 * `designSystem.test.ts` 의 `FONT_REMAINING` 에 까닭과 함께 적혀 있다.
 */
export const HOME_PANE = {
  /** 머리의 두 제목: 글자 · 자간 · 둘 사이 · 옆 수와의 틈. */
  title: 26,
  titleTracking: -0.9,
  titleGap: space.lg,
  titleCountGap: 5,
  /** 제목의 누름 44 가 위아래로 넘치는 만큼 · 이름과 제목 두 줄이 로고(44)보다 높은 만큼. 머리의 높이는 그대로다. */
  titlePull: -6,
  headPull: -2,
  /** 찾기 단추 · 답할 것 카드 타일의 아이콘. */
  icon: 20,
  /** 채널 # · 자물쇠 타일 안 아이콘. */
  tileIcon: 22,
  /** 카드 아래 「N건 더」의 글자. */
  small: 14,
  /** 둘째 줄 미리 보기와 여럿 수의 글자 크기 · 줄 높이 · 오른쪽 안 읽은 수와의 틈. */
  preview: 15,
  previewLine: 20,
  previewGap: 10,
  /** 안 읽은 수 알약(높이 · 가장 좁은 폭)과 옆 여백. */
  count: 22,
  countPadX: 6,
  /** 한 줄의 높이 · 위아래 기본 여백 · 목록 첫 줄 위 숨 · 좌우 여백 · 얼굴과 글 사이 · 두 줄 사이. */
  rowHeight: 72,
  rowPadY: space.md,
  listTop: space.sm,
  padX: 20,
  face: 48,
  faceGap: 14,
  lineGap: 3,
  /** 이름의 자간. */
  nameTracking: -0.2,
  /** 여럿이 있는 대화의 겹친 두 얼굴: 한 얼굴(48 의 68%) · 뒤 얼굴 파임(2pt) · 모서리 반경. */
  groupFace: 33,
  groupCut: 2,
  groupCorner: radius.badge,
  /** 첫째 줄 조각 사이 · 고정과 알림 끔 표시 · 표시가 뒤 조각으로 당겨지는 만큼. */
  headGap: 6,
  mark: 14,
  markPull: -2,
  /** 머리의 이름과 그 옆 ⌄ 사이. */
  markGap: 2,
  /** 상태 한마디가 이보다 좁아지면 「…」 만 남기지 않고 사라진다. */
  noteLeast: 36,
  /** 일하는 채널의 둘째 줄 작은 얼굴 · 모서리 · 조각 사이. */
  workFace: 20,
  workCorner: radius.sm,
  workGap: 7,
  /** 맨 아래 「채널 둘러보기」 줄의 높이와 아이콘. */
  tailHeight: 56,
  tailIcon: 18,
  /** 카드 아래 줄의 작은 얼굴 · 모서리 · 겹침. */
  tinyFace: 22,
  tinyCorner: 7,
  tinyOverlap: -5,
  /** 답할 것 카드: 안쪽 여백 · 얼굴 · 조각 사이. */
  cardPadY: 9,
  cardPadRight: 10,
  cardGap: 10,
  cardFace: 36,
  cardBottom: 2,
  cardMorePadX: 14,
  /** 빈 칸의 단추 카드가 서는 자리. */
  startTop: 14,
  /** 두 칸의 맨 아래에 깔리는 흐림의 높이. */
  fade: 72,
  /** 찾기: 입력칸 아래 끝에서 칩까지. */
  kindsTop: 21,
} as const;

/**
 * 「시키기」 층의 치수 (#8126, 확정 시안 phone-1228 1 A 「작은 얼굴과 이름」). 402 x 874 에서 잰 값이고 색은 `Palette` 와 `homeLook` 만 쓴다(코메토의 밤하늘만 그림이다).
 * 자리는 `features/quickAsk/askGeometry.ts` 가 이 표에서 셈한다. **위쪽의 크기는 언제나 같다**: 자판도 답도 바꾸지 않는다.
 */
export const ASK_LAYER = {
  /** 안전 영역에서 위쪽 동그라미까지 · 입력칸 줄이 쉬는 바닥 · 자판 위의 틈. */
  top: 4,
  rest: 30,
  keyboardGap: 10,
  /** 위쪽의 동그라미: 지름 · 그 안에서 코메토의 그림 칸이 시작하는 자리와 한 변. */
  face: 62,
  spriteAt: 5,
  sprite: 54,
  /** 일하는 동안의 테두리: 동그라미 밖으로 · 굵기. */
  ring: 5,
  ringWidth: 2.5,
  /** 이름 알약: 높이 · 동그라미에 겹치는 만큼 · 반경 · 안쪽 앞뒤(화살표가 있으면 뒤가 좁다) · 글자와 줄 · 화살표와의 사이 · 이름의 가장 넓은 폭. */
  name: 32,
  nameOverlap: 5,
  nameRadius: 16,
  namePad: 13,
  namePadOpen: 9,
  nameFont: 14,
  nameLine: 20,
  nameGap: 3,
  nameMaxWidth: 220,
  /** 누르는 자리는 보이는 것보다 넓다: 알약의 양옆 · 아래. */
  nameReach: 10,
  nameDrop: 8,
  /** 안 본 답의 점: 지름 · 알약의 모서리 밖으로. */
  dot: 10,
  dotOut: 1,
  /** 상대 목록: 알약과의 틈 · 폭 · 반경 · 안쪽 · 줄의 높이와 반경 · 한 번에 보이는 줄 · 얼굴 · 얼굴과 이름의 사이 · 줄 안의 앞뒤. */
  menuGap: 8,
  menuWidth: 236,
  menuRadius: 22,
  menuPad: 6,
  menuRow: 52,
  menuRowRadius: 16,
  menuRows: 6,
  menuFace: 36,
  menuFaceGap: 11,
  menuRowStart: 8,
  menuRowEnd: 12,
  menuNameLine: 22,
  /** 지금은 시킬 수 없는 얼굴과 이름의 짙기. */
  off: 0.38,
  /** 말이 이어지는 자리: 이름 알약 아래의 틈 · 안쪽 위아래 · 입력칸 위의 틈 · 잘리는 끝이 흐려지는 높이. */
  talkTop: 21,
  talkPadY: 12,
  talkBottom: 10,
  fade: 28,
  /** 같은 쪽이 잇는 글 사이 · 쪽이 바뀌는 사이 · 카드 곁. */
  turnJoin: 2,
  turnGap: 16,
  cardGap: 10,
  /** 기다리는 말풍선: 반경 · 점 셋의 안쪽(앞뒤 · 위아래) · 점의 지름과 사이 · 글이 설 때의 안쪽. */
  waitRadius: 18,
  waitDotsX: 14,
  waitDotsY: 15,
  waitDot: 7,
  waitDotGap: 5,
  waitPadX: 13,
  waitPadY: 10,
  /** 쉬는 까닭의 말풍선 · 서버가 남긴 한 줄. */
  restMaxWidth: 250,
  restPadY: 10,
  noticeMaxWidth: 300,
  noticeRadius: 18,
  /** 아래로 쓸기: 끌기로 보는 거리 · 놓으면 닫히는 거리. */
  pullStart: 8,
  pullClose: 70,
  /** 입력칸 아래의 알약 줄 · 입력칸과의 틈 · 쉴 때(줄 없음) 바닥까지. */
  rowHeight: 36,
  rowGap: 10,
  restBottom: 34,
  /** 입력칸의 글이 시작하는 자리(둥근 끝 안쪽). */
  inputPad: 19,
  /** 전에 시킨 일의 알약 하나의 가장 넓은 폭. */
  pastMaxWidth: 240,
} as const;

/** 대화와 채널의 대표 얼굴과 수, 에이전트 판 (#8126, ADR-0217 증보 4). */
export const DM_AGENTS = {
  tagFace: 16,
  tagGap: 3,
  tagBefore: 5,
  headFace: 22,
  headGap: 5,
  headStart: 6,
  headEnd: 11,
  headText: {fontSize: 14},
  /** 판: 머리 줄과의 틈 · 폭 · 반경 · 안쪽 · 뒤를 덮는 바탕색의 짙기. */
  panelGap: space.xs,
  panelWidth: 312,
  panelRadius: 26,
  panelPad: space.sm,
  veil: 0.3,
  /** 판의 줄: 에이전트 · 추가와 뒤로의 높이 · 반경 · 얼굴 · 얼굴과 이름의 사이 · 앞뒤. */
  agentRow: 52,
  addRow: 48,
  rowRadius: 16,
  face: 36,
  faceGap: 11,
  rowStart: space.sm,
  rowEnd: 6,
  /** 스위치 줄과 가름선의 옆 · 가름선의 위아래. 스위치 줄은 시트의 토글 줄(`ListRow`)이다. */
  switchPad: 10,
  lineGap: 6,
  /** 고르는 줄의 「부르기」(가장 좁은 폭 · 안쪽 · 반경)와 이미 있는 줄의 짙기. */
  callWidth: 52,
  callPadX: space.md,
  callPadY: 5,
  callRadius: 16,
  settled: 0.72,
  /** 이름 알약 옆의 ＋(확정 시안 phone-1228 5 B): 지름 · 그림 · 알약과의 틈 · 바로 여는 고르는 목록의 폭. */
  add: 34,
  addGlyph: 16,
  addGap: 6,
  pickWidth: 268,
} as const;

/** 위쪽 동그라미에서 코메토가 앉은 밤하늘(시안의 두 색). 낮에도 밤이다: 얼굴 그림의 바탕과 같은 하늘이다. */
export const ASK_SKY = 'radial-gradient(circle farthest-corner at 34% 24%, #2c3a78 0%, #141a3c 68%)';

/** 말로 시키는 동안 입력칸의 물결(확정 시안 phone-1228 「말로 시킬 때」): 막대 수 · 굵기 · 가장 높을 때 · 앞뒤로 비우는 만큼 · 짙기, 멈춤 표지의 한 변과 반경. */
export const VOICE_BAR = {
  bars: 26,
  thick: 3,
  high: 34,
  start: 20,
  end: 92,
  least: 0.15,
  opacity: 0.5,
  tint: 0.38,
  stop: 12,
  stopRadius: 3,
} as const;

/**
 * 하단 줄에서 고개를 내미는 모습 (#8126, 확정 시안 ask-cometto 2 C · ask-other 3 A). 단추의 얼굴(36) 안에서의 자리다. 단추의 칸과 누르는 자리는 그대로이고
 * 그림만 위로 나온다.
 */
export const ASK_PEEK = {
  /** 얼굴 칸. `SHELL.face` 와 같다(시험이 붙든다). */
  tile: 36,
  /** 그림을 자르는 창: 위로 · 옆으로 나가는 만큼 · 아래 모서리. 둘이 함께 서면 옆이 더 넓다. */
  rise: 34,
  side: 16,
  sideOfTwo: 26,
  foot: 10,
  /** 코메토의 그림을 그리는 크기(작게 줄여 세운다) · 세우는 칸 · 아래로 숨는 만큼 · 가운데에서 왼쪽으로 가는 만큼. */
  sprite: 216,
  bot: 78,
  botSink: 9,
  botShift: 36,
  botOfTwo: 66,
  /** 되돌리기 줄이 바로 위에 서 있으면 솟지 않고 칸 안에서 일한다: 그때의 그림 칸. */
  botInside: 58,
  /** 얼굴 판: 한 변 · 옆면 · 바닥에서 뜬 만큼. */
  plate: 36,
  plateThick: 3,
  plateLift: 14,
  plateOfTwo: 28,
  plateThickOfTwo: 2.5,
  plateLiftOfTwo: 10,
  plateLeftOfTwo: 19,
  /** 코메토 없이 얼굴 판 둘이 함께 설 때, 먼저 시킨 쪽의 자리. 칸의 가운데에서 둘이 같은 만큼 떨어진다. */
  plateLeftOfPair: -11,
  /** 판을 끼운 앞턱의 높이 · 받기만 한 판이 들어가 있는 만큼. */
  lip: 19,
  waitSink: 4,
  /** 새 답의 점: 지름 · 얼굴 가운데에서 오른쪽으로 · 칸의 위에서 · 내민 얼굴을 비키는 만큼. */
  dot: 12,
  dotRight: 11,
  dotTop: 3,
  dotAside: 8,
} as const;

/** 디자인 시스템의 파랑(하늘빛)을 종이 흰색으로 밝힌 빛. 도는 빛의 그림(`brand/agent-light`)도 이 색으로 구웠다. */
const PAPER = '#fffefc';
const LIGHT = mixOklab('#3b80ce', PAPER, 0.32);

/**
 * 하단 줄에서 고개를 내미는 도톰한 얼굴 판의 색 (#8126, 확정 시안 ask-other 3 A). 앞면은 앱이 그 얼굴을 그리는 그대로이고, 옆면은 그 채움을 에이전트 색으로 짙게 한 것이다.
 * `mark` 는 흰 판 위에 앉는 공식 표시(Hermes · Claude)다.
 */
export function platePaint(color: Palette, mark: boolean): {side: string; light: string; top: string; bottom: string} {
  const dark = color.mode === 'dark';
  return {
    side: mark ? mixOklab(dark ? '#737782' : '#e5e4e2', color.agent, dark ? 0.34 : 0.24) : mixOklab(color.agentSurface, color.agent, 0.38),
    light: LIGHT,
    top: dark ? '#ffffff4d' : '#ffffff85',
    bottom: dark ? '#00000000' : '#0000001f',
  };
}

/** 판의 옆면의 어둠. 어느 벌에서나 같은 그늘이다. */
export const PLATE_SIDE = {photo: '#00000061', foot: 'inset 0px -1px 0px #0000002e'} as const;

/** 고개를 내민 뒤의 밤하늘 칸과, 얼굴 판을 끼운 앞턱(코메토 얼굴 그림의 바탕색). */
export const PEEK_SKY = {
  tile: 'linear-gradient(180deg, #18214a 0%, #292958 50%, #383064 100%)',
  slot: 'linear-gradient(180deg, #111737 0%, #1d1d44 100%)',
  lip: 'linear-gradient(180deg, #343a7c 0%, #383064 100%)',
  slotShade: 'inset 0px 2px 5px #00000066',
  lipShade: 'inset 0px 1px 0px #ffffff47, 0px -2px 5px #0000003d',
} as const;

/** 떠 보이는 면 위의 가는 선: 그 면에 얹은 잉크의 몫(시안 `--hairline`). 밤의 `border` 는 한 단 밝은 면과 같은 밝기라 보이지 않는다. */
const LIFT_LINE = {light: 0.08, dark: 0.1} as const;

/** 홈에서 떠 보이는 면(카드 · 찾기 단추 · 타일): 낮에는 종이, 밤에는 보조 단추와 같은 한 단 밝은 면이다. `line` 은 그 면을 가르는 선. */
export function homeLook(palette: Palette): {lift: string; line: string} {
  const lift = controlLook(palette).fill;
  return {lift, line: blend(palette.text, lift, LIFT_LINE[palette.mode])};
}

/**
 * 폰 첫 화면의 장면 (#8126, owner 확정 시안 「하늘 가득」 2026-12-25). 하늘은 앱의 테마가 아니라 그림이라 `Palette` 밖의 값이다: 스킴(낮 · 밤)만
 * 따라간다. 색은 웹 `tokens.css` 의 `--entry-*` 와 같은 값이고 `designSystem.test.ts` 가 바이트로 대조한다. 하늘의 그라데이션과 고리는 같은
 * 토큰을 읽어 그림에 구워 두었다(`docs/brand/entry-sky/render.mjs`).
 */
export const ENTRY_SCENE = {
  light: {
    /** 큰 oort 글자. */
    word: '#1b2450',
    /** 위성 둘레의 빛과 그 짙기. */
    moonGlow: '#ffc692',
    moonHaze: 0.34,
    /** 「대비 높이기」에서 그림 대신 서는 한 색. */
    plain: '#a5d0f6',
  },
  dark: {word: '#fbf2e4', moonGlow: '#ffb070', moonHaze: 0.26, plain: '#0a1024'},
  /** 밤에 반짝이는 큰 별의 세 색: 하양 · 따뜻함 · 푸름. */
  starTints: ['#fffefc', '#ffdcb8', '#c3d8ff'],
  /** 밤하늘의 위와 아래를 닫는 색(시안의 위아래 색, `entrySceneLayout.ts`)과 가장 짙은 곳의 알파. 위는 순백이 뒤로 지나가도 언어가 4.5:1 이다. */
  shade: {top: '#18214a', bottom: '#3c3568', alpha: 0.66},
} as const;
