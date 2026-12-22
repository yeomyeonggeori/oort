import type { SearchPhase } from "@momo/core/features/search/searchModel";
import type { FindPosition } from "./conversationFindModel";
import type { FindHighlight } from "./findHighlight";

/**
 * 찾기 줄 아래에 한 줄로 서는 사정.
 *   - `error`      찾지 못했다(다시 시도할 수 있다)
 *   - `refused`    읽을 수 없는 대화라고 서버가 답했다(다시 시도해도 같다)
 *   - `seekFailed` 찾은 옛 글까지 불러오지 못했다
 *   - `notInList`  찾은 글이 이 목록에 서지 않는다(스레드 답글 · 그새 지워진 글)
 */
export type FindTrouble = "error" | "refused" | "seekFailed" | "notInList";

/** 찾기 줄(`ConversationFindBar`)이 그리는 것 전부. 대화와 스레드가 같은 모양을 낸다. */
export interface FindController {
  isOpen: boolean;
  open: () => void;
  close: () => void;
  /** 열거나 ⌘F를 다시 누를 때마다 오른다: 입력 칸에 캐럿을 놓고 친 말을 고른다. */
  focusNonce: number;
  query: string;
  setQuery: (next: string) => void;
  phase: SearchPhase;
  position: FindPosition | null;
  highlight: FindHighlight | null;
  canOlder: boolean;
  canNewer: boolean;
  older: () => void;
  newer: () => void;
  /** 다음 쪽 · 옛 글을 불러오는 중. */
  moving: boolean;
  trouble: FindTrouble | null;
  retry: () => void;
}
