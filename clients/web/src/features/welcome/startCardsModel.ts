import type { MembershipRole } from "@momo/core/lib/api";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { AI_CONNECT_HUB_PATH } from "@momo/core/features/commands/registry";
import type { PlainMessageKey } from "@momo/core/i18n";
import type { ObjetName } from "@momo/core/design/objets";
import { isDefaultWelcomeChannel } from "./welcomeKickoff";
import type { PhoneLinkCardState } from "./phoneLinkCardStore";
import type { StartCardsDoc } from "./startCardsStore";

// =============================================================================
// 첫 대화의 「시작 카드」 — 어느 카드가 누구에게 서는가 (#6840, ADR-0193 D26).
//
// 판정은 이 순수 함수 하나다. 화면(`StartCards.tsx`)은 이 값을 그리기만 한다.
//
// | 카드                 | 서는 조건                                                          |
// |----------------------|--------------------------------------------------------------------|
// | 팀원 초대            | 초대를 만들 수 있는 역할(소유자 · 관리자 — 서버 `require_admin`)    |
// | AI 붙이기            | 팀 AI를 정할 수 있는 사람(운영자)은 팀 AI 길, 그 밖은 내 에이전트 길. 게스트는 갈 길이 없어 안 섬 |
// | 폰에서도             | 폰 카드 저장소가 대기 · 접힘일 때(지금 카드 그대로)                 |
// | 내 컴퓨터의 에이전트 | 게스트가 아니고, 켜진 내 개인 에이전트가 없을 때                    |
//
// - 권한이 없는 카드는 서지 않는다(꺼진 단추로 남기지 않는다). 역할을 모르면(명부가 역할을 싣지
//   않았으면) 역할이 드는 카드는 서지 않는다(닫힌 쪽으로 틀린다).
// - 초대 · AI · 에이전트 카드는 새로 들어온 사람에게만(카드 문서가 있을 때만) 선다.
// - 명부를 읽는 중이면 아무것도 세우지 않고(자리 비움), 못 읽으면 카드를 세우지 않는다(오류 띠 없음).
// =============================================================================

export type StartCardId = "invite" | "ai" | "phone" | "agent";

/** 카드가 서는 차례(시안 O6). */
export const START_CARD_ORDER: readonly StartCardId[] = ["invite", "ai", "phone", "agent"];

export type StartCardStatus = "todo" | "done";

export interface StartCardEntry {
  id: StartCardId;
  status: StartCardStatus;
}

export type StartCardsState = "loading" | "failed" | "empty" | "ready";

export interface StartCardsView {
  state: StartCardsState;
  cards: StartCardEntry[];
  /**
   * AI 붙이기 카드가 팀 AI 길의 후보인가(소유자 · 관리자). 실제로 팀 AI를 정할 수 있는지는 서버의 운영자 판정이라
   * 화면이 그 물음(`GET /v1/provider/link`)으로 마저 가른다 — 후보가 아니거나 운영자가 아니면 내 에이전트의 길.
   */
  aiTeamCandidate: boolean;
}

/** 팀 AI를 정하는 길(모델과 키). 팀 AI를 정할 수 있는 사람(인스턴스 운영자)에게 먼저 보인다. */
export const START_CARD_AI_TEAM_PATH = aiHubSection("teamKeys").path;
/** 내 에이전트의 길(내 도구). 그 밖의 사람(멤버 · 운영자가 아닌 관리자)에게 먼저 보인다. */
export const START_CARD_AI_PERSONAL_PATH = AI_CONNECT_HUB_PATH;
/** 팀원 초대 카드가 여는 지금의 초대 만들기(설정 › 멤버와 초대). */
export const START_CARD_INVITE_HREF = "/settings?section=members";

export function isWorkspaceAdminRole(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function startCardsView(input: {
  /** 명부(역할 · 내 개인 에이전트를 읽는 곳)의 상태. */
  roster: "pending" | "error" | "ready";
  role: MembershipRole | undefined;
  hasPersonalAgent: boolean;
  phone: PhoneLinkCardState | null;
  /** 새로 들어온 사람이 아니면 null. */
  doc: StartCardsDoc | null;
}): StartCardsView {
  if (input.roster === "pending") return { state: "loading", cards: [], aiTeamCandidate: false };
  if (input.roster === "error") return { state: "failed", cards: [], aiTeamCandidate: false };
  const { role, doc } = input;
  const admin = isWorkspaceAdminRole(role);
  const member = role === "member";
  const cards: StartCardEntry[] = [];
  const add = (id: StartCardId, mark: StartCardsDoc[keyof StartCardsDoc]) => {
    if (mark === "dismissed") return;
    cards.push({ id, status: mark === "done" ? "done" : "todo" });
  };
  for (const id of START_CARD_ORDER) {
    switch (id) {
      case "invite":
        if (doc !== null && admin) add("invite", doc.invite);
        break;
      case "ai":
        if (doc !== null && (admin || member)) add("ai", doc.ai);
        break;
      case "phone":
        if (input.phone === "pending" || input.phone === "collapsed") {
          cards.push({ id: "phone", status: "todo" });
        }
        break;
      case "agent":
        if (doc !== null && (admin || member) && !input.hasPersonalAgent) add("agent", doc.agent);
        break;
    }
  }
  const aiTeamCandidate = admin && cards.some((card) => card.id === "ai");
  return { state: cards.length === 0 ? "empty" : "ready", cards, aiTeamCandidate };
}

/** 묶음이 이 채널에 설 수 있는가: 첫 대화 채널(기본 공개 채널)에서만. */
export function shouldMountStartCards(
  channel: { kind?: string; name?: string } | null | undefined
): boolean {
  if (!channel) return false;
  return isDefaultWelcomeChannel(channel);
}

export interface StartCardCopy {
  objet: ObjetName;
  title: PlainMessageKey;
  detail: PlainMessageKey;
  action: PlainMessageKey;
  /** 끝난 카드의 칩. 끝남이 없는 카드는 없다. */
  done?: PlainMessageKey;
  /** 카드를 닫을 때 한 줄로 말하는 다시 여는 곳. */
  reentry: PlainMessageKey;
}

/** 폰 카드는 지금 카드(`PhoneLinkChannelCard`)가 자기 문장을 가진다. */
export const START_CARD_COPY: Readonly<Record<Exclude<StartCardId, "phone">, StartCardCopy>> = {
  invite: {
    objet: "envelope",
    title: "onboarding.startCards.inviteTitle",
    detail: "onboarding.startCards.inviteDetail",
    action: "onboarding.startCards.inviteAction",
    done: "onboarding.startCards.inviteDone",
    reentry: "onboarding.startCards.inviteReentry",
  },
  ai: {
    objet: "plug",
    title: "onboarding.startCards.aiTitle",
    detail: "onboarding.startCards.aiDetail",
    action: "onboarding.startCards.aiAction",
    done: "onboarding.startCards.aiDone",
    reentry: "onboarding.startCards.aiReentry",
  },
  agent: {
    objet: "terminal-window",
    title: "onboarding.startCards.agentTitle",
    detail: "onboarding.startCards.agentDetail",
    action: "onboarding.startCards.agentAction",
    reentry: "onboarding.startCards.agentReentry",
  },
};
