import type { AgentRunSummary, Message, MessageAttachment, RosterMember } from "../../lib/api";
import { isDefaultIdentity } from "../workspace/avatar";
import { idKey } from "../workspace/directory";
import { appIconPicturesOf } from "./card";

// =============================================================================
// 앱 아이콘 만들기 (#8158, ADR-0240). 순수 모듈이다: 누구에게 부탁할 수 있나, 무엇을 보내나, 답이 어떻게 됐나. 카드 판정은 `card.ts`다.
//
// 되는지는 서버가 안다(`GET …/agents/makers`). 화면은 그 답과 **일어난 일**만 말한다: 보낸 글이 부른 실행과 그 실행이 남긴 글.
// 아이콘은 그 사람의 맥에서만 바뀐다. 고른 것을 서버에 알리는 길은 없다.
// =============================================================================

// ---- 부탁하는 글 ----------------------------------------------------------------

/** 서버가 받는 글의 길이(`team_ai_hermes_request::clean_request`): 빈칸 뭉치를 한 칸으로 접은 뒤의 글자 수다. */
export const APP_ICON_WORDS = { min: 2, max: 1_200 } as const;

const wordsLength = (words: string): number => Array.from(words.trim().replace(/\s+/gu, " ")).length;

/** 다시 부탁할 때: 앞 글에 고칠 점을 더한 새 부탁이다(D6). 앞 그림을 고치는 것이 아니다. */
export function appIconWords(words: string, note = ""): string {
  return [words, note].map((part) => part.trim()).filter((part) => part !== "").join("\n");
}

export function canAskForAppIcon(words: string): boolean {
  const length = wordsLength(words);
  return length >= APP_ICON_WORDS.min && length <= APP_ICON_WORDS.max;
}

// ---- 누구에게 -------------------------------------------------------------------

/** `yes` 지난번에 그려 줬다 · `no` 여기서는 부탁할 길이 없다 · `unknown` 모른다. 고르는 것을 막는 것은 `no` 하나다(D1). */
export type AppIconMakes = "yes" | "no" | "unknown";

export interface AppIconMaker {
  agent: RosterMember;
  makes: AppIconMakes;
  /** 이 에이전트가 맡길 상대. 코메토에게만 있고, 서버가 말하지 않으면 없다. */
  via: RosterMember | null;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const RANK: Record<AppIconMakes, number> = { yes: 0, unknown: 1, no: 2 };

/**
 * `GET …/agents/makers?for=app_icon`의 답과 명부로 고를 목록을 만든다. 코메토가 맨 앞이고(기본 신원으로 앉지 않은 도우미도 맡길 상대가
 * 있으면 그 자리다), 그다음은 그려 준 적이 있는 쪽부터다. 명부에 없는 에이전트는 이름을 모르므로 뺀다. 모르는 값은 `unknown`이다.
 */
export function appIconMakersFrom(body: unknown, members: readonly RosterMember[]): AppIconMaker[] {
  const byId = new Map(members.map((member) => [idKey(member.id), member]));
  const find = (id: unknown): RosterMember | null => (typeof id === "string" ? byId.get(idKey(id)) ?? null : null);
  const rows = record(body).agents;
  const makers = (Array.isArray(rows) ? rows : []).flatMap((value: unknown): AppIconMaker[] => {
    const row = record(value);
    const agent = find(row.agentMemberId);
    if (agent === null || agent.kind !== "agent") return [];
    const makes = row.makes === "yes" || row.makes === "no" ? row.makes : "unknown";
    return [{ agent, makes, via: find(row.viaAgentMemberId) }];
  });
  const place = ({ agent, makes, via }: AppIconMaker): number => (isDefaultIdentity(agent) || via !== null ? -1 : RANK[makes]);
  return makers.sort((a, b) => place(a) - place(b));
}

/** 미리 골라 둘 에이전트: 이 기기에서 마지막에 고른 것, 없으면 코메토, 코메토에게 부탁할 수 없으면 되는 것 가운데 첫째. */
export function appIconMakerToAsk(makers: readonly AppIconMaker[], lastId: string | null): AppIconMaker | null {
  const able = makers.filter(({ makes }) => makes !== "no");
  const last = lastId === null ? undefined : able.find(({ agent }) => idKey(agent.id) === idKey(lastId));
  return last ?? able[0] ?? null;
}

// ---- 답 ------------------------------------------------------------------------

const sameId = (a: unknown, b: string): boolean => typeof a === "string" && idKey(a) === idKey(b);

export type AppIconResult =
  /** 보냈다. 그 글이 부른 실행이 아직 안 보이거나 시작하지 않았다. */
  | { kind: "asked" }
  /** 실행이 돌고 있다. */
  | { kind: "drawing" }
  | { kind: "ready"; pictures: MessageAttachment[] }
  /** 그림 없이 글로 답했다. `words`는 그 글 그대로다(서버의 정해진 말이거나 그 에이전트의 말). */
  | { kind: "said"; words: string }
  /** 아무 글도 없이 끝났다. */
  | { kind: "ended" };

export type AppIconAsk = { messageId: string; agentId: string };

const WAITING = new Set<AgentRunSummary["status"]>(["queued", "paused"]);
const ENDED = new Set<AgentRunSummary["status"]>(["succeeded", "failed", "cancelled", "timed_out"]);
export const isOver = ({ status }: Pick<AgentRunSummary, "status">): boolean => ENDED.has(status);

/** 보낸 글이 부른 실행. `runs`는 그 에이전트의 실행 목록이다(이모티콘 창의 `readMakeResult`와 같은 읽기). */
export function appIconRunOf<Run extends Pick<AgentRunSummary, "triggerMessageId">>(ask: AppIconAsk, runs: readonly Run[]): Run | undefined {
  return runs.find((run) => sameId(run.triggerMessageId, ask.messageId));
}

export function readAppIconResult(
  ask: AppIconAsk,
  runs: readonly Pick<AgentRunSummary, "id" | "status" | "triggerMessageId">[],
  messages: readonly Message[]
): AppIconResult {
  const run = appIconRunOf(ask, runs);
  if (run === undefined) return { kind: "asked" };
  const written = messages.filter(
    (message) => sameId(message.authorMemberId, ask.agentId) && message.state !== "deleted" && sameId(message.props?.run_id, run.id)
  );
  for (const message of written) {
    const pictures = appIconPicturesOf(message);
    if (pictures !== null) return { kind: "ready", pictures };
  }
  if (!isOver(run)) return { kind: WAITING.has(run.status) ? "asked" : "drawing" };
  const words = written.map((message) => (message.body ?? "").trim()).find((body) => body !== "");
  return words === undefined ? { kind: "ended" } : { kind: "said", words };
}
