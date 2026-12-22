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
import { ApiError } from "@momo/core/lib/api";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import { formatDay } from "@momo/core/features/settings/model";
import {
  createWebhookInstallation,
  decideWebhookAssignee,
  parseWebhookAssigneeDecision,
  revokeWebhookInstallation,
  rotateWebhookSecret,
  sendTestWebhookSignal,
  updateWebhookInstallation,
  type CreateWebhookInput,
  type UpdateWebhookInput,
  type WebhookAssigneeDecision,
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
  isExecutionRiskVerifiable,
  isInboundWebhookAutomationProvided,
  isSelectableWebhookChannel,
  isUrlSecretMode,
  isWebhookOperatorDenied,
  normalizeExcludedPaths,
  normalizeWebhookLabel,
  overlapSecondsForChoice,
  parseRevealedCredential,
  parseRevokedInstallation,
  parseTestWebhookSignal,
  parseUpdatedInstallationWithAudit,
  requiredConfirmationsForSave,
  resolveAssigneeHuman,
  resolveReceiveUrl,
  verifySavedWebhookAutomation,
  webhookLabelIssue,
  webhookModeChoices,
  WEBHOOK_LABEL_MAX,
  type PrRepoCandidate,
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
  purgeWebhookReceipts,
  webhookDeliveriesQueryKey,
  webhookGithubReposQuery,
  webhookHostedConnectionsQuery,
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
  automationMismatch?: boolean;
}

class AutomationUpdateMismatchError extends Error {
  constructor() {
    super("automation_update_mismatch");
    this.name = "AutomationUpdateMismatchError";
  }
}

interface RotateVariables {
  id: string;
  installation: WebhookInstallation;
  overlapSeconds: number;
}

type CreateChannelSelection =
  | { workspaceId: string; kind: "uninitialized" }
  | { workspaceId: string; kind: "selected"; channelId: string }
  | { workspaceId: string; kind: "lost" };

interface PendingSaveConfirmation {
  confirmationKey: string;
  mode: "create" | "edit";
  channelId: string;
  installationId?: string;
  assignedAgentId: string;
  assignedHumanId: string;
  automationStage: WebhookAutomationDraft["automationStage"];
  allowedRepoIds: number[];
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
  submitting: boolean;
}

function buildConfirmationKey(params: {
  mode: "create" | "edit";
  channelId: string;
  installationId?: string;
  webhookMode?: WebhookMode;
  label?: string;
  draft: WebhookAutomationDraft;
}): string {
  const sortedRepos = [...params.draft.allowedRepoIds].sort((a, b) => a - b);
  return JSON.stringify({
    mode: params.mode,
    channelId: params.channelId,
    installationId: params.installationId ?? "",
    webhookMode: params.webhookMode ?? "",
    label: params.label ?? "",
    assignedAgentId: params.draft.assignedAgentId,
    assignedHumanId: params.draft.assignedHumanId,
    signalType: params.draft.signalType,
    signalSeverity: params.draft.signalSeverity,
    groupKeyPath: params.draft.groupKeyPath.trim(),
    automationStage: params.draft.automationStage,
    allowedRepoIds: sortedRepos,
    excludedPaths: normalizeExcludedPaths(params.draft.excludedPathsText),
  });
}

function isDraftValidForChannel(params: {
  channelId: string;
  draft: WebhookAutomationDraft;
  agents: readonly WebhookRosterCandidate[];
  humans: readonly WebhookRosterCandidate[];
  eligibleChannels: readonly { id: string }[];
  githubRepos: readonly PrRepoCandidate[];
}): boolean {
  if (!params.eligibleChannels.some((c) => c.id === params.channelId)) {
    return false;
  }
  if (!params.draft.assignedAgentId) return true;
  const assignedAgent =
    params.agents.find((a) => a.id === params.draft.assignedAgentId) ?? null;
  if (!assignedAgent) return false;
  if (!isExecutionRiskVerifiable(assignedAgent)) return false;
  if (
    params.draft.assignedHumanId !== "" &&
    !params.humans.some((h) => h.id === params.draft.assignedHumanId)
  ) {
    return false;
  }
  if (params.draft.automationStage === "pull_request") {
    const readiness = evaluatePrStageReadiness({
      selectedRepoIds: params.draft.allowedRepoIds,
      repos: params.githubRepos,
    });
    return readiness.canEnablePrStage;
  }
  return true;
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

  const [channelSelection, setChannelSelection] =
    useState<CreateChannelSelection>(() => ({
      workspaceId,
      kind: "uninitialized",
    }));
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
  const confirmSubmittingRef = useRef(false);
  const assigneeSubmittingRef = useRef(false);
  const testSubmittingRef = useRef(false);
  const testScopeRef = useRef({ workspaceId, operatorAllowed: true });
  const automationSupported = isInboundWebhookAutomationProvided();

  useEffect(() => {
    if (revealed && revealRef.current) {
      revealRef.current.focus({ preventScroll: true });
      revealRef.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [revealed]);

  useEffect(() => () => void purgeWebhookCredentials(client), [client]);
  useEffect(() => () => purgeWebhookReceipts(client, workspaceId), [client, workspaceId]);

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
  const viewerChannelIds = callerMember?.channelIds;

  useEffect(() => {
    if (!operatorAllowed || webhooks.isError) {
      setExpandedRowId(null);
      purgeWebhookReceipts(client, workspaceId);
    } else if (expandedRowId && webhooks.data && !webhooks.data.some((row) => row.id === expandedRowId)) {
      setExpandedRowId(null);
      purgeWebhookReceipts(client, workspaceId, expandedRowId);
    }
  }, [client, workspaceId, operatorAllowed, webhooks.isError, expandedRowId, webhooks.data]);

  useEffect(() => {
    const prevWs = testScopeRef.current.workspaceId;
    testScopeRef.current = { workspaceId, operatorAllowed };
    if (!operatorAllowed || prevWs !== workspaceId) setTestResults({});
  }, [workspaceId, operatorAllowed]);

  const hostedConnectionsQuery = useQuery(
    webhookHostedConnectionsQuery(
      workspaceId,
      automationSupported && operatorAllowed && !webhooks.isPending && !webhooks.isError
    )
  );
  const hostedConnections = useMemo(
    () => hostedConnectionsQuery.data ?? [],
    [hostedConnectionsQuery.data]
  );

  // DM · 그룹 DM · 기밀 채널 · 보관 채널 · 미가입 비공개 채널은 0건으로 걸러낸다.
  // 비공개 채널 가입 여부는 channels.memberIds([]) 대신 활성 명부의 viewerChannelIds를 쓴다.
  const eligibleChannels = useMemo(
    () =>
      groups.channels.filter((channel) =>
        isSelectableWebhookChannel(channel, memberId, {
          workspaceId,
          viewerChannelIds,
        })
      ),
    [groups.channels, memberId, workspaceId, viewerChannelIds]
  );

  const channelChoices = useMemo(
    () =>
      eligibleChannels.map((channel) => ({
        id: channel.id,
        label: `#${channelLabel(formatMessage, channel, directory, memberId)}`,
      })),
    [eligibleChannels, formatMessage, directory, memberId]
  );

  const formVisible =
    !webhooks.isPending && !webhooks.isError && operatorAllowed;

  const activeChannelSelection: CreateChannelSelection =
    channelSelection.workspaceId === workspaceId
      ? channelSelection
      : { workspaceId, kind: "uninitialized" };

  const firstEligibleChannelId = channelChoices[0]?.id ?? "";

  const selectedChannelStillEligible =
    activeChannelSelection.kind === "selected" &&
    eligibleChannels.some((c) => c.id === activeChannelSelection.channelId);

  const channelSelectionLost =
    activeChannelSelection.kind === "lost" ||
    (activeChannelSelection.kind === "selected" &&
      !selectedChannelStillEligible);

  const targetChannelId = selectedChannelStillEligible
    ? activeChannelSelection.channelId
    : activeChannelSelection.kind === "uninitialized"
      ? firstEligibleChannelId
      : "";

  useEffect(() => {
    if (channelSelection.workspaceId !== workspaceId) {
      setChannelSelection(
        formVisible && firstEligibleChannelId
          ? {
              workspaceId,
              kind: "selected",
              channelId: firstEligibleChannelId,
            }
          : { workspaceId, kind: "uninitialized" }
      );
      setAutomation(emptyAutomationDraft());
      setCreateError(null);
      setPendingConfirm((cur) =>
        cur && cur.mode === "create" && !cur.submitting ? null : cur
      );
      return;
    }
    if (!formVisible) return;
    if (channelSelection.kind === "uninitialized") {
      if (firstEligibleChannelId) {
        setChannelSelection({
          workspaceId,
          kind: "selected",
          channelId: firstEligibleChannelId,
        });
      }
      return;
    }
    if (channelSelection.kind === "selected" && !selectedChannelStillEligible) {
      setChannelSelection({ workspaceId, kind: "lost" });
      setAutomation(emptyAutomationDraft());
      setPendingConfirm((cur) =>
        cur && cur.mode === "create" && !cur.submitting ? null : cur
      );
    }
  }, [
    workspaceId,
    formVisible,
    channelSelection,
    firstEligibleChannelId,
    selectedChannelStillEligible,
  ]);

  const channelAgents = useMemo(
    () =>
      eligibleAgentsForChannel(rosterMembers, targetChannelId, {
        workspaceId,
        hostedConnections,
      }),
    [rosterMembers, targetChannelId, workspaceId, hostedConnections]
  );

  const channelHumans = useMemo(
    () =>
      eligibleHumansForChannel(rosterMembers, targetChannelId, {
        workspaceId,
      }),
    [rosterMembers, targetChannelId, workspaceId]
  );

  const needsGithubQuery =
    automationSupported &&
    (automation.assignedAgentId !== "" || editingRowId !== null);
  const githubReposQuery = useQuery(
    webhookGithubReposQuery(workspaceId, needsGithubQuery)
  );
  const githubRepos = useMemo(
    () => githubReposQuery.data?.repos ?? [],
    [githubReposQuery.data?.repos]
  );

  const serverBaseUrl = resolveServerBaseUrl();

  const create = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async (input: CreateWebhookInput) => {
      const wire = await createWebhookInstallation(workspaceId, input);
      const credential = parseRevealedCredential(wire, {
        channelId: input.channelId,
        mode: input.mode as WebhookMode,
      });
      const mismatches = verifySavedWebhookAutomation({
        requested: input,
        saved: credential.installation,
        recordedAuditEvents: credential.recordedAuditEvents,
      });
      return { credential, mismatches };
    },
    onSuccess: ({ credential, mismatches }) => {
      const hasMismatch = mismatches.length > 0;
      setRevealed({
        credential,
        from: "create",
        automationMismatch: hasMismatch,
      });
      setPendingConfirm(null);
      if (hasMismatch) {
        setCreateError(
          formatMessage("inboundWebhooks.error.automationNotSaved")
        );
      } else {
        setCreateError(null);
        setLabel("");
        setAutomation(emptyAutomationDraft());
      }
      void client.invalidateQueries({
        queryKey: webhookListQueryKey(workspaceId),
      });
    },
    onError: (error) => {
      setPendingConfirm(null);
      setCreateError(formatWebhookFailureMessage(formatMessage, "create", error));
    },
    onSettled: () => {
      confirmSubmittingRef.current = false;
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
    mutationFn: async (vars: { id: string; input: UpdateWebhookInput }) => {
      const { installation, recordedAuditEvents } =
        parseUpdatedInstallationWithAudit(
          await updateWebhookInstallation(workspaceId, vars.id, vars.input),
          vars.id
        );
      const mismatches = verifySavedWebhookAutomation({
        requested: vars.input,
        saved: installation,
        recordedAuditEvents,
      });
      if (mismatches.length > 0) {
        throw new AutomationUpdateMismatchError();
      }
      return installation;
    },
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
      if (error instanceof AutomationUpdateMismatchError) {
        setRowError(
          formatMessage("inboundWebhooks.error.automationUpdateNotVerified")
        );
        void client.invalidateQueries({
          queryKey: webhookListQueryKey(workspaceId),
        });
        return;
      }
      setRowError(formatWebhookFailureMessage(formatMessage, "update", error));
    },
    onSettled: () => {
      confirmSubmittingRef.current = false;
    },
  });

  function clearTestResult(id: string) {
    setTestResults((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  const testSignal = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    retry: false,
    mutationFn: async (installation: WebhookInstallation) => ({
      workspaceId,
      id: installation.id,
      result: parseTestWebhookSignal(await sendTestWebhookSignal(workspaceId, installation.id), {
        installationId: installation.id, channelId: installation.channelId,
      }),
    }),
    onSuccess: ({ workspaceId: targetWs, id, result }) => {
      if (!testScopeRef.current.operatorAllowed || testScopeRef.current.workspaceId !== targetWs) return;
      setRowError(null);
      setTestResults((prev) => ({ ...prev, [id]: result }));
      void client.invalidateQueries({ queryKey: webhookDeliveriesQueryKey(targetWs, id) });
      void client.invalidateQueries({ queryKey: webhookListQueryKey(targetWs) });
    },
    onError: (error, installation) => {
      clearTestResult(installation.id);
      setRowError(formatWebhookFailureMessage(formatMessage, "test", error));
    },
    onSettled: () => { testSubmittingRef.current = false; },
  });

  function handleSendTest(installation: WebhookInstallation) {
    if (testSubmittingRef.current || testSignal.isPending || offline || busy) return;
    const knownChannel = groups.channels.find((c) => c.id === installation.channelId);
    const blockedChannel =
      groups.dms.some((c) => c.id === installation.channelId) ||
      (knownChannel !== undefined && !isSelectableWebhookChannel(knownChannel, memberId, { workspaceId, viewerChannelIds }));
    if (!operatorAllowed || blockedChannel) {
      clearTestResult(installation.id);
      const err = new ApiError(!operatorAllowed ? 403 : 404, !operatorAllowed ? "test_operator_denied" : "test_channel_ineligible");
      setRowError(formatWebhookFailureMessage(formatMessage, "test", err));
      return;
    }
    clearTestResult(installation.id);
    testSubmittingRef.current = true;
    testSignal.mutate(installation);
  }

  const assigneeDecision = useMutation({
    ...CREDENTIAL_MUTATION_SCOPE,
    retry: false,
    mutationFn: async (vars: { id: string; channelId: string; decision: WebhookAssigneeDecision }) =>
      parseWebhookAssigneeDecision(
        await decideWebhookAssignee(workspaceId, vars.id, vars.decision),
        { installationId: vars.id, channelId: vars.channelId, decision: vars.decision }
      ),
    onSuccess: () => {
      setRowError(null);
      void client.invalidateQueries({ queryKey: webhookListQueryKey(workspaceId) });
    },
    onError: (error) => setRowError(formatWebhookFailureMessage(formatMessage, "assignee", error)),
    onSettled: () => { assigneeSubmittingRef.current = false; },
  });

  function submitAssigneeDecision(installation: WebhookInstallation, decision: WebhookAssigneeDecision) {
    if (offline || busy || assigneeSubmittingRef.current || assigneeDecision.isPending) return;
    assigneeSubmittingRef.current = true;
    assigneeDecision.mutate({ id: installation.id, channelId: installation.channelId, decision });
  }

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

  function invalidatePendingConfirmIfIdle() {
    if (confirmSubmittingRef.current) return;
    setPendingConfirm((cur) => (cur && !cur.submitting ? null : cur));
  }

  function handleChannelChange(nextChannelId: string) {
    if (!eligibleChannels.some((c) => c.id === nextChannelId)) {
      setChannelSelection({ workspaceId, kind: "lost" });
      setAutomation(emptyAutomationDraft());
      setCreateError(formatMessage("inboundWebhooks.form.channelLostNotice"));
      invalidatePendingConfirmIfIdle();
      return;
    }
    setChannelSelection({
      workspaceId,
      kind: "selected",
      channelId: nextChannelId,
    });
    setAutomation(emptyAutomationDraft());
    setCreateError(null);
    invalidatePendingConfirmIfIdle();
  }

  function handleAutomationChange(next: WebhookAutomationDraft) {
    setAutomation(next);
    setCreateError(null);
    invalidatePendingConfirmIfIdle();
  }

  function handleEditDraftChange(next: WebhookAutomationDraft) {
    setEditDraft(next);
    setRowError(null);
    invalidatePendingConfirmIfIdle();
  }

  function validateAutomationDraft(params: {
    channelId: string;
    draft: WebhookAutomationDraft;
    agents: readonly WebhookRosterCandidate[];
    humans: readonly WebhookRosterCandidate[];
  }):
    | {
        ok: true;
        assignedAgent: WebhookRosterCandidate | null;
        readiness: ReturnType<typeof evaluatePrStageReadiness> | null;
      }
    | { ok: false; error: string } {
    if (!eligibleChannels.some((c) => c.id === params.channelId)) {
      return {
        ok: false,
        error: formatMessage("inboundWebhooks.form.channelRequired"),
      };
    }
    if (!params.draft.assignedAgentId) {
      return { ok: true, assignedAgent: null, readiness: null };
    }
    const assignedAgent =
      params.agents.find((a) => a.id === params.draft.assignedAgentId) ?? null;
    if (!assignedAgent) {
      return {
        ok: false,
        error: formatMessage("inboundWebhooks.form.agentIneligibleNotice"),
      };
    }
    if (!isExecutionRiskVerifiable(assignedAgent)) {
      return {
        ok: false,
        error: formatMessage("inboundWebhooks.form.unknownExecutionPlaceNotice"),
      };
    }
    if (
      params.draft.assignedHumanId !== "" &&
      !params.humans.some((h) => h.id === params.draft.assignedHumanId)
    ) {
      return {
        ok: false,
        error: formatMessage("inboundWebhooks.form.humanIneligibleNotice"),
      };
    }
    if (params.draft.automationStage === "pull_request") {
      const readiness = evaluatePrStageReadiness({
        selectedRepoIds: params.draft.allowedRepoIds,
        repos: githubRepos,
      });
      if (readiness.missingRepoIds.length > 0) {
        return {
          ok: false,
          error: formatMessage("inboundWebhooks.form.missingSelectedRepos"),
        };
      }
      if (!readiness.canEnablePrStage) {
        return {
          ok: false,
          error: formatMessage("inboundWebhooks.form.prReadinessBlocked"),
        };
      }
      return { ok: true, assignedAgent, readiness };
    }
    return { ok: true, assignedAgent, readiness: null };
  }

  const pendingConfirmValid = useMemo(() => {
    if (!pendingConfirm || pendingConfirm.submitting) return true;
    if (!automationSupported) return false;
    if (pendingConfirm.mode === "create") {
      const expectedKey = buildConfirmationKey({
        mode: "create",
        channelId: targetChannelId,
        webhookMode: mode,
        label: normalizeWebhookLabel(label),
        draft: automation,
      });
      if (expectedKey !== pendingConfirm.confirmationKey) return false;
      return isDraftValidForChannel({
        channelId: targetChannelId,
        draft: automation,
        agents: channelAgents,
        humans: channelHumans,
        eligibleChannels,
        githubRepos,
      });
    }
    if (editingRowId !== pendingConfirm.installationId) return false;
    const expectedKey = buildConfirmationKey({
      mode: "edit",
      channelId: pendingConfirm.channelId,
      installationId: pendingConfirm.installationId,
      draft: editDraft,
    });
    if (expectedKey !== pendingConfirm.confirmationKey) return false;
    const editAgents = eligibleAgentsForChannel(
      rosterMembers,
      pendingConfirm.channelId,
      { workspaceId, hostedConnections }
    );
    const editHumans = eligibleHumansForChannel(
      rosterMembers,
      pendingConfirm.channelId,
      { workspaceId }
    );
    return isDraftValidForChannel({
      channelId: pendingConfirm.channelId,
      draft: editDraft,
      agents: editAgents,
      humans: editHumans,
      eligibleChannels,
      githubRepos,
    });
  }, [
    pendingConfirm,
    automationSupported,
    targetChannelId,
    mode,
    label,
    automation,
    channelAgents,
    channelHumans,
    eligibleChannels,
    githubRepos,
    editingRowId,
    editDraft,
    rosterMembers,
    workspaceId,
    hostedConnections,
  ]);

  useEffect(() => {
    if (!pendingConfirmValid) {
      setPendingConfirm(null);
    }
  }, [pendingConfirmValid]);

  function buildCreateInputFromDraft(
    draft: WebhookAutomationDraft,
    assignedAgent: WebhookRosterCandidate | null,
    confirmations?: CreateWebhookInput["confirmations"]
  ): CreateWebhookInput {
    const base: CreateWebhookInput = {
      channelId: targetChannelId,
      mode,
      label: normalizeWebhookLabel(label),
    };
    if (!automationSupported || !assignedAgent) return base;
    const resolved = resolveAssigneeHuman({
      selectedHumanId: draft.assignedHumanId || undefined,
      assignedAgent,
      eligibleHumans: channelHumans,
      actorMemberId: memberId,
      actorDisplayName: callerMember?.displayName,
    });
    const isPrStage = draft.automationStage === "pull_request";
    return {
      ...base,
      assignedAgentId: assignedAgent.id,
      assignedHumanId: resolved.humanId,
      signalType: draft.signalType,
      signalSeverity: draft.signalSeverity,
      groupKeyPath: draft.groupKeyPath.trim() || undefined,
      automationStage: draft.automationStage,
      ...(isPrStage ? { allowedRepoIds: [...draft.allowedRepoIds] } : {}),
      ...(isPrStage
        ? { excludedPaths: normalizeExcludedPaths(draft.excludedPathsText) }
        : {}),
      ...(confirmations ? { confirmations } : {}),
    };
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (createLocked || creating) return;
    if (!targetChannelId || !eligibleChannels.some((c) => c.id === targetChannelId)) {
      setCreateError(
        formatMessage(
          channelSelectionLost
            ? "inboundWebhooks.form.channelLostNotice"
            : "inboundWebhooks.form.channelRequired"
        )
      );
      return;
    }
    const issue = webhookLabelIssue(label);
    if (issue) {
      setLabelError(formatWebhookLabelIssue(formatMessage, issue));
      labelRef.current?.focus();
      return;
    }
    setLabelError(null);
    setCreateError(null);

    if (!automationSupported) {
      setRevealed(null);
      purgeWebhookCredentials(client);
      create.mutate({
        channelId: targetChannelId,
        mode,
        label: normalizeWebhookLabel(label),
      });
      return;
    }

    const validation = validateAutomationDraft({
      channelId: targetChannelId,
      draft: automation,
      agents: channelAgents,
      humans: channelHumans,
    });
    if (!validation.ok) {
      setCreateError(validation.error);
      return;
    }

    const assignedAgent = validation.assignedAgent;
    const effectiveAllowedRepos =
      automation.automationStage === "pull_request"
        ? [...automation.allowedRepoIds]
        : [];
    const required = requiredConfirmationsForSave({
      assignedAgent,
      automationStage: automation.automationStage,
      allowedRepoIds: effectiveAllowedRepos,
    });
    const input = buildCreateInputFromDraft(automation, assignedAgent);

    if (required.needsExternalConfirm || required.needsPrConfirm) {
      const readiness =
        validation.readiness ??
        evaluatePrStageReadiness({
          selectedRepoIds: effectiveAllowedRepos,
          repos: githubRepos,
        });
      const confirmationKey = buildConfirmationKey({
        mode: "create",
        channelId: targetChannelId,
        webhookMode: mode,
        label: normalizeWebhookLabel(label),
        draft: automation,
      });
      setPendingConfirm({
        confirmationKey,
        mode: "create",
        channelId: targetChannelId,
        assignedAgentId: assignedAgent?.id ?? "",
        assignedHumanId: automation.assignedHumanId,
        automationStage: automation.automationStage,
        allowedRepoIds: effectiveAllowedRepos,
        createInput: input,
        agentName: assignedAgent?.displayName ?? "",
        writePermissionApproved: readiness.writePermissionApproved,
        branchProtectionVerified: readiness.allSelectedReposProtected,
        needsExternal: required.needsExternalConfirm,
        needsPr: required.needsPrConfirm,
        confirmedExternal: false,
        confirmedPr: false,
        step: required.needsExternalConfirm ? "external" : "pull_request",
        submitting: false,
      });
      return;
    }

    setRevealed(null);
    purgeWebhookCredentials(client);
    create.mutate(input);
  }

  function startEditSave(installation: WebhookInstallation) {
    if (!automationSupported || offline || busy) return;
    setRowError(null);
    const editAgents = eligibleAgentsForChannel(
      rosterMembers,
      installation.channelId,
      { workspaceId, hostedConnections }
    );
    const editHumans = eligibleHumansForChannel(
      rosterMembers,
      installation.channelId,
      { workspaceId }
    );
    const validation = validateAutomationDraft({
      channelId: installation.channelId,
      draft: editDraft,
      agents: editAgents,
      humans: editHumans,
    });
    if (!validation.ok) {
      setRowError(validation.error);
      return;
    }
    const assignedAgent = validation.assignedAgent;
    const resolved = assignedAgent
      ? resolveAssigneeHuman({
          selectedHumanId: editDraft.assignedHumanId || undefined,
          assignedAgent,
          eligibleHumans: editHumans,
          actorMemberId: memberId,
          actorDisplayName: callerMember?.displayName,
        })
      : null;

    const isPrStage =
      assignedAgent !== null && editDraft.automationStage === "pull_request";
    const effectiveAllowedRepos = isPrStage ? [...editDraft.allowedRepoIds] : [];
    const updateInput: UpdateWebhookInput = {
      assignedAgentId: assignedAgent ? assignedAgent.id : null,
      assignedHumanId: resolved ? resolved.humanId : null,
      signalType: editDraft.signalType,
      signalSeverity: editDraft.signalSeverity,
      groupKeyPath: editDraft.groupKeyPath.trim() || null,
      automationStage: assignedAgent ? editDraft.automationStage : "notify_only",
      allowedRepoIds: effectiveAllowedRepos,
      excludedPaths: isPrStage
        ? normalizeExcludedPaths(editDraft.excludedPathsText)
        : [],
    };

    const alreadyConfirmedExternal =
      installation.assignedAgentId === assignedAgent?.id &&
      installation.executionSiteConfirmedAtMs !== undefined;
    const alreadyConfirmedPr =
      installation.automationStage === "pull_request" &&
      installation.prStageConfirmedAtMs !== undefined;

    const required = requiredConfirmationsForSave({
      assignedAgent,
      automationStage: assignedAgent ? editDraft.automationStage : "notify_only",
      alreadyConfirmedExternal,
      alreadyConfirmedPr,
      previousAllowedRepoIds: installation.allowedRepoIds ?? [],
      allowedRepoIds: effectiveAllowedRepos,
    });

    if (required.needsExternalConfirm || required.needsPrConfirm) {
      const readiness =
        validation.readiness ??
        evaluatePrStageReadiness({
          selectedRepoIds: effectiveAllowedRepos,
          repos: githubRepos,
        });
      const confirmationKey = buildConfirmationKey({
        mode: "edit",
        channelId: installation.channelId,
        installationId: installation.id,
        draft: editDraft,
      });
      setPendingConfirm({
        confirmationKey,
        mode: "edit",
        channelId: installation.channelId,
        installationId: installation.id,
        assignedAgentId: assignedAgent?.id ?? "",
        assignedHumanId: editDraft.assignedHumanId,
        automationStage: assignedAgent ? editDraft.automationStage : "notify_only",
        allowedRepoIds: effectiveAllowedRepos,
        updateInput,
        agentName: assignedAgent?.displayName ?? "",
        writePermissionApproved: readiness.writePermissionApproved,
        branchProtectionVerified: readiness.allSelectedReposProtected,
        needsExternal: required.needsExternalConfirm,
        needsPr: required.needsPrConfirm,
        confirmedExternal: false,
        confirmedPr: false,
        step: required.needsExternalConfirm ? "external" : "pull_request",
        submitting: false,
      });
      return;
    }

    update.mutate({ id: installation.id, input: updateInput });
  }

  function finishPendingConfirm(confirmedExternal: boolean, confirmedPr: boolean) {
    if (
      !pendingConfirm ||
      pendingConfirm.submitting ||
      confirmSubmittingRef.current ||
      offline ||
      busy
    ) {
      return;
    }

    if (
      pendingConfirm.mode === "create" &&
      (!targetChannelId || pendingConfirm.channelId !== targetChannelId)
    ) {
      setPendingConfirm(null);
      setCreateError(
        formatMessage(
          channelSelectionLost
            ? "inboundWebhooks.form.channelLostNotice"
            : "inboundWebhooks.form.channelRequired"
        )
      );
      return;
    }

    // Re-validate channel, agent, human, execution risk, and PR readiness right before sending.
    const liveAgents = eligibleAgentsForChannel(
      rosterMembers,
      pendingConfirm.channelId,
      { workspaceId, hostedConnections }
    );
    const liveHumans = eligibleHumansForChannel(
      rosterMembers,
      pendingConfirm.channelId,
      { workspaceId }
    );
    const liveDraft =
      pendingConfirm.mode === "create" ? automation : editDraft;
    const liveCheck = validateAutomationDraft({
      channelId: pendingConfirm.channelId,
      draft: liveDraft,
      agents: liveAgents,
      humans: liveHumans,
    });
    if (!liveCheck.ok) {
      setPendingConfirm(null);
      if (pendingConfirm.mode === "create") setCreateError(liveCheck.error);
      else setRowError(liveCheck.error);
      return;
    }

    const auditEvents = buildConfirmationAuditEvents({
      confirmedExternal,
      confirmedPr,
    });
    const sortedConfirmedRepos = [...pendingConfirm.allowedRepoIds].sort(
      (a, b) => a - b
    );
    const confirmations: CreateWebhookInput["confirmations"] = {
      ...(confirmedExternal ? { externalExecutionConfirmed: true } : {}),
      ...(confirmedPr
        ? {
            prStageConfirmed: true,
            prWorkflowSecretsConfirmed: true,
            confirmedRepoIds: sortedConfirmedRepos,
          }
        : {}),
      auditEvents,
    };

    confirmSubmittingRef.current = true;
    setPendingConfirm((cur) => (cur ? { ...cur, submitting: true } : null));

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
      return;
    }
    confirmSubmittingRef.current = false;
  }

  function handleConfirmExternal() {
    if (
      !pendingConfirm ||
      pendingConfirm.submitting ||
      confirmSubmittingRef.current ||
      offline ||
      busy
    ) {
      return;
    }
    if (
      pendingConfirm.mode === "create" &&
      (!targetChannelId || pendingConfirm.channelId !== targetChannelId)
    ) {
      setPendingConfirm(null);
      setCreateError(
        formatMessage(
          channelSelectionLost
            ? "inboundWebhooks.form.channelLostNotice"
            : "inboundWebhooks.form.channelRequired"
        )
      );
      return;
    }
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
    if (
      !pendingConfirm ||
      pendingConfirm.submitting ||
      confirmSubmittingRef.current ||
      offline ||
      busy
    ) {
      return;
    }
    if (
      pendingConfirm.mode === "create" &&
      (!targetChannelId || pendingConfirm.channelId !== targetChannelId)
    ) {
      setPendingConfirm(null);
      setCreateError(
        formatMessage(
          channelSelectionLost
            ? "inboundWebhooks.form.channelLostNotice"
            : "inboundWebhooks.form.channelRequired"
        )
      );
      return;
    }
    finishPendingConfirm(pendingConfirm.confirmedExternal, true);
  }

  function handleCancelConfirm() {
    if (pendingConfirm?.submitting || confirmSubmittingRef.current || busy) {
      return;
    }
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
            key={pendingConfirm.confirmationKey}
            confirmationKey={pendingConfirm.confirmationKey}
            step={pendingConfirm.step}
            agentName={pendingConfirm.agentName}
            writePermissionApproved={pendingConfirm.writePermissionApproved}
            branchProtectionVerified={pendingConfirm.branchProtectionVerified}
            busy={offline || busy || pendingConfirm.submitting}
            submitting={pendingConfirm.submitting || create.isPending || update.isPending}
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
              const rowAgents = eligibleAgentsForChannel(
                rosterMembers,
                installation.channelId,
                { workspaceId, hostedConnections }
              );
              const rowHumans = eligibleHumansForChannel(
                rosterMembers,
                installation.channelId,
                { workspaceId }
              );
              return (
                <WebhookRow
                  key={installation.id}
                  installation={installation}
                  automationSupported={automationSupported}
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
                  expanded={automationSupported && expandedRowId === installation.id}
                  editing={automationSupported && editingRowId === installation.id}
                  editDraft={editDraft}
                  editAgents={rowAgents}
                  editHumans={rowHumans}
                  actorDisplayName={callerMember?.displayName}
                  githubRepos={githubRepos}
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
                    invalidatePendingConfirmIfIdle();
                    setRowError(null);
                    setEditingRowId(installation.id);
                    setEditDraft(draftFromInstallation(installation));
                  }}
                  onCancelEdit={() => {
                    if (confirmSubmittingRef.current || pendingConfirm?.submitting) {
                      return;
                    }
                    setEditingRowId(null);
                    setPendingConfirm(null);
                  }}
                  onEditDraftChange={handleEditDraftChange}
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
                  onSendTest={() => handleSendTest(installation)}
                  onAcceptAssignee={() =>
                    submitAssigneeDecision(installation, "accept")
                  }
                  onDeclineAssignee={() =>
                    submitAssigneeDecision(installation, "decline")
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
                hint={
                  channelSelectionLost
                    ? formatMessage("inboundWebhooks.form.channelLostNotice")
                    : formatMessage("inboundWebhooks.form.channelHint")
                }
                hintTone={channelSelectionLost ? "danger" : "muted"}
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
                onChange={handleChannelChange}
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
                    invalidatePendingConfirmIfIdle();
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
                onChange={(next) => {
                  setMode(next as WebhookMode);
                  invalidatePendingConfirmIfIdle();
                }}
                busy={create.isPending}
                testId="webhook-mode"
              />

              {automationSupported ? (
                <WebhookAutomationFields
                  idPrefix="webhook"
                  draft={automation}
                  onChange={handleAutomationChange}
                  agents={channelAgents}
                  humans={channelHumans}
                  actorMemberId={memberId}
                  actorDisplayName={callerMember?.displayName}
                  repos={githubRepos}
                  busy={create.isPending}
                />
              ) : (
                <p
                  className="break-keep rounded-md border border-line bg-surface-muted px-3 py-2 text-meta text-ink-muted"
                  data-testid="webhook-automation-unavailable"
                >
                  {formatMessage("inboundWebhooks.form.automationUnavailableNote")}
                </p>
              )}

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
  automationSupported,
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
  automationSupported: boolean;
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
  githubRepos: readonly PrRepoCandidate[];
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
            {automationSupported && (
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
            )}
            {automationSupported && (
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
            )}
            {automationSupported && installation.assignedAgentId && (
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
            {automationSupported && (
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
            )}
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

      {automationSupported && editing && installation.status !== "revoked" && (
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
            busy={busy}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              aria-disabled={secondaryActionLocked || undefined}
              aria-describedby={lockReason(false)}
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
              aria-disabled={busy || undefined}
              aria-describedby={lockReason(false)}
              className={cn(busy && "opacity-50")}
              onClick={() => {
                if (busy) return;
                onCancelEdit();
              }}
              data-testid={`webhook-edit-cancel-${installation.id}`}
            >
              {formatMessage("inboundWebhooks.form.cancelEdit")}
            </Button>
          </div>
        </div>
      )}

      {automationSupported && expanded && (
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
      {revealed.automationMismatch && (
        <p
          className="break-keep rounded-sm border border-danger bg-surface-hover px-3 py-2 text-meta text-danger"
          role="alert"
          data-testid="webhook-create-automation-mismatch"
        >
          {formatMessage("inboundWebhooks.error.automationNotSaved")}
        </p>
      )}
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
