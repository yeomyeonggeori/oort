import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { parseInboxPage } from "@momo/core/features/inbox/serverInbox";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { onEngine } from "@/testkit/markup.browser";
import { koreanLocale } from "@/testing/koLocale";
import { SeatDecision } from "./InboxDetail";

// 「처리할 일」의 채널 참여 결정 칸 (#7529). 좁아도 이름표는 한 줄에 서고, 두 단추는 화면 안에서 겹치지 않는다.
const id = (n: number) => `00000000-0000-4000-8000-000000000${n}`;
const page = parseInboxPage({ items: [], nextCursor: null, unreadCount: 0, todoCount: 1, hostedSeatRequestsPending: [{
  kind: "hosted_seat_request", seatRequestId: id(501), requestedAt: "2026-12-16T03:00:00.123456Z",
  requester: { memberId: id(502), displayName: "요청자", handle: "member" },
  agent: { memberId: id(503), displayName: "아주 긴 이름을 가진 도우미", handle: "helper-with-a-long-handle", classification: "personal", executionPlace: "external_connection", verifiedBrandBadge: null },
  channel: { id: id(504), name: "출시", kind: "private", hasGuests: true, isConfidential: true },
  effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:read", "messages:write"],
  effectiveReadTier: "mention_thread", effectiveReadGrantId: null, effectiveReadApprovedAtMs: null,
  canWriteMessages: true, canReportRuns: false, canReceiveInbox: true, canClaimJobs: false, canProposeWorkspaceActions: false, callableAudience: "owner_only",
}] });

describe.skipIf(ENGINES.length === 0)("채널 참여 결정 칸 (실제 엔진, #7529)", () => {
  it.each(ENGINES.flatMap((engine) => [1280, 402].flatMap((width) => [false, true].map((dark) => ({ engine, width, dark })))))("$engine $width 어둡게=$dark", async ({ engine, width, dark }) => {
    const row = page!.hostedSeatRequestsPending![0]!;
    const session = { workspaceId: id(1), session: { member: { id: id(2) } } } as unknown as SessionContextValue;
    const seat = createElement(SeatDecision, { row, blocked: false, onResult: () => true });
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: await koreanLocale(), children:
      createElement(QueryClientProvider, { client: new QueryClient() }, createElement(SessionProvider, { value: session }, seat)) }));
    await onEngine(engine, `<main class="px-2">${html}</main>`, async (view) => {
      await view.setViewportSize({ width, height: 900 });
      const seen = await view.getByTestId("seat-decision").evaluate((el) => ({
        over: el.scrollWidth > el.clientWidth,
        labels: [...el.querySelectorAll("dt")].map((dt) => { const text = document.createRange(); text.selectNodeContents(dt); return text.getClientRects().length; }),
        buttons: [...el.querySelectorAll("button")].map((button) => { const { left, right, height } = button.getBoundingClientRect(); return { left, right, height }; }),
      }));
      expect(seen.over).toBe(false);
      expect(seen.labels).toEqual([1, 1, 1]);
      expect(seen.buttons).toHaveLength(2);
      for (const { left, right, height } of seen.buttons) expect([left >= 0, right <= width, height >= (width === 402 ? 44 : 32)]).toEqual([true, true, true]);
      expect(seen.buttons[0]!.right).toBeLessThanOrEqual(seen.buttons[1]!.left);
    }, { dark });
  }, 60_000);
});
