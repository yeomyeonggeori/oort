import type { Channel, RosterMember } from "@momo/core/lib/api";
import type { DmGroupFacts } from "@momo/core/features/workspace/directory";
import type { LocaleService } from "@momo/core/i18n";
import { normalizeChannelTopic } from "@momo/core/features/channels/model";
import {
  emptyChannelCopy,
  EMPTY_ADD_MEMBER_ACTION_KEY,
  EMPTY_CONNECT_AGENT_ACTION_KEY,
  EMPTY_WRITE_ACTION_KEY,
} from "@momo/core/features/timeline/model";

// =============================================================================
// Channel intro as a virtualized leading row (#1904 / BF-A8).
//
// Buzz desktop ChannelIntroBlock (Apache-2.0) is the grammar: the same block is
// the empty-channel surface AND the first row of the message list, so the first
// message lands below it without a remount. This file holds the copy and the
// show/hide rules. The React node lives next door.
//
// empty vs history: actions and "첫…" copy are the empty surface. A channel
// that already has messages only states facts the client has (name, topic, that
// this row is the start of history).
// =============================================================================

export const CHANNEL_INTRO_ITEM_KEY = "channel-intro";

/** Non-empty channel intro: the start of history, not an invitation to write. */
export type ChannelIntroIcon = "hash" | "lock" | "dm";

export interface ChannelIntroActionView {
  kind: "write" | "add-member" | "connect-agent";
  label: string;
}

export interface ChannelIntroView {
  surface: "channel" | "dm";
  icon: ChannelIntroIcon;
  title: string;
  body: string;
  /** True when the title names an agent. Matches header/sidebar `--agent`. */
  isAgent: boolean;
  actions: ChannelIntroActionView[];
}

export interface ChannelIntroItem {
  kind: "intro";
  key: typeof CHANNEL_INTRO_ITEM_KEY;
}

export const CHANNEL_INTRO_ITEM: ChannelIntroItem = {
  kind: "intro",
  key: CHANNEL_INTRO_ITEM_KEY,
};

/**
 * Ready channels show the intro at the start of loaded history.
 *
 * An empty channel is the start by definition. A channel with messages waits
 * until older pages are exhausted (`reachedStart`), matching buzz: the block
 * must not flash in the middle of a still-paginating window.
 */
export function shouldShowChannelIntro(input: {
  status: "loading" | "ready" | "error";
  reachedStart: boolean;
  messageCount: number;
}): boolean {
  if (input.status !== "ready") return false;
  return input.reachedStart || input.messageCount === 0;
}

function untitledChannelName(formatMessage: LocaleService["formatMessage"], name: string): string {
  return name.trim() === "" ? formatMessage("timeline.channelIntro.untitled") : name.trim();
}

export function buildChannelIntro(input: {
  formatMessage: LocaleService["formatMessage"];
  kind: Channel["kind"] | undefined;
  /** Header label: channel name, or DM `displayName` plus `@handle` when needed. */
  name: string;
  topic?: string;
  peer: Pick<RosterMember, "displayName" | "kind"> | null;
  /**
   * 셋 이상 DM의 참여자 사실(`dmGroupFacts`). `peer`는 그룹에서 null이라 명부 대기와 같은 모양이므로 그룹임은 이것이 말한다.
   * 생략하거나 null이면 두 사람 DM(또는 명부 대기)의 문장이다.
   */
  dmGroup?: DmGroupFacts | null;
  /** 상대가 내 개인 에이전트인가. 이 DM에서만 「나만 부를 수 있어요」가 선다(#8124). */
  peerOnlyMine?: boolean;
  /** 상대 에이전트가 이 대화에는 답하지 않는다. 빈 대화여도 첫 일을 권하지 않는다(#8126). */
  peerSilent?: boolean;
  canAddMember: boolean;
  /**
   * 에이전트가 한 명도 없는 워크스페이스의 관리자(#3697). 빈 채널에 「에이전트 연결」을
   * 세 번째 손잡이로 세운다. 에이전트가 있거나 관리자가 아니면 false.
   */
  canConnectAgent?: boolean;
  /** Message count is 0. Actions and "첫…" copy only then. */
  empty: boolean;
  /** 보관된 채널. 새 글을 쓸 수 없으므로 빈 채널의 권유 문장을 하지 않는다(주제는 그대로 보인다). */
  archived?: boolean;
}): ChannelIntroView {
  const { formatMessage } = input;
  const copy = emptyChannelCopy(formatMessage, input.kind, input.peer, input.dmGroup, input.peerOnlyMine, input.peerSilent);
  const write: ChannelIntroActionView = {
    kind: "write",
    label: formatMessage(EMPTY_WRITE_ACTION_KEY),
  };
  if (copy.surface === "dm") {
    const named = input.name.trim();
    const title =
      named !== ""
        ? named
        : input.peer?.displayName?.trim() || formatMessage("timeline.channelIntro.dmTitle");
    const invites = input.empty && input.peerSilent !== true;
    const body = !copy.detail
      ? invites ? copy.headline : formatMessage("timeline.channelIntro.dmStarted")
      : invites
      ? `${copy.headline}\n\n${copy.detail}`
      : formatMessage("timeline.channelIntro.dmStartedWithDetail", { detail: copy.detail });
    return {
      surface: "dm",
      icon: "dm",
      title,
      body,
      isAgent: input.peer?.kind === "agent",
      actions: invites ? [write] : [],
    };
  }
  const topic = normalizeChannelTopic(input.topic ?? "");
  const title = untitledChannelName(formatMessage, input.name);
  const actions: ChannelIntroActionView[] = [];
  if (input.empty) {
    actions.push(write);
    if (input.canAddMember) {
      actions.push({
        kind: "add-member",
        label: formatMessage(EMPTY_ADD_MEMBER_ACTION_KEY),
      });
    }
    if (input.canConnectAgent) {
      actions.push({
        kind: "connect-agent",
        label: formatMessage(EMPTY_CONNECT_AGENT_ACTION_KEY),
      });
    }
  }
  return {
    surface: "channel",
    icon: input.kind === "private" ? "lock" : "hash",
    title,
    body: topic === ""
      ? input.empty
        ? input.archived === true ? "" : copy.detail
        : formatMessage("timeline.channelIntro.channelStarted")
      : topic,
    isAgent: false,
    actions,
  };
}
