// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PresenceWrite, RosterMember } from "@momo/core/lib/api";
import { PRESENCE_WRITE_FAILED_KEY } from "@momo/core/features/presence/model";
import type { NotificationRulesPatch } from "@momo/core/features/settings/notificationRules";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { AddWorkspaceOpenContext } from "@/features/workspace/useAddWorkspace";
import { ApiError } from "@momo/core/lib/api";
import { resetShortcutBindingsForTest, setBinding } from "@/app/shortcutBindings";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ProfileCard } from "./ProfileCard";
import { closeGetApp, getAppOpener, useGetAppOpen } from "@/features/getApp/getAppStore";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createDeferred, createMessageCopy } from "@momo/core/testkit";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 예전과 같은 문장을 그대로 단정한다.
const koCopy = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });


const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";

// 방해 금지 기한 시험(#2899)은 쓰기 두 길을 모두 감시한다: 프로필 메뉴는 `PUT /presence`
// 하나로만 쓰고, 알림 규칙(`notification-rules`)은 PUT 도 PATCH 도 보내지 않아야 한다.
// 서버가 방해 금지를 고를 때 같은 트랜잭션에서 일시 중지를 묶어 켜기 때문이다.
const setPresenceStatus = vi.hoisted(() => vi.fn());
const leaveWorkspace = vi.hoisted(() => vi.fn());
const openAddWorkspace = vi.hoisted(() => vi.fn());
const putNotificationRules = vi.hoisted(() => vi.fn());
const patchNotificationRules = vi.hoisted(() => vi.fn());
const shell = vi.hoisted(() => ({ tauri: false }));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  get IS_TAURI() {
    return shell.tauri;
  },
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    setPresenceStatus: (workspaceId: string, write: PresenceWrite) =>
      setPresenceStatus(workspaceId, write) as Promise<unknown>,
    leaveWorkspace: (...args: unknown[]) => leaveWorkspace(...args) as Promise<unknown>,
  };
});

vi.mock("@momo/core/features/settings/notificationRules", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@momo/core/features/settings/notificationRules")
    >();
  return {
    ...actual,
    putNotificationRules: (...args: unknown[]) => putNotificationRules(...args),
    patchNotificationRules: (workspaceId: string, patch: NotificationRulesPatch) =>
      patchNotificationRules(workspaceId, patch),
  };
});

let lastClient: QueryClient | null = null;

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let korean: AppLocale;
/** 메뉴의 「워크스페이스 설정」이 옮겨 간 자리(MemoryRouter 안에서 읽는다). */
let lastLocation = "";
/** 「앱 받기」 창이 열려 있는가. 창은 앱 바깥(`GetAppHost`)에 서므로 여기서는 열림만 본다. */
let getAppOpen = false;

function LocationProbe() {
  const location = useLocation();
  lastLocation = `${location.pathname}${location.search}`;
  getAppOpen = useGetAppOpen();
  return null;
}

beforeAll(async () => {
  korean = await koreanLocaleForTest();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  if (typeof globalThis.PointerEvent === "undefined") {
    globalThis.PointerEvent = class PointerEvent extends MouseEvent {
      constructor(type: string, init?: MouseEventInit) {
        super(type, init);
      }
    } as unknown as typeof PointerEvent;
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    };
  }
});

beforeEach(() => {
  setPresenceStatus.mockReset();
  setPresenceStatus.mockResolvedValue({ status: "dnd" });
  leaveWorkspace.mockReset();
  leaveWorkspace.mockResolvedValue(undefined);
  openAddWorkspace.mockReset();
  lastLocation = "";
  putNotificationRules.mockReset();
  patchNotificationRules.mockReset();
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
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  closeGetApp();
  shell.tauri = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function rosterMember(over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role: "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    presenceStatus: "auto",
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

function sessionValue(logout: () => void): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout,
    replaceSessionMember: () => undefined,
  };
}

type CardProps = Parameters<typeof ProfileCard>[0];

/**
 * 사이드바처럼 명부 캐시에서 내 행을 꺼내 카드에 넘긴다(`memberFor(명부)`). 캐시를 칠하면 카드가 다시 그려진다.
 * 질의는 꺼 둬서(`enabled: false`) 무효화가 서버를 부르지 않는다.
 */
function RosterBoundCard(props: Omit<CardProps, "selfMember">) {
  const roster = useQuery<RosterMember[]>({
    queryKey: ["roster", WS],
    queryFn: () => new Promise<RosterMember[]>(() => undefined),
    enabled: false,
    staleTime: Infinity,
  });
  return createElement(ProfileCard, { ...props, selfMember: roster.data?.[0] });
}

function mountCard(
  logout: () => void = () => undefined,
  selfMember: RosterMember = rosterMember(),
  extra: { workspaceName?: string; compact?: boolean; selfName?: string; fromRoster?: boolean; connected?: boolean; leaveDrawer?: () => void } = {}
): HTMLElement {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  lastClient = client;
  if (extra.fromRoster) client.setQueryData(["roster", WS], [selfMember]);
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: sessionValue(logout) },
      createElement(
        LocaleContext.Provider,
        { value: korean },
        createElement(
          MemoryRouter,
          null,
          createElement(LocationProbe),
          createElement(
            AddWorkspaceOpenContext.Provider,
            { value: openAddWorkspace },
            extra.fromRoster
              ? createElement(RosterBoundCard, {
                  workspaceId: WS,
                  selfMemberId: MEMBER_ID,
                  selfName: extra.selfName ?? "한지후",
                  connected: extra.connected ?? true,
                  workspaceName: extra.workspaceName,
                  compact: extra.compact,
                })
              : createElement(ProfileCard, {
                  workspaceId: WS,
                  selfMemberId: MEMBER_ID,
                  selfMember,
                  selfName: extra.selfName ?? "한지후",
                  connected: extra.connected ?? true,
                  workspaceName: extra.workspaceName,
                  compact: extra.compact,
                  leaveDrawer: extra.leaveDrawer,
                })
          )
        )
      )
    )
  );
  act(() => mountedRoot?.render(tree));
  return host;
}

async function openMenu(): Promise<HTMLElement> {
  const trigger = document.querySelector(
    '[data-testid="profile-card"]'
  ) as HTMLButtonElement | null;
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
    );
    trigger!.click();
  });
  return vi.waitFor(() => {
    const menu = document.querySelector('[data-testid="profile-card-menu"]');
    expect(menu).not.toBeNull();
    return menu as HTMLElement;
  });
}

/** 메뉴 판의 줄(menuitem · 하위 메뉴를 여는 줄)과 구분선을 화면 차례대로. 구분선은 「|」로 적는다. */
function menuLayout(): string[] {
  const menu = document.querySelector('[data-testid="profile-card-menu"]');
  return [...(menu?.querySelectorAll('[role="menuitem"], [role="separator"]') ?? [])].map(
    (node) => (node.getAttribute("role") === "separator" ? "|" : node.getAttribute("data-testid") ?? "?")
  );
}

/** 메뉴를 열고 「상태 ›」를 눌러 하위 판을 연다(Radix 의 여는 줄은 클릭으로 연다). */
async function openStatusMenu(): Promise<HTMLElement> {
  await openMenu();
  const trigger = document.querySelector<HTMLElement>('[data-testid="profile-status"]');
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.click();
  });
  return vi.waitFor(() => {
    const sub = document.querySelector('[data-testid="profile-status-menu"]');
    expect(sub).not.toBeNull();
    return sub as HTMLElement;
  });
}

async function pressKey(key: string) {
  const target = document.activeElement ?? document.body;
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ProfileCard 로그아웃 (#1858)", () => {
  it("메뉴는 머리 카드 → 상태 묶음 → 설정 묶음 → 앱 받기 → 위험 묶음(나가기 · 로그아웃)이고, 로그아웃 아래 줄은 없다 (#6082)", async () => {
    mountCard();
    const menu = await openMenu();
    const logoutItem = menu.querySelector('[data-testid="profile-logout"]');
    expect(logoutItem?.textContent).toContain("로그아웃");
    expect(menuLayout()).toEqual([
      "profile-head",
      "|",
      "profile-status",
      "profile-set-status",
      "|",
      "nav-settings",
      "profile-workspace-settings",
      "profile-add-workspace",
      "|",
      "profile-get-app",
      "|",
      "profile-leave-workspace",
      "profile-logout",
    ]);
    // 위험한 줄 둘은 위험색이고, 판의 마지막 줄이 로그아웃이다(그 뒤에 아무 줄 · 구분선도 없다).
    expect(menu.querySelector('[data-testid="profile-leave-workspace"]')?.className).toContain("text-danger");
    expect(logoutItem?.className).toContain("text-danger");
    // 세 상태는 「상태 ›」 하위 판 안에 있다(펼친 줄이 아니다).
    expect(menu.querySelector('[data-testid="presence-option-auto"]')).toBeNull();
    expect(menu.querySelector('[data-testid="profile-status"]')?.getAttribute("aria-haspopup")).toBe("menu");
  });

  async function chooseLogout(): Promise<HTMLElement> {
    await openMenu();
    const logoutItem = document.querySelector(
      '[data-testid="profile-logout"]'
    ) as HTMLElement | null;
    expect(logoutItem).not.toBeNull();
    await act(async () => {
      logoutItem!.click();
    });
    return vi.waitFor(() => {
      const dialog = document.querySelector(
        '[data-testid="profile-logout-confirm"]'
      );
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain(
        "로그아웃하면 이 기기에 쓰다 만 초안이 지워져요."
      );
      expect(dialog?.textContent).toContain("로그아웃할까요?");
      return dialog as HTMLElement;
    });
  }

  it("로그아웃을 고르면 확인만 서고 logout 은 부르지 않는다", async () => {
    const logout = vi.fn();
    mountCard(logout);
    await chooseLogout();
    expect(logout).toHaveBeenCalledTimes(0);
  });

  it("확인을 누르면 logout 을 한 번 부른다", async () => {
    const logout = vi.fn();
    mountCard(logout);
    await chooseLogout();
    const confirm = document.querySelector(
      '[data-testid="profile-logout-confirm-action"]'
    ) as HTMLElement | null;
    expect(confirm).not.toBeNull();
    expect(confirm?.textContent).toContain("로그아웃");
    await act(async () => {
      confirm!.click();
    });
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("취소를 누르면 닫히고 logout 은 부르지 않는다", async () => {
    const logout = vi.fn();
    mountCard(logout);
    await chooseLogout();
    const cancel = document.querySelector(
      '[data-testid="profile-logout-cancel"]'
    ) as HTMLElement | null;
    expect(cancel).not.toBeNull();
    expect(cancel?.textContent).toContain("취소");
    await act(async () => {
      cancel!.click();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="profile-logout-confirm"]')
      ).toBeNull();
    });
    expect(logout).toHaveBeenCalledTimes(0);
  });

  it("Arrow 와 Enter 로 로그아웃에 도달해 확인을 연다", async () => {
    const logout = vi.fn();
    mountCard(logout);
    await openMenu();
    const seen: string[] = [];
    for (let step = 0; step < 12; step += 1) {
      const id = document.activeElement?.getAttribute("data-testid");
      if (id && id !== "profile-card-menu") seen.push(id);
      if (id === "profile-logout") break;
      await pressKey("ArrowDown");
    }
    expect(seen).toEqual([
      "profile-head",
      "profile-status",
      "profile-set-status",
      "nav-settings",
      "profile-workspace-settings",
      "profile-add-workspace",
      "profile-get-app",
      "profile-leave-workspace",
      "profile-logout",
    ]);
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "profile-logout"
    );
    await pressKey("Enter");
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="profile-logout-confirm"]')
      ).not.toBeNull();
    });
    expect(logout).toHaveBeenCalledTimes(0);
    const confirm = document.querySelector(
      '[data-testid="profile-logout-confirm-action"]'
    ) as HTMLElement | null;
    expect(confirm).not.toBeNull();
    await act(async () => {
      confirm!.click();
    });
    expect(logout).toHaveBeenCalledTimes(1);
  });
});

describe("ProfileCard 목록 끝 한 줄 (#3574)", () => {
  it("아바타·굵은 이름·둘째 줄(워크스페이스)이 한 단추 안에 선다", () => {
    mountCard(() => undefined, rosterMember(), { workspaceName: "여명거리" });
    const trigger = document.querySelector('[data-testid="profile-card"]');
    const name = trigger?.querySelector('[data-testid="self-name"]');
    expect(name?.textContent).toBe("한지후");
    expect(name?.className).toContain("font-semibold");
    expect(trigger?.querySelector('[data-testid="presence-control"]')).not.toBeNull();
    expect(
      trigger?.querySelector('[data-testid="self-subline"]')?.textContent
    ).toBe("여명거리");
    expect(trigger?.querySelector('[data-testid="custom-status"]')).toBeNull();
  });

  it("상태 메시지가 있으면 워크스페이스 이름 대신 상태가 둘째 줄이다", () => {
    mountCard(
      () => undefined,
      rosterMember({ statusEmoji: "🏝️", statusText: "휴가 중" }),
      { workspaceName: "여명거리" }
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(trigger?.querySelector('[data-testid="custom-status-text"]')?.textContent).toBe(
      "휴가 중"
    );
    expect(trigger?.querySelector('[data-testid="self-subline"]')).toBeNull();
  });

  it("워크스페이스 이름이 아직 없으면 둘째 줄을 그리지 않는다", () => {
    mountCard(() => undefined, rosterMember());
    expect(document.querySelector('[data-testid="self-subline"]')).toBeNull();
  });

  it("긴 이름과 상태는 말줄임이고 단추 안에서 넘치지 않는다", () => {
    mountCard(
      () => undefined,
      rosterMember({ statusText: "아주 긴 상태 메시지 ".repeat(8) }),
      { selfName: "Alexandria Montgomery-Wellington", workspaceName: "여명거리" }
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(trigger?.className).toContain("min-w-0");
    expect(trigger?.querySelector('[data-testid="self-name"]')?.className).toContain(
      "truncate"
    );
    expect(
      trigger?.querySelector('[data-testid="custom-status-text"]')?.className
    ).toContain("truncate");
  });

  it("클릭하면 프로필·상태 메뉴가 열린다", async () => {
    mountCard(() => undefined, rosterMember(), { workspaceName: "여명거리" });
    const menu = await openMenu();
    expect(menu.querySelector('[data-testid="profile-status"]')).not.toBeNull();
    expect(menu.querySelector('[data-testid="profile-set-status"]')).not.toBeNull();
  });

  it("접힘(compact)은 아바타만 서고 이름·둘째 줄은 보이지 않는다", () => {
    mountCard(
      () => undefined,
      rosterMember({ statusEmoji: "🏝️", statusText: "휴가 중" }),
      { workspaceName: "여명거리", compact: true }
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(trigger?.querySelector('[data-testid="presence-control"]')).not.toBeNull();
    const textWrap = trigger?.querySelector('[data-testid="self-name"]')?.parentElement;
    expect(textWrap?.className).toContain("hidden");
    expect(trigger?.getAttribute("aria-label")).toContain("한지후");
    expect(trigger?.getAttribute("aria-label")).toContain("휴가 중");
  });

  it("DND는 점으로 말한다(둘째 줄이 아니라 아바타 배지)", () => {
    mountCard(() => undefined, rosterMember({ presenceStatus: "dnd" }), {
      workspaceName: "여명거리",
    });
    expect(
      document
        .querySelector('[data-testid="presence-control"]')
        ?.getAttribute("data-effective")
    ).toBe("dnd");
  });
});

describe("ProfileCard 커스텀 상태 (#1889)", () => {
  it("shows the emoji and the text on the card's second line and in its name; the menu's head card keeps the handle line", async () => {
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "away",
        statusEmoji: "📅",
        statusText: "회의 중",
      })
    );
    expect(document.querySelector('[data-testid="presence-control"]')).not.toBeNull();
    expect(
      document.querySelector('[data-testid="presence-control"]')?.getAttribute(
        "data-effective"
      )
    ).toBe("away");
    expect(document.querySelector('[data-testid="custom-status-emoji"]')?.textContent).toBe(
      "📅"
    );
    expect(document.querySelector('[data-testid="custom-status-text"]')?.textContent).toBe(
      "회의 중"
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(trigger?.getAttribute("aria-label")).toContain("자리 비움");
    expect(trigger?.getAttribute("aria-label")).toContain("회의 중");
    expect(trigger?.getAttribute("aria-label")).not.toContain("📅");
    // #6082: 메뉴는 상태 메시지를 다시 적지 않는다(시안 3 S1의 머리 카드는 「@핸들 · 워크스페이스」). 상태 메시지는
    // 트리거의 둘째 줄과 이름이 말하고, 메뉴에서는 「상태 메시지 설정」이 그것을 고치는 자리다.
    await openMenu();
    expect(document.querySelector('[data-testid="profile-head-line"]')?.textContent).toBe("@jihu");
    expect(document.querySelector('[data-testid="profile-card-status-head"]')).toBeNull();
  });

  it("keeps an emoji-only status in the card's accessible name", () => {
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "auto",
        statusEmoji: "🤒",
      })
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(document.querySelector('[data-testid="custom-status-emoji"]')?.textContent).toBe(
      "🤒"
    );
    expect(trigger?.getAttribute("aria-label")).toContain("🤒");
  });

  it("shows a text-only status as the second line (#1889 R2-M2, #3574)", async () => {
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "auto",
        statusText: "고객사 미팅",
      })
    );
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(document.querySelector('[data-testid="custom-status-emoji"]')).toBeNull();
    expect(document.querySelector('[data-testid="custom-status-text"]')?.textContent).toBe(
      "고객사 미팅"
    );
    expect(trigger?.getAttribute("aria-label")).toContain("고객사 미팅");
  });

  it("the menu's width is the menu's own (240), so a long name or status cannot set it (#1889 R2-B1 → #6082)", async () => {
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "auto",
        statusEmoji: "📅",
        statusText:
          "3분기 게이트웨이 점검 중, 오후 6시 이후 응답이 늦습니다. 급하면 전화 주세요, 이 채널로만 남겨 주세요. urgent only 내일 6시",
      })
    );
    const menu = await openMenu();
    // 폭은 이름 · 핸들 · 상태 글의 길이가 아니라 메뉴의 것이다(`w-menu-wide`), 창이 좁으면 가용 폭에서 멈춘다.
    expect(menu.className).toContain("w-menu-wide");
    expect(menu.className).toContain("max-w-menu-available");
    // #5785: 줄이 늘어 낮은 창(200% 640×400)에서 위가 잘렸다. 높이도 가용 높이 안에서 스크롤한다.
    expect(menu.className).toContain("max-h-menu-available");
    // 머리 카드의 두 줄은 판을 넓히지 않고 말줄임이다.
    expect(menu.querySelector('[data-testid="profile-head-name"]')?.className).toContain("truncate");
    expect(menu.querySelector('[data-testid="profile-head-line"]')?.className).toContain("truncate");
  });

  it("hides a custom status when the clock crosses expiry while mounted", async () => {
    vi.useFakeTimers();
    const start = 1_800_000_000_000;
    vi.setSystemTime(start);
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "auto",
        statusEmoji: "📅",
        statusText: "회의 중",
        statusExpiresAtMs: start + 5_000,
      })
    );
    expect(document.querySelector('[data-testid="custom-status"]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(document.querySelector('[data-testid="custom-status"]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector('[data-testid="custom-status"]')).toBeNull();
  });

  it("does not draw an expired custom status", () => {
    mountCard(
      () => undefined,
      rosterMember({
        presenceStatus: "auto",
        statusEmoji: "📅",
        statusText: "회의 중",
        statusExpiresAtMs: 1,
      })
    );
    expect(document.querySelector('[data-testid="custom-status"]')).toBeNull();
    expect(document.querySelector('[data-testid="presence-control"]')).not.toBeNull();
  });

  it("opens the status dialog from 「상태 메시지 설정」, beside the declared-status row rather than replacing it", async () => {
    mountCard();
    const menu = await openMenu();
    expect(menu.querySelector('[data-testid="profile-status"]')).not.toBeNull();
    expect(menu.querySelector('[data-testid="profile-set-status"]')?.textContent).toBe("상태 메시지 설정");
    await act(async () => {
      menu
        .querySelector('[data-testid="profile-set-status"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="set-status-dialog"]')).not.toBeNull();
    });
  });
});

// ADR-0204 D2 (#2899): 방해 금지도 기한을 고르고 나서야 켜진다. 예전에는 항목 하나가 곧바로
// `PUT /presence {status: "dnd"}` 를 보냈고, 기한이 없는 그 켜짐이 서버에서 알림 일시 중지를
// 묶어 켠 채 15일 동안 풀리지 않았다. 지금은 항목이 쓰지 않고 기한 다이얼로그를 열며, 쓰기는
// 거기서 `{status: "dnd", dndUntilMs}` 하나로 난다.
describe("ProfileCard 방해 금지 기한 (#2899)", () => {
  const NOW = new Date(2026, 9, 16, 21, 7, 0, 0).getTime();
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 9, day, hour, minute, 0, 0).getTime();
  const RULES_KEY = ["settings", "notification-rules", WS];
  const ROSTER_KEY = ["roster", WS];

  const q = <T extends HTMLElement>(testId: string) =>
    document.querySelector(`[data-testid="${testId}"]`) as T | null;

  /** `Date.now()` 만 고정한다. 타이머는 진짜라 Radix·React 스케줄이 그대로 돈다. */
  function freezeClock() {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  }

  /** 가짜 시계 아래의 `vi.waitFor` 는 한 번 돌 때마다 시계를 50ms 밀므로 누르기 직전에 되돌린다. */
  async function confirmAtNow() {
    vi.setSystemTime(NOW);
    await clickTestId("pause-until-confirm");
  }

  async function clickTestId(testId: string) {
    await act(async () => {
      q(testId)!.click();
    });
  }

  function chooseUntil(value: string) {
    const select = q<HTMLButtonElement>("pause-until-select")!;
    act(() => {
      select.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const option = document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)!;
    act(() => {
      option.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  /** 카드를 세우고 명부·규칙 캐시를 씨앗으로 심는다(무효화를 잴 수 있게 관찰자 없이). */
  function mountSeeded(selfMember: RosterMember) {
    mountCard(() => undefined, selfMember);
    lastClient!.setQueryData(ROSTER_KEY, [selfMember]);
    lastClient!.setQueryData(RULES_KEY, { dnd: false, mentionOverridesMute: false });
    expect(lastClient!.getQueryState(RULES_KEY)?.isInvalidated).toBe(false);
  }

  async function openDndDialog() {
    await openStatusMenu();
    await clickTestId("presence-option-dnd");
    await vi.waitFor(() => expect(q("pause-until-dialog")).not.toBeNull());
  }

  it("항목을 누르면 쓰지 않고 메뉴가 닫히며 기한 다이얼로그가 열린다", async () => {
    freezeClock();
    mountSeeded(rosterMember());
    await openDndDialog();

    expect(setPresenceStatus).not.toHaveBeenCalled();
    expect(patchNotificationRules).not.toHaveBeenCalled();
    const dialog = q("pause-until-dialog")!;
    expect(dialog.textContent).toContain("방해 금지를 언제까지 켤까요?");
    expect(dialog.textContent).toContain("알림도 함께 멈춰요");
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    // 지금은 방해 금지가 아니므로 「지금은 …」 줄이 없다.
    expect(q("pause-until-current")).toBeNull();
  });

  it("기한을 고르고 확인하면 PUT presence 가 {status, dndUntilMs} 하나로 나가고 규칙은 쓰지 않는다", async () => {
    freezeClock();
    mountSeeded(rosterMember());
    await openDndDialog();

    chooseUntil("30m");
    await confirmAtNow();

    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(1));
    expect(setPresenceStatus).toHaveBeenCalledWith(WS, {
      status: "dnd",
      dndUntilMs: NOW + 30 * 60_000,
    });
    // 서버가 같은 트랜잭션에서 일시 중지를 묶어 켠다. 클라이언트가 규칙을 쓰면 묶음이 끊긴다.
    expect(putNotificationRules).not.toHaveBeenCalled();
    expect(patchNotificationRules).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(q("pause-until-dialog")).toBeNull());
  });

  it("쓰고 나면 명부에 방해 금지와 기한이 칠해지고, 알림 규칙 질의는 다시 읽도록 무효화된다", async () => {
    freezeClock();
    mountSeeded(rosterMember());
    await openDndDialog();

    chooseUntil("2h");
    await confirmAtNow();

    await vi.waitFor(() => expect(q("pause-until-dialog")).toBeNull());
    const [painted] = lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!;
    expect(painted.presenceStatus).toBe("dnd");
    expect(painted.dndUntilMs).toBe(NOW + 120 * 60_000);
    // 설정 › 알림의 스위치가 서버가 묶어 켠 실제 값을 그리게 하는 유일한 길이다.
    expect(lastClient!.getQueryState(RULES_KEY)?.isInvalidated).toBe(true);
  });

  it("방해 금지가 아닌 항목으로 나와도 규칙을 다시 읽는다(서버가 켜 둔 일시 중지를 되돌린다)", async () => {
    freezeClock();
    mountSeeded(rosterMember({ presenceStatus: "dnd", dndUntilMs: at(16, 21, 30) }));
    await openStatusMenu();

    await clickTestId("presence-option-away");

    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(1));
    expect(setPresenceStatus).toHaveBeenCalledWith(WS, { status: "away" });
    expect(putNotificationRules).not.toHaveBeenCalled();
    expect(patchNotificationRules).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(lastClient!.getQueryState(RULES_KEY)?.isInvalidated).toBe(true);
    });
    const [painted] = lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!;
    expect(painted.presenceStatus).toBe("away");
    expect(painted.dndUntilMs).toBeUndefined();
  });

  it("이미 방해 금지인 항목은 끝나는 때를 둘째 줄에 말하고, 누르면 기한을 바꾸는 다이얼로그가 열린다", async () => {
    freezeClock();
    mountSeeded(rosterMember({ presenceStatus: "dnd", dndUntilMs: at(16, 21, 30) }));
    await openStatusMenu();

    const note = q("presence-dnd-until")!;
    expect(note.textContent).toBe("오후 9:30까지");
    // 둘째 줄은 항목의 이름에 들어 있어 스크린리더가 기한을 함께 읽는다.
    expect(q("presence-option-dnd")!.textContent).toContain("방해 금지");
    expect(q("presence-option-dnd")!.textContent).toContain("오후 9:30까지");

    await clickTestId("presence-option-dnd");
    await vi.waitFor(() => expect(q("pause-until-dialog")).not.toBeNull());
    expect(q("pause-until-current")!.textContent).toBe("지금은 오후 9:30까지예요.");
    expect(setPresenceStatus).not.toHaveBeenCalled();
  });

  it("기한 없는 방해 금지는 「기한 없음 · 기한 정하기」로 보이고 다이얼로그가 그렇게 말한다", async () => {
    freezeClock();
    mountSeeded(rosterMember({ presenceStatus: "dnd" }));
    await openStatusMenu();

    expect(q("presence-dnd-until")!.textContent).toBe("기한 없음 · 기한 정하기");

    await clickTestId("presence-option-dnd");
    await vi.waitFor(() => expect(q("pause-until-dialog")).not.toBeNull());
    expect(q("pause-until-current")!.textContent).toBe("지금은 기한이 없어요.");
  });

  it("끝 시각이 길어도(다음 주 월요일 항목이 만드는 라벨) 둘째 줄을 말줄임으로 자르지 않고 어절로 접는다 (design-review B1)", async () => {
    freezeClock();
    mountSeeded(rosterMember({ presenceStatus: "dnd", dndUntilMs: at(19, 9) }));
    await openStatusMenu();

    const note = q("presence-dnd-until")!;
    // 하위 판 폭은 192px 라 이 라벨(145px)은 한 줄(126px)에 못 든다. 잘리는 대신 두 줄로 접혀야 한다.
    expect(note.textContent).toBe("10월 19일(월) 오전 9:00까지");
    expect(note.className).not.toMatch(/\btruncate\b/);
    expect(note.className).toMatch(/\bbreak-keep\b/);
    expect(note.className).toMatch(/\btext-balance\b/);
  });

  it("방해 금지의 기한이 지났으면 규칙과 명부를 다시 묻는다 — 스스로 풀지는 않는다 (design-review H3)", async () => {
    freezeClock();
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    mountSeeded(rosterMember({ presenceStatus: "dnd", dndUntilMs: at(16, 21, 0) }));
    const keys = invalidate.mock.calls.map((call) =>
      JSON.stringify((call[0] as { queryKey: unknown }).queryKey)
    );
    expect(keys).toContain(JSON.stringify(RULES_KEY));
    expect(keys).toContain(JSON.stringify(ROSTER_KEY));
    // 서버가 아직 켜져 있다고 답하면(캐시가 그대로) 메뉴는 방해 금지를 그대로 말한다.
    await openStatusMenu();
    expect(q("presence-option-dnd")!.getAttribute("aria-checked")).toBe("true");
    invalidate.mockRestore();
  });

  it("방해 금지의 기한이 아직 오지 않았으면 다시 묻지 않는다", async () => {
    freezeClock();
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    mountSeeded(rosterMember({ presenceStatus: "dnd", dndUntilMs: at(16, 22, 0) }));
    expect(invalidate).not.toHaveBeenCalled();
    invalidate.mockRestore();
  });

  it("방해 금지가 아닐 때 항목에는 둘째 줄이 없다", async () => {
    mountSeeded(rosterMember({ presenceStatus: "away" }));
    await openStatusMenu();
    expect(q("presence-dnd-until")).toBeNull();
  });

  it("쓰기가 실패하면 다이얼로그가 열린 채 이유를 말하고 명부를 되돌린다", async () => {
    freezeClock();
    setPresenceStatus.mockRejectedValue(new Error("presence write failed"));
    mountSeeded(rosterMember());
    await openDndDialog();

    chooseUntil("1h");
    await confirmAtNow();

    await vi.waitFor(() => expect(q("pause-until-error")).not.toBeNull());
    expect(q("pause-until-error")!.textContent).toContain(koCopy(PRESENCE_WRITE_FAILED_KEY));
    expect(q("pause-until-dialog")).not.toBeNull();
    const [row] = lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!;
    expect(row.presenceStatus).toBe("auto");
    expect(row.dndUntilMs).toBeUndefined();
    // 실패해도 서버가 어디까지 적용했는지는 모르니 규칙은 다시 읽는다.
    expect(lastClient!.getQueryState(RULES_KEY)?.isInvalidated).toBe(true);
    expect(patchNotificationRules).not.toHaveBeenCalled();
  });

  it("키보드: 다이얼로그가 열리면 초점이 안으로 들어가고, Esc 로 닫으면 프로필 카드로 돌아온다", async () => {
    freezeClock();
    mountSeeded(rosterMember());
    await openDndDialog();

    await vi.waitFor(() => {
      expect(
        document.activeElement?.closest('[data-testid="pause-until-dialog"]')
      ).not.toBeNull();
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() => expect(q("pause-until-dialog")).toBeNull());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(q("profile-card"));
    });
    expect(setPresenceStatus).not.toHaveBeenCalled();
  });

  it("취소하면 아무것도 쓰지 않는다", async () => {
    freezeClock();
    mountSeeded(rosterMember());
    await openDndDialog();
    chooseUntil("30m");

    await clickTestId("pause-until-cancel");

    await vi.waitFor(() => expect(q("pause-until-dialog")).toBeNull());
    expect(setPresenceStatus).not.toHaveBeenCalled();
    expect(lastClient!.getQueryState(RULES_KEY)?.isInvalidated).toBe(false);
  });
});

// 수리 1회차(#6082 r1 코드 H1 · H2 · H3, 화면 H1): 상태 쓰기는 워크스페이스 · 본인 · 세션마다 한 줄의 큐에 선다. 카드가 레일 ↔ 목록
// 끝으로 다시 마운트돼도, 방해 금지 기한 확정이 끼어도 PUT은 겹치지 않고 마지막에 고른 것이 서버에 남는다. 실패는 본인 행의
// 상태 필드만 되돌리고, 세션이 끝난 뒤의 늦은 실패는 캐시를 다시 만들지 않는다.
describe("ProfileCard 상태 쓰기 큐와 실패 한 줄 (#6082 수리 1)", () => {
  const q = (testId: string) =>
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const ROSTER_KEY = ["roster", WS];
  const OTHER = "00000000-0000-7000-8000-000000000102";

  let place: (next: "list" | "rail") => void = () => undefined;

  /** 사이드바처럼 카드가 목록 끝(펼침)과 레일(접힘) 사이를 오간다: 부모가 바뀌어 카드가 다시 마운트된다. 옆에 입력 칸 하나. */
  function Placed() {
    const [where, setWhere] = useState<"list" | "rail">("list");
    place = setWhere;
    const card = createElement(RosterBoundCard, {
      workspaceId: WS,
      selfMemberId: MEMBER_ID,
      selfName: "한지후",
      connected: true,
      compact: where === "rail",
    });
    return createElement(
      "div",
      null,
      where === "list"
        ? createElement("section", { key: "list", "data-testid": "place-list" }, card)
        : createElement("nav", { key: "rail", "data-testid": "place-rail" }, card),
      createElement("textarea", { "data-testid": "outside-input" })
    );
  }

  function mountPlaced(
    rows: RosterMember[] = [rosterMember()],
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
  ) {
    lastClient = client;
    client.setQueryData(ROSTER_KEY, rows);
    const host = document.createElement("div");
    document.body.append(host);
    mountedHost = host;
    mountedRoot = createRoot(host);
    act(() =>
      mountedRoot?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: sessionValue(() => undefined) },
            createElement(
              LocaleContext.Provider,
              { value: korean },
              createElement(
                MemoryRouter,
                null,
                createElement(AddWorkspaceOpenContext.Provider, { value: openAddWorkspace }, createElement(Placed))
              )
            )
          )
        )
      )
    );
    return client;
  }

  const selfRow = () =>
    lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!.find((row) => row.id === MEMBER_ID)!;

  async function chooseStatus(status: "auto" | "away") {
    await openStatusMenu();
    await act(async () => {
      q(`presence-option-${status}`)!.click();
    });
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
  }

  it("카드가 레일로 다시 마운트돼도 쓰기는 한 번에 하나이고, 마지막에 고른 값이 서버에 남는다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise).mockResolvedValue({});
    mountPlaced();
    await chooseStatus("away");
    act(() => place("rail"));
    expect(q("place-rail")?.querySelector('[data-testid="profile-card"]')).not.toBeNull();
    await chooseStatus("auto");
    // 앞의 PUT이 아직 답하지 않았다: 새 카드의 고르기는 같은 큐에서 기다린다.
    expect(setPresenceStatus).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({}));
    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(2));
    expect(setPresenceStatus.mock.calls.map(([, write]) => (write as PresenceWrite).status)).toEqual(["away", "auto"]);
    expect(selfRow().presenceStatus).toBe("auto");
  });

  it("방해 금지 기한 확정도 같은 큐에 선다: 앞의 PUT이 끝난 뒤에 나간다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise).mockResolvedValue({});
    mountPlaced();
    await chooseStatus("away");
    await openStatusMenu();
    await act(async () => {
      q("presence-option-dnd")!.click();
    });
    await vi.waitFor(() => expect(q("pause-until-dialog")).not.toBeNull());
    act(() => {
      q("pause-until-select")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    act(() => {
      document
        .querySelector<HTMLElement>('[role="option"][data-value="30m"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      q("pause-until-confirm")!.click();
    });
    expect(setPresenceStatus).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({}));
    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(2));
    expect((setPresenceStatus.mock.calls[1][1] as PresenceWrite).status).toBe("dnd");
    await vi.waitFor(() => expect(q("pause-until-dialog")).toBeNull());
    expect(selfRow().presenceStatus).toBe("dnd");
  });

  it("쓰기가 기다리는 동안 명부가 옛 값을 다시 그려도, 그 값을 명시적으로 고르면 버리지 않고 보낸다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise).mockResolvedValue({});
    mountPlaced();
    await chooseStatus("away");
    // 서버가 아직 away를 적용하기 전의 재조회가 온라인을 돌려줬다.
    act(() => lastClient!.setQueryData(ROSTER_KEY, [rosterMember({ presenceStatus: "auto" })]));
    await chooseStatus("auto");
    await act(async () => first.resolve({}));
    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(2));
    expect((setPresenceStatus.mock.calls[1][1] as PresenceWrite).status).toBe("auto");
  });

  it("늦은 실패는 본인 행의 상태 필드만 되돌린다: 그사이 온 다른 멤버 · 상태 메시지는 그대로다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountPlaced();
    await chooseStatus("away");
    act(() =>
      lastClient!.setQueryData(ROSTER_KEY, [
        rosterMember({ presenceStatus: "away", statusEmoji: "🌙", statusText: "집중" }),
        rosterMember({ id: OTHER, displayName: "김도현", handle: "dohyun" }),
      ])
    );
    await act(async () => first.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    const rows = lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!;
    expect(rows.map((row) => row.id)).toEqual([MEMBER_ID, OTHER]);
    expect(selfRow().presenceStatus).toBe("auto");
    expect([selfRow().statusEmoji, selfRow().statusText]).toEqual(["🌙", "집중"]);
  });

  it("늦은 실패는 그사이 서버가 다시 알려 준 본인 상태를 덮지 않는다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountPlaced();
    await chooseStatus("away");
    act(() => lastClient!.setQueryData(ROSTER_KEY, [rosterMember({ presenceStatus: "dnd" })]));
    await act(async () => first.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    expect(selfRow().presenceStatus).toBe("dnd");
  });

  it("세션이 끝난 뒤(캐시 비움)의 늦은 실패는 명부를 다시 만들지 않고 한 줄도 세우지 않는다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    const client = mountPlaced();
    await chooseStatus("away");
    act(() => {
      mountedRoot?.unmount();
      mountedRoot = null;
    });
    mountedHost?.remove();
    client.clear();
    await act(async () => first.reject(new Error("presence write failed")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryData(ROSTER_KEY)).toBeUndefined();
  });

  it("다음 세션(같은 캐시에 새 명부 · 새 카드)에는 앞 세션의 늦은 실패가 닿지 않는다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    const client = mountPlaced();
    await chooseStatus("away");
    act(() => {
      mountedRoot?.unmount();
      mountedRoot = null;
    });
    mountedHost?.remove();
    client.clear();
    // 다시 로그인: 서버가 알려 준 내 상태가 마침 앞 세션이 칠한 값(away)과 같다.
    mountPlaced([rosterMember({ presenceStatus: "away" })], client);
    await act(async () => first.reject(new Error("presence write failed")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(selfRow().presenceStatus).toBe("away");
    expect(q("presence-failed-line")).toBeNull();
  });

  it("같은 클릭에서 바로 거절돼도 「다시 시도」가 남고 초점이 그리로 간다", async () => {
    setPresenceStatus.mockRejectedValueOnce(new Error("presence write failed"));
    mountPlaced();
    await chooseStatus("away");
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    // 메뉴가 닫히며 초점을 돌려주는 단계(다음 작업 차례)까지 지나도 한 줄은 서 있다.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const retry = q("presence-failed-line")?.querySelector("button");
    expect(retry).not.toBeNull();
    expect(document.activeElement).toBe(retry);
  });

  it("초점이 다른 입력에 있으면 훔치지 않고, 그 입력의 Esc · 초점 이동으로는 한 줄이 걷히지 않으며, 한 줄은 프로필 줄 바로 앞의 탭 차례다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountPlaced();
    await chooseStatus("away");
    const input = q("outside-input") as HTMLTextAreaElement;
    act(() => input.focus());
    await act(async () => first.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    expect(document.activeElement).toBe(input);
    await pressKey("Escape");
    expect(q("presence-failed-line")).not.toBeNull();
    // 「다시 시도」는 프로필 줄 바로 앞(문서 차례 = 탭 차례)에 선다.
    const retry = q("presence-failed-line")!.querySelector("button")!;
    const tabbables = [...document.querySelectorAll<HTMLElement>("button, textarea, [tabindex]")].filter(
      (node) => node.tabIndex >= 0
    );
    expect(tabbables[tabbables.indexOf(q("profile-card")!) - 1]).toBe(retry);
    act(() => retry.focus());
    act(() => input.focus());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(q("presence-failed-line")).not.toBeNull();
  });

  it("접힌 사이드바에서는 입력창을 눌러도 한 줄이 서 있고, 글을 쓰기 시작하면 한 줄만 걷히며 레일 아바타의 설명은 실패를 말한다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountPlaced();
    act(() => place("rail"));
    await chooseStatus("away");
    // 레일 옆 대화 영역의 입력창(독)을 흉내 낸다.
    const shell = document.createElement("div");
    shell.setAttribute("data-composer-shell", "");
    const box = document.createElement("textarea");
    shell.append(box);
    document.body.append(shell);
    try {
      await act(async () => first.reject(new Error("presence write failed")));
      await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
      act(() => {
        box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
        box.focus();
      });
      expect(q("presence-failed-line")).not.toBeNull();
      act(() => {
        box.value = "안";
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(q("presence-failed-line")).toBeNull());
      const trigger = q("profile-card")!;
      const described = document.getElementById(trigger.getAttribute("aria-describedby") ?? "");
      expect(described?.textContent).toBe("상태를 바꾸지 못했어요");
    } finally {
      shell.remove();
    }
  });

  it("「다시 시도」는 성공할 때까지 한 줄을 세워 두고, 다시 실패하면 초점이 그 자리에 남는다", async () => {
    setPresenceStatus.mockRejectedValueOnce(new Error("presence write failed"));
    mountPlaced();
    await chooseStatus("away");
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    const again = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(again.promise);
    const retry = () => q("presence-failed-line")?.querySelector("button") ?? null;
    act(() => retry()!.focus());
    await act(async () => retry()!.click());
    expect(q("presence-failed-line")).not.toBeNull();
    expect(retry()?.getAttribute("aria-busy")).toBe("true");
    await act(async () => again.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(retry()?.getAttribute("aria-busy")).not.toBe("true"));
    expect(document.activeElement).toBe(retry());
    expect(setPresenceStatus.mock.calls.map(([, write]) => (write as PresenceWrite).status)).toEqual(["away", "away"]);
  });
});

// #3276: 프로필 행이 눌릴 때 아바타·이름이 흔들렸다. 원인은 `.press:active`의
// `transform: scale(0.98)`이었다(실측: 눌린 채 트리거 폭이 4.12px 줄고, 놓으며 메뉴가
// 열릴 때 되돌아온다. 호버·포커스 링·메뉴 열림/닫힘·상태 점은 모두 0px).
// 실제 상자는 scripts/capture-profile-jitter.mjs(Chromium)가 프레임마다 재고, 여기서는
// 그 원인이 되돌아오지 못하게 클래스와 유틸 정의를 고정한다. jsdom은 CSS를 계산하지
// 않으므로 계산값이 아니라 문자열 계약이다.
describe("ProfileCard 트리거는 눌러도 움직이지 않는다 (#3276)", () => {
  const tokens = readFileSync(resolve(__dirname, "../../design/tokens.css"), "utf8");

  function triggerClasses(): string[] {
    mountCard();
    const trigger = document.querySelector('[data-testid="profile-card"]');
    expect(trigger).not.toBeNull();
    return (trigger!.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }

  it("눌림은 채움(press-instant-fill)이고 `press`(scale)가 아니다", () => {
    const classes = triggerClasses();
    expect(classes).toContain("press-instant-fill");
    expect(classes).not.toContain("press");
  });

  it("크기·위치를 바꾸는 활성/열림 변형이 없다", () => {
    const classes = triggerClasses();
    const geometry = /^(?:[a-z-]+:|data-\[[^\]]+\]:)*(?:scale|translate|rotate|font|border|ring|outline-offset|p[xytblr]?|m[xytblr]?|w|h|size|gap|leading|text-(?:body|meta|title))-/;
    const stateful = classes.filter((c) => /^(?:active|data-\[state=open\]|aria-expanded|focus-visible|focus):/.test(c));
    for (const c of stateful) {
      const bare = c.replace(/^(?:active|data-\[state=open\]|aria-expanded|focus-visible|focus):/, "");
      // focus-visible:focus-ring은 inset 아웃라인(오프셋 -2px)이라 상자를 늘리지 않는다.
      if (bare === "focus-ring") continue;
      expect(`${c}`, `${c}는 상태에 따라 상자를 바꿀 수 있다`).not.toMatch(geometry);
      expect(bare.startsWith("bg-"), `${c}: 상태 변형은 채움만 바꾼다`).toBe(true);
    }
  });

  it("press-instant-fill 정의는 눌린 상태에서 transform을 없앤다", () => {
    const block = tokens.match(/@utility press-instant-fill \{([\s\S]*?)\n\}/);
    expect(block, "tokens.css의 press-instant-fill 유틸").not.toBeNull();
    const body = block![1];
    expect(body).toMatch(/&:active[^{]*\{[^}]*transform:\s*none/);
    expect(body).not.toMatch(/scale\(/);
    // 전이 목록에 transform이 들어 있으면 놓을 때 되돌아오는 움직임이 생긴다.
    const transition = body.match(/transition-property:([^;]*);/);
    expect(transition?.[1] ?? "").not.toMatch(/\btransform\b/);
  });

  it("메뉴를 열고 닫아도 트리거 클래스가 같다(크기 변형 없음)", async () => {
    const before = triggerClasses();
    await openMenu();
    const trigger = document.querySelector('[data-testid="profile-card"]')!;
    expect(trigger.getAttribute("data-state")).toBe("open");
    expect((trigger.getAttribute("class") ?? "").split(/\s+/).filter(Boolean)).toEqual(before);
  });
});

// #6082 (2026-11-30 시안 3 S1): 머리 카드 · 묶음 셋 · 위험한 줄은 맨 아래. 「상태 ›」는 하위 메뉴이고 그 줄들은 잠기지 않는다.
describe("ProfileCard 프로필 메뉴 (#6082)", () => {
  const q = (testId: string) =>
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const ROSTER_KEY = ["roster", WS];

  async function chooseRow(testId: string) {
    await openMenu();
    await act(async () => {
      q(testId)!.click();
    });
  }

  /** 명부 캐시에 내 행을 심고, 카드는 사이드바처럼 그 캐시에서 내 행을 받는다(칠하면 다시 그려진다). */
  function mountSeeded(selfMember: RosterMember = rosterMember()) {
    mountCard(() => undefined, selfMember, { fromRoster: true });
  }

  /** 명부 캐시의 내 행. */
  function rosterRow() {
    const [row] = lastClient!.getQueryData<RosterMember[]>(ROSTER_KEY)!;
    return row;
  }

  async function chooseStatus(status: "auto" | "away") {
    await openStatusMenu();
    await act(async () => {
      q(`presence-option-${status}`)!.click();
    });
  }

  afterEach(() => {
    resetShortcutBindingsForTest();
  });

  it("머리 카드는 사진 32 · 이름 · 「@핸들 · 워크스페이스」이고 누르면 설정 › 프로필로 간다", async () => {
    mountCard(() => undefined, rosterMember(), { workspaceName: "새벽팀" });
    await openMenu();
    const head = q("profile-head")!;
    expect(head.getAttribute("role")).toBe("menuitem");
    expect(text("profile-head-name")).toBe("한지후");
    expect(text("profile-head-line")).toBe("@jihu · 새벽팀");
    // 사진은 목록 끝 줄과 같은 32px 배지다(실제 크기는 capture-6082 가 잰다).
    expect(head.querySelector('[data-testid="presence-control"]')?.className).toContain("size-8");
    expect(head.getAttribute("aria-label")).toBe("한지후, 프로필 설정");
    await act(async () => head.click());
    await vi.waitFor(() => expect(lastLocation).toBe("/settings?section=profile"));
  });

  it("워크스페이스 이름이 아직 없으면 머리 카드의 둘째 줄은 핸들만이다", async () => {
    mountCard();
    await openMenu();
    expect(text("profile-head-line")).toBe("@jihu");
  });

  it("줄마다 앞에 16px 표지가 하나씩 선다(상태 줄은 점, 나머지는 아이콘)", async () => {
    mountCard();
    await openStatusMenu();
    expect(q("profile-status-dot")?.className).toContain("size-4");
    for (const id of [
      "profile-set-status",
      "nav-settings",
      "profile-workspace-settings",
      "profile-add-workspace",
      "profile-get-app",
      "profile-leave-workspace",
      "profile-logout",
    ]) {
      expect(q(id)?.firstElementChild?.getAttribute("class"), id).toContain("size-4");
    }
    for (const status of ["auto", "away", "dnd"]) {
      const slot = q(`presence-dot-slot-${status}`);
      expect(slot?.className).toContain("size-4");
      expect(slot?.className).toContain("justify-center");
    }
  });

  it("「상태」 줄 끝 낱말과 점은 지금 상태를 말하고, 연결이 끊겼으면 「연결 끊김」이다", async () => {
    mountCard(() => undefined, rosterMember({ presenceStatus: "away" }));
    await openMenu();
    expect(text("profile-status-word")).toBe("자리 비움");
    expect(q("profile-status-dot")?.querySelector(".status-shape-moon")).not.toBeNull();
    // 끊긴 온라인(선언 auto + 연결 없음)은 「연결 끊김」이고 점은 오프라인이다(r1 M2: 제목이 약속한 입력을 실제로 넣는다).
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    mountCard(() => undefined, rosterMember({ presenceStatus: "auto" }), { connected: false });
    await openMenu();
    expect(text("profile-status-word")).toBe("연결 끊김");
    expect(q("profile-status-dot")?.querySelector(".bg-ink-muted")).not.toBeNull();
  });

  it("「설정」 줄 끝에 지금 단축키 키캡이 늘 보이고, 설정 › 단축키에서 바꾸면 따라 바뀐다", async () => {
    mountCard();
    await openMenu();
    expect(text("nav-settings-keycap")).toBe("⌘,");
    act(() => setBinding("open-settings", { code: "Period", shift: false, alt: false }));
    await vi.waitFor(() => expect(text("nav-settings-keycap")).toBe("⌘."));
  });

  it("하위 판의 줄은 쓰기가 나가는 동안에도 잠기지 않는다(하위 메뉴에는 잠긴 줄을 두지 않는다)", async () => {
    const pending = createDeferred<unknown>();
    setPresenceStatus.mockReturnValue(pending.promise);
    mountSeeded();
    await chooseStatus("away");
    // 고르면 메뉴가 바로 닫힌다: 응답을 기다리지 않는다.
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    expect(setPresenceStatus).toHaveBeenCalledWith(WS, { status: "away" });
    await openStatusMenu();
    expect(q("profile-status-menu")?.querySelector("[data-disabled]")).toBeNull();
    await act(async () => pending.resolve({ status: "away" }));
  });

  it("고르면 메뉴가 닫히고 곧바로 칠해져서, 트리거 사진의 점과 머리 카드의 점이 같은 상태를 말한다", async () => {
    setPresenceStatus.mockReturnValue(new Promise(() => undefined));
    mountSeeded();
    await chooseStatus("away");
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    expect(rosterRow().presenceStatus).toBe("away");
    // 응답은 아직이다. 다시 연 메뉴에서 트리거 사진의 점 · 머리 카드의 점 · 「상태」 줄이 모두 같은 값을 말한다.
    await openMenu();
    const efforts = [...document.querySelectorAll('[data-testid="presence-control"]')].map((node) =>
      node.getAttribute("data-effective")
    );
    expect(efforts).toEqual(["away", "away"]);
    expect(text("profile-status-word")).toBe("자리 비움");
  });

  it("메뉴가 닫힌 뒤에 실패가 와도 원래 상태로 돌아가고 프로필 줄 위에 「다시 시도」 한 줄이 뜬다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountSeeded();
    await chooseStatus("away");
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    expect(rosterRow().presenceStatus).toBe("away");
    await act(async () => first.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    expect(q("presence-failed-line")?.getAttribute("role")).toBe("alert");
    expect(q("presence-failed-line")?.textContent).toContain("상태를 바꾸지 못했어요");
    expect(rosterRow().presenceStatus).toBe("auto");
    // 「다시 시도」는 같은 값을 다시 보내고, 성공하면 한 줄이 걷힌다.
    setPresenceStatus.mockResolvedValueOnce({ status: "away" });
    const retry = q("presence-failed-line")!.querySelector("button")!;
    expect(retry.textContent).toBe("다시 시도");
    await act(async () => retry.click());
    await vi.waitFor(() => expect(q("presence-failed-line")).toBeNull());
    expect(setPresenceStatus).toHaveBeenLastCalledWith(WS, { status: "away" });
    expect(setPresenceStatus).toHaveBeenCalledTimes(2);
  });

  it("초점이 프로필 줄에 있을 때 실패가 오면 「다시 시도」로 옮기고, Esc 로 걷으면 · 다시 시도가 성공하면 프로필 줄로 돌아온다", async () => {
    const first = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise);
    mountSeeded();
    await chooseStatus("away");
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("profile-card")));
    await act(async () => first.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(q("presence-failed-line")).not.toBeNull());
    const retry = () => q("presence-failed-line")!.querySelector("button")!;
    await vi.waitFor(() => expect(document.activeElement).toBe(retry()));
    // 떠 있는 안내 한 줄이지 대화 상자가 아니다(「다른 대화 상자가 열려 있다」 판정을 막지 않는다).
    expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull();
    expect(q("presence-failed")?.getAttribute("aria-label")).toBe("내 상태");
    await pressKey("Escape");
    await vi.waitFor(() => expect(q("presence-failed-line")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("profile-card")));
    // 다시 실패 → 「다시 시도」 성공 → 프로필 줄.
    const second = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(second.promise);
    await chooseStatus("away");
    await vi.waitFor(() => expect(document.activeElement).toBe(q("profile-card")));
    await act(async () => second.reject(new Error("presence write failed")));
    await vi.waitFor(() => expect(document.activeElement).toBe(retry()));
    setPresenceStatus.mockResolvedValueOnce({ status: "away" });
    await act(async () => retry().click());
    await vi.waitFor(() => expect(q("presence-failed-line")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("profile-card")));
  });

  it("마지막에 고른 것이 이긴다: 앞의 쓰기가 늦게 실패해도 뒤에 고른 값을 되돌리지 않고 그 값을 이어 보낸다", async () => {
    const first = createDeferred<unknown>();
    const second = createDeferred<unknown>();
    setPresenceStatus.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mountSeeded(rosterMember({ presenceStatus: "auto" }));
    await chooseStatus("away");
    await chooseStatus("auto");
    // 두 번째 고르기는 앞의 쓰기가 끝날 때까지 기다린다(서버가 받는 차례 = 고른 차례).
    expect(setPresenceStatus).toHaveBeenCalledTimes(1);
    expect(rosterRow().presenceStatus).toBe("auto");
    await act(async () => first.reject(new Error("late failure")));
    await vi.waitFor(() => expect(setPresenceStatus).toHaveBeenCalledTimes(2));
    expect(setPresenceStatus).toHaveBeenLastCalledWith(WS, { status: "auto" });
    // 지나간 값의 실패는 말하지 않고, 칠한 값(마지막 고르기)도 되돌리지 않는다.
    expect(q("presence-failed-line")).toBeNull();
    expect(rosterRow().presenceStatus).toBe("auto");
    await act(async () => second.resolve({ status: "auto" }));
    expect(q("presence-failed-line")).toBeNull();
  });

  it("키보드: → 가 「상태 ›」를 열고 첫 줄에 캐럿을 두고, ← 가 닫고, Esc 뒤 초점은 프로필 줄로 돌아온다", async () => {
    mountCard();
    await openMenu();
    await pressKey("ArrowDown");
    await pressKey("ArrowDown");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("profile-status");
    await pressKey("ArrowRight");
    await vi.waitFor(() => expect(q("profile-status-menu")).not.toBeNull());
    expect(document.activeElement?.getAttribute("data-testid")).toBe("presence-option-auto");
    await pressKey("ArrowLeft");
    await vi.waitFor(() => expect(q("profile-status-menu")).toBeNull());
    expect(document.activeElement?.getAttribute("data-testid")).toBe("profile-status");
    await pressKey("Escape");
    await vi.waitFor(() => expect(q("profile-card-menu")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("profile-card")));
  });

  it("「서버 주소 복사」는 이 메뉴에 없다(설정 › 워크스페이스의 한 줄로 옮겼다)", async () => {
    mountCard();
    const menu = await openMenu();
    expect(menu.textContent).not.toContain("서버 주소");
    expect(q("profile-copy-address")).toBeNull();
  });

  it("「워크스페이스 설정」은 설정 › 워크스페이스로 간다", async () => {
    mountCard();
    await chooseRow("profile-workspace-settings");
    await vi.waitFor(() => expect(lastLocation).toBe("/settings?section=workspace"));
  });

  it("「워크스페이스 추가」는 추가 창을 연다", async () => {
    mountCard();
    await chooseRow("profile-add-workspace");
    expect(openAddWorkspace).toHaveBeenCalledTimes(1);
  });

  it("「앱 받기」는 창을 열고, 닫힐 때 돌아올 자리로 프로필 줄을 건넨다 (#8092)", async () => {
    mountCard();
    await openMenu();
    expect(q("profile-get-app")!.textContent).toBe("앱 받기");
    // 확정 시안의 굵기(600). 이웃 줄은 보통이다.
    expect(q("profile-get-app")!.className).toContain("font-semibold");
    expect(q("profile-add-workspace")!.className).not.toContain("font-semibold");
    await act(async () => q("profile-get-app")!.click());
    await vi.waitFor(() => expect(getAppOpen).toBe(true));
    expect(getAppOpener()).toBe(q("profile-card"));
  });

  it("폰의 서랍에서는 서랍을 닫고 열며, 돌아올 자리는 서랍을 여는 단추다 (#8092)", async () => {
    const leaveDrawer = vi.fn();
    const host = mountCard(() => undefined, rosterMember(), { leaveDrawer });
    const toggle = host.appendChild(document.createElement("button"));
    toggle.dataset.testid = "open-sidebar-drawer";
    await chooseRow("profile-get-app");
    expect(leaveDrawer).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(getAppOpen).toBe(true));
    expect(getAppOpener()).toBe(toggle);
  });

  it("맥 앱 안에는 「앱 받기」 줄도 그 구분선도 없다 (#8092)", async () => {
    shell.tauri = true;
    mountCard();
    await openMenu();
    expect(q("profile-get-app")).toBeNull();
    expect(menuLayout().slice(-5)).toEqual(["profile-workspace-settings", "profile-add-workspace", "|", "profile-leave-workspace", "profile-logout"]);
  });

  it("「워크스페이스 나가기」는 바로 나가지 않고 확인 창을 연다. 확인하면 나가고 로그아웃한다", async () => {
    const logout = vi.fn();
    mountCard(logout, rosterMember(), { workspaceName: "새벽팀" });
    await chooseRow("profile-leave-workspace");
    await vi.waitFor(() => expect(q("workspace-leave-dialog")).not.toBeNull());
    expect(leaveWorkspace).not.toHaveBeenCalled();
    const dialog = q("workspace-leave-dialog")!;
    expect(dialog.textContent).toContain("새벽팀에서 나갈까요?");
    expect(dialog.textContent).toContain("다시 들어오려면 초대가 필요해요");
    // 초점은 위험 단추가 아니라 「취소」로 들어간다.
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(q("workspace-leave-dialog-cancel"))
    );
    await act(async () => q("workspace-leave-dialog-confirm")!.click());
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
    expect(leaveWorkspace).toHaveBeenCalledWith(WS);
  });

  it("마지막 소유자 409는 창 안에서 이유를 말하고 로그아웃하지 않는다(창은 열린 채)", async () => {
    leaveWorkspace.mockRejectedValue(new ApiError(409, "last owner"));
    const logout = vi.fn();
    mountCard(logout, rosterMember(), { workspaceName: "새벽팀" });
    await chooseRow("profile-leave-workspace");
    await vi.waitFor(() => expect(q("workspace-leave-dialog-confirm")).not.toBeNull());
    await act(async () => q("workspace-leave-dialog-confirm")!.click());
    await vi.waitFor(() =>
      expect(text("workspace-leave-dialog-last-owner")).toBe(
        "마지막 소유자는 나갈 수 없어요. 먼저 다른 사람에게 소유자를 넘기세요. 멤버 탭에서 그 사람의 프로필을 열어 역할을 소유자로 바꾼 뒤 다시 나가세요."
      )
    );
    expect(q("workspace-leave-dialog-last-owner")?.getAttribute("role")).toBe("alert");
    // 같은 거절을 또 부르지 않게 「나가기」가 잠기고, 초점은 「취소」로 간다(M7).
    expect(q("workspace-leave-dialog-confirm")?.hasAttribute("disabled")).toBe(true);
    expect(document.activeElement).toBe(q("workspace-leave-dialog-cancel"));
    await act(async () => q("workspace-leave-dialog-confirm")!.click());
    expect(leaveWorkspace).toHaveBeenCalledTimes(1);
    expect(q("workspace-leave-dialog")).not.toBeNull();
    expect(logout).not.toHaveBeenCalled();
  });

  it("나가는 동안 「취소」는 잠긴 모양(aria-disabled)이고 눌러도 창이 그대로다(M1)", async () => {
    let finish: () => void = () => undefined;
    leaveWorkspace.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const logout = vi.fn();
    mountCard(logout);
    await chooseRow("profile-leave-workspace");
    await vi.waitFor(() => expect(q("workspace-leave-dialog-confirm")).not.toBeNull());
    expect(q("workspace-leave-dialog-cancel")?.getAttribute("aria-disabled")).toBeNull();
    await act(async () => q("workspace-leave-dialog-confirm")!.click());
    await vi.waitFor(() =>
      expect(q("workspace-leave-dialog-cancel")?.getAttribute("aria-disabled")).toBe("true")
    );
    const cancel = q("workspace-leave-dialog-cancel")!;
    expect(cancel.className).toContain("cursor-not-allowed");
    expect(cancel.className).toContain("opacity-50");
    await act(async () => cancel.click());
    expect(q("workspace-leave-dialog")).not.toBeNull();
    await act(async () => finish());
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  });

  it("나가기 창은 보낸 메시지가 남는다고 말한다(L7)", async () => {
    mountCard(vi.fn());
    await chooseRow("profile-leave-workspace");
    await vi.waitFor(() => expect(q("workspace-leave-dialog")).not.toBeNull());
    expect(text("workspace-leave-dialog")).toContain("보낸 메시지는 남아요");
  });

  it("취소하면 아무것도 쓰지 않는다", async () => {
    const logout = vi.fn();
    mountCard(logout);
    await chooseRow("profile-leave-workspace");
    await vi.waitFor(() => expect(q("workspace-leave-dialog-cancel")).not.toBeNull());
    await act(async () => q("workspace-leave-dialog-cancel")!.click());
    await vi.waitFor(() => expect(q("workspace-leave-dialog")).toBeNull());
    expect(leaveWorkspace).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  function text(testId: string) {
    return q(testId)?.textContent ?? "";
  }
});
