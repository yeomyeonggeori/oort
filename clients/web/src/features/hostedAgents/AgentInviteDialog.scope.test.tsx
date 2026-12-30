// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInvite, AgentInviteWithCodeResult } from "@momo/core/features/hostedAgents/agentInvite";
import type { HostedSeatListResult } from "@momo/core/features/hostedAgents/seatRequest";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import type { RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentInviteDialog, type AgentInviteLaunch } from "./AgentInviteDialog";
import { OauthConnectDialog } from "./OauthConnectDialog";

// 데려올 때 「팀 모두 / 나만」 고르기 · 1:1 열기 · 닷츠 이름 장 (ADR-0162 증보 18, #8092).

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const DM = "00000000-0000-7000-8000-000000000299";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000401";

const server = vi.hoisted(() => ({
  roster: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  renew: vi.fn(),
  canRegister: vi.fn(),
  seatRequests: vi.fn(),
  openDm: vi.fn(),
  createOauth: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => server.roster(...args),
  listChannels: async () => [{ id: CH, workspaceId: WS, kind: "public", name: "일반", muted: false, browseListed: true }],
  openDirectMessage: (...args: unknown[]) => server.openDm(...args),
}));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  createAgentInvite: (...args: unknown[]) => server.create(...args),
  getAgentInvite: (...args: unknown[]) => server.get(...args),
  renewAgentInvite: (...args: unknown[]) => server.renew(...args),
  listAgentInvites: async () => ({ kind: "ok", invites: [] }),
  getMyPersonalExternalRegistration: (...args: unknown[]) => server.canRegister(...args),
  listOwnHostedAgentSeatRequests: (...args: unknown[]) => server.seatRequests(...args),
  createHostedOauthConnection: (...args: unknown[]) => server.createOauth(...args),
}));
vi.mock("./useEvictHostedAgent", () => ({ useEvictHostedAgent: () => ({ busy: false, evict: vi.fn().mockResolvedValue(true) }) }));
vi.mock("@/lib/copyWhenReady", () => ({ copyWhenReady: (text: Promise<string>) => text.then(() => true, () => false) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false, useBrowserOffline: () => false }));

const ownerMember: RosterMember = {
  id: ME,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName: "이서연",
  handle: "seoyeon",
  role: "owner",
  channelCount: 1,
  channelIds: [CH],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
};
const agentMember: RosterMember = {
  ...ownerMember,
  id: AGENT,
  kind: "agent",
  role: undefined,
  displayName: "이서연의 뮤즈",
  handle: "seoyeon-muse",
  ownerHumanId: ME,
  classification: "personal",
  classificationStatus: "classified",
};
const makeInvite = (over: Partial<AgentInvite> = {}): AgentInvite => ({
  id: "0199aaaa-0000-7000-8000-000000000001",
  connectionId: "0199aaaa-0000-7000-8000-0000000000c1",
  agentMemberId: AGENT,
  channelId: CH,
  status: "pending",
  invitedByMemberId: ME,
  createdAtMs: Date.now(),
  expiresAtMs: Date.now() + 3_600_000,
  ...over,
});
const okInvite = (over?: Partial<AgentInvite>): AgentInviteWithCodeResult => ({
  kind: "ok",
  invite: makeInvite(over),
  code: "fixture",
});
const refused = (code: string): AgentInviteWithCodeResult => ({ kind: "refused", code, reason: null });

const makeWorkspace = (
  classifications?: WorkspaceIdentity["agentInviteClassifications"]
): WorkspaceIdentity => ({
  id: WS,
  slug: "dawn",
  name: "새벽팀",
  updatedAtMs: 0,
  roleLabels: {},
  welcomeAgentMemberId: null,
  welcomePrompt: "",
  subscriptionAgentsEnabled: false,
  agentInvitesEnabled: true,
  ...(classifications !== undefined
    ? { agentInviteClassifications: classifications, hostedAgentProducts: ["muse", "dots", "grokbot", "pickle", "hermes"] as const satisfies WorkspaceIdentity["hostedAgentProducts"] }
    : {}),
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let client: QueryClient;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  server.roster.mockReset().mockResolvedValue([ownerMember, agentMember]);
  server.create.mockReset().mockResolvedValue(okInvite({ classification: "personal" }));
  server.get.mockReset().mockResolvedValue({ kind: "failed" });
  server.renew.mockReset().mockResolvedValue(okInvite());
  server.canRegister.mockReset().mockResolvedValue(true);
  server.seatRequests.mockReset().mockResolvedValue({ kind: "ok", requests: [] } satisfies HostedSeatListResult);
  server.openDm.mockReset().mockResolvedValue({
    channel: { id: DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, AGENT] },
  });
  server.createOauth.mockReset().mockResolvedValue({
    connection: {
      id: "c-dots",
      agentMemberId: AGENT,
      status: "pairing_pending",
      authMode: "oauth",
      authorizationExpiresAtMs: Date.now() + 900_000,
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    },
    authorizationExpiresAtMs: Date.now() + 900_000,
  });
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

function LocationProbe() {
  const loc = useLocation();
  return createElement("output", { "data-testid": "router-location" }, `${loc.pathname}${loc.search}`);
}

const sessionValue: SessionContextValue = {
  session: {
    accessToken: "a",
    refreshToken: "r",
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "이서연", handle: "seoyeon" },
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

async function mountInvite({
  launch = { mode: "new", kind: "muse", channel: { id: CH, name: "일반" } },
  classifications = ["team", "personal"],
  onClose = () => undefined,
}: {
  launch?: AgentInviteLaunch;
  /** `null`은 이 칸을 모르는 서버다. */
  classifications?: WorkspaceIdentity["agentInviteClassifications"] | null;
  onClose?: () => void;
} = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(workspaceIdentityKey(WS), makeWorkspace(classifications ?? undefined));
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
            { value: sessionValue },
            createElement(
              MemoryRouter,
              { initialEntries: [`/c/${CH}`] },
              createElement(
                Routes,
                null,
                createElement(Route, {
                  path: "*",
                  element: createElement(
                    "div",
                    null,
                    createElement(LocationProbe),
                    createElement(AgentInviteDialog, {
                      launch,
                      onClose,
                      onFallback: () => undefined,
                    })
                  ),
                })
              )
            )
          )
        ),
      })
    )
  );
  await settle();
}

const one = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const press = async (testId: string) => {
  fireEvent.click(one(testId)!);
  await settle();
};
const openScopeMenu = async () => {
  fireEvent.keyDown(one("agent-invite-scope-change")!, { key: "Enter" });
  await settle();
};

it.each([
  ["muse", "muse"], ["grok", "grokbot"], ["dots", "dots"], ["pickle", "pickle"], ["hermes", "hermes"],
] as const)("고른 %s의 그림과 제품을 새로 복사할 때까지 유지한다", async (kind, product) => {
  server.create.mockResolvedValue(okInvite({ status: "expired" }));
  await mountInvite({ launch: { mode: "new", kind, channel: { id: CH, name: "일반" } } });
  expect(one("agent-brand-tile")?.dataset.brandId).toBe(product);
  await press("agent-invite-copy");
  expect(server.create.mock.calls[0]?.[2].product).toBe(product);
  await press("agent-invite-renew");
  expect(server.renew).toHaveBeenCalledWith(WS, makeInvite().id, product);
});

it("제품 칸을 모르는 옛 서버에는 싣지 않는다. 그림은 그대로 보인다", async () => {
  server.create.mockResolvedValue(okInvite({ status: "expired" }));
  await mountInvite({ classifications: null });
  expect(one("agent-brand-tile")?.dataset.brandId).toBe("muse");
  await press("agent-invite-copy");
  expect(server.create.mock.calls[0]?.[2]).not.toHaveProperty("product");
  await press("agent-invite-renew");
  expect(server.renew).toHaveBeenCalledWith(WS, makeInvite().id, undefined);
});

describe("초대 창의 「누가 부르나요 · 팀 모두 / 나만」 (#8092)", () => {
  it("옛 서버(능력 칸 없음)와 team만 있는 서버에는 고르개가 서지 않고 요청에 칸을 싣지 않는다", async () => {
    for (const classifications of [null, ["team"] as WorkspaceIdentity["agentInviteClassifications"]]) {
      server.create.mockClear();
      await mountInvite({ classifications });
      expect(one("agent-invite-scope")).toBeNull();
      await press("agent-invite-copy");
      expect(server.create.mock.calls[0]).toHaveLength(5);
      act(() => root?.unmount());
      root = null;
      document.body.innerHTML = "";
    }
  });

  it("권한 줄 바로 아래에 설명 없는 한 줄로 서고, 나만을 고르면 classification=personal을 보낸다", async () => {
    await mountInvite();
    const row = one("agent-invite-scope")!;
    expect(one("agent-invite-reads")!.nextElementSibling).toBe(row);
    expect(row.querySelector("div")!.textContent).toBe("누가 부르나요 · 팀 모두");
    expect(row.querySelectorAll("div p")).toHaveLength(1);

    await openScopeMenu();
    await press("agent-invite-scope-personal");
    expect(row.querySelector("div")!.textContent).toBe("누가 부르나요 · 나만");
    await press("agent-invite-copy");
    expect(server.create.mock.calls[0]?.[5]).toBe("personal");
  });

  it("canRegister가 거짓이면 나만 줄이 잠기고 「워크스페이스 설정에서 켜기」가 스위치 자리로 연다", async () => {
    server.canRegister.mockResolvedValue(false);
    const onClose = vi.fn();
    await mountInvite({ onClose });
    await openScopeMenu();
    const personalItem = one("agent-invite-scope-personal")!;
    expect(personalItem.getAttribute("aria-disabled")).toBe("true");
    expect(one("agent-invite-scope-settings")!.textContent).toContain("워크스페이스 설정에서 켜기");
    await press("agent-invite-scope-settings");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(one("router-location")!.textContent).toBe("/settings?section=workspace&focus=member-registration");
  });

  it("400 invalid_request가 와도 칸을 빼고 다시 보내지 않는다", async () => {
    server.create.mockResolvedValue(refused("invalid_request"));
    await mountInvite();
    await openScopeMenu();
    await press("agent-invite-scope-personal");
    await press("agent-invite-copy");
    expect(server.create).toHaveBeenCalledTimes(1);
    expect(server.create.mock.calls[0]?.[5]).toBe("personal");
    expect(one("agent-invite-error")!.textContent).toBe("이 서버는 아직 「나만」 초대를 못 만들어요");
    // 다시 눌러도 팀으로 몰래 바꾸지 않는다.
    expect(one("agent-invite-scope")!.querySelector("div")!.textContent).toBe("누가 부르나요 · 나만");
  });

  it("403 personal_external_connections_disabled면 공간 설정 안내를 보이고 다시 보내지 않는다", async () => {
    server.create.mockResolvedValue(refused("personal_external_connections_disabled"));
    await mountInvite();
    await openScopeMenu();
    await press("agent-invite-scope-personal");
    await press("agent-invite-copy");
    expect(server.create).toHaveBeenCalledTimes(1);
    expect(one("agent-invite-error")!.textContent).toBe("공간 설정에서 개인 바깥 연결 등록을 먼저 켜 주세요");
  });

  it("나만으로 들어온 뒤: 앉히기 요청이 섰으면 한 줄을 보이고 「1:1 열기」로 1:1 대화로 간다", async () => {
    server.seatRequests.mockResolvedValue({
      kind: "ok",
      requests: [
        {
          seatRequestId: "sr-1",
          channelId: CH,
          status: "pending",
          requestedAt: "2026-12-30T00:00:00Z",
          decidedAt: null,
        },
      ],
    });
    const onClose = vi.fn();
    await mountInvite({
      launch: {
        mode: "open",
        invite: makeInvite({ status: "entered", enteredAtMs: Date.now() - 10_000, classification: "personal" }),
        channel: { id: CH, name: "일반" },
      },
      onClose,
    });
    expect(one("agent-invite-entered")!.textContent).toContain("이서연 · 나만");
    expect(one("agent-invite-seat-pending")!.textContent).toContain("#일반에는 승인을 기다려요");
    expect(one("agent-invite-open-dm")!.textContent).toContain("1:1 열기");
    await press("agent-invite-open-dm");
    expect(server.openDm).toHaveBeenCalledWith(WS, AGENT);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(one("router-location")!.textContent).toBe(`/c/${DM}`);
  });

  it("나만으로 들어왔지만 앉히기 요청이 없으면 승인 대기 줄 없이 「1:1 열기」만 선다", async () => {
    server.seatRequests.mockResolvedValue({ kind: "ok", requests: [] });
    await mountInvite({
      launch: {
        mode: "open",
        invite: makeInvite({ status: "entered", enteredAtMs: Date.now() - 10_000, classification: "personal" }),
        channel: { id: CH, name: "일반" },
      },
    });
    expect(one("agent-invite-seat-pending")).toBeNull();
    expect(one("agent-invite-open-dm")).not.toBeNull();
  });

  it("닷츠 이름 장에도 같은 고르개 한 줄이 서고, 나만을 고르면 classification=personal을 보낸다", async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(workspaceIdentityKey(WS), makeWorkspace(["team", "personal"]));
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
              { value: sessionValue },
              createElement(
                MemoryRouter,
                null,
                createElement(OauthConnectDialog, {
                  open: true,
                  onOpenChange: () => undefined,
                  dots: {
                    seed: { displayName: "이서연의 닷츠", handle: "seoyeon-dots", number: 1 },
                    next: (s) => ({ ...s, number: s.number + 1 }),
                  },
                })
              )
            )
          ),
        })
      )
    );
    await settle();
    expect(one("agent-invite-scope")!.querySelector("div")!.textContent).toBe("누가 부르나요 · 팀 모두");
    await openScopeMenu();
    await press("agent-invite-scope-personal");
    await press("oauth-submit");
    expect(server.createOauth).toHaveBeenCalledWith(WS, {
      displayName: "이서연의 닷츠",
      handle: "seoyeon-dots",
      product: "dots",
      classification: "personal",
    });
  });
});
