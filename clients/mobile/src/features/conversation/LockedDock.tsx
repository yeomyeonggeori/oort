import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Image, StyleSheet, useWindowDimensions, View} from 'react-native';

import {OutlineButton, Sentence} from '../../design/atoms';
import {GlassSurface} from '../../design/glass';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {MOD} from '../moderation/moderationDesign';
import {useBlock} from '../moderation/useBlock';
import {composerFloat, CONV} from './convDesign';
import {COPY_RECEIPT_MS, copyText} from './copy';
import {useDraftBody} from './drafts';
import type {RoomDoor} from './roomDoor';

/**
 * 새 말을 할 수 없는 1:1의 칸 (ADR-0241 D6 · D11, 시안 「신고와 차단」 물음 5).
 *
 * 막힌 쪽은 한 문장뿐이다: 까닭도, 빨간 표시도 없다. 떠나거나 멈춘 사람과의 1:1도 글자까지 같다. 막은 쪽에만 이름과 「차단 풀기」가 선다. 쓰던 글은
 * 버리지 않고 칸 위에 두고, 풀리면 입력칸이 그대로 다시 읽는다(`drafts.ts`).
 */
export function LockedDock({surface, directory, draftKey, blockedPeerId, releasing = false}: Partial<Pick<RoomDoor, 'releasing'>> & Pick<RoomDoor, 'blockedPeerId'> & {
  surface: 'composer' | 'thread-composer';
  directory: Directory;
  /** 쓰던 글의 자리. 입력칸이 쓰는 것과 같다. */
  draftKey: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {width, fontScale} = useWindowDimensions();
  const unsent = useDraftBody(draftKey);
  return (
    <View pointerEvents="box-none" style={[styles.dock, {marginHorizontal: composerFloat(width, fontScale)}]} testID={`${surface}-locked`}>
      {unsent.trim() === '' ? null : <Unsent text={unsent} />}
      {blockedPeerId === null ? (
        <View accessible accessibilityLiveRegion="polite" style={[styles.bar, styles.shut]} testID="door-locked">
          <Sentence style={styles.shutText}>{t('moderation.dm.locked')}</Sentence>
        </View>
      ) : (
        <Mine memberId={blockedPeerId} directory={directory} releasing={releasing} />
      )}
    </View>
  );
}

function Mine({memberId, directory, releasing}: {memberId: string; directory: Directory; releasing: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {unblock, busy: sending, error} = useBlock(memberId);
  const busy = sending || releasing;
  const name = memberFor(directory, memberId)?.displayName ?? t('moderation.block.left');
  useEffect(() => {
    if (error !== null) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);
  return (
    <>
      {error === null ? null : <Sentence accessibilityRole="alert" style={styles.error} testID="door-error">{error}</Sentence>}
      <GlassSurface radius={CONV.composerRadius} style={[styles.bar, styles.mine]} testID="door-mine">
        <Image source={MODERATION_ICONS.ban} style={styles.ban} accessibilityElementsHidden />
        <Sentence style={styles.mineText}>{t('moderation.block.done', {name})}</Sentence>
        <OutlineButton
          size="small"
          label={t('moderation.block.undo')}
          busyLabel={t('moderation.block.undoBusy')}
          busy={busy}
          onPress={() => unblock()}
          testID="door-unblock"
        />
      </GlassSurface>
    </>
  );
}

function Unsent({text}: {text: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    AccessibilityInfo.announceForAccessibility(t('hostedAgents.invite.copied'));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPY_RECEIPT_MS);
  };
  return (
    <View style={styles.kept} testID="door-unsent">
      <View style={styles.keptText}>
        <Sentence style={styles.keptName}>{t('moderation.dm.unsent')}</Sentence>
        <Sentence numberOfLines={MOD.keptLines} style={styles.keptBody} testID="door-unsent-text">{text}</Sentence>
      </View>
      <OutlineButton size="small" label={t(copied ? 'hostedAgents.invite.copied' : 'settings.copy.label')} onPress={() => void copy()} testID="door-copy" />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    dock: {paddingTop: CONV.composerTopAir, gap: space.sm},
    bar: {minHeight: 2 * CONV.composerRadius, borderRadius: CONV.composerRadius},
    shut: {alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xl, paddingVertical: space.sm, backgroundColor: color.surfacePressed},
    shutText: {fontSize: font.body, lineHeight: line.heading, fontWeight: '500', color: color.textMuted, textAlign: 'center'},
    mine: {flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: space.sm, paddingLeft: space.xl, paddingRight: space.sm},
    ban: {width: MODERATION_ICON_SIZE.ban, height: MODERATION_ICON_SIZE.ban, tintColor: color.danger},
    mineText: {flex: 1, minWidth: 0, fontSize: font.label, lineHeight: line.label, fontWeight: '500', color: color.text},
    error: {paddingHorizontal: space.lg, fontSize: font.label, lineHeight: line.label, color: color.danger},
    kept: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingVertical: space.sm,
      paddingLeft: space.lg,
      paddingRight: space.sm,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    keptText: {flex: 1, minWidth: 0},
    keptName: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.textMuted},
    keptBody: {fontSize: font.body, lineHeight: line.heading, color: color.text},
  });
