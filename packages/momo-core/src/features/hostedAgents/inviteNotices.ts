import { AGENT_OWNER_NOTIFICATION_MAX_LIMIT, fetchMessages, uuidEq, type AgentOwnerNotification, type Message } from "../../lib/api";
import { record, str } from "../../lib/wire";
import { agentInviteArrival } from "./agentInvite";

// =============================================================================
// 초대한 사람에게 가는 두 알림 (ADR-0162 증보 18 IV7, 서버 #8079 · 시안 A · A).
//
//   들어왔어요        인박스 한 줄. 멘션과 같은 자리에 서고 인박스의 수에 1을 더한다. 누르면 읽은 것이 된다.
//   두 번 쓰였어요    화면 위 띠. 「확인하기」가 여는 창에서 답해야만 읽은 것이 된다. 「모두 읽음」으로는 없어지지 않는다.
//
// 읽었는지는 서버의 `readAtMs` 하나로만 정한다. 실시간 신호는 만들 때와 읽을 때가 같은 모양이라 「목록을 다시 읽어라」일 뿐이다.
// =============================================================================

export function agentInviteNoticesQueryKey(workspaceId: string) {
  return ["hosted-agents", "invite-notices", workspaceId] as const;
}

/** 목록은 새것부터 이만큼만 온다. 답을 기다리는 「두 번 쓰였어요」는 더 새로운 알림이 많아도 서버가 이 안에 싣는다. */
export const AGENT_INVITE_NOTICE_LIMIT = AGENT_OWNER_NOTIFICATION_MAX_LIMIT;

export interface AgentInviteNotice {
  id: string;
  agentMemberId: string;
  inviteId: string;
  channelId: string;
  createdAtMs: number;
  read: boolean;
}

/** 갈 곳(초대 · 채널)을 모르는 줄은 세우지 않는다. 눌러도 갈 수 없고, 읽음 길도 없는 서버다. */
function noticesOf(rows: readonly AgentOwnerNotification[], action: "invite_entered" | "invite_reused"): AgentInviteNotice[] {
  return rows.flatMap((row) =>
    row.action === action && row.inviteId !== undefined && row.channelId !== undefined
      ? [{
          id: row.id, agentMemberId: row.agentMemberId, inviteId: row.inviteId, channelId: row.channelId,
          createdAtMs: row.createdAtMs, read: row.readAtMs !== undefined,
        }]
      : []
  );
}

const READ_KEPT_MS = 30 * 86_400_000;

/** 인박스에 설 「들어왔어요」, 새것부터. 읽은 줄은 다른 항목처럼 30일 남는다(ADR-0199). */
export function agentArrivalNotices(rows: readonly AgentOwnerNotification[], nowMs: number): AgentInviteNotice[] {
  return noticesOf(rows, "invite_entered")
    .filter((notice) => !notice.read || nowMs - notice.createdAtMs < READ_KEPT_MS)
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/** 아직 안 읽은 「초대를 받고 들어왔어요」의 id. 인박스 배지 수와 「모두 읽음」이 같은 함수를 쓴다. */
export function unreadAgentArrivalIds(arrivals: readonly AgentInviteNotice[]): string[] {
  return arrivals.flatMap((notice) => (notice.read ? [] : [notice.id]));
}

/**
 * 지금 탭에 보일 「초대를 받고 들어왔어요」 줄. 종류를 가르지 않는 「전체」·「안 읽음」에만 선다.
 * 아직 다 읽지 않은 목록의 끝보다 오래된 읽은 줄은 다음 쪽이 그 자리를 채울 때 선다.
 */
export function visibleAgentArrivals(
  arrivals: readonly AgentInviteNotice[],
  options: { filter: string; hasMore: boolean; oldestEntryAtMs?: number }
): AgentInviteNotice[] {
  if (options.filter !== "all" && options.filter !== "unread") return [];
  const oldest = options.hasMore ? (options.oldestEntryAtMs ?? 0) : 0;
  return arrivals.filter(
    (notice) => !notice.read || (options.filter === "all" && notice.createdAtMs >= oldest)
  );
}

/** 처리할 일 아래에서 시간 차례로 끼운다. 목록 줄의 차례는 그대로 둔다. */
export function mergeWithAgentArrivals<
  E extends { kind: string; atMs: number },
  A extends { atMs: number },
>(entries: readonly E[], arrivals: readonly A[]): (E | A)[] {
  const waiting = [...arrivals].sort((a, b) => b.atMs - a.atMs);
  const rows: (E | A)[] = [];
  for (const entry of entries) {
    while (entry.kind !== "task" && waiting.length > 0 && waiting[0]!.atMs >= entry.atMs) {
      rows.push(waiting.shift()!);
    }
    rows.push(entry);
  }
  return [...rows, ...waiting];
}

/** 읽음을 화면 캐시에 먼저 적는다. 이미 읽은 줄은 그대로 둔다. */
export function markInviteNoticeRowsRead(
  rows: readonly AgentOwnerNotification[] | undefined,
  ids: readonly string[],
  readAtMs: number
): AgentOwnerNotification[] | undefined {
  return rows?.map((row) =>
    ids.includes(row.id) && row.readAtMs === undefined ? { ...row, readAtMs } : row
  );
}

/** 아직 답하지 않은 「두 번 쓰였어요」, 오래된 것부터. 띠는 맨 앞 하나만 세운다: 새것이 와도 보던 띠가 바뀌지 않는다. */
export function openReuseNotices(rows: readonly AgentOwnerNotification[]): AgentInviteNotice[] {
  return noticesOf(rows, "invite_reused")
    .filter((notice) => !notice.read)
    .sort((a, b) => a.createdAtMs - b.createdAtMs);
}

/**
 * 이 초대나 이 에이전트에 관해 답했다(「맞아요」 · 내보내기). 함께 읽은 것이 되는 알림: 두 번 쓰였다는 물음과, 그 에이전트가 들어왔다는 줄.
 * 이미 내보낸 에이전트의 「들어왔어요」가 안 읽은 일로 남지 않는다.
 */
export function answeredInviteNotices(
  rows: readonly AgentOwnerNotification[],
  about: { inviteId: string } | { agentMemberId: string }
): AgentInviteNotice[] {
  return [...noticesOf(rows, "invite_reused"), ...noticesOf(rows, "invite_entered")].filter(
    (notice) =>
      !notice.read &&
      ("inviteId" in about ? uuidEq(notice.inviteId, about.inviteId) : uuidEq(notice.agentMemberId, about.agentMemberId))
  );
}

/** 내 개인 채널로 온 초대 알림의 신호인가. 다른 프레임이면 `false`. */
export function isAgentInviteNoticeFrame(frame: unknown): boolean {
  if (str(frame, "type") !== "agent.owner_notified") return false;
  const action = str(record(frame)?.payload, "action");
  return action === "invite_entered" || action === "invite_reused";
}

const ARRIVAL_PAGE = 200;
const ARRIVAL_PAGES = 5;
/** 도착 줄과 알림은 한 트랜잭션에서 적힌다. 이보다 앞선 글까지 갔으면 그 채널에 도착 줄이 없다. */
const ARRIVAL_SLACK_MS = 60_000;
/** 도착 줄을 찾는 동안 누른 사람을 세워 두는 가장 긴 때. 넘으면 채널만 연다. */
export const AGENT_ARRIVAL_LOOKUP_MS = 1_500;

/** 그 초대의 도착 줄. 알림에는 글의 번호가 없어서 채널을 새 글부터 거슬러 찾는다. 못 찾으면 `null`이고 채널만 연다. */
export async function findAgentArrivalLine(
  workspaceId: string,
  notice: Pick<AgentInviteNotice, "channelId" | "inviteId" | "createdAtMs">
): Promise<Pick<Message, "id" | "seq"> | null> {
  let before: number | undefined;
  for (let page = 0; page < ARRIVAL_PAGES; page += 1) {
    const { messages, nextBefore } = await fetchMessages(workspaceId, notice.channelId, {
      limit: ARRIVAL_PAGE,
      ...(before === undefined ? {} : { before }),
    });
    const line = messages.find((message) => {
      const inviteId = agentInviteArrival(message)?.inviteId;
      return inviteId !== undefined && uuidEq(inviteId, notice.inviteId);
    });
    if (line) return { id: line.id, seq: line.seq };
    const oldest = Math.min(...messages.map((message) => message.createdAtMs));
    if (nextBefore === undefined || oldest < notice.createdAtMs - ARRIVAL_SLACK_MS) return null;
    before = nextBefore;
  }
  return null;
}

/** `findAgentArrivalLine`을 정해진 시간까지만 기다린다. 실패하거나 넘기면 `null`을 돌려줘 채널을 바로 열게 한다. */
export function findAgentArrivalLineBounded(
  workspaceId: string,
  notice: Pick<AgentInviteNotice, "channelId" | "inviteId" | "createdAtMs">,
  timeoutMs = AGENT_ARRIVAL_LOOKUP_MS
): Promise<Pick<Message, "id" | "seq"> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    void findAgentArrivalLine(workspaceId, notice)
      .then((line) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(line);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      });
  });
}
