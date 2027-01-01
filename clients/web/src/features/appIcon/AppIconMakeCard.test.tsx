// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { resetAttachmentPreviewsForTest } from "@/features/attachments/content";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { MessageRow } from "@/features/timeline/MessageRow";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { AttachmentList } from "@/features/timeline/lazyRowCards";
import { koreanLocale } from "@/testing/koLocale";
import { resetAppIconsForTest, wearAppIcon } from "./appIconStore";

// 대화의 카드 (#8158, ADR-0240 D5). 진짜 글 줄(`MessageRow`)에 서버가 적는 모양 그대로 넣는다. 서버와 맥 셸만 가짜다.
const api = vi.hoisted(() => ({ fetchAgentRunDetail: vi.fn(), fetchMessages: vi.fn(), openDirectMessage: vi.fn(), sendMessage: vi.fn(), fetchAttachmentContent: vi.fn() }));
vi.mock("@momo/core/lib/api", async (actual) => ({ ...await actual<object>(), ...api }));
const shell = vi.hoisted(() => ({ mac: true, worn: "night", before: "night", refuse: false }));
vi.mock("@/lib/tauri", async (actual) => ({ ...await actual<object>(), isMacDesktop: () => shell.mac }));
const wear = vi.hoisted(() => (icon: string) => {
  if (shell.refuse) return null;
  [shell.before, shell.worn] = [shell.worn, icon];
  return icon;
});
const bridge = vi.hoisted(() => ({ setAppIcon: vi.fn(), undoAppIcon: vi.fn(), addAppIcon: vi.fn() }));
vi.mock("@/lib/tauriAppIcon", () => ({ readAppIcon: async () => shell.worn, listMadeAppIcons: async () => [], ...bridge }));

const WS = "00000000-0000-7000-8000-000000000001", DM = "00000000-0000-7000-8000-0000000000d1", ME = "00000000-0000-7000-8000-0000000001ff", OTHER = "00000000-0000-7000-8000-0000000002ff";
const COMETTO = "00000000-0000-7000-8000-0000000000c1", HERMES = "00000000-0000-7000-8000-0000000000e1", RUN = "00000000-0000-7000-8000-0000000000b1";
const member = (id: string, displayName: string, kind: "agent" | "human") => ({ id, workspaceId: WS, kind, status: "active", displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [] }) as unknown as RosterMember;
const directory = makeDirectory([member(ME, "나", "human"), member(OTHER, "남", "human"), member(COMETTO, "코메토", "agent"), member(HERMES, "Hermes", "agent")]);
const PICTURES = [1, 2, 3, 4].map((n) => ({ id: `p${n}`, name: `app-icon-${n}.png`, mime: "image/png", sizeBytes: 4 }));
const card = (more: Partial<Message> = {}, forMemberId = ME): Message => ({
  id: "card-1", channelId: DM, seq: 4, hlcTs: 0, hlcCount: 0, authorMemberId: COMETTO, type: "text", state: "sent", createdAtMs: 7_000, body: "앱 아이콘을 그렸어요.", attachments: PICTURES,
  props: { kind: "app_icon", appIcon: { v: 1, forMemberId }, run_id: RUN, source: "team_ai", team_ai_delegated: [{ kind: "app_icon", agent_member_id: HERMES }] },
  ...more,
}) as unknown as Message;

let ko: AppLocale;
beforeAll(async () => { ko = await koreanLocale(); await import("./AppIconMakeCard"); await AttachmentList.preload(); }, 60_000);
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(shell, { mac: true, worn: "night", before: "night", refuse: false });
  resetAppIconsForTest();
  resetAttachmentPreviewsForTest();
  for (const fn of Object.values(api)) fn.mockReset();
  bridge.setAppIcon.mockReset().mockImplementation(async (icon: string) => wear(icon));
  bridge.undoAppIcon.mockReset().mockImplementation(async () => wear(shell.before));
  bridge.addAppIcon.mockReset().mockImplementation(async (id: string) => wear(id));
  api.fetchAgentRunDetail.mockResolvedValue({ id: RUN, agentMemberId: COMETTO, triggerMessageId: "ask-1", input: { source: { message_seq: 3 } } });
  api.fetchMessages.mockResolvedValue({ messages: [{ id: "ask-1", authorMemberId: ME, body: "눈 오는 밤", state: "sent", props: { appIconMake: true } }] });
  api.openDirectMessage.mockResolvedValue({ channel: { id: DM } as Channel, created: false });
  api.sendMessage.mockResolvedValue({ id: "ask-2", seq: 9 });
  api.fetchAttachmentContent.mockImplementation(async (_ws: string, _ch: string, id: string) => new Blob([id], { type: "image/png" }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount(...messages: Message[]) {
  if (messages.length === 0) messages = [card()];
  const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "나", handle: "me" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
  const actions = { myMemberId: ME, chips: [], pinned: false, onToggleReaction: async () => undefined, onTogglePin: async () => undefined, onEditMessage: async () => undefined, onDeleteMessage: async () => undefined };
  render(<LocaleProvider locale={ko}><MemoryRouter><SessionProvider value={session}><OpenMemberProfileContext.Provider value={() => undefined}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{messages.map((message) => <MessageRow key={message.id} message={message} startsGroup directory={directory} actions={actions} />)}</QueryClientProvider></OpenMemberProfileContext.Provider></SessionProvider></MemoryRouter></LocaleProvider>);
  await act(async () => {});
}
const shown = () => screen.findByTestId("app-icon-make-card");
const button = (name: string) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;
const press = async (name: string) => {
  await waitFor(() => expect(button(name)?.disabled).toBe(false));
  await act(async () => { fireEvent.click(button(name)!); });
};

describe("누구에게 카드인가", () => {
  it.each([
    ["남이 부탁한 후보", { message: card({}, OTHER), mac: true }],
    ["사람이 같은 모양으로 쓴 글", { message: card({ authorMemberId: OTHER }), mac: true }],
    ["명부에 없는 이가 쓴 글", { message: card({ authorMemberId: "00000000-0000-7000-8000-0000000009ff" }), mac: true }],
    ["모르는 판", { message: card({ props: { ...card().props, appIcon: { v: 2, forMemberId: ME } } }), mac: true }],
    ["그림이 넷이 아닌 답", { message: card({ attachments: PICTURES.slice(1) as Message["attachments"] }), mac: true }],
    ["웹(맥 앱이 아닌 곳)", { message: card(), mac: false }],
  ])("%s: 그림이 붙은 보통 글이고 아이콘을 바꾸는 단추가 없다", async (_name, { message, mac }) => {
    shell.mac = mac;
    await mount(message);
    expect(screen.getAllByTestId("attachment-image")).toHaveLength(message.attachments!.length);
    expect(screen.queryByTestId("app-icon-make-card")).toBeNull();
    for (const name of ["이 아이콘으로 바꾸기", "다시 부탁하기", "되돌리기"]) expect(button(name)).toBeNull();
  });

  it("카드가 아닌 곳에서는 맡긴 사실이 다른 위임처럼 글 아래에 선다", async () => {
    shell.mac = false;
    await mount();
    expect(screen.getByTestId("team-ai-delegation-chip").textContent).toBe("Hermes 도움 · 앱 아이콘");
  });

  it("지운 글에는 아무것도 없다", async () => {
    await mount(card({ state: "deleted" }));
    expect(screen.queryByTestId("app-icon-make-card")).toBeNull();
    expect(screen.queryByTestId("attachment-image")).toBeNull();
  });
});

describe("내가 부탁한 후보", () => {
  it("넷 가운데 하나를 골라 이 맥의 아이콘으로 바꾸고, 카드가 그 사실을 말한다", async () => {
    await mount();
    await shown();
    expect(screen.queryByTestId("attachment-image")).toBeNull();
    // 누가 그렸는지는 카드가 말한다. 글 아래의 꼬리(모델 · 쓴 양)는 서지 않는다.
    expect(screen.getByTestId("app-icon-drawn-by").textContent).toContain("Hermes가 그림");
    expect(screen.queryByTestId("team-ai-delegation-tail")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "후보 3" }));
    await press("이 아이콘으로 바꾸기");
    expect(bridge.addAppIcon.mock.calls).toEqual([["p3", btoa("p3")]]);
    expect((await shown()).textContent).toBe("앱 아이콘을 바꿨어요이 맥에만되돌리기");
    // 누른 단추가 사라졌으니 초점은 그 자리의 단추로 간다.
    expect(document.activeElement).toBe(button("되돌리기"));

    await press("되돌리기");
    expect((await shown()).textContent).toBe("밤하늘로 되돌렸어요이 맥에만다시 쓰기");
    await press("다시 쓰기");
    expect(bridge.setAppIcon.mock.calls).toEqual([["p3"]]);
    expect((await shown()).textContent).toBe("앱 아이콘을 바꿨어요이 맥에만되돌리기");
    // 그 뒤에 설정에서 고른 밤하늘은 되돌린 것이 아니다.
    await act(async () => void await wearAppIcon("night"));
    expect((await shown()).dataset.state).toBe("choose");
  });

  it("되돌리는 사이에 고르는 모습이 끼어들지 않는다", async () => {
    await mount();
    await shown();
    await press("이 아이콘으로 바꾸기");
    const states = new Set<string | undefined>();
    const seen = new MutationObserver(() => states.add(screen.getByTestId("app-icon-make-card").dataset.state));
    seen.observe(document.body, { subtree: true, childList: true, attributes: true });
    fireEvent.click(button("되돌리기")!);
    await waitFor(() => expect(button("다시 쓰기")?.disabled).toBe(false));
    seen.disconnect();
    expect([...states]).toEqual(["worn", "undone"]);
  });

  it("다시 열면 이 맥이 지금 입은 아이콘을 보고 선다", async () => {
    shell.worn = "p2";
    await mount();
    await waitFor(async () => expect((await shown()).dataset.state).toBe("worn"));
    // 설정에서 다른 것을 고르면 다시 고르는 모습이다.
    await act(async () => void await wearAppIcon("ring"));
    expect((await shown()).dataset.state).toBe("choose");
    cleanup();
    await mount();
    expect((await shown()).dataset.state).toBe("choose");
  });

  it("되돌린 뒤에 설정에서 다른 것을 고르면 되돌렸다는 말도 거둔다", async () => {
    await mount();
    await shown();
    await press("이 아이콘으로 바꾸기");
    await press("되돌리기");
    await act(async () => void await wearAppIcon("ring"));
    expect((await shown()).dataset.state).toBe("choose");
  });

  it("셸이 거절하면 입던 그대로이고 말한다", async () => {
    shell.refuse = true;
    await mount();
    await shown();
    await press("이 아이콘으로 바꾸기");
    expect((await shown()).dataset.state).toBe("choose");
    expect(screen.getByRole("alert").textContent).toBe("앱 아이콘을 바꾸지 못했어요. 다시 눌러 주세요.");
  });

  it("한 대화에 카드가 둘이면 누른 카드에만 초점이 있다: 다른 카드의 모습이 함께 바뀌어도 데려가지 않는다", async () => {
    const later = card({ id: "card-2", seq: 6, attachments: PICTURES.map((one) => ({ ...one, id: `q${one.id}` })) as Message["attachments"] });
    await mount(card(), later);
    const [first, second] = await screen.findAllByTestId("app-icon-make-card") as [HTMLElement, HTMLElement];
    const on = async (place: HTMLElement, name: string) => {
      const target = () => within(place).getByRole("button", { name }) as HTMLButtonElement;
      await waitFor(() => expect(target().disabled).toBe(false));
      await act(async () => { fireEvent.click(target()); });
    };
    // 뒤 카드에서 바꾸고, 앞 카드에서 바꾸고, 앞 카드에서 되돌린다: 되돌아간 곳이 뒤 카드의 그림이다.
    await on(second, "이 아이콘으로 바꾸기");
    expect(second.contains(document.activeElement)).toBe(true);
    await on(first, "이 아이콘으로 바꾸기");
    await on(first, "되돌리기");
    expect([first, second].map((one) => one.dataset.state)).toEqual(["undone", "worn"]);
    expect(document.activeElement).toBe(within(first).getByRole("button", { name: "다시 쓰기" }));

    // 거절된 누름도 남지 않는다: 그 뒤에 다른 곳에서 바꾼 것이 초점을 옮기지 않는다.
    shell.refuse = true;
    await on(second, "되돌리기");
    shell.refuse = false;
    act(() => (document.activeElement as HTMLElement).blur());
    await act(async () => void await wearAppIcon("ring"));
    expect([first, second].map((one) => one.dataset.state)).toEqual(["choose", "choose"]);
    expect(document.activeElement).toBe(document.body);
  });

  it("「다시 부탁하기」는 내가 쓴 글을 새 부탁으로 한 번 보내고, 보냈다고 말하며 초점을 잃지 않는다", async () => {
    let arrive = (_sent: unknown) => {};
    api.sendMessage.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    await mount();
    await shown();
    await waitFor(() => expect(button("이 아이콘으로 바꾸기")?.disabled).toBe(false));
    await waitFor(() => expect(button("다시 부탁하기")).not.toBeNull());
    act(() => button("다시 부탁하기")!.focus());
    await press("다시 부탁하기");
    // 보내는 동안 누른 단추에 머문다. 두 번 눌러도 한 통이다.
    expect(document.activeElement).toBe(button("다시 부탁하기"));
    expect(button("다시 부탁하기")!.getAttribute("aria-busy")).toBe("true");
    await act(async () => { fireEvent.click(button("다시 부탁하기")!); });
    // 보내는 사이에 바꾸면 보내기의 끝이 초점의 자리를 덮는다. 보낼 때까지 하나만 한다.
    expect(button("이 아이콘으로 바꾸기")!.disabled).toBe(true);
    await act(async () => arrive({ id: "ask-2", seq: 9 }));
    expect(api.openDirectMessage.mock.calls).toEqual([[WS, COMETTO]]);
    expect(api.sendMessage.mock.calls.map((call) => [call[1], ...call.slice(3)])).toEqual([[DM, "눈 오는 밤", { appIconMake: true }]]);
    expect(button("다시 부탁하기")).toBeNull();
    expect(within(await shown()).getByRole("status").textContent).toBe("부탁했어요");
    expect(document.activeElement).toBe(button("이 아이콘으로 바꾸기"));
  });

  it("보내는 사이에 다른 곳으로 갔으면 초점을 데려오지 않고, 보내지 못했으면 단추가 그대로 남는다", async () => {
    api.sendMessage.mockRejectedValueOnce(new TypeError("offline"));
    await mount();
    await shown();
    await waitFor(() => expect(button("다시 부탁하기")).not.toBeNull());
    act(() => button("다시 부탁하기")!.focus());
    await press("다시 부탁하기");
    expect(screen.getByRole("alert").textContent).toBe("부탁을 보내지 못했어요. 연결을 확인하고 다시 눌러 주세요.");
    expect(within(await shown()).getByRole("status").textContent).toBe("");
    expect(document.activeElement).toBe(button("다시 부탁하기"));
    let arrive = (_sent: unknown) => {};
    api.sendMessage.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    await press("다시 부탁하기");
    const elsewhere = document.body.appendChild(document.createElement("input"));
    act(() => elsewhere.focus());
    await act(async () => arrive({ id: "ask-2", seq: 9 }));
    expect(within(await shown()).getByRole("status").textContent).toBe("부탁했어요");
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("그림을 못 받으면 바꿀 수 없고 그 자리에서 다시 받는다", async () => {
    api.fetchAttachmentContent.mockRejectedValue(new TypeError("offline"));
    await mount();
    await shown();
    await waitFor(() => expect(button("다시 시도")).not.toBeNull());
    expect(button("이 아이콘으로 바꾸기")).toBeNull();
    api.fetchAttachmentContent.mockImplementation(async (_ws: string, _ch: string, id: string) => new Blob([id], { type: "image/png" }));
    await press("다시 시도");
    await waitFor(() => expect(button("이 아이콘으로 바꾸기")?.disabled).toBe(false));
  });
});
