// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { fetchRoster, listChannels } from "@momo/core/lib/api";
import {
  getHostedConnection,
  listHostedConnections,
  regenerateHostedPairing,
} from "@momo/core/features/hostedAgents/api";
import {
  HOSTED_AGENT_MISSING_NAME,
  HOSTED_AGENT_PORT_AUDIENCE,
  HOSTED_AGENT_SCOPES,
} from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HostedAgentWizard } from "./HostedAgentWizard";
import {
  regenerateLaunchFromMember,
  type HostedWizardLaunch,
} from "./hostedWizardLaunch";

// =============================================================================
// #2327 E2E-A A6 — 호스티드 위저드 4단계 이름 보간.
//
// v0.1.4 실측: 「승인하면 는 2개 채널에서…」(빈 displayName + topic 조사).
// 이름을 끼워 넣던 문장은 없앴다(#8037). 이름은 「에이전트」 줄 하나에만 서고, 접힌 권한 줄
// (`data-testid="hosted-consequence"`)에는 이름 자리가 없다.
// =============================================================================

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  listHostedConnections: vi.fn(),
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(),
  regenerateHostedPairing: vi.fn(),
  confirmHostedConnection: vi.fn(),
  disconnectHostedConnection: vi.fn(),
  acknowledgeHostedCleanupArtifact: vi.fn(),
  completeHostedDisconnect: vi.fn(),
  registerHostedDoorbell: vi.fn(),
  unregisterHostedDoorbell: vi.fn(),
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: vi.fn(async () => ({
      id: WS,
      slug: "test",
      name: "테스트",
      updatedAtMs: 0,
      roleLabels: {},
      welcomeAgentMemberId: null,
      welcomePrompt: "",
    })),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchRoster: vi.fn(async () => []),
    listChannels: vi.fn(async () => []),
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "019f9a01-0000-7000-8000-000000000404";
const CONNECTION_ID = "019f9a01-0000-7000-8000-0000000005c1";
const CHANNEL_LAB = "00000000-0000-7000-8000-000000000201";
const CHANNEL_GENERAL = "00000000-0000-7000-8000-000000000202";

function wireConnection() {
  return {
    id: CONNECTION_ID,
    agentMemberId: AGENT_ID,
    status: "detected",
    authMode: "static_bearer",
    audience: HOSTED_AGENT_PORT_AUDIENCE,
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  };
}

function rosterMember(
  overrides: Partial<RosterMember> & Pick<RosterMember, "id" | "kind" | "displayName">
): RosterMember {
  return {
    workspaceId: WS,
    status: "active",
    handle: overrides.kind === "agent" ? "grokbot" : "jihu",
    role: overrides.kind === "agent" ? "member" : "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    if (check()) return;
    await flush();
  }
  throw new Error(`waitFor ${label}`);
}

function factValue(key: string): string {
  const term = [...document.querySelectorAll("dt")].find(
    (node) => node.textContent === key
  );
  return term?.nextElementSibling?.textContent ?? "";
}

function mountWizard(
  agentDisplayName: string,
  launch: HostedWizardLaunch | null = {
    presetId: "grok",
    displayName: "",
    handle: "grokbot",
    connectionId: CONNECTION_ID,
  },
  agentHandle = "grokbot"
): HTMLElement {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();

  const connection = wireConnection();
  vi.mocked(listHostedConnections).mockResolvedValue({
    connections: [connection],
  });
  vi.mocked(getHostedConnection).mockResolvedValue({
    connection,
    cleanupArtifacts: [],
  });
  vi.mocked(fetchRoster).mockResolvedValue([
    rosterMember({
      id: MEMBER_ID,
      kind: "human",
      displayName: "한지후",
    }),
    rosterMember({
      id: AGENT_ID,
      kind: "agent",
      displayName: agentDisplayName,
      handle: agentHandle,
    }),
  ]);
  vi.mocked(listChannels).mockResolvedValue([
    {
      id: CHANNEL_LAB,
      workspaceId: WS,
      kind: "public",
      name: "agent-lab",
      muted: false,
    },
    {
      id: CHANNEL_GENERAL,
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    },
  ]);

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(LocaleProvider, {
    locale: ko,
    children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionProvider,
        { value: sessionValue() },
        createElement(HostedAgentWizard, {
          open: true,
          onOpenChange: () => undefined,
          opener: null,
          entry: "hub",
          launch,
        })
      )
    ),
  });
  act(() => {
    mountedRoot?.render(tree);
  });
  return host;
}

async function selectTwoChannels(): Promise<void> {
  await waitFor(
    () => document.querySelectorAll('[data-testid="hosted-channels-row"]').length >= 2,
    "channel rows"
  );
  const boxes = [
    ...document.querySelectorAll<HTMLInputElement>(
      '[data-testid="hosted-channels-row"] input[type="checkbox"]'
    ),
  ].filter((input) => !input.disabled);
  expect(boxes.length).toBeGreaterThanOrEqual(2);
  await act(async () => {
    boxes[0]?.click();
    boxes[1]?.click();
  });
}

let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
});

beforeEach(() => {
  document.body.replaceChildren();
  vi.mocked(listHostedConnections).mockReset();
  vi.mocked(getHostedConnection).mockReset();
  vi.mocked(fetchRoster).mockReset();
  vi.mocked(listChannels).mockReset();
  vi.mocked(regenerateHostedPairing).mockReset();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("위저드 4단계 이름 보간 (#2327)", () => {
  it("에이전트 줄은 이름과 핸들이고, 이름이 비면 구멍 없이 핸들만 선다 (H1)", async () => {
    mountWizard("");
    await waitFor(
      () => document.querySelector('[data-testid="hosted-consequence"]') !== null,
      "empty fact row"
    );
    expect(factValue("에이전트")).toBe("@grokbot");

    mountWizard("그록봇");
    await waitFor(() => factValue("에이전트") === "그록봇 · @grokbot", "named fact row");
  });

  it("재발급 런치가 빈 이름이면 에이전트 줄은 핸들이다 (H-R2-1)", async () => {
    const launch = regenerateLaunchFromMember({
      displayName: "",
      handle: "kim-intern",
      connectionId: CONNECTION_ID,
      presetId: "grok",
    });
    expect(launch.displayName).toBe("");
    expect(launch.displayName).not.toBe(HOSTED_AGENT_MISSING_NAME);
    vi.mocked(regenerateHostedPairing).mockRejectedValue(new Error("offline"));
    mountWizard("", launch, "kim-intern");
    await waitFor(
      () => document.querySelector('[data-testid="hosted-consequence"]') !== null,
      "regen consequence"
    );
    expect(factValue("에이전트")).toBe("@kim-intern");
  });

  it("빈 이름 재개 행은 memberNameParts 폴백을 그린다 (H2)", async () => {
    mountWizard("", null);
    await waitFor(
      () => document.querySelector('[data-testid="hosted-wizard-resume"]') !== null,
      "resume row"
    );
    const row = document.querySelector('[data-testid="hosted-wizard-resume"]');
    const name = row?.querySelector(".text-body");
    expect(name?.textContent).toBe(HOSTED_AGENT_MISSING_NAME);
    expect(name?.textContent).not.toBe("");
    expect(row?.textContent).toContain("감지됨");
  });
});

describe("승인 단계 권한 목록의 먼저 제안 (workspace:initiate, ADR-0186 증보 v5)", () => {
  it("먼저 제안 체크박스는 목록 맨 끝에 꺼진 채로 서고, 켜면 접힌 줄이 그 권한을 말한다", async () => {
    mountWizard("그록봇");
    await waitFor(
      () => document.querySelector('[data-testid="hosted-scopes-row"]') !== null,
      "scope rows"
    );
    const rows = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="hosted-scopes-row"]'),
    ];
    // 화면의 줄은 코어 목록과 같은 순서로 하나도 빠짐없이 선다(접속이 맨 위, 먼저 제안이 맨 끝).
    expect(rows.map((row) => row.dataset.choiceId)).toEqual([...HOSTED_AGENT_SCOPES]);
    const initiate = rows.find((row) => row.dataset.choiceId === "workspace:initiate");
    const box = initiate?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(box).not.toBeNull();
    // 기본 요청에 섞이지 않는다: 사람이 직접 켜야 한다.
    expect(box?.checked).toBe(false);
    expect(box?.disabled).toBe(false);

    await selectTwoChannels();
    const phrase = "먼저 제안";
    expect(initiate?.textContent).toContain(phrase);
    const sentence = () =>
      document.querySelector('[data-testid="hosted-consequence"]')?.textContent ?? "";
    expect(sentence()).not.toContain(phrase);
    await act(async () => {
      box?.click();
    });
    expect(box?.checked).toBe(true);
    expect(sentence()).toContain(phrase);
  });

  it("기본값에는 모자란 권한이 없고, 부른 글 읽기를 끄면 무엇을 켜야 하는지 말한다 (#8068)", async () => {
    mountWizard("그록봇");
    await waitFor(
      () => document.querySelector('[data-testid="hosted-scopes-row"]') !== null,
      "scope rows"
    );
    const missing = () => document.querySelector('[data-testid="hosted-scopes-missing"]');
    expect(missing()).toBeNull();
    const jobs = document.querySelector<HTMLInputElement>(
      '[data-testid="hosted-scopes-row"][data-choice-id="agent:jobs:read"] input'
    );
    expect(jobs?.checked).toBe(true);
    await act(async () => {
      jobs?.click();
    });
    expect(missing()?.textContent).toContain("자기에게 온 글과 맡긴 일 읽기");
    expect(missing()?.textContent).not.toContain("진행 알리고 답하기");
  });
});
