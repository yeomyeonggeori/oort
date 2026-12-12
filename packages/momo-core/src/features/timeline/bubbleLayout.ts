import { DEFAULT_BUBBLE_RADIUS } from "../../design/bubble";
import { uuidEq } from "../../lib/api";
import { dayKey, startsAuthorGroup, type GroupingRow } from "./model";

// ADR-0189 증보 8. 화면에 보이는 바로 앞뒤 줄을 넘긴다. 에코 시각은 서버 기준으로 맞춘다.
export type BubbleRow = GroupingRow & {
  kind: "message" | "pending";
  /** buildTimelineItems가 에코 시각까지 반영한 같은 분 판정이 있으면 그대로 쓴다. */
  startsGroup?: boolean;
  content?: "fullCard" | "codeBlock" | "table" | "largeEmoji";
  hasReactions?: boolean;
  hasThreadRow?: boolean;
};

type Neighbor = BubbleRow | { kind: "day" | "unread" | "recovery" | "system" | "working" };
type BubblePosition = "single" | "first" | "middle" | "last";

function position(above: boolean, below: boolean): BubblePosition {
  if (above) return below ? "middle" : "last";
  return below ? "first" : "single";
}

function sameShape(a: BubbleRow, b: BubbleRow): boolean {
  const elapsed = b.createdAtMs - a.createdAtMs;
  return elapsed >= 0 && elapsed < 3 * 60_000 &&
    uuidEq(a.authorMemberId, b.authorMemberId) && dayKey(a.createdAtMs) === dayKey(b.createdAtMs);
}

// C-1b, R-5a. 카드 등은 양쪽 경계, 반응과 답글 줄은 아래 경계만 끊는다.
function joinsCorners(a: BubbleRow, b: BubbleRow): boolean {
  return !a.content && !b.content && !a.hasReactions && !a.hasThreadRow;
}

export function bubbleLayout({
  previous, current, next, mine, conversation, screen, radius = DEFAULT_BUBBLE_RADIUS,
}: {
  previous?: Neighbor;
  current: BubbleRow;
  next?: Neighbor;
  mine: boolean;
  conversation: "dm" | "groupDm" | "channel";
  screen: "phone" | "desktop";
  radius?: number;
}) {
  const above = (previous?.kind === "message" || previous?.kind === "pending") &&
    sameShape(previous, current);
  const below = (next?.kind === "message" || next?.kind === "pending") &&
    sameShape(current, next);
  const top = above && joinsCorners(previous, current);
  const bottom = below && joinsCorners(current, next);
  const small = Math.min(4, radius);
  const identity = !mine && (screen === "desktop" || conversation !== "dm");
  return {
    shapePosition: position(above, below),
    cornerPosition: position(top, bottom),
    corners: {
      topLeft: !mine && top ? small : radius,
      topRight: mine && top ? small : radius,
      bottomLeft: !mine && bottom ? small : radius,
      bottomRight: mine && bottom ? small : radius,
    },
    showTime: !below || (next.startsGroup ?? startsAuthorGroup(current, next)),
    showName: identity && !above && (screen === "phone" || conversation === "channel"),
    avatarSize: identity && !below ? 28 : 0,
  };
}
