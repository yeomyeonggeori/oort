import {agentOwnerBadge} from '@momo/core/features/agents/agentOwner';
import {dmAvailability, openDmErrorMessage, roleLabel, type RoleLabels} from '@momo/core/features/directory/model';
import type {StatusDot as PeerStatus} from '@momo/core/features/presence/statusDot';
import {defaultIdentityStatusKey} from '@momo/core/features/workspace/avatar';
import type {Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, findNodeHandle, Keyboard, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {FailureBanner, Sentence} from '../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS, HOME_ICON_SIZE, HOME_ICONS, SHEET_ICON_SIZE, SHEET_ICONS} from '../../design/icons';
import {EASE_OUT, PRESS_MENU_CLOSE_MS, PRESS_MENU_OPEN_MS} from '../../design/motion';
import {QuickAction, QuickActions} from '../../design/QuickActions';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {COPY_RECEIPT_MS, copyText} from '../conversation/copy';
import {keyboardPaneLift} from '../conversation/ConversationLayout';
import {growFrom, PressBackdrop, PressModal, usePressControl} from '../conversation/pressLayer';
import {faceSquareRadius} from '../profile/ProfileFace';
import type {FaceOrigin} from './faceOrigin';
import {BigFace, HeroMeta, memberChip, memberCustomStatus, StatusChips, type ProfilePhoto} from './profileHero';

// =============================================================================
// 얼굴을 누르면 뜨는 카드 (#8126, 확정 시안 phone-sheets A — owner 2026-12-23). 바텀시트(#4319)를 걷었다.
//
// **누른 얼굴이 제자리에서 커지며 카드의 얼굴이 되고, 닫으면 그 자리로 돌아간다.** 이름 · 상태 · 단추 셋이 전부다:
//
//   사람        메시지 · 멘션(복사) · 프로필
//   에이전트     메시지 · 맡기기(맡길 길이 없으면 멘션) · 프로필
//   나          설정 · 멘션
//
// 이메일 · 관리하는 사람 · 에이전트 정보 · 사진은 「프로필」(그 사람과의 1:1 프로필)의 것이다. 메시지를 못 여는 까닭과 실패는 단추 아래에서 말한다.
//
// 바탕의 흐림과 닫는 약속은 꾹 누르기 메뉴와 같은 것이다(`pressLayer.tsx`). 맡기기는 다른 Modal 이라 이 Modal 이 다 내려간 뒤에 부른다(#5417).
// =============================================================================

const CARD_WIDTH = 310;
const FACE = 100;
/** 얼굴 둘레에 카드 바탕으로 두르는 테. */
const FACE_RIM = 4;
/** 그리기 전의 어림 높이. 그린 뒤에는 잰 값을 쓴다. */
const CARD_ESTIMATE = 250;

const COPY_FAILURE_KEY = 'directory.profile.copyFailed';

export interface MemberFaceCardProps {
  member: RosterMember;
  directory: Directory;
  selfMemberId: string;
  online: boolean;
  /** 누른 얼굴의 자리. 멘션 글자 · 로터로 열었으면 없고, 카드가 제자리에서 선다. */
  from?: FaceOrigin | null;
  dmPending: boolean;
  dmError: unknown | null;
  /** 상태 점 — 부모가 core `dmPeerStatusDot` 로 판정해 넘긴다(DM 머리 · 홈 줄과 같은 판정). 모르면 칩이 없다. */
  status?: PeerStatus | null;
  /** 한 줄 상태의 만료를 가르는 시각. */
  nowMs: number;
  roleLabels?: RoleLabels;
  onClose: () => void;
  /** 카드는 서 있다 — 여는 동안과 실패를 카드가 말한다. */
  onMessage: () => void;
  /** 그 사람과의 1:1 프로필. */
  onOpenProfile?: () => void;
  /** 에이전트에게 맡기기. 맡길 수 있는 자리에서만 준다. */
  onDelegate?: () => void;
  onOpenSettings?: () => void;
  onEnlargeAvatar?: (photo: ProfilePhoto) => void;
}

export function MemberFaceCard({onClose, ...card}: MemberFaceCardProps): React.JSX.Element {
  return (
    <PressModal onClose={onClose} testID="member-face-card">
      {lower => <Card {...card} onClose={onClose} lower={lower} />}
    </PressModal>
  );
}

function Card({
  member, directory, selfMemberId, online, from = null, dmPending, dmError, status = null, nowMs, roleLabels,
  onClose, onMessage, onOpenProfile, onDelegate, onOpenSettings, onEnlargeAvatar, lower,
}: MemberFaceCardProps & {lower: (run: () => void) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const screen = useWindowDimensions();
  const reduceMotion = useReduceMotionRef();
  const isAgent = member.kind === 'agent';
  const isSelf = uuidEq(member.id, selfMemberId);

  // ---- 자리 -------------------------------------------------------------------
  // 자판이 올린 만큼은 네이티브 변환이라 잰 자리에 들어 있지 않다. 열린 순간의 값이다.
  const [lift] = useState(() => (Keyboard.isVisible() ? keyboardPaneLift(Keyboard.metrics()?.height ?? 0, insets.bottom) : 0));
  const [tall, setTall] = useState(CARD_ESTIMATE);
  const width = Math.min(CARD_WIDTH, screen.width - 2 * space.lg);
  const left = (screen.width - width) / 2;
  const top = insets.top + space.sm + FACE / 2;
  const floor = screen.height - Math.max(insets.bottom, space.lg);
  const height = Math.min(tall, floor - top);
  const y0 = from === null ? screen.height / 2 : from.y - lift;
  const cardTop = Math.max(top, Math.min(y0 - height * 0.55, floor - height));

  // ---- 움직임 -----------------------------------------------------------------
  const open = useRef(new Animated.Value(0)).current;
  const blur = useRef(new Animated.Value(0)).current;
  /** 얼굴이 나왔고 돌아갈 자리. */
  const home = useRef(new Animated.ValueXY({x: from?.x ?? 0, y: y0})).current;
  useEffect(() => {
    Keyboard.dismiss();
    if (reduceMotion.current) {
      open.setValue(1);
      blur.setValue(1);
      return undefined;
    }
    const timing = {toValue: 1, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT};
    const all = Animated.parallel([
      Animated.timing(open, {...timing, useNativeDriver: true}),
      Animated.timing(blur, {...timing, useNativeDriver: false}),
    ]);
    all.start();
    return () => all.stop();
    // 서는 순간 한 번이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const {control} = usePressControl({
    play: done => {
      if (reduceMotion.current) return done();
      // 서 있는 사이 목록이 움직였을 수 있다(자판이 내려가면 입력창도 줄어든다) — 지금 자리로 돌아간다.
      from?.again?.(at => home.setValue(at));
      const timing = {toValue: 0, duration: PRESS_MENU_CLOSE_MS, easing: EASE_OUT};
      Animated.parallel([
        Animated.timing(open, {...timing, useNativeDriver: true}),
        Animated.timing(blur, {...timing, useNativeDriver: false}),
      ]).start(done);
    },
    onClose,
    lower,
  });

  const away = open.interpolate({inputRange: [0, 1], outputRange: [1, 0]});
  const faceMotion =
    from === null
      ? {opacity: open.interpolate({inputRange: [0, 0.4, 1], outputRange: [0, 1, 1]}), transform: [{scale: open.interpolate({inputRange: [0, 1], outputRange: [0.7, 1]})}]}
      : {
          transform: [
            {translateX: Animated.multiply(away, Animated.subtract(home.x, screen.width / 2))},
            {translateY: Animated.multiply(away, Animated.subtract(home.y, cardTop))},
            {scale: open.interpolate({inputRange: [0, 1], outputRange: [from.size / FACE, 1]})},
          ],
        };

  const nameRef = useRef<Text>(null);
  useEffect(() => {
    const node = nameRef.current === null ? null : findNodeHandle(nameRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, []);

  // ---- 멘션 복사 영수증 -----------------------------------------------------------
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  const mounted = useRef(true);
  const receipt = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (receipt.current !== null) clearTimeout(receipt.current);
    };
  }, []);
  const copyMention = useCallback(() => {
    void copyText(`@${member.handle}`).then(ok => {
      if (!mounted.current) return;
      if (receipt.current !== null) clearTimeout(receipt.current);
      setCopy(ok ? 'done' : 'failed');
      if (ok) haptics.success();
      AccessibilityInfo.announceForAccessibility(formatMessage(ok ? 'directory.profile.copied' : COPY_FAILURE_KEY));
      receipt.current = setTimeout(() => {
        if (mounted.current) setCopy('idle');
      }, COPY_RECEIPT_MS);
    });
  }, [formatMessage, member.handle]);

  // ---- 메시지를 못 여는 까닭 ---------------------------------------------------------
  const availability = dmAvailability(member, selfMemberId);
  const canMessage = availability.kind === 'ready' && online;
  const showSettings = isSelf && onOpenSettings !== undefined;
  const reason = canMessage || showSettings
    ? null
    : isSelf
      ? {headline: formatMessage('directory.profile.phoneSelf'), detail: formatMessage('directory.openDm.self')}
      : availability.kind === 'inactive'
        ? {headline: formatMessage('directory.profile.sheetInactive', {status: formatMessage(availability.labelKey)}), detail: formatMessage('directory.profile.phoneInactiveDetail')}
        : {headline: formatMessage('directory.profile.phoneOffline'), detail: formatMessage('directory.profile.phoneOfflineDetail')};

  const kindWord = isAgent ? formatMessage('directory.profile.kindAgent') : roleLabel(member, roleLabels, formatMessage);
  const asleepKey = defaultIdentityStatusKey(member);
  const owner = agentOwnerBadge(
    member,
    directory,
    selfMemberId,
    formatMessage('hostedAgents.invite.scopePersonal'),
  );
  const delegate = isAgent && canMessage ? onDelegate : undefined;
  const rim = [styles.rim, {borderRadius: (isAgent ? faceSquareRadius(FACE) : FACE / 2) + FACE_RIM}];

  return (
    <View
      style={styles.root}
      accessibilityViewIsModal
      onAccessibilityEscape={control.close}
      accessibilityLabel={formatMessage('directory.profile.sheetName', {name: member.displayName})}>
      <PressBackdrop amount={blur} label={formatMessage('directory.profile.close')} onPress={control.close} testID="member-profile-backdrop" />
      <Animated.View
        style={[
          styles.card,
          {left, width, top: cardTop, maxHeight: floor - cardTop},
          growFrom(open, 0.5, width, height, from === null ? 0.5 : (from.x - left) / width, from === null ? 0.5 : (y0 - cardTop) / height),
        ]}
        testID="member-profile-card">
        <ScrollView bounces={false} contentContainerStyle={styles.body} testID="member-profile-scroll">
          <View style={styles.inner} onLayout={event => setTall(event.nativeEvent.layout.height)}>
            <View style={styles.faceRoom} />
            <Sentence ref={nameRef} accessibilityRole="header" style={styles.name} testID="profile-name">
              {member.displayName}
            </Sentence>
            <HeroMeta numberOfLines={3}>
              <Text testID="profile-handle">{`@${member.handle}`}</Text>
              {kindWord ? (
                <>
                  <Text>{' · '}</Text>
                  <Text testID="profile-role">{kindWord}</Text>
                </>
              ) : null}
              {owner !== null ? (
                <>
                  <Text>{' · '}</Text>
                  <Text testID="profile-owner">{owner}</Text>
                </>
              ) : null}
            </HeroMeta>
            <View style={styles.chips}>
              <StatusChips
                flat
                chip={memberChip(formatMessage, member, status)}
                custom={memberCustomStatus(member, nowMs)}
                ids={{chip: 'profile-status', dot: 'profile-status-dot', custom: 'profile-status-text'}}
              />
              {asleepKey !== null ? <Sentence style={styles.quiet} testID="profile-asleep">{formatMessage(asleepKey)}</Sentence> : null}
            </View>
            <QuickActions>
              {showSettings ? (
                <QuickAction flat icon={HOME_ICONS.user} iconSize={HOME_ICON_SIZE.user}
                  label={formatMessage('mobile.faceCard.settings')}
                  accessibilityLabel={formatMessage('directory.profile.openSettings')}
                  onPress={() => control.closeThen(onOpenSettings)}
                  testID="profile-open-settings"
                />
              ) : null}
              {canMessage ? (
                <QuickAction flat icon={CONV_ICONS.message} iconSize={CONV_ICON_SIZE.message}
                  label={formatMessage('mobile.faceCard.message')}
                  accessibilityLabel={formatMessage(dmPending ? 'directory.profile.messageBusy' : 'directory.profile.message')}
                  busy={dmPending}
                  onPress={() => {
                    if (!dmPending) onMessage();
                  }}
                  testID="profile-open-dm"
                />
              ) : null}
              {delegate !== undefined ? (
                <QuickAction flat icon={CONV_ICONS.delegate} iconSize={CONV_ICON_SIZE.delegate}
                  label={formatMessage('mobile.faceCard.delegate')}
                  accessibilityLabel={formatMessage('chat.menu.delegate')}
                  onPress={() => control.handoff(delegate)}
                  testID="profile-delegate"
                />
              ) : (
                <QuickAction flat
                  icon={copy === 'done' ? SHEET_ICONS.check : CONV_ICONS.mention}
                  iconSize={copy === 'done' ? SHEET_ICON_SIZE.check : CONV_ICON_SIZE.mention}
                  label={formatMessage(copy === 'done' ? 'directory.profile.copied' : 'mobile.faceCard.mention')}
                  accessibilityLabel={formatMessage(copy === 'done' ? 'directory.profile.copied' : 'directory.profile.copyMention')}
                  onPress={copyMention}
                  testID="profile-copy-mention"
                />
              )}
              {onOpenProfile !== undefined && !isSelf ? (
                <QuickAction flat icon={CONV_ICONS.person} iconSize={CONV_ICON_SIZE.person}
                  label={formatMessage('mobile.faceCard.profile')}
                  onPress={() => control.closeThen(onOpenProfile)}
                  testID="profile-open-page"
                />
              ) : null}
            </QuickActions>
            {reason !== null ? (
              <View style={styles.reason} testID="profile-dm-unavailable">
                <Sentence style={styles.reasonHeadline}>{reason.headline}</Sentence>
                <Sentence style={styles.quiet}>{reason.detail}</Sentence>
              </View>
            ) : null}
            {copy === 'failed' ? (
              <Sentence accessibilityRole="alert" style={styles.failed} testID="profile-copy-error">
                {formatMessage(COPY_FAILURE_KEY)}
              </Sentence>
            ) : null}
            {dmError !== null ? (
              <FailureBanner
                message={openDmErrorMessage(formatMessage, dmError, member.displayName)}
                onRetry={canMessage && !dmPending ? onMessage : undefined}
                testID="profile-dm-error"
              />
            ) : null}
          </View>
        </ScrollView>
      </Animated.View>
      <Animated.View
        pointerEvents="box-none"
        style={[styles.face, {left: screen.width / 2 - FACE / 2 - FACE_RIM, top: cardTop - FACE / 2 - FACE_RIM}, faceMotion]}>
        <BigFace
          member={member}
          directory={directory}
          isAgent={isAgent}
          size={FACE}
          ring={rim}
          ground="muted"
          // 사진을 크게 보는 뷰어는 다른 Modal 이다 — 이 Modal 이 다 내려간 뒤에 연다.
          runAfterClose={control.handoff}
          onEnlarge={onEnlargeAvatar}
          testID="profile-face"
        />
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    card: {
      position: 'absolute',
      borderRadius: radius.sheet,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationFloat,
    },
    body: {flexGrow: 0},
    inner: {alignItems: 'center', gap: space.xs, paddingTop: space.sm, paddingHorizontal: space.lg, paddingBottom: space.lg},
    /** 얼굴의 아래 절반이 카드 안에 앉는 자리. */
    faceRoom: {height: FACE / 2},
    face: {position: 'absolute'},
    rim: {borderWidth: FACE_RIM, borderColor: color.surface, backgroundColor: color.surface},
    name: {fontSize: font.title, fontWeight: '700', color: color.text, textAlign: 'center'},
    chips: {alignItems: 'center', gap: space.sm, paddingTop: space.sm, paddingBottom: space.md},
    reason: {alignItems: 'center', gap: space.xs},
    reasonHeadline: {fontSize: font.label, fontWeight: '600', color: color.textMuted, textAlign: 'center'},
    quiet: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, textAlign: 'center'},
    failed: {fontSize: font.label, lineHeight: line.label, color: color.dangerText, textAlign: 'center'},
  });
