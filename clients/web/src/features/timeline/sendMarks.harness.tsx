import { createElement, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RosterMember } from "@momo/core/lib/api";
import type { SendEntry, SendStage } from "@momo/core/features/connection/sendQueue";
import type { SendFailReason } from "@momo/core/features/connection/sendVerdict";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { PendingRow } from "@/features/timeline/PendingRow";
import { noteSendConfirmed } from "@/features/timeline/sendMarkFade";
import { stackedFailedIds } from "@/features/timeline/sendMark";
import { isFailedRow } from "@momo/core/features/connection/sendFailure";
import type { RealtimeHandle } from "@/lib/realtime";

/**
 * 보내기 표시 시험대(#6852). 제품 경로가 아니다. 진짜 `PendingRow`(재는 훅 `useSendMarkPlacement` 포함)를 창 폭 그대로의 본문 칸에 세우고,
 * 시험이 `window.__sendMarks`로 줄마다 상태(평소 · 시계 · 점 · 오프라인 · 실패 · 거절)와 글을 바꾼다. 상태는 코어 줄의 기록(`SendEntry`)과
 * 보낸 때로 만든다 — 화면이 실제로 받는 것과 같은 입력이다.
 */

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";

export type HarnessState = "none" | "clock" | "dots" | "offline" | "failed" | "rejected";
export interface HarnessRow {
  body: string;
  startsGroup: boolean;
  state: HarnessState;
  /** 주지 않으면 대화 화면과 같은 판정(`stackedFailedIds`)이 정한다(#6920). 견줄 「없음」 줄만 손으로 `false`를 준다. */
  stacked?: boolean;
}

const realtime = {
  subscribeChannel: () => () => undefined,
  reconnect: () => undefined,
  dispose: () => undefined,
} as unknown as RealtimeHandle;

function member(): RosterMember {
  return {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Member A",
    handle: "member-a",
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "Member A", handle: "member-a" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const directory = makeDirectory([member()]);

/** 상태 하나를 만드는 보낸 때 · 줄의 기록. 시각은 지금에서 거꾸로 센다(1.5초 · 10초 문턱을 넘긴 값). */
function rowOf(index: number, row: HarnessRow): { pending: PendingMessage; entry: SendEntry } {
  const now = Date.now();
  const ago = row.state === "none" ? 0 : row.state === "clock" || row.state === "offline" ? 5_000 : 20_000;
  const failed = row.state === "failed" || row.state === "rejected";
  const stage: SendStage =
    row.state === "rejected" ? "rejected" : row.state === "failed" ? "failed" : row.state === "dots" ? "waiting" : "sending";
  const reason: SendFailReason | null = row.state === "rejected" ? "forbidden" : row.state === "failed" ? "server" : null;
  const clientMsgId = `k-6852-${index}`;
  return {
    pending: {
      clientMsgId,
      channelId: CH,
      authorMemberId: ME,
      body: row.body,
      createdAtMs: now - ago,
      sinceSeq: 10,
      status: failed ? "failed" : "sending",
    },
    entry: {
      clientMsgId,
      channelId: CH,
      stage,
      firstSentAt: now - ago,
      attempts: row.state === "dots" || failed ? 3 : 1,
      serverErrors: 0,
      lastAttemptAt: now - 1_000,
      lastPullAt: null,
      pulls: 0,
      nextAt: row.state === "dots" ? now + 60_000 : null,
      serverWait: false,
      reason,
    },
  };
}

let setRows: (rows: HarnessRow[]) => void = () => undefined;
let current: HarnessRow[] = [];

function Rows(): ReactElement {
  const [rows, set] = useState<HarnessRow[]>(window.__sendMarksStart ?? []);
  current = rows;
  setRows = set;
  const built = rows.map((row, index) => rowOf(index, row));
  const stackedIds = stackedFailedIds(
    built.map(({ pending }, index) => ({ id: pending.clientMsgId, failed: isFailedRow(pending), startsGroup: rows[index]!.startsGroup }))
  );
  return createElement(
    "div",
    { id: "rows" },
    rows.map((row, index) => {
      const { pending, entry } = built[index]!;
      return createElement(PendingRow, {
        key: `${index}-${row.startsGroup}`,
        pending,
        sendEntry: entry,
        startsGroup: row.startsGroup,
        directory,
        stacked: row.stacked ?? stackedIds.has(pending.clientMsgId),
        onResend: () => undefined,
        onDiscard: () => undefined,
        onPencil: () => undefined,
      });
    })
  );
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const rootNode = document.getElementById("root");
if (!rootNode) throw new Error("send marks harness missing #root");
createRoot(rootNode).render(
  createElement(
    SessionProvider,
    { value: sessionValue() },
    createElement(
      OpenMemberProfileContext.Provider,
      { value: () => undefined },
      createElement(QueryClientProvider, { client }, createElement(Rows))
    )
  )
);

window.__sendMarks = {
  set: (rows) => setRows(rows),
  // 서버가 확정했다(제품의 확정 길처럼 알린 뒤 줄을 뺀다). 확정본 줄은 이 시험대가 그리지 않는다 — 재는 것은 시계의 흐림뿐이다.
  confirm: (index) => {
    noteSendConfirmed(`k-6852-${index}`);
    setRows(current.filter((_, i) => i !== index));
  },
};

declare global {
  interface Window {
    __sendMarksStart?: HarnessRow[];
    __sendMarks: { set: (rows: HarnessRow[]) => void; confirm: (index: number) => void };
  }
}
