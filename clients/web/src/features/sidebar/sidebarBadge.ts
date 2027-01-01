import type { NeedsMe } from "@momo/core/features/inbox/needsMe";
import { idleCounts, type IdleCheckState } from "@momo/core/features/workspace/idleAccountCheck";

// =============================================================================
// 표시 문법 하나 (#3338 / #3335 T3, 시안 `?panel=grammar`).
//
// 색을 새로 만들지 않는다. 지금 코드의 규칙을 한 자리로 모은다:
//   잉크 알약 (`--primary`) = 나에게 직접 필요한 수 (승인 · 응답 필요 · 안 읽은 멘션)
//   호박 알약 (`--signal`)  = 안 읽은 일반 글 수 (현행)
//   회색 알약 (`--muted-soft`) = 조용히 한 대화의 수. 같은 수이고 부르지 않는다(#4344).
//   점 (수 없음)            = 호박. 접혀서 수를 못 그리는 안 읽은 일반 글, 그리고 답할 것이 있는
//                             「업무」·채널 줄(수는 인박스 하나가 센다, #8066 · #8081).
//
// 같은 자리에 둘 이상이 서면 알약은 **잉크 하나**만 그린다(필요 > 일반): 일반 안 읽음 수는
// 채널·DM 줄에서만 센다. 사이드바 줄·접힌 구획 머리·접힌 레일이 전부 이 파일을 읽으므로 한
// 곳이 다르게 말할 수 없다(시험이 같은 입력에서 둘을 맞대어 잰다).
// =============================================================================

export type BadgeTone = "ink" | "amber" | "quiet";
export type DotTone = "amber" | "ok" | "danger";

/** 알약의 색은 이 표 하나가 진다. 호출처는 클래스를 직접 적지 않는다. */
export const BADGE_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  ink: "bg-primary text-on-primary",
  amber: "bg-signal text-on-signal",
  // 조용히 한 대화의 수(#4344 확정 시안): 수는 남고 부르지 않는다. 폰의 칩(`CHIP_TONE.muted`)과 같다.
  quiet: "bg-muted-soft text-ink-muted",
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

/** 조용히 한 대화의 알약: 같은 수, 부르지 않는 색. */
export function quietBadge(spec: BadgeSpec | null): BadgeSpec | null {
  return spec === null ? null : { ...spec, tone: "quiet" };
}

export interface DestinationMark {
  pill: BadgeSpec | null;
  /** 알약이 없는 자리에서 수를 못 그릴 때만 서는 점. 알약이 있으면 항상 null. */
  dot: DotTone | null;
}

export interface DestinationMarks {
  chat: DestinationMark;
  inbox: DestinationMark;
  work: DestinationMark;
  /**
   * 「예약됨」 줄(ADR-0208, #4215). 잉크 알약 = **보내지 못한 예약의 수**다: 그것은 사람이 결정해야 하는
   * 일이라 「나에게 직접 필요한 수」에 든다. 대기 개수는 달지 않고(알약의 뜻을 흐리지 않는다) 점도 쓰지
   * 않는다(점은 접혀서 수를 못 그릴 때의 문법이고 이 줄은 접히지 않는다). 접힌 레일에는 표지가 없다.
   */
  scheduled: DestinationMark;
}

const NONE: DestinationMark = { pill: null, dot: null };

/**
 * 목적지별 표지. 펼친 목록 열의 줄과 접힌 레일 아이콘이 **같은 결과**를 읽는다.
 *   chat  = 수 없는 호박 점(안 읽은 채널이 있다). 펼침에서는 아래 채널 줄이 수를 말하므로 줄에는
 *           안 그리고, 접힌 레일만 그린다(`WorkspaceRail`).
 *   inbox = 잉크 알약, 나에게 필요한 일 전부.
 *   work  = 수 없는 호박 점: 업무 안에 내가 답할 것(확인할 차례 · 받지 않은 업무 · 승인)이 있다. 수는 인박스에만 있다(owner 2026-12-22, ADR-0222
 *           증보 K8 · ADR-0236 증보 가4).
 *   scheduled = 잉크 알약, 보내지 못한 예약의 수(ADR-0208). 점은 없다.
 */
export function destinationMarks(input: {
  needsMe: Pick<NeedsMe, "total">;
  unreadChannels: number;
  /** 업무 안에 내가 답할 것이 있다: 확인할 차례 · 받지 않은 업무 · 에이전트의 물음 · 이 기기의 응답 필요 칸(셸이 정한다). */
  workAsk: boolean;
  /** 보내지 못한 예약의 수(ADR-0208). 생략하면 0이다: 이 입력을 모르는 호출처는 예전 그대로다. */
  scheduledFailed?: number;
}): DestinationMarks {
  return {
    chat: positive(input.unreadChannels) > 0 ? { pill: null, dot: "amber" } : NONE,
    inbox: { pill: badgeFor({ needsMe: input.needsMe.total }), dot: null },
    work: input.workAsk ? { pill: null, dot: "amber" } : NONE,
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
