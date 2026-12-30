import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {WAIT_WORDS, type WaitAct} from '@momo/core/features/waiting/ladder';
import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, StyleSheet, useWindowDimensions, View} from 'react-native';

import {PrimaryButton} from '../design/atoms';
import {useTheme} from '../design/theme';
import {space} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {ComettoWait, type WaitWords} from '../features/waiting/ComettoWait';
import {useWait} from '../features/waiting/useWait';
import {haptics} from '../lib/haptics';
import {beginLaunch, endLaunch, lightLaunch, useLaunch, type Launch} from './launch';
import {launchSky} from './launchSky';

// =============================================================================
// 앱 바깥의 기다림 (#8097). 둘 가운데 하나다.
//
//   앱을 켤 때      네이티브의 밤하늘이 그린다(확정 시안 「혜성이 하늘을 가르고 코메토 자리에 앉아요」, `launchSky`). 여기는 말과 끊김을 건네고 소식을 받는다
//   그 뒤의 기다림   로그인을 다시 되살릴 때. 앱을 덮지 않고, 0.3초가 지나면 코메토가 가운데에서 별을 굴린다. 하늘이 없는 옛 빌드에서는 켤 때도 이쪽이다:
//                   앱이 바로 보인다
//
// 무엇을 말할지는 둘이 같다(`useTold`).
// =============================================================================

/** 기기가 돌아온 뒤 스스로 다시 이을 틈. 그래도 서버가 답하지 않으면 그렇게 말한다. */
const REJOIN_MS = 1_000;

export function LaunchLayer({children}: {children: React.ReactNode}): React.JSX.Element {
  // 처음 그리기 전에 한 번: 앱을 켜는 기다림은 누가 붙들기 전에 이미 시작돼 있다.
  useState(beginLaunch);
  const launch = useLaunch();
  return (
    <>
      <View style={layout.fill}>{children}</View>
      {launch === null ? null : launch.sky ? <Sky key={launch.id} launch={launch} /> : <Scene key={launch.id} launch={launch} />}
    </>
  );
}

/** 지금 무엇을 하고 무슨 말을 하나. */
function useTold(launch: Launch): {act: WaitAct; words: WaitWords | null; retry: string | null} {
  const offline = !useOnline();
  const stopped = launch.retry !== null;
  const {act, word} = useWait({since: launch.since, offline: offline || stopped, ready: launch.done, carried: launch.sky});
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
  return {
    act,
    words: speak === null || told === null ? null : {title: speak(told.title), detail: told.detail && speak(told.detail)},
    retry: halted && speak !== null ? speak(CONNECTION_KEYS.retry) : null,
  };
}

/** 켤 때. 그리는 것은 없다. */
function Sky({launch}: {launch: Launch}): null {
  const {act, words, retry} = useTold(launch);
  const {title, detail} = words ?? {};
  const again = useRef(launch.retry);
  again.current = launch.retry;
  useEffect(
    () =>
      launchSky.listen(turn => {
        if (turn === 'ink') lightLaunch();
        else if (turn === 'retry') again.current?.();
        else endLaunch();
      }),
    [],
  );
  // 소식을 듣기 전에 이미 걷혔으면(시험용 화면이 걷은 때) 기다릴 것이 없다.
  useEffect(() => {
    if (!launchSky.standing()) endLaunch();
  }, []);
  const {scheme} = useTheme();
  useEffect(() => launchSky.prepare(scheme === 'light', haptics.allows('launchLanded')), [scheme]);
  const rests = act === 'off';
  useEffect(() => launchSky.rest(rests), [rests]);
  useEffect(() => {
    launchSky.say(title === undefined ? null : {title, detail, action: retry ?? undefined});
    // iOS에는 live region이 없다. 말이 설 때 한 번 알린다.
    if (title !== undefined) AccessibilityInfo.announceForAccessibility([title, detail].filter(Boolean).join('. '));
  }, [title, detail, retry]);
  return null;
}

function Scene({launch}: {launch: Launch}): React.JSX.Element {
  const {width, height} = useWindowDimensions();
  const {act, words, retry} = useTold(launch);
  const left = launch.done && act === 'none';
  useEffect(() => {
    if (left) endLaunch();
  }, [left]);
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill} testID="launch">
      {act === 'none' ? null : (
        <View pointerEvents="box-none" style={[layout.center, {left: (width - WAIT_SIZE.hero) / 2, top: (height - WAIT_SIZE.hero) / 2}]}>
          <ComettoWait act={act} words={words} testID="launch-cometto">
            {retry === null ? null : (
              <View style={layout.retry}>
                <PrimaryButton label={retry} onPress={() => launch.retry?.()} testID="restore-retry" />
              </View>
            )}
          </ComettoWait>
        </View>
      )}
    </View>
  );
}

const layout = StyleSheet.create({
  fill: {flex: 1},
  center: {position: 'absolute'},
  retry: {marginTop: space.lg},
});
