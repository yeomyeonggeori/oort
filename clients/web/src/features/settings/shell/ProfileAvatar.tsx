import { agentBrandFace, avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import type { RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { avatarFillClass, avatarSurfaceClass } from "@/features/common/avatarTone";
import { useMemberAvatar } from "@/features/sidebar/useMemberAvatar";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";
import { DefaultIdentityFace } from "@/features/common/DefaultIdentityFace";
import { PROFILE_AVATAR_PX } from "@/features/common/avatarFaceSize";

// 크기 변형이 있는 아바타 (#3578 S2). 타임라인 행의 `Avatar`(size-8 고정,
// `avatarSize.test.ts`가 32를 못 박는다)는 건드리지 않고, 같은 `avatarIdentity`와
// `useMemberAvatar`를 써서 같은 사람을 같은 얼굴로 그린다.
//   row   32. 행 아바타와 같다(여기서는 설정의 작은 자리용).
//   hero  112. 프로필 히어로. 사람의 사진 없는 얼굴은 멤버 id 가 고르는 색조 채움 위 이니셜이고(#4162),
//         에이전트는 둥근 사각 + id가 고르는 단이다(#8107).
// 장식이다(`aria-hidden`): 이름은 바로 옆 글자가 말한다.

export function ProfileAvatar({
  member,
  size = "hero",
}: {
  member: RosterMember | null;
  size?: "row" | "hero";
}) {
  const identity = avatarIdentity(
    member,
    typeof location === "undefined" ? null : location.origin
  );
  const uploaded = useMemberAvatar(identity.contentPath ?? undefined);
  const imageSrc = identity.imageUrl ?? uploaded;
  const hero = size === "hero";
  const brandFace = defaultIdentityFace(member, identity, PROFILE_AVATAR_PX[size]);
  const officialMark = agentBrandFace(member, identity);
  const initial = identity.fallback.kind === "initial" ? identity.fallback.text : null;
  return (
    <span
      aria-hidden="true"
      data-testid="profile-avatar"
      data-avatar-kind={identity.kind}
      data-avatar-size={size}
      data-face-size={PROFILE_AVATAR_PX[size]}
      data-brand-face={brandFace ?? officialMark ?? undefined}
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden font-semibold",
        hero ? "avatar-hero" : "size-8 text-meta",
        identity.kind === "agent" ? "rounded-agent-face" : "rounded-full",
        // 작은 얼굴은 목록·타임라인 아바타와 같은 문법이고(#4162), 히어로는 글자만 있을 때 `avatar-hero` 가 자기 선·그림자를 두르므로
        // 사람은 같은 색조 채움만 쓴다(에이전트·모르는 사람은 문법 그대로).
        hero && identity.kind === "human"
          ? avatarFillClass(member?.id)
          : officialMark !== null
            ? AGENT_BRAND_SURFACE[officialMark]
            : avatarSurfaceClass(identity.kind, member?.id, imageSrc !== null, brandFace !== null)
      )}
    >
      {brandFace !== null ? (
        <DefaultIdentityFace face={brandFace} fallback={initial} px={PROFILE_AVATAR_PX[size]} />
      ) : officialMark !== null ? (
        <AgentBrandFace brand={officialMark} fallback={initial} />
      ) : imageSrc !== null ? (
        <img
          src={imageSrc}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
        />
      ) : identity.fallback.kind === "initial" ? (
        identity.fallback.text
      ) : (
        <span className="size-2 rounded-full bg-line-strong" />
      )}
    </span>
  );
}
