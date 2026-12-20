// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CheckCheck,
  ClipboardList,
  MessageSquare,
  MessageSquarePlus,
  Search,
  Send,
  SmilePlus,
  Users,
} from "lucide-react";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import {
  ScopeChips,
  type ScopeChipBlockedReason,
  type ScopeChipItem,
  type ScopeChipsCopy,
} from "./ScopeChips";
import { ScopeChipsReviewFixture } from "./fixtures/ScopeChipsReviewFixture";

const SCOPE_CHIPS_SOURCE_PATH = resolve(
  process.cwd(),
  "src/features/settings/ScopeChips.tsx"
);
const TOKENS_CSS_PATH = resolve(process.cwd(), "src/design/tokens.css");
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

function unmount(): void {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
}

afterEach(() => {
  unmount();
});

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  unmount();
  mountedHost = document.createElement("div");
  document.body.append(mountedHost);
  mountedRoot = createRoot(mountedHost);
  act(() => mountedRoot?.render(element));
  return mountedHost;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

const KO_COPY: ScopeChipsCopy = {
  heading: "할 수 있는 일",
  formatAvailableCount: (count) => `쓸 수 있음 ${count}`,
  formatBlockedCount: (count) => `막힘 ${count}`,
  groups: {
    read: "읽기",
    write: "쓰기",
    work: "업무",
  },
  formatUnselectedLine: (items) => `고르지 않음: ${items.join(" · ")}`,
};

const EN_COPY: ScopeChipsCopy = {
  heading: "What it can do",
  formatAvailableCount: (count) => `Available ${count}`,
  formatBlockedCount: (count) => `Blocked ${count}`,
  groups: {
    read: "Read",
    write: "Write",
    work: "Work",
  },
  formatUnselectedLine: (items) => `Not selected: ${items.join(" · ")}`,
};

const REASON_ADMIN: ScopeChipBlockedReason = {
  key: "admin_policy",
  formatLine: (items) =>
    `관리자가 막음: ${items.join(" · ")}. 다시 허락하면 바로 열려요.`,
};

const REASON_WORK_READONLY: ScopeChipBlockedReason = {
  key: "work_readonly_policy",
  formatLine: (items) =>
    `워크스페이스 정책이 막음: ${items.join(" · ")}. 지금은 읽기만 열려 있어요.`,
};

const BASE_7_CLEAR: readonly ScopeChipItem[] = [
  {
    id: "channels_read",
    group: "read",
    label: "채널 · 메시지 · 인박스",
    status: "enabled",
    icon: createElement(MessageSquare, { "aria-hidden": "true" }),
  },
  {
    id: "search_read",
    group: "read",
    label: "검색",
    status: "enabled",
    icon: createElement(Search, { "aria-hidden": "true" }),
  },
  {
    id: "members_read",
    group: "read",
    label: "멤버 보기",
    status: "enabled",
    icon: createElement(Users, { "aria-hidden": "true" }),
  },
  {
    id: "messages_write",
    group: "write",
    label: "보내기",
    status: "enabled",
    icon: createElement(Send, { "aria-hidden": "true" }),
  },
  {
    id: "reactions_write",
    group: "write",
    label: "반응",
    status: "enabled",
    icon: createElement(SmilePlus, { "aria-hidden": "true" }),
  },
  {
    id: "dm_create",
    group: "write",
    label: "새 DM 열기",
    status: "enabled",
    icon: createElement(MessageSquarePlus, { "aria-hidden": "true" }),
  },
  {
    id: "read_state_write",
    group: "write",
    label: "읽음 처리",
    status: "enabled",
    icon: createElement(CheckCheck, { "aria-hidden": "true" }),
  },
];

const WORK_9_MIXED: readonly ScopeChipItem[] = [
  {
    id: "channels_read",
    group: "read",
    label: "채널 · 메시지 · 인박스",
    status: "enabled",
    icon: createElement(MessageSquare, { "aria-hidden": "true" }),
  },
  {
    id: "search_read",
    group: "read",
    label: "검색",
    status: "enabled",
    icon: createElement(Search, { "aria-hidden": "true" }),
  },
  {
    id: "members_read",
    group: "read",
    label: "멤버 보기",
    status: "enabled",
    icon: createElement(Users, { "aria-hidden": "true" }),
  },
  {
    id: "messages_write",
    group: "write",
    label: "보내기",
    status: "enabled",
    icon: createElement(Send, { "aria-hidden": "true" }),
  },
  {
    id: "reactions_write",
    group: "write",
    label: "반응",
    status: "blocked",
    reason: REASON_ADMIN,
  },
  {
    id: "dm_create",
    group: "write",
    label: "새 DM 열기",
    status: "blocked",
    reason: REASON_ADMIN,
  },
  {
    id: "read_state_write",
    group: "write",
    label: "읽음 처리",
    status: "unselected",
  },
  {
    id: "work_read",
    group: "work",
    label: "업무 보기",
    status: "enabled",
    icon: createElement(ClipboardList, { "aria-hidden": "true" }),
  },
  {
    id: "work_write",
    group: "work",
    label: "업무 고치기",
    status: "blocked",
    reason: REASON_WORK_READONLY,
  },
];

describe("ScopeChips (#7489 · D4 기능 칩)", () => {
  it("기본 7개(막힘 없음): 읽기·쓰기 2줄(12px 아이콘), 수 7과 0(각각 data-numeric), 칩 7개, 빈 안내 0개", () => {
    const host = mount(
      createElement(ScopeChips, {
        items: BASE_7_CLEAR,
        copy: KO_COPY,
        testId: "scope-7",
      })
    );

    const groupSection = host.querySelector("section[data-dialog-group]");
    expect(groupSection).not.toBeNull();
    const headingId = groupSection?.getAttribute("aria-labelledby");
    expect(headingId).toBeTruthy();
    expect(document.getElementById(headingId ?? "")?.textContent).toBe("할 수 있는 일");

    // 쓸 수 있음 · 막힘 수 각각 data-numeric
    const availableEl = host.querySelector('[data-scope-count="available"]');
    const blockedEl = host.querySelector('[data-scope-count="blocked"]');
    expect(availableEl?.hasAttribute("data-numeric")).toBe(true);
    expect(blockedEl?.hasAttribute("data-numeric")).toBe(true);
    expect(availableEl?.textContent).toBe("쓸 수 있음 7");
    expect(blockedEl?.textContent).toBe("막힘 0");

    // DialogGroup 안 읽기·쓰기 두 줄, 업무 줄 0개, 각 줄 이름에 12px(size-3) 아이콘
    const rows = [...host.querySelectorAll("[data-scope-group]")];
    expect(rows.map((row) => row.getAttribute("data-scope-group"))).toEqual([
      "read",
      "write",
    ]);
    for (const row of rows) {
      const labelEl = row.querySelector("[data-scope-group-label]");
      const iconSvg = labelEl?.querySelector("svg");
      expect(iconSvg).not.toBeNull();
      expect(iconSvg?.getAttribute("class")).toContain("size-3");
      // 좁을 때 자연스럽게 감기도록 flex-wrap 유지
      const list = row.querySelector("ul");
      expect(list?.className).toContain("flex-wrap");
    }

    // 칩 7개 모두 켬(surface · 1px border-line · 16px 아이콘 · 28px · 10px · text-label 500)
    const chips = [...host.querySelectorAll("[data-scope-chip]")];
    expect(chips.length).toBe(7);
    expect(host.querySelectorAll('[data-scope-chip="enabled"]').length).toBe(7);
    expect(host.querySelectorAll('[data-scope-chip="blocked"]').length).toBe(0);

    for (const chip of chips) {
      const classes = chip.className.split(/\s+/);
      expect(classes).toContain("min-h-control-sm");
      expect(classes).toContain("rounded-md");
      expect(classes).toContain("text-label");
      expect(classes).toContain("font-medium");
      expect(classes).toContain("bg-surface");
      expect(classes).toContain("border");
      expect(classes).toContain("border-line");
      expect(classes).toContain("text-ink");
      expect(classes).not.toContain("bg-warn-soft");
      const iconWrap = chip.querySelector('[data-scope-chip-icon="enabled"]');
      expect(iconWrap?.className).toContain("[&_svg]:size-4");
      expect(iconWrap?.querySelector("svg")).not.toBeNull();
    }

    // 막힘 · 미선택이 없으면 아래 빈 안내 0개
    expect(host.querySelectorAll("[data-scope-blocked-reason]").length).toBe(0);
    expect(host.querySelectorAll("[data-scope-unselected]").length).toBe(0);
    expect(host.querySelector("[data-scope-after]")).toBeNull();
  });

  it("업무 포함 9개(켬 5 · 막힘 3 · 미선택 1 · 까닭 2종): 수 5와 3, 3줄, 칩 8개, 까닭 2줄(중복 0 · 누락 0), 미선택 1줄", () => {
    const host = mount(
      createElement(ScopeChips, {
        items: WORK_9_MIXED,
        copy: KO_COPY,
        testId: "scope-9",
      })
    );

    // 수는 5와 3 (미선택 1개는 두 수에서 제외)
    const availableEl = host.querySelector('[data-scope-count="available"]');
    const blockedEl = host.querySelector('[data-scope-count="blocked"]');
    expect(availableEl?.hasAttribute("data-numeric")).toBe(true);
    expect(blockedEl?.hasAttribute("data-numeric")).toBe(true);
    expect(availableEl?.textContent).toBe("쓸 수 있음 5");
    expect(blockedEl?.textContent).toBe("막힘 3");

    // 읽기 · 쓰기 · 업무 3줄, 각 12px 아이콘
    const rows = [...host.querySelectorAll("[data-scope-group]")];
    expect(rows.map((row) => row.getAttribute("data-scope-group"))).toEqual([
      "read",
      "write",
      "work",
    ]);
    for (const row of rows) {
      expect(
        row.querySelector("[data-scope-group-label] svg")?.getAttribute("class")
      ).toContain("size-3");
    }

    // 칩 8개(켬 5 + 막힘 3), 미선택 1개(읽음 처리)는 칩 0개
    const chips = [...host.querySelectorAll("[data-scope-chip]")];
    expect(chips.length).toBe(8);
    expect(host.querySelectorAll('[data-scope-chip="enabled"]').length).toBe(5);
    expect(host.querySelectorAll('[data-scope-chip="blocked"]').length).toBe(3);
    expect(chips.some((chip) => chip.textContent?.includes("읽음 처리"))).toBe(false);

    // 막힘 칩 3개는 warn-soft · warn · 자물쇠(16px) + 테두리 없음 + 까닭 문단 aria-describedby 연결
    const blockedChips = [...host.querySelectorAll('[data-scope-chip="blocked"]')];
    for (const chip of blockedChips) {
      const classes = chip.className.split(/\s+/);
      expect(classes).toContain("min-h-control-sm");
      expect(classes).toContain("rounded-md");
      expect(classes).toContain("text-label");
      expect(classes).toContain("font-medium");
      expect(classes).toContain("bg-warn-soft");
      expect(classes).toContain("text-warn");
      expect(classes).not.toContain("border-line");
      expect(classes).not.toContain("bg-surface");
      const lockIcon = chip.querySelector('[data-scope-chip-icon="lock"]');
      expect(lockIcon).not.toBeNull();
      expect(lockIcon?.getAttribute("class")).toContain("size-4");
      expect(lockIcon?.getAttribute("class")).toContain("text-warn");
      const describedId = chip.getAttribute("aria-describedby");
      expect(describedId).toBeTruthy();
      expect(document.getElementById(describedId ?? "")?.textContent).toContain(
        chip.textContent ?? ""
      );
    }

    // 까닭 2줄: 같은 까닭 중복 0건, 막힌 기능 3개 누락 0건
    const reasonLines = [...host.querySelectorAll("[data-scope-blocked-reason]")];
    expect(reasonLines.length).toBe(2);
    expect(
      reasonLines.map((line) => line.getAttribute("data-scope-blocked-reason"))
    ).toEqual(["admin_policy", "work_readonly_policy"]);
    expect(reasonLines[0]?.textContent).toBe(
      "관리자가 막음: 반응 · 새 DM 열기. 다시 허락하면 바로 열려요."
    );
    expect(reasonLines[1]?.textContent).toBe(
      "워크스페이스 정책이 막음: 업무 고치기. 지금은 읽기만 열려 있어요."
    );

    // 미선택 1줄
    const unselectedLines = [...host.querySelectorAll("[data-scope-unselected]")];
    expect(unselectedLines.length).toBe(1);
    expect(unselectedLines[0]?.textContent).toBe("고르지 않음: 읽음 처리");
  });

  it("같은 막힌 까닭이 떨어져 들어와도 중복 없이 1줄로 모으고, 미선택 여러 개도 칩 0개 · 1줄로 모은다", () => {
    const interleaved: readonly ScopeChipItem[] = [
      { id: "a", group: "read", label: "채널 · 메시지 · 인박스", status: "enabled" },
      { id: "b", group: "read", label: "검색", status: "enabled" },
      { id: "c", group: "read", label: "멤버 보기", status: "unselected" },
      { id: "d", group: "write", label: "반응", status: "blocked", reason: REASON_ADMIN },
      { id: "e", group: "work", label: "업무 고치기", status: "blocked", reason: REASON_WORK_READONLY },
      { id: "f", group: "write", label: "새 DM 열기", status: "blocked", reason: REASON_ADMIN },
      { id: "g", group: "write", label: "읽음 처리", status: "unselected" },
    ];

    const host = mount(
      createElement(ScopeChips, {
        items: interleaved,
        copy: KO_COPY,
      })
    );

    expect(host.querySelector('[data-scope-count="available"]')?.textContent).toBe("쓸 수 있음 2");
    expect(host.querySelector('[data-scope-count="blocked"]')?.textContent).toBe("막힘 3");
    expect(host.querySelectorAll("[data-scope-chip]").length).toBe(5);

    const reasonLines = [...host.querySelectorAll("[data-scope-blocked-reason]")];
    expect(reasonLines.length).toBe(2);
    expect(reasonLines[0]?.textContent).toContain("반응 · 새 DM 열기");
    expect(reasonLines[1]?.textContent).toContain("업무 고치기");

    const unselectedLines = [...host.querySelectorAll("[data-scope-unselected]")];
    expect(unselectedLines.length).toBe(1);
    expect(unselectedLines[0]?.textContent).toBe("고르지 않음: 멤버 보기 · 읽음 처리");

    // 켬 칩에 icon을 생략해도 기본 16px 아이콘이 붙는다
    const defaultIconChip = host.querySelector('[data-scope-id="a"]');
    expect(
      defaultIconChip?.querySelector('[data-scope-chip-icon="enabled"] svg')
    ).not.toBeNull();
  });

  it("코어 판정만 신뢰(양성·음성 대조): 같은 항목이라도 코어 status가 enabled/blocked/unselected이면 그대로 반영한다", () => {
    // 양성 대조: enabled
    const enabledHost = mount(
      createElement(ScopeChips, {
        items: [{ id: "react", group: "write", label: "반응", status: "enabled" }],
        copy: KO_COPY,
      })
    );
    expect(enabledHost.querySelector('[data-scope-chip="enabled"]')).not.toBeNull();
    expect(enabledHost.querySelector('[data-scope-chip="blocked"]')).toBeNull();
    expect(enabledHost.querySelector('[data-scope-count="available"]')?.textContent).toBe("쓸 수 있음 1");
    expect(enabledHost.querySelector('[data-scope-count="blocked"]')?.textContent).toBe("막힘 0");
    expect(enabledHost.querySelectorAll("[data-scope-blocked-reason]").length).toBe(0);

    // 음성 대조: blocked
    const blockedHost = mount(
      createElement(ScopeChips, {
        items: [
          {
            id: "react",
            group: "write",
            label: "반응",
            status: "blocked",
            reason: REASON_ADMIN,
          },
        ],
        copy: KO_COPY,
      })
    );
    expect(blockedHost.querySelector('[data-scope-chip="enabled"]')).toBeNull();
    expect(blockedHost.querySelector('[data-scope-chip="blocked"]')).not.toBeNull();
    expect(blockedHost.querySelector('[data-scope-count="available"]')?.textContent).toBe("쓸 수 있음 0");
    expect(blockedHost.querySelector('[data-scope-count="blocked"]')?.textContent).toBe("막힘 1");
    expect(blockedHost.querySelectorAll("[data-scope-blocked-reason]").length).toBe(1);

    // 미선택 대조: unselected (칩 0 · 두 수 모두 0 · 빈 well 숨김 · 미선택 1줄)
    const unselectedHost = mount(
      createElement(ScopeChips, {
        items: [{ id: "react", group: "write", label: "반응", status: "unselected" }],
        copy: KO_COPY,
      })
    );
    expect(unselectedHost.querySelectorAll("[data-scope-chip]").length).toBe(0);
    expect(unselectedHost.querySelector('[data-scope-count="available"]')?.textContent).toBe("쓸 수 있음 0");
    expect(unselectedHost.querySelector('[data-scope-count="blocked"]')?.textContent).toBe("막힘 0");
    expect(unselectedHost.querySelector("[data-dialog-well]")?.className).toContain("hidden");
    expect(unselectedHost.querySelector("[data-scope-unselected]")?.textContent).toBe("고르지 않음: 반응");
  });

  it("번역 입력 계약(직접 문구 0개): 영어 번역 입력 시 한글 0글자이고 소스에 직접 문구·권한 재판정 코드가 없다", () => {
    const enReason: ScopeChipBlockedReason = {
      key: "admin_policy",
      formatLine: (items) => `Blocked by admin: ${items.join(" · ")}.`,
    };
    const host = mount(
      createElement(ScopeChips, {
        items: [
          { id: "r1", group: "read", label: "Channels", status: "enabled" },
          { id: "w1", group: "write", label: "Reactions", status: "blocked", reason: enReason },
          { id: "w2", group: "write", label: "Mark read", status: "unselected" },
          { id: "k1", group: "work", label: "View work", status: "enabled" },
        ],
        copy: EN_COPY,
      })
    );

    const text = host.textContent ?? "";
    expect(text).toContain("What it can do");
    expect(text).toContain("Available 2");
    expect(text).toContain("Blocked 1");
    expect(text).toContain("Blocked by admin: Reactions.");
    expect(text).toContain("Not selected: Mark read");
    expect(text).not.toMatch(/[가-힣]/);

    // 소스 정적 검사: 주석 제외 코드에 한글 문구 0건, 권한 모델 import 0건
    const code = stripComments(readFileSync(SCOPE_CHIPS_SOURCE_PATH, "utf8"));
    expect(code).not.toMatch(/[가-힣]/);
    expect(code).not.toContain("@momo/core/features/auth");
    expect(code).not.toContain("@momo/core/features/settings");
    expect(code).not.toContain("devScope");
  });

  it("고정 머리·발 선 0곳, 회색 안내 상자 0곳, 칩 기하 토큰(28px · 10px · text-label 500)이 실제로 컴파일된다", async () => {
    const source = readFileSync(SCOPE_CHIPS_SOURCE_PATH, "utf8");
    const code = stripComments(source);
    // 고정 머리·발 선 및 회색 안내 상자 금지
    expect(code).not.toMatch(/\bborder-(?:b|t)(?:\s|"|')/);
    expect(code).not.toContain("bg-surface-muted");
    expect(code).not.toContain("bg-sheet");
    expect(code).not.toContain('role="alertdialog"');

    const host = mount(
      createElement(ScopeChips, {
        items: WORK_9_MIXED,
        copy: KO_COPY,
      })
    );

    // 렌더 DOM에도 고정 머리·발 선 및 회색 안내 상자 0곳
    const allElements = [...host.querySelectorAll("*")];
    for (const el of allElements) {
      const cls = typeof el.className === "string" ? el.className : "";
      expect(cls).not.toMatch(/(?:^|\s)border-[bt](?:\s|$)/);
      expect(cls).not.toContain("bg-surface-muted");
    }
    const afterBox = host.querySelector("[data-scope-after]");
    expect(afterBox).not.toBeNull();
    expect(afterBox?.className).not.toContain("bg-surface-muted");
    expect(afterBox?.className).not.toContain("rounded-");

    // tokens.css에서 칩 기하 토큰(28px · 10px · text-label · 500 · 12px · 16px) 컴파일 확인
    const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8");
    expect(tokensCss).toContain("--spacing-control-sm: 28px;");
    expect(tokensCss).toContain("--radius-md: 10px;");
    const css = await compileTokensCss([
      "min-h-control-sm",
      "rounded-md",
      "text-label",
      "font-medium",
      "bg-surface",
      "border-line",
      "bg-warn-soft",
      "text-warn",
      "size-3",
      "size-4",
      "py-marker",
    ]);
    expect(css).toContain("var(--spacing-control-sm)");
    expect(css).toContain("var(--radius-md)");
    expect(css).toContain("var(--text-label)");
    expect(css).toContain("font-weight: 500");
    expect(css).toContain("var(--warn-soft)");
    expect(css).toContain("var(--warn)");
  });

  it("전용 검수 견본: 전·후 5장면을 모두 그리고 보기 창 열기·닫기 초점 복귀가 동작한다", async () => {
    const host = mount(createElement(ScopeChipsReviewFixture));

    expect(
      host.querySelector('[data-testid="scope-chips-review-before-list"]')
    ).not.toBeNull();

    const clear7 = host.querySelector('[data-testid="review-7-clear"]');
    expect(clear7?.querySelectorAll("[data-scope-chip]").length).toBe(7);
    expect(clear7?.querySelectorAll("[data-scope-group]").length).toBe(2);
    expect(clear7?.querySelectorAll("[data-scope-blocked-reason]").length).toBe(0);
    expect(clear7?.querySelectorAll("[data-scope-unselected]").length).toBe(0);

    const mixed7 = host.querySelector('[data-testid="review-7-mixed"]');
    expect(mixed7?.querySelectorAll("[data-scope-chip]").length).toBe(4);
    expect(mixed7?.querySelectorAll("[data-scope-blocked-reason]").length).toBe(1);
    expect(mixed7?.querySelectorAll("[data-scope-unselected]").length).toBe(1);

    const nineTwo = host.querySelector('[data-testid="review-9-two-reasons"]');
    expect(nineTwo?.querySelector('[data-scope-count="available"]')?.textContent).toBe("쓸 수 있음 5");
    expect(nineTwo?.querySelector('[data-scope-count="blocked"]')?.textContent).toBe("막힘 3");
    expect(nineTwo?.querySelectorAll("[data-scope-chip]").length).toBe(8);
    expect(nineTwo?.querySelectorAll("[data-scope-group]").length).toBe(3);
    expect(nineTwo?.querySelectorAll("[data-scope-blocked-reason]").length).toBe(2);
    expect(nineTwo?.querySelectorAll("[data-scope-unselected]").length).toBe(1);

    const largeSection = host.querySelector(
      '[data-testid="scope-chips-review-large-text"]'
    );
    expect(largeSection?.getAttribute("data-text-scale")).toBe("large");

    // 보기 창 열기 → 닫기 X 초점 → 닫기 → opener 초점 복귀
    const opener = host.querySelector(
      '[data-testid="scope-chips-review-open-dialog"]'
    ) as HTMLButtonElement;
    expect(opener).not.toBeNull();
    opener.focus();
    act(() => opener.click());

    const dialog = document.querySelector('[data-testid="scope-chips-review-dialog"]');
    expect(dialog).not.toBeNull();
    const closeBtn = dialog?.querySelector("[data-dialog-close]") as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(closeBtn));

    act(() => closeBtn.click());
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-testid="scope-chips-review-dialog"]')
      ).toBeNull()
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
