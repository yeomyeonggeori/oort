import {localeAutonyms} from '@momo/core/i18n/autonyms';
import {supportedLocales} from '@momo/core/i18n/locale';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, StyleSheet, Text, View} from 'react-native';

import {PrimaryButton, QuietButton, Screen} from '../src/design/atoms';
import {SendBar} from '../src/design/SendBar';
import {useStyles} from '../src/design/theme';
import {font, line, space, type Palette} from '../src/design/tokens';
import {dictationNative} from '../src/lib/dictation';
import {useDictation} from '../src/lib/useDictation';

// =============================================================================
// 받아쓰기를 재는 개발 전용 표면 (#8098, ADR-0232 증보 1). 출시 화면이 아니고, `measure/` 는 출시 번들에 들어가지 않는다.
//
//   xcrun simctl launch <udid> app.momo.ios -momoMeasure DICTATION      (라이트: LIGHT-DICTATION)
//   xcrun devicectl device process launch … app.momo.ios -momoMeasure DICTATION
//
// 위: 이 기기가 스스로 알아듣는 언어와 권한의 지금 값. 아래: 실제 훅과 실제 `SendBar` — 듣기 · 끝 · 취소, 들은 글, 소리 크기.
//
// 실제 아이폰에서 볼 것: 누르자마자 스스로 끝나지 않는지(`앞: interrupted` 가 뜨면 안 된다) · 비행기 모드로 한국어 한 문장 · 말 사이를 3초 쉬었을 때 앞말이 남는지 · 듣다가 잠그기 · 전화 · 이어폰 빼기 ·
// 음악을 틀어 둔 채 듣고 끝냈을 때 음악이 이어지는지. 시뮬레이터에서는 「듣기」를 끝까지 누르지 않는다: 그 마이크는 맥의 마이크다.
// =============================================================================

type Answer = Awaited<ReturnType<NonNullable<typeof dictationNative>['availability']>>;

export function DictationSurface(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [answers, setAnswers] = useState<Readonly<Record<string, Answer>>>({});
  const [text, setText] = useState('쓰던 글');
  const [sent, setSent] = useState(0);
  const latest = useRef(text);
  latest.current = text;
  const dictation = useDictation({read: () => latest.current, write: setText});
  const {phase, block, heard, secondsLeft, ended, waiting, level} = dictation;

  useEffect(() => {
    for (const locale of supportedLocales) {
      void dictationNative?.availability(locale).then(answer => setAnswers(now => ({...now, [locale]: answer})));
    }
  }, [phase]);

  return (
    <Screen>
      <View style={styles.body}>
        <Text style={styles.line} testID="dictation-native">{`부품: ${dictationNative === null ? '없음' : '있음'} · 권한: ${answers['ko-KR']?.permission ?? '-'}`}</Text>
        {supportedLocales.map(locale => (
          <Text key={locale} style={styles.line} testID={`dictation-${locale}`}>
            {`${localeAutonyms[locale]} ${locale}: ${answers[locale] === undefined ? '-' : answers[locale].onDevice ? '기기 안에서 됨' : '안 됨'}`}
          </Text>
        ))}
        <Text style={styles.line} testID="dictation-state">
          {`${phase}${block === null ? '' : ` (${block})`}${ended === null ? '' : ` · 앞: ${ended}`} · 남은 초 ${secondsLeft ?? '-'} · 보냄 ${sent}`}
        </Text>
        <Animated.View style={[styles.wave, {transform: [{scaleX: level}]}]} />
        <Text style={styles.line} testID="dictation-heard">{heard}</Text>
        <SendBar
          value={text}
          onChangeText={setText}
          onSubmit={() => {
            if (!waiting) setSent(count => count + 1);
          }}
          waiting={waiting}
          placeholder="쓰던 글"
          accessibilityLabel="쓰던 글"
          sendLabel="보내기"
          testID="dictation"
        />
        {phase === 'listening' ? (
          <>
            <PrimaryButton label="끝" onPress={dictation.stop} testID="dictation-stop" />
            <QuietButton label="취소" onPress={dictation.cancel} testID="dictation-cancel" />
          </>
        ) : (
          <PrimaryButton label="듣기" onPress={dictation.start} testID="dictation-start" />
        )}
      </View>
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {gap: space.md, padding: space.lg},
    line: {fontSize: font.body, lineHeight: line.body, color: color.text},
    wave: {height: space.sm, backgroundColor: color.primary, transformOrigin: 'left'},
  });
