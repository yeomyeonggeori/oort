import type { NeedsMe } from "@momo/core/features/inbox/needsMe";
import { idleCounts, type IdleCheckState } from "@momo/core/features/workspace/idleAccountCheck";
import { PANE_UNSEEN_LABEL } from "@momo/core/features/workbench/paneStatus";

// =============================================================================
// 표시 문법 하나 (#3338 / #3335 T3, 시안 `?panel=grammar`).
//
// 색을 새로 만들지 않는다. 지금 코드의 규칙을 한 자리로 모은다:
//   잉크 알약 (`--primary`) = 나에게 직접 필요한 수 (승인 · 응답 필요 · 안 읽은 멘션)
//   호박 알약 (`--signal`)  = 안 읽은 일반 글 수 (현행)
//   점 (수 없음)            = 접혀서 수를 못 그릴 때만. 호박 = 안 읽은 일반 글, 초록 = 아직
//                             안 본 끝난 세션(`--ok`), 빨강 = 그중 오류로 끝난 세션(`--danger`,
//                             #5584 H1: 실패가 성공의 초록으로 보이지 않게)
//
// 같은 자리에 둘 이상이 서면 알약은 **잉크 하나**만 그린다(필요 > 일반): 일반 안 읽음 수는
// 채널·DM 줄에서만 센다. 사이드바 줄·접힌 구획 머리·접힌 레일이 전부 이 파일을 읽으므로 한
// 곳이 다르게 말할 수 없다(시험이 같은 입력에서 둘을 맞대어 잰다).
// =============================================================================

export type BadgeTone = "ink" | "amber";
export type DotTone = "amber" | "ok" | "danger";

/** 알약의 색은 이 표 하나가 진다. 호출처는 클래스를 직접 적지 않는다. */
export const BADGE_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  ink: "bg-primary text-on-primary",
  amber: "bg-signal text-on-signal",
};

export const DOT_TONE_CLASS: Readonly<Record<DotTone, string>> = {
  amber: "bg-signal",
  ok: "bg-ok",
  danger: "bg-danger",
};

export interface BadgeSpec {
  tone: BadgeTone;
  count: number;
}

function positive(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 한 자리의 알약. 나에게 필요한 수가 있으면 잉크, 아니면 일반 안 읽음이 호박, 둘 다 없으면 없다.
 * 멘션은 `needsMe` 쪽이다: 멘션이 호박으로 그려지면 「나를 부른 것」이 「안 읽은 글」로 읽힌다.
 */
export function badgeFor(input: { needsMe?: number; unread?: number }): BadgeSpec | null {
  const needs = positive(input.needsMe);
  if (needs > 0) return { tone: "ink", count: needs };
  const unread = positive(input.unread);
  if (unread > 0) return { tone: "amber", count: unread };
  return null;
}

export interface DestinationMark {
  pill: BadgeSpec | null;
  /** 알약이 없는 자리에서 수를 못 그릴 때만 서는 점. 알약이 있으면 항상 null. */
  dot: DotTone | null;
  /**
   * 점이 읽기 도구에 말하는 문장(점은 글자가 없다). 점의 톤과 **같은 판정**에서 나온다: 펼친 줄과 접힌 레일이 이 값을
   * 읽으므로 빨간 점(실패)이 「끝난 세션」으로 들리지 않는다(design-review #5584 r2 H1 (b)). 지금은 「작업」의 점만 싣는다.
   */
  dotLabel?: string;
}

export interface DestinationMarks {
  chat: DestinationMark;
  inbox: DestinationMark;
  mine: DestinationMark;
  /**
   * 「예약됨」 줄(ADR-0208, #4215). 잉크 알약 = **보내지 못한 예약의 수**다: 그것은 사람이 결정해야 하는
   * 일이라 「나에게 직접 필요한 수」에 든다. 대기 개수는 달지 않고(알약의 뜻을 흐리지 않는다) 점도 쓰지
   * 않는다(점은 접혀서 수를 못 그릴 때의 문법이고 이 줄은 접히지 않는다). 접힌 레일에는 표지가 없다.
   */
  scheduled: DestinationMark;
}

const NONE: DestinationMark = { pill: null, dot: null };

/**
 * 목적지별 표지. 펼친 구획 A·B의 줄과 접힌 레일 아이콘이 **같은 결과**를 읽는다.
 *   chat  = 수 없는 호박 점(안 읽은 채널이 있다). 펼침에서는 아래 채널 줄이 수를 말하므로 줄에는
 *           안 그리고, 접힌 레일만 그린다(`WorkspaceRail`).
 *   inbox = 잉크 알약, 나에게 필요한 일 전부.
 *   mine  = 잉크 알약(응답 필요 칸), 없으면 아직 안 본 끝남이 초록 점. 그중 하나라도 오류로
 *           끝났으면(실패) 빨간 점이다: 실패를 초록으로 말하지 않는다. 점의 문장(`dotLabel`)도 같이 정한다.
 *   scheduled = 잉크 알약, 보내지 못한 예약의 수(ADR-0208). 점은 없다.
 */
export function destinationMarks(input: {
  needsMe: Pick<NeedsMe, "total" | "panes">;
  unreadChannels: number;
  doneUnseen: boolean;
  /** 아직 안 본 끝남 가운데 오류로 끝난(실패) 칸이 있다(#5584 H1). 생략하면 없다. */
  failedUnseen?: boolean;
  /** 보내지 못한 예약의 수(ADR-0208). 생략하면 0이다: 이 입력을 모르는 호출처는 예전 그대로다. */
  scheduledFailed?: number;
}): DestinationMarks {
  const minePill = badgeFor({ needsMe: input.needsMe.panes });
  // 점과 그 문장을 한 자리에서 정한다: 실패가 하나라도 있으면 빨간 점 + 실패 문장.
  const mine: DestinationMark =
    minePill !== null || !(input.failedUnseen || input.doneUnseen)
      ? { pill: minePill, dot: null }
      : input.failedUnseen
        ? { pill: null, dot: "danger", dotLabel: PANE_UNSEEN_LABEL.failed }
        : { pill: null, dot: "ok", dotLabel: PANE_UNSEEN_LABEL.done };
  return {
    chat: positive(input.unreadChannels) > 0 ? { pill: null, dot: "amber" } : NONE,
    inbox: { pill: badgeFor({ needsMe: input.needsMe.total }), dot: null },
    mine,
    scheduled: { pill: badgeFor({ needsMe: input.scheduledFailed }), dot: null },
  };
}

/**
 * 쉬는 워크스페이스 타일의 표지(ADR-0227 D10 · 시안 5 K1). 같은 문법이다: 나를 부른 글의 수는 잉크 알약,
 * 안 읽은 글만 있으면 수 없는 호박 점, 둘이 겹치면 알약 하나만(필요 > 일반). 수는 「준비됨」에만 있다 —
 * 모름 · 불러오는 중 · 오류는 아무것도 그리지 않는다(I-13: 확인하지 못한 곳을 「없음」처럼 그리지 않는다).
 */
export function idleWorkspaceMark(state: IdleCheckState): DestinationMark {
  const counts = idleCounts(state);
  if (counts === null) return NONE;
  const pill = badgeFor({ needsMe: counts.needsMe });
  if (pill !== null) return { pill, dot: null };
  return counts.hasUnread ? { pill: null, dot: "amber" } : NONE;
}
