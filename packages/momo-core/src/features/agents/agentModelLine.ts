import type { LocaleService } from "../../i18n/context";
import type { RosterMember } from "../../lib/api";
import { takesFinalForm } from "../../lib/koreanParticle";
import { resolveAgentExecutionPlaceKind } from "../ai/agentRosterView";
import { assistantOf } from "../hostedAgents/assistantMember";
import type { SubscriptionHarnessWire } from "../hostedAgents/model";
import { isPlaceholderModel } from "../routing/routingModel";
import { modelLabel } from "../settings/cohostedModels";
import type { ProviderDefaultAi } from "../settings/defaultAi";

// =============================================================================
// 밖에서 붙은 에이전트는 모델을 oort가 고르지 않는다 (#8126, ADR-0134 증보 2026-12-28).
//
// 모델은 에이전트의 것이다. 우리 서버가 돌리는 에이전트는(같은 서버의 Hermes도) 에이전트 화면에서 모델과 강도를 고르고, 밖에서 붙은
// 에이전트(뮤즈 · 닷츠 · 내 구독)는 고르는 칸 대신 누가 정하는지 한 줄만 말한다. 웹과 폰이 이 판정과 이 글을 함께 읽는다.
// =============================================================================

/** 이 에이전트의 모델은 연결한 쪽이 정하는가. 여기서 고른 값은 그쪽에 닿지 않는다. */
export function modelChosenOutside(agent: RosterMember): boolean {
  if (agent.agentModel?.trim() === "hosted-agent" || agent.brain === "subscription") return true;
  const place = resolveAgentExecutionPlaceKind(agent);
  return place === "external_connection" || place === "local_machine";
}

const HARNESS_PROVIDER: Readonly<Record<SubscriptionHarnessWire, string>> = { claude_code: "Claude", codex: "ChatGPT" };

const josaOf = (name: string): "final" | "other" => (takesFinalForm(name) ? "final" : "other");

/**
 * 밖에서 붙은 에이전트의 한 줄(「닷츠는 ChatGPT가 정한 모델로 답해요」). 우리가 고르는 에이전트면 `null`이다. 누가 정하는지 모르면
 * 이름을 지어내지 않고 「연결한 쪽」이라고 말한다.
 */
export function outsideModelLine(
  formatMessage: LocaleService["formatMessage"],
  agent: RosterMember,
  harness?: SubscriptionHarnessWire
): string | null {
  if (!modelChosenOutside(agent)) return null;
  const known = assistantOf(agent, formatMessage);
  const provider = harness !== undefined ? HARNESS_PROVIDER[harness] : known?.id === "dots" ? "ChatGPT" : known?.company;
  const names = { agent: agent.displayName, josa: josaOf(agent.displayName) };
  return provider === undefined
    ? formatMessage("directory.hubDetail.modelChosenOutside", names)
    : formatMessage("directory.hubDetail.modelChosenBy", { ...names, provider, providerJosa: josaOf(provider) });
}

/** 같은 서버의 Hermes가 답하는 에이전트인가. 팀의 기본 AI가 아니라 Hermes에서 정한 모델로 답한다. */
export function answersWithHermes(agent: RosterMember): boolean {
  return resolveAgentExecutionPlaceKind(agent) === "same_server";
}

/** 「기본 AI」 표를 읽어 이름까지 말할 수 있는 에이전트인가. 서버가 기본 AI를 따른다고 한 것만이다. */
export function namesDefaultAi(agent: RosterMember): boolean {
  return agent.brain === "instance_default" && isPlaceholderModel(agent.agentModel) && !answersWithHermes(agent);
}

/**
 * 모델을 고르지 않은 에이전트가 무엇을 따르는지(#8126). `defaultAi`는 서버의 「기본 AI」 답(`GET /v1/provider/default-ai`)이고 관리자만 받는다:
 * 받았으면 지금 쓰는 이름까지, 못 받았거나 서버가 이름을 말하지 않으면 앞 절만이다.
 */
export function modelFollowLabel(
  formatMessage: LocaleService["formatMessage"],
  agent: RosterMember,
  defaultAi?: ProviderDefaultAi | null
): string {
  if (answersWithHermes(agent)) return formatMessage("directory.hubDetail.followsHermes");
  const follows = formatMessage("directory.hubDetail.followsDefaultAi");
  const row = namesDefaultAi(agent) ? defaultAi?.teamAgent : null;
  return row?.linkResolved && !isPlaceholderModel(row.modelId) ? `${follows} · ${modelLabel(row.modelId as string)}` : follows;
}

/** 「코메토가 쓰는 AI」: 에이전트 화면에서 모델을 말하는 자리의 제목. */
export function agentAiHeading(formatMessage: LocaleService["formatMessage"], agent: RosterMember): string {
  return formatMessage("directory.hubDetail.aiHeading", { agent: agent.displayName, josa: josaOf(agent.displayName) });
}
