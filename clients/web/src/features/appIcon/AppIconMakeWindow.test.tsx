// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type AgentRunSummary, type Channel, type Message, type RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { resetAttachmentPreviewsForTest } from "@/features/attachments/content";
import { AppIconCard } from "@/features/settings/appearance/AppIconCard";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { resetAppIconsForTest } from "./appIconStore";

// 만들기 창의 한 바퀴 (#8158): 설정의 아이콘 줄에서 연다. 서버와 맥 셸만 가짜다.
const api = vi.hoisted(() => ({
  fetchAgentRunSummaries: vi.fn(), fetchMessages: vi.fn(), openDirectMessage: vi.fn(), sendMessage: vi.fn(), cancelAgentRun: vi.fn(),
  fetchRoster: vi.fn(), fetchAttachmentContent: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (actual) => ({ ...await actual<object>(), ...api }));
const makers = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/appIcon/api", () => ({ fetchAppIconMakers: makers }));
vi.mock("@/lib/tauri", async (actual) => ({ ...await actual<object>(), isMacDesktop: () => true }));
/** 「같은 서버의 Hermes」를 이을 수 있나: 서버 운영자에게만 답이 온다. */
const hermes = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/settings/cohostedAgent", async (actual) => ({ ...await actual<object>(), fetchCohostedStatus: hermes }));
/** 맥 셸 흉내: 지금 입은 것 · 앞에 입은 것 · 만든 것. */
const shell = vi.hoisted(() => ({ worn: "night", before: "night", made: [] as { id: string; picture: string }[], refuse: false, listing: null as Promise<void> | null }));
const wear = vi.hoisted(() => (icon: string) => {
  if (shell.refuse) return null;
  [shell.before, shell.worn] = [shell.worn, icon];
  return icon;
});
const add = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauriAppIcon", () => ({
  readAppIcon: async () => shell.worn,
  setAppIcon: async (icon: string) => wear(icon),
  undoAppIcon: async () => wear(shell.before),
  listMadeAppIcons: async () => {
    await shell.listing;
    return shell.made;
  },
  addAppIcon: add,
}));

const WS = "00000000-0000-7000-8000-000000000001", ME = "00000000-0000-7000-8000-0000000001ff", DM = "00000000-0000-7000-8000-0000000000d1";
const COMETTO = "00000000-0000-7000-8000-0000000000c1", HERMES = "00000000-0000-7000-8000-0000000000e1", CLAUDE = "00000000-0000-7000-8000-0000000000a1";
const RUN = "00000000-0000-7000-8000-0000000000b1";
const agent = (id: string, displayName: string, more: object = {}) => ({ id, workspaceId: WS, kind: "agent", status: "active", displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], ...more }) as unknown as RosterMember;
const ROSTER = [agent(CLAUDE, "Claude Code"), agent(HERMES, "Hermes"), agent(COMETTO, "코메토", { defaultIdentity: true })];
const ANSWER = { agents: [
  { agentMemberId: COMETTO, makes: "yes", viaAgentMemberId: HERMES }, { agentMemberId: HERMES, makes: "unknown" }, { agentMemberId: CLAUDE, makes: "no" },
] };
const PICTURES = [1, 2, 3, 4].map((n) => ({ id: `p${n}`, name: `app-icon-${n}.png`, mime: "image/png", sizeBytes: 4 }));

let ko: AppLocale;
/** 서버가 아는 것: 부탁마다 선 실행과 그 실행이 남긴 글. */
let runs: Pick<AgentRunSummary, "id" | "status" | "triggerMessageId">[];
let written: Partial<Message>[];

beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  localStorage.clear();
  resetAppIconsForTest();
  resetAttachmentPreviewsForTest();
  Object.assign(shell, { worn: "night", before: "night", made: [], refuse: false, listing: null });
  add.mockReset().mockImplementation(async (id: string, picture: string) => {
    if (!shell.refuse) shell.made = [...shell.made, { id, picture: `data:image/png;base64,${picture}` }];
    return wear(id);
  });
  runs = [];
  written = [];
  for (const fn of Object.values(api)) fn.mockReset();
  let sent = 0;
  makers.mockReset().mockResolvedValue(ANSWER);
  hermes.mockReset().mockResolvedValue({ kind: "hidden" });
  api.fetchRoster.mockResolvedValue(ROSTER);
  api.openDirectMessage.mockResolvedValue({ channel: { id: DM, kind: "dm" } as Channel, created: false });
  api.sendMessage.mockImplementation(async () => ({ id: `ask-${(sent += 1)}`, seq: sent }));
  api.fetchAgentRunSummaries.mockImplementation(async () => ({ runs }));
  api.fetchMessages.mockImplementation(async () => ({ messages: written }));
  api.fetchAttachmentContent.mockImplementation(async (_ws: string, _ch: string, id: string) => new Blob([id], { type: "image/png" }));
  api.cancelAgentRun.mockResolvedValue({});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

let client: QueryClient;
const Where = () => <output data-testid="where">{useLocation().pathname}</output>;
async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "나", handle: "me" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
  render(<LocaleProvider locale={ko}><MemoryRouter><QueryClientProvider client={client}><SessionProvider value={session}><AppIconCard /><Where /></SessionProvider></QueryClientProvider></MemoryRouter></LocaleProvider>);
  await act(async () => {});
}
const open = async () => {
  fireEvent.click(await screen.findByTestId("app-icon-make-open"));
  await screen.findByRole("dialog", { name: "앱 아이콘 만들기" }, { timeout: 5_000 });
};
const words = () => screen.getByTestId("app-icon-words") as HTMLTextAreaElement;
const button = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name }) as HTMLButtonElement;
const press = (name: string) => act(async () => { fireEvent.click(button(name)); });
const stage = () => screen.getByTestId("app-icon-make").dataset.stage;
/** 얼굴의 첫 글자는 뺀 글. */
const read = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  for (const face of copy.querySelectorAll('[data-testid="row-avatar"]')) face.remove();
  return copy.textContent;
};
/** 서버의 사실이 바뀌었고 창이 다시 읽었다. */
const reread = () => act(async () => { await client.invalidateQueries({ queryKey: ["app-icon-ask"] }); });
const run = (status: AgentRunSummary["status"], triggerMessageId = "ask-1") => { runs = [{ id: RUN, status, triggerMessageId }]; };
const card = () => { written = [{ id: "m1", authorMemberId: COMETTO, body: "그렸어요", state: "sent", attachments: PICTURES as Message["attachments"], props: { kind: "app_icon", appIcon: { v: 1, forMemberId: ME }, run_id: RUN } }]; };
async function ask(text: string) {
  await open();
  fireEvent.change(words(), { target: { value: text } });
  await press("부탁하기");
}
async function draw(text = "눈 오는 밤하늘에 선 코메토") {
  await ask(text);
  run("succeeded");
  card();
  await reread();
  await waitFor(() => expect(screen.getAllByRole("radio", { name: /^후보/ })).toHaveLength(4));
}

describe("「만들기」가 서는 곳", () => {
  it("서버가 부탁할 에이전트를 답하면 줄 끝에 선다", async () => {
    await mount();
    expect((await screen.findByTestId("app-icon-make-open")).textContent).toBe("만들기");
  });

  it("만든 것의 목록이 늦으면 그 끝에 설 수 있을 때까지 서지 않는다: 누르려는 사이에 자리를 옮기지 않는다", async () => {
    let list = () => {};
    shell.listing = new Promise<void>((resolve) => { list = resolve; });
    shell.made = [{ id: "p9", picture: "data:image/png;base64,p9" }];
    await mount();
    expect(makers).toHaveBeenCalled();
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    expect(screen.queryByTestId("app-icon-make-open")).toBeNull();
    await act(async () => list());
    const tile = await screen.findByTestId("app-icon-make-open");
    expect(tile.previousElementSibling?.textContent).toBe("내 아이콘 1");
  });

  it.each([400, 403, 404])("아이콘을 만들지 않는 서버 · 게스트 · 모르는 서버(%s)에는 자리가 없다", async (status) => {
    makers.mockRejectedValue(new ApiError(status, "no"));
    await mount();
    expect(makers).toHaveBeenCalled();
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    expect(screen.queryByTestId("app-icon-make-open")).toBeNull();
  });
});

describe("한 바퀴", () => {
  it("쓴 글만 그대로 나가고, 온 넷 가운데 고른 것을 이 맥에 만들어 입는다. 창이 닫히고 그 아이콘이 줄 끝에 골라져 있다", async () => {
    await mount();
    await open();
    expect(document.activeElement).toBe(words());
    expect(button("부탁하기").disabled).toBe(true);
    fireEvent.change(words(), { target: { value: " 눈 오는 밤하늘에 선 코메토 " } });
    await press("부탁하기");
    expect(api.openDirectMessage.mock.calls).toEqual([[WS, COMETTO]]);
    expect([api.sendMessage.mock.calls[0]![1], ...api.sendMessage.mock.calls[0]!.slice(3)]).toEqual([DM, "눈 오는 밤하늘에 선 코메토", { appIconMake: true }]);
    // 실행이 도는 것을 보기 전에는 그리는 중이라고 말하지 않는다.
    expect(screen.getByTestId("app-icon-progress").textContent).toBe("부탁했어요");
    expect(read(screen.getByRole("dialog"))).toContain("코메토Hermes부탁했어요");
    run("running");
    await reread();
    expect(screen.getByTestId("app-icon-progress").textContent).toBe("그리는 중");
    expect(document.activeElement).toBe(button("그만하기"));

    run("succeeded");
    card();
    await reread();
    await waitFor(() => expect(button("이 아이콘 쓰기").disabled).toBe(false));
    expect(stage()).toBe("pick");
    const choices = screen.getAllByRole("radio", { name: /^후보/ }) as HTMLInputElement[];
    expect(choices.map((choice) => choice.checked)).toEqual([true, false, false, false]);
    expect(document.activeElement).toBe(choices[0]);
    fireEvent.keyDown(choices[0]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(choices[3]);
    fireEvent.click(choices[2]!);
    await press("이 아이콘 쓰기");

    expect(add.mock.calls).toEqual([["p3", btoa("p3")]]);
    expect(screen.queryByRole("dialog")).toBeNull();
    const made = await screen.findByTestId("app-icon-radio-p3");
    expect((made as HTMLInputElement).checked).toBe(true);
    expect(made.closest("label")!.textContent).toBe("내 아이콘 1");
    // 다시 열면 새 부탁이다.
    await open();
    expect([stage(), words().value]).toEqual(["write", ""]);
  });

  it("고칠 점을 적으면 앞 글에 더한 새 부탁이다", async () => {
    await mount();
    await draw("눈 오는 밤");
    fireEvent.change(words(), { target: { value: "후드만 파랗게" } });
    await press("다시 부탁하기");
    expect(api.sendMessage.mock.calls.map((call) => call[3])).toEqual(["눈 오는 밤", "눈 오는 밤\n후드만 파랗게"]);
    // 앞 부탁의 그림이 아니라 새 부탁을 기다린다.
    expect(stage()).toBe("making");
  });

  it("그만하면 그 실행을 멈추고, 쓴 글을 그대로 두고 돌아온다", async () => {
    await mount();
    await ask("눈 오는 밤");
    run("running");
    await reread();
    await press("그만하기");
    expect(api.cancelAgentRun.mock.calls).toEqual([[WS, RUN]]);
    expect([stage(), words().value]).toEqual(["write", "눈 오는 밤"]);
    // 같은 글이라도 새 부탁이다: 멈춘 글의 답을 다시 받지 않는다.
    await press("부탁하기");
    expect(new Set(api.sendMessage.mock.calls.map((call) => call[2])).size).toBe(2);
  });

  it("멈추지 못하면 그대로 기다리며 말하고, 그새 다 그렸으면 그 그림을 고른다", async () => {
    await mount();
    await ask("눈 오는 밤");
    run("running");
    await reread();
    api.cancelAgentRun.mockRejectedValueOnce(new TypeError("offline"));
    await press("그만하기");
    expect(stage()).toBe("making");
    expect(screen.getByRole("alert").textContent).toBe("멈추지 못했어요. 잠시 뒤에 다시 해 주세요.");
    run("succeeded");
    card();
    await press("그만하기");
    expect(api.cancelAgentRun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(stage()).toBe("pick"));
  });

  it("그림 없이 답하면 그 말을 그대로 보이고 글을 두고 다시 부탁하게 한다", async () => {
    await mount();
    await ask("눈 오는 밤");
    run("succeeded");
    written = [{ id: "m1", authorMemberId: COMETTO, body: "지금은 앱 아이콘을 더 그릴 수 없어요. 잠시 뒤에 다시 부탁해 주세요.", state: "sent", props: { run_id: RUN } }];
    await reread();
    expect(stage()).toBe("failed");
    expect(screen.getByRole("dialog").textContent).toContain("그림이 오지 않았어요지금은 앱 아이콘을 더 그릴 수 없어요. 잠시 뒤에 다시 부탁해 주세요.");
    expect(words().value).toBe("눈 오는 밤");
    expect(button("다시 부탁하기").disabled).toBe(false);
  });

  it("보내지 못하면 말하고, 다시 누르면 같은 글을 이어 보낸다(한 통만 간다)", async () => {
    await mount();
    api.sendMessage.mockRejectedValueOnce(new TypeError("offline"));
    await ask("눈 오는 밤");
    expect([stage(), words().value]).toEqual(["write", "눈 오는 밤"]);
    expect(screen.getByRole("alert").textContent).toBe("부탁을 보내지 못했어요. 연결을 확인하고 다시 눌러 주세요.");
    await press("부탁하기");
    expect(new Set(api.sendMessage.mock.calls.map((call) => call[2])).size).toBe(1);
    expect(api.openDirectMessage).toHaveBeenCalledTimes(1);
  });

  it("셸이 거절하면 창에 머물며 말하고 입던 것이 그대로다", async () => {
    await mount();
    await draw();
    shell.refuse = true;
    await waitFor(() => expect(button("이 아이콘 쓰기").disabled).toBe(false));
    await press("이 아이콘 쓰기");
    expect(screen.getByRole("alert").textContent).toBe("앱 아이콘을 바꾸지 못했어요. 다시 눌러 주세요.");
    expect(shell.worn).toBe("night");
  });

  it("그리는 중에 닫은 창은 다시 열면 그 자리다", async () => {
    await mount();
    await ask("눈 오는 밤");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    run("succeeded");
    card();
    await open();
    await waitFor(() => expect(stage()).toBe("pick"));
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("고르다가 닫으면 다음에는 쓰던 글을 든 처음 화면이고, 전혀 다른 글로 바꾸면 그 글만 나간다", async () => {
    await mount();
    await draw("노을빛 위에 접은 종이학");
    fireEvent.change(words(), { target: { value: "후드만 파랗게" } });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    expect([stage(), words().value]).toEqual(["write", "노을빛 위에 접은 종이학"]);
    fireEvent.change(words(), { target: { value: "검은 바탕에 흰 선 하나로 그린 산" } });
    await press("부탁하기");
    expect(api.sendMessage.mock.calls.map((call) => call[3])).toEqual(["노을빛 위에 접은 종이학", "검은 바탕에 흰 선 하나로 그린 산"]);
  });
});

describe("누구에게", () => {
  const menu = async () => {
    fireEvent.keyDown(screen.getByTestId("app-icon-maker"), { key: "Enter" });
    return screen.findAllByTestId("app-icon-maker-option");
  };

  it("처음에는 코메토이고, 아는 것만 말하며, 고른 것을 기억한다. 부탁할 수 없는 것은 까닭과 함께 막혀 있다", async () => {
    await mount();
    await open();
    expect(read(screen.getByTestId("app-icon-maker"))).toBe("코메토");
    const options = await menu();
    expect(options.map(read)).toEqual(["코메토Hermes에게 맡겨요", "Hermes그릴 수 있는지 아직 몰라요", "Claude Code여기서는 부탁할 수 없어요"]);
    expect(options.map((option) => option.hasAttribute("data-disabled"))).toEqual([false, false, true]);
    await act(async () => { fireEvent.click(options[1]!); });
    expect(read(screen.getByTestId("app-icon-maker"))).toBe("Hermes");
    fireEvent.change(words(), { target: { value: "눈 오는 밤" } });
    await press("부탁하기");
    expect(api.openDirectMessage.mock.calls).toEqual([[WS, HERMES]]);
    cleanup();
    await mount();
    await open();
    expect(read(screen.getByTestId("app-icon-maker"))).toBe("Hermes");
  });

  const NOBODY = { agents: [{ agentMemberId: CLAUDE, makes: "no" }] };
  /** 「같은 서버의 Hermes」 카드가 서는 사람(서버 운영자)이 받는 답. */
  const operator = (connectedAgentId: string | null) => ({ kind: "ready", status: { connectedAgentId } });

  it("부탁할 에이전트가 없고 같은 서버의 Hermes를 이을 수 있으면, 그것을 잇는 화면으로 보낸다", async () => {
    makers.mockResolvedValue(NOBODY);
    hermes.mockResolvedValue(operator(null));
    await mount();
    // 운영자인지는 창을 열 때 묻는다.
    expect(hermes).not.toHaveBeenCalled();
    await open();
    expect(screen.getByRole("dialog").textContent).toContain("그림을 그릴 에이전트가 없어요");
    fireEvent.change(words(), { target: { value: "눈 오는 밤" } });
    expect(button("부탁하기").disabled).toBe(true);
    await waitFor(() => button("에이전트 연결"));
    await press("에이전트 연결");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("where").textContent).toBe("/ai");
  });

  it("메뉴 끝의 「에이전트 연결」도 같은 화면으로 간다", async () => {
    hermes.mockResolvedValue(operator(null));
    await mount();
    await open();
    await menu();
    const connect = await screen.findByTestId("app-icon-connect");
    await act(async () => { fireEvent.click(connect); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("where").textContent).toBe("/ai");
  });

  it.each([
    ["운영자가 아니거나 서버에 선언이 없으면", { kind: "hidden" }],
    ["이미 이었으면", operator(HERMES)],
  ])("%s 「에이전트 연결」이 어디에도 없다: 눌러도 할 일이 없다", async (_who, answer) => {
    hermes.mockResolvedValue(answer);
    makers.mockResolvedValue(NOBODY);
    await mount();
    await open();
    await act(async () => {});
    expect(hermes).toHaveBeenCalled();
    expect(screen.getByRole("dialog").textContent).toContain("그림을 그릴 에이전트가 없어요");
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "에이전트 연결" })).toBeNull();
    expect(await menu()).toHaveLength(1);
    expect(screen.queryByTestId("app-icon-connect")).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("보이는 에이전트가 하나도 없고 이을 수도 없으면 빈 메뉴를 두지 않는다", async () => {
    makers.mockResolvedValue({ agents: [] });
    await mount();
    await open();
    expect(screen.queryByTestId("app-icon-maker")).toBeNull();
  });

  it("그림을 받은 뒤 같은 창의 메뉴가 새로 안 것을 말한다", async () => {
    const drew = { agents: ANSWER.agents.map((one) => (one.agentMemberId === HERMES ? { ...one, makes: "yes" } : one)) };
    await mount();
    await open();
    const [, second] = await menu();
    await act(async () => { fireEvent.click(second!); });
    fireEvent.change(words(), { target: { value: "눈 오는 밤" } });
    await press("부탁하기");
    // 서버는 그림을 받은 것을 글보다 먼저 적는다.
    makers.mockResolvedValue(drew);
    run("succeeded");
    written = [{ id: "m1", authorMemberId: HERMES, body: "그렸어요", state: "sent", attachments: PICTURES as Message["attachments"], props: { kind: "app_icon", appIcon: { v: 1, forMemberId: ME }, run_id: RUN } }];
    await reread();
    await waitFor(() => expect(stage()).toBe("pick"));
    await act(async () => {});
    expect((await menu()).map(read)[1]).toBe("Hermes그림을 그려요");
  });
});
