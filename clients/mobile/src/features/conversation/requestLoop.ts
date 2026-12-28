import type {LocaleService} from '@momo/core/i18n';
import type {AgentRunProgress, Message} from '@momo/core/lib/api';
import {
  agentCardModel,
  type AgentApprovalCardModel,
} from '@momo/core/features/timeline/agentCardModel';
import {
  requestBundleModel,
  runBundleCanDecide,
  runBundleSnapshot,
} from '@momo/core/features/timeline/requestBundle';
import {
  memberFor,
  type Directory,
} from '@momo/core/features/workspace/directory';
import type {ApprovalGate, ApprovalReceipt} from './approvalGate';
import {mentionedAgents} from '@momo/core/features/routing/mentionTargets';
import {uuidEq} from '@momo/core/lib/api';
import {str} from '@momo/core/lib/wire';
import {isAtWork} from '../agents/workBelow';

/** run 첫 읽기 전의 예약은 실제 에이전트 멘션이 있는 요청에만 해요. */
export function hasAgentRequest(message: Message, directory: Directory): boolean {
  return mentionedAgents(message.body ?? '', [...directory.byId.values()]).length > 0;
}

/** 가산 필드를 보내지 않는 서버는 지금 카드의 모양을 유지해요. */
export function hasRequestBundle(card: AgentApprovalCardModel): boolean {
  const bundle = card.bundle;
  return (
    !card.isResumeOffer &&
    bundle !== undefined &&
    (bundle.intent !== undefined ||
      bundle.result !== undefined ||
      bundle.decisionMode !== undefined ||
      bundle.canDecide !== undefined ||
      card.action?.rows.some(row => row.after !== undefined) === true)
  );
}

/** 낱말·상태·값은 코어가 정하고, 폰은 현재 원장의 문과 명부만 보태요. */
export function phoneRequestBundle(
  formatMessage: LocaleService['formatMessage'],
  card: AgentApprovalCardModel,
  directory: Directory,
  viewerMemberId: string | undefined,
  gate: ApprovalGate | null,
  receipt: ApprovalReceipt | undefined,
  nowMs: number,
  offline = false,
  run?: AgentRunProgress,
  allValues = false,
) {
  const viewer = memberFor(directory, viewerMemberId);
  const status = receipt?.status ?? card.status;
  return requestBundleModel(
    {
      ...card,
      status,
      expiresAtMs: gate?.expiresAtMs ?? card.expiresAtMs,
      bundle: {
        ...card.bundle,
        ...(receipt?.status ? {status: receipt.status} : {}),
      },
    },
    {
      nowMs,
      formatMessage,
      run,
      allValues,
      viewerMemberId,
      viewerKind: viewer?.kind,
      // 현장의 문(대기 목록·영수증·연결)에 더해, 서버가 이 승인에 대해 보는 사람에게 「못 한다」고
      // 했으면(run 진행 bundle의 `canDecide`) 단추를 거둬요. 「한다」는 단추를 더 세우지 않아요.
      canDecide:
        gate !== null &&
        receipt === undefined &&
        !offline &&
        runBundleCanDecide(run, card.approvalId) !== false,
      nameFor: id => memberFor(directory, id)?.displayName,
      isWorkspaceAdmin: viewer?.role === 'owner' || viewer?.role === 'admin',
    },
  );
}

/**
 * 부른 글 곁의 「작업 중」 칩이 되풀이하는 말인가 (#8097). 답이 대화에 바로 서는 곳(코어 `dmAnswersInTalk`)에서만 물어요: 맨 아래 줄이 그 에이전트의 일을 말하는
 * 중이거나, 대화의 승인 카드가 묻고 있으면 칩은 비켜요(카드는 서버의 기록보다 먼저 와서, 그동안 「작업 중」은 틀린 말이에요). 그 밖에는(연결이 끊김 · 신호를 못 받음)
 * 칩이 말해요: 아무도 말하지 않는 때가 없어야 해요. 에이전트와의 1:1은 칸까지 함께 접는 `requestQuiet`가 정해요.
 */
export function chipRepeats(
  run: AgentRunProgress,
  working: readonly {memberId: string}[] | undefined,
  asks: boolean,
): boolean {
  return isAtWork(run) && (asks || working?.some(({memberId}) => uuidEq(memberId, run.agentMemberId)) === true);
}

/** 목록마다 한 번만 짓는 닻. 코어가 읽은 승인 id만 연결 근거로 써요. */
export function requestLoopIndex(
  messages: readonly Message[],
  runs: readonly AgentRunProgress[],
) {
  const byApproval = new Map<
    string,
    {message: Message; card: AgentApprovalCardModel}
  >();
  // 실행마다 「대기」로 선 승인들. 카드는 서버의 진행 기록보다 먼저 온다. 카드 글의 상태는 그때의 기록이라, 지금도 기다리는지는 승인 목록이 말한다(`approvalGate.ts`).
  const asked = new Map<string, string[]>();
  for (const message of messages) {
    if (message.type !== 'approval_request' || message.state === 'deleted')
      continue;
    const card = agentCardModel(message);
    if (card?.kind === 'approval' && card.approvalId !== null) {
      byApproval.set(card.approvalId.toLowerCase(), {message, card});
      const runId = card.status === 'pending' ? str(message.props, 'run_id')?.toLowerCase() : undefined;
      if (runId !== undefined) asked.set(runId, [...(asked.get(runId) ?? []), card.approvalId]);
    }
  }
  const entryFor = (run: AgentRunProgress) => {
    const approvalId = runBundleSnapshot(run)?.approvalId ?? run.approvalId;
    return approvalId === undefined
      ? undefined
      : byApproval.get(approvalId.toLowerCase());
  };
  const cardFor = (run: AgentRunProgress) => entryFor(run)?.message;
  const runForCard = new Map<string, AgentRunProgress>();
  for (const run of runs) {
    const card = cardFor(run);
    if (card) runForCard.set(card.id.toLowerCase(), run);
  }
  return {
    cardFor,
    runForCard,
    /** 이 실행이 지금 사람의 답을 기다리는가: 카드가 섰고, 승인 목록에도 아직 있다. 목록을 모르면 아니라고 한다(칩이 말한다). */
    asksFor: (run: AgentRunProgress, gates: ReadonlyMap<string, ApprovalGate> | undefined) =>
      asked.get(run.id.toLowerCase())?.some(id => gates?.has(id) === true) === true,
    bundleFor: (run: AgentRunProgress) => {
      return entryFor(run)?.card.bundle ?? runBundleSnapshot(run);
    },
    bundleTargetFor: (run: AgentRunProgress) => {
      const card = cardFor(run);
      return card === undefined ? undefined : {id: card.id, seq: card.seq};
    },
  };
}
