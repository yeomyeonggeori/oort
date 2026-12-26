import type { RosterMember } from "@momo/core/lib/api";
import type { WebStatusBadgeFace } from "@momo/core/features/presence/statusBadge";
import { statusDotTooltip, type StatusDot } from "@momo/core/features/presence/statusDot";
import { AvatarStatus } from "./AvatarStatus";
import { useHumanPresenceDot } from "./useHumanPresenceDot";

// =============================================================================
// 사람의 상태 점 (#4692, ADR-0160 ②③). 판정은 한 훅이다(`useHumanPresenceDot` → 코어 `humanPresenceDot`).
//
//   AvatarWithPresence 아바타 모서리의 점 - 글자가 없으니 **모양이 말한다**: 채운 초록 = 접속 중, 채운 회색 = 접속 없음(#6023),
//                      초승달 = 자리 비움, 가로 줄 = 방해 금지. 아바타를 점 둘레만큼 도려낸 자리에 앉는다(#5786,
//                      `AvatarStatus` 한 부품). 행의 높이를 바꾸지 않는다.
//
// 대화 머리의 얼굴과 한 마디는 `features/chat/ChannelHead.tsx`가 같은 훅으로 그린다(#8126 ④).
//
// **모르면 아무것도 그리지 않는다.** 서버가 접속 여부를 못 읽은 응답, 구서버, 에이전트: 점이 없다. 근거 없는 초록이나
// 고리는 장식 점(AI-tell)이고, 브로커가 느린 것만으로 모든 동료가 꺼져 보이게 만든다.
// =============================================================================

/**
 * 아바타 + 모서리 점을 한 상자로(고정 크기라 점이 와도 행이 움직이지 않는다). 접근 가능한 이름은 행/카드의 이름이 이어
 * 말하므로(`memberRowLabel`) 점은 보조기술에서 숨고, 툴팁은 상자의 `title`(`statusDotTooltip`)이다.
 */
export function AvatarWithPresence({
  member,
  children,
  face = 32,
  className,
}: {
  member: RosterMember;
  children: React.ReactNode;
  /** 아바타 한 변(px): 목록 줄 32(기본), 멤버 프로필 창의 큰 얼굴 112. 점의 크기·자리가 여기서 정해진다. */
  face?: WebStatusBadgeFace;
  className?: string;
}) {
  const dot: StatusDot | null = useHumanPresenceDot(member);
  return (
    <AvatarStatus
      face={face}
      tone={dot?.tone ?? null}
      kind="human"
      className={className}
      data-testid="avatar-with-presence"
      data-presence-tone={dot?.tone}
      title={dot ? statusDotTooltip(dot) : undefined}
    >
      {children}
    </AvatarStatus>
  );
}
