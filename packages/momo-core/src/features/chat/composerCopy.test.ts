import { describe, expect, it } from "vitest";
import {
  COMPOSER_OFFLINE_KEY,
  COMPOSER_PLACEHOLDER_JOINER,
  HINT_SEPARATOR,
  MENTION_AFFORDANCE_KEY,
  MESSAGE_EDITOR_KEYS_HINT_KEY,
  THREAD_COMPOSER_PLACEHOLDER_KEY,
  composerFieldLabel as composerFieldLabelWith,
  composerPlaceholder as composerPlaceholderWith,
  composerPlaceholderClauses as composerPlaceholderClausesWith,
  conversationComposerClauses,
  fitComposerPlaceholder,
} from "./composerCopy";
import { APPROVAL_OFFLINE_KEY } from "../timeline/approvalNote";
import { makeDirectory } from "../workspace/directory";
import type { Channel, RosterMember } from "../../lib/api";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n";
import { createMessageCopy } from "../../testkit";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const { formatMessage } = createMessageService({ messageLocale: "ko-KR", catalog: koCatalog });
const APPROVAL_OFFLINE_COPY = ko(APPROVAL_OFFLINE_KEY);

// 컴포저 문장은 사전(`chat.json`)에 있고 코어는 키를 돌려주거나 말하는 함수가 언어 서비스를 받는다(#6058). 이 시험은 제품과 같은
// 한국어 생성물로 풀어서 예전 한국어 문장을 그대로 단정한다.
type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
const COMPOSER_OFFLINE_COPY = ko(COMPOSER_OFFLINE_KEY);
const MENTION_AFFORDANCE = ko(MENTION_AFFORDANCE_KEY);
const THREAD_COMPOSER_PLACEHOLDER = ko(THREAD_COMPOSER_PLACEHOLDER_KEY);
const MESSAGE_EDITOR_KEYS_HINT = ko(MESSAGE_EDITOR_KEYS_HINT_KEY);
const composerPlaceholder = (...args: Tail<Parameters<typeof composerPlaceholderWith>>) => composerPlaceholderWith(formatMessage, ...args);
const composerPlaceholderClauses = (...args: Tail<Parameters<typeof composerPlaceholderClausesWith>>) => composerPlaceholderClausesWith(formatMessage, ...args);
const composerFieldLabel = (...args: Tail<Parameters<typeof composerFieldLabelWith>>) => composerFieldLabelWith(formatMessage, ...args);

// =============================================================================
// U4-6 리뷰 H-1 — 두 클라가 같은 상황에서 같은 말을 하는가.
//
// 값이 여기 있는 것만으로는 갈라짐이 안 막힌다. 막히는 것은 **클라가 이 값을
// 소비할 때**이고, 그래서 이 파일은 문장의 모양만 지키고 소비는 각 클라의
// 스위트가 소스로 지킨다(웹 `features/chat/composerCopy.test.ts` · 폰
// `__tests__/composerDraftOffline.test.tsx`).
// =============================================================================

describe("컴포저 오프라인 문장", () => {
  it("이 앱의 오프라인 문장 모양을 지킨다 — 지금 못 하는 것 → 다시 연결되면 여기서", () => {
    // 이 모양이 곧 웹 문장을 기각한 근거다: "쓰던 글은 그대로 남습니다."로
    // 끝나면 언제·어디서 다시 보낼 수 있는지가 없다. 같은 상황에서 승인 카드는
    // 그것을 말해 주는데 컴포저만 안 말하면, 두 줄은 같은 앱의 말이 아니다.
    expect(COMPOSER_OFFLINE_COPY).toMatch(/^연결이 끊겨 지금은 .+? 수 없어요\./);
    expect(COMPOSER_OFFLINE_COPY).toMatch(/다시 연결되면 여기서 .+ 수 있어요\.$/);
    // 승인 고리의 문체는 해요체예요. 막힌 때와 다시 할 자리는 같은 문법이에요.
    expect(APPROVAL_OFFLINE_COPY).toMatch(/^연결이 끊겨 지금은 .+? 수 없어요\./);
    expect(APPROVAL_OFFLINE_COPY).toMatch(/다시 연결되면 여기서 .+ 수 있어요\.$/);
  });

  it("초안이 어떻게 되는지까지 말한다 — 컴포저에만 있는 절이다", () => {
    // 승인에는 없는 조각이다. 승인은 내가 쓰던 것이 없고, 컴포저에는 있다.
    expect(COMPOSER_OFFLINE_COPY).toContain("쓰던 글은 그대로");
  });

  it("em-dash 를 쓰지 않는다 — 이 제품의 사용자 문장에서 금지 글자다", () => {
    expect(COMPOSER_OFFLINE_COPY).not.toMatch(/[—–]/);
  });

  // 「색도 자리도 모른다」는 여기서 단정하지 않는다 — 소스를 읽으려면 `node:fs`
  // 와 `import.meta` 가 필요하고, 그 둘은 이 패키지에서 금지다(`purity.mjs`:
  // 코어는 웹과 React Native 양쪽에서 컴파일되어야 한다). 코어가 화면을 모르는
  // 것은 그 게이트 자체가 지키고 있고, 이 파일이 지킬 것은 문장의 모양이다.
});

// =============================================================================
// #1384 CRUN-3 — 빈 컴포저의 광고와 키보드 힌트의 표기법.
//
// 여기서 재는 것은 낱말의 취향이 아니라 **모양**이다: 광고가 상자를 넘지 않는가,
// 힌트가 한 문법·한 이음쇠로 적혀 있는가, 없는 어포던스를 광고하지 않는가.
// =============================================================================

/**
 * 자가 **안 세는** 글자들 (#1479).
 *
 * 이 어림자의 기본 규칙은 「비ASCII 는 한 배수(1em)」인데, 조판용 서식 문자는
 * 비ASCII 이면서 폭이 0 이다. 규칙을 그대로 두면 `MENTION_AFFORDANCE` 가 실제보다
 * 14~16px 넓게 재이고, 그러면 아래 예산 단정이 재는 것은 문장이 아니라 자의
 * 버그가 된다 — 「한 마디 더 늘리면 넘친다」를 지키는 줄이 한 마디 일찍 운다.
 *
 * 둘 다 이 레포가 실제로 렌더에 쓰는 문자다: U+2060 은 코어의 이 문장이(줄바꿈
 * 기회를 **지운다**), U+200B 는 두 클라의 레이아웃 장치가(기회를 **심는다** —
 * 웹 `TypingLine.tsx` · 폰 `withLatinWordBreaks`).
 */
const ZERO_WIDTH = new Set(["\u2060", "\u200b"]);

/**
 * 문자열이 차지할 폭의 어림(px), 글자 크기는 호출자가 준다.
 *
 * 정밀한 자가 아니다 — 정밀한 자는 브라우저에만 있고 코어는 브라우저를 모른다
 * (`purity.mjs`). Chromium 실측과 대조하면 이 어림은 **10% 안쪽으로 크게** 나온다
 * (채택된 문장: 어림 205px · 실측 189.3px). 크게 나오는 쪽이라 이 자는 안전한
 * 방향으로 틀린다: 여기서 초록이면 화면에서도 들어간다.
 *
 * 지키는 것은 「이 문장이 정확히 몇 px인가」가 아니라 **「누군가 이 광고를 한
 * 마디 더 늘리면 상자를 넘는다」**이다.
 */
function estimateWidthPx(text: string, fontPx: number): number {
  let em = 0;
  for (const char of text) {
    if (ZERO_WIDTH.has(char)) continue;
    if (char === " ") em += 0.28;
    else if (char.charCodeAt(0) < 128) em += 0.55;
    else em += 1;
  }
  return em * fontPx;
}

/**
 * 이 문장이 들어가야 하는 상자 둘. **한 문장을 두 클라가 함께 쓰므로 예산도
 * 둘이다** — 웹에만 맞추면 폰에서 잘린다(#1384 리뷰 M-2).
 *
 * 각 뺄셈은 `composerCopy.ts` 의 머리말에 산술 그대로 적혀 있다. 폰이 더 넓은데
 * 더 빡빡한 이유는 글자가 두 단 크기 때문이다: 폰 본문 16pt 는 iOS 입력창이
 * 줌을 멈추는 크기이고(`clients/mobile/src/design/tokens.ts`) 웹 본문은 14px 다.
 */
const BUDGETS = [
  { surface: "웹", fontPx: 14, boxPx: 236 },
  { surface: "폰", fontPx: 16, boxPx: 260 },
] as const;

describe("빈 컴포저의 광고 (#1384)", () => {
  it("어디로 가는지와 @가 무엇인지를 함께 말한다", () => {
    const placeholder = composerPlaceholder("일반", "place");
    // 앞절 — 오배송을 막는 자리. 방 이름이 그대로 들어온다.
    expect(placeholder.startsWith("일반에 ")).toBe(true);
    // 뒷절 — 이 앱의 발주 동사. 이것이 없던 것이 이 티켓의 진단이다.
    expect(placeholder).toContain(MENTION_AFFORDANCE);
    expect(MENTION_AFFORDANCE.startsWith("@")).toBe(true);
  });

  it("에이전트가 앉은 대화에서는 「@로 부르기」를 덧붙이지 않는다: 누구에게 가는지만 말한다 (#8097)", () => {
    const clauses = composerPlaceholderClauses("윤서", "person", true);
    expect(clauses.map((clause) => clause.id)).toEqual(["destination"]);
    expect(fitComposerPlaceholder(clauses, () => true)).toBe("윤서에게 메시지 보내기");
    expect(composerPlaceholderClauses("윤서", "person").map((clause) => clause.id)).toEqual(["destination", "mention-affordance"]);
  });

  it("사람에게 보내는 방에서는 에가 아니라 에게다", () => {
    // DM 의 label 은 방 이름이 아니라 상대의 displayName 이다
    // (`workspace/directory.ts`). 앞 판은 그것을 모른 채 「에」를 붙였다.
    expect(composerPlaceholder("hermes", "person")).toBe(
      `hermes에게 메시지 보내기, ${MENTION_AFFORDANCE}`
    );
    expect(composerFieldLabel("hermes", "person")).toBe("hermes에게 보낼 메시지");
    // 라틴 이름이든 한글 이름이든 같다 — 이 조사는 받침이 아니라 **누가 받는가**로
    // 갈리고, 그래서 `lib/koreanParticle` 의 다른 짝들과 달리 낱말이 못 정한다.
    expect(composerPlaceholder("김인턴", "person")).toContain("김인턴에게 ");
    // 로스터가 아직 안 온 DM 은 label 이 사람 이름이 아니다. 그때는 에가 맞다.
    expect(composerPlaceholder("다이렉트 메시지", "place")).toContain(
      "다이렉트 메시지에 "
    );
  });

  it("두 클라의 상자를 **둘 다** 넘지 않는다 — 한 문장이 두 화면에 선다", () => {
    // 웹 textarea 는 rows=1 이고 상자 높이는 `value` 가 바뀔 때만 다시 잡히므로
    // (`useAutoGrow`), 빈 컴포저에서 넘친 둘째 줄은 접히는 것이 아니라 상자 밖으로
    // **잘린다**(디자인 시스템 §5.3 7위: 의존형태소 절단, 기계가 안 잡는 축).
    // 폰의 multiline TextInput 은 **다르다** — 콘텐츠 높이로 자라 둘째 줄이 상자
    // 안에 선다(`composerCopy.ts` 의 「폰은 왜 이 규칙을 안 부르나」). 그래도 폰
    // 예산을 여기서 함께 재는 이유는 잘림이 아니라 **한 문장을 두 화면이 함께
    // 쓴다**는 것이다: 이 광고가 한 마디 길어지면 폰에서는 잘리는 대신 상자가
    // 커지고, 그것도 승인받지 않은 변화다.
    for (const { surface, fontPx, boxPx } of BUDGETS) {
      const adopted = composerPlaceholder("일반", "place");
      expect(
        estimateWidthPx(adopted, fontPx),
        `${surface}: 채택된 문장이 상자를 넘는다`
      ).toBeLessThan(boxPx);
      // 그리고 이것이 왜 「@로 에이전트 부르기」가 아닌지의 근거다: 목적어를
      // 실으면 **두 화면 다** 넘친다(실측 웹 241.5 · 폰 275.0). 이 줄이 붉어지면
      // 그때는 광고를 힌트 줄로 옮기는 결정이지, 플레이스홀더를 늘리는 결정이
      // 아니다.
      expect(
        estimateWidthPx("일반에 메시지 보내기, @로 에이전트 부르기", fontPx),
        `${surface}: 목적어를 실은 안이 이제 들어간다면 그 결정을 다시 해야 한다`
      ).toBeGreaterThan(boxPx);
    }
  });

  it("필드 이름은 사용법을 읽어 주지 않는다", () => {
    const label = composerFieldLabel("일반", "place");
    expect(label).toBe("일반에 보낼 메시지");
    // 이름은 「이 상자가 무엇인가」다. 여기에 @ 광고까지 넣으면 화면을 보지 않는
    // 사람에게 필드 이름이 문장 둘로 읽힌다.
    expect(label).not.toContain("@");
  });

  it("스레드 문장은 두 클라가 **함께** 하는 일만 말한다", () => {
    // 앞 판의 이 자리는 「스레드에는 멘션이 없다(두 클라 모두)」라고 적고 있었고
    // 그것은 거짓이었다(#1384 리뷰 H-1): 폰 `conversation/ThreadPanel.tsx` 는
    // 채널 컴포저를 그대로 세우고 `directory` 를 넘기므로 폰 스레드에서 @ 는
    // 목록을 연다. 웹 `timeline/ThreadComposer.tsx` 에는 그 길이 없다.
    //
    // 그 비대칭은 동작이라 이 티켓이 고치지 않는다(패리티 goal 의 자리). 대신
    // 공유 문장은 **웹도 하는 일**까지만 광고한다 — 절반의 화면에서 거짓이 되는
    // 문장을 두 클라가 함께 렌더할 수는 없다.
    expect(THREAD_COMPOSER_PLACEHOLDER).not.toContain("@");
  });

  it("em-dash 를 쓰지 않는다", () => {
    for (const copy of [
      composerPlaceholder("일반", "place"),
      composerPlaceholder("hermes", "person"),
      composerFieldLabel("일반", "place"),
      THREAD_COMPOSER_PLACEHOLDER,
      MENTION_AFFORDANCE,
    ]) {
      expect(copy).not.toMatch(/[—–]/);
    }
  });
});

// =============================================================================
// #1479 — 광고 절이 절 **안**에서 끊기지 않게, 낱말을 묶는다.
//
// PR #1477 design-review 실측(폰, AX 동적 타입): iOS 의 `hangul-word` 줄바꿈
// 전략은 `@` 를 독립 낱말로 보므로 `@` 뒤가 어절 경계가 되고, 좁은 글폭에서
// 광고 절이 「보내기, @」 / 「로 부르기」로 끊긴다. 「로」는 목적어를 잃은
// 조사다 — §5.3 7위(의존형태소 절단). #1418 이 웹에서 잡은 것은 절과 절
// **사이**의 이 결함이었고, 이번 것은 절 **안**에서 났다. 절 계약은 절 사이만
// 지키므로 여기는 문장 자신이 지켜야 한다.
//
// 처방은 문장 재구성이 아니라 WORD JOINER(U+2060)다. `@` 는 이 광고가 광고하는
// 그 키라 문장에서 뺄 수 없고, 목적어를 실은 재구성이 두 예산을 넘는다는 것은
// 위 스위트가 계속 재는 사실이다. U+2060 은 폭이 없고(예산 불변) 소리도
// 없으며(서식 문자 — VoiceOver 가 읽지 않고, 이 상자의 이름은 어차피
// `composerFieldLabel` 이 따로 든다) 줄바꿈 기회 하나만 지운다. 전례: 이 레포는
// 이미 zero-width 문자를 레이아웃 장치로 쓴다(웹 `TypingLine` · 폰
// `withLatinWordBreaks` 의 U+200B). 그 둘이 기회를 **심는** 자리라면 여기는
// 기회를 **지우는** 자리다.
// =============================================================================

describe("멘션 광고의 낱말 결합 (#1479)", () => {
  // 이 파일에서 joiner 는 이스케이프(\u2060)로 적는다 — 테스트는 눈으로 읽는
  // 문서이기도 해서다. 정본 소스만 리터럴로 든다: `gate-work-panel.mjs` 가
  // 코어 소스를 정규식으로 **원문 그대로** 읽어 DOM 과 대조하므로, 소스에
  // 이스케이프를 적으면 게이트의 자와 화면이 갈라진다.
  it("@ 와 조사가 WORD JOINER 로 묶여 있다 — 그 사이는 어절 경계가 아니다", () => {
    expect(MENTION_AFFORDANCE).toBe("@\u2060로 부르기");
  });

  it("눈에 보이는 글자는 그대로다 — joiner 를 걷어내면 옛 문장이다", () => {
    // 바뀐 것은 접힘의 자리 하나다. 낱말·조사·순서가 하나라도 바뀌었으면 그것은
    // 문장 재구성이고, 그 결정은 위 예산 스위트를 다시 통과해야 한다.
    expect(MENTION_AFFORDANCE.replace(/\u2060/g, "")).toBe("@로 부르기");
  });

  it("joiner 는 폭이 없다 — 예산의 자가 그것을 세지 않는다", () => {
    // 어림자가 U+2060 을 한 글자(1em)로 세면 이 문장이 실제보다 14~16px 넓게
    // 재이고, 「한 마디 더 늘리면 넘친다」를 지키는 자가 그만큼 일찍 운다.
    expect(estimateWidthPx("\u2060", 16)).toBe(0);
    expect(estimateWidthPx("@\u2060로 부르기", 16)).toBe(
      estimateWidthPx("@로 부르기", 16)
    );
  });
});

// =============================================================================
// #1422 — 넘칠 때 **무엇이** 사라지는가.
//
// 위 스위트는 「채택된 문장이 두 상자에 든다」까지 잰다. 그 상자는 방 이름이
// 「일반」일 때의 것이고, 이름은 방마다 다르다 — 그래서 넘치는 판은 예외가 아니라
// 일상이고, 그 판에서 무엇이 남는지는 아무도 재지 않고 있었다. #1418 이 실측한
// 것은 「release-2026-08에 메시지 보내기, @로」 였다: 목적어를 잃은 조사가 줄 끝에
// 남은 것(디자인 시스템 §5.3, 7위 의존형태소 절단).
//
// 그러니 여기서 재는 것은 폭이 아니라 **경계**다: 잘리는 자리가 언제나 절과 절
// 사이인가. 폭은 아래 `fitsIn` 이 위 어림자로 흉내 내고(정밀한 자는 브라우저와
// 폰에만 있다), 그 자가 정확한지는 이 스위트의 주장이 아니다 — 주장은 **어떤 자를
// 쓰든 결과가 절 경계에서 끝난다**이다.
// =============================================================================

/** 이 폭·이 글자 크기에서 후보가 한 줄에 드는가. 클라가 넘길 자의 대역. */
function fitsIn(boxPx: number, fontPx: number): (candidate: string) => boolean {
  return (candidate) => estimateWidthPx(candidate, fontPx) <= boxPx;
}

/** 절 경계에서 끝나는 문자열 전부 — 머리 절부터 문장 전체까지. */
function wholeClausePrefixes(
  clauses: readonly { readonly text: string }[]
): string[] {
  return clauses.map((_, i) =>
    clauses
      .slice(0, i + 1)
      .map((clause) => clause.text)
      .join(COMPOSER_PLACEHOLDER_JOINER)
  );
}

/** 이 스위트가 훑는 방 이름들. 넷 다 이 레포 어딘가에 실제로 있는 이름이다. */
const LABELS = [
  { label: "일반", recipient: "place" },
  { label: "hermes", recipient: "person" },
  { label: "김인턴", recipient: "person" },
  // 게이트 픽스처의 방 이름(`gate-work-panel.mjs`). #1418 이 「@로」로 끊긴 것을
  // 실측한 바로 그 이름이다.
  { label: "release-2026-08", recipient: "place" },
  // 위 머리말이 「이미 넘친다」고 적어 둔 이름(웹 256.3 · 폰 291.9).
  { label: "프로덕트-디자인", recipient: "place" },
  { label: "다이렉트 메시지", recipient: "place" },
] as const;

describe("플레이스홀더는 절 단위로 접힌다 (#1422)", () => {
  it("문장은 절들을 이음쇠로 이은 것이다 — 두 표현이 갈라지지 않는다", () => {
    // 이 단정이 없으면 `composerPlaceholder` 와 절 목록이 각자 문장을 지을 수
    // 있고, 그 순간 화면에 서는 것과 접힘이 계산되는 것이 다른 문장이 된다.
    for (const { label, recipient } of LABELS) {
      const clauses = composerPlaceholderClauses(label, recipient);
      expect(clauses.map((clause) => clause.text).join(COMPOSER_PLACEHOLDER_JOINER)).toBe(
        composerPlaceholder(label, recipient)
      );
    }
    // 이음쇠는 문장의 것이라 쉼표다. 힌트 줄의 가운뎃점이 아니다.
    expect(COMPOSER_PLACEHOLDER_JOINER).toBe(", ");
    expect(COMPOSER_PLACEHOLDER_JOINER).not.toBe(HINT_SEPARATOR);
  });

  it("버려지는 절에는 이름이 있다 — 순서가 아니라 이름으로 가리킨다", () => {
    const clauses = composerPlaceholderClauses("일반", "place");
    expect(clauses.map((clause) => clause.id)).toEqual([
      "destination",
      "mention-affordance",
    ]);
    // 뒷절은 이 파일이 이미 이름을 갖고 있던 그 값이다. 절 목록이 그것을 다시
    // 짓지 않는다.
    expect(clauses[1].text).toBe(MENTION_AFFORDANCE);
  });

  it("어느 폭에서도 절 한가운데서 끊기지 않는다", () => {
    for (const { fontPx } of BUDGETS) {
      for (const { label, recipient } of LABELS) {
        const clauses = composerPlaceholderClauses(label, recipient);
        const allowed = new Set(wholeClausePrefixes(clauses));
        // 0 부터 넉넉한 폭까지 4px 씩. 접힘이 일어나는 구간을 통과하는 것이
        // 이 반복문의 목적이라 상한은 문장 전체가 드는 폭보다 넉넉하다.
        for (let boxPx = 0; boxPx <= 480; boxPx += 4) {
          const fitted = fitComposerPlaceholder(clauses, fitsIn(boxPx, fontPx));
          expect(
            allowed.has(fitted),
            `${label} @${boxPx}px/${fontPx}px: "${fitted}" 는 절 경계에서 끝나지 않는다`
          ).toBe(true);
        }
      }
    }
  });

  it("「@로」로 끝나지 않는다 — #1418 이 실측한 그 줄이 여기서 빨강이다", () => {
    // 뒷절의 **진부분 접두사**는 전부 금지다. 「@」·「@로」·「@로 부르」 중
    // 무엇으로 끝나도 그것은 낱말이 아니다.
    const partials = Array.from(
      { length: MENTION_AFFORDANCE.length - 1 },
      (_, i) => MENTION_AFFORDANCE.slice(0, i + 1)
    );
    for (const { fontPx } of BUDGETS) {
      for (const { label, recipient } of LABELS) {
        const clauses = composerPlaceholderClauses(label, recipient);
        for (let boxPx = 0; boxPx <= 480; boxPx += 4) {
          const fitted = fitComposerPlaceholder(clauses, fitsIn(boxPx, fontPx));
          for (const partial of partials) {
            expect(
              fitted.endsWith(partial),
              `${label} @${boxPx}px/${fontPx}px: "${fitted}" 가 반쪽 절로 끝난다`
            ).toBe(false);
          }
          // 이음쇠만 남는 것도 같은 결함의 다른 얼굴이다.
          expect(fitted.endsWith(",")).toBe(false);
          expect(fitted.endsWith(" ")).toBe(false);
        }
      }
    }
  });

  it("좁아질수록 뒤에서부터 사라지고, 되돌아오지 않는다", () => {
    // 「사라지는 것은 광고이지 어디로 가는가가 아니다」를 값으로 잰다. 폭이
    // 커지면서 절이 다시 없어지는 일이 있으면 그것은 규칙이 아니라 사고다.
    for (const { fontPx } of BUDGETS) {
      for (const { label, recipient } of LABELS) {
        const clauses = composerPlaceholderClauses(label, recipient);
        const prefixes = wholeClausePrefixes(clauses);
        let previous = 0;
        for (let boxPx = 0; boxPx <= 480; boxPx += 4) {
          const kept =
            prefixes.indexOf(fitComposerPlaceholder(clauses, fitsIn(boxPx, fontPx))) + 1;
          expect(
            kept,
            `${label} @${boxPx}px/${fontPx}px: 폭이 넓어졌는데 절이 줄었다`
          ).toBeGreaterThanOrEqual(previous);
          previous = kept;
        }
      }
    }
  });

  it("머리 절은 버리지 않는다 — 상자가 0px 여도", () => {
    // 「어디로 가는가」까지 버린 빈 상자는 자기가 무엇인지 말하지 않는 상자다.
    // 그 아래는 각 클라의 마지막 방어선(웹 `composer-placeholder` 의 1lh)이 받는다.
    for (const { label, recipient } of LABELS) {
      const clauses = composerPlaceholderClauses(label, recipient);
      expect(fitComposerPlaceholder(clauses, () => false)).toBe(clauses[0].text);
      expect(fitComposerPlaceholder(clauses, () => false)).not.toBe("");
    }
  });

  it("#1418 의 판: 900px 창의 236px 상자에서 광고가 통째로 사라진다", () => {
    // 게이트 픽스처의 방 이름으로, **웹 예산 상자** 그대로. 접히는 것이 아니라
    // **없어지는** 것이 승인된 트레이드오프였다.
    //
    // 왜 여기만 웹인가 (#1422 수리 회전 L1). 앞 판은 이 단정을 `BUDGETS` 로 돌려
    // 폰 260 예산에서도 「뒷절을 버려야 한다」고 적고 있었다. 그것은 이 티켓이
    // **기각한** 설계다: 폰은 이 규칙을 런타임에 안 부른다(`composerCopy.ts` 의
    // 「폰은 왜 이 규칙을 안 부르나 — 재고 나서 안 붙였다」). RN 의 multiline
    // TextInput 은 콘텐츠 높이로 자라 둘째 줄이 상자 안에 서므로, 거기서 절을
    // 버리면 화면이 보여 줄 수 있는 것을 스스로 지운다. 테스트가 그 단정을 계속
    // 들고 있으면 다음 사람이 「폰이 계약을 안 지킨다」로 읽고 기각된 설계를
    // 되살린다 — 판정이 둘이 되는 자리다.
    //
    // 규칙 자체가 자를 안 가린다는 것(= 어떤 자를 대도 절 경계에서 끝난다)은
    // 위 「어느 폭에서도 절 한가운데서 끊기지 않는다」가 두 예산의 글자 크기로
    // 이미 전수로 잰다. 그래서 여기서 잃는 것도 없다.
    const web = BUDGETS.find((budget) => budget.surface === "웹");
    if (web === undefined) throw new Error("웹 예산이 BUDGETS 에서 사라졌다");
    const clauses = composerPlaceholderClauses("release-2026-08", "place");
    const fitted = fitComposerPlaceholder(clauses, fitsIn(web.boxPx, web.fontPx));
    expect(fitted, "웹: 넘치는 판에서 뒷절이 안 사라졌다").toBe(
      "release-2026-08에 메시지 보내기"
    );
    expect(fitted).not.toContain(MENTION_AFFORDANCE);
  });

  it("드는 폭에서는 광고를 지우지 않는다 — 이 규칙은 한쪽으로만 실수할 수 없다", () => {
    // 절 단위 생략이 「좁으면 무조건 지운다」가 되면 #1384 가 실은 광고가 넓은
    // 창에서까지 사라진다. 위 스위트가 재는 그 예산(236·260)은 채택된 문장이
    // **드는** 폭이므로, 거기서는 문장이 통째로 남아야 한다.
    for (const { surface, fontPx, boxPx } of BUDGETS) {
      const clauses = composerPlaceholderClauses("일반", "place");
      expect(
        fitComposerPlaceholder(clauses, fitsIn(boxPx, fontPx)),
        `${surface}: 드는 문장을 지웠다`
      ).toBe(composerPlaceholder("일반", "place"));
    }
  });

  it("em-dash 를 쓰지 않는다 — 접힌 판에서도", () => {
    for (const { fontPx } of BUDGETS) {
      for (const { label, recipient } of LABELS) {
        const clauses = composerPlaceholderClauses(label, recipient);
        for (let boxPx = 0; boxPx <= 480; boxPx += 4) {
          expect(
            fitComposerPlaceholder(clauses, fitsIn(boxPx, fontPx))
          ).not.toMatch(/[—–]/);
        }
      }
    }
  });
});

describe("키보드 힌트의 표기법 한 벌 (#1384)", () => {
  const LINES = [MESSAGE_EDITOR_KEYS_HINT];

  /** 키에 새겨진 대로 적는다. 새 단축키는 이 티켓이 만들지 않는다. */
  const KEYS = ["Enter", "Shift+Enter", "Esc"];

  it("이음쇠는 하나다 — 가운뎃점이고 쉼표가 아니다", () => {
    expect(HINT_SEPARATOR).toBe(" · ");
    for (const line of LINES) {
      // 앞 판의 컴포저 힌트는 쉼표로 이어져 있었고 수정 힌트는 가운뎃점이었다.
      // 같은 종류의 정보에 두 이음쇠를 쓰는 것이 이 티켓이 닫은 것이다.
      expect(line).not.toContain(",");
      expect(line.split(HINT_SEPARATOR).length).toBeGreaterThan(1);
    }
  });

  it("문법은 하나다 — <키>로 <동사>", () => {
    for (const line of LINES) {
      for (const piece of line.split(HINT_SEPARATOR)) {
        // 앞 판의 수정 힌트는 「Enter 저장」이었다: 조사가 없으면 키와 동사가
        // 나란히 선 두 낱말이라, 읽는 사람이 둘의 관계를 스스로 지어야 한다.
        const match = /^(\S+)로 (\S.*)$/.exec(piece);
        expect(match, `${piece} 가 <키>로 <동사> 모양이 아니다`).not.toBeNull();
        expect(KEYS).toContain(match?.[1]);
      }
    }
  });

  it("새 글을 쓰는 입력창의 줄은 없고, 고치는 입력창은 Esc를 말한다", () => {
    // owner 2026-12-26: 「Enter로 보내기 · Shift+Enter로 줄바꿈」은 표시하지 않는다. 고치는 상자만 남는 까닭은 Esc다.
    expect(Object.keys(koCatalog)).not.toContain("chat.hint.composerKeys");
    expect(MESSAGE_EDITOR_KEYS_HINT).toContain("Shift+Enter로 줄바꿈");
    expect(MESSAGE_EDITOR_KEYS_HINT).toContain("Esc로 취소");
  });

  it("em-dash 를 쓰지 않는다", () => {
    for (const line of LINES) expect(line).not.toMatch(/[—–]/);
  });
});

describe("대화 종류별 짧은 입력칸 안내 (#8126)", () => {
  const WS = "ws-1";
  const ME = "m-me";
  const YUN = "m-yun";
  const TAE = "m-tae";
  const JISU = "m-jisu";
  const COMETTO = "m-cometto";
  const member = (
    id: string,
    displayName: string,
    kind: "human" | "agent" = "human"
  ): RosterMember =>
    ({
      id,
      workspaceId: WS,
      kind,
      status: "active",
      displayName,
      handle: id,
      channelCount: 1,
      channelIds: [],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    }) as RosterMember;
  const directory = makeDirectory([
    member(ME, "하윤"),
    member(YUN, "윤서"),
    member(TAE, "태경"),
    member(JISU, "지수"),
    member(COMETTO, "코메토", "agent"),
  ]);
  const dm = (memberIds: string[]): Channel =>
    ({ id: "c-dm", workspaceId: WS, kind: "dm", muted: false, memberIds }) as Channel;
  const ch = (name: string): Channel =>
    ({ id: "c-ch", workspaceId: WS, kind: "public", name, muted: false }) as Channel;
  const { formatMessage: formatEn } = createMessageService({
    messageLocale: "en-US",
    catalog: enCatalog,
  });

  it("1:1 사람과의 대화: 이름만 적고 「@로 부르기」를 붙이지 않는다", () => {
    const clauses = conversationComposerClauses(formatMessage, {
      channel: dm([ME, YUN]),
      channelLabel: "윤서",
      recipient: "person",
      directory,
      selfMemberId: ME,
    });
    expect(clauses.map((c) => c.id)).toEqual(["destination"]);
    expect(fitComposerPlaceholder(clauses, () => true)).toBe("윤서에게 메시지 보내기");
  });

  it("사람 하나 + 에이전트가 있는 대화: 에이전트 · 인원(「코메토 · 3명」) 없이 사람 이름만 적는다", () => {
    const clauses = conversationComposerClauses(formatMessage, {
      channel: dm([ME, YUN, COMETTO]),
      channelLabel: "윤서, 코메토 · 3명",
      recipient: "person",
      directory,
      selfMemberId: ME,
    });
    expect(clauses.map((c) => c.id)).toEqual(["destination"]);
    expect(fitComposerPlaceholder(clauses, () => true)).toBe("윤서에게 메시지 보내기");
  });

  it("여럿이 있는 대화: 「{이름} 외 N명에게 메시지 보내기」(에이전트는 명수에 넣지 않는다)", () => {
    const twoOthers = conversationComposerClauses(formatMessage, {
      channel: dm([ME, YUN, TAE, COMETTO]),
      channelLabel: "윤서, 태경 · 3명",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(twoOthers.map((c) => c.id)).toEqual(["destination"]);
    expect(fitComposerPlaceholder(twoOthers, () => true)).toBe("윤서 외 1명에게 메시지 보내기");

    const threeOthers = conversationComposerClauses(formatMessage, {
      channel: dm([ME, YUN, TAE, JISU]),
      channelLabel: "윤서, 태경, 지수 · 4명",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(fitComposerPlaceholder(threeOthers, () => true)).toBe("윤서 외 2명에게 메시지 보내기");

    // 이름을 붙이면 사람 수가 아니라 그 이름으로 부른다(머리 · 목록과 같은 이름).
    const named = conversationComposerClauses(formatMessage, {
      channel: { ...dm([ME, YUN, TAE, JISU]), isGroup: true, name: "봄 메뉴" },
      channelLabel: "봄 메뉴",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(fitComposerPlaceholder(named, () => true)).toBe("봄 메뉴에 메시지 보내기");

    // 영어 단수/복수
    const enOne = conversationComposerClauses(formatEn, {
      channel: dm([ME, YUN, TAE]),
      channelLabel: "윤서, 태경 · 3",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(fitComposerPlaceholder(enOne, () => true)).toBe("Message 윤서 and 1 other");
    const enTwo = conversationComposerClauses(formatEn, {
      channel: dm([ME, YUN, TAE, JISU]),
      channelLabel: "윤서, 태경, 지수 · 4",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(fitComposerPlaceholder(enTwo, () => true)).toBe("Message 윤서 and 2 others");
  });

  it("채널은 지금 그대로(목적지 + 「@로 부르기」)다", () => {
    const clauses = conversationComposerClauses(formatMessage, {
      channel: ch("일반"),
      channelLabel: "일반",
      recipient: "place",
      directory,
      selfMemberId: ME,
    });
    expect(clauses.map((c) => c.id)).toEqual(["destination", "mention-affordance"]);
    expect(fitComposerPlaceholder(clauses, () => true)).toBe(
      `일반에 메시지 보내기, ${MENTION_AFFORDANCE}`
    );
  });
});
