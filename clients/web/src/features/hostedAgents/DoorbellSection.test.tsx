// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { ApiError } from "@momo/core/lib/api";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import {
  registerHostedDoorbell,
  ringHostedDoorbell,
  unregisterHostedDoorbell,
} from "@momo/core/features/hostedAgents/api";
import {
  resetWakeCooldowns,
  setWakeCooldown,
} from "@/features/agents/wakeCooldownStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { DoorbellSection } from "./DoorbellSection";

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return {
    ...actual,
    registerHostedDoorbell: vi.fn(),
    unregisterHostedDoorbell: vi.fn(),
    ringHostedDoorbell: vi.fn(),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const CONN = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let queryClient: QueryClient;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  resetWakeCooldowns();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
});

afterEach(() => {
  vi.useRealTimers();
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
  queryClient.clear();
  resetWakeCooldowns();
});

async function makeLocale(tag: "ko-KR" | "en-US"): Promise<AppLocale> {
  return createAppLocale(
    {
      readPreference: () => tag,
      writePreference: () => undefined,
      readDevice: () => ({
        languages: [tag],
        timeZone: tag === "ko-KR" ? "Asia/Seoul" : "UTC",
      }),
    },
    {
      loadCatalog: async () => (tag === "ko-KR" ? koCatalog : enCatalog),
      applyLang: () => undefined,
    }
  );
}

function makeConnection(
  overrides: Partial<HostedAgentConnection> = {}
): HostedAgentConnection {
  return {
    id: CONN,
    agentMemberId: AGENT,
    status: "active",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: ["agent:port:connect"],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function renderTree(element: ReactElement) {
  if (!host) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => {
    root!.render(element);
  });
}

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("DoorbellSection (#7467)", () => {
  it("초인종 용어, 준비물 3가지, 확인 불가, 실제 한도(150회·10초)·내용 0개 안내를 표시하고 쓰기 0회다", async () => {
    const locale = await makeLocale("ko-KR");
    renderTree(
      createElement(
        LocaleProvider,
        { locale },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DoorbellSection, {
            workspaceId: WS,
            connectionId: CONN,
            connection: makeConnection(),
            loading: false,
            offline: false,
            writesLocked: false,
          })
        )
      )
    );

    const section = host!.querySelector('[data-testid="hosted-doorbell-section"]');
    expect(section?.getAttribute("data-server-state")).toBe("cannot_confirm");
    expect(section?.textContent).toContain("초인종");
    expect(section?.textContent).not.toContain("도어벨");
    expect(host!.querySelectorAll('[data-testid="hosted-doorbell-precheck"] li')).toHaveLength(3);
    expect(host!.querySelector('[data-testid="hosted-doorbell-cannot-confirm"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')).toBeNull();

    const limitNotice = host!.querySelector('[data-testid="hosted-doorbell-limit-notice"]')?.textContent ?? "";
    expect(limitNotice).toContain("150회");
    expect(limitNotice).toContain("10초");
    expect(limitNotice).toContain("일반 글");
    expect(limitNotice).toContain("내용");
    expect(limitNotice).toContain("대기 건수");

    expect(registerHostedDoorbell).not.toHaveBeenCalled();
    expect(unregisterHostedDoorbell).not.toHaveBeenCalled();
    expect(ringHostedDoorbell).not.toHaveBeenCalled();
  });

  it("영어 화면(en-US)에서는 새 한글 문구가 0개다", async () => {
    const locale = await makeLocale("en-US");
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
      doorbellLastFiredAtMs: 1_700_000_000_000,
      doorbellLastStatus: "ok_200",
    });
    renderTree(
      createElement(
        LocaleProvider,
        { locale },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DoorbellSection, {
            workspaceId: WS,
            connectionId: CONN,
            connection: registered,
            loading: false,
            offline: false,
            writesLocked: false,
          })
        )
      )
    );

    const text = host!.querySelector('[data-testid="hosted-doorbell-section"]')?.textContent ?? "";
    expect(text).toContain("Doorbell settings");
    expect(text).toContain("Test bell");
    expect(text).toContain("150");
    expect(text).toContain("10-second");
    expect(text).not.toMatch(/[가-힣]/);
  });

  it("서버 꺼짐(빈 404)과 확인 불가를 구별한다", async () => {
    const locale = await makeLocale("ko-KR");
    vi.mocked(ringHostedDoorbell).mockRejectedValueOnce(new ApiError(404, "HTTP 404"));
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    renderTree(
      createElement(
        LocaleProvider,
        { locale },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DoorbellSection, {
            workspaceId: WS,
            connectionId: CONN,
            connection: registered,
            loading: false,
            offline: false,
            writesLocked: false,
          })
        )
      )
    );

    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();

    const section = host!.querySelector('[data-testid="hosted-doorbell-section"]');
    expect(section?.getAttribute("data-server-state")).toBe("server_off");
    expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')?.textContent).toContain(
      "이 서버는 초인종이 꺼져 있어요"
    );
  });

  it("벨 시험 한 번에 요청 1회, 60초 쿨다운 동안 재시도 0회와 남은 초 표시, 기존 깨우기 저장소와 공유한다", async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const locale = await makeLocale("ko-KR");
    vi.mocked(ringHostedDoorbell).mockResolvedValue({
      requestedAtMs: t0,
      nextAllowedAtMs: t0 + 60_000,
    });
    const onRecheck = vi.fn();
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    renderTree(
      createElement(
        LocaleProvider,
        { locale },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DoorbellSection, {
            workspaceId: WS,
            connectionId: CONN,
            connection: registered,
            loading: false,
            offline: false,
            writesLocked: false,
            onRecheck,
          })
        )
      )
    );

    const testBtn = host!.querySelector('[data-testid="hosted-doorbell-test"]');
    click(testBtn);
    await flushMicrotasks();
    expect(ringHostedDoorbell).toHaveBeenCalledTimes(1);

    const cooldown = host!.querySelector('[data-testid="hosted-doorbell-test-cooldown"]');
    expect(cooldown?.textContent).toContain("60초");
    expect(testBtn?.getAttribute("aria-disabled")).toBe("true");

    // 60초 전에 다시 눌러도 재시도 0회
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-cooldown"]')?.textContent).toContain(
      "45초"
    );
    click(testBtn);
    await flushMicrotasks();
    expect(ringHostedDoorbell).toHaveBeenCalledTimes(1);
  });

  it("기존 다시 깨우기(wakeCooldownStore)가 60초 쿨다운을 걸면 벨 시험도 바로 잠긴다", async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    setWakeCooldown(CONN, t0 + 42_000);

    const locale = await makeLocale("ko-KR");
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    renderTree(
      createElement(
        LocaleProvider,
        { locale },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DoorbellSection, {
            workspaceId: WS,
            connectionId: CONN,
            connection: registered,
            loading: false,
            offline: false,
            writesLocked: false,
          })
        )
      )
    );

    const testBtn = host!.querySelector('[data-testid="hosted-doorbell-test"]');
    expect(testBtn?.getAttribute("aria-disabled")).toBe("true");
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-cooldown"]')?.textContent).toContain(
      "42초"
    );
    click(testBtn);
    await flushMicrotasks();
    expect(ringHostedDoorbell).toHaveBeenCalledTimes(0);
  });

  it("두드림 도착만 있고 두 번째 근거가 없으면 읽음 성공 표시 0건, 시간 초과 뒤 재확인으로 읽음 확인한다", async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const locale = await makeLocale("ko-KR");
    vi.mocked(ringHostedDoorbell).mockResolvedValue({
      requestedAtMs: t0,
      nextAllowedAtMs: t0 + 60_000,
    });
    const onRecheck = vi.fn();

    const mountWith = (conn: HostedAgentConnection) =>
      renderTree(
        createElement(
          LocaleProvider,
          { locale },
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(DoorbellSection, {
              workspaceId: WS,
              connectionId: CONN,
              connection: conn,
              loading: false,
              offline: false,
              writesLocked: false,
              onRecheck,
              pollIntervalMs: 5_000,
              timeoutMs: 15_000,
            })
          )
        )
      );

    const initial = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });
    mountWith(initial);

    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();
    expect(ringHostedDoorbell).toHaveBeenCalledTimes(1);

    // 1단계 근거(두드림 ok_200)만 도착, 에이전트 읽기 근거(lastWorkSignalAtMs) 없음
    const knockOnly = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
      doorbellLastFiredAtMs: t0 + 1_000,
      doorbellLastStatus: "ok_200",
      liveness: { state: "alive_idle", lastPingAtMs: t0 + 1_200 },
    });
    mountWith(knockOnly);

    const knockRow = host!.querySelector('[data-testid="hosted-doorbell-test-knock"]');
    const readRow = host!.querySelector('[data-testid="hosted-doorbell-test-read"]');
    expect(knockRow?.getAttribute("data-state")).toBe("delivered");
    expect(readRow?.getAttribute("data-state")).toBe("waiting");
    expect(readRow?.textContent).not.toContain("읽으러 왔어요");
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-no-read-evidence"]')).not.toBeNull();

    // 시간 초과(15초) 도달 → 읽음은 timed_out, 재확인 버튼 표시
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-read"]')?.getAttribute("data-state")).toBe(
      "timed_out"
    );
    const recheckCallsBefore = onRecheck.mock.calls.length;
    click(host!.querySelector('[data-testid="hosted-doorbell-test-recheck"]'));
    expect(onRecheck).toHaveBeenCalledTimes(recheckCallsBefore + 1);
    // 재확인은 벨 시험 요청을 다시 쏘지 않는다
    expect(ringHostedDoorbell).toHaveBeenCalledTimes(1);

    // 재확인 결과 두 번째 근거(lastWorkSignalAtMs >= requestedAtMs) 도착 → 읽음 확인
    mountWith(
      makeConnection({
        ...knockOnly,
        liveness: {
          state: "responsive",
          lastSignalAtMs: t0 + 16_000,
          lastWorkSignalAtMs: t0 + 16_000,
        },
      })
    );
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-read"]')?.getAttribute("data-state")).toBe(
      "confirmed"
    );
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-read"]')?.textContent).toContain(
      "읽으러 왔어요"
    );
  });
});
