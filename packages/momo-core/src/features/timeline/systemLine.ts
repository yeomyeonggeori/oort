import { isProjectNews } from "../projects/news";
import type { LocaleService } from "../../i18n/context";
import type { Message } from "../../lib/api";
import { directionParticle } from "../../lib/koreanParticle";
import { str } from "../../lib/wire";
import { agentInviteArrival, agentInviteJosa } from "../hostedAgents/agentInvite";
import { GONE_AGENT_LABEL_KEY } from "../workspace/directory";
import {
  CHANNEL_AUTOMATION_NOTICE_KINDS,
  EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
  formatChannelAutomationNotice,
  parseChannelAutomationNotice,
} from "./channelAutomationNotice";
import { PAUSED_NOTICE_KIND } from "./model";
import { RUN_CANCELLED_NOTICE_KIND } from "./runCancelNotice";

// =============================================================================
// 방에 알리는 줄 (#8126). 서버는 누가 들어오고 나갔는지, 이름이 무엇으로 바뀌었는지를 `type: system` 글로 남기고 작성자 칸에는
// 그 일을 한 사람을 넣는다. 그 사람이 한 말이 아니므로 폰과 웹은 말풍선이 아니라 가운데의 작은 줄로 그린다.
//
// 폰 · 웹 · 받은 편지함의 창이 이 판정과 이 글을 함께 읽는다. 표면마다 목록을 따로 두면 한쪽이 새 종류를 빠뜨린다.
// =============================================================================

type SystemRow = Pick<Message, "type" | "props" | "body"> & Partial<Pick<Message, "id" | "seq" | "state" | "authorMemberId">>;

/** 에이전트의 말이거나 제 카드가 있는 종류, 그리고 제 증거가 맞을 때만 줄이 되는 종류. 여기까지 왔으면 지금처럼 행이다. */
const ROW_KINDS: ReadonlySet<string> = new Set([
  PAUSED_NOTICE_KIND,
  "agent_hosted_skip",
  "agent_run_timed_out",
  "a2a_blocked",
  "work_session",
  "work_session_idle",
  "work_session_event",
  "work_session_notice",
  "work_control_approval",
  "app_icon",
  "completion_report",
  "login_handoff",
  "resume_offer",
  "team_ai_invite_link",
  "team_ai.delegate.v1",
  EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
  ...CHANNEL_AUTOMATION_NOTICE_KINDS,
]);

/**
 * 말풍선 대신 가운데의 줄로 그릴 글인가. 사람이 보낸 글(`type: text`)은 표식을 흉내 내도 아니다.
 *
 * 모르는 종류도 줄이다: 새 서버가 새 종류를 보내도 그 일을 한 사람의 말이 되지 않는다. 종류가 아예 없는 글은 무엇인지 모르므로 행으로 남고,
 * 그릴 말이 없는 글도 조용히 사라지지 않게 행으로 남는다.
 */
export function isSystemLine(message: SystemRow): boolean {
  if (message.type !== "system" || message.state === "deleted") return false;
  if (isProjectNews(message)) return true;
  if (parseChannelAutomationNotice(message) !== null) return true;
  if ((message.body ?? "").trim() === "") return false;
  if (agentInviteArrival(message) !== null) return true;
  const kind = str(message.props, "kind") ?? "";
  return kind !== "" && !ROW_KINDS.has(kind);
}

/** 「부르지 않아도 답하기」를 켠 줄 앞에 세울 에이전트 번호. 그 밖의 줄은 `null`이다. */
export function systemLineFaceMemberId(message: Pick<Message, "type" | "props">): string | null {
  if (message.type !== "system") return null;
  if (str(message.props, "kind") !== "dm_agent_membership") return null;
  if (str(message.props, "event") !== "speaker" || str(message.props, "speaker") !== "on") return null;
  return str(message.props, "agent_member_id") ?? null;
}

/**
 * 가운데 줄의 글. 서버 본문은 한 언어로 굳어 있어서, 아는 종류는 id로 이름을 읽어 보는 사람의 언어로 짓는다. 이름을 모르면(명부에서 나갔으면)
 * 서버 본문으로 물러난다.
 */
export function systemLineText(
  message: SystemRow,
  formatMessage: LocaleService["formatMessage"],
  nameOf: (memberId: string) => string | undefined
): string {
  if (isProjectNews(message)) return formatMessage("workItems.news.fallback");
  const notice = parseChannelAutomationNotice(message);
  if (notice !== null) return formatChannelAutomationNotice(notice, formatMessage, { resolveMemberName: nameOf });

  const { props } = message;
  const body = message.body ?? "";
  const named = (id: string | undefined) => (id === undefined ? undefined : nameOf(id));

  const arrival = agentInviteArrival(message);
  if (arrival !== null) {
    const actor = named(arrival.invitedByMemberId);
    const agent = named(arrival.agentMemberId);
    return actor && agent ? formatMessage("hostedAgents.invite.arrival", { actor, agent, josa: agentInviteJosa(agent) }) : body;
  }

  const kind = str(props, "kind") ?? "";
  const agent = named(str(props, "agent_member_id"));
  const actor = named(str(props, "actor_member_id") ?? message.authorMemberId);
  switch (kind) {
    case "dm_agent_membership": {
      const event = str(props, "event");
      if (agent && event === "joined") return formatMessage("timeline.systemLine.agentJoined", { agent, josa: agentInviteJosa(agent) });
      if (agent && event === "removed") return formatMessage("timeline.systemLine.agentRemoved", { agent, josa: agentInviteJosa(agent) });
      if (event === "speaker") {
        const speaker = str(props, "speaker");
        if (speaker === "on") {
          return actor && agent
            ? formatMessage("timeline.systemLine.speakerOn", { actor, agent, josa: agentInviteJosa(agent) })
            : body;
        }
        if (speaker === "off") {
          return actor ? formatMessage("timeline.systemLine.speakerOff", { actor }) : body;
        }
        return body;
      }
      const mode = event === "answer_mode" ? str(props, "answer_mode") : undefined;
      if (mode === "follow_up" || mode === "called_only") {
        // 나간 에이전트여도 이 줄은 보는 사람의 언어로 선다. 낱말은 이름표 판의 스위치(`chat.dmAgents.answerAll`)와 같다.
        const who = agent ?? formatMessage(GONE_AGENT_LABEL_KEY);
        return formatMessage(mode === "follow_up" ? "timeline.systemLine.answersUntagged" : "timeline.systemLine.answersWhenCalled", { agent: who, josa: agentInviteJosa(who) });
      }
      // 서버 본문의 「 · 」 뒤는 허락 카드가 이미 한 말이다.
      const tail = body.lastIndexOf(" · ");
      return tail > 0 ? body.slice(0, tail) : body;
    }
    case "agent_invited":
      return actor && agent ? formatMessage("timeline.systemLine.agentInvited", { actor, agent, josa: agentInviteJosa(agent) }) : body;
    case "group_created":
      return actor ? formatMessage("timeline.systemLine.groupCreated", { actor }) : body;
    case "member_left":
      return actor ? formatMessage("timeline.systemLine.memberLeft", { actor }) : body;
    case "renamed": {
      const name = str(props, "new_name");
      if (actor && name) {
        return formatMessage("timeline.systemLine.renamed", { actor, name, josa: directionParticle(name).length > 1 ? "euro" : "other" });
      }
      return actor && props?.["new_name"] === null ? formatMessage("timeline.systemLine.nameCleared", { actor }) : body;
    }
    // 이름이 필요 없는 문장이다. 카드로 그릴 수 있는 허들은 표면이 먼저 가져가므로, 여기 오는 허들은 이 앱이 모르는 판이다.
    case RUN_CANCELLED_NOTICE_KIND:
    case "huddle":
    case "webhook_settings_changed":
      return body;
  }
  if (str(props, "source")?.startsWith("server.")) return body;
  // 모르는 종류이고 서버가 썼다는 표식도 없다. 누가 남겼는지 함께 말한다.
  return formatMessage("timeline.systemLine.byAuthor", {
    name: named(message.authorMemberId) ?? formatMessage("workspace.directory.goneMember"),
    body,
  });
}
