// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import type { LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// =============================================================================
// AI 개요 맨 위 「챙길 것」 카드 (시안 10 H2, #6742).
//
// 실제 `AiHubRoute` + `AiHubAttentionCard`를 그리고, 옆 카드(개요 본문 · Hermes 카드 · 다른 구획)는
// 자리 표시로 바꾼다. 읽기는 모두 가짜 답이다: 운영자 확인(`fetchProviderLink`), 기억 고지(`getMemoryNotice`),
// 이 기기의 내 도구 감지(`detectLocalHarnesses`). 그 밖의 네트워크(`fetch`)는 한 번도 불리지 않아야 한다.
// =============================================================================

const api = vi.hoisted(() => ({
  fetchProviderLink: vi.fn(),
  getMemoryNotice: vi.fn(),
  detectLocalHarnesses: vi.fn(),
  tauri: false,
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  fetchProviderLink: (...args: unknown[]) => api.fetchProviderLink(...args),
}));
vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()),
  getMemoryNotice: (...args: unknown[]) => api.getMemoryNotice(...args),
}));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>();
  return {
    ...actual,
    isSurfaceProvided: (id: Parameters<typeof actual.isSurfaceProvided>[0]) =>
      id === "teamMemory" ? true : actual.isSurfaceProvided(id),
  };
});
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return api.tauri;
    },
  };
});
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  detectLocalHarnesses: (...args: unknown[]) => api.detectLocalHarnesses(...args),
}));

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "w1", session: { member: { id: "m1", kind: "human" } } }),
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ isPending: false, directory: { members: [], byId: new Map() } }),
  rosterQueryKey: (ws: string) => ["roster", ws],
}));
vi.mock("@momo/core/features/workspace/directory", () => ({
  memberFor: () => ({ role: "owner" }),
}));

const stub = (testId: string) => () => createElement("div", { "data-testid": testId }, testId);
vi.mock("./AiHubOverview", () => ({ AiHubOverview: stub("ai-hub-overview-stub") }));
vi.mock("@/features/settings/CohostedAgentCard", () => ({ CohostedAgentCard: stub("ai-cohosted-stub") }));
vi.mock("./AiAccountsPane", () => ({ AiAccountsPane: stub("ai-hub-pane-accounts") }));
vi.mock("./AiAgentsPane", () => ({ AiAgentsPane: stub("ai-hub-pane-agents") }));
vi.mock("./AiExternalPane", () => ({ AiExternalPane: stub("ai-hub-pane-external") }));
vi.mock("./AiTeamKeysPane", () => ({ AiTeamKeysPane: stub("ai-hub-pane-teamKeys") }));
vi.mock("./AiMemoryPane", () => ({ AiMemoryPane: stub("ai-hub-pane-memory") }));

const OPERATOR_PROVIDER_LINK = {
  schema: "momo.provider_link.v0",
  configured: true,
  source: "database",
  mode: "external-hermes",
  baseUrl: "https://api.openai.com/v1",
  endpointLabel: "https://api.openai.com/v1",
  bearerConfigured: true,
  bearerLast4: "0000",
  availability: "live",
  keyConfigured: true,
  updatedAtMs: 1_790_000_000_000,
  diagnostics: [],
  credentialKind: "bearer",
};

function makeNotice(configured: boolean): MemoryNotice {
  return {
    enabled: true,
    paused: false,
    sending: configured,
    resetEpoch: 0,
    summary: configured
      ? { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" }
      : { configured: false },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

const PROBES_CODEX_EXPIRED: LocalHarnessProbe[] = [
  { id: "claude", installed: true, auth: "logged_in" },
  { id: "codex", installed: true, auth: "needs_login" },
];

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
const fetchSpy = vi.fn();
const realFetch = globalThis.fetch;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

beforeEach(() => {
  api.tauri = false;
  api.fetchProviderLink.mockReset().mockResolvedValue(OPERATOR_PROVIDER_LINK);
  api.getMemoryNotice.mockReset().mockResolvedValue(makeNotice(true));
  api.detectLocalHarnesses.mockReset().mockResolvedValue(PROBES_CODEX_EXPIRED);
  fetchSpy.mockReset();
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  globalThis.fetch = realFetch;
});

function LocationProbe() {
  const { pathname } = useLocation();
  return createElement("output", { "data-testid": "location" }, pathname);
}

async function mountAt(path: string): Promise<HTMLElement> {
  const { AiHubRoute } = await import("./AiHubRoute");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(LocationProbe),
            createElement(Routes, null, createElement(Route, { path: "ai/*", element: createElement(AiHubRoute) }))
          )
        ),
      })
    );
  });
  return host;
}

/** 가짜 답이 모두 돌아온 뒤까지 기다린다(줄 0을 단정할 때 「아직 안 읽음」과 갈리게). */
async function settle(el: HTMLElement, { overview = true }: { overview?: boolean } = {}) {
  await waitFor(() => {
    expect(api.getMemoryNotice).toHaveBeenCalled();
    if (overview) expect(api.fetchProviderLink).toHaveBeenCalled();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return el;
}

const card = (el: HTMLElement) => el.querySelectorAll('[data-testid="ai-hub-attention"]');
const countChip = (el: HTMLElement) =>
  el.querySelector('[data-testid="ai-hub-attention-count"]')?.textContent ?? null;
const bandButtons = (band: Element | null) => (band ? [...band.querySelectorAll("button")] : []);
const primaryButtons = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>("a, button")].filter((node) =>
    node.className.split(/\s+/).includes("bg-primary")
  );

describe("AI 개요 맨 위 「챙길 것」 (시안 10 H2, #6742)", () => {
  it("줄이 없는 답(요약 설정 있음 · 브라우저)에서 카드 0, 주 단추는 1(머리의 「에이전트 만들기」)", async () => {
    const el = await settle(await mountAt("/ai"));
    expect(el.querySelector('[data-testid="ai-hub-overview-stub"]')).not.toBeNull();
    expect(card(el)).toHaveLength(0);
    expect(primaryButtons(el)).toHaveLength(1);
  });

  it("줄이 하나(요약 빔 · 운영자 · 브라우저)면 카드 1 · 수 칩 「1」, 「AI 고르기」 1을 누르면 「모델과 키」 주소로 간다", async () => {
    api.getMemoryNotice.mockResolvedValue(makeNotice(false));
    const el = await mountAt("/ai");
    await waitFor(() => expect(card(el)).toHaveLength(1));
    expect(countChip(el)).toBe("1");
    expect(el.querySelector('[data-testid="ai-hub-attention-title"], #ai-hub-attention-title')?.textContent).toBe(
      "확인할 일"
    );
    const band = el.querySelector('[data-testid="ai-hub-attention-summary"]');
    expect(band?.getAttribute("data-inline-banner-tone")).toBe("warn");
    expect(band?.textContent).toContain("요약에 쓸 AI를 아직 고르지 않았어요.");
    expect(band?.textContent).toContain("채널 요약과 팀 기억 요약을 새로 만들지 않아요.");
    await waitFor(() => expect(bandButtons(band)).toHaveLength(1));
    const pick = bandButtons(band)[0]!;
    expect(pick.textContent).toBe("AI 고르기");
    // 띠의 행동은 보조 단추다: 주 단추 수는 줄 0일 때와 같은 1.
    expect(primaryButtons(el)).toHaveLength(1);
    // 카드는 개요의 맨 위 — 같은 서버 Hermes 카드보다 앞이다.
    const cohosted = el.querySelector('[data-testid="ai-cohosted-stub"]');
    expect(cohosted).not.toBeNull();
    expect(card(el)[0]!.compareDocumentPosition(cohosted!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    act(() => pick.click());
    await waitFor(() => expect(el.querySelector('[data-testid="location"]')?.textContent).toBe("/ai/team-keys"));
    expect(el.querySelector('[data-testid="ai-hub-pane-teamKeys"]')).not.toBeNull();
    // 「챙길 것」은 개요에만 선다.
    expect(card(el)).toHaveLength(0);
  });

  it("운영자가 아닌 멤버(운영자 확인 403): 요약 줄의 글 1 · 단추 0", async () => {
    api.getMemoryNotice.mockResolvedValue(makeNotice(false));
    api.fetchProviderLink.mockRejectedValue(new ApiError(403, "operator required"));
    const el = await settle(await mountAt("/ai"));
    expect(card(el)).toHaveLength(1);
    expect(countChip(el)).toBe("1");
    const band = el.querySelector('[data-testid="ai-hub-attention-summary"]');
    expect(band?.querySelectorAll("[data-inline-banner-message]")).toHaveLength(1);
    expect(band?.textContent).toContain("요약에 쓸 AI를 아직 고르지 않았어요.");
    expect(bandButtons(band)).toHaveLength(0);
    expect(el.textContent).not.toContain("AI 고르기");
  });

  it("데스크탑 앱: 요약 빔 + Codex 로그인 풀림이면 수 칩 「2」, 도구 줄의 「내 도구 열기」는 내 도구 주소로 간다", async () => {
    api.tauri = true;
    api.getMemoryNotice.mockResolvedValue(makeNotice(false));
    const el = await mountAt("/ai");
    await waitFor(() => expect(countChip(el)).toBe("2"));
    const tool = el.querySelector('[data-testid="ai-hub-attention-tool-codex"]');
    expect(tool?.getAttribute("data-inline-banner-tone")).toBe("neutral");
    expect(tool?.textContent).toContain("Codex CLI 로그인이 풀렸어요.");
    expect(tool?.textContent).toContain("내 도구에서 다시 로그인하면 돼요. 나만 써요.");
    expect(el.querySelector('[data-testid="ai-hub-attention-tool-claude"]')).toBeNull();
    // 이 기기의 감지만 읽는다: 인자 없는 셸 명령 한 번, 다른 멤버를 묻는 네트워크 호출 0.
    expect(api.detectLocalHarnesses).toHaveBeenCalledTimes(1);
    expect(api.detectLocalHarnesses).toHaveBeenCalledWith();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(primaryButtons(el)).toHaveLength(1);
    const open = bandButtons(tool);
    expect(open.map((b) => b.textContent)).toEqual(["내 도구 열기"]);
    act(() => open[0]!.click());
    await waitFor(() => expect(el.querySelector('[data-testid="location"]')?.textContent).toBe("/ai/accounts"));
  });

  it("데스크탑 앱: 요약 설정 있음 + 로그인 풀림 한 줄이면 수 칩 「1」", async () => {
    api.tauri = true;
    const el = await mountAt("/ai");
    await waitFor(() => expect(countChip(el)).toBe("1"));
    expect(el.querySelector('[data-testid="ai-hub-attention-summary"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid^="ai-hub-attention-tool-"]')).toHaveLength(1);
  });

  it("브라우저에서는 셸 감지를 부르지 않고 로그인 줄도 0", async () => {
    api.tauri = false;
    api.getMemoryNotice.mockResolvedValue(makeNotice(false));
    const el = await mountAt("/ai");
    await waitFor(() => expect(countChip(el)).toBe("1"));
    expect(el.querySelectorAll('[data-testid^="ai-hub-attention-tool-"]')).toHaveLength(0);
    expect(api.detectLocalHarnesses).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("개요가 아닌 탭에서는 줄이 있어도 카드 0", async () => {
    api.getMemoryNotice.mockResolvedValue(makeNotice(false));
    const el = await settle(await mountAt("/ai/agents"), { overview: false });
    expect(el.querySelector('[data-testid="ai-hub-pane-agents"]')).not.toBeNull();
    expect(card(el)).toHaveLength(0);
  });
});
