// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, expect, it } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { mergeCascadeFallback } from "@momo/core/features/timeline/cascadeModel";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { CascadeContext } from "./cascadeContext";
import { MessageRow } from "./MessageRow";

// 다른 모델이나 다른 회사가 답한 글의 한 줄(#8099). 문장은 코어의 시험(`modelSwap.test.ts`)이 보고, 여기서는 줄에 이어졌는지를 본다.

const AGENT = "00000000-0000-7000-8000-000000000101";
const RUN = "0199aa11-2222-7000-8000-0000000006b1";
const LINK = ["settings", "provider-link"];
const SWAP = {
  asked: "claude-fable-5-2", asked_label: "Claude Fable 5.2", asked_company: "Anthropic (Claude)",
  answered: "claude-opus-5-6", answered_label: "Claude Opus 5.6", answered_company: "Anthropic (Claude)", reason: "model_busy",
};
const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: "me", workspaceId: "w", kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "ws://oort.test" },
  workspaceId: "w", realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
} as SessionContextValue;
let locale: AppLocale;
beforeAll(async () => {
  locale = await koreanLocale();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;
});
afterEach(cleanup);

function row(swap: unknown, { operator = false, kind = "agent" }: { operator?: boolean; kind?: "agent" | "human" } = {}) {
  const author = { id: AGENT, workspaceId: "w", kind, status: "active", displayName: "코메토", handle: "cometto", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1 } as RosterMember;
  const message = {
    id: "0199eeee-0000-7000-8000-000000000402", channelId: "c", seq: 2, hlcTs: 2, hlcCount: 0, authorMemberId: AGENT, type: "text", body: "다 봤어요.", state: "sent", createdAtMs: 2000,
    props: { run_id: RUN, source: "agent_worker.final_text.v0", ...(swap === undefined ? {} : { model_swap: swap }) },
  } as Message;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (operator) client.setQueryData(LINK, {});
  const fallbacks = mergeCascadeFallback(new Map(), { runId: RUN, from: 0, to: 1, reason: "http_529", fromEndpointLabel: "a.test", toEndpointLabel: "b.test" });
  return render(
    <LocaleProvider locale={locale}>
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <SessionProvider value={session}>
          <OpenMemberProfileContext.Provider value={() => undefined}>
            <CascadeContext.Provider value={fallbacks}>
              <MessageRow message={message} startsGroup directory={makeDirectory([author])} />
            </CascadeContext.Provider>
          </OpenMemberProfileContext.Provider>
          </SessionProvider>
        </QueryClientProvider>
      </MemoryRouter>
    </LocaleProvider>
  );
}

it("답 아래에 한 줄이 서고, 같은 일을 말하는 옛 줄은 함께 서지 않는다", () => {
  const view = row(SWAP);
  expect(view.getByTestId("model-swap-line").textContent).toBe("Fable 5.2가 지금 바빠서 Opus 5.6이 답했어요");
  expect(view.queryByTestId("cascade-notice")).toBeNull();
  cleanup();
  expect(row(undefined).getAllByTestId("cascade-notice")).toHaveLength(1);
});
it("모델이 같고 회사만 바뀐 답도 말한다", () => {
  const same = { ...SWAP, asked: SWAP.answered, asked_label: SWAP.answered_label, answered_company: "OpenRouter", reason: "key_changed" };
  expect(row(same).getByTestId("model-swap-line").textContent).toBe("이 답은 OpenRouter로 보냈어요");
});
it("운영자로 확인된 사람에게만 키 화면으로 가는 길이 된다", () => {
  expect(row(SWAP).getByTestId("model-swap-line").querySelector("a")).toBeNull();
  cleanup();
  expect(row(SWAP, { operator: true }).getByTestId("model-swap-line").querySelector("a")?.getAttribute("href")).toBe("/ai/team-keys");
});
it("사람이 쓴 글에는 서지 않는다", () => {
  expect(row(SWAP, { kind: "human" }).queryByTestId("model-swap-line")).toBeNull();
});
