import type { LocaleService } from "../../i18n";
import type { RosterMember } from "../../lib/api";
import { HOSTED_AGENT_SIGNATURES, type HostedAgentSignature } from "./detect";

// 명부의 에이전트가 우리가 아는 비서(뮤즈 · 닷츠 · 그록봇)인지 이름과 핸들로만 본다(#8092). 이 맥에 무엇이 깔려 있는지는 읽지 않는다.

const fold = (raw: string) => raw.trim().toLowerCase();

/** 초대가 채운 핸들은 `muse`이고, 겹치면 `muse-2`다. 사람이 이름만 지었으면 핸들이 `agent`라서 이름도 본다. */
export function isAssistantMember(member: RosterMember, signature: HostedAgentSignature, name: string): boolean {
  if (member.kind !== "agent" || member.status === "deleted" || member.status === "suspended") return false;
  const handle = fold(member.handle).replace(/-\d+$/, "");
  const displayName = fold(member.displayName);
  return (
    handle === signature.identity.handle ||
    displayName === fold(name) ||
    displayName === fold(signature.identity.displayName)
  );
}

/** 명부의 이 에이전트가 우리가 아는 비서(뮤즈 · 닷츠 · 그록봇)인가. */
export function assistantOf(member: RosterMember, formatMessage: LocaleService["formatMessage"]): HostedAgentSignature | null {
  return HOSTED_AGENT_SIGNATURES.find((signature) => isAssistantMember(member, signature, formatMessage(signature.nameKey))) ?? null;
}
