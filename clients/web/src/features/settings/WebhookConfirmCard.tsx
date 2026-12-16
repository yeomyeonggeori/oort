import { useEffect, useRef, useState } from "react";
import { Button } from "@/design/ui/button";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { useFormatMessage } from "@/i18n/useFormatMessage";

export type WebhookConfirmStep = "external" | "pull_request";

/**
 * S7 확인 카드: 바깥 실행 자리 확인과 PR까지 확인을 명확히 구분한다.
 * 취소(또는 Esc) 시 변경 0건, 확인 시 각 확인 유형별로 감사 1건을 기록하도록 호출부에 전달한다.
 */
export function WebhookConfirmCard({
  step,
  agentName,
  writePermissionApproved,
  branchProtectionVerified,
  onConfirmExternal,
  onConfirmPr,
  onCancel,
}: {
  step: WebhookConfirmStep;
  agentName: string;
  writePermissionApproved: boolean;
  branchProtectionVerified: boolean;
  onConfirmExternal: () => void;
  onConfirmPr: () => void;
  onCancel: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [secretsChecked, setSecretsChecked] = useState(false);
  const [secretsError, setSecretsError] = useState(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEscapeLayer(true, onCancel);

  useEffect(() => {
    setSecretsChecked(false);
    setSecretsError(false);
    cancelRef.current?.focus();
  }, [step]);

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
            onClick={onConfirmExternal}
            data-testid="webhook-confirm-external-commit"
          >
            {formatMessage("inboundWebhooks.confirm.externalCommit")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            ref={cancelRef}
            onClick={onCancel}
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
      <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded-sm border border-line p-3 hover:bg-surface-hover active:bg-surface-pressed">
        <input
          type="checkbox"
          checked={secretsChecked}
          onChange={(event) => {
            setSecretsChecked(event.target.checked);
            if (event.target.checked) setSecretsError(false);
          }}
          className="mt-1 accent-accent press focus-visible:focus-ring"
          data-testid="webhook-confirm-pr-secrets-checkbox"
        />
        <span className="break-keep text-meta text-ink">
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
          onClick={() => {
            if (!secretsChecked) {
              setSecretsError(true);
              return;
            }
            onConfirmPr();
          }}
          data-testid="webhook-confirm-pr-commit"
        >
          {formatMessage("inboundWebhooks.confirm.prCommit")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          ref={cancelRef}
          onClick={onCancel}
          data-testid="webhook-confirm-pr-cancel"
        >
          {formatMessage("inboundWebhooks.confirm.cancel")}
        </Button>
      </div>
    </div>
  );
}
