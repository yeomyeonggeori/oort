// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listEventSubscriptions } from "@momo/core/features/settings/eventSubscriptions";
import { NetworkError } from "@momo/core/lib/http";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { EventSubscriptionSection } from "./EventSubscriptionSection";

vi.mock("@momo/core/features/settings/eventSubscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/eventSubscriptions")>();
  return { ...actual, listEventSubscriptions: vi.fn() };
});

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mountSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    createElement(LocaleProvider, {
      locale: ko,
      children: createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          null,
          createElement(EventSubscriptionSection, { workspaceId: "w1", offline: false })
        )
      ),
    })
  );
}

describe("이벤트 구독 화면: NetworkError 사전 문구 표시", () => {
  it("서버에 닿지 못하면 옛 한국어 문장을 그대로 배너에 보인다", async () => {
    vi.mocked(listEventSubscriptions).mockRejectedValueOnce(
      new NetworkError("unreachable", 15_000)
    );
    mountSection();
    const banner = await screen.findByTestId("event-subscription-error");
    expect(banner.textContent).toContain(
      "구독 목록을 불러오지 못했어요. 서버에 닿지 못했어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(banner.textContent).not.toContain("Network unreachable");
  });

  it("시간 초과이면 15초가 든 옛 한국어 문장을 그대로 배너에 보인다", async () => {
    vi.mocked(listEventSubscriptions).mockRejectedValueOnce(
      new NetworkError("timeout", 15_000)
    );
    mountSection();
    const banner = await screen.findByTestId("event-subscription-error");
    expect(banner.textContent).toContain(
      "구독 목록을 불러오지 못했어요. 서버가 15초 안에 응답하지 않았어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(banner.textContent).not.toContain("Network timeout");
  });
});
