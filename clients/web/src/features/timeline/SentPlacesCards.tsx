import { Lock, Send } from "lucide-react";
import { channelLabelParts, labelName, labelSpoken } from "@momo/core/features/workspace/directory";
import { uuidEq, type Channel, type Message, type SentPlace, type SentPlacesEntry } from "@momo/core/lib/api";
import type { Directory } from "@/features/workspace/useWorkspace";
import { messageAnchorPath, searchHitPath } from "@/features/inbox/anchor";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { timeLabel } from "./timeLabel";

const EXPRESSION_ONLY = /^(?::[a-z0-9_-]+:\s*)+$/i;

// eslint-disable-next-line react-refresh/only-export-components -- 시험이 이동 경로 규율을 직접 잰다.
export function sentPlaceHref(place: SentPlace): string | null {
  if (place.state !== "ready" || !place.channelId || !place.messageId) return null;
  const base = typeof place.seq === "number" ? searchHitPath(place.channelId, place.messageId, place.seq) : messageAnchorPath(place.channelId, place.messageId);
  return place.rootId ? `${base}&thread=${encodeURIComponent(place.rootId.toLowerCase())}` : base;
}

// eslint-disable-next-line react-refresh/only-export-components -- 요청 글의 보낸 곳을 그 요청의 마지막 에이전트 답 아래에 묶는다.
export function mapSentPlacesToReplies(
  root: Message, replies: readonly Message[], directory: Directory, sent: Record<string, SentPlacesEntry> | undefined
): Map<string, SentPlacesEntry> {
  const out = new Map<string, SentPlacesEntry>();
  const lastAgent = replies.reduce((found, r, i) => (directory.byId.get(r.authorMemberId)?.kind === "agent" ? i : found), -1);
  if (!sent || lastAgent < 0) return out;
  const attach = (askedId: string, start: number) => {
    const entry = sent[askedId] ?? sent[askedId.toLowerCase()];
    if (!entry || (entry.places.length === 0 && entry.more <= 0)) return;
    let target = -1;
    for (let i = start; i < replies.length; i += 1) {
      if (directory.byId.get(replies[i]!.authorMemberId)?.kind === "agent") target = i;
      else if (target >= 0) break;
    }
    const reply = replies[target >= 0 ? target : lastAgent];
    if (reply) out.set(reply.id, entry);
  };
  attach(root.id, 0);
  replies.forEach((r, i) => { if (directory.byId.get(r.authorMemberId)?.kind !== "agent") attach(r.id, i + 1); });
  return out;
}

function excerptOf(place: SentPlace, formatMessage: ReturnType<typeof useFormatMessage>): string {
  if (place.state === "deleted") return formatMessage("reply.home.excerptDeleted");
  const text = place.excerpt?.trim() ?? "";
  if (text.length > 0) return EXPRESSION_ONLY.test(text) ? formatMessage("reply.card.excerptExpression") : text;
  return formatMessage(place.messageType === "artifact" ? "reply.card.excerptFile" : "reply.card.excerptPhoto");
}

export function SentPlacesCards({
  entry, channels, directory, selfMemberId,
}: { entry: SentPlacesEntry; channels: readonly Channel[]; directory: Directory; selfMemberId?: string }) {
  const formatMessage = useFormatMessage();
  const verdictOf = useHiddenVerdict();
  const visible = entry.places.slice(0, 3);
  const more = Math.max(0, entry.more) + Math.max(0, entry.places.length - 3);
  if (visible.length === 0 && more === 0) return null;
  return (
    <div className="mt-1 flex w-full max-w-sent-place-card flex-col gap-1 px-4 pb-2" role="region" aria-label={formatMessage("timeline.sentPlaces.listLabel")} data-testid="sent-places">
      {visible.map((place, index) => {
        const channel = place.state !== "hidden" && place.channelId ? channels.find((c) => uuidEq(c.id, place.channelId)) : undefined;
        // 내가 누군지 모르면 DM의 상대를 가릴 수 없다 — 엉뚱한 이름을 그리지 않고 가린 카드로 둔다(idKey(undefined) 던짐 방지).
        if (place.state === "hidden" || channel === undefined || (channel.kind === "dm" && selfMemberId === undefined)) {
          return (
            <div key={`hidden-${index}`} className="flex items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 text-meta text-ink-muted select-text" data-testid="sent-place-card" data-state="hidden">
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{formatMessage("timeline.sentPlaces.hidden")}</span>
            </div>
          );
        }
        const parts = channelLabelParts(formatMessage, channel, directory, selfMemberId ?? "");
        // 조사가 붙는 문장이라 이름은 사람의 것이고, 함께 있는 에이전트는 낭독에만 남는다(#8126 증보 5).
        const sentTo = formatMessage("timeline.sentPlaces.sentTo", { channel: channel.kind === "dm" ? labelName(parts) : `#${labelName(parts)}` });
        const spoken = parts.agents && channel.kind === "dm"
          ? labelSpoken(formatMessage, parts, directory, sentTo)
          : undefined;
        const href = sentPlaceHref(place);
        const clock = place.state === "ready" && typeof place.createdAtMs === "number" ? timeLabel(place.createdAtMs) : null;
        return (
          <div key={place.messageId ?? `${place.channelId}-${index}`} className="flex items-center justify-between gap-2 rounded-md border border-line bg-surface-raised px-3 py-2 select-text" data-testid="sent-place-card" data-state={place.state}>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 text-meta font-medium text-ink">
                <Send className="size-3 shrink-0 text-ink-muted" aria-hidden="true" />
                {spoken !== undefined && <span className="sr-only">{spoken}</span>}
                <span aria-hidden={spoken !== undefined ? true : undefined} className="min-w-0 truncate">
                  {sentTo}
                </span>
                {clock !== null && <span className="shrink-0 text-meta font-normal text-ink-muted">{clock}</span>}
              </div>
              <p className="mt-px truncate text-meta text-ink-muted">{verdictOf(place.messageId, { authorMemberId: place.authorMemberId }) === null ? excerptOf(place, formatMessage) : formatMessage("moderation.hidden.text")}</p>
            </div>
            {href !== null && (
              <a href={`#${href}`} className="press inline-flex h-control-sm shrink-0 items-center rounded-sm border border-line bg-surface px-2 text-meta font-medium text-ink hover:bg-surface-hover focus-visible:focus-ring" data-testid="sent-place-open">
                {formatMessage("timeline.sentPlaces.viewMessage")}
              </a>
            )}
          </div>
        );
      })}
      {more > 0 && <span className="px-1 text-meta font-medium text-ink-muted" data-testid="sent-places-more">+{more}</span>}
    </div>
  );
}
