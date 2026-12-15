import type { RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  TEAM_UNLINK_FIXED_COPY,
  TEAM_UNLINK_LIST_UNKNOWN,
  TEAM_UNLINK_NO_SILENT_SWITCH,
  teamLinkAffectedAgents,
  teamUnlinkBody,
  teamUnlinkTitle,
} from "@momo/core/features/settings/teamLinkImpact";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import { Skeleton } from "@/features/common/States";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 팀 키 「연결 끊기」 확인 창 (#2880 AA-7, 시안 §3 오른쪽).
//
// 끊기 전에 **이 키로 대답하는 팀 에이전트를 이름으로** 보인다. 이름은 누를 수 없는
// 글자다(링크·버튼이 아니다): 이 창에서 할 일은 끊거나 취소하는 것뿐이다.
// 영향 판정은 코어 `teamLinkAffectedAgents`(활성 에이전트 - 호스티드 연결)이고, 호스티드
// 목록을 못 읽으면 숫자를 지어내지 않는다.
//
// 다른 키로 조용히 넘어가지 않는다는 문장은 늘 선다(ADR-0135 D1, #2897).
// =============================================================================

const LOADING_REASON_ID = "ai-unlink-loading";
const OFFLINE_REASON_ID = "ai-unlink-offline";

export function TeamUnlinkDialog({
  open,
  onOpenChange,
  opener,
  workspaceId,
  rowName,
  legacy,
  busy,
  offline,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLButtonElement | null>;
  workspaceId: string;
  rowName: string;
  legacy: boolean;
  busy: boolean;
  /** 연결이 끊겼는가. 창이 열린 채로 끊기면 끊기 버튼이 잠기고 까닭을 든다. */
  offline: boolean;
  error: string | null;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent
          role="alertdialog"
          opener={opener.current}
          className="gap-3 p-4"
          data-testid="ai-link-unlink-dialog"
        >
          <UnlinkBody
            workspaceId={workspaceId}
            rowName={rowName}
            legacy={legacy}
            busy={busy}
            offline={offline}
            error={error}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function UnlinkBody({
  workspaceId,
  rowName,
  legacy,
  busy,
  offline,
  error,
  onCancel,
  onConfirm,
}: {
  workspaceId: string;
  rowName: string;
  legacy: boolean;
  busy: boolean;
  offline: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const formatMessage = useFormatMessage();
  const directory = useDirectory(workspaceId);
  const hosted = useQuery(hostedListQuery(workspaceId));
  const channels = useChannels(workspaceId);

  const loading = directory.isPending || hosted.isPending;
  const affected = loading
    ? null
    : teamLinkAffectedAgents({
        roster: directory.data,
        hostedAgentIds: hosted.isSuccess ? hosted.data.map((row) => row.agentMemberId) : null,
        channels: (channels.data ?? []).map((channel) => ({ id: channel.id, name: channel.name ?? "" })),
      });
  // 목록을 읽는 동안에는 끊기를 잠근다: 누가 멈추는지 보기 전에 끊지 않게. 읽기에
  // 실패하면 잠그지 않는다(끊기는 운영자의 결정이고, 창이 그 사실을 말한다).
  const locked = loading || busy || offline;
  const lockedReason = offline ? OFFLINE_REASON_ID : loading ? LOADING_REASON_ID : undefined;

  return (
    <>
      <DialogTitle className="shrink-0 text-title font-bold [overflow-wrap:anywhere]">{teamUnlinkTitle(rowName)}</DialogTitle>
      <DialogDescription className="shrink-0 break-keep text-body text-ink-muted" data-testid="ai-link-unlink-body">
        {loading ? formatMessage("settings.teamKey.unlinkLoading") : teamUnlinkBody(affected)}
      </DialogDescription>
      {legacy && (
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("settings.teamKey.unlinkLegacyNote")}
        </p>
      )}
      {loading ? (
        <Skeleton ready={false} rows={2} className="py-1" />
      ) : (
        // 에이전트가 많으면 목록만 스크롤한다: 판은 창 높이에 묶여 있고(dialog.tsx),
        // 버튼 줄이 화면 밖으로 밀려나면 안 된다(design-review #2880 H2).
        <ul
          className="flex min-h-0 min-w-0 list-disc flex-col gap-1 overflow-y-auto pl-4 text-body text-ink"
          data-testid="ai-link-unlink-impact"
        >
          {affected === null ? (
            <li className="break-keep text-ink-muted" data-testid="ai-link-unlink-unknown">
              {TEAM_UNLINK_LIST_UNKNOWN}
            </li>
          ) : (
            affected.map((agent) => (
              <li key={agent.id} className="break-keep" data-testid="ai-link-unlink-agent">
                <b className="font-semibold">@{agent.name}</b>
                {(agent.where || agent.paused) && (
                  <span className="text-ink-muted">
                    {" "}
                    (
                    {agent.where && agent.paused
                      ? formatMessage("settings.teamKey.unlinkAgentWherePaused", { where: agent.where })
                      : agent.where || formatMessage("settings.teamKey.unlinkAgentPaused")}
                    )
                  </span>
                )}
              </li>
            ))
          )}
        </ul>
      )}
      {/* 고정 두 줄은 스크롤 목록 밖: 에이전트가 많아도 늘 보인다. */}
      {!loading && (
        <ul className="flex min-w-0 shrink-0 list-disc flex-col gap-1 pl-4 text-body text-ink">
          <li className="break-keep">{TEAM_UNLINK_FIXED_COPY}</li>
          <li className="break-keep" data-testid="ai-link-unlink-no-switch">
            {TEAM_UNLINK_NO_SILENT_SWITCH}
          </li>
        </ul>
      )}
      {error && (
        <p className="break-keep text-meta text-danger" role="alert" data-testid="ai-link-unlink-error">
          {error}
        </p>
      )}
      {offline && (
        <p id={OFFLINE_REASON_ID} className="shrink-0 break-keep text-meta text-ink-muted" data-testid="ai-link-unlink-offline">
          <BlockedReason frame="unlinkTeamAi" />
        </p>
      )}
      {loading && !offline && (
        <p id={LOADING_REASON_ID} className="sr-only">
          {formatMessage("settings.teamKey.unlinkLoadingReason")}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" size="sm" className="tap-target" onClick={onCancel} data-testid="ai-link-unlink-cancel">
          {formatMessage("settings.teamKey.cancel")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className={cn("tap-target", (loading || offline) && !busy && "opacity-50 hover:opacity-50")}
          aria-disabled={locked || undefined}
          aria-busy={busy || undefined}
          aria-describedby={lockedReason}
          onClick={() => {
            if (locked) return;
            onConfirm();
          }}
          data-testid="ai-link-unlink-confirm"
        >
          {formatMessage(busy ? "settings.teamKey.unlinking" : "settings.teamKey.unlinkConfirm")}
        </Button>
      </div>
    </>
  );
}
