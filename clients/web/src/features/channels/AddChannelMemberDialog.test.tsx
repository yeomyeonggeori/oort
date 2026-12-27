// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { koreanLocale } from "@/testing/koLocale";
import { AddChannelMemberProvider } from "./AddChannelMemberProvider";
import { AddChannelMemberDialog } from "./LazyAddChannelMemberDialog";
import { useOpenAddChannelMember } from "./useAddChannelMember";

// #5800 AC2 · AC3: 채널 멤버 추가 창이 공용 목록 줄(ListGroup surface="sheet" · StaticListRow ·
// ListRowSkeleton)을 쓰고, 추가 성공 시 다음 단추로 초점이 이어지며, 영어 화면에 한글이 남지 않는다.

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const ALICE = "00000000-0000-7000-8000-000000000102";
const BOB = "00000000-0000-7000-8000-000000000103";
const AGENT = "00000000-0000-7000-8000-000000000104";

const addChannelMemberMock = vi.fn();
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  addChannelMember: (...args: unknown[]) => addChannelMemberMock(...args),
}));

function makeMember(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Alex Park",
    handle: "alex",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

const directoryState = {
  members: [] as RosterMember[],
  isPending: false,
  error: null as Error | null,
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useDirectory: () => ({
      directory: makeDirectory(directoryState.members),
      isPending: directoryState.isPending,
      error: directoryState.error,
      refetch: vi.fn(),
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let ko: AppLocale;
let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // 창은 따로 받는다(#8092). 여기서는 받아 둔 뒤의 동작을 본다.
  await AddChannelMemberDialog.preload();
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  addChannelMemberMock.mockReset();
  directoryState.isPending = false;
  directoryState.error = null;
  directoryState.members = [
    makeMember(ME, { displayName: "Alex Park", handle: "alex", role: "owner", channelIds: [CH] }),
    makeMember(ALICE, { displayName: "Mina Cho", handle: "mina", channelIds: [] }),
    makeMember(BOB, { displayName: "Sam Lee", handle: "sam", channelIds: [CH] }),
    makeMember(AGENT, {
      kind: "agent",
      displayName: "Hermes",
      handle: "hermes",
      ownerHumanId: ME,
      channelIds: [],
    }),
  ];
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

function Opener() {
  const open = useOpenAddChannelMember();
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "open-add-member",
      onClick: (event: React.MouseEvent<HTMLElement>) =>
        open({ id: CH, name: "design-lab", opener: event.currentTarget }),
    },
    "open"
  );
}

async function mountAndOpen(locale: AppLocale) {
  const session: SessionContextValue = {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "Alex Park", handle: "alex" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session },
            createElement(
              MemoryRouter,
              null,
              createElement(AddChannelMemberProvider, null, createElement(Opener))
            )
          )
        ),
      })
    );
    await Promise.resolve();
  });

  await act(async () => {
    host!.querySelector<HTMLButtonElement>('[data-testid="open-add-member"]')!.click();
    await Promise.resolve();
  });
  return { client };
}

describe("AddChannelMemberDialog (#5800): 공용 목록 줄(StaticListRow) · 영어 화면", () => {
  it("시트 그릇 ListGroup 과 정적 변형 StaticListRow 로 사람·에이전트 줄을 그린다", async () => {
    await mountAndOpen(ko);

    const people = document.querySelector<HTMLElement>('[data-testid="add-member-people"]')!;
    const agents = document.querySelector<HTMLElement>('[data-testid="add-member-agents"]')!;
    expect(people.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
    expect(agents.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
    expect(people.querySelector("h2")?.textContent).toBe("사람 2");
    expect(agents.querySelector("h2")?.textContent).toBe("에이전트 1");

    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="add-member-row"]')];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.getAttribute("data-list-row-variant")).toBe("static");
      // 줄 전체는 단추가 아니라 div 이고, 추가 가능 줄에만 끝 칸에 단추가 선다.
      expect(row.firstElementChild?.tagName).toBe("DIV");
    }
    const agentRow = rows.find((r) => r.dataset.memberId === AGENT)!;
    expect(agentRow.textContent).toContain("@hermes · Alex Park 님이 관리");
    expect(document.querySelectorAll('[data-testid="add-member-button"]').length).toBe(2);
    expect(document.querySelectorAll('[data-testid="add-member-present"]').length).toBe(1);
  });

  it("로딩 중에는 공용 스켈레톤 줄(ListRowSkeleton)이 시트 그릇 안에 선다", async () => {
    directoryState.members = [];
    directoryState.isPending = true;
    await mountAndOpen(ko);

    const skel = document.querySelector<HTMLElement>('[data-testid="add-member-skeleton"]')!;
    expect(skel).not.toBeNull();
    expect(skel.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
    expect(skel.querySelectorAll('[data-testid="skeleton-row"]').length).toBe(6);
  });

  it("추가 뒤 행이 멤버로 뒤집히면 rowRef 로 다음 추가 단추에 초점이 이어진다", async () => {
    addChannelMemberMock.mockResolvedValue({ ok: true });
    await mountAndOpen(ko);

    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="add-member-button"]')];
    expect(buttons).toHaveLength(2);
    await act(async () => {
      buttons[0]!.focus();
      buttons[0]!.click();
      // 명부 갱신으로 방금 누른 사람이 채널 멤버로 뒤집힘
      directoryState.members = directoryState.members.map((m) =>
        m.id === ALICE ? { ...m, channelIds: [CH] } : m
      );
      await Promise.resolve();
    });
    // 재렌더 반영
    await act(async () => {
      const search = document.querySelector<HTMLInputElement>('[data-testid="add-member-search"]')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, " ");
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    const remaining = document.querySelector<HTMLButtonElement>('[data-testid="add-member-button"]')!;
    expect(remaining.dataset.memberId).toBe(AGENT);
    expect(document.activeElement).toBe(remaining);
  });

  it("영어로 둔 채널 멤버 추가 창에 한글이 남지 않는다", async () => {
    await mountAndOpen(en);

    const dialog = document.querySelector<HTMLElement>('[data-testid="add-channel-member-dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent ?? "").not.toMatch(/[가-힣]/);
    for (const btn of dialog.querySelectorAll<HTMLElement>("button")) {
      expect(btn.getAttribute("aria-label") ?? "").not.toMatch(/[가-힣]/);
    }
    expect(document.querySelector('[data-testid="add-member-people"] h2')?.textContent).toBe(
      "People 2"
    );
    expect(document.querySelector('[data-testid="add-member-agents"] h2')?.textContent).toBe(
      "Agents 1"
    );
  });

  it("설명 문장은 어절 단위로 줄바꿈하고(break-keep) 긴 채널 이름은 넘치지 않는다(wrap-break-word, #6486)", async () => {
    await mountAndOpen(ko);

    const desc = document.querySelector<HTMLElement>('[data-testid="add-member-description"]')!;
    expect(desc).not.toBeNull();
    expect(desc.className.split(/\s+/)).toContain("break-keep");
    expect(desc.className.split(/\s+/)).toContain("wrap-break-word");

    const css = await compileTokensCss(desc.className.split(/\s+/).filter(Boolean));
    expect(css).toContain("word-break: keep-all");
    expect(css).toContain("overflow-wrap: break-word");
  });
});

describe("D5 · 멤버 추가 창 부품 이관 · 검색 · 긴 목록 키보드 선택 · 초점 복귀 (#7490)", () => {
  const setSearch = async (value: string) => {
    const search = document.querySelector<HTMLInputElement>('[data-testid="add-member-search"]')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  };

  it("공용 머리·몸(감지점 2개)·발을 쓰고 고정 선 0곳, 닫기 뒤 opener로 초점이 돌아온다", async () => {
    await mountAndOpen(ko);
    const dlg = document.querySelector<HTMLElement>('[data-testid="add-channel-member-dialog"]')!;
    const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
    const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
    const footer = dlg.querySelector<HTMLElement>("[data-dialog-footer]")!;

    expect(header).not.toBeNull();
    expect(dlg.querySelectorAll("[data-dialog-close]")).toHaveLength(0);
    expect(body.className.split(/\s+/)).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(footer).not.toBeNull();
    expect(header.className.split(/\s+/)).not.toContain("border-b");
    expect(footer.className.split(/\s+/)).not.toContain("border-t");
    expect(document.activeElement).toBe(document.querySelector('[data-testid="add-member-search"]'));

    const opener = document.querySelector<HTMLButtonElement>('[data-testid="open-add-member"]')!;
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="add-member-close"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-testid="add-channel-member-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("검색·빈 결과·긴 목록(25명)에서 수동 초점 이동 없이 방향키 탐색·지우기 초점 복귀·선택·Esc 초점 복귀가 동작한다", async () => {
    addChannelMemberMock.mockResolvedValue({ ok: true });
    const owner = directoryState.members[0]!;
    const candidates = Array.from({ length: 25 }, (_, i) =>
      makeMember(`00000000-0000-7000-8000-000000001${String(i).padStart(3, "0")}`, {
        displayName: `Member ${i + 1}`,
        handle: `member-${i + 1}`,
        channelIds: [],
      })
    );
    directoryState.members = [owner, ...candidates];
    await mountAndOpen(ko);

    const search = document.querySelector<HTMLInputElement>('[data-testid="add-member-search"]')!;
    expect(document.activeElement).toBe(search);
    expect(document.querySelectorAll('[data-testid="add-member-button"]')).toHaveLength(25);

    // 빈 결과 → 실제 키보드(↓/↑/↓)로 검색 지우기 이동 후 누르면 수동 focus() 없이 검색 칸으로 초점이 돌아온다.
    await setSearch("no-such-person");
    expect(document.querySelector('[data-testid="add-member-no-match"]')).not.toBeNull();
    const clearBtn = document.querySelector<HTMLButtonElement>('[data-testid="add-member-clear"]')!;
    expect(clearBtn).not.toBeNull();
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(clearBtn);
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(search);
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(clearBtn);
    await act(async () => {
      (document.activeElement as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(search.value).toBe("");
    expect(document.querySelectorAll('[data-testid="add-member-button"]')).toHaveLength(25);
    expect(document.activeElement).toBe(search);

    // 수동 focus() 없이 검색 칸에서 이어서 긴 목록 ↓/↑ 키보드 이동 + 마지막 후보 선택
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="add-member-button"]')];
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(buttons[0]);
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(buttons[1]);
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(buttons[0]);
    await act(async () => {
      (document.activeElement as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(addChannelMemberMock).toHaveBeenCalledTimes(1);
    expect(addChannelMemberMock).toHaveBeenCalledWith(WS, CH, candidates[0]!.id);

    // Esc로 닫으면 opener로 초점 복귀
    const opener = document.querySelector<HTMLButtonElement>('[data-testid="open-add-member"]')!;
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-testid="add-channel-member-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("낮은 창에서는 공용 높이 계산이 검색 줄을 반영해 머리 스크롤·바깥 스크롤 선을 켜고 고정 발에 가린 후보를 드러낸다 (#7490 r2 M1·M2)", async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    try {
      const owner = directoryState.members[0]!;
      const candidates = Array.from({ length: 16 }, (_, i) =>
        makeMember(`00000000-0000-7000-8000-000000002${String(i).padStart(3, "0")}`, {
          displayName: `Candidate ${i + 1}`,
          handle: `candidate-${i + 1}`,
          channelIds: [],
        })
      );
      directoryState.members = [owner, ...candidates];
      await mountAndOpen(ko);

      const dlg = document.querySelector<HTMLElement>('[data-testid="add-channel-member-dialog"]')!;
      const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
      const search = document.querySelector<HTMLInputElement>('[data-testid="add-member-search"]')!;
      const searchChrome = search.closest("div.shrink-0") as HTMLElement;
      const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
      const bodyContent = dlg.querySelector<HTMLElement>("[data-dialog-body-content]")!;
      const scrollport = dlg.querySelector<HTMLElement>("[data-dialog-scrollport]")!;
      const footer = dlg.querySelector<HTMLElement>("[data-dialog-footer]")!;

      let panelHeight = 340;
      const panelScrollHeight = 1100;
      let panelScrollTop = 0;
      Object.defineProperty(dlg, "clientHeight", { configurable: true, get: () => panelHeight });
      Object.defineProperty(dlg, "scrollHeight", { configurable: true, get: () => panelScrollHeight });
      Object.defineProperty(dlg, "scrollTop", {
        configurable: true,
        get: () => panelScrollTop,
        set: (v: number) => {
          panelScrollTop = v;
        },
      });
      Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 860 });
      Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => 860 });
      vi.spyOn(dlg, "getBoundingClientRect").mockImplementation(
        () => ({ top: 32, bottom: 32 + panelHeight, height: panelHeight, width: 358 }) as DOMRect
      );
      vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: 108 }) as DOMRect);
      vi.spyOn(searchChrome, "getBoundingClientRect").mockImplementation(() => ({ height: 56 }) as DOMRect);
      vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 860 }) as DOMRect);
      vi.spyOn(footer, "getBoundingClientRect").mockImplementation(
        () => ({ top: 32 + panelHeight - 76, bottom: 32 + panelHeight, height: 76, width: 358 }) as DOMRect
      );
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="add-member-button"]')];
      buttons.forEach((btn, idx) => {
        const baseTop = 212 + idx * 48;
        vi.spyOn(btn, "getBoundingClientRect").mockImplementation(
          () => ({ top: baseTop - panelScrollTop, bottom: baseTop + 34 - panelScrollTop, height: 34, width: 80 }) as DOMRect
        );
      });
      vi.spyOn(window, "getComputedStyle").mockImplementation(
        (el) =>
          ({
            display: "flex",
            position: "static",
            paddingTop: el === body ? "16px" : "0px",
            marginTop: "0px",
            marginBottom: "0px",
            getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
          }) as unknown as CSSStyleDeclaration
      );

      // 340 - 108 - 76 - 16 = 140(>=120)이지만 검색 줄 56px을 빼면 84(<120) → 머리 스크롤 전환
      act(() => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(dlg.getAttribute("data-dialog-header-scroll")).toBe("true");
      expect(dlg.getAttribute("data-scroll-top")).toBe("false");
      expect(dlg.getAttribute("data-scroll-bottom")).toBe("true");

      // 고정 발 아래에 놓인 5번째 후보까지 ↓로 이동하면 자동 스크롤로 발 위에 드러난다.
      const footerTop = footer.getBoundingClientRect().top;
      for (let step = 0; step < 5; step += 1) {
        act(() => {
          (document.activeElement as HTMLElement).dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
          );
        });
      }
      expect(document.activeElement).toBe(buttons[4]);
      expect(panelScrollTop).toBeGreaterThan(0);
      expect(buttons[4]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(footerTop - 8);
      expect(dlg.getAttribute("data-scroll-top")).toBe("true");

      // 창이 커지면 일반 모드로 복귀하고 바깥 scrollTop이 0으로 돌아온다.
      panelHeight = 720;
      act(() => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(dlg.getAttribute("data-dialog-header-scroll")).toBeNull();
      expect(panelScrollTop).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
