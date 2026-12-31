import {
  dmRecipients, dmStart, MAX_DM_RECIPIENTS, newGroupDmDraft, seedDmRecipients, toggleDmRecipient,
  type GroupDmDraft,
} from '@momo/core/features/directory/groupDm';
import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import {channelLabel, idKey, isAmbiguousName} from '@momo/core/features/workspace/directory';
import {openDirectMessage, type Channel, type RosterMember} from '@momo/core/lib/api';
import {useMutation} from '@tanstack/react-query';
import React, {useMemo, useRef, useState} from 'react';
import {Image, Keyboard, KeyboardAvoidingView, Pressable, ScrollView, SectionList, StyleSheet, Text, TextInput, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {EmptyState, ErrorState, FailureBanner, LoadingState, PrimaryButton, Screen, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, SHELL_ICONS} from '../../design/icons';
import {PageHeader} from '../../design/SheetChrome';
import {GroupLabel, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, HOME_PANE, PRESSED_OPACITY, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {useSession} from '../../session/useSession';
import {useOnline} from '../inbox/useOnline';
import {useDirectory, useRememberOpenedDm} from '../workspace/queries';
import {Avatar} from './Avatar';
import {GroupDraftPage} from './GroupDraftPage';

interface Props {
  from?: Channel;
  onOpenConversation: (channelId: string, title: string) => void;
  onClose: () => void;
}

export function NewConversationPage(props: Props): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <EdgeSwipeBack accessibilityViewIsModal style={styles.overlay} enter="push" onBack={props.onClose} testID="new-conversation-page">
      <Picker {...props} />
    </EdgeSwipeBack>
  );
}

function Picker({from, onOpenConversation, onClose}: Props): React.JSX.Element {
  const {workspaceId, member: {id: selfId}} = useSession();
  const roster = useDirectory(workspaceId);
  const {directory} = roster;
  const remember = useRememberOpenedDm(workspaceId);
  const online = useOnline();
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const back = useLayerClose() ?? onClose;
  const insets = useSafeAreaInsets();
  const chips = useRef<ScrollView>(null);
  // 명부가 첫 렌더보다 늦어도 사람을 채우되, 사람이 한 번 고친 뒤에는 다시 채우지 않는다.
  const [selection, setPicked] = useState<RosterMember[] | null>(null);
  const picked = selection ?? (from ? seedDmRecipients(from, directory, selfId) : []);
  const nameOf = (person: RosterMember) => isAmbiguousName(directory, person)
    ? `${person.displayName} @${person.handle}` : person.displayName;
  const unavailable = !online || roster.isError;
  const failed = t(online ? 'memberList.groupDm.failed' : 'memberList.groupDm.offline');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<GroupDmDraft | null>(null);
  const candidates = useMemo(() => dmRecipients(directory.members, selfId), [directory, selfId]);
  const sections = useMemo(() => {
    const needle = query.trim().replace(/^@/, '').toLowerCase();
    const matches = candidates.filter(person =>
      person.displayName.toLowerCase().includes(needle) || person.handle.toLowerCase().includes(needle));
    return [
      {title: t('mobile.addMember.kindHuman'), data: matches.filter(person => person.kind === 'human')},
      {title: t('mobile.addMember.kindAgent'), data: matches.filter(person => person.kind === 'agent')},
    ].filter(section => section.data.length);
  }, [candidates, query, t]);

  function open(channel: Channel) {
    remember(channel);
    onClose();
    onOpenConversation(channel.id, channelLabel(t, channel, directory, selfId));
  }
  const direct = useMutation({
    mutationFn: (id: string) => openDirectMessage(workspaceId, id),
  });
  const selected = new Set(picked.map(person => idKey(person.id)));
  const mode = dmStart(picked, selfId);
  const full = picked.length >= MAX_DM_RECIPIENTS;
  const stale = picked.some(person => !candidates.some(item => idKey(item.id) === idKey(person.id)));
  const canStart = online && !roster.isError && !roster.isPending && !direct.isPending &&
    (mode === 'direct' || mode === 'group') && !stale;
  function toggle(person: RosterMember) {
    if (direct.isPending) return;
    const next = toggleDmRecipient(picked, person, selfId);
    if (next.length > picked.length) haptics.selection();
    setPicked(next);
    setQuery('');
    direct.reset();
  }
  function start() {
    if (!canStart) return;
    Keyboard.dismiss();
    if (mode === 'direct') {
      direct.mutate(picked[0]!.id, {onSuccess: result => open(result.channel)});
    } else if (mode === 'group') {
      setDraft(newGroupDmDraft(picked, selfId, () => crypto.randomUUID()));
    }
  }

  return (
    <>
      <KeyboardAvoidingView behavior="padding" style={styles.fill} enabled={!draft}
        accessibilityElementsHidden={!!draft} importantForAccessibility={draft ? 'no-hide-descendants' : 'auto'}
        onAccessibilityEscape={back}>
        <Screen>
          <PageHeader title={t('memberList.groupDm.title')} back={{label: t('chat.header.back'), onPress: back, testID: 'new-conversation-back'}} />
          <ScrollView ref={chips} style={styles.chips} contentContainerStyle={styles.wrap}
            keyboardShouldPersistTaps="always" onContentSizeChange={() => chips.current?.scrollToEnd({animated: false})}
            testID="group-chips">
            <Text style={styles.caption}>{t('memberList.newDm.toLabel')}</Text>
            {picked.map(person => (
              <Pressable key={person.id} accessibilityRole="button" disabled={direct.isPending}
                accessibilityLabel={t('memberList.groupDm.remove', {name: nameOf(person)})}
                onPress={() => toggle(person)} style={({pressed}) => [styles.chip, pressed && styles.pressed]}
                testID={`group-chip-${person.id}`}>
                <Avatar directory={directory} memberId={person.id} size={DM_AGENTS.headFace} />
                <Text numberOfLines={1} style={[styles.chipName, person.kind === 'agent' && styles.agent]}>{nameOf(person)}</Text>
                <Image source={SHELL_ICONS.x} style={styles.x} />
              </Pressable>
            ))}
            <TextInput accessibilityLabel={t('sidebar.newDm.findRecipient')} value={query} onChangeText={setQuery}
              editable={!direct.isPending} style={styles.input} autoCorrect={false} autoCapitalize="none"
              onFocus={() => chips.current?.scrollToEnd({animated: false})} testID="group-find" />
          </ScrollView>
          {stale || full || mode === 'needsHuman' ? (
            <Sentence accessibilityRole="alert" style={styles.note} testID="group-limit">
              {t(stale ? 'memberList.groupDm.unavailable' : full ? 'memberList.groupDm.full' : 'memberList.groupDm.human')}
            </Sentence>
          ) : null}
          <View style={styles.fill}>
            {unavailable && roster.data !== undefined && (
              <FailureBanner message={failed} onRetry={online ? () => void roster.refetch() : undefined} testID="group-roster-notice" />
            )}
            {unavailable && roster.data === undefined ? (
              <ErrorState headline={failed}
                onRetry={() => void roster.refetch()} testID={online ? 'group-load-error' : 'group-offline'} />
            ) : roster.isPending ? (
              <LoadingState label={t('common.state.loading')} testID="group-loading" />
            ) : sections.length === 0 ? (
              <EmptyState headline={t(query.trim() ? 'memberList.groupDm.noMatch' : 'sidebar.newDm.empty')} testID="group-empty" />
            ) : (
              <SectionList sections={sections} stickySectionHeadersEnabled={false}
                keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
                keyExtractor={person => person.id} testID="group-recipients"
                renderSectionHeader={({section}) => <View style={styles.section}><GroupLabel>{section.title}</GroupLabel></View>}
                renderItem={({item}) => {
                  const chosen = selected.has(idKey(item.id));
                  return (
                    <ListRow title={nameOf(item)} tone={item.kind === 'agent' ? 'agent' : 'default'}
                      detail={chosen && item.kind === 'agent' && mode === 'group' ? t('memberList.groupDm.consent') : undefined}
                      leading={<Avatar directory={directory} memberId={item.id} size={AVATAR_SIZE} />}
                      leadingWidth={AVATAR_SIZE} accessibilityRole="checkbox" checked={chosen}
                      trailing={<View style={[styles.mark, chosen && styles.checked]}>
                        {chosen && <Image source={CONV_ICONS.check} style={styles.check} />}
                      </View>}
                      disabled={direct.isPending || (full && !chosen)}
                      onPress={() => toggle(item)} testID={`group-pick-${item.id}`} />
                  );
                }}
              />
            )}
          </View>
          <View style={[styles.footer, {paddingBottom: Math.max(insets.bottom, space.md)}]}>
            {direct.isError && <FailureBanner message={t('memberList.groupDm.failed')} testID="group-open-error" />}
            <PrimaryButton label={t(mode === 'direct' ? 'memberList.groupDm.open' : from ? 'memberList.newDm.startAction' : 'memberList.groupDm.start')}
              disabled={!canStart} busy={direct.isPending} onPress={start} testID="group-start" />
          </View>
        </Screen>
      </KeyboardAvoidingView>
      {draft && <GroupDraftPage draft={draft} directory={directory} workspaceId={workspaceId} selfId={selfId}
        offline={!online} onClose={() => setDraft(null)} onOpened={open} />}
    </>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  overlay: {...StyleSheet.absoluteFill, backgroundColor: color.bg},
  fill: {flex: 1},
  chips: {flexGrow: 0, flexShrink: 1, maxHeight: '35%', marginHorizontal: SAFE_GUTTER, backgroundColor: color.surface, borderRadius: radius.card},
  wrap: {paddingHorizontal: space.md, paddingVertical: space.xs, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.xs},
  caption: {fontSize: font.label, color: color.textMuted},
  chip: {maxWidth: '100%', minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.sm, backgroundColor: color.surfaceMuted, borderRadius: radius.pill},
  chipName: {flexShrink: 1, color: color.text, fontSize: font.label, fontWeight: '600'},
  agent: {color: color.agent},
  x: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.textMuted},
  input: {flexGrow: 1, flexShrink: 1, minWidth: TOUCH_TARGET, minHeight: TOUCH_TARGET, fontSize: font.body, color: color.text},
  pressed: {opacity: PRESSED_OPACITY},
  note: {marginHorizontal: SAFE_GUTTER, padding: space.sm, color: color.text, fontSize: font.label},
  section: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.md},
  mark: {width: HOME_PANE.count, height: HOME_PANE.count, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.pill, borderColor: color.textMuted},
  checked: {backgroundColor: color.primary, borderColor: color.primary},
  check: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.onPrimary},
  footer: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.sm},
});
