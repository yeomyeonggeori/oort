import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {StyleSheet, View, type LayoutChangeEvent} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {space} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {CONV} from '../conversation/convDesign';
import {AudioRouteSheet, routeNameKey} from './AudioRouteSheet';
import {BAND, HuddleBand} from './HuddleBand';
import {HuddleCallScreen} from './HuddleCallScreen';
import {HuddleNoticeBanner, type HuddleNoticeContent} from './HuddleNoticeBanner';
import {bandShownFor} from './callModel';
import {useHuddlePeers, useOptionalHuddleCall} from './huddleCallSession';
import {openSystemSettings} from './HuddleRoot';

/** 알림 줄이 스스로 걷히는 시간. 사람이 읽을 만큼이고, 목록 위에 오래 남아 가리지 않는다. */
export const NOTICE_MS = 6_000;

/** 띠가 화면 머리 아래에서 차지하는 세로 자리(위 틈 + 띠 높이 + 아래 틈). 띠가 없으면 0. */
export function huddleBandClearance(shown: boolean, bandHeight: number = BAND.height): number {
  if (!shown) return 0;
  return space.sm + Math.max(BAND.height, bandHeight) + space.sm;
}

/** 띠가 서 있을 때 알림 줄의 시작 y(pt). 띠가 서면 띠 바로 아래, 없으면 띠 자리(머리 아래). */
export function bandNoticeTop(
  bandTop: number,
  showBand: boolean,
  bandHeight: number = BAND.height,
): number {
  return showBand ? bandTop + Math.max(BAND.height, bandHeight) : bandTop;
}

/**
 * 셸에 하나 서는 허들 표면: 통화 띠 + 통화 화면 + 소리 나갈 곳 시트 + 알림 줄(#2768, 시안 19 U4 · U9-6).
 *
 * 공급자가 없거나 런타임이 없는 판이면 **아무것도 그리지 않는다**(없는 기능은 말하지 않는다). 띠는 통화가 열린 대화가 아닌 곳에서만 선다
 * (그 대화에서는 머리의 칩이 같은 일을 한다, `bandShownFor`). 셸이 지금 열린 화면의 측정된 머리 높이(`headerHeight`)를 넘겨 띠가 그 머리
 * 바로 아래에 서고, 화면 쪽은 `huddleBandClearance`만큼 비켜 서서 첫 줄을 가리지 않는다.
 */
export function HuddleHost({
  openChannelId,
  selfMemberId,
  directory,
  onOpenChannel,
  openSettings = openSystemSettings,
  headerHeight = CONV.headHeight,
  onBandHeightChange,
  initialSoundOpen = false,
}: {
  /** 지금 열린 대화(없으면 홈 · 받은함 같은 곳). */
  openChannelId: string | null;
  selfMemberId: string;
  directory: Directory;
  onOpenChannel: (channelId: string, title: string) => void;
  openSettings?: () => void;
  /** 지금 열린 화면의 머리 높이(안전 영역 제외 pt). 셸이 측정값을 넘긴다. */
  headerHeight?: number;
  /** 띠의 실제 높이가 바뀔 때 셸에 알려 목록 비켜 서기 값과 맞춘다. */
  onBandHeightChange?: (height: number) => void;
  /** 소리 나갈 곳 시트를 처음부터 열어 둔다(캡처 표면의 시작값 — 앱은 늘 닫힌 채 시작한다). */
  initialSoundOpen?: boolean;
}): React.JSX.Element | null {
  const huddle = useOptionalHuddleCall();
  const peers = useHuddlePeers();
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const [soundOpen, setSoundOpen] = useState(initialSoundOpen);
  const [bandHeight, setBandHeight] = useState<number>(BAND.height);

  const onBandLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const next = Math.max(BAND.height, Math.ceil(event.nativeEvent.layout.height));
      setBandHeight(prev => (prev === next ? prev : next));
      onBandHeightChange?.(next);
    },
    [onBandHeightChange],
  );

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
  const callScreenOpen = call !== null && callLive && huddle.callOpen;
  const noticeContent: HuddleNoticeContent | null =
    notice === null
      ? null
      : {
          text: formatMessage(notice.key),
          dismissLabel: formatMessage('common.action.close'),
          onDismiss: huddle.dismissNotice,
        };

  return (
    <>
      {call !== null && showBand ? (
        <View
          onLayout={onBandLayout}
          pointerEvents="box-none"
          style={[hostStyles.band, {top: bandTop}]}
          testID="huddle-band-host">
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
      {noticeContent !== null && !callScreenOpen ? (
        <HuddleNoticeBanner
          notice={noticeContent}
          floatingTop={bandNoticeTop(bandTop, showBand, bandHeight)}
        />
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
          notice={callScreenOpen ? noticeContent : null}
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
