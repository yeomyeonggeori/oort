import { Plus } from "lucide-react";
import { agentBrandFace, avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import type { RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { useMemberAvatar } from "@/features/sidebar/useMemberAvatar";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";
import { DefaultIdentityFace } from "@/features/common/DefaultIdentityFace";
import { MEMBER_AVATAR_PX } from "@/features/common/avatarFaceSize";

// 사람과 에이전트를 같은 문법으로 그리는 크기 가변 아바타 (#3821).
//
// 타임라인의 `Avatar`(32)와 사이드바 `DmAvatar`(24)가 쓰는 정체 문법을 그대로 따른다:
// 사람은 원, 에이전트는 둥근 사각 + id가 고르는 단(#8107), 사진이 없거나 받는 중이면 이니셜,
// 명부에 없으면 글자 없이 자리만 지킨다. 크기만 목록 밀도에 맞춰 고른다.
//   · 2xs 16 · xs 20: 업무의 거르기 단추 안 · 업무 줄과 속성(#8146)
//   · sm 24: 멘션 목록처럼 촘촘한 줄
//   · pair 28: 담당과 에이전트를 한 쌍으로 세우는 자리(#8146)
//   · md 32: 목록 행(에이전트 목록 등), 타임라인 아바타와 같다
//   · lg 40: 프로필 카드
// 상자는 고정 크기라 사진이 들어와도 행이 움직이지 않는다. 장식이므로 `aria-hidden`이고
// 이름은 바로 옆 글자가 말한다.
const SIZE_CLASS = {
  "2xs": "size-4 text-timestamp",
  xs: "size-thread-face text-timestamp",
  sm: "size-6 text-meta",
  pair: "size-control-sm text-label",
  md: "size-8 text-meta",
  lg: "size-control-lg text-label",
  xl: "size-admin-hero-avatar text-title",
} as const;

export type MemberAvatarSize = keyof typeof SIZE_CLASS;

export function MemberAvatar({
  member,
  size = "md",
  off = false,
  className,
}: {
  member: RosterMember | null;
  size?: MemberAvatarSize;
  /** 지금은 고를 수 없는 멤버(꺼진 에이전트 등). 얼굴만 물러나고 까닭은 곁의 글자가 말한다. */
  off?: boolean;
  className?: string;
}) {
  const identity = avatarIdentity(
    member,
    typeof location === "undefined" ? null : location.origin
  );
  const uploaded = useMemberAvatar(identity.contentPath ?? undefined);
  const imageSrc = identity.imageUrl ?? uploaded;
  const brandFace = defaultIdentityFace(member, identity, MEMBER_AVATAR_PX[size]);
  const officialMark = agentBrandFace(member, identity);
  const initial = identity.fallback.kind === "initial" ? identity.fallback.text : null;
  return (
    <span
      aria-hidden="true"
      data-testid="member-avatar"
      data-avatar-kind={identity.kind}
      data-avatar-size={size}
      data-face-size={MEMBER_AVATAR_PX[size]}
      data-brand-face={brandFace ?? officialMark ?? undefined}
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden font-semibold",
        SIZE_CLASS[size],
        identity.kind === "agent" ? "rounded-agent-face" : "rounded-full",
        officialMark !== null
          ? AGENT_BRAND_SURFACE[officialMark]
          : avatarSurfaceClass(identity.kind, member?.id, imageSrc !== null, brandFace !== null),
        off && "opacity-50 grayscale",
        className
      )}
    >
      {brandFace !== null ? (
        <DefaultIdentityFace face={brandFace} fallback={initial} />
      ) : officialMark !== null ? (
        <AgentBrandFace brand={officialMark} fallback={initial} />
      ) : imageSrc !== null ? (
        <img
          src={imageSrc}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          data-testid="member-avatar-image"
        />
      ) : identity.fallback.kind === "initial" ? (
        identity.fallback.text
      ) : (
        <span className="size-2 rounded-full bg-line-strong" />
      )}
    </span>
  );
}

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
        SIZE_CLASS[size],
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
