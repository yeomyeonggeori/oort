import {ACCOUNT_SLOT_MAX} from '@momo/core/lib/accountSet';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, ActivityIndicator, Image, StyleSheet, useWindowDimensions, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {ASK_ICON_SIZE, ASK_ICONS, CONV_ICON_SIZE, CONV_ICONS} from '../../design/icons';
import {WORKSPACE_ICON_SIZE, WORKSPACE_ICONS} from '../../design/icons/workspaceIcons';
import {PageSheet, usePageSheetAction, usePageSheetClose} from '../../design/PageSheet';
import {DashedLead, PickIcon, PickRow, PickRowBody} from '../../design/PickRow';
import {SheetHeader} from '../../design/SheetChrome';
import {CONFIRM_ARM_MS, ConfirmStep, GroupCard, SheetScroll} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, SHEET, WORKSPACE_PANE, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useAccounts, type PhoneAccount} from '../../session/accounts';
import type {MenuOrigin} from '../conversation/MoreMenu';
import {PressMenu, PressMenuItem} from '../conversation/PressMenu';
import {PRESS_MENU} from '../conversation/pressMenuLayout';
import {useLongPress} from '../conversation/useLongPress';
import {AccountLogo} from './AccountLogo';
import {accountFailureText, placeName} from './accountCopy';

// =============================================================================
// 워크스페이스 시트 (#4289, ADR-0227 · 확정 시안 phone-home-3). 홈 왼쪽 위 로고가 연다. 하나뿐이어도 열린다.
//
//   이 폰에 든 워크스페이스(지금 것에 ✓) · 워크스페이스 추가
//   멤버 초대하기
//   이 폰의 알림은 ○○ 것만 와요
//
// - 바꾸는 동안 시트와 앞 화면은 그대로 서 있고 고른 줄에만 도는 표시가 선다. 되면 화면이 통째로 새로 서며 이 시트도 내려간다. 안 되면 시트가 남고 까닭을 말한다.
// - 할 수 없는 줄은 세우지 않는다: 더 넣을 수 없으면 「추가」 가, 초대할 수 없는 사람이면 「멤버 초대하기」 가 없다.
// - 줄을 꾹 누르면 「이 폰에서 로그아웃」 이다. 한 번 묻는다. 화면을 읽어 주는 기능에는 줄의 동작으로 있다.
// - 로그인 화면에서도 선다: 다른 계정이 이 폰에 남아 있으면 이 목록으로 돌아간다. 그때는 이 폰에 든 워크스페이스만 있다.
// =============================================================================

const SIGN_OUT = 'workspace:sign-out';

interface Doors {
  /** 로그인 화면에서 열면 아직 들어간 곳이 없어 선택 표시를 하지 않는다. */
  signedOut?: boolean;
  /** 멤버를 초대할 수 있는 사람인가(소유자 · 관리자). 로그인 화면에는 그런 사람이 없다. */
  canInvite?: boolean;
  /** 없으면 줄도 없다: 로그인 화면은 이 시트를 내리면 곧 더하는 자리다. */
  onAdd?: () => void;
  onInvite?: () => void;
  /** 로그인이 끝난 워크스페이스에 다시 들어간다. */
  onSignIn: (account: PhoneAccount) => void;
}

export function WorkspaceSheet({onClose, ...doors}: Doors & {onClose: () => void}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const title = formatMessage('workspace.menu.fallbackTitle');
  const closeLabel = formatMessage('mobile.workspaces.close');
  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={title}
      scrimLabel={closeLabel}
      scrimTestID="workspace-sheet-backdrop"
      testID="workspace-sheet">
      <SheetHeader title={title} closeLabel={closeLabel} closeTestID="workspace-sheet-close" />
      <Body {...doors} onClosed={onClose} />
    </PageSheet>
  );
}

function Body({signedOut = false, canInvite = false, onAdd, onInvite, onSignIn, onClosed}: Doors & {onClosed: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {accounts, switching, switchTo, signOut, canAdd} = useAccounts();
  const close = usePageSheetClose() ?? onClosed;
  const leave = usePageSheetAction();
  const [picked, setPicked] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [held, setHeld] = useState<{account: PhoneAccount; origin: MenuOrigin['anchor'] | null; asking: boolean} | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const visibleAccounts = signedOut ? accounts.map(account => ({...account, active: false})) : accounts;
  const moving = switching ?? picked;
  const tell = (sentence: string) => {
    haptics.error();
    setFailure(sentence);
    AccessibilityInfo.announceForAccessibility(sentence);
  };

  const choose = async (account: PhoneAccount) => {
    if (moving !== null) return;
    if (account.needsLogin) return leave(() => onSignIn(account));
    if (account.active && !signedOut) return close();
    setFailure(null);
    setPicked(account.key);
    const result = await switchTo(account.key);
    // 바뀌었으면 이 화면은 이미 내려갔다.
    if (!here.current) return;
    setPicked(null);
    if (result.ok) close();
    else tell(accountFailureText(formatMessage, result));
  };

  const goOut = async (account: PhoneAccount) => {
    setFailure(null);
    const result = await signOut(account.key);
    if (!here.current) return;
    if (!result.ok) return tell(accountFailureText(formatMessage, result));
    // 서버가 못 들었으면 이 폰의 알림 등록이 거기 남는다(ADR-0227 D7). 알림이 오던 계정일 때만 말할 것이 있다.
    const answer = await result.value.server;
    if (here.current && answer === 'unconfirmed' && account.receivesPush) tell(formatMessage('mobile.workspaces.signOutLeft'));
  };

  const ringing = accounts.find(account => account.receivesPush)?.workspaceName.trim() ?? '';
  const full = !canAdd && accounts.length >= ACCOUNT_SLOT_MAX;
  return (
    <>
      <SheetScroll contentContainerStyle={styles.body}>
        <GroupCard inset={WORKSPACE_PANE.logo + WORKSPACE_PANE.rowGap - SHEET.iconGap}>
          {visibleAccounts.map(account => (
            <AccountRow
              key={account.key}
              account={account}
              moving={moving === account.key}
              locked={moving !== null && moving !== account.key}
              onPress={() => void choose(account)}
              onHold={origin => setHeld({account, origin, asking: false})}
              onSignOut={() => setHeld({account, origin: null, asking: true})}
            />
          ))}
          {canAdd && onAdd !== undefined ? (
            <PickRow
              lead={<DashedLead source={CONV_ICONS.plus} size={CONV_ICON_SIZE.plus} />}
              title={formatMessage('workspace.add.title')}
              disabled={moving !== null}
              onPress={() => leave(onAdd)}
              testID="workspace-add"
            />
          ) : null}
        </GroupCard>
        {full ? <Sentence style={styles.note} testID="workspace-full">{formatMessage('mobile.workspaces.full')}</Sentence> : null}
        {failure === null ? null : (
          <Sentence accessibilityRole="alert" style={styles.failure} testID="workspace-failure">{failure}</Sentence>
        )}
        {canInvite && onInvite !== undefined ? (
          <GroupCard>
            <PickRow
              lead={<PickIcon source={WORKSPACE_ICONS.invite} size={WORKSPACE_ICON_SIZE.invite} />}
              title={formatMessage('mobile.workspaces.inviteMembers')}
              disabled={moving !== null}
              onPress={() => leave(onInvite)}
              testID="workspace-invite"
            />
          </GroupCard>
        ) : null}
        {accounts.length > 1 && ringing !== '' ? (
          <Sentence style={styles.note} testID="workspace-push">{formatMessage('mobile.workspaces.pushFrom', {name: ringing})}</Sentence>
        ) : null}
      </SheetScroll>
      {held === null ? null : (
        <HeldMenu
          key={held.account.key}
          {...held}
          // 알림은 한 계정에만 온다(D11). 그 계정을 빼면 남은 워크스페이스의 알림도 오지 않으므로, 빼기 전에 말한다.
          silences={held.account.receivesPush && accounts.length > 1}
          onAsk={() => setHeld({...held, asking: true})}
          onConfirm={() => void goOut(held.account)}
          onClose={() => setHeld(null)}
        />
      )}
    </>
  );
}

function AccountRow({account, moving, locked, onPress, onHold, onSignOut}: {
  account: PhoneAccount;
  moving: boolean;
  locked: boolean;
  onPress: () => void;
  onHold: (origin: MenuOrigin['anchor'] | null) => void;
  onSignOut: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const host = useRef<View>(null);
  const hold = useLongPress({
    enabled: !moving && !locked,
    onFire: () => {
      let origin: MenuOrigin['anchor'] | null = null;
      host.current?.measureInWindow?.((x, y, width, height) => {
        if (height > 0) origin = {x, y, width, height};
      });
      onHold(origin);
    },
  });
  return (
    <PickRow
      ref={host}
      {...rowFace(formatMessage, account)}
      trailing={moving ? <Turning /> : account.active ? <Chosen /> : undefined}
      busy={moving}
      disabled={locked}
      onPress={() => {
        if (!hold.consumeTap()) onPress();
      }}
      hold={{...hold.pressTiming, ...hold.handlers, onLongPress: hold.onLongPress}}
      accessibilityActions={[{name: SIGN_OUT, label: formatMessage('mobile.workspaces.signOut')}]}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === SIGN_OUT) onSignOut();
      }}
      testID={`workspace-row-${account.workspaceId}`}
    />
  );
}

/** 목록의 줄과 꾹 눌러 떠오른 줄이 같은 얼굴이다. */
const rowFace = (formatMessage: ReturnType<typeof useFormatMessage>, account: PhoneAccount) => ({
  lead: <AccountLogo account={account} />,
  title: placeName(formatMessage, account),
  warning: account.needsLogin ? formatMessage('mobile.workspaces.needsLogin') : undefined,
  selected: account.active,
});

function Chosen(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Image accessibilityElementsHidden source={ASK_ICONS.chosen} style={styles.chosen} testID="workspace-chosen" />;
}

function Turning(): React.JSX.Element {
  return <ActivityIndicator color={usePalette().textMuted} testID="workspace-moving" />;
}

const NO_STRIP: readonly [] = [];
const CONFIRM_ESTIMATE = 140;
/** 큰 글자에서 메뉴 폭이 자라는 끝(다른 꾹 누르기 메뉴와 같다). */
const WIDEST = 1.3;

function HeldMenu({account, silences, origin, asking, onAsk, onConfirm, onClose}: {
  account: PhoneAccount;
  silences: boolean;
  origin: MenuOrigin['anchor'] | null;
  asking: boolean;
  onAsk: () => void;
  onConfirm: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const scale = Math.max(1, fontScale);
  // 정한 순간 메뉴부터 걷는다. 빼는 일은 걷힌 뒤다: 지금 계정이면 이 화면째 내려가는데, 그 위에 메뉴가 떠 있으면 안 된다.
  const [done, setDone] = useState<'kept' | 'out' | null>(null);
  const name = placeName(formatMessage, account);
  return (
    <PressMenu
      exact
      raised
      anchor={origin}
      end={false}
      start={0}
      held={
        <View style={styles.heldRow}>
          <PickRowBody {...rowFace(formatMessage, account)} trailing={account.active ? <Chosen /> : undefined} />
        </View>
      }
      strip={NO_STRIP}
      view={asking ? 'confirm' : 'near'}
      width={PRESS_MENU.width * Math.min(scale, WIDEST)}
      estimate={asking ? CONFIRM_ESTIMATE * scale : PRESS_MENU.rowHeight * scale + 2 * PRESS_MENU.end}
      closing={done !== null}
      onClose={() => {
        onClose();
        if (done === 'out') onConfirm();
      }}
      accessibilityLabel={name}
      dismissLabel={formatMessage('common.action.cancel')}
      backdropTestID="workspace-menu-backdrop"
      testID="workspace-menu">
      {asking ? (
        <ConfirmStep
          inMenu
          confirmArmMs={CONFIRM_ARM_MS}
          headline={formatMessage('mobile.workspaces.signOutAsk', {name})}
          detail={formatMessage(silences ? 'mobile.workspaces.signOutDetailRinging' : 'mobile.workspaces.signOutDetail')}
          confirmLabel={formatMessage('settings.profile.logoutLabel')}
          pendingLabel={formatMessage('settings.profile.logoutLabel')}
          pending={done === 'out'}
          cancelLabel={formatMessage('common.action.cancel')}
          onCancel={() => setDone('kept')}
          onConfirm={() => setDone('out')}
          testID="workspace-sign-out"
          cancelTestID="workspace-sign-out-cancel"
          confirmTestID="workspace-sign-out-confirm"
        />
      ) : (
        <>
          <View style={styles.menuEnd} />
          <PressMenuItem icon="leave" danger title={formatMessage('mobile.workspaces.signOut')} onPress={onAsk} testID="workspace-sign-out-row" />
          <View style={styles.menuEnd} />
        </>
      )}
    </PressMenu>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {gap: WORKSPACE_PANE.gap},
    chosen: {width: ASK_ICON_SIZE.chosen, height: ASK_ICON_SIZE.chosen, tintColor: color.text},
    note: {fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.textMuted},
    failure: {fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.dangerText},
    menuEnd: {height: PRESS_MENU.end},
    heldRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: WORKSPACE_PANE.rowGap,
      minHeight: WORKSPACE_PANE.rowHeight,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: WORKSPACE_PANE.rowPadY,
      borderRadius: ds2Radius.card,
      backgroundColor: color.surface,
    },
  });
