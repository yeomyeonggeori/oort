// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { compile } from "tailwindcss";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { MessageActionAvailability } from "@momo/core/features/timeline/model";
import type { ReactionChip } from "@momo/core/features/timeline/reactions";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { AppLocale } from "@/i18n/localeStore";
import { resetEmojiFrequencyForTests } from "@/features/emoji/frequencyStore";
import {
  MessageHoverToolbar,
  type MessageActionCallbacks,
} from "./MessageActions";
import { HOVER_TOOLBAR_REACTION_SEED } from "./hoverToolbarModel";
import { ReactionChips } from "./ReactionChips";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
// 이 파일은 한국어 문구를 단정한다(#6044): 공급자 밖의 화면은 번들된 영어로 그리므로 한국어 언어 객체로 감싼다.
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
});

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "11111111-2222-3333-4444-555555555555";
const MINJUN = "aaaaaaaa-bbbb-cccc-dddd-000000000001";
const SEOYEON = "aaaaaaaa-bbbb-cccc-dddd-000000000002";

function member(
  over: Partial<RosterMember> & { id: string; displayName: string; handle: string }
): RosterMember {
  return {
    workspaceId: WS,
    kind: "human",
    status: "active",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const DIRECTORY = makeDirectory([
  member({ id: ME, displayName: "데모 사용자", handle: "demo" }),
  member({ id: MINJUN, displayName: "김민준", handle: "minjun" }),
  member({ id: SEOYEON, displayName: "이서연", handle: "seoyeon" }),
]);

function mount(node: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(createElement(LocaleProvider, { locale: ko, children: node }));
  });
  return host;
}

describe("ReactionChips", () => {
  it("renders nothing when there are no chips, so the row keeps its rhythm", () => {
    const root = mount(
      createElement(ReactionChips, {
        chips: [],
        directory: DIRECTORY,
        myMemberId: ME,
        onToggle: () => undefined,
      })
    );
    expect(root.querySelector("[data-testid='reaction-chips']")).toBeNull();
  });

  it("exposes names on hover (title) and keyboard focus, and keeps the toggle", () => {
    const onToggle = vi.fn();
    const chips: ReactionChip[] = [
      {
        emoji: "👍",
        count: 2,
        mine: true,
        memberIds: [ME, MINJUN],
      },
    ];
    const root = mount(
      createElement(ReactionChips, {
        chips,
        directory: DIRECTORY,
        myMemberId: ME,
        onToggle,
        onOpenPicker: () => undefined,
      })
    );
    const chip = root.querySelector<HTMLButtonElement>(
      "[data-testid='reaction-chip']"
    );
    expect(chip).not.toBeNull();
    if (!chip) throw new Error("missing chip");

    const names = "나(내 반응 취소), 김민준";
    expect(chip.getAttribute("title")).toBe(names);
    expect(chip.getAttribute("aria-label")).toBe(`👍 반응 2개, ${names}`);
    expect(chip.getAttribute("data-row-action")).toBe("");
    expect(chip.getAttribute("aria-pressed")).toBe("true");

    act(() => {
      chip.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(chip.getAttribute("title")).toBe(names);

    act(() => {
      chip.focus();
    });
    expect(document.activeElement).toBe(chip);
    expect(chip.getAttribute("title")).toBe(names);
    expect(chip.getAttribute("aria-label")).toBe(`👍 반응 2개, ${names}`);

    act(() => {
      chip.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("👍");

    const add = root.querySelector("[data-testid='reaction-add']");
    expect(add).not.toBeNull();
    expect(add?.getAttribute("data-row-action")).toBe("");
  });

  it("names other reactors and keeps the add hint on a chip that is not mine", () => {
    const chips: ReactionChip[] = [
      {
        emoji: "🎉",
        count: 2,
        mine: false,
        memberIds: [MINJUN, SEOYEON],
      },
    ];
    const root = mount(
      createElement(ReactionChips, {
        chips,
        directory: DIRECTORY,
        myMemberId: ME,
        onToggle: () => undefined,
      })
    );
    const chip = root.querySelector("[data-testid='reaction-chip']");
    expect(chip?.getAttribute("title")).toBe("김민준, 이서연");
    expect(chip?.getAttribute("aria-label")).toBe(
      "🎉 반응 2개, 김민준, 이서연, 나도 반응하기"
    );
    expect(chip?.getAttribute("aria-pressed")).toBe("false");
  });
});

// =============================================================================
// 반응 칩 Buzz 기준 (#4879, owner 2026-10-31)
//
// 알약 · 보이는 높이 28 · 이모지 16 · 숫자 13 굵게. 내가 단 칩은 강조 바탕 + 1px 강조 테두리 + 강조색
// 숫자, 안 단 칩은 흐린 바탕 + 테두리 없음 + `ink-muted` 숫자. 색만으로 가르지 않는다(테두리 유무 +
// `aria-pressed`). 빠른 반응(호버 막대)은 내가 단 이모지에도 바탕을 칠하지 않는다.
//
// jsdom은 스타일시트를 읽지 않으므로 클래스 단정만으로는 「클래스가 실제 규칙이 되는가」「그 값이
// 28·16·13·44인가」를 재지 못한다. 그래서 같은 클래스를 Tailwind에 실제로 컴파일해(`tokens.css` 그대로)
// 규칙이 있는지, 읽는 토큰이 몇 px인지 잰다 — 클래스 오타가 조용히 아무것도 안 그리는 일을 막는다.
// =============================================================================

const MINE_CHIP: ReactionChip = {
  emoji: "👍",
  count: 2,
  mine: true,
  memberIds: [ME, MINJUN],
};
const OTHER_CHIP: ReactionChip = {
  emoji: "🎉",
  count: 12,
  mine: false,
  memberIds: [MINJUN, SEOYEON],
};

function classesOf(el: Element | null): string[] {
  if (!el) throw new Error("요소가 없다");
  return Array.from(el.classList);
}

function mountChipRow() {
  const root = mount(
    createElement(ReactionChips, {
      chips: [MINE_CHIP, OTHER_CHIP],
      directory: DIRECTORY,
      myMemberId: ME,
      onToggle: () => undefined,
      onOpenPicker: () => undefined,
    })
  );
  const mine = root.querySelector<HTMLButtonElement>(
    "[data-testid='reaction-chip'][data-mine='true']"
  );
  const other = root.querySelector<HTMLButtonElement>(
    "[data-testid='reaction-chip'][data-mine='false']"
  );
  const add = root.querySelector<HTMLButtonElement>("[data-testid='reaction-add']");
  if (!mine || !other || !add) throw new Error("칩 줄이 그려지지 않았다");
  return { mine, other, add };
}

const numberOf = (chip: Element) => chip.querySelector("[data-numeric]");
const borderTokens = (tokens: string[]) => tokens.filter((token) => token === "border" || /^border-/.test(token));
const emojiOf = (chip: Element) => chip.firstElementChild;

/** 두 클래스 목록이 서로 다른 토큰 전부(대칭차). */
function differingTokens(a: string[], b: string[]): Set<string> {
  const left = new Set(a);
  const right = new Set(b);
  return new Set([
    ...a.filter((token) => !right.has(token)),
    ...b.filter((token) => !left.has(token)),
  ]);
}

describe("ReactionChips: Buzz 기준 모양 (#4879)", () => {
it("내가 단 칩: 강조 바탕 + 강조색 글자(숫자) + 테두리 없음(2판 R-4), aria-pressed=true", () => {
    const { mine } = mountChipRow();
    const own = classesOf(mine);
    expect(borderTokens(own)).toEqual([]);
    expect(own).toContain("bg-accent-soft");
    expect(own).not.toContain("bg-surface-muted");
    // 숫자 색은 칩(버튼)의 글자색이고 숫자 칸은 그것을 물려받는다(자기 색 클래스가 없다).
    expect(own).toContain("text-signal-text");
    expect(own).not.toContain("text-ink-muted");
    // `text-accent`는 글자에 쓰지 않는다(--signal은 3:1 비텍스트 색, 글자는 --signal-text).
    expect(own).not.toContain("text-accent");
    expect(
      classesOf(numberOf(mine)).filter((token) => /^text-(ink|signal|accent)/.test(token))
    ).toEqual([]);
    expect(mine.getAttribute("aria-pressed")).toBe("true");
  });

  it("안 단 칩: 흐린 바탕 + 테두리 없음 + ink-muted 글자(숫자), aria-pressed=false", () => {
    const { other } = mountChipRow();
    const own = classesOf(other);
    // 「테두리 없음」(2판 R-4): 테두리 클래스가 하나도 없다.
    expect(borderTokens(own)).toEqual([]);
    expect(own).toContain("bg-surface-muted");
    expect(own).not.toContain("bg-accent-soft");
    expect(own).toContain("text-ink-muted");
    expect(own).not.toContain("text-signal-text");
    expect(
      classesOf(numberOf(other)).filter((token) => /^text-(ink|signal|accent)/.test(token))
    ).toEqual([]);
    expect(other.getAttribute("aria-pressed")).toBe("false");
  });

  it("두 상태의 상자는 같다: 갈리는 클래스는 색 여섯 개뿐이라 눌러 바꿔도 이웃이 밀리지 않는다", () => {
    const { mine, other } = mountChipRow();
    expect(
      differingTokens(classesOf(mine), classesOf(other))
    ).toEqual(
      new Set([
        "bg-accent-soft",
        "text-signal-text",
        "active:bg-surface-pressed",
        "bg-surface-muted",
        "text-ink-muted",
        "hover:bg-surface-hover",
      ])
    );
    // 숫자 칸은 두 칩이 클래스까지 같다(색은 칩이 정해 물려준다).
    expect(
      differingTokens(
        classesOf(numberOf(mine)),
        classesOf(numberOf(other))
      )
    ).toEqual(new Set());
  });

  it("알약 · 26 높이(2판 R-4) · 이모지 16 역할 · 숫자 13 굵게 · 누르는 영역 tap-target", () => {
    const { mine, other } = mountChipRow();
    for (const chip of [mine, other]) {
      const own = classesOf(chip);
      expect(own).toEqual(
        expect.arrayContaining([
          "rounded-full",
          "reaction-chip",
          "tap-target",
          "press",
        ])
      );
      expect(own).not.toContain("rounded-sm");
      expect(classesOf(emojiOf(chip))).toContain("text-heading");
      expect(classesOf(numberOf(chip))).toEqual(
        expect.arrayContaining(["text-code", "font-semibold"])
      );
    }
  });

  it("더하기 버튼: 칩과 같은 높이 토큰의 공용 단추 모서리(기본은 원), 흐린 바탕, 테두리 없음, tap-target", () => {
    const { add } = mountChipRow();
    const own = classesOf(add);
    expect(own).toEqual(
      expect.arrayContaining([
        "rounded-button",
        "size-control-sm",
        "bg-surface-muted",
        "tap-target",
        "press",
      ])
    );
    expect(own.filter((token) => token === "border" || token.startsWith("border-"))).toEqual(
      []
    );
    expect(own).not.toContain("rounded-sm");
    // 2판 R-4 메모: 줄 보기의 더하기 단추는 올렸을 때(또는 행 안 초점)만 보인다(#6986).
    expect(own).toEqual(expect.arrayContaining(["opacity-0", "group-hover:opacity-100", "group-focus-within:opacity-100"]));
    // 숨은 동안은 눌리지도 않는다(터치에서 보이지 않는 단추가 눌리지 않게).
    expect(own).toEqual(expect.arrayContaining(["pointer-events-none", "group-hover:pointer-events-auto", "group-focus-within:pointer-events-auto"]));
  });
});

// -----------------------------------------------------------------------------
// 실측: 칩이 쓰는 클래스를 `tokens.css` 그대로 컴파일한다.
// -----------------------------------------------------------------------------

// jsdom 환경에서는 `import.meta.url`이 file: 주소가 아니다 — 이 레포의 다른 jsdom 시험처럼 `process.cwd()`(= clients/web)에서 잡는다.
const DESIGN_DIR = resolve(process.cwd(), "src/design");
const TOKENS_CSS = readFileSync(`${DESIGN_DIR}/tokens.css`, "utf8");
const requireFromHere = createRequire(`${process.cwd()}/package.json`);

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = requireFromHere.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

async function buildCss(candidates: string[]): Promise<string> {
  const compiler = await compile(TOKENS_CSS, { base: DESIGN_DIR, loadStylesheet });
  return compiler.build(candidates).replace(/\s+/g, " ");
}

/** 컴파일된 CSS 안의 선택자 글자(`hover:x`는 `.hover\:x`)를 정규식 조각으로 만든다. */
function selectorPattern(className: string): string {
  const cssSelector = `.${className.replace(/[^\w-]/g, (c) => `\\${c}`)}`;
  return cssSelector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 변형 없는 유틸리티 한 줄의 선언부. 없으면 빈 문자열. */
function declarationsOf(css: string, className: string): string {
  const match = css.match(new RegExp(`${selectorPattern(className)} \\{([^}]*)\\}`));
  return match ? match[1].trim() : "";
}

/** 그 클래스가 어떤 규칙의 선택자로든 컴파일 결과에 있는가(변형 포함). */
function hasRule(css: string, className: string): boolean {
  return new RegExp(`${selectorPattern(className)}(?![\\w-])`).test(css);
}

/** `--name: <n>px;` 의 n. */
function tokenPx(name: string): number {
  const match = TOKENS_CSS.match(new RegExp(`${name}:\\s*([\\d.]+)px`));
  if (!match) throw new Error(`${name} 이 px로 정의되어 있지 않다`);
  return Number(match[1]);
}

/** `--name: calc(var(--type-rem) * m)` 의 m × 16(기본 글자 크기 1rem). */
function roleFontPx(name: string): number {
  const match = TOKENS_CSS.match(
    new RegExp(`${name}:\\s*calc\\(var\\(--type-rem\\) \\* ([\\d.]+)\\)`)
  );
  if (!match) throw new Error(`${name} 이 역할 크기로 정의되어 있지 않다`);
  return Number(match[1]) * 16;
}

describe("ReactionChips: 클래스가 실제 규칙이 되고 값이 26 · 16 · 13 · 44다 (#4879)", () => {
  it("쓴 클래스는 전부 규칙이 있고, 칩이 읽는 토큰이 목표 값이다", async () => {
    const { mine, other, add } = mountChipRow();
    const used = new Set<string>();
    for (const el of [
      mine,
      other,
      add,
      numberOf(mine),
      numberOf(other),
      emojiOf(mine),
      emojiOf(other),
    ]) {
      for (const token of classesOf(el)) used.add(token);
    }
    const css = await buildCss([...used]);
    // 오타·없는 토큰은 규칙이 0개다 — jsdom은 그것을 모른다.
    expect([...used].filter((token) => !hasRule(css, token))).toEqual([]);

    // 보이는 높이: 칩은 `reaction-chip` 26(2판 R-4, #6986), 더하기는 `size-control-sm`(26~28).
    expect(declarationsOf(css, "reaction-chip")).toBe("height: 26px;");
    expect(declarationsOf(css, "size-control-sm")).toBe(
      "width: var(--spacing-control-sm); height: var(--spacing-control-sm);"
    );
    const height = tokenPx("--spacing-control-sm");
    expect(height).toBeGreaterThanOrEqual(26);
    expect(height).toBeLessThanOrEqual(28);

    // 글자: 이모지 16(`text-heading`), 숫자 13(`text-code`) 굵게(600).
    expect(declarationsOf(css, "text-heading")).toContain(
      "font-size: var(--text-heading);"
    );
    expect(declarationsOf(css, "text-code")).toContain(
      "font-size: var(--text-code);"
    );
    expect(roleFontPx("--text-heading")).toBe(16);
    expect(roleFontPx("--text-code")).toBe(13);
    expect(declarationsOf(css, "font-semibold")).toContain(
      "font-weight: var(--font-weight-semibold);"
    );
    expect(css).toContain("--font-weight-semibold: 600;");

    // 테두리: 2판(R-4)은 두 상태 모두 없다 — 칩 줄이 쓰는 클래스에 테두리가 하나도 없다.
    expect(borderTokens([...used])).toEqual([]);
    expect(declarationsOf(css, "rounded-full")).toContain("border-radius: calc(infinity * 1px);");
  });

  it("600px 아래 누르는 영역은 44px이고, 칩과 더하기 둘 다 그 유틸을 든다", async () => {
    const { mine, other, add } = mountChipRow();
    for (const el of [mine, other, add]) {
      expect(classesOf(el)).toContain("tap-target");
    }
    const css = await buildCss(["tap-target"]);
    expect(css).toMatch(
      /@media \(width < 600px\) \{ \.tap-target \{ min-block-size: var\(--tap-target\); min-inline-size: var\(--tap-target\); \} \}/
    );
    expect(tokenPx("--tap-target")).toBe(44);
  });
});

// -----------------------------------------------------------------------------
// 빠른 반응(호버 막대): 내가 단 이모지에도 바탕색을 칠하지 않는다 — owner 2026-10-31.
// -----------------------------------------------------------------------------

describe("빠른 반응: 내가 단 이모지는 색을 칠하지 않는다 (#4879)", () => {
  const AVAILABLE: MessageActionAvailability = {
    reply: true,
    quote: true,
    react: true,
    pin: true,
    remind: true,
    edit: true,
    delete: true,
  };
  const COPY_STATE = {
    canCopy: true,
    copied: false,
    canCopyLink: true,
    copiedLink: false,
    pinned: false,
  };

  // 슬롯 순서가 시드(👍 ✅ 🙏) 그대로이게 한다. 정리는 마운트 전에만 한다 — 마운트된 막대가 남은 채
  // 저장소를 비우면 act 밖의 갱신이 된다(앞 시험이 누른 이모지의 빈도는 다음 시험의 beforeEach가 지운다).
  beforeEach(() => resetEmojiFrequencyForTests());

  function mountToolbar(mineEmojis: string[], onReact: (emoji: string) => void) {
    const callbacks: MessageActionCallbacks = {
      onReply: () => undefined,
      onQuote: () => undefined,
      onCopy: () => undefined,
      onCopyLink: () => undefined,
      onReact,
      onPin: () => undefined,
      onRemind: () => undefined,
      onEdit: () => undefined,
      onDelete: () => undefined,
    };
    const root = mount(
      createElement(MessageHoverToolbar, {
        available: AVAILABLE,
        copyState: COPY_STATE,
        callbacks,
        onOpenPicker: () => undefined,
        menuOpen: false,
        onMenuOpenChange: () => undefined,
        mineEmojis: new Set(mineEmojis),
      })
    );
    const [first, second] = HOVER_TOOLBAR_REACTION_SEED;
    const slot = (emoji: string) => {
      const el = root.querySelector<HTMLButtonElement>(
        `[data-testid="toolbar-react-${emoji}"]`
      );
      if (!el) throw new Error(`${emoji} 슬롯이 없다`);
      return el;
    };
    return { mine: slot(first), other: slot(second), first, second };
  }

  it("내가 단 이모지에도 바탕 클래스가 없고, 안 단 것과 같은 모양이다", () => {
    const { mine, other } = mountToolbar(
      [HOVER_TOOLBAR_REACTION_SEED[0]],
      () => undefined
    );
    for (const button of [mine, other]) {
      // 변형 없는 `bg-*`(= 가만히 있을 때 칠해지는 바탕)가 하나도 없다.
      expect(classesOf(button).filter((token) => /^bg-/.test(token))).toEqual([]);
    }
    expect(mine.className).toBe(other.className);
  });

  it("바탕을 없애도 aria-pressed와 라벨이 상태를 말하고, 누르면 반응 콜백이 간다", async () => {
    const onReact = vi.fn();
    const { mine, other, first, second } = mountToolbar([HOVER_TOOLBAR_REACTION_SEED[0]], onReact);
    expect(mine.getAttribute("aria-pressed")).toBe("true");
    expect(mine.getAttribute("aria-label")).toBe(`${first} 반응 취소`);
    expect(other.getAttribute("aria-pressed")).toBe("false");
    expect(other.getAttribute("aria-label")).toBe(`${second} 반응 남기기`);
    await act(async () => {
      mine.click();
    });
    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith(first);
  });
});

// -----------------------------------------------------------------------------
// 2판(ADR-0189 증보 8, #6974): 수는 2부터, 말풍선 꼴은 닻 아래 모서리의 알약(R-1 · R-6 · R-7).
// -----------------------------------------------------------------------------

const ONE: ReactionChip = { emoji: "🙏", count: 1, mine: false, memberIds: [MINJUN] };

/** 말풍선 닻(줄 · 닻 · 말풍선)을 흉내 내고 그 안에 알약 줄을 세운다. 말풍선 폭은 재는 값을 바꿔 준다. */
function mountPills(chips: ReactionChip[], side: "mine" | "other", width?: number, foldWidth: number | ((fold: HTMLElement) => number) = 0, keepMeasure = false) {
  // 폭은 레이아웃 폭(`offsetWidth`)으로 잰다(#6974 검수 L-1: 변형에 흔들리지 않게). 「+N」 · 「접기」 단추도 같은 자로 잰다(L-3).
  const measure = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("bubble-shape")) return width ?? 0;
    if (this.getAttribute("data-testid") !== "reaction-fold") return 0;
    return typeof foldWidth === "function" ? foldWidth(this) : foldWidth;
  });
  const root = mount(
    createElement("div", { className: "bubble-line" },
      createElement("div", { className: "bubble-anchor" },
        createElement("div", { className: "bubble-shape" }),
        // 앱처럼 반응할 수 있는 행(더하기 길이 있음)으로 세운다: 그래도 알약 줄에는 더하기가 없다(시안 R-1).
        createElement(ReactionChips, { chips, directory: DIRECTORY, myMemberId: ME, onToggle: () => undefined, onOpenPicker: () => undefined, bubble: { side, emojiOnly: false } })))
  );
  if (!keepMeasure) measure.mockRestore();
  const rx = root.querySelector<HTMLElement>("[data-testid='reaction-chips']");
  if (!rx) throw new Error("알약 줄이 없다");
  return { root, rx, line: root.querySelector<HTMLElement>(".bubble-line")!, measure };
}

describe("ReactionChips 2판: 수는 2부터 · 말풍선 꼴 알약 (#6974)", () => {
  it("줄 꼴(R-4)도 수는 2부터: 하나뿐인 반응은 숫자 칸이 없다", () => {
    const root = mount(createElement(ReactionChips, { chips: [ONE, MINE_CHIP], directory: DIRECTORY, myMemberId: ME, onToggle: () => undefined }));
    const [one, two] = Array.from(root.querySelectorAll("[data-testid='reaction-chip']"));
    expect(numberOf(one)).toBeNull();
    expect(numberOf(two)?.textContent).toBe("2");
    // 숫자가 없어도 낭독 이름은 수를 말한다.
    expect(one.getAttribute("aria-label")).toContain("1개");
  });

  it("알약: 면 클래스 · 수에 따른 면 폭 25 / 33 / 41 · 받은 말풍선 면과 옅은 강조 면 · 테두리와 44 유틸 없음", () => {
    const { rx } = mountPills([ONE, MINE_CHIP, OTHER_CHIP], "other");
    expect(rx.classList.contains("bubble-rx")).toBe(true);
    const chips = Array.from(rx.querySelectorAll<HTMLElement>("[data-testid='reaction-chip']"));
    expect(chips.map((chip) => chip.getAttribute("data-pill-w"))).toEqual(["25", "33", "41"]);
    for (const chip of chips) {
      expect(classesOf(chip)).toContain("reaction-pill");
      expect(classesOf(chip)).not.toContain("tap-target");
      expect(borderTokens(classesOf(chip))).toEqual([]);
    }
    expect(classesOf(chips[1])).toContain("bg-accent-soft");
    expect(classesOf(chips[2])).toContain("bg-surface-pressed");
    expect(classesOf(numberOf(chips[2]))).toContain("text-timestamp");
  });

  it.each([
    // 말풍선 폭 · 쪽 · 첫 면까지(R-1 · R-6 ①②) — 시안 장면 값
    [200, "other", "7px"],
    [200, "mine", "10px"],
    [52, "other", "13.5px"],
  ] as const)("잰 말풍선 폭 %i · %s: 첫 면 자리 %s, 다음 글까지의 자리는 줄이 잡는다", (width, side, edge) => {
    const { rx, line } = mountPills([ONE], side, width);
    expect(rx.style.getPropertyValue("--rx-edge")).toBe(edge);
    expect(line.style.getPropertyValue("--rx-hang")).toBe("16px");
    expect(line.style.getPropertyValue("--rx-lift")).toBe("0px");
  });

  it("R-6 ③: 알약 줄이 말풍선보다 넓으면 보낸 쪽 끝에서 자라고 시각 · 보내기 표시를 10 올린다", () => {
    const three = [ONE, { ...ONE, emoji: "👀" }, { ...ONE, emoji: "🔥" }];
    const { rx, line } = mountPills(three, "mine", 45);
    expect(rx.style.getPropertyValue("--rx-edge")).toBe("2px");
    expect(line.style.getPropertyValue("--rx-lift")).toBe("10px");
  });

  it("R-7: 세 줄을 넘으면 「+N」(사전 문장 · 낭독 이름), 누르면 그 자리에서 펼쳐지고 「접기」 — 알약 줄에는 더하기 단추가 없다", () => {
    const many: ReactionChip[] = Array.from({ length: 30 }, (_, i) => ({ emoji: String.fromCodePoint(0x1f600 + i), count: 2, mine: false, memberIds: [MINJUN, SEOYEON] }));
    const { rx } = mountPills(many, "other", 200);
    const fold = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']");
    if (!fold) throw new Error("「+N」이 없다");
    const shown = rx.querySelectorAll("[data-testid='reaction-chip']").length;
    const hidden = 30 - shown;
    expect(hidden).toBeGreaterThan(0);
    expect(rx.querySelectorAll(".bubble-rx-row")).toHaveLength(3);
    expect(fold.textContent).toBe(`+${hidden}`);
    expect(fold.getAttribute("aria-label")).toBe(`반응 ${hidden}개 더 보기`);
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(rx.querySelector("[data-testid='reaction-add']")).toBeNull();
    act(() => fold.click());
    expect(rx.querySelectorAll("[data-testid='reaction-chip']")).toHaveLength(30);
    const collapse = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']");
    expect(collapse?.textContent).toBe("접기");
    expect(collapse?.getAttribute("aria-label")).toBe("반응 접기");
  });

  it("(#6974 검수 L-3) 「+N」 면 폭은 잰 값으로 자리를 잡는다: 잰 폭이 코어 계산에 들어간다(31 → 11개, 150 → 17개, 코어 `reactionLayout` 값)", () => {
    const many: ReactionChip[] = Array.from({ length: 30 }, (_, i) => ({ emoji: String.fromCodePoint(0x1f600 + i), count: 2, mine: false, memberIds: [MINJUN, SEOYEON] }));
    const shownWith = (foldWidth: number) => {
      const { rx, root } = mountPills(many, "other", 200, foldWidth);
      const shown = rx.querySelectorAll("[data-testid='reaction-chip']").length;
      act(() => root.remove());
      return shown;
    };
    expect([shownWith(31), shownWith(150)]).toEqual([11, 17]);
  });

  it("(#6974 검수 M-3) 「+N」 · 「접기」를 누른 뒤 초점이 줄을 옮겨 새로 그려진 맞은편 단추에 남는다", () => {
    const many: ReactionChip[] = Array.from({ length: 30 }, (_, i) => ({ emoji: String.fromCodePoint(0x1f600 + i), count: 2, mine: false, memberIds: [MINJUN, SEOYEON] }));
    const { rx } = mountPills(many, "other", 200);
    const fold = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']")!;
    act(() => fold.focus());
    act(() => fold.click());
    const collapse = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']")!;
    // 단추가 셋째 줄에서 마지막 줄로 옮겨 새 노드가 된다: 같은 노드였다면 이 시험은 아무것도 재지 않는다.
    expect(collapse).not.toBe(fold);
    expect(document.activeElement).toBe(collapse);
    act(() => collapse.click());
    const more = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']")!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
  });

  it("(M-3) 펼친 뒤 「접기」가 더 넓게 재져 자리를 다시 잡아도 초점은 마지막에 선 단추에 남는다", () => {
    const many: ReactionChip[] = Array.from({ length: 30 }, (_, i) => ({ emoji: String.fromCodePoint(0x1f600 + i), count: 2, mine: false, memberIds: [MINJUN, SEOYEON] }));
    const { rx, measure } = mountPills(many, "other", 200, (fold) => (fold.getAttribute("aria-expanded") === "true" ? 150 : 31), true);
    try {
      const fold = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']")!;
      act(() => fold.focus());
      act(() => fold.click());
      const collapse = rx.querySelector<HTMLButtonElement>("[data-testid='reaction-fold']")!;
      expect(collapse.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(collapse);
    } finally {
      measure.mockRestore();
    }
  });
});
