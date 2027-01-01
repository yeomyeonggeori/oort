// @vitest-environment jsdom

import {
  act,
  cloneElement,
  createContext,
  createElement,
  useContext,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import type { PinMap } from "@momo/core/features/timeline/pins";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { resetEscapeLayers } from "@/design/ui/escapeLayer";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import {
  ChannelHeaderMenu,
  type ChannelHeaderMenuDmAgents,
  type ChannelHeaderMenuPins,
  type ChannelHeaderMenuTerminal,
} from "./ChannelHeaderMenu";
import { ChannelTopicDialog, PinListMenu } from "@/features/channels/LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => PinListMenu.preload());
beforeAll(() => ChannelTopicDialog.preload());

// =============================================================================
// #2741 R1 M1 — 넘긴 다이얼로그는 **그 선택의** 메뉴가 내려갈 때만 연다.
//
// 헤더 ⋮ 는 주제/나가기 다이얼로그를 메뉴 콘텐츠가 실제로 언마운트될 때
// (`onCloseAutoFocus`) 연다. 선택과 언마운트 사이에는 창이 있다: Radix 는
// 닫힌 콘텐츠를 Presence 가 내릴 때까지 들고 있다. 그 창에서 ⋮ 를 다시 열면
// 콘텐츠는 끝내 언마운트되지 않고, 이어서 **선택 없이** 닫으면 그때의
// `onCloseAutoFocus` 가 앞 선택의 열쇠를 읽어 다이얼로그를 연다 — 검수 실측
// (Playwright force 클릭) 3/8.
//
// jsdom 은 Presence 를 즉시 내리므로 그 창을 스스로 만들지 못한다. 그래서
// 드롭다운 그릇을 가짜로 바꾸고 「콘텐츠가 이제 내려갔다」를 시험이 직접
// 발화한다. 가짜가 대신하는 것은 여닫힘과 언마운트 시점뿐이고, 판정은
// ChannelHeaderMenu 의 실제 코드가 한다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CHANNEL_ID = "00000000-0000-7000-8000-000000000201";

const menu = vi.hoisted(() => ({
  onCloseAutoFocus: null as ((event: Event) => void) | null,
}));

vi.mock("@/design/ui/dropdown-menu", async () => {
  const React = await import("react");
  type MenuCtx = { open: boolean; onOpenChange: (next: boolean) => void };
  const Ctx = createContext<MenuCtx>({ open: false, onOpenChange: () => undefined });
  const passthrough =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { tone: _tone, ...dom } = rest;
      void _tone;
      return React.createElement(tag, dom, children);
    };
  return {
    DropdownMenu: ({
      open,
      onOpenChange,
      children,
    }: MenuCtx & { children: ReactNode }) =>
      React.createElement(Ctx.Provider, { value: { open, onOpenChange } }, children),
    DropdownMenuTrigger: ({ children }: { children: ReactElement<{ onClick?: () => void }> }) => {
      const ctx = useContext(Ctx);
      return cloneElement(children, { onClick: () => ctx.onOpenChange(!ctx.open) });
    },
    DropdownMenuContent: ({
      children,
      onCloseAutoFocus,
      ...rest
    }: {
      children: ReactNode;
      onCloseAutoFocus?: (event: Event) => void;
    } & Record<string, unknown>) => {
      const ctx = useContext(Ctx);
      // 가장 최근 렌더의 콜백을 쥔다: 실제 Radix 도 언마운트 시점의 prop 을 부른다.
      menu.onCloseAutoFocus = onCloseAutoFocus ?? null;
      return ctx.open ? React.createElement("div", rest, children) : null;
    },
    DropdownMenuSub: ({ children }: { children?: ReactNode }) => children,
    DropdownMenuSubTrigger: passthrough("button"),
    DropdownMenuSubContent: () => null,
    DropdownMenuItem: ({
      children,
      onSelect,
      ...rest
    }: {
      children?: ReactNode;
      onSelect?: (event: Event) => void;
    } & Record<string, unknown>) => {
      const { tone: _tone, ...dom } = rest;
      void _tone;
      return React.createElement(
        "button",
        { ...dom, type: "button", onClick: () => onSelect?.(new Event("select", { cancelable: true })) },
        children
      );
    },
    DropdownMenuCheckboxItem: ({
      children,
      checked,
      onSelect,
      ...rest
    }: {
      children?: ReactNode;
      checked?: boolean;
      onSelect?: (event: Event) => void;
    } & Record<string, unknown>) => {
      const { tone: _tone, layout: _layout, ...dom } = rest;
      void _tone;
      void _layout;
      return React.createElement(
        "button",
        {
          ...dom,
          type: "button",
          role: "menuitemcheckbox",
          "aria-checked": Boolean(checked),
          onClick: () => onSelect?.(new Event("select", { cancelable: true })),
        },
        children
      );
    },
    DropdownMenuLabel: passthrough("div"),
    DropdownMenuRadioGroup: passthrough("div"),
    DropdownMenuRadioItem: passthrough("div"),
    DropdownMenuSeparator: passthrough("hr"),
    DropdownMenuGroup: passthrough("div"),
    menuRowClass: () => "",
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

let ko: AppLocale;
let en: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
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

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  menu.onCloseAutoFocus = null;
  resetEscapeLayers();
});

function mountMenu(
  options: {
    dm?: boolean;
    channelOverride?: Channel;
    title?: string;
    locale?: AppLocale;
    onLeaveDm?: (opener: HTMLElement | null) => void;
    pins?: ChannelHeaderMenuPins;
    terminal?: ChannelHeaderMenuTerminal;
    dmAgents?: ChannelHeaderMenuDmAgents;
    onAgentSettings?: () => void;
    onAddAgent?: (opener: DialogFocusTarget) => void;
  } = {}
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const channel: Channel =
    options.channelOverride ??
    (options.dm
      ? {
          id: CHANNEL_ID,
          workspaceId: WS,
          kind: "dm",
          muted: false,
          memberIds: [ME, "00000000-0000-7000-8000-000000000102"],
        }
      : {
          id: CHANNEL_ID,
          workspaceId: WS,
          kind: "public",
          name: "general",
          muted: false,
          topic: "릴리스 전 점검 채널",
        });
  client.setQueryData<Channel[]>(["channels", WS], [channel]);
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale: options.locale ?? ko,
        children: createElement(
          MemoryRouter,
          { initialEntries: [`/c/${CHANNEL_ID}`] },
          createElement(
            QueryClientProvider,
            { client },
            createElement(ChannelHeaderMenu, {
              workspaceId: WS,
              channel,
              title: options.title ?? "general",
              selfMemberId: ME,
              selfRole: "owner" as const,
              ...(options.onLeaveDm ? { onLeaveDm: options.onLeaveDm } : {}),
              ...(options.pins ? { pins: options.pins } : {}),
              ...(options.terminal ? { terminal: options.terminal } : {}),
              ...(options.dmAgents ? { dmAgents: options.dmAgents } : {}),
              ...(options.onAgentSettings ? { onAgentSettings: options.onAgentSettings } : {}),
              ...(options.onAddAgent ? { onAddAgent: options.onAddAgent } : {}),
            })
          )
        ),
      })
    );
  });
}

function click(id: string) {
  const target = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!target) throw new Error(`없다: ${id}`);
  act(() => target.click());
}

/** 닫힌 콘텐츠가 마침내 언마운트된다 — Radix 가 이때 onCloseAutoFocus 를 부른다. */
function contentUnmounts() {
  const handler = menu.onCloseAutoFocus;
  if (!handler) throw new Error("onCloseAutoFocus 가 없다");
  act(() => handler(new Event("focusScope.autoFocusOnUnmount", { cancelable: true })));
}

const topicDialogOpen = () =>
  document.querySelector('[data-testid="channel-topic-dialog"]') !== null;

describe("ChannelHeaderMenu handoff (#2741)", () => {
  it("에이전트와의 1:1에서는 「에이전트 설정 열기」가 서고, 메뉴가 다 내려간 뒤에 연다 (#8124)", () => {
    const onAgentSettings = vi.fn();
    mountMenu({ dm: true, onAgentSettings });
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="open-agent-settings"]')?.textContent).toBe("에이전트 설정 열기");
    click("open-agent-settings");
    expect(onAgentSettings).not.toHaveBeenCalled();
    contentUnmounts();
    expect(onAgentSettings).toHaveBeenCalledTimes(1);
  });

  it("「에이전트 추가」는 메뉴가 다 내려간 뒤에 한 번, 초점이 돌아올 ⋮를 들려 넘긴다 (#8126)", () => {
    const onAddAgent = vi.fn();
    mountMenu({ dm: true, onAddAgent });
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="open-add-agent"]')?.textContent).toBe("에이전트 추가");
    click("open-add-agent");
    expect(onAddAgent).not.toHaveBeenCalled();
    contentUnmounts();
    expect(onAddAgent).toHaveBeenCalledTimes(1);
    act(() => (onAddAgent.mock.calls[0]![0] as DialogFocusTarget).focus());
    expect(document.activeElement).toBe(document.querySelector('[data-testid="channel-title-menu"]'));
  });

  it("넘기지 않으면 그 줄이 없다 (#8124 · #8126)", () => {
    mountMenu({ dm: true });
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="open-agent-settings"]')).toBeNull();
    expect(document.querySelector('[data-testid="open-add-agent"]')).toBeNull();
  });

  it("opens the topic dialog once the menu that chose it has unmounted", () => {
    mountMenu();
    click("channel-title-menu");
    click("channel-topic");
    expect(topicDialogOpen()).toBe(false);
    contentUnmounts();
    expect(topicDialogOpen()).toBe(true);
  });

  it("forgets the handed-off choice when the menu reopens before unmounting (R1 M1)", () => {
    mountMenu();
    click("channel-title-menu");
    click("channel-topic");
    // 콘텐츠가 내려가기 전에 ⋮ 를 다시 연다.
    click("channel-title-menu");
    // 이번에는 아무것도 고르지 않고 닫는다(Esc 와 같은 onOpenChange(false)).
    click("channel-title-menu");
    contentUnmounts();
    expect(topicDialogOpen()).toBe(false);
  });
});

// #5825 검수 r1 M6 V2: 1:1 머리 ⋮ 의 「대화 나가기」는 메뉴가 다 내려간 뒤에 ⋮ 단추를 들려 넘긴다(확인 창은 사이드바 호스트가 세운다).
describe("ChannelHeaderMenu · 1:1 「대화 나가기」 넘김 (#5825)", () => {
  it("고르면 메뉴가 내려간 뒤에 한 번, 이 ⋮ 단추를 들려 넘긴다 - 내려가기 전에는 부르지 않는다", () => {
    const onLeaveDm = vi.fn();
    mountMenu({ dm: true, onLeaveDm });
    click("channel-title-menu");
    click("channel-leave-dm");
    expect(onLeaveDm).not.toHaveBeenCalled();
    contentUnmounts();
    expect(onLeaveDm).toHaveBeenCalledTimes(1);
    expect(onLeaveDm.mock.calls[0]?.[0]).toBe(document.querySelector('[data-testid="channel-title-menu"]'));
  });

  it("선택 없이 닫으면 넘기지 않고, 넘기는 손이 없으면 항목이 서지 않는다", () => {
    const onLeaveDm = vi.fn();
    mountMenu({ dm: true, onLeaveDm });
    click("channel-title-menu");
    click("channel-title-menu");
    contentUnmounts();
    expect(onLeaveDm).not.toHaveBeenCalled();
  });

  it("손을 안 넘기면(에이전트와의 1:1 · 옛 서버) 항목이 없다", () => {
    mountMenu({ dm: true });
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="channel-leave-dm"]')).toBeNull();
  });
});

describe("ChannelHeaderMenu · 고정한 메시지 · 터미널 · 그룹 DM (#6680)", () => {
  const samplePins: PinMap = {
    "00000000-0000-7000-8000-000000000901": {
      messageId: "00000000-0000-7000-8000-000000000901",
      channelId: CHANNEL_ID,
      seq: 12,
      type: "user",
      state: "active",
      authorMemberId: ME,
      body: "배포 전 체크리스트",
      createdAtMs: Date.now() - 120_000,
      pinnedBy: ME,
      pinnedAtMs: Date.now() - 60_000,
    },
    "00000000-0000-7000-8000-000000000902": {
      messageId: "00000000-0000-7000-8000-000000000902",
      channelId: CHANNEL_ID,
      seq: 18,
      type: "user",
      state: "active",
      authorMemberId: ME,
      body: "릴리스 일정",
      createdAtMs: Date.now() - 90_000,
      pinnedBy: ME,
      pinnedAtMs: Date.now() - 30_000,
    },
  };
  const emptyDirectory = makeDirectory([]);

  it("고정한 메시지 줄이 ready이고 수가 1 이상일 때만 수를 보이고, 누르면 메뉴 언마운트 뒤 고정 목록이 열린다", () => {
    const onJump = vi.fn();
    mountMenu({
      pins: {
        pins: samplePins,
        status: "ready",
        directory: emptyDirectory,
        onJump,
        onRetry: vi.fn(),
      },
    });
    click("channel-title-menu");
    const row = document.querySelector<HTMLElement>('[data-testid="open-pin-list"]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute("data-pin-count")).toBe("2");
    // 낭독 이름은 보이는 글자로 시작한다(보이는 「고정한 메시지」 + 수).
    expect(row?.getAttribute("aria-label")).toBe("고정한 메시지 2");
    expect(row?.querySelector("[data-numeric]")?.textContent).toBe("2");
    // #6871: 눈에 보이는 글자(낭독에서 숨기지 않은 글자 전부)가 낭독 이름 안에 들어 있다(음성 조작으로 보이는 이름을 불러 누를 수 있게).
    const visible = Array.from(row?.querySelectorAll<HTMLElement>("span") ?? [])
      .filter((span) => span.closest('[aria-hidden="true"]') === null)
      .map((span) => span.textContent?.trim() ?? "")
      .filter((text) => text.length > 0);
    expect(visible).toEqual(["고정한 메시지"]);
    for (const text of visible) expect(row?.getAttribute("aria-label")).toContain(text);

    click("open-pin-list");
    expect(document.querySelector('[data-testid="pin-list"]')).toBeNull();
    contentUnmounts();
    const list = document.querySelector('[data-testid="pin-list"]');
    expect(list).not.toBeNull();
    expect(list?.querySelectorAll('[data-testid="pin-list-item"]')).toHaveLength(2);

    click("pin-list-item");
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith("00000000-0000-7000-8000-000000000902", 18);
  });

  it("고정 목록이 0개(ready)이거나 loading·failed 상태이면 숫자를 표시하지 않는다", () => {
    const cases: Array<{ pins: PinMap; status: "ready" | "loading" | "failed" }> = [
      { pins: {}, status: "ready" },
      { pins: samplePins, status: "loading" },
      { pins: samplePins, status: "failed" },
    ];
    for (const c of cases) {
      mountMenu({
        pins: {
          pins: c.pins,
          status: c.status,
          directory: emptyDirectory,
          onJump: vi.fn(),
          onRetry: vi.fn(),
        },
      });
      click("channel-title-menu");
      const row = document.querySelector<HTMLElement>('[data-testid="open-pin-list"]');
      expect(row?.getAttribute("aria-label")).toBe("고정한 메시지");
      expect(row?.querySelector("[data-numeric]")).toBeNull();
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;
    }
  });

  it("고정 목록 팝오버는 화살표·Home·End 키로 항목 사이를 이동한다", () => {
    mountMenu({
      pins: {
        pins: samplePins,
        status: "ready",
        directory: emptyDirectory,
        onJump: vi.fn(),
        onRetry: vi.fn(),
      },
    });
    click("channel-title-menu");
    click("open-pin-list");
    contentUnmounts();
    const list = document.querySelector<HTMLElement>('[data-testid="pin-list"]');
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="pin-list-item"]')
    );
    expect(list).not.toBeNull();
    expect(items).toHaveLength(2);

    act(() => items[0]!.focus());
    expect(document.activeElement).toBe(items[0]);

    act(() => {
      list!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);

    act(() => {
      list!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);

    act(() => {
      list!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);

    act(() => {
      list!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
  });

  it("터미널 줄은 데스크탑에서 ⌃` 단축키를 보이고, 브라우저에서는 단축키 없이 관전 도크 토글을 넘긴다", () => {
    const onDesktopToggle = vi.fn();
    mountMenu({
      terminal: { local: true, open: false, onToggle: onDesktopToggle },
    });
    click("channel-title-menu");
    const desktopRow = document.querySelector<HTMLElement>('[data-testid="open-terminal-dock"]');
    expect(desktopRow).not.toBeNull();
    expect(desktopRow?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(desktopRow?.getAttribute("aria-checked")).toBe("false");
    expect(desktopRow?.getAttribute("aria-label")).toBe("터미널");
    expect(desktopRow?.getAttribute("aria-keyshortcuts")).toBe("Control+`");
    expect(desktopRow?.querySelector('[data-testid="open-terminal-shortcut"]')?.textContent).toBe("⌃`");
    expect(desktopRow?.querySelector('[data-testid="open-terminal-checked"]')).toBeNull();
    click("open-terminal-dock");
    expect(onDesktopToggle).not.toHaveBeenCalled();
    contentUnmounts();
    expect(onDesktopToggle).toHaveBeenCalledTimes(1);
    expect(onDesktopToggle).toHaveBeenCalledWith(
      document.querySelector('[data-testid="channel-title-menu"]')
    );

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    mountedHost = null;

    const onWebToggle = vi.fn();
    mountMenu({
      terminal: { local: false, open: true, onToggle: onWebToggle },
    });
    click("channel-title-menu");
    const webRow = document.querySelector<HTMLElement>('[data-testid="open-terminal-dock"]');
    expect(webRow).not.toBeNull();
    expect(webRow?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(webRow?.getAttribute("aria-checked")).toBe("true");
    expect(webRow?.querySelector('[data-testid="open-terminal-checked"]')).not.toBeNull();
    expect(webRow?.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(webRow?.querySelector('[data-testid="open-terminal-shortcut"]')).toBeNull();
    click("open-terminal-dock");
    contentUnmounts();
    expect(onWebToggle).toHaveBeenCalledTimes(1);
  });

  it("terminal prop이 없으면 ⋮ 안에 터미널 줄을 세우지 않는다", () => {
    mountMenu({
      pins: {
        pins: {},
        status: "ready",
        directory: emptyDirectory,
        onJump: vi.fn(),
        onRetry: vi.fn(),
      },
    });
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="open-terminal-dock"]')).toBeNull();
  });

  it("그룹 DM에서도 ⋮가 서고 그 안에 고정한 메시지가 있다", () => {
    const groupDm: Channel = {
      id: CHANNEL_ID,
      workspaceId: WS,
      kind: "dm",
      dmKey: "group:team",
      muted: false,
      memberIds: [
        ME,
        "00000000-0000-7000-8000-000000000102",
        "00000000-0000-7000-8000-000000000103",
      ],
    };
    mountMenu({
      channelOverride: groupDm,
      title: "팀 대화",
      pins: {
        pins: samplePins,
        status: "ready",
        directory: emptyDirectory,
        onJump: vi.fn(),
        onRetry: vi.fn(),
      },
    });
    const trigger = document.querySelector<HTMLElement>('[data-testid="channel-title-menu"]');
    expect(trigger).not.toBeNull();
    click("channel-title-menu");
    expect(document.querySelector('[data-testid="open-pin-list"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-leave-dm"]')).toBeNull();
  });

  it("에이전트가 참여한 DM에서는 ⋮ 안에 에이전트 내보내기 구역이 함께 선다", () => {
    const AGENT_ID = "00000000-0000-7000-8000-000000000199";
    const admittedDm: Channel = {
      id: CHANNEL_ID,
      workspaceId: WS,
      kind: "dm",
      dmKey: `admitted:${ME}:${AGENT_ID}`,
      muted: false,
      memberIds: [ME, "00000000-0000-7000-8000-000000000102", AGENT_ID],
    };
    const agentMember: RosterMember = {
      id: AGENT_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "요약봇",
      handle: "summary",
      role: "member",
      channelCount: 1,
      channelIds: [CHANNEL_ID],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    mountMenu({
      channelOverride: admittedDm,
      title: "이서연",
      dmAgents: {
        directory: makeDirectory([agentMember]),
        onChanged: async () => undefined,
      },
    });
    click("channel-title-menu");
    const sectionLabel = document.querySelector<HTMLElement>('[data-testid="dm-agent-section"]');
    expect(sectionLabel).not.toBeNull();
    expect(sectionLabel?.id).toBeTruthy();
    expect(sectionLabel?.parentElement?.getAttribute("aria-labelledby")).toBe(sectionLabel?.id);
    expect(document.querySelector('[data-testid="dm-agent-remove"]')).not.toBeNull();
  });

  it("영어 로케일에서는 메뉴 항목과 단추 이름에 한글이 없다", () => {
    mountMenu({
      locale: en,
      pins: {
        pins: samplePins,
        status: "ready",
        directory: emptyDirectory,
        onJump: vi.fn(),
        onRetry: vi.fn(),
      },
      terminal: { local: true, open: false, onToggle: vi.fn() },
    });
    const trigger = document.querySelector<HTMLElement>('[data-testid="channel-title-menu"]');
    expect(trigger?.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    click("channel-title-menu");
    const pinRow = document.querySelector<HTMLElement>('[data-testid="open-pin-list"]');
    const termRow = document.querySelector<HTMLElement>('[data-testid="open-terminal-dock"]');
    expect(pinRow?.textContent).toContain("Pinned messages");
    expect(pinRow?.textContent).not.toMatch(/[가-힣]/);
    expect(pinRow?.getAttribute("aria-label")).toBe("Pinned messages 2");
    expect(termRow?.textContent).toContain("Terminal");
    expect(termRow?.textContent).not.toMatch(/[가-힣]/);
    expect(termRow?.getAttribute("aria-label")).toBe("Terminal");
  });
});
