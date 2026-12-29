import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { numberedAgentHandle, ownedAgentHandle, ownedAgentName, type AgentNameOwner } from "../agents/ownedAgentName";
import { HOSTED_AGENT_SIGNATURES, GROK_HOSTED_AGENT_ID, type HostedAgentId } from "./detect";
import { hostedPreset, type HostedPresetId } from "./presets";

// =============================================================================
// 「에이전트 만들기 → 다른 곳에서 도는 에이전트」 안의 프리셋 고르기 (AT-7 제안 5, #3523).
//
// 그록봇 한 줄 초대는 데스크탑에서 앱이 보일 때만 떴다. 이 목록은 같은 감지 결과를
// 만들기 흐름 안으로 옮기고, 감지가 없는 웹에서도 프리셋은 그대로 고르게 한다.
//
// 지키는 규칙 셋.
//   1. 추천은 **감지가 실제로 앱을 봤을 때만** 붙는다. 못 찾았거나 웹이면 추천하지 않는다.
//      못 찾은 것은 「없다」가 아니라 「이 컴퓨터에서는 못 찾았다」로만 말한다.
//   2. 지원하지 않는 것은 **고를 수 없는 줄**로 보이고 사유를 말한다. 눌러서 위저드로
//      들어가는 가짜 길을 만들지 않는다. 닷츠는 서버가 로그인으로 붙는 문을 열었다고
//      말한 때에만 고를 수 있고, 뮤즈의 줄은 서버가 초대를 받을 때에만 선다(#8092).
//   3. 고르는 것은 위저드의 시작 값(프리셋·이름·핸들)뿐이다. 위저드 단계·권한은 그대로다.
// =============================================================================

/** 그록봇 앱을 찾았는가. 다른 비서를 찾은 것은 `not-found`다. */
export type ExternalDetection = "detected" | "not-found" | "unavailable";

export type ExternalPresetCardId = HostedPresetId | "muse" | "dots";

export interface ExternalPresetCard {
  id: ExternalPresetCardId;
  title: string;
  note: string;
  state: "available" | "soon";
  /** 감지로 추천하는 줄. 한 목록에 하나만 참이다. */
  recommended: boolean;
  /** 줄 옆 짧은 표지. 추천이면 「추천」, 지원 전이면 「곧 지원」. */
  badge: string | null;
}

export const EXTERNAL_PICKER_COPY = {
  title: "어떤 에이전트를 초대할까요?",
  description: "에이전트를 고르면 연결 값을 만드는 순서가 이어져요.",
  listLabel: "초대할 에이전트",
  cancel: "닫기",
  recommendedBadge: "추천",
  soonBadge: "곧 지원",
  detectedNote: "이 컴퓨터에서 앱을 찾았어요.",
  notFoundNote: "이 컴퓨터에서는 앱을 찾지 못했어요. 다른 곳에서 쓰고 있다면 그대로 이어가도 돼요.",
  grokNote: "연결 값을 말로 전하면 그록봇이 직접 붙여요.",
  genericNote: "원격 MCP 서버를 붙일 수 있는 에이전트라면 무엇이든 이 순서로 붙어요.",
  dotsNote: "아직 연결할 수 없어요.",
} as const;

/** 종류 그대로의 이름과 핸들. 이름은 감지 서명과 같은 한 곳에서 온다. 화면이 채우는 처음 값은 `outsideAgentSeed`다. */
export function externalPresetSeed(id: HostedPresetId): { displayName: string; handle: string } {
  if (id === "grok") {
    const identity = HOSTED_AGENT_SIGNATURES.find((s) => s.id === GROK_HOSTED_AGENT_ID)?.identity;
    if (identity) return { displayName: identity.displayName, handle: identity.handle };
  }
  return { displayName: "", handle: "" };
}

const GENERIC_HANDLE = "agent";

export interface NumberedIdentity {
  displayName: string;
  handle: string;
  /** 이름과 핸들에 붙은 번호. 1이면 붙지 않았다. */
  number: number;
}

/** 저절로 채울 이름의 사전 키. 화면의 언어로 짓는다. */
export const IDENTITY_NAME_KEY = {
  generic: "hostedAgents.wizard.defaultName",
  grok: "hostedAgents.quickAdd.guideGrokName",
} as const satisfies Record<HostedPresetId, PlainMessageKey>;

/**
 * 채널에서 바로 연 연결의 이름 · 핸들 (#8037). 글자를 쓰지 않아도 되게 종류에서 채우고, 겹치면 둘에 같은
 * 번호를 붙인다(「에이전트 2」 · `agent-2`). 명부에 안 보이는 멤버(꺼 두었거나 지운 에이전트)의 핸들은
 * 알 수 없어, 서버가 겹친다고 답하면 부르는 쪽이 `from`을 올려 다시 묻는다.
 */
export function numberedIdentitySeed(
  id: HostedPresetId,
  name: string,
  members: readonly { displayName: string; handle: string }[],
  from = 1,
  handleBase?: string
): NumberedIdentity {
  const handle = handleBase ?? (externalPresetSeed(id).handle || GENERIC_HANDLE);
  const fold = (raw: string) => raw.trim().toLowerCase();
  const names = new Set(members.map((member) => fold(member.displayName)));
  const handles = new Set(members.map((member) => fold(member.handle)));
  for (let number = Math.max(1, from); ; number += 1) {
    const next = number === 1
      ? { displayName: name, handle }
      : { displayName: `${name} ${number}`, handle: numberedAgentHandle(handle, number) };
    if (!names.has(fold(next.displayName)) && !handles.has(fold(next.handle))) return { ...next, number };
  }
}

/** 서버가 그 핸들은 이미 있다고 답했다. 이름은 그대로 이어 가고(「이서연의 뮤즈」 → 「이서연의 뮤즈 2」) 다음 빈 번호를 찾는다. */
export function nextNumberedIdentity(
  seed: NumberedIdentity,
  members: readonly { displayName: string; handle: string }[]
): NumberedIdentity {
  const bare = (text: string, mark: string) => (seed.number > 1 && text.endsWith(mark) ? text.slice(0, -mark.length) : text);
  return numberedIdentitySeed(
    "generic",
    bare(seed.displayName, ` ${seed.number}`),
    members,
    seed.number + 1,
    bare(seed.handle, `-${seed.number}`)
  );
}

/** 사람이 제 앱에서 이미 쓰던 비서. 두 사람이 같은 것을 하나씩 데려올 수 있어 처음 이름이 주인의 것이다(#8092). */
export type AssistantKind = HostedAgentId | "pickle";

const ASSISTANTS = {
  muse: { nameKey: "hostedAgents.quickAdd.guideMuseName", tail: "muse" },
  dots: { nameKey: "hostedAgents.quickAdd.guideDotsName", tail: "dots" },
  grok: { nameKey: "hostedAgents.quickAdd.guideGrokName", tail: "grokbot" },
  pickle: { nameKey: "hostedAgents.quickAdd.guidePickleName", tail: "pickle" },
} as const satisfies Record<AssistantKind, { nameKey: PlainMessageKey; tail: string }>;

export function isAssistantKind(kind: string): kind is AssistantKind {
  return Object.prototype.hasOwnProperty.call(ASSISTANTS, kind);
}

/** 비서 자체의 이름(「뮤즈」). 데려온 뒤의 이름은 `outsideAgentSeed`가 짓는다. */
export function assistantName(formatMessage: LocaleService["formatMessage"], kind: AssistantKind): string {
  return formatMessage(ASSISTANTS[kind].nameKey);
}

/** 밖에서 데려오는 에이전트의 처음 이름과 핸들. 비서는 주인의 것(「이서연의 뮤즈」 `seoyeon-muse`), 그 밖은 종류의 이름이다. */
export function outsideAgentSeed(
  kind: HostedPresetId | AssistantKind,
  formatMessage: LocaleService["formatMessage"],
  owner: AgentNameOwner,
  members: readonly { displayName: string; handle: string }[]
): NumberedIdentity {
  return isAssistantKind(kind)
    ? numberedIdentitySeed(
        "generic",
        ownedAgentName(formatMessage, owner, assistantName(formatMessage, kind)),
        members,
        1,
        ownedAgentHandle(owner.handle, ASSISTANTS[kind].tail)
      )
    : numberedIdentitySeed(kind, formatMessage(IDENTITY_NAME_KEY[kind]), members);
}

export function externalPresetCards(
  detection: ExternalDetection,
  /** 서버가 로그인으로 붙는 문을 열었을 때만 넘긴다. 없으면 닷츠는 잠긴 채다. */
  dots: { formatMessage: LocaleService["formatMessage"] } | null = null,
  /** 서버가 초대를 받을 때만 넘긴다. `blocked`는 초대할 채널이 없는 까닭이고, 있으면 잠긴다. */
  muse: { formatMessage: LocaleService["formatMessage"]; blocked: PlainMessageKey | null } | null = null
): ExternalPresetCard[] {
  const copy = EXTERNAL_PICKER_COPY;
  const grokDetected = detection === "detected";
  const grokNote =
    detection === "detected"
      ? `${copy.detectedNote} ${copy.grokNote}`
      : detection === "not-found"
        ? `${copy.grokNote} ${copy.notFoundNote}`
        : copy.grokNote;
  return [
    {
      id: "grok",
      title: "그록봇",
      note: grokNote,
      state: "available",
      recommended: grokDetected,
      badge: grokDetected ? copy.recommendedBadge : null,
    },
    {
      id: "generic",
      title: hostedPreset("generic").label,
      note: copy.genericNote,
      state: "available",
      recommended: false,
      badge: null,
    },
    ...(muse === null
      ? []
      : [{
          id: "muse" as const,
          title: assistantName(muse.formatMessage, "muse"),
          note: muse.formatMessage(muse.blocked ?? "hostedAgents.invite.accessBaseReads"),
          state: muse.blocked === null ? ("available" as const) : ("soon" as const),
          recommended: false,
          badge: null,
        }]),
    dots === null
      ? {
          id: "dots",
          title: "dots",
          note: copy.dotsNote,
          state: "soon",
          recommended: false,
          badge: copy.soonBadge,
        }
      : {
          id: "dots",
          title: assistantName(dots.formatMessage, "dots"),
          note: dots.formatMessage("hostedAgents.dots.reads"),
          state: "available",
          recommended: false,
          badge: null,
        },
  ];
}
