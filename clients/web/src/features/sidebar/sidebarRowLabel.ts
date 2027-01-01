import type { LocaleService } from "@momo/core/i18n/context";
import type { Channel } from "@momo/core/lib/api";
import {
  channelLabelParts,
  dmAgentNote,
  labelSpoken,
  showGroupCount,
  type Directory,
} from "@momo/core/features/workspace/directory";

/**
 * 왼쪽 목록 한 줄의 이름 · 보조 글(핸들 또는 같은 사람 대화의 에이전트 이름) · 낭독 이름(#8126 증보 5).
 */
export function sidebarRowLabel(input: {
  formatMessage: LocaleService["formatMessage"];
  channel: Channel;
  shownDms: readonly Channel[];
  directory: Directory;
  selfMemberId: string;
  rosterReady: boolean;
  selfName?: string;
}): {
  text: string;
  handle: string | null;
  spoken: string | undefined;
  isAgent: boolean;
} {
  const label = channelLabelParts(
    input.formatMessage,
    input.channel,
    input.directory,
    input.selfMemberId,
    { rosterReady: input.rosterReady, selfName: input.selfName }
  );
  if (input.channel.isGroup === true && label.group) {
    const { names, count } = label.group;
    return {
      text: names, isAgent: false, spoken: label.text,
      handle: showGroupCount(input.channel, count) ? input.formatMessage("common.members.count", { count }) : null,
    };
  }
  const agentNote =
    input.channel.kind === "dm"
      ? dmAgentNote(
          input.formatMessage,
          input.channel,
          input.shownDms,
          input.directory,
          input.selfMemberId
        )
      : null;
  const handle =
    label.handle && agentNote
      ? `${label.handle} · ${agentNote}`
      : (label.handle ?? agentNote);
  const spoken =
    label.agents && input.channel.kind === "dm"
      ? labelSpoken(input.formatMessage, label, input.directory)
      : undefined;
  return { text: label.text, handle, spoken, isAgent: label.isAgent };
}
