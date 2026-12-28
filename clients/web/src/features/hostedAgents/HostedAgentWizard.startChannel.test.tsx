// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchRoster, listChannels } from "@momo/core/lib/api";
import {
  confirmHostedConnection,
  createHostedConnection,
  getHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { HOSTED_AGENT_PORT_AUDIENCE } from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HostedAgentWizard } from "./HostedAgentWizard";
import { hostedConnectionQueryKey } from "./hostedCredentialScope";
import type { HostedWizardLaunch } from "./hostedWizardLaunch";

// =============================================================================
// #8037 — 채널에서 연 연결 창. 처음부터 끝까지 누르는 길은 실제 브라우저 시험
// (`features/channels/connectAgentInChannel.browser.test.ts`)이 보고, 여기는 그 길에 안 나오는 갈래만 본다:
// 이름이 서버에서만 겹칠 때 · 사람이 지은 이름이 겹칠 때 · 값 카드가 언제 저절로 내려가는가.
// =============================================================================

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(),
  confirmHostedConnection: vi.fn(),
}));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  fetchWorkspace: vi.fn(async () => ({ id: WS, slug: "t", name: "새벽팀", updatedAtMs: 0, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "" })),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: vi.fn(),
  listChannels: vi.fn(),
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "019f9a01-0000-7000-8000-000000000404";
const CONNECTION = "019f9a01-0000-7000-8000-0000000005c1";
const CREDENTIAL = "019f9a01-0000-7000-8000-0000000006e1";
const GENERAL = "00000000-0000-7000-8000-000000000201";
const NEW_VALUE = "fixture-new-value";

const wire = (over: Record<string, unknown> = {}) => ({
  id: CONNECTION,
  agentMemberId: AGENT,
  status: "pairing_pending",
  authMode: "static_bearer",
  audience: HOSTED_AGENT_PORT_AUDIENCE,
  approvedChannelIds: [],
  approvedScopes: [],
  createdAtMs: Date.now(),
  updatedAtMs: Date.now(),
  ...over,
});
const issuance = () =>
  ({
    connection: wire(),
    pairingCredential: "fixture-first-value",
    pairingExpiresAtMs: Date.now() + 15 * 60_000,
  }) as never;
const LAUNCH: HostedWizardLaunch = {
  presetId: "generic",
  displayName: "에이전트",
  handle: "agent",
  seedNumber: 1,
  autoAdvance: "create",
  startChannelId: GENERAL,
};

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mount(launch: HostedWizardLaunch) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const session = {
    session: { member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" } },
    workspaceId: WS,
  } as unknown as SessionContextValue;
  act(() =>
    root!.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          MemoryRouter,
          null,
          createElement(
            QueryClientProvider,
            { client },
            createElement(
              SessionProvider,
              { value: session },
              createElement(HostedAgentWizard, { open: true, onOpenChange: () => undefined, launch })
            )
          )
        ),
      })
    )
  );
}

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => {
  vi.mocked(listHostedConnections).mockReset().mockResolvedValue({ connections: [] });
  vi.mocked(getHostedConnection).mockReset().mockResolvedValue({ connection: wire(), cleanupArtifacts: [] } as never);
  vi.mocked(createHostedConnection).mockReset();
  vi.mocked(confirmHostedConnection).mockReset();
  vi.mocked(fetchRoster).mockReset().mockResolvedValue([]);
  vi.mocked(listChannels)
    .mockReset()
    .mockResolvedValue([{ id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false }]);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = "";
});

const sentHandles = () => vi.mocked(createHostedConnection).mock.calls.map(([, body]) => body.handle);

describe("저절로 채운 이름 (#8037)", () => {
  it("명부에 없는 멤버와 겹쳐 서버가 409로 답하면 다음 번호로 다시 묻고, 붙여 넣을 글이 한 번 더 붙인다고 미리 말한다", async () => {
    vi.mocked(createHostedConnection)
      .mockRejectedValueOnce(new ApiError(409, "agent handle already exists"))
      .mockResolvedValueOnce(issuance());
    mount(LAUNCH);
    await waitFor(() => expect(byId("hosted-pairing-card")).not.toBeNull());
    expect(sentHandles()).toEqual(["agent", "agent-2"]);
    expect(vi.mocked(createHostedConnection).mock.calls[1]?.[1].displayName).toBe("에이전트 2");
    expect(byId("hosted-wizard-agent-chip")?.textContent).toBe("에이전트 2");
    expect(byId("hosted-agent-wizard")?.textContent).toContain("승인한 뒤 한 번 더 붙여 넣어요");
  });

  it("비서는 겹쳐도 주인의 이름을 지킨 채 다음 번호로 이어 간다 (#8092)", async () => {
    vi.mocked(createHostedConnection)
      .mockRejectedValueOnce(new ApiError(409, "agent handle already exists"))
      .mockRejectedValueOnce(new ApiError(409, "agent handle already exists"))
      .mockResolvedValueOnce(issuance());
    mount({ ...LAUNCH, presetId: "grok", displayName: "한지후의 그록봇", handle: "jihu-grokbot" });
    await waitFor(() => expect(byId("hosted-pairing-card")).not.toBeNull());
    expect(vi.mocked(createHostedConnection).mock.calls.map(([, body]) => [body.displayName, body.handle])).toEqual([
      ["한지후의 그록봇", "jihu-grokbot"],
      ["한지후의 그록봇 2", "jihu-grokbot-2"],
      ["한지후의 그록봇 3", "jihu-grokbot-3"],
    ]);
  });

  it("번호가 붙지 않은 이름(사람이 지었거나 정해진 이름)은 바꾸지 않고 겹쳤다고 말한다", async () => {
    vi.mocked(createHostedConnection).mockRejectedValue(new ApiError(409, "agent handle already exists"));
    mount({ ...LAUNCH, seedNumber: undefined });
    await waitFor(() => expect(byId("hosted-wizard-failure")).not.toBeNull());
    expect(sentHandles()).toEqual(["agent"]);
    // 고칠 수 있게 채워진 칸이 선다.
    expect((byId("hosted-handle") as HTMLInputElement).value).toBe("agent");
  });

  it("번호를 올려도 계속 겹치면 멈추고, 다른 오류는 다시 묻지 않는다", async () => {
    vi.mocked(createHostedConnection).mockRejectedValue(new ApiError(409, "taken"));
    mount(LAUNCH);
    await waitFor(() => expect(byId("hosted-wizard-failure")).not.toBeNull());
    expect(sentHandles()).toEqual(["agent", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"]);
    act(() => root?.unmount());
    host?.remove();
    vi.mocked(createHostedConnection).mockReset().mockRejectedValue(new ApiError(500, "boom"));
    mount(LAUNCH);
    await waitFor(() => expect(byId("hosted-wizard-failure")).not.toBeNull());
    expect(sentHandles()).toEqual(["agent"]);
  });
});

describe("두 번째 값은 상대가 쓴 뒤에만 저절로 내려간다 (#8037)", () => {
  async function approve(answer: Record<string, unknown>) {
    vi.mocked(createHostedConnection).mockResolvedValue(issuance());
    mount(LAUNCH);
    await waitFor(() => expect(byId("hosted-pairing-card")).not.toBeNull());
    act(() => {
      client.setQueryData(hostedConnectionQueryKey(WS, CONNECTION), wire({ status: "detected" }) as never);
    });
    await waitFor(() => expect(byId("hosted-confirm")?.getAttribute("aria-disabled")).toBeNull());
    vi.mocked(confirmHostedConnection).mockResolvedValue({
      connection: wire({ approvedChannelIds: [GENERAL], activeCredentialId: CREDENTIAL, ...answer }),
      credentialId: CREDENTIAL,
      credential: NEW_VALUE,
      tokenType: "Bearer",
    } as never);
    act(() => byId("hosted-confirm")!.click());
    await waitFor(() => expect(byId("hosted-active-card")).not.toBeNull());
  }

  it("상대가 새 값으로 접속해 활성이 되면 값이 내려가고 불러 볼 단추가 선다", async () => {
    await approve({ status: "detected" });
    expect(vi.mocked(confirmHostedConnection).mock.calls[0]?.[2]).toMatchObject({ approvedChannelIds: [GENERAL] });
    act(() => {
      client.setQueryData(
        hostedConnectionQueryKey(WS, CONNECTION),
        wire({ status: "active", approvedChannelIds: [GENERAL], activeCredentialId: CREDENTIAL }) as never
      );
    });
    await waitFor(() => expect(byId("hosted-active-card")).toBeNull());
    expect(document.body.innerHTML).not.toContain(NEW_VALUE);
    expect(byId("hosted-test-mention")?.textContent).toBe("#general에서 불러 보기");
  });

  it("승인 응답이 처음부터 활성이면 아무도 아직 못 본 값이라 남겨 둔다", async () => {
    await approve({ status: "active" });
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(byId("hosted-active-card")).not.toBeNull();
  });
});
