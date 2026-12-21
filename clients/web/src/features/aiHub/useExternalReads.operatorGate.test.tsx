// @vitest-environment jsdom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as installationStatusApi from "@momo/core/features/settings/installationStatus";
import { selfMember } from "@momo/core/testkit";
import { useExternalReads } from "./useAiHubOverview";

vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: "w1",
    session: { member: selfMember({ workspaceId: "w1" }) },
  }),
}));

vi.mock("@/features/hostedAgents/hostedCredentialScope", () => ({
  hostedListQuery: (ws: string) => ({
    queryKey: ["hosted", ws],
    queryFn: async () => [],
  }),
}));

vi.mock("@/features/settings/webhookCredentialScope", () => ({
  webhookListQuery: (ws: string) => ({
    queryKey: ["webhooks", ws],
    queryFn: async () => [],
  }),
}));

vi.mock("@momo/core/features/settings/eventSubscriptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/eventSubscriptions")>()),
  listEventSubscriptions: async () => [],
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  listPlugins: async () => ({ plugins: [] }),
}));

vi.mock("@momo/core/features/settings/installationStatus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/installationStatus")>()),
  fetchInstallationAlertConfig: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function Probe({ checkInstallationOperator }: { checkInstallationOperator?: boolean }) {
  const reads = useExternalReads(
    checkInstallationOperator === undefined ? undefined : { checkInstallationOperator }
  );
  return createElement("span", {
    "data-testid": "operator-allowed",
    "data-value": String(reads.operatorAllowed),
  });
}

describe("useExternalReads — 설치 운영자 조회 경계 (#7472 · aiHubAttention 회귀)", () => {
  it("기본 호출(AI 개요 /ai)은 /v1/installation/alert-config를 요청하지 않고 operatorAllowed=false다", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: false,
      format: null,
      maskedTarget: null,
      updatedAt: null,
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: false } },
    });
    const view = render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Probe, {})
      )
    );
    // Allow any microtasks/effects to flush before checking zero requests.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(0);
    expect(view.getByTestId("operator-allowed").getAttribute("data-value")).toBe("false");
  });

  it("외부 연결 목차({ checkInstallationOperator: true })에서만 설치 운영자 조회를 실행한다", async () => {
    vi.mocked(installationStatusApi.fetchInstallationAlertConfig).mockResolvedValue({
      configured: true,
      format: "slack",
      maskedTarget: "hooks.slack.com/…",
      updatedAt: "2026-12-19T05:00:00Z",
      deadMansSwitchConfigured: false,
      deadMansSwitchMaskedTarget: null,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: false } },
    });
    const view = render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Probe, { checkInstallationOperator: true })
      )
    );
    await waitFor(() =>
      expect(view.getByTestId("operator-allowed").getAttribute("data-value")).toBe("true")
    );
    expect(vi.mocked(installationStatusApi.fetchInstallationAlertConfig)).toHaveBeenCalledTimes(1);
  });
});
