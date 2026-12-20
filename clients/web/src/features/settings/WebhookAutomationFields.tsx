import { Input } from "@/design/ui/input";
import { Switch } from "@/design/ui/switch";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  automationStageChoices,
  classifyAgentExecutionRisk,
  evaluatePrStageReadiness,
  formatSignalSeverity,
  formatSignalType,
  resolveAssigneeHuman,
  SERVER_LOCKED_EXCLUDED_PATHS,
  SIGNAL_DEFAULT_LIMITS,
  SIGNAL_SEVERITIES,
  SIGNAL_TYPES,
  type AutomationStage,
  type PrRepoCandidate,
  type SignalSeverity,
  type SignalType,
  type WebhookRosterCandidate,
} from "@momo/core/features/webhooks/model";
import { ChoiceRadios, Field, SelectField, StatusChip } from "./SettingsFields";

export interface WebhookAutomationDraft {
  assignedAgentId: string;
  assignedHumanId: string;
  signalType: SignalType;
  signalSeverity: SignalSeverity;
  groupKeyPath: string;
  automationStage: AutomationStage;
  allowedRepoIds: number[];
  excludedPathsText: string;
}

export function WebhookAutomationFields({
  idPrefix,
  draft,
  onChange,
  agents,
  humans,
  actorMemberId,
  actorDisplayName,
  repos,
  busy,
}: {
  idPrefix: string;
  draft: WebhookAutomationDraft;
  onChange: (next: WebhookAutomationDraft) => void;
  agents: readonly WebhookRosterCandidate[];
  humans: readonly WebhookRosterCandidate[];
  actorMemberId: string;
  actorDisplayName?: string;
  repos: readonly PrRepoCandidate[];
  busy: boolean;
}) {
  const formatMessage = useFormatMessage();

  const selectedAgent =
    draft.assignedAgentId !== ""
      ? agents.find((a) => a.id === draft.assignedAgentId) ?? null
      : null;
  const agentIneligible = draft.assignedAgentId !== "" && selectedAgent === null;
  const humanIneligible =
    draft.assignedHumanId !== "" &&
    !humans.some((h) => h.id === draft.assignedHumanId);

  const executionRisk = selectedAgent
    ? classifyAgentExecutionRisk(selectedAgent)
    : null;
  const resolvedAssignee = selectedAgent
    ? resolveAssigneeHuman({
        selectedHumanId: draft.assignedHumanId || undefined,
        assignedAgent: selectedAgent,
        eligibleHumans: humans,
        actorMemberId,
        actorDisplayName,
      })
    : null;

  const prReadiness = evaluatePrStageReadiness({
    selectedRepoIds: draft.allowedRepoIds,
    repos,
  });
  const summaryWriteApproved = prReadiness.hasSelectedRepos
    ? prReadiness.writePermissionApproved
    : repos.some((r) => r.writePermissionsAccepted === true);

  const agentChoices = [
    { id: "", label: formatMessage("inboundWebhooks.form.agentNone") },
    ...agents.map((a) => ({
      id: a.id,
      label: a.handle ? `${a.displayName} (@${a.handle})` : a.displayName,
    })),
  ];

  const humanChoices = [
    { id: "", label: formatMessage("inboundWebhooks.form.assigneeAutoOption") },
    ...humans.map((h) => ({
      id: h.id,
      label: h.handle ? `${h.displayName} (@${h.handle})` : h.displayName,
    })),
  ];

  const signalTypeChoices = SIGNAL_TYPES.map((type) => ({
    id: type,
    label: formatSignalType(formatMessage, type),
  }));

  const severityChoices = SIGNAL_SEVERITIES.map((sev) => ({
    id: sev,
    label: formatSignalSeverity(formatMessage, sev),
  }));

  function toggleRepo(repoId: number) {
    const exists = draft.allowedRepoIds.includes(repoId);
    const nextIds = exists
      ? draft.allowedRepoIds.filter((id) => id !== repoId)
      : [...draft.allowedRepoIds, repoId];
    onChange({ ...draft, allowedRepoIds: nextIds });
  }

  function assigneePreviewText(): string | null {
    if (!resolvedAssignee) return null;
    if (resolvedAssignee.source === "explicit") {
      return resolvedAssignee.needsAcceptance
        ? formatMessage("inboundWebhooks.form.assigneePreviewOther", {
            name: resolvedAssignee.displayName,
          })
        : formatMessage("inboundWebhooks.form.assigneePreviewSelf");
    }
    if (resolvedAssignee.source === "agent_owner") {
      return resolvedAssignee.needsAcceptance
        ? formatMessage("inboundWebhooks.form.assigneePreviewOwner", {
            name: resolvedAssignee.displayName,
          })
        : formatMessage("inboundWebhooks.form.assigneePreviewOwnerSelf");
    }
    return formatMessage("inboundWebhooks.form.assigneePreviewAdminFallback", {
      name: resolvedAssignee.displayName,
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SelectField
        id={`${idPrefix}-agent`}
        label={formatMessage("inboundWebhooks.form.agentLabel")}
        hint={formatMessage("inboundWebhooks.form.agentHint")}
        value={draft.assignedAgentId}
        choices={agentChoices}
        onChange={(nextAgentId) =>
          onChange({
            ...draft,
            assignedAgentId: nextAgentId,
            automationStage:
              nextAgentId === ""
                ? "notify_only"
                : draft.automationStage === "notify_only"
                  ? "open_work"
                  : draft.automationStage,
          })
        }
        busy={busy}
        testId={`${idPrefix}-agent`}
      />

      {agentIneligible ? (
        <p
          className="break-keep rounded-md border border-danger bg-surface-hover px-3 py-2 text-meta text-danger"
          role="alert"
          data-testid={`${idPrefix}-agent-ineligible-notice`}
        >
          {formatMessage("inboundWebhooks.form.agentIneligibleNotice")}
        </p>
      ) : !selectedAgent ? (
        <p
          className="break-keep rounded-md border border-line bg-surface-muted px-3 py-2 text-meta text-ink-muted"
          data-testid={`${idPrefix}-automation-collapsed`}
        >
          {formatMessage("inboundWebhooks.form.automationCollapsedNote")}
        </p>
      ) : (
        <div
          className="flex min-w-0 flex-col gap-3 rounded-md border border-line bg-surface p-3"
          data-testid={`${idPrefix}-automation-panel`}
        >
          <p className="text-body font-medium text-ink">
            {formatMessage("inboundWebhooks.form.automationLegend")}
          </p>

          {executionRisk === "unknown" && (
            <p
              className="break-keep rounded-sm border border-danger bg-surface-hover px-3 py-2 text-meta text-danger"
              role="alert"
              data-testid={`${idPrefix}-unknown-execution-place-notice`}
            >
              {formatMessage("inboundWebhooks.form.unknownExecutionPlaceNotice")}
            </p>
          )}

          {executionRisk === "same_server_tool_unrestricted" && (
            <p
              className="break-keep rounded-sm border border-warn bg-surface-hover px-3 py-2 text-meta text-ink"
              data-testid={`${idPrefix}-same-server-tool-caution`}
            >
              {formatMessage("inboundWebhooks.form.sameServerToolCaution")}
            </p>
          )}

          {executionRisk === "external_host" && (
            <p
              className="break-keep rounded-sm border border-warn bg-surface-hover px-3 py-2 text-meta text-ink"
              data-testid={`${idPrefix}-external-host-notice`}
            >
              {formatMessage("inboundWebhooks.form.externalHostNotice")}
            </p>
          )}

          <div className="flex min-w-0 flex-col gap-1">
            <SelectField
              id={`${idPrefix}-assignee`}
              label={formatMessage("inboundWebhooks.form.assigneeLabel")}
              hint={formatMessage("inboundWebhooks.form.assigneeHint")}
              value={draft.assignedHumanId}
              choices={humanChoices}
              onChange={(nextHumanId) =>
                onChange({ ...draft, assignedHumanId: nextHumanId })
              }
              busy={busy}
              testId={`${idPrefix}-assignee`}
            />
            {humanIneligible ? (
              <p
                className="break-keep text-meta text-danger"
                role="alert"
                data-testid={`${idPrefix}-human-ineligible-notice`}
              >
                {formatMessage("inboundWebhooks.form.humanIneligibleNotice")}
              </p>
            ) : (
              assigneePreviewText() && (
                <p
                  className="break-keep text-meta text-ink-muted"
                  data-testid={`${idPrefix}-assignee-preview`}
                >
                  {assigneePreviewText()}
                </p>
              )
            )}
          </div>

          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectField
              id={`${idPrefix}-signal-type`}
              label={formatMessage("inboundWebhooks.form.signalTypeLabel")}
              value={draft.signalType}
              choices={signalTypeChoices}
              onChange={(next) =>
                onChange({ ...draft, signalType: next as SignalType })
              }
              busy={busy}
              testId={`${idPrefix}-signal-type`}
            />
            <SelectField
              id={`${idPrefix}-severity`}
              label={formatMessage("inboundWebhooks.form.severityLabel")}
              value={draft.signalSeverity}
              choices={severityChoices}
              onChange={(next) =>
                onChange({ ...draft, signalSeverity: next as SignalSeverity })
              }
              busy={busy}
              testId={`${idPrefix}-severity`}
            />
          </div>

          <Field
            label={formatMessage("inboundWebhooks.form.groupKeyLabel")}
            htmlFor={`${idPrefix}-group-key`}
            hint={formatMessage("inboundWebhooks.form.groupKeyHint")}
          >
            <Input
              id={`${idPrefix}-group-key`}
              value={draft.groupKeyPath}
              onChange={(event) =>
                onChange({ ...draft, groupKeyPath: event.target.value })
              }
              placeholder={formatMessage("inboundWebhooks.form.groupKeyPlaceholder")}
              className="w-full max-w-pane"
              data-testid={`${idPrefix}-group-key`}
            />
          </Field>

          <ChoiceRadios
            name={`${idPrefix}-stage`}
            legend={formatMessage("inboundWebhooks.form.stageLegend")}
            choices={automationStageChoices(formatMessage)}
            value={draft.automationStage}
            onChange={(next) =>
              onChange({ ...draft, automationStage: next as AutomationStage })
            }
            busy={busy}
            testId={`${idPrefix}-stage`}
          />

          {draft.automationStage === "pull_request" && (
            <p
              className="break-keep text-meta text-ink-muted"
              data-testid={`${idPrefix}-no-auto-merge-notice`}
            >
              {formatMessage("inboundWebhooks.form.noAutoMergeNotice")}
            </p>
          )}

          <div className="flex min-w-0 flex-col gap-2" data-testid={`${idPrefix}-repos`}>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-body font-medium text-ink">
                {formatMessage("inboundWebhooks.form.reposLegend")}
              </span>
              <span data-testid={`${idPrefix}-write-perm-status`}>
                <StatusChip tone={summaryWriteApproved ? "ok" : "warn"}>
                  {summaryWriteApproved
                    ? formatMessage("inboundWebhooks.form.writePermOk")
                    : formatMessage("inboundWebhooks.form.writePermMissing")}
                </StatusChip>
              </span>
            </div>

            {repos.length === 0 ? (
              <p className="break-keep text-meta text-ink-muted">
                {formatMessage("inboundWebhooks.form.reposEmpty")}
              </p>
            ) : (
              <ul
                className="flex flex-col rounded-md border border-line"
                data-testid={`${idPrefix}-repo-list`}
              >
                {repos.map((repo) => {
                  const checked = draft.allowedRepoIds.includes(repo.repoId);
                  const repoWriteOk = repo.writePermissionsAccepted === true;
                  const switchId = `${idPrefix}-repo-${repo.repoId}`;
                  const labelId = `${switchId}-label`;
                  return (
                    <li
                      key={repo.repoId}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 last:border-b-0"
                    >
                      <label
                        htmlFor={switchId}
                        className="flex min-w-0 cursor-pointer items-center gap-2 rounded-sm active:bg-surface-pressed"
                      >
                        <Switch
                          id={switchId}
                          checked={checked}
                          onCheckedChange={() => toggleRepo(repo.repoId)}
                          labelledBy={labelId}
                          testId={switchId}
                        />
                        <span id={labelId} className="min-w-0 truncate text-body text-ink">
                          {repo.fullName}
                        </span>
                      </label>
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span data-testid={`${idPrefix}-write-perm-${repo.repoId}`}>
                          <StatusChip tone={repoWriteOk ? "ok" : "warn"}>
                            {repoWriteOk
                              ? formatMessage("inboundWebhooks.form.writePermOk")
                              : formatMessage("inboundWebhooks.form.writePermMissing")}
                          </StatusChip>
                        </span>
                        <span data-testid={`${idPrefix}-branch-protection-${repo.repoId}`}>
                          <StatusChip
                            tone={repo.branchProtectionVerified ? "ok" : "warn"}
                          >
                            {repo.branchProtectionVerified
                              ? formatMessage("inboundWebhooks.form.branchProtectionOk")
                              : formatMessage("inboundWebhooks.form.branchProtectionUnknown")}
                          </StatusChip>
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {draft.automationStage === "pull_request" &&
              prReadiness.missingRepoIds.length > 0 && (
                <p
                  className="break-keep text-meta text-danger"
                  role="alert"
                  data-testid={`${idPrefix}-missing-repos-notice`}
                >
                  {formatMessage("inboundWebhooks.form.missingSelectedRepos")}
                </p>
              )}

            {draft.automationStage === "pull_request" && !prReadiness.canEnablePrStage && (
              <p
                className="break-keep text-meta text-warn"
                data-testid={`${idPrefix}-pr-readiness-blocked`}
              >
                {formatMessage("inboundWebhooks.form.prReadinessBlocked")}
              </p>
            )}
          </div>

          <div
            className="flex min-w-0 flex-col gap-2"
            data-testid={`${idPrefix}-excluded-paths`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-body font-medium text-ink">
                {formatMessage("inboundWebhooks.form.excludedPathsLabel")}
              </span>
              {SERVER_LOCKED_EXCLUDED_PATHS.map((lockedPath) => (
                <span
                  key={lockedPath}
                  className="rounded-sm border border-line bg-surface-muted px-2 py-px font-mono text-meta text-ink-muted"
                  data-testid={`${idPrefix}-excluded-github-locked`}
                >
                  {formatMessage("inboundWebhooks.form.excludedPathsFixed")}
                </span>
              ))}
            </div>
            <Field
              label={formatMessage("inboundWebhooks.form.excludedPathsLabel")}
              htmlFor={`${idPrefix}-excluded-input`}
              hint={formatMessage("inboundWebhooks.form.excludedPathsHint")}
            >
              <Input
                id={`${idPrefix}-excluded-input`}
                value={draft.excludedPathsText}
                onChange={(event) =>
                  onChange({ ...draft, excludedPathsText: event.target.value })
                }
                placeholder={formatMessage("inboundWebhooks.form.excludedPathsPlaceholder")}
                className="w-full max-w-pane"
                data-testid={`${idPrefix}-excluded-input`}
              />
            </Field>
          </div>

          <div
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-surface-muted px-3 py-2"
            data-testid={`${idPrefix}-default-limits`}
          >
            <span className="text-meta font-medium text-ink">
              {formatMessage("inboundWebhooks.form.limitsTitle")}
            </span>
            <span className="break-keep text-meta text-ink-muted" data-numeric>
              {formatMessage("inboundWebhooks.form.limitsSummary", {
                hourly: SIGNAL_DEFAULT_LIMITS.hourlyRuns,
                daily: SIGNAL_DEFAULT_LIMITS.dailyRuns,
                dailyPr: SIGNAL_DEFAULT_LIMITS.dailyPrs,
              })}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
