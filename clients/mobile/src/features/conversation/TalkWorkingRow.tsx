import {railWord} from '@momo/core/features/agents/activityRail';
import {memberNameParts, missingMemberLabelKey, type Directory} from '@momo/core/features/workspace/directory';
import React from 'react';
import {Pressable, StyleSheet, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {PRESS_VISUAL_DELAY_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {doingLabel, doorHint, useDoingNow} from '../agents/doingNow';
import {RespondingDots} from '../agents/RespondingDots';
import {WorkingRow} from './MessageRow';

/**
 * 에이전트와 1:1의 하는 일 줄 — 코메토가 아닌 에이전트 (#8126). 일하는 동안에는 이 줄 하나만 말하므로(`workBelow.ts`) 비켜선 줄들이 하던 말을 여기서
 * 한다: 지금 하는 일, 도는 점, 소식이 끊긴 것. 누르면 작업 기록이 열린다. 채널의 줄은 `WorkingRow` 그대로다.
 *
 * 마지막 모습이 있는 코메토와 달리 답이 서는 **그 순간에** 걷힌다(`isOver`): 끝났다는 기록까지 기다리면 답이 오른 뒤 줄 하나만큼 도로 내려온다.
 */
export function TalkWorkingRow({channelId, memberId, directory, nowMs, isOver, onOpen}: {
  channelId: string;
  memberId: string;
  directory: Directory;
  nowMs: number;
  /** 이 실행의 답이 섰거나 끝났다는 소식을 보았는가. */
  isOver: (runId: string | undefined) => boolean;
  onOpen: (memberId: string) => void;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const doing = useDoingNow(channelId, memberId, nowMs);
  const {name} = memberNameParts(directory, memberId, formatMessage(missingMemberLabelKey(directory)));
  if (isOver(doing.turn?.runId)) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={doingLabel(formatMessage, name, doing)}
      accessibilityHint={doorHint(formatMessage, name, doing)}
      onPress={() => onOpen(memberId)}
      unstable_pressDelay={PRESS_VISUAL_DELAY_MS}
      style={({pressed}) => pressed && styles.pressed}
      testID={`working-row-${memberId}`}>
      <WorkingRow
        memberId={memberId}
        directory={directory}
        body={
          <View style={styles.doing}>
            <Sentence numberOfLines={2} style={styles.what} testID="talk-doing">
              {doing.what === '' ? railWord('working', formatMessage) : doing.what}
            </Sentence>
            {doing.silent ? null : <RespondingDots />}
          </View>
        }
      />
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pressed: {opacity: PRESSED_OPACITY},
    doing: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    what: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, color: color.textMuted},
  });
