import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";
import { elapsedSpan, REQUEST_WORD, RUN_PHASE_PAUSED } from "./runPhase";
import {
  RUN_STATUS_CLAIMED,
  RUN_STATUS_WORKING,
  type DoorbellFact,
} from "./runStatusLine";
import { takesFinalForm } from "../../lib/koreanParticle";
import { assistantStatus, type AssistantStatus } from "./assistantStatus";
import {
  agentLabel,
  turnHubSentence,
  unknownAgentName,
  type AgentLivenessLookup,
  type AgentNameLookup,
  type AgentNameParts,
} from "./turnCopy";
import { isServerStartStage, railStageLabel } from "./workTimeline";
import type { AgentTurnState, AgentWorkingSignal } from "./workingSignal";

// 한 줄에는 하는 일 한마디(모르면 상태)만 두고, 지난 단계와 시간은 펼친 내용으로 보낸다.
// 여러 명이면 승인을 기다리는 사람, 다시 부를 수 있는 사람부터 보여 준다.
export type RailPhase =
  | "received"
  | "woken"
  | "claimed"
  | "working"
  | "approval"
  | "paused";

/** 요청이 닿았다(아직 아무도 가져가지 않음). */
export const RAIL_WORD_RECEIVED = "부르는 중";
/** 깨우는 신호가 닿았다(아직 아무도 가져가지 않음). */
export const RAIL_WORD_WOKEN = "깨움";

export const RAIL_WORD_KEYS: Readonly<Record<RailPhase, PlainMessageKey>> = {
  received: "timeline.memberPanel.phaseReceived",
  woken: "timeline.memberPanel.phaseWoken",
  claimed: "sidebar.now.claimed",
  working: "sidebar.now.working",
  approval: "sidebar.now.awaitingApproval",
  paused: "timeline.memberPanel.phasePaused",
};

/** 레일 국면의 한 낱말. */
export function railWord(
  phase: RailPhase,
  formatMessage: MessageService["formatMessage"]
): string {
  return formatMessage(RAIL_WORD_KEYS[phase]);
}

export const RAIL_WORD: Readonly<Record<RailPhase, string>> = {
  received: RAIL_WORD_RECEIVED,
  woken: RAIL_WORD_WOKEN,
  claimed: RUN_STATUS_CLAIMED,
  working: RUN_STATUS_WORKING,
  approval: REQUEST_WORD.approval,
  paused: RUN_PHASE_PAUSED,
};

/** 줄을 이끄는 순서(작을수록 앞): 사람을 기다리는 쪽이 먼저, 그다음 일이 진행된 쪽. */
const LEAD_RANK: Readonly<Record<RailPhase, number>> = {
  approval: 0,
  paused: 1,
  working: 2,
  claimed: 3,
  woken: 4,
  received: 5,
};

export interface RailAgent {
  /** React 키. */
  key: string;
  memberId: string;
  name: AgentNameParts;
  state: AgentTurnState;
  phase: RailPhase;
  /** 국면의 한 낱말(부르는 중·깨움·가져감·작업 중·승인 대기·일시 정지). 내 일 앞에 남은 수를 알면 「앞에 n건」. */
  word: string;
  status?: AssistantStatus;
  /** 이름과 조사를 포함한 재호출 안내. */
  unseen?: string;
  /** 에이전트가 보고한 최근 단계. 작업 중에만 있다. */
  stage?: string;
  /** 지금 정말 일하는 중이다(점이 도는 조건): 작업 중, 또는 가져간 뒤 소식이 끊기지 않은 가져감. */
  active: boolean;
  /** 사람이 할 일이 있다(승인 대기). */
  needsHuman: boolean;
  /** 팝오버에만 쓰는 1분 단위 근거(「12분째」「3분 전에 가져감」). 1분 미만이거나 모르면 없다. */
  detail?: string;
  runId?: string;
  startedAtMs?: number;
  /** 이 에이전트의 서버 사실(보조기술 문장·행동이 읽는다). */
  server?: AgentWorkingSignal["server"];
}

export interface ActivityRail {
  /** 눈에 보이는 한 줄. 초 단위 숫자가 없다. 항상 `leadLabel`로 시작한다(표면이 이름만 따로 칠할 수 있게). */
  text: string;
  /** 이끄는 에이전트의 이름(같은 이름이 둘이면 핸들이 붙는다). */
  leadLabel: string;
  /** 줄을 이끄는 에이전트. */
  lead: RailAgent;
  /** 팝오버의 목록. 이끄는 쪽이 맨 앞이다. */
  agents: readonly RailAgent[];
  /** 합친 줄이면 이끄는 쪽 외의 수(「+N」). 한 에이전트면 0. */
  extra: number;
  /** 지금 정말 일하는 에이전트가 있다. */
  active: boolean;
  /** 사람이 할 일이 있는 에이전트가 있다. */
  needsHuman: boolean;
  /** 보조기술 이름: 모든 에이전트와 상태를 말한다. 숫자가 없다. */
  label: string;
}

export interface ActivityRailOptions {
  livenessFor?: AgentLivenessLookup;
  /** run별 깨우는 신호 사실(원장). 모르면 undefined: 그 run은 「부르는 중」으로 말한다. */
  doorbellFor?: (runId: string) => DoorbellFact | null | undefined;
  /**
   * 승인을 기다리는 에이전트의 낱말을 표면이 정한다(웹 #8066: 답하는 자리가 따로 있어 「승인 필요」 대신 누구를 기다리는지 말한다).
   * 생략하면 공용 낱말이다(폰).
   */
  approvalWordFor?: (memberId: string) => string;
  /** 레일 낱말·접근성 이름 문장을 사전으로 말한다. */
  formatMessage: MessageService["formatMessage"];
}

/**
 * 열린 턴 → 레일의 국면. 채널 멤버 패널(#5686 `channelAgentNow`)도 이 함수로 낱말을 고른다: 같은 run을 입력창
 * 레일과 패널이 다른 낱말로 말하지 않게.
 */
export function railPhaseOf(
  turn: AgentWorkingSignal,
  doorbell: DoorbellFact | null | undefined
): RailPhase {
  if (turn.server?.phase === "queued" && turn.state === "working") return "received";
  if (turn.state === "working") return "working";
  if (turn.state === "awaiting_approval") {
    return turn.server?.phase === "paused" ? "paused" : "approval";
  }
  if (turn.server?.phase === "claimed") return "claimed";
  // 깨우는 신호가 **닿았다**고 원장이 말할 때만 「깨움」이다. 닿지 않았으면 그것은 깨움이 아니다.
  return doorbell !== null && doorbell !== undefined && !doorbell.failed
    ? "woken"
    : "received";
}

/** 지금 하는 일의 한마디. 스스로 적은 단계를 알면 그것을, 모르면 상태의 낱말을 말한다. */
export const railSaid = (agent: Pick<RailAgent, "word" | "stage">): string => agent.stage ?? agent.word;

/** 팝오버의 1분 단위 근거. 초 단위를 쓰는 낱말(`ongoingSpan`·`runWorkingText`)을 거치지 않는다. */
function detailOf(
  phase: RailPhase,
  turn: AgentWorkingSignal,
  nowMs: number
): string | undefined {
  const server = turn.server;
  switch (phase) {
    case "working": {
      const since = turn.startedAtMs ?? server?.startedAtMs;
      const span = since === undefined ? undefined : elapsedSpan(since, nowMs);
      return span === undefined ? undefined : `${span}째`;
    }
    case "claimed": {
      if (server?.leaseState === "stale") {
        const since = server.lastEventAtMs ?? server.claimedAtMs;
        const span = since === undefined ? undefined : elapsedSpan(since, nowMs);
        return span === undefined
          ? "가져간 뒤 소식이 없어요"
          : `가져간 뒤 ${span}째 소식이 없어요`;
      }
      const span =
        server?.claimedAtMs === undefined
          ? undefined
          : elapsedSpan(server.claimedAtMs, nowMs);
      return span === undefined ? undefined : `${span} 전에 가져감`;
    }
    case "received":
    case "woken": {
      const span =
        server === undefined ? undefined : elapsedSpan(server.queuedAtMs, nowMs);
      return span === undefined ? undefined : `${span}째 기다려요`;
    }
    default:
      return undefined;
  }
}

function railAgentOf(
  turn: AgentWorkingSignal,
  nameFor: AgentNameLookup,
  nowMs: number,
  options: ActivityRailOptions
): RailAgent {
  const raw = nameFor(turn.memberId);
  const name = raw.name.trim() === "" ? { name: unknownAgentName(options.formatMessage) } : raw;
  const doorbell =
    turn.runId === undefined ? undefined : options.doorbellFor?.(turn.runId);
  const phase = railPhaseOf(turn, doorbell);
  const headline = railStageLabel(turn.headlines[0]?.trim() ?? "", options.formatMessage);
  const detail = detailOf(phase, turn, nowMs);
  const status = assistantStatus(turn, options.livenessFor?.(turn.memberId), nowMs, options.formatMessage);
  const unseen = status?.kind === "unseen";
  const label = agentLabel(name);
  const active = status?.kind === "working";
  return {
    key: turn.memberId.toLowerCase(),
    memberId: turn.memberId,
    name,
    state: turn.state,
    phase,
    ...(unseen ? { unseen: options.formatMessage("timeline.agentRail.unseen", {
      name: label, josa: takesFinalForm(name.name) ? "final" : "other",
    }) } : {}),
    ...(status ? { status } : {}),
    word: status?.label ?? (phase === "approval" && options.approvalWordFor !== undefined
      ? options.approvalWordFor(turn.memberId)
      : phase === "approval" || phase === "paused" ? railWord(phase, options.formatMessage) : ""),
    ...(active && phase === "working" && headline !== "" && !isServerStartStage(turn.headlines[0]!.trim()) ? { stage: headline } : {}),
    active,
    needsHuman: phase === "approval",
    ...(detail !== undefined ? { detail } : {}),
    ...(turn.runId !== undefined ? { runId: turn.runId } : {}),
    ...(turn.startedAtMs !== undefined ? { startedAtMs: turn.startedAtMs } : {}),
    ...(turn.server !== undefined ? { server: turn.server } : {}),
  };
}

/**
 * 한 채널의 열린 턴들 → 레일 한 줄. 줄에 올릴 에이전트가 없으면 null(레일은 비어 있는 채로 높이만
 * 지킨다).
 *
 * `turns`는 이미 채널로 걸러지고 에이전트마다 하나로 합쳐진 열린 턴이다(`agentTurnsInChannel` +
 * `applyApprovalWaits`). 폰도 같은 입력을 만든다.
 */
export function activityRail(
  turns: readonly AgentWorkingSignal[],
  nameFor: AgentNameLookup,
  nowMs: number,
  options: ActivityRailOptions
): ActivityRail | null {
  const entries: { agent: RailAgent; order: number }[] = [];
  for (const turn of turns) {
    const agent = railAgentOf(turn, nameFor, nowMs, options);
    if (!agent.word) continue;
    entries.push({
      agent,
      order: turn.startedAtMs ?? Number.POSITIVE_INFINITY,
    });
  }
  if (entries.length === 0) return null;
  entries.sort(
    (a, b) =>
      Number(b.agent.needsHuman) - Number(a.agent.needsHuman) ||
      Number(!!b.agent.unseen) - Number(!!a.agent.unseen) ||
      LEAD_RANK[a.agent.phase] - LEAD_RANK[b.agent.phase] ||
      a.order - b.order ||
      a.agent.key.localeCompare(b.agent.key)
  );
  return railOf(entries.map((entry) => entry.agent), options.formatMessage);
}

/**
 * 입력창 위에 서는 줄인가 (#8092, owner 2027-01-02). 부르는 동안과 앞의 일을 기다리는 동안에는 줄도 캐릭터도 서지 않는다: 그때의 말은 이름 알약이 한다.
 * 일을 받았거나, 사람이 볼 것(아직 못 봤어요 · 연결 안 됨 · 승인 · 멈춤)이 있을 때만 선다.
 */
export const standsAboveComposer = (agent: Pick<RailAgent, "status">): boolean =>
  agent.status?.kind !== "calling" && agent.status?.kind !== "earlier";

/** 모두를 말하는 `rail`에서 입력창 위에 설 에이전트만 남긴 줄. 폰과 웹이 같이 읽는다. 남는 이가 없으면 null이다. */
export function composerRail(
  rail: ActivityRail | null,
  formatMessage: MessageService["formatMessage"]
): ActivityRail | null {
  if (rail === null || rail.agents.every(standsAboveComposer)) return rail;
  const agents = rail.agents.filter(standsAboveComposer);
  return agents.length === 0 ? null : railOf(agents, formatMessage);
}

/** 이미 줄을 세운 에이전트들(이끄는 쪽이 맨 앞)을 한 줄로 말한다. */
function railOf(agents: readonly RailAgent[], formatMessage: MessageService["formatMessage"]): ActivityRail {
  const lead = agents[0]!;
  const extra = agents.length - 1;
  const leadName = agentLabel(lead.name);
  // 합친 줄은 이름과 수뿐이지만, 이끄는 쪽이 **사람을 기다리면**(승인 대기) 그 낱말을 남긴다: 레일이 사람 몫 상태를 올리려고 있는
  // 자리인데 합치면 그 신호가 색 하나로 줄어든다(design-review r1 M5, WCAG 1.4.1). 이끄는 순서가 승인 대기를 맨 앞에 두므로
  // 합친 줄의 낱말은 언제나 사람을 기다리는 쪽의 말이다.
  const text =
    lead.unseen ? lead.unseen + (extra ? ` +${extra}` : "") : extra > 0
      ? lead.needsHuman
        ? `${leadName} · ${lead.word} +${extra}`
        : `${leadName} +${extra}`
      : `${leadName} · ${railSaid(lead)}`;
  return {
    text,
    leadLabel: leadName,
    lead,
    agents,
    extra,
    active: agents.some((agent) => agent.active),
    needsHuman: agents.some((agent) => agent.needsHuman),
    label: agents
      .map((agent) =>
        agent.unseen ?? (agent.status
          ? `${agentLabel(agent.name)} · ${railSaid(agent)}`
          : turnHubSentence(agentLabel(agent.name), agent.state, agent.server, formatMessage))
      )
      .join(" "),
  };
}
