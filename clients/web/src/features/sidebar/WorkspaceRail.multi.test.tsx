// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { avatarFillClass, avatarToneIndex } from "@/features/common/avatarTone";
import { koreanFormatMessage } from "@/testing/koLocale";
import { WorkspaceRail } from "./WorkspaceRail";
import {
  WORKSPACE_RAIL_MAX_TILES,
  buildWorkspaceRailTiles,
  roveWorkspaceRailTiles,
  workspaceRailViewState,
  type WorkspaceRailAccountInput,
} from "./workspaceRailModel";

// =============================================================================
// #6657 (시안 5 K1 · ADR-0227 D1 · D4 · I-6) — 레일 다중 타일 · 지금 표시 ·
// 화살표/Enter 이동 · 1타일 무변경 · 4상태 · 동작 줄이기 · 좁은 폭 불변.
// =============================================================================

vi.mock("@/features/workspace/useAddWorkspace", () => ({
  useOpenAddWorkspace: () => () => undefined,
}));
vi.mock("./useWorkspaceAvatar", () => ({
  useWorkspaceAvatar: () => undefined,
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS = readFileSync(join(HERE, "../../design/tokens.css"), "utf8");
const RAIL_SOURCE = readFileSync(join(HERE, "./WorkspaceRail.tsx"), "utf8");

afterEach(() => {
  cleanup();
});

function makeAccounts(count: number, currentSlot = 1): WorkspaceRailAccountInput[] {
  const names = [
    "디자인팀",
    "제품본부",
    "플랫폼실",
    "보안팀",
    "인프라팀",
    "모바일실",
    "데스크탑팀",
    "데이터팀",
    "운영본부",
    "열번째초과팀",
  ];
  return Array.from({ length: count }, (_, idx) => {
    const slot = idx + 1;
    return {
      slot,
      workspaceId: `00000000-0000-7000-8000-00000000000${slot}`,
      workspaceName: names[idx] ?? `팀${slot}`,
      state: "ok" as const,
      current: slot === currentSlot,
    };
  });
}

function utilityBlock(css: string, name: string): string {
  const start = css.indexOf(`@utility ${name} {`);
  if (start < 0) throw new Error(`@utility ${name} not found`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  throw new Error(`@utility ${name} not closed`);
}

describe("Acceptance #1 — 타일이 하나일 때는 기존과 픽셀·마크업 그대로 (ADR-0227 I-6)", () => {
  it("계정이 1개 이하일 때 기존 1타일 span · rail-tile-current · w-marker 마크업을 그대로 쓴다", () => {
    for (const accounts of [undefined, [], makeAccounts(1, 1)]) {
      const view = render(
        <MemoryRouter>
          <WorkspaceRail
            workspace={{ name: "디자인팀", isPending: false, isError: false }}
            workspaceId="00000000-0000-7000-8000-000000000001"
            accounts={accounts}
            currentSlot={1}
            active={null}
          />
        </MemoryRouter>
      );
      expect(view.queryByTestId("workspace-tile-list")).toBeNull();
      const current = view.getByTestId("workspace-current");
      expect(current.tagName).toBe("SPAN");
      expect(current.getAttribute("aria-current")).toBe("true");
      // 면은 `rail-tile-current`가 칠한다. 따로 입히면 둘 가운데 무엇이 이길지 모른다.
      expect(current.className).not.toMatch(/\bbg-/);
      expect(current.className).toContain("text-ink");
      expect(current.className).toContain("rail-tile-current");
      expect(current.className).not.toContain("rail-tile-multi");
      const marker = current.querySelector(".rail-marker");
      expect(marker).not.toBeNull();
      expect(marker!.className).toContain("w-marker");
      expect(marker!.className).toContain("h-rail-marker");
      expect(marker!.className).toContain("rounded-sm");
      expect(current.querySelector(".rail-marker-multi")).toBeNull();
      view.unmount();
    }
  });
});

describe("Acceptance #2 — 시안 5 K1 계산값 · 기존 토큰 · 0px 이동 · 동작 줄이기", () => {
  it("tokens.css의 기존 토큰과 다중 타일 유틸리티가 시안 5 K1 값을 날 값 없이 계산한다", () => {
    // 레일 56 · 타일 44×44 · 모서리 10 · 간격 8 · 글자 17/24 600
    expect(TOKENS_CSS).toMatch(/--spacing-rail:\s*56px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-rail-tile:\s*44px;/);
    expect(TOKENS_CSS).toMatch(/--radius-md:\s*10px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-2:\s*8px;/);
    expect(TOKENS_CSS).toMatch(/--text-title:\s*calc\(var\(--type-rem\) \* 1\.0625\);/);
    expect(TOKENS_CSS).toMatch(/--text-title--line-height:\s*calc\(var\(--type-rem\) \* 1\.5\);/);
    // 막대 3×24(모서리 6 · 본문 글자색): 2px(--spacing-marker) + 1px(--spacing-px) = 3px
    expect(TOKENS_CSS).toMatch(/--spacing-marker:\s*2px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-px:\s*1px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-rail-marker:\s*24px;/);
    expect(TOKENS_CSS).toMatch(/--radius-sm:\s*6px;/);

    const marker = utilityBlock(TOKENS_CSS, "rail-marker-multi");
    expect(marker).toMatch(/inline-size:\s*calc\(var\(--spacing-marker\) \+ var\(--spacing-px\)\);/);
    expect(marker).toMatch(/block-size:\s*var\(--spacing-rail-marker\);/);
    expect(marker).toMatch(/border-radius:\s*var\(--radius-sm\);/);
    expect(marker).toMatch(/background-color:\s*var\(--on-band, var\(--ink-base\)\);/);

    const tile = utilityBlock(TOKENS_CSS, "rail-tile-multi");
    // 지금 타일 안쪽 1px 선, 호버·눌림 안쪽 1px 진한 선, 동작 줄이기 전이 0
    expect(tile).toMatch(/&\[aria-current="true"\]\s*\{\s*box-shadow:\s*inset 0 0 0 var\(--spacing-px\) var\(--line-base\);/);
    expect(tile).toMatch(/&:hover,\s*&:active\s*\{\s*box-shadow:\s*inset 0 0 0 var\(--spacing-px\) var\(--line-strong\);/);
    expect(tile).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*transition:\s*none;/);
    // 초점 고리 전이 오염 방지: outline-color나 all을 전이하지 않는다
    expect(tile).not.toMatch(/transition(?:-property)?:[^;]*(?:outline|all)/);
  });

  it("다중 타일은 아바타 색 짝 · 44×44 · 모서리 10 · 사이 8 · 17/24 600 · 안쪽 2px 신호색 고리 · 0px 이동 클래스를 가진다", () => {
    const accounts = makeAccounts(4, 2);
    const view = render(
      <MemoryRouter>
        <WorkspaceRail
          workspace={{ name: "제품본부", isPending: false, isError: false }}
          workspaceId={accounts[1]!.workspaceId}
          accounts={accounts}
          currentSlot={2}
          active={null}
        />
      </MemoryRouter>
    );
    const rail = view.getByTestId("workspace-rail");
    expect(rail.className).toContain("w-rail");
    expect(rail.className).toContain("shrink-0");

    const list = view.getByTestId("workspace-tile-list");
    expect(list.className).toContain("gap-2");

    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-workspace-tile]"));
    expect(buttons).toHaveLength(4);
    for (const [idx, button] of buttons.entries()) {
      const account = accounts[idx]!;
      expect(button.className).toContain("size-rail-tile");
      expect(button.className).toContain("shrink-0");
      expect(button.className).toContain("rounded-md");
      expect(button.className).toContain("text-title");
      expect(button.className).toContain("font-semibold");
      expect(button.className).toContain("rail-tile-multi");
      expect(button.className).toContain("focus-visible:focus-ring");
      expect(button.className).toContain("isolate");
      for (const token of avatarFillClass(account.workspaceId).split(" ")) {
        expect(button.className).toContain(token);
      }
      // 일반 타일에는 레이아웃을 미는 테두리 클래스가 없다(안쪽 선은 inset box-shadow)
      expect(button.className).not.toMatch(/\bborder\b/);
    }

    // 지금 타일(2번)에만 왼쪽 바깥 3×24 absolute 막대가 선다(이웃 자리 이동 0px)
    const markers = view.getAllByTestId("workspace-current-marker");
    expect(markers).toHaveLength(1);
    expect(markers[0]!.className).toContain("rail-marker-multi");
    expect(markers[0]!.className).toContain("absolute");
    expect(markers[0]!.className).toContain("-left-1");
    expect(markers[0]!.closest("button")?.getAttribute("data-workspace-slot")).toBe("2");
    expect(RAIL_SOURCE).not.toMatch(/\[[0-9]+px\]/);
  });

  it("서로 다른 워크스페이스 ID들이 아바타 색 짝 인덱스에 결정적으로 매핑된다", () => {
    const accounts = makeAccounts(9, 1);
    const tones = new Set(accounts.map((a) => avatarToneIndex(a.workspaceId)));
    expect(tones.size).toBeGreaterThanOrEqual(4);
  });
});

describe("Acceptance #3 — 타일 아홉 개 · 화살표/Enter 이동 · aria-current 정확히 하나", () => {
  it("계정이 10개 넘어도 9개까지만 추가 순서대로 그리고, aria-current는 정확히 하나다", () => {
    const accounts = makeAccounts(10, 3);
    const view = render(
      <MemoryRouter>
        <WorkspaceRail
          workspace={{ name: "플랫폼실", isPending: false, isError: false }}
          workspaceId={accounts[2]!.workspaceId}
          accounts={accounts}
          currentSlot={3}
          active={null}
        />
      </MemoryRouter>
    );
    const buttons = Array.from(
      view.getByTestId("workspace-tile-list").querySelectorAll<HTMLButtonElement>("[data-workspace-tile]")
    );
    expect(WORKSPACE_RAIL_MAX_TILES).toBe(9);
    expect(buttons).toHaveLength(9);
    expect(buttons.map((b) => Number(b.getAttribute("data-workspace-slot")))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);

    const currentNodes = view.container.querySelectorAll("[aria-current]");
    expect(currentNodes).toHaveLength(1);
    expect(currentNodes[0]!.getAttribute("aria-current")).toBe("true");
    expect(currentNodes[0]!.getAttribute("data-workspace-slot")).toBe("3");
    expect(currentNodes[0]!.getAttribute("data-testid")).toBe("workspace-current");

    // 로빙 tabindex: 초점 정거장은 정확히 1개(현재 타일)
    const tabStops = buttons.filter((b) => b.tabIndex === 0);
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]!.getAttribute("data-workspace-slot")).toBe("3");
  });

  it("ArrowDown · ArrowUp · Home · End로 9개 타일을 순회하고 Enter로 1회 전환을 호출한다", () => {
    const accounts = makeAccounts(9, 1);
    const onSelectSlot = vi.fn();
    const view = render(
      <MemoryRouter>
        <WorkspaceRail
          workspace={{ name: "디자인팀", isPending: false, isError: false }}
          workspaceId={accounts[0]!.workspaceId}
          accounts={accounts}
          currentSlot={1}
          onSelectSlot={onSelectSlot}
          active={null}
        />
      </MemoryRouter>
    );
    const list = view.getByTestId("workspace-tile-list");
    const tile = (slot: number) =>
      list.querySelector<HTMLButtonElement>(`[data-workspace-slot="${slot}"]`)!;

    tile(1).focus();
    expect(document.activeElement).toBe(tile(1));

    // 1 → 2 → … → 9 → 1 (순환)
    for (let next = 2; next <= 9; next += 1) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(tile(next));
    }
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(tile(1));

    // 1 → 9 (위로 순환), Home → 1, End → 9
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(tile(9));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(tile(1));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(tile(9));

    // 9번 타일에서 Enter → onSelectSlot(9, "운영본부", true) 정확히 1회
    fireEvent.keyDown(tile(9), { key: "Enter" });
    expect(onSelectSlot).toHaveBeenCalledTimes(1);
    expect(onSelectSlot).toHaveBeenCalledWith(9, "운영본부", true);

    // 비포인터 활성화(Space 등 detail === 0인 click)도 키보드 활성화로 본다
    fireEvent.click(tile(9), { detail: 0 });
    expect(onSelectSlot).toHaveBeenLastCalledWith(9, "운영본부", true);

    // 포인터 클릭(detail >= 1)은 viaKeyboard === false
    fireEvent.click(tile(9), { detail: 1 });
    expect(onSelectSlot).toHaveBeenLastCalledWith(9, "운영본부", false);
  });

  it("목록 DOM 바깥(포털)에서 올라온 화살표 키는 레일 초점을 빼앗지 않는다", () => {
    const list = document.createElement("ul");
    const btn1 = document.createElement("button");
    btn1.setAttribute("data-workspace-tile", "");
    btn1.setAttribute("data-workspace-slot", "1");
    const btn2 = document.createElement("button");
    btn2.setAttribute("data-workspace-tile", "");
    btn2.setAttribute("data-workspace-slot", "2");
    list.append(btn1, btn2);
    const outside = document.createElement("button");
    document.body.append(list, outside);
    outside.focus();

    const preventDefault = vi.fn();
    const moved = roveWorkspaceRailTiles(list, {
      key: "ArrowDown",
      target: outside,
      preventDefault,
    });
    expect(moved).toBeNull();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside);
    list.remove();
    outside.remove();
  });
});

describe("범위 4 — 네 상태(빈 · 불러오는 중 · 오류 · 정상)와 좁은 폭 불변", () => {
  it("빈 · 불러오는 중 · 오류 · 정상의 네 상태를 명확히 분류한다", () => {
    const readyWs = { name: "디자인팀", isPending: false, isError: false };
    expect(
      workspaceRailViewState({ accountCount: 1, switching: false, hasSwitchError: false, currentWorkspace: readyWs })
    ).toBe("empty");
    expect(
      workspaceRailViewState({ accountCount: 2, switching: true, hasSwitchError: false, currentWorkspace: readyWs })
    ).toBe("loading");
    expect(
      workspaceRailViewState({
        accountCount: 2,
        switching: false,
        hasSwitchError: false,
        currentWorkspace: { name: undefined, isPending: true, isError: false },
      })
    ).toBe("loading");
    expect(
      workspaceRailViewState({ accountCount: 2, switching: false, hasSwitchError: true, currentWorkspace: readyWs })
    ).toBe("error");
    expect(
      workspaceRailViewState({
        accountCount: 2,
        switching: false,
        hasSwitchError: false,
        currentWorkspace: { name: undefined, isPending: false, isError: true },
      })
    ).toBe("error");
    expect(
      workspaceRailViewState({ accountCount: 3, switching: false, hasSwitchError: false, currentWorkspace: readyWs })
    ).toBe("ready");
  });

  it("전환 중 타일은 aria-busy=true와 전환 문구를 갖고, reauth 타일은 재로그인 문구와 점선 윤곽을 갖는다", () => {
    const accounts: WorkspaceRailAccountInput[] = [
      { slot: 1, workspaceId: "ws-1", workspaceName: "디자인팀", state: "ok", current: true },
      { slot: 2, workspaceId: "ws-2", workspaceName: "제품본부", state: "ok", current: false },
      { slot: 3, workspaceId: "ws-3", workspaceName: "보안팀", state: "reauth", current: false },
    ];
    const tiles = buildWorkspaceRailTiles(koreanFormatMessage, {
      accounts,
      currentSlot: 1,
      currentWorkspace: { name: "디자인팀", isPending: false, isError: false },
      currentWorkspaceId: "ws-1",
      switchingSlot: 2,
    });
    expect(tiles.filter((t) => t.current).map((t) => t.slot)).toEqual([2]);
    expect(tiles[1]!.loading).toBe(true);
    expect(tiles[1]!.label).toBe("제품본부, 전환 중");
    expect(tiles[2]!.label).toBe("보안팀, 다시 로그인 필요");

    const view = render(
      <MemoryRouter>
        <WorkspaceRail
          workspace={{ name: "디자인팀", isPending: false, isError: false }}
          workspaceId="ws-1"
          accounts={accounts}
          currentSlot={1}
          switchingSlot={2}
          active={null}
        />
      </MemoryRouter>
    );
    const switchingTile = view.getByTestId("workspace-current");
    expect(switchingTile.getAttribute("data-workspace-slot")).toBe("2");
    expect(switchingTile.getAttribute("aria-busy")).toBe("true");
    expect(view.getByTestId("add-workspace").hasAttribute("disabled")).toBe(true);

    const reauthTile = view.getByTestId("workspace-tile-3");
    expect(reauthTile.getAttribute("data-account-state")).toBe("reauth");
    expect(reauthTile.className).toContain("border-dashed");
  });

  it("좁은 폭(<600px, 390 · 320)에서 사이드바는 고정 서랍이고 본문은 전체 폭이라 타일 수가 늘어도 본문·카드 폭 차이가 0이다", () => {
    const shellBlock = utilityBlock(TOKENS_CSS, "app-shell");
    const narrowStart = shellBlock.indexOf("@media (width < 600px)");
    expect(narrowStart).toBeGreaterThan(-1);
    const narrow = shellBlock.slice(narrowStart);
    expect(narrow).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    // 레일은 고정 56px이고 넘친 것을 자른다. 타일이 9개로 늘면 타일 묶음이 스스로 굴러(#8126) 가로 폭이 56px로 불변이다
    expect(RAIL_SOURCE).toContain("w-rail shrink-0 flex-col items-center gap-2 overflow-hidden");
    expect(RAIL_SOURCE).toContain('className="rail-scroll rail-spaces"');
  });
});
