import { useEffect, useMemo, useRef, useState } from "react";
import { mergeResolvedMessageRefs, pendingOriginRefMessageIds, type ResolvedMessageRef } from "@momo/core/features/timeline/originRef";
import { channelLabel, channelLabelParts, labelName, labelSpoken, memberNameParts } from "@momo/core/features/workspace/directory";
import { resolveVisibleOriginRefs, uuidEq, type Channel, type Message, type RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { Tooltip } from "@/design/ui/tooltip";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// ADR-0226 D5·D7·D10 (#7841): 글쓴이 아래 본문 위 출처 한 줄과 보이는 미해결 글 묶음 풀기(메모리 전용, 영속·색인 0).
const EMPTY_MAP = new Map<string, readonly ResolvedMessageRef[]>(), EMPTY_SET = new Set<string>();

// eslint-disable-next-line react-refresh/only-export-components -- 출처 줄과 같은 모듈에서 현재 대화의 참여 여부를 판정한다.
export function isActiveOriginRefParticipant(opts: {
  workspaceId: string | null | undefined;
  channel: Pick<Channel, "id" | "workspaceId" | "kind" | "archivedAtMs" | "memberIds"> | null;
  activeChannels: readonly Pick<Channel, "id">[];
  activeDms: readonly Pick<Channel, "id">[];
  viewerMember: Pick<RosterMember, "id" | "workspaceId" | "kind" | "status" | "channelIds"> | null;
  sessionMember: { id: string; workspaceId: string; kind: "human" | "agent" } | null;
  directoryPending?: boolean;
}): boolean {
  const { workspaceId, channel, activeChannels, activeDms, viewerMember, sessionMember, directoryPending = false } = opts;
  if (!workspaceId || !channel || directoryPending || !viewerMember || !sessionMember) return false;
  if (channel.archivedAtMs !== undefined) return false;
  if (
    !uuidEq(channel.workspaceId, workspaceId) ||
    !uuidEq(viewerMember.workspaceId, workspaceId) ||
    !uuidEq(sessionMember.workspaceId, workspaceId) ||
    !uuidEq(sessionMember.id, viewerMember.id)
  ) {
    return false;
  }
  if (viewerMember.kind !== "human" || sessionMember.kind !== "human" || viewerMember.status !== "active") {
    return false;
  }
  if (channel.kind === "dm") {
    if (!activeDms.some((c) => uuidEq(c.id, channel.id))) return false;
    return channel.memberIds !== undefined
      ? channel.memberIds.some((id) => uuidEq(id, viewerMember.id))
      : viewerMember.channelIds.some((id) => uuidEq(id, channel.id));
  }
  return (
    activeChannels.some((c) => uuidEq(c.id, channel.id)) &&
    viewerMember.channelIds.some((id) => uuidEq(id, channel.id))
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- 출처 줄과 같은 모듈에서 보이는 글 풀기를 관리한다.
export function useVisibleOriginRefs({ workspaceId, messages, viewerMemberId, viewerRole, channels, active = true }: {
  workspaceId?: string; messages: readonly Message[]; viewerMemberId?: string | null;
  viewerRole?: string; channels?: readonly Channel[]; active?: boolean;
}): { resolved: ReadonlyMap<string, readonly ResolvedMessageRef[]>; failed: ReadonlySet<string> } {
  const chKey = useMemo(() => (channels ? [...new Set(channels.map((c) => c.id.toLowerCase()))].sort().join(",") : ""), [channels]);
  const scope = `${workspaceId ?? ""}|${viewerMemberId?.toLowerCase() ?? ""}|${viewerRole ?? ""}|${active ? 1 : 0}|${chKey}`;
  const [st, setSt] = useState<{ scope: string; resolved: ReadonlyMap<string, readonly ResolvedMessageRef[]>; failed: ReadonlySet<string> }>(() => ({ scope, resolved: EMPTY_MAP, failed: EMPTY_SET }));
  const scopeRef = useRef(scope), abortRef = useRef<AbortController | null>(null), askedRef = useRef(new Set<string>());
  useEffect(() => {
    scopeRef.current = scope; abortRef.current?.abort();
    const ctrl = new AbortController(); abortRef.current = ctrl; askedRef.current.clear();
    setSt({ scope, resolved: EMPTY_MAP, failed: EMPTY_SET });
    return () => ctrl.abort();
  }, [scope]);
  useEffect(() => {
    if (!workspaceId || !active) return;
    const ids = pendingOriginRefMessageIds(messages, askedRef.current);
    if (ids.length === 0) return;
    const need = new Set(ids.map((id) => id.toLowerCase())), batch: Message[] = [];
    for (const m of messages) { const k = m.id.toLowerCase(); if (need.delete(k)) { askedRef.current.add(k); batch.push(m); } }
    if (batch.length === 0) return;
    const captured = scope, signal = abortRef.current?.signal, keys = batch.map((m) => m.id.toLowerCase());
    void resolveVisibleOriginRefs(workspaceId, batch, undefined, { signal }).then(
      (res) => { if (!signal?.aborted && scopeRef.current === captured) setSt((p) => ({ ...p, resolved: mergeResolvedMessageRefs(p.resolved, res) })); },
      () => { if (!signal?.aborted && scopeRef.current === captured) setSt((p) => ({ ...p, failed: new Set([...p.failed, ...keys]) })); }
    );
  }, [workspaceId, active, scope, messages]);
  return st.scope === scope ? { resolved: st.resolved, failed: st.failed } : { resolved: EMPTY_MAP, failed: EMPTY_SET };
}

export function OriginRefLine({ resolved, failed = false, channels, directory, selfMemberId, viewerIsGuest = false, bubble = false }: {
  resolved: ResolvedMessageRef | null | undefined; failed?: boolean; channels?: readonly Channel[];
  directory: Directory; selfMemberId?: string | null; viewerIsGuest?: boolean; bubble?: boolean;
}) {
  const t = useFormatMessage();
  const verdict = useHiddenVerdict()(resolved?.messageId, { authorMemberId: resolved?.authorMemberId, requesterMemberId: resolved?.onBehalfOfMemberId });
  // 말풍선 꼴에서는 딸린 줄의 상한(`bubbles.css`의 층)이 폭을 진다. `max-w-full`은 그 층을 이겨 판 끝까지 늘어난다(증보 11).
  const cls = cn("mb-marker flex min-w-0 items-center gap-1 text-meta text-ink-muted", bubble ? "bubble-origin" : "max-w-full");
  if (resolved === undefined || resolved === null) {
    const state = resolved === null ? "empty" : failed ? "error" : "pending";
    return <div data-testid="origin-ref-line" data-state={state} className={cls}>{state === "pending" && <span aria-hidden="true" className="inline-block h-2 w-1/4 max-w-full rounded-sm bg-surface-pressed" />}<span aria-hidden="true" className="invisible select-none">{"\u00A0"}</span></div>;
  }
  // 부탁한 글이 가린 글이면 그 사람의 이름도 가린다(ADR-0241 D5).
  const reqId = viewerIsGuest || verdict !== null ? undefined : resolved.onBehalfOfMemberId?.trim();
  const mem = reqId && directory.members.length > 0 ? memberFor(directory, reqId) : null;
  const mp = mem && reqId ? memberNameParts(directory, reqId, mem.displayName) : null;
  const requester = !reqId || directory.members.length === 0 ? t("timeline.originRef.requestedAnonymous")
    : selfMemberId && uuidEq(reqId, selfMemberId) ? t("timeline.originRef.requestedSelf")
    : !mem || !mem.displayName.trim() ? t("timeline.originRef.requestedGone")
    : t("timeline.originRef.requestedBy", { name: mp?.handle ? `${mp.name} ${mp.handle}` : mem.displayName });
  const ch = resolved.state !== "hidden" && resolved.channelId ? channels?.find((c) => uuidEq(c.id, resolved.channelId)) : undefined;
  if (ch === undefined || (ch.kind === "dm" && !selfMemberId)) {
    const label = t("timeline.sentPlaces.hidden"), hint = t("timeline.originRef.hiddenHint");
    return (
      <div data-testid="origin-ref-line" data-state="hidden" className={cls}>
        <span className="min-w-0 truncate">{requester}</span><span aria-hidden="true" className="shrink-0">·</span>
        <Tooltip label={hint} side="top" className="min-w-0 max-w-full"><span role="note" data-row-action="" data-testid="origin-ref-hidden" aria-label={`${label}, ${hint}`} className="inline-block max-w-full truncate rounded-sm focus-visible:focus-ring">{label}</span></Tooltip>
      </div>
    );
  }
  if (resolved.state === "deleted") {
    return <div data-testid="origin-ref-line" data-state="deleted" className={cls}><span className="min-w-0 truncate">{requester}</span><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 truncate" data-testid="origin-ref-target">{t("timeline.originRef.deleted")}</span></div>;
  }
  const dm = ch.kind === "dm" ? channelLabelParts(t, ch, directory, selfMemberId!) : null;
  const name = dm ? labelName(dm) : channelLabel(t, ch, directory, selfMemberId ?? "");
  // 에이전트가 함께 있는 대화도 그 사람과의 대화다. 함께 있는 에이전트는 문장 뒤에 붙는다(「윤서 님과의 대화, 코메토 함께」, #8126).
  const target = dm ? labelSpoken(t, dm, directory, dm.kind === "peer" || dm.person !== undefined ? t("timeline.originRef.dm", { name }) : name) : (resolved.rootId ? t("timeline.originRef.channelThread", { channel: name }) : `#${name}`);
  return <div data-testid="origin-ref-line" data-state="ready" className={cls}><span className="min-w-0 truncate">{requester}</span><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 truncate" data-testid="origin-ref-target">{target}</span></div>;
}
