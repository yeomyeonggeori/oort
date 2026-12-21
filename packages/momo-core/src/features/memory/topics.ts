import { arrayField, num, record, str, stringArrayField, WireShapeError } from "../../lib/wire";

// Memory topic list & pagination (ADR-0196 증보 2026-12-02 기1·기2, #7817).
// All four fields are judged in Postgres before grouping/slicing; empty pages
// with `nextCursor` are followed until a visible topic or the last page arrives,
// and `itemCount` is always a cap-bounded lower bound, never an exact total.
const DEFAULT_MAX_EMPTY_PAGES = 20;

export interface MemoryTopicEvidenceRef { itemId: string; messageId: string; channelId: string; seq: number }
export interface MemoryTopic {
  id: string; channelId: string; parentId?: string; depth: number; name: string; path: string[];
  itemCount: number; summary?: string; summaryCreatedAtMs?: number; latestItemAtMs: number;
  evidence: MemoryTopicEvidenceRef[];
}
export interface ChannelMemoryTopicPage { topics: MemoryTopic[]; nextCursor?: string }
export interface ChannelMemoryTopicsGroup { channelId: string; topics: MemoryTopic[] }
export interface WorkspaceMemoryTopicPage { channels: ChannelMemoryTopicsGroup[]; nextCursor?: string }
export interface ListMemoryTopicsOptions { cursor?: string; limit?: number; signal?: AbortSignal }
export interface ReadMemoryTopicsPageOptions extends ListMemoryTopicsOptions { maxEmptyPages?: number }
export interface ChannelMemoryTopicReadResult extends ChannelMemoryTopicPage { hasMore: boolean; pagesRead: number }
export interface WorkspaceMemoryTopicReadResult extends WorkspaceMemoryTopicPage { hasMore: boolean; pagesRead: number }
export interface MemoryTopicItemCountView {
  readonly confirmedCount: number;
  readonly isLowerBound: true;
  readonly isExactTotal: false;
}

/**
 * `itemCount` is the visible items confirmed within the server's per-request
 * judgment cap (OpenAPI: a lower bound, never the cap value or a hidden count).
 * Clients must never infer a cap threshold from the number or present it as an exact total.
 */
export function describeMemoryTopicItemCount(itemCount: number): MemoryTopicItemCountView {
  return { confirmedCount: itemCount, isLowerBound: true, isExactTotal: false };
}

export function parseMemoryTopicEvidenceRef(value: unknown): MemoryTopicEvidenceRef | null {
  const itemId = str(value, "itemId"), messageId = str(value, "messageId");
  const channelId = str(value, "channelId"), seq = num(value, "seq");
  if (!itemId || !messageId || !channelId || seq === undefined || !Number.isInteger(seq)) return null;
  return { itemId, messageId, channelId, seq };
}

export function parseMemoryTopic(value: unknown): MemoryTopic | null {
  const id = str(value, "id"), channelId = str(value, "channelId"), depth = num(value, "depth");
  const name = str(value, "name"), path = stringArrayField(value, "path");
  const itemCount = num(value, "itemCount"), latestItemAtMs = num(value, "latestItemAtMs");
  const rawEvidence = arrayField(value, "evidence");
  if (
    id === undefined || channelId === undefined || name === undefined || path === null ||
    latestItemAtMs === undefined || rawEvidence === null ||
    depth === undefined || !Number.isInteger(depth) || depth < 0 || depth > 3 ||
    itemCount === undefined || !Number.isInteger(itemCount) || itemCount < 1
  ) return null;
  const evidence: MemoryTopicEvidenceRef[] = [];
  for (const row of rawEvidence) {
    const ref = parseMemoryTopicEvidenceRef(row);
    if (ref === null) return null;
    evidence.push(ref);
  }
  const parentId = str(value, "parentId"), summary = str(value, "summary"), summaryCreatedAtMs = num(value, "summaryCreatedAtMs");
  return {
    id, channelId, depth, name, path, itemCount, latestItemAtMs, evidence,
    ...(parentId !== undefined ? { parentId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(summaryCreatedAtMs !== undefined ? { summaryCreatedAtMs } : {}),
  };
}

function requireTopic(value: unknown): MemoryTopic {
  const topic = parseMemoryTopic(value);
  if (topic === null) throw new WireShapeError();
  return topic;
}

function optionalCursor(source: Record<string, unknown>): string | undefined {
  const nextCursor = str(source, "nextCursor");
  return nextCursor !== undefined && nextCursor !== "" ? nextCursor : undefined;
}

/** Merge topic channel groups in first-seen order without duplicating repeated pages (#7903). */
export function mergeMemoryTopicGroups(
  existing: readonly ChannelMemoryTopicsGroup[],
  incoming: readonly ChannelMemoryTopicsGroup[]
): ChannelMemoryTopicsGroup[] {
  const byCh = new Map<string, { channelId: string; topics: MemoryTopic[]; seen: Set<string> }>();
  for (const g of [...existing, ...incoming]) {
    const k = g.channelId.toLowerCase();
    const b = byCh.get(k) ?? { channelId: g.channelId, topics: [], seen: new Set<string>() };
    byCh.set(k, b);
    for (const t of g.topics) { const tk = t.id.toLowerCase(); if (!b.seen.has(tk)) { b.seen.add(tk); b.topics.push(t); } }
  }
  return [...byCh.values()].filter((b) => b.topics.length > 0).map(({ channelId, topics }) => ({ channelId, topics }));
}

export function parseChannelMemoryTopicPage(value: unknown): ChannelMemoryTopicPage {
  const source = record(value), rows = source ? arrayField(source, "topics") : null;
  if (source === null || rows === null) throw new WireShapeError();
  const nextCursor = optionalCursor(source);
  return { topics: mergeMemoryTopicGroups([], [{ channelId: "", topics: rows.map(requireTopic) }])[0]?.topics ?? [], ...(nextCursor ? { nextCursor } : {}) };
}

export function parseWorkspaceMemoryTopicPage(value: unknown): WorkspaceMemoryTopicPage {
  const source = record(value), rows = source ? arrayField(source, "channels") : null;
  if (source === null || rows === null) throw new WireShapeError();
  const channels: ChannelMemoryTopicsGroup[] = [];
  for (const row of rows) {
    const channelId = str(row, "channelId"), rawTopics = arrayField(row, "topics");
    if (channelId === undefined || rawTopics === null) throw new WireShapeError();
    channels.push({ channelId, topics: rawTopics.map(requireTopic) });
  }
  const nextCursor = optionalCursor(source);
  return { channels: mergeMemoryTopicGroups([], channels), ...(nextCursor ? { nextCursor } : {}) };
}

function withoutCursor<TPage extends { nextCursor?: string }>(page: TPage): TPage {
  if (page.nextCursor === undefined) return page;
  const copy = { ...page };
  delete copy.nextCursor;
  return copy;
}

function createAbortError(message = "The operation was aborted."): Error {
  if (typeof DOMException === "function") return new DOMException(message, "AbortError");
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason !== undefined ? signal.reason : createAbortError();
}

/** Follow `nextCursor` past empty pages until a visible topic or the last page arrives. */
export async function followEmptyTopicPages<TPage extends { nextCursor?: string }>(
  fetchPage: (cursor: string | undefined) => Promise<TPage>,
  hasVisible: (page: TPage) => boolean,
  options: { cursor?: string; maxEmptyPages?: number; signal?: AbortSignal } = {}
): Promise<{ page: TPage; hasMore: boolean; pagesRead: number }> {
  const maxEmptyPages = Math.max(0, options.maxEmptyPages ?? DEFAULT_MAX_EMPTY_PAGES);
  const seen = new Set<string>();
  let cursor = options.cursor;
  if (cursor !== undefined) seen.add(cursor);
  let pagesRead = 0;
  while (true) {
    throwIfAborted(options.signal);
    const page = await fetchPage(cursor);
    throwIfAborted(options.signal);
    pagesRead += 1;
    const next = page.nextCursor;
    if (hasVisible(page)) {
      const hasMore = next !== undefined && !seen.has(next);
      return { page: hasMore ? page : withoutCursor(page), hasMore, pagesRead };
    }
    if (next === undefined || seen.has(next)) return { page: withoutCursor(page), hasMore: false, pagesRead };
    if (pagesRead > maxEmptyPages) return { page, hasMore: true, pagesRead };
    seen.add(next);
    cursor = next;
  }
}
