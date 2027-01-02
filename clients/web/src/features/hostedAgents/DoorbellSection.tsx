import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useTickingNow } from "@/features/agents/agentWorkingSignal";
import {
  ConfirmButton,
  Field,
  KeyValueRows,
  StatusChip,
} from "@/features/settings/SettingsFields";
import { ApiError } from "@momo/core/lib/api";
import { relativeLabel } from "@momo/core/features/inbox/model";
import {
  registerHostedDoorbell,
  unregisterHostedDoorbell,
} from "@momo/core/features/hostedAgents/api";
import {
  applyDoorbellRegistration,
  doorbellFailureMessage,
  doorbellLastStatusTone,
  doorbellProjection,
  doorbellRegistrationFormVisible,
  doorbellSecretIssue,
  doorbellServerState,
  doorbellUrlIssue,
  isDoorbellGateClosed,
  parseHostedDoorbellResponse,
  type HostedDoorbellFirstRing,
} from "@momo/core/features/hostedAgents/doorbell";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { normalizedId } from "@momo/core/features/agents/hubModel";
import {
  HOSTED_DOORBELL_MUTATION_SCOPE,
  purgeHostedDoorbellMutations,
} from "./doorbellScope";
import { DoorbellTestPanel } from "./DoorbellTestPanel";
import { FirstRingLine, RingingLine } from "./GrokWakeForm";
import { hostedConnectionQueryKey, hostedWorkspaceQuery } from "./hostedCredentialScope";
import {
  hostedConnectionDetailQueryKey,
  invalidateHostedConnection,
} from "./hostedDisconnectScope";

import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
// =============================================================================
// 호스티드 연결의 초인종 등록 및 벨 시험 (ADR-0171 증보 · #1735 · #7467).
//
// Reading this as: connection panel doorbell section for internal team users
// on web+Tauri, density 7/10, motion 2/10.
//
// 투영은 부모의 커넥션 단건 GET 에서 온다. 이 화면은 queryFn 을 짓지 않는다.
// sender key 는 입력 칸에만 살고, 저장이 끝나면 칸을 비운다. mutation 변수에도
// 넣지 않는다.
//
// 벨 시험은 기존 「다시 깨우기」(`POST .../doorbell/ring`)와 같은 길 · 같은 60초
// 쿨다운 저장소를 쓴다. 두드림 도착과 에이전트 읽기를 따로 표시한다.
// =============================================================================

const OFFLINE_NOTE_ID = "hosted-doorbell-offline-note";
const BUSY_NOTE_ID = "hosted-doorbell-busy-note";
const NOT_ACTIVE_NOTE_ID = "hosted-doorbell-not-active-note";

export function DoorbellSection({
  workspaceId,
  connectionId,
  connection,
  loading,
  offline,
  writesLocked,
  doorbellAvailable = false,
  onRecheck,
  onBusyChange,
  rechecking = false,
  pollIntervalMs,
  timeoutMs,
}: {
  workspaceId: string;
  connectionId: string;
  connection: HostedAgentConnection | null;
  loading: boolean;
  offline: boolean;
  /** 이 화면 밖의 쓰기(해제 시작 등). 초인종 자신의 진행은 여기 들지 않는다. */
  writesLocked: boolean;
  /**
   * 서버가 초인종 사용 가능(`MOMO_DOORBELL_ENABLED=true`)을 확인해 준 경우에만 `true` (#7989).
   * 확인되지 않으면 미등록 커넥션의 등록 양식을 가리고 안내만 남긴다.
   */
  doorbellAvailable?: boolean;
  onRecheck?: () => void;
  /** 초인종 등록·해제 진행 여부를 부모(마법사 등)에 알려 닫기/건너뛰기를 잠근다. */
  onBusyChange?: (busy: boolean) => void;
  rechecking?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const urlFieldId = useId();
  const secretFieldId = useId();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [gateClosed, setGateClosed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [live, setLive] = useState("");
  const secretRef = useRef("");
  secretRef.current = secret;

  useEffect(() => () => {
    secretRef.current = "";
    purgeHostedDoorbellMutations(client);
  }, [client]);

  const projection = connection === null ? null : doorbellProjection(connection);
  const serverState = doorbellServerState(projection, gateClosed);
  // 서버가 공간 읽기에 적은 것이 먼저다. 칸이 없는 옛 서버에서는 부르는 쪽이 확인해 준 것만 믿는다(#8092).
  const serverSays = useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.doorbellEnabled;
  const showRegistrationForm = doorbellRegistrationFormVisible(
    serverState,
    serverSays ?? doorbellAvailable
  );
  /** 방금 저장하며 울려 본 결과. 이것이 서 있는 동안 시험 단추는 없다: 한도를 함께 써서 바로 누르면 거절만 온다. */
  const [firstRing, setFirstRing] = useState<HostedDoorbellFirstRing | null>(null);
  const nowMs = useTickingNow(projection?.lastFiredAtMs !== undefined);
  const active = connection?.status === "active";
  const handleRecheck = useCallback(() => {
    if (onRecheck) {
      onRecheck();
      return;
    }
    invalidateHostedConnection(client, workspaceId, connectionId);
  }, [onRecheck, client, workspaceId, connectionId]);
  const handleGateClosed = useCallback(() => {
    setGateClosed(true);
    setFailure(null);
  }, []);

  function writeConnection(next: HostedAgentConnection) {
    const normId = normalizedId(next.id);
    const key = hostedConnectionDetailQueryKey(workspaceId, normId);
    const current = client.getQueryData<{
      connection: HostedAgentConnection;
      artifacts: unknown;
    }>(key);
    if (current !== undefined) {
      client.setQueryData(key, { ...current, connection: next });
    }
    const connKey = hostedConnectionQueryKey(workspaceId, normId);
    if (client.getQueryData<HostedAgentConnection>(connKey) !== undefined) {
      client.setQueryData(connKey, next);
    }
    invalidateHostedConnection(client, workspaceId, normId);
  }

  const register = useMutation({
    ...HOSTED_DOORBELL_MUTATION_SCOPE,
    onMutate: () => {
      onBusyChange?.(true);
    },
    mutationFn: async () => {
      const secretValue = secretRef.current;
      return parseHostedDoorbellResponse(
        await registerHostedDoorbell(workspaceId, connectionId, {
          url: url.trim(),
          secret: secretValue,
        })
      );
    },
    onSuccess: (registered) => {
      setSecret("");
      secretRef.current = "";
      setUrl("");
      setAttempted(false);
      setGateClosed(false);
      setFailure(null);
      setFirstRing(registered.ring ?? null);
      setLive(formatMessage("settings.doorbell.registeredLive"));
      if (connection !== null) {
        writeConnection(applyDoorbellRegistration(connection, registered));
      } else {
        invalidateHostedConnection(client, workspaceId, connectionId);
      }
      purgeHostedDoorbellMutations(client);
    },
    onError: (error) => {
      if (isDoorbellGateClosed(error)) {
        setSecret("");
        secretRef.current = "";
        setGateClosed(true);
        setFailure(null);
        return;
      }
      setFailure(doorbellFailureMessage(formatMessage, "register", error));
    },
  });

  const unregister = useMutation({
    ...HOSTED_DOORBELL_MUTATION_SCOPE,
    onMutate: () => {
      onBusyChange?.(true);
    },
    mutationFn: async () =>
      parseHostedDoorbellResponse(
        await unregisterHostedDoorbell(workspaceId, connectionId)
      ),
    onSuccess: () => {
      setSecret("");
      secretRef.current = "";
      setUrl("");
      setAttempted(false);
      setGateClosed(false);
      setFailure(null);
      setFirstRing(null);
      setLive(formatMessage("settings.doorbell.unregisteredLive"));
      if (connection !== null) {
        writeConnection(applyDoorbellRegistration(connection, null));
      } else {
        invalidateHostedConnection(client, workspaceId, connectionId);
      }
      purgeHostedDoorbellMutations(client);
    },
    onError: (error) => {
      if (isDoorbellGateClosed(error)) {
        setGateClosed(true);
        setFailure(null);
        return;
      }
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        error.message === "doorbell is not registered" &&
        connection !== null
      ) {
        writeConnection(applyDoorbellRegistration(connection, null));
      }
      setFailure(doorbellFailureMessage(formatMessage, "unregister", error));
    },
  });

  const registering = register.isPending;
  const unregistering = unregister.isPending;
  const ownBusy = registering || unregistering;

  useEffect(() => {
    onBusyChange?.(ownBusy);
  }, [onBusyChange, ownBusy]);

  useEffect(() => () => {
    onBusyChange?.(false);
  }, [onBusyChange]);

  const blocked = offline || writesLocked;
  const registerLocked =
    blocked || !active || (ownBusy && !registering);
  const unregisterLocked = blocked || (ownBusy && !unregistering);
  const lockReasonId = offline
    ? OFFLINE_NOTE_ID
    : writesLocked || ownBusy
      ? BUSY_NOTE_ID
      : !active
        ? NOT_ACTIVE_NOTE_ID
        : undefined;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!showRegistrationForm) return;
    if (registerLocked || registering) return;
    setAttempted(true);
    setLive("");
    if (doorbellUrlIssue(url) !== null || doorbellSecretIssue(secretRef.current) !== null) {
      return;
    }
    setFailure(null);
    register.mutate();
  }

  const urlError = attempted ? doorbellUrlIssue(url, formatMessage) : null;
  const secretError = attempted ? doorbellSecretIssue(secret, formatMessage) : null;
  const registerLabel =
    projection === null
      ? formatMessage("settings.doorbell.register")
      : formatMessage("settings.doorbell.replace");
  const precheckItems = [
    formatMessage("settings.doorbell.precheckItem1"),
    formatMessage("settings.doorbell.precheckItem2"),
  ];
  // 이 설치에서 쓸 수 없는 미등록 연결: 안내 한 줄만 남기고 한도 · 준비물은 감춘다 (#8023).
  const unavailableOnly = projection === null && !showRegistrationForm;
  const lastStatusText =
    projection?.lastStatus === undefined
      ? formatMessage("settings.doorbell.statusNone")
      : projection.lastStatus.startsWith("ok_")
        ? formatMessage("settings.doorbell.statusOk")
        : formatMessage("settings.doorbell.statusFail");

  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-md border border-line p-3"
      aria-label={formatMessage("settings.doorbell.headline")}
      data-testid="hosted-doorbell-section"
      data-server-state={serverState}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h4
          tabIndex={-1}
          data-landing="doorbell"
          className="text-body font-semibold text-ink outline-none focus-visible:focus-ring"
        >
          {formatMessage("settings.doorbell.headline")}
        </h4>
        {!unavailableOnly && (
          <>
            <p className="break-keep text-meta text-ink-muted">
              {formatMessage("settings.doorbell.lead")}
            </p>
            <p
              className="break-keep text-meta text-ink-muted"
              data-testid="hosted-doorbell-limit-notice"
            >
              {formatMessage("settings.doorbell.limitNotice")}
            </p>
          </>
        )}
        <p role="status" aria-live="polite" className="sr-only">
          {live}
        </p>
      </div>

      {loading && (
        <div role="status" data-testid="hosted-doorbell-loading">
          <span className="sr-only">{formatMessage("settings.doorbell.loading")}</span>
          <Skeleton ready={false} rows={2} className="p-0" />
        </div>
      )}

      {!loading && gateClosed && (
        <EmptyInvite
          className="px-0 py-2"
          headline={formatMessage("settings.doorbell.serverOffHeadline")}
          detail={formatMessage("settings.doorbell.serverOffDetail")}
          actions={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setGateClosed(false)}
              data-testid="hosted-doorbell-gate-retry"
            >
              {formatMessage("settings.doorbell.retryGate")}
            </Button>
          }
          testId="hosted-doorbell-gate-off"
        />
      )}

      {!loading && !gateClosed && (
        <>
          {unavailableOnly && (
            <p
              className="break-keep text-meta text-ink-muted"
              data-testid="hosted-doorbell-empty"
            >
              {formatMessage("settings.doorbell.unavailableNote")}
            </p>
          )}
          {projection === null && showRegistrationForm && (
            <div
              className="flex min-w-0 flex-col gap-1"
              data-testid="hosted-doorbell-precheck"
            >
              <p className="text-meta font-medium text-ink">
                {formatMessage("settings.doorbell.precheckHeadline")}
              </p>
              <ol className="flex list-inside list-decimal flex-col gap-px text-meta text-ink-muted">
                {precheckItems.map((item) => (
                  <li key={item} className="break-keep">
                    {item}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {projection !== null && (
            <div
              className="flex min-w-0 flex-col gap-2"
              data-testid="hosted-doorbell-registered"
            >
              <KeyValueRows
                rows={[
                  {
                    key: formatMessage("settings.doorbell.urlLabel"),
                    value: projection.url,
                  },
                  {
                    key: formatMessage("settings.doorbell.secretLabel"),
                    value: projection.secretMasked,
                  },
                  {
                    key: formatMessage("settings.doorbell.firedLabel"),
                    value:
                      projection.lastFiredAtMs === undefined
                        ? formatMessage("settings.doorbell.neverFired")
                        : relativeLabel(formatMessage, projection.lastFiredAtMs, nowMs),
                    prose: projection.lastFiredAtMs === undefined,
                  },
                ]}
              />
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-meta text-ink-muted">
                  {formatMessage("settings.doorbell.statusLabel")}
                </span>
                <StatusChip tone={doorbellLastStatusTone(projection.lastStatus)}>
                  {lastStatusText}
                </StatusChip>
                {projection.lastStatus !== undefined && (
                  <span className="font-mono text-meta text-ink-muted">
                    {projection.lastStatus}
                  </span>
                )}
              </div>
              {firstRing !== null && !registering && <FirstRingLine ring={firstRing} />}
              {firstRing === null && !registering && <DoorbellTestPanel
                workspaceId={workspaceId}
                connectionId={connectionId}
                connection={connection}
                active={active}
                offline={offline}
                locked={writesLocked || ownBusy}
                lockReasonId={lockReasonId}
                onGateClosed={handleGateClosed}
                onRecheck={handleRecheck}
                rechecking={rechecking}
                pollIntervalMs={pollIntervalMs}
                timeoutMs={timeoutMs}
              />}
            </div>
          )}

          {failure !== null && (
            <InlineBanner
              separator={false}
              message={failure}
              actionLabel={formatMessage("settings.doorbell.closeBanner")}
              onAction={() => setFailure(null)}
              testId="hosted-doorbell-failure"
            />
          )}

          {showRegistrationForm && (
            <form
              className="flex min-w-0 flex-col gap-3"
              onSubmit={submit}
              data-testid="hosted-doorbell-form"
            >
              <Field
                label={
                  projection === null
                    ? formatMessage("settings.doorbell.urlLabel")
                    : formatMessage("settings.doorbell.urlReplaceLabel")
                }
                htmlFor={urlFieldId}
                hint={formatMessage("settings.doorbell.urlHint")}
                error={urlError}
              >
                <Input
                  id={urlFieldId}
                  name="doorbell-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com/webhook"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  className="font-mono"
                  data-testid="hosted-doorbell-url"
                />
              </Field>
              <Field
                label={
                  projection === null
                    ? formatMessage("settings.doorbell.secretLabel")
                    : formatMessage("settings.doorbell.secretReplaceLabel")
                }
                htmlFor={secretFieldId}
                hint={formatMessage("settings.doorbell.secretHint")}
                error={secretError}
              >
                <SecretInput
                  id={secretFieldId}
                  name="doorbell-secret"
                  revealable={false}
                  autoComplete="off"
                  spellCheck={false}
                  value={secret}
                  onChange={(event) => setSecret(event.target.value)}
                  data-testid="hosted-doorbell-secret"
                />
              </Field>

              {registering && <RingingLine />}
              {offline && (
                <p
                  id={OFFLINE_NOTE_ID}
                  className="break-keep text-meta text-ink-muted"
                  data-testid="hosted-doorbell-offline"
                >
                  <BlockedReason frame="changeDoorbell" />
                </p>
              )}
              {!offline && (writesLocked || ownBusy) && (
                <p
                  id={BUSY_NOTE_ID}
                  className="break-keep text-meta text-ink-muted"
                  data-testid="hosted-doorbell-busy"
                >
                  {formatMessage("settings.doorbell.busyNote")}
                </p>
              )}
              {!offline && !writesLocked && !active && (
                <p
                  id={NOT_ACTIVE_NOTE_ID}
                  className="break-keep text-meta text-ink-muted"
                  data-testid="hosted-doorbell-not-active"
                >
                  {formatMessage("settings.doorbell.notActiveNote")}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                {projection !== null && (
                  <ConfirmButton
                    label={formatMessage("settings.doorbell.unregister")}
                    question={formatMessage("settings.doorbell.unregisterQuestion")}
                    confirmLabel={formatMessage("settings.doorbell.unregisterConfirm")}
                    describedBy={unregisterLocked ? lockReasonId : undefined}
                    disabled={unregisterLocked}
                    busy={unregistering}
                    busyLabel={formatMessage("settings.doorbell.unregistering")}
                    onConfirm={() => {
                      if (unregisterLocked || unregistering) return;
                      setFailure(null);
                      setLive("");
                      unregister.mutate();
                    }}
                    testId="hosted-doorbell-unregister"
                  />
                )}
                <Button
                  type="submit"
                  size="sm"
                  aria-disabled={registerLocked || undefined}
                  aria-busy={registering || undefined}
                  aria-describedby={registerLocked ? lockReasonId : undefined}
                  className={cn(registerLocked && "opacity-50")}
                  data-testid="hosted-doorbell-register"
                >
                  {registering
                    ? projection === null
                      ? formatMessage("settings.doorbell.registering")
                      : formatMessage("settings.doorbell.replacing")
                    : registerLabel}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
