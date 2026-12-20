import { useMemo } from "react";
import { DEV_CHANNEL_MAX } from "@momo/core/features/auth/devAccessModel";
import { ChoiceList, type ChoiceListItem } from "@/features/hostedAgents/ChoiceList";
import { Skeleton } from "@/features/common/States";
import {
  channelLabel,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";

// Reading this as: settings for internal team users on web+Tauri,
// density 6/10, motion 2/10.

// =============================================================================
// 「고른 채널만 쓰기」의 채널 고르기 (#4663). 내가 들어가 있는 채널(서버가 `GET …/channels`로
// 주는 목록 그대로: 서버도 만들 때 같은 목록과 맞춰 본다)을 체크 목록으로 보인다. 하나는 고르고
// 하나는 안 고른 채 두면 그 도구는 고른 채널만 본다. 1개에서 50개까지는 코어
// (`validateChannelSelection`)가 판정하고, 이 목록은 고르는 일만 한다.
// =============================================================================

const GROUP_NAME = "dev-access-channels";

export function DevAccessChannelPicker({
  workspaceId,
  memberId,
  selected,
  onChange,
  disabled = false,
  describedBy,
}: {
  workspaceId: string;
  memberId: string;
  selected: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  /** 검증 오류 문장의 id. 목록이 자기 오류를 든다. */
  describedBy?: string;
}) {
  const formatMessage = useFormatMessage();
  const channels = useChannels(workspaceId);
  const { directory } = useDirectory(workspaceId);

  const items = useMemo<ChoiceListItem[]>(
    () => [
      ...channels.groups.channels.map((channel) => ({
        id: channel.id,
        label: `#${channelLabel(formatMessage, channel, directory, memberId)}`,
        detail: formatMessage(
          channel.kind === "private"
            ? "settings.devAccess.channelPrivate"
            : "settings.devAccess.channelPublic"
        ),
      })),
      ...channels.groups.dms.map((channel) => ({
        id: channel.id,
        label: channelLabel(formatMessage, channel, directory, memberId),
        detail: formatMessage("settings.devAccess.channelDm"),
      })),
    ],
    [formatMessage, channels.groups, directory, memberId]
  );

  if (channels.isPending) {
    return (
      <div role="status" data-testid="dev-access-channels-loading">
        <span className="sr-only">{formatMessage("settings.devAccess.channelsLoading")}</span>
        <Skeleton ready={false} rows={3} className="p-0" />
      </div>
    );
  }

  if (channels.isError) {
    return (
      <LoadFailureNote
        titleKey={CONNECTION_KEYS.loadChannelListTitle}
        cause={loadCauseOf(channels.error)}
        onRetry={() => void channels.refetch()}
        className="px-0"
        separator={false}
        testId="dev-access-channels-error"
      />
    );
  }

  if (items.length === 0) {
    return (
      <p
        className="break-keep text-body text-ink-muted"
        data-testid="dev-access-channels-empty"
      >
        {formatMessage("settings.devAccess.channelsEmpty")}
      </p>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* 긴 목록이 폼을 밀지 않게 이름 있는 높이(`max-h-pane`)에서 안으로 스크롤한다. */}
      <div className="max-h-pane overflow-y-auto" data-testid="dev-access-channels-scroll">
        <ChoiceList
          name={GROUP_NAME}
          legend={formatMessage("settings.devAccess.channelsLegend")}
          multiple
          items={items}
          selected={selected}
          onChange={onChange}
          disabled={disabled}
          describedBy={describedBy}
          testId="dev-access-channels"
        />
      </div>
      <p
        className="break-keep text-meta text-ink-muted"
        role="status"
        data-numeric
        data-testid="dev-access-channels-count"
      >
        {formatMessage("settings.devAccess.channelsCount", {
          count: String(selected.length),
          max: String(DEV_CHANNEL_MAX),
        })}
      </p>
    </div>
  );
}
