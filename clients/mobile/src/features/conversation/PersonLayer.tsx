import {openDmErrorMessage, profileEmail, dmAvailability, type RoleLabels} from '@momo/core/features/directory/model';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {openDirectMessage, uuidEq, type Channel} from '@momo/core/lib/api';
import {useMutation} from '@tanstack/react-query';
import React, {useMemo} from 'react';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {FaceOrigin} from '../directory/faceOrigin';
import {MemberFaceCard} from '../directory/MemberFaceCard';
import type {ProfilePhoto} from '../directory/profileHero';
import {useMemberStatusDot} from '../presence/useMemberStatusDot';
import {useRememberOpenedDm} from '../workspace/queries';
import {FirstMessagePage} from './FirstMessagePage';
import {directChannelWith, PersonProfilePage} from './PersonProfilePage';
import {sendFirstDirectly, type FirstSend} from './useFirstSend';

// =============================================================================
// 대화에서 누른 한 사람 (#8126): 얼굴 카드 → 1:1 프로필 → 메시지. 무엇이 서 있는지는 대화 화면이 쥔다(`PersonView`) — 알림 입구 · 방 바꿈이 한 번에 걷는다.
//
// 카드와 프로필의 「메시지」는 같은 길이다: 1:1 이 있으면 그 대화로, 없으면 첫 글을 쓰는 장으로(그 장이 글을 보낼 때 만든다).
// =============================================================================

export interface PersonView {
  memberId: string;
  view: 'card' | 'profile' | 'first';
  /** 카드가 자랄 얼굴의 자리. */
  from?: FaceOrigin;
  /** 첫 글 장이 프로필 위에 섰다 — 뒤로 가면 프로필이다. */
  overProfile?: boolean;
}

export function PersonLayer({
  person,
  onChange,
  workspaceId,
  channelId,
  selfMemberId,
  peerId,
  dms,
  directory,
  online,
  nowMs,
  roleLabels,
  onOpenInfo,
  onEnter,
  onDelegateWork,
  onOpenAgent,
  onOpenSettings,
  onEnlargeAvatar,
}: {
  person: PersonView;
  onChange: (next: PersonView | null) => void;
  workspaceId: string;
  /** 지금 열려 있는 대화. */
  channelId: string;
  selfMemberId: string;
  /** 지금 대화가 1:1 이면 그 상대. 이 사람의 프로필은 이 대화의 정보 페이지다. */
  peerId: string | null;
  dms: readonly Channel[];
  directory: Directory;
  online: boolean;
  nowMs: number;
  roleLabels?: RoleLabels;
  onOpenInfo: () => void;
  /** 그 대화로 들어간다. 첫 글이 있으면 대화가 선 뒤 화면이 보낸다. */
  onEnter?: (channel: Channel, first?: FirstSend) => void;
  onDelegateWork?: (prefill: {agentMemberId: string; channelId: string}) => void;
  onOpenAgent?: (agent: {memberId: string; displayName: string; handle: string}) => void;
  onOpenSettings?: () => void;
  onEnlargeAvatar: (photo: ProfilePhoto) => void;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const member = memberFor(directory, person.memberId);
  const selfRole = memberFor(directory, selfMemberId)?.role;
  const status = useMemberStatusDot(member, selfRole, nowMs);
  const rememberOpenedDm = useRememberOpenedDm(workspaceId);
  const direct = useMemo(
    () => directChannelWith(dms, person.memberId, directory, selfMemberId),
    [dms, person.memberId, directory, selfMemberId],
  );
  const enter = (channel: Channel, first?: FirstSend) => {
    onChange(null);
    onEnter?.(channel, first);
  };
  // 있는 1:1 을 연다. 숨긴 대화였으면 열린 뒤에 홈이 푼다(`useReopenOpenedDm`).
  const {mutate: reopen, isPending, error} = useMutation({
    mutationFn: () => openDirectMessage(workspaceId, person.memberId),
  });
  if (member === null) return null;

  const message = () => {
    // 여는 사이 카드를 닫았으면 들어가지 않는다(`mutate` 에 건 뒷일은 이 층이 걷히면 불리지 않는다).
    if (direct !== null) reopen(undefined, {onSuccess: opened => enter(opened.channel)});
    else onChange({memberId: member.id, view: 'first', overProfile: person.view === 'profile'});
  };
  const close = () => onChange(null);
  const openAgent =
    member.kind === 'agent' && onOpenAgent !== undefined
      ? () => onOpenAgent({memberId: member.id, displayName: member.displayName, handle: member.handle})
      : undefined;

  if (person.view === 'card') {
    return (
      <MemberFaceCard
        member={member}
        directory={directory}
        selfMemberId={selfMemberId}
        online={online}
        from={person.from ?? null}
        dmPending={isPending}
        dmError={error}
        status={status}
        nowMs={nowMs}
        roleLabels={roleLabels}
        onClose={close}
        onMessage={message}
        onOpenProfile={() => {
          if (peerId !== null && uuidEq(peerId, member.id)) onOpenInfo();
          else onChange({memberId: member.id, view: 'profile'});
        }}
        onDelegate={
          // 지금 이 대화에 있는 에이전트에게만 — 맡긴 일의 답이 이 대화로 온다.
          onDelegateWork !== undefined && ((peerId !== null && uuidEq(peerId, member.id)) || member.channelIds?.some(id => uuidEq(id, channelId)))
            ? () => onDelegateWork({agentMemberId: member.id, channelId})
            : undefined
        }
        onOpenSettings={onOpenSettings}
        onEnlargeAvatar={onEnlargeAvatar}
      />
    );
  }
  return (
    <>
      {person.view === 'profile' || person.overProfile === true ? (
        <PersonProfilePage
          workspaceId={workspaceId}
          selfMemberId={selfMemberId}
          member={member}
          channel={direct}
          directory={directory}
          status={status}
          nowMs={nowMs}
          roleLabels={roleLabels}
          email={profileEmail(selfRole, member) ?? undefined}
          messageBusy={isPending}
          messageError={error === null ? null : openDmErrorMessage(formatMessage, error, member.displayName)}
          onMessage={dmAvailability(member, selfMemberId).kind === 'ready' ? message : undefined}
          onOpenAgent={openAgent}
          onEnlargeAvatar={onEnlargeAvatar}
          covered={person.view === 'first'}
          onClose={close}
        />
      ) : null}
      {person.view === 'first' ? (
        <FirstMessagePage
          workspaceId={workspaceId}
          selfMemberId={selfMemberId}
          member={member}
          directory={directory}
          status={status}
          offline={!online}
          onOpened={(channel, body, options, left) => {
            const first = {channelId: channel.id, body, options};
            if (!left) return enter(channel, first);
            rememberOpenedDm(channel);
            sendFirstDirectly(workspaceId, selfMemberId, first);
          }}
          onClose={() => onChange(person.overProfile === true ? {memberId: member.id, view: 'profile'} : null)}
        />
      ) : null}
    </>
  );
}
