import { uuidEq, type Message } from "../../lib/api";
import type { MessageNewEvent } from "../../lib/realtimeEvents";
import { num, record, str, stringArrayField } from "../../lib/wire";
import { MAX_AGE_MS, type NotifyKind } from "./model";

// =============================================================================
// 개인 통로의 새 항목 신호로 배너를 시작한다 (#8126, ADR-0199 증보 4 N3 · ADR-0206 D17). 순수하다: 소켓도 요청도 없다.
//
// 배너는 방마다 구독해서 떴다. 구독에는 상한이 있어서 방이 많은 사람은 상한 밖의 방에서 나를 부른 글과 DM을 놓친다. 서버는 그런 글마다 내
// 개인 통로로 `inbox_item.created` 를 이미 보낸다. 신호는 「이 글을 보라」이지 읽어도 된다는 허락이 아니고 본문도 없다: 앱이 그 글 하나를 지금의
// 권한으로 읽고, 방에서 온 글과 **같은 판정**(`notifyDecision`)을 거친다. 여기는 그 앞과 뒤의 셈만 한다.
// =============================================================================

export interface CreatedSignal {
  workspaceId: string;
  channelId: string;
  messageId: string;
  seq: number;
  /** 그 항목이 나에게 온 까닭 전부. **거르는 데만** 쓴다. */
  reasons: readonly string[];
  /** 신호가 만들어진 때(서버 시계). */
  ts: number;
}

/**
 * 개인 통로의 프레임이 「어느 글인지 말하는」 새 항목 신호인가. 글을 가리키는 칸이 없는 옛 서버의 신호는 `null` 이다: 그때는 방 구독의 배너가
 * 지금까지처럼 전부다.
 */
export function asCreatedSignal(frame: unknown): CreatedSignal | null {
  if (str(frame, "type") !== "inbox_item.created") return null;
  const ts = num(frame, "ts");
  const payload = record(frame)?.payload;
  const workspaceId = str(payload, "workspace_id");
  const channelId = str(payload, "channel_id");
  const messageId = str(payload, "message_id");
  const seq = num(payload, "seq");
  const reasons = stringArrayField(payload, "reasons");
  if (
    ts === undefined ||
    workspaceId === undefined ||
    channelId === undefined ||
    messageId === undefined ||
    seq === undefined ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    reasons === null
  ) {
    return null;
  }
  return { workspaceId, channelId, messageId, seq, reasons, ts };
}

/**
 * 읽어 볼 만한 신호인가. 까닭이 알려 주는 것은 「될 수 있는 종류」뿐이고, 무엇이 되는지는 읽은 글이 정한다. 내 글에 답하면서 나를 부른 글은
 * `mention` 없이 `reply_to_me` 로만 온다. 스레드 답글뿐인 신호는 읽지 않는다: 받는 사람이 따라가는 사람과 다르다(그 배너는 방 구독의 몫이다).
 */
export function signalWorthReading(
  signal: CreatedSignal,
  kindEnabled: (kind: NotifyKind) => boolean,
  nowMs: number
): boolean {
  if (nowMs - signal.ts > MAX_AGE_MS) return false;
  const has = (reason: string) => signal.reasons.includes(reason);
  return (
    ((has("mention") || has("reply_to_me")) && kindEnabled("mention")) || (has("dm") && kindEnabled("dm"))
  );
}

/**
 * 읽은 쪽(`after = seq - 1`, `limit = 1`)에서 신호가 가리킨 글을, 방에서 온 것과 같은 모양으로. 없으면 `null` 이고 배너도 없다: 답이 비었거나,
 * 지워졌거나(같은 id가 본문 없이 온다), 하한 아래로 들어가 다음 글이 왔다. 신호의 id는 대문자, 읽기의 id는 소문자다.
 */
export function signalledMessage(signal: CreatedSignal, page: readonly Message[]): MessageNewEvent | null {
  const message = page[0];
  if (message === undefined || !uuidEq(message.id, signal.messageId)) return null;
  if (!uuidEq(message.channelId, signal.channelId)) return null;
  if (message.state === "deleted" || message.deletedAtMs !== undefined) return null;
  return {
    type: "message.new",
    v: 1,
    ts: signal.ts,
    seq: message.seq,
    payload: {
      id: message.id,
      channel_id: message.channelId,
      seq: message.seq,
      type: message.type,
      body: message.body ?? null,
      author_member_id: message.authorMemberId,
      hlc_ts: message.hlcTs,
      hlc_count: message.hlcCount,
      created_at_ms: message.createdAtMs,
      ...(message.state === undefined ? {} : { state: message.state }),
      ...(message.rootId === undefined ? {} : { root_id: message.rootId }),
      ...(message.replyToId === undefined ? {} : { reply_to_id: message.replyToId }),
      ...(message.props === undefined ? {} : { props: message.props }),
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
    },
  };
}
