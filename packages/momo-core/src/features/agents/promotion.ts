import {
  ApiError, createAgentPromotionProposal, decideAgentPromotionProposal, uuidEq,
  type AgentPromotionClassification, type AgentPromotionProposal, type AgentPromotionStatus,
  type CreateAgentPromotionProposalInput, type DecideAgentPromotionProposalInput,
} from "../../lib/api";
import { isCurrentSession, sessionStamp } from "../../lib/sessionStamp";
import { WireShapeError } from "../../lib/wire";

export type AgentPromotionPhase = "idle" | AgentPromotionStatus | "denied";
export type AgentPromotionDiscardReason = "session_mismatch" | "proposal_changed" | "denied_lock" | "scope_mismatch";
export interface AgentPromotionTrackerState {
  workspaceId: string; agentId: string; proposalId: string | null; phase: AgentPromotionPhase;
  classification: AgentPromotionClassification; isTeam: boolean; proposal: AgentPromotionProposal | null;
  lastPromotedNow: boolean; lastChanged: boolean; promotionCount: number; error: unknown | null;
}
export interface AgentPromotionActionResult { applied: boolean; discardReason?: AgentPromotionDiscardReason; state: AgentPromotionTrackerState; proposal?: AgentPromotionProposal; error?: unknown }

/** Guarded promotion tracker: blocks stale 200/403 across role revocation or proposal switches and never double-counts promotions (#7879). */
export function createAgentPromotionTracker(workspaceId: string, agentId: string) {
  const ws = workspaceId.trim().toLowerCase(), agent = agentId.trim().toLowerCase();
  if (!ws || !agent) throw new WireShapeError();
  let ownerStamp = sessionStamp(), epoch = 0, issuedSeq = 0, settledSeq = 0, deniedAtSeq: number | null = null, activeProposalId: string | null = null;
  const counted = new Set<string>();
  const idle = (proposalId: string | null): AgentPromotionTrackerState => ({ workspaceId: ws, agentId: agent, proposalId, phase: "idle", classification: "personal", isTeam: false, proposal: null, lastPromotedNow: false, lastChanged: false, promotionCount: counted.size, error: null });
  let state: AgentPromotionTrackerState = idle(null);
  const syncSession = (): AgentPromotionTrackerState => {
    if (isCurrentSession(ownerStamp)) return state;
    ownerStamp = sessionStamp(); epoch += 1; settledSeq = 0; deniedAtSeq = null; activeProposalId = null; counted.clear();
    return (state = idle(null));
  };
  const selectProposal = (nextProposalId: string | null): AgentPromotionTrackerState => {
    syncSession(); epoch += 1; settledSeq = 0; deniedAtSeq = null; activeProposalId = nextProposalId?.trim().toLowerCase() || null;
    return (state = idle(activeProposalId));
  };
  async function run(targetProposalId: string | null, exec: () => Promise<AgentPromotionProposal>): Promise<AgentPromotionActionResult> {
    syncSession();
    if (targetProposalId !== null) {
      if (activeProposalId !== null && !uuidEq(activeProposalId, targetProposalId)) { epoch += 1; settledSeq = 0; deniedAtSeq = null; }
      activeProposalId = targetProposalId;
    }
    const startedAs = sessionStamp(), runEpoch = epoch, seq = ++issuedSeq;
    try {
      const res = await exec();
      if (!isCurrentSession(startedAs)) return { applied: false, discardReason: "session_mismatch", state: syncSession() };
      if (runEpoch !== epoch) return { applied: false, discardReason: "proposal_changed", state };
      if (deniedAtSeq !== null && seq <= deniedAtSeq) return { applied: false, discardReason: "denied_lock", state };
      if (seq < issuedSeq || seq <= settledSeq) return { applied: false, discardReason: "proposal_changed", state };
      if (!uuidEq(res.agentId, agent) || (targetProposalId !== null && !uuidEq(res.proposalId, targetProposalId))) return { applied: false, discardReason: "scope_mismatch", state };
      if (activeProposalId !== null && !uuidEq(activeProposalId, res.proposalId)) epoch += 1;
      const isTeam = res.status === "promoted" && res.promoted && res.classification === "team";
      deniedAtSeq = null; settledSeq = Math.max(settledSeq, seq); activeProposalId = res.proposalId; if (isTeam && res.promotedNow) counted.add(res.proposalId);
      state = { workspaceId: ws, agentId: agent, proposalId: res.proposalId, phase: res.status, classification: isTeam ? "team" : "personal", isTeam, proposal: res, lastPromotedNow: res.promotedNow, lastChanged: res.changed, promotionCount: counted.size, error: null };
      return { applied: true, state, proposal: res };
    } catch (error) {
      if (!isCurrentSession(startedAs)) return { applied: false, discardReason: "session_mismatch", state: syncSession(), error };
      if (runEpoch !== epoch) return { applied: false, discardReason: "proposal_changed", state, error };
      if (targetProposalId !== null && activeProposalId !== null && !uuidEq(targetProposalId, activeProposalId)) return { applied: false, discardReason: "proposal_changed", state, error };
      if (deniedAtSeq !== null && seq <= deniedAtSeq) return { applied: false, discardReason: "denied_lock", state, error };
      if (seq <= settledSeq) return { applied: false, discardReason: "proposal_changed", state, error };
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        deniedAtSeq = Math.max(deniedAtSeq ?? 0, issuedSeq, seq);
        settledSeq = Math.max(settledSeq, seq);
        state = { ...idle(targetProposalId ?? state.proposalId), phase: "denied", error };
        return { applied: true, state, error };
      }
      if (seq < issuedSeq) return { applied: false, discardReason: "proposal_changed", state, error };
      settledSeq = Math.max(settledSeq, seq);
      state = { ...state, lastPromotedNow: false, lastChanged: false, error };
      return { applied: false, state, error };
    }
  }
  return {
    getState: () => syncSession(), selectProposal, syncSession,
    propose: (input?: CreateAgentPromotionProposalInput) => run(null, () => createAgentPromotionProposal(ws, agent, input)),
    decide: (proposalId: string, input: DecideAgentPromotionProposalInput) => { const id = proposalId.trim().toLowerCase(); return id ? run(id, () => decideAgentPromotionProposal(ws, agent, id, input)) : Promise.reject(new WireShapeError()); },
  };
}
