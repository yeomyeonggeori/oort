// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { ApiError } from "@momo/core/lib/api";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import {
  DoorbellRingLimitedError,
  registerHostedDoorbell,
  ringHostedDoorbell,
  unregisterHostedDoorbell,
} from "@momo/core/features/hostedAgents/api";
import {
  resetWakeCooldowns,
  setWakeCooldown,
} from "@/features/agents/wakeCooldownStore";
import { ConnectionContext } from "@/features/common/connectionContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { connectionScene } from "@/testing/connectionViews";
import { DoorbellSection } from "./DoorbellSection";
import {
  HOSTED_DOORBELL_MUTATION_KEY,
  purgeHostedDoorbellMutations,
} from "./doorbellScope";
import { HOSTED_CREDENTIAL_MUTATION_KEY } from "./hostedCredentialScope";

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

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function submitForm(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("DoorbellSection (#7467)", () => {
  it("이 설치에서 쓸 수 없으면 한도 · 준비물 없이 사실 한 줄만 보이고 쓰기 0회다 (#8023)", async () => {
    const locale = await makeLocale("ko-KR");
    renderTree(
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={makeConnection()}
            loading={false}
            offline={false}
            writesLocked={false}
          />
        </QueryClientProvider>
      </LocaleProvider>
    );
    const section = host!.querySelector('[data-testid="hosted-doorbell-section"]');
    expect(section?.getAttribute("data-server-state")).toBe("cannot_confirm");
    expect(section?.textContent).toContain("초인종");
    expect(section?.textContent).not.toContain("도어벨");
    const note = host!.querySelector('[data-testid="hosted-doorbell-empty"]');
    expect(note?.textContent).toBe(
      "이 설치에서는 지금 초인종을 쓸 수 없어요. 초인종 없이도 연결과 받은함 전달은 그대로예요."
    );
    expect(note?.className).toContain("text-meta");
    // 누를 수 없는 것을 약속하지 않는다: 준비물 · 한도 · 환경 변수 이름 · 「확인되면」 약속이 없다.
    expect(host!.querySelector('[data-testid="hosted-doorbell-precheck"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-limit-notice"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-cannot-confirm"]')).toBeNull();
    expect(section?.textContent).not.toContain("MOMO_DOORBELL_ENABLED");
    expect(section?.textContent).not.toContain("확인되면");
    expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-form"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-register"]')).toBeNull();
    // 문장 수: 구획 제목을 빼고 두 문장 이하.
    const sentences = (section?.textContent ?? "").split(/[.。]/).filter((p) => p.trim() !== "");
    expect(sentences.length).toBeLessThanOrEqual(3);

    expect(registerHostedDoorbell).not.toHaveBeenCalled();
    expect(unregisterHostedDoorbell).not.toHaveBeenCalled();
    expect(ringHostedDoorbell).not.toHaveBeenCalled();
  });

  it("확인된 설치: 초인종 용어, 준비물 2가지, 실제 한도(150회·10초)·내용 0개 안내를 표시하고 쓰기 0회다", async () => {
    const locale = await makeLocale("ko-KR");
    renderTree(
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={makeConnection()}
            loading={false}
            offline={false}
            writesLocked={false}
            doorbellAvailable={true}
          />
        </QueryClientProvider>
      </LocaleProvider>
    );

    const section = host!.querySelector('[data-testid="hosted-doorbell-section"]');
    expect(section?.getAttribute("data-server-state")).toBe("cannot_confirm");
    expect(section?.textContent).toContain("초인종");
    expect(section?.textContent).not.toContain("도어벨");
    expect(host!.querySelectorAll('[data-testid="hosted-doorbell-precheck"] li')).toHaveLength(2);
    expect(host!.querySelector('[data-testid="hosted-doorbell-cannot-confirm"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-form"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')).toBeNull();

    const limitNotice = host!.querySelector('[data-testid="hosted-doorbell-limit-notice"]')?.textContent ?? "";
    expect(limitNotice).toContain("150회");
    expect(limitNotice).toContain("정책 기준");
    expect(limitNotice).toContain("서버 설정");
    expect(limitNotice).toContain("10초");
    expect(limitNotice).toContain("일반 글");
    expect(limitNotice).toContain("내용");
    expect(limitNotice).toContain("대기 건수");
    expect(limitNotice).toContain("자동 울림");
    expect(limitNotice).toContain("수동");
    expect(limitNotice).toContain("60초");
    expect(limitNotice).toContain("5회");

    expect(registerHostedDoorbell).not.toHaveBeenCalled();
    expect(unregisterHostedDoorbell).not.toHaveBeenCalled();
    expect(ringHostedDoorbell).not.toHaveBeenCalled();
  });

  it("영어 화면(en-US)에서는 초기·실패·검증·진행 중 상태까지 새 한글 문구가 0개다", async () => {
    const locale = await makeLocale("en-US");
    let resolveRegister: ((value: unknown) => void) | null = null;
    vi.mocked(registerHostedDoorbell).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRegister = resolve;
        })
    );
    vi.mocked(ringHostedDoorbell)
      .mockRejectedValueOnce(new ApiError(401, "unauthorized"))
      .mockRejectedValueOnce(new ApiError(403, "forbidden"))
      .mockRejectedValueOnce(new ApiError(404, "doorbell is not registered"))
      .mockRejectedValueOnce(
        new ApiError(409, "doorbell requires an active hosted connection")
      );
    let resolveUnregister: ((value: unknown) => void) | null = null;
    vi.mocked(unregisterHostedDoorbell).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUnregister = resolve;
        })
    );

    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
      doorbellLastFiredAtMs: 1_700_000_000_000,
      doorbellLastStatus: "ok_200",
    });
    renderTree(
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={registered}
            loading={false}
            offline={false}
            writesLocked={false}
          />
        </QueryClientProvider>
      </LocaleProvider>
    );

    const sectionText = () =>
      host!.querySelector('[data-testid="hosted-doorbell-section"]')?.textContent ?? "";

    expect(sectionText()).toContain("Doorbell settings");
    expect(sectionText()).toContain("Test bell");
    expect(sectionText()).toContain("policy baseline");
    expect(sectionText()).toContain("150");
    expect(sectionText()).toContain("server configuration");
    expect(sectionText()).toContain("10-second");
    expect(sectionText()).toContain("60 seconds");
    expect(sectionText()).toContain("5 per hour");
    expect(sectionText()).not.toMatch(/[가-힣]/);

    // 1) 빈 폼 제출 → 검증 오류 문구에도 한글 0자
    submitForm(host!.querySelector('[data-testid="hosted-doorbell-form"]'));
    await flushMicrotasks();
    expect(sectionText()).toContain("Enter an https URL.");
    expect(sectionText()).toContain("Enter the sender key.");
    expect(sectionText()).not.toMatch(/[가-힣]/);

    // 2) 벨 시험 401/403/JSON 404/409 실패 안내에도 한글 0자
    for (let i = 0; i < 4; i += 1) {
      click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
      await flushMicrotasks();
      const failureBanner = host!.querySelector('[data-testid="hosted-doorbell-test-failure"]');
      expect(failureBanner).not.toBeNull();
      expect(failureBanner?.textContent).not.toMatch(/[가-힣]/);
      expect(sectionText()).not.toMatch(/[가-힣]/);
    }

    // 3) 교체(등록) 진행 중 상태 문구에도 한글 0자
    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-url"]') as HTMLInputElement,
      "https://hooks.example.com/new"
    );
    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-secret"]') as HTMLInputElement,
      "crsr_replace_key"
    );
    submitForm(host!.querySelector('[data-testid="hosted-doorbell-form"]'));
    await flushMicrotasks();
    expect(
      host!.querySelector('[data-testid="hosted-doorbell-register"]')?.textContent
    ).toBe("Replacing");
    expect(sectionText()).not.toMatch(/[가-힣]/);

    // 교체 실패(403) → 오류 배너와 닫기 버튼에도 한글 0자
    vi.mocked(registerHostedDoorbell).mockRejectedValueOnce(new ApiError(403, "forbidden"));
    await act(async () => {
      resolveRegister?.({
        connectionId: CONN,
        url: "https://hooks.example.com/new",
        secretMasked: "••••wxyz",
        registeredAtMs: 1_700_000_000_100,
      });
    });
    await flushMicrotasks();

    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-url"]') as HTMLInputElement,
      "https://hooks.example.com/fail"
    );
    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-secret"]') as HTMLInputElement,
      "crsr_fail_key"
    );
    submitForm(host!.querySelector('[data-testid="hosted-doorbell-form"]'));
    await flushMicrotasks();
    const regFail = host!.querySelector('[data-testid="hosted-doorbell-failure"]');
    expect(regFail).not.toBeNull();
    expect(regFail?.textContent).toContain("Dismiss");
    expect(regFail?.textContent).not.toMatch(/[가-힣]/);

    // 4) 해제 진행 중 상태 문구에도 한글 0자
    click(host!.querySelector('[data-testid="hosted-doorbell-unregister"]'));
    await flushMicrotasks();
    click(host!.querySelector('[data-testid="hosted-doorbell-unregister-confirm"]'));
    await flushMicrotasks();
    expect(sectionText()).toContain("Removing");
    expect(sectionText()).not.toMatch(/[가-힣]/);

    await act(async () => {
      resolveUnregister?.({
        connectionId: CONN,
        url: "https://hooks.example.com/doorbell",
        secretMasked: "••••abcd",
        registeredAtMs: 1_700_000_000_200,
      });
    });
    await flushMicrotasks();
  });

  it("서버 꺼짐(빈 404)과 확인 불가를 구별한다", async () => {
    const locale = await makeLocale("ko-KR");
    vi.mocked(ringHostedDoorbell).mockRejectedValueOnce(new ApiError(404, "HTTP 404"));
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    renderTree(
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={registered}
            loading={false}
            offline={false}
            writesLocked={false}
          />
        </QueryClientProvider>
      </LocaleProvider>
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
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={registered}
            loading={false}
            offline={false}
            writesLocked={false}
            onRecheck={onRecheck}
          />
        </QueryClientProvider>
      </LocaleProvider>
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
      <LocaleProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={registered}
            loading={false}
            offline={false}
            writesLocked={false}
          />
        </QueryClientProvider>
      </LocaleProvider>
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
        <LocaleProvider locale={locale}>
          <QueryClientProvider client={queryClient}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={conn}
              loading={false}
              offline={false}
              writesLocked={false}
              onRecheck={onRecheck}
              pollIntervalMs={5_000}
              timeoutMs={15_000}
            />
          </QueryClientProvider>
        </LocaleProvider>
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

    // 재확인 결과 합쳐진 작업 신호(lastWorkSignalAtMs)만 도착(진행 보고 등) → 읽음 미확인 유지, 성공 표시 0건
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
    const unconfirmedReadRow = host!.querySelector('[data-testid="hosted-doorbell-test-read"]');
    expect(unconfirmedReadRow?.getAttribute("data-state")).toBe("unconfirmed");
    expect(unconfirmedReadRow?.textContent).toContain("미확인");
    expect(unconfirmedReadRow?.textContent).not.toContain("읽으러 왔어요");
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-no-read-evidence"]')).not.toBeNull();

    // 분리된 실제 읽기 근거(lastInboxReadAtMs >= requestedAtMs) 도착 → 읽음 확인
    mountWith(
      makeConnection({
        ...knockOnly,
        liveness: {
          state: "responsive",
          lastSignalAtMs: t0 + 17_000,
          lastWorkSignalAtMs: t0 + 17_000,
          lastInboxReadAtMs: t0 + 17_000,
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

  it("두드림 실패(http_500) 뒤 진행 보고가 와도 읽음 성공 표시 0건이다", async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const locale = await makeLocale("ko-KR");
    vi.mocked(ringHostedDoorbell).mockResolvedValue({
      requestedAtMs: t0,
      nextAllowedAtMs: t0 + 60_000,
    });
    const mountWith = (conn: HostedAgentConnection) =>
      renderTree(
        <LocaleProvider locale={locale}>
          <QueryClientProvider client={queryClient}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={conn}
              loading={false}
              offline={false}
              writesLocked={false}
            />
          </QueryClientProvider>
        </LocaleProvider>
      );

    const base = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });
    mountWith(base);
    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();

    mountWith(
      makeConnection({
        ...base,
        doorbellLastFiredAtMs: t0 + 500,
        doorbellLastStatus: "http_500",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: t0 + 1_000,
        },
      })
    );

    expect(host!.querySelector('[data-testid="hosted-doorbell-test-knock"]')?.getAttribute("data-state")).toBe(
      "failed"
    );
    const readRow = host!.querySelector('[data-testid="hosted-doorbell-test-read"]');
    expect(readRow?.getAttribute("data-state")).toBe("unconfirmed");
    expect(readRow?.textContent).not.toContain("읽으러 왔어요");
  });

  it("이전 벨 시험 성공 뒤 다음 시험 요청이 거절(403·429·500)되면 지난 도착·읽음 성공 결과를 지운다", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const locale = await makeLocale("ko-KR");
    const mountWith = (conn: HostedAgentConnection) =>
      renderTree(
        <LocaleProvider locale={locale}>
          <QueryClientProvider client={queryClient}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={conn}
              loading={false}
              offline={false}
              writesLocked={false}
            />
          </QueryClientProvider>
        </LocaleProvider>
      );

    const base = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    const succeedOnce = async () => {
      vi.mocked(ringHostedDoorbell).mockResolvedValueOnce({
        requestedAtMs: now,
        nextAllowedAtMs: now + 60_000,
      });
      click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
      await flushMicrotasks();
      mountWith(
        makeConnection({
          ...base,
          doorbellLastFiredAtMs: now + 1_000,
          doorbellLastStatus: "ok_200",
          liveness: {
            state: "responsive",
            lastSignalAtMs: now + 2_000,
            lastWorkSignalAtMs: now + 2_000,
            lastInboxReadAtMs: now + 2_000,
          },
        })
      );
      expect(host!.querySelector('[data-testid="hosted-doorbell-test-knock"]')?.getAttribute("data-state")).toBe(
        "delivered"
      );
      expect(host!.querySelector('[data-testid="hosted-doorbell-test-read"]')?.getAttribute("data-state")).toBe(
        "confirmed"
      );
    };

    const advance = (ms: number) => {
      now += ms;
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    };

    mountWith(base);

    // 1) 성공 후 403 거절 — 요청 시작 시점부터 지난 결과가 지워지고 실패 배너와 함께 남지 않는다
    await succeedOnce();
    advance(61_000);
    let reject403: ((err: unknown) => void) | null = null;
    vi.mocked(ringHostedDoorbell).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          reject403 = reject;
        })
    );
    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-result"]')).toBeNull();

    await act(async () => {
      reject403?.(new ApiError(403, "forbidden"));
    });
    await flushMicrotasks();
    const panelText403 =
      host!.querySelector('[data-testid="hosted-doorbell-test-panel"]')?.textContent ?? "";
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-failure"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-result"]')).toBeNull();
    expect(panelText403).not.toContain("두드림이 도착했어요");
    expect(panelText403).not.toContain("읽으러 왔어요");

    // 2) 성공 후 429 한도 거절 — 남은 시간 안내만 보이고 지난 도착 성공은 남지 않는다
    await succeedOnce();
    advance(61_000);
    vi.mocked(ringHostedDoorbell).mockRejectedValueOnce(new DoorbellRingLimitedError(45));
    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();
    const panelText429 =
      host!.querySelector('[data-testid="hosted-doorbell-test-panel"]')?.textContent ?? "";
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-cooldown"]')?.textContent).toContain(
      "45초"
    );
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-result"]')).toBeNull();
    expect(panelText429).not.toContain("두드림이 도착했어요");
    expect(panelText429).not.toContain("읽으러 왔어요");

    // 3) 성공 후 500 거절 — 실패 배너만 보이고 지난 도착 성공은 남지 않는다
    advance(46_000);
    await succeedOnce();
    advance(61_000);
    vi.mocked(ringHostedDoorbell).mockRejectedValueOnce(new ApiError(500, "internal error"));
    click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
    await flushMicrotasks();
    const panelText500 =
      host!.querySelector('[data-testid="hosted-doorbell-test-panel"]')?.textContent ?? "";
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-failure"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-test-result"]')).toBeNull();
    expect(panelText500).not.toContain("두드림이 도착했어요");
    expect(panelText500).not.toContain("읽으러 왔어요");
  });

  it("오프라인 잠금 안내는 기기 오프라인과 서버 연결 불가를 구별해 말한다 (#5260)", async () => {
    const ko = await makeLocale("ko-KR");
    const conn = makeConnection();

    renderTree(
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={queryClient}>
          <ConnectionContext.Provider value={connectionScene("deviceOffline")}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={conn}
              loading={false}
              offline={true}
              writesLocked={false}
              doorbellAvailable={true}
            />
          </ConnectionContext.Provider>
        </QueryClientProvider>
      </LocaleProvider>
    );

    const offlineNote = host!.querySelector('[data-testid="hosted-doorbell-offline"]');
    expect(offlineNote?.textContent).toBe(
      "오프라인이라 지금은 초인종을 바꾸거나 시험할 수 없어요."
    );

    renderTree(
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={queryClient}>
          <ConnectionContext.Provider value={connectionScene("serverUnreachable")}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={conn}
              loading={false}
              offline={true}
              writesLocked={false}
              doorbellAvailable={true}
            />
          </ConnectionContext.Provider>
        </QueryClientProvider>
      </LocaleProvider>
    );

    const serverNote = host!.querySelector('[data-testid="hosted-doorbell-offline"]');
    expect(serverNote?.textContent).toBe(
      "서버에 닿지 못해 지금은 초인종을 바꾸거나 시험할 수 없어요."
    );
    expect(serverNote?.textContent).not.toContain("오프라인");
  });

  it("벨 시험(접수·403 거절·빈 404 서버 꺼짐) 요청은 화면을 닫으면 캐시에서 즉시 지워지고 다른 표면 요청만 남는다 (#7467)", async () => {
    const locale = await makeLocale("ko-KR");
    const FAKE_SECRET = "doorbell_fake_replace_key_9f2c4a71";
    const registered = makeConnection({
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    });

    async function seedUnrelatedMutation(client: QueryClient) {
      const unrelated = client.getMutationCache().build(client, {
        mutationKey: HOSTED_CREDENTIAL_MUTATION_KEY,
        mutationFn: async () => ({ ok: true }),
      });
      await unrelated.execute(undefined);
    }

    function doorbellOrUnscoped(client: QueryClient) {
      return client
        .getMutationCache()
        .getAll()
        .filter(
          (mutation) =>
            JSON.stringify(mutation.options.mutationKey) !==
            JSON.stringify(HOSTED_CREDENTIAL_MUTATION_KEY)
        );
    }

    function unmountSection() {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
      if (host) {
        host.remove();
        host = null;
      }
    }

    function mountDoorbell(client: QueryClient) {
      renderTree(
        <LocaleProvider locale={locale}>
          <QueryClientProvider client={client}>
            <DoorbellSection
              workspaceId={WS}
              connectionId={CONN}
              connection={registered}
              loading={false}
              offline={false}
              writesLocked={false}
            />
          </QueryClientProvider>
        </LocaleProvider>
      );
      setInputValue(
        host!.querySelector('[data-testid="hosted-doorbell-secret"]') as HTMLInputElement,
        FAKE_SECRET
      );
    }

    // 1) 벨 시험 접수(200) — 닫기 전 요청이 캐시에 있고, 닫은 직후(queryClient.clear 전) 0건이 된다.
    {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      await seedUnrelatedMutation(client);
      vi.mocked(ringHostedDoorbell).mockResolvedValueOnce({
        requestedAtMs: 1_700_000_000_000,
        nextAllowedAtMs: 1_700_000_060_000,
      });

      mountDoorbell(client);
      click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
      await flushMicrotasks();

      const beforeClose = doorbellOrUnscoped(client);
      expect(beforeClose).toHaveLength(1);
      expect(beforeClose[0]?.options.mutationKey).toEqual(HOSTED_DOORBELL_MUTATION_KEY);
      expect(beforeClose[0]?.gcTime).toBe(0);

      unmountSection();

      expect(doorbellOrUnscoped(client)).toHaveLength(0);
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(client.getMutationCache().getAll()[0]?.options.mutationKey).toEqual(
        HOSTED_CREDENTIAL_MUTATION_KEY
      );
      expect(purgeHostedDoorbellMutations(client)).toBe(0);
      client.clear();
    }

    // 2) 벨 시험 거절(403) — 닫기 전 요청이 캐시에 있고, 닫은 직후 해당 요청만 지워진다.
    {
      resetWakeCooldowns();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      await seedUnrelatedMutation(client);
      vi.mocked(ringHostedDoorbell).mockRejectedValueOnce(new ApiError(403, "forbidden"));

      mountDoorbell(client);
      click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
      await flushMicrotasks();

      const beforeClose = doorbellOrUnscoped(client);
      expect(beforeClose).toHaveLength(1);
      expect(beforeClose[0]?.options.mutationKey).toEqual(HOSTED_DOORBELL_MUTATION_KEY);
      expect(beforeClose[0]?.gcTime).toBe(0);

      unmountSection();

      expect(doorbellOrUnscoped(client)).toHaveLength(0);
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(client.getMutationCache().getAll()[0]?.options.mutationKey).toEqual(
        HOSTED_CREDENTIAL_MUTATION_KEY
      );
      client.clear();
    }

    // 3) 벨 시험 거절(빈 404 서버 꺼짐) — 요청 중 캐시에 있었고, 시험 패널·섹션이 닫힌 직후 0건이 된다.
    {
      resetWakeCooldowns();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      await seedUnrelatedMutation(client);
      let rejectRing: ((error: unknown) => void) | null = null;
      vi.mocked(ringHostedDoorbell).mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRing = reject;
          })
      );

      mountDoorbell(client);
      click(host!.querySelector('[data-testid="hosted-doorbell-test"]'));
      await flushMicrotasks();

      const inFlight = doorbellOrUnscoped(client);
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]?.options.mutationKey).toEqual(HOSTED_DOORBELL_MUTATION_KEY);
      expect(inFlight[0]?.gcTime).toBe(0);

      await act(async () => {
        rejectRing?.(new ApiError(404, "HTTP 404"));
      });
      await flushMicrotasks();
      expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')).not.toBeNull();
      expect(doorbellOrUnscoped(client)).toHaveLength(0);

      unmountSection();

      expect(doorbellOrUnscoped(client)).toHaveLength(0);
      expect(client.getMutationCache().getAll()).toHaveLength(1);
      expect(client.getMutationCache().getAll()[0]?.options.mutationKey).toEqual(
        HOSTED_CREDENTIAL_MUTATION_KEY
      );
      client.clear();
    }
  });

  it("쓸 수 있음이 확인되지 않으면 등록 양식을 가리고 안내만 남기며, 확인된 설치에서만 양식을 연다 (#7989)", async () => {
    // 1) 음성 대조(기본 미확인 설치): en-US 에서도 등록 양식·입력·버튼이 없고 안내만 한글 0자로 보인다.
    const en = await makeLocale("en-US");
    renderTree(
      <LocaleProvider locale={en}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={makeConnection()}
            loading={false}
            offline={false}
            writesLocked={false}
          />
        </QueryClientProvider>
      </LocaleProvider>
    );
    const unconfirmedText =
      host!.querySelector('[data-testid="hosted-doorbell-section"]')?.textContent ?? "";
    expect(host!.querySelector('[data-testid="hosted-doorbell-precheck"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-cannot-confirm"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-empty"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-form"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-url"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-secret"]')).toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-register"]')).toBeNull();
    expect(unconfirmedText).not.toMatch(/[가-힣]/);
    expect(registerHostedDoorbell).not.toHaveBeenCalled();

    // 2) 양성 대조(사용 가능 확인된 설치): 등록 양식이 열리고, 서버가 빈 404를 돌려주면 다시 닫힌다.
    const ko = await makeLocale("ko-KR");
    vi.mocked(registerHostedDoorbell).mockRejectedValueOnce(new ApiError(404, "HTTP 404"));
    renderTree(
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={queryClient}>
          <DoorbellSection
            workspaceId={WS}
            connectionId={CONN}
            connection={makeConnection()}
            loading={false}
            offline={false}
            writesLocked={false}
            doorbellAvailable={true}
          />
        </QueryClientProvider>
      </LocaleProvider>
    );
    expect(host!.querySelector('[data-testid="hosted-doorbell-form"]')).not.toBeNull();
    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-url"]') as HTMLInputElement,
      "https://hooks.example.com/doorbell"
    );
    setInputValue(
      host!.querySelector('[data-testid="hosted-doorbell-secret"]') as HTMLInputElement,
      "sample-val"
    );
    submitForm(host!.querySelector('[data-testid="hosted-doorbell-form"]'));
    await flushMicrotasks();

    expect(registerHostedDoorbell).toHaveBeenCalledTimes(1);
    expect(host!.querySelector('[data-testid="hosted-doorbell-gate-off"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="hosted-doorbell-form"]')).toBeNull();
  });
});
