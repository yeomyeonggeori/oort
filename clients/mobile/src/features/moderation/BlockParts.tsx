import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect} from 'react';
import {AccessibilityInfo, Image, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {DangerButton, OutlineButton, Sentence} from '../../design/atoms';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {ButtonPair, useArmed} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {PressMenuItem} from '../conversation/PressMenu';
import {MOD} from './moderationDesign';
import {byLine} from './ReportForm';
import {useBlock} from './useBlock';

// 차단의 부품 (ADR-0241 D11, 시안 「신고와 차단」 물음 3). 빨간 금지 표시 하나, 묻는 한 문장, 무엇이 달라지는지 세 줄. 상대가 짐작할 수 있다는 말을
// 차단하기 전에 한다. 글의 메뉴와 프로필의 「더 보기」가 같은 것을 쓴다.

/** 관리자나 소유자의 글은 공지이기도 해서 그 말을 먼저 한다. */
const isAdmin = ({role}: Pick<RosterMember, 'role'>): boolean => role === 'owner' || role === 'admin';

/** 차단할까요. 그릇은 부르는 쪽의 메뉴다. */
export function BlockAsk({member, onSending, onCancel, onDone}: {
  member: Pick<RosterMember, 'id' | 'displayName' | 'role'>;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending: (sending: boolean) => void;
  onCancel: () => void;
  onDone: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {block, busy, error} = useBlock(member.id);
  // 「차단하기」를 두 번 누른 손이 그 자리에 선 확인 단추까지 누르지 않게.
  const armed = useArmed();
  useEffect(() => {
    onSending(busy);
    return () => onSending(false);
  }, [onSending, busy]);
  useEffect(() => {
    if (error !== null) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);
  return (
    <View style={styles.ask} testID="block-ask">
      <View style={styles.stop} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Image source={MODERATION_ICONS.banBig} style={styles.stopIcon} />
      </View>
      <Sentence accessibilityRole="header" style={styles.title} testID="block-title">{t('moderation.block.ask', {name: member.displayName})}</Sentence>
      <View style={styles.lines} testID="block-lines">
        <Line icon={MODERATION_ICONS.message} text={byLine(t('moderation.block.direct'))} />
        <Line icon={MODERATION_ICONS.hide} text={t('moderation.block.hides', {admin: isAdmin(member) ? 'yes' : 'no'})} />
        <Line icon={MODERATION_ICONS.check} text={t('moderation.block.work')} />
      </View>
      {error === null ? null : <Sentence accessibilityRole="alert" style={styles.error} testID="block-error">{error}</Sentence>}
      <View style={styles.pair}>
        <ButtonPair
          secondary={<OutlineButton label={t('chat.actionSheet.deleteCancel')} disabled={busy} onPress={onCancel} testID="block-cancel" />}
          primary={
            <DangerButton
              label={t('moderation.block.action')}
              busyLabel={t('moderation.block.busy')}
              busy={busy}
              onPress={armed(() => block(onDone))}
              testID="block-confirm"
            />
          }
        />
      </View>
    </View>
  );
}

function Line({icon, text}: {icon: ImageSourcePropType; text: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.line}>
      <Image source={icon} style={styles.lineIcon} accessibilityElementsHidden />
      <Sentence style={styles.lineText}>{text}</Sentence>
    </View>
  );
}

/** 메뉴 안의 가는 선. 결과와 그다음에 할 일을 가른다. */
function Rule(): React.JSX.Element {
  return <View style={useStyles(buildStyles).rule} />;
}

/** 신고한 뒤에 권하는 「○○ 님 차단하기」. 메뉴의 줄이다. */
export function BlockOffer({name, onPress}: {name: string; onPress: () => void}): React.JSX.Element {
  const t = useFormatMessage();
  // 「신고하기」를 두 번 누른 손이 그 자리에 선 이 줄을 누르지 않게.
  const armed = useArmed();
  return (
    <>
      <Rule />
      <PressMenuItem icon="block" title={t('moderation.block.actionNamed', {name})} danger onPress={armed(onPress)} testID="report-then-block" />
    </>
  );
}

/** 메뉴의 「차단 풀기」. 안 됐으면 바로 위에서 말하고, 풀면 메뉴가 닫힌다. */
export function Unblock({memberId, onSending, guard = run => run, testID}: {
  memberId: string;
  /** 방금 선 줄이면 두 번 누른 손을 막는다. */
  guard?: (run: () => void) => () => void;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending?: (sending: boolean) => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {unblock, busy, error} = useBlock(memberId);
  useEffect(() => {
    if (error !== null) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);
  useEffect(() => {
    onSending?.(busy);
    return () => onSending?.(false);
  }, [onSending, busy]);
  return (
    <>
      {error === null ? null : <Sentence accessibilityRole="alert" style={[styles.error, styles.undoError]} testID={`${testID}-error`}>{error}</Sentence>}
      <PressMenuItem
        icon="revert"
        title={t(busy ? 'moderation.block.undoBusy' : 'moderation.block.undo')}
        busy={busy}
        onPress={menu => guard(() => unblock(menu.close))()}
        testID={testID}
      />
    </>
  );
}

/** 차단한 뒤 같은 자리에 서는 결과: 「○○ 님을 차단했어요」와 「차단 풀기」. 풀면 메뉴가 닫힌다. */
export function BlockDone({member, onSending}: {member: Pick<RosterMember, 'id' | 'displayName'>; onSending: (sending: boolean) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  // 「차단하기」를 두 번 누른 손이 그 자리에 선 「차단 풀기」까지 누르지 않게.
  const armed = useArmed();
  const title = t('moderation.block.done', {name: member.displayName});
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(title);
  }, [title]);
  return (
    <View testID="block-done">
      <View style={styles.done}>
        <View style={styles.doneMark}>
          <Image source={MODERATION_ICONS.banRow} style={styles.doneIcon} accessibilityElementsHidden />
        </View>
        <Sentence style={styles.doneText}>{title}</Sentence>
      </View>
      <Rule />
      <Unblock memberId={member.id} onSending={onSending} guard={armed} testID="block-undo" />
    </View>
  );
}

/** 차단한 사람의 큰 얼굴: 흐린 얼굴과 빨간 금지 표시. */
export function BarredFace({barred, children}: {barred: boolean; children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View>
      <View style={barred && styles.faded}>{children}</View>
      {barred ? (
        <View style={styles.badge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="barred-face">
          <Image source={MODERATION_ICONS.banRow} style={styles.badgeIcon} />
        </View>
      ) : null}
    </View>
  );
}

/** 프로필의 「차단했어요」. */
export function BlockedTag(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.tag} testID="blocked-tag">
      <Image source={MODERATION_ICONS.ban} style={styles.tagIcon} accessibilityElementsHidden />
      <Sentence style={styles.tagText}>{useFormatMessage()('moderation.block.tag')}</Sentence>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    ask: {alignItems: 'center', gap: space.sm, padding: space.md},
    stop: {width: MOD.stop, height: MOD.stop, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: color.dangerSurface},
    stopIcon: {width: MODERATION_ICON_SIZE.banBig, height: MODERATION_ICON_SIZE.banBig, tintColor: color.danger},
    title: {fontSize: font.heading, lineHeight: line.heading, fontWeight: '700', color: color.text, textAlign: 'center'},
    lines: {alignSelf: 'stretch', gap: space.sm, paddingVertical: space.xs},
    line: {flexDirection: 'row', gap: space.sm},
    /** 첫 줄의 가운데. */
    lineIcon: {width: MODERATION_ICON_SIZE.message, height: line.label, resizeMode: 'contain', tintColor: color.textMuted},
    lineText: {flex: 1, minWidth: 0, fontSize: font.label, lineHeight: line.label, color: color.text},
    error: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    pair: {alignSelf: 'stretch'},
    rule: {height: StyleSheet.hairlineWidth, marginVertical: space.xs, backgroundColor: color.border},
    done: {flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md},
    doneMark: {width: MOD.resultMark, height: MOD.resultMark, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: color.dangerSurface},
    doneIcon: {width: MODERATION_ICON_SIZE.banRow, height: MODERATION_ICON_SIZE.banRow, tintColor: color.danger},
    doneText: {flex: 1, minWidth: 0, fontSize: font.body, lineHeight: line.heading, fontWeight: '700', color: color.text},
    undoError: {paddingHorizontal: space.lg, paddingVertical: space.sm},
    faded: {opacity: MOD.barredInk},
    badge: {
      position: 'absolute',
      right: -MOD.barredOut,
      bottom: -MOD.barredOut,
      width: MOD.barredMark,
      height: MOD.barredMark,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.dangerFill,
      boxShadow: `0 0 0 ${MOD.barredRim}px ${color.bg}`,
    },
    badgeIcon: {width: MODERATION_ICON_SIZE.banRow, height: MODERATION_ICON_SIZE.banRow, tintColor: color.onDangerFill},
    tag: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.badge,
      backgroundColor: color.dangerSurface,
    },
    tagIcon: {width: MODERATION_ICON_SIZE.ban, height: MODERATION_ICON_SIZE.ban, tintColor: color.danger},
    tagText: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.danger},
  });
