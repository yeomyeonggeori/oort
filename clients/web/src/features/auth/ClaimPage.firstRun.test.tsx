// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type LoginResponse, type Member } from "@momo/core/lib/api";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { ClaimPage } from "./ClaimPage";
import {
  clearPhoneLinkCardForTests,
  readPhoneLinkCard,
} from "@/features/welcome/phoneLinkCardStore";
import {
  clearAllFirstAgentMarkers,
  firstAgentIsPending,
  writeFirstAgentMarker,
} from "@/features/welcome/firstAgentStore";
import { clearFreshSignup, peekFreshSignup } from "@/features/welcome/freshSignup";
import { forgetStartCards, readStartCards } from "@/features/welcome/startCardsStore";
import {
  decideFirstRunForSession,
  resetKickoffHoldForTests,
  settleKickoffHold,
  type FirstRunSurface,
} from "@/features/welcome/firstRunGate";

// =============================================================================
// claim 성공 뒤 first-run 사다리 (#2301).
//
// ClaimPage 가 markFreshSignup 하나만 찍던 동안 게이트는 곧장 "app" 이었다.
// 여기서는 App.tsx 가 게이트에 넘기는 입력 그대로 물어, 네 마커 중 하나라도
// 빠지면 사다리의 한 칸이 무너지게 잰다:
// 차례는 온보딩 → 킥오프 → 앱이다(#6725):
//   markFirstAgentPending 누락        → 1칸 "first-agent" 가 "kickoff-hold"
//   holdKickoffForFreshSignup 누락    → 2칸 "kickoff-hold" 가 "app"
//   markFreshSignup 누락              → 2칸 "kickoff-hold" 가 "app"
//                                       (fresh 마커 부재는 settled 로 읽힌다)
//   markPhoneLinkCardPending 누락     → 폰 카드 저장소가 "pending" 이 아니다
//                                       (폰은 게이트 칸이 아니라 첫 대화 채널
//                                       카드다, #2818 ADR-0193 D7)
//   markStartCardsPending 누락        → 시작 카드 문서가 null(새로 들어온 사람의
//                                       첫 대화 카드가 서지 않는다, #6840 D26)
// =============================================================================

const claimOwnerPassword = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
const renameWorkspace = vi.hoisted(() => vi.fn());
const changeMyProfile = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    claimOwnerPassword: (...args: unknown[]) =>
      claimOwnerPassword(...args) as Promise<LoginResponse>,
    changeMyProfile: (...args: unknown[]) =>
      changeMyProfile(...args) as Promise<Member>,
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
    renameWorkspace: (...args: unknown[]) =>
      renameWorkspace(...args) as Promise<WorkspaceIdentity>,
  };
});

// claimPath.ts TOKEN_SHAPE: 43 base64url chars, no padding.
const TOKEN = "A".repeat(43);
const PASSWORD = "correct-horse-battery-staple";

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "데모 사용자",
    handle: "demo",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

function resetFirstRunState() {
  sessionStorage.clear();
  clearPhoneLinkCardForTests(session.member.workspaceId);
  forgetStartCards(1, session.member.workspaceId);
  clearAllFirstAgentMarkers();
  clearFreshSignup();
  resetKickoffHoldForTests();
}

beforeEach(() => {
  resetFirstRunState();
  claimOwnerPassword.mockReset();
  fetchWorkspace.mockReset();
  renameWorkspace.mockReset();
  changeMyProfile.mockReset();
  claimOwnerPassword.mockResolvedValue(session);
  fetchWorkspace.mockResolvedValue({
    id: session.member.workspaceId,
    slug: "demo",
    name: "momo Demo Workspace",
    updatedAtMs: 1,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
  });
  renameWorkspace.mockResolvedValue({
    id: session.member.workspaceId,
    slug: "demo",
    name: "새벽",
    updatedAtMs: 2,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
  });
  changeMyProfile.mockResolvedValue({
    ...session.member,
    handle: "jihu",
    displayName: "지후",
  });
  window.history.replaceState(null, "", `/claim/${TOKEN}`);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  resetFirstRunState();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

/** App.tsx 가 게이트에 넘기는 입력 그대로. */
function decide(): FirstRunSurface {
  return decideFirstRunForSession({
    workspaceId: session.member.workspaceId,
  });
}

function fill(testId: string, value: string) {
  const node = document.querySelector(
    `[data-testid="${testId}"]`
  ) as HTMLInputElement | null;
  expect(node, testId).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function click(testId: string) {
  const node = document.querySelector(`[data-testid="${testId}"]`);
  expect(node, testId).not.toBeNull();
  act(() => {
    (node as HTMLElement).click();
  });
}

async function submitClaim(
  onLoggedIn: (next: LoginResponse) => void
): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  act(() => {
    mountedRoot?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ClaimPage, { onLoggedIn })
      )
    );
  });
  fill("claim-password", PASSWORD);
  fill("claim-confirm", PASSWORD);
  await act(async () => {
    click("claim-submit");
  });
  return host;
}

describe("claim → first-run 사다리 (#2301)", () => {
  it("claim 성공 뒤 게이트가 first-agent(온보딩) → kickoff-hold → app 순으로 열고, 폰 카드는 pending 으로 남는다(#6725)", async () => {
    // 전제: 마커가 없는 세션은 곧장 앱. 아래 단정이 헛돌지 않게 먼저 잰다.
    expect(decide()).toBe("app");

    const surfacesAtHandoff: FirstRunSurface[] = [];
    const onLoggedIn = vi.fn(() => {
      surfacesAtHandoff.push(decide());
    });
    await submitClaim(onLoggedIn);
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="onboarding-s1"]')
      ).not.toBeNull();
    });
    // Markers are written at claim success, before S1 (ConnectPage S3 order).
    // S1 does not rewrite them. onLoggedIn waits for S1 (the only owner stage, #6840).
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(peekFreshSignup()).toEqual({
      workspaceId: session.member.workspaceId,
      memberId: session.member.id,
    });
    expect(sessionStorage.getItem("oort.onboarding.v1")).toBe(
      JSON.stringify({ "workspace-profile": true })
    );
    // 초대 · 팀 AI는 첫 대화의 시작 카드다(#6840): claim이 새로 들어온 사람의 카드 문서를 찍는다.
    expect(readStartCards(session.member.workspaceId)).toEqual({});
    expect(claimOwnerPassword).toHaveBeenCalledWith(TOKEN, PASSWORD);

    fill("onboarding-s1-workspace-name", "새벽");
    fill("onboarding-s1-display-name", "지후");
    fill("onboarding-s1-handle", "jihu");
    await act(async () => {
      click("onboarding-s1-submit");
    });
    // S1 다음에 초대 · 팀 AI 장이 서지 않고 곧장 세션을 넘긴다(#6840, ADR-0185 2026-12-10 증보).
    await vi.waitFor(() => {
      expect(onLoggedIn).toHaveBeenCalledTimes(1);
    });
    expect(document.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(document.querySelector('[data-testid="onboarding-team-ai-skip"]')).toBeNull();
    expect(peekFreshSignup()).toEqual({
      workspaceId: session.member.workspaceId,
      memberId: session.member.id,
    });
    expect(onLoggedIn).toHaveBeenCalledWith({
      ...session,
      member: { ...session.member, handle: "jihu", displayName: "지후" },
    });
    expect(window.location.pathname).toBe("/");
    expect(sessionStorage.getItem("oort.onboarding.v1")).toBeNull();

    // 마커는 세션을 넘기기 전에 다 찍혀 있다 — App 이 첫 렌더에서 "app" 을 보지 않게.
    // 넘기는 순간 첫 렌더가 이미 온보딩이다 — 앱이 먼저 보이지 않는다(#6725).
    expect(surfacesAtHandoff).toEqual(["first-agent"]);

    // 1칸: 온보딩(첫 에이전트, #2216). 킥오프 홀드는 걸린 채 기다린다.
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
    expect(peekFreshSignup()).toEqual({
      workspaceId: session.member.workspaceId,
      memberId: session.member.id,
    });
    expect(decide()).toBe("first-agent");

    // 2칸: 킥오프 홀드. 온보딩을 끝낸 뒤 앱이 서고 첫 대화에서 킥오프가 돈다.
    // fresh-signup 마커와 홀드가 짝으로 있어야 선다.
    writeFirstAgentMarker(session.member.workspaceId, "done");
    expect(decide()).toBe("kickoff-hold");

    // 3칸: 앱. 폰 연결은 게이트 칸이 아니다 — 첫 대화 채널 카드가 저장소의
    // pending 을 읽는다(#2818, ADR-0193 D7).
    settleKickoffHold();
    expect(readPhoneLinkCard(session.member.workspaceId)).toBe("pending");
    expect(decide()).toBe("app");
  });

  it("claim 실패는 마커를 하나도 찍지 않는다", async () => {
    claimOwnerPassword.mockRejectedValue(new ApiError(410, "claim token expired"));
    const onLoggedIn = vi.fn();
    const host = await submitClaim(onLoggedIn);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="claim-error"]')).not.toBeNull();
    });
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(peekFreshSignup()).toBeNull();
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
    expect(readPhoneLinkCard(session.member.workspaceId)).toBeNull();
    expect(readStartCards(session.member.workspaceId)).toBeNull();
    expect(sessionStorage.getItem("oort.onboarding.v1")).toBeNull();
    expect(decide()).toBe("app");
  });
});
