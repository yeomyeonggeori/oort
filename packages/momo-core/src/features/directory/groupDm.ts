import { blockedWords } from "../moderation/wordFilter";
import type { PlainMessageKey } from "../../i18n/keys";
import { isDmUnavailable } from "../moderation/dmUnavailable";
import { ApiError, createGroupDm, sendMessage, uuidEq, type Channel, type RosterMember } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { dmCallableAgent, dmListedAgent } from "../agents/dmAdmission";
import { rosterPaused } from "../agents/agentOps";
import { defaultIdentityStatusKey } from "../workspace/avatar";
import { idKey, memberFor, type Directory } from "../workspace/directory";

export const MAX_DM_RECIPIENTS = 9;

function candidate(member: RosterMember, selfId: string): boolean {
  if (member.status !== "active" || uuidEq(member.id, selfId)) return false;
  if (member.kind === "human") return true;
  return member.classification !== "personal" && member.classificationStatus !== "pending" &&
    !("personalAgent" in member && member.personalAgent != null) &&
    (dmCallableAgent(member, selfId) || dmListedAgent(member, selfId));
}

/** 고르개에는 잠시 부를 수 없는 비서도 남긴다. */
export function dmRecipientOptions(members: readonly RosterMember[], selfId: string): RosterMember[] {
  return members.filter(member => candidate(member, selfId));
}

export function dmRecipientDisabledReason(member: RosterMember, selfId: string): PlainMessageKey | undefined {
  if (member.kind === "human") return undefined;
  if (rosterPaused(member)) return "directory.agentLifecycle.paused";
  if (member.asleep === true) return defaultIdentityStatusKey(member) ?? "chat.dmAgents.notCallable";
  if (member.hostOnline === false) return "directory.liveness.inactive";
  if (!dmCallableAgent(member, selfId)) return "chat.dmAgents.notCallable";
  return undefined;
}

/** 실제로 부를 수 있는지는 보낼 때 서버에서 한 번 더 확인해요. */
function selectable(member: RosterMember, selfId: string): boolean {
  return candidate(member, selfId) && !dmRecipientDisabledReason(member, selfId);
}

export function dmRecipients(members: readonly RosterMember[], selfId: string): RosterMember[] {
  return members.filter(member => selectable(member, selfId));
}

/** 사람 더하기는 이전 방의 사람만 담은 새 고르개로 시작해요. */
export function seedDmRecipients(channel: Channel, directory: Directory, selfId: string): RosterMember[] {
  if (channel.kind !== "dm") return [];
  const people = (channel.memberIds ?? []).flatMap(id => {
    const member = memberFor(directory, id);
    return member?.kind === "human" && selectable(member, selfId) ? [member] : [];
  });
  return people.slice(0, MAX_DM_RECIPIENTS);
}

export function toggleDmRecipient(picked: RosterMember[], member: RosterMember, selfId: string): RosterMember[] {
  if (picked.some(one => uuidEq(one.id, member.id))) return picked.filter(one => !uuidEq(one.id, member.id));
  if (picked.length >= MAX_DM_RECIPIENTS || !selectable(member, selfId)) return picked;
  return [...picked, member];
}

export function dmStart(picked: readonly RosterMember[], selfId: string) {
  if (!picked.length || picked.length > MAX_DM_RECIPIENTS ||
      new Set(picked.map(member => idKey(member.id))).size !== picked.length ||
      !picked.every(member => selectable(member, selfId))) return "invalid";
  if (picked.length === 1) return "direct";
  return picked.some(member => member.kind === "human") ? "group" : "needsHuman";
}

/** 비우면 이름을 지워요. 쓸 수 없는 글자는 undefined로 알려요. */
export function groupDmName(raw: string): string | null | undefined {
  const name = raw.trim().normalize("NFC");
  if (Array.from(name).length > 60 || /[\p{Cc}\p{Cf}]/u.test(name)) return undefined;
  return name || null;
}

export function groupDmError(error: unknown, action: "create" | "send" | "rename" | "leave"): PlainMessageKey {
  if (error instanceof NetworkError || error instanceof TypeError) return "memberList.groupDm.offline";
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return action === "rename" ? "memberList.groupDm.badName" :
        action === "create" ? "memberList.groupDm.badRecipients" : "memberList.groupDm.invalid";
      case 404: return action === "create" ? "memberList.groupDm.unavailable" : "memberList.groupDm.missing";
      case 409: return isDmUnavailable(error) ? "moderation.dm.locked" : "memberList.groupDm.conflict";
      case 429: return "memberList.groupDm.limit";
    }
  }
  return "memberList.groupDm.failed";
}

export interface GroupDmDraft {
  readonly recipients: readonly RosterMember[];
  readonly clientRequestId: string;
  readonly clientMsgId: string;
  readonly body: string;
  readonly channel?: Channel;
  readonly error?: PlainMessageKey;
  readonly blocked?: readonly string[];
}

/** 방 번호는 아직 없어요. 재시도 번호는 초안마다 한 번만 받아요. */
export function newGroupDmDraft(picked: readonly RosterMember[], selfId: string, newId: () => string): GroupDmDraft {
  if (dmStart(picked, selfId) !== "group") throw new RangeError("recipients");
  return { recipients: [...picked], clientRequestId: newId(), clientMsgId: newId(), body: "" };
}

/** 글을 고쳐서 새로 보낼 때도 방을 만드는 번호는 그대로예요. */
export function editGroupDmDraft(draft: GroupDmDraft, body: string, newId: () => string): GroupDmDraft {
  if (draft.body === body) return draft;
  return { ...draft, body, blocked: undefined, error: undefined, clientMsgId: draft.error && draft.channel ? newId() : draft.clientMsgId };
}

/**
 * 방을 만들고 첫 글을 보내요. 어느 쪽에서 실패해도 쓰던 글과 다음에 쓸 번호를 함께 돌려줘요.
 * 부르는 쪽은 방을 열기 전에 `seq`까지 읽었다고 적어요. 서버는 만든 사람의 읽은 자리를 올리지 않아서, 적지 않으면 내가 방금 쓴 글이 「새 메시지」가 돼요.
 */
export async function sendFirstGroupMessage(
  workspaceId: string, draft: GroupDmDraft,
  api = { createGroupDm, sendMessage },
  hasAttachments = false
): Promise<{ sent: true; channel: Channel; seq: number } | { sent: false; draft: GroupDmDraft }> {
  let channel = draft.channel;
  if (!draft.body.trim() && !hasAttachments) return { sent: false, draft };
  try {
    if (!channel) {
      const result = await api.createGroupDm(workspaceId, {
        memberIds: draft.recipients.map(member => member.id),
        clientRequestId: draft.clientRequestId,
      });
      channel = result.channel;
    }
    const { seq } = await api.sendMessage(workspaceId, channel.id, draft.clientMsgId, draft.body);
    return { sent: true, channel, seq };
  } catch (error) {
    const blocked = blockedWords(error);
    return { sent: false, draft: { ...draft, channel, blocked, error: groupDmError(error, channel ? "send" : "create") } };
  }
}
