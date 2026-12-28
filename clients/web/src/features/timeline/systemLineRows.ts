import type { TimelineItem } from "@momo/core/features/timeline/model";
import { parseChannelAutomationNotice } from "@momo/core/features/timeline/channelAutomationNotice";
import { isSystemLine } from "@momo/core/features/timeline/systemLine";
import { huddleRecordOf } from "@momo/core/features/huddles/huddleModel";
import { hostedSeatRequestCard } from "@momo/core/features/hostedAgents/seatRequestCard";
import { isAgentCallMessage } from "@momo/core/features/timeline/agentCall";
import type { Message } from "@momo/core/lib/api";

// =============================================================================
// 웹 대화가 **시스템 줄로 그리는 행**의 판정과 그 둘레의 묶음 규칙 (#5079, 폰 #5067의 짝).
//
// 판정은 코어(`isSystemLine`, #8126)가 든다 — 폰과 웹이 같은 함수를 쓴다. 이 파일은 웹이 그 위에 얹는 **다음 행의 묶음**을 든다.
// =============================================================================

/**
 * 말풍선 대신 가운데의 시스템 줄(`SystemLine`)로 그릴 행인가.
 *
 * 허들 기록 글도 줄이다(#2766): 이 화면이 아는 payload(`huddleRecordOf`)는 타임라인이 카드 · 한 줄(`HuddleRecordRow`)로 먼저 가져가고, 여기에 남는
 * 것 — 모르는 `v` · 어긋난 모양 · 카드를 못 그리는 맥락(받은 편지함 창) — 은 서버가 쓴 평문 본문 그대로의 시스템 줄로 떨어진다(D-H5).
 */
export const isSystemLineMessage = isSystemLine;

/** 이 행은 말풍선이 아니라 줄 · 카드로 그려진다(작성자 묶음을 끊는 행). */
export function isRowlessSystemMessage(
  message: Pick<Message, "type" | "props" | "body" | "state"> &
    Partial<Pick<Message, "id" | "seq" | "authorMemberId">>
): boolean {
  return (
    isSystemLineMessage(message) || isAgentCallMessage(message) || huddleRecordOf(message) !== null || hostedSeatRequestCard(message) !== null
  );
}

/** 시스템 줄의 바로 위 · 아래도 시스템 줄인가. */
export interface SystemLineBeside {
  above: boolean;
  below: boolean;
}
export const ALONE: SystemLineBeside = { above: false, below: false };

/** 이어 선 시스템 줄들의 이웃(목록의 열쇠로). 혼자 선 줄은 넣지 않는다. */
export function systemLinesBeside(items: readonly { kind: string; key: string; message?: Message; hidden?: { open: boolean } }[]): ReadonlyMap<string, SystemLineBeside> {
  const isLine = items.map(({ message, hidden }) => message !== undefined && hidden?.open !== false && (isSystemLineMessage(message) || isAgentCallMessage(message)));
  const beside = new Map<string, SystemLineBeside>();
  items.forEach(({ key }, i) => {
    const above = isLine[i - 1] === true;
    const below = isLine[i + 1] === true;
    if (isLine[i] && (above || below)) beside.set(key, { above, below });
  });
  return beside;
}

/**
 * 다시 읽거나 재연결 합치기 때 같은 비공개 알림 · 신호 설정 변경 서버 안내가
 * 타임라인에 두 번 서지 않도록 `dedupeKey` 기준 1줄만 남긴다 (#7471).
 */
export function dedupeChannelNoticeTimelineItems<T extends TimelineItem>(items: T[]): T[] {
  const seen = new Set<string>();
  let changed = false;
  const out: T[] = [];
  for (const item of items) {
    if (item.kind === "message") {
      const notice = parseChannelAutomationNotice(item.message);
      if (notice !== null) {
        if (seen.has(notice.dedupeKey)) {
          changed = true;
          continue;
        }
        seen.add(notice.dedupeKey);
      }
    }
    out.push(item);
  }
  return changed ? out : items;
}

/**
 * 시스템 줄 **바로 다음 행은 새 묶음으로 시작한다**.
 *
 * 줄의 작성자는 멈춘 사람이라서, 코어의 저자 묶음 판정은 그 줄을 「그 사람의 직전 글」로 본다. 멈춘 사람이 곧바로(5분 안에)
 * 새 글을 쓰면 그 글이 이어지는 행이 되어 이름 머리(아바타·이름)가 걷히는데, 위에는 가운데의 시스템 줄이 있다 — 누구의
 * 글인지 읽을 근거가 없는 행이 된다(코어 `buildTimelineItems`의 구분선 규칙이 막으려던 같은 일). 중단 줄은 구분선처럼
 * 묶음을 끊는다. 대기 행(`pending`)도 같다: 확정 전후로 이름 머리가 깜빡이지 않도록 같은 규칙을 받는다.
 *
 * 코어 `buildTimelineItems`를 고치지 않는 이유: 그 스트림은 폰 대화와 읽음 계산(`readState`)도 쓰고, 이 줄을 시스템 줄로
 * 그릴지는 표면이 정하는 일이라 묶음 규칙도 표면 쪽에 둔다. 날짜·안 읽음·복구 구분선은 이미 스스로 다음 행의 묶음을
 * 끊으므로 여기서 건드리지 않는다. 바꿀 것이 없으면 입력 배열을 그대로 돌려준다(호출자의 memo 를 지킨다).
 *
 * 제네릭인 이유: 목록은 삭제 접기(`foldDeletedRuns`)가 얹은 필드를 든 채로 이 규칙을 받는다. 행을 새 객체로 바꿀 때 그 필드를
 * 잃지 않는다(펼쳐서 `startsGroup` 만 덮는다).
 */
export function startGroupAfterSystemLine<T extends TimelineItem>(items: T[]): T[] {
  let afterSystemLine = false;
  let changed = false;
  const next = items.map((item): T => {
    if (item.kind !== "message" && item.kind !== "pending") return item;
    const needsStart = afterSystemLine && !item.startsGroup;
    afterSystemLine =
      item.kind === "message" && isRowlessSystemMessage(item.message);
    if (!needsStart) return item;
    changed = true;
    return { ...item, startsGroup: true };
  });
  return changed ? next : items;
}
