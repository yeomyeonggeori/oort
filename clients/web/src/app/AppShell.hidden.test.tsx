// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createDeferred } from "@momo/core/testkit";
import { AppShell } from "@/app/AppShell";
import { Knows, installDom, messageId, quietClient, session, WS } from "@/features/moderation/hiddenTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// 신고 목록의 공급자가 셸에 서 있는가 (ADR-0241 D5). 공급자가 없는 자리의 기본값은 「가릴 것이 없다」라서, 셸이 공급자를 잃거나 어느 자리가 그
// 바깥으로 나가면 그 자리는 조용히 신고한 글을 비춘다. 답이 오기 전에 「모름」인지를 자리마다 묻는다: 바깥이면 0이라고 답한다.

const probe = vi.hoisted(() => (name: string, part: string) => async () => ({ [part]: (await import("@/features/moderation/hiddenTestKit")).Knows(name) }));
vi.mock("@/app/QuickSwitcher", probe("찾기", "QuickSwitcher"));
vi.mock("@/features/sidebar/Sidebar", probe("사이드바", "Sidebar"));
vi.mock("@/features/notifications/DesktopNotifications", probe("배너", "DesktopNotifications"));
vi.mock("@/features/reminders/ReminderDueWatcher", probe("다시 알림", "ReminderDueWatcher"));
vi.mock("@/features/decisionStage/DecisionStageHost", probe("결정 무대", "DecisionStageHost"));
vi.mock("@/lib/realtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/realtime")>()),
  createRealtime: () => new Proxy({}, { get: () => () => () => undefined }),
}));

const PLACES = ["대화", "찾기", "사이드바", "배너", "다시 알림", "결정 무대"];
const Conversation = Knows("대화");
let ko: AppLocale;
let answer: ReturnType<typeof createDeferred<Response>>;
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
});
beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  answer = createDeferred<Response>();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (String(input).endsWith("/moderation/reports/mine") ? answer.promise : new Response("{}", { status: 404 }))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("글과 배너가 서는 자리는 모두 신고 목록의 공급자 안에 있다: 답이 오기 전에는 모르고, 오면 다 함께 안다", async () => {
  render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={quietClient()}>
        <MemoryRouter initialEntries={["/c/room"]}>
          <Routes>
            <Route element={<AppShell session={session.session} onLogout={() => undefined} replaceSessionMember={() => undefined} />}>
              <Route path="*" element={<Conversation />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  const knows = () => Object.fromEntries(PLACES.map((name) => [name, screen.getByTestId(`knows-${name}`).textContent]));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes(`/${WS}/moderation/reports/mine`))).toBe(true));
  expect(knows()).toEqual(Object.fromEntries(PLACES.map((name) => [name, "모름"])));
  answer.resolve(new Response(JSON.stringify({ reports: [{ target: { kind: "message", id: messageId(2) }, reportedAtMs: 1, state: "received" }] })));
  await waitFor(() => expect(knows()).toEqual(Object.fromEntries(PLACES.map((name) => [name, "1"]))));
});
