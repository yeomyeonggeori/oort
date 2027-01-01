import type { TypingItem } from "./useTypingTail";
import { bubbleLayout, type BubbleLayoutRow, type BubblePosition, type BubbleRow } from "@momo/core/features/timeline/bubbleLayout";
import { BIG_EMOJI_WEB_MAX_VERSION, isBigEmojiBody } from "@momo/core/features/timeline/bigEmoji";
import { echoAtMs, type TimelineItem } from "@momo/core/features/timeline/model";
import { rowPresentation } from "@momo/core/features/timeline/rowModel";
import type { AuthorKind } from "@momo/core/features/timeline/serverResultAuthor";
import { uuidEq, type Message } from "@momo/core/lib/api";
import type { HiddenRunFields } from "@momo/core/features/moderation/hiddenRuns";
import type { AttachmentBubble } from "./AttachmentList";
import { isRowlessSystemMessage } from "./systemLineRows";
import { isSignalMessage } from "@momo/core/features/timeline/signal";

// =============================================================================
// 웹 말풍선 꼴의 자리 판정을 행에 나눠 주는 곳 (ADR-0189 증보 8 D-2 · C-1b · C-2, 기본 배치).
//
// 코어 `bubbleLayout`에 **보이는 목록 전체**를 표시 순서대로 넘긴다. 구분 줄(날짜 · 안 읽음 · 복구 · 소개)은 건너뛰지 않고
// 이웃으로 넘기고, 시스템 줄 · 허들 기록은 `system`으로 따로 넘긴다. 보내는 중인 글은 서버 기준 시각(`echoAtMs`)이다.
// 결과는 목록의 열쇠(`item.key`)로 찾는다: 가상 목록의 첨자는 앞에 쌓인 줄 수만큼 밀려 있어서 쓰지 않는다.
// =============================================================================

export type BubbleCorner = "tl" | "tr" | "bl" | "br";

export interface BubbleView {
  side: "mine" | "other";
  /** 모양 묶음 안의 자리. 첫 · 홀로는 위 16, 가운데 · 마지막은 위 2(tokens.css `.bubble-row`). */
  shape: "single" | "first" | "middle" | "last";
  /** 보낸 쪽에서 맞닿아 작은 반경이 되는 모서리. */
  joins: readonly BubbleCorner[];
  content?: BubbleRow["content"];
  showTime: boolean;
  showName: boolean;
  /** 상대 사진의 한 변(코어 판정: 묶음 마지막 말풍선 36(폰 폭 28), 그 밖 0). */
  avatarSize: number;
  /** 바로 위가 말풍선이 아닌 줄(날짜 · 안 읽음 · 복구 · 시스템 · 소개)이거나 맨 위면 위 여백 0(시안 D-2 · D-3b). 코어는 이 값을 주지 않는다. */
  flush: boolean;
  /** 바로 위 글에 스레드 답글 줄이 달려 있다: 위 14(시안 D-3b). 코어는 이 값을 주지 않는다. */
  afterThread?: boolean;
  /** 바로 위 글에 반응 알약이 달려 있다: 위 14(알약 틈 끝에서, R-1 · R-5). 코어는 이 값을 주지 않는다. */
  afterReactions?: boolean;
}

/** 보낸 쪽 위 · 아래가 맞닿았는지로 모서리 묶음 안의 자리를 되찾는다(코어 `bubbleLayout`의 `cornerPosition`과 같은 규칙). */
const bubblePositionOf = (top: boolean, bottom: boolean): BubblePosition => (top ? (bottom ? "middle" : "last") : bottom ? "first" : "single");

/**
 * 첨부가 달린 글의 두 덩어리(A-1 ~ A-4): 글 말풍선(`textView` — 사진 없이, 첨부와 맞닿는 보낸 쪽 아래 모서리만 작게)과 그 아래 첨부.
 * `hasText`는 글 말풍선이 서는가다. 보내는 중 줄과 확정된 줄이 이 하나를 읽는다: 한쪽만 줄 꼴로 그리면 확정될 때 그림이 튄다(#8054).
 */
export function attachmentBlock(view: BubbleView, hasText: boolean): { textView: BubbleView; attachment: AttachmentBubble } {
  const [top, bottom] = view.side === "mine" ? (["tr", "br"] as const) : (["tl", "bl"] as const);
  return {
    textView: { ...view, avatarSize: 0, joins: [...view.joins.filter((corner) => corner !== bottom), bottom] },
    attachment: {
      mine: view.side === "mine",
      position: bubblePositionOf(view.joins.includes(top), view.joins.includes(bottom)),
      hasText,
    },
  };
}

type ListItem = (TimelineItem | TypingItem | { kind: "intro"; key: string }) & HiddenRunFields;

/** 겹쳐 둔 가린 글(ADR-0241 D5). 이웃의 이름 · 얼굴 · 시각은 여기서 끊기고, 간격은 말풍선과 같다. */
const isHazy = (item: ListItem | undefined): boolean => item?.hidden?.open === false;

/** 글의 배치: 말풍선이 기본이고 개인 설정 `appearance.bubble.layout`이 `"row"`(줄 보기)일 때만 줄 꼴이다(외양 v2, 폰 `bubble.ts`와 같은 값). */
export type MessageLayout = "bubble" | "row";
export const messageLayoutOf = (choice: { layout?: "row" } | undefined): MessageLayout => (choice?.layout === "row" ? "row" : "bubble");

export interface BubbleFacts {
  viewerMemberId: string;
  conversation: "dm" | "groupDm" | "channel";
  serverOffsetMs?: number;
  authorKindOf: (message: Message) => AuthorKind | null | undefined;
  hasReactions: (message: Message) => boolean;
  hasThreadRow: (message: Message) => boolean;
  /** 부른 글 아래 한 장(#8075)이 선 글. 답글 줄은 그 장 안에 있다. */
  hasCard?: (message: Message) => boolean;
}

function contentOf(message: Message, kind: AuthorKind | null | undefined): BubbleRow["content"] {
  const presentation = rowPresentation(message, kind);
  if (presentation.card !== null || presentation.artifact !== null) return "fullCard";
  if (message.replyToId === undefined && isBigEmojiBody(message.body, BIG_EMOJI_WEB_MAX_VERSION)) return "largeEmoji";
  return undefined;
}

function toLayoutRow(item: ListItem, facts: BubbleFacts): BubbleLayoutRow {
  if (item.kind === "intro") return { kind: "day" };
  if (item.kind === "typing") {
    return { kind: "message", authorMemberId: item.authorMemberId, createdAtMs: item.createdAtMs, startsGroup: item.startsGroup };
  }
  if (item.kind === "pending") {
    const { authorMemberId } = item.pending;
    return { kind: "pending", authorMemberId, createdAtMs: echoAtMs(item.pending, facts.serverOffsetMs), startsGroup: item.startsGroup };
  }
  if (item.kind !== "message") return { kind: item.kind };
  const { message } = item;
  if (isHazy(item)) return { kind: "system" };
  if (isRowlessSystemMessage(message)) return { kind: "system" };
  return {
    kind: "message",
    authorMemberId: message.authorMemberId,
    createdAtMs: message.createdAtMs,
    props: message.props,
    state: message.state,
    startsGroup: item.startsGroup,
    content: contentOf(message, facts.authorKindOf(message)),
    hasReactions: facts.hasReactions(message),
    hasThreadRow: facts.hasThreadRow(message) || facts.hasCard?.(message) === true,
  };
}

const isBubble = (row: BubbleLayoutRow | undefined): row is BubbleRow =>
  row !== undefined && (row.kind === "message" || row.kind === "pending");

/**
 * 같은 분이 넓은 카드로 끝나면 코어는 그 분의 시각을 어디에도 세우지 않는다(카드는 시각이 없고 카드 앞 말풍선은 분의 끝이 아니다).
 * 확정 시안에 그 자리가 없어 카드 앞 마지막 말풍선에 둔다(이슈 Acceptance).
 */
export function cardEndsMinute(rows: readonly BubbleLayoutRow[], index: number): boolean {
  for (let j = index + 1; ; j++) {
    const row = rows[j];
    if (!isBubble(row) || row.content !== "fullCard") return false;
    const next = rows[j + 1];
    if (!isBubble(next) || next.startsGroup !== false) return true;
  }
}

const cardAbove = (item: ListItem | undefined, facts: BubbleFacts) => item?.kind === "message" && facts.hasCard?.(item.message) === true;

export function bubbleViews(items: readonly ListItem[], facts: BubbleFacts): Map<string, BubbleView> {
  const rows = items.map((item) => toLayoutRow(item, facts));
  const layout = bubbleLayout({ rows, viewerMemberId: facts.viewerMemberId, conversation: facts.conversation, screen: "desktop" });
  const views = new Map<string, BubbleView>();
  const flushAt = (i: number) => !isBubble(rows[i - 1]) && !isHazy(items[i - 1]);
  layout.forEach((cell, i) => {
    const row = rows[i];
    if (isHazy(items[i])) {
      views.set(items[i].key, { side: "other", shape: "single", joins: [], showTime: false, showName: false, avatarSize: 28, flush: flushAt(i) });
      return;
    }
    if (cell === null || !isBubble(row)) return;
    const radius = Math.max(cell.corners.topLeft, cell.corners.topRight, cell.corners.bottomLeft, cell.corners.bottomRight);
    const small = { tl: cell.corners.topLeft, tr: cell.corners.topRight, bl: cell.corners.bottomLeft, br: cell.corners.bottomRight };
    views.set(items[i].key, {
      side:
        !isSignalMessage({ props: row.props, state: row.state }) &&
        uuidEq(row.authorMemberId, facts.viewerMemberId)
          ? "mine"
          : "other",
      shape: cell.shapePosition,
      joins: (Object.keys(small) as BubbleCorner[]).filter((corner) => small[corner] < radius),
      content: row.content,
      showTime: cell.showTime || (row.content !== "fullCard" && cardEndsMinute(rows, i)),
      // 펼친 가린 글은 1:1에서도 이름을 세운다: 「신고한 글」 표시가 설 자리가 이름 옆이다.
      showName: cell.showName || (items[i].hidden !== undefined && row.startsGroup === true),
      avatarSize: items[i].kind === "typing" && !row.authorMemberId ? 0 : cell.avatarSize,
      flush: flushAt(i),
      // 장 아래에서는 이어지는 말풍선의 좁은 간격(2)만 답글 줄의 간격으로 연다. 묶음이 바뀌는 간격은 그대로라 장이 서고 답이 달려도 같다.
      afterThread:
        rows[i - 1]?.kind === "message" &&
        (rows[i - 1] as BubbleRow).hasThreadRow === true &&
        (!cardAbove(items[i - 1], facts) || cell.shapePosition === "middle" || cell.shapePosition === "last"),
      afterReactions: rows[i - 1]?.kind === "message" && (rows[i - 1] as BubbleRow).hasReactions === true,
    });
  });
  return views;
}
