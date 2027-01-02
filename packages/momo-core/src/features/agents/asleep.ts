import type { AgentRunProgress } from "../../lib/api";
import type { PlainMessageKey } from "../../i18n/keys";
import { uuidEq } from "../../lib/api";

// =============================================================================
// 자고 있는 비서 (#8092). 켜 둔 동안에만 답하는 비서를 부르면 「부르는 중」이 몇 시간씩 서 있었다. 부른 지 90초가 지나도 아무도 안 가져갔고 깨울 길도
// 없으면 서버가 그 부름에 `asleep`을 싣는다. 화면은 초를 세지 않고 그 말을 옮기기만 한다.
//
// 글 아래의 한 줄과 입력창 위의 줄이 같은 부름을 두 말로 부르지 않게, 두 자리가 이 판정 하나를 쓴다. 웹과 폰이 같다.
// =============================================================================

type AsleepRow = Pick<AgentRunProgress, "id" | "phase" | "asleep" | "asleepAtMs">;

/** 이 부름의 비서가 자고 있는가. 가져간 뒤에는 늘 거짓이다: 늦게 온 답이 일하는 비서를 재우지 않는다. */
export const runAsleep = (run: Pick<AgentRunProgress, "phase" | "asleep">): boolean =>
  run.phase === "queued" && run.asleep === true;

/** 다음에 한 번 다시 읽을 대화와 때. 이미 물은 것은 뺀다. 없으면 `null`이다. */
export function nextAsleepRead(
  channels: readonly (readonly [channelId: string, rows: readonly AsleepRow[]])[],
  asked: ReadonlySet<string>
): { channelId: string; atMs: number; key: string } | null {
  let next: { channelId: string; atMs: number; key: string } | null = null;
  for (const [channelId, rows] of channels) {
    for (const row of rows) {
      if (row.phase !== "queued" || row.asleep === true || row.asleepAtMs === undefined) continue;
      const key = `${row.id}:${row.asleepAtMs}`;
      if (asked.has(key) || (next !== null && next.atMs <= row.asleepAtMs)) continue;
      next = { channelId, atMs: row.asleepAtMs, key };
    }
  }
  return next;
}

/**
 * 비서를 여는 자리. 열면 그 비서가 깨어나는 것만 있다. 닷츠와 그록봇은 서버가 깨우므로 없다.
 * 맥에 뮤즈 앱이 있으면 앱이 이 주소를 받는다고 앱이 선언해 두었고, 없으면 브라우저의 뮤즈다.
 * 단추는 멤버의 이름이 아니라 여는 것의 이름을 부른다(「뮤즈 열기」).
 */
const OPEN: Readonly<Record<string, AssistantOpen>> = { muse: { href: "https://agent.meta.ai/chat", nameKey: "hostedAgents.quickAdd.guideMuseName" } };
export interface AssistantOpen {
  href: string;
  nameKey: PlainMessageKey;
}

/** 이 사람에게 세울 여는 단추. 주인이 아니거나, 여는 주소를 모르는 비서면 없다. */
export const assistantOpen = (
  agent: { ownerHumanId?: string | null; product?: string } | null | undefined,
  viewerId: string | undefined
): AssistantOpen | null =>
  agent?.product !== undefined && typeof agent.ownerHumanId === "string" && viewerId !== undefined && uuidEq(agent.ownerHumanId, viewerId)
    ? (OPEN[agent.product] ?? null)
    : null;
