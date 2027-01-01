import { groupDmFaces, type Directory } from "@momo/core/features/workspace/directory";
import type { Channel } from "@momo/core/lib/api";
import { User } from "lucide-react";
import { agentBrandFace, avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import { statusDotTooltip } from "@momo/core/features/presence/statusDot";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import { uuidEq, type RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { AvatarStatus } from "@/features/presence/AvatarStatus";
import { ComettoSpot, wearsCometto } from "@/features/agents/ComettoSpot";
import { useDmStatusDot } from "./useDmStatusDot";
import { useMemberAvatar } from "./useMemberAvatar";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";
import { DefaultIdentityFace } from "@/features/common/DefaultIdentityFace";

/** DM 행 얼굴의 한 변(px) — `size-6`, `AvatarStatus face`와 같은 값. 기본 신원은 이 자리에서 작은 마크다(#6826). */
export const DM_AVATAR_PX = 24;
/** 대화 머리의 상대 얼굴(#8126 ④). 목록과 같은 그림이고 크기만 다르다. */
export const HEAD_AVATAR_PX = 28;

/** DM의 얼굴 하나(점 없이). 목록의 줄(24)과 대화 머리(28, 여럿이면 24 둘)가 같은 그림을 쓴다. */
export function DmFace({
  member,
  px,
}: {
  member: RosterMember | null;
  px: 16 | 18 | typeof DM_AVATAR_PX | typeof HEAD_AVATAR_PX;
}) {
  const identity = avatarIdentity(
    member,
    typeof location === "undefined" ? null : location.origin
  );
  const uploaded = useMemberAvatar(identity.contentPath ?? undefined);
  const imageSrc = identity.imageUrl ?? uploaded;
  const brandFace = defaultIdentityFace(member, identity, px);
  const officialMark = agentBrandFace(member, identity);
  const initial = identity.fallback.kind === "initial" ? identity.fallback.text : null;
  return (
    <span
      data-testid="dm-avatar-face"
      data-avatar-kind={identity.kind}
      data-face-size={px}
      data-brand-face={brandFace ?? officialMark ?? undefined}
      className={cn(
        "flex items-center justify-center overflow-hidden text-meta font-semibold",
        px === HEAD_AVATAR_PX ? "size-head-face" : px === 16 ? "size-4" : px === 18 ? "size-tag-face" : "size-6",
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
          data-testid="dm-avatar-image"
        />
      ) : identity.fallback.kind === "initial" ? (
        identity.fallback.text
      ) : (
        <User
          className="size-4"
          aria-hidden="true"
          data-testid="dm-avatar-default"
        />
      )}
    </span>
  );
}

// 사이드바 DM 행의 상대 아바타 (#3662). 행의 아이콘 자리(18px)보다 조금 큰 24px 판이다 — 타임라인의
// `Avatar`(32px)와 같은 정체 문법(사람 원 · 에이전트 둥근 사각 + agent 토큰, 사진이 없거나
// 받는 중이면 이니셜)을 쓰되 크기만 다르다. 이 상자는 고정 크기라 사진이 들어와도 행이
// 움직이지 않는다.
//
// 상태 점 (#3964): 사람은 스스로 정한 자리 비움·방해 금지가 먼저이고 그 밖에는 서버가 명부에 실은 접속 여부(#4692)를,
// 에이전트는 서버의 생존 판정을 점 색으로 말한다
// (`useDmStatusDot` → 코어 `dmPeerStatusDot`). 글자 라벨(「꺼짐」)은 행에서 뺐다: 낱말은 툴팁(이 상자의
// `title`)과 행의 숨은 글(`DmStatusText`)이 말한다. **모르면 점이 없다** - 근거 없는 초록 점 금지.
// 점은 아바타를 도려낸 자리에 앉는다(#5786, 모든 아바타 점이 쓰는 `AvatarStatus` 한 부품): 줄을 가리키거나 골라도,
// 띠 테마에서도 점 둘레에 색 테가 서지 않는다.
//
// 상대를 아바타로 알아볼 수 없는 행(「나간 멤버」: 명부에서 빠진 상대)은 점 하나가 아니라 **기본 아바타**(사람
// 윤곽)를 그린다. 모를 때 이니셜을 지어내지 않는다는 코어의 규칙(`avatar.ts`)은 그대로이고, 이니셜이
// 아닌 것이 서는 자리가 빈 원이 아니게 할 뿐이다.
export function DmAvatar({
  member,
  nowMs,
  viewerMayAct,
}: {
  member: RosterMember | null;
  nowMs: number;
  /** 보는 사람이 생존 경고에 할 수 있는 일이 있는가(owner/admin). 경고색은 그 사람에게만 경고다. */
  viewerMayAct: boolean;
}) {
  const dot = useDmStatusDot(member, viewerMayAct, nowMs);
  const kind = member === null ? "unknown" : member.kind;
  return (
    <AvatarStatus
      face={DM_AVATAR_PX}
      tone={dot?.tone ?? null}
      kind={kind === "agent" ? "agent" : "human"}
      dotTestId="dm-peer-dot"
      data-testid="dm-avatar"
      data-avatar-kind={kind}
      data-status-tone={dot?.tone}
      title={dot ? statusDotTooltip(dot) : undefined}
    >
      <DmFace member={member} px={DM_AVATAR_PX} />
    </AvatarStatus>
  );
}

/** DM 행의 얼굴. 코메토는 일하는 동안 몸으로 선다(#8097): 24 자리에 34로 넘쳐 서고 행의 높이는 그대로다. 끝나면 이 얼굴로 돌아온다. */
export function DmRowFace({ turns, ...face }: Parameters<typeof DmAvatar>[0] & { turns: readonly AgentWorkingSignal[] }) {
  const { member } = face;
  if (!wearsCometto(member)) return <DmAvatar {...face} />;
  return <ComettoSpot place="list" turn={turns.find((turn) => uuidEq(turn.memberId, member!.id)) ?? null} face={<DmAvatar {...face} />} />;
}

/**
 * 행의 링크가 읽는 **숨은 글**: 상태 점이 눈에 보이는 말을 대신하므로(글자 라벨은 행에서 뺐다) 접근 가능한 이름이 그
 * 사실을 이어서 말한다. 쉼표로 이어 `이도현, 자리 비움` 꼴이다(행의 `이름, 뜻` 이름 꼴과 같다). 점과 같은 훅을 읽는다.
 */
export function DmStatusText({
  member,
  mayAct,
  nowMs,
}: {
  member: RosterMember | null;
  mayAct: boolean;
  nowMs: number;
}) {
  const dot = useDmStatusDot(member, mayAct, nowMs);
  return dot ? <span className="sr-only">{`, ${dot.label}`}</span> : null;
}

/** 같은 두 얼굴을 목록, 대화 위쪽, 정보 판에 비스듬히 놓아요. */
export function GroupDmFaces({ channel, directory, selfId, place }: {
  channel: Channel;
  directory: Directory;
  selfId: string;
  place: "list" | "head" | "info";
}) {
  const faces = groupDmFaces(channel, directory, selfId);
  const px = place === "list" ? 16 : place === "head" ? 18 : DM_AVATAR_PX;
  return (
    <span aria-hidden="true" data-head-icon="faces" data-testid="group-dm-faces"
      className={cn("relative inline-flex shrink-0 items-center justify-center",
        place === "list" ? "size-6" : place === "head" ? "size-head-face" : "size-field")}>
      {faces.map((member, index) => (
        <span key={member.id} data-member-id={member.id}
          className={cn(faces.length > 1 && (index ? "absolute bottom-0 end-0 rounded-full ring-1 ring-surface" : "absolute start-0 top-0"))}>
          <DmFace member={member} px={px} />
        </span>
      ))}
    </span>
  );
}
