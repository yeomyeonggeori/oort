import type {JoinPrefill} from '@momo/core/features/auth/deepLink';
import {serverLabel} from '@momo/core/features/auth/entryInput';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import React, {useCallback, useEffect, useState, useSyncExternalStore} from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {takeJoinArrival, useJoinArrival} from '../../deeplink/joinLink';
import {Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {usePushPrompt} from '../../push/PushProvider';
import {isPhoneOnboardingHeld, subscribePhoneOnboardingHeld} from '../onboarding/phoneFlow';
import {PRIMER_GATES} from '../releaseNotes/ReleaseNotesSheet';

// =============================================================================
// 로그인된 폰에 온 초대 (ADR-0243 D9, #4253): 「초대를 받았어요」, 어느 서버인지, 다음에 할 일.
//
// 워크스페이스를 더 넣을 수 있으면(`onJoin`, #4289) 이 시트 대신 참여하는 장으로 바로 간다. 넣을 수 없는 폰에서만 이 시트가 서고, 스스로 로그아웃시키지 않는다.
// 어느 쪽이든 사람이 참여를 누르기 전에는 초대의 서버로 아무것도 보내지 않는다. 시트가 서는 순간 코드는 버린다: 로그아웃한 뒤 그 링크를 다시 열면 되고,
// 그때까지 열쇠를 들고 있을 까닭이 없다.
// =============================================================================

/** 온 초대의 서버(주소가 없는 초대는 빈 글). 시트가 서 있지 않으면 `null`. `onJoin` 이 있으면 초대를 그대로 넘기고 시트는 서지 않는다. */
export function useInviteLink(onJoin: ((invite: JoinPrefill) => void) | null = null): {
  server: string | null;
  /** 이번 실행에 초대를 만났는가. 스스로 올라오는 다른 시트(업데이트 소식)는 이때 다음 실행으로 미룬다. */
  met: boolean;
  close: () => void;
} {
  const arrival = useJoinArrival();
  const {gate} = usePushPrompt();
  // 첫 연결 흐름(알림 장 · 「준비됐어요」)이 화면을 쥔 동안은 기다린다(`ReleaseNotesLaunchHost` 와 같은 읽기).
  const onboarding = useSyncExternalStore(
    subscribePhoneOnboardingHeld,
    isPhoneOnboardingHeld,
    isPhoneOnboardingHeld,
  );
  const ready = !onboarding && PRIMER_GATES[gate] !== true;
  const [server, setServer] = useState<string | null>(null);
  const [met, setMet] = useState(false);
  useEffect(() => {
    if (arrival === null || !ready) return;
    takeJoinArrival(arrival.token);
    // 서버만 적힌 링크는 로그인 화면의 일이다.
    if (arrival.prefill.inviteCode === '') return;
    // 링크도 알림처럼 새 입구다(#4667): 열려 있던 시트를 걷고 선다. 이미 이 시트가 서 있으면 주소만 바뀐다.
    if (server === null) dismissTemporarySurfaces();
    setMet(true);
    if (onJoin === null) setServer(arrival.prefill.serverUrl);
    else onJoin(arrival.prefill);
  }, [arrival, ready, server, onJoin]);
  const close = useCallback(() => setServer(null), []);
  return {server, met: met || arrival !== null, close};
}

/**
 * iOS 는 다른 Modal(시트 · 공유 시트 · 경고창)이 떠 있거나 내려가는 중이면 새 Modal 을 거절하고, 거절했다고 알려 주지 않는다(#5417). 이 시트는
 * 사람이 앱 안에서 연 것이 아니라 언제든 그 위로 올 수 있어서, 떴다는 신호(`onShow`)가 이 시간 안에 없으면 걷고 다시 세운다.
 */
const PRESENT_AGAIN_MS = 600;

export function InviteLinkSheet({
  server,
  onClose,
  onOpenSettings,
}: {
  server: string;
  onClose: () => void;
  onOpenSettings: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [presented, setPresented] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (presented) return undefined;
    const timer = setTimeout(() => setAttempt(current => current + 1), PRESENT_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [presented, attempt]);
  const title = formatMessage('mobile.inviteLink.title');
  const closeLabel = formatMessage('mobile.inviteLink.close');
  return (
    <PageSheet
      key={attempt}
      height="fit"
      onClose={onClose}
      onShow={() => setPresented(true)}
      accessibilityLabel={title}
      scrimLabel={closeLabel}
      scrimTestID="invite-link-sheet-backdrop"
      testID="invite-link-sheet">
      <SheetHeader title={title} closeLabel={closeLabel} closeTestID="invite-link-close" />
      <SheetScroll>
        <GroupCard>
          <View style={styles.body}>
            {/* 줄이지 않고 접는다: 긴 주소의 뒤가 잘리면 어느 서버인지 알 수 없다. */}
            {server !== '' ? (
              <Text style={styles.server} testID="invite-link-server">
                {serverLabel(server)}
              </Text>
            ) : null}
            <Sentence style={styles.next} testID="invite-link-next">
              {formatMessage('mobile.inviteLink.next')}
            </Sentence>
          </View>
        </GroupCard>
        <GroupCard>
          <ListRow
            title={formatMessage('mobile.inviteLink.openSettings')}
            accessory="chevron"
            closesSheet
            onPress={onOpenSettings}
            testID="invite-link-settings"
          />
        </GroupCard>
      </SheetScroll>
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {gap: space.xs, paddingHorizontal: SHEET.cardInset, paddingVertical: space.md},
    server: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    next: {fontSize: font.body, lineHeight: line.body, color: color.textMuted},
  });
