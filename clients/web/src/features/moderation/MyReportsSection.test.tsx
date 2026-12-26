// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within as inside } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionContextValue } from "@/app/session";
import type { AppLocale } from "@/i18n/localeStore";
import { SettingsRoute } from "@/features/settings/SettingsRoute";
import { getCurrentSlot } from "@/lib/session";
import { koreanLocale } from "@/testing/koLocale";
import { HiddenProvider } from "./HiddenProvider";
import { storeHidden } from "./hiddenStore";
import { hiding, installDom, ME, messageId, PEER, quietClient, roster, session, within, WS } from "./hiddenTestKit";

// 설정의 「내가 한 신고」 (ADR-0241 D5 · D11). 진짜 설정 화면과 신고 목록의 읽기 하나로 잰다. 서버만 가짜다.

vi.mock("@/features/settings/ProfileSection", () => ({ ProfileSection: () => <div data-testid="section-profile" /> }));

const HOUR = 3_600_000;
const row = (kind: string, id: string, ago: number, state: string, operatorContactUrl?: string) => ({ target: { kind, id }, reportedAtMs: Date.now() - ago, state, operatorContactUrl });
const OPS = "https://ops.example.test";

let ko: AppLocale;
let mine: { status: number; reports: object[] };
let personal: { onFrame(frame: unknown): void } | null;
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
});
beforeEach(() => {
  localStorage.clear();
  mine = { status: 200, reports: [] };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    const [status, body] = pathname.endsWith("/reports/mine") ? [mine.status, mine.status === 200 ? { reports: mine.reports } : { error: { code: "x", message: "x" } }] : pathname.endsWith("/roster") ? [200, { members: roster }] : [404, {}];
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function settings() {
  const sessionValue: SessionContextValue = {
    ...session,
    realtime: { subscribePersonal: (_id: string, on: NonNullable<typeof personal>) => { personal = on; return () => { personal = null; }; } } as never,
  };
  render(within(<HiddenProvider><SettingsRoute /></HiddenProvider>, { locale: ko, value: hiding([]), client: quietClient(), route: "/settings?section=myReports", sessionValue }));
}
const rows = () => screen.queryAllByTestId("my-report");
const navRow = () => screen.queryByRole("button", { name: "내가 한 신고" });

describe("내가 한 신고", () => {
  it("무엇을 · 언제 · 상태 넷이 서고, 문의처는 서버가 준 줄에만 선다", async () => {
    mine.reports = [
      row("message", messageId(2), 0, "received"),
      row("member", PEER, 5 * HOUR, "no_viewer", OPS),
      row("expression", "e", 6 * HOUR, "handled"),
      row("member", messageId(99), 7 * HOUR, "expired", OPS),
    ];
    settings();
    await waitFor(() => expect(rows()).toHaveLength(4));
    await screen.findByText("도윤재");
    expect(rows().map((one) => one.textContent)).toEqual([
      "글방금 신고받았어요",
      "도윤재5시간 전 신고볼 사람이 없어요운영자에게 문의",
      "이모티콘6시간 전 신고처리했어요",
      "떠난 멤버7시간 전 신고기간이 지났어요운영자에게 문의",
    ]);
    expect(rows().map((one) => inside(one).queryByRole("link")?.getAttribute("href") ?? null)).toEqual([null, OPS, null, OPS]);
  });

  it("관리자가 끝내면 새로 열지 않아도 상태가 바뀐다", async () => {
    mine.reports = [row("message", messageId(2), 0, "received")];
    settings();
    await waitFor(() => expect(screen.getByTestId("my-report-state").textContent).toBe("받았어요"));
    mine.reports = [row("message", messageId(2), 0, "handled")];
    act(() => personal!.onFrame({ type: "moderation.changed" }));
    await waitFor(() => expect(screen.getByTestId("my-report-state").textContent).toBe("처리했어요"));
  });

  it("신고가 없는 옛 서버(404)에서는 목차에 줄이 없고, 주소로 와도 프로필이다", async () => {
    mine.status = 404;
    settings();
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect([navRow(), screen.queryByTestId("my-reports")]).toEqual([null, null]);
    expect(screen.getByTestId("section-profile")).toBeTruthy();
    cleanup();
    mine.status = 200;
    settings();
    await waitFor(() => expect(navRow()).not.toBeNull());
    expect(await screen.findByTestId("my-reports-empty")).toHaveProperty("textContent", "신고한 것이 없어요");
  });

  it("못 읽었으면 「신고한 것이 없어요」가 아니라 못 읽었다고 말하고, 다시 시도하면 읽는다", async () => {
    // 전에 읽어 둔 목록이 있는 기기다: 신고를 받는 서버인 것은 안다.
    storeHidden(getCurrentSlot(), `${WS}:${ME}`, []);
    mine = { status: 500, reports: [row("message", messageId(2), 0, "handled")] };
    settings();
    const failed = await screen.findByTestId("my-reports-failed");
    expect(failed.textContent).toContain("신고를 불러오지 못했어요");
    expect(screen.queryByTestId("my-reports-empty")).toBeNull();
    mine.status = 200;
    fireEvent.click(inside(failed).getByRole("button"));
    await waitFor(() => expect(screen.getByTestId("my-report-state").textContent).toBe("처리했어요"));
  });
});
