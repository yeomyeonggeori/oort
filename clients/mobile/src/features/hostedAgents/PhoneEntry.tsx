import {externalAgentEntry, myExternalAgentsOutsideChannel, type ExternalAgentStart} from '@momo/core/features/hostedAgents/entry';
import {mentionHandleLabel} from '@momo/core/features/routing/helperAliases';
import type {RosterMember} from '@momo/core/lib/api';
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
import {Avatar} from '../conversation/Avatar';
import {useOnline} from '../inbox/useOnline';
import {useRegistrationEnabled} from './queries';

type RosterState = 'loading' | 'error' | 'ready';

export function entryRosterState(query: {isError: boolean; isPending: boolean; data: unknown}): RosterState {
  return query.isError && query.data === undefined ? 'error' : query.isPending ? 'loading' : 'ready';
}

export function usePhoneEntry(
  start: ExternalAgentStart,
  directory: Directory,
  viewerId?: string,
) {
  const t = useFormatMessage();
  const s = useStyles(styles);
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const viewer = memberFor(directory, viewerId) ?? undefined;
  const role = viewer?.kind === 'human' && viewer.status === 'active' ? viewer.role : undefined;
  const entry = externalAgentEntry({
    device: 'phone',
    start,
    role,
    registrationEnabled: useRegistrationEnabled(role && role !== 'guest' ? viewer : undefined),
  });
  const enabled = entry.kind === 'desktopRequired' && online;
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  const row = entry.kind !== 'locked' && entry.kind !== 'desktopRequired' ? null : (
    <PressSurface testID="phone-entry" accessibilityRole="button" disabled={!enabled}
      accessibilityState={{disabled: !enabled}} onPress={() => setOpen(true)}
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
        <Text style={s.meta}>
          {t(entry.kind === 'locked' ? entry.reasonKey :
            online ? 'hostedAgents.entry.detail' : 'hostedAgents.entry.offline')}
        </Text>
      </View>
    </PressSurface>
  );
  return {row, showing: open && enabled, close: () => setOpen(false)};
}

/**
 * E-5a3 · ADR-0162 증보 14 EN1 ②: 「이 채널에 없는 내 에이전트」. 판정은 코어 한 줄뿐이고(명부의 실행 자리 · 주인 · 채널),
 * 게스트 · 역할을 모르는 사람에게는 묶음이 없다. DM · 그룹 DM은 채널 자리에 null을 넘겨 코어가 비운다.
 */
export function absentAgentsFor(directory: Directory, viewerId: string | null | undefined, channelId: string | null) {
  const viewer = memberFor(directory, viewerId ?? undefined);
  const role = viewer?.kind === 'human' && viewer.status === 'active' ? viewer.role : undefined;
  if (!viewerId || !role || role === 'guest') return [];
  return myExternalAgentsOutsideChannel(directory.members, viewerId, channelId);
}

/** 묶음의 줄은 멘션으로 넣지 않는다. 「채널에 추가 요청」은 시트를 연 쪽이 처리를 넘길 때만 선다. */
export function AbsentAgentGroup({agents, directory, query, onRequest}: {
  agents: readonly RosterMember[];
  directory: Directory;
  query: string;
  onRequest?: (agent: RosterMember) => void;
}) {
  const t = useFormatMessage();
  const s = useStyles(styles);
  if (agents.length === 0) return null;
  return (
    <View style={s.group} testID="absent-agent-group">
      <Text accessibilityRole="header" style={s.groupLabel}>{t('hostedAgents.entry.absentGroup')}</Text>
      {agents.map(agent => (
        <View key={agent.id} style={s.absentRow} testID="absent-agent">
          <Avatar directory={directory} memberId={agent.id} />
          <View style={s.column} accessible
            accessibilityLabel={[agent.displayName, mentionHandleLabel(agent, query), t('hostedAgents.entry.absent')].join(' ')}>
            <View style={s.heading}>
              <Text style={s.title} numberOfLines={1}>{agent.displayName}</Text>
              <Text style={s.meta} numberOfLines={1}>{mentionHandleLabel(agent, query)}</Text>
            </View>
            <Text style={s.meta}>{t('hostedAgents.entry.absent')}</Text>
          </View>
          {onRequest ? (
            <OutlineButton size="small" label={t('hostedAgents.entry.addToChannel')}
              onPress={() => onRequest(agent)} testID="absent-agent-request" />
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function MentionGuide({onClose}: {onClose: () => void}) {
  const t = useFormatMessage();
  return (
    <PageSheet height="fit" onClose={onClose} accessibilityLabel={t('hostedAgents.entry.guideTitle')}
      scrimLabel={t('common.action.close')}>
      <DesktopGuide source="mention" />
    </PageSheet>
  );
}

export function DesktopGuide({source}: {source: 'mention' | 'dm'}) {
  const firstStep = source === 'dm' ? 'hostedAgents.entry.guideDm' : 'hostedAgents.entry.guideChannel';
  const t = useFormatMessage();
  const s = useStyles(styles);
  const close = usePageSheetClose();
  return (
    <SheetScroll contentContainerStyle={s.guide} testID="desktop-guide">
      <Text accessibilityRole="header" style={s.head}>{t('hostedAgents.entry.guideTitle')}</Text>
      <Text style={s.reason}>{t('hostedAgents.entry.guideReason')}</Text>
      <View style={s.steps}>
        {([firstStep, 'hostedAgents.entry.guideMention'] as const).map((key, i) => (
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
  group: {borderTopColor: p.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: spec.gap},
  groupLabel: {...spec.meta, color: p.textMuted, fontWeight: '600', paddingHorizontal: space.md},
  absentRow: {flexDirection: 'row', alignItems: 'center', gap: spec.gap, paddingVertical: spec.gap,
    paddingHorizontal: space.md},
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
