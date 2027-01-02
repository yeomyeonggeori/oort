import {editGroupDmDraft, sendFirstGroupMessage, type GroupDmDraft} from '@momo/core/features/directory/groupDm';
import {channelLabelParts, groupDmFaces, showGroupCount, type Directory} from '@momo/core/features/workspace/directory';
import {createGroupDm, sendMessage, type Channel} from '@momo/core/lib/api';
import {takesFinalForm} from '@momo/core/lib/koreanParticle';
import React, {useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {LoadingState, Screen, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {attachmentSurfaceKey, clearSurface, uploadFirstAttachments, useAttachmentSurface} from '../attachments/draftStore';
import {useMarkRead} from '../inbox/useInbox';
import {Avatar} from './Avatar';
import {conversationGround} from './bubble';
import {Composer} from './Composer';
import {CONV} from './convDesign';
import {ConversationHeader} from './ConversationHeader';
import {ConversationLayout} from './ConversationLayout';

interface Props {
  draft: GroupDmDraft;
  directory: Directory;
  workspaceId: string;
  selfId: string;
  offline: boolean;
  onClose: () => void;
  onOpened: (channel: Channel) => void;
}

export function GroupDraftPage({onClose, ...page}: Props): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [sending, setSending] = useState(false);
  return (
    <EdgeSwipeBack accessibilityViewIsModal style={styles.overlay} enabled={!sending} enter="push" onBack={onClose} testID="group-draft">
      <Draft {...page} onClose={onClose} sending={sending} setSending={setSending} />
    </EdgeSwipeBack>
  );
}

function Draft({draft: initial, workspaceId, directory, selfId, offline, onClose, onOpened, sending, setSending}:
  Props & {sending: boolean; setSending: (value: boolean) => void}): React.JSX.Element {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const back = useLayerClose() ?? onClose;
  const markRead = useMarkRead();
  const [draft, setDraft] = useState(initial);
  const [words, setWords] = useState(initial.blocked);
  const target = {workspaceId, channelId: `group-draft-${draft.clientRequestId}`, deferUpload: true};
  const key = attachmentSurfaceKey(target);
  const {drafts} = useAttachmentSurface(key);
  const lastFiles = useRef<string[]>([]);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearSurface(key);
    };
  }, [key]);

  // 화면에 쓸 이름과 얼굴만 푼다. 아직 이 방을 캐시나 구독에 넣지 않는다.
  const preview: Channel = {
    id: target.channelId, workspaceId, kind: 'dm', isGroup: true, muted: false,
    memberIds: [selfId, ...draft.recipients.filter(person => person.kind === 'human').map(person => person.id)],
  };
  const label = channelLabelParts(t, preview, directory, selfId);
  const agents = draft.recipients.filter(person => person.kind === 'agent');
  const names = agents.map(agent => agent.displayName).join(', ');
  const error = offline ? 'memberList.groupDm.offline' : draft.blocked ? undefined : draft.error;

  async function send(body: string) {
    if (busy.current || offline) return;
    busy.current = true;
    setSending(true);
    const files = drafts.map(file => file.localId);
    const changed = files.length !== lastFiles.current.length || files.some((id, i) => id !== lastFiles.current[i]);
    lastFiles.current = files;
    let next = editGroupDmDraft(draft, body, () => crypto.randomUUID());
    if (changed && next === draft && draft.channel && draft.error) next = {...next, clientMsgId: crypto.randomUUID()};
    const result = await sendFirstGroupMessage(workspaceId, next, {
      createGroupDm,
      async sendMessage(ws, channelId, clientMsgId, text) {
        if (!mounted.current) throw new Error('Draft closed');
        const attachmentIds = files.length ? await uploadFirstAttachments(key, ws, channelId, files) : [];
        if (!mounted.current) throw new Error('Draft closed');
        return sendMessage(ws, channelId, clientMsgId, text.trim(), {attachmentIds});
      },
    }, files.length > 0);
    if (!mounted.current) return;
    if (result.sent) {
      // 내가 만든 줄과 첫 글은 이미 본 것이다. 적지 않으면 방에 들어서자마자 내 글이 「새 메시지」가 된다. 못 적어도 방은 연다.
      await markRead(result.channel.id, result.seq, 'channel_open').catch(() => undefined);
      if (!mounted.current) return;
      onOpened(result.channel);
    } else {
      busy.current = false;
      setDraft(result.draft);
      setWords(result.draft.blocked);
      setSending(false);
    }
  }

  const close = () => { if (!busy.current) back(); };
  return (
    <Screen style={styles.screen}>
      <ConversationHeader title={label.group?.names ?? label.text} kind="dm" directory={directory}
        groupFaceIds={groupDmFaces(preview, directory, selfId).map(person => person.id)}
        memberCount={label.group && showGroupCount(preview, label.group.count) ? t('common.members.count', {count: label.group.count}) : undefined}
        onBack={close} backDisabled={sending} titleTestID="group-draft-title" />
      <ConversationLayout
        resetPanel={sending}
        list={
          <ScrollView keyboardDismissMode="on-drag" onAccessibilityEscape={close}
            contentContainerStyle={[styles.list, {paddingTop: insets.top + CONV.headHeight}]}>
            {agents.length > 0 && (
              <View style={styles.waiting} testID="group-draft-agents">
                <Avatar directory={directory} memberId={agents[0]!.id} size={DM_AGENTS.headFace} />
                <Text style={styles.word}>{t('memberList.groupDm.waiting', {names, josa: takesFinalForm(names) ? 'final' : 'other'})}</Text>
              </View>
            )}
            {sending ? <LoadingState label={t('chat.pending.sending')} testID="group-sending" /> : error ? (
              <Sentence accessibilityRole="alert" style={styles.error} testID="group-send-error">{t(error)}</Sentence>
            ) : null}
          </ScrollView>
        }
        composer={
          <View pointerEvents={sending ? 'none' : 'auto'} accessibilityElementsHidden={sending}>
            <Composer firstRefusal={words} onTyping={words ? () => setWords(undefined) : undefined}
              channelLabel={label.text} recipient="place" viewerHumanId={selfId} directory={directory}
              offline={offline} attachmentTarget={target} firstSendPending={sending}
              placeholder={t('chat.composer.sendMessage')} onSend={body => void send(body)} />
          </View>
        }
      />
    </Screen>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  overlay: {...StyleSheet.absoluteFill, backgroundColor: color.bg},
  screen: {paddingTop: 0, ...conversationGround(color)},
  list: {flexGrow: 1, justifyContent: 'flex-end', paddingHorizontal: SAFE_GUTTER, paddingBottom: space.md, gap: space.sm},
  waiting: {flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs},
  word: {fontSize: font.label, flexShrink: 1, color: color.text},
  error: {fontSize: font.label, textAlign: 'center', color: color.dangerText},
});
