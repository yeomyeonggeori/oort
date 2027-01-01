import { useSyncExternalStore } from "react";
import { conversationLineFromFrame, type ConversationLine, type LatestConversations } from "@momo/core/features/sidebar/latest";
import type { MessageDeletedEvent, MessageNewEvent } from "@/lib/realtime";

// =============================================================================
// 방마다의 마지막 글 (#4276). 채널 카드의 둘째 줄이 읽는다.
//
// 켤 때 서버의 답 하나(`GET …/conversations/latest`)로 메우고, 그 뒤로는 앱이 이미 듣고 있는 방(`liveRooms.ts`)의 프레임만 쓴다. 마우스를
// 올릴 때 묻지 않는다. 듣지 않는 방의 글은 두지 않는다: 고치거나 지워도 알 길이 없다. 모르는 것은 카드에 없다.
// 글은 메모리에만 있다(ADR-0239 D6): 공간을 옮기거나 로그아웃하면 비운다.
// =============================================================================

export interface LatestLine {
  /** 이 방에서 본 가장 새 글의 자리(답글 · 도구 기록까지). 서버가 아는 자리보다 뒤처졌으면 놓친 글이 있다. */
  seenSeq: number;
  line: ConversationLine | null;
}

let lines: ReadonlyMap<string, LatestLine> = new Map();
/** 서버의 답을 기다리는 동안 고친 글(고친 모습)과 지운 글(`null`). 답은 그 앞의 모습일 수 있다. */
let touched: Map<string, ConversationLine | null> | null = null;
const listeners = new Set<() => void>();

function replace(next: ReadonlyMap<string, LatestLine>): void {
  lines = next;
  for (const listener of listeners) listener();
}

const put = (channelId: string, next: LatestLine): void => replace(new Map(lines).set(channelId.toLowerCase(), next));

const wordless = (line: ConversationLine): ConversationLine => {
  const { text: _text, ...rest } = line;
  return rest;
};

export function noteFrame(event: MessageNewEvent): void {
  const id = event.payload.channel_id.toLowerCase();
  const known = lines.get(id);
  const made = conversationLineFromFrame(event);
  // 서버만 가릴 수 있는 글(초대 링크 · 참조 표시)은 글 없이 둔다.
  const line = made === null ? null : made.words ? made.line : wordless(made.line);
  if (event.type === "message.edited") {
    touched?.set(event.payload.id.toLowerCase(), line);
    if (known?.line == null || known.line.id.toLowerCase() !== event.payload.id.toLowerCase()) return;
    put(id, { ...known, line: line === null ? null : { ...line, seq: known.line.seq } });
    return;
  }
  const seenSeq = Math.max(known?.seenSeq ?? 0, event.payload.seq);
  const newer = line !== null && line.seq >= (known?.line?.seq ?? 0);
  put(id, { seenSeq, line: newer ? line : (known?.line ?? null) });
}

/** 지운 글이 마지막이었으면 그 앞 글은 모른다. 줄을 비운다. */
export function noteDeleted(channelId: string, event: MessageDeletedEvent): void {
  touched?.set(event.payload.message_id.toLowerCase(), null);
  const known = lines.get(channelId.toLowerCase());
  if (known?.line == null || known.line.id.toLowerCase() !== event.payload.message_id.toLowerCase()) return;
  put(channelId, { ...known, line: null });
}

/**
 * 서버에 한 번 묻고 그 답으로 메운다. 글은 서버가 준 그대로다(링크 · 이름을 가리는 규칙은 서버의 것). 묻는 사이 실시간으로 온 것이 답보다 새것이라
 * 더 새로운 글은 덮지 않고, 그사이 고치거나 지운 글은 그 모습을 따른다. 못 받으면 있던 그대로 둔다.
 *
 * `coveredSeq`: 묻기 전에 알던 그 방의 마지막 자리. 답은 적어도 거기까지 본 것이라, 그 자리가 스레드 답글이어도 놓친 글이 아니다.
 */
export async function seedLatestLines(
  read: () => Promise<LatestConversations>,
  coveredSeq: (channelId: string) => number,
  wanted: (channelId: string) => boolean
): Promise<void> {
  const during = new Map<string, ConversationLine | null>();
  touched = during;
  try {
    const answer = await read();
    // 그사이 비웠거나(공간을 떠남) 새로 물었으면 이 답은 남의 것이다.
    if (answer === null || touched !== during) return;
    const next = new Map(lines);
    for (const [id, told] of Object.entries(answer)) {
      if (!wanted(id)) continue;
      const change = during.get(told.id.toLowerCase());
      if (change === null) continue;
      const line = change === undefined ? told : { ...change, seq: told.seq };
      const known = next.get(id);
      const seenSeq = Math.max(known?.seenSeq ?? 0, line.seq, coveredSeq(id));
      next.set(id, { seenSeq, line: known?.line != null && known.line.seq > line.seq ? known.line : line });
    }
    replace(next);
  } catch {
    // 카드는 아는 것만 말한다. 못 읽었다고 말할 자리가 아니다.
  } finally {
    if (touched === during) touched = null;
  }
}

/** 듣지 않게 된 방의 글은 버린다. */
export function keepLatestLines(wanted: (channelId: string) => boolean): void {
  const next = new Map([...lines].filter(([id]) => wanted(id)));
  if (next.size !== lines.size) replace(next);
}

export function forgetLatestLines(): void {
  touched = null;
  if (lines.size > 0) replace(new Map());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useLatestLines = (): ReadonlyMap<string, LatestLine> =>
  useSyncExternalStore(subscribe, () => lines, () => lines);
