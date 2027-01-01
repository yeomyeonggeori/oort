import {DISPLAY_NAME_MAX_CHARS} from '@momo/core/features/settings/model';
import {TEAM_AI_RENAME_ERROR_COPY} from '@momo/core/features/settings/teamAiCopyKeys';
import {teamAiRenameErrorKind} from '@momo/core/features/settings/teamAiSetup';
import {makeDirectory, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {changeMyDisplayName, removeMyAvatar, renameAgent, type RosterMember} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Image, Linking, ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {PrimaryButton, Screen, Sentence, TextAction} from '../../design/atoms';
import {FaceButton} from '../../design/FaceButton';
import {FormBox, FormBoxTold} from '../../design/FormRow';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {PageHeader} from '../../design/SheetChrome';
import {useStyles} from '../../design/theme';
import {font, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLayerClose} from '../../nav/EdgeSwipeBack';
import {captureSlotGeneration, replacePersistedMember} from '../../storage/secureSession';
import {Avatar} from '../conversation/Avatar';
import {MoreMenu, type MenuOrigin, type MoreMenuRow} from '../conversation/MoreMenu';
import {PRESS_MENU} from '../conversation/pressMenuLayout';
import {useOnline} from '../inbox/useOnline';
import {workspaceKeys} from '../workspace/queries';
import {
  avatarFailureCopy,
  prepareAvatarPhoto,
  uploadAvatarPhoto,
  withMemberName,
  withMyAvatar,
  type AvatarFailure,
  type AvatarPhotoPorts,
  type AvatarSource,
  type PreparedAvatar,
} from './avatarPhoto';
import {nativeAvatarPhotoPorts} from './avatarPhotoNative';
import {faceSquareRadius, faceSquareRingRadius, PROFILE_FACE, useFaceRing} from './ProfileFace';

// =============================================================================
// 프로필 한 장 (확정 시안 3 A 「한 장에서 모두」, #4489 · #4279).
//
// 설정 맨 위의 내 얼굴과, 내가 이름을 바꿀 수 있는 에이전트의 프로필이 같은 장을 연다. 사진과 이름을 여기서 고치고 「저장」 한 번으로 보낸다.
//
//   * **고친 것은 「저장」을 눌러야 나간다.** 고른 사진은 이 장에서 먼저 보이기만 한다. 올리는 길(위치와 촬영 정보 지우기 · 512 · 5MB)은
//     `avatarPhoto.ts` 그대로다.
//   * **이름 먼저, 사진 나중.** 하나가 끝나고 다음이 실패하면 「다시」는 남은 것만 보낸다. 쓰던 값은 그대로 있다.
//   * 내 이름이 바뀌면 명부와 세션을 함께 바꾼다. 설정 · 로그인된 계정 목록은 세션의 이름을 읽는다.
//   * 에이전트는 이름만 고친다. 사진 · 한 줄 소개를 사람이 바꾸는 서버 길이 없어(#3823) 보이기만 한다.
//   * 저장하는 사이 뒤로 가면 보낸 것은 끝까지 가고, 이 장이 걷힌 뒤에는 어디로도 데려가지 않는다.
// =============================================================================

type PhotoDraft = {kind: 'same'} | {kind: 'picked'; photo: PreparedAvatar} | {kind: 'remove'};
const SAME: PhotoDraft = {kind: 'same'};

interface Failure {
  text: string;
  /** 같은 것을 다시 보내 볼 만하다. */
  again?: boolean;
  /** 권한이 꺼져 있다: 「설정 열기」. */
  settings?: boolean;
  /** 이름이 문제다. 칸의 테두리가 함께 말한다. */
  name?: boolean;
}

export function ProfileEditPage({
  workspaceId,
  memberId,
  mine,
  name,
  directory,
  backLabel,
  onBack,
  onSaved,
  ports = nativeAvatarPhotoPorts,
}: {
  workspaceId: string;
  memberId: string;
  /** 내 프로필인가. 아니면 내가 이름을 바꿀 수 있는 에이전트다. */
  mine: boolean;
  /** 저장되어 있는 이름. */
  name: string;
  directory: Directory;
  backLabel: string;
  onBack: () => void;
  /** 모두 저장됐다. 이 장은 스스로 물러난다. */
  onSaved: () => void;
  /** 시험이 바꿔 끼운다. 앱은 네이티브 포트다. */
  ports?: AvatarPhotoPorts;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {width} = useWindowDimensions();
  const faceRing = useFaceRing();
  const client = useQueryClient();
  const online = useOnline();
  const closeLayer = useLayerClose();
  const goBack = closeLayer ?? onBack;
  const member = memberFor(directory, memberId);

  // ---- 쓰던 값 --------------------------------------------------------------------
  /** `null` 이면 손대지 않았다: 저장된 이름이 바뀌면 칸도 따라간다. */
  const [draft, setDraft] = useState<string | null>(null);
  /** 이 장에서 방금 저장한 이름. 명부가 아직 옛 이름이어도 또 보내지 않는다. */
  const [sent, setSent] = useState<string | null>(null);
  const [photo, setPhoto] = useState<PhotoDraft>(SAME);
  const held = useRef<PhotoDraft>(SAME);
  const putPhoto = (next: PhotoDraft) => {
    const before = held.current;
    held.current = next;
    if (before.kind === 'picked') ports.discard(before.photo.uri);
    setPhoto(next);
  };

  const typed = (draft ?? name).trim();
  const nameDirty = draft !== null && typed !== (sent ?? name).trim();
  const dirty = nameDirty || photo.kind !== 'same';

  // ---- 한 번에 하나 ----------------------------------------------------------------
  const running = useRef(false);
  const mounted = useRef(true);
  const [busy, setBusy] = useState<'pick' | 'save' | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const drop = useRef(() => {});
  drop.current = () => {
    if (held.current.kind === 'picked') ports.discard(held.current.photo.uri);
    held.current = SAME;
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // 올리는 중이면 그 일이 끝난 뒤 스스로 지운다.
      if (!running.current) drop.current();
    };
  }, []);

  const run = async (kind: 'pick' | 'save', work: () => Promise<Failure | null>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setFailure(null);
    setBusy(kind);
    let failed: Failure | null = null;
    try {
      failed = await work();
    } finally {
      running.current = false;
      if (mounted.current) setBusy(null);
      else drop.current();
    }
    if (!mounted.current) return false;
    if (failed === null) return true;
    setFailure(failed);
    AccessibilityInfo.announceForAccessibility(failed.text);
    return false;
  };

  const choose = (source: AvatarSource) =>
    void run('pick', async () => {
      const outcome = await prepareAvatarPhoto(source, ports);
      if (outcome.ok) putPhoto({kind: 'picked', photo: outcome.photo});
      else if (!outcome.cancelled) return photoFailure(outcome.failure);
      return null;
    });

  const photoFailure = (failed: AvatarFailure): Failure =>
    failed.kind === 'upload' && !failed.refused
      ? {text: formatMessage('settings.profile.saveFailed'), again: true}
      : {text: avatarFailureCopy(failed), settings: failed.kind === 'denied'};

  const nameFailure = (error: unknown): Failure => {
    const kind = teamAiRenameErrorKind(error);
    return kind === 'other'
      ? {text: formatMessage('settings.profile.saveFailed'), again: true}
      : {text: formatMessage(TEAM_AI_RENAME_ERROR_COPY[kind]), name: true};
  };

  const savable = online && dirty && typed !== '' && busy === null;
  const save = async () => {
    if (!savable) return;
    // 답이 오기 전에 다른 계정으로 옮겨 갔으면 그 계정의 명부와 세션을 건드리지 않는다.
    const holds = captureSlotGeneration();
    const write = (change: (rows: RosterMember[] | undefined) => RosterMember[] | undefined) => {
      if (holds()) client.setQueryData<RosterMember[]>(workspaceKeys.roster(workspaceId), change);
    };
    let changed = false;
    const done = await run('save', async () => {
      if (nameDirty) {
        try {
          const answer = mine
            ? await changeMyDisplayName(workspaceId, typed)
            : await renameAgent(workspaceId, memberId, typed);
          changed = true;
          write(rows => withMemberName(rows, memberId, answer.displayName));
          if (mine && holds()) replacePersistedMember(answer);
          if (mounted.current) {
            setSent(answer.displayName);
            setDraft(answer.displayName);
          }
        } catch (error: unknown) {
          return nameFailure(error);
        }
      }
      const next = held.current;
      if (next.kind === 'picked') {
        const outcome = await uploadAvatarPhoto(workspaceId, next.photo, ports);
        if (!outcome.ok) return photoFailure(outcome.failure);
        changed = true;
        held.current = SAME;
        write(rows => withMyAvatar(rows, memberId, outcome.avatarUrl));
      } else if (next.kind === 'remove') {
        try {
          await removeMyAvatar(workspaceId);
        } catch {
          return {text: formatMessage('settings.profile.saveFailed'), again: true};
        }
        changed = true;
        held.current = SAME;
        write(rows => withMyAvatar(rows, memberId, undefined));
      }
      return null;
    });
    // 서버의 답으로 다시 맞춘다(먼저 바꿔 둔 값이 틀렸다면 여기서 바로잡힌다).
    if (changed && holds()) void client.invalidateQueries({queryKey: workspaceKeys.roster(workspaceId)});
    if (!done) return;
    onSaved();
    goBack();
  };

  // ---- 얼굴과 사진 메뉴 --------------------------------------------------------------
  const faceRef = useRef<View>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [origin, setOrigin] = useState<MenuOrigin | null>(null);
  const saved = member?.avatarUrl !== undefined;
  const shown = photo.kind === 'picked' || (photo.kind === 'same' && saved);
  // 지우기를 고른 동안은 이 장의 얼굴만 첫 글자로 돌아간다.
  const faceDirectory = useMemo(
    () => (photo.kind === 'remove' ? makeDirectory(withMyAvatar(directory.members, memberId, undefined) ?? []) : directory),
    [photo.kind, directory, memberId],
  );
  const face =
    photo.kind === 'picked' ? (
      <Image accessibilityElementsHidden source={{uri: photo.photo.uri}} style={styles.picked} testID="profile-edit-picked" />
    ) : (
      <Avatar
        directory={faceDirectory}
        memberId={memberId}
        size={PROFILE_FACE}
        squareRadius={mine ? undefined : faceSquareRadius(PROFILE_FACE)}
      />
    );
  const openMenu = () => {
    setOrigin(null);
    // 메뉴는 얼굴 아래 가운데에서 자란다. 재기가 답하지 않으면 메뉴만 선다.
    faceRef.current?.measureInWindow?.((_x, y, _w, h) => {
      if (h > 0)
        setOrigin({
          anchor: {x: (width - PRESS_MENU.width) / 2, y, width: PRESS_MENU.width, height: h},
          held: <View style={styles.heldFace}>{face}</View>,
        });
    });
    setMenuOpen(true);
  };
  /** 고르기 창은 이 메뉴가 다 내려간 뒤에 뜬다 — 내려가는 중인 창 위에서는 iOS 가 말없이 안 띄운다(#5417). */
  const source = (from: AvatarSource): MoreMenuRow['press'] => menu =>
    menu.continueIn(() => {
      setMenuOpen(false);
      choose(from);
    });
  const rows: MoreMenuRow[] = [
    {testID: 'profile-edit-library', icon: 'photos', title: formatMessage('settings.avatar.pick'), press: source('library')},
    // 카메라를 못 여는 기기(시뮬레이터 등)에는 줄을 세우지 않는다.
    ...(ports.cameraAvailable()
      ? [{testID: 'profile-edit-camera', icon: 'camera' as const, title: formatMessage('settings.avatar.shoot'), press: source('camera')}]
      : []),
    ...(shown
      ? [{
          testID: 'profile-edit-remove',
          icon: 'trash' as const,
          title: formatMessage('settings.avatar.remove'),
          danger: true,
          press: () => {
            setMenuOpen(false);
            setFailure(null);
            putPhoto(saved ? {kind: 'remove'} : SAME);
          },
        }]
      : []),
  ];

  return (
    // 두 손가락 문지르기는 한 겹만 벗긴다 — 아래의 페이지까지 올라가지 않는다.
    <View onAccessibilityEscape={goBack} style={styles.root} testID="profile-edit-page">
      <Screen>
        <PageHeader
          title={formatMessage('settings.profile.title')}
          back={{label: backLabel, onPress: goBack, testID: 'settings-back'}}
          trailing={
            <PrimaryButton
              size="small"
              label={formatMessage('common.action.save')}
              busy={busy === 'save'}
              disabled={!savable}
              onPress={() => void save()}
              testID="profile-edit-save"
            />
          }
          titleTestID="settings-sub-title"
          testID="settings-sub-header"
        />
        <ScrollView
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={[styles.content, {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg}]}
          keyboardShouldPersistTaps="handled">
          <View style={styles.face}>
            {mine ? (
              <FaceButton
                ref={faceRef}
                icon={CONV_ICONS.camera}
                label={formatMessage('settings.avatar.changeAria')}
                disabled={busy !== null}
                onPress={openMenu}
                style={faceRing}
                testID="profile-edit-face">
                {face}
              </FaceButton>
            ) : (
              <View style={[faceRing, {borderRadius: faceSquareRingRadius(PROFILE_FACE)}]} testID="profile-edit-face">
                {face}
              </View>
            )}
          </View>
          {failure ? (
            <View style={styles.failure} testID="profile-edit-failure">
              <Image accessibilityElementsHidden source={CONV_ICONS.alert} style={styles.failureMark} />
              <Sentence accessibilityRole="alert" style={styles.failureText}>
                {failure.text}
              </Sentence>
              {failure.again ? (
                <TextAction
                  tone="accent"
                  label={formatMessage('settings.profile.saveAgain')}
                  disabled={!savable}
                  onPress={() => void save()}
                  testID="profile-edit-again"
                />
              ) : null}
              {failure.settings ? (
                <TextAction
                  label={formatMessage('directory.profile.openSettings')}
                  onPress={() => void Linking.openSettings()}
                  testID="profile-edit-open-settings"
                />
              ) : null}
            </View>
          ) : null}
          <FormBox
            label={formatMessage('settings.profile.displayNameLabel')}
            value={draft ?? name}
            maxLength={DISPLAY_NAME_MAX_CHARS}
            locked={busy === 'save'}
            invalid={failure?.name === true}
            returnKeyType="done"
            onChangeText={text => {
              setDraft(text);
              setFailure(null);
            }}
            testID="profile-edit-name"
          />
          {!mine && member?.tagline?.trim() ? (
            <FormBoxTold label={formatMessage('settings.profile.taglineLabel')} value={member.tagline.trim()} testID="profile-edit-tagline" />
          ) : null}
        </ScrollView>
      </Screen>
      {mine ? (
        <MoreMenu
          open={menuOpen}
          origin={origin}
          near={rows}
          error={null}
          accessibilityLabel={formatMessage('settings.avatar.changeAria')}
          dismissLabel={formatMessage('common.action.close')}
          prefix="profile-edit-photo"
          testID="profile-edit-photo-menu"
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    content: {paddingTop: space.md, paddingHorizontal: SAFE_GUTTER, gap: space.lg},
    face: {alignItems: 'center', paddingVertical: space.sm},
    heldFace: {alignItems: 'center'},
    picked: {width: PROFILE_FACE, height: PROFILE_FACE, borderRadius: radius.pill},
    failure: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', columnGap: space.sm},
    failureMark: {width: CONV_ICON_SIZE.alert, height: CONV_ICON_SIZE.alert, tintColor: color.dangerText},
    failureText: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
