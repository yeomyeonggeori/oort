// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, listChannels, login, type Channel, type LoginResponse } from "@momo/core/lib/api";
import {
  approveHostedOauthConsent,
  denyHostedOauthConsent,
  previewHostedOauthConsent,
} from "@momo/core/features/hostedAgents/api";
import type { OauthConsentPreview } from "@momo/core/features/hostedAgents/oauthConsent";
import { OAuthConsentRoute } from "./OAuthConsentRoute";

const REQUEST = "preview-example";
const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const CONN_1 = "00000000-0000-7000-8000-0000000000c1";
const CONN_2 = "00000000-0000-7000-8000-0000000000c2";
const AGENT_1 = "00000000-0000-7000-8000-0000000000a1";
const AGENT_2 = "00000000-0000-7000-8000-0000000000a2";
const CH_GENERAL = "00000000-0000-7000-8000-000000000201";
const CH_LOCKED = "00000000-0000-7000-8000-000000000202";

const ALL_SCOPES: OauthConsentPreview["requestedScopes"] = [
  "agent:port:connect",
  "agent:inbox:read",
  "messages:read",
  "messages:write",
  "agent:jobs:read",
  "agent:runs:callback",
  "workspace:propose",
  "workspace:initiate",
];

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  previewHostedOauthConsent: vi.fn(),
  approveHostedOauthConsent: vi.fn(),
  denyHostedOauthConsent: vi.fn(),
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: vi.fn(async () => ({
      id: WS,
      slug: "dawn",
      name: "Dawn Team",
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
    login: vi.fn(),
    fetchRoster: vi.fn(async () => []),
    listChannels: vi.fn(),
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

const signedInSession: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    displayName: "Han Jihu",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

function makePreview(over: Partial<OauthConsentPreview> = {}): OauthConsentPreview {
  return {
    clientId: "https://chatgpt.com/oauth/client.json",
    redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    resource: "https://oort.dawn.example/v1/mcp/agent-port",
    issuer: "https://oort.dawn.example",
    requestedScopes: ALL_SCOPES,
    expiresAtMs: Date.now() + 300_000,
    candidates: [
      {
        connectionId: CONN_1,
        agentMemberId: AGENT_1,
        agentDisplayName: "Dots",
        createdAtMs: Date.now() - 180_000,
      },
    ],
    ...over,
  };
}

function makeChannels(count = 2): Channel[] {
  const base: Channel[] = [
    {
      id: CH_GENERAL,
      workspaceId: WS,
      name: "general",
      kind: "public",
      muted: false,
      browseListed: true,
    },
    {
      id: CH_LOCKED,
      workspaceId: WS,
      name: "hiring",
      kind: "private",
      muted: false,
      browseListed: false,
    },
  ];
  for (let i = base.length; i < count; i += 1) {
    base.push({
      id: `00000000-0000-7000-8000-0000000002${String(i + 1).padStart(2, "0")}`,
      workspaceId: WS,
      name: `team-${i}`,
      kind: "public",
      muted: false,
      browseListed: true,
    });
  }
  return base;
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    if (check()) return;
    await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
      else await new Promise((resolve) => setTimeout(resolve, 1));
    });
  }
  throw new Error(`waitFor ${label}`);
}

function mountRoute(props: {
  missing?: boolean;
  status?: "restoring" | "anonymous" | "signed-in";
  session?: LoginResponse | null;
  onLoggedIn?: (session: LoginResponse) => void;
} = {}): { host: HTMLElement; rerender: (next: typeof props) => void } {
  window.history.replaceState(null, "", props.missing ? "/oauth/consent" : `/oauth/consent?request=${REQUEST}`);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const renderWith = (p: typeof props) => {
    const tree: ReactElement = createElement(
      QueryClientProvider,
      { client },
      createElement(OAuthConsentRoute, {
        status: p.status ?? "signed-in",
        session: p.session === undefined ? signedInSession : p.session,
        onLoggedIn: p.onLoggedIn ?? (() => undefined),
      })
    );
    act(() => {
      mountedRoot?.render(tree);
    });
  };
  renderWith(props);
  return { host, rerender: renderWith };
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", `/oauth/consent?request=${REQUEST}`);
  vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview());
  vi.mocked(listChannels).mockResolvedValue(makeChannels());
  vi.mocked(approveHostedOauthConsent).mockResolvedValue({
    redirectTo: "https://chatgpt.com/connector_platform_oauth_redirect?code=ok",
    connectionId: CONN_1,
  });
  vi.mocked(denyHostedOauthConsent).mockResolvedValue({
    redirectTo: "https://chatgpt.com/connector_platform_oauth_redirect?error=access_denied",
    connectionId: CONN_1,
  });
});

afterEach(() => {
  vi.useRealTimers();
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("OAuthConsentRoute 한 장 카드 (#8092)", () => {
  it("채널은 빈 채로 열리고, 고르기 전에는 승인 단추가 막히며 안내 한 줄이 보인다", async () => {
    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`) !== null,
      "channel pills"
    );

    const approve = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')!;
    const deny = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')!;
    const generalPill = host.querySelector<HTMLButtonElement>(
      `[data-testid="oauth-channel-pill-${CH_GENERAL}"]`
    )!;
    const lockedPill = host.querySelector<HTMLButtonElement>(
      `[data-testid="oauth-channel-pill-${CH_LOCKED}"]`
    )!;

    // 채널은 빈 채로 열리고 승인은 비활성, 거부는 활성.
    expect(generalPill.getAttribute("aria-pressed")).toBe("false");
    expect(deny.disabled).toBe(false);
    expect(host.querySelector('[data-testid="oauth-consent-channel-hint"]')?.textContent).toBe(
      "Choose at least one channel"
    );

    // 고르기 전 승인을 눌러도 요청이 나가지 않는다.
    await act(async () => { approve.click(); });
    expect(approveHostedOauthConsent).not.toHaveBeenCalled();
    expect(approve.disabled).toBe(true);

    // 잠긴 채널을 누르면 사유가 보이고 승인은 여전히 막힌다.
    act(() => lockedPill.click());
    expect(approve.disabled).toBe(true);
    expect(host.querySelector('[data-testid="oauth-consent-channel-hint"]')?.textContent).not.toBe(
      "Choose at least one channel"
    );

    // 채널을 고르면 승인이 열린다.
    act(() => generalPill.click());
    expect(generalPill.getAttribute("aria-pressed")).toBe("true");
    expect(approve.disabled).toBe(false);
  });

  it("첫 화면은 사람 말 셋과 호스트만 보이고, 「자세히」에 모든 권한 스위치와 주소 넷이 있다", async () => {
    const preview = makePreview();
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(preview);

    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector('[data-testid="oauth-consent-capabilities"]') !== null,
      "capabilities"
    );

    // 첫 화면 호스트와 사람 말 셋.
    expect(host.querySelector('[data-testid="oauth-consent-host"]')?.textContent).toBe(
      "chatgpt.com"
    );
    const caps = [...host.querySelectorAll('[data-testid="oauth-consent-capabilities"] li')];
    expect(caps).toHaveLength(3);
    expect(caps.map((li) => li.getAttribute("data-capability"))).toEqual(["call", "past", "make"]);

    // 「자세히」는 처음엔 접혀 있다.
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="oauth-details-toggle"]')!;
    const panel = host.querySelector<HTMLElement>('[data-testid="oauth-details-panel"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);

    // 펼치면 여덟 권한 스위치와 운영자 등록 주소 넷이 모두 보인다.
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);

    const switches = [
      ...host.querySelectorAll<HTMLButtonElement>('[data-testid="oauth-scopes"] [role="switch"]'),
    ];
    expect(switches).toHaveLength(ALL_SCOPES.length);
    // 첫 권한(connect)은 끌 수 없고, 나머지 optional 권한을 끄면 첫 화면 사람 말이 바로 바뀐다.
    expect(switches[0]?.disabled).toBe(true);
    const pastSwitch = switches[2]!; // messages:read
    act(() => pastSwitch.click());
    expect(
      host
        .querySelector('[data-capability="past"]')
        ?.getAttribute("data-active")
    ).toBe("false");

    const factsText = host.querySelector('[data-testid="oauth-consent-facts"]')?.textContent ?? "";
    expect(factsText).toContain(preview.redirectUri);
    expect(factsText).toContain(preview.clientId);
    expect(factsText).toContain(preview.resource);
    expect(factsText).toContain(preview.issuer);
  });

  it("채널이 8개를 넘으면 접고, 펼치기 알약으로 나머지를 연다", async () => {
    vi.mocked(listChannels).mockResolvedValue(makeChannels(11));
    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector('[data-testid="oauth-channels-more"]') !== null,
      "channels fold"
    );

    const more = host.querySelector<HTMLButtonElement>('[data-testid="oauth-channels-more"]')!;
    expect(more.textContent).toBe("+3 more");
    expect(host.querySelectorAll('[data-testid^="oauth-channel-pill-"]')).toHaveLength(8);

    act(() => more.click());
    expect(host.querySelectorAll('[data-testid^="oauth-channel-pill-"]')).toHaveLength(11);
  });

  it("기다리는 연결이 둘이면 미리 고르지 않고, 고르기 전에는 승인 · 거부 모두 막힌다", async () => {
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(
      makePreview({
        candidates: [
          {
            connectionId: CONN_1,
            agentMemberId: AGENT_1,
            agentDisplayName: "Dots",
            createdAtMs: Date.now() - 180_000,
          },
          {
            connectionId: CONN_2,
            agentMemberId: AGENT_2,
            agentDisplayName: "Pickle",
            createdAtMs: Date.now() - 480_000,
          },
        ],
      })
    );

    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector(`[data-testid="oauth-candidate-${CONN_1}"]`) !== null,
      "candidates"
    );

    const c1 = host.querySelector<HTMLInputElement>(`[data-testid="oauth-candidate-${CONN_1}"]`)!;
    const c2 = host.querySelector<HTMLInputElement>(`[data-testid="oauth-candidate-${CONN_2}"]`)!;
    const approve = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')!;
    const deny = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')!;

    expect(c1.checked).toBe(false);
    expect(c2.checked).toBe(false);
    expect(approve.disabled).toBe(true);
    expect(deny.disabled).toBe(true);

    // 하나를 고르면 거부가 열리고, 채널까지 고르면 승인이 열린다.
    act(() => c2.click());
    expect(c2.checked).toBe(true);
    expect(deny.disabled).toBe(false);
    expect(approve.disabled).toBe(true);

    await waitFor(
      () => host.querySelector(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`) !== null,
      "general pill"
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`)
        ?.click()
    );
    expect(approve.disabled).toBe(false);
  });

  it("로그인 전 · 만료 · 대기 연결 없음 · 열 수 없음(비관리자 등) · 이미 처리됨 · 누락 장면을 그린다", async () => {
    // 1) 로그인 전 한 장 카드
    const { host } = mountRoute({ status: "anonymous", session: null });
    expect(host.querySelector('[data-testid="oauth-consent-login-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="oauth-consent-signin"]')).not.toBeNull();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host.remove();

    // 2) 만료
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(
      makePreview({ expiresAtMs: Date.now() - 10_000 })
    );
    const expired = mountRoute().host;
    await waitFor(
      () => expired.querySelector('[data-testid="oauth-consent-expired"]') !== null,
      "expired"
    );
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    expired.remove();

    // 3) 대기 연결 없음
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview({ candidates: [] }));
    const noCand = mountRoute().host;
    await waitFor(
      () => noCand.querySelector('[data-testid="oauth-consent-no-candidate"]') !== null,
      "no-candidate"
    );
    expect(noCand.querySelector('[data-testid="oauth-open-workspace"]')).not.toBeNull();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    noCand.remove();

    // 4) 열 수 없음(404/403 non-enumerable) + 다른 계정으로 로그인 단추
    vi.mocked(previewHostedOauthConsent).mockRejectedValue(new ApiError(404, "not found"));
    const unavail = mountRoute().host;
    await waitFor(
      () => unavail.querySelector('[data-testid="oauth-consent-unavailable"]') !== null,
      "unavailable"
    );
    expect(unavail.querySelector('[data-testid="oauth-switch-account"]')).not.toBeNull();
    act(() => {
      unavail.querySelector<HTMLButtonElement>('[data-testid="oauth-switch-account"]')?.click();
    });
    expect(unavail.querySelector('[data-testid="oauth-consent-login-card"]')).not.toBeNull();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    unavail.remove();

    // 5) 이미 처리됨(409)
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview());
    vi.mocked(denyHostedOauthConsent).mockRejectedValue(new ApiError(409, "already decided"));
    const decidedHost = mountRoute().host;
    await waitFor(
      () => decidedHost.querySelector('[data-testid="oauth-consent-deny"]') !== null,
      "deny ready"
    );
    act(() => {
      decidedHost.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')?.click();
    });
    await waitFor(
      () => decidedHost.querySelector('[data-testid="oauth-consent-already-decided"]') !== null,
      "already-decided"
    );
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    decidedHost.remove();

    // 6) 요청 id 누락
    const missing = mountRoute({ missing: true }).host;
    expect(missing.querySelector('[data-testid="oauth-consent-missing"]')).not.toBeNull();
  });

  it.each(["approve", "deny"] as const)("%s 뒤에는 결정을 다시 보낼 수 없다", async (action) => {
    const send = action === "approve" ? approveHostedOauthConsent : denyHostedOauthConsent;
    vi.mocked(send).mockResolvedValue({ connectionId: CONN_1, redirectTo: window.location.origin + "/oauth/consent#done" });
    const { host } = mountRoute();
    const pill = () => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`);
    await waitFor(() => pill() !== null, "channel");
    if (action === "approve") act(() => pill()!.click());
    act(() => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-consent-${action}"]`)!.click());
    await waitFor(() => host.querySelector('[data-testid="oauth-consent-returning"]') !== null, "returning");
    expect(host.querySelector('[data-testid="oauth-consent-returning"]')?.getAttribute("data-outcome")).toBe(action);
    expect(host.querySelector('[data-testid="oauth-consent-approve"]')).toBeNull();
    expect(host.querySelector('[data-testid="oauth-consent-deny"]')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("로그인 뒤 0.4초 안에 단추를 바로 눌러도 첫 누름을 세지 않고, 0.4초 뒤에 누르면 결정한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview());
    vi.mocked(denyHostedOauthConsent).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(login).mockResolvedValue(signedInSession);

    const onLoggedIn = vi.fn();
    const { host, rerender } = mountRoute({
      status: "anonymous",
      session: null,
      onLoggedIn,
    });

    const email = host.querySelector<HTMLInputElement>("#oauth-login-email")!;
    const password = host.querySelector<HTMLInputElement>("#oauth-login-password")!;
    const submit = host.querySelector<HTMLButtonElement>('[data-testid="oauth-login-submit"]')!;

    // React controlled input 값 채우기
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(email, "jihu@dawn.example");
      email.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(password, "pw-value");
      password.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      submit.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoggedIn).toHaveBeenCalledWith(signedInSession);

    // 같은 인스턴스에서 세션이 채워지며 승인 카드로 전환
    rerender({ status: "signed-in", session: signedInSession, onLoggedIn });
    await waitFor(
      () => host.querySelector(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`) !== null,
      "post-login consent"
    );

    // 로그인 후 150ms: 앞 단추(login)가 내려간 직후라 0.4초 안에 누른 단추는 무시된다.
    vi.advanceTimersByTime(150);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')?.click();
    });
    expect(denyHostedOauthConsent).not.toHaveBeenCalled();

    // 400ms가 지나면 정상 동작한다.
    vi.advanceTimersByTime(300);
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')?.click();
    });
    await waitFor(
      () => vi.mocked(denyHostedOauthConsent).mock.calls.length === 1,
      "deny after guard interval"
    );
  });

  it("일회용 request 봉투는 화면 · 저장소 어디에도 남지 않고, 좁은 폭(402x714)에서도 카드 · 하단 단추가 함께 존재한다", async () => {
    Object.defineProperty(window, "innerWidth", { value: 402, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 714, configurable: true });

    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector('[data-testid="oauth-consent-card"]') !== null,
      "narrow card"
    );
    // 「자세히」를 열어도 일회용 request 봉투는 DOM 어디에도 없다.
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-details-toggle"]')?.click();
    });

    expect(host.innerHTML).not.toContain(REQUEST);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(window.location.search).toBe("");
    expect(host.querySelector('[data-testid="oauth-consent-scroll"]')).not.toBeNull();
    expect(host.querySelector("footer")).not.toBeNull();
    expect(host.querySelector('[data-testid="oauth-consent-deny"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="oauth-consent-approve"]')).not.toBeNull();
  });
});
