import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {conversationLineFromMessage, conversationLineText, type ConversationLine} from '@momo/core/features/sidebar/latest';
import {fetchMessages, uuidEq, type Message} from '@momo/core/lib/api';
import React from 'react';
import {ActivityIndicator, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../../design/atoms';
import {usePalette, useStyles} from '../../../design/theme';
import {font, line, radius, space, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../../query/useGuardedCachedQuery';
import {Avatar} from '../../conversation/Avatar';
import {timeLabel} from '../../conversation/MessageActionSheet';
import {HomeFace} from './homeParts';
import {isUnread, type HomeRow} from './homeRows';

// =============================================================================
// 꾹 눌러 보는 마지막 몇 마디 (#8126, 확정 시안 phone-ui-b2 08).
//
// **읽음으로 바뀌지 않는다**: 글을 읽어 오기만 하고 읽은 자리는 어디에도 보내지 않는다. 읽은 글은 대화의 캐시에 넣지 않고 카드가 걷히면 버린다(`gcTime: 0`).
// =============================================================================

export const PEEK = {height: 318, least: 150} as const;
const SHOWN = 4;
/** 스레드 답글과 도구 기록이 섞여 있어도 넷이 차게 넉넉히 읽는다. */
const READ = 20;
const FACE = 28;

/** 본류에 보이는 글만, 첫 화면의 한 줄과 같은 말로. */
function lastLines(messages: readonly Message[]): ConversationLine[] {
  return messages
    .map(conversationLineFromMessage)
    .filter((line): line is ConversationLine => line !== null)
    .sort((a, b) => a.seq - b.seq)
    .slice(-SHOWN);
}

export function PeekCard({row, workspaceId, selfMemberId, directory, height}: {
  row: HomeRow;
  workspaceId: string;
  selfMemberId: string;
  directory: Directory;
  height: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const query = useGuardedCachedQuery({
    queryKey: ['home-peek', workspaceId, row.id],
    queryFn: async () => (await fetchMessages(workspaceId, row.row.targetId, {limit: READ})).messages,
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  const lines = query.data === undefined ? [] : lastLines(query.data);
  return (
    <View style={[styles.card, {height}]} testID="home-peek">
      <View style={styles.head}>
        <HomeFace row={row} directory={directory} size={32} ground={palette.surface} plain />
        <Text numberOfLines={1} style={styles.title}>{row.row.title}</Text>
        <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.when}>
          {isUnread(row) ? formatMessage('mobile.home.unread') : row.time}
          {isUnread(row) ? <Text> {row.row.unreadCount}</Text> : null}
        </Text>
      </View>
      <View style={styles.body}>
        {query.data === undefined && !query.isError ? <ActivityIndicator color={palette.textMuted} style={styles.middle} /> : null}
        {query.isError ? <Sentence style={[styles.quiet, styles.middle]}>{formatMessage('mobile.home.peekFailed')}</Sentence> : null}
        {query.data !== undefined && lines.length === 0 ? <Sentence style={[styles.quiet, styles.middle]}>{formatMessage('mobile.home.peekEmpty')}</Sentence> : null}
        {lines.map((message, at) => {
          const mine = uuidEq(message.authorMemberId, selfMemberId);
          const author = memberFor(directory, message.authorMemberId);
          const before = lines[at - 1];
          const first = before === undefined || !uuidEq(before.authorMemberId, message.authorMemberId);
          const words = conversationLineText(formatMessage, message);
          if (words === null) return null;
          if (mine) {
            return (
              <View key={message.id} style={[styles.mine, first && styles.turn]}>
                <View style={[styles.bubble, styles.bubbleMine]}><Text numberOfLines={3} lineBreakStrategyIOS="hangul-word" style={[styles.words, styles.wordsMine]}>{words}</Text></View>
              </View>
            );
          }
          return (
            <View key={message.id} style={[styles.theirs, first && styles.turn]}>
              <View style={styles.faceRoom}>{first ? <Avatar directory={directory} memberId={message.authorMemberId} size={FACE} ground="muted" /> : null}</View>
              <View style={styles.said}>
                {first ? (
                  <Text numberOfLines={1} style={styles.who}>
                    {author?.displayName ?? ''}
                    <Text style={styles.at}>{`  ${timeLabel(message.createdAtMs)}`}</Text>
                  </Text>
                ) : null}
                <View style={styles.bubble}><Text numberOfLines={3} lineBreakStrategyIOS="hangul-word" style={styles.words}>{words}</Text></View>
              </View>
            </View>
          );
        })}
        <View pointerEvents="none" style={styles.veil} />
      </View>
    </View>
  );
}

const VEIL = 24;
const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {borderRadius: radius.card, backgroundColor: color.surface, boxShadow: color.elevationFloat, overflow: 'hidden'},
    head: {flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md},
    title: {flex: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '700', color: color.text},
    when: {fontSize: font.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    body: {flex: 1, justifyContent: 'flex-end', overflow: 'hidden', paddingHorizontal: space.md, paddingBottom: space.lg},
    middle: {marginBottom: 'auto', marginTop: 'auto'},
    quiet: {textAlign: 'center', fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    turn: {marginTop: space.md},
    theirs: {flexDirection: 'row', gap: space.sm, marginTop: space.xs},
    faceRoom: {width: FACE},
    said: {flex: 1, alignItems: 'flex-start', gap: space.xs},
    who: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.text},
    at: {fontWeight: '400', color: color.textMuted},
    mine: {alignItems: 'flex-end', marginTop: space.xs, paddingLeft: space.xl + space.xl},
    bubble: {maxWidth: '100%', borderRadius: radius.row, paddingHorizontal: space.md, paddingVertical: space.sm, backgroundColor: color.surfaceMuted},
    bubbleMine: {backgroundColor: color.accent},
    words: {fontSize: font.label, lineHeight: line.label, color: color.text},
    wordsMine: {color: color.onAccent},
    // 위로 넘친 글이 머리 아래에서 잘려 보이지 않게 녹인다.
    veil: {position: 'absolute', left: 0, right: 0, top: 0, height: VEIL, experimental_backgroundImage: `linear-gradient(180deg, ${color.surface} 0%, ${color.surface}00 100%)`},
  });
