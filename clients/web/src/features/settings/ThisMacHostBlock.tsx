import { useEffect, useId, useRef, useState } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { Input } from "@/design/ui/input";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { desktopWorkHost } from "@/lib/tauri";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { rowOf } from "@momo/core/lib/accountSet";
import { fetchWorkSessions } from "@momo/core/lib/api";
import { assertOwnOrigin, bindCredential } from "@momo/core/lib/requestBinding";
import {
  resolveServerBaseUrl,
  revokeWorkHost,
  type WorkHost,
} from "@momo/core/features/settings/api";
import { relativeSince } from "@momo/core/features/settings/model";
import {
  countActiveRemoteSessionsOnHost,
  thisMacErrorMessage,
  thisMacState,
  unallowedFoundAdapters,
  workHostOwnership,
  type LocalWorkHostStatus,
  type LocalWorkHostToolsSynced,
  type ThisMacState,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { ConfirmButton, Field, StatusChip } from "./SettingsFields";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";
import { BlockedReason } from "@/features/common/BlockedReason";
import { THIS_MAC_QUERY_KEY } from "./deviceKeysShared";

// =============================================================================
// 이 맥 (ADR-0188 D2 · R1, #2778): the desktop's own door to becoming a work
// host. Always drawn in the desktop shell, whatever the registry says (planner
// decision on #2778): with zero hosts this block IS the way to the first one.
//
// 설정 > 기기의 카드다 (#3578 S4). 이 맥을 호스트로 등록할 때 소유자는 나(`scope:"member"`)
// 이므로 개인이다. ADR-0198 T3(AI 허브 「내 도구」 카드)가 이것을 합쳐 가면 이 블록을
// 그 카드로 옮긴다: 새 표면을 따로 만들지 않는다.
//
// Two sources, one state (`thisMacState`, core): the shell's `work_host_status`
// (is momo-workd here, registered as which host, running, heartbeat) and the
// server's registry (online, revoked). 「등록됐지만 오프라인」 and 「아직 없음」
// are different states with different sentences and different actions.
// =============================================================================

/** The shell answers from local files and one socket call; cheap to poll. */
const LOCAL_POLL_MS = 15_000;

function useErrorText() {
  const format = useFormatMessage();
  return (error: unknown) => thisMacErrorMessage(String(error), format);
}

/**
 * The account on screen as a work-host command names it, bound to the
 * registration the block was drawn for (code r3 High 5, #6176): the shell
 * refuses the command if that registration was replaced since.
 */
function claimFor(hostId: string | undefined): WorkHostAccount | null {
  const claim = currentAccountClaim();
  if (!claim) return null;
  return hostId ? { ...claim, hostId } : claim;
}

export function ThisMacHostBlock({
  workspaceId,
  hosts,
  offline,
}: {
  workspaceId: string;
  hosts: UseQueryResult<WorkHost[], unknown>;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const title = formatMessage("settings.macHost.title");
  const description = formatMessage("settings.macHost.description");
  const client = useQueryClient();
  const local = useQuery({
    queryKey: THIS_MAC_QUERY_KEY,
    queryFn: async () => {
      const status = await desktopWorkHost.status();
      if (!status) throw "unsupported_platform";
      return status;
    },
    retry: false,
    staleTime: 0,
    refetchInterval: LOCAL_POLL_MS,
  });

  const settle = async (status: LocalWorkHostStatus) => {
    client.setQueryData(THIS_MAC_QUERY_KEY, status);
    await Promise.all([
      client.invalidateQueries({ queryKey: ["settings", "work-hosts", workspaceId] }),
      client.invalidateQueries({ queryKey: ["work-hosts", workspaceId] }),
    ]);
  };

  if (local.isPending) {
    return (
      <SettingsSection title={title} description={description} testId="this-mac-card">
        <CardBody>
          <Skeleton ready={false} rows={2} />
        </CardBody>
      </SettingsSection>
    );
  }
  if (local.isError) {
    return (
      <SettingsSection title={title} description={description} testId="this-mac-card">
        <CardBody>
          <InlineBanner
            message={formatMessage("settings.macHost.loadError")}
            actionLabel={formatMessage("settings.macHost.loadErrorAction")}
            onAction={() => void local.refetch()}
            separator={false}
            className="px-0"
            testId="this-mac-error"
          />
        </CardBody>
      </SettingsSection>
    );
  }

  // Registered by another account on this device (ADR-0227 마3-23, #6176): the
  // shell takes no command from this one, so the block says whose it is and
  // offers none. Registered by an account no longer on this device: any
  // account may clear the registration, and only that. With one sign-in that
  // registered this Mac, neither draws.
  const accounts = (getAccountLedger()?.rows ?? [])
    .map((line) => accountClaimOf(line.slot))
    .filter((account): account is WorkHostAccount => account !== null);
  const ownership = workHostOwnership(local.data, currentAccountClaim(), accounts);
  // The shell could not read this Mac's registration or its owner record
  // (code r3 High 6): no account is its owner, nothing registers over it, and
  // clearing it is the way on.
  if (ownership.kind === "unreadable") {
    return (
      <SettingsSection title={title} description={description} testId="this-mac-card">
        <div className="flex min-w-0 flex-col divide-y divide-line" data-testid="this-mac" data-this-mac-state="unreadable">
          <UnreadableForget settle={settle} hostId={local.data.registered?.hostId} />
        </div>
      </SettingsSection>
    );
  }
  if (ownership.kind === "other") {
    return (
      <SettingsSection title={title} description={description} testId="this-mac-card">
        <div className="flex min-w-0 flex-col divide-y divide-line" data-testid="this-mac" data-this-mac-state="other_account">
          <OtherAccount slot={ownership.slot} />
        </div>
      </SettingsSection>
    );
  }

  const state = thisMacState(
    local.data,
    hosts.data,
    workspaceId,
    resolveServerBaseUrl()
  );
  const row = local.data.registered
    ? hosts.data?.find(
        (host) => host.id.toLowerCase() === local.data.registered?.hostId.toLowerCase()
      )
    : undefined;

  return (
    <SettingsSection title={title} description={description} testId="this-mac-card">
      {/* 카드의 자식 사이에 선이 서므로(`settings-card`), 한 겹 감싼 이 상자가 같은 선을
          행 사이에 이어 준다. 상태는 이 상자의 속성이 말한다. */}
      <div
        className="flex min-w-0 flex-col divide-y divide-line"
        data-testid="this-mac"
        data-this-mac-state={state.kind}
      >
        <ThisMacBody
          state={state}
          local={local.data}
          row={row}
          workspaceId={workspaceId}
          offline={offline}
          orphan={ownership.kind === "orphan"}
          recheck={() => void local.refetch()}
          settle={settle}
        />
      </div>
    </SettingsSection>
  );
}

/** Whose work host this Mac is, when it is another account's (ADR-0227 마3-23). */
function OtherAccount({ slot }: { slot: number | null }) {
  const formatMessage = useFormatMessage();
  const row = slot === null ? null : rowOf(getAccountLedger(), slot);
  const account =
    row?.workspaceName ?? row?.displayName ?? formatMessage("settings.thisMac.otherAccountFallback");
  return (
    <div data-testid="this-mac-other-account">
      <SettingsRow
        keep
        label={
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span>{formatMessage("settings.thisMac.otherAccountHeadline")}</span>
            <StatusChip tone="muted">{formatMessage("settings.thisMac.otherAccountChip", { account })}</StatusChip>
          </span>
        }
        description={formatMessage("settings.thisMac.otherAccountDetail")}
      />
    </div>
  );
}

function RecheckButton({ recheck }: { recheck: () => void }) {
  const formatMessage = useFormatMessage();
  return (
    <Button variant="secondary" size="sm" onClick={recheck} data-testid="this-mac-recheck">
      {formatMessage("settings.macHost.recheck")}
    </Button>
  );
}

function ThisMacBody({
  state,
  local,
  row,
  workspaceId,
  offline,
  orphan,
  recheck,
  settle,
}: {
  state: ThisMacState;
  local: LocalWorkHostStatus;
  row: WorkHost | undefined;
  workspaceId: string;
  offline: boolean;
  /** The registering account is not on this device: clearing is all it offers (ADR-0227 마3-23). */
  orphan: boolean;
  recheck: () => void;
  settle: (status: LocalWorkHostStatus) => Promise<void>;
}) {
  const formatMessage = useFormatMessage();
  switch (state.kind) {
    case "no_sidecar":
      return (
        <EmptyInvite
          className="px-4"
          headline={formatMessage("settings.macHost.noSidecarHeadline")}
          detail={formatMessage("settings.macHost.noSidecarDetail")}
          actions={<RecheckButton recheck={recheck} />}
          testId="this-mac-no-sidecar"
        />
      );
    case "unreadable":
      return <UnreadableForget settle={settle} hostId={local.registered?.hostId} />;
    case "not_registered":
      return state.ready ? (
        <RegisterForm
          local={local}
          workspaceId={workspaceId}
          offline={offline}
          settle={settle}
        />
      ) : (
        // Same header grammar as the ready form (headline, muted chip): one
        // state, one look, whether or not an adapter was found (#2778 DR M-4).
        <>
          <NotRegisteredRow />
          <div className="flex min-w-0 flex-col items-start gap-2 p-4" data-testid="this-mac-no-adapter">
            <p className="break-keep text-meta text-ink-muted">
              {formatMessage("settings.macHost.noAdapterDetail")}
            </p>
            <RecheckButton recheck={recheck} />
          </div>
        </>
      );
    case "elsewhere":
      return (
        <ForgetOnly
          headline={formatMessage("settings.macHost.elsewhereHeadline")}
          chip={formatMessage("settings.macHost.elsewhereChip")}
          detail={formatMessage("settings.macHost.elsewhereDetail")}
          settle={settle}
          orphan={orphan}
          hostId={local.registered?.hostId}
          testId="this-mac-elsewhere"
        />
      );
    case "revoked":
      return (
        <ForgetOnly
          headline={formatMessage("settings.macHost.revokedHeadline")}
          chip={formatMessage("settings.macHost.revokedChip")}
          detail={formatMessage("settings.macHost.revokedDetail")}
          settle={settle}
          orphan={orphan}
          hostId={local.registered?.hostId}
          testId="this-mac-revoked"
        />
      );
    case "offline":
    case "online":
      // Registered here by an account no longer on this device (ADR-0227 마3-23):
      // the shell runs nothing for this account but clearing the registration.
      if (orphan) return <OrphanForget settle={settle} hostId={local.registered?.hostId} />;
      return (
        <Registered
          state={state}
          local={local}
          row={row}
          workspaceId={workspaceId}
          offline={offline}
          settle={settle}
        />
      );
  }
}

function NotRegisteredRow() {
  const formatMessage = useFormatMessage();
  return (
    <SettingsRow
      keep
      label={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span>{formatMessage("settings.macHost.notRegisteredHeadline")}</span>
          <StatusChip tone="muted">{formatMessage("settings.macHost.notRegisteredChip")}</StatusChip>
        </span>
      }
    />
  );
}

function adapterSummary(local: LocalWorkHostStatus, noneLabel: string): string {
  const found = local.adapters.filter((adapter) => adapter.found).map((adapter) => adapter.key);
  return found.length > 0 ? found.join(", ") : noneLabel;
}

function allowedToolsSummary(
  local: LocalWorkHostStatus,
  noneLabel: string,
  unknownLabel: string
): string {
  if (!Array.isArray(local.allowedTools)) return unknownLabel;
  return local.allowedTools.length > 0 ? local.allowedTools.join(", ") : noneLabel;
}

/** 도구와 작업 폴더: 등록 전은 찾은 도구를 보이고, 등록 후는 허용 도구와 필요할 때만 「다시 맞추기」를 보인다(#7704). */
function LocalFacts({
  local,
  registered = false,
  workspaceId,
  hostId,
  onSynced,
}: {
  local: LocalWorkHostStatus;
  registered?: boolean;
  workspaceId?: string;
  hostId?: string;
  onSynced?: (synced: LocalWorkHostToolsSynced) => Promise<void>;
}) {
  const formatMessage = useFormatMessage();
  const errorText = useErrorText();
  const [checkingSessions, setCheckingSessions] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<
    { kind: "running"; count: number } | { kind: "unknown" } | null
  >(null);
  const [syncedNotice, setSyncedNotice] = useState(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const syncTools = useMutation({
    mutationFn: () => desktopWorkHost.syncTools(claimFor(hostId)),
    onSuccess: async (result) => {
      setPendingConfirm(null);
      setSyncedNotice(true);
      await onSynced?.(result);
    },
    onError: () => {
      setPendingConfirm(null);
    },
  });

  const missingTools = registered ? unallowedFoundAdapters(local) : [];
  const showResync = registered && missingTools.length > 0;
  const busy = checkingSessions || syncTools.isPending;

  const cancelConfirm = () => {
    setPendingConfirm(null);
    queueMicrotask(() => triggerRef.current?.focus());
  };

  useEscapeLayer(pendingConfirm !== null, cancelConfirm);

  useEffect(() => {
    if (pendingConfirm !== null) {
      confirmRef.current?.focus();
    }
  }, [pendingConfirm]);

  const startResync = async () => {
    if (busy) return;
    if (pendingConfirm !== null) {
      confirmRef.current?.focus();
      return;
    }
    setSyncedNotice(false);
    syncTools.reset();
    if (local.running && workspaceId && hostId) {
      setCheckingSessions(true);
      try {
        const sessions = await fetchWorkSessions(workspaceId, true);
        const activeCount = countActiveRemoteSessionsOnHost(sessions, hostId);
        if (activeCount > 0) {
          setPendingConfirm({ kind: "running", count: activeCount });
          return;
        }
      } catch {
        setPendingConfirm({ kind: "unknown" });
        return;
      } finally {
        setCheckingSessions(false);
      }
    }
    syncTools.mutate();
  };

  const toolsText = registered
    ? allowedToolsSummary(
        local,
        formatMessage("settings.macHost.adaptersNone"),
        formatMessage("settings.macHost.adaptersUnknown")
      )
    : adapterSummary(local, formatMessage("settings.macHost.adaptersNone"));

  const confirmMessage =
    pendingConfirm?.kind === "running"
      ? formatMessage("settings.macHost.resyncRunningConfirm", { count: pendingConfirm.count })
      : pendingConfirm?.kind === "unknown"
        ? formatMessage("settings.macHost.resyncUnknownRunningConfirm")
        : null;

  return (
    <>
      <div className="flex min-w-0 flex-col" data-testid="this-mac-tools-row">
        <SettingsRow label={formatMessage("settings.macHost.adaptersLabel")} keep={!showResync}>
          <span className="text-body text-ink" data-testid="this-mac-allowed-tools">
            {toolsText}
          </span>
          {showResync && (
            <Button
              ref={triggerRef}
              variant="secondary"
              size="sm"
              aria-busy={busy || undefined}
              aria-expanded={pendingConfirm !== null ? true : undefined}
              onClick={() => void startResync()}
              data-testid="this-mac-sync-tools"
            >
              {busy
                ? formatMessage("settings.macHost.resyncingTools")
                : formatMessage("settings.macHost.resyncToolsAction")}
            </Button>
          )}
        </SettingsRow>
        {confirmMessage && (
          <div
            ref={confirmRef}
            tabIndex={-1}
            role="group"
            aria-label={confirmMessage}
            className="flex min-w-0 flex-col items-start gap-2 px-4 pb-3 focus-visible:focus-ring"
            data-testid="this-mac-sync-tools-confirm-box"
          >
            <p className="break-keep text-meta text-ink-muted">{confirmMessage}</p>
            <ButtonRow>
              <Button
                size="sm"
                aria-busy={syncTools.isPending || undefined}
                onClick={() => {
                  if (!syncTools.isPending) syncTools.mutate();
                }}
                data-testid="this-mac-sync-tools-confirm"
              >
                {syncTools.isPending
                  ? formatMessage("settings.macHost.resyncingTools")
                  : formatMessage("settings.macHost.resyncToolsAction")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={cancelConfirm}
                data-testid="this-mac-sync-tools-cancel"
              >
                {formatMessage("settings.macHost.resyncCancelAction")}
              </Button>
            </ButtonRow>
          </div>
        )}
        {syncTools.isError && (
          <p
            className="break-keep px-4 pb-3 text-meta text-danger"
            role="alert"
            data-testid="this-mac-tools-error"
          >
            {errorText(syncTools.error)}
          </p>
        )}
        {syncedNotice && !syncTools.isError && !pendingConfirm && (
          <p
            className="break-keep px-4 pb-3 text-meta text-ink-muted"
            role="status"
            data-testid="this-mac-tools-synced"
          >
            {formatMessage("settings.macHost.resyncedTools")}
          </p>
        )}
      </div>
      <SettingsRow label={formatMessage("settings.macHost.workFolderLabel")} stack>
        <span className="break-all text-body text-ink">{local.workFolder}</span>
      </SettingsRow>
    </>
  );
}

function RegisterForm({
  local,
  workspaceId,
  offline,
  settle,
}: {
  local: LocalWorkHostStatus;
  workspaceId: string;
  offline: boolean;
  settle: (status: LocalWorkHostStatus) => Promise<void>;
}) {
  const formatMessage = useFormatMessage();
  const nameId = useId();
  const reasonId = useId();
  const [name, setName] = useState(local.displayNameSuggestion);
  useEffect(() => {
    setName((current) => current || local.displayNameSuggestion);
  }, [local.displayNameSuggestion]);
  const trimmed = name.trim();
  const nameError =
    trimmed.length === 0
      ? formatMessage("settings.macHost.nameRequired")
      : [...trimmed].length > 80
        ? formatMessage("settings.macHost.nameTooLong")
        : null;

  const errorText = useErrorText();
  const register = useMutation({
    mutationFn: () => {
      // The token goes to the shell with the server it is sent to: that server
      // must be the token's own (ADR-0227 I-1, #6176).
      const bound = bindCredential();
      const serverUrl = resolveServerBaseUrl();
      if (bound.token) assertOwnOrigin(`${serverUrl}/`, bound.pin);
      return desktopWorkHost.register(
        {
          serverUrl,
          workspaceId,
          displayName: trimmed,
          accessToken: bound.token ?? "",
        },
        currentAccountClaim()
      );
    },
    onSuccess: settle,
  });
  const canRegister = !offline && nameError === null;
  // A grey control says why (ConfirmButton's rule, PR 1203 R2 N-R4): the name
  // field already shows its own error, so only the offline reason is new here.

  return (
    <>
      <div data-testid="this-mac-register">
        <NotRegisteredRow />
      </div>
      <LocalFacts local={local} />
      <div className="flex min-w-0 flex-col gap-3 p-4">
        <Field
          label={formatMessage("settings.macHost.nameLabel")}
          htmlFor={nameId}
          hint={formatMessage("settings.macHost.nameHint")}
          error={nameError}
        >
          <Input
            id={nameId}
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            data-testid="this-mac-name"
          />
        </Field>
        {register.isError && (
          <p className="text-meta text-danger" role="alert" data-testid="this-mac-register-error">
            {errorText(register.error)}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            aria-disabled={!canRegister || undefined}
            aria-describedby={offline ? reasonId : undefined}
            aria-busy={register.isPending || undefined}
            className={canRegister ? undefined : "opacity-50"}
            onClick={() => {
              if (!canRegister || register.isPending) return;
              register.mutate();
            }}
            data-testid="this-mac-register-submit"
          >
            {register.isPending
              ? formatMessage("settings.macHost.registering")
              : formatMessage("settings.macHost.registerAction")}
          </Button>
          {offline && (
            <span id={reasonId} className="text-meta text-ink-muted">
              <BlockedReason frame="register" />
            </span>
          )}
        </div>
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("settings.macHost.registerNote")}
        </p>
      </div>
    </>
  );
}

function Registered({
  state,
  local,
  row,
  workspaceId,
  offline,
  settle,
}: {
  state: Extract<ThisMacState, { kind: "offline" | "online" }>;
  local: LocalWorkHostStatus;
  row: WorkHost | undefined;
  workspaceId: string;
  offline: boolean;
  settle: (status: LocalWorkHostStatus) => Promise<void>;
}) {
  // As the account on screen, for the registration drawn here (ADR-0227 마3-23):
  // the shell checks it is the registering one and that registration still.
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const hostId = local.registered?.hostId;
  const errorText = useErrorText();
  const handleSyncedTools = async (synced: LocalWorkHostToolsSynced) => {
    client.setQueryData<LocalWorkHostStatus>(THIS_MAC_QUERY_KEY, (prev) =>
      prev
        ? { ...prev, allowedTools: synced.allowedTools, running: synced.running }
        : prev
    );
    await Promise.all([
      client.invalidateQueries({ queryKey: THIS_MAC_QUERY_KEY }),
      client.invalidateQueries({ queryKey: ["settings", "work-hosts", workspaceId] }),
      client.invalidateQueries({ queryKey: ["work-hosts", workspaceId] }),
    ]);
  };
  const start = useMutation({ mutationFn: () => desktopWorkHost.start(claimFor(hostId)), onSuccess: settle });
  const stop = useMutation({ mutationFn: () => desktopWorkHost.stop(claimFor(hostId)), onSuccess: settle });
  const restart = useMutation({
    mutationFn: async () => {
      await desktopWorkHost.stop(claimFor(hostId));
      return desktopWorkHost.start(claimFor(hostId));
    },
    onSuccess: settle,
  });
  const unregister = useMutation({
    mutationFn: async () => {
      // Server first: a host the server still accepts must not lose its only
      // local record, or nobody could stop it from this Mac again.
      if (hostId) await revokeWorkHost(workspaceId, hostId);
      return desktopWorkHost.forget(claimFor(hostId));
    },
    onSuccess: settle,
  });
  const failed = [start, stop, restart, unregister].find((m) => m.isError);
  const offlineReasonId = useId();
  const name = row?.displayName ?? local.displayNameSuggestion;

  const chip =
    state.kind === "online" ? (
      <StatusChip tone="ok">{formatMessage("settings.macHost.statusOnline")}</StatusChip>
    ) : state.reason === "stopped" ? (
      <StatusChip tone="warn">{formatMessage("settings.macHost.statusStopped")}</StatusChip>
    ) : (
      <StatusChip tone="warn">{formatMessage("settings.macHost.statusOffline")}</StatusChip>
    );
  const sentence =
    state.kind === "online"
      ? formatMessage("settings.macHost.sentenceOnline")
      : state.reason === "stopped"
        ? formatMessage("settings.macHost.sentenceStopped")
        : state.lastSeenAtMs
          ? formatMessage("settings.macHost.sentenceUnreachableWithLastSeen", {
              lastSeen: relativeSince(state.lastSeenAtMs),
            })
          : formatMessage("settings.macHost.sentenceUnreachable");

  return (
    <>
      <div data-testid="this-mac-registered">
        <SettingsRow
          keep
          label={
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 break-words">{name}</span>
              {chip}
            </span>
          }
          description={<span data-testid="this-mac-sentence">{sentence}</span>}
        >
          {state.kind === "offline" && state.reason === "stopped" && (
            <Button
              size="sm"
              aria-busy={start.isPending || undefined}
              onClick={() => {
                if (!start.isPending) start.mutate();
              }}
              data-testid="this-mac-start"
            >
              {start.isPending
                ? formatMessage("settings.macHost.starting")
                : formatMessage("settings.macHost.startAction")}
            </Button>
          )}
          {state.kind === "offline" && state.reason === "not_reaching_server" && (
            <Button
              size="sm"
              aria-busy={restart.isPending || undefined}
              onClick={() => {
                if (!restart.isPending) restart.mutate();
              }}
              data-testid="this-mac-restart"
            >
              {restart.isPending
                ? formatMessage("settings.macHost.restarting")
                : formatMessage("settings.macHost.restartAction")}
            </Button>
          )}
          {state.kind === "online" && (
            <Button
              variant="secondary"
              size="sm"
              aria-busy={stop.isPending || undefined}
              onClick={() => {
                if (!stop.isPending) stop.mutate();
              }}
              data-testid="this-mac-stop"
            >
              {stop.isPending
                ? formatMessage("settings.macHost.stopping")
                : formatMessage("settings.macHost.stopAction")}
            </Button>
          )}
        </SettingsRow>
      </div>
      <LocalFacts
        local={local}
        registered
        workspaceId={workspaceId}
        hostId={hostId}
        onSynced={handleSyncedTools}
      />
      {/* Its own row: the two-step question and its 취소 stay together at the
          default window width (#2778 DR M-3). */}
      <div className="flex min-w-0 flex-col items-start gap-2 p-4">
        {failed && (
          <p className="text-meta text-danger" role="alert" data-testid="this-mac-action-error">
            {errorText(failed.error)}
          </p>
        )}
        <ConfirmButton
          label={formatMessage("settings.macHost.unregisterAction")}
          subject={name}
          question={formatMessage("settings.macHost.unregisterQuestion")}
          confirmLabel={formatMessage("settings.macHost.unregisterAction")}
          busy={unregister.isPending}
          busyLabel={formatMessage("settings.macHost.unregistering")}
          disabled={offline}
          describedBy={offline ? offlineReasonId : undefined}
          onConfirm={() => unregister.mutate()}
          testId="this-mac-unregister"
        />
        {offline && (
          <p id={offlineReasonId} className="break-keep text-meta text-ink-muted">
            <BlockedReason frame="unregister" />
          </p>
        )}
      </div>
    </>
  );
}

/** This Mac registered by an account no longer on this device: clearing the registration is all there is. */
function OrphanForget({ settle, hostId }: { settle: (status: LocalWorkHostStatus) => Promise<void>; hostId: string | undefined }) {
  const formatMessage = useFormatMessage();
  return (
    <ForgetOnly
      headline={formatMessage("settings.thisMac.otherAccountHeadline")}
      chip={formatMessage("settings.thisMac.otherAccountChip", { account: formatMessage("settings.thisMac.otherAccountFallback") })}
      detail={formatMessage("settings.thisMac.orphanDetail")}
      settle={settle}
      orphan
      hostId={hostId}
      testId="this-mac-orphan"
    />
  );
}

/** This Mac's registration (or its owner record) could not be read: clearing it is all there is (#6176). */
function UnreadableForget({ settle, hostId }: { settle: (status: LocalWorkHostStatus) => Promise<void>; hostId: string | undefined }) {
  const formatMessage = useFormatMessage();
  return (
    <ForgetOnly
      headline={formatMessage("settings.thisMac.unreadableHeadline")}
      chip={formatMessage("settings.thisMac.unreadableChip")}
      detail={formatMessage("settings.thisMac.unreadableDetail")}
      settle={settle}
      orphan
      hostId={hostId}
      testId="this-mac-unreadable"
    />
  );
}

function ForgetOnly({
  headline,
  chip,
  detail,
  settle,
  orphan = false,
  hostId,
  testId,
}: {
  headline: string;
  chip: string;
  detail: string;
  settle: (status: LocalWorkHostStatus) => Promise<void>;
  /** Cleared from an account that did not register it (ADR-0227 마3-23). */
  orphan?: boolean;
  /** The registration this block was drawn for; the shell clears that one only. */
  hostId: string | undefined;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  const errorText = useErrorText();
  const forget = useMutation({
    mutationFn: () => orphan ? desktopWorkHost.forget(currentAccountClaim(), true, hostId) : desktopWorkHost.forget(claimFor(hostId), false),
    onSuccess: settle,
  });
  return (
    <>
      <div data-testid={testId}>
        <SettingsRow
          keep
          label={
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span>{headline}</span>
              <StatusChip tone="muted">{chip}</StatusChip>
            </span>
          }
          description={detail}
        />
      </div>
      <div className="flex min-w-0 flex-col items-start gap-2 p-4">
        {forget.isError && (
          <p className="text-meta text-danger" role="alert">
            {errorText(forget.error)}
          </p>
        )}
        <div>
          <ConfirmButton
            label={formatMessage("settings.macHost.forgetAction")}
            question={formatMessage("settings.macHost.forgetQuestion")}
            confirmLabel={formatMessage("settings.macHost.forgetConfirm")}
            busy={forget.isPending}
            busyLabel={formatMessage("settings.macHost.forgetting")}
            onConfirm={() => forget.mutate()}
            testId={`${testId}-forget`}
          />
        </div>
      </div>
    </>
  );
}
