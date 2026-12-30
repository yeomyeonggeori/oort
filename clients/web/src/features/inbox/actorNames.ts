import type { LocaleService } from "@momo/core/i18n/context";
import { agentOwnerName } from "@momo/core/features/agents/agentOwner";
import { missingMemberLabelKey } from "@momo/core/features/workspace/directory";
import {
  actorToken,
  resolveActorNames,
  type ActorNames,
} from "@momo/core/features/inbox/model";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";

/**
 * 인박스에서 글쓴이를 푸는 **웹 쪽 유일한 입구**(#3694 · #7511). 목록 줄(`useInbox`)과 오른쪽
 * 패널(`InboxDetail`)이 모두 여기를 지난다. 에이전트도 표시 이름으로 부르며(`actorToken`),
 * 에이전트 표식(아바타 · 색)과 명부 누락 대체 문구는 그대로 남긴다. 주인은 사람이 데려온 것에만 있다: 코메토처럼 팀이 함께 쓰는 에이전트에는 없다(#8092).
 */
export function actorNamesIn(
  formatMessage: LocaleService["formatMessage"],
  directory: Directory,
  memberId: string,
): ActorNames {
  const member = memberFor(directory, memberId);
  const owner = member ? agentOwnerName(member, directory) : null;
  return resolveActorNames(
    member,
    formatMessage(missingMemberLabelKey(directory)),
    owner ?? undefined,
  );
}

export function actorLabelIn(
  formatMessage: LocaleService["formatMessage"],
  directory: Directory,
  memberId: string
): string {
  return actorToken(actorNamesIn(formatMessage, directory, memberId));
}
