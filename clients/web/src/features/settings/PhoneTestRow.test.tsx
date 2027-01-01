// @vitest-environment jsdom
// 「폰 알림 확인」(#4342, 확정 시안 2장 A).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PushTestOutcome } from "@momo/core/features/settings/pushTest";
import { createDeferred } from "@momo/core/testkit";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { PhoneTestRow } from "./PhoneTestRow";

const offered = vi.hoisted(() => vi.fn());
const run = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/settings/pushTest", () => ({ readPushTestOffered: offered, runPushTest: run }));

let ko: AppLocale;
let root: Root;
let host: HTMLElement;
beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  offered.mockReset().mockResolvedValue(true);
  run.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const flush = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="phone-test-send"]');
const status = () => host.querySelector('[data-testid="phone-test-status"]')?.textContent;
async function mount(offline = false, shown = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const value = { workspaceId: "ws", realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
  act(() =>
    root.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value }, createElement(PhoneTestRow, { offline }))
        ),
      })
    )
  );
  // 줄이 설 때까지: 바쁜 기계에서는 한 박자에 서지 않는다.
  if (!shown) return flush();
  for (let turn = 0; turn < 200 && button() === null; turn += 1) await flush();
}

it("눌러 보내면 보내는 중이고, 답이 오면 보냈다고 한다", async () => {
  const answer = createDeferred<PushTestOutcome>();
  run.mockReturnValue(answer.promise);
  await mount();
  expect(button()?.textContent).toBe("보내 보기");
  expect(status()).toBe("");
  act(() => button()!.click());
  expect(status()).toBe("보내는 중");
  act(() => button()!.click());
  expect(run).toHaveBeenCalledTimes(1);
  await act(async () => answer.resolve("sent"));
  await flush();
  expect(status()).toBe("폰으로 보냈어요");
  expect(button()?.textContent).toBe("한 번 더");
});

it("닿지 않았으면 그렇게 말하고, 너무 잦아 보내지 않았으면 아무 말도 하지 않는다", async () => {
  await mount();
  run.mockResolvedValueOnce("failed");
  act(() => button()!.click());
  await flush();
  expect(status()).toBe("폰에 닿지 않았어요");
  run.mockResolvedValueOnce("busy");
  act(() => button()!.click());
  await flush();
  expect(status()).toBe("");
});

it("이 길이 없는 서버에는 줄이 없고, 끊긴 동안에는 눌리지 않는다", async () => {
  offered.mockResolvedValue(false);
  await mount(false, false);
  expect(offered).toHaveBeenCalled();
  expect(host.textContent).toBe("");
  act(() => root.unmount());
  root = createRoot(host);
  offered.mockResolvedValue(true);
  await mount(true);
  expect(button()?.disabled).toBe(true);
});
