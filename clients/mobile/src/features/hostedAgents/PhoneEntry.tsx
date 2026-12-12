import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useState} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {PressSurface} from '../../design/huddleParts';
import {OutlineButton} from '../../design/atoms';
import {AI_CONNECT_ICONS, CONV_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {phoneEntry as spec, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useOnline} from '../inbox/useOnline';

export type RosterState = 'loading' | 'error' | 'ready';

// 등록을 실행하지 않는 폰 안내만 다룬다. 등록 정책 조회는 en-E4에서 제공한다.
export function usePhoneEntry(directory: Directory, viewerId?: string, state: RosterState = 'ready') {
  const t = useFormatMessage();
  const s = useStyles(styles);
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const viewer = memberFor(directory, viewerId);
  const role = viewer?.role;
  const visible = viewer?.kind === 'human' && viewer.status === 'active' &&
    (role === 'member' || role === 'owner' || role === 'admin');
  useEffect(() => {
    if (!visible || state !== 'ready') setOpen(false);
  }, [visible, state]);
  const row = state !== 'ready' ? (
    <Text accessibilityLiveRegion="polite" style={s.status}>
      {state === 'loading' ? t('common.state.loading') : t('connection.load.membersTitle')}
    </Text>
  ) : visible ? (
    <PressSurface testID="phone-entry" accessibilityRole="button" disabled={!online}
      accessibilityState={{disabled: !online}} onPress={() => setOpen(true)}
      style={s.row}>
      <View style={s.tile}><Image source={CONV_ICONS.plus} style={s.plus} /></View>
      <View style={s.column}>
        <View style={s.heading}>
          <Text style={s.title}>{t('hostedAgents.entry.title')}</Text>
          <View style={s.chip} testID="phone-entry-chip">
            <Image source={AI_CONNECT_ICONS.laptop} style={s.laptop} />
            <Text style={s.tag}>{t('hostedAgents.entry.desktop')}</Text>
          </View>
        </View>
        <Text style={s.meta}>{t(online ? 'hostedAgents.entry.detail' : 'hostedAgents.entry.offline')}</Text>
      </View>
    </PressSurface>
  ) : null;
  return {row, showing: open && visible && state === 'ready', close: () => setOpen(false)};
}

export function MentionGuide({onClose}: {onClose: () => void}) {
  const t = useFormatMessage();
  return (
    <PageSheet height="fit" onClose={onClose} accessibilityLabel={t('hostedAgents.entry.guideTitle')}
      scrimLabel={t('common.action.close')}>
      <DesktopGuide />
    </PageSheet>
  );
}

export function DesktopGuide() {
  const t = useFormatMessage();
  const s = useStyles(styles);
  const close = usePageSheetClose();
  return (
    <SheetScroll contentContainerStyle={s.guide} testID="desktop-guide">
      <Text accessibilityRole="header" style={s.head}>{t('hostedAgents.entry.guideTitle')}</Text>
      <Text style={s.reason}>{t('hostedAgents.entry.guideReason')}</Text>
      <View style={s.steps}>
        {(['hostedAgents.entry.guideChannel', 'hostedAgents.entry.guideMention'] as const).map((key, i) => (
          <View key={key} style={s.step}>
            <Text style={s.number}>{i + 1}.</Text><Text style={s.instruction}>{t(key)}</Text>
          </View>
        ))}
      </View>
      <Text style={s.meta}>{t('hostedAgents.entry.guideCard')}</Text>
      <OutlineButton label={t('common.action.close')} onPress={() => close?.()} testID="desktop-guide-close" />
    </SheetScroll>
  );
}

const styles = (p: Palette) => StyleSheet.create({
  status: {...spec.label, color: p.textMuted, padding: space.md},
  row: {flexDirection: 'row', gap: spec.gap, paddingVertical: spec.gap, paddingHorizontal: space.md,
    borderTopColor: p.border, borderTopWidth: StyleSheet.hairlineWidth},
  tile: {width: spec.tile, height: spec.tile, borderRadius: spec.tileRadius, backgroundColor: p.surfaceMuted,
    alignItems: 'center', justifyContent: 'center'},
  plus: {width: spec.plus, height: spec.plus, tintColor: p.text},
  column: {flex: 1},
  heading: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, alignItems: 'center'},
  title: {...spec.label, color: p.text, fontWeight: '600', flexShrink: 1},
  chip: {flexDirection: 'row', alignItems: 'center', maxWidth: '100%', gap: space.xs, paddingHorizontal: space.sm,
    minHeight: spec.chipHeight, borderRadius: radius.badge, backgroundColor: p.surfaceMuted},
  laptop: {width: spec.laptop, height: spec.laptop, tintColor: p.textMuted},
  tag: {...spec.meta, color: p.textMuted, fontWeight: '500', flexShrink: 1},
  meta: {...spec.meta, color: p.textMuted},
  guide: {gap: spec.gap, paddingHorizontal: spec.inset},
  head: {...spec.body, fontWeight: '600', color: p.text},
  reason: {...spec.label, color: p.textMuted},
  steps: {gap: spec.stepsGap},
  step: {flexDirection: 'row'},
  number: {...spec.label, color: p.text, minWidth: spec.stepIndent},
  instruction: {...spec.label, color: p.text, flex: 1},
});
