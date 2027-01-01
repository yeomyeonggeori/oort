import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import type {RoleLabels} from '@momo/core/features/directory/model';
import type {StatusDot as PeerStatus} from '@momo/core/features/presence/statusDot';
import {channelLabel, dmPeer, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel, type RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useMemo, useState} from 'react';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {personalAgentRows} from '../ai/aiSheetModel';
import {ChannelMediaPage} from '../attachments/ChannelMediaPage';
import {canOfferChannelMedia, useChannelMediaSurfaceEnabled} from '../attachments/channelMediaSurface';
import type {ProfilePhoto} from '../directory/profileHero';
import type {ChannelRowTarget} from '../sidebar/channelRowActions';
import {useChannelRowActions} from '../sidebar/useChannelRowActions';
import {ConversationInfoPage} from './ConversationInfoPage';
import {conversationInfoActionItems} from './conversationMenu';

// =============================================================================
// 다른 대화에서 연 한 사람과의 1:1 프로필 (#8126, owner 2026-12-23 「얼굴 카드의 프로필은 1:1 프로필로」).
//
// 페이지는 대화 정보(`ConversationInfoPage`) 그대로이고, **지금 보던 대화 위에** 한 겹 선다 — 뒤로 가면 보던 대화다. 그 사람과의 1:1 이 있으면 알림 ·
// 사진이 그 대화의 것이고, 없으면 이름과 「메시지」뿐이다. **이 페이지는 대화를 만들지 않는다**(만드는 것은 첫 글을 보낼 때다, `FirstMessagePage`).
//
// 고정한 메시지 · 검색 · 숨기기 · 나가기는 그 대화 안의 일이라 여기 없다 — 「메시지」로 들어가면 있다.
// =============================================================================

/** 이 사람과의 1:1. 여럿이 있는 DM 은 상대가 하나가 아니라 걸리지 않는다. */
export function directChannelWith(
  dms: readonly Channel[],
  memberId: string,
  directory: Directory,
  selfMemberId: string,
): Channel | null {
  return dms.find(dm => uuidEq(dmPeer(dm, directory, selfMemberId)?.id, memberId)) ?? null;
}

export function PersonProfilePage({
  workspaceId,
  selfMemberId,
  member,
  channel,
  directory,
  status,
  nowMs,
  roleLabels,
  email,
  messageBusy,
  messageError,
  onMessage,
  onOpenAgent,
  onEnlargeAvatar,
  covered,
  onClose,
}: {
  workspaceId: string;
  selfMemberId: string;
  member: RosterMember;
  /** 이 사람과의 1:1. 아직 없으면 `null` 이다. */
  channel: Channel | null;
  directory: Directory;
  status: PeerStatus | null;
  nowMs: number;
  roleLabels?: RoleLabels;
  email?: string;
  messageBusy: boolean;
  messageError: string | null;
  /** 메시지를 쓸 수 없는 사람(정지 · 삭제)이면 주지 않는다. */
  onMessage?: () => void;
  onOpenAgent?: () => void;
  onEnlargeAvatar: (photo: ProfilePhoto) => void;
  /** 첫 글 장이 위에 섰다 — 낭독의 경계를 윗장에 넘긴다. */
  covered: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const actions = useChannelRowActions(workspaceId, selfMemberId);
  const {isPending, run, copied} = actions;
  const [mediaOpen, setMediaOpen] = useState(false);
  const media = canOfferChannelMedia(channel, useChannelMediaSurfaceEnabled(workspaceId)) ? channel : null;
  const target = useMemo<ChannelRowTarget | null>(
    () =>
      channel === null
        ? null
        : {
            channel,
            title: channelLabel(formatMessage, channel, directory, selfMemberId),
            muted: channel.muted ?? false,
            mutedUntilMs: channel.mutedUntilMs,
            selfRole: memberFor(directory, selfMemberId)?.role,
            readState: null,
          },
    [channel, formatMessage, directory, selfMemberId],
  );
  const items = useMemo(
    () => (target === null ? [] : conversationInfoActionItems(target, copied, formatMessage)),
    [target, copied, formatMessage],
  );
  const onRun = useCallback(
    (key: ChannelActionKey) => {
      if (target !== null && !isPending(key)) run(target, key);
    },
    [target, isPending, run],
  );
  return (
    <>
      <ConversationInfoPage
        kind="dm"
        title={member.displayName}
        directory={directory}
        items={items}
        confirmingLeave={false}
        isPending={isPending}
        error={messageError ?? actions.error}
        leave={actions.leave}
        onRun={onRun}
        onConfirmLeave={noop}
        onCancelLeave={noop}
        onClose={onClose}
        peer={member}
        editor={{workspaceId, memberId: selfMemberId}}
        peerOnlyMine={personalAgentRows([member], selfMemberId).length > 0}
        status={status}
        nowMs={nowMs}
        roleLabels={roleLabels}
        email={email}
        onMessage={onMessage}
        messageBusy={messageBusy}
        onOpenAgent={member.kind === 'agent' ? onOpenAgent : undefined}
        onEnlargeAvatar={onEnlargeAvatar}
        covered={covered || (mediaOpen && media !== null)}
        media={media === null ? undefined : {workspaceId, channelId: media.id, onOpen: () => setMediaOpen(true)}}
      />
      {mediaOpen && media !== null ? (
        <ChannelMediaPage
          workspaceId={workspaceId}
          channelId={media.id}
          directory={directory}
          nowMs={nowMs}
          archived={false}
          onClose={() => setMediaOpen(false)}
        />
      ) : null}
    </>
  );
}

function noop(): void {}
