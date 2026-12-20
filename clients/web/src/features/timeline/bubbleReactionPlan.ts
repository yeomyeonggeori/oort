import { reactionLayout } from "@momo/core/features/timeline/reactionLayout";

// =============================================================================
// 웹 말풍선 꼴의 반응 알약 줄 (ADR-0189 증보 8 R-1 · R-5 ~ R-7, #6974).
//
// 자리 계산은 코어 `reactionLayout`(데스크탑: 세 줄까지 줄바꿈, 넘치면 「+N」)이 한다. 여기서는 그 결과를 칸(반응 · 더 보기 · 접기)으로
// 나누고, 화면이 쓸 세 값(보낸 쪽 말풍선 끝 → 첫 면 · 말풍선 아래 끝 → 알약 틈 끝 · 시각을 올릴지)을 낸다. 줄마다의 알약은
// 같은 끝에서 시작하므로(코어가 모든 줄에 같은 거리를 준다) 화면은 줄 안을 flex로 놓는다.
// =============================================================================

/** 면 둘레 틈(코어 `reactionLayout`과 같은 값). */
const RIM = 2;
/** 알약 틈 끝에서 다음 글까지(R-1 · R-5). 코어 `nextGap`이 이 값을 더해 준다. */
const NEXT = 14;

export type PillSlot = { kind: "reaction"; index: number } | { kind: "more" | "collapse" };

export interface BubbleReactionPlan {
  rows: PillSlot[][];
  /** 「+N」의 N. */
  hidden: number;
  /** 보낸 쪽 말풍선 끝에서 첫 면까지(px). 받은 글은 왼쪽 끝, 내 글은 오른쪽 끝 기준이다. */
  edge: number;
  /** 이모지만 있는 글에서 말풍선 안에 들면 가운데(R-6). */
  center: boolean;
  /** 말풍선 아래 끝에서 마지막 줄의 틈 끝까지(px). 줄이 이만큼 자리를 잡는다. */
  hang: number;
  /** R-6 ③: 알약 줄이 말풍선보다 넓어 시각 · 보내기 표시를 10 올린다. */
  lift: boolean;
}

export function bubbleReactionPlan({ bubbleWidth, faceWidths, mine, emojiOnly, expanded, controlFaceWidth }: {
  bubbleWidth: number;
  faceWidths: readonly number[];
  mine: boolean;
  emojiOnly: boolean;
  expanded: boolean;
  /** 「+N」 · 「접기」의 잰 면 폭. 없으면 코어 기본(31). */
  controlFaceWidth?: number;
}): BubbleReactionPlan {
  // 알약 줄에는 더하기 단추가 없다(시안 R-1 · R-4: 반응을 더하는 길은 올렸을 때의 막대 · 길게 누름 시트). 더하기 칸을 넣으면 한 글자
  // 말풍선에서 R-6 ①②가 ③으로 바뀐다.
  const layout = reactionLayout({ bubbleWidth, faceWidths, mine, emojiOnly, expanded, screen: "desktop", controlFaceWidth });
  let next = 0;
  const rows = layout.rows.map((row) =>
    row.pills.map((pill): PillSlot => (pill.kind === "reaction" ? { kind: "reaction", index: next++ } : { kind: pill.kind }))
  );
  const first = layout.rows[0];
  const x = first?.pills[0]?.x ?? 0;
  const lift = layout.metadataLift > 0;
  return {
    rows,
    hidden: layout.hiddenCount,
    edge: (mine ? bubbleWidth - x - (first?.width ?? 0) : x) + RIM,
    center: emojiOnly && !lift,
    hang: Math.max(0, layout.nextGap - NEXT),
    lift,
  };
}
