import type {LocaleService} from '@momo/core/i18n';
import type {AgentRunProgress, Message} from '@momo/core/lib/api';
import {
  agentCardModel,
  approvalRunId,
  type AgentApprovalCardModel,
} from '@momo/core/features/timeline/agentCardModel';
import {
  requestBundleModel,
  runBundleCanDecide,
  runBundleSnapshot,
  withDecisionLedger,
} from '@momo/core/features/timeline/requestBundle';
import {
  memberFor,
  type Directory,
} from '@momo/core/features/workspace/directory';
import type {ApprovalGate, ApprovalReceipt} from './approvalGate';
import {mentionedAgents} from '@momo/core/features/routing/mentionTargets';
import {uuidEq} from '@momo/core/lib/api';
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
    (card.isReversible !== undefined ||
      bundle.intent !== undefined ||
      bundle.result !== undefined ||
      bundle.decisionMode !== undefined ||
      bundle.canDecide !== undefined ||
      card.action?.rows.some(row => row.after !== undefined) === true)
  );
}

// 대화에서는 옛 글도 같은 카드로 읽는다. 무대가 없는 별도 표면은 받은 정보로 판정한다.
export function usesRequestCard(card: AgentApprovalCardModel, gate: ApprovalGate | null | undefined, inConversation: boolean) {
  return !card.isResumeOffer && !card.action?.id.startsWith('expression.') &&
    (inConversation || hasRequestBundle(card) || gate?.decisionMode !== undefined || gate?.reversible === false);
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
  const effective = withDecisionLedger(card, gate?.decisionMode, gate?.reversible);
  return requestBundleModel(
    {
      ...effective,
      status,
      decidedByMemberId: receipt?.decidedByMemberId ?? card.decidedByMemberId,
      expiresAtMs: gate?.expiresAtMs ?? card.expiresAtMs,
      bundle: {
        ...effective.bundle,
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
        gate.canDecide !== false &&
        receipt === undefined &&
        !offline &&
        runBundleCanDecide(run, card.approvalId) !== false,
      nameFor: id => memberFor(directory, id)?.displayName,
      isWorkspaceAdmin: viewer?.role === 'owner' || viewer?.role === 'admin',
    },
  );
}

/**
 * 부른 글 곁의 「작업 중」 칩이 되풀이하는 말인가 (#8097 · #8126). 맨 아래에 그 에이전트의 줄이 서서 이 일을 말하는 중이면 칩은 비켜요. 그 밖에는(연결이 끊김 · 신호를
 * 못 받음) 칩이 말해요: 아무도 말하지 않는 때가 없어야 해요.
 *
 * 한 에이전트가 두 글의 일을 함께 하면 줄은 그래도 하나예요. 그때는 어느 글의 일인지를 칩이 남아 말해요. `runs`는 이 대화의 실행 전부예요.
 * 에이전트와의 1:1은 칸까지 함께 접는 `requestQuiet`가 정해요.
 */
export function chipRepeats(
  run: AgentRunProgress,
  runs: readonly AgentRunProgress[],
  working: readonly {memberId: string}[] | undefined,
): boolean {
  const same = (id: string) => uuidEq(id, run.agentMemberId);
  return isAtWork(run) && working?.some(({memberId}) => same(memberId)) === true && !runs.some(other => !uuidEq(other.id, run.id) && same(other.agentMemberId) && isAtWork(other));
}

/**
 * 목록마다 한 번만 짓는 닻. 코어가 읽은 승인 id만 연결 근거로 써요.
 *
 * `asking`은 지금 사람을 기다리는 승인들이에요(`approvalAsking.ts`). 카드는 서버의 진행 기록보다 먼저 와요: 그 카드의 실행은 기록이 아직 「일하는 중」이라 해도
 * 승인을 기다리는 것으로 읽어요. 30초마다 다시 읽는 주기를 기다리면 그동안 부른 글 아래가 비거나 틀린 말을 해요(#8126).
 */
export function requestLoopIndex(
  messages: readonly Message[],
  given: readonly AgentRunProgress[],
  asking?: ReadonlySet<string>,
) {
  const byApproval = new Map<
    string,
    {message: Message; card: AgentApprovalCardModel}
  >();
  // 실행마다 지금 기다리는 승인. 카드 글의 상태는 그때의 기록이라 그것만으로는 정하지 않는다.
  const asked = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== 'approval_request' || message.state === 'deleted')
      continue;
    const card = agentCardModel(message);
    if (card?.kind === 'approval' && card.approvalId !== null) {
      byApproval.set(card.approvalId.toLowerCase(), {message, card});
      const runId = card.status === 'pending' ? approvalRunId(message) : null;
      if (runId !== null && asking?.has(card.approvalId) === true) asked.set(runId, card.approvalId);
    }
  }
  const asks = (run: AgentRunProgress) => asked.get(run.id.toLowerCase());
  const runs = asked.size === 0 ? given : given.map(run => (asks(run) !== undefined && isAtWork(run)
    ? {...run, status: 'awaiting_approval' as const, phase: 'awaiting_approval' as const, approvalId: asks(run), bundle: undefined}
    : run));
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
    /** 위의 셈을 마친 실행들. 받은 것과 같으면 같은 배열이다. */
    runs,
    cardFor,
    runForCard,
    /** 이 실행이 지금 사람의 답을 기다리고, 그 카드가 이 목록에 서 있는가. */
    asksFor: (run: AgentRunProgress) => asks(run) !== undefined,
    bundleFor: (run: AgentRunProgress) => {
      return entryFor(run)?.card.bundle ?? runBundleSnapshot(run);
    },
    bundleTargetFor: (run: AgentRunProgress) => {
      const card = cardFor(run);
      return card === undefined ? undefined : {id: card.id, seq: card.seq};
    },
  };
}
