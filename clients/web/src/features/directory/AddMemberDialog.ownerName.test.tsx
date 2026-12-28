// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { AddMemberButton } from "./AddMemberDialog";

// 멤버 화면에서 데려와도 처음 이름은 데려오는 사람의 것이다(#8092). 위저드는 받은 값만 본다.

const wizard = vi.hoisted(() => ({ launch: null as unknown }));
vi.mock("@/features/hostedAgents/HostedAgentWizard", () => ({
  HostedAgentWizard: ({ launch }: { launch: unknown }) => {
    if (launch !== null) wizard.launch = launch;
    return null;
  },
}));
vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "w1", session: { member: { id: "me", kind: "human", displayName: "옛 이름", handle: "seoyeon" } } }),
}));

const row = (over: Partial<RosterMember>) =>
  ({ id: "me", workspaceId: "w1", kind: "human", status: "active", displayName: "이서연", handle: "seoyeon", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as RosterMember;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});
afterEach(cleanup);

it("남의 그록봇이 있어도 「이서연의 그록봇」으로 시작하고, 이름은 명부의 지금 이름이다", async () => {
  const view = render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })}>
        <MemoryRouter>
          <AddMemberButton role="owner" members={[row({}), row({ id: "g", kind: "agent", displayName: "박도윤의 그록봇", handle: "doyun-grokbot" })]} />
        </MemoryRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  fireEvent.click(view.getByTestId("directory-add-member"));
  fireEvent.click(view.getByText("에이전트"));
  fireEvent.click(await view.findByTestId("add-member-agent-grok"));
  expect(wizard.launch).toEqual({ presetId: "grok", displayName: "이서연의 그록봇", handle: "seoyeon-grokbot", seedNumber: 1, autoAdvance: "create" });
});
