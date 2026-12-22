// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AiMemoryPane } from "./AiMemoryPane";

const mocks = vi.hoisted(() => ({
  getMemoryNotice: vi.fn(),
  listMemoryItems: vi.fn(),
  fetchProviderLink: vi.fn(),
  memoryProvided: true,
}));

vi.mock("@momo/core/features/memory/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/memory/api")>()),
  getMemoryNotice: (...args: unknown[]) => mocks.getMemoryNotice(...args),
  listMemoryItems: (...args: unknown[]) => mocks.listMemoryItems(...args),
  // 주제 읽기는 서버가 처음에 꺼 둔다(`MEMORY_TOPIC_READ_ENABLED`): 길이 없다(404). 켠 서버는 `MemoryByChannel.test.tsx`가 잰다.
  readWorkspaceMemoryTopicsPage: async () => {
    throw new ApiError(404, "not found");
  },
}));
vi.mock("@/features/workspace/useWorkspace", () => ({ useChannels: () => ({ groups: { channels: [], dms: [] } }) }));
vi.mock("@/features/channels/useChannelArchive", () => ({ useArchivedChannels: () => ({ channels: [], pending: false }) }));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  fetchProviderLink: (...args: unknown[]) => mocks.fetchProviderLink(...args),
}));

vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>();
  return {
    ...actual,
    isSurfaceProvided: (id: Parameters<typeof actual.isSurfaceProvided>[0]) =>
      id === "teamMemory" ? mocks.memoryProvided : actual.isSurfaceProvided(id),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";

const OPERATOR_LINK = {
  schema: "momo.provider_link.v0",
  configured: true,
  source: "database",
  mode: "external-hermes",
  baseUrl: "https://api.openai.com/v1",
  endpointLabel: "https://api.openai.com/v1",
  bearerConfigured: true,
  bearerLast4: "9f4a",
  availability: "live",
  keyConfigured: true,
  updatedAtMs: 1_790_000_000_000,
  diagnostics: [],
  credentialKind: "bearer",
};

function makeNotice(over: {
  enabled: boolean;
  paused: boolean;
  configured: boolean;
  provider?: { name: string; host?: string };
  modelId?: string;
}): MemoryNotice {
  return {
    enabled: over.enabled,
    paused: over.paused,
    sending: over.enabled && !over.paused && over.configured,
    resetEpoch: 0,
    summary: {
      configured: over.configured,
      ...(over.provider ? { provider: over.provider } : {}),
      ...(over.modelId ? { modelId: over.modelId } : {}),
    },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  mocks.memoryProvided = true;
  mocks.getMemoryNotice.mockReset();
  mocks.listMemoryItems.mockReset();
  mocks.listMemoryItems.mockResolvedValue({ items: [] });
  mocks.fetchProviderLink.mockReset();
  mocks.fetchProviderLink.mockResolvedValue(OPERATOR_LINK);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mountPane(options: { offline?: boolean; locale?: AppLocale } = {}): HTMLElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: options.locale ?? koLocale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ["/ai/memory"] },
            createElement(AiMemoryPane, { offline: options.offline ?? false, workspaceId: WS, memberId: "00000000-0000-7000-8000-000000000101" })
          )
        ),
      })
    );
  });
  return host;
}

describe("AI 화면 「기억」 구획 (시안 10 H5)", () => {
  it("켜짐 · 요약 있음: 상태 칩 1개, 주 단추 1개(기억 보기→/memory), 설정 열기(/settings?section=memory), 밑줄 링크 0, 스위치 0, 초기화 0", async () => {
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({
        enabled: true,
        paused: false,
        configured: true,
        provider: { name: "OpenAI", host: "api.openai.com" },
        modelId: "gpt-5.4-mini",
      })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-head"]')).not.toBeNull());
    await waitFor(() =>
      expect(el.querySelector('[data-testid="ai-memory-summary-ai"]')?.textContent).toBe("OpenAI · gpt-5.4-mini")
    );

    const chips = [...el.querySelectorAll('[data-testid="ai-memory-chips"] li')].map((li) => li.textContent);
    expect(chips).toEqual(["켜짐"]);
    expect(el.querySelector('[data-testid="ai-memory-summary-banner"]')).toBeNull();

    // 기억 보기(/memory)가 유일한 주 단추이고, 설정 열기(/settings?section=memory)는 보조 단추다
    const viewMemoryLink = el.querySelector<HTMLAnchorElement>('[data-testid="ai-memory-open-browser"]');
    const openSettingsLink = el.querySelector<HTMLAnchorElement>('[data-testid="ai-memory-open-settings"]');
    expect(viewMemoryLink?.getAttribute("href")).toBe("/memory");
    expect(viewMemoryLink?.textContent).toBe("기억 보기");
    expect(openSettingsLink?.getAttribute("href")).toBe("/settings?section=memory");
    expect(openSettingsLink?.textContent).toBe("설정 열기");

    const primaryControls = [...el.querySelectorAll("a, button")].filter((node) =>
      node.className.split(/\s+/).includes("bg-primary")
    );
    expect(primaryControls).toHaveLength(1);
    expect(primaryControls[0]).toBe(viewMemoryLink);

    // 밑줄 글 링크 0개
    const underlinedLinks = [...el.querySelectorAll("a")].filter((a) =>
      a.className.split(/\s+/).some((cls) => cls === "underline" || cls.endsWith(":underline"))
    );
    expect(underlinedLinks).toHaveLength(0);

    // 스위치 0개 · 초기화 단추 0개
    expect(el.querySelectorAll('[role="switch"]')).toHaveLength(0);
    const resetButtons = [...el.querySelectorAll("button, a")].filter((node) =>
      (node.textContent ?? "").includes("초기화")
    );
    expect(resetButtons).toHaveLength(0);

    // 아직 기억이 없으면 무엇이 기억되나 네 줄
    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-what-list"]')).not.toBeNull());
    const whatItems = [...el.querySelectorAll('[data-testid="ai-memory-what-list"] li')].map(
      (li) => li.textContent
    );
    expect(whatItems).toEqual([
      "채널 대화의 요약",
      "팀이 기억하기로 한 내용",
      "사람끼리 나눈 DM은 기본적으로 제외해요.",
      "설정 › 기억에서 켜거나 멈추고 초기화할 수 있어요.",
    ]);

    // 운영자 화면에도 API 키(last4)는 노출되지 않는다
    expect(el.textContent).not.toContain("9f4a");
  });

  it("켜짐 · 요약 빔(운영자): 「요약 쉬는 중」 칩과 맨 위 까닭 띠, 보조 단추 「AI 고르기」(/ai/team-keys)가 서고 주 단추는 여전히 1개다", async () => {
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: false })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).not.toBeNull());

    const chips = [...el.querySelectorAll('[data-testid="ai-memory-chips"] li')].map((li) => li.textContent);
    expect(chips).toEqual(["켜짐", "새 요약 중지"]);

    const banner = el.querySelector('[data-testid="ai-memory-summary-banner"]')!;
    expect(banner.textContent).toContain("요약에 쓸 AI를 고를 때까지 새 요약을 만들지 않아요.");
    const pickAi = el.querySelector<HTMLAnchorElement>('[data-testid="ai-memory-pick-ai"]')!;
    expect(pickAi.getAttribute("href")).toBe("/ai/team-keys");
    expect(pickAi.textContent).toBe("AI 고르기");
    expect(pickAi.className.split(/\s+/)).not.toContain("bg-primary");
    expect(pickAi.className.split(/\s+/)).not.toContain("underline");

    // 주 단추는 여전히 「기억 보기」 1개
    const primaryControls = [...el.querySelectorAll("a, button")].filter((node) =>
      node.className.split(/\s+/).includes("bg-primary")
    );
    expect(primaryControls).toHaveLength(1);
    expect(primaryControls[0]?.getAttribute("data-testid")).toBe("ai-memory-open-browser");

    expect(el.querySelector('[data-testid="ai-memory-summary-ai"]')?.textContent).toBe("정해지지 않았어요");
  });

  it("운영자가 아닌 멤버(403)는 상태 칩을 보되, 키 · 모델 값과 「AI 고르기」 단추는 0이다", async () => {
    mocks.fetchProviderLink.mockRejectedValue(new ApiError(403, "operator required"));
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({
        enabled: true,
        paused: false,
        configured: true,
        provider: { name: "OpenAI", host: "api.openai.com" },
        modelId: "gpt-5.4-mini",
      })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-head"]')).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect([...el.querySelectorAll('[data-testid="ai-memory-chips"] li')].map((li) => li.textContent)).toEqual([
      "켜짐",
    ]);
    expect(el.querySelector('[data-testid="ai-memory-summary-ai"]')?.textContent).toBe("서버 운영자가 정한 AI를 써요");
    // 음성 대조: 모델 · 호스트 · 키 값 0개
    expect(el.textContent).not.toContain("gpt-5.4-mini");
    expect(el.textContent).not.toContain("OpenAI");
    expect(el.textContent).not.toContain("api.openai.com");
    expect(el.textContent).not.toContain("9f4a");
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();
  });

  it("운영자가 아닌 멤버(403)의 요약 빔 화면: 까닭 한 줄과 상태 칩은 보이고 「AI 고르기」 단추는 0이다", async () => {
    mocks.fetchProviderLink.mockRejectedValue(new ApiError(403, "operator required"));
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: false })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-summary-banner"]')).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect([...el.querySelectorAll('[data-testid="ai-memory-chips"] li')].map((li) => li.textContent)).toEqual([
      "켜짐",
      "새 요약 중지",
    ]);
    expect(el.querySelector('[data-testid="ai-memory-summary-banner"]')?.textContent).toContain(
      "요약에 쓸 AI를 고를 때까지 새 요약을 만들지 않아요."
    );
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();
  });

  it("운영자 조회가 끝나기 전에는(fail-closed) 모델 값과 「AI 고르기」 단추를 먼저 그리지 않는다", async () => {
    mocks.fetchProviderLink.mockImplementation(() => new Promise(() => undefined));
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({
        enabled: true,
        paused: false,
        configured: true,
        provider: { name: "OpenAI", host: "api.openai.com" },
        modelId: "gpt-5.4-mini",
      })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-head"]')).not.toBeNull());
    expect(el.textContent).not.toContain("gpt-5.4-mini");
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();
  });

  it("요약 빔에서 운영자 조회가 늦게 끝나면 확인 전에는 단추를 숨긴 채 비대화형 예약 자리만 세우고 응답 뒤에 「AI 고르기」로 바꾼다", async () => {
    let resolveLink: ((value: typeof OPERATOR_LINK) => void) | null = null;
    mocks.fetchProviderLink.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLink = resolve;
        })
    );
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: false })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-summary-banner"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();
    expect(el.querySelector('a[href="/ai/team-keys"]')).toBeNull();
    const slot = el.querySelector<HTMLElement>('[data-testid="ai-memory-pick-ai-slot"]');
    expect(slot).not.toBeNull();
    expect(slot?.tagName).toBe("SPAN");
    expect(slot?.getAttribute("aria-hidden")).toBe("true");
    expect(slot?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["invisible", "pointer-events-none", "h-control-sm", "shrink-0"])
    );

    act(() => {
      resolveLink?.(OPERATOR_LINK);
    });
    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="ai-memory-pick-ai-slot"]')).toBeNull();
  });

  it("요약 빔에서 운영자 조회가 403으로 끝나면 예약 자리와 단추를 모두 걷고 키 · 모델 값은 0이다", async () => {
    let rejectLink: ((reason: unknown) => void) | null = null;
    mocks.fetchProviderLink.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLink = reject;
        })
    );
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: false })
    );
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-pick-ai-slot"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();

    act(() => {
      rejectLink?.(new ApiError(403, "operator required"));
    });
    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-pick-ai-slot"]')).toBeNull());
    expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).toBeNull();
    expect(el.querySelector('a[href="/ai/team-keys"]')).toBeNull();
    expect(el.textContent).not.toContain("9f4a");
  });

  it.each([
    ["멈춤", true, true, true, ["멈춤"]],
    ["멈춤(요약 빔)", true, true, false, ["멈춤"]],
    ["꺼짐", false, false, true, ["꺼짐"]],
    ["꺼짐(요약 빔)", false, false, false, ["꺼짐"]],
  ])("%s 상태에서는 해당 상태 칩만 서고 맨 위 까닭 띠는 서지 않는다", async (_label, enabled, paused, configured, expectedChips) => {
    mocks.getMemoryNotice.mockResolvedValue(makeNotice({ enabled, paused, configured }));
    const el = mountPane();

    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-head"]')).not.toBeNull());
    expect([...el.querySelectorAll('[data-testid="ai-memory-chips"] li')].map((li) => li.textContent)).toEqual(
      expectedChips
    );
    expect(el.querySelector('[data-testid="ai-memory-summary-banner"]')).toBeNull();
  });

  it("읽기 오류(500)는 다시 시도 띠를 보여 주고, 403은 다시 시도 없는 안내를 보여 준다", async () => {
    mocks.getMemoryNotice.mockRejectedValue(new ApiError(500, "boom"));
    const errEl = mountPane();
    await waitFor(() => expect(errEl.querySelector('[data-testid="ai-memory-load-error"]')).not.toBeNull());
    expect(errEl.querySelector('[data-testid="ai-memory-load-error"] button')?.textContent).toBe("다시 시도");

    act(() => root?.unmount());
    errEl.remove();
    root = null;
    host = null;

    mocks.getMemoryNotice.mockRejectedValue(new ApiError(403, "human only"));
    const forbEl = mountPane();
    await waitFor(() => expect(forbEl.querySelector('[data-testid="ai-memory-forbidden"]')).not.toBeNull());
    expect(forbEl.querySelector("button")).toBeNull();
  });

  it("오프라인에서는 마지막으로 받은 기억 상태와 함께 오프라인 안내 띠를 보여 준다", async () => {
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: true, provider: { name: "OpenAI" } })
    );
    const el = mountPane({ offline: true });
    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-offline"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="ai-memory-head"]')).not.toBeNull();
  });

  it("영어 로케일에서는 기억 화면 전체에 한글이 0자다", async () => {
    mocks.getMemoryNotice.mockResolvedValue(
      makeNotice({ enabled: true, paused: false, configured: false })
    );
    const el = mountPane({ locale: enLocale });
    await waitFor(() => expect(el.querySelector('[data-testid="ai-memory-pick-ai"]')).not.toBeNull());
    expect(el.textContent).not.toMatch(/[가-힣]/);
    for (const node of el.querySelectorAll("[aria-label]")) {
      expect(node.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    }
  });
});
