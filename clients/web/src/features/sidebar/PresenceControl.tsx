import { Check } from "lucide-react";
import {
  type EffectivePresence,
  type PresenceStatus,
  type RosterMember,
} from "@momo/core/lib/api";
import {
  declaredStatusLabelKey,
  PRESENCE_MENU_LABEL_KEY,
  PRESENCE_OPTIONS,
} from "@momo/core/features/presence/model";
import { effectivePresenceTone } from "@momo/core/features/presence/statusDot";
import {
  PAUSE_UNTIL_NONE_ACTION_LABEL_KEY,
  pauseUntilLabel,
} from "@momo/core/features/presence/pauseUntil";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/design/ui/dropdown-menu";
import { cn } from "@/design/lib/cn";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { AvatarStatus } from "@/features/presence/AvatarStatus";
import {
  memberAvatarContentPath,
  renderableAvatarUrl,
} from "@momo/core/features/workspace/avatar";
import { useMemberAvatar } from "./useMemberAvatar";

import { useFormatMessage } from "@/i18n/useFormatMessage";
// =============================================================================
// Self presence (ADR-0160 ③, 프레즌스 6b). UX-D4 (#1756) moved the trigger: the
// whole bottom identity row is now the profile card, and this file owns the
// two pieces that card composes — the avatar badge (effective dot) and the
// declared-status radio group inside that card's menu.
//
// This is the DECLARED-status control (③), a separate vocabulary from the
// connection indicator (①) further along the row: that one says "am I attached",
// this says "what did I choose to appear as". ADR-0160 keeps them apart (guard
// 6), and design-review H1 is what made the separation visible rather than
// merely intended: the connection indicator is now a BAR that appears only when
// the rail is unhealthy, while this is a round badge on the avatar — the
// universally read presence spot. Two circles on one row, one of them
// permanently green, was the collision (the connection signal is now the sidebar connection card, #5220).
//
// The badge is bound to REAL state, never decorative (SKILL §8): its color and
// accessible name always derive from the effective value `f(declared, connected)`
// — dnd wins, then away, then auto resolves to online/offline by whether this
// client is connected. Availability(②) for OTHER members rides the ephemeral
// rail and is rendered on member surfaces elsewhere; for the self chip the
// availability input is simply this client's own connection, which it already
// knows, so this control needs no realtime subscription of its own.
//
// Declared options stay auto/away/dnd (온라인 / 자리 비움 / 방해 금지). Buzz's
// Online/Away/Offline is the *effective* vocabulary; Offline is not a durable
// intent and is not offered as a radio (ADR-0160 D2/D3).
// =============================================================================

/** The small dot beside a status word in the menu. A declared `auto` shows as its
 *  online color, since online is what auto renders as. 모양은 아바타 배지와 같은
 *  규칙이다(#5786 r1 M1, `tokens.css` 의 `status-mark`·`status-shape-*`): 자리 비움 =
 *  초승달, 방해 금지 = 가로 줄, 오프라인 = 회색으로 채운 원(#6023) — 메뉴가 배지의 새 모양을 가르쳐 주는 자리다. */
function optionDotClass(status: EffectivePresence): string {
  switch (status) {
    case "online":
      return "status-mark bg-ok";
    case "away":
      return "status-mark status-shape-moon bg-warn";
    case "dnd":
      return "status-mark status-shape-bar bg-danger";
    case "offline":
      return "status-mark bg-ink-muted";
  }
}

const DECLARED_AS_EFFECTIVE = {
  auto: "online",
  away: "away",
  dnd: "dnd",
} as const satisfies Record<PresenceStatus, EffectivePresence>;

/**
 * 메뉴 줄 맨 앞의 상태 표지: 16px 칸 가운데의 8px 점(#5785). 같은 메뉴의 아이콘 줄(`size-4`)과 아이콘 x · 글자 x가 한
 * 세로 줄이다. 하위 메뉴의 세 줄과 그 하위 메뉴를 여는 「상태」 줄(#6082)이 같이 쓴다.
 */
export function PresenceOptionDot({
  status,
  testId,
}: {
  status: EffectivePresence;
  testId?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className="flex size-4 shrink-0 items-center justify-center"
      data-testid={testId}
    >
      <span className={cn("size-2 rounded-full", optionDotClass(status))} />
    </span>
  );
}

export function PresenceBadge({
  selfName,
  effective,
  avatarUrl,
  memberId,
  size = "sm",
}: {
  selfName: string;
  effective: EffectivePresence;
  /** roster 가 준 내 `avatarUrl`. 없거나 못 받으면 이니셜이다. */
  avatarUrl?: string;
  /** 내 멤버 id. 사진이 없을 때 목록·타임라인과 같은 색조 채움을 고른다(#4162). */
  memberId?: string;
  /** `sm` 24px(접힘 레일), `md` 32px(목록 끝 프로필 줄, #3574). 점은 아바타와 함께 자란다. */
  size?: "sm" | "md";
}) {
  const direct = renderableAvatarUrl(
    avatarUrl,
    typeof location === "undefined" ? null : location.origin
  );
  const uploaded = useMemberAvatar(memberAvatarContentPath(avatarUrl) ?? undefined);
  const imageSrc = direct ?? uploaded;
  const md = size === "md";
  // 점은 아바타를 도려낸 자리에 앉는다(#5786): 크기·틈·모양은 모든 아바타 점이 쓰는 한 부품(`AvatarStatus`)이 정한다.
  // 예전에는 이 배지가 점을 아바타 위에 얹고 사이드바 면색 테를 둘러 「뚫린 구멍이 아니라 얹힌 배지」로 보이게 했는데,
  // 프로필 줄을 가리키거나 메뉴를 열면(호버 채움) 그 테가 색 테로 드러났다. 점의 자리는 여전히 **아바타**에 묶여
  // 있다(트리거를 넓혀도 점이 떠다니지 않는다, presence 6b H2).
  return (
    <AvatarStatus
      face={md ? 32 : 24}
      tone={effectivePresenceTone(effective)}
      kind="human"
      dotTestId="presence-badge-dot"
      aria-hidden="true"
    >
      <span
        // #4162: 목록·타임라인 아바타와 같은 문법이다 - 얇은 테두리 + 멤버 id 가 고르는 색조 채움. 사이드바 바닥에
        // 녹던 DS2-6 의 옅은 채움 대신 테두리가 윤곽을 지키고, 채움·글자가 한 쌍(4.5:1)이라 띠 위에서도 읽힌다.
        // 이 배지는 늘 나(사람)다: 원(AVATAR_SHAPE.human). 사진을 지워 이니셜로 돌아가도 모양이 바뀌지 않는다.
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full font-semibold",
          avatarSurfaceClass("human", memberId, imageSrc !== null),
          md ? "size-8 text-body" : "size-6 text-meta"
        )}
        // 정본 testid(`presence-control`)와 실효 상태(`data-effective`)는 예전처럼 아바타 면에 있다(시험·캡처가 이 면의
        // 테두리·채움을 읽는다).
        data-testid="presence-control"
        data-effective={effective}
      >
        {imageSrc !== null ? (
          // 상자는 크기가 고정이라 사진이 들어와도 레이아웃은 움직이지 않는다.
          <img
            src={imageSrc}
            alt=""
            referrerPolicy="no-referrer"
            className="size-full rounded-full object-cover"
            data-testid="presence-avatar-image"
          />
        ) : (
          selfName.slice(0, 1)
        )}
      </span>
    </AvatarStatus>
  );
}

/**
 * 「상태 ›」 하위 메뉴의 세 줄(#6082, 2026-11-30 시안 3 S1 「안 가」).
 *
 * **줄은 잠기지 않는다.** 하위 메뉴에는 언제나 고를 수 있는 줄만 둔다(`dropdown-menu.tsx` 머리말, README 「메뉴」 2번).
 * 예전에는 쓰기가 나가는 동안 세 줄을 잠그고 실패를 메뉴 안 배너로 말했는데, 그 잠김이 이 규칙과 부딪혔다. 그래서 이
 * 부품은 쓰지 않는다: 고른 값을 `onChoose`로 넘기고 끝이다. 쓰기 · 낙관 칠하기 · 마지막에 고른 것이 이기는 차례 ·
 * 실패 안내는 메뉴가 닫혀도 남는 카드(`ProfileCard` + `useSelfPresenceChoice`)가 진다 — 메뉴는 고르면 바로 닫히고,
 * 판과 함께 사라지는 부품의 콜백은 응답을 받을 수 없다.
 *
 * 방해 금지는 기한을 고르고 나서야 켜진다(ADR-0204 D2): 그 줄은 쓰지 않고 `onChooseDnd`로 기한 창을 열게 한다.
 */
export function PresenceStatusItems({
  selfMember,
  onChoose,
  onChooseDnd,
}: {
  selfMember: RosterMember | null | undefined;
  /**
   * 온라인 · 자리 비움을 골랐다. 지금 상태를 다시 고른 것이어도 넘긴다: 쓰기가 기다리는 동안에는 명부가 보여 주는 값이
   * 옛 값일 수 있어서, 쓸지 말지는 쓰기 큐가 정한다(`useSelfPresenceChoice`, #6082 r1 H1).
   */
  onChoose: (status: Exclude<PresenceStatus, "dnd">) => void;
  /**
   * 방해 금지는 기한을 고르고 나서야 켜진다(ADR-0204 D2). 이 항목은 쓰지 않고 이 콜백으로
   * 기한 다이얼로그를 열게 한다. 이미 방해 금지인 때도 연다: 기한을 바꾸는 길이 이것뿐이다.
   */
  onChooseDnd: () => void;
}) {
  const formatMessage = useFormatMessage();
  const current: PresenceStatus = selfMember?.presenceStatus ?? "auto";

  return (
    // A single choice among three, so the rows are `menuitemradio` and the
    // group's `value` is what computes `aria-checked` (design-review M1). 묶음의 이름은 트리거가 이미 말하는 그 이름이다
    // (`PRESENCE_MENU_LABEL_KEY`, #1383): 하위 판에는 머리글 줄이 없으므로 보이는 제목 대신 `aria-label`로 단다.
    <DropdownMenuRadioGroup
      value={current}
      aria-label={formatMessage(PRESENCE_MENU_LABEL_KEY)}
    >
      {PRESENCE_OPTIONS.map((status) => {
        const isCurrent = status === current;
        // 방해 금지가 켜져 있으면 끝나는 때를 둘째 줄에 말한다(기한 없는 행은 「기한 없음 ·
        // 기한 정하기」). 줄을 누르면 기한 다이얼로그가 열리므로 그 문장이 곧 안내다.
        const dndNote =
          status === "dnd" && isCurrent
            ? selfMember?.dndUntilMs === undefined
              ? formatMessage(PAUSE_UNTIL_NONE_ACTION_LABEL_KEY)
              : pauseUntilLabel(formatMessage, selfMember.dndUntilMs, Date.now())
            : null;
        return (
          <DropdownMenuRadioItem
            key={status}
            value={status}
            data-testid={`presence-option-${status}`}
            className={dndNote ? "h-auto min-h-control py-1" : undefined}
            onSelect={() => {
              if (status === "dnd") {
                onChooseDnd();
                return;
              }
              // 고르면 메뉴는 닫힌다(Radix 기본). 지금 상태를 다시 고른 것인지는 쓰기 큐가 판단한다.
              onChoose(status);
            }}
          >
            <PresenceOptionDot
              status={DECLARED_AS_EFFECTIVE[status]}
              testId={`presence-dot-slot-${status}`}
            />
            {dndNote ? (
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{formatMessage(declaredStatusLabelKey(status))}</span>
                {/* 말줄임을 쓰지 않는다: 하위 판은 192px 라 「10월 19일(월) 오전 9:00까지」(다음 주
                    월요일 항목이 만드는 라벨)가 한 줄에 못 든다. 행 높이는 가변이고, 어절 단위로
                    접어(`break-keep`) 날짜와 시각이 비슷한 길이의 두 줄이 되게 한다(`text-balance`). */}
                <span
                  className="break-keep text-balance text-meta text-ink-muted"
                  data-testid="presence-dnd-until"
                >
                  {dndNote}
                </span>
              </span>
            ) : (
              <span className="flex-1">{formatMessage(declaredStatusLabelKey(status))}</span>
            )}
            {isCurrent ? (
              <Check className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            ) : status === "dnd" ? (
              // 방해 금지는 고르면 기한 창이 열린다(쓰지 않는다): 줄 끝 낱말이 그 다음 걸음을 미리 말한다(시안 3 S1).
              <span
                className="shrink-0 text-meta text-ink-muted"
                data-testid="presence-dnd-pick-until"
              >
                {formatMessage("presence.menu.dndPickUntil")}
              </span>
            ) : null}
          </DropdownMenuRadioItem>
        );
      })}
    </DropdownMenuRadioGroup>
  );
}
