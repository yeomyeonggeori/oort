import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {useStyles} from '../../design/theme';
import {font, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {CONV} from '../conversation/convDesign';
import {AudioRouteSheet, routeNameKey} from './AudioRouteSheet';
import {HuddleBand} from './HuddleBand';
import {HuddleCallScreen} from './HuddleCallScreen';
import {bandShownFor} from './callModel';
import {useHuddlePeers, useOptionalHuddleCall} from './huddleCallSession';
import {openSystemSettings} from './HuddleRoot';

/** 알림 줄이 스스로 걷히는 시간. 사람이 읽을 만큼이고, 목록 위에 오래 남아 가리지 않는다. */
export const NOTICE_MS = 6_000;

/**
 * 셸에 하나 서는 허들 표면: 통화 띠 + 통화 화면 + 소리 나갈 곳 시트 + 알림 줄(#2768, 시안 19 U4 · U9-6).
 *
 * 공급자가 없거나 런타임이 없는 판이면 **아무것도 그리지 않는다**(없는 기능은 말하지 않는다). 띠는 통화가 열린 대화가 아닌 곳에서만 선다
 * (그 대화에서는 머리의 칩이 같은 일을 한다, `bandShownFor`). 띠는 머리 줄 바로 아래에 뜬다 — 목록을 밀어내지 않고 위에 뜨는 것이라
 * 머리 아래 첫 줄을 가린다는 점은 2단계가 실제 통화로 한 번 더 재서 정한다(핸드오프 ⑦).
 */
export function HuddleHost({
  openChannelId,
  selfMemberId,
  directory,
  onOpenChannel,
  openSettings = openSystemSettings,
  headerHeight = CONV.headHeight,
  initialSoundOpen = false,
}: {
  /** 지금 열린 대화(없으면 홈 · 받은함 같은 곳). */
  openChannelId: string | null;
  selfMemberId: string;
  directory: Directory;
  onOpenChannel: (channelId: string, title: string) => void;
  openSettings?: () => void;
  headerHeight?: number;
  /** 소리 나갈 곳 시트를 처음부터 열어 둔다(캡처 표면의 시작값 — 앱은 늘 닫힌 채 시작한다). */
  initialSoundOpen?: boolean;
}): React.JSX.Element | null {
  const huddle = useOptionalHuddleCall();
  const peers = useHuddlePeers();
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const [soundOpen, setSoundOpen] = useState(initialSoundOpen);

  const notice = huddle?.notice ?? null;
  const dismissNotice = huddle?.dismissNotice;
  useEffect(() => {
    if (notice === null || dismissNotice === undefined) return;
    const timer = setTimeout(dismissNotice, NOTICE_MS);
    return () => clearTimeout(timer);
  }, [dismissNotice, notice]);

  const call = huddle?.call ?? null;
  const callLive = call !== null && call.phase !== 'connecting' && call.phase !== 'lost';
  const wasLiveRef = useRef(callLive);
  useEffect(() => {
    // 통화가 끝나거나 끊기면 소리 시트 열림도 내린다 — 다음 통화가 시작될 때 저절로 다시 뜨지 않게.
    if (wasLiveRef.current && !callLive) setSoundOpen(false);
    wasLiveRef.current = callLive;
  }, [callLive]);

  if (huddle === null || !huddle.available) return null;
  const bandTop = insets.top + headerHeight + space.sm;
  const title = call === null ? '' : huddle.channelTitle(call.channelId);
  const showBand = call !== null && !huddle.callOpen && bandShownFor(call, openChannelId);

  return (
    <>
      {notice === null ? null : (
        <NoticeLine
          top={bandTop}
          text={formatMessage(notice.key)}
          dismissLabel={formatMessage('common.action.close')}
          onDismiss={huddle.dismissNotice}
        />
      )}
      {call !== null && showBand ? (
        <View pointerEvents="box-none" style={[hostStyles.band, {top: bandTop}]} testID="huddle-band-host">
          <HuddleBand
            call={call}
            title={title}
            onOpen={() => huddle.setCallOpen(true)}
            onToggleMute={() => void huddle.toggleMicrophone()}
            onLeave={() => void huddle.leave()}
            onCancel={huddle.cancel}
            onRejoin={() => void huddle.rejoin()}
            onAllowMicrophone={openSettings}
          />
        </View>
      ) : null}
      {call !== null && callLive ? (
        <HuddleCallScreen
          open={huddle.callOpen}
          call={call}
          title={title}
          directory={directory}
          selfMemberId={selfMemberId}
          peers={peers}
          routeLabel={formatMessage(routeNameKey(call.route))}
          bandTop={bandTop}
          readInputLevel={huddle.readInputLevel}
          onCollapse={() => huddle.setCallOpen(false)}
          onToggleMute={() => void huddle.toggleMicrophone()}
          onOpenSound={() => setSoundOpen(true)}
          onOpenChannel={() => {
            huddle.setCallOpen(false);
            onOpenChannel(call.channelId, title);
          }}
          onLeave={() => void huddle.leave()}
        />
      ) : null}
      {soundOpen && call !== null && callLive ? (
        <AudioRouteSheet
          route={call.route}
          onSelect={route => void huddle.selectRoute(route)}
          onClose={() => setSoundOpen(false)}
        />
      ) : null}
    </>
  );
}

const hostStyles = StyleSheet.create({
  band: {position: 'absolute', left: space.md, right: space.md, zIndex: 10},
});

function NoticeLine({
  top,
  text,
  dismissLabel,
  onDismiss,
}: {
  top: number;
  text: string;
  dismissLabel: string;
  onDismiss: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View
      accessible
      accessibilityRole="alert"
      accessibilityLabel={text}
      accessibilityLiveRegion="polite"
      accessibilityActions={[{name: 'dismiss', label: dismissLabel}]}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'dismiss') onDismiss();
      }}
      onAccessibilityEscape={onDismiss}
      onTouchEnd={onDismiss}
      style={[styles.notice, {top}]}
      testID="huddle-notice">
      <Text style={styles.noticeText}>{text}</Text>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    notice: {
      position: 'absolute',
      left: space.md,
      right: space.md,
      zIndex: 10,
      paddingHorizontal: space.md,
      paddingVertical: space.sm,
      borderRadius: radius.row,
      backgroundColor: color.warnSurface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.warnBorder,
    },
    noticeText: {fontSize: font.meta, lineHeight: 18, color: color.text},
  });
