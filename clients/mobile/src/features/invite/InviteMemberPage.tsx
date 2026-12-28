import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {serverLabel} from '@momo/core/features/auth/entryInput';
import {resolveServerBaseUrl} from '@momo/core/features/settings/api';
import {inviteCardPreview} from '@momo/core/features/settings/inviteCard';
import {
  inviteInput,
  inviteRefusalKey,
  inviteRoleChoices,
  inviteShare,
  issueInvite,
  type InviteShare,
  type IssuedInvite,
} from '@momo/core/features/settings/inviteShare';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {Member} from '@momo/core/lib/api';
import {calendarDayFromMs} from '@momo/core/lib/calendar';
import {onlineManager} from '@tanstack/react-query';
import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {AccessibilityInfo, Image, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {
  buttonInk,
  FailureBanner,
  NoticeBlock,
  OutlineButton,
  PrimaryButton,
  Screen,
  Sentence,
  STACK_PILL_SCALE,
} from '../../design/atoms';
import {CONV_ICONS, VIEWER_ICONS} from '../../design/icons';
import {PageHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, ListRow} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {font, INVITE_PANE, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {presentShareSheet} from '../../lib/shareSheet';
import {useLayerClose} from '../../nav/EdgeSwipeBack';
import {Canvas} from '../../shell/ShellChrome';
import {COPY_RECEIPT_MS, copyText} from '../conversation/copy';
import {workspaceHeading} from '../home/workspaceLogo';
import {WorkspaceLogoSlot} from '../home/WorkspaceLogoSlot';
import {useRoleLabels, useWorkspaceIdentity} from '../workspace/queries';
import {InviteCardPreview} from './InviteCardPreview';
import {InviteQrCode} from './InviteQrCode';

// =============================================================================
// 「멤버 초대」 (ADR-0243 D13, 확정 시안 phone-home-3 의 초대 장, #4253).
//
// 폰에서 만드는 초대는 언제나 한 명 · 7일이다. 화면은 두 걸음이다: 누구를 들일지(소유자만 고른다) 보고 「초대 링크 만들기」를 누르면, 그 자리에
// QR과 받는 사람이 볼 카드가 서고 아래에 링크 복사와 공유가 선다. 장을 연 것만으로는 만들지 않는다: 쓸 수 있는 초대가 하나 생기는 일이다.
//
// 만들 수 있는 사람과 한도는 서버가 본다. 무엇을 건네는지(누르는 주소인가 여섯 줄 글인가)와 모든 말은 웹과 같은 코어 함수의 것이다.
// 초대 코드는 이 컴포넌트의 상태에만 있고 장을 떠나면 사라진다. 조회 캐시에도, 기기에도, 낭독 이름에도 넣지 않는다.
// =============================================================================

/** 설정 페이지가 이 장을 가리키는 이름(`AI_LIMITS_PAGE` 와 같은 까닭으로 하이픈 낱말이고 JSX 밖이다). */
export const INVITE_PAGE = 'invite-members';

const BACK_TEST_ID = 'settings-back';

/** 관리자로 들어오는 초대는 메일로 보내지 않는다(D13). 공유 시트에서 메일을 뺀다. */
const NO_MAIL = {excludedActivityTypes: ['com.apple.UIKit.activity.Mail']};

const noFace = () => undefined;

/** 「관리자 설정」 카드의 한 줄. 이 줄이 서는 조건은 부르는 쪽이 가린다(소유자·관리자만). */
export function InviteMemberSettingRow({onPress}: {onPress: () => void}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <ListRow
      title={formatMessage('mobile.invite.title')}
      accessory="chevron"
      onPress={onPress}
      testID="settings-invite-members"
    />
  );
}

export function InviteMemberPage({
  workspaceId,
  member,
  directory,
  backLabel,
  onBack,
}: {
  workspaceId: string;
  member: Member;
  directory: Directory;
  /** ‹ 가 돌아가는 곳의 이름. 설정이 아닌 데서 열 때 준다. */
  backLabel?: string;
  onBack: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const goBack = useLayerClose() ?? onBack;
  const identity = useWorkspaceIdentity(workspaceId);
  const heading = workspaceHeading(formatMessage, identity);
  const self = memberFor(directory, member.id);
  const [issued, setIssued] = useState<IssuedInvite | null>(null);

  // 받는 글에 서는 이름은 웹과 같다: 이름을 못 읽으면 제품 이름이다.
  const workspaceName = identity.name ?? formatMessage('auth.entry.brand');
  const share =
    issued === null
      ? null
      : inviteShare({workspaceName, appBaseUrl: resolveServerBaseUrl(), issued}, formatMessage);

  return (
    // VoiceOver 의 두 손가락 문지르기는 이 장 한 겹만 벗긴다.
    <View style={styles.root} onAccessibilityEscape={goBack} testID="invite-page">
      <Canvas>
        <Screen onCanvas>
          <PageHeader
            title={formatMessage('mobile.invite.title')}
            back={{
              label: backLabel ?? formatMessage('mobile.locale.backToSettings'),
              onPress: goBack,
              testID: BACK_TEST_ID,
            }}
            titleTestID="settings-sub-title"
            testID="settings-sub-header"
          />
          {issued === null || share === null ? (
            <InviteMaker
              workspaceId={workspaceId}
              viewer={self?.role}
              logo={<WorkspaceLogoSlot logo={heading.logo} />}
              workspaceName={workspaceName}
              onIssued={setIssued}
              paddingBottom={insets.bottom + space.md}
            />
          ) : (
            <InviteHandover
              issued={issued}
              share={share}
              makerName={self?.displayName ?? member.displayName}
              logo={<WorkspaceLogoSlot flat logo={heading.logo} />}
              workspaceName={workspaceName}
              paddingBottom={insets.bottom + space.md}
            />
          )}
        </Screen>
      </Canvas>
    </View>
  );
}

/** 첫 걸음: 어디로, 누구를. 소유자가 아니면 고를 것이 없다. */
function InviteMaker({
  workspaceId,
  viewer,
  logo,
  workspaceName,
  onIssued,
  paddingBottom,
}: {
  workspaceId: string;
  viewer: Parameters<typeof inviteRoleChoices>[0];
  logo: React.ReactNode;
  workspaceName: string;
  onIssued: (issued: IssuedInvite) => void;
  paddingBottom: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {context} = useLocaleService();
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
  const choices = inviteRoleChoices(viewer, useRoleLabels(workspaceId), formatMessage);
  const [picked, setPicked] = useState('member');
  const role = choices.some(choice => choice.id === picked) ? picked : 'member';
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const here = useRef(true);
  const sent = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  // react-query 의 mutation 이 아니다: 오프라인에서 멈췄다가 연결이 돌아올 때 스스로 나가면, 떠난 사람의 이름으로 초대가 생긴다.
  const create = async () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const issued = await issueInvite(workspaceId, inviteInput(role, 1, 7), {
        locale: context.messageLocale,
        timeZone: context.timeZone,
      });
      if (!here.current) return;
      AccessibilityInfo.announceForAccessibility(formatMessage('settings.invite.issuedLead'));
      onIssued(issued);
    } catch (error) {
      if (!here.current) return;
      const sentence = formatMessage(inviteRefusalKey(error) ?? 'mobile.invite.failed');
      AccessibilityInfo.announceForAccessibility(sentence);
      setFailure(sentence);
      setBusy(false);
    } finally {
      sent.current = false;
    }
  };

  return (
    <>
      <ScrollView style={styles.fill} contentContainerStyle={styles.content}>
        <View style={styles.block}>
          {logo}
          <Text accessibilityRole="header" style={styles.name}>
            {workspaceName}
          </Text>
          <Sentence style={styles.terms} testID="invite-terms">
            {formatMessage('settings.invite.adminTerms')}
          </Sentence>
        </View>
        {choices.length > 1 ? (
          <View
            style={styles.roles}
            accessibilityRole="radiogroup"
            accessibilityLabel={formatMessage('settings.invite.roleLegend')}
            testID="invite-roles">
            <GroupCard label={formatMessage('settings.invite.roleLegend')}>
              {choices.map(choice => (
                <ChoiceRow
                  key={choice.id}
                  title={choice.label}
                  detail={choice.detail}
                  selected={choice.id === role}
                  disabled={busy}
                  onPress={() => setPicked(choice.id)}
                  testID={'invite-role-' + choice.id}
                />
              ))}
            </GroupCard>
          </View>
        ) : null}
      </ScrollView>
      <View style={[styles.bottom, {paddingBottom}]}>
        {online ? null : (
          <NoticeBlock
            flush
            headline={formatMessage(CONNECTION_KEYS.offlineTitle)}
            testID="invite-offline"
          />
        )}
        {failure === null ? null : <FailureBanner message={failure} testID="invite-failure" />}
        <PrimaryButton
          size="large"
          label={formatMessage('settings.invite.createLabel')}
          busy={busy}
          disabled={!online}
          onPress={() => void create()}
          testID="invite-create"
        />
      </View>
    </>
  );
}

/** 둘째 걸음: 건넨다. */
function InviteHandover({
  issued,
  share,
  makerName,
  logo,
  workspaceName,
  paddingBottom,
}: {
  issued: IssuedInvite;
  share: InviteShare;
  makerName: string;
  logo: React.ReactNode;
  workspaceName: string;
  paddingBottom: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (copy !== 'copied') return undefined;
    const timer = setTimeout(() => setCopy(null), COPY_RECEIPT_MS);
    return () => clearTimeout(timer);
  }, [copy]);

  const {invite, voice} = issued;
  const admin = invite.role === 'admin';
  const page = share.kind === 'page';
  const {month, day} = calendarDayFromMs(invite.expiresAtMs, voice?.timeZone);
  // 고지는 단추 곁에 붙어 서 있다. 글자가 아주 크면 그 고지가 화면의 반을 차지해, 작은 폰에서 QR이 잘린 채로 선다: 그때는 QR 바로 아래로 옮긴다.
  const largeType = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  const notes = (
    <>
      {admin ? (
        <NoticeBlock
          flush
          headline={formatMessage('settings.invite.adminLimit')}
          testID="invite-admin-note"
        />
      ) : null}
      {share.nearbyOnly ? (
        <NoticeBlock
          flush
          headline={formatMessage('settings.invite.nearbyOnly')}
          testID="invite-nearby-only"
        />
      ) : null}
    </>
  );
  const copyIt = async () => {
    // 앱 링크(`oort://`)만 붙이면 메신저에서 눌리지 않는다. 누르는 주소가 없는 초대는 글을 통째로 복사한다.
    const done = await copyText(page ? share.link : share.text);
    AccessibilityInfo.announceForAccessibility(
      formatMessage(done ? 'settings.invite.copyInviteDone' : 'settings.copy.failed'),
    );
    setCopy(done ? 'copied' : 'failed');
  };

  return (
    <>
      <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="invite-handover">
        <View style={styles.block}>
          <InviteQrCode link={share.link} label={formatMessage('settings.invite.qrLabel')} logo={logo} />
          {largeType ? <View style={styles.notes}>{notes}</View> : null}
          <Text accessibilityRole="header" style={styles.name}>
            {workspaceName}
          </Text>
          {/* 관리자 초대의 「한 명만」은 아래 고지가 말하고 날짜는 카드가 말한다. 카드가 없으면 날짜를 말할 곳이 여기뿐이다. */}
          {admin && page ? null : (
            <Sentence style={styles.terms} testID="invite-limit">
              {formatMessage('settings.invite.limit', {
                count: invite.maxUses,
                day: formatMessage('settings.invite.cardDay', {
                  month: String(month),
                  day: String(day),
                }),
              })}
            </Sentence>
          )}
          <View style={styles.hints}>
            <Sentence style={styles.hint}>{formatMessage('settings.invite.scanHint')}</Sentence>
            <Sentence style={styles.hint}>{formatMessage('settings.invite.qrOpen')}</Sentence>
          </View>
        </View>
        {page ? (
          <InviteCardPreview
            card={inviteCardPreview({workspaceName, makerName, issued}, formatMessage)}
            host={serverLabel(share.serverBaseUrl)}
          />
        ) : null}
      </ScrollView>
      <View style={[styles.bottom, {paddingBottom}]}>
        {largeType ? null : notes}
        {copy === 'failed' ? (
          <FailureBanner message={formatMessage('settings.copy.failed')} testID="invite-copy-failed" />
        ) : null}
        <View style={styles.actions}>
          <View style={styles.fill}>
            <OutlineButton
              size="large"
              label={formatMessage(
                copy === 'copied'
                  ? 'settings.invite.copyInviteDone'
                  : page
                    ? 'mobile.linkCard.copy'
                    : 'settings.invite.copyInvite',
              )}
              icon={
                <Image
                  source={copy === 'copied' ? CONV_ICONS.check : CONV_ICONS.link}
                  style={[styles.icon, {tintColor: buttonInk(palette, 'secondary')}]}
                />
              }
              onPress={() => void copyIt()}
              testID="invite-copy"
            />
          </View>
          <View style={styles.fill}>
            <PrimaryButton
              size="large"
              label={formatMessage('mobile.linkCard.share')}
              icon={
                <Image
                  source={VIEWER_ICONS.share}
                  style={[styles.icon, {tintColor: buttonInk(palette, 'primary')}]}
                />
              }
              onPress={() => {
                presentShareSheet({message: share.text}, admin ? NO_MAIL : undefined).catch(noFace);
              }}
              testID="invite-share"
            />
          </View>
        </View>
      </View>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1, backgroundColor: color.bg},
    fill: {flex: 1},
    content: {
      flexGrow: 1,
      justifyContent: 'center',
      alignItems: 'center',
      gap: space.lg,
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.xs,
      paddingBottom: space.sm,
    },
    block: {alignItems: 'center', gap: space.xs},
    roles: {alignSelf: 'stretch'},
    name: {
      marginTop: space.md,
      fontSize: font.title,
      lineHeight: line.title,
      fontWeight: '700',
      textAlign: 'center',
      color: color.text,
    },
    terms: {fontSize: font.body, lineHeight: line.body, textAlign: 'center', color: color.textMuted},
    notes: {alignSelf: 'stretch', marginTop: space.md, gap: space.md},
    hints: {marginTop: space.sm, alignItems: 'center'},
    hint: {fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.textMuted},
    bottom: {gap: space.md, paddingHorizontal: SAFE_GUTTER, paddingTop: space.md},
    actions: {flexDirection: 'row', gap: INVITE_PANE.actionGap},
    icon: {width: INVITE_PANE.icon, height: INVITE_PANE.icon},
  });
