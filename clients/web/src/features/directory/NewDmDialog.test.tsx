// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { dismissTemporarySurfaces } from "@momo/core/features/notifications/entryDismiss";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { __resetEntryDrafts } from "@/lib/entryDrafts";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import {
  FOCUS_MODALITY_ATTRIBUTE,
  initFocusModality,
} from "@/design/focusModality";
import { koreanLocale } from "@/testing/koLocale";
import { ShellNavProvider } from "@/app/shellNav";
import { GroupDraftRoute } from "@/features/chat/GroupDraftRoute";
import { ConversationInfo } from "@/features/chat/ConversationInfo";
import { NewDmDialog } from "@/features/channels/LazyChannelDialogs";
import { NewDmProvider } from "./NewDmProvider";
import { useOpenNewDm } from "./useNewDm";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const DOHYUN = "00000000-0000-7000-8000-000000000111";
const SEOYEON = "00000000-0000-7000-8000-000000000112";
const INTERN = "00000000-0000-7000-8000-000000000114";
const SUSPENDED = "00000000-0000-7000-8000-000000000115";
const EXISTING_DM = "00000000-0000-7000-8000-000000000301";
const CREATED_DM = "00000000-0000-7000-8000-000000000399";

const openDirectMessage = vi.fn();
const createGroupDm = vi.fn();
const sendMessage = vi.fn();
const updateReadState = vi.fn();
const renameGroupDm = vi.fn();
const leaveChannel = vi.fn();
vi.mock("@momo/core/lib/sessionStamp", async importOriginal => ({
  ...(await importOriginal<typeof import("@momo/core/lib/sessionStamp")>()),
  sessionStamp: () => ({}), isCurrentSession: () => true,
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  createGroupDm: (...args: unknown[]) => createGroupDm(...args),
  sendMessage: (...args: unknown[]) => sendMessage(...args),
  updateReadState: (...args: unknown[]) => updateReadState(...args),
  renameGroupDm: (...args: unknown[]) => renameGroupDm(...args),
  leaveChannel: (...args: unknown[]) => leaveChannel(...args),
  openDirectMessage: (...args: unknown[]) => openDirectMessage(...args),
}));

function member(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "이름",
    handle: "handle",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}
const roster = [
  member(ME, { displayName: "한지후", handle: "jihu" }),
  member(DOHYUN, { displayName: "이도현", handle: "dohyun" }),
  member(SEOYEON, { displayName: "박서연", handle: "seoyeon" }),
  member(INTERN, { displayName: "김인턴", handle: "intern", kind: "agent" }),
  member(SUSPENDED, { displayName: "정지된사람", handle: "gone", status: "suspended" }),
];
const dmWithDohyun: Channel = {
  id: EXISTING_DM,
  workspaceId: WS,
  kind: "dm",
  muted: false,
  memberIds: [ME, DOHYUN],
} as Channel;

const channelsState = { dms: [dmWithDohyun] as Channel[] };
/** 명부 질의 한 개. `error`를 주면 명부는 비어 있다(받아 둔 멤버가 없는 실패). */
const directoryState = { error: null as Error | null, refetch: vi.fn() };
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({ groups: { channels: [], dms: channelsState.dms } }),
    useDirectory: () => ({
      directory: makeDirectory(directoryState.error ? [] : roster),
      isPending: false,
      error: directoryState.error,
      refetch: directoryState.refetch,
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let en: AppLocale;

const session: SessionContextValue = {
  session: {
    accessToken: "a",
    refreshToken: "r",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

function Opener() {
  const open = useOpenNewDm();
  return createElement("button", { "data-testid": "opener", onClick: (e: React.MouseEvent<HTMLElement>) => open(e.currentTarget) }, "열기");
}
function Where() {
  return createElement("span", { "data-testid": "where" }, useLocation().pathname);
}

async function mount(locale: AppLocale = ko, groupDmEnabled = false, room?: Channel): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree: ReactElement = createElement(LocaleProvider, {
    locale,
    children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionProvider,
        { value: session },
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          <NewDmProvider groupDmEnabled={groupDmEnabled}>
            <Opener /><Where />
            {groupDmEnabled && (
              <ShellNavProvider value={{ isMobile: false, drawerOpen: false, openDrawer: vi.fn(), closeDrawer: vi.fn() }}>
                <Routes>
                  <Route path="/new-conversation/:draftId" element={<GroupDraftRoute />} />
                  <Route path="*" element={room ? (
                    <ConversationInfo channel={room} directory={makeDirectory(roster)} selfId={ME} name="대화"
                      peer={room.isGroup ? null : roster[1]} onProfile={vi.fn()} />
                  ) : null} />
                </Routes>
              </ShellNavProvider>
            )}
          </NewDmProvider>
        )
      )
    ),
  });
  await act(async () => {
    root?.render(tree);
    await Promise.resolve();
  });
  return host;
}

const dialog = () => document.querySelector<HTMLElement>('[data-testid="new-dm-dialog"]');
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="new-dm-row"]')];
const where = () => document.querySelector('[data-testid="where"]')!.textContent;
async function openDialog(h: HTMLElement) {
  await act(async () => {
    h.querySelector<HTMLElement>('[data-testid="opener"]')!.click();
    await Promise.resolve();
  });
}

beforeAll(() => NewDmDialog.preload());
beforeAll(async () => {
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  directoryState.error = null;
  directoryState.refetch.mockReset();
  __resetEntryDrafts();
  channelsState.dms = [dmWithDohyun];
  openDirectMessage.mockReset();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("새 다이렉트 메시지 모달 (#3662)", () => {
  it("닫혀 있을 때는 마운트되지 않고, 열면 받는 사람 검색 칸에 캐럿이 선다", async () => {
    const h = await mount();
    expect(dialog()).toBeNull();
    await openDialog(h);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("new-dm-search");
  });

  it("목록은 나와 활동 중이 아닌 멤버를 뺀 사람·에이전트고, 이미 DM이 있는 사람만 「대화 중」이다", async () => {
    const h = await mount();
    await openDialog(h);
    const names = rows().map((r) => r.getAttribute("data-member-id"));
    expect(names.sort()).toEqual([DOHYUN, SEOYEON, INTERN].sort());
    expect(document.querySelector('[data-testid="new-dm-agents"]')).not.toBeNull();
    const withDm = rows().filter((r) => r.hasAttribute("data-has-dm")).map((r) => r.getAttribute("data-member-id"));
    expect(withDm).toEqual([DOHYUN]);
  });

  it("이름·핸들로 거르고, 일치가 없으면 비어 있음을 말한다", async () => {
    const h = await mount();
    await openDialog(h);
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, "seoyeon");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows().map((r) => r.getAttribute("data-member-id"))).toEqual([SEOYEON]);
    await act(async () => {
      set.call(input, "zzzz");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('[data-testid="new-dm-no-match"]')).not.toBeNull();
  });

  it("이미 DM이 있는 사람을 고르면 만들지 않고 그 DM으로 이동하고 닫힌다", async () => {
    const h = await mount();
    await openDialog(h);
    await act(async () => {
      rows().find((r) => r.getAttribute("data-member-id") === DOHYUN)!.click();
      await Promise.resolve();
    });
    expect(openDirectMessage).not.toHaveBeenCalled();
    expect(where()).toBe(`/c/${EXISTING_DM}`);
    expect(dialog()).toBeNull();
  });

  it("DM이 없는 사람을 고르면 POST /dms로 만들고 서버가 준 DM으로 이동하고 닫힌다", async () => {
    openDirectMessage.mockResolvedValue({ channel: { id: CREATED_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, SEOYEON] } });
    const h = await mount();
    await openDialog(h);
    await act(async () => {
      rows().find((r) => r.getAttribute("data-member-id") === SEOYEON)!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(openDirectMessage).toHaveBeenCalledTimes(1);
    expect(openDirectMessage).toHaveBeenCalledWith(WS, SEOYEON);
    expect(where()).toBe(`/c/${CREATED_DM}`);
    expect(dialog()).toBeNull();
  });

  it("만들기가 실패하면 모달이 열린 채 그 사람 행 아래에 이유가 선다", async () => {
    openDirectMessage.mockRejectedValue(new Error("boom"));
    const h = await mount();
    await openDialog(h);
    await act(async () => {
      rows().find((r) => r.getAttribute("data-member-id") === SEOYEON)!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dialog()).not.toBeNull();
    expect(where()).toBe("/");
    expect(document.querySelector('[data-testid="new-dm-error"]')).not.toBeNull();
  });

  it("검색 결과가 한 명이면 Enter 한 번으로 고른다", async () => {
    const h = await mount();
    await openDialog(h);
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, "dohyun");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(where()).toBe(`/c/${EXISTING_DM}`);
  });

  it("검색 칸에서 ↓ 로 목록에 들어가고, 목록에서 ↑ 로 첫 행에서 검색 칸으로 돌아온다", async () => {
    const h = await mount();
    await openDialog(h);
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(rows()[0]);
    await act(async () => {
      rows()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(rows()[1]);
    await act(async () => {
      rows()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      rows()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(input);
  });
});

describe("알림 클릭이 닫은 모달은 쓰던 검색어를 돌려준다 (#5058)", () => {
  const typeQuery = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const searchValue = () => document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!.value;

  it("검색어를 쓰던 중 알림 클릭이 닫으면, 다시 연 모달이 그 검색어와 거른 목록으로 선다 — 한 번만이다", async () => {
    const h = await mount();
    await openDialog(h);
    await typeQuery("seoyeon");

    await act(async () => {
      dismissTemporarySurfaces();
    });
    expect(dialog()).toBeNull();

    await openDialog(h);
    expect(searchValue()).toBe("seoyeon");
    expect(rows().map((r) => r.getAttribute("data-member-id"))).toEqual([SEOYEON]);

    // 돌려받은 모달을 사람이 닫으면 평소처럼 버려진다 — 다음에 연 모달은 비어 있다.
    await act(async () => {
      document.querySelector<HTMLElement>("[data-dialog-close]")!.click();
    });
    expect(dialog()).toBeNull();
    await openDialog(h);
    expect(searchValue()).toBe("");
  });

  it("사람이 닫기로 닫은 모달은 맡기지 않는다 — 다시 연 모달은 비어 있다", async () => {
    const h = await mount();
    await openDialog(h);
    await typeQuery("seoyeon");

    await act(async () => {
      document.querySelector<HTMLElement>("[data-dialog-close]")!.click();
    });
    expect(dialog()).toBeNull();

    await openDialog(h);
    expect(searchValue()).toBe("");
    expect(rows()).toHaveLength(3);
  });
});

// #5242: 멤버 목록을 불러오지 못했을 때. 옛 「멤버 목록을 불러오지 못했어요.」 배너는 원인 상자다.
describe("새 다이렉트 메시지 모달: 멤버 목록 불러오기 실패 (#5242)", () => {
  // 지키는 것: 받아 둔 멤버가 없으면 상자(제목 + 이유 + 다시 시도). 이유는 원인을 따라가고 다시 시도가 명부를 다시 읽는다.
  it("실패하면 원인 상자가 서고, 이유가 원인을 따라가며, 다시 시도가 명부를 다시 읽는다", async () => {
    const cases: [boolean, string, string][] = [
      [false, "deviceOffline", "오프라인이에요. 연결되면 다시 불러올 수 있어요."],
      [true, "serverUnreachable", "서버에 닿지 못했어요."],
    ];
    for (const [online, cause, reason] of cases) {
      vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(online);
      directoryState.error = new NetworkError("unreachable", 15_000);
      directoryState.refetch.mockClear();
      const h = await mount();
      await openDialog(h);
      const box = document.querySelector<HTMLElement>('[data-testid="new-dm-roster-error"]');
      expect(box, cause).not.toBeNull();
      expect(box?.getAttribute("role")).toBe("alert");
      expect(box?.getAttribute("data-cause")).toBe(cause);
      expect(box?.textContent).toContain("멤버 목록을 불러오지 못했어요");
      expect(box?.querySelector('[data-testid="load-failure-reason"]')?.textContent).toBe(reason);
      expect(document.body.textContent).not.toContain("멤버 명부를 불러오지 못했습니다");
      await act(async () => {
        box?.querySelector("button")?.click();
      });
      expect(directoryState.refetch).toHaveBeenCalledTimes(1);
      act(() => root?.unmount());
      host?.remove();
      document.body.innerHTML = "";
      root = null;
      host = null;
      vi.restoreAllMocks();
    }
  });

  it("실패하지 않았으면 상자가 없고 목록이 선다", async () => {
    const h = await mount();
    await openDialog(h);
    expect(document.querySelector('[data-testid="new-dm-roster-error"]')).toBeNull();
    expect(rows().length).toBeGreaterThan(0);
  });
});

describe("새 다이렉트 메시지 모달 (#5800): 검색 ↓ 초점 고리 · 영어 화면", () => {
  it("마우스로 들어와 검색 칸에서 ↓를 누르면 첫 줄에 초점이 서고 keyboard 모달리티로 올라간다", async () => {
    const stop = initFocusModality(document);
    try {
      const h = await mount();
      act(() => {
        document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      });
      await openDialog(h);
      const search = document.querySelector<HTMLInputElement>('[data-testid="new-dm-search"]')!;
      act(() => {
        search.focus();
      });
      expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("pointer");

      act(() => {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(rows()[0]);
      expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("keyboard");
      // #6486 AC3: 새 DM 시트 묶음의 첫 줄·마지막 줄 단추가 모서리 초점 고리 셀렉터 경로와 일치한다.
      const peopleSurface = document.querySelector<HTMLElement>(
        '[data-testid="new-dm-people"] [data-list-surface="sheet"]'
      );
      expect(peopleSurface?.querySelector(":scope > ul > li:first-child > button:first-child")).toBe(rows()[0]);
      expect(peopleSurface?.querySelector(":scope > ul > li:last-child > button:last-child")).not.toBeNull();
    } finally {
      stop();
      document.documentElement.removeAttribute(FOCUS_MODALITY_ATTRIBUTE);
    }
  });

  it("영어로 둔 새 DM 창에 접속 낱말을 포함해 한글이 남지 않는다", async () => {
    const prev = roster.splice(
      0,
      roster.length,
      member(ME, { displayName: "Alex Park", handle: "alex" }),
      member(DOHYUN, { displayName: "Mina Cho", handle: "mina", online: true }),
      member(SEOYEON, { displayName: "Sam Lee", handle: "sam", presenceStatus: "away", online: true }),
      member(INTERN, { displayName: "Hermes", handle: "hermes", kind: "agent", hostOnline: true })
    );
    try {
      const h = await mount(en);
      await openDialog(h);
      const dlg = dialog()!;
      expect(dlg.textContent ?? "").not.toMatch(/[가-힣]/);
      expect(dlg.textContent).toContain("Online");
      expect(dlg.textContent).toContain("Away");
      expect(dlg.textContent).toContain("Connected");
      for (const row of rows()) {
        expect(row.getAttribute("aria-label") ?? "").not.toMatch(/[가-힣]/);
      }
    } finally {
      roster.splice(0, roster.length, ...prev);
    }
  });

  it("새 DM 창 설명은 공용 DialogDescription 으로 어절 줄바꿈(break-keep)과 긴 토큰 끊기(wrap-break-word)를 갖는다 (#6527)", async () => {
    const h = await mount(ko);
    await openDialog(h);
    const dlg = dialog()!;
    const describedBy = dlg.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const desc = document.getElementById(describedBy!)!;
    expect(desc).not.toBeNull();
    const tokens = desc.className.split(/\s+/);
    expect(tokens).toContain("break-keep");
    expect(tokens).toContain("wrap-break-word");
  });
});

describe("D5 · 새 다이렉트 메시지 창 부품 이관 (#7490)", () => {
  it("머리 X 1개, 발 중복 닫기 0개, 받는 사람 검색과 결과가 한 DialogBody에 묶이고 고정 선 0곳이다", async () => {
    const h = await mount(ko);
    await openDialog(h);
    const dlg = dialog()!;
    const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
    const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;

    expect(header).not.toBeNull();
    expect(header.querySelectorAll("[data-dialog-close]")).toHaveLength(1);
    expect(dlg.querySelectorAll("[data-dialog-close]")).toHaveLength(1);
    expect(dlg.querySelector("[data-dialog-footer]")).toBeNull();
    expect(dlg.querySelector('[data-testid="new-dm-close"]')).toBeNull();

    expect(body).not.toBeNull();
    expect(body.className.split(/\s+/)).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(body.querySelector('[data-testid="new-dm-recipient-field"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="new-dm-search"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="new-dm-list"]')).not.toBeNull();

    expect(header.className.split(/\s+/)).not.toContain("border-b");
    for (const el of dlg.querySelectorAll<HTMLElement>("*")) {
      const classes = el.className && typeof el.className === "string" ? el.className.split(/\s+/) : [];
      expect(classes).not.toContain("border-b");
      expect(classes).not.toContain("border-t");
    }
  });

  it("에이전트를 고르면 POST /dms로 열고 그 대화로 이동하며, 닫기 X와 Esc 모두 opener로 초점이 돌아온다", async () => {
    openDirectMessage.mockResolvedValue({
      channel: { id: CREATED_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, INTERN] },
    });
    const h = await mount(ko);
    const opener = h.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
    opener.focus();
    await openDialog(h);
    expect(document.activeElement).toBe(dialog()!.querySelector('[data-testid="new-dm-search"]'));

    // 머리 X 닫기 → opener 초점 복귀
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>("[data-dialog-close]")!.click();
      await Promise.resolve();
    });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);

    // 다시 연 뒤 실제 키보드 Esc 닫기 → opener 초점 복귀
    await openDialog(h);
    expect(document.activeElement).toBe(dialog()!.querySelector('[data-testid="new-dm-search"]'));
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);

    await openDialog(h);
    await act(async () => {
      rows().find((r) => r.getAttribute("data-member-id") === INTERN)!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(openDirectMessage).toHaveBeenCalledTimes(1);
    expect(openDirectMessage).toHaveBeenCalledWith(WS, INTERN);
    expect(where()).toBe(`/c/${CREATED_DM}`);
    expect(dialog()).toBeNull();
  });

  it("대화를 여는 요청이 진행 중인 동안에는 머리 X와 Esc를 눌러도 닫히지 않는다", async () => {
    let finish!: (value: unknown) => void;
    openDirectMessage.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const h = await mount(ko);
    await openDialog(h);

    await act(async () => {
      rows().find((r) => r.getAttribute("data-member-id") === SEOYEON)!.click();
      await Promise.resolve();
    });
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>("[data-dialog-close]")!.click();
      await Promise.resolve();
    });
    expect(dialog()).not.toBeNull();
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(dialog()).not.toBeNull();

    await act(async () => {
      finish({ channel: { id: CREATED_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, SEOYEON] } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dialog()).toBeNull();
  });
});

describe("여럿이 하는 대화", () => {
  const rowFor = (id: string) => rows().find(row => row.dataset.memberId === id)!;
  const chips = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="recipient-chip"]')];
  const byTest = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const key = (el: HTMLElement, value: string) =>
    act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })); });
  const group = { ...dmWithDohyun, id: CREATED_DM, isGroup: true, memberIds: [ME, DOHYUN, SEOYEON, INTERN] };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    createGroupDm.mockReset();
    sendMessage.mockReset();
    updateReadState.mockReset().mockRejectedValue(new TypeError());
    leaveChannel.mockReset();
    renameGroupDm.mockReset();
  });

  it.each([
    [{ defaultIdentity: true, asleep: true }, "정해진 말만 해요 · AI를 붙이면 깨어나요"],
    [{ paused: true }, "일시정지"],
    [{ hostOnline: false }, "연결이 꺼져 있어요"],
    [{ brainUnavailableReason: "paused" }, "지금은 부를 수 없어요."],
  ] as const)("꺼진 비서 한 명을 찾으면 까닭을 보여 주고 Enter로도 고르지 않는다 (%j)", async (state, reason) => {
    roster.push(member("off", { kind: "agent", displayName: "잠든 비서", handle: "sleep", ...state }));
    try {
      await openDialog(await mount(ko, true));
      const input = byTest("new-dm-search");
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "sleep");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(rowFor("off")?.textContent).toContain(reason);
      expect(rowFor("off").hasAttribute("disabled")).toBe(true);
      key(input, "Enter");
      expect(chips()).toHaveLength(0);
      expect((input as HTMLInputElement).value).toBe("sleep");
    } finally { roster.pop(); }
  });

  it("아홉 번째 칩을 백 번 넣고 빼도 상한과 다시 고르기가 함께 풀려요", async () => {
    const size = roster.length;
    try {
      for (let i = 0; i < 8; i++) roster.push(member(`more-${i}`, { displayName: "동명이인", handle: `who${i}` }));
      await openDialog(await mount(ko, true));
      expect(rows().find(row => row.dataset.memberId === "more-0")?.textContent).toContain("@who0");
      for (let i = 0; i < 8; i++) act(() => rows()[i].click());
      for (let n = 0; n < 100; n++) {
        act(() => rows()[8].click());
        expect(chips()).toHaveLength(9);
        expect(dialog()?.textContent).toContain("10명까지예요");
        expect(rows()[9].hasAttribute("disabled")).toBe(true);
        act(() => chips()[8].click());
        expect(chips()).toHaveLength(8);
        expect(rows()[9].hasAttribute("disabled")).toBe(false);
      }
      expect(document.activeElement).toBe(byTest("new-dm-search"));
    } finally { roster.length = size; }
  }, 30000);

  it("방향키와 Backspace로 고치고 한 명이면 기존 1:1을 열어요", async () => {
    channelsState.dms.unshift({ ...group, memberIds: [ME, DOHYUN] });
    await openDialog(await mount(ko, true));
    const input = byTest("new-dm-search");
    key(input, "ArrowDown");
    expect(document.activeElement).toBe(rows()[0]);
    act(() => rowFor(DOHYUN).click());
    act(() => rowFor(SEOYEON).click());
    key(input, "Backspace");
    expect(chips()).toHaveLength(1);
    act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    key(input, "Enter");
    expect(where()).toBe("/");
    act(() => { input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })); });
    key(input, "Enter");
    expect(where()).toBe(`/c/${EXISTING_DM}`);
    expect(openDirectMessage).not.toHaveBeenCalled();
  });

  it("초안과 조합 종료 Enter로는 만들지 않고 글을 다시 보낼 때 방과 번호를 지켜요", async () => {
    await openDialog(await mount(ko, true));
    act(() => rowFor(DOHYUN).click());
    act(() => rowFor(INTERN).click());
    expect(dialog()?.textContent).toContain("모두 승인하면 들어와요");
    await act(async () => byTest("start-conversation").click());
    expect(where()).toMatch(/^\/new-conversation\//);
    const input = document.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "첫 글");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    key(input, "Enter");
    expect(createGroupDm).not.toHaveBeenCalled();
    createGroupDm.mockResolvedValue({ channel: { ...group, memberIds: [ME, DOHYUN] } });
    sendMessage.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce({ seq: 5 });
    await act(async () => byTest("composer-send").click());
    expect(input.value).toBe("첫 글");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("연결");
    await act(async () => byTest("composer-send").click());
    // 읽은 자리를 못 적어도 방은 열려요. 적을 때는 내 첫 글까지예요(「새 메시지」 선이 내 글 위에 서지 않게).
    expect(updateReadState.mock.calls).toEqual([[WS, CREATED_DM, 5, expect.objectContaining({ readIntent: "explicit_open" })]]);
    expect(where()).toBe(`/c/${CREATED_DM}`);
    expect(createGroupDm).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]).toEqual(sendMessage.mock.calls[1]);
    expect(sendMessage.mock.calls[0][3]).toBe("첫 글");
  });

  it.each([dmWithDohyun, group])("사람 더하기는 사람만 채워요 ($id)", async room => {
    await mount(ko, true, room);
    await act(async () => byTest("head-info-trigger").click());
    const add = [...byTest("head-info").querySelectorAll("button")].find(one => one.textContent === "사람 더하기")!;
    act(() => add.click());
    expect(chips()).toHaveLength(room.isGroup ? 2 : 1);
    expect(chips().map(one => one.textContent)).not.toContain("김인턴");
    key(byTest("new-dm-search"), "Escape");
    expect(chips()).toHaveLength(0);
    expect(byTest("head-info")).toBeTruthy();
  });
  it("그룹 이름은 판 안에서 고치고, 나가기는 취소하거나 한 번 확인해요", async () => {
    await mount(ko, true, group);
    await act(async () => byTest("head-info-trigger").click());
    const button = (name: string) => [...byTest("head-info").querySelectorAll("button")]
      .find(one => one.textContent === name || one.getAttribute("aria-label") === name)!;
    expect([...byTest("group-dm-faces").children].map(face => face.getAttribute("data-member-id")))
      .toEqual([DOHYUN, SEOYEON]);
    act(() => button("이름 바꾸기").click());
    const input = byTest("head-info").querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  모임  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    renameGroupDm.mockResolvedValue({ ...group, name: "모임" });
    await act(async () => button("저장").click());
    expect(renameGroupDm).toHaveBeenCalledWith(WS, CREATED_DM, "모임");
    act(() => button("대화 나가기").click());
    expect(document.activeElement).toBe(byTest("group-leave-cancel"));
    expect(byTest("head-info").querySelectorAll("li")).toHaveLength(4);
    act(() => byTest("group-leave-cancel").click());
    expect(leaveChannel).not.toHaveBeenCalled();
    act(() => button("대화 나가기").click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)); });
    await act(async () => byTest("group-leave-confirm").click());
    expect(leaveChannel).toHaveBeenCalledWith(WS, CREATED_DM);
    expect(leaveChannel).toHaveBeenCalledTimes(1);
  });

});
