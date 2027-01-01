// @vitest-environment jsdom

import { act, createElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, MembershipRole, ReadState } from "@momo/core/lib/api";
import {
  CHANNEL_COPY_FAILURE_KEY,
  CHANNEL_COPY_ID_DONE_KEY,
  CHANNEL_COPY_UNAVAILABLE_KEY,
  CHANNEL_COPY_ID_KEY,
  CHANNEL_LEAVE_KEY,
  CHANNEL_MARK_READ_KEY,
  CHANNEL_MARK_UNREAD_BUSY_KEY,
  CHANNEL_MARK_UNREAD_FAILURE_KEY,
  CHANNEL_MARK_UNREAD_KEY,
  CHANNEL_MUTE_FAILURE_KEY,
  CHANNEL_MUTE_KEY,
  CHANNEL_UNMUTE_KEY,
  DM_CLOSE_KEY,
} from "@momo/core/features/channels/model";
import {
  COPY_LINK_ACTION_KEY,
  COPY_LINK_DONE_KEY,
} from "@momo/core/features/timeline/copyLabels";
import {
  CHANNEL_STAR_KEY,
  CHANNEL_UNSTAR_KEY,
} from "@momo/core/features/sidebar/sidebarSections";
import { resetEscapeLayers } from "@/design/ui/escapeLayer";
import { SidebarRow } from "./SidebarRow";
import { roveSidebarRows } from "./sidebarRoving";
import { SidebarRowContextMenu } from "./SidebarRowContextMenu";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createMessageCopy } from "@momo/core/testkit";

const koCopy = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

// 화면 문구는 사전에서 읽는다(#6045). 한국어를 단정하던 시험은 한국어 언어 객체로 감싸 같은 문장을 그대로 단정한다.
let koLocale: AppLocale;
beforeAll(async () => {
  koLocale = await koreanLocale();
});
const withKo = (element: ReactElement) => createElement(LocaleProvider, { locale: koLocale, children: element });

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CHANNEL_ID = "00000000-0000-7000-8000-000000000201";

const setChannelNotificationPref = vi.hoisted(() => vi.fn());
const updateReadState = vi.hoisted(() => vi.fn());
const removeChannelMember = vi.hoisted(() => vi.fn());
const leaveChannel = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    setChannelNotificationPref: (...sent: unknown[]) =>
      setChannelNotificationPref(...sent.filter((value) => value !== undefined)) as Promise<boolean>,
    updateReadState: (
      ws: string,
      ch: string,
      seq: number,
      options?: unknown
    ) => updateReadState(ws, ch, seq, options) as Promise<unknown>,
    removeChannelMember: (ws: string, ch: string, member: string) =>
      removeChannelMember(ws, ch, member) as Promise<unknown>,
    leaveChannel: (ws: string, ch: string) => leaveChannel(ws, ch) as Promise<unknown>,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let navRoot: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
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

/** 포인터 하드웨어(hover 가 있는 화면)가 기본. 터치 시험만 뒤집는다. */
function stubPointerSurface(hoverNone = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: hoverNone && query.includes("hover: none"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  setChannelNotificationPref.mockReset();
  setChannelNotificationPref.mockResolvedValue(true);
  updateReadState.mockReset();
  updateReadState.mockResolvedValue({});
  removeChannelMember.mockReset();
  removeChannelMember.mockResolvedValue({});
  leaveChannel.mockReset();
  leaveChannel.mockResolvedValue({ channelId: CHANNEL_ID, memberId: ME, archived: false });
  stubPointerSurface();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  navRoot = null;
  resetEscapeLayers();
  vi.unstubAllGlobals();
});

function channelFixture(over: Partial<Channel> = {}): Channel {
  return {
    id: CHANNEL_ID,
    workspaceId: WS,
    kind: "public",
    name: "general",
    muted: false,
    ...over,
  };
}

function readStateFixture(over: Partial<ReadState> = {}): ReadState {
  return {
    channelId: CHANNEL_ID,
    lastReadSeq: 40,
    latestSeq: 47,
    unreadCount: 7,
    mentionCount: 0,
    markedUnreadBeforeSeq: null,
    ...over,
  };
}

function mountRow({
  channel = channelFixture(),
  readState = readStateFixture(),
  selfRole = "owner",
  title = "general",
  sections,
  currentSectionId = null,
  onMoveToSection,
  starred = false,
  onToggleStar,
  onCloseDm,
}: {
  channel?: Channel;
  readState?: ReadState | null;
  selfRole?: MembershipRole;
  title?: string;
  /** ADR-0177 / BT-4 #1932 — 「섹션으로 이동」의 목적지들. 없으면 무리가 서지 않는다. */
  sections?: { id: string | null; label: string }[];
  currentSectionId?: string | null;
  onMoveToSection?: (sectionId: string | null) => void;
  /** ADR-0177 / BT-5 #1933 — 별표. 손이 없으면 항목이 서지 않는다. */
  starred?: boolean;
  onToggleStar?: () => void;
  /** #3963 — DM 닫기. 손이 없으면 항목이 서지 않는다. */
  onCloseDm?: () => void;
} = {}): HTMLElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(withKo(
      createElement(
        MemoryRouter,
        // 이 채널이 아닌 곳에 서 있다: 사이드바에서 조작하는 상황 그대로.
        { initialEntries: ["/c/00000000-0000-7000-8000-000000000299"] },
        createElement(
          QueryClientProvider,
          { client },
          // Sidebar.tsx 와 **같은 배선**이다: 로빙 정본이 걸린 상자 안에 행이
          // 산다. 이 상자가 없으면 B-1(포털 키가 로빙까지 올라온다)은 시험대에
          // 오르지도 않는다 — 결함이 살던 자리가 바로 이 조합이다.
          createElement(
            "div",
            {
              "data-testid": "nav-root",
              ref: (node: HTMLDivElement | null): void => {
                navRoot = node;
              },
              onKeyDown: (event: ReactKeyboardEvent) => {
                roveSidebarRows(navRoot, event);
              },
            },
            createElement(
            "ul",
            null,
            createElement(SidebarRow, {
              to: `/c/${channel.id}`,
              icon: null,
              label: title,
              testId: "channel-item",
              wrapLink: (link) =>
                createElement(SidebarRowContextMenu, {
                  workspaceId: WS,
                  channel,
                  title,
                  selfMemberId: ME,
                  selfRole,
                  readState,
                  sections,
                  currentSectionId,
                  onMoveToSection,
                  starred,
                  onToggleStar,
                  onCloseDm,
                  children: link,
                }),
            }),
            // 포털 키가 로빙까지 올라오면 캐럿이 **이 행**으로 튄다. 결함의
            // 착지점을 시험대에 함께 올려 둔다.
            createElement(SidebarRow, {
              to: "/activity",
              icon: null,
              label: "활동",
              testId: "nav-activity",
            })
            )
          )
        )
      )
    ));
  });
  return host;
}

function row(): HTMLElement {
  const found = document.querySelector<HTMLElement>('[data-testid="channel-item"]');
  if (!found) throw new Error("행이 없다");
  return found;
}

function trigger(): HTMLElement {
  const found = document.querySelector<HTMLElement>("[data-row-menu-trigger]");
  if (!found) throw new Error("트리거 상자가 없다");
  return found;
}

/** 우클릭 메뉴를 달지 않은 같은 행의 클래스 목록. 비교 기준. */
function plainRowClass(): string {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(withKo(
      createElement(
        MemoryRouter,
        { initialEntries: ["/c/00000000-0000-7000-8000-000000000299"] },
        createElement(
          "ul",
          null,
          createElement(SidebarRow, {
            to: `/c/${CHANNEL_ID}`,
            icon: null,
            label: "general",
            testId: "plain-row",
          })
        )
      )
    ));
  });
  const cls =
    document.querySelector('[data-testid="plain-row"]')?.getAttribute("class") ??
    "";
  act(() => root.unmount());
  host.remove();
  return cls;
}

function menu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="channel-row-menu"]');
}

function item(testKey: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-testid="channel-row-${testKey}"]`
  );
}

function labels(): string[] {
  return Array.from(
    menu()?.querySelectorAll<HTMLElement>("[data-testid^='channel-row-']") ?? []
  ).map((el) => el.textContent?.trim() ?? "");
}

/** 포인터의 우클릭. 브라우저가 쏘는 것과 같은 이벤트다. */
function rightClick(target: HTMLElement = row()) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 40,
      })
    );
  });
}

function pressKey(
  target: Element | null,
  key: string,
  init: KeyboardEventInit = {}
) {
  act(() => {
    target?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      })
    );
  });
}

/** Radix 는 마운트/언마운트 포커스를 setTimeout(0) 에 태운다. */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function clickItem(testKey: string) {
  const target = item(testKey);
  if (!target) throw new Error(`항목이 없다: ${testKey}`);
  act(() => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

/** 하위 판(포털로 따로 뜬다). 여는 줄의 testid 에 `-menu` 를 붙인 이름이다(#5777). */
function subMenu(triggerKey: "copy-group" | "move-to-section"): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-testid="channel-row-${triggerKey}-menu"]`
  );
}

/** 「복사 ›」·「섹션으로 이동 ›」을 눌러 하위 판을 연다(Radix 의 여는 줄은 클릭으로 연다). */
function openSub(triggerKey: "copy-group" | "move-to-section") {
  clickItem(triggerKey);
  if (!subMenu(triggerKey)) throw new Error(`하위 판이 열리지 않았다: ${triggerKey}`);
}

/** 「알림 끄기 ›」를 펼쳐 「계속」을 고른다(#4344). */
function muteForGood(): void {
  if (!item("quiet-always")) clickItem("mute-toggle");
  clickItem("quiet-always");
}

describe("사이드바 행 우클릭 (BT-1 / #1929)", () => {
  it("우클릭이 이 행의 메뉴를 연다", () => {
    mountRow();
    expect(menu()).toBeNull();
    rightClick();
    expect(menu()).not.toBeNull();
    // Buzz 의 차례다(#3963 → #5777): 「복사 ›」(하위 메뉴) │ 읽음 · 알림 │ 나가기. 이름·링크·ID 는
    // 하위 판 안에 있고, 머리글 줄은 없다.
    expect(labels()).toEqual([
      "복사",
      koCopy(CHANNEL_MARK_READ_KEY),
      koCopy(CHANNEL_MUTE_KEY),
      koCopy(CHANNEL_LEAVE_KEY),
    ]);
    expect(item("copy-name")).toBeNull();
    // 메뉴가 열려 있는 동안 행 자리가 그것을 말한다: 포털로 떠 있는 패널이
    // 어느 행의 것인지 아는 유일한 표식.
    expect(trigger().getAttribute("data-state")).toBe("open");
    expect(trigger().contains(row())).toBe(true);
  });

  it("메뉴는 행에 새 탭 정거장을 만들지 않는다", () => {
    mountRow();
    const before = document.querySelectorAll("[data-sidebar-row]").length;
    rightClick();
    // 트리거 상자는 span 이라 정거장이 아니다. 로빙 tabindex 가 세는 것은
    // 그대로 링크 하나.
    expect(document.querySelectorAll("[data-sidebar-row]").length).toBe(before);
    expect(row().tagName).toBe("A");
    expect(trigger().tagName).toBe("SPAN");
    expect(trigger().hasAttribute("tabindex")).toBe(false);
  });

  it("트리거가 행의 클래스를 건드리지 않는다", () => {
    // 실측 결함(캡처 회귀): `asChild` 로 감싸면 Radix Slot 이 NavLink 의 **함수**
    // className 을 문자열로 이어 붙여, 클래스 자리에 함수 소스가 꽂힌다. 행은
    // flex 도 패딩도 잘림도 전부 잃고 아이콘과 이름이 두 줄로 흩어진다.
    mountRow();
    const cls = row().getAttribute("class") ?? "";
    expect(cls).not.toContain("=>");
    expect(cls).not.toContain("isActive");
    expect(cls.split(/\s+/)).toContain("flex");
    // DS2-6 (#2718): 행 기하(34 · 좌우 10 · 반경 10)는 `sidebar-row`가 진다.
    expect(cls.split(/\s+/)).toContain("sidebar-row");
    // 감싸지 않은 행과 글자 단위로 같은 목록이어야 한다.
    expect(cls).toBe(plainRowClass());
  });
});

describe("음소거 토글 왕복", () => {
  it("누르면 이 채널만 PUT 하고, 성공하면 메뉴가 닫힌다", async () => {
    mountRow();
    rightClick();
    muteForGood();
    // react-query 의 `mutate` 는 마이크로태스크에서 mutationFn 을 부른다.
    await flush();
    expect(setChannelNotificationPref).toHaveBeenCalledTimes(1);
    expect(setChannelNotificationPref).toHaveBeenCalledWith(WS, CHANNEL_ID, true);
    expect(menu()).toBeNull();
  });

  it("낱말이 상태를 따라 뒤집힌다", () => {
    mountRow({ channel: channelFixture({ muted: true }) });
    rightClick();
    expect(item("mute-toggle")?.textContent?.trim()).toBe(koCopy(CHANNEL_UNMUTE_KEY));
    expect(item("mute-toggle")?.hasAttribute("data-muted")).toBe(true);
  });

  it("이미 꺼져 있으면 켜기를 PUT 한다", async () => {
    mountRow({ channel: channelFixture({ muted: true }) });
    rightClick();
    clickItem("mute-toggle");
    await flush();
    expect(setChannelNotificationPref).toHaveBeenCalledWith(WS, CHANNEL_ID, false);
  });

  it("실패는 메뉴를 열어 둔 채 그 자리에서 말한다", async () => {
    setChannelNotificationPref.mockRejectedValue(new Error("nope"));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    expect(menu()).not.toBeNull();
    const banner = document.querySelector('[data-testid="channel-row-action-error"]');
    expect(banner?.textContent).toContain(koCopy(CHANNEL_MUTE_FAILURE_KEY));
  });
});

describe("읽음 처리", () => {
  it("서버 투영의 latestSeq 를 광고한다 — 새 표면이 아니다", async () => {
    mountRow({ readState: readStateFixture({ latestSeq: 47 }) });
    rightClick();
    clickItem("mark-read");
    await flush();
    expect(updateReadState).toHaveBeenCalledTimes(1);
    expect(updateReadState).toHaveBeenCalledWith(WS, CHANNEL_ID, 47, {
      readIntent: "explicit_open",
    });
  });

  it("이미 다 읽은 채널에는 항목 자체가 없다", () => {
    mountRow({
      readState: readStateFixture({
        lastReadSeq: 47,
        latestSeq: 47,
        unreadCount: 0,
      }),
    });
    rightClick();
    expect(item("mark-read")).toBeNull();
    // 읽음 처리의 자리에는 그 반대 방향이 선다(#3963). 다 읽었고 메시지가 있다.
    expect(item("mark-unread")?.textContent?.trim()).toBe(koCopy(CHANNEL_MARK_UNREAD_KEY));
  });

  it("서버 unread_count 가 0 이어도 마크가 있으면 「읽음 처리」가 선다", () => {
    mountRow({
      readState: readStateFixture({
        lastReadSeq: 47,
        latestSeq: 47,
        unreadCount: 0,
        markedUnreadBeforeSeq: 3,
      }),
    });
    rightClick();
    expect(item("mark-read")).not.toBeNull();
  });

  it("투영이 이 채널을 싣지 않았으면 광고하지 않는다", async () => {
    mountRow({ readState: null });
    rightClick();
    expect(item("mark-read")).toBeNull();
    await flush();
    expect(updateReadState).not.toHaveBeenCalled();
  });
});

describe("링크·이름 복사", () => {
  it("링크는 `#/c/{id}` 딥링크이고, 영수증 동안 메뉴가 열려 있다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountRow();
    rightClick();
    openSub("copy-group");
    clickItem("copy-link");
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0][0])).toContain(`#/c/${CHANNEL_ID}`);
    expect(String(writeText.mock.calls[0][0])).not.toContain("msg=");
    // 영수증 동안 두 판이 다 열려 있다(위 판 · 하위 판).
    expect(menu()).not.toBeNull();
    expect(subMenu("copy-group")).not.toBeNull();
    expect(item("copy-link")?.textContent?.trim()).toBe(koCopy(COPY_LINK_DONE_KEY));
  });

  it("이름 복사는 화면에 보이는 이름을 그대로 올린다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountRow({ title: "김인턴" });
    rightClick();
    openSub("copy-group");
    clickItem("copy-name");
    await flush();
    expect(writeText).toHaveBeenCalledWith("김인턴");
  });

  it("클립보드가 없는 런타임은 「다시」라고 말하지 않는다", async () => {
    vi.stubGlobal("navigator", {});
    mountRow();
    rightClick();
    openSub("copy-group");
    clickItem("copy-link");
    await flush();
    const banner = document.querySelector('[data-testid="channel-row-action-error"]');
    expect(banner?.textContent).toContain("클립보드");
    expect(banner?.textContent).not.toContain("다시");
    // 배너는 위 판 맨 위에 서고(#5777), 하위 판은 열린 채라 무엇을 하다 실패했는지 그 자리에 남는다.
    expect(menu()?.contains(banner)).toBe(true);
    expect(subMenu("copy-group")).not.toBeNull();
  });
});

describe("나가기", () => {
  it("한 번의 무방비 클릭으로 발화하지 않는다 — 확인을 거친다", async () => {
    mountRow();
    rightClick();
    clickItem("leave");
    await flush();
    expect(leaveChannel).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="channel-row-leave-confirm"]')
    ).not.toBeNull();
    const confirm = document.querySelector<HTMLElement>(
      '[data-testid="channel-row-leave-confirm-confirm"]'
    );
    // 확정은 서고 나서 500ms 동안 눌림을 받지 않는다(공용 확인 창): 사람이 읽고 누르는 뒤에 누른다.
    await act(async () => {
      await new Promise((done) => setTimeout(done, 540));
    });
    act(() => confirm?.click());
    await flush();
    // 본인 나가기 길(#5778). 관리자 길(`removeChannelMember`)이면 일반 멤버는 403 이다.
    expect(leaveChannel).toHaveBeenCalledWith(WS, CHANNEL_ID);
    expect(removeChannelMember).not.toHaveBeenCalled();
  });

  it("DM 행에는 나가기가 없다 — 서버에 그 문이 없다", () => {
    mountRow({
      channel: channelFixture({ kind: "dm", name: undefined }),
      title: "김인턴",
    });
    rightClick();
    expect(item("leave")).toBeNull();
    // 「복사 ›」(하위 메뉴) │ 읽음 · 알림 (#5777). 복사 셋은 하위 판 안에 있다.
    expect(labels()).toEqual([
      "복사",
      koCopy(CHANNEL_MARK_READ_KEY),
      koCopy(CHANNEL_MUTE_KEY),
    ]);
    openSub("copy-group");
    expect(
      Array.from(subMenu("copy-group")?.querySelectorAll('[role="menuitem"]') ?? []).map(
        (el) => el.textContent?.trim()
      )
    ).toEqual(["이름 복사하기", koCopy(COPY_LINK_ACTION_KEY), koCopy(CHANNEL_COPY_ID_KEY)]);
  });

  it("일반 멤버에게도 나가기가 선다 — 본인 나가기 길이다 (#5778)", () => {
    mountRow({ selfRole: "member" });
    rightClick();
    expect(item("leave")).not.toBeNull();
  });
});

describe("키보드로 열고 Esc 로 닫는다", () => {
  it("Shift+F10 이 메뉴를 열고, Esc 가 포커스를 그 행으로 되돌린다", async () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    expect(document.activeElement).toBe(link);

    pressKey(link, "F10", { shiftKey: true });
    expect(menu()).not.toBeNull();
    // 캐럿이 메뉴 안으로 들어갔다. 여기서 멈추면 「열렸다」의 절반만 증명한 것이다.
    await flush();
    expect(menu()?.contains(document.activeElement)).toBe(true);

    pressKey(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    // 닫힘 복귀는 Radix 의 setTimeout(0) 에 실려 온다.
    await flush();
    expect(document.activeElement).toBe(link);
  });

  it("전용 메뉴 키도 같은 문이다", async () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "ContextMenu");
    expect(menu()).not.toBeNull();
    await flush();
    pressKey(document.activeElement, "Escape");
    await flush();
    expect(document.activeElement).toBe(link);
  });

  it("아무 키나 열지 않는다 — Shift 없는 F10 도, 글자 키도", () => {
    // 이 시험이 없으면 위의 두 시험은 「keydown 을 쐈더니 초록」으로도 통과한다.
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10");
    expect(menu()).toBeNull();
    pressKey(link, "m");
    expect(menu()).toBeNull();
    pressKey(link, "ArrowDown");
    expect(menu()).toBeNull();
  });

  it("소환 키는 브라우저의 기본 동작을 가져간다 — 메뉴가 두 번 열리지 않는다", () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    const event = new KeyboardEvent("keydown", {
      key: "F10",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      link.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("메뉴 안의 화살표 순회 (design-review #1937 B-1)", () => {
  /** Radix 의 로빙은 포커스 이동을 setTimeout 에 태운다. */
  async function arrow(key: "ArrowDown" | "ArrowUp") {
    pressKey(document.activeElement, key);
    await flush();
  }

  it("↓ 로 알림 항목에 서고, Enter 가 그것을 실행한다", async () => {
    // 결함: 포털된 메뉴의 키가 React 트리로 사이드바 로빙 핸들러까지 올라와,
    // ↓ 한 번에 메뉴가 닫히고 캐럿이 「활동」으로 튀었다. 다섯 항목 중 어느
    // 것도 키보드로 실행할 수 없었다. 형상은 헤더 게이트가 이미 쓰는 것과
    // 같다: 항목에 서서 Enter.
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    expect(menu()).not.toBeNull();
    await flush();
    // Radix 는 열면서 첫 항목에 캐럿을 둔다. 첫 항목은 「복사 ›」 여는 줄이다(#5777).
    expect(document.activeElement).toBe(item("copy-group"));

    // 「복사 ›」와 읽음 처리를 지나 알림에 선다. ↓ 는 하위 판을 열지 않는다(→ 가 연다).
    for (let step = 0; step < 2; step += 1) await arrow("ArrowDown");
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(item("mute-toggle"));

    // Enter 는 얼마나인지를 펼치고 첫 줄(한 시간)에 선다(#4344). 한 번 더 누르면 그만큼 조용하다.
    pressKey(document.activeElement, "Enter");
    await flush();
    expect(setChannelNotificationPref).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(item("quiet-hour"));
    const before = Date.now();
    pressKey(document.activeElement, "Enter");
    await flush();
    expect(setChannelNotificationPref).toHaveBeenCalledTimes(1);
    const [, , muted, until] = setChannelNotificationPref.mock.calls[0] as [string, string, boolean, number];
    expect(muted).toBe(true);
    expect(until - before).toBeGreaterThanOrEqual(3_600_000);
    expect(until - before).toBeLessThan(3_660_000);
  });

  it("↓ 로 네 항목을 끝까지 걸어도 메뉴가 살아 있다", async () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    const walked = [
      document.activeElement?.getAttribute("data-testid"),
    ];
    for (let step = 0; step < 3; step += 1) {
      await arrow("ArrowDown");
      walked.push(document.activeElement?.getAttribute("data-testid") ?? null);
    }
    expect(walked).toEqual([
      "channel-row-copy-group",
      "channel-row-mark-read",
      "channel-row-mute-toggle",
      "channel-row-leave",
    ]);
    expect(menu()).not.toBeNull();
    // ↓ 만으로는 하위 판이 열리지 않는다.
    expect(subMenu("copy-group")).toBeNull();
  });

  it("↑ 도 메뉴 밖으로 나가지 않는다", async () => {
    // 헤더 ⋮ 와 같은 그릇이라 감기지 않는다(`loop` 미설정). 재는 것은 감김이
    // 아니라 **밖으로 새지 않는 것**이다 — 결함은 정확히 그 새는 자리였다.
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    await arrow("ArrowUp");
    expect(menu()).not.toBeNull();
    expect(menu()?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(link);
  });

  it("메뉴 안의 ↓ 는 사이드바 행 순회를 깨우지 않는다", async () => {
    // 결함의 착지점을 이름으로 짚는다: 예전에는 캐럿이 여기로 갔다.
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    await arrow("ArrowDown");
    const activity = document.querySelector('[data-testid="nav-activity"]');
    expect(activity).not.toBeNull();
    expect(document.activeElement).not.toBe(activity);
    expect(menu()?.contains(document.activeElement)).toBe(true);
  });

  it("메뉴가 닫혀 있을 때는 ↓ 가 여전히 행 사이를 걷는다", () => {
    // 경계를 세운 값이 순회를 죽이는 것이면 안 된다.
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "ArrowDown");
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="nav-activity"]')
    );
  });
});

describe("하위 메뉴의 키보드 (#5777)", () => {
  async function key(name: string) {
    pressKey(document.activeElement, name);
    await flush();
  }

  async function openByKeyboard() {
    mountRow({
      sections: [{ id: "sec-1", label: "출시 준비" }],
      onMoveToSection: () => undefined,
    });
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    expect(document.activeElement).toBe(item("copy-group"));
    return link;
  }

  it("→ 가 「복사 ›」를 열고 첫 줄에 캐럿을 두고, ← 가 닫고 여는 줄로 돌아온다", async () => {
    await openByKeyboard();
    await key("ArrowRight");
    expect(subMenu("copy-group")).not.toBeNull();
    expect(document.activeElement).toBe(item("copy-name"));
    expect(item("copy-group")?.getAttribute("aria-expanded")).toBe("true");
    await key("ArrowDown");
    expect(document.activeElement).toBe(item("copy-link"));
    await key("ArrowLeft");
    expect(subMenu("copy-group")).toBeNull();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(item("copy-group"));
  });

  it("Enter 도 하위 메뉴를 연다, 그리고 하위 판의 Enter 가 그 줄을 실행한다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await openByKeyboard();
    await key("Enter");
    expect(document.activeElement).toBe(item("copy-name"));
    await key("ArrowDown");
    await key("ArrowDown");
    expect(document.activeElement).toBe(item("copy-id"));
    await key("Enter");
    expect(writeText).toHaveBeenCalledWith(CHANNEL_ID);
  });

  it("하위 판 안의 ↓ · ← 는 사이드바 행 순회를 깨우지 않는다 (포털 키, #1937 B-1 의 둘째 포털)", async () => {
    const link = await openByKeyboard();
    await key("ArrowRight");
    for (let step = 0; step < 4; step += 1) await key("ArrowDown");
    const activity = document.querySelector('[data-testid="nav-activity"]');
    expect(document.activeElement).not.toBe(activity);
    expect(document.activeElement).not.toBe(link);
    expect(subMenu("copy-group")?.contains(document.activeElement)).toBe(true);
    await key("ArrowLeft");
    expect(document.activeElement).not.toBe(activity);
    expect(menu()?.contains(document.activeElement)).toBe(true);
  });

  it("하위 판의 Esc 는 메뉴를 통째로 닫고 캐럿을 그 행으로 돌린다", async () => {
    const link = await openByKeyboard();
    await key("ArrowDown");
    expect(document.activeElement).toBe(item("move-to-section"));
    await key("ArrowRight");
    expect(subMenu("move-to-section")).not.toBeNull();
    expect(document.activeElement).toBe(item("section-base"));
    pressKey(document.activeElement, "Escape");
    expect(subMenu("move-to-section")).toBeNull();
    expect(menu()).toBeNull();
    await flush();
    expect(document.activeElement).toBe(link);
  });

  it("하위 판에서 목적지를 고르면 메뉴가 통째로 닫히고 배치가 한 번 불린다", async () => {
    const moved: (string | null)[] = [];
    mountRow({
      sections: [{ id: "sec-1", label: "출시 준비" }],
      onMoveToSection: (id) => moved.push(id),
    });
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    await key("ArrowDown");
    await key("ArrowRight");
    await key("ArrowDown");
    expect(document.activeElement).toBe(item("section-sec-1"));
    await key("Enter");
    expect(moved).toEqual(["sec-1"]);
    expect(menu()).toBeNull();
    expect(subMenu("move-to-section")).toBeNull();
  });
});

describe("design-review #1937 R1 수리", () => {
  it("M-1: DM 행의 메뉴는 자기를 「채널 메뉴」라 부르지 않는다", () => {
    mountRow({
      channel: channelFixture({ kind: "dm", name: undefined }),
      title: "이도현",
    });
    rightClick();
    expect(menu()?.getAttribute("aria-label")).toBe("이도현 다이렉트 메시지 메뉴");
    expect(menu()?.getAttribute("aria-label")).not.toContain("채널");
  });

  it("M-1: 채널 행은 그대로 「채널 메뉴」다", () => {
    mountRow();
    rightClick();
    expect(menu()?.getAttribute("aria-label")).toBe("general 채널 메뉴");
  });

  it("N-1: 왕복 중에 잠그지도 흐리지도 않고, 낱말과 aria-busy 로 말한다", async () => {
    // `States.tsx` 의 규율: never disabled, never dimmed. 회색이 된 컨트롤은
    // 「지금 일어나는 중」이 아니라 「너는 이걸 하면 안 된다」로 읽힌다.
    setChannelNotificationPref.mockReturnValue(new Promise(() => undefined));
    mountRow();
    rightClick();
    expect(item("mute-toggle")?.textContent?.trim()).toBe(koCopy(CHANNEL_MUTE_KEY));
    muteForGood();
    await flush();
    const busyRow = item("mute-toggle");
    expect(busyRow?.getAttribute("aria-busy")).toBe("true");
    // 답이 올 때까지 줄은 그대로다: 먼저 「알림 켜기」로 바뀌면 열려 있던 하위 판이 손 밑에서 사라진다.
    expect(busyRow?.textContent?.trim()).toBe("알림 끄기");
    expect(busyRow?.querySelector("svg.lucide-bell-off")).not.toBeNull();
    expect(busyRow?.hasAttribute("disabled")).toBe(false);
    // 흐림 규칙(`data-[disabled]:opacity-50`)은 이 그릇에 늘 적혀 있지만 그
    // 변형의 열쇠가 없으므로 발동하지 않는다 — 잠그지 않으면 흐려지지도 않는다.
    expect(busyRow?.className).toContain("data-[disabled]:opacity-50");
    expect(busyRow?.hasAttribute("data-disabled")).toBe(false);
  });

  it("N-1: 왕복 중 같은 항목을 다시 눌러도 두 번째 PUT 은 나가지 않는다", async () => {
    setChannelNotificationPref.mockReturnValue(new Promise(() => undefined));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    muteForGood();
    await flush();
    expect(setChannelNotificationPref).toHaveBeenCalledTimes(1);
  });

  it("M-2(r2): 알림 왕복 중에도 형제 항목은 자기 일을 한다", async () => {
    // 실측 결함(r2-cross-action-probe): 가드가 형제까지 삼켜 왕복 중
    // 「읽음 처리하기」가 **조용한 무동작**이었다 — 낱말도 `aria-busy` 도 쉬는
    // 상태라 화면은 「눌러도 된다」고 말하는데 누르면 아무 일도 없었다.
    setChannelNotificationPref.mockReturnValue(new Promise(() => undefined));
    // 읽음도 붙잡아 둔다: 왕복이 끝나면 메뉴가 닫혀 상태를 볼 수 없다.
    updateReadState.mockReturnValue(new Promise(() => undefined));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    // 알림은 도는 중이고, 읽음 항목은 쉬는 낱말을 이고 있다.
    expect(item("mute-toggle")?.getAttribute("aria-busy")).toBe("true");
    expect(item("mark-read")?.textContent?.trim()).toBe(koCopy(CHANNEL_MARK_READ_KEY));
    expect(item("mark-read")?.getAttribute("aria-busy")).toBeNull();

    clickItem("mark-read");
    await flush();
    // 쉬는 낱말을 이고 있었으면 눌렸을 때 일을 해야 한다.
    expect(updateReadState).toHaveBeenCalledTimes(1);
    expect(updateReadState).toHaveBeenCalledWith(WS, CHANNEL_ID, 47, {
      readIntent: "explicit_open",
    });
    expect(item("mark-read")?.getAttribute("aria-busy")).toBe("true");
    expect(item("mark-read")?.textContent?.trim()).toBe("읽음 처리 중");
    // 형제의 왕복은 서로 다른 서버 표면이라 겹쳐도 문제가 없다: 둘 다 돈다.
    expect(item("mute-toggle")?.getAttribute("aria-busy")).toBe("true");
    expect(setChannelNotificationPref).toHaveBeenCalledTimes(1);
  });

  it("M-2(r2): 가드는 여전히 **같은 항목의** 재확인만 막는다", async () => {
    setChannelNotificationPref.mockReturnValue(new Promise(() => undefined));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    muteForGood();
    await flush();
    expect(setChannelNotificationPref).toHaveBeenCalledTimes(1);
  });

  it("N-1: 읽음 처리도 같은 규율을 따른다", async () => {
    updateReadState.mockReturnValue(new Promise(() => undefined));
    mountRow();
    rightClick();
    clickItem("mark-read");
    await flush();
    const busyRow = item("mark-read");
    expect(busyRow?.getAttribute("aria-busy")).toBe("true");
    expect(busyRow?.textContent?.trim()).toBe("읽음 처리 중");
    expect(busyRow?.getAttribute("data-disabled")).toBeNull();
  });

  it("N-3: 오류 배너의 왼쪽 자가 메뉴 행과 같다", async () => {
    setChannelNotificationPref.mockRejectedValue(new Error("nope"));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    const banner = document.querySelector<HTMLElement>(
      '[data-testid="channel-row-action-error"]'
    );
    expect(banner).not.toBeNull();
    const classes = banner?.className.split(/\s+/) ?? [];
    // 배너의 기본 `px-4` 는 메뉴 행(`px-2`)과 다른 축이라 첫 글자가 8px 밀렸다.
    expect(classes).toContain("px-2");
    expect(classes).not.toContain("px-4");
  });

  it("N-5: role=alert 배너가 menu 의 직계 자식이 아니다", async () => {
    setChannelNotificationPref.mockRejectedValue(new Error("nope"));
    mountRow();
    rightClick();
    muteForGood();
    await flush();
    const banner = document.querySelector<HTMLElement>(
      '[data-testid="channel-row-action-error"]'
    );
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.parentElement?.getAttribute("role")).toBe("group");
    expect(banner?.parentElement?.getAttribute("aria-label")).toBeTruthy();
    // 그 group 이 menu 의 자식이다 — menu 의 직계 자식으로 허용되는 역할.
    expect(banner?.parentElement?.parentElement?.getAttribute("role")).toBe("menu");
    // 화살표 순회는 이 상자를 지나간다: 항목 수집 표식이 없다.
    expect(
      banner?.parentElement?.hasAttribute("data-radix-collection-item")
    ).toBe(false);
  });

  it("N-4: 열림 표식이 배경 하나에 얹혀 있지 않다", () => {
    // 활성 행의 `bg-accent-soft` 는 알파가 없어 트리거 상자의 배경을 덮는다.
    // 그때도 남는 표식이 있어야 키보드로 연 메뉴가 어느 행의 것인지 말한다.
    mountRow();
    rightClick();
    const classes = trigger().className.split(/\s+/);
    expect(classes).toContain("data-[state=open]:bg-surface-hover");
    expect(classes).toContain("data-[state=open]:outline");
    expect(classes).toContain("data-[state=open]:-outline-offset-1");
    // 어느 색이어야 하는가는 여기서 묻지 않는다: 그 물음은 대비의 물음이고,
    // `tokens.contrast.test.ts` 의 「행 메뉴 열림 표식」이 이 파일의 클래스에서
    // 토큰을 읽어 두 바닥·두 스킴으로 잰다 (design-review R2 M-1).
    expect(trigger().className).not.toContain("data-[state=open]:outline-accent");
  });
});

describe("터치 표면", () => {
  it("(hover: none) 에서는 롱프레스도 우클릭도 이 메뉴를 열지 않는다", () => {
    // 서랍의 세로 스크롤이 행을 누른 채 시작한다. 스크롤하려던 손이 메뉴를
    // 여는 것은 회귀이고, 손가락의 문은 채널을 연 뒤의 헤더 ⋮ 다.
    stubPointerSurface(true);
    mountRow();
    rightClick();
    expect(menu()).toBeNull();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    expect(menu()).toBeNull();
  });
});

// =============================================================================
// 「섹션으로 이동」 (ADR-0177 D4 / BT-4 #1932)
// =============================================================================

describe("섹션으로 이동", () => {
  const SECTIONS = [
    { id: "sec-1", label: "출시 준비" },
    // 80자 한글. 메뉴가 창 밖으로 밀리지 않는지까지 이 픽스처가 건다.
    { id: "sec-2", label: "긴급대응".repeat(20) },
  ];

  it("목적지가 없으면 무리 자체가 서지 않는다", () => {
    // 섹션을 하나도 만들지 않은 사람에게 「채널 섹션으로」 하나만 있는 라디오는
    // 아무 선택지도 아니다. 첫 섹션을 만드는 문은 사이드바 헤더의 「새 섹션」이다.
    mountRow({ sections: [], onMoveToSection: () => undefined });
    rightClick();
    expect(item("move-to-section")).toBeNull();
  });

  it("옮길 손이 없으면 서지 않는다", () => {
    mountRow({ sections: SECTIONS });
    rightClick();
    expect(item("move-to-section")).toBeNull();
  });

  it("DM 행에는 서지 않는다", () => {
    // 기본 섹션 두 종 중 DM 은 고정이다(ADR-0177 D4). 코어의 파생이 커스텀
    // 섹션의 DM id 를 무시하므로, 문을 열면 눌러도 아무 일이 없는 라디오가 된다.
    mountRow({
      channel: channelFixture({ kind: "dm", name: undefined }),
      title: "김인턴",
      sections: SECTIONS,
      onMoveToSection: () => undefined,
    });
    rightClick();
    expect(item("move-to-section")).toBeNull();
  });

  it("「섹션으로 이동 ›」 하위 메뉴를 열면 목적지가 라디오로 선다 (#5777)", () => {
    mountRow({ sections: SECTIONS, onMoveToSection: () => undefined });
    rightClick();
    const trigger = item("move-to-section");
    expect(trigger?.textContent).toBe("섹션으로 이동");
    // 목적지는 잠긴 줄이 없는 묶음이라 하위 메뉴로 접는다(dropdown-menu.tsx 머리말의 좁힌 규칙).
    expect(trigger?.getAttribute("role")).toBe("menuitem");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(menu()?.querySelectorAll('[role="menuitemradio"]').length).toBe(0);
    openSub("move-to-section");
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(
      subMenu("move-to-section")?.querySelectorAll('[role="menuitemradio"]').length
    ).toBe(3);
    expect(
      document.querySelector('[data-testid="channel-row-section-base"]')
        ?.textContent
    ).toBe("채널 섹션으로");
    expect(
      document.querySelector('[data-testid="channel-row-section-sec-1"]')
        ?.textContent
    ).toBe("출시 준비");
  });

  it("지금 속한 섹션이 체크로 들린다", () => {
    mountRow({
      sections: SECTIONS,
      currentSectionId: "sec-1",
      onMoveToSection: () => undefined,
    });
    rightClick();
    openSub("move-to-section");
    expect(
      document
        .querySelector('[data-testid="channel-row-section-sec-1"]')
        ?.getAttribute("aria-checked")
    ).toBe("true");
    expect(
      document
        .querySelector('[data-testid="channel-row-section-base"]')
        ?.getAttribute("aria-checked")
    ).toBe("false");
  });

  it("배치가 없으면 기본 섹션이 체크다", () => {
    mountRow({ sections: SECTIONS, onMoveToSection: () => undefined });
    rightClick();
    openSub("move-to-section");
    expect(
      document
        .querySelector('[data-testid="channel-row-section-base"]')
        ?.getAttribute("aria-checked")
    ).toBe("true");
  });

  it("고르면 그 섹션으로 옮기고 메뉴가 닫힌다", () => {
    const moved: (string | null)[] = [];
    mountRow({
      sections: SECTIONS,
      onMoveToSection: (id) => moved.push(id),
    });
    rightClick();
    openSub("move-to-section");
    act(() => {
      document
        .querySelector<HTMLElement>('[data-testid="channel-row-section-sec-2"]')
        ?.click();
    });
    expect(moved).toEqual(["sec-2"]);
    // 저장은 디바운스로 뒤따르므로(ADR-0177 D2 — 이벤트가 없어 기다릴 답이 없다)
    // 메뉴가 남아 봐야 방금 고른 답만 다시 보여 준다.
    expect(menu()).toBeNull();
  });

  it("기본 섹션을 고르면 배치가 풀린다", () => {
    const moved: (string | null)[] = [];
    mountRow({
      sections: SECTIONS,
      currentSectionId: "sec-1",
      onMoveToSection: (id) => moved.push(id),
    });
    rightClick();
    openSub("move-to-section");
    act(() => {
      document
        .querySelector<HTMLElement>('[data-testid="channel-row-section-base"]')
        ?.click();
    });
    expect(moved).toEqual([null]);
  });

  it("하위 판은 여는 줄의 글자를 이름으로 갖는다", () => {
    // 예전 제목 줄(Radix Label)은 aria 를 걸어 주지 않아 `aria-labelledby` 를 손으로 이었다. 하위 판은
    // Radix 가 여는 줄을 이름으로 단다. 두 판 다 본다 - 하나만 보면 다른 하나가 이름 없이 서도 초록이다.
    mountRow({ sections: SECTIONS, onMoveToSection: () => undefined });
    rightClick();
    // 한 번에 하위 판 하나만 선다(다른 여는 줄을 누르면 앞 판이 닫힌다). 그래서 하나씩 열어 본다.
    const named = (["copy-group", "move-to-section"] as const).map((key) => {
      openSub(key);
      const panel = subMenu(key);
      expect(panel?.getAttribute("role")).toBe("menu");
      return document.getElementById(panel?.getAttribute("aria-labelledby") ?? "")
        ?.textContent;
    });
    expect(named).toEqual(["복사", "섹션으로 이동"]);
    // 라디오 행은 「섹션으로 이동」 판 안에 서고, 복사 판에는 없다.
    expect(
      subMenu("move-to-section")?.querySelectorAll('[role="menuitemradio"]').length
    ).toBe(3);
    expect(subMenu("copy-group")).toBeNull();
  });
});

// =============================================================================
// 별표 (ADR-0177 D5 / BT-5 #1933)
// =============================================================================

describe("별표", () => {
  it("손이 없으면 항목이 서지 않는다", () => {
    // 배치와 같은 규율(BT-4): 목적지도 손잡이도 없는 항목은 눌러도 아무 일이
    // 없는 행이고, 그것은 없는 것보다 나쁘다.
    mountRow();
    rightClick();
    expect(item("star")).toBeNull();
  });

  it("DM 행에는 서지 않는다", () => {
    // 별표 섹션은 파생이고 그 파생이 세는 것은 비-DM 채널뿐이다
    // (`deriveSidebarSections`). 문을 열면 payload 에만 적히고 화면은 그대로다.
    mountRow({
      channel: channelFixture({ kind: "dm", name: undefined }),
      title: "김인턴",
      onToggleStar: () => undefined,
    });
    rightClick();
    expect(item("star")).toBeNull();
  });

  it("낱말이 상태다 — 붙어 있으면 「떼기」", () => {
    mountRow({ onToggleStar: () => undefined });
    rightClick();
    expect(item("star")?.textContent).toBe(koCopy(CHANNEL_STAR_KEY));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    if (mountedRoot) act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    mountRow({ starred: true, onToggleStar: () => undefined });
    rightClick();
    expect(item("star")?.textContent).toBe(koCopy(CHANNEL_UNSTAR_KEY));
  });

  it("고르면 토글이 발화하고 메뉴가 닫힌다", () => {
    let toggles = 0;
    mountRow({ onToggleStar: () => (toggles += 1) });
    rightClick();
    act(() => {
      item("star")?.click();
    });
    expect(toggles).toBe(1);
    // 별표를 붙이면 그 행이 「별표」 섹션으로 옮겨 가면서 트리거가 언마운트된다.
    // 남기려 해도 남지 않으므로, 닫히는 것이 실제로 일어나는 일이다.
    expect(menu()).toBeNull();
  });

  it("섹션 이동은 상태 무리 앞에, 별표는 읽음·알림 뒤에 선다 (Buzz 의 차례, #3963)", () => {
    mountRow({
      onToggleStar: () => undefined,
      sections: [{ id: "sec-1", label: "출시 준비" }],
      onMoveToSection: () => undefined,
    });
    rightClick();
    const order = Array.from(
      menu()?.querySelectorAll<HTMLElement>(
        '[data-testid="channel-row-mute-toggle"],[data-testid="channel-row-star"],[data-testid="channel-row-move-to-section"]'
      ) ?? []
    ).map((el) => el.dataset.testid);
    expect(order).toEqual([
      "channel-row-move-to-section",
      "channel-row-mute-toggle",
      "channel-row-star",
    ]);
  });
});

// =============================================================================
// 복사 무리 · ID 복사 (#3963)
// =============================================================================

describe("복사 무리 (#3963)", () => {
  it("머리글 줄 대신 「복사 ›」 하나가 서고, 열면 세 줄이 하위 판에 선다 (#5777)", () => {
    mountRow();
    rightClick();
    const trigger = item("copy-group");
    expect(trigger?.textContent).toBe("복사");
    expect(trigger?.getAttribute("role")).toBe("menuitem");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    // 머리글(제목) 줄이 없다: 위 판에는 무리 제목도 이름 붙은 묶음도 없다.
    expect(menu()?.querySelector('[role="group"][aria-labelledby]')).toBeNull();
    expect(trigger?.querySelector("[data-submenu-chevron]")).not.toBeNull();
    openSub("copy-group");
    // 이름 · 링크 · ID, 이 차례.
    expect(
      Array.from(subMenu("copy-group")?.querySelectorAll('[role="menuitem"]') ?? []).map(
        (el) => el.getAttribute("data-testid")
      )
    ).toEqual([
      "channel-row-copy-name",
      "channel-row-copy-link",
      "channel-row-copy-id",
    ]);
  });

  it("하위 메뉴를 여는 줄끼리는 선 없이 붙는다 (Buzz 의 `복사 ›` · `섹션으로 이동 ›`)", () => {
    mountRow({
      sections: [{ id: "sec-1", label: "출시 준비" }],
      onMoveToSection: () => undefined,
    });
    rightClick();
    const children = Array.from(menu()?.children ?? []);
    expect(children[0]).toBe(item("copy-group"));
    expect(children[1]).toBe(item("move-to-section"));
    expect(children[2].getAttribute("role")).toBe("separator");
  });

  it("모든 줄이 첫 자식으로 아이콘 하나를 든다 — 아이콘 세로 줄이 끊기지 않는다 (#5777)", () => {
    // 위치(px)는 jsdom 이 재지 못한다(레인 `capture-5777.mjs` 가 잰다). 여기서는 그 전제를 잠근다:
    // 위 판과 복사 판의 모든 줄(여는 줄 포함)이 맨 앞에 16px 아이콘을 하나 들고, 낱말이 서로 다르다.
    mountRow({
      sections: [{ id: "sec-1", label: "출시 준비" }],
      onMoveToSection: () => undefined,
      onToggleStar: () => undefined,
    });
    rightClick();
    openSub("copy-group");
    const rows = [
      ...Array.from(menu()?.querySelectorAll('[role="menuitem"]') ?? []),
      ...Array.from(subMenu("copy-group")?.querySelectorAll('[role="menuitem"]') ?? []),
    ];
    expect(rows.length).toBe(9);
    const icons = rows.map((row) => {
      const first = row.firstElementChild;
      expect(first?.tagName.toLowerCase()).toBe("svg");
      expect(first?.getAttribute("class")).toContain("size-4");
      expect(first?.getAttribute("aria-hidden")).toBe("true");
      return first?.getAttribute("data-menu-icon");
    });
    expect(icons).toEqual([
      "copy",
      "section",
      "mark-read",
      "bell-off",
      "star",
      "leave",
      "copy-name",
      "copy-link",
      "copy-id",
    ]);
  });

  it("「나가기」는 문 글리프이고 로그아웃 글리프가 아니다 (#5777 M2)", () => {
    mountRow();
    rightClick();
    const glyph = item("leave")?.querySelector("svg")?.getAttribute("class") ?? "";
    expect(glyph).toContain("lucide-door-open");
    expect(glyph).not.toContain("lucide-log-out");
  });

  it("구분선이 복사 무리와 다음 무리 사이에만 선다", () => {
    mountRow();
    rightClick();
    const children = Array.from(menu()?.children ?? []);
    const roles = children.map((el) => el.getAttribute("role") ?? el.tagName);
    // [복사 제목][복사 그룹][선][읽음·알림 행들 ...][선][나가기]
    expect(roles.filter((role) => role === "separator").length).toBe(2);
    expect(children[0]).toBe(item("copy-group"));
  });
});

describe("ID 복사 (#3963)", () => {
  it("채널 id 를 그대로 올리고, 영수증 동안 메뉴가 열려 있다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountRow();
    rightClick();
    openSub("copy-group");
    expect(item("copy-id")?.textContent?.trim()).toBe(koCopy(CHANNEL_COPY_ID_KEY));
    clickItem("copy-id");
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(CHANNEL_ID);
    expect(menu()).not.toBeNull();
    expect(item("copy-id")?.textContent?.trim()).toBe(koCopy(CHANNEL_COPY_ID_DONE_KEY));
  });

  it("DM 행도 같은 열쇠로 자기 id 를 올린다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountRow({ channel: channelFixture({ kind: "dm", name: undefined }), title: "이도현" });
    rightClick();
    openSub("copy-group");
    clickItem("copy-id");
    await flush();
    expect(writeText).toHaveBeenCalledWith(CHANNEL_ID);
  });
});

describe("복사 실패는 누른 줄이 말한다 (#5777 M1)", () => {
  it("쓰기가 거절되면 배너가 서지 않고 그 줄의 글자만 바뀐다", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountRow();
    rightClick();
    openSub("copy-group");
    const before = Array.from(menu()?.children ?? []).length;
    clickItem("copy-id");
    await flush();
    expect(menu()).not.toBeNull();
    // 판의 자식 수가 늘지 않는다 = 위 판 맨 위에 보이는 줄이 서지 않았다(보이지 않는 알림은 sr-only).
    expect(
      document.querySelector('[data-testid="channel-row-action-error"]')?.className
    ).toContain("sr-only");
    expect(Array.from(menu()?.children ?? []).length).toBe(before + 1);
    expect(item("copy-id")?.hasAttribute("data-copy-failed")).toBe(true);
    expect(item("copy-id")?.textContent?.trim()).toBe("복사하지 못했어요");
    expect(item("copy-id")?.getAttribute("title")).toBe(koCopy(CHANNEL_COPY_FAILURE_KEY));
    // 같은 줄을 다시 누르면 다시 복사한다(다른 줄이 아니다).
    clickItem("copy-id");
    await flush();
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("클립보드 API 가 없는 주소에서도 같은 길이다", async () => {
    vi.stubGlobal("navigator", {});
    mountRow();
    rightClick();
    openSub("copy-group");
    clickItem("copy-link");
    await flush();
    expect(item("copy-link")?.hasAttribute("data-copy-failed")).toBe(true);
    expect(item("copy-link")?.getAttribute("title")).toBe(koCopy(CHANNEL_COPY_UNAVAILABLE_KEY));
    expect(
      document.querySelector('[data-testid="channel-row-action-error"]')?.textContent
    ).toBe(koCopy(CHANNEL_COPY_UNAVAILABLE_KEY));
  });
});

// =============================================================================
// 읽지 않음으로 표시 (#3963, ADR-0178 D5)
// =============================================================================

describe("읽지 않음으로 표시 (#3963)", () => {
  const READ_ALL = () =>
    readStateFixture({ lastReadSeq: 47, latestSeq: 47, unreadCount: 0 });

  it("안 읽음이 있으면 서지 않는다 — 읽음 처리와 한 자리의 두 방향이다", () => {
    mountRow({ readState: readStateFixture() });
    rightClick();
    expect(item("mark-unread")).toBeNull();
    expect(item("mark-read")).not.toBeNull();
  });

  it("메시지가 하나도 없는 채널에는 서지 않는다", () => {
    mountRow({
      readState: readStateFixture({ lastReadSeq: 0, latestSeq: 0, unreadCount: 0 }),
    });
    rightClick();
    expect(item("mark-unread")).toBeNull();
    expect(item("mark-read")).toBeNull();
  });

  it("투영이 이 채널을 싣지 않았으면 서지 않는다", () => {
    mountRow({ readState: null });
    rightClick();
    expect(item("mark-unread")).toBeNull();
  });

  it("최신 메시지를 첫 안 읽음으로 광고한다: 커서는 그대로, read_intent 는 싣지 않는다", async () => {
    mountRow({ readState: READ_ALL() });
    rightClick();
    clickItem("mark-unread");
    await flush();
    expect(updateReadState).toHaveBeenCalledTimes(1);
    const [ws, ch, cursor, options] = updateReadState.mock.calls[0] as [
      string,
      string,
      number,
      { readIntent?: string; markUnreadBeforeSeq?: number },
    ];
    expect([ws, ch, cursor]).toEqual([WS, CHANNEL_ID, 47]);
    expect(options.markUnreadBeforeSeq).toBe(47);
    // `explicit_open` 을 실으면 표시를 세운 같은 트랜잭션이 그 표시를 지운다
    // (advertiseReadState.ts 머리말 5번). 이 단정이 그 회귀를 잡는다.
    expect(options.readIntent).toBeUndefined();
    // 성공하면 메뉴가 닫힌다.
    expect(menu()).toBeNull();
  });

  it("커서가 최신보다 뒤처져 있으면 안 읽음이 있는 것이라 이 항목이 서지 않는다", () => {
    mountRow({ readState: readStateFixture({ lastReadSeq: 40, latestSeq: 47, unreadCount: 7 }) });
    rightClick();
    expect(item("mark-unread")).toBeNull();
  });

  it("왕복 중에는 낱말과 aria-busy 가 말하고, 잠그지 않는다", async () => {
    updateReadState.mockReturnValue(new Promise(() => undefined));
    mountRow({ readState: READ_ALL() });
    rightClick();
    clickItem("mark-unread");
    await flush();
    const busy = item("mark-unread");
    expect(busy?.getAttribute("aria-busy")).toBe("true");
    expect(busy?.textContent?.trim()).toBe(koCopy(CHANNEL_MARK_UNREAD_BUSY_KEY));
    expect(busy?.hasAttribute("data-disabled")).toBe(false);
    // 같은 항목을 다시 눌러도 두 번째 PUT 은 나가지 않는다.
    clickItem("mark-unread");
    await flush();
    expect(updateReadState).toHaveBeenCalledTimes(1);
  });

  it("실패는 메뉴를 열어 둔 채 그 자리에서 말한다", async () => {
    updateReadState.mockRejectedValue(new Error("nope"));
    mountRow({ readState: READ_ALL() });
    rightClick();
    clickItem("mark-unread");
    await flush();
    expect(menu()).not.toBeNull();
    const banner = document.querySelector('[data-testid="channel-row-action-error"]');
    expect(banner?.textContent).toContain(koCopy(CHANNEL_MARK_UNREAD_FAILURE_KEY));
  });
});

// =============================================================================
// DM 닫기 (#3963)
// =============================================================================

describe("DM 닫기 (#3963)", () => {
  const dmChannel = () => channelFixture({ kind: "dm", name: undefined });

  it("DM 이고 닫을 손이 있을 때만 선다", () => {
    mountRow({ channel: dmChannel(), title: "이도현", onCloseDm: () => undefined });
    rightClick();
    expect(item("close-dm")?.textContent?.trim()).toBe(koCopy(DM_CLOSE_KEY));
  });

  it("손이 없으면 서지 않는다", () => {
    mountRow({ channel: dmChannel(), title: "이도현" });
    rightClick();
    expect(item("close-dm")).toBeNull();
  });

  it("채널 행에는 손을 줘도 서지 않는다 — 채널을 치우는 문은 나가기다", () => {
    mountRow({ onCloseDm: () => undefined });
    rightClick();
    expect(item("close-dm")).toBeNull();
  });

  it("고르면 닫는 손이 한 번 불리고 메뉴가 닫힌다. 서버는 부르지 않는다", async () => {
    const closed = vi.fn();
    mountRow({ channel: dmChannel(), title: "이도현", onCloseDm: closed });
    rightClick();
    clickItem("close-dm");
    await flush();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
    // 대화 삭제도 나가기도 아니다: 어느 서버 표면도 부르지 않는다.
    expect(removeChannelMember).not.toHaveBeenCalled();
    expect(leaveChannel).not.toHaveBeenCalled();
    expect(setChannelNotificationPref).not.toHaveBeenCalled();
    expect(updateReadState).not.toHaveBeenCalled();
  });

  it("확인 단계가 없고 빨강이 아니다 — 되돌릴 것이 없다", async () => {
    mountRow({ channel: dmChannel(), title: "이도현", onCloseDm: () => undefined });
    rightClick();
    expect(item("close-dm")?.className).not.toContain("text-danger");
    clickItem("close-dm");
    await flush();
    expect(document.querySelector('[data-testid="channel-row-leave-confirm"]')).toBeNull();
  });

  it("키보드: 항목까지 걸어 Enter 로 닫는다", async () => {
    const closed = vi.fn();
    mountRow({
      channel: dmChannel(),
      title: "이도현",
      readState: readStateFixture(),
      onCloseDm: closed,
    });
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    await flush();
    // 복사 셋 · 읽음 처리 · 알림 · 닫기: 여섯 번째 항목이다.
    for (let step = 0; step < 5; step += 1) {
      pressKey(document.activeElement, "ArrowDown");
      await flush();
    }
    expect(document.activeElement).toBe(item("close-dm"));
    pressKey(document.activeElement, "Enter");
    await flush();
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

// =============================================================================
// 열린 길 표식 (data-open-via, #3963 design-review R1 N1)
// =============================================================================

describe("열린 길 표식: 열림 윤곽이 누가 열었는가를 읽는다 (#3963)", () => {
  it("우클릭으로 열면 pointer, 닫히면 속성이 없다", async () => {
    mountRow();
    expect(trigger().hasAttribute("data-open-via")).toBe(false);
    rightClick();
    expect(trigger().getAttribute("data-open-via")).toBe("pointer");
    pressKey(document.activeElement, "Escape");
    await flush();
    expect(trigger().hasAttribute("data-open-via")).toBe(false);
  });

  it("Shift+F10 과 메뉴 키로 열면 keyboard", async () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    expect(trigger().getAttribute("data-open-via")).toBe("keyboard");
    pressKey(document.activeElement, "Escape");
    await flush();
    pressKey(link, "ContextMenu");
    expect(trigger().getAttribute("data-open-via")).toBe("keyboard");
  });

  it("포인터로 연 메뉴 안에서 방향키를 눌러도 pointer 로 남는다", async () => {
    // 전역 모달리티 스탬프를 읽던 첫 판은 이 순간 윤곽이 되살아났다(첫 방향키가 스탬프를 keyboard 로 올린다).
    mountRow();
    rightClick();
    await flush();
    document.documentElement.setAttribute("data-focus-modality", "keyboard");
    pressKey(document.activeElement, "ArrowDown");
    await flush();
    expect(trigger().getAttribute("data-open-via")).toBe("pointer");
    document.documentElement.removeAttribute("data-focus-modality");
  });

  it("마우스를 쓰던 사람(스탬프 pointer)이 Shift+F10 으로 열어도 keyboard 다", () => {
    // F10 은 스탬프를 올리는 키가 아니다. 스탬프를 읽던 첫 판은 이 경우 키보드로 연 메뉴의 표식을 잃었다.
    mountRow();
    document.documentElement.setAttribute("data-focus-modality", "pointer");
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    expect(trigger().getAttribute("data-open-via")).toBe("keyboard");
    document.documentElement.removeAttribute("data-focus-modality");
  });

  it("열 때마다 새로 적는다: 키보드로 열었다 닫은 뒤 우클릭하면 pointer", async () => {
    mountRow();
    const link = row();
    act(() => link.focus());
    pressKey(link, "F10", { shiftKey: true });
    expect(trigger().getAttribute("data-open-via")).toBe("keyboard");
    pressKey(document.activeElement, "Escape");
    await flush();
    rightClick();
    expect(trigger().getAttribute("data-open-via")).toBe("pointer");
  });
});
