// @vitest-environment jsdom

import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import {
  BROWSER_EMPTY_HEADLINE,
  BROWSER_GUEST_READONLY,
  BROWSER_LOAD_ERROR,
  BROWSER_NOT_CURRENT,
  BROWSER_OPEN_ITEM_GONE,
  BROWSER_PAUSED_NOTICE,
  EDIT_NOTICE,
  FORGET_DESCRIPTION,
  ITEM_CONFLICT_MESSAGE,
  ITEM_EDIT_REFUSED_MESSAGE,
  ITEM_FORBIDDEN_MESSAGE,
} from "@momo/core/features/memory/browser";
import { MemoryBrowserRoute } from "./MemoryBrowserRoute";
import {
  AGENT,
  CH,
  ITEM,
  JIHOON,
  MSG_A,
  ME,
  WS,
  byTestId,
  click,
  flush,
  waitUntil,
  item,
  mount,
  settings,
  type as typeInto,
  unmount,
} from "./memoryTestKit";

const listMemoryItems = vi.hoisted(() => vi.fn());
const getMemoryItem = vi.hoisted(() => vi.fn());
const getMemoryItemEvents = vi.hoisted(() => vi.fn());
const editMemoryItem = vi.hoisted(() => vi.fn());
const forgetMemoryItem = vi.hoisted(() => vi.fn());
const getMemorySettings = vi.hoisted(() => vi.fn());
const readChannelMemoryTopicsPage = vi.hoisted(() => vi.fn());
const readWorkspaceMemoryTopicsPage = vi.hoisted(() => vi.fn());
const listChannels = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/memory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/api")>();
  return {
    ...actual,
    listMemoryItems: (...a: unknown[]) => listMemoryItems(...a) as unknown,
    getMemoryItem: (...a: unknown[]) => getMemoryItem(...a) as unknown,
    getMemoryItemEvents: (...a: unknown[]) => getMemoryItemEvents(...a) as unknown,
    editMemoryItem: (...a: unknown[]) => editMemoryItem(...a) as unknown,
    forgetMemoryItem: (...a: unknown[]) => forgetMemoryItem(...a) as unknown,
    getMemorySettings: (...a: unknown[]) => getMemorySettings(...a) as unknown,
    readChannelMemoryTopicsPage: (...a: unknown[]) => readChannelMemoryTopicsPage(...a) as unknown,
    readWorkspaceMemoryTopicsPage: (...a: unknown[]) => readWorkspaceMemoryTopicsPage(...a) as unknown,
  };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, listChannels: (...a: unknown[]) => listChannels(...a) as unknown };
});

const EVIDENCE = [{ messageId: MSG_A, channelId: CH, seq: 41 }];
const OLDER = "00000000-0000-7000-8000-000000000702";
const NEWER = "00000000-0000-7000-8000-000000000703";

beforeEach(() => {
  listMemoryItems.mockReset().mockResolvedValue({ items: [item()] });
  getMemoryItem.mockReset().mockResolvedValue({ item: item(), evidence: EVIDENCE });
  getMemoryItemEvents.mockReset().mockResolvedValue([
    { id: "e1", action: "created", detail: {}, createdAtMs: 1_800_000_000_000 },
    { id: "e2", action: "mystery_action", actorMemberId: JIHOON, detail: {}, createdAtMs: 1_800_000_100_000 },
  ]);
  editMemoryItem.mockReset().mockResolvedValue({
    item: item({ id: NEWER, origin: "curated", body: "큐 크기를 두 배로 늘려요.", editedByMemberId: ME, editedAtMs: 1_800_000_200_000 }),
    evidence: EVIDENCE,
    supersededId: ITEM,
  });
  forgetMemoryItem.mockReset().mockResolvedValue(1);
  getMemorySettings.mockReset().mockResolvedValue(settings());
  readChannelMemoryTopicsPage.mockReset().mockRejectedValue(new ApiError(404, "off"));
  readWorkspaceMemoryTopicsPage.mockReset().mockRejectedValue(new ApiError(404, "off"));
  listChannels.mockReset().mockResolvedValue([
    { id: CH, workspaceId: WS, kind: "public", name: "결제-개발", muted: false },
  ]);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

async function render(
  options: { role?: "member" | "guest" | "admin"; route?: string; mobile?: boolean } = {}
) {
  const view = mount(<LocaleProvider locale={await koreanLocale()}><MemoryBrowserRoute /></LocaleProvider>, {
    role: options.role ?? "member",
    route: options.route ?? "/memory",
    mobile: options.mobile === true,
  });
  for (let i = 0; i < 6; i += 1) await flush();
  return view;
}

const has = (host: HTMLElement, id: string) => () => byTestId(host, id) !== null;
const rowsCount = (host: HTMLElement, n: number) => () =>
  host.querySelectorAll('[data-testid="memory-browser-row"]').length === n;
const rows = (host: HTMLElement) =>
  host.querySelectorAll('[data-testid="memory-browser-row"]');

describe("기억 브라우저: 목록", () => {
  it("항목을 종류·채널·날짜와 함께 나열하고 아무것도 고르지 않았으면 안내한다", async () => {
    const { host } = await render();
    expect(rows(host)).toHaveLength(1);
    expect(rows(host)[0]?.textContent).toContain("결정");
    expect(rows(host)[0]?.textContent).toContain("# 결제-개발");
    expect(byTestId(host, "memory-browser-pick")).not.toBeNull();
    expect(listMemoryItems).toHaveBeenCalledWith(WS, expect.objectContaining({ status: "active" }));
  });

  it("창이 넓어도 이 자리가 좁으면 한 칸이다: 목록만 보이고, 고르면 상세와 「뒤로」가 선다(#8091)", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 639 } as DOMRect);
    const { host } = await render();
    expect(rows(host)).toHaveLength(1);
    expect(byTestId(host, "memory-browser-detail-pane")).toBeNull();
    unmount();
    const picked = await render({ route: "/memory?item=" + ITEM });
    expect(byTestId(picked.host, "memory-browser-list-pane")).toBeNull();
    expect(byTestId(picked.host, "memory-browser-back")).not.toBeNull();
    unmount();
    width.mockReturnValue({ width: 640 } as DOMRect);
    const wide = await render({ route: "/memory?item=" + ITEM });
    expect(byTestId(wide.host, "memory-browser-list-pane")).not.toBeNull();
    expect(byTestId(wide.host, "memory-browser-back")).toBeNull();
    width.mockRestore();
  });

  it("고른 필터와 검색어를 서버 질의로 옮기고, 검색 중에는 상태 필터를 잠근다", async () => {
    const { host } = await render({ route: "/memory?kind=fact&channel=" + CH });
    expect(listMemoryItems).toHaveBeenLastCalledWith(
      WS,
      expect.objectContaining({ kind: "fact", channelId: CH, status: "active" })
    );
    typeInto(byTestId<HTMLInputElement>(host, "memory-browser-search"), "재시도 큐");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await waitUntil(
      () =>
        listMemoryItems.mock.lastCall?.[1] !== undefined &&
        (listMemoryItems.mock.lastCall[1] as { q?: string }).q === "재시도 큐",
      "search query sent to the server"
    );
    expect(listMemoryItems).toHaveBeenLastCalledWith(
      WS,
      expect.objectContaining({ q: "재시도 큐" })
    );
    await waitUntil(() => byTestId<HTMLSelectElement>(host, "memory-browser-filter-status")?.disabled === true, "status filter locked");
    expect(byTestId<HTMLSelectElement>(host, "memory-browser-filter-status")?.disabled).toBe(true);
    expect(byTestId(host, "memory-browser-search-note")).not.toBeNull();
  });

  it("다음 쪽이 있으면 더 보기를 주고 커서로 이어 읽는다", async () => {
    listMemoryItems
      .mockResolvedValueOnce({ items: [item()], nextCursor: "c1" })
      .mockResolvedValueOnce({ items: [item({ id: OLDER, body: "배포는 목요일 오전이에요." })] });
    const { host } = await render();
    click(byTestId(host, "memory-browser-more"));
    await waitUntil(rowsCount(host, 2), "second page rendered");
    expect(listMemoryItems).toHaveBeenLastCalledWith(WS, expect.objectContaining({ cursor: "c1" }));
    expect(rows(host)).toHaveLength(2);
    expect(byTestId(host, "memory-browser-more")).toBeNull();
  });

  it("비어 있으면 안내하고, 필터 때문에 비면 필터를 지우게 한다", async () => {
    listMemoryItems.mockResolvedValue({ items: [] });
    const first = await render();
    await waitUntil(has(first.host, "memory-browser-empty"), "empty state");
    expect(byTestId(first.host, "memory-browser-empty")?.textContent).toContain(BROWSER_EMPTY_HEADLINE);
    unmount();
    const second = await render({ route: "/memory?kind=fact" });
    await waitUntil(has(second.host, "memory-browser-no-match"), "no-match state");
    expect(byTestId(second.host, "memory-browser-no-match")).not.toBeNull();
    expect(byTestId(second.host, "memory-browser-empty")).toBeNull();
  });

  it("읽기에 실패하면 이유와 다시 시도를 준다. 서버에 경로가 없으면(404) 시도 버튼이 없다", async () => {
    listMemoryItems.mockRejectedValue(new ApiError(500, "x"));
    const first = await render();
    await waitUntil(has(first.host, "memory-browser-error"), "load error");
    expect(byTestId(first.host, "memory-browser-error")?.textContent).toContain(BROWSER_LOAD_ERROR);
    expect(first.host.textContent).toContain("다시 시도");
    unmount();
    listMemoryItems.mockRejectedValue(new ApiError(404, "x"));
    const second = await render();
    await waitUntil(
      () => second.host.textContent?.includes("이 서버는 아직 팀 기억을 지원하지 않아요.") === true,
      "unsupported-server message"
    );
    expect(second.host.textContent).toContain("이 서버는 아직 팀 기억을 지원하지 않아요.");
    expect(second.host.textContent).not.toContain("다시 시도");
  });

  it("비어 있을 때는 고르라는 안내를 내지 않는다", async () => {
    listMemoryItems.mockResolvedValue({ items: [] });
    const { host } = await render();
    await waitUntil(has(host, "memory-browser-empty"), "empty state");
    expect(byTestId(host, "memory-browser-pick")).toBeNull();
  });

  it("폰에서 항목을 고르면 캐럿이 상세로 간다", async () => {
    const { host } = await render({ mobile: true });
    await waitUntil(rowsCount(host, 1), "list rows rendered");
    click(rows(host)[0] ?? null);
    await waitUntil(has(host, "memory-detail"), "detail opened");
    await waitUntil(
      () => document.activeElement === byTestId(host, "memory-detail-body"),
      "focus moved to detail body"
    );
    expect(byTestId(host, "memory-detail")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId(host, "memory-detail-body"));
  });

  it("내 일시정지가 켜져 있으면 알리고 기억 설정 하위 화면으로 보낸다", async () => {
    getMemorySettings.mockResolvedValue(settings({ me: { paused: true } }));
    const { host } = await render();
    await waitUntil(has(host, "memory-browser-paused"), "paused notice");
    expect(byTestId(host, "memory-browser-paused")?.textContent).toContain(BROWSER_PAUSED_NOTICE);
    expect(
      byTestId(host, "memory-browser-paused")?.querySelector("a")?.getAttribute("href")
    ).toBe("/memory/settings");
    expect(byTestId(host, "memory-browser-settings")?.getAttribute("href")).toBe("/memory/settings");
  });
});

describe("기억 브라우저: 상세", () => {
  it("근거 역링크·출처·이력(모르는 사건은 일반 문장)을 보인다", async () => {
    const { host } = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(
      () => host.querySelectorAll('[data-testid="memory-detail-event"]').length === 2 && has(host, "memory-detail-evidence-link")(),
      "detail, evidence and history loaded"
    );
    expect(byTestId(host, "memory-detail-body")?.textContent).toContain("두 배로");
    expect(byTestId(host, "memory-detail-origin")?.textContent).toBe("사람이 확인했어요");
    const link = byTestId(host, "memory-detail-evidence-link");
    expect(link?.getAttribute("href")).toContain(MSG_A);
    const events = host.querySelectorAll('[data-testid="memory-detail-event"]');
    expect(events).toHaveLength(2);
    expect(events[0]?.textContent).toContain("만들어졌어요");
    expect(events[1]?.textContent).toContain("기록이 남았어요");
    expect(events[1]?.textContent).toContain("박지훈");
    expect(events[1]?.textContent).not.toContain("mystery_action");
  });

  it("고친 항목은 누가 언제 고쳤는지 보인다", async () => {
    getMemoryItem.mockResolvedValue({
      item: item({ origin: "curated", editedByMemberId: JIHOON, editedAtMs: 1_800_000_200_000, supersedesId: OLDER }),
      evidence: EVIDENCE,
    });
    const { host } = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(has(host, "memory-detail-open-older"), "edited detail loaded");
    expect(byTestId(host, "memory-detail-edited-by")?.textContent).toContain("고친 사람 박지훈");
    expect(byTestId(host, "memory-detail-open-older")).not.toBeNull();
  });

  it("없는 기억(404)은 없거나 볼 수 없다고만 말한다", async () => {
    getMemoryItem.mockRejectedValue(new ApiError(404, "x"));
    const { host } = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(has(host, "memory-detail-gone"), "gone notice");
    expect(byTestId(host, "memory-detail-gone")?.textContent).toContain(BROWSER_OPEN_ITEM_GONE);
    expect(byTestId(host, "memory-detail-gone")?.textContent).not.toMatch(/권한/);
  });

  it("폰 폭에서는 상세만 보이고 목록으로 돌아갈 수 있다", async () => {
    const { host } = await render({ route: `/memory?item=${ITEM}`, mobile: true });
    await waitUntil(has(host, "memory-detail"), "detail loaded");
    expect(byTestId(host, "memory-browser-list-pane")).toBeNull();
    click(byTestId(host, "memory-browser-back"));
    await waitUntil(has(host, "memory-browser-list-pane"), "list pane back");
    expect(byTestId(host, "memory-browser-list-pane")).not.toBeNull();
    expect(byTestId(host, "memory-detail")).toBeNull();
  });
});

describe("기억 브라우저: 오프라인", () => {
  it("연결이 끊기면 알리고, 상세의 고치기·잊기는 이유와 함께 잠근다", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { host } = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(
      () => has(host, "memory-browser-offline")() && has(host, "memory-detail-reason")() && rowsCount(host, 1)(),
      "offline view loaded"
    );
    expect(byTestId(host, "memory-browser-offline")?.textContent).toContain("연결이 끊겨 있어요");
    // 캐시된 목록은 계속 보인다.
    expect(rows(host)).toHaveLength(1);
    expect(byTestId(host, "memory-detail-edit")).toBeNull();
    expect(byTestId(host, "memory-detail-reason")?.textContent).toContain("오프라인이라 지금은 바꿀 수 없어요.");
    unmount();
    const english = mount(<MemoryBrowserRoute />, { route: `/memory?item=${ITEM}` });
    await waitUntil(has(english.host, "memory-detail-reason"), "English offline reason");
    expect(byTestId(english.host, "memory-detail-reason")?.textContent).toContain("You're offline, so you can't change this right now.");
    vi.restoreAllMocks();
  });
});

describe("기억 브라우저: 게스트·지난 버전", () => {
  it("게스트은 읽기만 한다. 고치기·잊기 버튼이 없고 이유를 듣는다", async () => {
    const { host } = await render({ role: "guest", route: `/memory?item=${ITEM}` });
    await waitUntil(has(host, "memory-detail-reason"), "guest detail loaded");
    expect(byTestId(host, "memory-detail")).not.toBeNull();
    expect(byTestId(host, "memory-detail-edit")).toBeNull();
    expect(byTestId(host, "memory-detail-forget")).toBeNull();
    expect(byTestId(host, "memory-detail-reason")?.textContent).toBe(BROWSER_GUEST_READONLY);
  });

  it("지난 버전은 고치거나 잊을 수 없고, 최신 버전으로 가는 길을 준다", async () => {
    getMemoryItem.mockResolvedValue({
      item: item({ retiredAtMs: 1_800_000_300_000, retiredReason: "edited", supersededById: NEWER }),
      evidence: EVIDENCE,
    });
    const { host } = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(has(host, "memory-detail-open-newer"), "old version loaded");
    expect(byTestId(host, "memory-detail-edit")).toBeNull();
    expect(byTestId(host, "memory-detail-forget")).toBeNull();
    expect(byTestId(host, "memory-detail-reason")?.textContent).toBe(BROWSER_NOT_CURRENT);
    expect(byTestId(host, "memory-detail-open-newer")).not.toBeNull();
  });
});

// 필터·종류 칸은 앱이 그린 listbox 다(#4127): 단추를 눌러 열고 항목을 눌러 고른다.
const optionEls = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
function pickFrom(host: HTMLElement, testId: string, value: string): void {
  const trigger = byTestId(host, testId);
  if (!trigger) throw new Error(`combobox missing: ${testId}`);
  if (!document.querySelector('[role="listbox"]')) {
    act(() => {
      trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }
  const option = optionEls().find((o) => o.dataset.value === value);
  if (!option) throw new Error(`option missing: ${value}`);
  act(() => {
    option.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("기억 브라우저: 필터 칸(ListboxSelect)", () => {
  it("채널·종류·상태 칸이 라벨 이름의 combobox 이고, 고르면 서버 질의가 바뀐다", async () => {
    const { host } = await render();
    for (const [id, label] of [
      ["memory-browser-filter-channel", "채널"],
      ["memory-browser-filter-kind", "종류"],
      ["memory-browser-filter-status", "상태"],
    ] as const) {
      const trigger = byTestId(host, id);
      expect(trigger?.getAttribute("role")).toBe("combobox");
      expect(trigger?.getAttribute("aria-label")).toBe(label);
      expect(trigger?.tagName).toBe("BUTTON");
    }
    pickFrom(host, "memory-browser-filter-kind", "fact");
    await waitUntil(
      () => (listMemoryItems.mock.lastCall?.[1] as { kind?: string } | undefined)?.kind === "fact",
      "kind filter sent to the server"
    );
    pickFrom(host, "memory-browser-filter-channel", CH);
    await waitUntil(
      () => (listMemoryItems.mock.lastCall?.[1] as { channelId?: string } | undefined)?.channelId === CH,
      "channel filter sent to the server"
    );
    pickFrom(host, "memory-browser-filter-status", "history");
    await waitUntil(
      () => (listMemoryItems.mock.lastCall?.[1] as { status?: string } | undefined)?.status === "history",
      "status filter sent to the server"
    );
    // 「모두」 항목을 고르면 필터가 풀린다.
    pickFrom(host, "memory-browser-filter-kind", "");
    await waitUntil(
      () => (listMemoryItems.mock.lastCall?.[1] as { kind?: string } | undefined)?.kind === undefined,
      "kind filter cleared"
    );
  });
});

describe("기억 브라우저: 고치기", () => {
  async function openEditor() {
    const view = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(has(view.host, "memory-detail-edit"), "detail loaded");
    click(byTestId(view.host, "memory-detail-edit"));
    await waitUntil(has(view.host, "memory-edit-form"), "editor opened");
    return view;
  }

  it("고치기 전에 이력이 남는다는 안내와 잊기 안내를 보인다", async () => {
    const { host } = await openEditor();
    expect(byTestId(host, "memory-edit-notice")?.textContent).toBe(EDIT_NOTICE);
    expect(EDIT_NOTICE).toContain("이력에 남아요");
    expect(EDIT_NOTICE).toContain("「잊기」");
  });

  it("바뀐 게 없거나 비어 있으면 서버에 보내지 않고 이유를 말한다", async () => {
    const { host } = await openEditor();
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(has(host, "memory-edit-problem"), "unchanged problem shown");
    expect(byTestId(host, "memory-edit-problem")?.textContent).toBe("바뀐 내용이 없어요.");
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "   ");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(
      () => byTestId(host, "memory-edit-problem")?.textContent === "내용을 적어 주세요.",
      "empty problem shown"
    );
    expect(byTestId(host, "memory-edit-problem")?.textContent).toBe("내용을 적어 주세요.");
    expect(editMemoryItem).not.toHaveBeenCalled();
  });

  it("종류 칸은 combobox 이고, 종류를 바꿔 저장하면 kind 가 요청에 실린다", async () => {
    const { host } = await openEditor();
    const trigger = byTestId(host, "memory-edit-kind");
    expect(trigger?.getAttribute("role")).toBe("combobox");
    expect(trigger?.getAttribute("aria-label")).toBe("종류");
    pickFrom(host, "memory-edit-kind", "fact");
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "큐 크기를 두 배로 늘려요.");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(() => editMemoryItem.mock.calls.length > 0, "edit sent");
    expect(editMemoryItem).toHaveBeenCalledWith(WS, ITEM, { body: "큐 크기를 두 배로 늘려요.", kind: "fact" });
  });

  it("저장하면 새 버전으로 옮겨 가고 이력이 남았다고 알린다", async () => {
    const { host } = await openEditor();
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "큐 크기를 두 배로 늘려요.");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(
      () => byTestId(host, "memory-browser-notice")?.textContent?.includes("이력에 남았") === true && byTestId(host, "memory-edit-form") === null,
      "save notice shown and editor closed"
    );
    expect(editMemoryItem).toHaveBeenCalledWith(WS, ITEM, { body: "큐 크기를 두 배로 늘려요." });
    expect(byTestId(host, "memory-browser-notice")?.textContent).toContain("이력에 남았");
    expect(byTestId(host, "memory-edit-form")).toBeNull();
  });

  it("422는 바뀐 게 없는 경우와 숨은 항목이 있는 경우를 가르지 않고 한 문장으로 말한다", async () => {
    editMemoryItem.mockRejectedValue(new ApiError(422, "unchanged"));
    const { host } = await openEditor();
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "다른 문장이에요.");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(has(host, "memory-detail-write-error"), "write error shown");
    expect(byTestId(host, "memory-detail-write-error")?.textContent).toContain(
      ITEM_EDIT_REFUSED_MESSAGE
    );
  });

  it("403(채널 게스트)은 게스트 문장, 409는 다시 읽었다는 문장이다", async () => {
    editMemoryItem.mockRejectedValueOnce(new ApiError(403, "guest"));
    const { host } = await openEditor();
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "다른 문장이에요.");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(
      () => byTestId(host, "memory-detail-write-error")?.textContent?.includes(ITEM_FORBIDDEN_MESSAGE) === true,
      "forbidden message shown"
    );
    expect(byTestId(host, "memory-detail-write-error")?.textContent).toContain(ITEM_FORBIDDEN_MESSAGE);
    editMemoryItem.mockRejectedValueOnce(new ApiError(409, "stale"));
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(
      () => byTestId(host, "memory-detail-write-error")?.textContent?.includes(ITEM_CONFLICT_MESSAGE) === true,
      "conflict message shown"
    );
    expect(byTestId(host, "memory-detail-write-error")?.textContent).toContain(ITEM_CONFLICT_MESSAGE);
  });
});

describe("기억 브라우저: 잊기", () => {
  async function openForget() {
    const view = await render({ route: `/memory?item=${ITEM}` });
    await waitUntil(has(view.host, "memory-detail-forget"), "detail loaded");
    click(byTestId(view.host, "memory-detail-forget"));
    await waitUntil(() => dialog() !== null, "forget dialog opened");
    return view;
  }
  const dialog = () => document.body.querySelector('[data-testid="memory-forget-dialog"]');

  it("누르기만 해서는 지우지 않는다. 확인 창이 되돌릴 수 없다고 말하되 다시는 안 나온다고 약속하지 않는다", async () => {
    await openForget();
    expect(forgetMemoryItem).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(dialog()?.textContent).toContain(FORGET_DESCRIPTION);
    expect(dialog()?.textContent).toContain("되돌릴 수 없어요");
    expect(dialog()?.textContent).not.toMatch(/다시는|절대|영원히/);
  });

  it("취소하면 아무것도 지우지 않는다", async () => {
    await openForget();
    click(document.body.querySelector('[data-testid="memory-forget-cancel"]'));
    await waitUntil(() => dialog() === null, "forget dialog closed");
    expect(forgetMemoryItem).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("확인하면 지우고 목록으로 돌아가 알린다", async () => {
    const { host } = await openForget();
    click(document.body.querySelector('[data-testid="memory-forget-confirm"]'));
    await waitUntil(
      () => byTestId(host, "memory-browser-notice")?.textContent?.includes("잊었어요") === true && byTestId(host, "memory-detail") === null,
      "forgotten notice shown and detail closed"
    );
    expect(forgetMemoryItem).toHaveBeenCalledWith(WS, ITEM);
    expect(byTestId(host, "memory-detail")).toBeNull();
    expect(byTestId(host, "memory-browser-notice")?.textContent).toContain("잊었어요");
  });

  it("지우기에 실패하면 창을 닫고 이유를 남긴다 (403은 게스트 문장)", async () => {
    forgetMemoryItem.mockRejectedValue(new ApiError(403, "guest"));
    const { host } = await openForget();
    click(document.body.querySelector('[data-testid="memory-forget-confirm"]'));
    await waitUntil(
      () => dialog() === null && has(host, "memory-detail-write-error")(),
      "dialog closed and error shown"
    );
    expect(dialog()).toBeNull();
    expect(byTestId(host, "memory-detail-write-error")?.textContent).toContain(ITEM_FORBIDDEN_MESSAGE);
    expect(byTestId(host, "memory-detail")).not.toBeNull();
  });

  it("에이전트나 목록에 없는 id로 열어도 화면이 죽지 않는다", async () => {
    getMemoryItem.mockRejectedValue(new ApiError(404, "x"));
    const { host } = await render({ route: `/memory?item=${AGENT}` });
    await waitUntil(has(host, "memory-detail-gone"), "gone notice");
    expect(byTestId(host, "memory-detail-gone")).not.toBeNull();
  });
});

it.each([
  ["empty", "/memory", "No memories yet."],
  ["no-match", "/memory?q=query", "Clear filters"],
  ["error", "/memory", "Couldn’t load memories."],
  ["row", "/memory", "Edited by Unknown member"],
])("English memory list: %s", async (state, route, expected) => {
  listChannels.mockResolvedValue([]);
  if (state === "error") listMemoryItems.mockRejectedValue(new Error("offline"));
  else listMemoryItems.mockResolvedValue({
    items: state === "row" ? [item({ body: "Notes", editedByMemberId: "missing" })] : [],
  });
  const locale = await koreanLocale();
  await locale.setPreference("en-US");
  const { host } = mount(<LocaleProvider locale={locale}><MemoryBrowserRoute /></LocaleProvider>, { route });
  await waitUntil(has(host, `memory-browser-${state}`), state);
  expect(host.textContent).toContain(expected);
  expect(host.innerHTML).not.toMatch(/\p{Script=Hangul}/u);
});


// #7174: the item detail in English carries no Hangul in any state it can stand in (text and attributes,
// dialogs included). Server content is ASCII so the check sees only what the app writes. History rows are
// plain ledger events; consolidation rows and their undo come from the core timeline model (a later pass).
describe("English memory detail (#7174)", () => {
  const MANY = Array.from({ length: 6 }, (_, index) => ({
    messageId: `00000000-0000-7000-8000-00000000${String(900 + index)}`,
    channelId: CH,
    seq: index + 1,
  }));
  async function renderEn() {
    listChannels.mockResolvedValue([{ id: CH, workspaceId: WS, kind: "public", name: "billing-dev", muted: false }]);
    listMemoryItems.mockResolvedValue({ items: [item({ body: "Queue doubled" })] });
    getMemoryItemEvents.mockResolvedValue([
      { id: "e1", action: "created", detail: {}, createdAtMs: 1_800_000_000_000 },
      { id: "e2", action: "edited", actorMemberId: "missing", detail: {}, createdAtMs: 1_800_000_050_000 },
      { id: "e3", action: "served", detail: {}, createdAtMs: 1_800_000_060_000 },
      { id: "e4", action: "mystery_action", detail: {}, createdAtMs: 1_800_000_100_000 },
    ]);
    const locale = await koreanLocale();
    await locale.setPreference("en-US");
    const view = mount(<LocaleProvider locale={locale}><MemoryBrowserRoute /></LocaleProvider>, {
      route: `/memory?item=${ITEM}`,
    });
    for (let i = 0; i < 6; i += 1) await flush();
    return view;
  }
  const noHangul = () => expect(document.body.innerHTML).not.toMatch(/\p{Script=Hangul}/u);

  it("ready, edit form and its problems, forget dialog", async () => {
    getMemoryItem.mockResolvedValue({
      item: item({ body: "Queue doubled", origin: "curated", editedByMemberId: "missing", editedAtMs: 1_800_000_100_000, supersedesId: OLDER }),
      evidence: MANY,
    });
    const { host } = await renderEn();
    await waitUntil(has(host, "memory-detail-edit"), "detail loaded");
    const detail = byTestId(host, "memory-detail");
    expect(detail?.getAttribute("aria-label")).toBe("Memory details");
    expect(byTestId(host, "memory-detail-origin")?.textContent).toBe("Rewritten by a person");
    expect(byTestId(host, "memory-detail-edited-by")?.textContent).toMatch(/^Edited by Unknown member · /);
    expect(detail?.textContent).toMatch(/Recorded .+ · 2 sources/);
    expect(byTestId(host, "memory-detail-evidence-more")?.textContent).toBe("Show 2 more sources");
    expect(byTestId(host, "memory-detail-open-older")?.textContent).toBe("View previous version");
    await waitUntil(has(host, "memory-detail-events"), "history rows");
    expect([...host.querySelectorAll('[data-testid="memory-detail-event"] > span:first-child')].map((el) => el.textContent))
      .toEqual(["Created", "Rewritten", "Included in an agent’s answer", "Recorded"]);
    noHangul();
    click(byTestId(host, "memory-detail-edit"));
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "   ");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(has(host, "memory-edit-problem"), "problem shown");
    expect(byTestId(host, "memory-edit-problem")?.textContent).toBe("Enter some text.");
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "Queue doubled");
    click(byTestId(host, "memory-edit-save"));
    expect(byTestId(host, "memory-edit-problem")?.textContent).toBe("Nothing has changed.");
    noHangul();
    click(byTestId(host, "memory-edit-cancel"));
    click(byTestId(host, "memory-detail-forget"));
    await waitUntil(() => document.body.querySelector('[data-testid="memory-forget-dialog"]') !== null, "forget dialog");
    expect(document.body.querySelector('[data-testid="memory-forget-dialog"]')?.textContent).toContain("Forget this memory?");
    noHangul();
  });

  it("write error", async () => {
    getMemoryItem.mockResolvedValue({ item: item({ body: "Queue doubled" }), evidence: [] });
    editMemoryItem.mockRejectedValueOnce(new ApiError(409, "stale"));
    const { host } = await renderEn();
    await waitUntil(has(host, "memory-detail-edit"), "detail loaded");
    expect(byTestId(host, "memory-detail-evidence-empty")?.textContent).toBe("No source messages are linked.");
    click(byTestId(host, "memory-detail-edit"));
    typeInto(byTestId<HTMLTextAreaElement>(host, "memory-edit-field"), "Queue tripled");
    click(byTestId(host, "memory-edit-save"));
    await waitUntil(has(host, "memory-detail-write-error"), "write error");
    expect(byTestId(host, "memory-detail-write-error")?.textContent).toContain("A newer version was made");
    noHangul();
  });

  it.each<[string, () => void, string]>([
    ["memory-detail-gone", () => getMemoryItem.mockRejectedValue(new ApiError(404, "x")), "This memory doesn’t exist or you can’t access it."],
    ["memory-detail-error", () => getMemoryItem.mockRejectedValue(new ApiError(500, "x")), "Couldn’t load memories."],
    ["memory-detail-reason", () => getMemoryItem.mockResolvedValue({ item: item({ body: "Queue doubled", supersededById: NEWER }), evidence: [] }), "This is a previous version"],
  ])("%s", async (testId, arrange, expected) => {
    arrange();
    const { host } = await renderEn();
    await waitUntil(has(host, testId), testId);
    expect(byTestId(host, testId)?.textContent).toContain(expected);
    noHangul();
  });
});
