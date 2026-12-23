import { Plus } from "lucide-react";
import type { RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { MEMBER_AVATAR_SIZE_CLASS, MemberAvatar, type MemberAvatarSize } from "@/features/common/MemberAvatar";

// 빈 자리와 얼굴 줄 (#8146). 업무 화면만 쓰므로 `MemberAvatar`와 다른 파일이다: 그 파일은 로그인한 모두가 받는 묶음에 든다(#8202).

/**
 * 아직 아무도 없는 자리(#8146). 사람 자리는 원, 에이전트 자리는 둥근 네모인 점선이다. 떠난 멤버(`member={null}`)와 다른 뜻이라
 * 따로 둔다: 그쪽은 누군가 있었고, 이쪽은 고르면 채워진다.
 */
export function EmptyMemberFace({ kind = "human", size = "md" }: { kind?: "human" | "agent"; size?: MemberAvatarSize }) {
  return (
    <span
      aria-hidden="true"
      data-testid="empty-member-face"
      className={cn(
        "flex shrink-0 items-center justify-center border border-dashed border-line-strong text-ink-muted",
        MEMBER_AVATAR_SIZE_CLASS[size],
        kind === "agent" ? "rounded-agent-face" : "rounded-full"
      )}
    >
      <Plus className="size-3" />
    </span>
  );
}

/** 얼굴 줄(#8146). 겹치지 않고 2px 띄운다. 넘치는 수는 「+2」로 선다. 곁에 이름이 없는 자리에서는 `label`을 준다. */
export function MemberFaces({ members, size = "sm", max = 5, label }: {
  members: readonly RosterMember[];
  size?: MemberAvatarSize;
  max?: number;
  label?: string;
}) {
  const rest = members.length - max;
  return (
    <span className="member-faces" role={label ? "img" : undefined} aria-label={label}>
      {members.slice(0, max).map((member) => <MemberAvatar key={member.id} member={member} size={size} />)}
      {rest > 0 ? <span data-numeric="" className="ps-1 text-meta font-semibold text-ink-muted">+{rest}</span> : null}
    </span>
  );
}
