// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Approval, Channel, Message, RosterMember } from "@momo/core/lib/api";
import { canDecideApproval } from "@momo/core/features/approvals/canDecide";
import { agentCallItem } from "@momo/core/features/inbox/agentCallItem";
import { taskEntry } from "@momo/core/features/inbox/mailbox";
import { approvalItem } from "@momo/core/features/inbox/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { MessageRow } from "@/features/timeline/MessageRow";
import { approvalRowControl, awaitedApprovalId } from "./approvalsPanel";
import { needsMeFrom, workDecisionsByRun } from "./useNeedsMe";

const NOW = 1_800_000_000_000;
const WS = "00000000-0000-7000-8000-000000000001";
const CH_DM = "00000000-0000-7000-8000-000000000010";
const CH_TEAM = "00000000-0000-7000-8000-000000000011";
const CALLER = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const ADMIN = "00000000-0000-7000-8000-000000000103";
const MEMBER = "00000000-0000-7000-8000-000000000104";
const GUEST = "00000000-0000-7000-8000-000000000105";
const AGENT = "00000000-0000-7000-8000-000000000201";

const VIEWERS = [
  { id: CALLER, kind: "human" as const, role: "member" as const },
  { id: PEER, kind: "human" as const, role: "member" as const },
  { id: ADMIN, kind: "human" as const, role: "admin" as const },
  { id: MEMBER, kind: "human" as const, role: "member" as const },
  { id: GUEST, kind: "human" as const, role: "guest" as const },
] as const;

const rosterMember = (id: string, displayName: string, kind: "human" | "agent" = "human", role: RosterMember["role"] = "member"): RosterMember => ({
  id,
  workspaceId: WS,
  kind,
  role,
  status: "active",
  displayName,
  handle: id,
  channelCount: 1,
  channelIds: [CH_DM, CH_TEAM],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
});

const directory = makeDirectory([
  rosterMember(CALLER, "회원A"),
  rosterMember(PEER, "회원B"),
  rosterMember(ADMIN, "관리자", "human", "admin"),
  rosterMember(MEMBER, "일반멤버", "human", "member"),
  rosterMember(GUEST, "손님", "human", "guest"),
  rosterMember(AGENT, "코메토", "agent"),
]);

const channels = [
  { id: CH_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [CALLER, PEER] },
  { id: CH_TEAM, workspaceId: WS, kind: "public", name: "일반", muted: false, memberIds: [CALLER, PEER, ADMIN, MEMBER, GUEST] },
] as unknown as Channel[];

const makeApproval = (over: Partial<Approval>): Approval => ({
  id: "ap-1",
  workspaceId: WS,
  runId: "run-1",
  channelId: CH_TEAM,
  requestedBy: AGENT,
  actionType: "workspace_action",
  status: "pending",
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 600_000,
  decisionMode: "open",
  ...over,
});

const waitQuiet = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 220)));

let ko!: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});
afterEach(() => {
  cleanup();
});

describe("웹 승인 결정 자격 일치 표", () => {
  const cases = [
    {
      label: "dm.agent.admit",
      build: (viewerId: string) =>
        makeApproval({ channelId: CH_DM, workspaceActionId: "dm.agent.admit", pinnedTargetId: PEER, canDecide: viewerId === PEER, isReversible: true }),
      expected: 1,
    },
    {
      label: "channel.create",
      build: (viewerId: string) =>
        makeApproval({ workspaceActionId: "channel.create", canDecide: viewerId === ADMIN, isReversible: true }),
      expected: 1,
    },
    {
      label: "member.avatar.set",
      build: (viewerId: string) =>
        makeApproval({ workspaceActionId: "member.avatar.set", pinnedTargetId: CALLER, canDecide: viewerId === CALLER, isReversible: true }),
      expected: 1,
    },
    {
      label: "tool_call",
      build: (viewerId: string) =>
        makeApproval({ actionType: "tool_call", decisionMode: "inline", canDecide: viewerId !== GUEST, isReversible: false }),
      expected: 4,
    },
  ] as const;

  it.each(cases)("$label: 결정 가능 수 = 단추 수 = 배지 수 = 내 업무 수", ({ build, expected }) => {
    let canCount = 0;
    let buttonCount = 0;
    let badgeCount = 0;
    let workCount = 0;

    for (const viewer of VIEWERS) {
      const approval = build(viewer.id);
      if (canDecideApproval(approval, viewer.id)) canCount += 1;

      const base = approvalItem(ko.service.formatMessage, approval, { name: "코메토", isAgent: true }, "일반", NOW, { viewerId: viewer.id });
      const row = agentCallItem(base, approval, { formatMessage: ko.service.formatMessage, viewerId: viewer.id, channels, directory, nowMs: NOW });
      const items = row === null ? [] : [row];

      if (row !== null && awaitedApprovalId(approvalRowControl(row, { offline: false })) !== null) buttonCount += 1;
      badgeCount += needsMeFrom({ approvalItems: items, paneEntries: [], unreadMentions: 0, desktop: false }).approvals;
      workCount += workDecisionsByRun(items).size;
      expect(row === null ? null : taskEntry(ko.service.formatMessage, row, NOW) !== null).toBe(
        row === null ? null : awaitedApprovalId(approvalRowControl(row, { offline: false })) !== null
      );
    }

    expect([canCount, buttonCount, badgeCount, workCount]).toEqual([expected, expected, expected, expected]);
  });
});

describe("웹 메시지 미전달 안내 (notDeliveredTo)", () => {
  const renderRow = (viewerId: string, message: Message) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const session = { session: { member: { id: viewerId, kind: "human" } }, workspaceId: WS, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
    const wrap = (children: ReactNode) => (
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <SessionProvider value={session}>
              <OpenMemberProfileContext.Provider value={() => undefined}>{children}</OpenMemberProfileContext.Provider>
            </SessionProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </LocaleProvider>
    );
    return render(wrap(<MessageRow message={message} startsGroup directory={directory} />));
  };

  it("awaiting_consent가 실린 글은 보낸 사람에게만 안내 줄이 서고, 다른 사람과 옛 서버에는 서지 않는다", async () => {
    const baseMsg: Message = {
      id: "m-1",
      channelId: CH_DM,
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: CALLER,
      type: "text",
      body: "@코메토 확인해 줘",
      createdAtMs: NOW,
      notDeliveredTo: [{ agentMemberId: AGENT, reason: "awaiting_consent" }],
    };

    renderRow(CALLER, baseMsg);
    expect(screen.getByTestId("message-not-delivered").textContent).toBe(
      "허락을 기다리는 중이라 이 글은 아직 전해지지 않아요"
    );
    cleanup();

    renderRow(PEER, baseMsg);
    await waitQuiet();
    expect(screen.queryByTestId("message-not-delivered")).toBeNull();
    cleanup();

    renderRow(CALLER, { ...baseMsg, notDeliveredTo: undefined });
    await waitQuiet();
    expect(screen.queryByTestId("message-not-delivered")).toBeNull();
  });
});
