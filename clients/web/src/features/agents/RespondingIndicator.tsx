import { agentBrandFace, avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import { cn } from "@/design/lib/cn";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";
import { DefaultIdentityFace } from "@/features/common/DefaultIdentityFace";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { useMemberAvatar } from "@/features/sidebar/useMemberAvatar";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";

// =============================================================================
// 「답하는 중」 줄의 두 조각 (#4020): 에이전트의 작은 아바타와 점.
//
// 컴포저 위 활동 줄이 에이전트가 요청을 가져가 답을 쓰는 동안 「grok이 답하는 중…」
// 이라고 말할 때 이름 앞에 얼굴, 뒤에 점이 선다. 둘 다 보조기술에는 나가지 않는다 —
// 문장이 이미 이름과 상태를 읽어 주고, 아바타와 점은 눈으로 훑는 표지다.
// 줄을 그리는 판정(`isRespondingLine`)과 낱말은 core에 있다.
// =============================================================================

/** 줄 높이에 맞춘 작은 얼굴. 메시지 행의 `Avatar`(32)와 같은 모양 규칙을 따른다. */
export function RespondingAvatar({
  directory,
  memberId,
}: {
  directory: Directory;
  memberId: string;
}) {
  const member = memberFor(directory, memberId) ?? null;
  const identity = avatarIdentity(
    member,
    typeof location === "undefined" ? null : location.origin
  );
  const uploaded = useMemberAvatar(identity.contentPath ?? undefined);
  const imageSrc = identity.imageUrl ?? uploaded;
  const officialMark = agentBrandFace(member, identity);
  const brandFace = defaultIdentityFace(member, identity, 16);
  const initial = identity.fallback.kind === "initial" ? identity.fallback.text : null;
  return (
    <span
      aria-hidden="true"
      data-testid="responding-avatar"
      data-avatar-kind={identity.kind}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center self-center overflow-hidden text-timestamp font-semibold leading-none",
        identity.kind === "agent" ? "rounded-agent-face" : "rounded-full",
        officialMark !== null
          ? AGENT_BRAND_SURFACE[officialMark]
          : avatarSurfaceClass(identity.kind, member?.id, imageSrc !== null, brandFace !== null)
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
        />
      ) : (
        initial
      )}
    </span>
  );
}

/** 점 색. 에이전트의 「답하는 중」은 에이전트 표지(`--agent`), 사람의 「작성 중」(#5567)은 글자와 같은 `--ink-muted`다. */
const DOT_AGENT = "bg-agent";
const DOT_HUMAN = "bg-ink-muted";

/**
 * 점 셋. 동작 줄이기에서는 움직이지 않고 멈춘 채 선다.
 *
 * `human`은 사람의 줄이라는 뜻이다(#5567 「작성 중」). `--agent`는 아바타·배지와 에이전트 줄에만 쓰는 색이라 사람 줄에
 * 얹으면 그 대조가 무너지므로, 사람 줄의 점은 글자와 같은 muted 잉크다.
 */
export function RespondingDots({ human = false }: { human?: boolean } = {}) {
  const reduced = usePrefersReducedMotion();
  return (
    <span
      aria-hidden="true"
      data-testid="responding-dots"
      data-motion={reduced ? "still" : "full"}
      data-human={human ? "" : undefined}
      className="ml-px inline-flex shrink-0 items-center gap-px self-center"
    >
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className={cn(
            "size-1 rounded-full",
            human ? DOT_HUMAN : DOT_AGENT,
            reduced ? "opacity-60" : "responding-dot"
          )}
        />
      ))}
    </span>
  );
}
