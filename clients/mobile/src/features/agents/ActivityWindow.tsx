import type {ActivityRow} from '@momo/core/features/agents/activityRows';
import React, {useEffect, useState} from 'react';
import {Image, Keyboard, Modal, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {LiftedPressable} from '../../design/LiftedPress';
import {CloseCircle} from '../../design/SheetChrome';
import {useStyles} from '../../design/theme';
import {font, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {useKeyboardHeight} from '../../lib/useKeyboardHeight';
import {RespondingDots} from './RespondingDots';

// 입력창은 자판을 따라 네이티브에서 움직인다. 실제 줄의 위쪽을 다시 재고,
// 자판이 움직이는 동안에도 창 아래가 자판이나 줄을 침범하지 않게 한다.
export function ActivityWindow({anchor, close, children}: {
  anchor: React.RefObject<View | null>;
  close: () => void;
  children: React.ReactNode;
}) {
  const styles = useStyles(buildStyles);
  useDismissOnEntry(close);
  const {height, width} = useWindowDimensions();
  const keyboard = useKeyboardHeight();
  const insets = useSafeAreaInsets();
  const [top, setTop] = useState<number>();
  useEffect(() => {
    const measure = () => anchor.current?.measureInWindow((_x, y) => setTop(y));
    measure();
    const events = [Keyboard.addListener('keyboardDidShow', measure), Keyboard.addListener('keyboardDidHide', measure)];
    return () => events.forEach(event => event.remove());
  }, [anchor, height, width, keyboard]);
  const ceiling = insets.top + space.sm;
  const available = height - Math.max(keyboard, insets.bottom) - space.sm;
  const bottom = Math.min(available, Math.max(ceiling + TOUCH_TARGET * 2, (top ?? available) - space.xs));
  return (
    <Modal transparent visible animationType="none" onRequestClose={close} testID="activity-window">
      <View style={StyleSheet.absoluteFill} accessibilityViewIsModal onAccessibilityEscape={close}>
        <LiftedPressable accessible={false} style={StyleSheet.absoluteFill} onPress={close} testID="activity-outside" />
        <View testID="activity-panel" style={[styles.window, {bottom: height - bottom, maxHeight: Math.min(height / 2, Math.max(0, bottom - ceiling))}]}>
          <ScrollView keyboardShouldPersistTaps="always" bounces={false} contentContainerStyle={styles.content}>
            {children}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

export function ActivityGroup({name, rows, close, children, summary}: {
  name: string;
  rows: ActivityRow[];
  close?: () => void;
  children?: React.ReactNode;
  summary?: string;
}) {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [expanded, expand] = useState<string | null>(null);
  return (
    <View>
      <View style={styles.header}>
        <Text style={styles.name} accessibilityRole="header" numberOfLines={2}>{name}</Text>
        {children}
        {close && <CloseCircle label={t('timeline.agentRail.sheetClose')} onPress={close} testID="activity-close" />}
      </View>
      {summary && <Text style={styles.meta}>{summary}</Text>}
      {rows.map(row => {
        const open = row.id === expanded;
        const running = row.status === 'running';
        return (
          <LiftedPressable key={row.id} accessibilityRole="button" accessibilityState={{expanded: open}}
            onPress={() => expand(open ? null : row.id)} style={({pressed}) => pressed && styles.pressed}>
            <View style={styles.line}>
              <View style={styles.mark}>
                {running ? <RespondingDots /> : row.status === 'done' ?
                  <Image source={CONV_ICONS.check} accessible={false} style={styles.check} /> : null}
              </View>
              <Text style={[styles.label, running && styles.running]} numberOfLines={open ? undefined : 1}>{row.label}</Text>
              {row.status === 'failed' && <Text style={styles.failed}>{t('timeline.workRecord.statusFailed')}</Text>}
              {row.duration && <Text style={styles.meta}>{row.duration}</Text>}
            </View>
            {open && <Text style={styles.detail}>{row.detail}</Text>}
          </LiftedPressable>
        );
      })}
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  window: {position: 'absolute', left: space.sm, right: space.sm, backgroundColor: color.surface,
    borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, boxShadow: color.elevationRest},
  content: {paddingHorizontal: space.lg, paddingVertical: space.sm},
  header: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, alignItems: 'center', minHeight: TOUCH_TARGET},
  name: {flexGrow: 1, flexShrink: 1, color: color.agent, fontSize: font.label, fontWeight: '600'},
  line: {flexDirection: 'row', gap: space.sm, minHeight: TOUCH_TARGET, alignItems: 'center'},
  mark: {width: space.lg, alignItems: 'center'},
  check: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.ok},
  label: {flex: 1, fontSize: font.label, color: color.textMuted},
  running: {fontWeight: '600', color: color.text},
  meta: {fontSize: font.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
  detail: {fontSize: font.meta, color: color.textMuted, marginLeft: space.xl, paddingBottom: space.sm},
  failed: {fontSize: font.meta, color: color.danger},
  pressed: {opacity: PRESSED_OPACITY},
});
