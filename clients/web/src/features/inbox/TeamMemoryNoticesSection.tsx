import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Brain, ShieldAlert } from "lucide-react";
import {
  AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS,
  agentTeamMemoryWriteErrorReasonKey,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import { relativeLabel } from "@momo/core/features/inbox/model";
import type { TeamMemoryAdminNotice } from "@momo/core/features/inbox/serverInbox";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { AGENT_TEAM_MEMORY_GRANTS_SECTION_ID } from "@/features/memory/AgentTeamMemoryGrantsSection";
import {
  MEMORY_SETTINGS_PATH,
  memorySettingsLinkState,
} from "@/features/memory/memorySettingsNavigation";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 인박스 팀 기억 관리자 알림 구역 (장면 G3 · G5, ADR-0196 증보 2026-12-02 ·
// ADR-0229 D2 · D3 R55, #7412).
//
// - 관리자(`owner`/`admin`) + `teamMemory` 표면 제공 + 명부 준비 시에만 표시된다.
//   비관리자(멤버·게스트·미확인)는 0건으로 닫힌다.
// - 올리는 날 알림(G3)과 팀원 호출 알림(G5) 모두 줄을 누르면 읽음 처리 뒤
//   `/memory/settings#agent-grants`로 이동한다.
// - 팀원 호출 알림(G5)에는 확인 창 없이 한 번에 거두는 「허용 취소」 단추가
//   붙는다. 거두면 허용 목록과 단건 캐시가 서버 응답으로 즉시 꺼짐으로 바뀐다.
// - 키보드 `↑`/`↓`로 알림 줄 사이를 이동하고, `Tab`·`Enter`로 열기/거두기를 한다.
// =============================================================================

function resolveNoticeTitle(
  notice: TeamMemoryAdminNotice,
  directory: Directory,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  if (notice.kind === "rollout_required") {
    return formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.sender);
  }
  const agentName = notice.agentMemberId
    ? memberFor(directory, notice.agentMemberId)?.displayName
    : undefined;
  const ownerName = notice.actorMemberId
    ? memberFor(directory, notice.actorMemberId)?.displayName
    : undefined;
  if (agentName && ownerName) {
    return formatMessage("memoryGrantsAdmin.notice.teammateCallTitleWithOwner", {
      owner: ownerName,
      name: agentName,
    });
  }
  if (agentName) {
    return formatMessage("memoryGrantsAdmin.notice.teammateCallTitle", {
      name: agentName,
    });
  }
  return notice.summaryLine;
}

export interface TeamMemoryNoticesSectionProps {
  notices: readonly TeamMemoryAdminNotice[];
  directory: Directory;
  offline: boolean;
  offlineReasonId?: string;
  nowMs?: number;
  onOpenAllowlist: (notice: TeamMemoryAdminNotice) => void;
  onRevoke: (notice: TeamMemoryAdminNotice) => Promise<void>;
}

export function TeamMemoryNoticesSection({
  notices,
  directory,
  offline,
  offlineReasonId,
  nowMs = Date.now(),
  onOpenAllowlist,
  onRevoke,
}: TeamMemoryNoticesSectionProps) {
  const formatMessage = useFormatMessage();
  const listRef = useRef<HTMLUListElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revokedIds, setRevokedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorById, setErrorById] = useState<Readonly<Record<string, string>>>({});

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-team-memory-notice-row]") ?? []
    );
    if (rows.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const currentIndex = active ? rows.indexOf(active) : -1;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      rows[
        (Math.max(currentIndex, 0) + (currentIndex < 0 ? 0 : step) + rows.length) %
          rows.length
      ];
    next?.focus();
  }, []);

  if (notices.length === 0) return null;

  const handleRevoke = async (notice: TeamMemoryAdminNotice) => {
    if (offline || busyId !== null || !notice.agentMemberId) return;
    setBusyId(notice.id);
    setErrorById((prev) => {
      if (!(notice.id in prev)) return prev;
      const next = { ...prev };
      delete next[notice.id];
      return next;
    });
    try {
      await onRevoke(notice);
      setRevokedIds((prev) => {
        const next = new Set(prev);
        next.add(notice.id);
        return next;
      });
    } catch (error) {
      const agentName =
        (notice.agentMemberId
          ? memberFor(directory, notice.agentMemberId)?.displayName
          : undefined) ?? formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.sender);
      const reason = formatMessage(agentTeamMemoryWriteErrorReasonKey(error));
      setErrorById((prev) => ({
        ...prev,
        [notice.id]: formatMessage("memoryGrantsAdmin.error.revokeFailed", {
          name: agentName,
          reason,
        }),
      }));
    } finally {
      setBusyId(null);
    }
  };

  const sourceLine = formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.source);

  return (
    <section
      aria-label={formatMessage("memoryGrantsAdmin.notice.sectionLabel")}
      data-testid="inbox-team-memory-notices"
      className="border-b border-line"
    >
      <ul
        ref={listRef}
        onKeyDown={onKeyDown}
        className="flex flex-col divide-y divide-line"
      >
        {notices.map((notice) => {
          const unread = notice.readAtMs === null && !revokedIds.has(notice.id);
          const isTeammateCall = notice.kind === "teammate_call_enabled";
          const isBusy = busyId === notice.id;
          const isRevoked = revokedIds.has(notice.id);
          const errorText = errorById[notice.id] ?? null;
          const title = resolveNoticeTitle(notice, directory, formatMessage);
          const preview = formatMessage(
            isTeammateCall
              ? AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.teammateCallPreview
              : AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.rolloutPreview
          );
          const timeText = relativeLabel(formatMessage, notice.createdAtMs, nowMs);

          return (
            <li
              key={notice.id}
              data-testid={`inbox-team-memory-notice-item-${notice.id}`}
              data-notice-kind={notice.kind}
              data-unread={unread ? "true" : "false"}
              className="flex min-w-0 flex-col"
            >
              <Link
                to={`${MEMORY_SETTINGS_PATH}#${AGENT_TEAM_MEMORY_GRANTS_SECTION_ID}`}
                state={memorySettingsLinkState("previous")}
                data-team-memory-notice-row=""
                data-testid={`inbox-team-memory-notice-${notice.id}`}
                data-notice-kind={notice.kind}
                onClick={() => onOpenAllowlist(notice)}
                className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
              >
                <span
                  aria-hidden="true"
                  className="mt-px flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-hover"
                >
                  {isTeammateCall ? (
                    <ShieldAlert className="size-4 text-warn" />
                  ) : (
                    <Brain className="size-4 text-signal-text" />
                  )}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className="flex items-baseline justify-between gap-2">
                    <span
                      className={cn(
                        "min-w-0 break-keep wrap-break-word text-body",
                        unread ? "font-semibold text-ink" : "text-ink-muted"
                      )}
                      data-testid={`inbox-team-memory-notice-title-${notice.id}`}
                    >
                      {title}
                    </span>
                    <span
                      className="shrink-0 text-timestamp text-ink-muted"
                      data-numeric=""
                    >
                      {timeText}
                    </span>
                  </span>
                  <span className="truncate text-meta text-ink-muted">
                    {sourceLine}
                  </span>
                  <span className="flex items-center gap-2">
                    <span
                      className={cn(
                        "min-w-0 flex-1 break-keep text-body",
                        unread ? "text-ink" : "text-ink-muted"
                      )}
                      data-testid={`inbox-team-memory-notice-preview-${notice.id}`}
                    >
                      {preview}
                    </span>
                    {unread && (
                      <span
                        data-testid={`inbox-team-memory-notice-unread-${notice.id}`}
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full bg-signal"
                      />
                    )}
                  </span>
                </span>
              </Link>

              {isTeammateCall && notice.agentMemberId !== undefined && (
                <div className="ms-control-lg flex flex-wrap items-center gap-2 px-4 pb-3">
                  {isRevoked ? (
                    <p
                      role="status"
                      className="break-keep text-meta text-ink-muted"
                      data-testid={`inbox-team-memory-revoked-${notice.id}`}
                    >
                      {formatMessage("memoryGrantsAdmin.notice.revokedDone")}
                    </p>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      busy={isBusy}
                      disabled={offline}
                      aria-describedby={offline ? offlineReasonId : undefined}
                      data-testid={`inbox-team-memory-revoke-${notice.id}`}
                      onClick={() => void handleRevoke(notice)}
                    >
                      {formatMessage(
                        isBusy
                          ? "memoryGrantsAdmin.notice.revoking"
                          : "memoryGrantsAdmin.notice.revokeButton"
                      )}
                    </Button>
                  )}
                  {errorText !== null && (
                    <p
                      role="alert"
                      className="min-w-0 basis-full break-keep text-meta text-danger"
                      data-testid={`inbox-team-memory-revoke-error-${notice.id}`}
                    >
                      {errorText}
                    </p>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
