import type { LocaleService } from "@momo/core/i18n";
import type { Member, AgentRunProgress, Message } from "@momo/core/lib/api";
import { fetchMessages } from "@momo/core/lib/api";
import { agentCardModel, resolveApprovalStatus, type AgentApprovalCardModel } from "@momo/core/features/timeline/agentCardModel";
import { requestBundleModel, runBundleCanDecide, runBundleSnapshot, type RequestBundleContext } from "@momo/core/features/timeline/requestBundle";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { decisionNote } from "@/features/inbox/approvalsPanel";
import { rememberSettledApproval, settledApprovalFor, type SettledReceipt } from "@/features/timeline/settledApprovals";
import { decisionStageSnapshot, openDecisionStage, type DecisionStageEntry, type DecisionStageRequest } from "./openDecisionStage";

/**
 * ApprovalBody와 무대는 같은 명부·서버 권한·옛 카드 폴백을 읽어요. 그 승인의 run 진행 bundle을 알면
 * (`run`) 서버가 보는 사람에게 해 준 「못 한다」(`canDecide: false`)도 읽어요: 단추를 거두기만 하고,
 * 「한다」는 단추를 더 세우지 않아요.
 *
 * 같은 `run`을 문맥에도 실어요(#5254). 결과 줄(`tool_result`) 없이 끝나는 도구 호출(에이전트 오류·사람의 중단)은 카드가
 * 말할 길이 이 run의 끝뿐이고, 폰이 `requestBundleModel`에 `run`을 넘기는 것과 같은 코어 규칙(`requestBundleState`의 run 가지)이
 * 읽어요. 결과가 카드에 있으면 그 결과가 먼저예요(코어 순서). 「이 승인에 이어진 run」을 고르는 일은 부른 쪽의 몫이에요.
 */
export function approvalBundleContext(
  card: { bundle?: AgentApprovalCardModel["bundle"]; approvalId?: string | null },
  member: Member,
  directory: Directory,
  run?: Pick<AgentRunProgress, "bundle" | "phase" | "endReason">,
  ledgerCanDecide?: boolean
): Omit<RequestBundleContext, "nowMs" | "formatMessage"> {
  const viewer = memberFor(directory, member.id) ?? member;
  const role = memberFor(directory, member.id)?.role;
  return {
    showInitiativeInTitle: true,
    viewerMemberId: member.id,
    viewerKind: viewer.kind,
    canDecide:
      ledgerCanDecide !== false &&
      (card.bundle?.canDecide ?? true) &&
      runBundleCanDecide(run, card.approvalId) !== false,
    isWorkspaceAdmin: role === "owner" || role === "admin",
    nameFor: (id) => memberFor(directory, id)?.displayName,
    ...(run === undefined ? {} : { run }),
  };
}

export function approvalBundleCard(
  card: AgentApprovalCardModel,
  receipt: SettledReceipt | null = settledApprovalFor(card.approvalId)
): AgentApprovalCardModel {
  const status = resolveApprovalStatus(receipt?.status ?? null, card.status);
  return {
    ...card, status,
    decidedByMemberId: receipt?.decidedByMemberId ?? card.decidedByMemberId,
    ...(card.bundle ? { bundle: { ...card.bundle, ...(receipt ? { status } : {}) } } : {}),
  };
}

function settlement(
  formatMessage: LocaleService["formatMessage"],
  cards: readonly DecisionStageEntry[]
): NonNullable<DecisionStageRequest["onSettled"]> {
  return (id, outcome, accountKey) => {
    if (outcome.kind === "error") return;
    const card = cards.find((entry) => entry.id === id)?.card;
    // 원래 카드와 같은 결정 영수증. 1회 값은 무대의 state에만 남아요.
    rememberSettledApproval(
      card?.approvalId,
      {
        status: outcome.status ?? "pending", decidedAtMs: outcome.decidedAtMs,
        decidedByMemberId: outcome.decidedByMemberId, note: decisionNote(outcome, formatMessage).text,
      },
      accountKey
    );
  };
}

export function openApprovalDecisionStage({ formatMessage, card, member, directory, workspaceId, opener, source }: {
  formatMessage: LocaleService["formatMessage"];
  card: AgentApprovalCardModel; member: Member; directory: Directory; workspaceId: string;
  opener: HTMLElement | null; source: () => HTMLElement | null;
}) {
  const context = approvalBundleContext(card, member, directory);
  const prepared = approvalBundleCard(card);
  if (!requestBundleModel(prepared, { ...context, formatMessage, nowMs: Date.now() }).canDecide) return;
  const cards = [{ id: card.approvalId!, card: prepared }];
  openDecisionStage({ workspaceId, cards, context, selectedId: cards[0].id, opener, source, onSettled: settlement(formatMessage, cards) });
}

/** 서버가 decision_mode를 안 보내는 동안에도 칩·요약 줄은 실제 카드를 찾아 열어요. */
export function openRunDecisionStage({ formatMessage, runs, member, directory, workspaceId, channelId, triggerSeq, opener, fallback }: {
  formatMessage: LocaleService["formatMessage"];
  runs: readonly AgentRunProgress[]; member: Member; directory: Directory; workspaceId: string;
  channelId: string; triggerSeq: number; opener: HTMLElement | null; fallback: () => void;
}) {
  const source = (id: string) => Array.from(document.querySelectorAll<HTMLElement>("[data-message-id]"))
    .find((node) => node.dataset.messageId === id.toLowerCase())?.querySelector<HTMLElement>('[data-testid="agent-card"]')
    ?? (opener?.isConnected ? opener.closest<HTMLElement>("[data-message-id]") ?? opener : null);
  const context = approvalBundleContext({}, member, directory);
  const controller = openDecisionStage({ workspaceId, cards: [], context, loading: true, opener, source, onRetry: () => { void load(); },
    onSettled: (id, outcome, accountKey) => settlement(formatMessage, entries)(id, outcome, accountKey) });
  const ticket = decisionStageSnapshot()!.ticket;
  let entries: DecisionStageEntry[] = [];
  const current = () => { const snapshot = decisionStageSnapshot(); return snapshot?.ticket === ticket && snapshot.open; };
  async function load() {
    controller.update({ loading: true, error: null });
    try {
      const approvalIds = new Set(runs.flatMap((run) => [run.approvalId, runBundleSnapshot(run)?.approvalId].filter((id): id is string => Boolean(id)).map((id) => id.toLowerCase())));
      const runIds = new Set(runs.map((run) => run.id.toLowerCase()));
      const found = new Map<string, DecisionStageEntry>();
      const collect = (messages: Message[]) => {
        for (const message of messages) {
          const card = agentCardModel(message);
          if (card?.kind !== "approval" || card.isResumeOffer || !card.approvalId) continue;
          const runId = message.props?.run_id ?? message.props?.runId;
          if (!approvalIds.has(card.approvalId.toLowerCase()) && !(typeof runId === "string" && runIds.has(runId.toLowerCase()))) continue;
          const prepared = approvalBundleCard(card);
          // 그 승인을 가리키는 run의 bundle이 「못 한다」면 무대에 올리지 않아요(서버가 보는 사람 기준으로 판정).
          const run = runs.find((candidate) => runBundleCanDecide(candidate, card.approvalId) !== undefined);
          if (requestBundleModel(prepared, { ...approvalBundleContext(card, member, directory, run), formatMessage, nowMs: Date.now() }).canDecide) {
            found.set(card.approvalId.toLowerCase(), { id: message.id, card: prepared });
          }
        }
      };
      // 기존 채널 history는 본류와 답글을 함께 읽어요. DM 카드도 같은 경로예요.
      let after = triggerSeq;
      while (true) {
        const page = await fetchMessages(workspaceId, channelId, { after, limit: 200 });
        if (!current()) return;
        collect(page.messages);
        const next = Math.max(after, ...page.messages.map((message) => message.seq));
        if (page.messages.length < 200 || next <= after) break;
        after = next;
      }
      entries = [...found.values()];
      if (entries.length === 0) { controller.close(); fallback(); return; }
      controller.update({ cards: entries, context: approvalBundleContext(entries[0].card, member, directory), loading: false });
    } catch {
      controller.update({ loading: false, error: formatMessage("timeline.decisionStage.loadError") });
    }
  }
  void load();
}
