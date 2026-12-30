// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { RosterMember } from "@momo/core/lib/api";
import * as hostedApi from "@momo/core/features/hostedAgents/api";
import { HOSTED_AGENT_SCOPES } from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentHubRoute } from "./AgentHubRoute";

// 권한 줄은 여덟 권한을 모두 받아 이어져 있는 바깥 연결일 때만 「전 권한」이라고 말한다(ADR-0162 증보 20, #8092).

vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchRoster: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentAllowedModels: vi.fn(), fetchAgentToolCatalog: vi.fn() }));
vi.mock("@momo/core/features/hostedAgents/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/features/hostedAgents/api")>()), listHostedConnections: vi.fn() }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (orig) => ({ ...(await orig<typeof import("@momo/core/features/capabilities/serverSurfaces")>()), isSurfaceProvided: (id: string) => id === "hostedAgentPairing" }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const OWNER = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";
const owner: RosterMember = {
  id: OWNER, workspaceId: WS, kind: "human", status: "active", displayName: "한지후", handle: "jihu", role: "owner",
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
};
const outside: RosterMember = {
  ...owner, id: AGENT, kind: "agent", displayName: "뮤즈", handle: "muse", role: undefined, ownerHumanId: OWNER,
  classification: "team", classificationStatus: "classified", executionPlace: "external_connection", paused: false,
};
const connected = (approvedScopes: readonly string[], status = "active", agentMemberId = AGENT) => ({
  connections: [{
    id: "c1", agentMemberId, status, authMode: "static_bearer", audience: "/v1/mcp/agent-port",
    approvedChannelIds: [], approvedScopes, createdAtMs: 1, updatedAtMs: 1,
  }],
});
const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: OWNER, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let ko: AppLocale;
const capabilities = () => document.querySelector("[data-testid='agent-hub-capabilities']")?.textContent;

beforeAll(async () => { ko = await koreanLocale(); env.IS_REACT_ACT_ENVIRONMENT = true; window.HTMLElement.prototype.scrollIntoView ??= () => undefined; });
beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue([owner, outside]);
  vi.mocked(api.fetchAgentProfile).mockReset().mockRejectedValue(new api.ApiError(404, "none"));
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue([]);
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
  vi.mocked(hostedApi.listHostedConnections).mockReset();
});
afterEach(() => { if (root) act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function mount(): Promise<QueryClient> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, { initialEntries: [`/agents?agent=${AGENT}`] },
      createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AgentHubRoute)))) }));
  });
  await waitFor(() => expect(capabilities()).toBeDefined());
  await waitFor(() => expect(hostedApi.listHostedConnections).toHaveBeenCalled());
  await act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
  return client;
}

it("여덟을 모두 받은 연결이면 「전 권한」이라고 말한다", async () => {
  vi.mocked(hostedApi.listHostedConnections).mockResolvedValue(connected(HOSTED_AGENT_SCOPES));
  await mount();
  await waitFor(() => expect(capabilities()).toBe("전 권한"));
});

it.each([
  ["하나가 모자람", connected(HOSTED_AGENT_SCOPES.slice(1))],
  ["끊어짐", connected(HOSTED_AGENT_SCOPES, "disconnected")],
  ["다른 에이전트의 연결", connected(HOSTED_AGENT_SCOPES, "active", OWNER)],
])("%s: 예전 말 그대로다", async (_what, answer) => {
  vi.mocked(hostedApi.listHostedConnections).mockResolvedValue(answer);
  await mount();
  expect(capabilities()).toBe("공개된 capability 없음");
});

it("연결을 읽지 못했으면 지어내지 않는다", async () => {
  vi.mocked(hostedApi.listHostedConnections).mockRejectedValue(new api.ApiError(503, "down"));
  await mount();
  expect(capabilities()).toBe("공개된 capability 없음");
});

it("프로필이 아직 없는 에이전트를 다시 읽는 동안에도 화면이 내려가지 않는다 (#8126)", async () => {
  vi.mocked(hostedApi.listHostedConnections).mockResolvedValue(connected(HOSTED_AGENT_SCOPES));
  const client = await mount();
  const row = () => document.querySelector("[data-testid='agent-hub-capabilities']");
  const before = row();
  expect(before).not.toBeNull();
  // 두 번째 읽기는 답하지 않은 채로 둔다. 내려갔다 서면 그 안에서 하던 일(채널에 앉힌 답 · 쓰던 글)이 사라진다.
  let answer = () => undefined as void;
  vi.mocked(api.fetchAgentProfile).mockImplementation(() => new Promise((_resolve, reject) => { answer = () => reject(new api.ApiError(404, "none")); }));
  const asked = vi.mocked(api.fetchAgentProfile).mock.calls.length;
  await act(async () => { void client.invalidateQueries({ queryKey: ["agent-profile"] }); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(vi.mocked(api.fetchAgentProfile).mock.calls.length).toBeGreaterThan(asked);
  expect(row()).toBe(before);
  await act(async () => { answer(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(row()).toBe(before);
});
