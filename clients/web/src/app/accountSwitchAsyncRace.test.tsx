// @vitest-environment jsdom

import { act, createElement, createRef, Fragment, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadState } from "@momo/core/lib/api";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import { ShellNavProvider } from "@/app/shellNav";
import { SessionProvider, type SessionContextValue } from "@/app/session";

// =============================================================================
// #6368 불변식 — 요청을 시작할 때 잡은 계정 칸·열쇠만 갱신·정리한다.
// 비동기 응답이 계정 전환 뒤에 도착해도 새 계정의 초안·원장·영수증을 건드리지 않는다.
// =============================================================================

const wire = vi.hoisted(() => ({
  leaveGate: null as Promise<void> | null,
  leaveCalls: 0,
  closeDmGate: null as Promise<void> | null,
  closeDmFailStatus: null as number | null,
  decideGate: null as Promise<void> | null,
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    leaveDm: async () => {
      wire.leaveCalls += 1;
      if (wire.leaveGate !== null) await wire.leaveGate;
    },
    closeDm: async () => {
      if (wire.closeDmGate !== null) await wire.closeDmGate;
      if (wire.closeDmFailStatus !== null) throw new actual.ApiError(wire.closeDmFailStatus, "absent");
    },
    reopenDm: async () => undefined,
  };
});

vi.mock("@momo/core/features/scheduled/api", () => ({
  listAllScheduledMessages: vi.fn(async () => []),
  createScheduledMessage: vi.fn(),
  updateScheduledMessage: vi.fn(),
  sendScheduledMessageNow: vi.fn(),
  deleteScheduledMessage: vi.fn(),
}));

vi.mock("@momo/core/features/timeline/approvalDecision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/timeline/approvalDecision")>();
  return {
    ...actual,
    decideApproval: async () => {
      if (wire.decideGate !== null) await wire.decideGate;
      return {
        kind: "committed" as const,
        status: "approved" as const,
        decidedAtMs: 1_700_000_000_000,
        decidedByMemberId: M1,
      };
    },
  };
});

import "@/lib/coreHost";
import "@/app/accountData";
import * as sessionMod from "@/lib/session";
import {
  openDraftsForSignIn,
  readDraft,
  readFailedSends,
  readThreadDraft,
  rememberFailedSend,
  writeDraft,
  writeThreadDraft,
} from "@/features/chat/draftStore";
import {
  addFiles,
  readSurface,
  resetAttachmentDraftsForTest,
  surfaceKey,
} from "@/features/attachments/draftStore";
import { DmLeaveHost } from "@/features/sidebar/DmLeaveHost";
import { requestDmLeave, resetDmLeaveStoreForTest, useDmLeaveStore } from "@/features/sidebar/dmLeaveStore";
import { resetDmClosureFoldForTest } from "@/features/sidebar/dmClosureModel";
import {
  closedAtSeqOf,
  closedDmsFor,
  closeDmOnDevice,
  reloadClosedDmsForTest,
} from "@/features/sidebar/sidebarDmClosure";
import {
  resetDmMigrationForTest,
  useDmClosureActions,
  useDmLedgerMigration,
  type DmClosureActions,
} from "@/features/sidebar/useDmVisibility";
import { InboxApprovalActions } from "@/features/inbox/InboxApprovalActions";
import { resetSettledApprovalsForTest, settledApprovalFor } from "@/features/timeline/settledApprovals";
import { resetSchedulerDisabledForTest } from "@/features/scheduled/useScheduled";

const SERVER = "https://oort.example.test";
const SAME_WS = "00000000-0000-7000-8000-000000000001";
const LOGIN_WS2 = "00000000-0000-7000-8000-000000000002";
const SAME_CH = "00000000-0000-7000-8000-000000000301";
const SAME_ROOT = "00000000-0000-7000-8000-00000000a001";
const M1 = "00000000-0000-7000-8000-000000000101";
const M2 = "00000000-0000-7000-8000-000000000102";

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

function memberFor(id: string, workspaceId: string, handle: string, displayName: string) {
  return { id, workspaceId, kind: "human" as const, displayName, handle };
}

function sessionContext(slot: 1 | 2): SessionContextValue {
  const member =
    slot === 1
      ? memberFor(M1, SAME_WS, "alpha", "계정 하나")
      : memberFor(M2, SAME_WS, "beta", "계정 둘");
  return {
    workspaceId: SAME_WS,
    session: {
      accessToken: `at-${slot}`,
      refreshToken: `rt-${slot}`,
      realtimeWebSocketUrl: "wss://oort.example.test/ws",
      member,
    },
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function readRow(channelId: string, patch: Partial<ReadState> = {}): ReadState {
  return {
    channelId,
    lastReadSeq: 4,
    latestSeq: 10,
    unreadCount: 0,
    mentionCount: 0,
    markedUnreadBeforeSeq: null,
    latestReadableSeq: 10,
    closedAtSeq: null,
    historyFromSeq: null,
    ...patch,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  wire.leaveGate = null;
  wire.leaveCalls = 0;
  wire.closeDmGate = null;
  wire.closeDmFailStatus = null;
  wire.decideGate = null;
  localStorage.clear();
  sessionStorage.clear();
  resetAttachmentDraftsForTest();
  resetDmLeaveStoreForTest();
  resetDmClosureFoldForTest();
  resetDmMigrationForTest();
  resetSettledApprovalsForTest();
  resetSchedulerDisabledForTest();
  reloadClosedDmsForTest(null, 1);
  reloadClosedDmsForTest(null, 2);

  localStorage.setItem("momo.web.server.v1", SERVER);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/auth/login")
        ? new Response(
            JSON.stringify({
              accessToken: "at-2",
              refreshToken: "rt-2",
              realtimeWebSocketUrl: "wss://oort.example.test/ws",
              member: memberFor(M2, LOGIN_WS2, "beta", "계정 둘"),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        : new Response("{}", { status: 200 })
    )
  );

  sessionMod.applyLogin({
    accessToken: "at-1",
    refreshToken: "rt-1",
    realtimeWebSocketUrl: "wss://oort.example.test/ws",
    member: memberFor(M1, SAME_WS, "alpha", "계정 하나"),
  } as never);
  openDraftsForSignIn(M1, 1);
  const added = await sessionMod.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-a" });
  expect(added).toEqual({ kind: "added", slot: 2 });
  openDraftsForSignIn(M2, 2);
  expect(sessionMod.switchAccount(1)).toBe(true);
});

afterEach(async () => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  await sessionMod.forgetAllAccounts();
  resetDmLeaveStoreForTest();
  resetDmClosureFoldForTest();
  resetDmMigrationForTest();
  resetSettledApprovalsForTest();
  vi.unstubAllGlobals();
});

describe("비동기 완료와 계정 전환 격리 (#6368)", () => {
  it("H1-1: 같은 workspaceId·channelId에서 칸 1 DM 나가기가 칸 2 전환 뒤 끝나도 칸 2 초안·못 보낸 글·첨부는 그대로고 칸 1 것만 정리된다", async () => {
    const now = Date.now();
    // 칸 1과 칸 2에 동일한 workspaceId·channelId·rootId로 초안·답글 초안·못 보낸 글·첨부 트레이를 적는다.
    writeDraft(SAME_WS, SAME_CH, "칸1 DM 초안", now, 1);
    writeThreadDraft(SAME_WS, SAME_ROOT, "칸1 스레드 초안", now, SAME_CH, 1);
    rememberFailedSend(
      SAME_WS,
      {
        clientMsgId: "fail-1",
        channelId: SAME_CH,
        authorMemberId: M1,
        body: "칸1 못 보낸 글",
        createdAtMs: now,
        sinceSeq: 10,
        status: "failed",
      },
      "offline",
      now,
      1
    );
    addFiles(
      surfaceKey(SAME_WS, SAME_CH, undefined, 1),
      { workspaceId: SAME_WS, channelId: SAME_CH },
      [new File(["1"], "slot1.txt", { type: "text/plain" })]
    );

    writeDraft(SAME_WS, SAME_CH, "칸2 DM 초안", now, 2);
    writeThreadDraft(SAME_WS, SAME_ROOT, "칸2 스레드 초안", now, SAME_CH, 2);
    rememberFailedSend(
      SAME_WS,
      {
        clientMsgId: "fail-2",
        channelId: SAME_CH,
        authorMemberId: M2,
        body: "칸2 못 보낸 글",
        createdAtMs: now,
        sinceSeq: 10,
        status: "failed",
      },
      "offline",
      now,
      2
    );
    addFiles(
      surfaceKey(SAME_WS, SAME_CH, undefined, 2),
      { workspaceId: SAME_WS, channelId: SAME_CH },
      [new File(["2"], "slot2.txt", { type: "text/plain" })]
    );

    const client1 = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client1.setQueryData<ReadState[]>(["read-state", SAME_WS], [readRow(SAME_CH)]);
    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client2.setQueryData<ReadState[]>(["read-state", SAME_WS], [readRow(SAME_CH)]);
    const navRef = createRef<HTMLElement>();
    let setActiveSlot!: (next: 1 | 2) => void;
    let latestReceiptsCount = 0;

    function ReceiptProbe() {
      latestReceiptsCount = useDmLeaveStore().receipts.length;
      return null;
    }

    function Harness() {
      const [slot, setSlot] = useState<1 | 2>(1);
      setActiveSlot = setSlot;
      const client = slot === 1 ? client1 : client2;
      return createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          { initialEntries: [`/c/${SAME_CH}`] },
          createElement(
            ShellNavProvider,
            {
              value: {
                isMobile: false,
                drawerOpen: false,
                openDrawer: () => undefined,
                closeDrawer: () => undefined,
              },
            },
            createElement(
              Fragment,
              { key: slot },
              createElement(
                SessionProvider,
                { value: sessionContext(slot) },
                createElement(DmLeaveHost, {
                  workspaceId: SAME_WS,
                  selfMemberId: slot === 1 ? M1 : M2,
                  readRows: [readRow(SAME_CH)],
                  openId: SAME_CH,
                  navRef,
                }),
                createElement(ReceiptProbe)
              )
            )
          )
        )
      );
    }

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(createElement(Harness));
      await Promise.resolve();
    });

    const gate = deferred();
    wire.leaveGate = gate.promise;

    await act(async () => {
      requestDmLeave({
        workspaceId: SAME_WS,
        channelId: SAME_CH,
        name: "상대",
        via: "row",
        opener: null,
        observedSeq: 10,
        rootIds: [SAME_ROOT],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 50));
    });
    const confirmButton = document.querySelector<HTMLButtonElement>('[data-testid="dm-leave-confirm-confirm"]');
    expect(confirmButton).not.toBeNull();
    expect(confirmButton!.getAttribute("data-armed")).toBe("true");
    expect(confirmButton!.getAttribute("aria-disabled")).toBeNull();
    await act(async () => {
      confirmButton!.click();
      await Promise.resolve();
    });
    expect(wire.leaveCalls).toBe(1);

    // 요청이 도는 동안 계정 2로 전환한다.
    await act(async () => {
      expect(sessionMod.switchAccount(2)).toBe(true);
      setActiveSlot(2);
      await Promise.resolve();
    });

    // 칸 1의 나가기 응답이 뒤늦게 도착한다.
    gate.resolve();
    await act(async () => {
      await gate.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    // 양성 대조: 칸 2의 초안·답글 초안·못 보낸 글·첨부는 모두 그대로 남는다.
    expect(readDraft(SAME_WS, SAME_CH, now, 2)).toBe("칸2 DM 초안");
    expect(readThreadDraft(SAME_WS, SAME_ROOT, now, 2)).toBe("칸2 스레드 초안");
    expect(readFailedSends(SAME_WS, SAME_CH, M2, now, 2).map((row) => row.row.body)).toEqual(["칸2 못 보낸 글"]);
    expect(readSurface(surfaceKey(SAME_WS, SAME_CH, undefined, 2)).drafts.map((d) => d.name)).toEqual(["slot2.txt"]);
    expect(latestReceiptsCount).toBe(0);

    // 음성 대조: 칸 1의 것만 정리된다.
    expect(readDraft(SAME_WS, SAME_CH, now, 1)).toBe("");
    expect(readThreadDraft(SAME_WS, SAME_ROOT, now, 1)).toBe("");
    expect(readFailedSends(SAME_WS, SAME_CH, M1, now, 1)).toEqual([]);
    expect(readSurface(surfaceKey(SAME_WS, SAME_CH, undefined, 1)).drafts).toEqual([]);
  });

  it("H1-2: useDmLedgerMigration이 칸 1에서 시작해 칸 2 전환 뒤 끝나도 칸 2의 닫힌 DM 원장은 그대로고 칸 1 것만 지운다", async () => {
    closeDmOnDevice(SAME_WS, SAME_CH, 10, undefined, 1);
    closeDmOnDevice(SAME_WS, SAME_CH, 10, undefined, 2);

    const gate = deferred();
    wire.closeDmGate = gate.promise;
    const rows = [readRow(SAME_CH, { latestReadableSeq: 10, latestSeq: 10 })];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function MigrationProbe() {
      useDmLedgerMigration({ workspaceId: SAME_WS, mode: "server", phase: "ready", rows });
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(createElement(QueryClientProvider, { client }, createElement(MigrationProbe)));
      await Promise.resolve();
    });

    // 이전 요청이 도는 동안 칸 2로 전환한다.
    expect(sessionMod.switchAccount(2)).toBe(true);

    gate.resolve();
    await act(async () => {
      await gate.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    // 칸 1의 닫힌 DM만 원장에서 정리되고, 칸 2의 닫힌 DM은 그대로 남는다.
    expect(closedDmsFor(SAME_WS, 1)).toEqual({});
    expect(closedAtSeqOf(closedDmsFor(SAME_WS, 2), SAME_CH)).toBe(10);
  });

  it("H1-3: useDmClosureActions.close가 칸 1에서 시작해 칸 2 전환 뒤 405로 실패해도 칸 1 원장에만 기록된다", async () => {
    const gate = deferred();
    wire.closeDmGate = gate.promise;
    wire.closeDmFailStatus = 405;

    const rows = [readRow(SAME_CH)];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData<ReadState[]>(["read-state", SAME_WS], rows);
    let actions!: DmClosureActions;

    function ActionsProbe() {
      actions = useDmClosureActions({
        workspaceId: SAME_WS,
        mode: "server",
        byChannel: new Map(rows.map((r) => [r.channelId.toLowerCase(), r])),
      });
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(createElement(QueryClientProvider, { client }, createElement(ActionsProbe)));
      await Promise.resolve();
    });

    let done!: Promise<boolean>;
    await act(async () => {
      done = actions.close(SAME_CH, 10);
      await Promise.resolve();
    });

    // 닫기 요청이 도는 동안 칸 2로 전환한다.
    expect(sessionMod.switchAccount(2)).toBe(true);

    gate.resolve();
    await act(async () => {
      expect(await done).toBe(true);
    });

    // 칸 1 원장에만 기록되고, 칸 2 원장은 비어 있어야 한다.
    expect(closedAtSeqOf(closedDmsFor(SAME_WS, 1), SAME_CH)).toBe(10);
    expect(closedDmsFor(SAME_WS, 2)).toEqual({});
  });

  it("M1: 결정 요청이 칸 1에서 시작해 칸 2 전환 뒤 끝나도 영수증은 칸 1 열쇠에만 기록된다", async () => {
    const gate = deferred();
    wire.decideGate = gate.promise;
    const approvalId = "00000000-0000-7000-8000-00000000f001";
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSettled = vi.fn();

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: sessionContext(1) },
            createElement(InboxApprovalActions, {
              approvalId,
              onSettled,
            })
          )
        )
      );
      await Promise.resolve();
    });

    const approveButton = host.querySelector<HTMLButtonElement>('[data-testid="inbox-approval-approve"]');
    expect(approveButton).not.toBeNull();
    await act(async () => {
      approveButton!.click();
      await Promise.resolve();
    });

    // 결정 요청이 도는 동안 칸 2로 전환한다.
    expect(sessionMod.switchAccount(2)).toBe(true);

    gate.resolve();
    await act(async () => {
      await gate.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    // 칸 2에는 영수증이 보이지 않고, 칸 1로 돌아가야 보인다.
    expect(settledApprovalFor(approvalId)).toBeNull();
    expect(sessionMod.switchAccount(1)).toBe(true);
    expect(settledApprovalFor(approvalId)?.status).toBe("approved");
  });
});
