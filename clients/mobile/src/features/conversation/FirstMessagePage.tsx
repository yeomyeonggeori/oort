import {isDmUnavailable} from '@momo/core/features/moderation/dmUnavailable';
import {emptyChannelCopy} from '@momo/core/features/timeline/model';
import {openDmErrorMessage} from '@momo/core/features/directory/model';
import type {StatusDot as PeerStatus} from '@momo/core/features/presence/statusDot';
import type {Directory} from '@momo/core/features/workspace/directory';
import {openDirectMessage, type Channel, type RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {StyleSheet, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {EmptyState, LoadingState, NoticeBlock, Screen} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {EdgeSwipeBack} from '../../nav/EdgeSwipeBack';
import {personalAgentRows} from '../ai/aiSheetModel';
import {conversationGround} from './bubble';
import {consentLine} from '../aiConsent/consentLine';
import {Composer, type ComposerSendOptions} from './Composer';
import {CONV} from './convDesign';
import {ConversationHeader} from './ConversationHeader';
import {ConversationLayout} from './ConversationLayout';
import {channelDraftKey, clearDraft, saveDraft} from './drafts';
import {LockedDock} from './LockedDock';
import {isBlocked, useHidden} from '../moderation/hiddenContext';

// =============================================================================
// 아직 1:1 이 없는 사람에게 쓰는 첫 글 (#8126, owner 2026-12-23 「글을 보내기 전까지 만들지 않기」).
//
// 빈 1:1 대화와 같은 모습이지만 서버에는 아무것도 없다. **보내기를 누를 때** 1:1 을 열고 그 대화로 들어가며, 글은 그 대화의 보내기가 보낸다
// (`useFirstSend`). 보내지 않고 돌아가면 아무 방도 남지 않는다(쓰던 글만 이 기기에 남는다). 1:1 을 열지 못했으면 쓴 글이 입력창에 그대로 돌아오고 까닭이
// 위에 선다.
//
// 첨부 · 이모티콘 · 명령은 대화가 있어야 하는 것이라 여기서는 켜지 않는다.
// =============================================================================

export const firstMessageDraftKey = (memberId: string): string => channelDraftKey(`first-${memberId}`);

export function FirstMessagePage({
  workspaceId,
  selfMemberId,
  member,
  directory,
  status,
  offline,
  onOpened,
  onClose,
}: {
  workspaceId: string;
  selfMemberId: string;
  member: RosterMember;
  directory: Directory;
  status: PeerStatus | null;
  offline: boolean;
  /** 1:1 이 생겼다. 들어가고 보내는 것은 화면의 일이다. `left` 면 사람이 이미 이 장을 떠나서 들어가지 않고 보내기만 한다. */
  onOpened: (channel: Channel, body: string, options: ComposerSendOptions | undefined, left: boolean) => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const draftKey = firstMessageDraftKey(member.id);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<unknown | null>(null);
  // 방이 없어 미리 물을 수 없다: 내가 차단한 사람이면 처음부터, 아니면 새 말을 받지 않는다는 답을 받은 그때 잠근다(ADR-0241 D6). 쓴 글은 초안에 남아 있다.
  const {blocks} = useHidden();
  const mine = isBlocked(blocks, member.id);
  const refused = isDmUnavailable(failure);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const send = useCallback(
    (body: string, options?: ComposerSendOptions) => {
      if (busy.current) return;
      busy.current = true;
      setSending(true);
      setFailure(null);
      // 보내기는 입력창을 비운다. 1:1 을 열기 전까지는 글이 이 자리 하나에만 있다.
      saveDraft(draftKey, body);
      void (async () => {
        let channel: Channel;
        try {
          channel = (await openDirectMessage(workspaceId, member.id)).channel;
        } catch (cause) {
          if (options?.preparedRows) consentLine.abandon(options.preparedRows[0].clientMsgId);
          busy.current = false;
          if (!mounted.current) return;
          setFailure(cause);
          setSending(false);
          return;
        }
        if (options?.preparedRows) consentLine.bind(options.preparedRows[0].clientMsgId, channel.id);
        clearDraft(draftKey);
        onOpened(channel, body, options, !mounted.current);
      })();
    },
    [draftKey, member.id, onOpened, workspaceId],
  );

  const copy = emptyChannelCopy(formatMessage, 'dm', member, null, personalAgentRows([member], selfMemberId).length > 0);
  return (
    <EdgeSwipeBack accessibilityViewIsModal style={styles.overlay} onBack={onClose} enter="push" testID="first-message-pane">
      <Screen style={styles.screen}>
        <ConversationHeader
          title={member.displayName}
          kind="dm"
          peerId={member.id}
          peerStatusTone={status?.tone ?? null}
          peerStatusLabel={status?.label}
          directory={directory}
          onBack={onClose}
          railStatus="connected"
          titleTestID="first-message-title"
        />
        <ConversationLayout
          list={
            <View style={[styles.list, {paddingTop: insets.top + CONV.headHeight}]}>
              {failure !== null && !refused ? (
                <NoticeBlock headline={openDmErrorMessage(formatMessage, failure, member.displayName)} testID="first-message-error" />
              ) : null}
              {sending ? (
                <LoadingState label={formatMessage('chat.pending.sending')} testID="first-message-sending" />
              ) : (
                <EmptyState headline={copy.headline} detail={copy.detail} testID="first-message-empty" />
              )}
            </View>
          }
          composer={
            sending ? null : mine || refused ? (
              <LockedDock surface="composer" directory={directory} draftKey={draftKey} blockedPeerId={mine ? member.id : null} />
            ) : (
              <Composer
                channelLabel={member.displayName}
                dmAgent={member.kind === 'agent' ? member : null}
                recipient="person"
                directory={directory}
                viewerHumanId={selfMemberId}
                offline={offline}
                draftKey={draftKey}
                onSend={send}
              />
            )
          }
        />
      </Screen>
    </EdgeSwipeBack>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    overlay: {position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: color.bg},
    screen: {paddingTop: 0, ...conversationGround(color)},
    list: {flex: 1, paddingHorizontal: space.lg},
  });
