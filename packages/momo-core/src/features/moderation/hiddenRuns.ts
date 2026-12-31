import type { DeletedFoldFields } from "../timeline/deletedFold";
import type { HiddenMark, HiddenVerdict } from "./hidden";

// =============================================================================
// 이어진 가린 글을 하나로 겹친다 (ADR-0241 D5 「이어진 글」).
//
// 같은 표시로 **바로 이어진 것**은 쓴 사람이 달라도 하나다: 사람이 다르다고 끊으면 가린 글이 몇 사람의 것인지 보인다. 가리지 않은 글과
// 글이 아닌 줄(날짜 · 여기까지 읽음 · 복구)에서 끊는다. 펼친 것과 가린 것도 서로 다른 묶음이다.
//
// 가린 묶음은 **마지막 글의 자리** 하나로 남는다. 옛 글이 위에 더 붙어 묶음이 길어져도 그 자리의 열쇠가 그대로라 목록이 튀지 않는다. 겹쳐서
// 사라진 글의 번호는 `deletedFoldedIds`에 적는다: 지운 글 접기(`deletedFold.ts`)와 같은 약속이라, 인용을 눌러 갈 때 그 글을 대신해 서
// 있는 자리로 간다.
// =============================================================================

export interface HiddenRun {
  mark: HiddenMark;
  /** 이 묶음의 글 전부, 위에서 아래로. */
  ids: readonly string[];
  /** 같은 차례의 순번. 순번으로 찾아가는 길(`?seq=`)이 겹쳐진 글을 여기서 찾는다. */
  seqs: readonly number[];
  /** 눌러서 펼쳤다. 글마다 제 줄이 서고, 끝 줄에 「다시 가리기」가 있다. */
  open: boolean;
  /** 펼친 묶음의 끝 줄. */
  last: boolean;
}

export type HiddenRunFields = Pick<DeletedFoldFields, "deletedFoldedIds"> & { hidden?: HiddenRun };

/**
 * @param messageOf 글이 아닌 줄이면 `null`.
 * @param verdictOf 가릴지. 번호와 함께 그 글도 받는다(차단은 쓴 사람으로 정한다). `unknown`(목록을 아직 모름)은 부르는 쪽이 그리기 전에 거른다.
 * @param isOpen 이 방에서 펼친 글인가.
 */
export function foldHiddenRuns<T extends object, M extends { id: string; seq: number; authorMemberId?: string }>(
  items: readonly T[],
  messageOf: (item: T) => M | null,
  verdictOf: (messageId: string, message: M) => HiddenVerdict,
  isOpen: (messageId: string) => boolean
): (T & HiddenRunFields)[] {
  const out: (T & HiddenRunFields)[] = [];
  // 이어지고 있는 묶음이 시작한 `out`의 자리. 없으면 -1.
  let from = -1;
  for (const item of items) {
    const message = messageOf(item);
    const mark = message === null ? null : verdictOf(message.id, message);
    const run = from < 0 ? undefined : out[from].hidden;
    if (message === null || mark === null || mark === "unknown") {
      // 묶음은 앞뒤 글과 이어지지 않는다: 바로 다음 글이 제 이름과 얼굴을 다시 세운다.
      out.push(run !== undefined && message !== null ? { ...item, startsGroup: true } : item);
      from = -1;
      continue;
    }
    const open = isOpen(message.id);
    const joins = run !== undefined && run.mark === mark && run.open === open;
    const ids = joins ? [...run.ids, message.id] : [message.id];
    const seqs = joins ? [...run.seqs, message.seq] : [message.seq];
    const hidden = { mark, ids, seqs, open, last: open };
    if (!joins) {
      from = out.length;
      out.push({ ...item, startsGroup: true, hidden });
    } else if (open) {
      for (let i = from; i < out.length; i += 1) out[i] = { ...out[i], hidden: { ...hidden, last: false } };
      out.push({ ...item, hidden });
    } else {
      out[from] = { ...item, startsGroup: true, hidden, deletedFoldedIds: ids.slice(0, -1) };
    }
  }
  return out;
}
