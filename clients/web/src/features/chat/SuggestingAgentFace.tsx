import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { MemberAvatar } from "@/features/common/MemberAvatar";

/** 제안 카드 머리의 얼굴 (#8107). 대화 줄과 같은 얼굴(사진이 먼저, 없으면 id가 고르는 단)이고, 명부에 없으면 이니셜만 선다. */
export function SuggestingAgentFace({
  memberId,
  directory,
  initial,
}: {
  memberId: string | undefined;
  directory: Directory | undefined;
  initial: string;
}) {
  const member = memberId !== undefined && directory !== undefined ? memberFor(directory, memberId) : null;
  if (member) return <MemberAvatar member={member} size="sm" />;
  return (
    <span
      aria-hidden="true"
      className={cn("grid size-6 shrink-0 place-items-center rounded-agent-face text-timestamp", avatarSurfaceClass("agent", memberId))}
    >
      {initial}
    </span>
  );
}
