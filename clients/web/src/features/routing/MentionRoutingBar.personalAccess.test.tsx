// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { AgentProfile, MembershipRole, RosterMember } from "@momo/core/lib/api";
import type { MentionRoutingTarget } from "@momo/core/features/routing/mentionTargets";
import { INHERIT_DRAFT, type EffortTable } from "@momo/core/features/routing/routingModel";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MentionRoutingBar } from "./MentionRoutingBar";

vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<typeof import("@momo/core/lib/api")>()),
  fetchRoster: vi.fn(),
  fetchAgentProfile: vi.fn(),
  fetchAgentAllowedModels: vi.fn(),
}));
vi.mock("./useExecutionTier", () => ({ useExecutionTierAxis: () => ({ summary: null }) }));
vi.mock("./ExecutionTierField", () => ({ ExecutionTierField: () => null }));
vi.mock("./useAgentProfile", async (orig) => ({
  ...(await orig<typeof import("./useAgentProfile")>()),
  useOpenAgentProfile: () => () => undefined,
}));

const TABLE: EffortTable = {
  schema: "momo.effort_table.v1",
  levels: ["low", "medium", "high"],
  fallback: { efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  entries: [
    { provider: "momo", model: "team-model-beta", efforts: ["low", "high"], defaultEffort: "low" },
    { provider: "momo", model: "team-model-gamma", efforts: ["low", "high"], defaultEffort: "low" },
  ],
};

vi.mock("./capability", async (orig) => ({
  ...(await orig<typeof import("./capability")>()),
  useRoutingCapability: () => ({ support: "ready", table: TABLE, reason: null, recheck: () => undefined }),
  useSendRoutingCapability: () => ({ support: "ready", reason: null, prove: () => undefined }),
  useAllowedAgentModels: () => null,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const [OWNER, ADMIN, PERSONAL_AGENT, TEAM_A, TEAM_B] = ["101", "102", "301", "302", "303"].map(
  (n) => `00000000-0000-7000-8000-000000000${n}`
) as [string, string, string, string, string];

const PRIVATE_MODEL = "secret-personal-model-99";
const TEAM_MODEL_A = "team-model-beta";
const TEAM_MODEL_B = "team-model-gamma";

const person = (id: string, displayName: string, role: MembershipRole): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName, handle: displayName, role,
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});

const personalAgent: RosterMember = {
  id: PERSONAL_AGENT, workspaceId: WS, kind: "agent", status: "active", displayName: "지후 비서", handle: "jihu-bot",
  ownerHumanId: OWNER, owner: { id: OWNER, displayName: "한지후" }, classification: "personal",
  classificationStatus: "classified", executionPlace: "shared_runner", brain: "team_key", callableBy: "everyone",
  agentModel: PRIVATE_MODEL, capabilities: [], paused: false, channelCount: 1, channelIds: [], createdAtMs: 0, updatedAtMs: 0,
};

const teamAgentA: RosterMember = {
  id: TEAM_A, workspaceId: WS, kind: "agent", status: "active", displayName: "팀봇 A", handle: "team-a",
  classification: "team", classificationStatus: "classified", executionPlace: "shared_runner", brain: "team_key",
  callableBy: "everyone", agentModel: TEAM_MODEL_A, capabilities: [], paused: false, channelCount: 1, channelIds: [], createdAtMs: 0, updatedAtMs: 0,
};

const teamAgentB: RosterMember = {
  id: TEAM_B, workspaceId: WS, kind: "agent", status: "active", displayName: "팀봇 B", handle: "team-b",
  classification: "team", classificationStatus: "classified", executionPlace: "shared_runner", brain: "team_key",
  callableBy: "everyone", agentModel: TEAM_MODEL_B, capabilities: [], paused: false, channelCount: 1, channelIds: [], createdAtMs: 0, updatedAtMs: 0,
};

const ROSTER = [person(OWNER, "한지후", "member"), person(ADMIN, "관리자", "owner"), personalAgent, teamAgentA, teamAgentB];

const profileOf = (agentMemberId: string, modelPref: string): AgentProfile => ({
  agentMemberId, workspaceId: WS, instructions: "", modelPref, enabledTools: [],
  triggers: { mention: true }, paused: false, version: 1, updatedBy: OWNER, updatedAtMs: 1,
});

const mkSession = (id: string, displayName: string): SessionContextValue => ({
  session: {
    accessToken: "a", refreshToken: "r",
    member: { id, workspaceId: WS, kind: "human", displayName, handle: displayName },
    realtimeWebSocketUrl: "wss://example.test/ws",
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
});

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;

function mountBar(session: SessionContextValue, target: MentionRoutingTarget) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["roster", WS], ROSTER);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session },
            createElement(MentionRoutingBar, {
              channelId: CH,
              target,
              draft: INHERIT_DRAFT,
              onDraftChange: () => undefined,
            })
          )
        ),
      })
    );
  });
}

async function openModelOptionValues(): Promise<string[]> {
  const toggle = document.querySelector<HTMLButtonElement>('[data-testid="composer-routing-toggle"]');
  expect(toggle).not.toBeNull();
  fireEvent.click(toggle!);
  await waitFor(() => expect(document.getElementById("composer-routing-model")).not.toBeNull());
  const trigger = document.getElementById("composer-routing-model") as HTMLButtonElement;
  await waitFor(() => expect(trigger.disabled).toBe(false));
  fireEvent.click(trigger);
  await waitFor(() => expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0));
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((el) => el.dataset.value ?? "");
}

beforeAll(async () => {
  ko = await koreanLocale();
  env.IS_REACT_ACT_ENVIRONMENT = true;
  window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  vi.mocked(api.fetchRoster).mockReset().mockResolvedValue(ROSTER);
  vi.mocked(api.fetchAgentProfile).mockReset().mockImplementation(async (_ws, id) => {
    if (id === TEAM_A) return profileOf(TEAM_A, TEAM_MODEL_A);
    if (id === TEAM_B) return profileOf(TEAM_B, TEAM_MODEL_B);
    return profileOf(PERSONAL_AGENT, PRIVATE_MODEL);
  });
  vi.mocked(api.fetchAgentAllowedModels).mockReset().mockResolvedValue(null as never);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("MentionRoutingBar 개인 에이전트 모델명 비노출 (#7815 H2)", () => {
  it("OneTargetRow: 비주인이 팀 에이전트를 멘션해도 모델 목록에 남의 개인 에이전트 모델 이름이 섞이지 않는다", async () => {
    mountBar(mkSession(ADMIN, "관리자"), { kind: "one", agent: teamAgentA });
    const options = await openModelOptionValues();
    expect(options).toContain(TEAM_MODEL_A);
    expect(options).toContain(TEAM_MODEL_B);
    expect(options).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
  });

  it("OneTargetRow: 주인은 같은 경로에서 자기 개인 에이전트 모델 이름을 본다", async () => {
    mountBar(mkSession(OWNER, "한지후"), { kind: "one", agent: teamAgentA });
    const options = await openModelOptionValues();
    expect(options).toContain(PRIVATE_MODEL);
  });

  it("ManyTargetRow: 비주인이 여러 팀 에이전트를 멘션해도 공통 모델 목록에 남의 개인 에이전트 모델 이름이 섞이지 않는다", async () => {
    mountBar(mkSession(ADMIN, "관리자"), { kind: "many", agents: [teamAgentA, teamAgentB] });
    const options = await openModelOptionValues();
    expect(options).toContain(TEAM_MODEL_A);
    expect(options).toContain(TEAM_MODEL_B);
    expect(options).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
  });

  it("ManyTargetRow: 비주인이 개인 에이전트와 팀 에이전트를 함께 멘션해도 개인 모델명 노출과 읽기가 0건이다", async () => {
    mountBar(mkSession(ADMIN, "관리자"), { kind: "many", agents: [teamAgentA, personalAgent] });
    const options = await openModelOptionValues();
    expect(options).not.toContain(PRIVATE_MODEL);
    expect(document.body.textContent).not.toContain(PRIVATE_MODEL);
    const fetchedIds = vi.mocked(api.fetchAgentProfile).mock.calls.map(([, id]) => id);
    expect(fetchedIds).not.toContain(PERSONAL_AGENT);
  });
});
