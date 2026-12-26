import {comettoEndOf} from '@momo/core/features/cometto/doing';
import {comettoSpoken} from '@momo/core/features/cometto/spoken';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {useStyles} from '../../design/theme';
import {COMETTO_WORK, font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {ComettoSpot, wearsCometto, type ComettoTurn} from '../agents/ComettoSpot';
import {endedRunResult} from '../agents/endedRuns';
import {agentTurnsInChannel, useAgentWorkingSignals} from '../agents/workingSignal';

// =============================================================================
// 대화의 하는 일 줄 (#8097, 확정 시안 「일하는 코메토」의 대화). 답이 나타날 자리에 코메토가 온몸(48)으로 앉아 일하고, 곁에 지금 하는 일을 한마디 적는다.
//
// 하는 일은 초 단위로 바뀐다. **이 줄이 스스로 듣는다**: 목록의 항목에 실으면 그 박자로 목록 전체가 다시 그려진다(`WorkingRow` 의 계약 그대로).
//
// 답은 이 줄 위에 선다. 턴이 끝나면 말이 먼저 지고(더는 하고 있지 않다) 코메토가 한 번 신난 뒤 줄이 걷힌다(`useComettoFinale`). 줄이 걷히며 대화가 내려오는
// 것은 예전과 같고, 그때가 한 바퀴 늦어질 뿐이다.
// =============================================================================

export function ComettoWorkingRow({channelId, memberId, name}: {channelId: string; memberId: string; name: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const signal = agentTurnsInChannel(useAgentWorkingSignals(), channelId, Date.now()).find(each => each.memberId.toLowerCase() === memberId.toLowerCase());
  const turn = useRef<ComettoTurn>({state: 'working'});
  if (signal !== undefined) turn.current = signal;
  const over = signal === undefined && endedRunResult(turn.current.runId) !== undefined;
  const what = signal?.headlines[0]?.trim() || signal?.server?.latestStage?.trim() || '';
  return (
    <View
      accessible={!over}
      accessibilityElementsHidden={over}
      importantForAccessibility={over ? 'no-hide-descendants' : 'auto'}
      accessibilityLabel={what === '' ? formatMessage('chat.working.spoken', {name}) : comettoSpoken(formatMessage, name, what)}
      style={styles.row}
      testID={`working-row-${memberId}`}>
      <ComettoSpot
        turn={over ? null : turn.current}
        place="talk"
        size={COMETTO_WORK.talk}
        room={COMETTO_WORK.talk}
        live
        onOver={() => finales.forEach(finish => finish())}
      />
      {over ? null : (
        <Text numberOfLines={2} style={styles.what} testID="cometto-doing">
          {what === '' ? formatMessage('chat.working.body') : what}
        </Text>
      )}
    </View>
  );
}

/** 마지막 모습을 기다리는 화면. 보통 하나다. */
const finales = new Set<() => void>();
/** 줄이 화면 밖이라 마지막 모습이 없으면 이때 걷는다. */
const FINALE_MOST_MS = 8_000;

/** 자리표시의 열쇠(`turnPlaceholderKey`)에서 방금 끝난 코메토를 마지막 모습이 끝날 때까지 남긴다. 무엇으로 끝났는지 모르면 남기지 않는다. */
export function useComettoFinale(channelId: string, key: string, turns: readonly AgentWorkingSignal[], directory: Directory): string {
  const cometto = directory.members.find(wearsCometto)?.id.toLowerCase();
  const on = cometto !== undefined && key.split('|').includes(cometto);
  const run = useRef<string | undefined>(undefined);
  if (on) run.current = turns.find(turn => turn.memberId.toLowerCase() === cometto)?.runId;
  const [was, become] = useState({channelId, on, stays: false});
  if (was.channelId !== channelId || was.on !== on) {
    become({channelId, on, stays: was.channelId === channelId && was.on && comettoEndOf(endedRunResult(run.current)) !== null});
  }
  const {stays} = was;
  useEffect(() => {
    if (!stays) return undefined;
    const finish = () => become(now => ({...now, stays: false}));
    const timer = setTimeout(finish, FINALE_MOST_MS);
    finales.add(finish);
    return () => {
      clearTimeout(timer);
      finales.delete(finish);
    };
  }, [stays]);
  return stays && !on && cometto !== undefined ? [key, cometto].filter(Boolean).join('|') : key;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row', alignItems: 'center', gap: COMETTO_WORK.gap, paddingTop: COMETTO_WORK.top, paddingBottom: COMETTO_WORK.bottom,
      paddingLeft: COMETTO_WORK.left, paddingRight: space.lg,
    },
    what: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, color: color.agent},
  });
