import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { useEscapeGuard, useEscapeLayer } from "@/design/ui/escapeLayer";
import { cn } from "@/design/lib/cn";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  channelLabel,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import { formatDay } from "@momo/core/features/settings/model";
import {
  createWebhookInstallation,
  respondWebhookAssignee,
  revokeWebhookInstallation,
  rotateWebhookSecret,
  sendTestWebhookSignal,
  updateWebhookInstallation,
  type CreateWebhookInput,
  type UpdateWebhookInput,
} from "@momo/core/features/webhooks/api";
import {
  buildConfirmationAuditEvents,
  canManageInboundWebhooks,
  eligibleAgentsForChannel,
  eligibleHumansForChannel,
  evaluatePrStageReadiness,
  formatAutomationPausedReason,
  formatRevealDetailRows,
  formatRevealHeadline,
  formatRevealWarning,
  formatWebhookDateLabel,
  formatWebhookFailureMessage,
  formatWebhookIngressNotes,
  formatWebhookLabelIssue,
  formatWebhookModeName,
  formatWebhookStatusChip,
  installationReceiveUrl,
  isSelectableWebhookChannel,
  isUrlSecretMode,
  isWebhookOperatorDenied,
  normalizeExcludedPaths,
  normalizeWebhookLabel,
  overlapSecondsForChoice,
  parseRevealedCredential,
  parseRevokedInstallation,
  parseTestWebhookSignal,
  parseUpdatedInstallation,
  requiredConfirmationsForSave,
  resolveAssigneeHuman,
  resolveReceiveUrl,
  webhookLabelIssue,
  webhookModeChoices,
  WEBHOOK_LABEL_MAX,
  type RevealedWebhookCredential,
  type TestWebhookSignalResult,
  type WebhookInstallation,
  type WebhookMode,
  type WebhookRosterCandidate,
  type WebhookRotateOverlapChoice,
} from "@momo/core/features/webhooks/model";
import {
  ChoiceRadios,
  CopyButton,
  Field,
  KeyValueRows,
  OperatorNotice,
  SectionShell,
  SelectField,
  SETTINGS_COLLAPSIBLE_CARD_CLASS,
  SETTINGS_COLLAPSIBLE_SUMMARY_CLASS,
  StatusChip,
  Subsection,
} from "./SettingsFields";
import {
  CREDENTIAL_MUTATION_SCOPE,
  purgeWebhookCredentials,
  webhookDeliveriesQueryKey,
  webhookGithubReposQuery,
  webhookListQuery,
  webhookListQueryKey,
} from "./webhookCredentialScope";
import {
  WebhookAutomationFields,
  type WebhookAutomationDraft,
} from "./WebhookAutomationFields";
import {
  WebhookConfirmCard,
  type WebhookConfirmStep,
} from "./WebhookConfirmCard";
import { WebhookDetailPanel } from "./WebhookDetailPanel";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";

// =============================================================================
// 들어오는 주소 (#1202 · #7469, ADR-0115 증보 1, ADR-0235 D2~D3 · D6~D10, S5~S7).
//
// 1. 모든 쿼리 옵션은 모듈 스코프(./webhookCredentialScope.ts)에서 가져온다.
// 2. 모든 mutation은 CREDENTIAL_MUTATION_SCOPE를 달고 언마운트 시 동기 purge한다.
// 3. 한 번만 보이는 주소·서명 비밀은 닫힌 뒤 재노출 0건, Esc는 카드를 닫지 않는다.
// 4. 바깥 실행 자리 확인과 PR까지 확인은 별개 단계이며 취소 시 변경 0건, 확인 시 각 감사 1건.
// =============================================================================

interface Revealed {
  credential: RevealedWebhookCredential;
  from: "create" | "rotate";
}

interface RotateVariables {
  id: string;
  installation: WebhookInstallation;
  overlapSeconds: number;
}

interface PendingSaveConfirmation {
  mode: "create" | "edit";
  installationId?: string;
  createInput?: CreateWebhookInput;
  updateInput?: UpdateWebhookInput;
  agentName: string;
  writePermissionApproved: boolean;
  branchProtectionVerified: boolean;
  needsExternal: boolean;
  needsPr: boolean;
  confirmedExternal: boolean;
  confirmedPr: boolean;
  step: WebhookConfirmStep;
}

function emptyAutomationDraft(): WebhookAutomationDraft {
  return {
    assignedAgentId: "",
    assignedHumanId: "",
    signalType: "other",
    signalSeverity: "normal",
    groupKeyPath: "",
    automationStage: "notify_only",
    allowedRepoIds: [],
    excludedPathsText: "",
  };
}

function draftFromInstallation(installation: WebhookInstallation): WebhookAutomationDraft {
  return {
    assignedAgentId: installation.assignedAgentId ?? "",
    assignedHumanId: installation.assignedHumanId ?? "",
    signalType: installation.signalType ?? "other",
    signalSeverity: installation.signalSeverity ?? "normal",
    groupKeyPath: installation.groupKeyPath ?? "",
    automationStage: installation.automationStage ?? (installation.assignedAgentId ? "open_work" : "notify_only"),
    allowedRepoIds: installation.allowedRepoIds ? [...installation.allowedRepoIds] : [],
    excludedPathsText: (installation.excludedPaths ?? []).join(", "),
  };
}

export function WebhookSection({
  workspaceId,
  memberId,
  offline,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
}) {
  const client = useQueryClient();
  const webhooks = useQuery(webhookListQuery(workspaceId));
  const { groups } = useChannels(workspaceId);
  const { directory, data: rosterData } = useDirectory(workspaceId);
  const formatMessage = useFormatMessage();

  const [channelId, setChannelId] = useState("");
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<WebhookMode>("native");
  const [automation, setAutomation] = useState<WebhookAutomationDraft>(
    emptyAutomationDraft
  );
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<WebhookAutomationDraft>(
    emptyAutomationDraft
  );
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingSaveConfirmation | null>(null);
  const [labelError, setLabelError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [changedRowId, setChangedRowId] = useState<string | null>(null);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, TestWebhookSignalResult>
  >({});

  const revealRef = useRef<HTMLDivElement | null>(null);
  const labelRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (revealed && revealRef.current) {
      revealRef.current.focus({ preventScroll: true });
      revealRef.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [revealed]);

  useEffect(() => () => void purgeWebhookCredentials(client), [client]);

  useEscapeGuard(revealed !== null);

  const rosterMembers = useMemo<WebhookRosterCandidate[]>(
    () => (rosterData ?? []) as WebhookRosterCandidate[],
    [rosterData]
  );

  const callerMember = useMemo(
    () =>
      rosterMembers.find(
        (m) => m.id.toLowerCase() === memberId.toLowerCase()
      ) ?? null,
    [rosterMembers, memberId]
  );

  const operatorAllowed = canManageInboundWebhooks(callerMember);

  // DM · 그룹 DM · 기밀 채널 · 보관 채널 · 미가입 비공개 채널은 0건으로 걸러낸다.
  const eligibleChannels = useMemo(
    () =>
      groups.channels.filter((channel) =>
        isSelectableWebhookChannel(channel, memberId)
      ),
    [groups.channels, memberId]
  );

  const channelChoices = useMemo(
    () =>
      eligibleChannels.map((channel) => ({
        id: channel.id,
        label: `#${channelLabel(formatMessage, channel, directory, memberId)}`,
      })),
    [eligibleChannels, formatMessage, directory, memberId]
  );

  const targetChannelId = channelId || channelChoices[0]?.id || "";
  const targetChannel = eligibleChannels.find((c) => c.id === targetChannelId);

  const channelAgents = useMemo(
    () =>
      eligibleAgentsForChannel(
        rosterMembers,
        targetChannelId,
        targetChannel?.memberIds
      ),
    [rosterMembers, targetChannelId, targetChannel?.memberIds]
  );

  const channelHumans = useMemo(
    () =>
      eligibleHumansForChannel(
        rosterMembers,
        targetChannelId,
        targetChannel?.memberIds
      ),
    [rosterMembers, targetChannelId, targetChannel?.memberIds]
  );

  const needsGithubQuery =
    automation.assignedAgentId !== "" || editingRowId !== null;
  const githubReposQuery = useQuery(
    webhookGithubReposQuery(workspaceId, needsGithubQuery)
  );
  const githubRepos = githubReposQuery.data?.repos ?? [];
  const writePermissionApproved =
    githubReposQuery.data?.writePermissionApproved ?? false;

  const serverBaseUrl = resolveServerBaseUrl();

  const create = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (input: CreateWebhookInput) => {
      const wire = await createWebhookInstallation(workspaceId, input);
      return parseRevealedCredential(wire, {
        channelId: input.channelId,
        mode: input.mode as WebhookMode,
      });
    },
    onSuccess: (credential) => {
      setRevealed({ credential, from: "create" });
      setCreateError(null);
      setLabel("");
      setAutomation(emptyAutomationDraft());
      setPendingConfirm(null);
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) => {
      setPendingConfirm(null);
      setCreateError(formatWebhookFailureMessage(formatMessage, "create", error));
    },
  });

  const rotate = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    onMutate: () => {
      setRevealed(null);
      purgeWebhookCredentials(client);
    },
    mutationFn: async (vars: RotateVariables) => {
      const wire = await rotateWebhookSecret(
        workspaceId,
        vars.installation.id,
        vars.overlapSeconds
      );
      return parseRevealedCredential(wire, {
        installationId: vars.installation.id,
      });
    },
    onSuccess: (credential) => {
      setRevealed({ credential, from: "rotate" });
      setRowError(null);
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) =>
      setRowError(formatWebhookFailureMessage(formatMessage, "rotate", error)),
  });

  const revoke = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (installation: WebhookInstallation) =>
      parseRevokedInstallation(
        await revokeWebhookInstallation(workspaceId, installation.id),
        installation.id
      ),
    onSuccess: (installation) => {
      setRowError(null);
      if (revealed?.credential.installation.id === installation.id) {
        setRevealed(null);
        purgeWebhookCredentials(client);
      }
      setChangedRowId(installation.id);
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) =>
      setRowError(formatWebhookFailureMessage(formatMessage, "revoke", error)),
  });

  const update = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (vars: { id: string; input: UpdateWebhookInput }) =>
      parseUpdatedInstallation(
        await updateWebhookInstallation(workspaceId, vars.id, vars.input),
        vars.id
      ),
    onSuccess: () => {
      setRowError(null);
      setEditingRowId(null);
      setPendingConfirm(null);
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) => {
      setPendingConfirm(null);
      setRowError(formatWebhookFailureMessage(formatMessage, "update", error));
    },
  });

  const testSignal = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (installation: WebhookInstallation) => ({
      id: installation.id,
      result: parseTestWebhookSignal(
        await sendTestWebhookSignal(workspaceId, installation.id)
      ),
    }),
    onSuccess: ({ id, result }) => {
      setRowError(null);
      setTestResults((prev) => ({ ...prev, [id]: result }));
      void client.invalidateQueries({
        queryKey: webhookDeliveriesQueryKey(workspaceId, id),
      });
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) =>
      setRowError(formatWebhookFailureMessage(formatMessage, "test", error)),
  });

  const assigneeDecision = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (vars: {
      id: string;
      decision: "accept" | "decline";
    }) =>
      parseUpdatedInstallation(
        await respondWebhookAssignee(workspaceId, vars.id, vars.decision),
        vars.id
      ),
    onSuccess: () => {
      setRowError(null);
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) =>
      setRowError(formatWebhookFailureMessage(formatMessage, "assignee", error)),
  });

  function forgetCredential() {
    const from = revealed?.from;
    const installationId = revealed?.credential.installation.id;
    setRevealed(null);
    purgeWebhookCredentials(client);
    if (from === "rotate" && installationId) {
      const trigger = document.querySelector<HTMLElement>(
        `[data-testid="webhook-rotate-${installationId}"]`
      );
      if (trigger) {
        trigger.focus();
        return;
      }
    }
    labelRef.current?.focus();
  }

  const busy =
    create.isPending ||
    rotate.isPending ||
    revoke.isPending ||
    update.isPending ||
    testSignal.isPending ||
    assigneeDecision.isPending;
  const creating = create.isPending;
  const noChannels = channelChoices.length === 0;
  const createLocked = offline || noChannels || (busy && !creating);
  const rotatingId = rotate.isPending ? rotate.variables?.id : undefined;
  const revokingId = revoke.isPending ? revoke.variables?.id : undefined;
  const testingId = testSignal.isPending ? testSignal.variables?.id : undefined;
  const offlineReasonId = useId();
  const busyReasonId = useId();
  const createOfflineReasonId = useId();
  const createNoChannelReasonId = useId();
  const createBusyReasonId = useId();

  function createLockReason(): string | undefined {
    if (offline) return createOfflineReasonId;
    if (noChannels) return createNoChannelReasonId;
    return busy && !creating ? createBusyReasonId : undefined;
  }

  function buildCreateInputFromDraft(
    draft: WebhookAutomationDraft,
    confirmations?: CreateWebhookInput["confirmations"]
  ): CreateWebhookInput {
    const base: CreateWebhookInput = {
      channelId: targetChannelId,
      mode,
      label: normalizeWebhookLabel(label),
    };
    if (!draft.assignedAgentId) return base;
    const assignedAgent =
      channelAgents.find((a) => a.id === draft.assignedAgentId) ?? null;
    const resolved = resolveAssigneeHuman({
      selectedHumanId: draft.assignedHumanId || undefined,
      assignedAgent,
      eligibleHumans: channelHumans,
      actorMemberId: memberId,
      actorDisplayName: callerMember?.displayName,
    });
    return {
      ...base,
      assignedAgentId: draft.assignedAgentId,
      assignedHumanId: resolved.humanId,
      signalType: draft.signalType,
      signalSeverity: draft.signalSeverity,
      groupKeyPath: draft.groupKeyPath.trim() || undefined,
      automationStage: draft.automationStage,
      allowedRepoIds: draft.allowedRepoIds,
      excludedPaths: normalizeExcludedPaths(draft.excludedPathsText),
      ...(confirmations ? { confirmations } : {}),
    };
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (createLocked || creating) return;
    const issue = webhookLabelIssue(label);
    if (issue) {
      setLabelError(formatWebhookLabelIssue(formatMessage, issue));
      labelRef.current?.focus();
      return;
    }
    if (!targetChannelId) {
      setCreateError(formatMessage("inboundWebhooks.form.channelRequired"));
      return;
    }
    setLabelError(null);
    setCreateError(null);

    const assignedAgent =
      automation.assignedAgentId !== ""
        ? channelAgents.find((a) => a.id === automation.assignedAgentId) ?? null
        : null;
    const required = requiredConfirmationsForSave({
      assignedAgent,
      automationStage: automation.automationStage,
    });
    const input = buildCreateInputFromDraft(automation);

    if (required.needsExternalConfirm || required.needsPrConfirm) {
      const readiness = evaluatePrStageReadiness({
        selectedRepoIds: automation.allowedRepoIds,
        repos: githubRepos,
        writePermissionApproved,
      });
      setPendingConfirm({
        mode: "create",
        createInput: input,
        agentName: assignedAgent?.displayName ?? "",
        writePermissionApproved: readiness.writePermissionApproved,
        branchProtectionVerified: readiness.allSelectedReposProtected,
        needsExternal: required.needsExternalConfirm,
        needsPr: required.needsPrConfirm,
        confirmedExternal: false,
        confirmedPr: false,
        step: required.needsExternalConfirm ? "external" : "pull_request",
      });
      return;
    }

    setRevealed(null);
    purgeWebhookCredentials(client);
    create.mutate(input);
  }

  function startEditSave(installation: WebhookInstallation) {
    if (offline || busy) return;
    const editChannel = eligibleChannels.find(
      (c) => c.id === installation.channelId
    );
    const editAgents = eligibleAgentsForChannel(
      rosterMembers,
      installation.channelId,
      editChannel?.memberIds
    );
    const editHumans = eligibleHumansForChannel(
      rosterMembers,
      installation.channelId,
      editChannel?.memberIds
    );
    const assignedAgent =
      editDraft.assignedAgentId !== ""
        ? editAgents.find((a) => a.id === editDraft.assignedAgentId) ?? null
        : null;
    const resolved = assignedAgent
      ? resolveAssigneeHuman({
          selectedHumanId: editDraft.assignedHumanId || undefined,
          assignedAgent,
          eligibleHumans: editHumans,
          actorMemberId: memberId,
          actorDisplayName: callerMember?.displayName,
        })
      : null;

    const updateInput: UpdateWebhookInput = {
      assignedAgentId: editDraft.assignedAgentId || null,
      assignedHumanId: resolved ? resolved.humanId : null,
      signalType: editDraft.signalType,
      signalSeverity: editDraft.signalSeverity,
      groupKeyPath: editDraft.groupKeyPath.trim() || null,
      automationStage: assignedAgent ? editDraft.automationStage : "notify_only",
      allowedRepoIds: assignedAgent ? editDraft.allowedRepoIds : [],
      excludedPaths: assignedAgent
        ? normalizeExcludedPaths(editDraft.excludedPathsText)
        : [],
    };

    const alreadyConfirmedExternal =
      installation.assignedAgentId === editDraft.assignedAgentId &&
      installation.executionSiteConfirmedAtMs !== undefined;
    const alreadyConfirmedPr =
      installation.automationStage === "pull_request" &&
      installation.prStageConfirmedAtMs !== undefined;

    const required = requiredConfirmationsForSave({
      assignedAgent,
      automationStage: editDraft.automationStage,
      alreadyConfirmedExternal,
      alreadyConfirmedPr,
    });

    if (required.needsExternalConfirm || required.needsPrConfirm) {
      const readiness = evaluatePrStageReadiness({
        selectedRepoIds: editDraft.allowedRepoIds,
        repos: githubRepos,
        writePermissionApproved,
      });
      setPendingConfirm({
        mode: "edit",
        installationId: installation.id,
        updateInput,
        agentName: assignedAgent?.displayName ?? "",
        writePermissionApproved: readiness.writePermissionApproved,
        branchProtectionVerified: readiness.allSelectedReposProtected,
        needsExternal: required.needsExternalConfirm,
        needsPr: required.needsPrConfirm,
        confirmedExternal: false,
        confirmedPr: false,
        step: required.needsExternalConfirm ? "external" : "pull_request",
      });
      return;
    }

    update.mutate({ id: installation.id, input: updateInput });
  }

  function finishPendingConfirm(confirmedExternal: boolean, confirmedPr: boolean) {
    if (!pendingConfirm) return;
    const auditEvents = buildConfirmationAuditEvents({
      confirmedExternal,
      confirmedPr,
    });
    const confirmations: CreateWebhookInput["confirmations"] = {
      ...(confirmedExternal ? { externalExecutionConfirmed: true } : {}),
      ...(confirmedPr
        ? { prStageConfirmed: true, prWorkflowSecretsConfirmed: true }
        : {}),
      auditEvents,
    };

    if (pendingConfirm.mode === "create" && pendingConfirm.createInput) {
      setRevealed(null);
      purgeWebhookCredentials(client);
      create.mutate({
        ...pendingConfirm.createInput,
        confirmations,
      });
      return;
    }
    if (
      pendingConfirm.mode === "edit" &&
      pendingConfirm.installationId &&
      pendingConfirm.updateInput
    ) {
      update.mutate({
        id: pendingConfirm.installationId,
        input: {
          ...pendingConfirm.updateInput,
          confirmations,
        },
      });
    }
  }

  function handleConfirmExternal() {
    if (!pendingConfirm) return;
    if (pendingConfirm.needsPr && !pendingConfirm.confirmedPr) {
      setPendingConfirm({
        ...pendingConfirm,
        confirmedExternal: true,
        step: "pull_request",
      });
      return;
    }
    finishPendingConfirm(true, pendingConfirm.confirmedPr);
  }

  function handleConfirmPr() {
    if (!pendingConfirm) return;
    finishPendingConfirm(pendingConfirm.confirmedExternal, true);
  }

  function handleCancelConfirm() {
    setPendingConfirm(null);
  }

  const lines = [
    formatMessage("inboundWebhooks.section.introLine1"),
    formatMessage("inboundWebhooks.section.introLine2"),
  ];

  if (webhooks.isPending) {
    return (
      <SectionShell
        title={formatMessage("inboundWebhooks.section.title")}
        lines={lines}
      >
        <Skeleton ready={false} rows={4} />
      </SectionShell>
    );
  }

  if (webhooks.isError) {
    return (
      <SectionShell
        title={formatMessage("inboundWebhooks.section.title")}
        lines={lines}
      >
        {isWebhookOperatorDenied(webhooks.error) ? (
          <OperatorNotice
            who={formatMessage("inboundWebhooks.section.operatorOnlyWho")}
            contact={formatMessage("inboundWebhooks.section.operatorOnlyContact")}
          />
        ) : (
          <InlineBanner
            message={formatWebhookFailureMessage(
              formatMessage,
              "list",
              webhooks.error
            )}
            actionLabel={formatMessage("common.action.retry")}
            onAction={() => void webhooks.refetch()}
            testId="webhook-error"
          />
        )}
      </SectionShell>
    );
  }

  if (!operatorAllowed) {
    return (
      <SectionShell
        title={formatMessage("inboundWebhooks.section.title")}
        lines={lines}
      >
        <OperatorNotice
          who={formatMessage("inboundWebhooks.section.operatorOnlyWho")}
          contact={formatMessage("inboundWebhooks.section.operatorOnlyContact")}
        />
      </SectionShell>
    );
  }

  const rows = webhooks.data;

  function memberNameById(id?: string): string | undefined {
    if (!id) return undefined;
    const found = rosterMembers.find(
      (m) => m.id.toLowerCase() === id.toLowerCase()
    );
    return found?.displayName;
  }

  return (
    <SectionShell
      title={formatMessage("inboundWebhooks.section.title")}
      lines={lines}
    >
      <div className="flex min-w-0 flex-col gap-4" data-testid="webhook-section">
        {revealed && (
          <RevealCard
            innerRef={revealRef}
            revealed={revealed}
            serverBaseUrl={serverBaseUrl}
            onDone={forgetCredential}
          />
        )}

        {pendingConfirm && (
          <WebhookConfirmCard
            step={pendingConfirm.step}
            agentName={pendingConfirm.agentName}
            writePermissionApproved={pendingConfirm.writePermissionApproved}
            branchProtectionVerified={pendingConfirm.branchProtectionVerified}
            onConfirmExternal={handleConfirmExternal}
            onConfirmPr={handleConfirmPr}
            onCancel={handleCancelConfirm}
          />
        )}

        {rowError && (
          <p className="break-keep text-meta text-danger" role="alert">
            {rowError}
          </p>
        )}

        {rows.length === 0 ? (
          <EmptyInvite
            headline={formatMessage("inboundWebhooks.section.emptyHeadline")}
            detail={formatMessage("inboundWebhooks.section.emptyDetail")}
            className="px-0"
            testId="webhook-empty"
          />
        ) : (
          <ul
            className="flex flex-col rounded-md border border-line"
            data-testid="webhook-list"
          >
            {rows.map((installation) => {
              const rowChannel = eligibleChannels.find(
                (c) => c.id === installation.channelId
              );
              const rowAgents = eligibleAgentsForChannel(
                rosterMembers,
                installation.channelId,
                rowChannel?.memberIds
              );
              const rowHumans = eligibleHumansForChannel(
                rosterMembers,
                installation.channelId,
                rowChannel?.memberIds
              );
              return (
                <WebhookRow
                  key={installation.id}
                  installation={installation}
                  workspaceId={workspaceId}
                  memberId={memberId}
                  serverBaseUrl={serverBaseUrl}
                  channelName={
                    channelChoices.find(
                      (choice) => choice.id === installation.channelId
                    )?.label ??
                    formatMessage("inboundWebhooks.form.channelNotFound")
                  }
                  agentName={memberNameById(installation.assignedAgentId)}
                  humanName={memberNameById(installation.assignedHumanId)}
                  tempAdminName={memberNameById(
                    installation.temporaryAdminMemberId ??
                      installation.authorMemberId
                  )}
                  busy={busy}
                  rotating={rotatingId === installation.id}
                  revoking={revokingId === installation.id}
                  testing={testingId === installation.id}
                  testResult={testResults[installation.id] ?? null}
                  expanded={expandedRowId === installation.id}
                  editing={editingRowId === installation.id}
                  editDraft={editDraft}
                  editAgents={rowAgents}
                  editHumans={rowHumans}
                  actorDisplayName={callerMember?.displayName}
                  githubRepos={githubRepos}
                  writePermissionApproved={writePermissionApproved}
                  offline={offline}
                  offlineReasonId={offlineReasonId}
                  busyReasonId={busyReasonId}
                  takeFocus={changedRowId === installation.id}
                  onFocusTaken={() => setChangedRowId(null)}
                  onToggleExpanded={() =>
                    setExpandedRowId((cur) =>
                      cur === installation.id ? null : installation.id
                    )
                  }
                  onStartEdit={() => {
                    setEditingRowId(installation.id);
                    setEditDraft(draftFromInstallation(installation));
                  }}
                  onCancelEdit={() => setEditingRowId(null)}
                  onEditDraftChange={setEditDraft}
                  onSaveEdit={() => startEditSave(installation)}
                  onToggleIngressPause={() =>
                    update.mutate({
                      id: installation.id,
                      input: {
                        ingressStatus:
                          installation.status === "paused" ? "active" : "paused",
                      },
                    })
                  }
                  onToggleAutomationPause={() =>
                    update.mutate({
                      id: installation.id,
                      input: {
                        automationPaused: !installation.automationPaused,
                      },
                    })
                  }
                  onSendTest={() => testSignal.mutate(installation)}
                  onAcceptAssignee={() =>
                    assigneeDecision.mutate({
                      id: installation.id,
                      decision: "accept",
                    })
                  }
                  onDeclineAssignee={() =>
                    assigneeDecision.mutate({
                      id: installation.id,
                      decision: "decline",
                    })
                  }
                  onRotate={(overlapSeconds) =>
                    rotate.mutate({
                      id: installation.id,
                      installation,
                      overlapSeconds,
                    })
                  }
                  onRevoke={() => revoke.mutate(installation)}
                />
              );
            })}
          </ul>
        )}

        {rows.length > 0 && offline && (
          <p
            id={offlineReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="webhook-rows-offline"
          >
            <BlockedReason frame={OFFLINE_ROW_REASON} />
          </p>
        )}
        {rows.length > 0 && !offline && busy && (
          <p
            id={busyReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="webhook-rows-busy"
          >
            {formatMessage("settings.webhook.busyRowReason")}
          </p>
        )}

        <form
          className="flex min-w-0 flex-col gap-3"
          onSubmit={submit}
          data-testid="webhook-create-form"
        >
          <Subsection
            title={formatMessage("inboundWebhooks.form.createTitle")}
            lines={[formatMessage("inboundWebhooks.form.createLead")]}
          >
            <div className="flex min-w-0 flex-col gap-3">
              <SelectField
                id="webhook-channel"
                label={formatMessage("inboundWebhooks.form.channelLabel")}
                hint={formatMessage("inboundWebhooks.form.channelHint")}
                value={targetChannelId}
                choices={
                  channelChoices.length > 0
                    ? channelChoices
                    : [
                        {
                          id: "",
                          label: formatMessage(
                            "inboundWebhooks.form.noAvailableChannels"
                          ),
                          disabled: true,
                        },
                      ]
                }
                onChange={setChannelId}
                busy={create.isPending}
                testId="webhook-channel"
              />

              <Field
                label={formatMessage("inboundWebhooks.form.nameLabel")}
                htmlFor="webhook-label"
                hint={formatMessage("inboundWebhooks.form.nameHint", {
                  max: String(WEBHOOK_LABEL_MAX),
                })}
                error={labelError}
              >
                <Input
                  id="webhook-label"
                  name="label"
                  ref={labelRef}
                  value={label}
                  onChange={(event) => {
                    setLabel(event.target.value);
                    if (labelError) setLabelError(null);
                  }}
                  placeholder={formatMessage(
                    "inboundWebhooks.form.namePlaceholder"
                  )}
                  className="w-full max-w-pane"
                  data-testid="webhook-label"
                />
              </Field>

              <ChoiceRadios
                name="webhook-mode"
                legend={formatMessage("inboundWebhooks.form.modeLegend")}
                choices={webhookModeChoices(formatMessage)}
                value={mode}
                onChange={(next) => setMode(next as WebhookMode)}
                busy={create.isPending}
                testId="webhook-mode"
              />

              <WebhookAutomationFields
                idPrefix="webhook"
                draft={automation}
                onChange={setAutomation}
                agents={channelAgents}
                humans={channelHumans}
                actorMemberId={memberId}
                actorDisplayName={callerMember?.displayName}
                repos={githubRepos}
                writePermissionApproved={writePermissionApproved}
                busy={create.isPending}
              />

              {createError && (
                <p className="break-keep text-meta text-danger" role="alert">
                  {createError}
                </p>
              )}

              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  aria-disabled={createLocked || undefined}
                  aria-busy={creating || undefined}
                  aria-describedby={createLockReason()}
                  className={cn(createLocked && "opacity-50")}
                  data-testid="webhook-create"
                >
                  {creating
                    ? formatMessage("common.state.creating")
                    : formatMessage("inboundWebhooks.form.createTitle")}
                </Button>
                {offline && (
                  <span
                    id={createOfflineReasonId}
                    className="break-keep text-meta text-ink-muted"
                    data-testid="webhook-create-offline"
                  >
                    <BlockedReason frame={OFFLINE_CREATE_REASON} />
                  </span>
                )}
                {!offline && noChannels && (
                  <span
                    id={createNoChannelReasonId}
                    className="break-keep text-meta text-ink-muted"
                    data-testid="webhook-create-no-channel"
                  >
                    {formatMessage("settings.webhook.noChannelCreateReason")}
                  </span>
                )}
                {!offline && !noChannels && busy && !creating && (
                  <span
                    id={createBusyReasonId}
                    className="break-keep text-meta text-ink-muted"
                    data-testid="webhook-create-busy"
                  >
                    {formatMessage("settings.webhook.busyCreateReason")}
                  </span>
                )}
              </div>
            </div>
          </Subsection>
        </form>

        <IngressNotes />
      </div>
    </SectionShell>
  );
}

const OFFLINE_ROW_REASON: BlockedFrame = "rotateOrRevoke";
const OFFLINE_CREATE_REASON: BlockedFrame = "createWebhookUrl";

function WebhookRow({
  installation,
  workspaceId,
  memberId,
  serverBaseUrl,
  channelName,
  agentName,
  humanName,
  tempAdminName,
  busy,
  rotating,
  revoking,
  testing,
  testResult,
  expanded,
  editing,
  editDraft,
  editAgents,
  editHumans,
  actorDisplayName,
  githubRepos,
  writePermissionApproved,
  offline,
  offlineReasonId,
  busyReasonId,
  takeFocus,
  onFocusTaken,
  onToggleExpanded,
  onStartEdit,
  onCancelEdit,
  onEditDraftChange,
  onSaveEdit,
  onToggleIngressPause,
  onToggleAutomationPause,
  onSendTest,
  onAcceptAssignee,
  onDeclineAssignee,
  onRotate,
  onRevoke,
}: {
  installation: WebhookInstallation;
  workspaceId: string;
  memberId: string;
  serverBaseUrl: string;
  channelName: string;
  agentName?: string;
  humanName?: string;
  tempAdminName?: string;
  busy: boolean;
  rotating: boolean;
  revoking: boolean;
  testing: boolean;
  testResult: TestWebhookSignalResult | null;
  expanded: boolean;
  editing: boolean;
  editDraft: WebhookAutomationDraft;
  editAgents: readonly WebhookRosterCandidate[];
  editHumans: readonly WebhookRosterCandidate[];
  actorDisplayName?: string;
  githubRepos: readonly {
    repoId: number;
    fullName: string;
    private: boolean;
    branchProtectionVerified?: boolean;
  }[];
  writePermissionApproved: boolean;
  offline: boolean;
  offlineReasonId: string;
  busyReasonId: string;
  takeFocus: boolean;
  onFocusTaken: () => void;
  onToggleExpanded: () => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onEditDraftChange: (next: WebhookAutomationDraft) => void;
  onSaveEdit: () => void;
  onToggleIngressPause: () => void;
  onToggleAutomationPause: () => void;
  onSendTest: () => void;
  onAcceptAssignee: () => void;
  onDeclineAssignee: () => void;
  onRotate: (overlapSeconds: number) => void;
  onRevoke: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [asking, setAsking] = useState<null | "rotate" | "revoke">(null);
  const [overlapChoice, setOverlapChoice] =
    useState<WebhookRotateOverlapChoice>("overlap_24h");
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const returnTo = useRef<"rotate" | "revoke" | null>(null);

  function cancelAsking() {
    returnTo.current = asking;
    setAsking(null);
  }

  useEscapeLayer(asking !== null, cancelAsking);

  useEffect(() => {
    if (asking) {
      cancelRef.current?.focus();
      return;
    }
    if (returnTo.current) {
      document
        .querySelector<HTMLElement>(
          `[data-testid="webhook-${returnTo.current}-${installation.id}"]`
        )
        ?.focus();
      returnTo.current = null;
    }
  }, [asking, installation.id]);

  useEffect(() => {
    if (takeFocus) {
      rowRef.current?.focus({ preventScroll: true });
      onFocusTaken();
    }
  }, [takeFocus, onFocusTaken]);

  const status = formatWebhookStatusChip(formatMessage, installation.status);
  const receiveUrl = installationReceiveUrl(
    installation,
    workspaceId,
    serverBaseUrl
  );
  const question =
    asking === "revoke"
      ? formatMessage("inboundWebhooks.row.revokeQuestion", {
          label: installation.label,
        })
      : formatMessage("inboundWebhooks.row.recreateQuestion", {
          label: installation.label,
        });

  const rotateText = rotating
    ? formatMessage("inboundWebhooks.row.recreating")
    : formatMessage("inboundWebhooks.row.recreateAction");
  const revokeText = revoking
    ? formatMessage("settings.webhook.revoking")
    : formatMessage("settings.webhook.revokeAction");

  const rotateLocked = offline || (busy && !rotating);
  const revokeLocked = offline || (busy && !revoking);
  const confirmLocked = offline || busy;
  const secondaryActionLocked = offline || busy;

  function lockReason(mine: boolean): string | undefined {
    if (offline) return offlineReasonId;
    return busy && !mine ? busyReasonId : undefined;
  }

  const lastReceivedValue = installation.lastReceivedAtMs
    ? formatDay(installation.lastReceivedAtMs)
    : formatMessage("inboundWebhooks.row.lastReceivedNever");

  const overlapChoices = [
    {
      id: "overlap_24h",
      label: formatMessage("inboundWebhooks.row.recreateOverlap24h"),
      detail: formatMessage("inboundWebhooks.row.recreateOverlap24hDetail"),
    },
    {
      id: "immediate",
      label: formatMessage("inboundWebhooks.row.recreateOverlapImmediate"),
      detail: formatMessage("inboundWebhooks.row.recreateOverlapImmediateDetail"),
    },
  ];

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-2 border-b border-line p-3 last:border-b-0 focus-visible:focus-ring"
      data-testid="webhook-row"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 break-keep text-body font-medium text-ink">
          {installation.label}
        </span>
        <StatusChip tone={status.tone}>{status.label}</StatusChip>
        {installation.status !== "revoked" && installation.automationPaused && (
          <span data-testid={`webhook-automation-paused-chip-${installation.id}`}>
            <StatusChip tone="warn">
              {formatMessage("inboundWebhooks.row.automationPausedChip")}
            </StatusChip>
          </span>
        )}
        {!installation.assignedAgentId && installation.status !== "revoked" && (
          <StatusChip tone="muted">
            {formatMessage("inboundWebhooks.row.manualChip")}
          </StatusChip>
        )}
        <span className="text-meta text-ink-muted">
          {formatWebhookModeName(formatMessage, installation.mode)}
        </span>
        <span className="min-w-0 truncate text-meta text-ink-muted">
          {channelName}
        </span>
        <span className="text-meta text-ink-muted" data-numeric>
          {formatWebhookDateLabel(formatMessage, installation)}
        </span>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-ink-muted">
        <span data-testid={`webhook-last-received-${installation.id}`} data-numeric>
          {formatMessage("inboundWebhooks.row.lastReceivedLabel", {
            value: lastReceivedValue,
          })}
        </span>
        <span data-testid={`webhook-today-count-${installation.id}`} data-numeric>
          {formatMessage("inboundWebhooks.row.todayCountLabel", {
            count: installation.todayCount ?? 0,
          })}
        </span>
        {installation.assignedAgentId && agentName && (
          <span>
            {formatMessage("inboundWebhooks.row.assignedAgentMeta", {
              name: agentName,
            })}
          </span>
        )}
        {installation.assignedHumanStatus === "pending" && (
          <StatusChip tone="warn">
            {formatMessage("inboundWebhooks.row.assigneePendingBadge")}
          </StatusChip>
        )}
      </div>

      {installation.status !== "revoked" && installation.automationPaused && (
        <div
          className="flex min-w-0 flex-col gap-1 rounded-sm border border-warn bg-surface-hover px-3 py-2"
          data-testid={`webhook-automation-paused-banner-${installation.id}`}
        >
          <p className="break-keep text-meta font-medium text-ink">
            {formatMessage("inboundWebhooks.row.automationPausedBanner")}
          </p>
          <p className="break-keep text-meta text-ink-muted">
            {formatAutomationPausedReason(
              formatMessage,
              installation.automationPausedReason
            )}
          </p>
        </div>
      )}

      {isUrlSecretMode(installation.mode) && installation.status !== "revoked" && (
        <p className="break-keep text-meta text-ink-muted">
          {formatMessage("inboundWebhooks.row.urlSecretRecoveryHint")}
        </p>
      )}

      {installation.status !== "revoked" &&
        (asking ? (
          <div
            role="group"
            aria-label={question}
            className="flex min-w-0 flex-col gap-3 rounded-sm border border-line bg-surface-hover p-3"
            data-testid={`webhook-ask-${installation.id}`}
          >
            <p className="break-keep text-body text-ink">{question}</p>
            {asking === "rotate" && (
              <ChoiceRadios
                name={`webhook-overlap-${installation.id}`}
                legend={formatMessage("inboundWebhooks.row.recreateOverlapLegend")}
                choices={overlapChoices}
                value={overlapChoice}
                onChange={(next) =>
                  setOverlapChoice(next as WebhookRotateOverlapChoice)
                }
                testId={`webhook-overlap-${installation.id}`}
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={asking === "revoke" ? "destructive" : "outline"}
                aria-disabled={confirmLocked || undefined}
                aria-describedby={lockReason(false)}
                className={cn(confirmLocked && "opacity-50")}
                onClick={() => {
                  if (confirmLocked) return;
                  const kind = asking;
                  const chosenOverlap = overlapSecondsForChoice(overlapChoice);
                  setAsking(null);
                  if (kind === "revoke") onRevoke();
                  else onRotate(chosenOverlap);
                }}
                data-testid={`webhook-${asking}-${installation.id}-commit`}
              >
                {asking === "revoke"
                  ? formatMessage("inboundWebhooks.row.revokeAction")
                  : formatMessage("inboundWebhooks.row.recreateConfirmLabel")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                ref={cancelRef}
                onClick={cancelAsking}
                data-testid={`webhook-${asking}-${installation.id}-cancel`}
              >
                {formatMessage("common.action.cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {receiveUrl && (
              <CopyButton
                value={receiveUrl}
                label={formatMessage("inboundWebhooks.row.copyAddressAction")}
                subject={installation.label}
                testId={`webhook-copy-${installation.id}`}
              />
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-expanded={expanded}
              onClick={onToggleExpanded}
              data-testid={`webhook-details-toggle-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.row.detailsToggle")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-disabled={secondaryActionLocked || undefined}
              aria-describedby={lockReason(false)}
              className={cn(secondaryActionLocked && "opacity-50")}
              onClick={() => {
                if (secondaryActionLocked) return;
                onToggleIngressPause();
              }}
              data-testid={`webhook-ingress-pause-${installation.id}`}
            >
              {installation.status === "paused"
                ? formatMessage("inboundWebhooks.row.resumeIngressAction")
                : formatMessage("inboundWebhooks.row.pauseIngressAction")}
            </Button>
            {installation.assignedAgentId && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-disabled={secondaryActionLocked || undefined}
                aria-describedby={lockReason(false)}
                className={cn(secondaryActionLocked && "opacity-50")}
                onClick={() => {
                  if (secondaryActionLocked) return;
                  onToggleAutomationPause();
                }}
                data-testid={`webhook-automation-pause-${installation.id}`}
              >
                {installation.automationPaused
                  ? formatMessage("inboundWebhooks.row.resumeAutomationAction")
                  : formatMessage("inboundWebhooks.row.pauseAutomationAction")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-disabled={secondaryActionLocked || undefined}
              aria-describedby={lockReason(false)}
              className={cn(secondaryActionLocked && "opacity-50")}
              onClick={() => {
                if (secondaryActionLocked) return;
                onStartEdit();
              }}
              data-testid={`webhook-edit-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.row.editSettingsAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-disabled={rotateLocked || undefined}
              aria-busy={rotating || undefined}
              aria-describedby={lockReason(rotating)}
              aria-label={formatMessage("settings.webhook.rowActionAria", {
                label: installation.label,
                action: rotateText,
              })}
              className={cn("min-w-action-sm", rotateLocked && "opacity-50")}
              onClick={() => {
                if (rotateLocked || rotating) return;
                setOverlapChoice("overlap_24h");
                setAsking("rotate");
              }}
              data-testid={`webhook-rotate-${installation.id}`}
            >
              {rotateText}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-disabled={revokeLocked || undefined}
              aria-busy={revoking || undefined}
              aria-describedby={lockReason(revoking)}
              aria-label={formatMessage("settings.webhook.rowActionAria", {
                label: installation.label,
                action: revokeText,
              })}
              className={cn("min-w-action-sm", revokeLocked && "opacity-50")}
              onClick={() => {
                if (revokeLocked || revoking) return;
                setAsking("revoke");
              }}
              data-testid={`webhook-revoke-${installation.id}`}
            >
              {revokeText}
            </Button>
          </div>
        ))}

      {editing && installation.status !== "revoked" && (
        <div
          className="flex min-w-0 flex-col gap-3 rounded-sm border border-line bg-surface-raised p-3"
          data-testid={`webhook-edit-panel-${installation.id}`}
        >
          <p className="text-body font-medium text-ink">
            {formatMessage("inboundWebhooks.form.editTitle")}
          </p>
          <WebhookAutomationFields
            idPrefix={`webhook-edit-${installation.id}`}
            draft={editDraft}
            onChange={onEditDraftChange}
            agents={editAgents}
            humans={editHumans}
            actorMemberId={memberId}
            actorDisplayName={actorDisplayName}
            repos={githubRepos}
            writePermissionApproved={writePermissionApproved}
            busy={busy}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              aria-disabled={secondaryActionLocked || undefined}
              className={cn(secondaryActionLocked && "opacity-50")}
              onClick={() => {
                if (secondaryActionLocked) return;
                onSaveEdit();
              }}
              data-testid={`webhook-edit-save-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.form.saveAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onCancelEdit}
              data-testid={`webhook-edit-cancel-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.form.cancelEdit")}
            </Button>
          </div>
        </div>
      )}

      {expanded && (
        <WebhookDetailPanel
          workspaceId={workspaceId}
          memberId={memberId}
          installation={installation}
          receiveUrl={receiveUrl}
          agentName={agentName}
          humanName={humanName}
          tempAdminName={tempAdminName}
          offline={offline}
          busy={busy}
          testing={testing}
          testResult={testResult}
          onSendTest={onSendTest}
          onAcceptAssignee={onAcceptAssignee}
          onDeclineAssignee={onDeclineAssignee}
        />
      )}
    </li>
  );
}

function RevealCard({
  innerRef,
  revealed,
  serverBaseUrl,
  onDone,
}: {
  innerRef: React.MutableRefObject<HTMLDivElement | null>;
  revealed: Revealed;
  serverBaseUrl: string;
  onDone: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { credential, from } = revealed;
  const mode = credential.installation.mode;
  const receiveUrl = resolveReceiveUrl(credential.url, serverBaseUrl);
  const immediateCut =
    from === "rotate" &&
    credential.overlapSeconds !== undefined &&
    credential.overlapSeconds <= 0;

  return (
    <div
      ref={innerRef}
      tabIndex={-1}
      role="group"
      aria-label={formatRevealHeadline(formatMessage, mode)}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-ok bg-surface-raised p-4 focus-visible:focus-ring"
      data-testid="webhook-revealed"
    >
      <p className="break-keep text-body font-medium text-ink">
        {formatRevealHeadline(formatMessage, mode)}
      </p>
      <p className="break-keep text-body text-ink-muted">
        {formatRevealWarning(formatMessage, mode)}
      </p>
      {from === "rotate" && (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="webhook-reveal-overlap-note"
        >
          {immediateCut
            ? formatMessage("inboundWebhooks.reveal.overlapImmediateNote")
            : formatMessage("inboundWebhooks.reveal.overlap24hNote")}
        </p>
      )}

      <KeyValueRows
        rows={[
          {
            key: formatMessage("inboundWebhooks.reveal.addressLabel"),
            value:
              receiveUrl ??
              formatMessage("inboundWebhooks.reveal.unresolvableUrlNotice"),
            numeric: receiveUrl !== null,
            prose: receiveUrl === null,
          },
        ]}
      />

      {credential.secret && (
        <KeyValueRows
          rows={[
            {
              key: formatMessage("inboundWebhooks.reveal.secretLabel"),
              value: credential.secret,
              numeric: true,
            },
          ]}
        />
      )}

      <KeyValueRows rows={formatRevealDetailRows(formatMessage, credential)} />

      <div className="flex flex-wrap items-center gap-2">
        {receiveUrl && (
          <CopyButton
            value={receiveUrl}
            label={formatMessage("inboundWebhooks.reveal.copyAddressAction")}
            testId="webhook-copy-revealed-url"
          />
        )}
        {credential.secret && (
          <CopyButton
            value={credential.secret}
            label={formatMessage("inboundWebhooks.reveal.copySecretAction")}
            testId="webhook-copy-secret"
          />
        )}
        <Button
          type="button"
          size="sm"
          onClick={onDone}
          data-testid="webhook-reveal-done"
        >
          {formatMessage("inboundWebhooks.reveal.doneAction")}
        </Button>
      </div>
    </div>
  );
}

function IngressNotes() {
  const formatMessage = useFormatMessage();
  const modeChoices = webhookModeChoices(formatMessage);
  return (
    <details
      className={SETTINGS_COLLAPSIBLE_CARD_CLASS}
      data-testid="webhook-ingress-notes"
    >
      <summary className={SETTINGS_COLLAPSIBLE_SUMMARY_CLASS}>
        {formatMessage("inboundWebhooks.notes.summaryLabel")}
      </summary>
      <div className="flex flex-col gap-3 border-t border-line p-3">
        {modeChoices.map((choice) => (
          <div key={choice.id} className="flex min-w-0 flex-col gap-1">
            <p className="text-meta font-medium text-ink">{choice.label}</p>
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {formatWebhookIngressNotes(formatMessage, choice.id).map(
                (note) => (
                  <li
                    key={note}
                    className="break-keep text-meta text-ink-muted"
                  >
                    {note}
                  </li>
                )
              )}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}
