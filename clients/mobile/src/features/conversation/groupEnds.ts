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

export type WithGroupEnd<T> = T & {endsGroup?: boolean};

/** 항목 → (그때의 `endsGroup`, 만든 객체). 원래 항목이 버려지면 함께 버려진다. */
export type GroupEndCache = WeakMap<object, {ends: boolean; out: object}>;

export function withGroupEnds<T extends EndCandidate>(items: readonly T[], cache: GroupEndCache): WithGroupEnd<T>[] {
  // 다음으로 보이는 항목(대기 서버 사본은 건너뛴다).
  const out: WithGroupEnd<T>[] = new Array(items.length);
  let next: T | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (isStandbyItem(item) || (item.kind !== 'message' && item.kind !== 'pending')) {
      out[i] = item;
      if (!isStandbyItem(item)) next = item;
      continue;
    }
    const ends = next === undefined || !opensNothing(next);
    const hit = cache.get(item);
    if (hit !== undefined && hit.ends === ends) {
      out[i] = hit.out as WithGroupEnd<T>;
    } else {
      const made = {...item, endsGroup: ends};
      cache.set(item, {ends, out: made});
      out[i] = made;
    }
    next = item;
  }
  return out;
}
