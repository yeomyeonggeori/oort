import type {bubbleLayout, BubbleLayoutRow} from '@momo/core/features/timeline/bubbleLayout';
import {uuidEq, type Message} from '@momo/core/lib/api';
import {isSignalMessage} from '@momo/core/features/timeline/signal';
import {hasRenderableBody} from '@momo/core/features/timeline/bodySlot';
import {isPlainText, parseMarkdown} from '@momo/core/features/timeline/markdown';
import {rowPresentation} from '@momo/core/features/timeline/rowModel';
import type {AuthorKind} from '@momo/core/features/timeline/serverResultAuthor';
import {isStandbyItem} from './sendArrival';
import {isSystemLineMessage} from './systemLineRows';

// =============================================================================
// 묶음의 마지막 줄 (#6187, 시안 6 B1 · ③-덧 — owner 2026-11-30 확정).
//
// 내 글은 묶음(같은 사람 · 같은 분 — 코어 `startsAuthorGroup`)의 **마지막 줄에만** 시각이 선다. 한 행은 그것을 혼자 모른다: 다음 행이 같은
// 묶음을 잇는지가 답이다. 그래서 목록이 그리는 배열을 한 번 걸으며 각 메시지 · 메아리 행에 `endsGroup` 을 붙인다.
//
// 「다음 행이 묶음을 잇는다」 = 바로 다음 항목이 메시지 · 메아리이고, 묶음을 새로 열지 않고(`startsGroup` 거짓), 시스템 줄이 아니다. 날짜 · 안 읽음 ·
// 복구 구분선, 「작업 중」 자리표시, 시스템 줄은 묶음을 끊는다. 눈에 안 보이게 미리 마운트한 서버 사본(`standby` — 스트림 맨 끝, 높이 0)은
// 건너뛴다: 그것이 「마지막」을 가져가면 남아 있는 메아리의 시각이 사라진다.
//
// 코어 `buildTimelineItems` 가 아니라 여기서 하는 까닭: 웹은 같은 함수를 쓰고 줄 배치라 이 값을 읽지 않는다.
//
// **동일성을 지킨다.** `FlatList` 의 셀은 항목의 동일성이 같으면 다시 그리지 않는다. 그래서 값이 그대로인 항목은 지난번에 만든 그 객체를
// 돌려준다 — 넷째 글이 붙으면 다시 그려지는 행은 셋째(시각을 내려놓는 줄)와 넷째뿐이다.
// =============================================================================

type EndCandidate = {kind: string; startsGroup?: boolean; message?: unknown};

function opensNothing(item: EndCandidate): boolean {
  if (item.kind !== 'message' && item.kind !== 'pending') return false;
  if (item.startsGroup) return false;
  if (item.kind === 'message' && isSystemLineMessage(item.message as never)) return false;
  return true;
}

// =============================================================================
// 남의 글의 시각이 서는 줄 (#6188, 시안 6 B1 · 덧물음 ㄱ · ㄴ — owner 2026-11-30 확정).
//
// 남의 글도 시각은 묶음마다 한 번이고 말풍선 옆에 선다. 다만 서는 줄은 「묶음의 마지막 줄」이 아니라 **묶음에서 덩어리(말풍선 · 사진 · 영상 ·
// 파일 · 링크 카드 · 큰 이모티콘)를 가진 맨 아래 줄**이다(`'chunk'`) — 말풍선과 카드가 같은 분에 오면 시각은 말풍선 옆에 한 번 선다.
// 덩어리가 하나도 없는 묶음(카드 · 코드 블록 · 표만, 지워진 글, 「내용 없는 메시지」)은 머리 줄의 이름 줄 오른쪽 끝에 선다(`'head'`).
// 내 글은 이 값을 읽지 않는다(`endsGroup` — #6187).
//
// 덩어리 판정(`holdsSideChunk`)은 메시지와 「이 줄이 인용을 그리는가」만 본다: 링크 카드는 본문에 링크가 있어야 오므로 그 줄에는 언제나 말풍선이
// 있고, 카드가 늦게 와도 시각은 같은 줄 안에서만 옮겨 간다. 인용 머리가 **단독 말풍선**으로 서는 줄(카드 · 첨부만 보낸 답장, 코드 블록이 먼저인
// 답장 — `standaloneQuoteHead`)은 그 머리가 덩어리다(#6188 수리 1). 인용을 그리는지(바로 위 줄과 겹치는 에이전트 인용은 안 그린다 —
// `isQuoteRedundant`)는 목록이 행과 같은 판정으로 넘긴다(`Timeline` 의 `quoteFor`).
// =============================================================================

/** 남의 글 줄에서 시각이 서는 자리 — 덩어리 옆, 또는 이름 줄 오른쪽 끝. 없으면 그 줄에는 시각이 없다. */
export type SideTimeSpot = 'chunk' | 'head';

/** 본문이 말풍선으로 그려지는가 — 코드 블록만 든 본문은 말풍선이 없다(`MessageBody` 가 코드 블록을 말풍선 밖에 둔다). */
export function bodyHasBubble(body: string): boolean {
  if (!hasRenderableBody(body)) return false;
  if (isPlainText(body)) return true;
  return parseMarkdown(body).some(block => block.kind !== 'code');
}

/**
 * 인용 머리가 **단독 말풍선**으로 서는 자리(#5381 · #6188 수리 1). 행(`MessageRow`)이 머리를 그릴지 · 시각을 어디에 붙일지, 목록이 그 줄을 덩어리로
 * 셀지를 모두 이 함수로 정한다.
 * - `'row'`: 본문이 그려지지 않는 줄(카드 · 첨부만 보낸 답장) — 행이 본문 자리 위에 머리를 세운다.
 * - `'body'`: 첫 블록이 코드 블록인 본문 — 앉을 첫 말풍선이 없어 `MessageBody` 가 머리를 먼저 세운다.
 * - `null`: 인용을 그리지 않거나(없음 · 지워진 글 · 걸러진 인용) 머리가 첫 말풍선 안 윗칸이다.
 */
export type StandaloneQuoteHead = 'row' | 'body' | null;

export function standaloneQuoteHead(
  message: Message,
  authorKind: AuthorKind | undefined,
  quoteDrawn: boolean,
): StandaloneQuoteHead {
  if (!quoteDrawn || message.state === 'deleted') return null;
  const body = message.body ?? '';
  if (!(rowPresentation(message, authorKind).keepsBody && hasRenderableBody(body))) return 'row';
  if (isPlainText(body)) return null;
  return parseMarkdown(body)[0]?.kind === 'code' ? 'body' : null;
}

/** 이 메시지의 줄이 시각을 옆에 세울 덩어리를 갖는가. 행(`MessageRow`)과 목록이 같은 함수를 쓴다. 단독으로 선 인용 머리도 덩어리다. */
export function holdsSideChunk(message: Message, authorKind: AuthorKind | undefined, quoteDrawn = false): boolean {
  if (message.state === 'deleted') return false;
  if ((message.attachments?.length ?? 0) > 0) return true;
  if (standaloneQuoteHead(message, authorKind, quoteDrawn) !== null) return true;
  if (!rowPresentation(message, authorKind).keepsBody) return false;
  return bodyHasBubble(message.body ?? '');
}

// =============================================================================
// 내 글의 시각이 서는 덩어리 (#6365, 시안 6 B4 확정): 시각은 맨 아래 덩어리의 왼쪽 아래 칸에 둔다.
// 남의 글의 `otherHost` 의 거울이다. 위에서 아래로 링크 카드 → 첨부 → 본문 말풍선(큰 이모티콘 포함) → 단독으로 선 인용 머리 차례로 맨 아래 것을 고른다.
// 고른 덩어리가 없으면(코드 블록만 · 카드 · 지워진 글 · 「내용 없는 메시지」) `null` — 시각은 예전처럼 본문 아래 오른쪽 한 줄이다.
// 서버 사본(`MessageRow`)과 메아리(`PendingRow`)가 같은 함수를 써서, 보내는 중인 글이 서버 사본으로 바뀔 때 시각이 덩어리를 옮기지 않는다.
// =============================================================================
export type MineTimeHost = 'unfurl' | 'attachments' | 'body' | 'quote' | null;

export function mineTimeHost(facts: {
  /** 지워진 글은 묘비만 그리므로 시각이 서는 덩어리가 없다(남의 글 `holdsSideChunk` 와 같은 거름). */
  deleted: boolean;
  unfurl: boolean;
  attachments: boolean;
  /** 본문이 말풍선(또는 큰 이모티콘)으로 그려지는가 — 코드 블록만 든 본문은 아니다. */
  bubbleBody: boolean;
  /** 인용 머리가 본문 없이 단독 말풍선으로 서는가. */
  quoteRow: boolean;
}): MineTimeHost {
  if (facts.deleted) return null;
  if (facts.unfurl) return 'unfurl';
  if (facts.attachments) return 'attachments';
  if (facts.bubbleBody) return 'body';
  if (facts.quoteRow) return 'quote';
  return null;
}

export type PhoneShape = Pick<NonNullable<ReturnType<typeof bubbleLayout>[number]>, 'corners' | 'cornerPosition' | 'shapePosition' | 'showName' | 'avatarSize'> & {
  conversation: Parameters<typeof bubbleLayout>[0]['conversation'];
  mine: boolean;
};

export function samePhoneShape(left?: PhoneShape, right?: PhoneShape): boolean {
  if (left === right) return true;
  if (!left || !right || left.shapePosition !== right.shapePosition || left.cornerPosition !== right.cornerPosition) return false;
  if (left.conversation !== right.conversation || left.mine !== right.mine ||
    left.showName !== right.showName || left.avatarSize !== right.avatarSize) return false;
  const a = left.corners;
  const b = right.corners;
  return a.topLeft === b.topLeft && a.topRight === b.topRight &&
    a.bottomLeft === b.bottomLeft && a.bottomRight === b.bottomRight;
}

export type WithGroupEnd<T> = T & {shape?: PhoneShape; endsGroup?: boolean; sideTime?: SideTimeSpot | null};

/** 항목 → (그때의 `endsGroup` · `sideTime`, 만든 객체). 원래 항목이 버려지면 함께 버려진다. */
export type GroupEndCache = WeakMap<object, {shape?: PhoneShape; ends: boolean; at: SideTimeSpot | null; out: object}>;

export function withGroupEnds<T extends EndCandidate>(
  items: readonly T[],
  cache: GroupEndCache,
  /** 남의 글의 시각 줄(#6188). 안 주면 `sideTime` 을 붙이지 않는다. */
  chunkOf?: (message: Message) => boolean,
  layout?: {rows: BubbleLayoutRow[]; shapes: ReturnType<typeof bubbleLayout>; conversation: PhoneShape['conversation']; myMemberId: string},
): WithGroupEnd<T>[] {
  // 다음으로 보이는 항목(대기 서버 사본은 건너뛴다).
  const out: WithGroupEnd<T>[] = new Array(items.length);
  let next: T | undefined;
  let visible = layout?.rows.length ?? 0;
  let trailingCard = false;
  // 지금 걷는 묶음에서 이 줄보다 아래 줄이 이미 덩어리를 가졌는가(아래에서 위로 걷는다).
  let chunkBelow = false;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    const standby = isStandbyItem(item);
    if (!standby) visible -= 1;
    if (standby || (item.kind !== 'message' && item.kind !== 'pending')) {
      out[i] = item;
      if (!standby) next = item;
      continue;
    }
    const core = layout?.shapes[visible];
    const row = layout?.rows[visible];
    const shape = layout && core && row && 'authorMemberId' in row
      ? {
          ...core,
          conversation: layout.conversation,
          mine:
            !isSignalMessage({props: row.props, state: row.state}) &&
            uuidEq(row.authorMemberId, layout.myMemberId),
        }
      : undefined;
    const ends = next === undefined || !opensNothing(next);
    let at: SideTimeSpot | null = null;
    if (chunkOf !== undefined) {
      if (ends) chunkBelow = false;
      if (item.kind === 'message' && !chunkBelow && chunkOf(item.message as Message)) {
        at = 'chunk';
        chunkBelow = true;
      } else if (item.startsGroup && !chunkBelow) {
        at = 'head';
      }
    }
    // 같은 분 끝의 넓은 카드들은 시각을 앞 말풍선에 넘긴다. 카드뿐이면 머리 줄에 남긴다.
    const fullCard = row?.kind === 'message' && row.content === 'fullCard';
    if (ends) trailingCard = fullCard;
    const hit = cache.get(item);
    // 인용 머리가 따로 선 카드라면 그 머리가 마지막 말풍선이다.
    const showTime = fullCard
      ? trailingCard && (at === 'chunk' || !!item.startsGroup)
      : trailingCard || (shape?.showTime ?? ends);
    if (!fullCard || at === 'chunk') trailingCard = false;
    if (hit !== undefined && samePhoneShape(hit.shape, shape) && hit.ends === showTime && hit.at === at) {
      out[i] = hit.out as WithGroupEnd<T>;
    } else {
      const made = {...item, shape, endsGroup: showTime, ...(chunkOf && {sideTime: at})};
      cache.set(item, {shape, ends: showTime, at, out: made});
      out[i] = made;
    }
    next = item;
  }
  return out;
}
