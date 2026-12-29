import {makeStressRoster} from '@momo/core/features/timeline/stress';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useState} from 'react';
import {Animated, StyleSheet, Text, View} from 'react-native';
import {Booting} from '../App';
import {LaunchLayer} from '../src/boot/LaunchLayer';
import {ComettoLoader} from '../src/design/brand/ComettoLoader';
import {ComettoMini} from '../src/design/brand/ComettoMini';
import {ComettoSmall} from '../src/design/brand/ComettoSmall';
import {OortLoader, pullCometOpacity} from '../src/design/brand/OortLoader';
import {PULL_LOADER_SIZE} from '../src/design/pullRefresh';
import {usePalette, useStyles} from '../src/design/theme';
import {font, space, type Palette} from '../src/design/tokens';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {bandFor} from './connectionStrip';

// =============================================================================
// 기다리는 코메토 캡처 표면 (#8097). 실제 컴포넌트를 그 자리 그대로 세운다.
//
//   xcrun simctl launch <udid> app.momo.ios --args -momoMeasure COMETTO-WAIT-<WHICH>
//   (라이트: LIGHT-COMETTO-WAIT-<WHICH>)
//
//   sizes                 한 색 얼굴 16 · 24 · 40(구르기 · 멈춤), 작은 것 38(흔들리기 · 끊김), 큰 것 156(굴리기 · 끊김)
//   play                  3초부터의 놀이(궁금 → 톡톡 → 굴리기)를 곧바로
//   pull                  당긴 만큼의 작은 혜성: 10 · 30 · 60 · 90 · 97% 와 새로고침이 선 뒤
//   boot                  켜는 층(실제 LaunchLayer + Booting). 붙든 채라 물러나지 않는다: 6.5초면 「연결이 느려요」
//   boot-unreachable      기기는 붙어 있는데 서버가 답하지 않은 켜기(말 + 「다시 시도」)
//   banner-connecting     대화 머리의 연결 띠 「연결 중…」 (실제 ConversationHeader)
//   banner-disconnected   같은 띠 「실시간 연결이 끊겼어요」 + 「지금 다시 연결」 (문장·단추는 코어 연결 상태 모델이 정한다, #5222)
//
// 움직임은 실제로 돈다. 정지 사진은 그 순간의 한 프레임이고, 움직임 증거는 화면 녹화다.
// =============================================================================

const DIRECTORY = makeDirectory(makeStressRoster());
const PULLED = [0.1, 0.3, 0.6, 0.9, 0.97];

export function ComettoWaitSurface({which}: {which: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {textMuted} = usePalette();
  const [pulls] = useState(() => PULLED.map(at => { const pull = new Animated.Value(at); return {pull, ink: pullCometOpacity(pull, new Animated.Value(0))}; }));

  if (which === 'boot') return <LaunchLayer><Booting testID="booting" /></LaunchLayer>;
  if (which === 'boot-unreachable') return <LaunchLayer><Booting onRetry={() => {}} testID="session-unreachable" /></LaunchLayer>;
  if (which === 'play') return <View style={[styles.screen, styles.center]}><ComettoLoader act="play" ink={textMuted} testID="wait-hero" /></View>;
  if (which === 'pull') {
    return (
      <View style={[styles.screen, styles.center]}>
        {pulls.map(({pull, ink}, at) => (
          <View key={PULLED[at]} style={styles.row}>
            <Text style={styles.cap}>{`${Math.round((PULLED[at] ?? 0) * 100)}%`}</Text>
            <Animated.View style={{opacity: ink}}>
              <OortLoader size={PULL_LOADER_SIZE} progress={pull} testID={`wait-pull-${at}`} />
            </Animated.View>
          </View>
        ))}
        <OortLoader size={PULL_LOADER_SIZE} testID="wait-pull-rolling" />
      </View>
    );
  }
  if (which === 'sizes') {
    return (
      <View style={[styles.screen, styles.center]}>
        {[false, true].map(still => (
          <View key={String(still)} style={styles.row}>
            {[16, 24, 40].map(size => <ComettoMini key={size} size={size} still={still} testID={`wait-mini-${size}${still ? '-still' : ''}`} />)}
          </View>
        ))}
        <View style={styles.row}>
          <ComettoSmall rocking testID="wait-small" />
          <ComettoSmall rocking={false} asleep testID="wait-small-off" />
        </View>
        <View style={styles.row}>
          {(['roll', 'off'] as const).map(act => <ComettoLoader key={act} act={act} ink={textMuted} testID={`wait-hero-${act}`} />)}
        </View>
      </View>
    );
  }
  return (
    <View style={styles.screen}>
      <ConversationHeader
        title="agent-lab"
        memberCount="6명"
        kind="public"
        directory={DIRECTORY}
        onBack={() => {}}
        band={bandFor(which === 'banner-disconnected' ? 'realtimeDown' : 'connecting')}
        onReconnect={() => {}}
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    screen: {flex: 1, backgroundColor: color.bg},
    center: {alignItems: 'center', justifyContent: 'center', gap: space.xl},
    row: {flexDirection: 'row', alignItems: 'center', gap: space.xl},
    cap: {fontSize: font.meta, color: color.textMuted},
  });
