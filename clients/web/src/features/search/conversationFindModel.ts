import type { Message } from "@momo/core/lib/api";

// =============================================================================
// 대화 · 스레드 안 찾기(⌘F)의 순수 규칙 (#6676). 폰의 대화 안 검색(`conversationSearchModel.ts`)과 같은 셈이다.
//
//   - 번호는 **가장 최근 결과가 1번**이다(서버가 최근 순으로 준다). 쪽을 더 불러와도 앞 번호가 밀리지 않는다.
//   - ↑ 는 더 오래된 결과(번호 +1), ↓ 는 더 최근 결과(번호 −1). 대화의 위쪽이 오래된 글이라는 방향과 같다.
//   - 분모는 서버 총수(`totalCount`)다. 총수를 주지 않는 옛 서버에서만 「1 / 20+」로 물러난다.
// =============================================================================

/** 옛 글을 거슬러 읽을 때 한 쪽의 줄 수(서버 상한). */
export const FIND_PAGE_LIMIT = 200;

/** 스레드 답글을 끝까지 읽을 때의 쪽 상한. 없는 끝을 찾아 한없이 걷지 않는다. */
export const FIND_THREAD_MAX_PAGES = 25;

/** `[시작, 끝)` 코드포인트 범위. 오름차순이고 겹치지 않는다. */
type MatchRange = readonly [number, number];

/** 접었을 때 글자 수가 달라지는 드문 문자(`İ`)는 그대로 둔다: 위치가 밀리면 엉뚱한 글자가 칠해진다. */
function foldChar(char: string): string {
  const lower = char.toLowerCase();
  return Array.from(lower).length === 1 ? lower : char;
}

/** `text` 안에서 `query`가 나오는 구간 전부. 서버(`ILIKE`)처럼 대소문자를 가리지 않는다. */
export function queryRanges(text: string, query: string): readonly MatchRange[] {
  const needle = Array.from(query.trim()).map(foldChar);
  const hay = Array.from(text).map(foldChar);
  const size = needle.length;
  if (size === 0) return [];
  const ranges: MatchRange[] = [];
  let from = 0;
  while (from + size <= hay.length) {
    if (needle.every((char, i) => hay[from + i] === char)) {
      ranges.push([from, from + size]);
      from += size;
    } else {
      from += 1;
    }
  }
  return ranges;
}

export interface HighlightPart {
  text: string;
  match: boolean;
}

/** 글을 보통 조각과 찾은 조각으로 자른다. 이어 붙이면 원문 그대로다. */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const ranges = queryRanges(text, query);
  if (ranges.length === 0) return [{ text, match: false }];
  const chars = Array.from(text);
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push({ text: chars.slice(cursor, start).join(""), match: false });
    parts.push({ text: chars.slice(start, end).join(""), match: true });
    cursor = end;
  }
  if (cursor < chars.length) parts.push({ text: chars.slice(cursor).join(""), match: false });
  return parts;
}

export interface FindPosition {
  /** 사람이 읽는 번호(1부터). */
  index: number;
  total: number;
  /** 총수를 모르고 뒤에 더 있을 때만 참(「1 / 20+」). */
  more: boolean;
}

/** 찾기 줄의 「n / 전체」. 고른 결과가 없으면 `null`. */
export function findPosition(
  selected: number,
  loaded: number,
  hasMore: boolean,
  totalCount: number | null
): FindPosition | null {
  if (selected < 0 || selected >= loaded) return null;
  if (totalCount !== null) {
    return { index: selected + 1, total: Math.max(totalCount, loaded), more: false };
  }
  return { index: selected + 1, total: loaded, more: hasMore };
}

/** 스레드의 글(`[루트, ...답글]`) 중 찾은 것을 **최근 순**으로. 지운 글은 뺀다. */
export function findThreadMatches(messages: readonly Message[], query: string): Message[] {
  return messages
    .filter(
      (message) =>
        message.state !== "deleted" && queryRanges(message.body ?? "", query).length > 0
    )
    .reverse();
}
