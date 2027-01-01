import { ApiError, authedRequest, type Channel, type RosterMember } from "../../lib/api";
import { arrayField, num, str, WireShapeError } from "../../lib/wire";
import { isPersonalAgent } from "../agents/hubModel";
import { idKey, isGroupDm, memberFor, type Directory } from "../workspace/directory";

// =============================================================================
// 내가 차단한 사람 (ADR-0241 D6). 목록은 본인만 읽고, 가리기(`hidden.ts`)와 1:1의 입력칸과 설정이 이 답 하나를 나눠 쓴다. 웹과 폰이 함께 쓴다.
// =============================================================================

export interface MemberBlock {
  /** 소문자 번호. */
  memberId: string;
  blockedAtMs: number;
}

const blocksPath = (workspaceId: string, memberId?: string): string =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/blocks${memberId === undefined ? "" : `/${encodeURIComponent(memberId)}`}`;

export const myBlocksKey = (workspaceId: string, memberId: string) => ["member-blocks", `${workspaceId}:${memberId}`.toLowerCase()] as const;

function blockFromWire(value: unknown): MemberBlock {
  const memberId = str(value, "memberId");
  const blockedAtMs = num(value, "blockedAtMs");
  if (!memberId || blockedAtMs === undefined) throw new WireShapeError();
  return { memberId: idKey(memberId), blockedAtMs };
}

/** 새것부터 전부 온다. `null`은 이 길이 없는 옛 서버(404)다. 그 밖의 실패는 모르는 것이라 던진다: 빈 목록으로 읽으면 가린 글이 비친다. */
export async function fetchMyBlocks(workspaceId: string): Promise<MemberBlock[] | null> {
  let answer: unknown;
  try {
    answer = (await authedRequest(blocksPath(workspaceId))).json<unknown>();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  const rows = arrayField(answer, "blocks");
  if (rows === null) throw new WireShapeError();
  return rows.map(blockFromWire);
}

export async function blockMember(workspaceId: string, memberId: string): Promise<MemberBlock> {
  return blockFromWire((await authedRequest(blocksPath(workspaceId, memberId), { method: "PUT" })).json<unknown>());
}

export async function unblockMember(workspaceId: string, memberId: string): Promise<void> {
  await authedRequest(blocksPath(workspaceId, memberId), { method: "DELETE" });
}

/** 차단의 거절. `retry`만 다시 눌러 볼 만하다. */
export const blockRefusalKey = (error: unknown) =>
  error instanceof ApiError && error.status === 404
    ? "moderation.block.gone"
    : error instanceof ApiError && error.code === "block_limit_reached"
      ? "moderation.block.limit"
      : "moderation.block.failed";

const ownerOf = (agent: RosterMember): string | undefined => (agent.ownerHumanId ?? agent.owner?.id ?? undefined)?.toLowerCase();

/** 가릴 글쓴이: 차단한 사람과 그 사람의 개인 에이전트. 팀 에이전트의 글은 주인이 누구든 가리지 않는다. */
export function hiddenAuthors(blocked: readonly string[], members: readonly RosterMember[]): ReadonlySet<string> {
  const ids = new Set(blocked.map(idKey));
  if (ids.size === 0) return ids;
  const agents = members.filter((member) => member.kind === "agent" && isPersonalAgent(member) && ids.has(ownerOf(member) ?? ""));
  for (const agent of agents) ids.add(idKey(agent.id));
  return ids;
}

/** 차단할 수 있는 사람인가. 에이전트와 나 자신에게는 메뉴가 없다. */
export const canBlockMember = (member: Pick<RosterMember, "id" | "kind" | "status"> | null | undefined, selfMemberId: string | null | undefined): boolean =>
  member?.kind === "human" && member.status === "active" && !!selfMemberId && idKey(member.id) !== idKey(selfMemberId);

/**
 * 이 1:1을 막은 것이 나인가. 그렇다면 차단한 그 사람의 번호다(D6의 표).
 *
 * 직접 앉은 사람이 둘뿐이면 상대이고(사람이 나가 둘만 남은 그룹도, 에이전트가 함께 앉은 방도 같다), 사람이 나 하나면 앉은 개인 에이전트의
 * 주인이다. 명부에 없는 참여자는 사람으로 본다. 멈춘 사람은 명단에서 빠져 오기도 해서, 둘만의 대화면 방의 열쇠(`dmKey`)에서도 찾는다.
 */
export function blockedPeerOf(
  channel: Pick<Channel, "kind" | "memberIds" | "isGroup" | "dmKey"> | null | undefined,
  directory: Directory,
  selfMemberId: string,
  blocked: ReadonlySet<string>
): string | null {
  if (channel?.kind !== "dm" || blocked.size === 0) return null;
  const others = (channel.memberIds ?? []).map(idKey).filter((id) => id !== idKey(selfMemberId));
  const agents = others.flatMap((id) => {
    const member = memberFor(directory, id);
    return member?.kind === "agent" ? [member] : [];
  });
  const people = others.filter((id) => memberFor(directory, id)?.kind !== "agent");
  if (people.length > 0) return people.length === 1 && blocked.has(people[0]!) ? people[0]! : null;
  const owner = agents.filter((agent) => isPersonalAgent(agent) || agent.classificationStatus === "pending").map(ownerOf).find((id) => id !== undefined && blocked.has(id));
  if (owner !== undefined) return owner;
  if (agents.length > 0 || isGroupDm(channel)) return null;
  const key = channel.dmKey?.toLowerCase() ?? "";
  return [...blocked].find((id) => key.includes(id)) ?? null;
}