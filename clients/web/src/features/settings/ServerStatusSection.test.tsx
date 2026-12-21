// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { WireShapeError } from "@momo/core/lib/wire";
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
  useExternalReads: (options?: { checkInstallationOperator?: boolean }) => {
    const operatorGate = useInstallationOperatorGate(
      options?.checkInstallationOperator === true
    );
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

function mountSection(locale?: AppLocale, providedClient?: QueryClient): {
  host: HTMLElement;
  client: QueryClient;
} {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client =
    providedClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } },
    });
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
  return { host, client };
}

function mountExternalPane(initialEntry = "/ai/external", providedClient?: QueryClient): {
  host: HTMLElement;
  client: QueryClient;
} {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client =
    providedClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } },
    });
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
  return { host, client };
}

describe("ServerStatusSection & AI 외부 연결 운영자 입구 (#7472)", () => {
  it("Acceptance 1: 설치 운영자에게만 맨 아래 입구가 보이고, 공간 관리자·일반 멤버는 입구·상세 요청·주소 변경 모두 0건", async () => {
    // 음성 대조: 공간 관리자 / 일반 멤버 (403)
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockRejectedValue(
      new ApiError(403, "instance operator required")
    );
    const { host: deniedEl } = mountExternalPane("/ai/external");
    await waitFor(() =>
      expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalled()
    );
    expect(deniedEl.querySelector('[data-testid="ai-external-row-server-status"]')).toBeNull();
    expect(vi.mocked(installationStatusApi.fetchInstallationStatus)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(installationStatusApi.saveInstallationAlertConfig)).toHaveBeenCalledTimes(0);

    // 직접 URL 진입 시에도 상세 요청 0건 · 변경 폼 0건
    act(() => root?.unmount());
    deniedEl.remove();
    const { host: directEl } = mountExternalPane("/ai/external/status");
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
    const { host: opEl } = mountExternalPane("/ai/external");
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

    const { host: el } = mountSection(koLocale);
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

    const { host: el } = mountSection(koLocale);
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

    // 적용한 상태 토큰은 입력칸에서 즉시 비워지고 화면 텍스트에도 0건
    expect(tokenInput.value).toBe("");
    expect(el.querySelector('[data-testid="server-status-token-clear"]')).not.toBeNull();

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

    const { host: el, client } = mountSection(koLocale);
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
    // 저장 뒤 입력칸이 비워지고 비밀 원문이 DOM · React Query 변경 기록 어디에도 남지 않는다
    expect(urlInput.value).toBe("");
    expect(el.textContent).toContain("hooks.slack.com/…");
    expect(el.textContent).not.toContain("SECRET_ALERT_PATH");
    const mutationStates = JSON.stringify(
      client.getMutationCache().getAll().map((m) => m.state)
    );
    expect(mutationStates).not.toContain("SECRET_ALERT_PATH");
  });

  it("H3: 같은 앱 캐시(staleTime 30s)로 목록에서 상세 이동 시 매번 재확인하고, 재확인 거절 시 즉시 닫힌다", async () => {
    const sharedClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 },
      },
    });
    const allowedConfig: installationStatusApi.InstallationAlertConfig = {
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    };
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig)
      .mockResolvedValueOnce(allowedConfig)
      .mockResolvedValueOnce(allowedConfig)
      .mockResolvedValueOnce(allowedConfig)
      .mockRejectedValueOnce(new ApiError(403, "operator revoked"));
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValue({
      kind: "public",
      status: "ok",
      checkedAt: "2026-12-19T05:30:00Z",
    });

    const { host: el } = mountExternalPane("/ai/external", sharedClient);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="ai-external-open-server-status"]')).not.toBeNull()
    );
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(1);

    // 같은 캐시에서 즉시 상세로 이동 -> 새 재확인이 실행되어 확인 중에 멈추지 않고 열린다
    fireEvent.click(el.querySelector('[data-testid="ai-external-open-server-status"]')!);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-section"]')).not.toBeNull()
    );
    expect(el.querySelector('[data-testid="server-status-checking"]')).toBeNull();
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(installationStatusApi.fetchInstallationStatus)).toHaveBeenCalledTimes(1);

    // 목록으로 돌아갔다가 다시 상세로 진입 시 서버가 403으로 거절 -> 즉시 닫히고 상태 조회 0회 추가
    fireEvent.click(el.querySelector('[data-testid="ai-external-back"]')!);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="ai-external-open-server-status"]')).not.toBeNull()
    );
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(3);

    fireEvent.click(el.querySelector('[data-testid="ai-external-open-server-status"]')!);
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-denied"]')).not.toBeNull()
    );
    expect(el.querySelector('[data-testid="server-status-alert-form"]')).toBeNull();
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(4);
    expect(vi.mocked(installationStatusApi.fetchInstallationStatus)).toHaveBeenCalledTimes(1);
  });

  it("Medium 2: 저장·삭제·시험 발송의 운영자 권한 거절은 폼을 닫고 비밀을 비우며, 읽기 토큰 401과 구별한다", async () => {
    const configuredConfig: installationStatusApi.InstallationAlertConfig = {
      configured: true,
      format: "slack",
      maskedTarget: "hooks.slack.com/…",
      updatedAt: "2026-12-19T05:35:00Z",
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    };
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue(
      configuredConfig
    );
    vi.mocked(installationStatusApi.fetchInstallationStatus)
      .mockResolvedValueOnce({
        kind: "public",
        status: "ok",
        checkedAt: "2026-12-19T05:30:00Z",
      })
      .mockRejectedValueOnce(new ApiError(401, "bad status token"));

    // 1) 읽기 토큰 자체가 401로 거절돼도 운영자 세션 승인과 폼은 유지된다
    const { host: el1 } = mountSection(koLocale);
    await waitFor(() =>
      expect(el1.querySelector('[data-testid="server-status-token-input"]')).not.toBeNull()
    );
    const tokenInput = el1.querySelector(
      '[data-testid="server-status-token-input"]'
    ) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "wrong-read-token-123" } });
    fireEvent.submit(el1.querySelector('[data-testid="server-status-token-form"]')!);
    await waitFor(() =>
      expect(el1.querySelector('[data-testid="server-status-read-error"]')).not.toBeNull()
    );
    expect(tokenInput.value).toBe("");
    expect(el1.querySelector('[data-testid="server-status-alert-form"]')).not.toBeNull();
    expect(el1.querySelector('[data-testid="server-status-denied"]')).toBeNull();

    // 2) 경보 저장이 403으로 거절되면 폼과 상세 읽기를 즉시 닫고 비밀과 변경 기록을 비운다
    vi.mocked(installationStatusApi.saveInstallationAlertConfig).mockRejectedValueOnce(
      new ApiError(403, "operator session required")
    );
    const urlInput = el1.querySelector(
      '[data-testid="server-status-alert-url-input"]'
    ) as HTMLInputElement;
    fireEvent.change(urlInput, {
      target: { value: "https://hooks.slack.com/services/T1/B2/REVOKED_SECRET" },
    });
    fireEvent.submit(el1.querySelector('[data-testid="server-status-alert-form"]')!);
    await waitFor(() =>
      expect(el1.querySelector('[data-testid="server-status-denied"]')).not.toBeNull()
    );
    expect(el1.querySelector('[data-testid="server-status-alert-form"]')).toBeNull();
    expect(el1.textContent).not.toContain("REVOKED_SECRET");

    // 3) 경보 삭제가 403으로 거절돼도 즉시 닫힌다
    act(() => root?.unmount());
    el1.remove();
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValue({
      kind: "public",
      status: "ok",
      checkedAt: "2026-12-19T05:30:00Z",
    });
    vi.mocked(installationStatusApi.deleteInstallationAlertConfig).mockRejectedValueOnce(
      new ApiError(403, "operator session revoked")
    );
    const { host: elDel } = mountSection(koLocale);
    await waitFor(() =>
      expect(elDel.querySelector('[data-testid="server-status-alert-remove"]')).not.toBeNull()
    );
    fireEvent.click(elDel.querySelector('[data-testid="server-status-alert-remove"]')!);
    fireEvent.click(elDel.querySelector('[data-testid="server-status-alert-remove-confirm"]')!);
    await waitFor(() =>
      expect(elDel.querySelector('[data-testid="server-status-denied"]')).not.toBeNull()
    );
    expect(elDel.querySelector('[data-testid="server-status-alert-form"]')).toBeNull();

    // 4) 시험 발송 403 거절 시에도 즉시 닫힌다
    act(() => root?.unmount());
    elDel.remove();
    vi.mocked(installationStatusApi.sendTestInstallationAlert).mockRejectedValueOnce(
      new ApiError(403, "operator session revoked")
    );
    const { host: el2 } = mountSection(koLocale);
    await waitFor(() =>
      expect(el2.querySelector('[data-testid="server-status-alert-test"]')).not.toBeNull()
    );
    fireEvent.click(el2.querySelector('[data-testid="server-status-alert-test"]')!);
    await waitFor(() =>
      expect(el2.querySelector('[data-testid="server-status-denied"]')).not.toBeNull()
    );
    expect(el2.querySelector('[data-testid="server-status-alert-form"]')).toBeNull();

    // 5) 계약 밖 응답(WireShapeError)도 fail-closed로 입구와 상세를 닫는다
    act(() => root?.unmount());
    el2.remove();
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockRejectedValueOnce(
      new WireShapeError()
    );
    const { host: el3 } = mountExternalPane("/ai/external");
    await waitFor(() =>
      expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalled()
    );
    expect(el3.querySelector('[data-testid="ai-external-row-server-status"]')).toBeNull();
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
    const { host: el } = mountSection();
    await waitFor(() =>
      expect(el.querySelector('[data-testid="server-status-section"]')).not.toBeNull()
    );
    const fullText = el.textContent ?? "";
    expect(fullText).toContain("Status URL");
    expect(fullText).toContain("System alert URL");
    expect(/[\uAC00-\uD7A3]/.test(fullText)).toBe(false);
  });

  it("Design Review H1 & H2: KeyValueRows는 내부 열쇠가 아닌 사전 이름을 그리고, 간격 사다리 밖 클래스를 쓰지 않는다", async () => {
    const rawKeys = [
      "migrations",
      "pending",
      "oldest",
      "failures",
      "lastSeen",
      "reason",
      "backend",
      "configured",
      "target",
      "updatedAt",
    ];
    const configuredAlert: installationStatusApi.InstallationAlertConfig = {
      configured: true,
      format: "slack",
      maskedTarget: "hooks.slack.com/…",
      updatedAt: "2026-12-19T05:35:00Z",
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    };
    const offLadderSpacingRe =
      /\b(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|size|w|h)-(?:0\.5|1\.5|2\.5|3\.5|5|7)\b/;

    // 1) 한국어: 공개 요약(안내 상자 포함) -> 토큰 적용 상세
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue(
      configuredAlert
    );
    vi.mocked(installationStatusApi.fetchInstallationStatus)
      .mockResolvedValueOnce({
        kind: "public",
        status: "degraded",
        checkedAt: "2026-12-19T05:30:00Z",
      })
      .mockResolvedValueOnce(DETAILED_SNAPSHOT);

    const { host: koEl } = mountSection(koLocale);
    await waitFor(() =>
      expect(koEl.querySelector('[data-testid="server-status-components-prompt"]')).not.toBeNull()
    );

    const promptEl = koEl.querySelector('[data-testid="server-status-components-prompt"]')!;
    const warningEl = koEl.querySelector('[data-testid="server-status-sender-warning"]')!;
    const warningIcon = warningEl.querySelector("svg")!;
    const refreshIcon = koEl.querySelector('[data-testid="server-status-refresh"] svg')!;

    for (const classAttr of [
      promptEl.getAttribute("class") ?? "",
      warningEl.getAttribute("class") ?? "",
      warningIcon.getAttribute("class") ?? "",
      refreshIcon.getAttribute("class") ?? "",
    ]) {
      expect(classAttr).not.toMatch(offLadderSpacingRe);
    }

    const tokenInput = koEl.querySelector(
      '[data-testid="server-status-token-input"]'
    ) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "op-token-for-label-check" } });
    fireEvent.submit(koEl.querySelector('[data-testid="server-status-token-form"]')!);

    await waitFor(() =>
      expect(koEl.querySelector('[data-testid="server-status-components"]')).not.toBeNull()
    );

    const nameHeader = koEl.querySelector(
      '[data-testid="server-status-component-en-webhook-sender"]'
    )!.parentElement!;
    expect(nameHeader.getAttribute("class") ?? "").not.toMatch(offLadderSpacingRe);

    const koDtTexts = Array.from(koEl.querySelectorAll("dt")).map((dt) => dt.textContent?.trim());
    for (const rawKey of rawKeys) {
      expect(koDtTexts).not.toContain(rawKey);
    }

    const dbCard = koEl.querySelector('[data-testid="server-status-component-database"]')!;
    expect(Array.from(dbCard.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual([
      "적용된 마이그레이션",
    ]);

    const senderCard = koEl.querySelector(
      '[data-testid="server-status-component-webhook-sender"]'
    )!;
    expect(Array.from(senderCard.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual([
      "대기 수",
      "가장 오래 기다린 시간",
      "실패 수",
      "마지막 박동",
      "상태 까닭",
    ]);
    const senderDds = Array.from(senderCard.querySelectorAll("dd"));
    expect(senderDds[0]?.hasAttribute("data-numeric")).toBe(true);
    expect(senderDds[1]?.hasAttribute("data-numeric")).toBe(true);
    expect(senderDds[2]?.hasAttribute("data-numeric")).toBe(true);
    expect(senderDds[3]?.hasAttribute("data-numeric")).toBe(true);
    expect(senderDds[4]?.hasAttribute("data-numeric")).toBe(false);
    expect(senderDds[4]?.className).toContain("break-keep");

    const notifierCard = koEl.querySelector('[data-testid="server-status-component-notifier"]')!;
    const notifierDds = Array.from(notifierCard.querySelectorAll("dd"));
    expect(notifierDds[3]?.textContent).toBe("기록 없음");
    expect(notifierDds[3]?.hasAttribute("data-numeric")).toBe(false);
    expect(notifierDds[3]?.className).toContain("break-keep");

    const storageCard = koEl.querySelector('[data-testid="server-status-component-storage"]')!;
    expect(Array.from(storageCard.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual([
      "저장소 방식",
    ]);
    expect(storageCard.querySelector("dd")?.hasAttribute("data-numeric")).toBe(true);

    expect(koDtTexts).toEqual(
      expect.arrayContaining(["현재 설정", "저장된 받는 곳", "마지막 변경 시각"])
    );

    // 2) 영어(en-US): 내부 열쇠 대신 영어 사전 이름이 그려진다
    act(() => root?.unmount());
    koEl.remove();
    vi.mocked(installationStatusApi.fetchInstallationStatus).mockResolvedValue(DETAILED_SNAPSHOT);
    const { host: enEl } = mountSection();
    await waitFor(() =>
      expect(enEl.querySelector('[data-testid="server-status-components"]')).not.toBeNull()
    );
    const enDtTexts = Array.from(enEl.querySelectorAll("dt")).map((dt) => dt.textContent?.trim());
    for (const rawKey of rawKeys) {
      expect(enDtTexts).not.toContain(rawKey);
    }
    expect(enDtTexts).toEqual(
      expect.arrayContaining([
        "Applied migrations",
        "Pending",
        "Oldest wait",
        "Failures",
        "Last heartbeat",
        "Status reason",
        "Storage backend",
        "Current status",
        "Saved destination",
        "Last updated",
      ])
    );
  });
});
