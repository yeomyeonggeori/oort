// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchAgentProfile, putAgentProfile } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { useAgentProfile } from "./useAgentProfile";

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchAgentProfile: vi.fn(),
    putAgentProfile: vi.fn(),
  };
});

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "w1", connStatus: "connected" }),
}));

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function SaveProbe() {
  const handle = useAgentProfile("agent-1");
  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        type: "button",
        onClick: () => {
          void handle.replace({
            instructions: "test",
            enabledTools: [],
            triggers: { mention: true },
          });
        },
      },
      "저장"
    ),
    handle.failure
      ? createElement("p", { role: "alert", "data-testid": "profile-save-error" }, handle.failure.message)
      : null
  );
}

function mountProbe() {
  vi.mocked(fetchAgentProfile).mockResolvedValue({
    agentMemberId: "agent-1",
    version: 1,
    instructions: "",
    enabledTools: [],
    triggers: { mention: true },
  } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    createElement(LocaleProvider, {
      locale: ko,
      children: createElement(QueryClientProvider, { client }, createElement(SaveProbe)),
    })
  );
}

describe("useAgentProfile 저장 실패: NetworkError 사전 문구 표시", () => {
  it("연결 불가이면 옛 한국어 문장을 그대로 알림에 보인다", async () => {
    vi.mocked(putAgentProfile).mockRejectedValueOnce(new NetworkError("unreachable", 15_000));
    mountProbe();
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    const alert = await screen.findByTestId("profile-save-error");
    expect(alert.textContent).toBe(
      "서버에 닿지 못했어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(alert.textContent).not.toContain("Network unreachable");
  });

  it("시간 초과이면 15초가 든 옛 한국어 문장을 그대로 알림에 보인다", async () => {
    vi.mocked(putAgentProfile).mockRejectedValueOnce(new NetworkError("timeout", 15_000));
    mountProbe();
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    const alert = await screen.findByTestId("profile-save-error");
    expect(alert.textContent).toBe(
      "서버가 15초 안에 응답하지 않았어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(alert.textContent).not.toContain("Network timeout");
  });
});
