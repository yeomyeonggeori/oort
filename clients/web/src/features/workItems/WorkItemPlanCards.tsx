import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Brain, FolderGit2, Hash } from "lucide-react";
import { Button } from "@/design/ui/button";
import { ApprovalActions } from "@/features/timeline/ApprovalActions";
import { useLocaleService } from "@/i18n/useLocaleService";
import { approvalWaitingLine } from "@momo/core/features/timeline/requestBundle";
import { workItemQueryKeys } from "@momo/core/features/workItems/api";
import {
  claimActions, planActions, type ClaimCard, type PlanDraftCard, type PlanSourceKind,
} from "@momo/core/features/workItems/cards";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { NoteForm } from "./WorkItemActivity";
import { WORK_ITEM_PLAN_CARDS_ENABLED } from "./workItemActivityModel";

// Reading this as: 담당 없는 업무의 허락 카드(W1c) · 작업 계획 초안(W1d), 기능 표시 뒤. 결정은 승인 카드와 같은 부품 · 같은 결정
// 행(「허락 · 진행」 = 승인, 「아니요 · 그만」 = 거부). 「고치기」는 결정이 아니라 사람의 말 쓰기다. 에이전트 글은 일반 텍스트.

const CARD = "rounded-md border border-line bg-surface px-3 py-2 text-label";
const SOURCE_ICON: Record<PlanSourceKind, typeof Brain> = { memory: Brain, channel: Hash, repo: FolderGit2 };
const josa = (name: string) => (takesFinalForm(name) ? "final" : "other");

export function WorkItemPlanCards({ workspaceId, number, claim, plan, nameOf, enabled = WORK_ITEM_PLAN_CARDS_ENABLED }: {
  workspaceId: string; number: number; claim: ClaimCard | null; plan: PlanDraftCard | null;
  nameOf: (memberId: string) => string; enabled?: boolean;
}) {
  if (!enabled) return null;
  return (
    <>
      {claim && <ClaimView workspaceId={workspaceId} number={number} card={claim} nameOf={nameOf} />}
      {plan && <PlanView workspaceId={workspaceId} number={number} card={plan} nameOf={nameOf} />}
    </>
  );
}

function ClaimView({ workspaceId, number, card, nameOf }: { workspaceId: string; number: number; card: ClaimCard; nameOf: (id: string) => string }) {
  const { formatMessage } = useLocaleService();
  const client = useQueryClient();
  const agent = nameOf(card.agentMemberId);
  // 「허락」과 「아니요」의 결정자는 서버가 따로 판정한다. 한쪽만 가진 사람을 위한 단추 하나짜리 결정 부품은 아직 없다 —
  // 둘 다 가진 사람에게만 부품을 세우고, 그 밖은 대기 줄이다(인계 「planner가 정할 것」).
  const both = claimActions(card).length === 2;
  return (
    <div className={CARD} data-testid="work-item-claim">
      <p className="font-semibold text-ink">{formatMessage("workItems.claim.title", { agent, josa: josa(agent) })}</p>
      <p className="mt-1 text-ink">{formatMessage("workItems.claim.question")}</p>
      <p className="text-ink-muted">{formatMessage("workItems.claim.detail")}</p>
      {both ? (
        <ApprovalActions approvalId={card.approvalId} lead="" className="pt-2" testIdPrefix="work-item-claim"
          verbs={{ approve: formatMessage("workItems.claim.allow"), reject: formatMessage("workItems.claim.deny") }}
          onSettled={() => void client.invalidateQueries({ queryKey: workItemQueryKeys.one(workspaceId, number) })} />
      ) : <p className="mt-2 text-ink-muted" data-testid="work-item-claim-waiting">{approvalWaitingLine(formatMessage)}</p>}
    </div>
  );
}

function PlanView({ workspaceId, number, card, nameOf }: { workspaceId: string; number: number; card: PlanDraftCard; nameOf: (id: string) => string }) {
  const { formatMessage } = useLocaleService();
  const client = useQueryClient();
  const [revising, setRevising] = useState(false);
  const actions = planActions(card);
  const eventsKey = workItemQueryKeys.events(workspaceId, number);
  const part = (labelKey: "workItems.plan.goal" | "workItems.plan.deliverables" | "workItems.plan.ifBlocked", text: string) => (
    <div className="mt-2"><p className="text-meta font-semibold text-ink-muted">{formatMessage(labelKey)}</p><p className="whitespace-pre-wrap break-words text-ink">{text}</p></div>
  );
  return (
    <div className={CARD} data-testid="work-item-plan">
      <div className="flex items-center gap-2">
        <p className="font-semibold text-ink">{formatMessage("workItems.plan.title", { agent: nameOf(card.agentMemberId) })}</p>
        {card.revision > 1 && (
          <span className="rounded-sm bg-surface-muted px-1 text-meta text-ink-muted" data-testid="work-item-plan-revision">
            {formatMessage("workItems.plan.revision", { revision: card.revision })}
          </span>
        )}
        <span className="flex-1" />
        <span className="rounded-sm bg-agent-soft px-1 text-meta font-semibold text-agent">{formatMessage("workItems.origin.agentReport")}</span>
      </div>
      {part("workItems.plan.goal", card.goal)}
      <div className="mt-2">
        <p className="text-meta font-semibold text-ink-muted">{formatMessage("workItems.plan.steps")}</p>
        <ol className="list-decimal pl-6 text-ink">{card.steps.map((step, i) => <li key={i} className="break-words">{step}</li>)}</ol>
      </div>
      <div className="mt-2">
        <p className="text-meta font-semibold text-ink-muted">{formatMessage("workItems.plan.sources")}</p>
        <ul className="mt-1 flex flex-wrap gap-1">
          {card.sources.map((source, i) => {
            const Icon = SOURCE_ICON[source.kind];
            return (
              <li key={i} className="inline-flex items-center gap-1 rounded-full bg-surface-muted px-2 text-meta text-ink" data-kind={source.kind}>
                <Icon className="size-3" aria-hidden="true" />{source.label}
              </li>
            );
          })}
        </ul>
      </div>
      {part("workItems.plan.deliverables", card.deliverables)}
      {part("workItems.plan.ifBlocked", card.ifBlocked)}
      {actions.length > 0 && (
        // 차례는 「그만 · 고치기 · 진행」(ADR-0189 증보 9 — 주 단추는 오른쪽 끝): 고치기는 결정 부품이 두 결정 단추 사이에 내준 자리에 선다.
        <ApprovalActions approvalId={card.approvalId} lead="" className="px-0 pt-2" testIdPrefix="work-item-plan"
          verbs={{ approve: formatMessage("workItems.plan.proceed"), reject: formatMessage("workItems.plan.stop") }}
          onSettled={() => void client.invalidateQueries({ queryKey: eventsKey })}
          beforeReject={actions.includes("revise") ? (
            <Button variant="secondary" size="sm" aria-expanded={revising} onClick={() => setRevising(!revising)} data-testid="work-item-plan-revise">
              {formatMessage("workItems.plan.revise")}
            </Button>
          ) : null} />
      )}
      {revising && <NoteForm workspaceId={workspaceId} number={number} queryKey={eventsKey} label="workItems.plan.revise" testId="work-item-plan-note" autoFocus />}
    </div>
  );
}
