// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { createHostedOauthConnection, listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { ApiError } from "@momo/core/lib/api";
import { CreateAgentFlow } from "./CreateAgentFlow";

// #3523: 「외부」를 고르면 위저드 앞에 프리셋 고르기가 서고, 고른 프리셋이 위저드 시작 값이 된다.
// 추천은 감지가 앱을 봤을 때만, 웹에서도 프리셋은 고를 수 있다, dots 는 눌러도 아무 데도 안 간다.

const probe = vi.hoisted(() => ({ value: { desktop: false, ready: true, probes: [] as unknown[] } }));
const wizardLaunch = vi.hoisted(() => ({ value: undefined as HostedWizardLaunch | null | undefined, opens: 0 }));

vi.mock("@/features/hostedAgents/useHostedAgentProbe", () => ({ useHostedAgentProbe: () => probe.value }));
vi.mock("@/features/hostedAgents/HostedAgentWizard", () => ({
  HostedAgentWizard: ({ open, launch }: { open: boolean; launch?: HostedWizardLaunch | null }) => {
    if (open) {
      wizardLaunch.value = launch;
      wizardLaunch.opens += 1;
    }
    return open ? createElement("div", { "data-testid": "fake-wizard" }) : null;
  },
}));
vi.mock("@/features/agentHub/CreateAgentDialog", () => ({ CreateAgentDialog: () => null }));
vi.mock("@/features/welcome/harnessLogin/SubscriptionAgentStart", () => ({ SubscriptionAgentStart: () => null }));
vi.mock("@/features/welcome/SubscriptionAgentEntry", () => ({ useSubscriptionEntryState: () => "desktop-only" }));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
  createHostedOauthConnection: vi.fn(),
}));
const offline = vi.hoisted(() => ({ value: false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => offline.value }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: () => true,
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  offline.value = false;
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] });
});

const WS = "00000000-0000-7000-8000-000000000001";
const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } },
  workspaceId: WS,
} as unknown as SessionContextValue;

let host: HTMLElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = root = null;
  document.body.innerHTML = "";
  wizardLaunch.value = undefined;
  wizardLaunch.opens = 0;
});

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(
          SessionProvider,
          { value: session },
          createElement(CreateAgentFlow, { open: true, onOpenChange: () => {}, mayCreate: true })
        )
      )
    );
  });
}

async function toPicker() {
  // #6917: 고르는 창은 서버 값(`oauthAvailable`)을 다 읽은 뒤에만 「다른 곳에서 도는 에이전트」를 연다.
  await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
  await act(() => new Promise((done) => setTimeout(done, 10)));
  act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
}

describe("CreateAgentFlow 외부 프리셋 (#3523)", () => {
  it("웹: 추천 없이 그록봇·일반을 고를 수 있고 dots 는 곧 지원으로 잠긴다", async () => {
    probe.value = { desktop: false, ready: true, probes: [] };
    mount();
    await toPicker();
    expect(q("external-preset-picker")).not.toBeNull();
    expect(q("external-preset-grok")?.getAttribute("data-state")).toBe("available");
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBeNull();
    expect(q("external-preset-grok-badge")).toBeNull();
    expect(q("external-preset-dots")?.getAttribute("aria-disabled")).toBe("true");
    expect(q("external-preset-dots-badge")?.textContent).toBe("곧 지원");
    act(() => fireEvent.click(q("external-preset-dots") as HTMLElement));
    expect(q("fake-wizard")).toBeNull();
    expect(q("external-preset-picker")).not.toBeNull();
    act(() => fireEvent.click(q("external-preset-generic") as HTMLElement));
    expect(q("fake-wizard")).not.toBeNull();
    expect(wizardLaunch.value).toEqual({ presetId: "generic", displayName: "", handle: "" });
  });

  it("데스크탑에서 앱이 보이면 그록봇이 추천이고 위저드에 이름·핸들이 프리필된다", async () => {
    probe.value = { desktop: true, ready: true, probes: [{ id: "grok", bundlePresent: true, processRunning: false }] };
    mount();
    await toPicker();
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBe("true");
    expect(q("external-preset-grok-badge")?.textContent).toBe("추천");
    act(() => fireEvent.click(q("external-preset-grok") as HTMLElement));
    expect(wizardLaunch.value).toEqual({ presetId: "grok", displayName: "그록봇", handle: "grokbot" });
  });

  it("데스크탑에서 앱을 못 찾았으면 추천하지 않고 이어갈 수 있다", async () => {
    probe.value = { desktop: true, ready: true, probes: [{ id: "grok", bundlePresent: false, processRunning: false }] };
    mount();
    await toPicker();
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBeNull();
    expect(q("external-preset-grok")?.textContent).toContain("이 컴퓨터에서는 앱을 찾지 못했어요");
    expect(q("external-preset-grok")?.getAttribute("data-state")).toBe("available");
  });
});

// #6903 (ADR-0162 증보 11 OA1, 시안 12-11 2판 X-1 · X-2): 서버가 `oauthAvailable: true`를 알려 줄 때만 주소 연결 창이 선다.
describe("CreateAgentFlow 주소 연결 (#6903)", () => {
  const created = (createdAtMs: number) => ({
    connection: {
      id: "00000000-0000-4000-8000-000000000001",
      agentMemberId: "00000000-0000-4000-8000-000000000002",
      status: "pairing_pending", authMode: "oauth", audience: "/v1/mcp/agent-port",
      approvedChannelIds: [], approvedScopes: [], createdAtMs, updatedAtMs: createdAtMs,
      authorizationExpiresAtMs: createdAtMs + 900_000,
    },
    authorizationExpiresAtMs: createdAtMs + 900_000,
  } as Awaited<ReturnType<typeof createHostedOauthConnection>>);

  async function toOauth(available: unknown) {
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: available });
    mount();
    await toPicker();
  }

  function toName() {
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    act(() => {
      fireEvent.change(q("oauth-display-name") as HTMLElement, { target: { value: "Agent" } });
      fireEvent.change(q("oauth-handle") as HTMLElement, { target: { value: "agent" } });
    });
  }

  it("값이 참이 아니면 지금 창 그대로다(주소 연결 줄도, 새 창도 없음)", async () => {
    for (const available of [undefined, false, "true"]) {
      await toOauth(available);
      expect(q("oauth-connect")).toBeNull();
      expect(q("external-preset-picker")).not.toBeNull();
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("값을 읽는 동안에는 고를 수 없고, 다 읽은 뒤에 고르면 그 값대로 연다(#6917 M2)", async () => {
    let answer: (value: unknown) => void = () => {};
    vi.mocked(listHostedConnections).mockReturnValue(new Promise((done) => (answer = done)));
    mount();
    await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    expect(q("external-preset-picker")).toBeNull();
    expect(q("oauth-connect")).toBeNull();
    await act(async () => answer({ connections: [], oauthAvailable: true }));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    expect(q("oauth-connect")).not.toBeNull();
    expect(q("external-preset-picker")).toBeNull();
  });

  it("오프라인이라 값을 읽지 못하고 멈춰 있으면 잠그지 않고 지금 흐름으로 간다(#6917 M2)", () => {
    onlineManager.setOnline(false);
    try {
      mount();
      act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
      expect(q("external-preset-picker")).not.toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("X-1: 방법은 주소 연결이 먼저 골라져 있고, 연결 값을 고르면 지금 흐름이 열린다", async () => {
    await toOauth(true);
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
    expect((document.getElementById("oauth-method-address") as HTMLInputElement).checked).toBe(true);
    expect(q("oauth-method-address-tag")?.textContent).toBe("Recommended");
    expect(q("oauth-method-credential-tag")).toBeNull();
    expect(document.activeElement?.textContent).toBe("How do you want to connect?");
    expect(q("oauth-connect-counter")?.textContent).toBe("1 / 5 · Method");
    act(() => fireEvent.click(document.getElementById("oauth-method-credential") as HTMLElement));
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    expect(q("oauth-connect")).toBeNull();
    expect(q("external-preset-picker")).not.toBeNull();
  });

  it("X-1 · X-2: 이름 검사는 지금 창 문장, 두 번 눌러도 한 번 만들고, 복사하면 주 단추가 넘어간다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    let resolve: (value: Awaited<ReturnType<typeof createHostedOauthConnection>>) => void = () => {};
    vi.mocked(createHostedOauthConnection).mockReturnValue(new Promise((done) => (resolve = done)));
    await toOauth(true);
    q("oauth-continue")?.focus();
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    expect(document.activeElement?.textContent).toBe("What should we call it?");
    act(() => fireEvent.click(q("oauth-submit") as HTMLElement));
    expect(document.body.textContent).toContain("에이전트가 뭐라고 불릴지 입력하세요.");
    expect(createHostedOauthConnection).not.toHaveBeenCalled();
    act(() => fireEvent.click(q("oauth-back") as HTMLElement));
    toName();
    await act(async () => {
      fireEvent.click(q("oauth-submit") as HTMLElement);
      fireEvent.click(q("oauth-submit") as HTMLElement);
    });
    expect(createHostedOauthConnection).toHaveBeenCalledTimes(1);
    expect(createHostedOauthConnection).toHaveBeenCalledWith(WS, { displayName: "Agent", handle: "agent" });
    expect(q("oauth-submit")?.getAttribute("aria-busy")).toBe("true");
    expect(q("oauth-back")?.getAttribute("aria-disabled")).toBe("true");
    q("oauth-submit")?.focus();
    await act(async () => resolve(created(Date.now())));
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("address");
    expect(document.activeElement?.textContent).toBe("Copy the address and paste it into that service");
    expect(q("oauth-address")?.textContent).toBe(`${window.location.origin}/v1/mcp/agent-port`);
    expect(q("oauth-due")?.textContent).toContain("After 15 minutes");
    expect(q("oauth-pasted")?.className).toContain("bg-surface-muted");
    await act(async () => fireEvent.click(q("oauth-copy") as HTMLElement));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/v1/mcp/agent-port`);
    expect(q("oauth-copy")?.textContent).toBe("Copied");
    expect(q("oauth-pasted")?.className).toContain("bg-primary");
    // #6917: 「붙여 넣었어요」 뒤에는 창을 닫지 않고 기다림 장(X-3)으로 잇는다.
    act(() => fireEvent.click(q("oauth-pasted") as HTMLElement));
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("waiting");
    expect(q("oauth-connect-counter")?.textContent).toBe("4 / 5 · Wait for approval");
  });

  it("만들기 실패: 이름은 남고, 거절 · 권한 · 일시 오류가 다른 문장으로, 오프라인이면 막힌다", async () => {
    await toOauth(true);
    toName();
    for (const [error, retry] of [[new ApiError(400, "HTTP 400"), false], [new ApiError(403, "HTTP 403"), false], [new ApiError(503, "HTTP 503"), true]] as const) {
      vi.mocked(createHostedOauthConnection).mockRejectedValueOnce(error);
      await act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
      const sentence = error.status === 400 ? "isn’t accepting address connections" : error.status === 403 ? "관리자" : "잠시 뒤";
      const banner = await waitFor(() => {
        expect(q("oauth-create-failed")?.textContent).toContain(sentence);
        return q("oauth-create-failed");
      });
      expect(banner?.querySelector("button") !== null).toBe(retry);
      expect((q("oauth-display-name") as HTMLInputElement).value).toBe("Agent");
    }
    act(() => root?.unmount());
    offline.value = true;
    await toOauth(true);
    toName();
    expect(q("oauth-connect-offline")).not.toBeNull();
    expect(q("oauth-submit")?.getAttribute("aria-disabled")).toBe("true");
    vi.mocked(createHostedOauthConnection).mockClear();
    await act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
    expect(createHostedOauthConnection).not.toHaveBeenCalled();
  });
});
