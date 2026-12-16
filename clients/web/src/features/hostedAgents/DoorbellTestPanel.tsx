import { useEffect, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { InlineBanner } from "@/features/common/States";
import { StatusChip } from "@/features/settings/SettingsFields";
import { useTickingNow } from "@/features/agents/agentWorkingSignal";
import {
  setWakeCooldown,
  useWakeCooldownUntil,
} from "@/features/agents/wakeCooldownStore";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import * as hostedAgentsApi from "@momo/core/features/hostedAgents/api";
import {
  DOORBELL_TEST_POLL_MS,
  DOORBELL_TEST_TIMEOUT_MS,
  doorbellFailureMessage,
  doorbellReadEvidenceAtMs,
  evaluateDoorbellTest,
  isDoorbellGateClosed,
  isDoorbellRingLimitedError,
  type DoorbellTestSession,
} from "@momo/core/features/hostedAgents/doorbell";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import {
  HOSTED_DOORBELL_MUTATION_SCOPE,
  purgeHostedDoorbellMutations,
} from "./doorbellScope";

// =============================================================================
// 초인종 벨 시험 패널 (#7467, ADR-0171 증보 · ADR-0200 D4).
//
// - 기존 「다시 깨우기」(`POST .../doorbell/ring`)와 같은 길 · 같은 60초 쿨다운
//   저장소(`wakeCooldownStore`)를 쓴다. 새 시험 API는 만들지 않는다.
// - 두드림 도착(`doorbellLastFiredAtMs` + `ok_*`)과 에이전트가 실제로 읽으러 온
//   사실(분리된 `liveness.lastInboxReadAtMs`/`lastClaimAtMs`)을 따로 표시한다.
// - 합쳐진 `lastWorkSignalAtMs` 만 있거나 두 번째 근거가 없으면 읽음 성공 표시를 절대 그리지 않는다.
// =============================================================================

export function DoorbellTestPanel({
  workspaceId,
  connectionId,
  connection,
  active,
  offline,
  locked,
  lockReasonId,
  onGateClosed,
  onRecheck,
  rechecking = false,
  pollIntervalMs = DOORBELL_TEST_POLL_MS,
  timeoutMs = DOORBELL_TEST_TIMEOUT_MS,
}: {
  workspaceId: string;
  connectionId: string;
  connection: HostedAgentConnection | null;
  active: boolean;
  offline: boolean;
  locked: boolean;
  lockReasonId?: string;
  onGateClosed: () => void;
  onRecheck: () => void;
  rechecking?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const cooldownNoteId = useId();
  const [session, setSession] = useState<DoorbellTestSession | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [live, setLive] = useState("");

  useEffect(() => () => {
    purgeHostedDoorbellMutations(client);
  }, [client]);

  const coolUntil = useWakeCooldownUntil(connectionId);
  const preliminaryNow = Date.now();
  const coolingInitial = coolUntil !== undefined && coolUntil > preliminaryNow;
  const preliminaryEval =
    session === null
      ? null
      : evaluateDoorbellTest(session, connection, preliminaryNow, timeoutMs);
  const shouldTick =
    coolingInitial ||
    (preliminaryEval !== null &&
      !preliminaryEval.settled &&
      !preliminaryEval.timedOut);
  const nowMs = useTickingNow(shouldTick);

  const remainingSeconds =
    coolUntil !== undefined && coolUntil > nowMs
      ? Math.max(1, Math.ceil((coolUntil - nowMs) / 1000))
      : 0;
  const evaluation =
    session === null
      ? null
      : evaluateDoorbellTest(session, connection, nowMs, timeoutMs);

  // 자동 확인 폴링: 두드림+읽기가 끝나거나 타임아웃이 되면 멈춘다.
  const shouldPoll =
    session !== null &&
    evaluation !== null &&
    !evaluation.settled &&
    !evaluation.timedOut;

  useEffect(() => {
    if (!shouldPoll) return;
    const id = window.setInterval(() => {
      onRecheck();
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [shouldPoll, pollIntervalMs, onRecheck]);

  const ring = useMutation({
    ...HOSTED_DOORBELL_MUTATION_SCOPE,
    mutationFn: () => hostedAgentsApi.ringHostedDoorbell(workspaceId, connectionId),
    onSuccess: (result) => {
      const now = Date.now();
      setWakeCooldown(
        connectionId,
        now + Math.max(0, result.nextAllowedAtMs - result.requestedAtMs)
      );
      setFailure(null);
      const baselineReadEvidenceAtMs = doorbellReadEvidenceAtMs(
        connection?.liveness
      );
      setSession({
        requestedAtMs: result.requestedAtMs,
        startedAtMs: now,
        ...(connection?.doorbellLastFiredAtMs !== undefined
          ? { baselineFiredAtMs: connection.doorbellLastFiredAtMs }
          : {}),
        ...(connection?.liveness?.lastWorkSignalAtMs !== undefined
          ? { baselineWorkSignalAtMs: connection.liveness.lastWorkSignalAtMs }
          : {}),
        ...(baselineReadEvidenceAtMs !== undefined
          ? { baselineReadEvidenceAtMs }
          : {}),
      });
      setLive(formatMessage("settings.doorbell.testRequestedLive"));
      onRecheck();
    },
    onError: (error) => {
      // 새 요청이 거절되면 지난 시험의 도착·읽음 성공 기록을 함께 남기지 않는다.
      setSession(null);
      if (isDoorbellGateClosed(error)) {
        setFailure(null);
        onGateClosed();
        return;
      }
      if (isDoorbellRingLimitedError(error)) {
        setWakeCooldown(
          connectionId,
          Date.now() + error.retryAfterSeconds * 1000
        );
        setFailure(null);
        return;
      }
      setFailure(doorbellFailureMessage(formatMessage, "ring", error));
    },
  });

  const testLocked = offline || locked || !active || remainingSeconds > 0;
  const describedBy =
    remainingSeconds > 0 ? cooldownNoteId : testLocked ? lockReasonId : undefined;

  function handleTestClick() {
    if (testLocked || ring.isPending) return;
    setSession(null);
    setFailure(null);
    setLive("");
    ring.mutate();
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-surface-subtle p-3"
      data-testid="hosted-doorbell-test-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 break-keep text-meta text-ink-muted">
          {formatMessage("settings.doorbell.testHelp")}
        </p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-disabled={testLocked || undefined}
          aria-busy={ring.isPending || undefined}
          aria-describedby={describedBy}
          className={cn("shrink-0", testLocked && "opacity-50")}
          onClick={handleTestClick}
          data-testid="hosted-doorbell-test"
        >
          {ring.isPending
            ? formatMessage("settings.doorbell.testingButton")
            : formatMessage("settings.doorbell.testButton")}
        </Button>
      </div>

      {remainingSeconds > 0 && (
        <p
          id={cooldownNoteId}
          className="break-keep text-meta text-ink-muted"
          data-testid="hosted-doorbell-test-cooldown"
        >
          {formatMessage("settings.doorbell.testCooldown", {
            seconds: String(remainingSeconds),
          })}
        </p>
      )}

      <p role="status" aria-live="polite" className="sr-only">
        {live}
      </p>

      {failure !== null && (
        <InlineBanner
          separator={false}
          message={failure}
          actionLabel={formatMessage("settings.doorbell.closeBanner")}
          onAction={() => setFailure(null)}
          testId="hosted-doorbell-test-failure"
        />
      )}

      {evaluation !== null && (
        <div
          className="flex min-w-0 flex-col gap-2 border-t border-line pt-2"
          data-testid="hosted-doorbell-test-result"
        >
          {/* 1단계 근거: 두드림 도착 */}
          <div
            className="flex min-w-0 flex-wrap items-center gap-2"
            data-testid="hosted-doorbell-test-knock"
            data-state={evaluation.knock}
          >
            <span className="text-meta font-medium text-ink">
              {formatMessage("settings.doorbell.testKnockLabel")}
            </span>
            <StatusChip
              tone={
                evaluation.knock === "delivered"
                  ? "ok"
                  : evaluation.knock === "waiting"
                    ? "muted"
                    : "warn"
              }
            >
              {evaluation.knock === "delivered"
                ? formatMessage("settings.doorbell.statusOk")
                : evaluation.knock === "waiting"
                  ? formatMessage("settings.doorbell.testRechecking")
                  : formatMessage("settings.doorbell.statusFail")}
            </StatusChip>
            <span className="min-w-0 break-keep text-meta text-ink-muted">
              {evaluation.knock === "delivered"
                ? formatMessage("settings.doorbell.testKnockDelivered")
                : evaluation.knock === "failed"
                  ? formatMessage("settings.doorbell.testKnockFailed")
                  : evaluation.knock === "timed_out"
                    ? formatMessage("settings.doorbell.testKnockTimedOut")
                    : formatMessage("settings.doorbell.testKnockWaiting")}
            </span>
            {evaluation.knockStatus !== undefined && (
              <span className="font-mono text-meta text-ink-muted">
                {evaluation.knockStatus}
              </span>
            )}
          </div>

          {/* 2단계 근거: 에이전트가 실제로 읽으러 온 사실 */}
          <div
            className="flex min-w-0 flex-wrap items-center gap-2"
            data-testid="hosted-doorbell-test-read"
            data-state={evaluation.agentRead}
          >
            <span className="text-meta font-medium text-ink">
              {formatMessage("settings.doorbell.testReadLabel")}
            </span>
            <StatusChip
              tone={
                evaluation.agentRead === "confirmed"
                  ? "ok"
                  : evaluation.agentRead === "waiting"
                    ? "muted"
                    : "warn"
              }
            >
              {evaluation.agentRead === "confirmed"
                ? formatMessage("settings.doorbell.statusOk")
                : evaluation.agentRead === "waiting"
                  ? formatMessage("settings.doorbell.testRechecking")
                  : evaluation.agentRead === "unconfirmed"
                    ? formatMessage("settings.doorbell.testReadStatusUnconfirmed")
                    : formatMessage("settings.doorbell.statusFail")}
            </StatusChip>
            <span className="min-w-0 break-keep text-meta text-ink-muted">
              {evaluation.agentRead === "confirmed"
                ? formatMessage("settings.doorbell.testReadConfirmed")
                : evaluation.agentRead === "unconfirmed"
                  ? evaluation.workSignalOnly
                    ? formatMessage("settings.doorbell.testReadWorkSignalOnly")
                    : formatMessage("settings.doorbell.testReadUnconfirmed")
                  : evaluation.agentRead === "timed_out"
                    ? formatMessage("settings.doorbell.testReadTimedOut")
                    : formatMessage("settings.doorbell.testReadWaiting")}
            </span>
          </div>

          {evaluation.knock === "delivered" &&
            evaluation.agentRead !== "confirmed" && (
              <p
                className="break-keep text-meta text-ink-muted"
                data-testid="hosted-doorbell-test-no-read-evidence"
              >
                {formatMessage("settings.doorbell.testReadNoEvidence")}
              </p>
            )}

          {(!evaluation.settled || evaluation.timedOut) && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-busy={rechecking || undefined}
                onClick={onRecheck}
                data-testid="hosted-doorbell-test-recheck"
              >
                {rechecking
                  ? formatMessage("settings.doorbell.testRechecking")
                  : formatMessage("settings.doorbell.testRecheck")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
