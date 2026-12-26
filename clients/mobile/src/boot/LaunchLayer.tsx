import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {WAIT_WORDS} from '@momo/core/features/waiting/ladder';
import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, Easing, PixelRatio, StyleSheet, useWindowDimensions, View} from 'react-native';

import {PrimaryButton} from '../design/atoms';
import {LAUNCH_COVER_MS} from '../design/motion';
import {LaunchAppearance, paletteFor} from '../design/theme';
import {space} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {ComettoWait} from '../features/waiting/ComettoWait';
import {useWait} from '../features/waiting/useWait';
import {useReduceMotion} from '../lib/useReduceMotion';
import {beginLaunch, covers, endLaunch, landLaunch, useLaunch, type Launch} from './launch';

// =============================================================================
// 앱을 켤 때의 코메토 (#8097, 확정 시안 logo-motion B 「굴러와요」). 앱 바깥의 층 하나가 처음부터 끝까지 그린다.
//
//   1 네이티브 화면   밝은 한 색 가운데에 별을 짚고 선 코메토(`LaunchScreen.storyboard`). 같은 그림이 앱의 뒤에도 한 겹 깔려 있다(`AppDelegate`)
//   2 이어받기        자바스크립트의 그림이 다 풀리면 그 자리 · 그 크기에서 바탕까지 한 번에 바꾸고 구르기 시작한다. 그때까지 앱은 투명하다:
//                     앱이 먼저 칠해지면 그 사이에 코메토가 없는 장이 낀다
//   3 앱의 틀         홈의 머리와 하단 줄이 서면 밝은 바탕이 걷히고, 코메토는 그 위에서 목록을 기다린다. 틀은 이때부터 눌린다
//   4 준비됨          목록은 그 자리에서 바로 보인다. 별은 굴러 나가고 코메토는 하단 줄의 제 단추로 뛰어든다. 그 단추가 코메토가 아니거나 없으면 옅어진다
//
// 켜는 화면은 고른 테마도 스킴도 따르지 않는다: 네이티브 화면이 자바스크립트보다 먼저 칠해져 고른 테마를 모르기 때문이다(owner 2026-12-25 「지금의 밝은 한 색」).
// =============================================================================

/** 그림이 이만큼 안에 풀리지 않으면 기다리지 않고 앱을 보인다. */
const PICTURE_LIMIT_MS = 500;
/** 기기가 돌아온 뒤 스스로 다시 이을 틈. 그래도 서버가 답하지 않으면 그렇게 말한다. */
const REJOIN_MS = 1_000;

export function LaunchLayer({children}: {children: React.ReactNode}): React.JSX.Element {
  // 처음 그리기 전에 한 번: 앱을 켜는 기다림은 누가 붙들기 전에 이미 시작돼 있다.
  useState(beginLaunch);
  const launch = useLaunch();
  const [up, setUp] = useState(false);
  // 그림보다 앱이 먼저 준비됐으면 그림을 기다리지 않는다.
  const unseen = launch?.id === 0 && !up && !launch.done;
  useEffect(() => {
    if (!unseen) return undefined;
    const timer = setTimeout(() => setUp(true), PICTURE_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [unseen]);
  return (
    <>
      <View style={[layout.fill, unseen && layout.unseen]}>{children}</View>
      {launch === null ? null : (
        <LaunchAppearance on={covers(launch)}>
          <Scene key={launch.id} launch={launch} up={!unseen} onUp={() => setUp(true)} />
        </LaunchAppearance>
      )}
    </>
  );
}

/** 점에 맞춘 자리. 네이티브 화면의 그림이 선 점과 같다(가운데가 반 점에 걸리는 폭에서도). */
const snap = (at: number) => Math.round(at * PixelRatio.get()) / PixelRatio.get();

function Scene({launch, up, onUp}: {launch: Launch; up: boolean; onUp: () => void}): React.JSX.Element {
  const {width, height} = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const offline = !useOnline();
  const first = launch.id === 0;
  const stopped = launch.retry !== null;
  const {act, word} = useWait({since: launch.since, offline: offline || stopped, ready: launch.done, carried: first});
  // 멈춘 까닭이 기기인가. 기기가 돌아오면 로그인은 스스로 다시 이어지므로(`useAuthGate`) 그사이에는 말을 바꾸지 않는다.
  const [cut, setCut] = useState(offline);
  if (offline && !cut) setCut(true);
  useEffect(() => {
    if (!cut || offline || !stopped) return undefined;
    const timer = setTimeout(() => setCut(false), REJOIN_MS);
    return () => clearTimeout(timer);
  }, [cut, offline, stopped]);
  // 기기는 붙어 있는데 서버가 답하지 않았다: 「오프라인이에요」가 아니라 그 말을 하고, 다시 시도를 건넨다. 그 뒤에 이어진 것은 다시 붙은 것이 아니다.
  const halted = stopped && !cut;

  const {speak} = launch;
  const told = halted
    ? {title: CONNECTION_KEYS.serverUnreachableTitle, detail: CONNECTION_KEYS.waitUnreachableDetail}
    : word === null || (word === 'back' && !cut)
      ? null
      : WAIT_WORDS[word];
  const words = speak === null || told === null ? null : {title: speak(told.title), detail: told.detail && speak(told.detail)};

  const cover = useRef(new Animated.Value(1)).current;
  const lifts = up && !covers(launch);
  useEffect(() => {
    if (lifts) Animated.timing(cover, {toValue: 0, duration: LAUNCH_COVER_MS, easing: Easing.linear, isInteraction: false, useNativeDriver: true}).start();
  }, [lifts, cover]);

  const seat = first && !reduceMotion && launch.seat !== null ? {x: launch.seat.x - width / 2, y: launch.seat.y - height / 2} : null;
  const [landed, setLanded] = useState(false);
  const left = launch.done && act === 'none';
  const leaping = left && seat !== null && !landed;
  useEffect(() => {
    if (left && !leaping) endLaunch();
  }, [left, leaping]);

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill} testID="launch">
      {first ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, !up && layout.unseen]}>
          <Animated.View style={[layout.fill, {backgroundColor: paletteFor('light').bg, opacity: cover}]} testID="launch-cover" />
        </View>
      ) : null}
      {act === 'none' && !leaping ? null : (
        <View pointerEvents="box-none" style={[layout.center, {left: snap((width - WAIT_SIZE.hero) / 2), top: snap((height - WAIT_SIZE.hero) / 2)}]}>
          <ComettoWait
            act={act === 'none' ? 'leave' : act}
            words={words}
            carried={first}
            hold={!up}
            seat={seat}
            onShown={onUp}
            onLanded={() => {
              landLaunch();
              setLanded(true);
            }}
            testID="launch-cometto">
            {halted && speak !== null ? (
              <View style={layout.retry}>
                <PrimaryButton label={speak(CONNECTION_KEYS.retry)} onPress={() => launch.retry?.()} testID="restore-retry" />
              </View>
            ) : null}
          </ComettoWait>
        </View>
      )}
    </View>
  );
}

const layout = StyleSheet.create({
  fill: {flex: 1},
  unseen: {opacity: 0},
  center: {position: 'absolute'},
  retry: {marginTop: space.lg},
});
