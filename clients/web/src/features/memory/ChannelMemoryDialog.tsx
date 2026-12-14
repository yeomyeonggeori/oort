import { useState, type RefObject } from "react";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  restoreDialogOpenerFocus,
  useRestoreFocusOnClose,
} from "@/design/ui/dialog";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { SettingsToggleRow } from "@/features/settings/SettingsFields";
import { ApiError } from "@momo/core/lib/api";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import { useChannelMemoryMutation, useMemorySettings } from "./useMemory";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 채널 기억 설정 (ADR-0196 D9 「채널 제외」 · 「일시정지」, #3165). Opened from the
// channel header menu. The server decides who may write (workspace or channel
// admin); this dialog only tells a member up front that the rows are not theirs
// to change, and maps a 403 to the same sentence if the role guess was stale.
// =============================================================================

export function ChannelMemoryDialog({
  workspaceId,
  channelId,
  channelTitle,
  canChange,
  open,
  onOpenChange,
  opener,
}: {
  workspaceId: string;
  channelId: string;
  channelTitle: string;
  /** Workspace owner/admin. A channel-only admin is judged by the server. */
  canChange: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLElement | null>;
}) {
  useRestoreFocusOnClose(open, opener);
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const settings = useMemorySettings(workspaceId, open);
  const write = useChannelMemoryMutation(workspaceId, channelId);
  const [lastWriteFailed, setLastWriteFailed] = useState(false);
  // A channel with no explicit row is at its defaults: on, not paused.
  const row = settings.data?.channels.find(
    (candidate) => candidate.channelId.toLowerCase() === channelId.toLowerCase()
  );
  const excluded = row?.excluded ?? false;
  const paused = row?.paused ?? false;
  const locked = !canChange || offline || write.isPending;
  const reasonId = "channel-memory-reason";

  // The channel scope of core's `memoryWriteErrorMessage`, one dictionary key per answer.
  const writeErrorMessage = (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.status === 403) return formatMessage("memory.channel.adminOnly");
      if (error.status === 400 || error.status === 422) return formatMessage("memory.settings.invalid");
      if (error.status === 404 || error.status === 405 || error.status === 501) {
        return formatMessage("memory.settings.unsupported");
      }
      if (error.status === 401) return formatMessage("memory.reset.unauthorized");
    }
    return formatMessage("memory.settings.saveError");
  };

  const submit = (input: { excluded?: boolean; paused?: boolean }) => {
    setLastWriteFailed(false);
    write.mutate(input, { onError: () => setLastWriteFailed(true) });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        opener={opener.current}
        className="gap-4 p-4"
        data-testid="channel-memory-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreDialogOpenerFocus(opener.current);
        }}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle>{formatMessage("memory.channel.title")}</DialogTitle>
          <DialogDescription>
            {formatMessage("memory.channel.lead", { channel: channelTitle })}
          </DialogDescription>
        </div>

        {settings.isPending ? (
          <Skeleton ready={false} rows={3} />
        ) : settings.isError || !settings.data ? (
          <InlineBanner
            tone={serverSaysAbsent(settings.error) ? "neutral" : "error"}
            message={
              serverSaysAbsent(settings.error)
                ? formatMessage("memory.browser.absent")
                : formatMessage("memory.settings.loadError")
            }
            {...(serverSaysAbsent(settings.error)
              ? {}
              : {
                  actionLabel: formatMessage("common.action.retry"),
                  onAction: () => void settings.refetch(),
                })}
            testId="channel-memory-load"
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            {!canChange && (
              <p
                id={reasonId}
                className="break-keep text-meta text-ink-muted"
                data-testid="channel-memory-reason"
              >
                {formatMessage("memory.channel.adminOnly")}
              </p>
            )}
            {offline && (
              <p className="text-meta text-ink-muted" data-testid="channel-memory-offline">
                <BlockedReason frame="changeIt" />
              </p>
            )}
            {lastWriteFailed && write.isError && (
              <InlineBanner
                message={writeErrorMessage(write.error)}
                testId="channel-memory-error"
              />
            )}
            <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line">
              <SettingsToggleRow
                testId="channel-memory-excluded"
                name={formatMessage("memory.channel.exclude")}
                description={formatMessage("memory.channel.excludeHint")}
                checked={excluded}
                disabled={locked}
                describedBy={!canChange ? reasonId : undefined}
                onToggle={(next) => submit({ excluded: next })}
              />
              <SettingsToggleRow
                testId="channel-memory-paused"
                name={formatMessage("memory.channel.pause")}
                description={formatMessage("memory.channel.pauseHint")}
                checked={paused}
                disabled={locked || excluded}
                describedBy={!canChange ? reasonId : undefined}
                onToggle={(next) => submit({ paused: next })}
              />
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenChange(false)}
            data-testid="channel-memory-close"
          >
            {formatMessage("common.action.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
