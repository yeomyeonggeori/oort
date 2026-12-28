import { BellOff, Hash, Lock, Pin, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { statusDotTooltip, type StatusDot } from "@momo/core/features/presence/statusDot";
import { dmCompany, dmFace, dmPersonWithAgents, type Directory } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { AvatarStatus } from "@/features/presence/AvatarStatus";
import { useHumanPresenceDot } from "@/features/presence/useHumanPresenceDot";
import { DM_AVATAR_PX, DmFace, HEAD_AVATAR_PX } from "@/features/sidebar/DmAvatar";
import { useChannelStarred } from "@/features/sidebar/starredChannels";
import { useCustomStatusView } from "@/features/sidebar/useCustomStatusView";
import { useDmStatusDot } from "@/features/sidebar/useDmStatusDot";
import { memberFor } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 대화 머리의 이름 알약 안에 서는 것들 (#8126 ④ A, ADR-0189 증보 10).
//
//   맨 앞   채널은 # · 자물쇠, 1:1은 상대의 얼굴 28 + 상태 점, 여럿은 겹친 얼굴 둘. 얼굴은 목록의 줄과 같은 그림이다(`DmFace`). 에이전트가 함께 있어도
//          얼굴은 **사람**의 것이고, 그때는 얼굴이 그 사람의 프로필을 연다.
//   이름    1:1은 상대의 프로필을 여는 단추, 에이전트가 함께 있으면 이름과 이름표가 한 단추이고 그 판을 연다(`DmAgentsPanel.tsx`). 넓은 창에서는
//          알약 전체가 그 단추의 누르는 면이다(`head-name-button`).
//   표시    이름 바로 옆에 고정 → 알림 끔.
//   한 마디 상대가 쓴 상태 글이 먼저, 없으면 「자리 비움」 · 「방해 금지」 · 「오프라인」. 이모지만 골랐으면 그 뒤에 낱말이 붙는다. 「온라인」은 점이
//          말한다. 여럿은 「N명」.
//
// 점과 글은 한 판정(`useHeadDot`)을 읽는다. 모르면(명부나 생존 판정이 아직 안 왔으면) 점도 글도 없다. 눈에 보이는 글이 없어도 상태 낱말은 숨은 글로
// 늘 읽힌다. 상태를 읽는 훅이 여기 모여 있어, 상태가 바뀔 때 대화 화면 전체가 다시 그려지지 않는다.
// =============================================================================

/** 사람은 스스로 정한 상태와 접속 여부, 에이전트는 서버의 생존 판정. 모르면 `null`이다. */
function useHeadDot(member: RosterMember | null, mayAct: boolean): StatusDot | null {
  const human = useHumanPresenceDot(member);
  const agent = useDmStatusDot(member?.kind === "agent" ? member : null, mayAct, 0);
  return member?.kind === "agent" ? agent : human;
}

function PeerFace({ member, mayAct }: { member: RosterMember | null; mayAct: boolean }) {
  const dot = useHeadDot(member, mayAct);
  return (
    <AvatarStatus
      face={HEAD_AVATAR_PX}
      tone={dot?.tone ?? null}
      kind={member?.kind === "agent" ? "agent" : "human"}
      dotTestId="head-peer-dot"
      aria-hidden="true"
      data-head-icon="face"
    >
      <DmFace member={member} px={HEAD_AVATAR_PX} />
    </AvatarStatus>
  );
}

/** 이름 앞의 그림. `channel`이 없으면(측정용 화면 · 아직 모르는 대화) #이다. */
export function ChannelHeadMark({
  channel,
  directory,
  selfId,
  mayAct,
  onOpenProfile,
}: {
  channel: Channel | null | undefined;
  directory: Directory;
  selfId: string;
  /** 보는 사람이 에이전트의 생존 경고에 할 수 있는 일이 있는가(owner/admin). */
  mayAct: boolean;
  /** 에이전트가 함께 있는 대화의 얼굴을 누르면 그 사람의 프로필이다. 1:1은 이름 단추가 연다. */
  onOpenProfile: (memberId: string, anchor: HTMLElement) => void;
}) {
  const formatMessage = useFormatMessage();
  if (channel?.kind === "dm") {
    const company = dmCompany(channel, directory, selfId);
    const person = dmPersonWithAgents(channel, directory, selfId)?.person;
    if (person)
      return (
        <button
          type="button"
          data-head-icon="face"
          data-testid="dm-face-profile"
          aria-label={formatMessage("chat.shell.openProfile", { name: person.displayName })}
          onClick={(event) => onOpenProfile(person.id, event.currentTarget)}
          className="head-face-button press focus-visible:focus-ring"
        >
          <PeerFace member={person} mayAct={mayAct} />
        </button>
      );
    if (company === null || company.peopleIds.length === 1)
      return <PeerFace member={dmFace(channel, directory, selfId)} mayAct={mayAct} />;
    // 여럿이면 사람의 얼굴이다. 사람이 나뿐인 대화만 에이전트들의 얼굴이다.
    const faces = company.peopleIds.length > 0 ? company.peopleIds : company.agents.map((agent) => agent.id);
    return (
      <span aria-hidden="true" className="head-faces shrink-0" data-head-icon="faces">
        {faces.slice(0, 2).map((id) => (
          <DmFace key={id} member={memberFor(directory, id)} px={DM_AVATAR_PX} />
        ))}
      </span>
    );
  }
  const Icon = channel?.kind === "private" ? Lock : Hash;
  return (
    <span aria-hidden="true" className="shrink-0 text-ink" data-head-icon="">
      <Icon className="size-4" />
    </span>
  );
}

/** 상태 글 한 줄. 글이 있으면 이모지는 꾸밈이라 읽지 않는다. */
function useMood(member: RosterMember | null): { emoji?: string; text?: string } | null {
  return useCustomStatusView(member?.kind === "human" ? member : null).visible;
}

/** 이름에 마우스를 올리면 뜨는 한 줄: 전체 이름(핸들 · 함께 있는 에이전트까지)과 상태. 점의 뜻을 낱말로 확인하는 자리다. */
export function useHeadTitle(member: RosterMember | null, label: string, mayAct: boolean): string {
  const dot = useHeadDot(member, mayAct);
  const mood = useMood(member);
  return [label, dot && statusDotTooltip(dot), mood && [mood.emoji, mood.text].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(" · ");
}

/** 1:1 대화의 이름: 누르면 상대의 프로필이다. */
export function DmNameButton({
  peer,
  label,
  mayAct,
  onOpen,
  children,
}: {
  peer: RosterMember;
  label: string;
  mayAct: boolean;
  onOpen: (anchor: HTMLElement) => void;
  children: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const title = useHeadTitle(peer, label, mayAct);
  return (
    <button
      type="button"
      data-testid="dm-profile-trigger"
      aria-label={formatMessage("chat.shell.openProfile", { name: label })}
      title={title}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        "head-name-button min-w-0 truncate rounded-sm press focus-visible:focus-ring",
        peer.kind === "agent" ? "text-agent" : "text-ink"
      )}
    >
      {children}
    </button>
  );
}

function Flag({ icon: Icon, label, testId }: { icon: LucideIcon; label: string; testId: string }) {
  return (
    <span className="channel-head-flag wide-only" title={label} data-testid={testId}>
      <Icon aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** 이름 바로 옆: 고정 → 알림 끔. */
export function ChannelHeadFlags({ channel }: { channel: Channel }) {
  const formatMessage = useFormatMessage();
  const starred = useChannelStarred(channel.id);
  return (
    <>
      {starred && <Flag icon={Pin} label={formatMessage("timeline.pins.rowMark")} testId="channel-head-pinned" />}
      {channel.muted && <Flag icon={BellOff} label={formatMessage("channels.menu.muteOff")} testId="channel-head-muted" />}
    </>
  );
}

/** 얼굴의 주인(1:1은 상대, 나 혼자인 대화는 나)의 한 마디와, 눈에 보이지 않아도 늘 읽히는 상태 낱말. */
export function DmHeadNote({ member, mayAct }: { member: RosterMember; mayAct: boolean }) {
  const dot = useHeadDot(member, mayAct);
  const mood = useMood(member);
  const word = dot !== null && dot.tone !== "ok" ? (dot.short ?? dot.label) : null;
  return (
    <>
      {dot !== null && (
        <span
          className="sr-only"
          data-testid={member.kind === "agent" ? "agent-liveness" : "human-presence"}
          data-tone={dot.tone}
        >
          {statusDotTooltip(dot)}
        </span>
      )}
      {mood !== null ? (
        <span
          className="channel-head-note"
          data-mood={[...(mood.emoji ?? ""), ...(mood.text ?? "")].length > 7 ? "long" : undefined}
          data-testid="channel-head-note"
        >
          <span>
            {mood.emoji && <span aria-hidden={mood.text ? true : undefined}>{mood.text || word ? `${mood.emoji} ` : mood.emoji}</span>}
            {mood.text ?? (word && <span aria-hidden="true">{word}</span>)}
          </span>
        </span>
      ) : word !== null ? (
        <span aria-hidden="true" className="channel-head-note" data-testid="channel-head-note">
          <span>{word}</span>
        </span>
      ) : null}
    </>
  );
}

/** 여럿 대화의 「N명」. */
export function GroupHeadNote({ count }: { count: number }) {
  const formatMessage = useFormatMessage();
  return (
    <span className="channel-head-note" data-count="" data-testid="channel-head-note">
      <span>{formatMessage("common.members.count", { count })}</span>
    </span>
  );
}
