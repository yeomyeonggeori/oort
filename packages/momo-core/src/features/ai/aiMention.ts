import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import type { RosterMember } from "../../lib/api";
import { agentOwnerBadge, agentOwnerName, isPersonalClassifiedAgent } from "../agents/agentOwner";
import type { Directory } from "../workspace/directory";
import {
  aiAgentLabels,
  classifyAiAgent,
  nonOwnerComposerNotice,
  pausedComposerNotice,
  type AiAgentClassification,
} from "./aiHubModel";

/** 화면 문장을 사전에서 꺼내는 함수. 문장은 `aiHubModel`의 사전 키로 만들고 화면 언어로 푼다(#6831). */
type FormatMessage = LocaleService["formatMessage"];

// =============================================================================
// 멘션 자동완성 보조 줄 · 작성 중 한 줄 (AIH-9, #3439, 플랜 §5).
//
// 문장은 전부 `aiHubModel` 이 만든다. 이 파일은 명부 행(RosterMember)을 `AiAgentFacts` 로
// 옮기고 어느 문장을 올릴지 고를 뿐이다. 두 가지를 일부러 하지 않는다.
//
//   · 호스티드 연결 목록(`invocationScope` 등 오늘 값)을 읽지 않는다. 자동완성은 명부만 안다.
//     서버가 brain 을 내려주지 않는 구서버의 에이전트는 `unknown` 이라 줄을 그리지 않는다
//     (플랜 §9: 모르는 것을 「팀 키 · 누구나」로 읽지 않는다).
//   · 보낸 뒤의 비소유자 안내를 만들지 않는다. 서버가 같은 자리(owner_only_gate)에서 타임라인에
//     「<소유자>의 개인 에이전트예요 …」 안내를 이미 남긴다(`subscription_notice_body`).
//     클라가 같은 사실을 한 번 더 그리면 보낸 사람이 두 줄을 본다. 문구 정렬은 서버 몫의 후속이다.
// =============================================================================

export function classifyRosterAgent(member: RosterMember, viewerHumanId: string | null | undefined): AiAgentClassification {
  return classifyAiAgent(
    {
      brain: member.brain,
      callableBy: member.callableBy,
      ownerDisplayName: member.owner?.displayName,
      hostOnline: typeof member.hostOnline === "boolean" ? member.hostOnline : null,
      brainUnavailableReason: member.brainUnavailableReason,
      ownerHumanId: member.ownerHumanId ?? member.owner?.id,
    },
    { humanId: viewerHumanId }
  );
}

export interface MentionAnnotation {
  /** 이름 아래 보조 줄(`주인 · 쓰는 AI · 부를 수 있는 사람`). null 이면 줄을 그리지 않는다. */
  line: string | null;
  /** `line` 과 같은 사실을 **상태(문의 중·맥 꺼짐)부터** 말한다. 한 줄로 접히는 큰 글자에서 쓴다. */
  lineStatusFirst: string | null;
  /** 오른쪽 칩. */
  badge: string | null;
  /** 보는 사람이 못 부른다: 자물쇠 + 흐리게. 선택은 막지 않는다. */
  locked: boolean;
  /**
   * 잠긴 행을 스크린리더가 읽을 때 붙이는 힌트. 잠긴 행은 **고를 수 있으므로** `disabled` 로
   * 말하지 않고(「흐림」이라 읽으면 눌러도 안 된다는 뜻이 된다) 결과를 힌트로 말한다.
   */
  lockedHint: string | null;
}

/** 잠긴 행의 읽기 힌트(사전 키): 고르는 것은 되고, 보내는 것은 안 답한다. */
export const MENTION_LOCKED_HINT_KEY = "aiHub.mention.lockedHint" satisfies PlainMessageKey;

/**
 * 에이전트가 아니거나 모르면 null. 사람 후보에는 아무것도 붙이지 않는다. 문장은 화면 언어의 `formatMessage`로 만든다.
 *
 * `directory`를 주면 데려온 비서의 줄이 주인의 이름으로 시작한다(「이서연 · 외부 서비스 · 팀원 누구나」, #8092): 두 사람의 뮤즈가 나란히 떠도
 * 말줄임이 먹지 않는 자리에서 갈린다. 구독 · 개인 키의 줄은 이미 누구의 것인지 말하므로 되풀이하지 않는다.
 */
export function mentionAnnotation(
  formatMessage: FormatMessage,
  member: RosterMember,
  viewerHumanId: string | null | undefined,
  directory?: Directory
): MentionAnnotation | null {
  if (member.kind !== "agent") return null;
  const c = classifyRosterAgent(member, viewerHumanId);
  const labels = aiAgentLabels(formatMessage, c);
  const personal = isPersonalClassifiedAgent(member);
  const onlyMe = formatMessage("hostedAgents.invite.scopePersonal");
  // 개인(`classification: "personal"`) 외부 에이전트는 「○○ · 나만」(주인) / 「○○ 님만」(남)으로 시작하고 「팀원 누구나」로 덮어쓰지 않는다(#8092).
  if (personal && c.cost !== "owner") {
    const name = agentOwnerName(member, directory);
    const badge = name !== null && c.ownership !== "mine"
      ? formatMessage("aiHub.labels.onlyOwnerNamed", { owner: name })
      : agentOwnerBadge(member, directory, viewerHumanId, onlyMe);
    const tail = c.brain === "external" ? formatMessage("aiHub.labels.external") : null;
    const line = [badge, tail].filter(Boolean).join(" · ") || null;
    if (line === null) return null;
    return {
      line,
      lineStatusFirst: line,
      badge: labels.mentionBadge,
      locked: labels.lockedForViewer,
      lockedHint: labels.lockedForViewer ? formatMessage(MENTION_LOCKED_HINT_KEY) : null,
    };
  }
  const owner = c.cost === "owner" || directory === undefined ? null : agentOwnerName(member, directory);
  const owned = (line: string | null) => [owner, line].filter(Boolean).join(" · ") || null;
  const line = owned(labels.mentionLine);
  if (line === null) return null;
  return {
    line,
    lineStatusFirst: owned(labels.mentionLineStatusFirst),
    badge: labels.mentionBadge,
    locked: labels.lockedForViewer,
    lockedHint: labels.lockedForViewer ? formatMessage(MENTION_LOCKED_HINT_KEY) : null,
  };
}

/**
 * 글이 부르는 에이전트들 가운데 못 부르는 것(남의 구독·개인 키)과 쉬는 것(Claude 문의 중)을
 * 말하는 한 줄. 없으면 null. 여럿이면 처음 하나를 말하고 나머지 수를 덧붙인다.
 * 남의 구독이 쉬는 중이기도 하면 못 부른다는 말이 먼저다(더 근본적인 사실).
 */
export function composerAgentNotice(
  formatMessage: FormatMessage,
  agents: readonly RosterMember[],
  viewerHumanId: string | null | undefined,
  options: { essentialFirst?: boolean } = {}
): string | null {
  const first = options.essentialFirst === true;
  const notices: string[] = [];
  for (const agent of agents) {
    if (agent.kind !== "agent") continue;
    const c = classifyRosterAgent(agent, viewerHumanId);
    const notice =
      nonOwnerComposerNotice(formatMessage, c, agent.displayName, first) ??
      pausedComposerNotice(formatMessage, c, agent.displayName, first);
    if (notice !== null) notices.push(notice);
  }
  if (notices.length === 0) return null;
  if (notices.length === 1) return notices[0];
  return formatMessage("aiHub.mention.noticeAndOthers", { first: notices[0], count: notices.length - 1 });
}
