// @vitest-environment jsdom
// #4945 → #6840: 팀 AI 단계는 첫 주인 장에서 내려가 첫 대화의 시작 카드가 됐다. 이 파일은 그 장이 다시 서지 않는 것을 잰다.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { OwnerOnboarding } from "./OwnerOnboarding";
import {
  clearOwnerOnboardingPending,
  markOwnerOnboardingPending,
  OWNER_ONBOARDING_KEY,
  ownerOnboardingShouldMount,
  readOwnerOnboardingStage,
} from "./ownerOnboardingStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// 진행 점의 숨김 문장 등은 사전에서 오므로(#6064) 화면을 한국어 언어 객체 아래에서 그린다.
const koLocale = await koreanLocale();

const fetchLink = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
const writes = vi.hoisted(() => ({
  putLink: vi.fn(),
  testLink: vi.fn(),
  putDefaultAi: vi.fn(),
  setSwitch: vi.fn(),
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchProviderLink: () => fetchLink() as Promise<unknown>,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args) as Promise<unknown>,
    putProviderLink: (...args: unknown[]) => writes.putLink(...args) as Promise<unknown>,
    testProviderLink: () => writes.testLink() as Promise<unknown>,
  };
});
vi.mock("@momo/core/features/settings/defaultAi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/defaultAi")>();
  return { ...actual, putProviderDefaultAi: (...args: unknown[]) => writes.putDefaultAi(...args) as Promise<unknown> };
});
vi.mock("@momo/core/features/settings/teamAiSwitch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/teamAiSwitch")>();
  return { ...actual, setTeamAiSwitch: (...args: unknown[]) => writes.setSwitch(...args) as Promise<unknown> };
});

const WS = "00000000-0000-7000-8000-000000000001";
const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: WS,
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  clearOwnerOnboardingPending();
  for (const fn of [fetchLink, fetchWorkspace, ...Object.values(writes)]) fn.mockReset();
  fetchLink.mockResolvedValue({
    configured: false,
    keyConfigured: false,
    availability: "mock",
    baseUrl: "",
    endpointLabel: "",
    presets: [],
  });
  fetchWorkspace.mockResolvedValue({
    id: WS,
    slug: "dawn",
    name: "새벽",
    updatedAtMs: 1,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
  });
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
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearOwnerOnboardingPending();
  vi.unstubAllGlobals();
});

function mount(onFinished: () => void): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(QueryClientProvider, {
          client,
          children: createElement(OwnerOnboarding, {
            session,
            replaceSessionMember: vi.fn(),
            onFinished,
          }),
        }),
      })
    );
  });
  return host;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function q(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function writeCount(): number {
  return Object.values(writes).reduce((sum, fn) => sum + fn.mock.calls.length, 0);
}

// 2026-12-10 증보(ADR-0185 · ADR-0193 D26, #6840): 팀 AI(와 초대) 장은 첫 주인 장에서 내려가 첫 대화의 「시작 카드」가
// 지금 AI 화면을 연다. 옛 두 시험이 재던 것 — 「첫 주인 장의 차례가 표대로 선다」 · 「팀 AI 쪽 쓰기는 사람이 고를 때만」 ·
// 「멈춘 자리에서 이어진다」 — 를 새 꼴로 잰다.
describe("첫 주인 장에 팀 AI · 초대 장이 서지 않는다 (#6840, 옛 #4945)", () => {
  it("claim 뒤 첫 주인 장은 S1 하나이고, 팀 AI · 초대 장이 서지 않으며 팀 AI 쪽 쓰기는 0회다", async () => {
    markOwnerOnboardingPending();
    const onFinished = vi.fn();
    mount(onFinished);
    await settle();
    expect(q("onboarding-s1")).not.toBeNull();
    expect(q("onboarding-team-ai")).toBeNull();
    expect(q("onboarding-s2")).toBeNull();
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    expect(q("onboarding-dots-label")?.textContent).toBe("3단계 중 2단계");
    expect(onFinished).not.toHaveBeenCalled();
    expect(writeCount()).toBe(0);
  });

  it("앞 판이 팀 AI · 초대 장에서 멈춘 표지를 남겨도 그 장으로 돌아오지 않는다", async () => {
    sessionStorage.setItem(OWNER_ONBOARDING_KEY, JSON.stringify({ invite: true, "team-ai": true }));
    expect(readOwnerOnboardingStage()).toBeNull();
    expect(ownerOnboardingShouldMount()).toBe(false);
    // S1을 건너뛴 채 팀 AI 장에 있었던 사람: S1만 다시 묻는다(이어 하기는 남은 단계 그대로).
    sessionStorage.setItem(
      OWNER_ONBOARDING_KEY,
      JSON.stringify({ "workspace-profile": true, "team-ai": true })
    );
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    mount(vi.fn());
    await settle();
    expect(q("onboarding-s1")).not.toBeNull();
    expect(q("onboarding-team-ai")).toBeNull();
    expect(q("onboarding-s2")).toBeNull();
    expect(writeCount()).toBe(0);
  });
});
