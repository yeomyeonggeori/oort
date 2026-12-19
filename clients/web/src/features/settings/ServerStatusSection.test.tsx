// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import * as installationStatusApi from "@momo/core/features/settings/installationStatus";
import { AiExternalPane } from "@/features/aiHub/AiExternalPane";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { useInstallationOperatorGate } from "./installationStatusScope";
import { ServerStatusSection } from "./ServerStatusSection";

vi.mock("@momo/core/features/settings/installationStatus", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/installationStatus")>();
  return {
    ...actual,
    buildInstallationStatusUrl: vi.fn(() => "https://oort.example.com/v1/status"),
    fetchInstallationAlertConfig: vi.fn(),
    fetchInstallationStatus: vi.fn(),
    saveInstallationAlertConfig: vi.fn(),
    deleteInstallationAlertConfig: vi.fn(),
    sendTestInstallationAlert: vi.fn(),
  };
});

vi.mock("@/features/aiHub/useAiHubOverview", () => ({
  useAppsRead: () => ({ state: "ok", value: 0 }),
  useExternalReads: () => {
    const operatorGate = useInstallationOperatorGate();
    return {
      input: {
        apps: { state: "ok", value: 1 },
        incoming: { state: "ok", value: 2 },
        outgoing: { state: "ok", value: 1 },
        externalAgents: { state: "ok", value: 0 },
      },
      hosted: { state: "ok", value: 0 },
      hostedBots: { state: "ok", value: 0 },
      operatorAllowed: operatorGate.state === "allowed",
    };
  },
}));

const DETAILED_SNAPSHOT: installationStatusApi.DetailedInstallationStatus = {
  kind: "detailed",
  status: "degraded",
  version: "0.1.48",
  checkedAt: "2026-12-19T05:30:00Z",
  components: {
    database: {
      status: "ok",
      migrationsApplied: 245,
      lastErrorCode: null,
      unknownErrorCode: false,
    },
    relay: {
      status: "ok",
      pending: 0,
      oldestPendingSeconds: 0,
      recentFailures: 0,
      lastSeenSeconds: 4,
      lastErrorCode: null,
      unknownErrorCode: false,
    },
    "webhook-sender": {
      status: "degraded",
      pending: 5,
      oldestPendingSeconds: 135,
      recentFailures: 2,
      lastSeenSeconds: 12,
      lastErrorCode: "queue_lagging",
      unknownErrorCode: false,
    },
    notifier: {
      status: "inactive",
      pending: 0,
      oldestPendingSeconds: 0,
      recentFailures: 0,
      lastSeenSeconds: null,
      lastErrorCode: null,
      unknownErrorCode: false,
    },
    "agent-worker": {
      status: "ok",
      pending: 1,
      oldestPendingSeconds: 18,
      recentFailures: 0,
      lastSeenSeconds: 6,
      lastErrorCode: null,
      unknownErrorCode: false,
    },
    scheduler: {
      status: "ok",
      pending: 0,
      oldestPendingSeconds: 0,
      recentFailures: 0,
      lastSeenSeconds: 2,
      lastErrorCode: null,
      unknownErrorCode: false,
    },
    storage: {
      status: "ok",
      backend: "s3",
      lastErrorCode: null,
      unknownErrorCode: false,
    },
  },
};

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockReset();
  vi.mocked(installationStatusApi.fetchInstallationStatus).mockReset();
  vi.mocked(installationStatusApi.saveInstallationAlertConfig).mockReset();
  vi.mocked(installationStatusApi.deleteInstallationAlertConfig).mockReset();
  vi.mocked(installationStatusApi.sendTestInstallationAlert).mockReset();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mountSection(locale?: AppLocale): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const inner = createElement(
    QueryClientProvider,
    { client },
    createElement(MemoryRouter, null, createElement(ServerStatusSection, { offline: false }))
  );
  act(() =>
    root?.render(
      locale ? createElement(LocaleProvider, { locale, children: inner }) : inner
    )
  );
  return host;
}

function mountExternalPane(initialEntry = "/ai/external"): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [initialEntry] },
            createElement(
              Routes,
              null,
              createElement(Route, {
                path: "/ai/external/*",
                element: createElement(AiExternalPane, {
                  offline: false,
                  workspaceId: "ws-1",
                  memberId: "m-1",
                }),
              })
            )
          )
        ),
      })
    )
  );
  return host;
}

describe("ServerStatusSection & AI 외부 연결 운영자 입구 (#7472)", () => {
  it("Acceptance 1: 설치 운영자에게만 맨 아래 입구가 보이고, 공간 관리자·일반 멤버는 입구·상세 요청·주소 변경 모두 0건", async () => {
    // 음성 대조: 공간 관리자 / 일반 멤버 (403)
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockRejectedValue(
      new ApiError(403, "instance operator required")
    );
    const deniedEl = mountExternalPane("/ai/external");
    await waitFor(() =>
      expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalled()
    );
    expect(deniedEl.querySelector('[data-testid="ai-external-row-server-status"]')).toBeNull();
    expect(vi.mocked(installationStatusApi.fetchInstallationStatus)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(installationStatusApi.saveInstallationAlertConfig)).toHaveBeenCalledTimes(0);

    // 직접 URL 진입 시에도 상세 요청 0건 · 변경 폼 0건
    act(() => root?.unmount());
    deniedEl.remove();
    const directEl = mountExternalPane("/ai/external/status");
    await waitFor(() =>
      expect(directEl.querySelector('[data-testid="server-status-denied"]')).not.toBeNull()
    );
    expect(vi.mocked(installationStatusApi.fetchInstallationStatus)).toHaveBeenCalledTimes(0);
    expect(directEl.querySelector('[data-testid="server-status-alert-form"]')).toBeNull();

    // 양성 대조: 설치 운영자 (200)
    act(() => root?.unmount());
    directEl.remove();
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    const opEl = mountExternalPane("/ai/external");
    await waitFor(() =>
      expect(opEl.querySelector('[data-testid="ai-external-row-server-status"]')).not.toBeNull()
    );
    const listIds = Array.from(
      opEl.querySelectorAll('[data-testid="ai-external-rows"] > li')
    ).map((li) => li.getAttribute("data-testid"));
    expect(listIds[listIds.length - 1]).toBe("ai-external-row-server-status");
  });

  it("Acceptance 2: 상태 주소와 정상/일부 장애/중단·마지막 확인 시각을 표시하고, 읽기 실패를 정상으로 그리지 않는다", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValueOnce({
      kind: "public",
      status: "down",
      checkedAt: "2026-12-19T05:30:00Z",
    });

    const el = mountSection(koLocale);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-overall-chip"]')?.textContent).toBe(
        "중단"
      )
    );
    expect(el.querySelector('[data-testid="server-status-endpoint-url"]')?.textContent).toBe(
      "https://oort.example.com/v1/status"
    );
    expect(el.querySelector('[data-testid="server-status-last-checked"]')?.textContent).toContain(
      "2026"
    );

    // 읽기 실패 시 절대 '정상'으로 그리지 않는다
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockRejectedValueOnce(
      new NetworkError("unreachable", 15_000)
    );
    fireEvent.click(el.querySelector('[data-testid="server-status-refresh"]')!);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-read-error"]')).not.toBeNull()
    );
    const chipText = el.querySelector('[data-testid="server-status-overall-chip"]')?.textContent;
    expect(chipText).toBe("확인 실패");
    expect(chipText).not.toBe("정상");
  });

  it("Acceptance 3: 구성 요소별 대기 수·가장 오래 기다린 시간·실패 수·마지막 박동과 쉬운 이름+영문 이름을 표시한다", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    vi.mocked(installationStatusApi.fetchInstallationStatus)
      .mockResolvedValueOnce({
        kind: "public",
        status: "degraded",
        checkedAt: "2026-12-19T05:30:00Z",
      })
      .mockResolvedValueOnce(DETAILED_SNAPSHOT);

    const el = mountSection(koLocale);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-token-input"]')).not.toBeNull()
    );

    const tokenInput = el.querySelector(
      '[data-testid="server-status-token-input"]'
    ) as HTMLInputElement;
    expect(tokenInput.type).toBe("password");

    fireEvent.change(tokenInput, { target: { value: "op-token-secret-xyz-123456" } });
    fireEvent.submit(el.querySelector('[data-testid="server-status-token-form"]')!);

    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-components"]')).not.toBeNull()
    );

    const senderCard = el.querySelector('[data-testid="server-status-component-webhook-sender"]')!;
    expect(senderCard.textContent).toContain("알림 전송");
    expect(
      senderCard.querySelector('[data-testid="server-status-component-en-webhook-sender"]')
        ?.textContent
    ).toBe("webhook-sender");
    expect(senderCard.textContent).toContain("5건");
    expect(senderCard.textContent).toContain("2분");
    expect(senderCard.textContent).toContain("2건");
    expect(senderCard.textContent).toContain("12초 전");
    expect(senderCard.textContent).toContain("대기 줄이 밀리고 있어요");

    // 토큰 원문은 화면 텍스트에 0건
    expect(el.textContent).not.toContain("op-token-secret-xyz-123456");
  });

  it("Acceptance 4 & 6: 전송 담당 중단 고지, 경보 주소 저장 성공/실패 각 1회 대조, 비밀 주소 비노출 및 세션 인증 분리", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValue({
      kind: "public",
      status: "ok",
      checkedAt: "2026-12-19T05:30:00Z",
    });

    const el = mountSection(koLocale);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-sender-warning"]')).not.toBeNull()
    );
    expect(el.querySelector('[data-testid="server-status-sender-warning"]')?.textContent).toContain(
      "webhook-sender"
    );

    const urlInput = el.querySelector(
      '[data-testid="server-status-alert-url-input"]'
    ) as HTMLInputElement;
    expect(urlInput.type).toBe("password");

    // 실패 1회 대조 (서버 거절)
    const secretUrl = "https://hooks.slack.com/services/T111/B222/SECRET_ALERT_PATH";
    vi.mocked(installationStatusApi.saveInstallationAlertConfig).mockRejectedValueOnce(
      new ApiError(400, "private address blocked")
    );
    fireEvent.change(urlInput, { target: { value: secretUrl } });
    fireEvent.submit(el.querySelector('[data-testid="server-status-alert-form"]')!);

    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-alert-error"]')).not.toBeNull()
    );
    expect(el.textContent).not.toContain("SECRET_ALERT_PATH");

    // 성공 1회 대조 (승인된 설치 운영자 세션, usingStatusTokenOnly: false)
    vi.mocked(installationStatusApi.saveInstallationAlertConfig).mockResolvedValueOnce({
      configured: true,
      format: "oort",
      maskedTarget: "hooks.slack.com/…",
      updatedAt: "2026-12-19T05:35:00Z",
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    fireEvent.submit(el.querySelector('[data-testid="server-status-alert-form"]')!);

    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-alert-success"]')).not.toBeNull()
    );
    expect(vi.mocked(installationStatusApi.saveInstallationAlertConfig)).toHaveBeenLastCalledWith(
      { format: "oort", url: secretUrl },
      { hasOperatorSession: true, usingStatusTokenOnly: false }
    );
    // 저장 뒤 입력칸이 비워지고 비밀 원문이 DOM 어디에도 남지 않는다
    expect(urlInput.value).toBe("");
    expect(el.textContent).toContain("hooks.slack.com/…");
    expect(el.textContent).not.toContain("SECRET_ALERT_PATH");
  });

  it("Acceptance 5: 영어 화면(en-US)에서 새 한글 문구가 0개다", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: true,
      format: "slack",
      maskedTarget: "hooks.slack.com/…",
      updatedAt: "2026-12-19T05:35:00Z",
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValue(DETAILED_SNAPSHOT);

    // LocaleProvider를 감싸지 않으면 기본 en-US 카탈로그로 렌더된다.
    const el = mountSection();
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-section"]')).not.toBeNull()
    );
    const fullText = el.textContent ?? "";
    expect(fullText).toContain("Status URL");
    expect(fullText).toContain("System alert URL");
    expect(/[\uAC00-\uD7A3]/.test(fullText)).toBe(false);
  });
});
