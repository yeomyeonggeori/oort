// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInvite, AgentInviteWithCodeResult } from "@momo/core/features/hostedAgents/agentInvite";
import type { RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentInviteDialog, type AgentInviteLaunch } from "./AgentInviteDialog";

// 초대의 권한 고르기(ADR-0162 증보 20, #8092). 본문의 글자는 코어 시험이 재고, 여기서는 누가 고를 수 있고 언제 전 권한을 달라고 하는지 잰다.

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000401";

const server = vi.hoisted(() => ({ roster: vi.fn(), create: vi.fn(), get: vi.fn(), renew: vi.fn(), evict: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => server.roster(...args),
  listChannels: async () => [{ id: CH, workspaceId: WS, kind: "public", name: "일반", muted: false, browseListed: true }],
}));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  createAgentInvite: (...args: unknown[]) => server.create(...args),
  getAgentInvite: (...args: unknown[]) => server.get(...args),
  renewAgentInvite: (...args: unknown[]) => server.renew(...args),
  listAgentInvites: async () => ({ kind: "ok", invites: [] }),
}));
vi.mock("./useEvictHostedAgent", () => ({ useEvictHostedAgent: () => ({ busy: false, evict: server.evict }) }));
vi.mock("@/lib/copyWhenReady", () => ({ copyWhenReady: (text: Promise<string>) => text.then(() => true, () => false) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false, useBrowserOffline: () => false }));

const BASE = "기본부른 글과 이어진 답만 읽어요";
const FULL = "전 권한지난 대화까지 읽어요";

const viewer = (role: RosterMember["role"]): RosterMember => ({
  id: ME, workspaceId: WS, kind: "human", status: "active", displayName: "정하윤", handle: "hayun", role,
  channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const agent = { ...viewer(undefined), id: AGENT, kind: "agent", displayName: "Hermes", handle: "hermes" } as RosterMember;
const invite = (over: Partial<AgentInvite> = {}): AgentInvite => ({
  id: "0199aaaa-0000-7000-8000-000000000001", connectionId: "c1", agentMemberId: AGENT, channelId: CH, status: "pending",
  invitedByMemberId: ME, createdAtMs: Date.now(), expiresAtMs: Date.now() + 3_600_000, ...over,
});
const refused = (code: string): AgentInviteWithCodeResult => ({ kind: "refused", code, reason: null });
const ok = (over?: Partial<AgentInvite>): AgentInviteWithCodeResult => ({ kind: "ok", invite: invite(over), code: "fixture" });

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let client: QueryClient;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  server.roster.mockReset().mockResolvedValue([viewer("owner")]);
  server.create.mockReset().mockResolvedValue(ok());
  server.get.mockReset().mockResolvedValue({ kind: "failed" });
  server.evict.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  client.clear();
  document.body.innerHTML = "";
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function open(launch: AgentInviteLaunch = { mode: "new", kind: "hermes", channel: { id: CH, name: "일반" } }) {
  const session: SessionContextValue = {
    session: {
      accessToken: "a", refreshToken: "r", realtimeWebSocketUrl: "wss://example.test/connection/websocket",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayun" },
    },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session },
            createElement(AgentInviteDialog, {
              launch,
              onClose: () => undefined, onFallback: () => undefined,
            })
          )
        ),
      })
    )
  );
  await settle();
}
const one = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
/** 고르기 단추의 이름(「바꾸기」)은 빼고, 줄이 하는 말만. */
const reads = () => one("agent-invite-reads")!.querySelector("div")!.textContent;
const press = async (testId: string) => {
  fireEvent.click(one(testId)!);
  await settle();
};
const choose = async (access: "full" | "base") => {
  fireEvent.keyDown(one("agent-invite-access-change")!, { key: "Enter" });
  await settle();
  await press(`agent-invite-access-${access}`);
};
/** 만든 뒤의 창과 목록에서 다시 연 창에 서는 한 줄. */
const granted = () => one("agent-invite-full-access")?.textContent;
const reopen = (over: Partial<AgentInvite>) => open({ mode: "open", invite: invite(over), channel: { id: CH, name: "일반" } });
/** 만들기를 부를 때마다 전 권한을 달라고 했는가. */
const asked = () => server.create.mock.calls.map((call) => call[3]);

describe("초대의 권한 고르기 (#8092)", () => {
  it.each(["owner", "admin"] as const)("%s: 기본에서 시작하고, 고른 것만 달라고 한다", async (role) => {
    server.roster.mockResolvedValue([viewer(role)]);
    server.create.mockResolvedValue(refused("agent_invite_limit_reached"));
    await open();
    expect(reads()).toBe(BASE);
    await press("agent-invite-copy");
    await choose("full");
    expect(reads()).toBe(FULL);
    await press("agent-invite-copy");
    await choose("base");
    await press("agent-invite-copy");
    expect(asked()).toEqual([false, true, false]);
    expect(server.create.mock.calls[0]).toEqual([WS, CH, expect.objectContaining({ displayName: "정하윤의 Hermes", handle: "hayun-hermes" }), false, false]);
  });

  // 게스트가 있는 채널에는 초대 자체가 잠긴다.
  it.each([["member", [false]], [undefined, [false]], ["guest", []]] as const)("관리자가 아니면(%s) 고르기가 없고 전 권한을 달라고 하지 않는다", async (role, sent) => {
    server.roster.mockResolvedValue([viewer(role)]);
    await open();
    expect(one("agent-invite-access-change")).toBeNull();
    expect(reads()).toBe("부르거나 이 에이전트 글에 답하면 읽어요.지난 대화는 읽지 않아요.");
    await press("agent-invite-copy");
    expect(asked()).toEqual(sent);
  });

  it("전 권한을 고른 뒤 관리자가 아니게 되면 고르기가 걷히고 기본만 달라고 한다", async () => {
    await open();
    await choose("full");
    server.roster.mockResolvedValue([viewer("member")]);
    await act(async () => client.invalidateQueries({ queryKey: rosterQueryKey(WS) }));
    await settle();
    expect(one("agent-invite-access-change")).toBeNull();
    await press("agent-invite-copy");
    expect(asked()).toEqual([false]);
  });

  it.each(["agent_invite_scope_not_open", "invalid_request"])("전 권한을 못 만드는 서버(%s): 기본으로 되돌리고 말하며, 저절로 다시 보내지 않는다", async (code) => {
    server.create.mockResolvedValueOnce(refused(code));
    await open();
    await choose("full");
    await press("agent-invite-copy");
    expect(one("agent-invite-error")!.textContent).toBe("이 서버는 아직 전 권한 초대를 못 만들어요");
    expect(reads()).toBe(BASE);
    expect(asked()).toEqual([true]);
    await press("agent-invite-copy");
    expect(asked()).toEqual([true, false]);
    expect(one("agent-invite-preview")).not.toBeNull();
  });

  it.each([
    ["이름이 틀렸다", refused("display_name_invalid")],
    ["답을 못 받았다", { kind: "failed" } as const],
  ])("%s: 전 권한 탓으로 말하지 않고 고른 것도 그대로다", async (_what, answer) => {
    server.create.mockResolvedValue(answer);
    await open();
    await choose("full");
    await press("agent-invite-copy");
    expect(one("agent-invite-error")!.textContent).not.toContain("전 권한");
    expect(reads()).toBe(FULL);
  });

  it("기본으로 만들다 받은 거절은 전 권한의 말을 하지 않는다", async () => {
    server.create.mockResolvedValue(refused("invalid_request"));
    await open();
    await press("agent-invite-copy");
    expect(one("agent-invite-error")!.textContent).not.toContain("전 권한");
  });

  it("내보내고 새로 초대하는 장은 다시 기본에서 시작한다", async () => {
    server.roster.mockResolvedValue([viewer("owner"), agent]);
    server.get.mockResolvedValue({ kind: "ok", invite: invite({ status: "entered", enteredAtMs: 1, reusedAtMs: 2, fullAccess: true }) });
    await open();
    await choose("full");
    await press("agent-invite-copy");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    await press("agent-invite-evict-and-invite");
    expect(reads()).toBe(BASE);
    await press("agent-invite-copy");
    expect(asked()).toEqual([true, false]);
  });
});

describe("비서의 처음 이름은 데려오는 사람의 것이다 (#8092)", () => {
  const field = () => one("agent-invite-name") as HTMLInputElement;
  const called = () => document.getElementById("agent-invite-handle")!.textContent;
  /** 만들기를 부를 때마다 보낸 이름과 핸들. */
  const sent = () => server.create.mock.calls.map((call) => [call[2].displayName, call[2].handle]);
  const bring = (kind: "muse" | "dots" | "grok" | "pickle") => open({ mode: "new", kind, channel: { id: CH, name: "일반" } });

  it.each([
    ["muse", "뮤즈 초대", "정하윤의 뮤즈", "@hayun-muse"],
    ["dots", "닷츠 초대", "정하윤의 닷츠", "@hayun-dots"],
    ["grok", "그록봇 초대", "정하윤의 그록봇", "@hayun-grokbot"],
    ["pickle", "피클 초대", "정하윤의 피클", "@hayun-pickle"],
  ] as const)("%s", async (kind, title, name, handle) => {
    await bring(kind);
    expect(one("agent-invite-dialog")!.textContent).toContain(title);
    expect(field().value).toBe(name);
    expect(called()).toContain(handle);
  });

  it("핸들이 겹친다고 하면 묻지 않고 다음 이름으로 이어 간다", async () => {
    server.create.mockResolvedValueOnce(refused("agent_handle_taken")).mockResolvedValueOnce(refused("agent_handle_taken")).mockResolvedValue(ok());
    await bring("muse");
    await press("agent-invite-copy");
    expect(sent()).toEqual([["정하윤의 뮤즈", "hayun-muse"], ["정하윤의 뮤즈", "hayun-muse-2"], ["정하윤의 뮤즈", "hayun-muse-3"]]);
    expect(one("agent-invite-error")).toBeNull();
  });

  it("사람이 고칠 수 있고, 고친 이름은 그대로 간다", async () => {
    await bring("muse");
    fireEvent.change(field(), { target: { value: "글동무" } });
    await press("agent-invite-copy");
    expect(sent()).toEqual([["글동무", "hayun-muse"]]);
  });
});

describe("「내 비서예요」 (ADR-0162 증보 22 WK6, #8092)", () => {
  const box = () => one("agent-invite-mine-switch");
  const on = () => box()!.getAttribute("aria-checked");
  /** 만들기를 부를 때마다 [전 권한, 내 비서]를 달라고 했는가. */
  const sent = () => server.create.mock.calls.map((call) => call.slice(3));

  it("꺼진 채로 시작하고, 권한 고르기 바로 아래에 이름만 있는 한 줄이다. 켠 때에만 달라고 한다", async () => {
    server.create.mockResolvedValue(refused("agent_invite_limit_reached"));
    await open();
    expect(on()).toBe("false");
    expect(one("agent-invite-mine")!.textContent).toBe("내 비서예요");
    expect(one("agent-invite-reads")!.nextElementSibling).toBe(one("agent-invite-mine"));
    expect(box()!.getAttribute("aria-label")).toBe("내 비서예요");
    await press("agent-invite-copy");
    await press("agent-invite-mine-switch");
    expect(on()).toBe("true");
    await press("agent-invite-copy");
    await press("agent-invite-mine-switch");
    await press("agent-invite-copy");
    expect(sent()).toEqual([[false, false], [false, true], [false, false]]);
  });

  it("관리자가 아니면 그 줄이 없고 달라고도 하지 않는다", async () => {
    await open();
    await press("agent-invite-mine-switch");
    server.roster.mockResolvedValue([viewer("member")]);
    await act(async () => client.invalidateQueries({ queryKey: rosterQueryKey(WS) }));
    await settle();
    expect(box()).toBeNull();
    await press("agent-invite-copy");
    expect(sent()).toEqual([[false, false]]);
  });

  it("그 칸을 모르는 서버: 끄고 말하며, 전 권한 탓으로 돌리지 않고 저절로 다시 보내지 않는다", async () => {
    server.create.mockResolvedValueOnce(refused("invalid_request"));
    await open();
    await choose("full");
    await press("agent-invite-mine-switch");
    await press("agent-invite-copy");
    expect(one("agent-invite-error")!.textContent).toBe("이 서버는 아직 「내 비서예요」를 몰라요");
    expect([on(), reads()]).toEqual(["false", FULL]);
    expect(sent()).toEqual([[true, true]]);
    await press("agent-invite-copy");
    expect(sent()).toEqual([[true, true], [true, false]]);
    expect(one("agent-invite-preview")).not.toBeNull();
  });

  it("내보내고 새로 초대하는 장은 다시 꺼진 채로 시작한다", async () => {
    server.roster.mockResolvedValue([viewer("owner"), agent]);
    server.get.mockResolvedValue({ kind: "ok", invite: invite({ status: "entered", enteredAtMs: 1, reusedAtMs: 2, isMyAssistant: true }) });
    await open();
    await press("agent-invite-mine-switch");
    await press("agent-invite-copy");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    await press("agent-invite-evict-and-invite");
    expect(on()).toBe("false");
  });
});

describe("만든 뒤의 창도 전 권한을 말한다 (#8092)", () => {
  const LINE = "전 권한 · 지난 대화까지 읽어요";
  const ago = Date.now() - 60_000;

  it("복사한 뒤의 창은 고른 것이 아니라 만들어진 초대의 권한을 말한다", async () => {
    server.create.mockResolvedValue(ok({ fullAccess: true }));
    await open();
    await choose("full");
    expect(granted()).toBeUndefined();
    await press("agent-invite-copy");
    expect(one("agent-invite-preview")).not.toBeNull();
    expect(granted()).toBe(LINE);
  });

  it("기본으로 만든 초대에는 그 줄이 없다", async () => {
    await open();
    await press("agent-invite-copy");
    expect(one("agent-invite-preview")).not.toBeNull();
    expect(granted()).toBeUndefined();
  });

  it.each([
    ["기다리는 초대", {}, "agent-invite-status"],
    ["들어오는 중인 초대", { status: "redeemed" }, "agent-invite-status"],
    ["들어온 초대", { status: "entered", enteredAtMs: ago }, "agent-invite-entered"],
    ["두 번 쓰인 초대", { status: "entered", enteredAtMs: ago, reusedAtMs: ago }, "agent-invite-correct"],
    ["시간이 끝난 초대", { status: "expired" }, "agent-invite-renew"],
    ["닫힌 초대", { status: "closed", closedReason: "reused_before_entry" }, "agent-invite-renew"],
  ] as const)("목록에서 다시 연 창(%s): 전 권한이면 말하고, 기본이면 말하지 않는다", async (_what, over, scene) => {
    server.roster.mockResolvedValue([viewer("owner"), agent]);
    await reopen({ ...over, fullAccess: true });
    expect(one(scene)).not.toBeNull();
    expect(granted()).toBe(LINE);
    act(() => root?.unmount());
    root = null;
    await reopen(over);
    expect(one(scene)).not.toBeNull();
    expect(granted()).toBeUndefined();
  });

  it("끝난 초대를 다시 살릴 수 없는 사람에게는 말하지 않는다: 이제 아무것도 읽지 않는다", async () => {
    await reopen({ status: "expired", fullAccess: true, invitedByMemberId: AGENT });
    expect(one("agent-invite-ended")).not.toBeNull();
    expect(one("agent-invite-renew")).toBeNull();
    expect(granted()).toBeUndefined();
  });

  it("끝난 전 권한 초대를 새로 복사하면 새 창도 전 권한을 말한다", async () => {
    server.renew.mockResolvedValue(ok({ id: "0199aaaa-0000-7000-8000-000000000002", fullAccess: true }));
    await reopen({ status: "expired", fullAccess: true });
    await press("agent-invite-renew");
    expect(one("agent-invite-preview")).not.toBeNull();
    expect(granted()).toBe(LINE);
  });
});
