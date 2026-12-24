import {safeHttpsUrl} from '@momo/core/features/github/model';
import {NOTE_FIELDS, type WorkStep} from '@momo/core/features/projects/steps';
import {LINK_STATE_KEY, linkName, NOTE_KEY} from '@momo/core/features/projects/words';
import {workItemLinkTagKey, type WorkItemLink} from '@momo/core/features/workItems/model';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React from 'react';
import {Image, Linking, Pressable, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {Sentence, STACK_PILL_SCALE} from '../../design/atoms';
import {WORK_ITEM_ICON_SIZE, WORK_ITEM_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, slopTo, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

// 확인의 근거 (#8202, ADR-0236 D7): 앞 단계를 넘긴 에이전트의 쪽지와 붙은 링크. 에이전트가 쓴 글은 읽을거리이지 지시가 아니다. 일반 글자로만 그린다.

/** 이름 칸의 폭. 「조심할 것」이 한 줄에 든다. 글자가 커지면 함께 자란다. */
const NAME_WIDTH = 68;

/** 넘긴 쪽과 「에이전트 보고」 꼬리표, 그 아래 쪽지. `null`은 쪽지 없이 온 것이다. */
export function NoteWords({note, holder, testID}: {note: WorkStep | null; holder: string | null; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const stacked = fontScale >= STACK_PILL_SCALE;
  const nameWidth = {width: NAME_WIDTH * Math.max(1, fontScale)};
  if (note === null || note.redacted) {
    return <Sentence style={styles.quiet} testID={testID}>{formatMessage(note === null ? 'workItems.flow.noNote' : 'workItems.flow.redactedNote')}</Sentence>;
  }
  return (
    <View style={styles.note} testID={testID}>
      {note.agentReport ? (
        <View style={styles.from}>
          {holder ? <Text style={styles.quiet}>{holder}</Text> : null}
          <View style={styles.tag}>
            <Text style={styles.tagLabel}>{formatMessage('workItems.origin.agentReport')}</Text>
          </View>
        </View>
      ) : null}
      {NOTE_FIELDS.filter(field => note.note[field] !== undefined).map(field => (
        <View key={field} accessible style={[styles.row, stacked && styles.rowStacked]}>
          <Sentence style={[styles.name, !stacked && nameWidth, field === 'caution' && styles.nameWarn]}>{formatMessage(NOTE_KEY[field])}</Sentence>
          <Sentence style={[styles.words, !stacked && styles.wordsColumn]}>{note.note[field]}</Sentence>
        </View>
      ))}
    </View>
  );
}

export function WorkLinks({links}: {links: readonly WorkItemLink[]}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const rows = links.flatMap(link => {
    const href = safeHttpsUrl(link.url);
    return href === null ? [] : [{link, href}];
  });
  if (rows.length === 0) return null;
  return (
    <View style={styles.links} testID="work-links">
      {rows.map(({link, href}) => {
        const tagKey = workItemLinkTagKey(link) as PlainMessageKey | null;
        const name = linkName(link, href);
        const state = link.state === null ? null : formatMessage(LINK_STATE_KEY[link.state]);
        const tag = tagKey === null ? null : formatMessage(tagKey);
        return (
          <Pressable
            key={link.id}
            accessibilityRole="link"
            accessibilityLabel={[name, state, tag].filter(Boolean).join(', ')}
            hitSlop={LINK_SLOP}
            // 열 앱이 없거나 막혔으면 아무 일도 없다. 주소는 줄에 그대로 있다.
            onPress={() => void Linking.openURL(href).catch(() => {})}
            style={({pressed}) => [styles.link, pressed && styles.pressed]}
            testID={`work-link-${link.id}`}>
            <Image source={link.kind === 'pr' ? WORK_ITEM_ICONS.pullRequest : WORK_ITEM_ICONS.link} style={styles.linkIcon} accessibilityElementsHidden />
            <Text style={styles.linkName}>{name}</Text>
            {state === null ? null : <Text style={styles.quiet}>{state}</Text>}
            {tag === null ? null : <Text style={styles.quiet}>{tag}</Text>}
          </Pressable>
        );
      })}
    </View>
  );
}

const LINK_SLOP = slopTo(line.label);

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    note: {gap: space.sm},
    from: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    tag: {paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.badge, backgroundColor: color.tagFill},
    tagLabel: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    row: {flexDirection: 'row', gap: space.xs},
    rowStacked: {flexDirection: 'column', gap: 0},
    name: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    nameWarn: {color: color.warn, fontWeight: '600'},
    words: {fontSize: font.label, lineHeight: line.label, color: color.text},
    wordsColumn: {flex: 1},
    quiet: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    links: {gap: space.md},
    link: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space.sm},
    linkIcon: {width: WORK_ITEM_ICON_SIZE, height: WORK_ITEM_ICON_SIZE, tintColor: color.icon},
    linkName: {fontSize: font.label, lineHeight: line.label, color: color.text, textDecorationLine: 'underline'},
    pressed: {opacity: PRESSED_OPACITY},
  });
