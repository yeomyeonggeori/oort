import { useSyncExternalStore } from "react";
import { conversationLineFromFrame, type ConversationLine } from "@momo/core/features/sidebar/latest";
import type { MessageDeletedEvent, MessageNewEvent } from "@/lib/realtime";

// =============================================================================
// 방마다의 마지막 글 (#4276). 채널 카드의 둘째 줄이 읽는다.
//
// 앱이 이미 듣고 있는 방(`liveRooms.ts`)의 프레임만 쓴다. 서버에 묻지 않는다. 그래서 앱을 켜기 전에 온 글은 모르고, 모르는 것은 카드에 없다.
// 글은 메모리에만 있다(ADR-0239 D6): 공간을 옮기거나 로그아웃하면 비운다.
// =============================================================================

export interface LatestLine {
  /** 이 방에서 본 가장 새 글의 자리(답글 · 도구 기록까지). 서버가 아는 자리보다 뒤처졌으면 놓친 글이 있다. */
  seenSeq: number;
  line: ConversationLine | null;
}

let lines: ReadonlyMap<string, LatestLine> = new Map();
const listeners = new Set<() => void>();

function put(channelId: string, next: LatestLine): void {
  lines = new Map(lines).set(channelId.toLowerCase(), next);
  for (const listener of listeners) listener();
}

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
  const known = lines.get(channelId.toLowerCase());
  if (known?.line == null || known.line.id.toLowerCase() !== event.payload.message_id.toLowerCase()) return;
  put(channelId, { ...known, line: null });
}

export function forgetLatestLines(): void {
  if (lines.size === 0) return;
  lines = new Map();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useLatestLines = (): ReadonlyMap<string, LatestLine> =>
  useSyncExternalStore(subscribe, () => lines, () => lines);
