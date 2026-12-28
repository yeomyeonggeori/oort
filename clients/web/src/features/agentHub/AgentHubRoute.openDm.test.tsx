// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AgentHubRoute } from "./AgentHubRoute";

// 에이전트 화면의 머리에서 1:1을 연다(#8126). 길은 멤버 목록 · ⌘K와 같은 `useOpenDm` 하나이고, 내가 부를 수 없는 에이전트에는 서지 않는다.

const offline = vi.hoisted(() => ({ on: false }));
vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchRoster: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentAllowedModels: vi.fn(), fetchAgentToolCatalog: vi.fn(), openDirectMessage: vi.fn() }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (orig) => ({ ...(await orig<typeof import("@momo/core/features/capabilities/serverSurfaces")>()), isSurfaceProvided: () => false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => offline.on }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const MATE = "00000000-0000-7000-8000-000000000102";
const COMETTO = "00000000-0000-7000-8000-000000000301";
const THEIRS = "00000000-0000-7000-8000-000000000302";
const MINE = "00000000-0000-7000-8000-000000000303";
const GONE = "00000000-0000-7000-8000-000000000304";
const base = { workspaceId: WS, status: "active" as const, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 };
const personal = { classification: "personal" as const, classificationStatus: "classified" as const, callableBy: "owner_only", brain: "subscription", executionPlace: "local_machine" };
const ROSTER: RosterMember[] = [
  { ...base, id: ME, kind: "human", displayName: "윤서", handle: "yunseo", role: "member" },
  { ...base, id: MATE, kind: "human", displayName: "지후", handle: "jihu", role: "member" },
  { ...base, id: COMETTO, kind: "agent", displayName: "코메토", handle: "cometto", agentModel: "team-ai-default", brain: "instance_default", executionPlace: "shared_runner", classification: "team", paused: false },
  { ...base, ...personal, id: THEIRS, kind: "agent", displayName: "지후의 비서", handle: "jihu-bot", ownerHumanId: MATE, paused: false },
  { ...base, ...personal, id: MINE, kind: "agent", displayName: "내 비서", handle: "my-bot", ownerHumanId: ME, paused: false },
  { ...base, id: GONE, kind: "agent", displayName: "쉬는 봇", handle: "gone", status: "suspended", classification: "team", paused: false },
];
const session: SessionContextValue = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "윤서", handle: "yunseo" }, realtimeWebSocketUrl: "wss://example.test/ws" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};
const DM = { id: "00000000-0000-7000-8000-000000000901", workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, COMETTO] } as Channel;

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let path = "";
function Where() {
  path = useLocation().pathname;
  return null;
}
const q = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid='${id}']`);
async function mount(agent: string) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["roster", WS], ROSTER);
  act(() => {
    root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, { initialEntries: [`/agents?agent=${agent}`] },
      createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, createElement(AgentHubRoute), createElement(Where)))) }));
  });
  const name = ROSTER.find((member) => member.id === agent)!.displayName;
  await waitFor(() => expect(document.querySelector("h2")?.textContent).toBe(name));
}

beforeAll(async () => { ko = await koreanLocale(); env.IS_REACT_ACT_ENVIRONMENT = true; window.HTMLElement.prototype.scrollIntoView ??= () => undefined; });
beforeEach(() => {
  offline.on = false;
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue(ROSTER);
  vi.mocked(api.fetchAgentProfile).mockReset().mockImplementation(async (_ws, id) => ({
    agentMemberId: id, workspaceId: WS, instructions: "", enabledTools: [], triggers: { mention: true }, paused: false, version: 1, updatedBy: ME, updatedAtMs: 1,
  }));
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue([]);
  vi.mocked(api.fetchAgentToolCatalog).mockReset().mockResolvedValue({ kind: "ready", tools: [] });
  vi.mocked(api.openDirectMessage).mockReset().mockResolvedValue({ channel: DM, created: true });
});
afterEach(() => { if (root) act(() => root?.unmount()); host?.remove(); root = null; host = null; document.body.innerHTML = ""; });

it("누르면 그 에이전트와의 1:1로 간다", async () => {
  await mount(COMETTO);
  expect(q("agent-hub-open-dm")?.textContent).toBe("대화 열기");
  await act(async () => { q("agent-hub-open-dm")?.click(); });
  expect(vi.mocked(api.openDirectMessage).mock.calls).toEqual([[WS, COMETTO]]);
  await waitFor(() => expect(path).toBe(`/c/${DM.id}`));
});

it("내 비서에는 서고, 동료의 비서와 활동 중이 아닌 에이전트에는 서지 않는다", async () => {
  await mount(MINE);
  expect(q("agent-hub-open-dm")).not.toBeNull();
  for (const agent of [THEIRS, GONE]) {
    act(() => root?.unmount());
    host?.remove();
    await mount(agent);
    expect(q("agent-hub-open-dm"), agent).toBeNull();
  }
});

it("열지 못하면 그 자리에서 까닭과 다시 시도를 말하고, 다른 에이전트에는 남기지 않는다", async () => {
  vi.mocked(api.openDirectMessage).mockRejectedValueOnce(new Error("no"));
  await mount(COMETTO);
  await act(async () => { q("agent-hub-open-dm")?.click(); });
  await waitFor(() => expect(q("agent-hub-open-dm-error")?.textContent).toContain("코메토 님과의 다이렉트 메시지를 열지 못했어요"));
  expect(path).toBe("/agents");
  act(() => document.querySelector<HTMLElement>(`[data-agent-id='${MINE}'][data-testid='agent-hub-agent-row']`)?.click());
  await waitFor(() => expect(document.querySelector("h2")?.textContent).toBe("내 비서"));
  expect(q("agent-hub-open-dm-error")).toBeNull();
  act(() => document.querySelector<HTMLElement>(`[data-agent-id='${COMETTO}'][data-testid='agent-hub-agent-row']`)?.click());
  await act(async () => { q("agent-hub-open-dm-error")?.querySelector("button")?.click(); });
  await waitFor(() => expect(path).toBe(`/c/${DM.id}`));
});

it("연결이 끊긴 동안에는 눌리지 않는다", async () => {
  offline.on = true;
  await mount(COMETTO);
  expect(q("agent-hub-open-dm")?.disabled).toBe(true);
});
