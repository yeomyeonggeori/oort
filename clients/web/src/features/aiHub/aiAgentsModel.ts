import type {
  MembershipRole,
  RosterAgentSectionId,
  RosterAgentSectionStatus,
  RosterMember,
  WorkspaceRosterMeta,
} from "@momo/core/lib/api";
import { agentHasOwner, agentOwnerBadge, agentOwnerName, isPersonalClassifiedAgent } from "@momo/core/features/agents/agentOwner";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import {
  AI_AGENTS_PANE_KEYS as KEYS,
  AI_HUB_KEYS,
  aiAgentLabels,
  classifyAiAgent,
  type AiAgentClassification,
  type AiAgentFacts,
  type AiAgentLabels,
} from "@momo/core/features/ai/aiHubModel";
import {
  projectAgentRosterView,
  redactForeignPersonalConnection,
  resolveAgentExecutionPlaceKind,
  type AgentExecutionPlaceKind,
} from "@momo/core/features/ai/agentRosterView";

// =============================================================================
// 「에이전트」 구획의 표와 만들기 3종 (AIH-7, #3428). React 없음.
//
// 표의 문장은 전부 core `aiAgentLabels` 가 만든다. 이 파일은 (1) 서버 명부 행과 호스티드 연결
// 목록을 core 입력(AiAgentFacts)으로 옮기고, (2) core 가 말하지 않는 「상태」 칸의 한 단어를
// 고르고(사용 중지 > 문의 중 > 일시정지 > 맥 켜짐/꺼짐 > 활성), (3) 만들기 종류별 사용 가능
// 여부를 정한다. 새 문장을 만들지 않는다.
// =============================================================================

export type AgentStatusTone = "ok" | "warn" | "mute";

export interface AgentStatusView {
  label: string;
  tone: AgentStatusTone;
  /** 칩 아래 보조 줄(문의 중 사유, 맥 꺼짐 설명). */
  detail: string | null;
}

export const ROSTER_SECTION_LABEL_KEYS: Readonly<Record<RosterAgentSectionId, PlainMessageKey>> = {
  local_machine: "aiHub.agents.sectionLocalMachine",
  our_space: "aiHub.agents.sectionOurSpace",
  teammate_agents: "aiHub.agents.sectionTeammateAgents",
  team_agents: "aiHub.agents.sectionTeamAgents",
  external: "aiHub.agents.sectionExternal",
};

export interface AgentTableRow {
  id: string;
  name: string;
  handle: string;
  /** 로고 칸 한 글자: 하니스(C/X) 또는 이름 첫 글자. */
  mark: string;
  section: RosterAgentSectionId;
  /** 팀원에게 보이는 주인/팀 표시(게스트에게 가려진 주인은 null). */
  ownerLabel: string | null;
  /** 팀원에게 보이는 실행 자리 표시(ADR-0228 D1). */
  executionPlaceLabel: string | null;
  /** 팀원에게 보이는 하는 일(tagline 또는 roleLabel, 평문). */
  workSummary: string | null;
  /** 현재 보는 사람이 이 줄에서 호출할 수 있는가(주인 전용 남의 줄은 항상 false). */
  callableAllowedForViewer: boolean;
  classification: AiAgentClassification;
  labels: AiAgentLabels;
  /** 모르면 null: 칸에 「상태를 볼 수 없어요」. */
  status: AgentStatusView | null;
}

export interface AgentSectionView {
  section: RosterAgentSectionId;
  label: string;
  status: RosterAgentSectionStatus;
  count: number;
  rows: AgentTableRow[];
}

export interface AgentRosterSectionsOptions {
  workspaceId?: string | null;
  viewerRole?: MembershipRole;
  serverMeta?: WorkspaceRosterMeta | null;
}

/** 화면 언어의 문장 함수(#6831): 표의 칸은 코어 사전 키를 이 함수로 푼다. */
type FormatMessage = LocaleService["formatMessage"];

export function agentStatus(
  formatMessage: FormatMessage,
  agent: RosterMember,
  labels: AiAgentLabels,
  c: AiAgentClassification
): AgentStatusView | null {
  if (agent.status !== "active") return { label: formatMessage(KEYS.inactive), tone: "mute", detail: null };
  // core 의 서버 사유 상태는 회색(muted) 한 가지 톤이다.
  if (labels.status) return { label: labels.status.label, tone: "mute", detail: labels.status.detail };
  if (agent.paused === true) return { label: formatMessage(KEYS.paused), tone: "mute", detail: null };
  if (labels.host) {
    return { label: labels.host.label, tone: c.hostOnline === true ? "ok" : "warn", detail: labels.host.detail };
  }
  if (agent.paused === false) return { label: formatMessage(KEYS.active), tone: "ok", detail: null };
  return null;
}

function factsFor(
  agent: RosterMember,
  rawConn: HostedAgentConnection | undefined,
  connectionsKnown: boolean,
  viewerHumanId: string
): AiAgentFacts {
  // 남의 개인 에이전트 연결 정보(개인 하니스 등)는 본인 외 독자에게 넘기지 않는다(R04 · ADR-0228 D5).
  const conn = redactForeignPersonalConnection(agent, viewerHumanId, rawConn);
  return {
    brain: agent.brain,
    callableBy: agent.callableBy,
    ownerDisplayName: agent.owner?.displayName,
    hostOnline: typeof agent.hostOnline === "boolean" ? agent.hostOnline : null,
    brainUnavailableReason: agent.brainUnavailableReason,
    ownerHumanId: agent.ownerHumanId ?? agent.owner?.id,
    invocationScope: conn?.invocationScope,
    subscriptionHarness: conn?.subscriptionHarness,
    // 목록을 읽었고 연결이 없으면 팀 키, 목록을 못 읽었으면 모른다.
    hostedConnection: connectionsKnown ? conn !== undefined : undefined,
  };
}

function executionPlaceLabelFor(
  formatMessage: FormatMessage,
  kind: AgentExecutionPlaceKind | null,
  classification: AiAgentClassification
): string | null {
  switch (kind) {
    case "local_machine":
      if (classification.ownership === "mine") {
        return formatMessage("aiHub.agents.placeLocalMachine");
      }
      if (classification.ownership === "other" && classification.ownerName) {
        return formatMessage("aiHub.agents.placeOwnerComputer", { owner: classification.ownerName });
      }
      return null;
    case "shared_runner":
      return formatMessage("aiHub.agents.placeSharedRunner");
    case "dedicated_runner":
      return formatMessage("aiHub.agents.placeDedicatedRunner");
    case "same_server":
      return formatMessage("aiHub.agents.placeSameServer");
    case "external_connection":
      return formatMessage("aiHub.agents.placeExternalConnection");
    default:
      return null;
  }
}

function ownerLabelFor(
  formatMessage: FormatMessage,
  agent: RosterMember,
  owner: string | null,
  badge: string | null,
  classification: AiAgentClassification,
  section: RosterAgentSectionId
): string | null {
  if (isPersonalClassifiedAgent(agent) && classification.ownership === "mine" && badge !== null) {
    return badge;
  }
  if (agentHasOwner(agent) && classification.ownership === "mine") {
    return formatMessage("aiHub.agents.ownerMe");
  }
  if (owner !== null) {
    return formatMessage("aiHub.agents.ownerNamed", { owner });
  }
  if (section === "team_agents") {
    return formatMessage("aiHub.agents.ownerTeam");
  }
  return null;
}

/** 같은 서버의 Hermes는 자기가 로그인한 구독으로 답한다. 연결 목록에 없다고 팀 키라고 말하지 않는다(#8108). */
function withHermesBrain(formatMessage: FormatMessage, agent: RosterMember, labels: AiAgentLabels): AiAgentLabels {
  return resolveAgentExecutionPlaceKind(agent) === "same_server"
    ? { ...labels, brain: formatMessage("aiHub.hermes.brain"), cost: formatMessage("aiHub.hermes.brain") }
    : labels;
}

function withPersonalExternalLabels(
  formatMessage: FormatMessage,
  agent: RosterMember,
  classification: AiAgentClassification,
  owner: string | null,
  labels: AiAgentLabels
): AiAgentLabels {
  if (!isPersonalClassifiedAgent(agent) || classification.brain !== "external") return labels;
  if (classification.ownership === "mine") {
    return { ...labels, callable: formatMessage("hostedAgents.invite.scopePersonal") };
  }
  return {
    ...labels,
    callable: owner === null
      ? formatMessage("aiHub.labels.onlyOwnerCreator")
      : formatMessage("aiHub.labels.onlyOwnerNamed", { owner }),
  };
}

function buildAgentRow(
  formatMessage: FormatMessage,
  agent: RosterMember,
  section: RosterAgentSectionId,
  conn: HostedAgentConnection | undefined,
  connectionsKnown: boolean,
  viewerHumanId: string,
  owner: string | null,
  badge: string | null
): AgentTableRow {
  const classification = classifyAiAgent(
    factsFor(agent, conn, connectionsKnown, viewerHumanId),
    { humanId: viewerHumanId }
  );
  const labels = withPersonalExternalLabels(
    formatMessage,
    agent,
    classification,
    owner,
    withHermesBrain(formatMessage, agent, aiAgentLabels(formatMessage, classification))
  );
  const mark = classification.harness
    ? classification.harness === "codex"
      ? "X"
      : "C"
    : ([...agent.displayName.trim()][0] ?? "?").toUpperCase();
  const workSummary = agent.tagline?.trim() || agent.roleLabel?.trim() || null;
  const executionPlaceLabel = executionPlaceLabelFor(
    formatMessage,
    resolveAgentExecutionPlaceKind(agent, section),
    classification
  );
  const ownerLabel = ownerLabelFor(formatMessage, agent, owner, badge, classification, section);
  // 주인만 부를 수 있는 줄에서 다른 팀원에게는 호출이 허용되지 않는다(0건).
  const callableAllowedForViewer =
    !labels.lockedForViewer &&
    classification.callableBy !== "unknown" &&
    !(classification.callableBy === "owner" && classification.ownership !== "mine");
  return {
    id: agent.id,
    name: agent.displayName,
    handle: agent.handle,
    mark,
    section,
    ownerLabel,
    executionPlaceLabel,
    workSummary,
    callableAllowedForViewer,
    classification,
    labels,
    status: agentStatus(formatMessage, agent, labels, classification),
  };
}

/**
 * 명부를 다섯 갈래(`local_machine` · `our_space` · `teammate_agents` · `team_agents` · `external`)로
 * 중복 없이 나누고, 각 갈래의 빈 상태(`ok`, `count: 0`)와 권한 부족(`forbidden`)을 구별한다.
 */
export function agentSectionViews(
  formatMessage: FormatMessage,
  members: readonly RosterMember[],
  connections: readonly HostedAgentConnection[] | null,
  viewerHumanId: string,
  options: AgentRosterSectionsOptions = {}
): AgentSectionView[] {
  const byAgent = new Map<string, HostedAgentConnection>();
  for (const conn of connections ?? []) byAgent.set(conn.agentMemberId.toLowerCase(), conn);
  const directory = makeDirectory([...members]);
  const projected = projectAgentRosterView({
    members,
    workspaceId: options.workspaceId,
    viewerHumanId,
    viewerRole: options.viewerRole,
    connections,
    serverMeta: options.serverMeta,
  });
  return projected.sections.map((section) => ({
    section: section.section,
    label: formatMessage(ROSTER_SECTION_LABEL_KEYS[section.section]),
    status: section.status,
    count: section.agents.length,
    rows:
      section.status === "ok"
        ? section.agents.map((agent) =>
            buildAgentRow(
              formatMessage,
              agent,
              section.section,
              byAgent.get(agent.id.toLowerCase()),
              connections !== null,
              viewerHumanId,
              agentOwnerName(agent, directory),
              agentOwnerBadge(agent, directory, viewerHumanId, formatMessage("hostedAgents.invite.scopePersonal"))
            )
          )
        : [],
  }));
}

/**
 * 명부와 호스티드 연결 목록 → 표 행. `connections` 가 null 이면 목록을 못 읽은 것이다(권한 없음 포함):
 * 서버가 brain 을 직접 내려준 행은 그대로 읽고, 아닌 행은 「쓰는 AI를 아직 몰라요」가 된다.
 * 다섯 갈래 프로젝션과 같은 중복 제거 · 공간 필터를 공유한다.
 */
export function agentTableRows(
  formatMessage: FormatMessage,
  members: readonly RosterMember[],
  connections: readonly HostedAgentConnection[] | null,
  viewerHumanId: string,
  options: AgentRosterSectionsOptions = {}
): AgentTableRow[] {
  return agentSectionViews(formatMessage, members, connections, viewerHumanId, options).flatMap(
    (section) => section.rows
  );
}

// ---- 만들기 2종 (구독 에이전트 만들기는 ADR-0198로 걷었다. 구독은 「내 도구」) ----

export type CreateKindId = "team" | "external";

export interface CreateKindInput {
  /** 소유자·관리자인가 (`canCreateAgentNow`: 서버 `routes::agents::create` 의 관문). */
  mayCreate: boolean;
  /** 외부 에이전트 초대(`hostedAgentPairing`)가 이 빌드·서버에 있는가. */
  externalProvided: boolean;
}

export interface CreateKindOption {
  id: CreateKindId;
  title: string;
  description: string;
  /** 누가 하나: 소유자·관리자. */
  audience: string;
  /** `available` 만 누를 수 있다. 나머지는 사유를 들고 잠긴다. */
  state: "available" | "locked";
  /** 잠긴 사유. `desktopHint` 는 웹에서 「데스크탑에서 해요」를 칩으로 보이기 위한 것. */
  reason: string | null;
  desktopHint: boolean;
}

export function createKindOptions(formatMessage: FormatMessage, input: CreateKindInput): CreateKindOption[] {
  const kind = (id: CreateKindId) => {
    const keys = AI_HUB_KEYS.createKinds[id];
    return {
      title: formatMessage(keys.title),
      description: formatMessage(keys.description),
      audience: formatMessage(keys.audience),
    };
  };
  const deniedReason = input.mayCreate ? null : formatMessage(KEYS.create.denied);

  const external: Pick<CreateKindOption, "state" | "reason" | "desktopHint"> =
    deniedReason !== null
      ? { state: "locked", reason: deniedReason, desktopHint: false }
      : !input.externalProvided
        ? { state: "locked", reason: formatMessage(KEYS.create.externalOff), desktopHint: false }
        : { state: "available", reason: null, desktopHint: false };

  return [
    {
      id: "team",
      ...kind("team"),
      state: deniedReason === null ? "available" : "locked",
      reason: deniedReason,
      desktopHint: false,
    },
    { id: "external", ...kind("external"), ...external },
  ];
}

/**
 * 에이전트 상세의 「쓰는 AI」(#8108): 개요의 이름 줄에서 뺀 말을 상세가 말한다. 표와 같은 판정이고, 남의 개인 연결 상세는 가린다.
 * 모르면 null.
 */
export function agentBrainLabel(
  formatMessage: FormatMessage,
  agent: RosterMember,
  connections: readonly HostedAgentConnection[] | null,
  viewerHumanId: string
): string | null {
  const conn = connections?.find((row) => row.agentMemberId.toLowerCase() === agent.id.toLowerCase());
  const classification = classifyAiAgent(factsFor(agent, conn, connections !== null, viewerHumanId), {
    humanId: viewerHumanId,
  });
  return withHermesBrain(formatMessage, agent, aiAgentLabels(formatMessage, classification)).brain;
}

/**
 * 명부 행 하나의 상태 한 단어(연결 목록 없이, 서버 명부 필드만으로). `/agents` 목록 칩이 표와 같은
 * 우선순위를 쓰게 하려는 것이다. 서버가 상태 필드를 안 주는 구서버는 null 이 아니라 「활성」/null 이 나오고,
 * 호출부는 「활성」이면 자기 프로필 기반 판정으로 돌아간다.
 */
export function rosterStatusView(
  formatMessage: FormatMessage,
  agent: RosterMember,
  viewerHumanId: string
): AgentStatusView | null {
  const classification = classifyAiAgent(factsFor(agent, undefined, false, viewerHumanId), { humanId: viewerHumanId });
  return agentStatus(formatMessage, agent, aiAgentLabels(formatMessage, classification), classification);
}
