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
export interface GetMemoryTopicOptions { signal?: AbortSignal }
export interface ReadMemoryTopicsPageOptions extends ListMemoryTopicsOptions { maxEmptyPages?: number }
export interface ChannelMemoryTopicReadResult extends ChannelMemoryTopicPage { hasMore: boolean; pagesRead: number }
export interface WorkspaceMemoryTopicReadResult extends WorkspaceMemoryTopicPage { hasMore: boolean; pagesRead: number }
export interface MemoryTopicItemCountView {
  readonly confirmedCount: number;
  readonly isLowerBound: true;
  readonly isExactTotal: false;
}
export interface MemoryTopicDetailView {
  readonly topic: MemoryTopic;
  readonly count: MemoryTopicItemCountView;
  readonly hasSummary: boolean;
  readonly hasEvidence: boolean;
}

/**
 * `itemCount` is the visible items confirmed within the server's per-request
 * judgment cap (OpenAPI: a lower bound, never the cap value or a hidden count).
 * Clients must never infer a cap threshold from the number or present it as an exact total.
 */
export function describeMemoryTopicItemCount(itemCount: number): MemoryTopicItemCountView {
  return { confirmedCount: itemCount, isLowerBound: true, isExactTotal: false };
}

/** Describe one topic's lower-bound count, summary presence, and evidence presence distinctly (#7893). */
export function describeMemoryTopicDetail(topic: MemoryTopic): MemoryTopicDetailView {
  return {
    topic,
    count: describeMemoryTopicItemCount(topic.itemCount),
    hasSummary: topic.summary !== undefined && topic.summary.trim() !== "",
    hasEvidence: topic.evidence.length > 0,
  };
}

/** Scope key isolating single-topic reads by workspace and topic id (#7893). */
export function memoryTopicScopeKey(workspaceId: string, topicId: string): string {
  return `memory-topic:${workspaceId.trim().toLowerCase()}:${topicId.trim().toLowerCase()}`;
}

export function parseMemoryTopicEvidenceRef(value: unknown): MemoryTopicEvidenceRef | null {
  const itemId = str(value, "itemId"), messageId = str(value, "messageId");
  const channelId = str(value, "channelId"), seq = num(value, "seq");
  if (!itemId?.trim() || !messageId?.trim() || !channelId?.trim() || seq === undefined || !Number.isSafeInteger(seq) || seq < 0) return null;
  return { itemId, messageId, channelId, seq };
}

export function parseMemoryTopic(value: unknown): MemoryTopic | null {
  const raw = record(value);
  if (raw === null) return null;
  const id = str(raw, "id"), channelId = str(raw, "channelId"), depth = num(raw, "depth");
  const name = str(raw, "name"), path = stringArrayField(raw, "path");
  const itemCount = num(raw, "itemCount"), latestItemAtMs = num(raw, "latestItemAtMs");
  const rawEvidence = arrayField(raw, "evidence");
  if (
    !id?.trim() || !channelId?.trim() || !name?.trim() ||
    path === null || path.length === 0 || path.some((segment) => !segment.trim()) ||
    latestItemAtMs === undefined || !Number.isSafeInteger(latestItemAtMs) || rawEvidence === null ||
    depth === undefined || !Number.isInteger(depth) || depth < 0 || depth > 3 ||
    itemCount === undefined || !Number.isSafeInteger(itemCount) || itemCount < 1
  ) return null;
  const evidence: MemoryTopicEvidenceRef[] = [];
  for (const row of rawEvidence) {
    const ref = parseMemoryTopicEvidenceRef(row);
    if (ref === null) return null;
    evidence.push(ref);
  }
  const rawParent = raw.parentId, rawSummary = raw.summary, rawSummaryAt = raw.summaryCreatedAtMs;
  if (rawParent !== undefined && rawParent !== null && (typeof rawParent !== "string" || !rawParent.trim())) return null;
  if (rawSummary !== undefined && rawSummary !== null && typeof rawSummary !== "string") return null;
  if (rawSummaryAt !== undefined && rawSummaryAt !== null && (typeof rawSummaryAt !== "number" || !Number.isSafeInteger(rawSummaryAt))) return null;
  const parentId = typeof rawParent === "string" ? rawParent : undefined;
  const summary = typeof rawSummary === "string" && rawSummary.trim() !== "" ? rawSummary : undefined;
  const summaryCreatedAtMs = summary !== undefined && typeof rawSummaryAt === "number" ? rawSummaryAt : undefined;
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

/** Parse OpenAPI `MemoryTopicDetailResponse` with the same topic rules as list reads and verify `expectedTopicId` (#7893). */
export function parseMemoryTopicDetailResponse(value: unknown, expectedTopicId?: string): MemoryTopic {
  const source = record(value);
  if (source === null || source.topic === undefined) throw new WireShapeError();
  const topic = requireTopic(source.topic);
  if (expectedTopicId !== undefined) {
    const expected = expectedTopicId.trim().toLowerCase();
    if (!expected || topic.id.toLowerCase() !== expected) throw new WireShapeError();
  }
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
