import type { LocaleService } from "@momo/core/i18n";
import type { LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import type {
  MembershipRole,
  RosterAgentOverviewGroupId,
  RosterMember,
  WorkspaceRosterMeta,
} from "@momo/core/lib/api";
import {
  projectAgentRosterView,
  type ProjectedAgentRosterView,
} from "@momo/core/features/ai/agentRosterView";
import type { PermissionScope } from "@/design/ui/permission-indicator";
import {
  AI_HUB_MEMORY_PATH,
  AI_HUB_OVERVIEW_COPY as COPY,
  AI_HUB_OVERVIEW_KEYS,
  HARNESS_LABEL,
  aiHubSection,
  classifyAiAgent,
  glossaryEntry,
  teamKeyOperatorOnlyNotice,
  type AiGlossaryId,
  type AiHubSectionId,
} from "@momo/core/features/ai/aiHubModel";
import { judgeAiMemoryStatus } from "@momo/core/features/ai/aiHubMemoryModel";
import { HARNESS_LOGIN_VIEW_KEYS, TOOLS_KEYS } from "@momo/core/features/ai/harnessCard";

// =============================================================================
// 허브 개요 카드의 상태 문장 (AIH-3, #3393).
//
// 카드는 지금 읽을 수 있는 값만 말한다. 못 읽은 값은 0으로 채우지 않고 못 읽었다고
// 말한다(구독으로 쓰는 에이전트의 「맥 꺼짐」처럼 서버가 아직 안 주는 값은 칩 자체를 만들지
// 않는다). 문구는 전부 코어 `aiHubModel`에서 온다. 이 파일은 조합만 한다.
// =============================================================================

export type ChipTone = "ok" | "warn" | "neutral";

export interface HubChip {
  text: string;
  tone: ChipTone;
}

export type HubCardId = AiHubSectionId | "memory";

export interface OverviewAgentPreview {
  member: RosterMember;
  group: RosterAgentOverviewGroupId;
}

export interface HubCardView {
  id: HubCardId;
  /** 카드 이름. */
  title: string;
  /** 한 줄 설명. */
  meaning: string;
  /**
   * 뜻이 있는 상태만(연결됨 · 다시 인증 · 읽지 못했어요 · 기억의 켜짐과 꺼짐). 개수 · 역할 · 「확인하는 중」처럼 눌러 보면 아는 것은
   * 싣지 않는다(#8108).
   */
  chips: HubChip[];
  /** 개요 에이전트 카드 미리보기(허용 대상 0·1·4명 → 0·1·3명, 내 것→팀 것→팀원의 것 순). */
  agentPreviews?: readonly OverviewAgentPreview[];
  /** 칩으로 못 담는 사실 한 줄(권한, 읽기 실패). */
  note: string | null;
  /** 권한 표시 몫(서버 `operator` 또는 워크스페이스 `workspaceAdmin`). 없으면 null. */
  permission?: PermissionScope | null;
  to: string;
  linkLabel: string;
}

/** 한 번의 읽기 결과. 숫자가 없을 때 이유가 남는다. */
export type Read<T> =
  | { state: "loading" }
  | { state: "denied" }
  | { state: "error" }
  | { state: "ok"; value: T };

const loading = { state: "loading" } as const;
export const READ_LOADING: Read<never> = loading;

function head(id: AiHubSectionId, glossaryId: AiGlossaryId, formatMessage: LocaleService["formatMessage"]) {
  const section = aiHubSection(id);
  const entry = glossaryEntry(glossaryId);
  return { id, title: formatMessage(entry.termKey), meaning: formatMessage(entry.meaningKey), to: section.path };
}

// ---- 내 AI 계정 ---------------------------------------------------------------

export type AccountsInput =
  | { kind: "web" }
  | { kind: "desktop"; probes: readonly LocalHarnessProbe[] | null };

export const HARNESS_BY_PROBE = { claude: "claude_code", codex: "codex" } as const;

export function accountsCard(
  input: AccountsInput,
  formatMessage: LocaleService["formatMessage"]
): HubCardView {
  const base = {
    ...head("accounts", "myAiAccount", formatMessage),
    title: formatMessage(TOOLS_KEYS.title),
    meaning: formatMessage(TOOLS_KEYS.cardMeaning),
    linkLabel: formatMessage("aiHub.overview.open"),
    permission: null as PermissionScope | null,
  };
  if (input.kind === "web" || input.probes === null) return { ...base, chips: [], note: null };
  // 연결됐거나 다시 로그인해야 하는 도구만 말한다. 설치 안 됨 · 확인 필요는 「내 도구」 안에서 본다.
  const chips = input.probes.flatMap((probe): HubChip[] => {
    if (!probe.installed || (probe.auth !== "logged_in" && probe.auth !== "needs_login")) return [];
    const connected = probe.auth === "logged_in";
    return [
      {
        text: formatMessage("myTools.overview.toolChip", {
          tool: HARNESS_LABEL[HARNESS_BY_PROBE[probe.id]],
          status: formatMessage(HARNESS_LOGIN_VIEW_KEYS[connected ? "connected" : "reauth"]),
        }),
        tone: connected ? "ok" : "warn",
      },
    ];
  });
  return { ...base, chips, note: null };
}

/** 다음 행동 띠: 설치돼 있는데 로그인이 필요한 줄이 있을 때만. */
export function loginNudge(input: AccountsInput): boolean {
  return (
    input.kind === "desktop" &&
    input.probes !== null &&
    input.probes.some((probe) => probe.installed && probe.auth === "needs_login")
  );
}

// ---- 팀 AI 키 -----------------------------------------------------------------

export interface TeamKeyFacts {
  configured: boolean;
  /** 서버가 말한 와이어 이름(`anthropic` | `openai`). 모르면 null. */
  format: string | null;
  /** 지금 손봐야 할 것(거절된 키 · 떨어진 크레딧 · 사라진 모델). 있으면 「연결됨」 대신 이 말이다(#8099). */
  problem?: string | null;
}

export function teamKeysCard(
  read: Read<TeamKeyFacts>,
  formatMessage: LocaleService["formatMessage"]
): HubCardView {
  const base = {
    ...head("teamKeys", "teamAiKey", formatMessage),
    title: formatMessage("aiHub.tabs.modelsAndKeys"),
    meaning: formatMessage("aiHub.overview.modelsDescription"),
    linkLabel: formatMessage("aiHub.overview.open"),
    permission: null as PermissionScope | null,
  };
  if (read.state === "loading") return { ...base, chips: [], note: null };
  if (read.state === "denied") {
    // 비운영자(403): 키 값 · 제공자 · 상태 칩 0. 서버 몫 권한 표시(「운영자만 바꿔요」)만 세운다.
    const notice = teamKeyOperatorOnlyNotice();
    return { ...base, chips: [], note: formatMessage(notice.key, notice.values as never), permission: "operator" };
  }
  if (read.state === "error") {
    return {
      ...base,
      chips: [{ text: formatMessage("aiHub.overview.chipReadFailed"), tone: "warn" }],
      note: null,
    };
  }
  if (!read.value.configured) return { ...base, chips: [], note: null };
  if (read.value.problem) return { ...base, chips: [{ text: read.value.problem, tone: "warn" }], note: null };
  const provider =
    read.value.format === "anthropic"
      ? COPY.providerLabel.anthropic
      : read.value.format === "openai"
        ? COPY.providerLabel.openai
        : null;
  const connectedLabel = formatMessage(AI_HUB_OVERVIEW_KEYS.chip.connected);
  return {
    ...base,
    chips: [{ text: provider ? `${provider} ${connectedLabel}` : connectedLabel, tone: "ok" }],
    note: null,
  };
}

// ---- 에이전트 -----------------------------------------------------------------

export function agentsCard(
  input: {
    /** 명부를 읽은 결과. 값은 에이전트 멤버만(또는 전체 명부 행 — 내부에서 활성 에이전트만 중복 없이 거른다). */
    roster: Read<readonly RosterMember[]>;
    /** 호스티드 연결 목록. 못 읽으면 쓰는 AI를 모른다. */
    connections: Read<readonly HostedAgentConnection[]>;
    workspaceId?: string | null;
    viewerHumanId?: string | null;
    viewerRole?: MembershipRole;
    serverMeta?: WorkspaceRosterMeta | null;
    projected?: ProjectedAgentRosterView | null;
  },
  formatMessage: LocaleService["formatMessage"]
): HubCardView {
  const base = {
    ...head("agents", "agent", formatMessage),
    title: formatMessage("aiHub.tabs.agents"),
    meaning: formatMessage("aiHub.overview.agentsDescription"),
    linkLabel: formatMessage("aiHub.overview.open"),
    permission: null as PermissionScope | null,
    agentPreviews: [] as OverviewAgentPreview[],
  };
  if (input.roster.state === "loading") return { ...base, chips: [], note: null };
  if (input.roster.state === "denied") {
    return { ...base, chips: [], note: formatMessage("aiHub.overview.agentsForbidden") };
  }
  if (input.roster.state !== "ok") {
    return {
      ...base,
      chips: [{ text: formatMessage("aiHub.overview.chipReadFailed"), tone: "warn" }],
      note: null,
    };
  }
  const projected =
    input.projected ??
    projectAgentRosterView({
      members: input.roster.value,
      workspaceId: input.workspaceId,
      viewerHumanId: input.viewerHumanId,
      viewerRole: input.viewerRole,
      connections: input.connections.state === "ok" ? input.connections.value : null,
      serverMeta: input.serverMeta,
    });
  const agentPreviews: OverviewAgentPreview[] = projected.overview.items.map((item) => ({
    member: item.agent,
    group: item.group,
  }));
  return { ...base, agentPreviews, chips: [], note: null };
}

// ---- 활동 중인 에이전트 줄 (머리 카드 공용: 비운영자 머리 · 운영자 「다른 에이전트」) -----

/**
 * 이름만 싣는다(#8108): 팀 키인지 개인 연결인지는 그 에이전트의 상세가 말한다.
 * 사용 중지 · 일시정지한 에이전트는 활동 중이 아니라서 빠진다.
 */
export function activeAgentsList(
  agents: readonly RosterMember[],
  excludeAgentId: string | null = null
): readonly RosterMember[] {
  const exclude = excludeAgentId?.toLowerCase() ?? null;
  return agents.filter(
    (member) => member.status === "active" && member.paused !== true && member.id.toLowerCase() !== exclude
  );
}

// ---- 외부 연결 ----------------------------------------------------------------

/**
 * 「앱」 줄의 읽기. 다른 줄과 달리 **서버가 그 줄을 싣지 않는** 경우가 있다: 앱 목록 경로가 없는
 * 서버(404·405·501)다(#3860). 그것은 못 읽은 것(`error`)이 아니다. 「읽지 못했어요」는 사용자에게
 * 다시 시도하라는 말이고, 이 서버는 몇 번을 다시 물어도 같은 답을 한다. 그래서 칩도 줄도 서지 않는다.
 */
export type AppsRead = Read<number> | { state: "absent" };

export const READ_ABSENT = { state: "absent" } as const;

export interface ExternalInput {
  apps: AppsRead;
  incoming: Read<number>;
  outgoing: Read<number>;
  externalAgents: Read<number>;
}

const EXTERNAL_KEYS: ReadonlyArray<
  [
    keyof ExternalInput,
    | "aiHub.overview.externalApps"
    | "aiHub.overview.externalIncoming"
    | "aiHub.overview.externalOutgoing"
    | "aiHub.overview.externalAgents",
  ]
> = [
  ["apps", "aiHub.overview.externalApps"],
  ["incoming", "aiHub.overview.externalIncoming"],
  ["outgoing", "aiHub.overview.externalOutgoing"],
  ["externalAgents", "aiHub.overview.externalAgents"],
];

export function externalCard(
  input: ExternalInput,
  formatMessage: LocaleService["formatMessage"]
): HubCardView {
  const base = {
    ...head("external", "externalConnection", formatMessage),
    title: formatMessage("aiHub.tabs.external"),
    meaning: formatMessage("aiHub.overview.externalDescription"),
    linkLabel: formatMessage("aiHub.overview.open"),
  };
  // 서버가 싣지 않는 줄은 칩도 개수도 없다. 센 것의 집합에서 빠진다(못 읽은 줄과 다르다).
  const reads = EXTERNAL_KEYS.flatMap(([key, labelKey]): Array<[string, Read<number>]> => {
    const read = input[key];
    if (read.state === "absent") return [];
    return [[formatMessage(labelKey), read]];
  });
  // 개수(「들어오는 웹훅 0」)와 「확인하는 중」은 싣지 않는다(#8108). 못 읽은 줄만 말한다. `denied` 는 칩마다 되풀이하지 않고
  // 워크스페이스 권한 표시(`workspaceAdmin`) 한 줄로 말한다.
  const chips = reads.flatMap(([name, read]): HubChip[] =>
    read.state === "error"
      ? [
          {
            text: formatMessage("aiHub.overview.externalChipStatus", {
              name,
              status: formatMessage("aiHub.overview.chipReadFailed"),
            }),
            tone: "warn",
          },
        ]
      : []
  );
  return {
    ...base,
    chips,
    note: null,
    permission: reads.some(([, read]) => read.state === "denied") ? "workspaceAdmin" : null,
  };
}

/**
 * 호스티드 연결 중 「외부 에이전트」로 셀 것: 소유자 전용(내 구독) 연결은 빼고, 이미 끝났거나
 * 정리 중인 연결(만료·정리 대기)도 뺀다.
 */
export function externalAgentCount(connections: readonly HostedAgentConnection[]): number {
  return connections.filter(
    (conn) =>
      (conn.status === "active" || conn.status === "pairing_pending" || conn.status === "detected") &&
      classifyAiAgent({ invocationScope: conn.invocationScope, subscriptionHarness: conn.subscriptionHarness, hostedConnection: true }).brain === "external"
  ).length;
}

// ---- 기억 (ADR-0196 D12 증보 · ADR-0198 증보 3) ------------------------------

export type MemoryCardRead = Read<MemoryNotice> | { state: "absent" };

/**
 * 개요의 「기억」 카드(지금 개요 카드의 꼴 그대로 — 상태 칩과 「열기」).
 * 서버가 팀 기억을 싣지 않으면(`absent`) 카드를 접는다(null).
 */
export function memoryCard(
  read: MemoryCardRead,
  formatMessage: LocaleService["formatMessage"]
): HubCardView | null {
  if (read.state === "absent") return null;
  const base = {
    id: "memory" as const,
    title: formatMessage("aiHub.tabs.memory"),
    meaning: formatMessage("aiHub.memory.cardMeaning"),
    to: AI_HUB_MEMORY_PATH,
    linkLabel: formatMessage("aiHub.memory.cardOpen"),
  };
  if (read.state === "loading") return { ...base, chips: [], note: null };
  if (read.state === "denied") {
    return {
      ...base,
      chips: [],
      note: formatMessage("aiHub.memory.errorForbidden"),
    };
  }
  if (read.state === "error") {
    return {
      ...base,
      chips: [{ text: formatMessage("aiHub.memory.chipReadFailed"), tone: "warn" }],
      note: null,
    };
  }
  const verdict = judgeAiMemoryStatus(read.value);
  return {
    ...base,
    chips: verdict.chips.map((chip) => ({
      text: formatMessage(chip.labelKey),
      tone: chip.tone,
    })),
    note: null,
  };
}
