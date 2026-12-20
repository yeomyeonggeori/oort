import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { onlineManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { SecretInput } from "@/design/ui/secret-input";
import { useEscapeGuard } from "@/design/ui/escapeLayer";
import { cn } from "@/design/lib/cn";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useSubscriptionChannels } from "./useSubscriptionChannels";
import { channelLabel, useDirectory } from "@/features/workspace/useWorkspace";
import {
  EVENT_SUBSCRIPTION_KINDS,
  EVENT_SUBSCRIPTION_ROTATE_OVERLAP_SECONDS,
  OUTBOUND_EVENT_SCOPE_SUPPORTED,
  OUTBOUND_STAGE1_EVENT_KINDS,
  SUBSCRIPTION_FORMATS,
  canRedeliverDelivery,
  createEventSubscription,
  deleteEventSubscription,
  effectiveSubscriptionFormat,
  eventSubscriptionState,
  filterVisibleSubscriptions,
  formatDeliveryFailureClass,
  formatDeliveryFailureLine,
  formatDeliveryOutcome,
  formatDestinationError,
  formatDisabledReason,
  formatEventKindLabel,
  formatEventKindPayload,
  formatEventKindsLabel,
  formatFormatDetail,
  formatFormatLabel,
  formatSubscriptionError,
  formatSubscriptionStatus,
  hasBodyEgress,
  isBodyIncludedForKind,
  isBodyOptionalKind,
  isChannelScopedSubscription,
  isSelectableSubscriptionChannel,
  listEventSubscriptionDeliveries,
  listEventSubscriptions,
  maskSubscriptionDestination,
  nextSelectedChannelIds,
  normalizeDestination,
  redeliverEventSubscriptionDelivery,
  rotateEventSubscriptionSecret,
  sealedProviderOfUrl,
  setEventSubscriptionEnabled,
  testEventSubscription,
  type CreatedEventSubscription,
  type EventSubscription,
  type EventSubscriptionDelivery,
  type EventSubscriptionFormat,
  type EventSubscriptionScope,
  type EventSubscriptionTestResult,
  type OutboundStage1EventKind,
  type SelectableChannel,
} from "@momo/core/features/settings/eventSubscriptions";
import { formatDay, isOperatorDenied } from "@momo/core/features/settings/model";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import { WireShapeError } from "@momo/core/lib/wire";
import {
  ChoiceRadios,
  ConfirmButton,
  CopyButton,
  Field,
  KeyValueRows,
  OperatorNotice,
  SectionShell,
  StatusChip,
  Subsection,
} from "./SettingsFields";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 설정 > 밖으로 보내는 알림 (ADR-0233 D2~D9 · #7470).
//
// Controls what workspace or channel events oort pushes OUT to an external
// HTTPS address (`oort` signed JSON, `slack`, or `discord`), plus one-time
// signing secret reveal/rotation (24h overlap), test ping, and metadata-only
// recent 50 deliveries with 7-day failed redelivery.
// =============================================================================

type RowIssue = { id: string; message: string };

interface IssuedSecret {
  subscriptionId: string;
  url: string;
  eventKinds: readonly string[];
  secret: string;
  signatureVersion: string;
  algorithm: string;
  from: "create" | "rotate";
  isChannelScoped: boolean;
  listRefAtIssue: readonly EventSubscription[] | undefined;
  previousSecretExpiresAtMs?: number;
}

interface SectionProps {
  workspaceId: string;
  memberId?: string;
  offline: boolean;
  extendedScopeSupported?: boolean;
}

export function EventSubscriptionSection(props: SectionProps) {
  const { workspaceId } = props;
  const [revision, setRevision] = useState(0);
  const subscriptions = useGuardedCachedQuery({
    queryKey: ["settings", "event-subscriptions", workspaceId],
    queryFn: () => listEventSubscriptions(workspaceId),
    retry: false,
    onDenied: () => setRevision((value) => value + 1),
  });
  // Drop one-time secrets and any late create callbacks with the old form.
  return (
    <SubscriptionPanel
      key={`${workspaceId}:${revision}`}
      {...props}
      subscriptions={subscriptions}
    />
  );
}

function SubscriptionPanel({
  workspaceId,
  memberId,
  offline,
  extendedScopeSupported = OUTBOUND_EVENT_SCOPE_SUPPORTED,
  subscriptions,
}: SectionProps & {
  subscriptions: ReturnType<typeof useGuardedCachedQuery<EventSubscription[]>>;
}) {
  const formatMessage = useFormatMessage();
  const lines = [
    formatMessage("settings.eventSub.introLine1"),
    formatMessage(
      extendedScopeSupported
        ? "outboundNotifications.intro.scope"
        : "outboundNotifications.scope.workspaceOnlyServerNote"
    ),
  ];
  const client = useQueryClient();
  const queryKey = ["settings", "event-subscriptions", workspaceId];
  const channelsQuery = useSubscriptionChannels(workspaceId, offline);
  const { directory } = useDirectory(workspaceId);

  const channelsConfirmed =
    channelsQuery.isSuccess &&
    !channelsQuery.isError &&
    !channelsQuery.isFetching &&
    !channelsQuery.isPaused &&
    Array.isArray(channelsQuery.data);

  const allChannels = useMemo<SelectableChannel[]>(
    () =>
      channelsConfirmed
        ? (channelsQuery.data as SelectableChannel[]).filter(
            (c) => Boolean(c.workspaceId) && uuidEq(c.workspaceId!, workspaceId)
          )
        : [],
    [channelsConfirmed, channelsQuery.data, workspaceId]
  );

  const selectableChannels = useMemo(
    () => allChannels.filter((c) => isSelectableSubscriptionChannel(c, memberId, workspaceId)),
    [allChannels, memberId, workspaceId]
  );

  const channelNameById = useMemo(() => {
    const map = new Map<string, { label: string; kind: "public" | "private" }>();
    for (const ch of selectableChannels) {
      map.set(ch.id.toLowerCase(), {
        label: `#${channelLabel(formatMessage, ch as Parameters<typeof channelLabel>[1], directory, memberId ?? "")}`,
        kind: ch.kind === "private" ? "private" : "public",
      });
    }
    return map;
  }, [selectableChannels, formatMessage, directory, memberId]);

  const [issued, setIssued] = useState<IssuedSecret | null>(null);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);
  const [rowIssue, setRowIssue] = useState<RowIssue | null>(null);
  const [removed, setRemoved] = useState("");
  const [testResults, setTestResults] = useState<Record<string, EventSubscriptionTestResult>>({});
  const offlineReasonId = useId();
  const busyReasonId = useId();

  const mountedRef = useRef(true);
  const accessEpochRef = useRef(0);
  const createResetRef = useRef<(() => void) | null>(null);
  const listDataRef = useRef<readonly EventSubscription[] | undefined>(subscriptions.data);
  listDataRef.current = subscriptions.data;

  const accessLost =
    subscriptions.isError &&
    (isOperatorDenied(subscriptions.error) ||
      (subscriptions.error instanceof ApiError && subscriptions.error.status === 401));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      accessEpochRef.current += 1;
      setIssued(null);
    };
  }, []);

  const issuedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!issued || !issuedRef.current) return;
    issuedRef.current.focus({ preventScroll: true });
    issuedRef.current.scrollIntoView?.({ block: "nearest" });
  }, [issued]);

  useEscapeGuard(issued !== null);

  const listRef = useRef<HTMLUListElement | null>(null);
  const createUrlRef = useRef<HTMLInputElement | null>(null);
  const landing = useRef<string | null>(null);
  useEffect(() => {
    const target = landing.current;
    if (target === null) return;
    landing.current = null;
    if (target === "") {
      createUrlRef.current?.focus({ preventScroll: true });
      return;
    }
    const escapedTarget =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(target)
        : target.replace(/["\\]/g, "\\$&");
    listRef.current
      ?.querySelector<HTMLElement>(
        `[data-row-id="${escapedTarget}"] [data-testid="event-subscription-toggle"]`
      )
      ?.focus({ preventScroll: true });
  }, [subscriptions.data]);

  const invalidate = () => void client.invalidateQueries({ queryKey });

  function requireAccess(subscription: EventSubscription) {
    if (!isChannelScopedSubscription(subscription)) return;
    const channels = channelsQuery.currentChannels();
    if (
      !mountedRef.current || !channels ||
      !filterVisibleSubscriptions([subscription], channels, true, memberId).length
    ) throw new WireShapeError();
  }

  const toggle = useMutation({
    mutationFn: (input: { subscription: EventSubscription; enabled: boolean }) => {
      requireAccess(input.subscription);
      return setEventSubscriptionEnabled(
        workspaceId,
        input.subscription.id,
        input.enabled
      );
    },
    onMutate: () => {
      setRowIssue(null);
      setRemoved("");
    },
    onSuccess: invalidate,
    onError: (error, input) =>
      setRowIssue({
        id: input.subscription.id,
        message: formatSubscriptionError(
          formatMessage,
          input.enabled ? "enable" : "disable",
          error
        ),
      }),
  });

  const remove = useMutation({
    mutationFn: (subscription: EventSubscription) => {
      requireAccess(subscription);
      return deleteEventSubscription(workspaceId, subscription.id);
    },
    onMutate: () => {
      setRowIssue(null);
      setRemoved("");
    },
    onSuccess: (_deleted, subscription) => {
      setIssued((current) =>
        current?.subscriptionId === subscription.id ? null : current
      );
      setRemoved(
        formatMessage("settings.eventSub.deletedAnnouncement", {
          subject: rowSubject(formatMessage, subscription),
        })
      );
      const visible = filterVisibleSubscriptions(
        subscriptions.data ?? [],
        allChannels,
        channelsConfirmed,
        memberId
      );
      const gone = visible.findIndex((row) => row.id === subscription.id);
      const next = visible[gone + 1] ?? visible[gone - 1];
      landing.current = next?.id ?? "";
      invalidate();
    },
    onError: (error, subscription) =>
      setRowIssue({
        id: subscription.id,
        message: formatSubscriptionError(formatMessage, "delete", error),
      }),
  });

  const testSend = useMutation({
    mutationFn: (subscription: EventSubscription) => {
      requireAccess(subscription);
      return testEventSubscription(workspaceId, subscription.id);
    },
    onMutate: () => {
      setRowIssue(null);
    },
    onSuccess: (result, subscription) => {
      setTestResults((prev) => ({ ...prev, [subscription.id]: result }));
      void client.invalidateQueries({
        queryKey: ["settings", "event-subscription-deliveries", workspaceId, subscription.id],
      });
    },
    onError: (error, subscription) =>
      setRowIssue({
        id: subscription.id,
        message: formatSubscriptionError(formatMessage, "test", error),
      }),
  });

  const rotate = useMutation({
    mutationFn: async (subscription: EventSubscription): Promise<{ subscriptionId: string }> => {
      requireAccess(subscription);
      const epoch = accessEpochRef.current;
      const rotated = await rotateEventSubscriptionSecret(
        workspaceId,
        subscription.id,
        EVENT_SUBSCRIPTION_ROTATE_OVERLAP_SECONDS
      );
      if (mountedRef.current && accessEpochRef.current === epoch) {
        setIssued({
          subscriptionId: subscription.id,
          url: maskSubscriptionDestination(
            subscription.url,
            effectiveSubscriptionFormat(subscription),
            subscription.urlMasked
          ),
          eventKinds: subscription.eventKinds,
          secret: rotated.secret,
          signatureVersion: rotated.signatureVersion,
          algorithm: rotated.algorithm,
          from: "rotate",
          isChannelScoped: isChannelScopedSubscription(subscription),
          listRefAtIssue: listDataRef.current,
          previousSecretExpiresAtMs: rotated.previousSecretExpiresAtMs,
        });
        setCreatedNotice(null);
      }
      // Never store signing material in TanStack Query's MutationCache.
      return { subscriptionId: subscription.id };
    },
    onMutate: () => {
      setRowIssue(null);
      setIssued(null);
    },
    onError: (error, subscription) =>
      setRowIssue({
        id: subscription.id,
        message: formatSubscriptionError(formatMessage, "rotate", error),
      }),
  });

  const rotateResetRef = useRef(rotate.reset);
  rotateResetRef.current = rotate.reset;

  useEffect(() => {
    accessEpochRef.current += 1;
    setIssued(null);
    setCreatedNotice(null);
    rotateResetRef.current();
    createResetRef.current?.();
  }, [workspaceId, memberId, accessLost]);

  const hasChannelScopedRows = useMemo(
    () => (subscriptions.data ?? []).some(isChannelScopedSubscription),
    [subscriptions.data]
  );

  const rows = useMemo(
    () =>
      filterVisibleSubscriptions(
        subscriptions.data ?? [],
        allChannels,
        channelsConfirmed,
        memberId
      ),
    [subscriptions.data, allChannels, channelsConfirmed, memberId]
  );

  useEffect(() => {
    if (!issued) return;
    if (accessLost) {
      setIssued(null);
      return;
    }
    if (issued.isChannelScoped && !channelsConfirmed) {
      setIssued(null);
      return;
    }
    if (issued.from === "rotate") {
      if (
        subscriptions.isSuccess &&
        !rows.some((row) => uuidEq(row.id, issued.subscriptionId))
      ) {
        setIssued(null);
      }
      return;
    }
    if (
      subscriptions.isSuccess &&
      !subscriptions.isFetching &&
      subscriptions.data !== issued.listRefAtIssue &&
      !rows.some((row) => uuidEq(row.id, issued.subscriptionId))
    ) {
      setIssued(null);
    }
  }, [
    issued,
    rows,
    subscriptions.data,
    subscriptions.isSuccess,
    subscriptions.isFetching,
    accessLost,
    channelsConfirmed,
  ]);

  if (subscriptions.isError && isOperatorDenied(subscriptions.error)) {
    return (
      <SectionShell title={formatMessage("settings.eventSub.title")} lines={lines}>
        <OperatorNotice
          who={formatMessage("settings.eventSub.operatorOnlyWho")}
          contact={formatMessage("settings.eventSub.operatorOnlyContact")}
        />
      </SectionShell>
    );
  }

  const busy =
    toggle.isPending ||
    remove.isPending ||
    testSend.isPending ||
    rotate.isPending;
  const removingId = remove.isPending ? (remove.variables?.id ?? null) : null;
  const togglingId = toggle.isPending
    ? (toggle.variables?.subscription.id ?? null)
    : null;
  const testingId = testSend.isPending ? (testSend.variables?.id ?? null) : null;
  const rotatingId = rotate.isPending ? (rotate.variables?.id ?? null) : null;

  const waitingForChannelVerification =
    subscriptions.isSuccess &&
    hasChannelScopedRows &&
    (channelsQuery.isPending || channelsQuery.isFetching || channelsQuery.isPaused);
  const channelVerificationFailed =
    subscriptions.isSuccess &&
    hasChannelScopedRows &&
    !channelsQuery.isFetching &&
    !channelsQuery.isPaused &&
    channelsQuery.isError;

  return (
    <SectionShell title={formatMessage("settings.eventSub.title")} lines={lines}>
      {subscriptions.isPending || (waitingForChannelVerification && rows.length === 0) ? (
        <Skeleton ready={false} rows={3} />
      ) : subscriptions.isError ? (
        <InlineBanner
          message={formatSubscriptionError(formatMessage, "load", subscriptions.error)}
          actionLabel={formatMessage("common.action.reload")}
          onAction={() => void subscriptions.refetch()}
          testId="event-subscription-error"
        />
      ) : rows.length === 0 && !channelVerificationFailed ? (
        <EmptyInvite
          headline={formatMessage("settings.eventSub.emptyHeadline")}
          detail={formatMessage("settings.eventSub.emptyDetail")}
          className="px-0"
          testId="event-subscription-empty"
        />
      ) : rows.length > 0 ? (
        <ul
          ref={listRef}
          className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line"
          data-testid="event-subscription-list"
        >
          {rows.map((subscription, index) => (
            <SubscriptionRow
              key={subscription.id}
              workspaceId={workspaceId}
              subscription={subscription}
              channelNameById={channelNameById}
              requireAccess={() => requireAccess(subscription)}
              offline={offline}
              busy={busy}
              removing={removingId === subscription.id}
              toggling={togglingId === subscription.id}
              testing={testingId === subscription.id}
              rotating={rotatingId === subscription.id}
              testResult={testResults[subscription.id] ?? null}
              offlineReasonId={offlineReasonId}
              busyReasonId={busyReasonId}
              writesLockReason={index === 0}
              issue={rowIssue?.id === subscription.id ? rowIssue.message : null}
              onToggle={(enabled) => toggle.mutate({ subscription, enabled })}
              onDelete={() => remove.mutate(subscription)}
              onTest={() => testSend.mutate(subscription)}
              onRotate={() => rotate.mutate(subscription)}
            />
          ))}
        </ul>
      ) : null}

      {channelVerificationFailed && (
        <InlineBanner
          message={formatMessage("outboundNotifications.scope.channelsLoadError")}
          actionLabel={formatMessage("common.action.reload")}
          onAction={() => void channelsQuery.refetch()}
          testId="event-subscription-channels-error"
        />
      )}

      <p
        className="sr-only"
        role="status"
        data-testid="event-subscription-removed"
      >
        {removed}
      </p>

      {createdNotice && (
        <p
          className="break-keep rounded-md border border-ok bg-surface-raised p-3 text-meta text-ink"
          role="status"
          data-testid="event-subscription-created-notice"
        >
          {createdNotice}
        </p>
      )}

      <Subsection title={formatMessage("settings.eventSub.createSubsectionTitle")}>
        <CreateForm
          key={JSON.stringify([workspaceId, memberId, extendedScopeSupported])}
          currentChannels={channelsQuery.currentChannels}
          memberId={memberId}
          workspaceId={workspaceId}
          offline={offline}
          extendedScopeSupported={extendedScopeSupported}
          channelsConfirmed={channelsConfirmed}
          selectableChannels={selectableChannels}
          channelNameById={channelNameById}
          urlRef={createUrlRef}
          currentSessionEpoch={() => accessEpochRef.current}
          isCurrentSession={(epoch) =>
            mountedRef.current && accessEpochRef.current === epoch
          }
          registerReset={(resetFn) => {
            createResetRef.current = resetFn;
          }}
          onCreateAttempt={() => {
            setCreatedNotice(null);
            setRowIssue(null);
          }}
          onReloadList={() => void subscriptions.refetch()}
          onCreated={(created) => {
            setRowIssue(null);
            const fmt = effectiveSubscriptionFormat(created.eventSubscription);
            if (fmt === "oort" && created.secret && created.signatureVersion && created.algorithm) {
              setCreatedNotice(null);
              setIssued({
                subscriptionId: created.eventSubscription.id,
                url: maskSubscriptionDestination(
                  created.eventSubscription.url,
                  fmt,
                  created.eventSubscription.urlMasked
                ),
                eventKinds: created.eventSubscription.eventKinds,
                secret: created.secret,
                signatureVersion: created.signatureVersion,
                algorithm: created.algorithm,
                from: "create",
                isChannelScoped: isChannelScopedSubscription(created.eventSubscription),
                listRefAtIssue: listDataRef.current,
              });
            } else {
              setIssued(null);
              setCreatedNotice(
                formatMessage("outboundNotifications.format.unsignedCreatedAnnouncement", {
                  format: formatFormatLabel(formatMessage, fmt),
                })
              );
            }
            invalidate();
          }}
        />
      </Subsection>

      {issued && (
        <OneTimeSecret
          focusRef={issuedRef}
          issued={issued}
          onDismiss={() => {
            setIssued(null);
            rotate.reset();
            createResetRef.current?.();
          }}
        />
      )}
    </SectionShell>
  );
}

// --- 목록 --------------------------------------------------------------------

const OFFLINE_ROW_REASON: BlockedFrame = "stopOrDelete";

function rowSubject(
  formatMessage: ReturnType<typeof useFormatMessage>,
  subscription: EventSubscription
): string {
  const fmt = effectiveSubscriptionFormat(subscription);
  const displayUrl = maskSubscriptionDestination(
    subscription.url,
    fmt,
    subscription.urlMasked
  );
  return `${formatEventKindsLabel(formatMessage, subscription.eventKinds)} ${displayUrl}`;
}

function SubscriptionRow({
  workspaceId,
  subscription,
  channelNameById,
  requireAccess,
  offline,
  busy,
  removing,
  toggling,
  testing,
  rotating,
  testResult,
  offlineReasonId,
  busyReasonId,
  writesLockReason,
  issue,
  onToggle,
  onDelete,
  onTest,
  onRotate,
}: {
  workspaceId: string;
  subscription: EventSubscription;
  channelNameById: Map<string, { label: string; kind: "public" | "private" }>;
  requireAccess: () => void;
  offline: boolean;
  busy: boolean;
  removing: boolean;
  toggling: boolean;
  testing: boolean;
  rotating: boolean;
  testResult: EventSubscriptionTestResult | null;
  offlineReasonId: string;
  busyReasonId: string;
  writesLockReason: boolean;
  issue: string | null;
  onToggle: (enabled: boolean) => void;
  onDelete: () => void;
  onTest: () => void;
  onRotate: () => void;
}) {
  const formatMessage = useFormatMessage();
  const format = effectiveSubscriptionFormat(subscription);
  const displayUrl = maskSubscriptionDestination(
    subscription.url,
    format,
    subscription.urlMasked
  );
  const status = formatSubscriptionStatus(formatMessage, subscription);
  const state = eventSubscriptionState(subscription);
  const reason = formatDisabledReason(formatMessage, subscription);
  const failures = formatDeliveryFailureLine(
    formatMessage,
    subscription.deliveryFailureCount
  );
  const subject = rowSubject(formatMessage, subscription);
  const bodyEgress = hasBodyEgress(subscription);
  const [confirming, setConfirming] = useState(false);
  const [showDeliveries, setShowDeliveries] = useState(false);

  function lockReason(mine: boolean): string | undefined {
    if (offline) return offlineReasonId;
    return busy && !mine ? busyReasonId : undefined;
  }

  const toggleLocked = offline || confirming || (busy && !toggling);
  const testLocked = offline || confirming || (busy && !testing);
  const toggleText = toggling
    ? subscription.enabled
      ? formatMessage("outboundNotifications.action.pausing")
      : formatMessage("outboundNotifications.action.resuming")
    : subscription.enabled
      ? formatMessage("outboundNotifications.action.pause")
      : formatMessage("outboundNotifications.action.resume");

  const scopeBadge = useMemo(() => {
    if (subscription.scope !== "channels" || !subscription.channelIds?.length) {
      return formatMessage("outboundNotifications.scope.workspaceBadge");
    }
    const labels = subscription.channelIds
      .map((id) => channelNameById.get(id.toLowerCase())?.label)
      .filter((label): label is string => Boolean(label));
    const isPrivate =
      subscription.channelKind === "private" ||
      subscription.channelIds.some(
        (id) => channelNameById.get(id.toLowerCase())?.kind === "private"
      );
    if (isPrivate) {
      return formatMessage("outboundNotifications.scope.privateChannelBadge", {
        channel: labels[0] ?? "",
      });
    }
    return formatMessage("outboundNotifications.scope.channelsBadge", {
      channels: labels.join(", "),
    });
  }, [subscription.scope, subscription.channelIds, subscription.channelKind, channelNameById, formatMessage]);

  return (
    <li
      className="flex min-w-0 flex-col gap-2 border-b border-line p-3 last:border-b-0"
      data-testid="event-subscription-row"
      data-row-id={subscription.id}
      data-state={state}
      data-format={format}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 break-keep text-body font-medium text-ink">
          {formatEventKindsLabel(formatMessage, subscription.eventKinds)}
        </span>
        <StatusChip tone={status.tone}>{status.label}</StatusChip>
        <StatusChip tone="muted">{formatFormatLabel(formatMessage, format)}</StatusChip>
        <StatusChip tone="muted">{scopeBadge}</StatusChip>
        {bodyEgress && (
          <span data-testid="event-subscription-row-body-badge">
            <StatusChip tone="warn">
              {formatMessage("outboundNotifications.body.badge")}
            </StatusChip>
          </span>
        )}
        <span className="text-meta text-ink-muted" data-numeric>
          {formatMessage("settings.eventSub.createdOn", {
            date: formatDay(subscription.createdAtMs),
          })}
        </span>
      </div>

      <p
        className="min-w-0 break-all font-mono text-meta text-ink-muted"
        data-testid="event-subscription-url"
      >
        {displayUrl}
      </p>

      {(failures || reason) && (
        <div
          className="flex min-w-0 flex-col gap-px"
          data-testid="event-subscription-reason"
        >
          {failures && (
            <p className="text-meta text-ink-muted" data-numeric>
              {failures}
            </p>
          )}
          {reason && (
            <p
              className={cn(
                "min-w-0 break-keep text-meta",
                state === "needs_review" ? "text-danger" : "text-ink-muted"
              )}
            >
              {reason}
            </p>
          )}
        </div>
      )}

      {testResult && (
        <p
          className="min-w-0 break-keep rounded bg-surface-raised px-2 py-1 text-meta text-ink"
          role="status"
          data-testid="event-subscription-test-result"
          data-numeric
        >
          {testResult.completed
            ? formatMessage("outboundNotifications.test.result", {
                outcome: formatDeliveryOutcome(formatMessage, testResult.delivery.outcome),
                status:
                  testResult.delivery.httpStatus !== undefined
                    ? formatMessage("outboundNotifications.test.httpStatus", {
                        code: String(testResult.delivery.httpStatus),
                      })
                    : formatMessage("outboundNotifications.test.noStatus"),
                duration:
                  testResult.delivery.durationMs !== undefined
                    ? formatMessage("outboundNotifications.test.durationMs", {
                        ms: String(testResult.delivery.durationMs),
                      })
                    : formatMessage("outboundNotifications.test.noDuration"),
              })
            : formatMessage("outboundNotifications.test.pending")}
        </p>
      )}

      {format !== "oort" && (
        <p
          className="min-w-0 break-keep text-meta text-ink-muted"
          data-testid="event-subscription-unsigned-note"
        >
          {formatMessage("outboundNotifications.format.noTestNote", {
            format: formatFormatLabel(formatMessage, format),
          })}
        </p>
      )}

      {issue && (
        <p className="break-keep text-meta text-danger" role="alert">
          {issue}
        </p>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-disabled={toggleLocked || undefined}
          aria-busy={toggling || undefined}
          aria-label={formatMessage("settings.eventSub.rowActionAria", {
            subject,
            action: toggleText,
          })}
          aria-describedby={lockReason(toggling)}
          className={cn(toggleLocked && "opacity-50")}
          onClick={() => {
            if (toggleLocked || toggling) return;
            onToggle(!subscription.enabled);
          }}
          data-testid="event-subscription-toggle"
        >
          {toggleText}
        </Button>

        {format === "oort" && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={testLocked || undefined}
            aria-busy={testing || undefined}
            aria-label={formatMessage("settings.eventSub.rowActionAria", {
              subject,
              action: testing
                ? formatMessage("outboundNotifications.action.testing")
                : formatMessage("outboundNotifications.action.test"),
            })}
            aria-describedby={lockReason(testing)}
            className={cn(testLocked && "opacity-50")}
            onClick={() => {
              if (testLocked || testing) return;
              onTest();
            }}
            data-testid="event-subscription-test"
          >
            {testing
              ? formatMessage("outboundNotifications.action.testing")
              : formatMessage("outboundNotifications.action.test")}
          </Button>
        )}

        {format === "oort" && (
          <ConfirmButton
            label={formatMessage("outboundNotifications.action.rotate")}
            subject={subject}
            describedBy={lockReason(rotating)}
            question={formatMessage("outboundNotifications.action.rotateQuestion")}
            confirmLabel={formatMessage("outboundNotifications.action.rotateConfirm")}
            disabled={offline || (busy && !rotating)}
            busy={rotating}
            busyLabel={formatMessage("outboundNotifications.action.rotating")}
            onConfirm={onRotate}
            onAskingChange={setConfirming}
            testId="event-subscription-rotate"
          />
        )}

        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={showDeliveries}
          aria-label={formatMessage("settings.eventSub.rowActionAria", {
            subject,
            action: showDeliveries
              ? formatMessage("outboundNotifications.action.hideDeliveries")
              : formatMessage("outboundNotifications.action.deliveries"),
          })}
          onClick={() => setShowDeliveries((open) => !open)}
          data-testid="event-subscription-deliveries-toggle"
        >
          {showDeliveries
            ? formatMessage("outboundNotifications.action.hideDeliveries")
            : formatMessage("outboundNotifications.action.deliveries")}
        </Button>

        <ConfirmButton
          label={formatMessage("settings.eventSub.deleteAction")}
          subject={subject}
          describedBy={lockReason(removing)}
          question={formatMessage("settings.eventSub.deleteConfirmQuestion")}
          confirmLabel={formatMessage("settings.eventSub.deleteConfirmLabel")}
          disabled={offline || (busy && !removing)}
          busy={removing}
          busyLabel={formatMessage("settings.eventSub.deleting")}
          onConfirm={onDelete}
          onAskingChange={setConfirming}
          testId="event-subscription-delete"
        />

        {offline && writesLockReason && (
          <span
            id={offlineReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="event-subscription-row-offline"
          >
            <BlockedReason frame={OFFLINE_ROW_REASON} />
          </span>
        )}
        {!offline && busy && writesLockReason && (
          <span
            id={busyReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="event-subscription-row-busy"
          >
            {formatMessage("settings.eventSub.busyRowReason")}
          </span>
        )}
      </div>

      {showDeliveries && (
        <DeliveryLogPanel
          workspaceId={workspaceId}
          subscriptionId={subscription.id}
          subscriptionEnabled={subscription.enabled}
          channelScoped={isChannelScopedSubscription(subscription)}
          requireAccess={requireAccess}
          offline={offline}
        />
      )}
    </li>
  );
}

// --- 전달 기록 (최근 50건 · 본문 0건 · 7일 이내 실패 재전달) -------------------

function DeliveryLogPanel({
  workspaceId,
  subscriptionId,
  subscriptionEnabled,
  channelScoped,
  requireAccess,
  offline,
}: {
  workspaceId: string;
  subscriptionId: string;
  subscriptionEnabled: boolean;
  channelScoped: boolean;
  requireAccess: () => void;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const queryKey = [
    "settings",
    "event-subscription-deliveries",
    workspaceId,
    subscriptionId,
  ];
  const deliveries = useGuardedCachedQuery({
    queryKey,
    queryFn: () => {
      requireAccess();
      return listEventSubscriptionDeliveries(workspaceId, subscriptionId);
    },
    // Scoped panels close on disconnect. Never enqueue their reads for
    // automatic replay, even if an invalidation races with unmount.
    ...(channelScoped && {
      networkMode: "always" as const,
      refetchOnReconnect: false,
      refetchOnMount: "always" as const,
    }),
    retry: false,
  });
  const [redeliverNotice, setRedeliverNotice] = useState<string | null>(null);
  const [redeliverError, setRedeliverError] = useState<string | null>(null);

  const redeliver = useMutation({
    mutationFn: (deliveryId: string) => {
      requireAccess();
      return redeliverEventSubscriptionDelivery(workspaceId, subscriptionId, deliveryId);
    },
    onMutate: () => {
      setRedeliverError(null);
      setRedeliverNotice(null);
    },
    onSuccess: () => {
      setRedeliverNotice(
        formatMessage("outboundNotifications.deliveries.redeliveredAnnouncement")
      );
      void client.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      setRedeliverError(formatSubscriptionError(formatMessage, "redeliver", error));
    },
  });

  const redeliveringId = redeliver.isPending ? (redeliver.variables ?? null) : null;
  const rows: EventSubscriptionDelivery[] = deliveries.data ?? [];

  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-surface-raised p-3"
      data-testid="event-subscription-deliveries-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="text-meta font-medium text-ink">
          {formatMessage("outboundNotifications.deliveries.title")}
        </span>
      </div>
      <p className="break-keep text-meta text-ink-muted">
        {formatMessage("outboundNotifications.deliveries.noBodyNote")}
      </p>
      {!subscriptionEnabled && (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="event-subscription-redeliver-disabled-note"
        >
          {formatMessage("outboundNotifications.deliveries.disabledRedeliverNote")}
        </p>
      )}

      {redeliverNotice && (
        <p
          className="break-keep text-meta text-ok"
          role="status"
          data-testid="event-subscription-redeliver-notice"
        >
          {redeliverNotice}
        </p>
      )}
      {redeliverError && (
        <p className="break-keep text-meta text-danger" role="alert">
          {redeliverError}
        </p>
      )}

      {deliveries.isPending ? (
        <Skeleton ready={false} rows={2} />
      ) : deliveries.isError ? (
        <InlineBanner
          message={formatSubscriptionError(
            formatMessage,
            "deliveries",
            deliveries.error
          )}
          actionLabel={formatMessage("common.action.reload")}
          onAction={() => void deliveries.refetch()}
          testId="event-subscription-deliveries-error"
        />
      ) : rows.length === 0 ? (
        <p
          className="text-meta text-ink-muted"
          data-testid="event-subscription-deliveries-empty"
        >
          {formatMessage("outboundNotifications.deliveries.empty")}
        </p>
      ) : (
        <ul
          className="flex min-w-0 flex-col divide-y divide-line"
          data-testid="event-subscription-deliveries-list"
        >
          {rows.map((item) => {
            const eligible = canRedeliverDelivery(item, { subscriptionEnabled });
            const isRedelivering = redeliveringId === item.id;
            const redeliverLocked = offline || (redeliver.isPending && !isRedelivering);
            const outcomeTone =
              item.outcome === "delivered"
                ? "ok"
                : item.outcome === "failed"
                  ? "danger"
                  : item.outcome === "retrying"
                    ? "warn"
                    : "muted";
            return (
              <li
                key={item.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                data-testid="event-subscription-delivery-row"
                data-delivery-id={item.id}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-meta">
                  <StatusChip tone={outcomeTone}>
                    {formatDeliveryOutcome(formatMessage, item.outcome)}
                  </StatusChip>
                  <span className="font-medium text-ink">
                    {formatEventKindLabel(formatMessage, item.eventKind)}
                  </span>
                  {item.test && (
                    <StatusChip tone="muted">
                      {formatMessage("outboundNotifications.deliveries.testTag")}
                    </StatusChip>
                  )}
                  {item.redeliveryOf && (
                    <StatusChip tone="muted">
                      {formatMessage("outboundNotifications.deliveries.redeliveryTag")}
                    </StatusChip>
                  )}
                  {item.httpStatus !== undefined && (
                    <span className="font-mono text-ink-muted" data-numeric>
                      {formatMessage("outboundNotifications.test.httpStatus", {
                        code: String(item.httpStatus),
                      })}
                    </span>
                  )}
                  {item.durationMs !== undefined && (
                    <span className="font-mono text-ink-muted" data-numeric>
                      {formatMessage("outboundNotifications.test.durationMs", {
                        ms: String(item.durationMs),
                      })}
                    </span>
                  )}
                  <span className="text-ink-muted" data-numeric>
                    {formatMessage("outboundNotifications.deliveries.attempts", {
                      count: String(item.attempts),
                    })}
                  </span>
                  {item.failureClass && (
                    <span className="text-danger">
                      {formatDeliveryFailureClass(formatMessage, item.failureClass)}
                    </span>
                  )}
                  <span className="text-ink-muted" data-numeric>
                    {formatDay(item.createdAtMs)}
                  </span>
                </div>

                {eligible && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-disabled={redeliverLocked || undefined}
                    aria-busy={isRedelivering || undefined}
                    className={cn(redeliverLocked && "opacity-50")}
                    onClick={() => {
                      if (redeliverLocked || isRedelivering) return;
                      redeliver.mutate(item.id);
                    }}
                    data-testid="event-subscription-redeliver"
                  >
                    {isRedelivering
                      ? formatMessage("outboundNotifications.action.redelivering")
                      : formatMessage("outboundNotifications.action.redeliver")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// --- 만들기 ------------------------------------------------------------------

function CreateForm({
  currentChannels,
  memberId,
  workspaceId,
  offline,
  extendedScopeSupported,
  channelsConfirmed,
  selectableChannels,
  channelNameById,
  urlRef,
  currentSessionEpoch,
  isCurrentSession,
  registerReset,
  onCreateAttempt,
  onReloadList,
  onCreated,
}: {
  workspaceId: string;
  offline: boolean;
  memberId?: string;
  currentChannels: () => readonly SelectableChannel[] | undefined;
  extendedScopeSupported: boolean;
  channelsConfirmed: boolean;
  selectableChannels: readonly SelectableChannel[];
  channelNameById: Map<string, { label: string; kind: "public" | "private" }>;
  urlRef: React.RefObject<HTMLInputElement>;
  currentSessionEpoch: () => number;
  isCurrentSession: (epoch: number) => boolean;
  registerReset: (resetFn: () => void) => void;
  onCreateAttempt: () => void;
  onReloadList: () => void;
  onCreated: (created: CreatedEventSubscription) => void;
}) {
  const formatMessage = useFormatMessage();
  const urlFieldId = useId();
  const kindsId = useId();
  const scopeId = useId();
  const bodyToggleId = useId();
  const offlineReasonId = useId();

  const [scope, setScope] = useState<EventSubscriptionScope>("workspace");
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [format, setFormat] = useState<EventSubscriptionFormat>("oort");
  // Keep the draft in an unnamed password control only. A controlled
  // value would also serialize the bearer URL into the DOM value attribute.
  const [urlError, setUrlError] = useState<string | null>(null);
  const [rejectedSealedProvider, setRejectedSealedProvider] = useState<
    "slack" | "discord" | null
  >(null);
  const [kinds, setKinds] = useState<OutboundStage1EventKind[]>([]);
  const [includeBody, setIncludeBody] = useState(false);
  const [bodyNoticeShown, setBodyNoticeShown] = useState(false);
  const [attempted, setAttempted] = useState(false);

  const offeredKinds: readonly OutboundStage1EventKind[] = extendedScopeSupported
    ? OUTBOUND_STAGE1_EVENT_KINDS
    : EVENT_SUBSCRIPTION_KINDS;

  const effectiveScope: EventSubscriptionScope = extendedScopeSupported
    ? scope
    : "workspace";

  const selectableChannelIdSet = useMemo(
    () => new Set(selectableChannels.map((c) => c.id.toLowerCase())),
    [selectableChannels]
  );

  const missingSelectedChannel = useMemo(
    () =>
      effectiveScope === "channels" &&
      selectedChannelIds.some(
        (id) => !channelsConfirmed || !selectableChannelIdSet.has(id.toLowerCase())
      ),
    [effectiveScope, selectedChannelIds, channelsConfirmed, selectableChannelIdSet]
  );

  const selectedPrivateChannel = useMemo(() => {
    if (effectiveScope !== "channels" || !channelsConfirmed) return null;
    for (const id of selectedChannelIds) {
      const ch = selectableChannels.find((c) => uuidEq(c.id, id));
      if (ch && ch.kind === "private") return ch;
    }
    return null;
  }, [effectiveScope, channelsConfirmed, selectedChannelIds, selectableChannels]);

  const hasOptionalBodyKindSelected = useMemo(
    () =>
      extendedScopeSupported &&
      format === "oort" &&
      kinds.some((kind) => isBodyOptionalKind(kind)),
    [extendedScopeSupported, format, kinds]
  );

  const create = useMutation({
    // A submit must never resume later with a different draft.
    networkMode: "always",
    mutationFn: async (): Promise<{
      subscriptionId: string;
      format: EventSubscriptionFormat;
    }> => {
      if (effectiveScope === "channels") {
        const channels = currentChannels();
        if (
          !channelsConfirmed || !channels || selectedChannelIds.length === 0 ||
          selectedChannelIds.some((id) => !channels.some((channel) =>
            uuidEq(id, channel.id) && isSelectableSubscriptionChannel(channel, memberId, workspaceId)
          ))
        ) throw new WireShapeError();
      }
      if (kinds.some((kind) => !offeredKinds.includes(kind))) throw new WireShapeError();
      const input = urlRef.current;
      if (!input || rejectedSealedProvider || !onlineManager.isOnline()) throw new WireShapeError();
      const url = input.value;
      if (format !== "oort") input.value = "";
      const epoch = currentSessionEpoch();
      const created = await createEventSubscription(workspaceId, {
        url,
        eventKinds: kinds,
        format,
        scope: effectiveScope === "channels" ? "channels" : undefined,
        channelIds: effectiveScope === "channels" ? selectedChannelIds : undefined,
        includeBody: hasOptionalBodyKindSelected && includeBody ? true : undefined,
      });
      if (isCurrentSession(epoch)) {
        input.value = "";
        setUrlError(null);
        setRejectedSealedProvider(null);
        setKinds([]);
        setSelectedChannelIds([]);
        setScope("workspace");
        setFormat("oort");
        setIncludeBody(false);
        setBodyNoticeShown(false);
        setAttempted(false);
        onCreated(created);
      }
      // Never store signing material or plaintext bearer URLs in MutationCache.
      return {
        subscriptionId: created.eventSubscription.id,
        format: effectiveSubscriptionFormat(created.eventSubscription),
      };
    },
    onMutate: () => {
      onCreateAttempt();
    },
    onError: () => {
      onCreateAttempt();
    },
  });

  useEffect(() => {
    registerReset(create.reset);
  }, [registerReset, create.reset]);

  const urlProblem =
    rejectedSealedProvider === "slack"
      ? formatMessage("outboundNotifications.url.useSlackFormat")
      : rejectedSealedProvider === "discord"
        ? formatMessage("outboundNotifications.url.useDiscordFormat")
        : urlError;
  const noKinds = kinds.length === 0;
  const noChannelsSelected =
    effectiveScope === "channels" && selectedChannelIds.length === 0;
  const channelsUnavailable =
    effectiveScope === "channels" && (!channelsConfirmed || missingSelectedChannel);
  const createFailure = create.isError
    ? formatSubscriptionError(formatMessage, "create", create.error)
    : null;
  const unverifiedCreate =
    create.isError && create.error instanceof WireShapeError;

  function rejectMismatchedUrl(input: HTMLInputElement, value = input.value): boolean {
    const detected = sealedProviderOfUrl(value);
    // The next edit may be only a token, with no provider left to detect.
    // Stay locked through further input, pasted fragments and history edits.
    if (detected && detected !== format) setRejectedSealedProvider(detected);
    else if (!rejectedSealedProvider) return false;
    input.value = "";
    setUrlError(null);
    setAttempted(true);
    return true;
  }

  function resetDestination() {
    if (urlRef.current) urlRef.current.value = "";
    setUrlError(null);
    setRejectedSealedProvider(null);
    setAttempted(false);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (offline || create.isPending) return;
    if (!onlineManager.isOnline()) return;
    onCreateAttempt();
    setAttempted(true);
    const input = urlRef.current;
    if (!input || rejectMismatchedUrl(input)) return;
    setUrlError(formatDestinationError(formatMessage, input.value, format));
    if (
      !normalizeDestination(input.value, format) ||
      noKinds ||
      noChannelsSelected ||
      channelsUnavailable
    ) return;
    create.mutate();
  }

  function toggleKind(kind: OutboundStage1EventKind, on: boolean) {
    setKinds((current) =>
      on
        ? [...current, kind]
        : current.filter((existing) => existing !== kind)
    );
  }

  const destinationPlaceholder =
    format === "slack"
      ? formatMessage("outboundNotifications.format.slackPlaceholder")
      : format === "discord"
        ? formatMessage("outboundNotifications.format.discordPlaceholder")
        : formatMessage("settings.eventSub.destinationPlaceholder");

  const destinationHint =
    format === "slack"
      ? formatMessage("outboundNotifications.format.slackHint")
      : format === "discord"
        ? formatMessage("outboundNotifications.format.discordHint")
        : formatMessage("settings.eventSub.destinationHint");

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={submit}
      data-testid="event-subscription-create-form"
    >
      {extendedScopeSupported ? (
        <ChoiceRadios
          legend={formatMessage("outboundNotifications.scope.label")}
          name="scope"
          value={scope}
          onChange={(next) => {
            const parsed: EventSubscriptionScope = next === "channels" ? "channels" : "workspace";
            setScope(parsed);
            if (parsed === "workspace") {
              setSelectedChannelIds([]);
            }
          }}
          choices={[
            {
              id: "workspace",
              label: formatMessage("outboundNotifications.scope.workspace"),
              detail: formatMessage("outboundNotifications.scope.workspaceDetail"),
            },
            {
              id: "channels",
              label: formatMessage("outboundNotifications.scope.channels"),
              detail: formatMessage("outboundNotifications.scope.channelsDetail"),
            },
          ]}
          busy={create.isPending}
          testId="event-subscription-scope"
        />
      ) : (
        <p
          className="break-keep rounded-md border border-line bg-surface-raised p-2 text-meta text-ink-muted"
          data-testid="event-subscription-workspace-only-note"
        >
          {formatMessage("outboundNotifications.scope.workspaceOnlyServerNote")}
        </p>
      )}

      {effectiveScope === "channels" && (
        <fieldset
          className="flex min-w-0 flex-col gap-2"
          disabled={create.isPending}
          data-testid="event-subscription-channel-picker"
        >
          <legend className="pb-1 text-meta text-ink-muted">
            {formatMessage("outboundNotifications.scope.channelListLabel")}
          </legend>
          {selectableChannels.length === 0 ? (
            <p className="break-keep text-meta text-ink-muted">
              {formatMessage("outboundNotifications.scope.noEligibleChannels")}
            </p>
          ) : (
            <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line">
              {selectableChannels.map((ch) => {
                const id = `${scopeId}-ch-${ch.id}`;
                const checked = selectedChannelIds.includes(ch.id);
                const meta = channelNameById.get(ch.id.toLowerCase());
                const isPrivate = ch.kind === "private";
                return (
                  <label
                    key={ch.id}
                    htmlFor={id}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-center justify-between gap-2 border-b border-line p-2 last:border-b-0",
                      checked
                        ? "bg-accent-soft active:bg-surface-pressed"
                        : "hover:bg-surface-hover active:bg-surface-pressed"
                    )}
                    data-testid="event-subscription-channel-option"
                    data-channel-kind={ch.kind}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        id={id}
                        name="channelIds"
                        value={ch.id}
                        checked={checked}
                        onChange={() =>
                          setSelectedChannelIds((current) =>
                            nextSelectedChannelIds(
                              current.filter((cid) =>
                                selectableChannelIdSet.has(cid.toLowerCase())
                              ),
                              ch,
                              selectableChannels
                            )
                          )
                        }
                        className="accent-accent focus-visible:focus-ring"
                      />
                      <span className="min-w-0 break-all text-body text-ink">
                        {meta?.label ?? `#${ch.name ?? ch.id}`}
                      </span>
                    </span>
                    <StatusChip tone={isPrivate ? "warn" : "muted"}>
                      {isPrivate
                        ? formatMessage("outboundNotifications.scope.privateTag")
                        : formatMessage("outboundNotifications.scope.publicTag")}
                    </StatusChip>
                  </label>
                );
              })}
            </div>
          )}
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("outboundNotifications.scope.privateSingleNote")}{" "}
            {formatMessage("outboundNotifications.scope.dmExcludedNote")}
          </p>
          {selectedPrivateChannel && (
            <p
              className="break-keep rounded-md border border-warn bg-surface-raised p-2 text-meta text-ink"
              role="status"
              data-testid="event-subscription-private-preview"
            >
              {formatMessage("outboundNotifications.scope.privatePreviewNotice")}
            </p>
          )}
          {missingSelectedChannel && (
            <p
              className="text-meta text-danger"
              role="alert"
              data-testid="event-subscription-channel-unavailable-error"
            >
              {formatMessage("outboundNotifications.scope.channelUnavailableError")}
            </p>
          )}
          {attempted && noChannelsSelected && (
            <p className="text-meta text-danger" role="alert">
              {formatMessage("outboundNotifications.scope.channelRequiredError")}
            </p>
          )}
        </fieldset>
      )}

      <ChoiceRadios
        legend={formatMessage("outboundNotifications.format.label")}
        name="format"
        value={format}
        onChange={(next) => {
          if (
            (next === "oort" || next === "slack" || next === "discord") &&
            next !== format
          ) {
            setFormat(next);
            resetDestination();
            if (next !== "oort") {
              setIncludeBody(false);
              setBodyNoticeShown(false);
            }
            create.reset();
          }
        }}
        choices={SUBSCRIPTION_FORMATS.map((fmt) => ({
          id: fmt,
          label: formatFormatLabel(formatMessage, fmt),
          detail: fmt === "oort" && !extendedScopeSupported
            ? formatMessage("settings.eventSub.secretOnceHint")
            : formatFormatDetail(formatMessage, fmt),
        }))}
        busy={create.isPending}
        testId="event-subscription-format"
      />

      <Field
        label={formatMessage("settings.eventSub.destinationLabel")}
        htmlFor={urlFieldId}
        hint={destinationHint}
        error={attempted ? urlProblem : null}
      >
        <SecretInput
          key={format}
          ref={urlRef}
          id={urlFieldId}
          revealable={false}
          inputMode="url"
          autoComplete="new-password"
          readOnly={create.isPending || rejectedSealedProvider !== null}
          spellCheck={false}
          placeholder={destinationPlaceholder}
          onPaste={(event) => {
            if (rejectMismatchedUrl(event.currentTarget, event.clipboardData.getData("text/plain"))) {
              event.preventDefault();
            }
          }}
          onChange={(event) => {
            const input = event.currentTarget;
            const edit = (event.nativeEvent as InputEvent).inputType;
            if (edit === "historyUndo" || edit === "historyRedo") input.value = "";
            if (!rejectMismatchedUrl(input)) {
              setUrlError(formatDestinationError(formatMessage, input.value, format));
            }
          }}
          className="font-mono"
          data-testid="event-subscription-url-input"
        />
      </Field>
      {rejectedSealedProvider && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="self-start"
          onClick={() => {
            resetDestination();
            urlRef.current?.focus();
          }}
          data-testid="event-subscription-url-reset"
        >
          {formatMessage("common.action.retry")}
        </Button>
      )}

      <fieldset
        className="flex min-w-0 flex-col gap-1"
        disabled={create.isPending}
        aria-describedby={`${kindsId}-hint`}
        data-testid="event-subscription-kinds"
      >
        <legend className="pb-1 text-meta text-ink-muted">
          {formatMessage("settings.eventSub.eventsLabel")}
        </legend>
        <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line">
          {offeredKinds.map((kind) => {
            const id = `${kindsId}-${kind}`;
            const checked = kinds.includes(kind);
            const payload = formatEventKindPayload(formatMessage, kind, includeBody, format);
            const sendsBody = isBodyIncludedForKind(kind, includeBody, format);
            return (
              <label
                key={kind}
                htmlFor={id}
                data-testid={`event-subscription-kind-${kind}`}
                data-sends-body={sendsBody ? "true" : "false"}
                className={cn(
                  "flex min-w-0 cursor-pointer items-start gap-2 border-b border-line p-2 last:border-b-0",
                  checked
                    ? "bg-accent-soft active:bg-surface-pressed"
                    : "hover:bg-surface-hover active:bg-surface-pressed",
                  sendsBody && "border-l-2 border-l-warn"
                )}
              >
                <input
                  type="checkbox"
                  id={id}
                  name="eventKinds"
                  value={kind}
                  checked={checked}
                  aria-labelledby={`${id}-name`}
                  aria-describedby={`${id}-content ${id}-ids`}
                  onChange={(event) => toggleKind(kind, event.target.checked)}
                  className="mt-1 accent-accent focus-visible:focus-ring"
                />
                <span className="flex min-w-0 flex-col gap-px">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span id={`${id}-name`} className="text-body text-ink">
                      {formatEventKindLabel(formatMessage, kind)}
                    </span>
                    {sendsBody && (
                      <span data-testid="event-subscription-body-badge">
                        <StatusChip tone="warn">
                          {formatMessage("outboundNotifications.body.badge")}
                        </StatusChip>
                      </span>
                    )}
                  </span>
                  <span
                    id={`${id}-content`}
                    className="break-keep text-meta text-ink-muted"
                  >
                    {payload.content}
                  </span>
                  <span
                    id={`${id}-ids`}
                    className="break-keep text-meta text-ink-muted"
                  >
                    {payload.identifiers}
                  </span>
                </span>
              </label>
            );
          })}
        </div>

        {hasOptionalBodyKindSelected && (
          <div className="mt-2 flex min-w-0 flex-col gap-1 rounded-md border border-line p-2">
            <label
              htmlFor={bodyToggleId}
              className="flex min-w-0 cursor-pointer items-start gap-2 rounded p-1 hover:bg-surface-hover active:bg-surface-pressed"
            >
              <input
                type="checkbox"
                id={bodyToggleId}
                checked={includeBody}
                onChange={(event) => {
                  const next = event.target.checked;
                  setIncludeBody(next);
                  if (next) setBodyNoticeShown(true);
                }}
                className="mt-1 accent-accent focus-visible:focus-ring"
                data-testid="event-subscription-include-body"
              />
              <span className="flex min-w-0 flex-col gap-px">
                <span className="text-body text-ink">
                  {formatMessage("outboundNotifications.body.toggleLabel")}
                </span>
                <span className="break-keep text-meta text-ink-muted">
                  {formatMessage("outboundNotifications.body.toggleHint")}
                </span>
              </span>
            </label>
            {includeBody && bodyNoticeShown && (
              <p
                className="break-keep rounded bg-surface-raised p-2 text-meta text-warn"
                role="status"
                data-testid="event-subscription-body-notice"
              >
                {formatMessage("outboundNotifications.body.enableNotice")}
              </p>
            )}
          </div>
        )}

        <p id={`${kindsId}-hint`} className="break-keep text-meta text-ink-muted">
          {formatMessage("settings.eventSub.eventsHint")}
        </p>
        {attempted && noKinds && (
          <p className="text-meta text-danger" role="alert">
            {formatMessage("settings.eventSub.eventsRequiredError")}
          </p>
        )}
      </fieldset>

      {create.isError && (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <p
            className="break-keep text-meta text-danger"
            role="alert"
            data-testid="event-subscription-create-error"
          >
            {createFailure}
          </p>
          {unverifiedCreate && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onReloadList}
              data-testid="event-subscription-create-reload"
            >
              {formatMessage("settings.eventSub.reloadListAction")}
            </Button>
          )}
        </div>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          aria-disabled={offline || undefined}
          aria-busy={create.isPending || undefined}
          aria-describedby={offline ? offlineReasonId : undefined}
          className={cn(offline && "opacity-50")}
          data-testid="event-subscription-create"
        >
          {create.isPending
            ? formatMessage("common.state.creating")
            : formatMessage("settings.eventSub.createAction")}
        </Button>
        {!offline && extendedScopeSupported && format === "oort" && (
          <span className="break-keep text-meta text-ink-muted">
            {formatMessage("settings.eventSub.secretOnceHint")}
          </span>
        )}
        <span
          id={offlineReasonId}
          className="break-keep text-meta text-ink-muted"
          role="status"
          data-testid="event-subscription-create-offline"
        >
          {offline ? <BlockedReason frame="createThing" /> : ""}
        </span>
      </div>
    </form>
  );
}

// --- 서명 비밀 (1회 — 생성 · 회전 공통) --------------------------------------

function OneTimeSecret({
  focusRef,
  issued,
  onDismiss,
}: {
  focusRef: React.Ref<HTMLDivElement>;
  issued: IssuedSecret;
  onDismiss: () => void;
}) {
  const formatMessage = useFormatMessage();
  const rows = [
    {
      key: formatMessage("settings.eventSub.signingSecretLabel"),
      value: issued.secret,
      numeric: true,
    },
    {
      key: formatMessage("settings.eventSub.destinationLabel"),
      value: issued.url,
      numeric: true,
    },
    {
      key: formatMessage("settings.eventSub.eventsLabel"),
      value: formatEventKindsLabel(formatMessage, issued.eventKinds),
      prose: true,
    },
    {
      key: formatMessage("settings.eventSub.signatureMethodLabel"),
      value: formatMessage("settings.eventSub.signatureMethodValue", {
        algorithm: issued.algorithm,
        version: issued.signatureVersion,
      }),
      numeric: true,
    },
    ...(issued.from === "rotate" && issued.previousSecretExpiresAtMs !== undefined
      ? [
          {
            key: formatMessage("outboundNotifications.secret.overlapUntil"),
            value: formatDay(issued.previousSecretExpiresAtMs),
            numeric: true,
          },
        ]
      : []),
  ];

  return (
    <div
      ref={focusRef}
      tabIndex={-1}
      role="status"
      className="flex min-w-0 flex-col gap-3 rounded-md border border-ok bg-surface-raised p-4 focus-visible:focus-ring"
      data-testid="event-subscription-secret"
    >
      <p className="break-keep text-body text-ink">
        {issued.from === "rotate"
          ? formatMessage("outboundNotifications.secret.rotatedLead")
          : formatMessage("settings.eventSub.secretCreatedLead")}
      </p>

      <KeyValueRows rows={rows} />

      <div className="flex flex-wrap items-center gap-2">
        <CopyButton
          value={issued.secret}
          label={formatMessage("settings.eventSub.copySecretAction")}
          subject={issued.url}
          testId="event-subscription-copy-secret"
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={formatMessage("settings.eventSub.dismissSecretAria")}
          onClick={onDismiss}
          data-testid="event-subscription-secret-dismiss"
        >
          {formatMessage("common.action.close")}
        </Button>
      </div>

      <p className="break-keep text-meta text-ink-muted">
        {issued.from === "rotate"
          ? formatMessage("outboundNotifications.secret.overlapNote")
          : formatMessage("settings.eventSub.secretFooterNote")}
      </p>
    </div>
  );
}
