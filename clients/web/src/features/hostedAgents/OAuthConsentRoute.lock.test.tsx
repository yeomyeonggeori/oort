// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { previewHostedOauthConsent } from "@momo/core/features/hostedAgents/api";
import type { OauthConsentPreview } from "@momo/core/features/hostedAgents/oauthConsent";
import { OAuthConsentRoute } from "./OAuthConsentRoute";

const REQUEST = "signed.envelope.value";
const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const GENERAL = "00000000-0000-7000-8000-000000000201";

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  previewHostedOauthConsent: vi.fn(),
  approveHostedOauthConsent: vi.fn(() => new Promise(() => undefined)),
  denyHostedOauthConsent: vi.fn(),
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
    listChannels: vi.fn(async () => [
      {
        id: GENERAL,
        workspaceId: WS,
        name: "general",
        kind: "public",
        muted: false,
      },
    ]),
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useBrowserOffline: () => false,
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

const session: LoginResponse = {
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
};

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

function mountRoute(): HTMLElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(OAuthConsentRoute, {
      status: "signed-in",
      session,
      onLoggedIn: () => undefined,
    })
  );
  act(() => {
    mountedRoot?.render(tree);
  });
  return host;
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  window.history.replaceState(
    null,
    "",
    `/oauth/consent?request=${REQUEST}`
  );
  vi.mocked(previewHostedOauthConsent).mockResolvedValue({
    clientId: "grok-bot",
    redirectUri: "https://grok.example/callback",
    resource: "https://oort.example/v1/mcp/agent-port",
    issuer: "https://oort.example",
    requestedScopes: ["agent:port:connect", "messages:write"],
    expiresAtMs: Date.now() + 60_000,
    candidates: [
      {
        connectionId: CONNECTION,
        agentMemberId: AGENT,
        agentDisplayName: "Grok 리서치",
        createdAtMs: 10,
      },
    ],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("OAuthConsentRoute ChoiceList 잠금", () => {
  it("주 단추(허용)가 오른쪽 끝이고 Tab과 읽기 차례도 같다", async () => {
    const host = mountRoute();
    await waitFor(
      () => host.querySelector('[data-testid="oauth-consent-approve"]') !== null,
      "actions"
    );
    expect(
      [...host.querySelectorAll<HTMLButtonElement>('button[data-testid^="oauth-consent-"]')].map(
        (button) => button.dataset.testid
      )
    ).toEqual(["oauth-consent-deny", "oauth-consent-approve"]);
  });

  it("결정 중인 권한 목록은 native fieldset disabled 다", async () => {
    const host = mountRoute();
    await waitFor(
      () =>
        host.querySelector('[data-testid="oauth-scopes"]') !== null &&
        host.querySelector(`[data-testid="oauth-channel-pill-${GENERAL}"]`) !== null,
      "scopes and channel pill"
    );
    const unlocked = host.querySelector<HTMLFieldSetElement>(
      '[data-testid="oauth-scopes"]'
    );
    expect(unlocked?.disabled).toBe(false);
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 400);
    act(() => {
      host
        .querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${GENERAL}"]`)
        ?.click();
    });
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')
        ?.click();
    });
    await waitFor(
      () =>
        host.querySelector<HTMLFieldSetElement>('[data-testid="oauth-scopes"]')
          ?.disabled === true,
      "busy lock"
    );
    const fieldset = host.querySelector<HTMLFieldSetElement>(
      '[data-testid="oauth-scopes"]'
    );
    expect(fieldset?.disabled).toBe(true);
    expect(fieldset?.hasAttribute("aria-disabled")).toBe(false);
  });
});

// #8092: 승인 뒤에 앱이 열리는 상대(ChatGPT)에게만 「열기」까지 누르라고 말하고, 서버가 신호를 켠다고 할 때만 그 한 줄이 선다.
describe("OAuthConsentRoute 닷츠", () => {
  const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
  const SCOPES = [
    "agent:port:connect", "agent:inbox:read", "agent:jobs:read", "agent:runs:callback",
    "messages:write", "messages:read", "workspace:propose", "workspace:initiate",
  ];
  const text = (id: string) => mountedHost?.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
  async function show(over: Partial<OauthConsentPreview>, until = "oauth-consent-approve") {
    window.history.replaceState(null, "", `/oauth/consent?request=${REQUEST}`);
    const base = await previewHostedOauthConsent(WS, REQUEST);
    vi.mocked(previewHostedOauthConsent).mockResolvedValue({ ...(base as OauthConsentPreview), requestedScopes: SCOPES as OauthConsentPreview["requestedScopes"], ...over });
    const host = mountRoute();
    await waitFor(() => host.querySelector(`[data-testid="${until}"]`) !== null, until);
    return host;
  }

  it("하나만 기다리면 골라져 있고, 여덟 권한이 켜진 채 줄일 수 있다", async () => {
    const host = await show({ redirectUri: CHATGPT });
    const boxes = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="oauth-scopes"] [role="switch"]')];
    expect(boxes.map((box) => box.getAttribute("aria-checked") === "true")).toEqual(SCOPES.map(() => true));
    expect(host.querySelector('[data-testid="oauth-consent-approve"]')?.getAttribute("aria-disabled")).not.toBe("true");
    const last = boxes.at(-1)!;
    act(() => last.click());
    expect(last.getAttribute("aria-checked")).toBe("false");
  });

  it("「열기」까지 누르라는 한 줄은 ChatGPT로 돌아갈 때만 단추 위에 선다", async () => {
    const host = await show({ redirectUri: CHATGPT });
    expect(text("oauth-consent-opens")).toBe("After you approve, a prompt asks to open ChatGPT. Press “Open” to finish.");
    const line = host.querySelector('[data-testid="oauth-consent-opens"]')!;
    expect(line.compareDocumentPosition(host.querySelector('[data-testid="oauth-consent-approve"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host.remove();
    await show({ redirectUri: "https://grok.example/callback" });
    expect(text("oauth-consent-opens")).toBeNull();
  });

  it("신호 한 줄은 서버가 켠다고 할 때만 서고, 이미 붙은 앱이 있으면 그 수를 말한다", async () => {
    for (const [over, says] of [
      [{}, null],
      [{ turnsOnSignals: false, signalsReachOthers: 0 }, null],
      [{ turnsOnSignals: true, signalsReachOthers: 0 }, "Approving also turns on signals for this workspace. Calling an agent notifies the apps that signed in."],
      [{ turnsOnSignals: true, signalsReachOthers: 2 }, "Approving also turns on signals for this workspace. Calling an agent notifies the apps that signed in, including # already connected apps."],
    ] as const) {
      const host = await show({ redirectUri: CHATGPT, turnsOnSignals: undefined, signalsReachOthers: undefined, ...over });
      expect(text("oauth-consent-signals")).toBe(says?.replace("#", "2") ?? null);
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host.remove();
    }
  });

  it("시간이 지나면 ChatGPT에서 다시 누르라고 하고, 다른 상대에게는 지금 글 그대로다", async () => {
    await show({ redirectUri: CHATGPT, expiresAtMs: Date.now() - 1 }, "oauth-consent-expired");
    expect(text("oauth-consent-expired")).toContain("Press “Connect” in ChatGPT again.");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    await show({ redirectUri: "https://grok.example/callback", expiresAtMs: Date.now() - 1 }, "oauth-consent-expired");
    expect(text("oauth-consent-expired")).not.toContain("ChatGPT");
  });
});
