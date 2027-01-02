import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { numberedAgentHandle, ownedAgentHandle, ownedAgentName, type AgentNameOwner } from "../agents/ownedAgentName";
import { HOSTED_AGENT_SIGNATURES, GROK_HOSTED_AGENT_ID, type HostedAgentId } from "./detect";
import type { HostedPresetId } from "./presets";

// =============================================================================
// 「에이전트 만들기 → 다른 곳에서 도는 에이전트」 안의 프리셋 고르기 (AT-7 제안 5, #3523).
//
// 그록봇 한 줄 초대는 데스크탑에서 앱이 보일 때만 떴다. 이 목록은 같은 감지 결과를
// 만들기 흐름 안으로 옮기고, 감지가 없는 웹에서도 프리셋은 그대로 고르게 한다.
//
// 지키는 규칙 셋.
//   1. 추천은 **감지가 실제로 앱을 봤을 때만** 붙는다. 못 찾았거나 웹이면 추천하지 않는다.
//      못 찾은 것은 말하지 않는다.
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
  /** 이름 아래 한 줄. 없으면 서지 않는다. */
  note: string | null;
  state: "available" | "soon";
  /** 감지로 추천하는 줄. 한 목록에 하나만 참이다. */
  recommended: boolean;
}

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

/** 닷츠가 로그인으로 들어오는 문. 서버의 답을 아직 모르면 `checking`이다. */
export type DotsDoorState = "open" | "closed" | "checking";

/** 차례는 부르면 깨어나는 비서(닷츠 · 그록봇)가 먼저이고, 열어 둔 동안에만 답하는 뮤즈가 끝이다(#8092). */
export function externalPresetCards({ detection, formatMessage, dots, muse }: {
  detection: ExternalDetection;
  formatMessage: LocaleService["formatMessage"];
  dots: DotsDoorState;
  /** 서버가 초대를 받을 때만 넘긴다. `blocked`는 초대할 채널이 없는 까닭이고, 있으면 잠긴다. */
  muse: { blocked: PlainMessageKey | null } | null;
}): ExternalPresetCard[] {
  const found = detection === "detected";
  const row = (id: ExternalPresetCardId, title: string, note: PlainMessageKey | null, open = true): ExternalPresetCard => ({
    id, title, note: note === null ? null : formatMessage(note), state: open ? "available" : "soon", recommended: false,
  });
  return [
    row(
      "dots",
      assistantName(formatMessage, "dots"),
      dots === "open" ? null : dots === "checking" ? "common.state.loading" : "hostedAgents.picker.dotsClosed",
      dots === "open"
    ),
    { ...row("grok", assistantName(formatMessage, "grok"), found ? "hostedAgents.picker.found" : null), recommended: found },
    row("generic", formatMessage("hostedAgents.quickAdd.guideGenericName"), "hostedAgents.invite.genericDetail"),
    ...(muse === null
      ? []
      : [row("muse", assistantName(formatMessage, "muse"), muse.blocked ?? "hostedAgents.picker.museOpenOnly", muse.blocked === null)]),
  ];
}
