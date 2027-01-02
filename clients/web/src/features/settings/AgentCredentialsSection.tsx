import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { HostedAgentWizard } from "@/features/hostedAgents/HostedAgentWizard";
import { TruncatingName } from "@/features/hostedAgents/TruncatingName";
import {
  HostedConnectionSection,
  type HostedLedgerLanding,
} from "@/features/hostedAgents/HostedConnectionSection";
import { HOSTED_LIST_REFRESH_MS, hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { OauthConnectDialog } from "@/features/hostedAgents/OauthConnectDialog";
import {
  regenerateLaunchFromMember,
  type HostedWizardLaunch,
} from "@/features/hostedAgents/hostedWizardLaunch";
import { memberFor, memberNameParts, useDirectory } from "@/features/workspace/useWorkspace";
import { hostedPresetIdForMember } from "@momo/core/features/hostedAgents/detect";
import {
  hostedFailureMessage,
  isHostedOperatorDenied,
  HOSTED_AGENT_MISSING_NAME,
  type HostedAgentConnection,
  type HostedChipTone,
} from "@momo/core/features/hostedAgents/model";
import { hostedConnectionListRow } from "@momo/core/features/hostedAgents/listRow";
import { regenerateGate } from "@momo/core/features/hostedAgents/wizard";
import { relativeLabel } from "@momo/core/features/inbox/model";
import { avatarInitial } from "@momo/core/features/workspace/avatar";
import { uuidEq, type RosterMember } from "@momo/core/lib/api";
import {
  OperatorNotice,
  SectionShell,
  StatusWord,
  type ChipTone,
} from "./SettingsFields";
import { formatMoment } from "./oauthGrant";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";

import { useFormatMessage } from "@/i18n/useFormatMessage";
// =============================================================================
// 설정 › 연결 › 에이전트 자격 (#2204).
//
// 목록은 이 화면의 것이고, 발급·재발급·해제·도어벨은 이미 있는 표면을 연다.
// 위저드·1회용 카드·해제 장부를 여기 복제하지 않는다. 연결 값은 목록에
// 없고, 위저드 안의 OneTimeSecretCard 에만 선다.
//
// 목록 키는 연결 `id` 다. 부분 unique index 때문에 한 에이전트 멤버가 만료 행과
// 살아 있는 행을 동시에 가질 수 있고, 멤버 id 로 고르면 장부가 다른 연결을 연다.
// =============================================================================

const CREDENTIALS_OFFLINE_NOTE_ID = "agent-credentials-offline-note";
const CREDENTIALS_OFFLINE_REASON: BlockedFrame = "issueCredential";

export type CredentialsRowAction = "disconnect" | "doorbell" | "record";

/** 행 액션이 장부를 어느 `data-landing` 에 내릴지. 도어벨만 섹션으로 내린다. */
export function ledgerLandingFor(
  action: CredentialsRowAction
): HostedLedgerLanding {
  return action === "doorbell" ? "doorbell" : "heading";
}

/** 목록에서 고른 연결. 멤버 id 가 아니라 연결 id 로만 찾는다. */
export function hostedRowByConnectionId<T extends { id: string }>(
  rows: readonly T[],
  connectionId: string | null
): T | null {
  if (connectionId === null) return null;
  return rows.find((row) => uuidEq(row.id, connectionId)) ?? null;
}

/**
 * 만료·해제된 행에는 「해제」가 서지 않는다 — 그 상태는 칩이 이미 말하고,
 * 시작 게이트도 거절한다. 눌러서 다른 연결의 해제를 무장시키던 자리가 여기다.
 */
export function offersDisconnect(
  status: HostedAgentConnection["status"]
): boolean {
  return status !== "expired" && status !== "disconnected";
}

/**
 * 장부가 도어벨 섹션을 마운트하지 않는 행에는 그 버튼을 두지 않는다.
 * 목적지가 없는 착지는 스크롤·초점을 먹기 전에 빠져나간다.
 */
export function offersDoorbell(
  status: HostedAgentConnection["status"]
): boolean {
  return status !== "cleanup_pending" && status !== "disconnected";
}

/** 해제된 행의 장부(정리 확인·RevokedFacts)로 가는 문. 빈 액션 칸을 두지 않는다. */
export function offersRecord(
  status: HostedAgentConnection["status"]
): boolean {
  return status === "disconnected";
}

/** `lg`(min-width: 1024px) 에서만 3열 `credentials-row-grid`. */
const CREDENTIALS_ROW_WIDE_QUERY = "(min-width: 1024px)";

function subscribeCredentialsRowWide(onStoreChange: () => void): () => void {
  const mq = window.matchMedia(CREDENTIALS_ROW_WIDE_QUERY);
  mq.addEventListener("change", onStoreChange);
  return () => mq.removeEventListener("change", onStoreChange);
}

function credentialsRowWideSnapshot(): boolean {
  return window.matchMedia(CREDENTIALS_ROW_WIDE_QUERY).matches;
}

function credentialsRowWideServerSnapshot(): boolean {
  return false;
}

function useCredentialsRowWide(): boolean {
  return useSyncExternalStore(
    subscribeCredentialsRowWide,
    credentialsRowWideSnapshot,
    credentialsRowWideServerSnapshot
  );
}

function chipTone(tone: HostedChipTone): ChipTone {
  return tone === "neutral" ? "muted" : tone;
}

function ActivityFacts({ updatedAtMs }: { updatedAtMs: number }) {
  const formatMessage = useFormatMessage();
  const absolute = formatMoment(updatedAtMs);
  return (
    <dl className="min-w-0 shrink-0">
      <dt className="sr-only">{formatMessage("settings.agentCreds.lastActivity")}</dt>
      <dd className="text-meta text-ink-muted">
        <time
          dateTime={new Date(updatedAtMs).toISOString()}
          title={formatMessage("settings.agentCreds.lastActivityTitle", { time: absolute })}
          data-testid="agent-credentials-row-time"
          className="whitespace-nowrap"
        >
          {relativeLabel(formatMessage, updatedAtMs, Date.now())}
        </time>
      </dd>
    </dl>
  );
}

/** X-6 줄 머리: 에이전트 타일 · 이름 · 그 아래 덧말(`@핸들` · 코어 모형의 상태 덧말). */
function CredentialsRowName({
  member,
  name,
  sub,
  folds = false,
}: {
  member: RosterMember | null;
  name: string;
  sub: string;
  /** 좁은 한 칸 행: 이름 칸 하한(`--spacing-name-floor`)에서 사실 묶음이 접힌다. */
  folds?: boolean;
}) {
  return (
    <span
      className={folds ? "min-w-0 credentials-row-name-fold" : "min-w-0 flex-1"}
      data-testid="agent-credentials-row-name"
    >
      <span className="flex min-w-0 items-center gap-3">
        <span aria-hidden="true" className="flex shrink-0" data-testid="agent-credentials-row-tile">
          {member !== null ? (
            <MemberAvatar member={member} className="size-admin-tile" />
          ) : (
            <span className="flex size-admin-tile items-center justify-center rounded-agent-face bg-agent-soft text-meta font-bold text-agent">
              {avatarInitial(name)}
            </span>
          )}
        </span>
        <span className="flex min-w-0 flex-col">
          <TruncatingName
            name={name}
            className="block truncate text-body font-semibold text-ink"
            visualOnly
          />
          <span className="sr-only">{name}</span>
          {sub !== "" && (
            <span className="block truncate text-meta text-ink-muted" data-testid="agent-credentials-row-sub">
              {sub}
            </span>
          )}
        </span>
      </span>
    </span>
  );
}

export function AgentCredentialsSection({ offline }: { offline: boolean }) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const { directory } = useDirectory(workspaceId);
  const list = useQuery({ ...hostedListQuery(workspaceId), refetchInterval: HOSTED_LIST_REFRESH_MS });

  const [wizardOpen, setWizardOpen] = useState(false);
  const [launch, setLaunch] = useState<HostedWizardLaunch | null>(null);
  const [selectedConnectionId, setSelectedConnectionId] = useState<
    string | null
  >(null);
  const [landOn, setLandOn] = useState<HostedLedgerLanding | undefined>(
    undefined
  );
  const [landNonce, setLandNonce] = useState(0);
  const [wizardOpener, setWizardOpener] = useState<HTMLButtonElement | null>(
    null
  );
  const wide = useCredentialsRowWide();
  // 목록에서 연 주소 연결. 만들기 흐름(X-3 ~ X-5)이 그 연결의 지금 걸음에서 이어 간다.
  const [resume, setResume] = useState<HostedAgentConnection | null>(null);
  const [, setRedraw] = useState(0);
  // 목록에서 연 창이 닫힐 때 돌아갈 자리. 창이 읽은 결과로 줄이 「활성」이 되면 띄운 단추가 사라지니,
  // 그때는 그 연결 줄로 돌아간다(초점이 body로 떨어지지 않게, #7058).
  const listRef = useRef<HTMLUListElement>(null);
  const [resumeRowId, setResumeRowId] = useState<string | null>(null);
  const resumeRow = () =>
    [...(listRef.current?.querySelectorAll<HTMLElement>("[data-connection-id]") ?? [])].find((element) =>
      uuidEq(element.dataset.connectionId ?? "", resumeRowId ?? "")
    ) ?? null;
  const button = wizardOpener;
  const resumeOpener: DialogFocusTarget | null =
    button === null || resumeRowId === null
      ? button
      : {
          get isConnected() {
            return button.isConnected || resumeRow() !== null;
          },
          focus: (options) => (button.isConnected ? button : resumeRow())?.focus(options),
        };

  const rows = list.data ?? [];
  // 가장 가까운 동의 기한이 지나는 순간 칩 · 단추를 다시 그린다(타이머 하나).
  const nowMs = Date.now();
  const nextDeadline = Math.min(...rows.map((row) => hostedConnectionListRow(row, nowMs).deadline?.expiresAtMs ?? Infinity).filter((at) => at > nowMs));
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(() => setRedraw((count) => count + 1), nextDeadline - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);
  const selected = hostedRowByConnectionId(rows, selectedConnectionId);
  const selectedLabel =
    selected === null
      ? ""
      : memberNameParts(
          directory,
          selected.agentMemberId,
          HOSTED_AGENT_MISSING_NAME
        ).name;
  // 장부 제목의 상태 낱말도 목록 줄과 같은 코어 모형 값(사전 키)이다.
  const selectedHeading =
    selected === null
      ? ""
      : formatMessage("attachments.status.pairDot", {
          first: selectedLabel,
          second: formatMessage(hostedConnectionListRow(selected, nowMs).statusKey),
        });

  const openIssue = () => {
    setLaunch(null);
    setWizardOpen(true);
  };

  const openLedger = (
    row: HostedAgentConnection,
    action: CredentialsRowAction
  ) => {
    setSelectedConnectionId(row.id);
    setLandOn(ledgerLandingFor(action));
    setLandNonce((nonce) => nonce + 1);
  };

  const openRegenerate = (row: HostedAgentConnection) => {
    const member = memberFor(directory, row.agentMemberId);
    setSelectedConnectionId(row.id);
    setLaunch(
      regenerateLaunchFromMember({
        displayName: member?.displayName ?? "",
        handle: member?.handle ?? "",
        connectionId: row.id,
        presetId: hostedPresetIdForMember(member),
      })
    );
    setWizardOpen(true);
  };

  const writesLocked = offline;

  /**
   * 잠긴 컨트롤이 가리키는 사유 (#1542 규율 · design-review #1557 M · #1559).
   *
   * `aria-disabled` 로 tab order 에 남게 된 뒤로 그 침묵은 더 크게 들린다 —
   * 초점은 닿는데 왜 못 하는지는 컨트롤이 가리키는 문장에 있어야 한다.
   * 잠기지 않은 컨트롤에는 id 를 붙이지 않는다.
   */
  function lockReason(
    locked: boolean,
    noteId = CREDENTIALS_OFFLINE_NOTE_ID
  ): string | undefined {
    return writesLocked && locked ? noteId : undefined;
  }

  const issueButton = (testId: string) => (
    <Button
      type="button"
      size="sm"
      aria-disabled={writesLocked || undefined}
      aria-describedby={lockReason(writesLocked)}
      className={cn(writesLocked && "opacity-50")}
      onClick={(event) => {
        if (writesLocked) return;
        setWizardOpener(event.currentTarget);
        openIssue();
      }}
      data-testid={testId}
    >
      {formatMessage("settings.agentCreds.issueButton")}
    </Button>
  );

  const offlineReason = writesLocked && list.isSuccess && (
    <p
      id={CREDENTIALS_OFFLINE_NOTE_ID}
      className="break-keep text-meta text-ink-muted"
      data-testid="agent-credentials-offline"
    >
      <BlockedReason frame={CREDENTIALS_OFFLINE_REASON} />
    </p>
  );

  return (
    <div data-testid="agent-credentials-section">
      <SectionShell
        title={formatMessage("settings.agentCreds.title")}
        lines={[
          formatMessage("settings.agentCreds.introLine1"),
          formatMessage("settings.agentCreds.introLine2"),
        ]}
      >
        {list.isPending && (
          <div role="status" data-testid="agent-credentials-loading">
            <span className="sr-only">{formatMessage("settings.agentCreds.loading")}</span>
            <Skeleton ready={false} rows={3} className="p-0" />
          </div>
        )}

        {list.isError && isHostedOperatorDenied(list.error) && (
          <OperatorNotice
            who={formatMessage("settings.agentCreds.operatorOnlyWho")}
            contact={formatMessage("settings.agentCreds.operatorOnlyContact")}
          />
        )}

        {list.isError && !isHostedOperatorDenied(list.error) && (
          <InlineBanner
            message={hostedFailureMessage(formatMessage, "list", list.error)}
            actionLabel={formatMessage("settings.agentCreds.retry")}
            onAction={() => void list.refetch()}
            className="px-0"
            testId="agent-credentials-error"
          />
        )}

        {list.isSuccess && rows.length === 0 && (
          <div className="flex min-w-0 flex-col gap-2">
            <EmptyInvite
              headline={formatMessage("settings.agentCreds.emptyHeadline")}
              detail={formatMessage("settings.agentCreds.emptyDetail")}
              className="px-0"
              actions={issueButton("agent-credentials-issue")}
              testId="agent-credentials-empty"
            />
            {offlineReason}
          </div>
        )}

        {list.isSuccess && rows.length > 0 && (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {issueButton("agent-credentials-issue")}
            </div>
            {offlineReason}

            <ul
              ref={listRef}
              className="flex flex-col overflow-hidden rounded-md border border-line"
              data-testid="agent-credentials-list"
            >
              {rows.map((row) => {
                const fullName = memberNameParts(
                  directory,
                  row.agentMemberId,
                  HOSTED_AGENT_MISSING_NAME
                ).name;
                const selectedRow = uuidEq(
                  row.id,
                  selectedConnectionId ?? ""
                );
                const gate = regenerateGate(row);
                const rowOfflineId = `agent-credentials-offline-${row.id}`;
                const regenerateLocked = writesLocked && gate.allowed;
                // X-6: 방식 칩 · 상태 칩의 낱말과 색조는 코어 목록 줄 모형이 정한다.
                // 화면은 다시 판정하지 않는다(주소 연결의 동의 기한도 모형 몫).
                const listRow = hostedConnectionListRow(row, nowMs);
                const rowHandle = memberFor(directory, row.agentMemberId)?.handle;
                const rowMeta = listRow.metaKey ? formatMessage(listRow.metaKey) : "";
                const sub = rowHandle && rowMeta
                  ? formatMessage("attachments.status.pairDot", { first: `@${rowHandle}`, second: rowMeta })
                  : rowHandle ? `@${rowHandle}` : rowMeta;
                const chips = (
                  <>
                    <StatusWord tone={chipTone(listRow.methodTone)}>
                      {formatMessage(listRow.methodKey)}
                    </StatusWord>
                    <StatusWord tone={chipTone(listRow.statusTone)}>
                      {formatMessage(listRow.statusKey)}
                    </StatusWord>
                  </>
                );
                const facts = (
                  <div
                    className="flex shrink-0 flex-nowrap items-center gap-2"
                    data-credentials-facts=""
                  >
                    {chips}
                    <ActivityFacts updatedAtMs={row.updatedAtMs} />
                    <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                  </div>
                );
                // 주소 연결에는 다시 받을 값이 없다: 「재발급」 대신 만들기 흐름의 그 걸음으로 간다.
                const resumable = listRow.method === "address" && (listRow.status === "pairing_pending" || listRow.status === "detected" || listRow.status === "expired");
                const regenerateControl = listRow.method === "address" ? resumable && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={(event) => {
                      setWizardOpener(event.currentTarget);
                      setResumeRowId(row.id);
                      setResume(row);
                    }}
                    data-testid="agent-credentials-resume"
                  >
                    {formatMessage(listRow.status === "expired" ? "hostedAgents.oauthExpired.reconnect" : "hostedAgents.oauthSteps.wait")}
                  </Button>
                ) : gate.allowed && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-disabled={regenerateLocked || undefined}
                    aria-describedby={lockReason(
                      regenerateLocked,
                      rowOfflineId
                    )}
                    className={cn(regenerateLocked && "opacity-50")}
                    onClick={(event) => {
                      if (regenerateLocked) return;
                      setWizardOpener(event.currentTarget);
                      openRegenerate(row);
                    }}
                    data-testid="agent-credentials-regenerate"
                  >
                    {formatMessage("settings.agentCreds.regenerate")}
                  </Button>
                );
                const lockedReason = regenerateLocked && (
                  <p
                    id={rowOfflineId}
                    className={cn(
                      "min-w-0 break-keep text-meta text-ink-muted",
                      wide ? "col-span-full" : "basis-full"
                    )}
                  >
                    <BlockedReason frame={CREDENTIALS_OFFLINE_REASON} />
                  </p>
                );
                return (
                  <li
                    key={row.id}
                    tabIndex={-1}
                    aria-current={selectedRow ? "true" : undefined}
                    className={cn(
                      "min-w-0 border-b border-line last:border-b-0 ps-3 focus-visible:focus-ring",
                      selectedRow &&
                        "credentials-row-current bg-accent-soft"
                    )}
                    data-testid="agent-credentials-row"
                    data-connection-id={row.id}
                    data-selected={selectedRow ? "" : undefined}
                    data-layout={wide ? "grid" : "stack"}
                  >
                    <div
                      className={cn(
                        "min-w-0",
                        wide ? "credentials-row-grid" : "flex flex-col"
                      )}
                    >
                      {wide ? (
                        <>
                          <div
                            className="flex min-w-0 items-center overflow-hidden py-1"
                            data-testid="agent-credentials-row-body"
                          >
                            <CredentialsRowName member={memberFor(directory, row.agentMemberId) ?? null} name={fullName} sub={sub} />
                          </div>
                          {facts}
                        </>
                      ) : (
                        <div
                          className="flex min-w-0 flex-wrap items-center gap-x-2 overflow-hidden pr-2 py-1"
                          data-testid="agent-credentials-row-body"
                        >
                          {/* 이름 칸 하한 144(9rem). 상태·시각이 그 하한을
                              깎을 만큼 좁으면(AI 허브 안 600~700 폭) 사실 묶음이
                              이름 아래 둘째 줄로 접힌다 — 이름이 말줄임으로
                              먼저 사라지지 않는다. */}
                          <CredentialsRowName member={memberFor(directory, row.agentMemberId) ?? null} name={fullName} sub={sub} folds />
                          {facts}
                        </div>
                      )}
                      <div
                        className={
                          wide
                            ? "contents"
                            : "mx-1 flex min-w-0 flex-wrap items-center gap-1 border-t border-line/50 bg-surface px-1 py-1"
                        }
                        data-testid={
                          wide
                            ? undefined
                            : "agent-credentials-row-actions"
                        }
                      >
                        <div
                          className={
                            wide
                              ? "flex min-w-0 flex-wrap content-center items-center gap-1 border-s border-line bg-surface px-2 py-1"
                              : "contents"
                          }
                          data-testid={
                            wide
                              ? "agent-credentials-row-actions"
                              : undefined
                          }
                        >
                          {offersDisconnect(listRow.status) && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => openLedger(row, "disconnect")}
                              data-testid="agent-credentials-disconnect"
                            >
                              {formatMessage("settings.agentCreds.disconnect")}
                            </Button>
                          )}
                          {offersDoorbell(row.status) && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => openLedger(row, "doorbell")}
                              data-testid="agent-credentials-doorbell"
                            >
                              {formatMessage("settings.agentCreds.doorbellSettings")}
                            </Button>
                          )}
                          {offersRecord(row.status) && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => openLedger(row, "record")}
                              data-testid="agent-credentials-record"
                            >
                              {formatMessage("settings.agentCreds.viewRecord")}
                            </Button>
                          )}
                          {regenerateControl}
                        </div>
                        {lockedReason}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {selected !== null && (
          <HostedConnectionSection
            key={selected.id}
            agentMemberId={selected.agentMemberId}
            agentLabel={selectedLabel}
            title={selectedHeading}
            connectionId={selected.id}
            landOn={landOn}
            landNonce={landNonce}
            offline={offline}
          />
        )}
      </SectionShell>

      <HostedAgentWizard
        open={wizardOpen}
        onOpenChange={(open) => {
          setWizardOpen(open);
          if (!open) setLaunch(null);
        }}
        opener={wizardOpener}
        launch={launch}
        entry="settings"
      />
      <OauthConnectDialog
        open={resume !== null}
        onOpenChange={(open) => {
          if (!open) setResume(null);
        }}
        onCredential={() => {
          setResume(null);
          openIssue();
        }}
        opener={resumeOpener}
        resume={resume}
      />
    </div>
  );
}
