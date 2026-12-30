// @vitest-environment jsdom

import "@/lib/coreHost";
import { AccountQueryProvider } from "@/app/AccountQueryProvider";
import { useRestoredSession } from "@/app/session";
import { clearSession, markAuthExpired } from "@/lib/session";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, adoptAuthenticated, fetchRoster, listChannels, login, restoreSession, type Channel, type LoginResponse } from "@momo/core/lib/api";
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
    restoreSession: vi.fn(),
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
  request?: string;
  status?: "restoring" | "anonymous" | "signed-in";
  session?: LoginResponse | null;
  onLoggedIn?: (session: LoginResponse) => void;
} = {}): { host: HTMLElement; rerender: (next: typeof props) => void } {
  window.history.replaceState(null, "", props.missing ? "/oauth/consent" : `/oauth/consent?request=${props.request ?? REQUEST}`);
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
  vi.mocked(previewHostedOauthConsent).mockReset();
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

function startConsentClock() {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
}

async function advancePastGuard() {
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
}

async function submitLogin(host: HTMLElement) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    for (const [id, value] of [["email", "test@example.test"], ["password", "example"]]) {
      const input = host.querySelector(`#oauth-login-${id}`)!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="oauth-login-submit"]')!.click();
  });
}

function RestoredConsent() {
  const { status, session, signIn } = useRestoredSession();
  return <OAuthConsentRoute status={status} session={session} onLoggedIn={signIn} />;
}

describe("AccountQueryProvider 계정 교체", () => {
  afterEach(() => {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    clearSession();
  });

  it.each(["승인 화면", "404", "결정 중 401", "보는 중 만료"])("%s 뒤 새 계정으로 같은 요청만 이어 간다", async (scene) => {
    startConsentClock();
    const host = document.createElement("div");
    document.body.append(host);
    mountedHost = host;
    mountedRoot = createRoot(host);
    const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-${id}"]`);
    const wait = (id: string) => waitFor(() => find(id) !== null, id);
    const signIn = async (next: LoginResponse) => {
      await wait("consent-login-card");
      vi.mocked(restoreSession).mockResolvedValue(next);
      vi.mocked(login).mockImplementationOnce(async () => {
        adoptAuthenticated(next, "");
        return next;
      });
      await submitLogin(host);
    };
    if (scene === "404") vi.mocked(previewHostedOauthConsent).mockRejectedValueOnce(new ApiError(404, "missing"));
    act(() => mountedRoot!.render(<AccountQueryProvider><RestoredConsent /></AccountQueryProvider>));
    await signIn(signedInSession);
    await wait(scene === "404" ? "consent-unavailable" : "consent-card");
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    if (scene === "결정 중 401") {
      vi.mocked(denyHostedOauthConsent).mockRejectedValueOnce(new ApiError(401, "expired"));
      await act(async () => find("consent-deny")!.click());
    } else if (scene === "보는 중 만료") {
      act(() => markAuthExpired());
    } else {
      act(() => find("switch-account")!.click());
    }
    await wait("consent-login-card");
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    const nextPreview = makePreview();
    nextPreview.candidates[0].agentDisplayName = "Pickle";
    let resolvePreview!: (value: OauthConsentPreview) => void;
    vi.mocked(previewHostedOauthConsent).mockImplementationOnce(() => new Promise((resolve) => { resolvePreview = resolve; }));
    await signIn({
      ...signedInSession,
      member: { ...signedInSession.member, id: "00000000-0000-7000-8000-000000000102", displayName: "Second" },
    });
    await waitFor(() => vi.mocked(previewHostedOauthConsent).mock.calls.length === 2, "second preview");
    expect(previewHostedOauthConsent).toHaveBeenLastCalledWith(WS, REQUEST);
    expect(host.textContent).not.toContain("Dots");
    expect(host.textContent).not.toContain(signedInSession.member.displayName);
    await act(async () => resolvePreview(nextPreview));
    await wait("consent-card");
    expect(find("consent-title")?.textContent).toContain("Pickle");
    expect(host.textContent).toContain("Second");
    expect(location.search).toBe("");
    expect(JSON.stringify([history.state, localStorage, sessionStorage, host.innerHTML])).not.toContain(REQUEST);
  });
});

describe("OAuthConsentRoute 한 장 카드 (#8092)", () => {
  it("채널은 빈 채로 열리고, 잠긴 채널을 눌러도 승인은 열려 있다", async () => {
    const { host } = mountRoute();
    const pill = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${id}"]`);
    await waitFor(() => pill(CH_GENERAL) !== null, "channel pills");
    const approve = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')!;
    const hint = () => host.querySelector('[data-testid="oauth-consent-channel-hint"]')?.textContent;
    expect(pill(CH_GENERAL)?.getAttribute("aria-pressed")).toBe("false");
    expect(approve.getAttribute("aria-disabled")).toBeNull();
    expect(hint()).toBe("You can choose channels later");
    act(() => pill(CH_LOCKED)!.click());
    expect(approve.getAttribute("aria-disabled")).toBeNull();
    expect(hint()).not.toBe("You can choose channels later");
    act(() => pill(CH_GENERAL)!.click());
    expect(pill(CH_GENERAL)?.getAttribute("aria-pressed")).toBe("true");
    expect(hint()).toBeUndefined();
    act(() => pill(CH_GENERAL)!.click());
    expect(hint()).toBe("You can choose channels later");
  });

  it("고를 수 없는 1:1은 알약으로 세우지 않는다", async () => {
    const direct = "00000000-0000-7000-8000-000000000299";
    vi.mocked(listChannels).mockResolvedValue([
      ...makeChannels(),
      { id: direct, workspaceId: WS, name: null, kind: "dm", muted: false, browseListed: false } as unknown as Channel,
    ]);
    const { host } = mountRoute();
    const pill = (id: string) => host.querySelector(`[data-testid="oauth-channel-pill-${id}"]`);
    await waitFor(() => pill(CH_GENERAL) !== null, "channel pills");
    expect(pill(CH_LOCKED)).not.toBeNull();
    expect(pill(direct)).toBeNull();
  });

  it.each([true, false])("채널을 고르지 않아도 빈 목록으로 승인한다 (후보 채널 %s)", async (available) => {
    startConsentClock();
    vi.mocked(listChannels).mockResolvedValue(available ? makeChannels() : []);
    vi.mocked(approveHostedOauthConsent).mockImplementation(() => new Promise(() => undefined));
    const { host } = mountRoute();
    await waitFor(() => host.textContent?.includes("You can choose channels later") === true, "optional channels");
    const approve = host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')!;
    expect(approve.getAttribute("aria-disabled")).toBeNull();
    await advancePastGuard();
    await act(async () => approve.click());
    expect(approveHostedOauthConsent).toHaveBeenCalledWith(WS, expect.objectContaining({
      request: REQUEST, connectionId: CONN_1, approvedChannelIds: [],
    }));
  });

  it("이름의 길이와 방향을 가두고 HTTP 주소는 프로토콜까지 읽어 준다", async () => {
    const preview = makePreview({ redirectUri: "http://127.0.0.1:9100/path" });
    preview.candidates[0].agentDisplayName = "A\n\u2069\u202e" + "B".repeat(70);
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(preview);
    const { host } = mountRoute();
    await waitFor(() => host.querySelector("h1") !== null, "title");
    const title = host.querySelector("h1")!.textContent!;
    expect(title).toContain(`\u2068A ${"B".repeat(58)}…\u2069`);
    expect(title).not.toContain("\u202e");
    expect(title).toContain("\u2068Dawn Team\u2069");
    const address = host.querySelector('[data-testid="oauth-consent-host"]')!;
    expect(address.textContent).toBe("http://127.0.0.1:9100");
    expect(address.getAttribute("aria-label")).toBe("http://127.0.0.1:9100 (verified address)");
  });

  it("첫 화면은 사람 말 셋과 호스트만 보이고, 「자세히」에 모든 권한 스위치와 주소 넷이 있다", async () => {
    const preview = makePreview();
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(preview);

    const { host } = mountRoute();
    await waitFor(
      () => host.querySelector('[data-testid="oauth-consent-capabilities"]') !== null,
      "capabilities"
    );

    expect(host.querySelector('[data-brand="dots"]')).not.toBeNull();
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

    const make = () => host.querySelector('[data-capability="make"]')?.textContent;
    expect(make()).toContain("unprompted");
    act(() => switches.at(-1)!.click());
    expect(make()).not.toContain("unprompted");
    expect(make()).toContain("approval");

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
    vi.mocked(fetchRoster).mockResolvedValueOnce([{
      id: AGENT_2, workspaceId: WS, displayName: "Pickle", product: "pickle", kind: "agent",
      handle: "pickle", status: "active", createdAtMs: 0, updatedAtMs: 0, channelCount: 0, channelIds: [], capabilities: [],
    }]);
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
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    expect(deny.getAttribute("aria-disabled")).toBe("true");

    expect(host.querySelector('[data-brand="dots"]')).toBeNull();
    expect(host.querySelector('fieldset [data-brand="pickle"]')).not.toBeNull();
    // 후보만 고르면 두 결정이 모두 열린다.
    act(() => c2.click());
    expect(c2.checked).toBe(true);
    expect(deny.getAttribute("aria-disabled")).toBeNull();
    expect(approve.getAttribute("aria-disabled")).toBeNull();
    expect(host.querySelector('header [data-brand="pickle"]')).not.toBeNull();

    await waitFor(
      () => host.querySelector(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`) !== null,
      "general pill"
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`)
        ?.click()
    );
    expect(approve.getAttribute("aria-disabled")).toBeNull();
  });

  it("로그인 전 · 만료 · 대기 연결 없음 · 열 수 없음(비관리자 등) · 이미 처리됨 · 누락 장면을 그린다", async () => {
    // 1) 로그인 전 한 장 카드
    startConsentClock();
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
    await advancePastGuard();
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
    startConsentClock();
    const send = action === "approve" ? approveHostedOauthConsent : denyHostedOauthConsent;
    vi.mocked(send).mockResolvedValue({ connectionId: CONN_1, redirectTo: window.location.origin + "/oauth/consent#done" });
    const { host } = mountRoute();
    const pill = () => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`);
    await waitFor(() => pill() !== null, "channel");
    await advancePastGuard();
    if (action === "approve") act(() => pill()!.click());
    act(() => host.querySelector<HTMLButtonElement>(`[data-testid="oauth-consent-${action}"]`)!.click());
    await waitFor(() => host.querySelector('[data-testid="oauth-consent-returning"]') !== null, "returning");
    expect(host.querySelector('[data-testid="oauth-consent-returning"]')?.getAttribute("data-outcome")).toBe(action);
    expect(host.querySelector('[data-testid="oauth-consent-approve"]')).toBeNull();
    expect(host.querySelector('[data-testid="oauth-consent-deny"]')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    if (action === "approve") {
      expect(approveHostedOauthConsent).toHaveBeenCalledWith(WS, expect.objectContaining({ approvedChannelIds: [CH_GENERAL] }));
    }
    act(() => mountedRoot!.unmount());
    host.remove();
    expect(mountRoute({ missing: true }).host.querySelector('[data-testid="oauth-consent-missing"]')).not.toBeNull();
  });

  it("0.8초 걸린 로그인 뒤 승인 화면이 뜬 지 0.4초 안에 단추를 바로 눌러도 첫 누름을 세지 않고, 0.4초 뒤에 누르면 결정한다", async () => {
    startConsentClock();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview());
    vi.mocked(approveHostedOauthConsent).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(denyHostedOauthConsent).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(login).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return signedInSession;
    });

    const onLoggedIn = vi.fn();
    const { host, rerender } = mountRoute({
      status: "anonymous",
      session: null,
      onLoggedIn,
    });

    await submitLogin(host);
    expect(onLoggedIn).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(onLoggedIn).toHaveBeenCalledWith(signedInSession);

    // 같은 인스턴스에서 세션이 채워지며 승인 카드로 전환
    rerender({ status: "signed-in", session: signedInSession, onLoggedIn });
    await waitFor(
      () => host.querySelector(`[data-testid="oauth-channel-pill-${CH_GENERAL}"]`) !== null,
      "post-login consent"
    );

    vi.advanceTimersByTime(50);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-approve"]')!.click();
    });
    expect(approveHostedOauthConsent).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')?.click();
    });
    expect(denyHostedOauthConsent).not.toHaveBeenCalled();

    // 400ms가 지나면 정상 동작한다.
    vi.advanceTimersByTime(350);
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="oauth-consent-deny"]')?.click();
    });
    await waitFor(
      () => vi.mocked(denyHostedOauthConsent).mock.calls.length === 1,
      "deny after guard interval"
    );
  });

  it("새 요청이 오면 앞 요청을 버리고, 로그인 중에도 미리 보기 만료 시각에 비운다", async () => {
    vi.useFakeTimers();
    const { host } = mountRoute({ session: null });
    act(() => mountedRoot!.unmount());
    host.remove();
    vi.mocked(previewHostedOauthConsent).mockResolvedValue(makePreview({ expiresAtMs: Date.now() + 2_000 }));
    const second = mountRoute({ request: "replacement" }).host;
    await waitFor(() => second.querySelector("footer") !== null, "second form");
    expect(previewHostedOauthConsent).toHaveBeenLastCalledWith(WS, "replacement");
    act(() => second.querySelector<HTMLButtonElement>('[data-testid="oauth-switch-account"]')!.click());
    expect(second.querySelector('[data-testid="oauth-consent-login-card"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    act(() => mountedRoot!.unmount());
    second.remove();
    expect(mountRoute({ missing: true }).host.querySelector('[data-testid="oauth-consent-missing"]')).not.toBeNull();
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
