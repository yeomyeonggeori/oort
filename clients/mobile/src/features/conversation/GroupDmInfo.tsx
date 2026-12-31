import {groupDmError, groupDmName} from '@momo/core/features/directory/groupDm';
import {dmCompany, groupDmFaces, memberFor, memberNameParts, missingMemberLabelKey, type Directory} from '@momo/core/features/workspace/directory';
import {renameGroupDm, uuidEq, type Channel, type RosterMember} from '@momo/core/lib/api';
import {useMutation} from '@tanstack/react-query';
import React, {useRef} from 'react';
import {Animated, Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {PrimaryButton, QuietButton, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {ButtonPair, GroupCard, InputPill, ListRow, RowIcon} from '../../design/sheetParts';
import {TapAway} from '../../design/TapAway';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, PRESSED_OPACITY, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {PROFILE_ICONS} from '../directory/profileIcons';
import {useRememberOpenedDm} from '../workspace/queries';
import {Avatar} from './Avatar';
import {GroupDmFaces} from './GroupDmFaces';
import {HeadDrop, useHeadDropPlace} from './HeadDrop';
import {PressModal} from './pressLayer';

export interface GroupInfo {
  channel: Channel;
  selfId: string;
  name: string;
  onAdd?: () => void;
}

/** 1:1 이름 바로 아래에 서는 두 줄. 프로필도 새 대화도 이 판이 걷힌 뒤 연다. */
export function DirectNameMenu({peer, directory, onProfile, onAdd, onClose}: {
  peer: RosterMember;
  directory: Directory;
  onProfile: () => void;
  onAdd: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const place = useHeadDropPlace(null, DM_AGENTS.panelWidth);
  const open = useRef(new Animated.Value(1)).current;
  return (
    <PressModal onClose={onClose} testID="direct-name-menu">
      {lower => (
        <View style={styles.root} accessibilityViewIsModal onAccessibilityEscape={onClose}>
          <TapAway onPress={onClose} testID="direct-name-away" />
          <HeadDrop place={place} open={open} stage="direct" stageTestID="direct-name-actions" testID="direct-name-panel">
            <ListRow leading={<Avatar directory={directory} memberId={peer.id} size={DM_AGENTS.face} />}
              leadingWidth={DM_AGENTS.face} title={peer.displayName} detail={`@${peer.handle}`} accessory="chevron"
              onPress={() => lower(onProfile)} testID="direct-profile" />
            <ListRow leading={<RowIcon source={PROFILE_ICONS.userPlus} />} title={t('memberList.groupDm.add')}
              onPress={() => lower(onAdd)} testID="direct-add" />
          </HeadDrop>
        </View>
      )}
    </PressModal>
  );
}

export function GroupHero({group, directory, size, online, confirming, edit, setEdit}: {
  group: GroupInfo;
  directory: Directory;
  size: number;
  online: boolean;
  confirming: boolean;
  edit: string | null;
  setEdit: (value: string | null) => void;
}): React.JSX.Element {
  const {channel, selfId, name} = group;
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const next = groupDmName(edit ?? '');
  const remember = useRememberOpenedDm(channel.workspaceId);
  const rename = useMutation({
    mutationFn: (value: string | null) => renameGroupDm(channel.workspaceId, channel.id, value),
  });
  function save() {
    if (next === undefined || !online || rename.isPending) return;
    if (next === (channel.name ?? null)) setEdit(null);
    else rename.mutate(next, {onSuccess: room => {
      remember(room);
      setEdit(null);
    }});
  }
  const faces = groupDmFaces(channel, directory, selfId).map(face => face.id);
  return (
    <View style={styles.hero}>
      <GroupDmFaces directory={directory} size={size} ids={faces} />
      {edit !== null && !confirming ? (
        <View style={styles.edit}>
          <InputPill value={edit} autoFocus editable={!rename.isPending}
            onChangeText={value => {setEdit(value); rename.reset();}}
            accessibilityLabel={t('memberList.groupDm.roomName')} onSubmitEditing={save}
            testID="group-name-input" />
          {next === undefined || rename.isError ? (
            <Sentence accessibilityRole="alert" style={styles.error}>
              {t(next === undefined ? 'memberList.groupDm.badName' : groupDmError(rename.error, 'rename'))}
            </Sentence>
          ) : null}
          <ButtonPair
            secondary={<QuietButton label={t('common.action.cancel')} disabled={rename.isPending} onPress={() => setEdit(null)} testID="group-name-cancel" />}
            primary={<PrimaryButton label={t('common.action.save')} disabled={!online || next === undefined} busy={rename.isPending} onPress={save} testID="group-name-save" />}
          />
        </View>
      ) : (
        <View style={styles.nameRow}>
          <Text accessibilityRole="header" style={styles.name} testID="conversation-info-name">{name}</Text>
          {group.onAdd && !confirming && (
            <Pressable accessibilityRole="button" accessibilityLabel={t('memberList.groupDm.roomName')}
              style={({pressed}) => [styles.pencil, pressed && styles.pressed]}
              onPress={() => {rename.reset(); setEdit(channel.name ?? '');}} testID="group-rename">
              <Image source={CONV_ICONS.pencil} style={styles.icon} />
            </Pressable>
          )}
        </View>
      )}
      {!online && <Sentence accessibilityRole="alert" style={styles.error} testID="group-info-offline">{t('memberList.groupDm.offline')}</Sentence>}
    </View>
  );
}

export function GroupRoster({group, directory}: {group: GroupInfo; directory: Directory}): React.JSX.Element {
  const {channel, selfId} = group;
  const t = useFormatMessage();
  const company = dmCompany(channel, directory, selfId);
  const ids = [selfId, ...(company?.peopleIds ?? []), ...(company?.agents.map(agent => agent.id) ?? [])];
  return (
    <GroupCard inset={DM_AGENTS.face} testID="group-members">
      {ids.map(id => {
        const member = memberFor(directory, id);
        const {name, handle} = memberNameParts(directory, id, t(missingMemberLabelKey(directory)));
        return (
          <ListRow key={id} title={handle ? `${name} ${handle}` : name} tone={member?.kind === 'agent' ? 'agent' : 'default'}
            leading={<Avatar ground="muted" directory={directory} memberId={id} size={DM_AGENTS.face} />}
            leadingWidth={DM_AGENTS.face} value={uuidEq(id, selfId) ? t('workspace.directory.self') : undefined}
            testID={`group-member-${id}`} />
        );
      })}
    </GroupCard>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  root: {flex: 1},
  hero: {alignItems: 'center', gap: space.sm},
  edit: {alignSelf: 'stretch', gap: space.sm},
  nameRow: {flexDirection: 'row', alignItems: 'center'},
  name: {flexShrink: 1, textAlign: 'center', fontSize: font.title, fontWeight: '700', color: color.text},
  error: {color: color.dangerText, fontSize: font.label, textAlign: 'center'},
  pencil: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
  pressed: {opacity: PRESSED_OPACITY},
  icon: {width: CONV_ICON_SIZE.pencil, height: CONV_ICON_SIZE.pencil, tintColor: color.textMuted},
});
