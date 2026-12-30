import { useFormatMessage } from "@/i18n/useFormatMessage";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { KeyValueRows } from "@/features/settings/SettingsFields";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { memoryNoticeLines, memoryNoticeView } from "@momo/core/features/memory/presentation";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import type { UseQueryResult } from "@tanstack/react-query";

// =============================================================================
// 팀 고지 (ADR-0196 D9 ②, #3212). What team memory sends to which provider and
// what never leaves the instance. Every line is a client sentence for a server
// code (presentation.ts); an unknown code is one generic line, never raw text.
// Any active member reads it, so nothing here is gated on the role.
// =============================================================================

function SentenceList({
  title,
  lines,
  testId,
}: {
  title: string;
  lines: string[];
  testId: string;
}) {
  if (lines.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid={testId}>
      <h4 className="text-meta font-semibold text-ink">{title}</h4>
      <ul className="flex list-disc flex-col gap-px pl-4 marker:text-ink-muted">
        {lines.map((line) => (
          <li key={line} className="break-keep text-meta text-ink-muted">
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MemoryNoticeBody({ notice }: { notice: MemoryNotice }) {
  const formatMessage = useFormatMessage();
  const { summary } = notice;
  const status = !summary.configured ? "memory.notice.unconfigured"
    : !notice.enabled ? "memory.notice.off"
    : notice.paused ? "memory.notice.paused" : "memory.notice.on";
  const provider = !summary.configured ? formatMessage("memory.notice.unset")
    : summary.provider?.name === undefined ? formatMessage("memory.notice.unknown")
    : memoryNoticeView(notice).provider;
  // No model named = the server's default, or a model only a workspace admin is told (#8097): no row, not a guess.
  const model = summary.configured ? summary.modelId : formatMessage("memory.notice.none");
  const sends = summary.configured ? memoryNoticeLines(notice.sends, {
    channel_message_text: formatMessage("memory.notice.channelMessageText"),
    author_display_name: formatMessage("memory.notice.authorDisplayName"),
    agent_dm_message_text: formatMessage("memory.notice.agentDmMessageText"),
    digest_text: formatMessage("memory.notice.digestText"),
    memory_item_text: formatMessage("memory.notice.memoryItemText"),
    topic_summary_input: formatMessage("memory.notice.topicSummaryInput"),
  }, formatMessage("memory.notice.otherSent")) : [];
  const neverSends = memoryNoticeLines(notice.neverSends, {
    human_direct_messages: formatMessage("memory.notice.humanDirectMessages"),
    attachments: formatMessage("memory.notice.attachments"),
    deleted_messages: formatMessage("memory.notice.deletedMessages"),
    excluded_channels: formatMessage("memory.notice.excludedChannels"),
    paused_members_dms: formatMessage("memory.notice.pausedMembersDms"),
  }, formatMessage("memory.notice.otherSkipped"));
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="memory-notice-body">
      <p
        className="break-keep text-body text-ink"
        data-testid="memory-notice-status"
        data-sending={notice.sending ? "true" : "false"}
      >
        {formatMessage(status)}
      </p>
      <KeyValueRows
        rows={[
          { key: formatMessage("memory.notice.provider"), value: provider, prose: true },
          ...(model === undefined ? [] : [{ key: formatMessage("memory.notice.model"), value: model }]),
        ]}
      />
      <SentenceList title={formatMessage("memory.notice.sends")} lines={sends} testId="memory-notice-sends" />
      <p className="break-keep text-meta text-ink-muted" data-testid="memory-notice-embeddings">
        {formatMessage("memory.notice.embeddings", { model: notice.embeddings.model })}
      </p>
      <SentenceList
        title={formatMessage("memory.notice.never")}
        lines={neverSends}
        testId="memory-notice-never"
      />
    </div>
  );
}

/** The notice with its own loading and error states, for the always-visible block. */
export function MemoryNoticeQueryBody({
  query,
}: {
  query: UseQueryResult<MemoryNotice>;
}) {
  const formatMessage = useFormatMessage();
  if (query.isPending) return <Skeleton ready={false} rows={3} />;
  if (query.isError || !query.data) {
    const absent = serverSaysAbsent(query.error);
    return (
      <InlineBanner
        tone={absent ? "neutral" : "error"}
        message={
          absent ? formatMessage("memory.notice.absent") : formatMessage("memory.notice.loadError")
        }
        {...(absent ? {} : { actionLabel: formatMessage("common.action.retry"), onAction: () => void query.refetch() })}
        testId="memory-notice-load"
      />
    );
  }
  return <MemoryNoticeBody notice={query.data} />;
}
