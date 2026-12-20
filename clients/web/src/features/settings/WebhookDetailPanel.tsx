import { useQuery } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { formatDay } from "@momo/core/features/settings/model";
import {
  buildWebhookRequestSnippet,
  canAcceptWebhookAssignment,
  effectiveExcludedPaths,
  formatAutomationStage,
  formatDeliveryRejectionCode,
  formatSignalSeverity,
  formatSignalType,
  formatWebhookFailureMessage,
  SIGNAL_DEFAULT_LIMITS,
  WEBHOOK_DELIVERY_LOG_LIMIT,
  type TestWebhookSignalResult,
  type WebhookInstallation,
} from "@momo/core/features/webhooks/model";
import { CopyButton, StatusChip } from "./SettingsFields";
import { webhookDeliveriesQuery } from "./webhookCredentialScope";

export function WebhookDetailPanel({
  workspaceId,
  memberId,
  installation,
  receiveUrl,
  agentName,
  humanName,
  tempAdminName,
  offline,
  busy,
  testing,
  testResult,
  onSendTest,
  onAcceptAssignee,
  onDeclineAssignee,
}: {
  workspaceId: string;
  memberId: string;
  installation: WebhookInstallation;
  receiveUrl: string | null;
  agentName?: string;
  humanName?: string;
  tempAdminName?: string;
  offline: boolean;
  busy: boolean;
  testing: boolean;
  testResult?: TestWebhookSignalResult | null;
  onSendTest: () => void;
  onAcceptAssignee: () => void;
  onDeclineAssignee: () => void;
}) {
  const formatMessage = useFormatMessage();
  const deliveries = useQuery(
    webhookDeliveriesQuery(workspaceId, installation.id, true)
  );
  const limits = installation.limits ?? SIGNAL_DEFAULT_LIMITS;
  const excludedPaths = effectiveExcludedPaths(installation.excludedPaths ?? []);
  const canAccept = canAcceptWebhookAssignment(installation, memberId);
  const snippet = buildWebhookRequestSnippet(installation.mode, receiveUrl);
  const testLocked = offline || (busy && !testing) || installation.status === "revoked";
  const assigneeLocked = offline || busy;

  return (
    <div
      className="flex min-w-0 flex-col gap-3 rounded-sm border border-line bg-surface p-3"
      data-testid={`webhook-detail-${installation.id}`}
    >
      {installation.assignedAgentId && (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-ink-muted">
            {agentName && (
              <span>
                {formatMessage("inboundWebhooks.row.assignedAgentMeta", {
                  name: agentName,
                })}
              </span>
            )}
            {humanName && (
              <span>
                {formatMessage("inboundWebhooks.row.assignedHumanMeta", {
                  name: humanName,
                })}
              </span>
            )}
            {installation.automationStage && (
              <span>
                {formatMessage("inboundWebhooks.row.stageMeta", {
                  stage: formatAutomationStage(
                    formatMessage,
                    installation.automationStage
                  ),
                })}
              </span>
            )}
            {installation.signalType && (
              <span>
                {formatSignalType(formatMessage, installation.signalType)}
              </span>
            )}
            {installation.signalSeverity && (
              <span>
                {formatSignalSeverity(formatMessage, installation.signalSeverity)}
              </span>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-ink-muted">
            <span data-numeric>
              {formatMessage("inboundWebhooks.form.limitsSummary", {
                hourly: limits.hourlyRuns,
                daily: limits.dailyRuns,
                dailyPr: limits.dailyPrs,
              })}
            </span>
            <span className="font-mono text-meta">
              {excludedPaths.join(", ")}
            </span>
          </div>

          {installation.assignedHumanStatus === "pending" && humanName && (
            <div
              className="flex min-w-0 flex-col gap-2 rounded-sm border border-warn bg-surface-hover p-2"
              data-testid={`webhook-assignee-pending-${installation.id}`}
            >
              <p className="break-keep text-meta text-ink">
                {formatMessage("inboundWebhooks.row.assigneeTempNote", {
                  nominee: humanName,
                  admin: tempAdminName ?? "-",
                })}
              </p>
              {canAccept && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    aria-disabled={assigneeLocked || undefined}
                    className={cn(assigneeLocked && "opacity-50")}
                    onClick={() => {
                      if (assigneeLocked) return;
                      onAcceptAssignee();
                    }}
                    data-testid={`webhook-assignee-accept-${installation.id}`}
                  >
                    {formatMessage("inboundWebhooks.row.assigneeAcceptAction")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-disabled={assigneeLocked || undefined}
                    className={cn(assigneeLocked && "opacity-50")}
                    onClick={() => {
                      if (assigneeLocked) return;
                      onDeclineAssignee();
                    }}
                    data-testid={`webhook-assignee-decline-${installation.id}`}
                  >
                    {formatMessage("inboundWebhooks.row.assigneeDeclineAction")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {installation.status !== "revoked" && (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-disabled={testLocked || undefined}
              aria-busy={testing || undefined}
              className={cn(testLocked && "opacity-50")}
              onClick={() => {
                if (testLocked || testing) return;
                onSendTest();
              }}
              data-testid={`webhook-test-${installation.id}`}
            >
              {testing
                ? formatMessage("inboundWebhooks.row.testingSignal")
                : formatMessage("inboundWebhooks.row.testSignalAction")}
            </Button>
          </div>

          {testResult && (
            <p
              className="break-keep rounded-sm border border-ok bg-surface-hover px-3 py-2 text-meta text-ink"
              role="status"
              data-testid={`webhook-test-result-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.row.testSignalDone", {
                jobs: testResult.jobsCreated,
                prs: testResult.prsCreated,
              })}
            </p>
          )}
        </div>
      )}

      <div
        className="flex min-w-0 flex-col gap-2"
        data-testid={`webhook-deliveries-${installation.id}`}
      >
        <p className="break-keep text-meta font-medium text-ink">
          {formatMessage("inboundWebhooks.row.deliveriesTitle", {
            limit: WEBHOOK_DELIVERY_LOG_LIMIT,
          })}
        </p>
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("inboundWebhooks.row.deliveriesNoBodyNote")}
        </p>
        {deliveries.isPending ? (
          <p className="text-meta text-ink-muted">
            {formatMessage("inboundWebhooks.row.deliveriesLoading")}
          </p>
        ) : deliveries.isError ? (
          <p className="break-keep text-meta text-danger" role="alert">
            {formatWebhookFailureMessage(
              formatMessage,
              "deliveries",
              deliveries.error
            )}
          </p>
        ) : deliveries.data.length === 0 ? (
          <p className="text-meta text-ink-muted">
            {formatMessage("inboundWebhooks.row.deliveriesEmpty")}
          </p>
        ) : (
          <ul
            className="flex max-h-60 flex-col overflow-y-auto rounded-sm border border-line"
            data-testid={`webhook-delivery-list-${installation.id}`}
          >
            {deliveries.data.map((entry) => (
              <li
                key={entry.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-meta last:border-b-0"
                data-testid="webhook-delivery-item"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {entry.outcome === "test" ? (
                    <StatusChip tone="muted">
                      {formatMessage("inboundWebhooks.row.deliveriesTestBadge")}
                    </StatusChip>
                  ) : (
                    <StatusChip tone={entry.outcome === "accepted" ? "ok" : "warn"}>
                      {entry.outcome === "accepted"
                        ? formatMessage("inboundWebhooks.row.deliveriesOutcomeAccepted")
                        : formatDeliveryRejectionCode(
                            formatMessage,
                            entry.rejectionCode
                          )}
                    </StatusChip>
                  )}
                  <span className="text-ink-muted" data-numeric>
                    {formatDay(entry.receivedAtMs)}
                  </span>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-ink-muted">
                  <span data-numeric>
                    {formatMessage("inboundWebhooks.row.deliveriesMeta", {
                      bytes: entry.bodyBytes,
                      redacted: entry.redactedCount,
                    })}
                  </span>
                  {entry.signalId && (
                    <span className="font-mono">
                      {formatMessage("inboundWebhooks.row.deliveriesSignalId", {
                        id: entry.signalId,
                      })}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-meta font-medium text-ink">
            {formatMessage("inboundWebhooks.row.snippetTitle")}
          </span>
          <CopyButton
            value={snippet}
            label={formatMessage("inboundWebhooks.row.snippetCopyAction")}
            testId={`webhook-snippet-copy-${installation.id}`}
          />
        </div>
        <pre className="overflow-x-auto rounded-sm border border-line bg-surface-muted p-2 font-mono text-meta text-ink">
          <code>{snippet}</code>
        </pre>
      </div>
    </div>
  );
}
