import type { RefObject } from "react";
import { KeyRound } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import {
  TEAM_UNLINK_FIXED_COPY,
  TEAM_UNLINK_LIST_UNKNOWN,
  TEAM_UNLINK_NO_SILENT_SWITCH,
  teamLinkAffectedAgents,
  teamUnlinkBody,
  teamUnlinkTitle,
} from "@momo/core/features/settings/teamLinkImpact";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DialogGroup, DialogNote, useRestoreFocusOnClose } from "@/design/ui/dialog";
import { Skeleton } from "@/features/common/States";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 팀 키 「연결 끊기」 확인 창 (#2880 AA-7 · #7487 모달 재디자인 D2).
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
  useRestoreFocusOnClose(open, opener);
  if (!open) return <></>;
  return (
    <TeamUnlinkDialogOpen
      onOpenChange={onOpenChange}
      opener={opener}
      workspaceId={workspaceId}
      rowName={rowName}
      legacy={legacy}
      busy={busy}
      offline={offline}
      error={error}
      onConfirm={onConfirm}
    />
  );
}

function TeamUnlinkDialogOpen({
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
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLButtonElement | null>;
  workspaceId: string;
  rowName: string;
  legacy: boolean;
  busy: boolean;
  offline: boolean;
  error: string | null;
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
  const lockedReason = offline ? (
    <BlockedReason frame="unlinkTeamAi" />
  ) : loading ? (
    formatMessage("settings.teamKey.unlinkLoadingReason")
  ) : undefined;
  const lockedReasonId = offline ? OFFLINE_REASON_ID : loading ? LOADING_REASON_ID : undefined;

  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      opener={opener.current}
      icon={<KeyRound aria-hidden="true" />}
      title={teamUnlinkTitle(rowName)}
      description={loading ? formatMessage("settings.teamKey.unlinkLoading") : teamUnlinkBody(affected)}
      descriptionTestId="ai-link-unlink-body"
      tone="destructive"
      confirmLabel={formatMessage("settings.teamKey.unlinkConfirm")}
      busyLabel={formatMessage("settings.teamKey.unlinking")}
      cancelLabel={formatMessage("settings.teamKey.cancel")}
      busy={busy}
      error={error}
      lockedReason={lockedReason}
      lockedReasonId={lockedReasonId}
      lockedReasonTestId={offline ? "ai-link-unlink-offline" : undefined}
      lockedReasonSrOnly={!offline && loading}
      onConfirm={onConfirm}
      testId="ai-link-unlink-dialog"
      cancelTestId="ai-link-unlink-cancel"
      confirmTestId="ai-link-unlink-confirm"
      errorTestId="ai-link-unlink-error"
    >
      {loading ? (
        <Skeleton ready={false} rows={2} className="py-1" />
      ) : (
        <div className="flex min-w-0 flex-col gap-3" data-testid="ai-link-unlink-impact">
          {affected !== null && affected.length > 0 ? (
            <DialogGroup divided={false}>
              <ul className="flex min-w-0 flex-col divide-y divide-line text-label text-ink">
                {affected.map((agent) => (
                  <li
                    key={agent.id}
                    className="break-keep px-3 py-2"
                    data-testid="ai-link-unlink-agent"
                  >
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
                ))}
              </ul>
            </DialogGroup>
          ) : null}
          <div className="flex min-w-0 flex-col gap-2">
            {affected === null ? (
              <DialogNote kind="unknown" className="p-0" data-testid="ai-link-unlink-unknown">
                {TEAM_UNLINK_LIST_UNKNOWN}
              </DialogNote>
            ) : null}
            {legacy ? (
              <DialogNote kind="scope" className="p-0">
                {formatMessage("settings.teamKey.unlinkLegacyNote")}
              </DialogNote>
            ) : null}
            <DialogNote kind="scope" className="p-0">
              {TEAM_UNLINK_FIXED_COPY}
            </DialogNote>
            <DialogNote kind="scope" className="p-0" data-testid="ai-link-unlink-no-switch">
              {TEAM_UNLINK_NO_SILENT_SWITCH}
            </DialogNote>
          </div>
        </div>
      )}
    </ConfirmDialog>
  );
}
