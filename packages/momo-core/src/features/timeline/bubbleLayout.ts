import { DEFAULT_BUBBLE_RADIUS } from "../../design/bubble";
import { uuidEq } from "../../lib/api";
import { dayKey, startsAuthorGroup, type GroupingRow } from "./model";
import { signalGroupingKey } from "./signal";

export type BubbleRow = GroupingRow & {
  kind: "message" | "pending";
  /** buildTimelineItems가 에코 시각까지 반영한 같은 분 판정이 있으면 그대로 쓴다. */
  startsGroup?: boolean;
  content?: "fullCard" | "codeBlock" | "table" | "largeEmoji";
  hasReactions?: boolean;
  hasThreadRow?: boolean;
};

export type BubbleLayoutRow = BubbleRow | { kind: "day" | "unread" | "recovery" | "system" | "working" };
export type BubblePosition = "single" | "first" | "middle" | "last";

/** 말풍선 옆 사진의 한 변. 웹 · 데스크탑 36, 폰 28 (ADR-0189 증보 8 D-2 · 증보 10). 웹 CSS의 짝은 `--spacing-bubble-avatar`다. */
export const BUBBLE_AVATAR_SIZE = { desktop: 36, phone: 28 } as const;

export function bubbleCorners(mine: boolean, top: boolean, bottom: boolean, radius: number = DEFAULT_BUBBLE_RADIUS) {
  const small = Math.min(4, radius);
  return {
    topLeft: !mine && top ? small : radius,
    topRight: mine && top ? small : radius,
    bottomLeft: !mine && bottom ? small : radius,
    bottomRight: mine && bottom ? small : radius,
  };
}

function position(above: boolean, below: boolean): BubblePosition {
  if (above) return below ? "middle" : "last";
  return below ? "first" : "single";
}

function sameShape(a: BubbleRow, b: BubbleRow): boolean {
  // 보내는 중인 글은 언제나 앞 글보다 뒤다. 그 시각은 어림이라 조금 앞설 수 있다: 연달아 둘을 보내면 첫 글이 확정되는 순간 둘째의 어림 시각이 첫 글의
  // 서버 시각보다 앞서서, 둘째가 확정될 때까지 묶음에서 떨어졌다 붙었다(14px, #5641).
  const later = b.createdAtMs - a.createdAtMs;
  const elapsed = b.kind === "pending" ? Math.abs(later) : later;
  if (signalGroupingKey(a) !== signalGroupingKey(b)) return false;
  return elapsed >= 0 && elapsed < 3 * 60_000 &&
    uuidEq(a.authorMemberId, b.authorMemberId) && dayKey(a.createdAtMs) === dayKey(b.createdAtMs);
}

// C-1b, R-5a. 카드 등은 양쪽 경계, 반응과 답글 줄은 아래 경계만 끊는다.
function joinsCorners(a: BubbleRow, b: BubbleRow): boolean {
  return !a.content && !b.content && !a.hasReactions && !a.hasThreadRow;
}

/**
 * ADR-0189 증보 8. 가상화로 자르기 전 표시 순서대로 묶음 전체와 구분 줄을 넘긴다.
 * 에코는 서버 기준 시각, hasThreadRow는 실제 답글 줄에만 쓴다. 넓은 카드만 fullCard다.
 * 결과는 입력과 같은 인덱스이며 구분 줄은 null이다. 넓은 카드는 모양 묶음에 남지만
 * 이름과 사진은 그 묶음에서 넓은 카드를 뺀 첫 줄과 마지막 줄에만 놓는다.
 */
export function bubbleLayout({
  rows, viewerMemberId, conversation, screen, radius = DEFAULT_BUBBLE_RADIUS,
}: {
  rows: readonly BubbleLayoutRow[];
  viewerMemberId: string;
  conversation: "dm" | "groupDm" | "channel";
  screen: "phone" | "desktop";
  radius?: number;
}) {
  const messages = rows.map(row => row.kind === "message" || row.kind === "pending" ? row : null);
  let end = -1;
  let firstBubble = -1;
  let lastBubble = -1;
  return messages.map((current, i) => {
    if (!current) return null;
    const above = i <= end;
    // 묶음 첫 줄에서만 끝까지 훑는다. 카드만 있으면 두 자리 모두 비운다.
    if (!above) {
      firstBubble = lastBubble = -1;
      let row = current;
      for (end = i; ; end++) {
        if (row.content !== "fullCard") {
          if (firstBubble === -1) firstBubble = end;
          lastBubble = end;
        }
        const following = messages[end + 1];
        if (!following || !sameShape(row, following)) break;
        row = following;
      }
    }
    const previous = above ? messages[i - 1] : null;
    const next = i < end ? messages[i + 1] : null;
    const top = !!previous && joinsCorners(previous, current);
    const bottom = !!next && joinsCorners(current, next);
    const isSignal = signalGroupingKey(current) !== null;
    const mine = !isSignal && uuidEq(current.authorMemberId, viewerMemberId);
    const identity = !mine && (screen === "desktop" || conversation !== "dm");
    return {
      shapePosition: position(above, !!next),
      cornerPosition: position(top, bottom),
      corners: bubbleCorners(mine, top, bottom, radius),
      showTime: current.content !== "fullCard" &&
        (!next || (next.startsGroup ?? startsAuthorGroup(current, next))),
      showName: identity && i === firstBubble && conversation !== "dm",
      avatarSize: identity && i === lastBubble ? BUBBLE_AVATAR_SIZE[screen] : 0,
    };
  });
}
