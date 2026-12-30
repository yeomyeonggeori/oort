// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { HOSTED_AGENT_SCOPES } from "@momo/core/features/hostedAgents/model";
import { NetworkError } from "@momo/core/lib/http";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentChannelsSection } from "./AgentChannelsSection";

// 「채널에 추가」 칸은 앱이 그린 listbox 다(#4127): 단추 + 목록, 라벨이 칸과 목록의 이름.

const WS = "00000000-0000-7000-8000-000000000001";
const AGENT_ID = "00000000-0000-7000-8000-000000000102";
const CH_IN = "00000000-0000-7000-8000-000000000201";
const CH_PUBLIC = "00000000-0000-7000-8000-000000000202";
const CH_PRIVATE = "00000000-0000-7000-8000-000000000203";

const h = vi.hoisted(() => ({
  addChannelMember: vi.fn(),
  /** 바깥 에이전트를 앉히는 요청(답을 읽으려고 `authedRequest`로 간다)과 그 연결 목록. */
  post: vi.fn(),
  connections: vi.fn(),
  channels: [] as unknown[],
  /** 채널 목록 질의의 실패(#5242). */
  query: { isError: false, error: null as unknown, refetch: vi.fn() },
}));

vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "00000000-0000-7000-8000-000000000001" }) }));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useChannels: () => ({
    isPending: false,
    isError: h.query.isError,
    error: h.query.error,
    refetch: h.query.refetch,
    groups: { channels: h.channels, dms: [] },
  }),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    addChannelMember: (...a: unknown[]) => h.addChannelMember(...a) as unknown,
    removeChannelMember: vi.fn(),
    authedRequest: (...a: unknown[]) => h.post(...a) as unknown,
  };
});
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: (...a: unknown[]) => h.connections(...a) as unknown,
}));

const channel = (id: string, name: string, kind: Channel["kind"]): Channel => ({
  id,
  workspaceId: WS,
  kind,
  name,
  muted: false,
});

const agent: RosterMember = {
  id: AGENT_ID,
  workspaceId: WS,
  kind: "agent",
  status: "active",
  displayName: "김인턴",
  handle: "intern",
  channelCount: 1,
  channelIds: [CH_IN],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
};

/** 팀의 바깥 에이전트. 관리자가 앉히면 그 채널의 허락이다(ADR-0162 증보 20). */
const outside: RosterMember = {
  ...agent, displayName: "뮤즈", handle: "muse",
  executionPlace: "external_connection", classification: "team", classificationStatus: "classified",
};
const connection = (approvedScopes: readonly string[]) => ({
  id: "00000000-0000-7000-8000-000000000301", agentMemberId: AGENT_ID, status: "active", authMode: "static_bearer",
  audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes, createdAtMs: 1, updatedAtMs: 1,
});

const act_ = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  act_.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  h.query.isError = false;
  h.query.error = null;
  h.query.refetch.mockReset();
  h.addChannelMember.mockReset().mockResolvedValue(undefined);
  h.post.mockReset();
  h.connections.mockReset().mockResolvedValue({ connections: [connection(HOSTED_AGENT_SCOPES)] });
  h.channels = [
    channel(CH_IN, "workbench", "public"),
    channel(CH_PUBLIC, "general", "public"),
    channel(CH_PRIVATE, "비밀", "private"),
  ];
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

function mount(offline = false, korean = false, who: { agent?: RosterMember; isAdmin?: boolean } = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = createElement(QueryClientProvider, { client }, createElement(AgentChannelsSection, { agent, isAdmin: true, offline, ...who }));
  act(() => {
    root?.render(korean ? createElement(LocaleProvider, { locale: ko, children: page }) : page);
  });
}

const trigger = () => document.querySelector<HTMLButtonElement>('[data-testid="agent-hub-channel-add"]')!;
const optionEls = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const open = () =>
  act(() => {
    trigger().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

describe("에이전트 채널 배치: 채널에 추가 칸", () => {
  it("라벨이 이름인 combobox 이고, 아직 안 들어간 채널만 항목으로 보인다(비공개는 글로 표시)", () => {
    mount();
    expect(trigger().tagName).toBe("BUTTON");
    expect(trigger().getAttribute("role")).toBe("combobox");
    const labelId = trigger().getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelId)?.textContent).toBe("채널에 추가");
    expect(trigger().textContent).toContain("채널 고르기");
    open();
    expect(document.querySelector('[role="listbox"]')?.getAttribute("aria-labelledby")).toBe(labelId);
    expect(optionEls().map((o) => o.textContent)).toEqual(["#general", "#비밀 (비공개)"]);
  });

  it("항목을 고르면 단추에 보이고, 추가를 누르면 그 채널로 요청한다", async () => {
    mount();
    open();
    act(() => {
      optionEls()
        .find((o) => o.dataset.value === CH_PRIVATE)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(trigger().textContent).toContain("#비밀 (비공개)");
    expect(trigger().dataset.value).toBe(CH_PRIVATE);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="agent-hub-channel-add-submit"]')!
        .click();
    });
    expect(h.addChannelMember).toHaveBeenCalledWith(WS, CH_PRIVATE, AGENT_ID);
  });

  it("오프라인이면 칸이 잠겨 열리지 않는다", () => {
    mount(true);
    expect(trigger().disabled).toBe(true);
    open();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });
});

// #8092: 앉히는 것이 허락이라, 멤버 추가 창과 같은 한 줄이 여기에도 선다.
describe("에이전트 채널 배치: 바깥 에이전트를 앉히기 (#8092)", () => {
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const one = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const submit = () => one("agent-hub-channel-add-submit") as HTMLButtonElement;
  const pick = async (id: string) => {
    open();
    act(() => void optionEls().find((o) => o.dataset.value === id)!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await settle();
  };
  const add = async () => {
    act(() => submit().click());
    await settle();
  };
  const answer = (hostedApproval?: unknown) =>
    h.post.mockImplementation(async (path: string) => ({
      json: () => ({
        membership: { id: "m1", workspaceId: WS, channelId: path.split("/")[5], memberId: AGENT_ID, role: "member", joinedAtMs: 1 },
        hostedApproval,
      }),
    }));
  const receipt = () => one("agent-hub-channels-receipt")?.textContent?.replace("닫기", "");
  /** 앉힌 뒤의 답은 누른 단추 아래, 앞의 한 줄이 서 있던 자리에 선다. 위의 띠는 좁은 화면에서 눈 밖이다. */
  const answered = () => {
    expect(receipt()).toBeUndefined();
    const line = one("seat-result");
    if (line !== null) expect(submit().nextElementSibling?.contains(line)).toBe(true);
    return line?.textContent;
  };

  it("채널을 고르면 거기서 무엇을 읽게 되는지 말하고, 앉힌 뒤에는 들어왔다고 말한다", async () => {
    answer({ approved: true, effectiveReadTier: "history" });
    mount(false, true, { agent: outside });
    await settle();
    expect(one("seat-reads")).toBeNull();
    await pick(CH_PUBLIC);
    expect(one("seat-reads")!.textContent).toBe("#general의 지난 대화까지 읽어요");
    // 단추를 읽어 주는 기계도 누르기 전에 듣는다.
    expect(document.getElementById(submit().getAttribute("aria-describedby")!)!.textContent).toBe("#general의 지난 대화까지 읽어요");
    await add();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenCalledWith(`/v1/workspaces/${WS}/channels/${CH_PUBLIC}/members`, {
      method: "POST", body: JSON.stringify({ memberId: AGENT_ID, role: "member" }),
    });
    expect(answered()).toBe("#general에 들어왔어요");
    expect(one("seat-reads")).toBeNull();
    // 내보내기를 시작하면 들어왔다는 말은 내려간다.
    act(() => one("agent-hub-channel-remove")!.click());
    expect(answered()).toBeUndefined();
  });

  it("한 채널에 앉힌 답을 다음에 고른 채널의 말로 쓰지 않는다", async () => {
    answer({ approved: true, effectiveReadTier: "history" });
    mount(false, true, { agent: outside });
    await settle();
    await pick(CH_PUBLIC);
    await add();
    await pick(CH_PRIVATE);
    expect(one("seat-reads")!.textContent).toBe("#비밀의 지난 대화까지 읽어요");
    expect(one("seat-result")).toBeNull();
    // 그 사이 내보냈으면 같은 채널도 다시 고를 수 있다. 그때도 아직 앉히기 전이다.
    await pick(CH_PUBLIC);
    expect(one("seat-reads")!.textContent).toBe("#general의 지난 대화까지 읽어요");
  });

  it.each([
    ["서버가 허락하지 않았다", { approved: false, reason: "channel_not_eligible" }],
    ["답에 칸이 없는 옛 서버", undefined],
  ])("%s: 들어왔다고 하지 않고 처음 부를 때 묻는다고 말한다", async (_what, hostedApproval) => {
    answer(hostedApproval);
    h.connections.mockResolvedValue({ connections: [connection(HOSTED_AGENT_SCOPES.filter((scope) => scope !== "messages:read"))] });
    mount(false, true, { agent: outside });
    await settle();
    await pick(CH_PRIVATE);
    expect(one("seat-reads")!.textContent).toBe("부른 글과 이어진 답만 읽어요");
    await add();
    expect(answered()).toBe("#비밀 · 처음 부를 때 한 번 물어요");
    // 다음 채널을 고르면 내려간다: 그 채널의 말로 읽히지 않는다.
    await pick(CH_PUBLIC);
    expect(answered()).toBeUndefined();
  });

  it("무엇을 읽는지 아직 모르는 동안에는 누를 수 없고, 읽지 못했으면 짐작하지 않고 그렇게 말한다", async () => {
    let fail: (reason: unknown) => void = () => undefined;
    h.connections.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    mount(false, true, { agent: outside });
    await pick(CH_PUBLIC);
    expect(one("seat-line-loading")).not.toBeNull();
    expect(submit().disabled).toBe(true);
    await act(async () => fail(new NetworkError("unreachable", 15_000)));
    await settle();
    expect(one("seat-reads")!.textContent).toBe("읽을 수 있는 범위를 확인하지 못했어요");
    expect(submit().disabled).toBe(false);
  });

  it.each([
    ["관리자가 아닌 주인", { agent: outside, isAdmin: false }],
    ["이 서버가 돌리는 에이전트", {}],
    ["개인 에이전트", { agent: { ...outside, classification: "personal" } as RosterMember }],
  ])("%s: 허락이 아니라서 한 줄도 연결 읽기도 없다", async (_who, who) => {
    mount(false, true, who);
    await settle();
    await pick(CH_PUBLIC);
    expect(submit().hasAttribute("aria-describedby")).toBe(false);
    expect(one("seat-reads")).toBeNull();
    expect(submit().disabled).toBe(false);
    expect(h.connections).not.toHaveBeenCalled();
  });

  it("바깥 에이전트가 아니면 앉힌 뒤의 말은 예전 그대로다", async () => {
    mount(false, true);
    await pick(CH_PUBLIC);
    await add();
    expect(h.addChannelMember).toHaveBeenCalledWith(WS, CH_PUBLIC, AGENT_ID);
    expect(receipt()).toBe("김인턴을 #general에 추가했어요. 이제 그 채널에서 멘션할 수 있어요.");
  });
});

describe("에이전트 채널 배치: 내보내기 확인 (#4252)", () => {
  it("내보내기는 채널 멤버십만 지운다는 것과 에이전트·다이렉트 메시지가 남는다는 것을 말한다 (사이드바에 대화가 계속 보이는 이유)", () => {
    mount();
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="agent-hub-channel-remove"]')!
        .click();
    });
    const confirmText = [...document.querySelectorAll<HTMLElement>('[data-testid="agent-hub-channel-row"] .text-meta')]
      .map((el) => el.textContent)
      .join(" ");
    expect(confirmText).toContain("내보내면 이 채널의 멘션이 더 이상 전달되지 않아요.");
    expect(confirmText).toContain("에이전트 자체와 다이렉트 메시지는 그대로 남아요.");
    expect(document.querySelector('[data-testid="agent-hub-channel-remove-confirm"]')).not.toBeNull();
  });
});

// #5242: 채널 목록을 못 읽으면 「어디에 들어가 있는지 확인할 수 없어요」라는 결과를 그대로 말하고, 그 뒤에 원인과 다시 시도가 붙는다.
describe("에이전트 채널 배치: 채널 목록 불러오기 실패 (#5242)", () => {
  // 지키는 것: 결과 문장은 남고(정보를 버리지 않는다) 이유가 오류 객체의 원인을 따라가며, 다시 시도가 목록을 다시 읽는다.
  it("결과 문장 뒤에 원인이 붙고 다시 시도가 목록을 다시 읽는다", () => {
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(false);
    h.query.isError = true;
    h.query.error = new NetworkError("unreachable", 15_000);
    mount(false, true);
    const note = document.querySelector<HTMLElement>('[data-testid="agent-hub-channels-list-error"]');
    expect(note?.getAttribute("role")).toBe("alert");
    expect(note?.textContent).toContain(
      "채널 목록을 불러오지 못해 어디에 들어가 있는지 확인할 수 없어요. 오프라인이에요. 연결되면 다시 불러올 수 있어요."
    );
    act(() => note?.querySelector("button")?.click());
    expect(h.query.refetch).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});
