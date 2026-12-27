// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MessageEditor } from "./MessageEditor";
import { MessageRow } from "./MessageRow";

// 오른쪽 단추 메뉴의 「고치기」 뒤에 글이 쳐지고(닫히는 메뉴가 초점을 가져가지 않는다), 고치는 칸은 통째로 보인다 (#8126). 두 엔진의 실제 눌림은 캡처로
// 재고, 여기서는 메뉴가 닫히는 움직임 동안 남아 있는 것까지 흉내 낸다.

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const directory = makeDirectory([{ id: ME, workspaceId: WS, kind: "human", status: "active", displayName: "정하윤", handle: "hayun", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }] as unknown as RosterMember[]);
const message: Message = { id: "0199aa11-2222-7000-8000-0000000000e1", channelId: CH, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "text", body: "회의는 3시예요", state: "sent", createdAtMs: 1 };
const actions = { myMemberId: ME, chips: [], pinned: false, onToggleReaction: async () => undefined, onTogglePin: async () => undefined, onEditMessage: async () => undefined, onDeleteMessage: async () => undefined };

let ko: AppLocale;
let grow: (() => void)[] = [];
const scrolled = vi.fn();
beforeAll(async () => {
  ko = await koreanLocale();
  HTMLElement.prototype.hasPointerCapture = () => false;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
});
beforeEach(() => {
  grow = [];
  scrolled.mockReset();
  HTMLElement.prototype.scrollIntoView = scrolled;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { grow.push(cb); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // 메뉴는 열릴 때와 닫힐 때 다른 움직임을 돈다. jsdom에는 없어서 닫히는 판이 그 자리에서 사라진다.
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = real(el, pseudo);
    return el.getAttribute("role") !== "menu" ? style
      : new Proxy(style, { get: (from, key) => (key === "animationName" ? `menu-${el.getAttribute("data-state")}` : Reflect.get(from, key)) });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

describe("고치기의 초점과 자리 (#8126)", () => {
  it.each(["누름", "Enter"])("오른쪽 단추 메뉴의 「고치기」(%s) 뒤에도 초점은 고치는 칸에 남는다", async (how) => {
    const session = { session: { member: { id: ME, workspaceId: WS, kind: "human" } }, workspaceId: WS, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
    render(
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={new QueryClient()}>
          <SessionProvider value={session}>
            <OpenMemberProfileContext.Provider value={() => undefined}>
              <MessageRow message={message} directory={directory} startsGroup actions={actions} />
            </OpenMemberProfileContext.Provider>
          </SessionProvider>
        </QueryClientProvider>
      </LocaleProvider>
    );
    const row = screen.getByTestId("timeline-message");
    row.focus();
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    await settle();
    const menu = screen.getByTestId("message-context-menu");
    const item = screen.getByTestId("context-edit");
    act(() => item.focus());
    if (how === "Enter") fireEvent.keyDown(item, { key: "Enter" });
    else fireEvent.click(item);
    await settle();
    const input = screen.getByTestId("message-editor-input");
    // 닫히는 판은 아직 있고, 포인터가 항목을 떠나면 Radix가 판에 초점을 준다.
    expect(menu.isConnected).toBe(true);
    act(() => menu.focus());
    expect(document.activeElement).toBe(input);
    // 움직임이 끝나 판이 사라져도 그대로다.
    act(() => void menu.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "menu-closed" })));
    await settle();
    expect(menu.isConnected).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("고치는 칸은 서자마자, 그리고 줄이 늘 때마다 통째로 보이는 자리로 온다", () => {
    render(<MessageEditor initialBody="회의는 3시예요" pending={false} error={null} onSave={() => undefined} onCancel={() => undefined} />);
    scrolled.mockReset();
    act(() => grow.forEach((each) => each()));
    expect(scrolled.mock.contexts).toContain(screen.getByTestId("message-editor"));
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("칸이 자란 뒤 몇 프레임은 목록이 다시 옮긴 것을 되돌리고, 그 뒤로는 손대지 않는다", async () => {
    render(<MessageEditor initialBody="회의는 3시예요" pending={false} error={null} onSave={() => undefined} onCancel={() => undefined} />);
    act(() => grow.forEach((each) => each()));
    // 긴 대화의 가상 목록은 다음 프레임에 줄이 자란 만큼 도로 내린다.
    scrolled.mockReset();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    expect(scrolled.mock.contexts).toContain(screen.getByTestId("message-editor"));
    scrolled.mockReset();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(scrolled).not.toHaveBeenCalled();
  });
});
