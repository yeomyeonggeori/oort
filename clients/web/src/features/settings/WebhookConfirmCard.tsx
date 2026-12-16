import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/design/ui/button";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { Switch } from "@/design/ui/switch";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

export type WebhookConfirmStep = "external" | "pull_request";

/**
 * S7 확인 카드: 바깥 실행 자리 확인과 PR까지 확인을 명확히 구분한다.
 * - `confirmationKey`가 바뀌면 비밀 확인란을 반드시 초기화한다.
 * - 전송 중(`submitting`)에는 다시 확인하거나 취소(Esc 포함)할 수 없다.
 * - 쓰기 승인 또는 가지 보호가 미확인 상태면 PR까지 확인을 확정할 수 없다.
 */
export function WebhookConfirmCard({
  confirmationKey,
  step,
  agentName,
  writePermissionApproved,
  branchProtectionVerified,
  busy = false,
  submitting = false,
  onConfirmExternal,
  onConfirmPr,
  onCancel,
}: {
  confirmationKey: string;
  step: WebhookConfirmStep;
  agentName: string;
  writePermissionApproved: boolean;
  branchProtectionVerified: boolean;
  busy?: boolean;
  submitting?: boolean;
  onConfirmExternal: () => void;
  onConfirmPr: () => void;
  onCancel: () => void;
}) {
  const formatMessage = useFormatMessage();
  const secretsSwitchId = useId();
  const secretsLabelId = useId();
  const [secretsChecked, setSecretsChecked] = useState(false);
  const [secretsError, setSecretsError] = useState(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEscapeLayer(!submitting, onCancel);

  useEffect(() => {
    setSecretsChecked(false);
    setSecretsError(false);
    cancelRef.current?.focus();
  }, [step, confirmationKey]);

  const commitLocked = busy || submitting;
  const cancelLocked = submitting;
  const prGuardsMet = writePermissionApproved && branchProtectionVerified;

  if (step === "external") {
    return (
      <div
        role="group"
        aria-label={formatMessage("inboundWebhooks.confirm.externalTitle")}
        className="flex min-w-0 flex-col gap-3 rounded-md border border-warn bg-surface-raised p-4"
        data-testid="webhook-confirm-external"
      >
        <p className="break-keep text-body font-semibold text-ink">
          {formatMessage("inboundWebhooks.confirm.externalTitle")}
        </p>
        <p className="break-keep text-body text-ink">
          {formatMessage("inboundWebhooks.confirm.externalLead", {
            agent: agentName,
          })}
        </p>
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("inboundWebhooks.confirm.externalSecretAdvice")}
        </p>
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("inboundWebhooks.confirm.externalAuditNote")}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            aria-disabled={commitLocked || undefined}
            aria-busy={submitting || undefined}
            className={cn(commitLocked && "opacity-50")}
            onClick={() => {
              if (commitLocked) return;
              onConfirmExternal();
            }}
            data-testid="webhook-confirm-external-commit"
          >
            {submitting
              ? formatMessage("inboundWebhooks.form.saving")
              : formatMessage("inboundWebhooks.confirm.externalCommit")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            ref={cancelRef}
            aria-disabled={cancelLocked || undefined}
            className={cn(cancelLocked && "opacity-50")}
            onClick={() => {
              if (cancelLocked) return;
              onCancel();
            }}
            data-testid="webhook-confirm-external-cancel"
          >
            {formatMessage("inboundWebhooks.confirm.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  const writeStatus = writePermissionApproved
    ? formatMessage("inboundWebhooks.form.writePermOk")
    : formatMessage("inboundWebhooks.form.writePermMissing");
  const branchStatus = branchProtectionVerified
    ? formatMessage("inboundWebhooks.form.branchProtectionOk")
    : formatMessage("inboundWebhooks.form.branchProtectionUnknown");
  const prCommitLocked = commitLocked || !prGuardsMet;

  return (
    <div
      role="group"
      aria-label={formatMessage("inboundWebhooks.confirm.prTitle")}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-warn bg-surface-raised p-4"
      data-testid="webhook-confirm-pr"
    >
      <p className="break-keep text-body font-semibold text-ink">
        {formatMessage("inboundWebhooks.confirm.prTitle")}
      </p>
      <p className="break-keep text-body text-ink">
        {formatMessage("inboundWebhooks.confirm.prLead")}
      </p>
      <p className="break-keep text-meta text-ink-muted">
        {formatMessage("inboundWebhooks.confirm.prGuardSummary", {
          writeStatus,
          branchStatus,
        })}
      </p>
      {!prGuardsMet && (
        <p className="break-keep text-meta text-danger" role="alert">
          {formatMessage("inboundWebhooks.confirm.prBlockedReason")}
        </p>
      )}
      <label
        htmlFor={secretsSwitchId}
        className="flex min-w-0 cursor-pointer items-start gap-2 rounded-sm border border-line p-3 hover:bg-surface-hover active:bg-surface-pressed"
      >
        <Switch
          id={secretsSwitchId}
          checked={secretsChecked}
          disabled={submitting}
          labelledBy={secretsLabelId}
          onCheckedChange={(next) => {
            if (submitting) return;
            setSecretsChecked(next);
            if (next) setSecretsError(false);
          }}
          testId="webhook-confirm-pr-secrets-checkbox"
        />
        <span id={secretsLabelId} className="break-keep text-meta text-ink">
          {formatMessage("inboundWebhooks.confirm.prSecretsCheckLabel")}
        </span>
      </label>
      {secretsError && (
        <p className="break-keep text-meta text-danger" role="alert">
          {formatMessage("inboundWebhooks.confirm.prSecretsRequired")}
        </p>
      )}
      <p className="break-keep text-meta text-ink-muted">
        {formatMessage("inboundWebhooks.confirm.prAuditNote")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          aria-disabled={prCommitLocked || undefined}
          aria-busy={submitting || undefined}
          className={cn(prCommitLocked && "opacity-50")}
          onClick={() => {
            if (prCommitLocked) return;
            if (!secretsChecked) {
              setSecretsError(true);
              return;
            }
            onConfirmPr();
          }}
          data-testid="webhook-confirm-pr-commit"
        >
          {submitting
            ? formatMessage("inboundWebhooks.form.saving")
            : formatMessage("inboundWebhooks.confirm.prCommit")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          ref={cancelRef}
          aria-disabled={cancelLocked || undefined}
          className={cn(cancelLocked && "opacity-50")}
          onClick={() => {
            if (cancelLocked) return;
            onCancel();
          }}
          data-testid="webhook-confirm-pr-cancel"
        >
          {formatMessage("inboundWebhooks.confirm.cancel")}
        </Button>
      </div>
    </div>
  );
}
