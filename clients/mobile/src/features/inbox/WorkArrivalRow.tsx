import {arrivalTake, type ArrivalStand} from '@momo/core/features/inbox/workArrivals';
import type {ServerWorkArrival} from '@momo/core/features/inbox/serverInbox';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useState} from 'react';
import {Image, StyleSheet, useWindowDimensions, View} from 'react-native';

import {OutlineButton, Sentence, STACK_PILL_SCALE} from '../../design/atoms';
import {FeedListRow} from '../../design/feedRowParts';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {useArmed} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {useTopBandClearance} from '../../design/topBandInset';
import {BUTTON, FEED_ROW, font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useWorkMoves, type WorkMoves} from '../workItemDetail/useWorkMoves';
import type {ArrivalOnScreen} from './useWorkArrivals';

// =============================================================================
// 인박스의 「나에게 온 업무」 한 줄 (#8202, ADR-0236 증보 `#work-arrivals`, 확정 시안 A): 맡음 · 되돌아옴 · 프로젝트에 들어감. 웹 `WorkArrivalRow`와 같은 말이다.
//
// - 되돌린 까닭은 이 줄에 바로 세 줄까지 보인다. 시각은 서버가 주지 않고, 적지도 않는다: 그 사람이 언제 일하는지가 드러난다.
// - **받는 것은 읽은 글이다.** 「받기」가 선 줄은 제목을 줄이지 않는다. 설명이 있거나 그 사이 글이 바뀌었으면 「읽고 받기」로 업무를 연다.
// - 줄이 움직인 바로 뒤에는 누름을 받지 않는다(`useArmed`): 윗줄이 빠지거나 끼거나 낮아져 이 줄이 손 밑으로 왔을 때, 이미 내려오던 누름이 다른 업무를
//   받지 않는다. 윗줄에 선 것(`above`)과 이 줄이 실제로 놓인 자리를 함께 본다: 윗줄이 스스로 펴고 접는 것(묻는 상자, 늦게 온 근거)은 자리로만 안다.
//   화면 위 띠(통화)는 목록을 통째로 밀어서 줄의 자리로는 모른다. 띠가 비우게 한 높이를 함께 본다.
// =============================================================================

const SAYS = {
  assigned: 'workItems.flow.notTaken',
  returned: 'workItems.flow.sentBack',
  joined: 'workItems.flow.joined',
} as const satisfies Record<ServerWorkArrival['kind'], PlainMessageKey>;

export function WorkArrivalRow({stand, above, directory, onOpen, onTake}: {
  stand: ArrivalOnScreen;
  /** 이 줄 위에 선 것들(`todosAbove`). */
  above: string;
  directory: Directory;
  /** 업무를 열거나, 들어간 프로젝트면 「내 업무」를 연다. */
  onOpen: (row: ServerWorkArrival) => void;
  onTake: (stand: ArrivalStand, run: WorkMoves['run']) => Promise<void>;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const {fontScale} = useWindowDimensions();
  const stacked = fontScale >= STACK_PILL_SCALE;
  const {key: id, row, taken, sending} = stand;
  const [top, setTop] = useState(0);
  const joined = row.kind === 'joined';
  const moves = useWorkMoves(workspaceId, joined ? 0 : row.number, row.projectId);
  // 보내는 중에는 단추를 바꾸지 않는다. 그 사이 글이 바뀌었으면 서버가 거절하고, 그 뒤에 바뀐다.
  const take = taken ? null : sending ? 'take' : arrivalTake(stand);
  const title = joined ? row.projectName : row.title;
  const says = formatMessage(taken ? 'workItems.flow.taken' : SAYS[row.kind]);
  const why = row.kind === 'returned' ? row.reason : null;
  const offline = take === 'take' && moves.offline;
  const failure = take === null || sending || moves.failure?.kind !== 'take' ? null : formatMessage(moves.failure.key);

  const buttons = taken && row.kind === 'assigned' ? null : (
    <Buttons
      id={id}
      place={[above, top, take].join('|')}
      look={row.kind !== 'assigned'}
      take={take}
      sending={sending}
      offline={offline}
      onOpen={() => onOpen(row)}
      onTake={() => void onTake(stand, moves.run)}
    />
  );
  // 되돌아온 업무를 아직 받지 않았으면 단추가 둘이라 까닭 아래에 나란히 선다. 받은 뒤에도 그 자리다: 줄이 낮아지면 누르려던 손에 다음 줄이 닿는다.
  const below = stacked || (row.kind === 'returned' && (take !== null || stand.firstText !== null));
  const place = below ? {actions: buttons ?? <View style={styles.kept} />} : joined ? {trailingAction: <View style={styles.beside}>{buttons}</View>} : {aside: buttons};
  return (
    <View onLayout={({nativeEvent}) => setTop(Math.round(nativeEvent.layout.y))} testID={`work-arrival-place-${id}`}>
      <FeedListRow
        lead={row.byMemberId === null ? {kind: 'tile', icon: 'work', tone: 'neutral'} : {kind: 'member', directory, memberId: row.byMemberId}}
        title={title}
        // 처음에 받을 수 있던 줄이다. 받은 뒤에도 줄이지 않는다: 줄이 낮아지면 다음 줄이 손 밑으로 올라온다.
        titleLines={stand.firstText === null ? 2 : 0}
        source={joined ? undefined : row.projectName}
        strong
        preview={taken ? (
          <View style={styles.said}>
            <Image source={CONV_ICONS.check} style={styles.check} />
            <Sentence style={styles.saidWords} testID={`work-arrival-taken-${id}`}>{says}</Sentence>
          </View>
        ) : says}
        previewLines={2}
        previewTestID={`work-arrival-says-${id}`}
        footnote={why === null && !offline && failure === null ? undefined : (
          <View style={styles.notes}>
            {why === null ? null : (
              <View style={styles.why}>
                <View style={[styles.mark, {height: line.label * fontScale}]}>
                  <Image source={CONV_ICONS.revert} style={styles.back} />
                </View>
                <Sentence numberOfLines={3} style={styles.whyWords} testID={`work-arrival-why-${id}`}>{why}</Sentence>
              </View>
            )}
            {offline ? <Sentence style={styles.quiet} testID={`work-arrival-offline-${id}`}>{formatMessage('workItems.offline.writeLater')}</Sentence>
              : failure !== null ? <Sentence style={styles.failed} testID={`work-arrival-failure-${id}`}>{failure}</Sentence> : null}
          </View>
        )}
        {...place}
        onPress={() => onOpen(row)}
        accessibilityLabel={[title, joined ? null : row.projectName, says, why, failure].filter(Boolean).join(', ')}
        testID={`work-arrival-row-${id}`}
        pressTestID={`work-arrival-press-${id}`}
        titleTestID={`work-arrival-title-${id}`}
      />
    </View>
  );
}

function Buttons({id, place, look, take, sending, offline, onOpen, onTake}: {
  id: string;
  place: string;
  look: boolean;
  take: 'take' | 'read' | null;
  sending: boolean;
  offline: boolean;
  onOpen: () => void;
  onTake: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const armed = useArmed(`${place}|${useTopBandClearance()}`);
  return (
    <>
      {look ? <OutlineButton size="small" label={formatMessage('workItems.flow.look')} onPress={armed(onOpen)} testID={`work-arrival-look-${id}`} /> : null}
      {take === 'read' ? <OutlineButton size="small" label={formatMessage('workItems.flow.readAndTake')} onPress={armed(onOpen)} testID={`work-arrival-read-${id}`} /> : null}
      {take === 'take' ? (
        <OutlineButton
          size="small"
          label={formatMessage('workItems.flow.take')}
          busyLabel={formatMessage('common.state.sending')}
          busy={sending}
          disabled={offline}
          onPress={armed(onTake)}
          testID={`work-arrival-take-${id}`}
        />
      ) : null}
    </>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  notes: {gap: FEED_ROW.bodyGap},
  why: {flexDirection: 'row', gap: FEED_ROW.headGap},
  /** 큰 글자에서도 첫 줄의 가운데다. */
  mark: {justifyContent: 'center'},
  back: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.warn},
  whyWords: {flex: 1, fontSize: font.label, lineHeight: line.label, color: color.text},
  said: {flexDirection: 'row', alignItems: 'center', gap: FEED_ROW.headGap},
  check: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.ok},
  saidWords: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.ok},
  quiet: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
  failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
  /** 이름 줄에 프로젝트가 없는 줄은 얼굴 높이의 가운데에 단추가 선다. */
  beside: {minHeight: FEED_ROW.face, justifyContent: 'center'},
  kept: {minHeight: BUTTON.smallHeight},
});
