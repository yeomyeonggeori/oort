import fs from 'node:fs';
import path from 'node:path';

import {
  ATTACHMENT_TRAY_MAX_HEIGHT,
  ds2Radius,
  ENTRY_SCENE,
  font,
  line,
  radius,
  SAFE_GUTTER,
  slopTo,
  space,
  TOUCH_TARGET,
} from '../src/design/tokens';
import {CONV} from '../src/features/conversation/convDesign';
import {
  BIG_EMOJI_POP_FROM,
  REACTION_ARRIVE_MS,
  REACTION_CHIP_STAGGER_MS,
  REACTION_COUNT_MS,
  REACTION_EMOJI_BUMP,
  REACTION_EMOJI_BUMP_MS,
  REACTION_EMOJI_OUT_SCALE,
  REACTION_FOLLOW_DELAY_MS,
  REACTION_LEAVE_MS,
  REACTION_PAUSE_DELAY_MS,
  REACTION_POP_FADE_MS,
  REACTION_POP_FROM,
  REACTION_RECENT_WINDOW_MS,
  REACTION_SETTLE_SCALE,
  REACTION_SHAPE_BEZIER,
  REACTION_SHAPE_EASING,
  REACTION_SHEET_EMOJI_PRESS,
  REACTION_SHEET_EMOJI_PRESS_MS,
  REACTION_SHEET_ITEM_MS,
  REACTION_SHEET_STAGGER_MS,
  REACTION_SPRING,
  REACTION_SPRING_REST,
  SEND_ARRIVE_HOLD_SLACK_MS,
  SEND_ARRIVE_MS,
  SEND_ARRIVE_RISE_FACTOR,
  SEND_ARRIVE_RISE_FACTOR_HEAD,
  SEND_ARRIVE_WINDOW_MS,
  SEND_BUBBLE_START_SCALE,
} from '../src/design/motion';
import {PILL_HEIGHT} from '../src/features/conversation/JumpPill';
import {SEND_ICON_FROM_BUBBLE, SEND_ICON_GAP, SEND_MARK} from '../src/features/conversation/sendMark';
import {SEND_MARK_PLACE} from '@momo/core/features/timeline/sendMarkPlace';

// =============================================================================
// 오르트 구름 — 비색(非色) 축의 웹 정본 대조 (#1211 D2·D3)
//
// `paletteContrast.test.ts` 가 **색**에 대해 하는 일을 나머지 축에 한다: 웹
// `tokens.css` 를 읽어서 폰의 스케일이 그 정본과 어긋나지 않았는지 묻는다.
// 기대값을 여기 베껴 적으면 웹이 움직인 날 폰만 조용히 뒤처지므로, 출처는 언제나
// 그 파일이다 — 색 대조가 세 번(#1153·#1155·#1164)에 걸쳐 세운 규율 그대로다.
//
// ## 왜 이 파일이 필요했나 — 색 말고는 아무 축도 대조되지 않았다
//
// 감사(2026-08-09)의 실측: 색 정본은 정말로 한 방향으로 흐르는데(`PAIRS` 15쌍이
// 바이트로 대조된다), 그 표는 **전부 색이다.** 나머지 축은 이미 갈라져 있었고
// 아무것도 그것을 세지 않았다 — 간격에 32 가 없고, 반경 `md` 가 웹 10 · 폰 8 이고,
// 타입 스케일은 역할이 겹치는 짝이 하나뿐이다.
//
// ## 이 파일이 세 가지를 가른다
//
//   **짝(PAIRED)**      웹에 같은 뜻의 값이 있다 → **바이트로** 같아야 한다.
//   **분기(DIVERGENT)** 이름은 짝인데 값이 다르다 → 목록에 이유와 함께 **열거**하고,
//                       그 목록이 자라면 빨개진다. 그리고 분기의 크기에 상한을 둔다.
//   **홀로(UNPAIRED)**  한쪽에만 있는 역할 → 열거하고, 폰 쪽 값은 **관계로** 푼다
//                       (#1163·#1186 이 accent 파생과 상태 3가족에 쓴 방식).
//
// 세 목록이 전부 **계산된 집합과 대조**된다는 것이 요점이다. 색 대조의 주석이
// *"웹에만 있고 폰에 짝이 없는 토큰은 여기 없다: … --danger-fill"* 이라고 정직하게
// 적어 두었지만, 그 문장은 산문이라 구멍이 자라도 아무 일이 없었다. 여기서는 구멍이
// **세어지고**, 하나 더 생기면 이 파일이 빨갛다.
// =============================================================================

const WEB_TOKENS_CSS = fs.readFileSync(
  path.join(__dirname, '../../web/src/design/tokens.css'),
  'utf8',
);

/** `--spacing-<name>: <n>px;` 전부. 소비자가 읽는 표는 언제나 이 파일이다. */
function webSpacing(): Record<string, number> {
  const steps: Record<string, number> = {};
  for (const found of WEB_TOKENS_CSS.matchAll(
    /^\s*--spacing-([a-z0-9-]+):\s*(-?[\d.]+)px;/gm,
  )) {
    steps[found[1]] = Number(found[2]);
  }
  return steps;
}

/** `--<name>: <n>px;` 한 값. 셸 기하(`--tap-target` 등)를 읽는 경로다. */
function webPx(name: string, css = WEB_TOKENS_CSS): number {
  const found = new RegExp(`--${name}:\\s*(-?[\\d.]+)px;`).exec(css);
  if (!found) throw new Error(`--${name} 를 웹 tokens.css 에서 못 찾았다`);
  return Number(found[1]);
}

function webRadius(): Record<string, number> {
  const steps: Record<string, number> = {};
  for (const found of WEB_TOKENS_CSS.matchAll(
    /^\s*--radius-([a-z]+):\s*([\d.]+)px;/gm,
  )) {
    steps[found[1]] = Number(found[2]);
  }
  return steps;
}

/**
 * `--text-<role>: calc(var(--type-rem) * <n>);` 을 「기본」 글자 크기 단계의 px 로. 웹의 루트
 * 글자는 브라우저 기본 16px 이고, 곱수 × 16 이 그 역할의 크기다. 웹 역할은 글자 크기 설정이
 * 곱하는 가상 rem 의 배수다(웹 AP-2a #4189) — `rem` 리터럴이던 때의 읽는 식을 그 모양으로
 * 옮겼다. 읽은 역할 수는 아래 「세 축이 전부 읽혔다」가 잡는다(식이 바뀌면 빈손이 되지 않게).
 */
function webText(): Record<string, number> {
  const roles: Record<string, number> = {};
  for (const found of WEB_TOKENS_CSS.matchAll(
    /^\s*--text-([a-z][a-z0-9-]*?):\s*calc\(var\(--type-rem\)\s*\*\s*([\d.]+)\);/gm,
  )) {
    if (found[1].endsWith('--line-height')) continue;
    roles[found[1]] = Number(found[2]) * 16;
  }
  return roles;
}

const WEB_SPACING = webSpacing();
const WEB_RADIUS = webRadius();
const WEB_TEXT = webText();

/** 리듬 단계(숫자 이름 + `0`·`px`). 낱말 이름은 격자 밖 **측정값**이라 다른 축이다. */
const isRhythm = (name: string) => /^(?:0|px|\d+)$/.test(name);
const WEB_RHYTHM = Object.fromEntries(
  Object.entries(WEB_SPACING).filter(([name]) => isRhythm(name)),
);

describe('읽기 경로가 조용히 실패하지 않는다', () => {
  it('없는 이름을 물으면 터진다', () => {
    // `paletteContrast.test.ts:374` 와 같은 자리의 같은 이유. 웹이 변수를 개명하거나
    // 서식을 바꾸면 아래 표들은 **없는 값과 같다**로 통과할 수 없어야 한다.
    expect(() => webPx('spacing-that-does-not-exist')).toThrow(
      /웹 tokens.css 에서 못 찾았다/,
    );
  });

  it('세 축이 전부 읽혔다', () => {
    expect(Object.keys(WEB_RHYTHM).length).toBeGreaterThan(0);
    expect(Object.keys(WEB_RADIUS).length).toBeGreaterThan(0);
    // 웹 글자 역할은 여덟이다. 식이 바뀌어 하나도 안 읽히면 아래 타이포 단정이 빈 표 위에서 초록이 된다.
    expect(Object.keys(WEB_TEXT).sort()).toEqual([
      'body',
      'code',
      'display',
      'heading',
      'label',
      'meta',
      'timestamp',
      'title',
    ]);
  });
});

// -----------------------------------------------------------------------------
// 간격 — 폰의 다섯 단계는 전부 웹 리듬 스케일의 단계다
// -----------------------------------------------------------------------------

describe('간격 축이 웹 정본과 같은 표 위에 있다', () => {
  /** 폰 `space` ← 웹 `--spacing-*`. 뜻이 아니라 **값**이 같아야 하는 자리다. */
  const SPACE_PAIRS: ReadonlyArray<readonly [keyof typeof space, string]> = [
    ['xs', '1'],
    ['sm', '2'],
    ['md', '3'],
    ['lg', '4'],
    ['xl', '6'],
  ];

  it.each(SPACE_PAIRS)('space.%s 가 웹 --spacing-%s 와 같다', (key, step) => {
    expect([key, space[key]]).toEqual([key, WEB_RHYTHM[step]]);
  });

  it('SAFE_GUTTER 가 스케일 위의 값이다', () => {
    // 「모든 화면이 나눠 쓰는 가로 인셋」은 발명이 아니라 리듬 단계 하나여야 한다.
    // 이 값이 격자를 벗어나면 앱의 모든 화면이 함께 격자를 벗어난다.
    expect(Object.values(WEB_RHYTHM)).toContain(SAFE_GUTTER);
    expect(SAFE_GUTTER).toBe(space.lg);
  });

  it('TOUCH_TARGET 이 웹 --tap-target 과 같다', () => {
    // 감사가 이 축을 「부분 일치」로 분류했다: 44 는 두 클라가 같은 값을 들고 있고
    // (웹 `--tap-target`, 폰 `TOUCH_TARGET`), 24(`--touch-target`)는 폰에 짝이 없다.
    // 앞의 절반은 여기서 대조되고, 뒤의 절반은 아래 목록에 열거된다.
    expect(TOUCH_TARGET).toBe(webPx('tap-target'));
  });

  it('점프 필의 보이는 높이가 웹 --spacing-control-sm 과 같다 (#1892 R1 M-5)', () => {
    // 폰에 손으로 옮겨 적은 28 이었고 짝 표에 없었다 — 웹이 값을 바꿔도 아무것도
    // 빨개지지 않았다. 같은 필의 **보이는 상자**라 값이 같아야 한다. 터치 44 를
    // 채우는 길은 두 클라가 다르다(아래 터치 타깃 절, `JumpPill.tsx` 머리말).
    expect(PILL_HEIGHT).toBe(webPx('spacing-control-sm'));
  });

  it('첨부 트레이 상한이 웹 --spacing-tray-max 와 같다', () => {
    // 같은 컴포저 역할의 같은 측정이다. 어느 한쪽이 움직이면 다른 쪽도 의식적으로
    // 받거나 분기 근거를 남겨야 하므로 정본 값을 직접 읽어 대조한다 (#1703).
    expect(ATTACHMENT_TRAY_MAX_HEIGHT).toBe(webPx('spacing-tray-max'));
  });

  it('짝 없는 웹 단계가 정확히 셋이고, 그것이 자라면 여기가 빨갛다', () => {
    // 각각의 이유:
    //   0    RN 은 「없음」을 `0` 으로 쓴다. 이름을 줄 값이 아니다.
    //   px   1px 헤어라인은 CSS 의 물건이다. RN 의 선은 `StyleSheet.hairlineWidth`
    //        이거나 `borderWidth: 1` 이고, 둘 다 간격 스케일의 단계가 아니다.
    //   8    32px. 폰의 어느 표면도 아직 그만큼 열지 않는다 — 390pt 폭에서 32 인셋은
    //        본문을 326pt 로 만든다. 필요해지면 그때 `space.xxl` 을 **신설**하는 것이
    //        옳고, 없는 것을 미리 만드는 것이 아니다.
    //
    // 이 단정이 지키는 것은 값이 아니라 **정직함**이다: 웹이 단계를 하나 더하면
    // 폰은 그것을 받거나 왜 안 받는지 여기 적어야 한다. 지금까지 그런 자리가 없었다.
    const paired = new Set(SPACE_PAIRS.map(([, step]) => step));
    const unpaired = Object.keys(WEB_RHYTHM)
      .filter(step => !paired.has(step))
      .sort();
    expect(unpaired).toEqual(['0', '8', 'px']);
  });

  it('폰 스케일이 커지는 순서로 다섯 단이고, 전부 4의 배수다', () => {
    // 웹에 짝이 있으므로 이 성질은 사실 웹에서 물려받은 것이다. 그래도 여기서 재는
    // 이유는 폰이 단계를 **더할** 때 그 단계도 같은 격자 위에 있어야 하기 때문이다.
    const values = Object.values(space);
    expect([...values].sort((a, b) => a - b)).toEqual(values);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) expect([value, value % 4]).toEqual([value, 0]);
  });
});

// -----------------------------------------------------------------------------
// 반경 — 한 단계는 짝이고, 한 단계는 근거 없이 갈라져 있다
// -----------------------------------------------------------------------------

describe('반경 축', () => {
  // #6077: 표는 하나이고, 합치기 전의 모든 이름이 합치기 전의 숫자를 그대로 가진다.
  it('반경 표 정의가 하나이고 옛 이름의 값이 그대로다', () => {
    const source = fs.readFileSync(path.join(SRC_DIR, TOKENS_FILE), 'utf8');
    // DS2 단의 숫자가 한 번만 적혀 있다 — 별칭 표가 숫자를 따로 들고 있지 않다.
    expect(source.match(/^\s*(?:badge|row|card|composer|sheet):\s*\d+,/gm)).toHaveLength(5);
    expect({...radius}).toEqual({
      sm: 6, md: 8, badge: 10, row: 14, card: 20, composer: 27, sheet: 30, pill: 999,
    });
    expect({...ds2Radius}).toEqual({
      badge: 10, row: 14, card: 20, composer: 27, sheet: 30, pill: 999,
    });
  });

  // ADR-0189 D6(확정 항목 7): 폰·웹 반경의 **값 대조는 폐기**한다. 반경은 플랫폼층의
  // 일이고, 두 클라는 이름만 공유한다(폰 `10·14·20·27·30·pill`, 웹 `6·10·14·18·20·
  // pill`). 여기 있던 단정들 — 「sm 이 웹 --radius-sm 과 같다」「값이 다른 단계가 md
  // 하나뿐」「짝 없는 단계가 양쪽에 하나씩」 — 은 웹 `tokens.css` 를 읽어 값을 맞췄고,
  // 웹 DS2-1(#2713)이 `--radius-xl` 을 더하자 옳은 이유로 빨개졌다. 대조는 걷고 폰
  // 안의 **관계**만 남긴다(D6 「반경과 타입은 값을 대조하지 않고 관계만 단정한다」).

  it('여명 3단이 커지는 순서다', () => {
    expect(radius.sm).toBeLessThan(radius.md);
    expect(radius.md).toBeLessThan(radius.pill);
  });

  it('DS2 폰 사다리가 배지 < 행 < 카드 < 컴포저 < 시트 < 알약 으로 오른다', () => {
    const ladder = [
      ds2Radius.badge,
      ds2Radius.row,
      ds2Radius.card,
      ds2Radius.composer,
      ds2Radius.sheet,
      ds2Radius.pill,
    ];
    expect([...ladder].sort((x, y) => x - y)).toEqual(ladder);
    expect(new Set(ladder).size).toBe(ladder.length);
  });
});

// -----------------------------------------------------------------------------
// 타이포 — 짝이 하나뿐이고, 나머지는 관계로 푼다
// -----------------------------------------------------------------------------

describe('타이포 축', () => {
  /**
   * 역할 이름과 값이 **둘 다** 맞는 유일한 짝.
   *
   * 웹 `--text-title`(16px)과 폰 `font.body`(16)도 값이 같지만 그것은 우연이다 —
   * 한쪽은 표면 제목이고 한쪽은 본문이라 뜻이 다르고, 폰의 16 은 iOS Body(17)보다 한 단
   * 작은 메신저 밀도에서 왔다(`tokens.ts` 의 `font` 주석). 우연을 짝으로 적으면 웹이
   * 제목 크기를 바꾸는 날 폰 본문이 함께 끌려간다.
   */
  const TYPE_PAIRS: ReadonlyArray<readonly [keyof typeof font, string]> = [
    ['meta', 'meta'],
  ];

  it.each(TYPE_PAIRS)('font.%s 가 웹 --text-%s 와 같다', (key, role) => {
    expect([key, font[key]]).toEqual([key, WEB_TEXT[role]]);
  });

  it('짝이 없는 역할이 양쪽에서 전부 열거돼 있다', () => {
    // 이 축은 「짝이 거의 없다」가 정답인 축이다. 웹은 rem 으로 브라우저 줌을 타고
    // 폰은 pt 로 iOS 동적 타입을 타며, 줄 높이의 뜻 자체가 다르다(웹은 무단위 비율,
    // RN 은 절대 포인트 수). 그래서 여기서 재는 것은 값의 일치가 아니라 **표가
    // 닫혀 있다는 것**이다: 어느 쪽에 롤이 하나 생기면 그것이 짝인지 아닌지를
    // 누군가 여기에 적어야 한다.
    const pairedPhone = new Set<string>(TYPE_PAIRS.map(([key]) => key));
    const pairedWeb = new Set<string>(TYPE_PAIRS.map(([, role]) => role));
    expect(Object.keys(font).filter(key => !pairedPhone.has(key)).sort()).toEqual(
      ['body', 'caption', 'display', 'heading', 'label', 'title'],
    );
    expect(
      Object.keys(WEB_TEXT)
        .filter(role => !pairedWeb.has(role))
        .sort(),
    ).toEqual(['body', 'code', 'display', 'heading', 'label', 'timestamp', 'title']);
  });

  it('폰 본문이 16 아래로 내려가지 않는다', () => {
    // 16 은 iOS Body(17)보다 한 단 작은 메신저 밀도다. 「입력창 줌 문턱」은 Safari/WebView
    // 규칙이라 RN `TextInput` 에는 적용되지 않으므로 그것은 이유가 아니다. 웹 본문(14)에
    // 「맞추는」 정렬이 이 값을 내리지 못하게 하한만 잡는다.
    expect(font.body).toBeGreaterThanOrEqual(16);
  });

  it('크기 일곱 단이 겹치지 않고 내려간다', () => {
    const ranks = [
      font.display,
      font.title,
      font.heading,
      font.body,
      font.label,
      font.meta,
      font.caption,
    ];
    for (let index = 1; index < ranks.length; index += 1) {
      expect(ranks[index]).toBeLessThan(ranks[index - 1]);
    }
  });

  /**
   * 줄 높이 ← 그 값이 실제로 담는 글자 크기. 대응은 `line` 의 각 독스트링 그대로다.
   *
   * 웹에 짝이 없는 축이라 **관계로** 푼다(#1163 이 accent 파생에, #1186 이 상태
   * 3가족에 쓴 그 방식): 줄 상자는 자기가 담는 글자보다 크다. 이것을 어기면 글자가
   * 위아래로 잘린다 — RN 은 `lineHeight` 가 절대 포인트 수라 CSS 처럼 「비율이라
   * 알아서 커지는」 안전망이 없다.
   */
  const LINE_FOR: ReadonlyArray<readonly [keyof typeof line, keyof typeof font]> =
    [
      ['head', 'label'],
      ['meta', 'meta'],
      ['label', 'label'],
      ['body', 'body'],
      ['caption', 'caption'],
      ['heading', 'heading'],
      ['title', 'title'],
      ['display', 'display'],
      ['code', 'meta'],
    ];

  it.each(LINE_FOR)('line.%s 가 font.%s 보다 크다', (lineKey, fontKey) => {
    expect(line[lineKey]).toBeGreaterThan(font[fontKey]);
  });

  it('머리줄 상자가 묘비 상자보다 얇다 — 같은 13pt 의 두 값이 뒤집히지 않는다', () => {
    // 둘 다 `font.label`(13)을 담는데 뜻이 다르다: `head` 는 그룹 머리에 **2pt만**
    // 더하려고 고른 가장 싼 상자이고(`line.head` 독스트링의 실측), `label` 은 한 줄
    // 문장이 편하게 앉는 상자다. 뒤집히면 `head` 를 고른 이유가 사라진다.
    expect(line.head).toBeLessThan(line.label);
  });

  it('역할 표(§3.3)의 줄 높이가 그대로다', () => {
    // #3774 승인표: 본문 16/23 (22 → 23), meta 12/16, caption 11/14, 코드 12/17.
    expect({
      display: line.display,
      title: line.title,
      heading: line.heading,
      body: line.body,
      label: line.label,
      meta: line.meta,
      caption: line.caption,
      code: line.code,
    }).toEqual({display: 36, title: 28, heading: 22, body: 23, label: 18, meta: 16, caption: 14, code: 17});
    expect({
      display: font.display,
      title: font.title,
      heading: font.heading,
      body: font.body,
      label: font.label,
      meta: font.meta,
      caption: font.caption,
    }).toEqual({display: 30, title: 22, heading: 17, body: 16, label: 13, meta: 12, caption: 11});
  });

  it('본문 줄 높이가 하나다 — CONV.bodyLine 이 line.body 와 갈라지지 않는다', () => {
    expect(CONV.bodyLine).toBe(line.body);
  });

  it('줄 상자 단이 겹치지 않고 올라간다', () => {
    const ranks = [line.caption, line.head, line.meta, line.code, line.label, line.heading, line.body, line.title, line.display];
    for (let index = 1; index < ranks.length; index += 1) {
      expect(ranks[index]).toBeGreaterThan(ranks[index - 1]);
    }
  });
});

// =============================================================================
// 폰 전수 스윕 — 스케일이 있다는 것과 그것이 쓰인다는 것은 다른 문장이다
//
// 웹은 이 일을 CSS 가 한다: `--spacing: initial` 이 동적 배수를 꺼서 `py-1.5` 같은
// 격자 밖 클래스가 **아예 컴파일되지 않는다.** RN 에는 그런 층이 없다 — `marginTop:
// 13` 은 언제나 컴파일되고 화면에 그대로 나간다. 그래서 폰에서 「격자 밖은 안 된다」를
// 말하는 유일한 방법이 소스를 읽는 것이다.
//
// 지금까지 그 일을 하던 것은 `conversationVisual.test.tsx:229-241` 하나였고, 그것은
// **파일 두 개**(`Quote.tsx`·`MessageBody.tsx`)만 봤다. 나머지 여든 몇 파일은
// 무검사였다.
//
// ## 아래 목록들은 허용목록이 아니라 **잔량**이다
//
// 이 구별이 중요하다. 감사가 `MOBILE_TAP_TARGETS`(손으로 유지되는 12개 목록)를
// 비판한 이유는 그것이 **무엇을 재는지**를 정하기 때문이다 — 목록 밖은 측정되지
// 않는다. 아래 목록은 반대다: 재는 것은 `src/` **전수**이고, 목록은 그 전수가 오늘
// 세어 낸 수다. 새 파일은 0 이고, 기존 파일도 늘어나면 빨갛다. 줄어드는 것은 언제나
// 통과한다 — 가드가 수리를 벌하면 안 된다.
// =============================================================================

const SRC_DIR = path.resolve(__dirname, '../src');
const TOKENS_FILE = path.join('design', 'tokens.ts');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** 주석을 벗긴 소스. 이 저장소의 주석은 옛 값과 반례를 그대로 인용한다. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<!:)\/\/.*$/gm, '');
}

/**
 * `src/` 전수에서 정규식이 걸린 자리를 파일별로 센다. `tokens.ts` 는 스케일 자신이라
 * 언제나 제외된다.
 */
function sweep(pattern: RegExp, keep: (match: RegExpMatchArray) => boolean) {
  const counts: Record<string, number> = {};
  const samples: Record<string, string[]> = {};
  for (const file of sourceFiles(SRC_DIR)) {
    const relative = path.relative(SRC_DIR, file);
    if (relative === TOKENS_FILE) continue;
    const code = codeOnly(fs.readFileSync(file, 'utf8'));
    for (const found of code.matchAll(new RegExp(pattern.source, 'g'))) {
      if (!keep(found)) continue;
      counts[relative] = (counts[relative] ?? 0) + 1;
      (samples[relative] ??= []).push(found[0].trim());
    }
  }
  return {counts, samples};
}

/**
 * 잔량 대조. 두 방향을 함께 본다 —
 *
 *   **넘침**  목록 밖 파일은 0, 목록 안 파일은 적힌 수 **이하**. 줄어드는 것은
 *             언제나 통과한다: 가드가 수리를 벌하면 안 된다.
 *   **낡음**  이제 위반이 없는 파일이 목록에 남아 있으면 빨갛다. 그러지 않으면 이
 *             목록은 「닫힌 자리를 아직 열려 있다고 말하는 문서」가 되고, 그것이
 *             감사가 여러 번 잡은 실패 양식(주석이 코드를 거짓말한다)이다.
 *
 * 둘째 방향이 여기서 안전한 이유: 이 목록들이 세는 위반은 전부 `clients/mobile/src`
 * 안에 있고, 그것을 닫는 변경은 이 파일을 함께 여는 변경이다. 한 줄 지우는 것이
 * 수리의 일부이지 벌이 아니다. (웹 쪽 `WEAK_CONTROL_BORDERS` 에는 이 방향을 두지
 * **않았다** — 그 하나를 닫는 것은 형제 티켓 #1210 이고, 머지 순서를 이 파일이
 * 정할 수 없기 때문이다.)
 */
function expectWithinRemaining(
  found: ReturnType<typeof sweep>,
  remaining: Readonly<Record<string, number>>,
) {
  const over: string[] = [];
  for (const [file, count] of Object.entries(found.counts)) {
    const allowed = remaining[file] ?? 0;
    if (count > allowed) {
      over.push(`${file}: ${count} > ${allowed} (${found.samples[file].join(' · ')})`);
    }
  }
  expect(over).toEqual([]);

  // jest 의 `expect` 는 두 번째 인자를 받지 않으므로(vitest 와 다르다) 실패했을 때
  // 무엇을 하라는 말인지는 **값 안에** 넣는다. 목록만 찍히면 다음 사람은 그것이
  // 「더해라」인지 「지워라」인지 모른다.
  const stale = Object.keys(remaining).filter(file => !(file in found.counts));
  expect(stale.length === 0 ? [] : ['잔량 목록이 낡았다 — 지워라', ...stale]).toEqual(
    [],
  );
}

describe('간격 스윕 — 격자 밖 여백이 늘지 않는다', () => {
  const SPACE_PROPS = [
    'gap',
    'rowGap',
    'columnGap',
    'margin',
    'marginTop',
    'marginBottom',
    'marginLeft',
    'marginRight',
    'marginHorizontal',
    'marginVertical',
    'padding',
    'paddingTop',
    'paddingBottom',
    'paddingLeft',
    'paddingRight',
    'paddingHorizontal',
    'paddingVertical',
  ].join('|');

  /**
   * 오늘의 잔량. 두 가족이다 —
   *
   *   **2 (반 단)**  칩·배지·태그의 세로 여백. 4 를 주면 32pt 칩이 40pt 가 되어
   *                  행 높이가 바뀐다(`MessageRow` 의 `Chips` 주석이 그 거래를 적는다).
   *   **1·3·5·6**    태그·배지의 광학 보정. `agentTag` 의 5/1 과 `badge` 의 6/2 가
   *                  그것이고, 둘 다 글자 상자에 맞춘 값이지 리듬이 아니다.
   *
   * 이 값들을 스케일로 끌어올릴지(반 단 `space.xxs = 2` 를 신설할지)는 결정이다.
   * 여기서 하는 일은 그 결정이 내려질 때까지 **수가 늘지 않게** 잡아 두는 것이다.
   */
  const REMAINING: Readonly<Record<string, number>> = {
    'design/atoms.tsx': 3,
    // 시안 A 값 그대로 (DS2-2 #2714): 시트 손잡이 위 여백 10(`.a-grab` 위
    // `.a-sheet{padding:10px 16px 0}`). 시안을 그대로 옮기라는 결정이 격자보다 앞선다.
    // (「받는 사람」 머리글 왼쪽 22 는 #4318 이 새 섹션 라벨로 옮기며 없어졌다.)
    'design/PageSheet.tsx': 1,
    'features/ade/AdeControlPanel.tsx': 1,
    'features/agents/turnSurfaces.tsx': 2,
    'features/conversation/MessageRow.tsx': 8,
    'screens/AgentDetailScreen.tsx': 1,
    'screens/AgentsScreen.tsx': 2,
    'screens/SidebarScreen.tsx': 1,
  };

  it('스케일 밖 간격 리터럴이 잔량 안에 있다', () => {
    const scale = new Set<number>([0, ...Object.values(space)]);
    expectWithinRemaining(
      sweep(
        new RegExp(`\\b(?:${SPACE_PROPS}):\\s*(-?\\d+)\\b`),
        found => !scale.has(Number(found[1])),
      ),
      REMAINING,
    );
  });
});

describe('타이포 스윕 — 글자 크기·굵기는 역할 표에서만 나온다', () => {
  /**
   * `fontSize:` 의 값은 `font.<역할>` 이어야 한다 (#3774). 숫자 리터럴도, `CONV.x` 같은
   * 모듈별 크기 상수도 실패다 — 후자가 17·15·12.5 같은 반단 값을 몰래 들여온 경로였다.
   * 허용 목록은 짧고, 각 줄이 근거를 든다. 줄어드는 것은 언제나 통과한다.
   *
   *   `atoms.tsx` 1          `backGlyph` 30 — 뒤로 가기 셰브런 **글리프**(글자가 아니라 도형).
   *   `Avatar.tsx` 1         이니셜은 `font.label` 을 아바타 크기에 비례해 줄인다(계산식).
   *   `ConnectScreen.tsx` 1  `SAS.digit` 40 (두 화면이 소리 내어 맞춰 보는 숫자 — `display`
   *                          30 보다 한 단 위가 의도다, `font.display` 주석).
   *   `ConversationHeader.tsx` 1  머리의 이름 16 (#8126, owner 확정 시안) — 단추가 36 으로 줄며 함께 한 단 작아졌다.
   *   `MessageBody.tsx` 1    스레드 맨 위 원글의 글 18 (#8126, owner 확정 시안) — 본문(16)보다 크고 제목(22)은 아니다.
   *   `AskTop.tsx` 1         「시키기」 층 위쪽의 이름 14 (#8126, owner 확정 시안 phone-1228 1 A).
   *   `PressMenu.tsx` 1      반응 띠의 이모지 26 — 글자가 아니라 표식(#8126, owner 확정 시안).
   */
  const FONT_REMAINING: Readonly<Record<string, number>> = {
    'design/atoms.tsx': 1,
    'features/conversation/Avatar.tsx': 1,
    'features/conversation/ConversationHeader.tsx': 1,
    'features/conversation/MessageBody.tsx': 1,
    'features/conversation/PressMenu.tsx': 1,
    // 폰 홈의 두 칸(#8126): owner 확정 시안(phone-home-3)의 제목 26 과 채널 줄 · 카드 아랫줄 14. 표에 없는 두 크기라 `HOME_PANE` 한 곳에만 적혀 있다.
    'features/home/latest/HomeHead.tsx': 1,
    'features/home/latest/WaitingCard.tsx': 1,
    'features/home/latest/homeParts.tsx': 2,
    'features/quickAsk/AskTop.tsx': 1,
    'screens/ConnectScreen.tsx': 1,
  };

  /**
   * 오늘의 잔량 (`lineHeight`). `line` 이 생긴 것이 u44 이고, 그 배치는 대화 표면만
   * 옮겼다 — 목록의 화면들(`ConnectScreen`·`InboxScreen` 등)은 아직
   * 자기 숫자를 든다. 감사가 「같은 규칙을 두 표면이 다른 강도로 지킨다」고 부른 자리다.
   */
  const LINE_REMAINING: Readonly<Record<string, number>> = {
    'design/atoms.tsx': 3,
    'features/conversation/MessageEditorSheet.tsx': 2,
    'screens/AgentDetailScreen.tsx': 2,
  };

  it('fontSize 가 font.<역할> 이 아닌 자리가 허용 목록 안에 있다', () => {
    expectWithinRemaining(
      sweep(/\bfontSize:\s*([^,}\n]+)/, found => !/^font\.[a-z]+$/.test(found[1].trim())),
      FONT_REMAINING,
    );
  });

  it("fontWeight '800' 은 어디에도 없다 (#3774: 굵기는 600/700)", () => {
    expectWithinRemaining(sweep(/\bfontWeight:\s*['"]800['"]/, () => true), {});
  });

  it('maxFontSizeMultiplier 는 atoms.tsx 의 이름 상수만 쓴다', () => {
    // 상한이 여기저기 숫자로 흩어지면 「크롬만 상한, 본문은 없음」 정책을 못 읽는다.
    const atoms = fs.readFileSync(path.join(SRC_DIR, 'design/atoms.tsx'), 'utf8');
    const exported = new Set(
      [...atoms.matchAll(/export const ([A-Z_]+_SCALE)\b/g)].map(found => found[1]),
    );
    expect([...exported].sort()).toEqual([
      'AVATAR_INITIAL_MAX_SCALE',
      'BAR_CONTROL_MAX_SCALE',
      'BUTTON_MAX_SCALE',
      'FOLDED_MAX_SCALE',
      'HEADER_CELL_COUNT_MAX_SCALE',
      'HEAD_MAX_SCALE',
      'REACTION_GLYPH_MAX_SCALE',
      'ROW_GLYPH_MAX_SCALE',
      'SAS_MAX_SCALE',
      'STACK_PILL_SCALE',
      'STRIP_GLYPH_MAX_SCALE',
    ]);
    const stray = sweep(
      /\bmaxFontSizeMultiplier=\{([^}]+)\}/,
      // `cond ? BAR_CONTROL_MAX_SCALE : undefined` 도 허용 — 이름 상수만 든 식이면 된다.
      found => {
        const names = found[1].match(/[A-Z][A-Z_]*_SCALE/g) ?? [];
        const bareNumber = /(?<![\w.])\d/.test(found[1]);
        return bareNumber || names.length === 0 || names.some(name => !exported.has(name));
      },
    );
    expect(stray.counts).toEqual({});
  });

  it('스케일 밖 lineHeight 가 잔량 안에 있다', () => {
    const scale = new Set<number>(Object.values(line));
    expectWithinRemaining(
      sweep(/\blineHeight:\s*(\d+)/, found => !scale.has(Number(found[1]))),
      LINE_REMAINING,
    );
  });
});

describe('반경 스윕 — 모서리는 세 이름에서만 나온다', () => {
  /**
   * 오늘의 잔량. 하나뿐이고 이유가 있다: `MessageBody.tsx` 의 목록 불릿은 4x4 점이라
   * `borderRadius: 2` 가 「반경 스케일의 한 단」이 아니라 **변의 절반**이다. 원을
   * 그리는 산수이지 모서리 문법이 아니다.
   */
  const REMAINING: Readonly<Record<string, number>> = {
    'features/conversation/MessageBody.tsx': 1,
  };

  it('스케일 밖 borderRadius 가 잔량 안에 있다', () => {
    // 합친 표의 DS2 단(10·14·…)이 아니라 여명 3단만이 「스케일」이다 — 스윕이 느슨해지지 않게.
    const scale = new Set<number>([radius.sm, radius.md, radius.pill]);
    expectWithinRemaining(
      sweep(/\bborderRadius:\s*(\d+)/, found => !scale.has(Number(found[1]))),
      REMAINING,
    );
  });
});

describe('그림자 스윕 — 색은 팔레트에서만 나온다', () => {
  // 그림자는 이 시스템에서 유일하게 두 클라를 가로질러 대조할 수 없는 축이다: 웹은
  // 한 문자열(`box-shadow`)로 쓰고 RN 은 iOS 전용 `shadow*` · Android 전용
  // `elevation` · New Architecture 전용 `boxShadow` 세 API 로 나뉜다. 웹
  // `tokens.css` 에 그림자 토큰이 없는 것도 그래서다 — 웹은 Tailwind 기본 두 단
  // (`shadow-sm`·`shadow-lg`)을 쓰고, 그 어휘의 상한은 웹 쪽
  // `design/designSystem.test.ts` 가 잰다.
  //
  // 그러니 여기서 지킬 수 있는 것은 하나다: 그림자의 **색**은 팔레트의 역할이고,
  // 그 역할은 두 스킴이 같은 값을 드는 유일한 자리다(`shadow` — 그림자는 색이 아니라
  // 아래 방향이라 스킴을 따라가지 않는다). 그것이 손으로 적힌 순간 스킴 전환이
  // 그림자만 데리고 가지 않는다.
  it('shadowColor 는 언제나 토큰이다', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_DIR)) {
      const relative = path.relative(SRC_DIR, file);
      if (relative === TOKENS_FILE) continue;
      const code = codeOnly(fs.readFileSync(file, 'utf8'));
      for (const found of code.matchAll(/\bshadowColor:\s*([^,\n}]+)/g)) {
        if (!/\bcolor\.\w+|\bpalette\.\w+|\btheme\b/.test(found[1])) {
          offenders.push(`${relative}: ${found[0].trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('터치 타깃 — 44 는 손으로 적는 값이 아니라 도출되는 값이다', () => {
  /**
   * `hitSlop` 에 숫자를 직접 적은 자리의 잔량.
   *
   * `slopTo()` 가 있는 이유가 감사 M-14 다: 슬롭을 손으로 적으면 그 산수를 아무도 다시
   * 확인하지 않는다 — 12pt 한 줄(≈17pt)에 위아래 6 을 얹으면 29pt 이고 44 가 아니다.
   * 리뷰가 그렇게 넷을 셌다(답글 표식 29 · 스레드 롤업 29 · 행 오류 닫기 33 · 반응 칩
   * 가로 미보증). `MessageRow.tsx` 는 그 뒤로 `slopTo(CHIP_SIZE)`·`slopTo(line.meta)`
   * 로 도출하고, 그래서 이 목록에 없다.
   *
   * 목록의 셋은 아직 손으로 적는다(LongPressHint 는 DS2-4 에서 코치마크가 되며, `Quote.tsx` 는 #5381 에서 인용 머리가 두 줄이 되어 슬롭이 필요 없어지며 빠졌다).
   * 감사 §B-4 ③ 의 문장 그대로 **규칙이 아니라 작성자 기억에 맡겨져 있는** 자리이고, 여기서 하는 일은 그 수를 세어 두는 것이다.
   */
  const REMAINING: Readonly<Record<string, number>> = {
    'design/atoms.tsx': 1,
    'features/agents/StopTurnControl.tsx': 1,
    'features/conversation/MessageBody.tsx': 1,
  };

  it('손으로 적은 hitSlop 이 잔량 안에 있다', () => {
    expectWithinRemaining(sweep(/hitSlop=\{[^}]*\d[^}]*\}/, () => true), REMAINING);
  });

  it('점프 필은 보이는 상자에 여유 영역을 더해 정확히 44 를 받는다 (#1892 R1 M-5)', () => {
    // 폰의 결정: 떠 있는 필이 줄을 덜 덮도록 상자는 웹 컨트롤 높이로 두고, 손가락이
    // 받는 44 는 `slopTo` 가 채운다. 이 합이 44 에서 벗어나면 결정의 절반이 무너진다.
    expect(PILL_HEIGHT + 2 * slopTo(PILL_HEIGHT)).toBe(TOUCH_TARGET);
  });

  it('웹은 터치 기기에서 필 상자를 44 로 키운다 — 폰이 다른 길을 고른 근거가 아직 사실이다', () => {
    // `JumpPill.tsx` 는 「같은 폰에서 웹은 44, 앱은 28 을 그린다」를 전제로 결정을
    // 적었다(design-review 2594 R1 M-5 가 옛 주석의 거짓 인용을 잡은 자리). 웹이
    // 그 규칙을 거두면 이 전제가 거짓이 되고, 그때 두 클라를 다시 맞춰 봐야 한다.
    expect(WEB_TOKENS_CSS).toMatch(
      /@media \(hover: none\)\s*\{\s*\[data-unread-pill\]\s*\{\s*min-block-size:\s*var\(--tap-target\);/,
    );
  });

  it('도출식을 쓰는 자리는 이 스윕에 걸리지 않는다', () => {
    // 이 단정이 없으면 위 스윕이 「hitSlop 을 아예 쓰지 마라」로 읽힌다. 재는 것은
    // 숫자이지 속성이 아니고, `hitSlop={CHIP_HIT_SLOP}` 은 옳은 모양이다.
    const {counts} = sweep(/hitSlop=\{[^}]*\d[^}]*\}/, () => true);
    expect(counts['features/conversation/MessageRow.tsx']).toBeUndefined();
  });
});

// =============================================================================
// 움직임 — 반응 값의 웹 짝 (#6738, ADR-0179 증보 2026-12-10 O1 ~ O4)
//
// 폰의 반응 값은 웹에 짝이 있다(README §6 「폰에 값을 더할 때」). 출처는 언제나 웹 파일이다: 스프링 · 시작 크기 · 어긋남 값은
// `clients/web/src/design/motion.ts`, 길이(사다리 칸)와 모양은 `motion.css` 의 유틸 · 키프레임. 읽지 못하면 터진다 — 짝을 못 찾고
// 조용히 통과하지 않는다. 시트의 두 값(차례로 뜸 · 누른 이모지)은 폰 전용이라 짝 대신 「사다리 칸 위」라는 관계를 잰다.
// =============================================================================

const WEB_MOTION_TS = fs.readFileSync(path.join(__dirname, '../../web/src/design/motion.ts'), 'utf8');
const WEB_MOTION_CSS = fs.readFileSync(path.join(__dirname, '../../web/src/design/motion.css'), 'utf8');

/** 웹 `motion.ts` 의 `export const NAME = <수>;`. 없으면 터진다. */
function webMotionNumber(name: string): number {
  const found = new RegExp(`export const ${name} = (\\d+(?:\\.\\d+)?);`).exec(WEB_MOTION_TS);
  if (!found) {
    throw new Error(`웹 motion.ts 에 ${name} 이 없다`);
  }
  return Number(found[1]);
}

/** 웹 `REACTION_SPRING`. 없으면 터진다. */
function webReactionSpring(): {stiffness: number; damping: number; mass: number} {
  const found =
    /export const REACTION_SPRING = \{ stiffness: (\d+(?:\.\d+)?), damping: (\d+(?:\.\d+)?), mass: (\d+(?:\.\d+)?) \}/.exec(
      WEB_MOTION_TS,
    );
  if (!found) {
    throw new Error('웹 motion.ts 에 REACTION_SPRING 이 없다');
  }
  return {stiffness: Number(found[1]), damping: Number(found[2]), mass: Number(found[3])};
}

/** 웹 사다리 `--motion-<name>: Nms`. 없으면 터진다. */
function webLadderMs(name: string): number {
  const found = new RegExp(`--motion-${name}:\\s*(\\d+)ms;`).exec(WEB_MOTION_CSS);
  if (!found) {
    throw new Error(`웹 motion.css 에 --motion-${name} 이 없다`);
  }
  return Number(found[1]);
}

/** 웹 `@utility <utility>` 가 `<keyframes>` 를 도는 길이(ms, 사다리 칸을 풀어서). 없으면 터진다. */
function webUtilityMs(utility: string, keyframes: string): number {
  const at = WEB_MOTION_CSS.search(new RegExp(`@utility ${utility} \\{`));
  if (at < 0) {
    throw new Error(`웹 motion.css 에 @utility ${utility} 이 없다`);
  }
  const body = WEB_MOTION_CSS.slice(at, WEB_MOTION_CSS.indexOf('\n}', at));
  const found = new RegExp(`${keyframes}\\s+var\\(--motion-([a-z]+)\\)`).exec(body);
  if (!found) {
    throw new Error(`@utility ${utility} 에 ${keyframes} 가 없다`);
  }
  return webLadderMs(found[1]);
}

/** 웹 `@keyframes <name>` 의 [지점(0~1), 크기] 목록. from/to 는 0/1, `transform: none` 은 1. 없으면 터진다. */
function webKeyframeScales(name: string): Array<[number, number]> {
  const at = WEB_MOTION_CSS.search(new RegExp(`@keyframes ${name} \\{`));
  if (at < 0) {
    throw new Error(`웹 motion.css 에 @keyframes ${name} 이 없다`);
  }
  const body = WEB_MOTION_CSS.slice(at, WEB_MOTION_CSS.indexOf('\n}', at));
  const stops: Array<[number, number]> = [];
  for (const found of body.matchAll(/(from|to|[\d.]+%)\s*\{([^}]*)\}/g)) {
    const offset = found[1] === 'from' ? 0 : found[1] === 'to' ? 1 : Number(found[1].slice(0, -1)) / 100;
    const scale = /scale\(\s*([\d.]+)\s*\)/.exec(found[2]);
    stops.push([offset, scale ? Number(scale[1]) : 1]);
  }
  if (stops.length === 0) {
    throw new Error(`@keyframes ${name} 에 지점이 없다`);
  }
  return stops;
}

/** 웹 `motion.ts` 의 `export const NAME = [수, …] as const;`. 없으면 터진다. */
function webNumberList(name: string): number[] {
  const found = new RegExp(`export const ${name} = \\[([\\d., ]+)\\] as const;`).exec(WEB_MOTION_TS);
  if (!found) {
    throw new Error(`웹 motion.ts 에 ${name} 이 없다`);
  }
  return found[1].split(',').map(Number);
}

/** 웹 `motion.ts` 의 모양 표 `{inputRange: […], outputRange: […]}`. 없으면 터진다. */
function webShape(name: string): {inputRange: number[]; outputRange: number[]} {
  const found = new RegExp(
    `export const ${name} = \\{\\s*inputRange: \\[([\\d., ]+)\\],\\s*outputRange: \\[([\\d., ]+)\\],\\s*\\} as const;`,
  ).exec(WEB_MOTION_TS);
  if (!found) {
    throw new Error(`웹 motion.ts 에 ${name} 이 없다`);
  }
  return {inputRange: found[1].split(',').map(Number), outputRange: found[2].split(',').map(Number)};
}

/** 웹 사다리 `--motion-ease-standard: cubic-bezier(…)` 의 네 점. 없으면 터진다. */
function webEaseStandard(): number[] {
  const found = /--motion-ease-standard:\s*cubic-bezier\(([\d., ]+)\)/.exec(WEB_MOTION_CSS);
  if (!found) {
    throw new Error('웹 motion.css 에 --motion-ease-standard 가 없다');
  }
  return found[1].split(',').map(Number);
}

/** 웹 표본 키프레임을 `tMs`(0 ~ 길이)에서 읽는다 — 표본 사이 linear(유틸의 곡선이 linear 인 것은 웹 시험이 잰다). */
function webSampledScale(stops: Array<[number, number]>, durationMs: number, tMs: number): number {
  const x = Math.min(Math.max(tMs / durationMs, 0), 1);
  for (let i = 1; i < stops.length; i += 1) {
    if (x <= stops[i][0]) {
      const [a, va] = stops[i - 1];
      const [b, vb] = stops[i];
      return va + ((x - a) / (b - a)) * (vb - va);
    }
  }
  return stops[stops.length - 1][1];
}

/** 모양 표를 진행값에서 읽는다 — RN `interpolate` 와 같이 지점 사이 linear. */
function phoneShape(shape: {inputRange: readonly number[]; outputRange: readonly number[]}, progress: number): number {
  const {inputRange, outputRange} = shape;
  for (let i = 1; i < inputRange.length; i += 1) {
    if (progress <= inputRange[i]) {
      const f = (progress - inputRange[i - 1]) / (inputRange[i] - inputRange[i - 1]);
      return outputRange[i - 1] + f * (outputRange[i] - outputRange[i - 1]);
    }
  }
  return outputRange[outputRange.length - 1];
}

/** RN `SpringAnimation` 의 위치 · 속도(정지에서 0 → 1, 부족감쇠). `tMs` 는 ms, 속도는 진행값/초. */
function phoneSpring(tMs: number): {position: number; velocity: number} {
  const {stiffness: k, damping: c, mass: m} = REACTION_SPRING;
  const zeta = c / (2 * Math.sqrt(k * m));
  const omega0 = Math.sqrt(k / m);
  const omega1 = omega0 * Math.sqrt(1 - zeta * zeta);
  const t = tMs / 1000;
  const envelope = Math.exp(-zeta * omega0 * t);
  const position = 1 - envelope * (((zeta * omega0) / omega1) * Math.sin(omega1 * t) + Math.cos(omega1 * t));
  const velocity =
    zeta * omega0 * envelope * ((Math.sin(omega1 * t) * zeta * omega0) / omega1 + Math.cos(omega1 * t)) -
    envelope * (Math.cos(omega1 * t) * zeta * omega0 - omega1 * Math.sin(omega1 * t));
  return {position, velocity};
}

/** RN `SpringAnimation.onUpdate` 의 멈춤 규칙(속도 · 거리 문턱 둘 다)으로, 첫 프레임이 `phaseMs` 인 화면에서 끝나는 시각. */
function phoneSpringEndMs(
  frameMs: number,
  phaseMs: number,
  rest: {restDisplacementThreshold: number; restSpeedThreshold: number} = REACTION_SPRING_REST,
): number {
  for (let t = phaseMs; t < 2000; t += frameMs) {
    const {position, velocity} = phoneSpring(t);
    if (Math.abs(velocity) <= rest.restSpeedThreshold && Math.abs(1 - position) <= rest.restDisplacementThreshold) {
      return t;
    }
  }
  throw new Error('반응 스프링이 2초 안에 멈추지 않는다');
}

/** 한 프레임(60Hz). 두 표면의 박자가 이 안에서 맞아야 한다. */
const ONE_FRAME_MS = 16;

describe('보내기 표시 자리의 웹 짝 (#7051, 보내기 3판 「말풍선 옆 16 · 마지막 글줄 가운데」)', () => {
  it('말풍선 ↔ 첫 아이콘 16이 코어 · 폰 · 웹 말풍선에서 한 값이다', () => {
    expect(SEND_MARK_PLACE.fromBubble).toBe(16);
    expect(SEND_ICON_FROM_BUBBLE).toBe(SEND_MARK_PLACE.fromBubble);
    const bubbles = fs.readFileSync(
      path.join(__dirname, '../../web/src/design/styles/bubbles.css'),
      'utf8',
    );
    expect(webPx('send-mark-from-bubble', bubbles)).toBe(SEND_MARK_PLACE.fromBubble);
  });

  it('아이콘 16 · 아이콘 사이 28 · 누르는 자리 44(웹 600 미만 `--tap-target`)가 같다', () => {
    expect(SEND_MARK.icon).toBe(SEND_MARK_PLACE.icon);
    expect(SEND_ICON_GAP).toBe(SEND_MARK_PLACE.iconGap);
    expect(SEND_MARK.hit).toBe(SEND_MARK_PLACE.hit);
    expect(webPx('tap-target')).toBe(SEND_MARK.hit);
  });
});

describe('첫 화면 장면의 색이 웹과 같다 (#8126)', () => {
  /** `--entry-<name>` 의 [낮, 밤]. 한 값이면 둘이 같다. */
  const webEntry = (name: string): [string, string] => {
    const hex = '(#[\\da-f]{6})';
    const found = new RegExp(`--entry-${name}:\\s*(?:light-dark\\(${hex}, ${hex}\\)|${hex});`).exec(WEB_TOKENS_CSS);
    if (!found) throw new Error(`--entry-${name} 를 웹 tokens.css 에서 못 찾았다`);
    return [found[1] ?? found[3], found[2] ?? found[3]];
  };

  it('큰 글자 · 위성의 빛 · 한 색 하늘은 낮과 밤이 저마다 같다', () => {
    const {light, dark} = ENTRY_SCENE;
    expect([light.word, dark.word]).toEqual(webEntry('word'));
    expect([light.moonGlow, dark.moonGlow]).toEqual(webEntry('moon-glow'));
    expect([light.plain, dark.plain]).toEqual(webEntry('sky-top'));
  });

  it('밤의 별 세 색과 위아래를 닫는 두 색이 같다', () => {
    const night = (name: string) => webEntry(name)[1];
    expect(ENTRY_SCENE.starTints).toEqual([night('star'), night('star-warm'), night('dust-cool')]);
    expect([ENTRY_SCENE.shade.top, ENTRY_SCENE.shade.bottom]).toEqual([night('sky-low'), /--entry-glow-far: light-dark\(#[\da-f]{8}, (#[\da-f]{6})\)/.exec(WEB_TOKENS_CSS)?.[1]]);
  });
});

describe('움직임 · send-arrive 값의 웹 짝 (#7027)', () => {
  it('오름 길이는 폰과 웹 TS, CSS에서 모두 300ms다', () => {
    expect(SEND_ARRIVE_MS).toBe(300);
    expect(webMotionNumber('SEND_ARRIVE_MS')).toBe(SEND_ARRIVE_MS);
    expect(webLadderMs('send-arrive')).toBe(SEND_ARRIVE_MS);
  });

  it.each([
    ['SEND_ARRIVE_RISE_FACTOR_HEAD', SEND_ARRIVE_RISE_FACTOR_HEAD, 2.5],
    ['SEND_ARRIVE_WINDOW_MS', SEND_ARRIVE_WINDOW_MS, 1000],
    ['SEND_ARRIVE_HOLD_SLACK_MS', SEND_ARRIVE_HOLD_SLACK_MS, 60],
  ] as const)('%s 값이 폰과 웹에서 같다', (name, phone, expected) => {
    expect(phone).toBe(expected);
    expect(webMotionNumber(name)).toBe(phone);
  });

  it('오름 곡선의 네 좌표가 같다', () => {
    // 폰은 함수를 내보내므로 Easing.bezier에 넘긴 좌표를 직접 읽는다.
    const phone = fs.readFileSync(path.join(__dirname, '../src/design/motion.ts'), 'utf8');
    const ease = /export const SEND_ARRIVE_EASE = Easing\.bezier\(([\d., ]+)\);/.exec(phone);
    const css = /--motion-ease-send-arrive:\s*cubic-bezier\(([\d., ]+)\);/.exec(WEB_MOTION_CSS);
    const points = webNumberList('SEND_ARRIVE_EASE');
    expect(points).toEqual([0.215, 0.61, 0.355, 1]);
    expect(ease?.[1].split(',').map(Number)).toEqual(points);
    expect(css?.[1].split(',').map(Number)).toEqual(points);
  });

  it('자기 높이의 1.5배 아래에서 크기 0.85로 시작한다', () => {
    expect(SEND_ARRIVE_RISE_FACTOR).toBe(1.5);
    expect(webMotionNumber('SEND_ARRIVE_RISE_FACTOR')).toBe(SEND_ARRIVE_RISE_FACTOR);
    expect(SEND_BUBBLE_START_SCALE).toBe(0.85);
    expect(webMotionNumber('SEND_ARRIVE_POP_FROM')).toBe(SEND_BUBBLE_START_SCALE);
    expect(webKeyframeScales('motion-send-arrive-pop')[0]).toEqual([0, SEND_BUBBLE_START_SCALE]);
  });
});

describe('움직임 — 반응 값의 웹 짝 (#6738)', () => {
  it('읽기 경로가 조용히 실패하지 않는다', () => {
    expect(() => webMotionNumber('REACTION_THAT_DOES_NOT_EXIST_MS')).toThrow();
    expect(() => webLadderMs('nonexistent')).toThrow();
    expect(() => webUtilityMs('motion-reaction-pop', 'motion-nonexistent')).toThrow();
    expect(() => webKeyframeScales('motion-nonexistent')).toThrow();
  });

  it('반응 스프링: 감쇠비 0.5 ~ 0.55 · 넘침 막기 꺼짐 · 웹과 같은 값', () => {
    const {stiffness, damping, mass} = REACTION_SPRING;
    const zeta = damping / (2 * Math.sqrt(stiffness * mass));
    expect(zeta).toBeGreaterThanOrEqual(0.5);
    expect(zeta).toBeLessThanOrEqual(0.55);
    expect(REACTION_SPRING.overshootClamping).toBe(false);
    expect({stiffness, damping, mass}).toEqual(webReactionSpring());
    expect({stiffness, damping, mass}).toEqual({stiffness: 900, damping: 31, mass: 1});
  });

  it('출발 크기가 웹과 같다', () => {
    expect(REACTION_POP_FROM).toBe(webMotionNumber('REACTION_POP_FROM'));
    expect(BIG_EMOJI_POP_FROM).toBe(webMotionNumber('BIG_EMOJI_POP_FROM'));
    expect(webKeyframeScales('motion-reaction-spring')[0]).toEqual([0, REACTION_POP_FROM]);
    expect(webKeyframeScales('motion-big-emoji-spring')[0]).toEqual([0, BIG_EMOJI_POP_FROM]);
  });

  it.each([
    ['REACTION_POP_FADE_MS', REACTION_POP_FADE_MS, 'motion-reaction-pop', 'motion-fade-in'],
    ['REACTION_LEAVE_MS', REACTION_LEAVE_MS, 'motion-reaction-leave', 'motion-reaction-leave-out'],
    ['REACTION_LEAVE_MS', REACTION_LEAVE_MS, 'motion-reaction-emoji-out', 'motion-reaction-emoji-out'],
    ['REACTION_ARRIVE_MS', REACTION_ARRIVE_MS, 'motion-reaction-arrive', 'motion-reaction-arrive-in'],
    ['REACTION_COUNT_MS', REACTION_COUNT_MS, 'motion-count-up-in', 'motion-count-from-below'],
    ['REACTION_COUNT_MS', REACTION_COUNT_MS, 'motion-count-up-out', 'motion-count-to-above'],
    ['REACTION_COUNT_MS', REACTION_COUNT_MS, 'motion-count-down-in', 'motion-count-from-above'],
    ['REACTION_COUNT_MS', REACTION_COUNT_MS, 'motion-count-down-out', 'motion-count-to-below'],
    ['REACTION_EMOJI_BUMP_MS', REACTION_EMOJI_BUMP_MS, 'motion-reaction-emoji-bump', 'motion-reaction-emoji-bump'],
  ] as const)('%s(%i) 가 웹 %s 의 길이와 같다', (_name, phone, utility, keyframes) => {
    expect(phone).toBe(webUtilityMs(utility, keyframes));
  });

  it('길이는 전부 웹 사다리 칸 120 · 180 · 240 위에 있다(새 칸 0)', () => {
    const ladder = new Set([webLadderMs('instant'), webLadderMs('fast'), webLadderMs('standard')]);
    expect([...ladder].sort((a, b) => a - b)).toEqual([120, 180, 240]);
    for (const value of [
      REACTION_POP_FADE_MS,
      REACTION_LEAVE_MS,
      REACTION_ARRIVE_MS,
      REACTION_COUNT_MS,
      REACTION_EMOJI_BUMP_MS,
      REACTION_SHEET_ITEM_MS,
      REACTION_SHEET_EMOJI_PRESS_MS,
    ]) {
      expect(ladder.has(value)).toBe(true);
    }
    // 시트는 폰 전용(웹 짝 없음) — 관계로 잰다: 하나씩 뜸은 fast 칸, 누른 이모지는 standard 칸.
    expect(REACTION_SHEET_ITEM_MS).toBe(webLadderMs('fast'));
    expect(REACTION_SHEET_EMOJI_PRESS_MS).toBe(webLadderMs('standard'));
  });

  it('모양이 웹과 같다: 이모지 튐 표 · 가감속 점 · 조용히 뜸 · 사라짐 · 👀 빠짐', () => {
    expect(REACTION_EMOJI_BUMP).toEqual({inputRange: [0, 0.35, 0.7, 1], outputRange: [1, 1.22, 0.97, 1]});
    expect(REACTION_EMOJI_BUMP).toEqual(webShape('REACTION_EMOJI_BUMP_SHAPE'));
    expect([...REACTION_SHAPE_BEZIER]).toEqual(webEaseStandard());
    expect([...REACTION_SHAPE_BEZIER]).toEqual(webNumberList('REACTION_SHAPE_EASE'));
    expect(webKeyframeScales('motion-reaction-arrive-in')[0]).toEqual([0, REACTION_SETTLE_SCALE]);
    expect(webKeyframeScales('motion-reaction-leave-out').at(-1)).toEqual([1, REACTION_SETTLE_SCALE]);
    expect(webKeyframeScales('motion-reaction-emoji-out').at(-1)).toEqual([1, REACTION_EMOJI_OUT_SCALE]);
  });

  it('시트의 누른 이모지: 50% 지점에 120%, 끝 100% (폰 전용)', () => {
    expect(REACTION_SHEET_EMOJI_PRESS).toEqual({inputRange: [0, 0.5, 1], outputRange: [1, 1.2, 1]});
  });

  it('어긋남 값 15 · 40 · 60 · 80 · 1000 이 웹과 같다', () => {
    const pairs: ReadonlyArray<readonly [string, number]> = [
      ['REACTION_SHEET_STAGGER_MS', REACTION_SHEET_STAGGER_MS],
      ['REACTION_CHIP_STAGGER_MS', REACTION_CHIP_STAGGER_MS],
      ['REACTION_FOLLOW_DELAY_MS', REACTION_FOLLOW_DELAY_MS],
      ['REACTION_PAUSE_DELAY_MS', REACTION_PAUSE_DELAY_MS],
      ['REACTION_RECENT_WINDOW_MS', REACTION_RECENT_WINDOW_MS],
    ];
    for (const [name, phone] of pairs) {
      expect([name, phone]).toEqual([name, webMotionNumber(name)]);
    }
    expect(pairs.map(([, value]) => value)).toEqual([15, 40, 60, 80, 1000]);
    // 「방금」 창은 보낸 글 등장의 자격 창과 같은 값이다(ADR-0179 증보 O4).
    expect(REACTION_RECENT_WINDOW_MS).toBe(SEND_ARRIVE_WINDOW_MS);
  });
});

// 박자(#6738 수리 1): 지점 값만 대조하면 「가감속을 지점 사이마다」(옛 웹 키프레임, 꼭대기 약 84ms)와 「움직임 전체에」(시안, 약 24ms)가
// 둘 다 초록이었다. 그래서 시각으로 잰다 — 웹은 motion.css 의 표본을 시간에서 읽고, 폰은 이 파일의 값이 RN 에서 그릴 곡선이다.
describe('움직임 — 반응 박자가 웹과 한 프레임 안이다 (#6738)', () => {
  it('이모지 튐: 0 ~ 240ms 내내 웹 표본과 폰 「interpolate(가감속(t))」의 크기 차이가 0.5% 안이다', () => {
    const durationMs = webUtilityMs('motion-reaction-emoji-bump', 'motion-reaction-emoji-bump');
    expect(durationMs).toBe(REACTION_EMOJI_BUMP_MS);
    const web = webKeyframeScales('motion-reaction-emoji-bump');
    let worst = 0;
    for (let tMs = 0; tMs <= durationMs; tMs += 1) {
      const phone = phoneShape(REACTION_EMOJI_BUMP, REACTION_SHAPE_EASING(tMs / durationMs));
      worst = Math.max(worst, Math.abs(phone - webSampledScale(web, durationMs, tMs)));
    }
    expect(worst).toBeLessThan(0.005);
  });

  it('이모지 튐: 꼭대기 시각 · 넘침 · 끝나는 때가 한 프레임 안이다', () => {
    const durationMs = webUtilityMs('motion-reaction-emoji-bump', 'motion-reaction-emoji-bump');
    const web = webKeyframeScales('motion-reaction-emoji-bump');
    const webPeak = web.reduce((best, stop) => (stop[1] > best[1] ? stop : best));
    let phonePeakMs = 0;
    let phonePeak = 0;
    for (let tMs = 0; tMs <= REACTION_EMOJI_BUMP_MS; tMs += 0.25) {
      const value = phoneShape(REACTION_EMOJI_BUMP, REACTION_SHAPE_EASING(tMs / REACTION_EMOJI_BUMP_MS));
      if (value > phonePeak) {
        phonePeak = value;
        phonePeakMs = tMs;
      }
    }
    // 시안의 꼭대기는 진행값 0.35 가 닿는 약 24ms 다(옛 웹 키프레임은 84ms).
    expect(phonePeakMs).toBeGreaterThan(20);
    expect(phonePeakMs).toBeLessThan(28);
    expect(Math.abs(webPeak[0] * durationMs - phonePeakMs)).toBeLessThanOrEqual(ONE_FRAME_MS);
    expect(Math.abs(webPeak[1] - phonePeak)).toBeLessThan(0.005);
    expect(webPeak[1]).toBe(1.22);
    // 끝: 둘 다 길이에서 끝값 100% 로 선다.
    expect(durationMs).toBe(REACTION_EMOJI_BUMP_MS);
    expect(web.at(-1)).toEqual([1, 1]);
    expect(phoneShape(REACTION_EMOJI_BUMP, REACTION_SHAPE_EASING(1))).toBe(1);
  });

  it('반응 스프링: 꼭대기 시각 · 넘침이 웹 표본과 한 프레임 안이다 (60% · 70% 출발 둘 다)', () => {
    const windowMs = webMotionNumber('REACTION_SPRING_WINDOW_MS');
    const {stiffness: k, damping: c, mass: m} = REACTION_SPRING;
    const zeta = c / (2 * Math.sqrt(k * m));
    const peakMs = (Math.PI / (Math.sqrt(k / m) * Math.sqrt(1 - zeta * zeta))) * 1000;
    for (const [keyframes, from] of [
      ['motion-reaction-spring', REACTION_POP_FROM],
      ['motion-big-emoji-spring', BIG_EMOJI_POP_FROM],
    ] as const) {
      const web = webKeyframeScales(keyframes);
      const webPeak = web.reduce((best, stop) => (stop[1] > best[1] ? stop : best));
      const phonePeak = from + (1 - from) * phoneSpring(peakMs).position;
      expect(Math.abs(webPeak[0] * windowMs - peakMs)).toBeLessThanOrEqual(ONE_FRAME_MS);
      expect(Math.abs(webPeak[1] - phonePeak)).toBeLessThan(0.001);
    }
  });

  it('반응 스프링: 폰이 끝값에 서는 때가 웹 창(240ms)과 한 프레임 안이다 — 60 · 120Hz 어느 위상에서도', () => {
    const windowMs = webMotionNumber('REACTION_SPRING_WINDOW_MS');
    expect(windowMs).toBe(webLadderMs('standard'));
    const ends: number[] = [];
    for (const frameMs of [1000 / 60, 1000 / 120]) {
      for (let phaseMs = 0.25; phaseMs <= frameMs; phaseMs += 0.25) {
        ends.push(phoneSpringEndMs(frameMs, phaseMs));
      }
    }
    expect(Math.min(...ends)).toBeGreaterThanOrEqual(windowMs - ONE_FRAME_MS);
    expect(Math.max(...ends)).toBeLessThanOrEqual(windowMs + ONE_FRAME_MS);
    // 대조: RN 기본 문턱(0.001)이면 한참 뒤에 선다 — 이 문턱이 박자를 만든다.
    const defaultEnd = phoneSpringEndMs(1000 / 60, 1000 / 60, {restDisplacementThreshold: 0.001, restSpeedThreshold: 0.001});
    expect(defaultEnd).toBeGreaterThan(windowMs + ONE_FRAME_MS);
    expect(REACTION_SPRING_REST).toEqual({restDisplacementThreshold: 0.025, restSpeedThreshold: 0.4});
  });
});

