// @vitest-environment jsdom
// 대표 얼굴과 수를 누르면 뜨는 판 (#8126, 확정 시안 2 B). 처음부터 에이전트가 둘인 대화로 잰다. 자리와 크기는 `ChannelHead.browser.test.ts`가 실제 엔진에서 잰다.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel, type Message, type RosterMember } from "@momo/core/lib/api";
import { channelLabelParts, makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";

const api = vi.hoisted(() => ({ fetchMainAgent: vi.fn(), removeDmAgent: vi.fn(), openDirectMessage: vi.fn() }));
const settings = vi.hoisted(() => ({ settingsRequest: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@momo/core/lib/api")>()), ...api }));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()), ...settings }));

import { dmPanelAgents, type DmSpeaker } from "@momo/core/features/agents/dmAgents";
import { MainAgentProvider, DmAgentTag } from "@/features/common/DmAgentTag";
import { DmAgentsButton, type DmAgentsDoor } from "./DmAgentsPanel";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const YUN = "00000000-0000-7000-8000-000000000102";
const MUN = "00000000-0000-7000-8000-000000000103";
const COM = "00000000-0000-7000-8000-000000000301";
const DOT = "00000000-0000-7000-8000-000000000302";
const MUS = "00000000-0000-7000-8000-000000000303";
const CH = "00000000-0000-7000-8000-000000000201";

const person = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember =>
  ({ id, workspaceId: WS, kind: "human", status: "active", displayName, handle: id.slice(-3), channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as RosterMember;
const agent = (id: string, displayName: string) => person(id, displayName, { kind: "agent" });
const directory = makeDirectory([person(ME, "정하윤"), person(YUN, "윤서"), person(MUN, "문태경"), agent(COM, "코메토"), agent(DOT, "닷츠"), agent(MUS, "뮤즈")]);
const room = (memberIds: string[]): Channel => ({ id: CH, workspaceId: WS, kind: "dm", muted: false, dmKey: "admitted:x", memberIds }) as Channel;

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
const seeded: string[] = [];
const toComposer = vi.fn();
const toMenu = vi.fn();
const door: { current: DmAgentsDoor | null } = { current: null };
const changed = vi.fn(async () => undefined);
let where = "";

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView ??= () => undefined;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  ko = await koreanLocale();
});
beforeEach(() => {
  seeded.length = 0;
  api.removeDmAgent.mockResolvedValue(undefined);
  api.openDirectMessage.mockImplementation(async (_ws: string, id: string) => ({ channel: { ...room([ME, id]), id: "dm-" + id.slice(-3) }, created: false }));
  serve();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
});

/** 서버. 답하는 방식은 PUT이 바꾼다. `absent`면 두 길이 없는 옛 서버다. */
function serve({
  modes = { [COM]: "follow_up", [DOT]: "called_only" } as Record<string, string>,
  changeable = true,
  absent = false,
  speaker = undefined as DmSpeaker | undefined,
  call = (id: string): unknown => ({ status: "waiting", created: true, agentMemberId: id, request: { admissionId: "call-" + id } }),
  put = null as Error | null,
  putSpeaker = undefined as
    | ((
        agentMemberId: string | null,
        snapshot: { agents: { agentMemberId: string; answerMode: string; changeable: boolean }[]; speaker?: DmSpeaker }
      ) => Promise<unknown> | unknown)
    | undefined,
  get = undefined as
    | ((
        snapshot: { agents: { agentMemberId: string; answerMode: string; changeable: boolean }[]; speaker?: DmSpeaker }
      ) => Promise<unknown> | unknown)
    | undefined,
} = {}) {
  const snapshot = () => ({
    agents: Object.entries(modes).map(([agentMemberId, answerMode]) => ({ agentMemberId, answerMode, changeable })),
    ...(speaker !== undefined ? { speaker: { ...speaker, candidates: [...speaker.candidates] } } : {}),
  });
  settings.settingsRequest.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (absent) throw new ApiError(404, "no route");
    if (init?.method === "POST") return call(JSON.parse(init.body!).agentMemberId);
    if (init?.method === "PUT") {
      if (path.endsWith("/dm-agents/speaker")) {
        const nextId = (JSON.parse(init.body!) as { agentMemberId: string | null }).agentMemberId;
        if (putSpeaker !== undefined) return putSpeaker(nextId, snapshot());
        if (put) throw put;
        if (speaker !== undefined) speaker = { ...speaker, agentMemberId: nextId };
        return snapshot();
      }
      if (put) throw put;
      const id = /dm-agents\/([^/]+)\/answer-mode$/.exec(path)![1]!;
      modes[id] = JSON.parse(init.body!).answerMode;
      return {};
    }
    if (get !== undefined) return get(snapshot());
    return snapshot();
  });
}
const writes = () => settings.settingsRequest.mock.calls.filter(([, init]) => init?.method).map(([path, init]) => [init.method, path.split("/dm-agents")[1], init.body]);

const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayun" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
function Where() {
  where = useLocation().pathname;
  return null;
}
async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const addChannel = vi.fn();
async function show(memberIds: string[], messages: Message[] = [], { id = CH, roster = directory, publicRoom = false }: { id?: string; roster?: typeof directory; publicRoom?: boolean } = {}) {
  if (root === null) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  }
  const channel: Channel = { ...room(memberIds), id, kind: publicRoom ? "public" : "dm" };
  const parts = channelLabelParts(koreanFormatMessage, channel, roster, ME);
  const name = createElement(DmAgentsButton, {
    key: id, focusMenu: toMenu, doorRef: door, agents: parts.agents ?? dmPanelAgents(channel, roster, ME),
    workspaceId: WS, channel, directory: roster, selfId: ME, messages, membershipRevision: "", onAddChannel: publicRoom ? addChannel : undefined,
    onChanged: changed, onSeedMention: (one: RosterMember) => void seeded.push(one.handle), focusComposer: toComposer,
  });
  await act(async () => {
    root!.render(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, name, createElement(Where)))) }));
  });
  await settle();
}
let client: QueryClient;
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const one = (id: string) => all(id)[0]!;
const press = async (el: Element | undefined | null) => {
  expect(el).toBeTruthy();
  act(() => (el as HTMLElement).click());
  await settle();
};
const escape = async () => {
  act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await settle();
};
const open = () => press(one("dm-agents-trigger"));
const DUO = [ME, YUN, COM, DOT];

describe("판에 서는 것", () => {
  it.each([true, false])("머리는 공용 대표를 한 번 읽고 실패하면 팀 기본 신원을 쓴다 (성공 %s)", async (ok) => {
    if (ok) api.fetchMainAgent.mockResolvedValueOnce(DOT);
    else api.fetchMainAgent.mockRejectedValueOnce(new Error("404"));
    const agents: RosterMember[] = [agent(MUS, "A"), { ...agent(COM, "B"), defaultIdentity: true }, agent(DOT, "C")];
    client = new QueryClient();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(
      <QueryClientProvider client={client}>
        <MainAgentProvider workspaceId={WS} selfId={ME} enabled>
          <DmAgentTag agents={agents} />
        </MainAgentProvider>
      </QueryClientProvider>
    ));
    await settle();
    expect(api.fetchMainAgent).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(["main-agent", WS, ME])?.status).toBe(ok ? "success" : "error");
    expect(all("member-avatar").map((node) => node.dataset.faceSize)).toEqual(["18"]);
    expect(all("member-avatar").map((node) => node.dataset.brandFace ?? node.textContent)).toEqual(ok ? ["C"] : ["mark"]);
  });

  it("빈 채널의 ＋는 판을 거치지 않고 채널 추가 창을 연다", async () => {
    await show([], [], { publicRoom: true, id: "other-room" });
    const plus = one("add-channel-agent");
    expect(plus.getAttribute("aria-label")).toBe("에이전트 추가");
    expect(plus.getAttribute("aria-expanded")).toBe("false");
    await press(plus);
    expect(addChannel).toHaveBeenCalledWith(plus, expect.any(Function));
    expect(plus.getAttribute("aria-expanded")).toBe("true");
    expect(all("dm-agents-panel")).toHaveLength(0);
    act(() => addChannel.mock.calls[0]![1]());
    expect(plus.getAttribute("aria-expanded")).toBe("false");
  });

  it("채널은 DM 스위치와 내보내기 없이 1:1과 기존 채널 추가 창을 연다", async () => {
    await show([], [], { publicRoom: true });
    await open();
    expect(all("dm-agents-row")).toHaveLength(3);
    expect(all("dm-agents-evict")).toHaveLength(0);
    expect(all("dm-agents-answer-all")).toHaveLength(0);
    expect(settings.settingsRequest).not.toHaveBeenCalled();
    await press(one("dm-agents-add"));
    expect(addChannel).toHaveBeenCalledWith(one("dm-agents-trigger"), expect.any(Function));
  });

  it("대표 얼굴과 수가 한 단추이고, 누르면 함께 있는 에이전트가 모두 한 줄씩 선다", async () => {
    await show(DUO);
    expect(one("dm-agents-trigger").getAttribute("aria-label")).toBe("에이전트 2");
    expect(one("dm-agents-trigger").getAttribute("aria-expanded")).toBe("false");
    expect(one("dm-agent-tag").lastElementChild?.textContent).toBe("2");
    expect(one("dm-agents-trigger").textContent).not.toContain("코메토");
    await open();
    expect(one("dm-agents-panel").getAttribute("aria-label")).toBe("이 대화의 에이전트");
    expect(all("dm-agents-row").map((row) => row.dataset.memberId)).toEqual([COM, DOT]);
    expect(all("dm-agents-row").map((row) => row.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("코메토1:1 열기"), expect.stringContaining("닷츠1:1 열기")]));
    // 사람 줄은 없다. 프로필은 이름 알약과 ⋮ 메뉴가 연다.
    expect(one("dm-agents-panel").textContent).not.toContain("윤서");
    await escape();
    expect(all("dm-agents-panel")).toHaveLength(0);
    expect(document.activeElement).toBe(one("dm-agents-trigger"));
  });

  it("두 사람의 닷츠는 주인으로 갈리고, 코메토에는 주인이 없다 (#8092)", async () => {
    const brought = { kind: "agent", brain: "external", executionPlace: "external_connection" } as const;
    const roster = makeDirectory([
      person(ME, "정하윤"), person(YUN, "윤서"), person(COM, "코메토", { kind: "agent", defaultIdentity: true, ownerHumanId: ME }),
      person(DOT, "닷츠", { ...brought, handle: "yunseo-dots", ownerHumanId: YUN }), person(MUS, "닷츠", { ...brought, handle: "hayun-dots", ownerHumanId: ME }),
    ]);
    await show(DUO, [], { roster });
    await open();
    const line = (id: string) => all("dm-agents-row").find((row) => row.dataset.memberId === id)!.textContent;
    expect(line(DOT)).toContain("닷츠윤서");
    expect(line(COM)).toContain("코메토1:1 열기");
    await press(one("dm-agents-add"));
    expect(all("agent-pick").map((row) => [row.dataset.memberId, row.querySelector(".text-meta")?.textContent])).toEqual([
      [COM, "여기 있어요"],
      [DOT, "윤서"],
      [MUS, "정하윤"],
    ]);
    expect(all("agent-pick")[2]!.querySelector("button")!.getAttribute("aria-label")).toContain("정하윤");
  });

  it("주인만 부르는 남의 비서는 1:1로 이끌지 않고 누구만 부르는지 적는다. 주인에게는 길이 그대로다", async () => {
    const mine = { kind: "agent", brain: "external", executionPlace: "external_connection", classification: "personal" } as const;
    const roster = makeDirectory([
      person(ME, "정하윤"), person(YUN, "윤서"),
      person(COM, "윤서의 뮤즈", { ...mine, ownerHumanId: YUN }), person(DOT, "내 뮤즈", { ...mine, ownerHumanId: ME }),
    ]);
    await show(DUO, [], { roster });
    await open();
    const line = (id: string) => all("dm-agents-row").find((row) => row.dataset.memberId === id)!;
    const theirs = line(COM).querySelector(".agents-panel-row")!;
    expect([theirs.tagName, theirs.lastElementChild?.textContent]).toEqual(["DIV", "윤서의 뮤즈윤서 님만"]);
    expect(line(COM).textContent).not.toContain("1:1 열기");
    expect(line(DOT).textContent).toContain("1:1 열기");
  });

  it("「1:1 열기」는 그 에이전트와의 대화로 간다", async () => {
    await show(DUO);
    await open();
    await press(all("dm-agents-row")[1]!.querySelector("button"));
    expect(api.openDirectMessage).toHaveBeenCalledWith(WS, DOT);
    expect(where).toBe("/c/dm-302");
  });

  it("내보내기는 그 자리에서 한 번 묻는다. 취소와 Esc는 아무것도 보내지 않고 목록으로 돌아온다", async () => {
    await show(DUO);
    await open();
    await press(all("dm-agents-evict")[1]);
    expect(one("dm-agent-evict").textContent).toContain("닷츠를 내보낼까요?");
    expect(document.activeElement).toBe(one("dm-agent-evict-cancel"));
    await escape();
    expect(all("dm-agents-row")).toHaveLength(2);
    expect(document.activeElement).toBe(all("dm-agents-evict")[1]);
    expect(api.removeDmAgent).not.toHaveBeenCalled();
    await press(all("dm-agents-evict")[1]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 20)); });
    await press(one("dm-agent-evict-confirm"));
    expect(api.removeDmAgent.mock.calls).toEqual([[WS, CH, DOT]]);
    expect(changed).toHaveBeenCalledTimes(1);
    // 하나가 남았으니 판은 그대로다.
    expect(toComposer).not.toHaveBeenCalled();
    expect(all("dm-agents-row").length).toBeGreaterThan(0);
  });

  it("묻는 사이 그 에이전트가 나가면 물음을 거두고 남은 줄로 돌아온다", async () => {
    await show(DUO);
    await open();
    await press(all("dm-agents-evict")[1]);
    await show([ME, YUN, COM]);
    expect(all("dm-agent-evict")).toHaveLength(0);
    expect(all("dm-agents-row").map((row) => row.dataset.memberId)).toEqual([COM]);
    expect(api.removeDmAgent).not.toHaveBeenCalled();
  });
});

describe("에이전트 추가", () => {
  it("고르는 목록이 그 자리에서 펴지고, 누르면 끝이다: 입력칸은 건드리지 않고 그 줄이 「승인 기다리는 중」이 된다", async () => {
    await show(DUO);
    await open();
    await press(one("dm-agents-add"));
    expect(all("agent-pick").map((row) => [row.dataset.memberId, row.dataset.state])).toEqual([[COM, "here"], [DOT, "here"], [MUS, "open"]]);
    expect(all("agent-pick")[0]!.textContent).toContain("여기 있어요");
    expect(all("agent-pick")[2]!.querySelector("button")!.getAttribute("aria-label")).toBe("뮤즈 부르기");
    await press(all("agent-pick")[2]!.querySelector("button"));
    expect(writes()).toEqual([["POST", "", JSON.stringify({ agentMemberId: MUS })]]);
    expect(all("agent-pick")[2]!.dataset.state).toBe("waiting");
    expect(all("agent-pick")[2]!.textContent).toContain("승인 기다리는 중");
    expect(document.activeElement).toBe(all("agent-pick")[2]!.firstElementChild);
    expect(seeded).toEqual([]);
    // 허락 카드가 도착하면 카드가 말한다: 거절되면 다시 부를 수 있다.
    const card = { type: "approval_request", props: { dm_admission_id: "call-" + MUS, agent_member_id: MUS, status: "rejected" } } as unknown as Message;
    await show(DUO, [card]);
    expect(all("agent-pick").at(-1)!.dataset.state).toBe("open");
    await escape();
    expect(document.activeElement).toBe(one("dm-agents-add"));
  });

  it("그 길이 없는 서버면 판을 닫고 입력칸에 부름을 남긴다", async () => {
    serve({ absent: true });
    await show(DUO);
    await open();
    expect(all("dm-agents-answer-all")).toHaveLength(0);
    await press(one("dm-agents-add"));
    await press(all("agent-pick")[2]!.querySelector("button"));
    expect(seeded).toEqual(["303"]);
    expect(all("dm-agents-panel")).toHaveLength(0);
    // 이어서 쓰고 보낼 곳은 입력칸이다. 판을 열던 단추로 돌아가지 않는다.
    await vi.waitFor(() => expect(toComposer).toHaveBeenCalledTimes(1));
    expect(document.activeElement).not.toBe(one("dm-agents-trigger"));
  });

  it("거절된 까닭은 그 자리에서 말하고, 줄은 다시 누를 수 있다", async () => {
    serve({ call: () => { throw new ApiError(409, "full", "dm_agent_room_full"); } });
    await show(DUO);
    await open();
    await press(one("dm-agents-add"));
    await press(all("agent-pick")[2]!.querySelector("button"));
    expect(one("dm-agents-error").textContent).toBe("대화가 가득 찼어요.");
    expect(all("agent-pick")[2]!.dataset.state).toBe("open");
  });

  it("허락할 사람이 없는 대화(나와 에이전트들)에는 「에이전트 추가」가 없다. 판과 스위치는 선다", async () => {
    await show([ME, COM, DOT]);
    expect(one("dm-agent-tag").lastElementChild?.textContent).toBe("2");
    await open();
    expect(all("dm-agents-row")).toHaveLength(2);
    expect(all("dm-agents-add")).toHaveLength(0);
    expect(all("dm-agents-answer-all")).toHaveLength(1);
  });
});

describe("⋮ 메뉴로 여는 고르는 목록", () => {
  const menu = () => {
    const button = document.createElement("button");
    host!.append(button);
    return button;
  };
  const openDoor = async (from: HTMLElement) => {
    act(() => door.current!.openPick(from));
    await settle();
  };
  const list = () => one("dm-agents-panel").querySelector('[data-testid="agent-pick-list"]')!.innerHTML.replaceAll(/radix-[^"]*/g, "");

  it("에이전트가 없는 대화: 이름은 그대로이고, 목록은 판의 「에이전트 추가」를 펼친 것과 같다. 닫으면 초점이 ⋮로 돌아온다", async () => {
    await show(DUO);
    await open();
    await press(one("dm-agents-add"));
    const inPanel = list();
    await escape();
    await escape();
    const button = menu();
    await openDoor(button);
    expect(list()).toBe(inPanel);
    await escape();

    await show([ME, YUN]);
    expect(one("dm-agents-plus").getAttribute("aria-label")).toBe("에이전트 추가");
    await press(one("dm-agents-plus"));
    expect(one("dm-agents-panel").dataset.stage).toBe("pick");
    expect(all("agent-pick")).toHaveLength(3);
    await escape();
    expect(document.activeElement).toBe(one("dm-agents-plus"));
    expect(all("dm-agents-trigger")).toHaveLength(0);
    await openDoor(button);
    expect(one("dm-agents-panel").getAttribute("aria-label")).toBe("에이전트 추가");
    expect(all("agent-pick").map((row) => row.dataset.state)).toEqual(["open", "open", "open"]);
    expect(one("dm-agents-panel").contains(document.activeElement)).toBe(true);
    await escape();
    expect(all("dm-agents-panel")).toHaveLength(0);
    expect(document.activeElement).toBe(button);
    await openDoor(button);
    await press(one("dm-agents-pick-back"));
    expect(all("dm-agents-panel")).toHaveLength(0);
    expect(document.activeElement).toBe(button);
    // 밖을 눌러 닫았으면 방금 누른 곳이 초점을 지킨다.
    const field = document.createElement("input");
    host!.append(field);
    await openDoor(button);
    act(() => field.focus());
    await settle();
    await settle();
    expect(all("dm-agents-panel")).toHaveLength(0);
    expect(document.activeElement).toBe(field);
    expect(writes()).toEqual([]);
  });

  it("고르면 글 없이 부르고 그 줄이 「승인 기다리는 중」이 된다. 바로 들어와도 목록은 그 자리에 남는다", async () => {
    await show([ME, YUN]);
    const button = menu();
    await openDoor(button);
    await press(all("agent-pick")[0]!.querySelector("button"));
    expect(writes()).toEqual([["POST", "", JSON.stringify({ agentMemberId: COM })]]);
    expect(all("agent-pick")[0]!.dataset.state).toBe("waiting");
    expect(seeded).toEqual([]);
    await show([ME, YUN, COM]);
    expect(all("dm-agents-trigger")).toHaveLength(1);
    expect(all("agent-pick")[0]!.dataset.state).toBe("here");
    await escape();
    expect(document.activeElement).toBe(button);
    // 이름으로 다시 열면 고르는 목록이 아니라 판이다.
    await open();
    expect(one("dm-agents-panel").dataset.stage).toBe("agents");
  });
});

describe("판을 연 채로 비는 때", () => {
  it("마지막 에이전트가 나가면 판이 걷히고 초점은 ⋮로 간다. 초점을 잃지 않는다", async () => {
    await show([ME, YUN, COM]);
    await open();
    await show([ME, YUN]);
    expect(all("dm-agents-panel")).toHaveLength(0);
    await vi.waitFor(() => expect(toMenu).toHaveBeenCalledTimes(1));
    expect(toComposer).not.toHaveBeenCalled();
    // 다시 들어와도 판이 저절로 뜨지 않는다.
    await show([ME, YUN, COM]);
    expect(all("dm-agents-panel")).toHaveLength(0);
  });

  it("내가 마지막을 내보내면 입력칸으로 간다", async () => {
    await show([ME, YUN, COM]);
    await open();
    await press(one("dm-agents-evict"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 20)); });
    await press(one("dm-agent-evict-confirm"));
    await show([ME, YUN]);
    await vi.waitFor(() => expect(toComposer).toHaveBeenCalledTimes(1));
    expect(toMenu).not.toHaveBeenCalled();
  });

  it("다른 대화로 옮긴 것이면 초점을 끌어오지 않는다", async () => {
    await show([ME, YUN, COM]);
    await open();
    await show([ME, MUN], [], { id: "00000000-0000-7000-8000-000000000202" });
    await settle();
    await settle();
    expect(all("dm-agents-panel")).toHaveLength(0);
    expect(toMenu).not.toHaveBeenCalled();
    expect(toComposer).not.toHaveBeenCalled();
  });
});

describe("태그 없이도 답하기", () => {
  it("에이전트가 둘이어도 스위치는 하나다. 값이 갈리면 켜짐이고, 누르면 모두 꺼지고 다시 누르면 모두 켜진다", async () => {
    const modes: Record<string, string> = { [COM]: "follow_up", [DOT]: "called_only" };
    serve({ modes });
    await show(DUO);
    await open();
    expect(all("dm-agents-answer-all")).toHaveLength(1);
    expect(one("dm-agents-answer-all").getAttribute("aria-checked")).toBe("true");
    await press(one("dm-agents-answer-all"));
    expect(modes).toEqual({ [COM]: "called_only", [DOT]: "called_only" });
    expect(one("dm-agents-answer-all").getAttribute("aria-checked")).toBe("false");
    await press(one("dm-agents-answer-all"));
    expect(modes).toEqual({ [COM]: "follow_up", [DOT]: "follow_up" });
  });

  it("바꾸지 못했으면 그렇게 말하고 서버의 값으로 돌아온다", async () => {
    serve({ put: new ApiError(500, "boom") });
    await show(DUO);
    await open();
    await press(one("dm-agents-answer-all"));
    expect(one("dm-agents-error").textContent).toBe("바꾸지 못했어요. 다시 시도해 주세요.");
    expect(one("dm-agents-answer-all").getAttribute("aria-checked")).toBe("true");
  });

  it("사람이 셋 이상이면 스위치가 없다", async () => {
    serve({ changeable: false });
    await show([ME, YUN, MUN, COM]);
    expect(one("dm-agents-trigger").getAttribute("aria-label")).toBe("에이전트 1");
    await open();
    expect(all("dm-agents-row")).toHaveLength(1);
    expect(all("dm-agents-answer-all")).toHaveLength(0);
  });
});

describe("부르지 않아도 답하기", () => {
  const seatGets = () =>
    settings.settingsRequest.mock.calls.filter(([path, init]) => path.endsWith("/dm-agents") && !init?.method).length;
  const waitQuiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`에서 `speaker === undefined`일 때 스위치로 물러나는 분기를 빼면 실패한다.
  it("speaker 칸이 없으면 지금의 「태그 없이도 답하기」 스위치 그대로다", async () => {
    serve({ modes: { [COM]: "follow_up" } });
    await show([ME, YUN, COM]);
    await open();
    expect(all("dm-agents-answer-all")).toHaveLength(1);
    expect(all("dm-agents-speaker-group")).toHaveLength(0);
    expect(one("dm-agents-panel").textContent).toContain("태그 없이도 답하기");
  });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`의 라디오 알약 · `dmSpeakerNoticeText` · 「없음」 문장 숨김을 빼면 실패한다.
  it("「없음」이면 안내 문장이 없고, 에이전트를 고르면 회사와 조사를 맞춘 한 문장이 선다(null이면 팀 AI 회사로)", async () => {
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "Anthropic (Claude)" },
    });
    await show([ME, YUN, COM]);
    await open();
    expect(all("dm-agents-answer-all")).toHaveLength(0);
    expect(one("dm-agents-speaker-group").getAttribute("role")).toBe("radiogroup");
    expect(one("dm-agents-speaker-none").getAttribute("aria-checked")).toBe("true");
    expect(one("dm-agents-speaker-option").getAttribute("aria-checked")).toBe("false");
    expect(all("dm-agents-speaker-note")).toHaveLength(0);

    await press(one("dm-agents-speaker-option"));
    expect(one("dm-agents-speaker-none").getAttribute("aria-checked")).toBe("false");
    expect(one("dm-agents-speaker-option").getAttribute("aria-checked")).toBe("true");
    expect(one("dm-agents-speaker-note").textContent).toBe(
      "부르지 않은 말도 Anthropic (Claude)로 보내서 답할 말인지 가려요. 누구나 끌 수 있어요."
    );

    // company가 null이면 「팀 AI 회사로」로 말한다.
    await escape();
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: COM, candidates: [COM], company: null },
    });
    await open();
    expect(one("dm-agents-speaker-note").textContent).toBe(
      "부르지 않은 말도 팀 AI 회사로 보내서 답할 말인지 가려요. 누구나 끌 수 있어요."
    );
  });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`의 `speakerLock` 단일 비행 잠금을 빼면 두 번 누를 때 요청이 둘 간다.
  it("바꾸는 동안 두 번 눌러도 요청은 하나다", async () => {
    let release!: (value: unknown) => void;
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "OpenAI" },
      putSpeaker: (nextId, snap) =>
        new Promise((resolve) => {
          release = () => resolve({ ...snap, speaker: { ...snap.speaker!, agentMemberId: nextId } });
        }),
    });
    await show([ME, YUN, COM]);
    await open();
    act(() => {
      one("dm-agents-speaker-option").click();
      one("dm-agents-speaker-option").click();
    });
    await settle();
    expect(one("dm-agents-speaker-option").getAttribute("aria-checked")).toBe("true");
    await waitQuiet();
    expect(writes()).toEqual([["PUT", "/speaker", JSON.stringify({ agentMemberId: COM })]]);
    await act(async () => {
      release(undefined);
    });
    await settle();
    expect(writes()).toHaveLength(1);
  });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`의 `pickSpeaker` 실패 되돌림 · `dmSpeakerErrorKey` 표시를 빼면 실패한다.
  it("409면 앞의 값으로 되돌아가고 한 줄로 말한다", async () => {
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "OpenAI" },
      put: new ApiError(409, "not available", "dm_speaker_not_available"),
    });
    await show([ME, YUN, COM]);
    await open();
    await press(one("dm-agents-speaker-option"));
    expect(one("dm-agents-speaker-none").getAttribute("aria-checked")).toBe("true");
    expect(one("dm-agents-speaker-option").getAttribute("aria-checked")).toBe("false");
    expect(all("dm-agents-speaker-note")).toHaveLength(0);
    expect(one("dm-agents-error").textContent).toBe("지금은 고를 수 없어요.");

    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "OpenAI" },
      put: new ApiError(409, "dm unavailable", "dm_unavailable"),
    });
    await press(one("dm-agents-speaker-option"));
    expect(one("dm-agents-speaker-none").getAttribute("aria-checked")).toBe("true");
    expect(one("dm-agents-error").textContent).toBe("지금은 이 대화에서 바꿀 수 없어요.");
  });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`의 `setQueryData` 캐시 반영 또는 판을 열 때 다시 읽기를 빼면 실패한다.
  it("답 모양으로 캐시가 바뀌고 다시 읽지 않으며, 판을 다시 열면 읽는 동안 보이던 값 그대로다", async () => {
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "Anthropic (Claude)" },
      putSpeaker: (nextId, snap) => ({
        ...snap,
        speaker: { agentMemberId: nextId, candidates: [COM], company: "OpenAI" },
      }),
    });
    await show([ME, YUN, COM]);
    await open();
    const getsBeforePick = seatGets();

    await press(one("dm-agents-speaker-option"));
    await waitQuiet();
    expect(seatGets()).toBe(getsBeforePick);
    expect(client.getQueryData(["dm-agent-seats", WS, CH])).toEqual({
      agents: [{ agentMemberId: COM, answerMode: "follow_up", changeable: true }],
      speaker: { agentMemberId: COM, candidates: [COM], company: "OpenAI" },
    });
    expect(one("dm-agents-speaker-note").textContent).toContain("OpenAI로");

    // 닫았다 다시 열면 한 번 다시 읽고, 답이 오기 전에는 보이던 값 그대로다.
    await escape();
    let releaseGet!: () => void;
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: COM, candidates: [COM], company: "xAI (Grok)" },
      get: (snap) =>
        new Promise((resolve) => {
          releaseGet = () => resolve(snap);
        }),
    });
    const getsBeforeReopen = seatGets();
    await open();
    expect(seatGets()).toBe(getsBeforeReopen + 1);
    expect(one("dm-agents-speaker-note").textContent).toContain("OpenAI로");
    await act(async () => {
      releaseGet();
    });
    await settle();
    expect(one("dm-agents-speaker-note").textContent).toContain("xAI (Grok)로");
  });

  // 되돌리면 빨개지는 줄: `DmAgentsPanel.tsx`의 라디오 알약 `onKeyDown` 화살표 키 처리를 빼면 실패한다.
  it("화살표 키로 라디오 알약 사이를 옮기고 선택한다", async () => {
    serve({
      modes: { [COM]: "follow_up" },
      speaker: { agentMemberId: null, candidates: [COM], company: "OpenAI" },
    });
    await show([ME, YUN, COM]);
    await open();
    const none = one("dm-agents-speaker-none");
    const option = one("dm-agents-speaker-option");
    act(() => none.focus());
    act(() => void none.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
    await settle();
    expect(document.activeElement).toBe(option);
    expect(option.getAttribute("aria-checked")).toBe("true");
    expect(writes()).toEqual([["PUT", "/speaker", JSON.stringify({ agentMemberId: COM })]]);

    act(() => void option.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })));
    await settle();
    expect(document.activeElement).toBe(none);
    expect(none.getAttribute("aria-checked")).toBe("true");
    expect(writes()).toEqual([
      ["PUT", "/speaker", JSON.stringify({ agentMemberId: COM })],
      ["PUT", "/speaker", JSON.stringify({ agentMemberId: null })],
    ]);
  });
});
