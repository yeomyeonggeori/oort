// ADR-0226 D5 · D7 · D10 (#7813 ①): 참조 자리표(`refs`) · 풀린 답(`resolvedRefs`) 정규화,
// 머리 줄 대상(`origin`) 선택, 실시간 글 묶음 풀기 계획.
import { num, str } from "../../lib/wire";

export type MessageRefRole = "origin" | "mention";
export type MessageRefKind = "message" | "channel";
export type MessageRefMessageType =
  | "text" | "tool_call" | "tool_result" | "diff" | "artifact" | "approval_request" | "system";
export interface MessageRefStub { id: string; role: MessageRefRole; kind: MessageRefKind; ordinal: number; }
export interface ResolvedMessageRef {
  id: string; role: MessageRefRole; kind: MessageRefKind; state: "ready" | "deleted" | "hidden";
  onBehalfOfMemberId?: string; channelId?: string; messageId?: string; seq?: number;
  rootId?: string; authorMemberId?: string; messageType?: MessageRefMessageType; excerpt?: string; createdAtMs?: number;
}
export interface ResolveMessageRefsResponse { refs: Record<string, ResolvedMessageRef[]>; }
export interface OriginRefMessageShape {
  id: string; state?: string; refs?: readonly MessageRefStub[]; resolvedRefs?: readonly ResolvedMessageRef[];
}

export const RESOLVE_MESSAGE_REFS_BATCH_SIZE = 50;
const REF_TYPES = new Set<string>(["text", "tool_call", "tool_result", "diff", "artifact", "approval_request", "system"]);
const nonEmpty = (src: unknown, key: string): string | undefined => {
  const v = str(src, key);
  return v !== undefined && v.trim().length > 0 ? v : undefined;
};

export function messageRefStubsFromWire(value: unknown): MessageRefStub[] {
  if (!Array.isArray(value)) return [];
  const out: MessageRefStub[] = [];
  for (const e of value) {
    const id = nonEmpty(e, "id"), role = str(e, "role"), kind = str(e, "kind"), ordinal = num(e, "ordinal");
    if (id && (role === "origin" || role === "mention") && (kind === "message" || kind === "channel") &&
      ordinal !== undefined && Number.isInteger(ordinal) && ordinal >= 0 && ordinal <= 5) {
      out.push({ id, role, kind, ordinal });
    }
  }
  return out;
}

export function resolvedMessageRefsFromWire(value: unknown): ResolvedMessageRef[] {
  if (!Array.isArray(value)) return [];
  const out: ResolvedMessageRef[] = [];
  for (const e of value) {
    const id = nonEmpty(e, "id"), role = str(e, "role"), kind = str(e, "kind"), state = str(e, "state");
    if (!id || (role !== "origin" && role !== "mention") || (kind !== "message" && kind !== "channel") ||
      (state !== "ready" && state !== "deleted" && state !== "hidden")) continue;
    const req = role === "origin" ? nonEmpty(e, "onBehalfOfMemberId") : undefined;
    const row: ResolvedMessageRef = { id, role, kind, state, ...(req ? { onBehalfOfMemberId: req } : {}) };
    if (state !== "hidden") {
      const channelId = nonEmpty(e, "channelId");
      if (channelId) row.channelId = channelId;
      if (state === "ready" && kind === "message") {
        const mt = str(e, "messageType"), excerpt = str(e, "excerpt"), seq = num(e, "seq"), createdAtMs = num(e, "createdAtMs");
        const messageId = nonEmpty(e, "messageId"), rootId = nonEmpty(e, "rootId"), authorMemberId = nonEmpty(e, "authorMemberId");
        Object.assign(row, {
          ...(messageId ? { messageId } : {}), ...(seq !== undefined ? { seq } : {}), ...(rootId ? { rootId } : {}),
          ...(authorMemberId ? { authorMemberId } : {}), ...(mt && REF_TYPES.has(mt) ? { messageType: mt as MessageRefMessageType } : {}),
          ...(excerpt !== undefined ? { excerpt } : {}), ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        });
      }
    }
    out.push(row);
  }
  return out;
}

export const originRefStub = (message: Pick<OriginRefMessageShape, "state" | "refs">): MessageRefStub | null =>
  message.state === "deleted" ? null : (message.refs?.find((s) => s.role === "origin") ?? null);

const matchOrigin = (stub: MessageRefStub, answers: readonly ResolvedMessageRef[]): ResolvedMessageRef | null => {
  const key = stub.id.toLowerCase();
  return answers.find((r) => r.role === "origin" && r.kind === stub.kind && r.id.toLowerCase() === key) ?? null;
};

export function resolvedOriginRef(
  message: OriginRefMessageShape,
  resolvedByMessageId?: ReadonlyMap<string, readonly ResolvedMessageRef[]>,
  options?: { readonly ignoreInline?: boolean }
): ResolvedMessageRef | null | undefined {
  const stub = originRefStub(message);
  if (stub === null) return null;
  const fromMap = resolvedByMessageId?.get(message.id.toLowerCase());
  const answers = fromMap !== undefined
    ? fromMap
    : (options?.ignoreInline ? undefined : message.resolvedRefs);
  return answers !== undefined ? matchOrigin(stub, answers) : undefined;
}

export function pendingOriginRefMessageIds(
  visibleMessages: readonly OriginRefMessageShape[],
  resolvedByMessageId?: ReadonlyMap<string, readonly ResolvedMessageRef[]> | ReadonlySet<string>,
  options?: { readonly ignoreInline?: boolean }
): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const m of visibleMessages) {
    const stub = originRefStub(m);
    if (!stub || (!options?.ignoreInline && m.resolvedRefs !== undefined && matchOrigin(stub, m.resolvedRefs) !== null)) continue;
    const id = m.id.trim(), key = id.toLowerCase();
    if (!id || seen.has(key) || resolvedByMessageId?.has(key)) continue;
    seen.add(key); out.push(id);
  }
  return out;
}

export function chunkMessageIdsForResolve(messageIds: readonly string[], batchSize = RESOLVE_MESSAGE_REFS_BATCH_SIZE): string[][] {
  const size = Math.max(1, Math.floor(batchSize)), seen = new Set<string>(), unique: string[] = [];
  for (const raw of messageIds) {
    const id = raw.trim(), key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key); unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += size) chunks.push(unique.slice(i, i + size));
  return chunks;
}

export const mergeResolvedMessageRefs = (
  current: ReadonlyMap<string, readonly ResolvedMessageRef[]>,
  response: ResolveMessageRefsResponse
): Map<string, readonly ResolvedMessageRef[]> => new Map([
  ...Array.from(current, ([k, v]) => [k.toLowerCase(), v] as const),
  ...Object.entries(response.refs).map(([k, v]) => [k.toLowerCase(), v] as const),
]);
