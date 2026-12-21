// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { TOOLTIP_DELAY_MS } from "@/design/motion";
import { ListboxSelect, type ListboxOption } from "@/design/ui/listbox-select";
import { listboxGroupHeaders, listboxOptions } from "@/design/ui/listboxTestKit";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const LOCALES = ["ko-KR", "en-US", "ja-JP", "es-419", "fr-FR", "zh-Hans", "zh-Hant"] as const;

// #4131 — 공용 ListboxSelect 의 계약 고정: 라벨 클릭, aria-disabled, 타이프어헤드, 긴 영문 ID,
// 모달 안 휠 스크롤, 라벨을 가리지 않는 목록 앵커.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MODELS: ListboxOption[] = [
  { value: "opus", label: "claude-opus-4-1-20250805-with-an-unbroken-very-long-identifier" },
  { value: "sonnet", label: "sonnet-5-5" },
  { value: "haiku", label: "haiku-4-5" },
  { value: "sol", label: "sol-gated", disabled: true },
  { value: "sigma", label: "sigma-1" },
];

function Harness({
  extra = {},
  onValueChange = () => {},
}: {
  extra?: Record<string, unknown>;
  onValueChange?: (v: string) => void;
}) {
  const [value, setValue] = useState("");
  return (
    <>
      <label id="lbl" htmlFor="box">
        모델
      </label>
      <ListboxSelect
        id="box"
        aria-labelledby="lbl"
        data-testid="box"
        value={value}
        options={MODELS}
        placeholder="고르기"
        onValueChange={(v) => {
          setValue(v);
          onValueChange(v);
        }}
        {...extra}
      />
    </>
  );
}

// 타이프어헤드는 500ms 안의 연타를 접두사로 읽는다 — 시계를 손으로 넘긴다.
let clock = 1_000_000;
const tick = (ms: number) => {
  clock += ms;
};
beforeEach(() => {
  clock = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});

const box = () => screen.getByTestId("box");
const activeValue = () =>
  document.querySelector('[role="option"][data-active]')?.getAttribute("data-value");

describe("ListboxSelect (#4131)", () => {
  it("라벨을 누르면 열리고 포커스가 목록으로 간다", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("모델"));
    expect(box().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("listbox", { name: "모델" })).toBeTruthy();
  });

  it("aria-disabled 는 클릭·키보드로 열리지 않고 기본으로 흐리게 보인다", () => {
    render(<Harness extra={{ "aria-disabled": true }} />);
    fireEvent.click(box());
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box().getAttribute("aria-expanded")).toBe("false");
    expect(box().className).toContain("aria-disabled:opacity-50");
  });

  it("글자를 치면 그 글자로 시작하는 활성 항목으로 가고, 비활성 항목은 건너뛴다", () => {
    const onValueChange = vi.fn();
    render(<Harness onValueChange={onValueChange} />);
    fireEvent.click(box());
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "h" });
    expect(activeValue()).toBe("haiku");
    tick(1000);
    // 비활성 "sol-gated" 는 건너뛰고 s 를 반복하면 sonnet → sigma → sonnet 으로 돈다.
    fireEvent.keyDown(list, { key: "s" });
    expect(activeValue()).toBe("sigma");
    fireEvent.keyDown(list, { key: "s" });
    expect(activeValue()).toBe("sonnet");
    tick(1000);
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("sonnet");
  });

  it("접두사를 이어 치면 좁혀 간다", () => {
    render(<Harness />);
    fireEvent.click(box());
    const list = screen.getByRole("listbox");
    tick(1000);
    fireEvent.keyDown(list, { key: "s" });
    fireEvent.keyDown(list, { key: "i" });
    expect(activeValue()).toBe("sigma");
  });

  it("긴 영문 ID 는 칸 안에서 줄바꿈된다", () => {
    render(<Harness />);
    fireEvent.click(box());
    const label = screen.getAllByRole("option")[0].querySelector("span span") as HTMLElement;
    expect(label.className).toContain("[overflow-wrap:anywhere]");
  });

  it("목록의 휠·터치 이동은 문서까지 올라가지 않는다(모달의 스크롤 잠금이 막지 못한다)", () => {
    render(<Harness />);
    fireEvent.click(box());
    const seen = vi.fn();
    document.addEventListener("wheel", seen);
    document.addEventListener("touchmove", seen);
    try {
      fireEvent.wheel(screen.getByRole("listbox"), { deltaY: 40 });
      fireEvent.touchMove(screen.getByRole("listbox"));
      expect(seen).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("wheel", seen);
      document.removeEventListener("touchmove", seen);
    }
  });
});

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 200, width: 200, height: bottom - top, x: 0, y: top, toJSON() {} } as DOMRect;
}

function Anchored({ anchored }: { anchored: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} data-testid="field">
      <label id="l2">라벨</label>
      <ListboxSelect
        aria-labelledby="l2"
        data-testid="box"
        value=""
        options={MODELS}
        placeholder="고르기"
        onValueChange={() => {}}
        side="top"
        anchorRef={anchored ? ref : undefined}
      />
    </div>
  );
}

describe("ListboxSelect 앵커 (#4131)", () => {
  const yOf = () => {
    const wrapper = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]");
    const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(wrapper?.style.transform ?? "");
    return m ? Number(m[2]) : NaN;
  };

  async function openAt(anchored: boolean) {
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        // 라벨+칸 상자는 100~160, 칸은 130~160. 위로 열린 목록의 아래 끝이 어디인지를 잰다.
        return this.dataset.testid === "field" ? rect(100, 160) : rect(130, 160);
      });
    render(<Anchored anchored={anchored} />);
    fireEvent.click(screen.getByTestId("box"));
    await vi.waitFor(() => expect(Number.isNaN(yOf())).toBe(false));
    const y = yOf();
    spy.mockRestore();
    return y;
  }

  it("anchorRef 를 주면 위로 열린 목록이 라벨 위에 놓인다", async () => {
    const withAnchor = await openAt(true);
    cleanup();
    const withoutAnchor = await openAt(false);
    // 라벨 높이(30px)만큼 더 위. 앵커가 단추면 목록이 라벨 위로 겹친다.
    expect(withAnchor).toBeLessThan(withoutAnchor);
    expect(withoutAnchor - withAnchor).toBe(30);
  });
});

// #5780: 줄 안 변형. 그릇 테두리가 없고, 단추는 글만큼만 넓고, 화살표가 글 바로 뒤에 붙는다. 목록은 단추보다 넓을 수 있다.
// 기본(`field`)은 그대로다 — 변형은 넘긴 곳에만 번진다.
describe("ListboxSelect variant (#5780)", () => {
  const classTokens = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/);

  it("inline: 테두리 없음 · 글이 칸을 채우지 않음 · 화살표가 글 바로 뒤 · 목록은 단추 끝에 맞춘 240~360 판", () => {
    render(<Harness extra={{ variant: "inline" }} />);
    const trigger = box();
    expect(trigger.dataset.variant).toBe("inline");
    const tokens = classTokens(trigger);
    expect(tokens).not.toContain("border");
    expect(tokens).not.toContain("border-line-strong");
    expect(tokens).not.toContain("w-full");
    expect(tokens).toContain("inline-flex");
    const [text, chevron] = [...trigger.children];
    expect(classTokens(text)).not.toContain("flex-1");
    expect(chevron?.tagName.toLowerCase()).toBe("svg");
    expect(trigger.children).toHaveLength(2);
    fireEvent.click(trigger);
    const content = document.querySelector('[data-radix-popper-content-wrapper] > *');
    expect(classTokens(content)).toContain("w-max");
    expect(classTokens(content)).toContain("listbox-panel-width");
    expect(content?.getAttribute("data-align")).toBe("end");
  });

  it("field(기본): 입력 그릇 테두리 · 양쪽 안쪽 12 · 칸 폭 전체 · 글이 칸을 채워 화살표는 오른쪽 끝 · 목록은 240~360 판", () => {
    render(<Harness />);
    const trigger = box();
    expect(trigger.dataset.variant).toBe("field");
    const tokens = classTokens(trigger);
    expect(tokens).toContain("border-line-strong");
    expect(tokens).toContain("w-full");
    expect(tokens).toContain("px-3");
    expect(tokens).not.toContain("pr-2.5");
    expect(classTokens(trigger.children[0])).toContain("flex-1");
    fireEvent.click(trigger);
    const content = document.querySelector('[data-radix-popper-content-wrapper] > *');
    expect(classTokens(content)).toContain("w-max");
    expect(classTokens(content)).toContain("listbox-panel-width");
    expect(content?.getAttribute("data-align")).toBe("start");
  });
});

// #6590 (시안 10 H3 · 10b H11): 화살표 안쪽 12 · 열려도 회전 0 · 목록 폭 240~360 · 묶음 머리 · 읽기 전용 값.
const GROUPED_MODELS: ListboxOption[] = [
  { value: "anthropic/sonnet", label: "Claude Sonnet 5.5", group: "Anthropic" },
  { value: "anthropic/opus", label: "Claude Opus 5", group: "Anthropic" },
  { value: "anthropic/legacy", label: "Claude Legacy", group: "Anthropic", disabled: true },
  { value: "openai/gpt55", label: "GPT-5.5", group: "OpenAI Codex" },
  { value: "openai/codex", label: "GPT-5.4 Codex", group: "OpenAI Codex" },
];

function GroupedHarness({
  initial = "",
  extra = {},
  onValueChange = () => {},
}: {
  initial?: string;
  extra?: Record<string, unknown>;
  onValueChange?: (v: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <label id="grp-lbl" htmlFor="grp-box">
        모델
      </label>
      <ListboxSelect
        id="grp-box"
        aria-labelledby="grp-lbl"
        data-testid="box"
        value={value}
        options={GROUPED_MODELS}
        placeholder="고르기"
        onValueChange={(v) => {
          setValue(v);
          onValueChange(v);
        }}
        {...extra}
      />
    </>
  );
}

describe("ListboxSelect H3 규격 (#6590)", () => {
  it("화살표는 안쪽 12(px-3)이고 열려도 회전 0이며, 컴파일 CSS가 12px · 240~360px를 선언한다", async () => {
    render(<Harness />);
    const trigger = box();
    const chevron = trigger.querySelector("[data-listbox-chevron]") as SVGElement;
    expect(chevron).toBeTruthy();
    expect(chevron.getAttribute("class") ?? "").not.toContain("rotate-180");
    expect(chevron.getAttribute("class") ?? "").not.toContain("transition-transform");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("data-state")).toBe("open");
    // 열려도 화살표 클래스에 회전이 붙지 않는다.
    expect(chevron.getAttribute("class") ?? "").not.toContain("rotate-180");
    // 열림 표식(#6624): 단추는 투명 배경 유지, 목록 판이 surface-raised · border-line · shadow-lg로 뜬다.
    const panel = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper] > *");
    expect(panel).toBeTruthy();
    expect((panel?.className ?? "").split(/\s+/)).toEqual(
      expect.arrayContaining(["bg-surface-raised", "border-line", "shadow-lg"])
    );

    const css = await compileTokensCss([
      "px-3",
      "w-max",
      "listbox-panel-width",
      "bg-surface-raised",
      "border-line",
      "shadow-lg",
    ]);
    expect(css).toContain("--spacing-3: 12px");
    expect(css).toContain("--spacing-select-list-min: 240px");
    expect(css).toContain("--spacing-select-list-max: 360px");
    expect(css).toMatch(/\.px-3\s*\{[^}]*padding-inline:\s*var\(--spacing-3\)/);
    expect(css).toMatch(/\.listbox-panel-width\s*\{[^}]*min-inline-size:[^}]*--spacing-select-list-min/);
    expect(css).toMatch(/\.listbox-panel-width\s*\{[^}]*max-inline-size:[^}]*--spacing-select-list-max/);
    expect(css).toMatch(/\.bg-surface-raised\s*\{[^}]*background-color:\s*var\(--surface-raised\)/);
    expect(css).toMatch(/\.border-line\s*\{[^}]*border-color:\s*var\(--line\)/);
    expect(css).toMatch(/\.shadow-lg\s*\{[^}]*box-shadow:/);
  });

  it("묶음 머리는 고를 수 없고 ↑↓ · Home · End · 글자 키가 건너뛰며 Esc · Tab 계약이 그대로다", () => {
    const onValueChange = vi.fn();
    render(<GroupedHarness onValueChange={onValueChange} />);
    const trigger = box();
    fireEvent.click(trigger);

    const list = screen.getByRole("listbox", { name: "모델" });
    const headers = listboxGroupHeaders();
    expect(headers.map((h) => h.textContent)).toEqual(["Anthropic", "OpenAI Codex"]);
    // 묶음 머리는 role="option" 이 아니다 — 선택지 목록에 섞이지 않는다.
    expect(headers.every((h) => h.getAttribute("role") !== "option")).toBe(true);
    expect(listboxOptions()).toHaveLength(5);

    const groups = [...list.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups).toHaveLength(2);
    expect(groups[0]?.getAttribute("aria-labelledby")).toBe(headers[0]?.id);
    expect(groups[1]?.getAttribute("aria-labelledby")).toBe(headers[1]?.id);

    // 열었을 때 첫 활성 항목은 첫 묶음 머리("Anthropic")가 아니라 첫 선택지다.
    expect(activeValue()).toBe("anthropic/sonnet");
    expect(list.getAttribute("aria-activedescendant")).not.toBe(headers[0]?.id);
    expect(document.querySelector("[data-listbox-group-header][data-active]")).toBeNull();

    // 묶음 머리를 눌러도 선택되지 않고 목록이 닫히지 않는다.
    fireEvent.click(headers[0]!);
    fireEvent.click(headers[1]!);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // ↓: sonnet → opus → (disabled legacy · header "OpenAI Codex" 건너뜀) → gpt55 → codex → 끝에서 멈춤
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(activeValue()).toBe("anthropic/opus");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(activeValue()).toBe("openai/gpt55");
    expect(list.getAttribute("aria-activedescendant")).not.toBe(headers[1]?.id);
    expect(document.querySelector("[data-listbox-group-header][data-active]")).toBeNull();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(activeValue()).toBe("openai/codex");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(activeValue()).toBe("openai/codex");

    // ↑: codex → gpt55 → (header "OpenAI Codex" · disabled legacy 건너뜀) → opus → sonnet → 첫 항목에서 멈춤("Anthropic" 머리로 안 감)
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(activeValue()).toBe("openai/gpt55");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(activeValue()).toBe("anthropic/opus");
    expect(list.getAttribute("aria-activedescendant")).not.toBe(headers[1]?.id);
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(activeValue()).toBe("anthropic/sonnet");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(activeValue()).toBe("anthropic/sonnet");
    expect(list.getAttribute("aria-activedescendant")).not.toBe(headers[0]?.id);
    expect(document.querySelector("[data-listbox-group-header][data-active]")).toBeNull();

    // End / Home: 끝 선택지 / 첫 선택지(머리 아님)
    fireEvent.keyDown(list, { key: "End" });
    expect(activeValue()).toBe("openai/codex");
    fireEvent.keyDown(list, { key: "Home" });
    expect(activeValue()).toBe("anthropic/sonnet");
    expect(list.getAttribute("aria-activedescendant")).not.toBe(headers[0]?.id);

    // 글자 키: 묶음 머리 첫 글자("a" -> Anthropic, "o" -> OpenAI Codex)는 건너뛰고, 선택지 첫 글자("g")는 이동한다.
    tick(1000);
    fireEvent.keyDown(list, { key: "a" });
    expect(activeValue()).toBe("anthropic/sonnet");
    expect(document.querySelector("[data-listbox-group-header][data-active]")).toBeNull();
    tick(1000);
    fireEvent.keyDown(list, { key: "o" });
    expect(activeValue()).toBe("anthropic/sonnet");
    expect(document.querySelector("[data-listbox-group-header][data-active]")).toBeNull();
    tick(1000);
    fireEvent.keyDown(list, { key: "g" });
    expect(activeValue()).toBe("openai/gpt55");

    // Enter 로 선택하고 닫힘, 닫힌 단추에는 「모델 · 공급자」가 보인다.
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("openai/gpt55");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.textContent).toBe("GPT-5.5 · OpenAI Codex");

    // 다시 열어 Esc · Tab 모두 목록을 닫는다.
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("읽기 전용 상태(readOnly)는 테두리 0 · 화살표 0 · 단추 0 · 밑줄 단추 0이며 키보드 초점과 이름 · 못 고침 상태를 말한다 (#6590 · #6624)", () => {
    const onValueChange = vi.fn();
    const { container } = render(
      <GroupedHarness initial="anthropic/sonnet" extra={{ readOnly: true }} onValueChange={onValueChange} />
    );
    const el = box();
    expect(el.dataset.readonly).toBe("true");
    expect(el.tagName).toBe("SPAN");
    // 화면 낭독기에 이름과 「못 고침」 상태를 말하고 키보드 초점을 받는다(#6624).
    expect(el.getAttribute("role")).toBe("textbox");
    expect(el.getAttribute("aria-readonly")).toBe("true");
    expect(el.tabIndex).toBe(0);
    expect(screen.getByRole("textbox", { name: "모델" })).toBe(el);
    expect(el.textContent).toBe("Claude Sonnet 5.5 · Anthropic");
    // 브라우저 기본 툴팁(`title=`)은 쓰지 않고 공용 Tooltip으로 전체 값을 보여 준다(#5779).
    expect(el.getAttribute("title")).toBeNull();
    // 키보드 초점(:focus-visible)에서도 공용 Tooltip이 즉시 뜬다(#6624).
    const origMatches = el.matches.bind(el);
    const matchSpy = vi
      .spyOn(el, "matches")
      .mockImplementation((sel) => (sel === ":focus-visible" ? true : origMatches(sel)));
    try {
      el.focus();
      expect(document.activeElement).toBe(el);
      fireEvent.focus(el);
      expect(screen.getByTestId("tooltip").textContent).toBe("Claude Sonnet 5.5 · Anthropic");
      fireEvent.blur(el);
      expect(screen.queryByTestId("tooltip")).toBeNull();
    } finally {
      matchSpy.mockRestore();
    }
    // 포인터 올림에서도 지연 뒤 공용 Tooltip이 뜬다.
    vi.useFakeTimers();
    try {
      fireEvent.pointerEnter(el, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
      });
      expect(screen.getByTestId("tooltip").textContent).toBe("Claude Sonnet 5.5 · Anthropic");
      fireEvent.pointerLeave(el);
    } finally {
      vi.useRealTimers();
    }

    const tokens = el.className.split(/\s+/);
    expect(tokens.filter((t) => /^border($|-)/.test(t))).toEqual([]);
    expect(tokens).not.toContain("underline");
    expect(tokens).toContain("focus-visible:focus-ring");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(container.querySelector("[data-listbox-chevron]")).toBeNull();

    fireEvent.click(el);
    fireEvent.keyDown(el, { key: "ArrowDown" });
    fireEvent.keyDown(el, { key: "Enter" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("부품 장부(components.md) 「고르개」 절과 7개 언어 갤러리 사전 키가 코드와 맞물린다", () => {
    const ledger = readFileSync(join(REPO_ROOT, "docs", "design-system", "components.md"), "utf8");
    const selectRow = ledger.split("\n").find((line) => line.startsWith("| 고르개 |"));
    expect(selectRow).toBeDefined();
    expect(selectRow).toContain("있음 — 이 문서 「고르개」 절");
    expect(selectRow).toContain("ListboxSelect.test.tsx");
    expect(selectRow).toContain("listbox-select.browser.test.ts");
    expect(ledger).toContain("## 고르개 — 웹 규격");
    expect(ledger).toContain("| 열림 표식 |");
    expect(ledger).toContain('role="textbox"');
    expect(ledger).toContain('aria-readonly="true"');

    const requiredKeys = [
      "common.listboxGallery.heading",
      "common.listboxGallery.note",
      "common.listboxGallery.groupedLabel",
      "common.listboxGallery.inlineLabel",
      "common.listboxGallery.readOnlyLabel",
      "common.listboxGallery.readOnlyMutedLabel",
      "common.listboxGallery.placeholder",
      "common.listboxGallery.readOnlyMutedText",
      "common.listboxGallery.inlineOptionOne",
      "common.listboxGallery.inlineOptionTwo",
      "common.listboxGallery.groupOne",
      "common.listboxGallery.groupTwo",
      "common.listboxGallery.modelOne",
      "common.listboxGallery.modelTwo",
      "common.listboxGallery.modelThree",
      "common.listboxGallery.modelFour",
    ];
    for (const locale of LOCALES) {
      const catalog = JSON.parse(
        readFileSync(
          join(REPO_ROOT, "packages", "momo-core", "src", "i18n", "catalogs", locale, "common.json"),
          "utf8"
        )
      ) as Record<string, string>;
      for (const key of requiredKeys) {
        expect(typeof catalog[key], `${locale}:${key}`).toBe("string");
        expect(catalog[key]!.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  });
});
