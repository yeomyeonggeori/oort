import React from 'react';
import {Pressable, StyleSheet} from 'react-native';

import {useFormatMessage} from '../i18n/useFormatMessage';

/**
 * 뜬 것의 바깥(#8126). 보이지 않고, 누르면 닫힌다. 낭독으로는 「닫기」다.
 *
 * 화면을 읽어 주는 기능의 두 번 톡은 이 자리의 **가운데**를 누른 것이 되는데, 거기에는 뜬 것이 서 있을 수 있다. 그래서 닫기를 바로 받는다(`onAccessibilityTap`).
 */
export function TapAway({onPress, testID}: {
  /** 없으면 지금은 닫을 수 없다(요청이 나가 있는 동안). */
  onPress?: () => void;
  testID: string;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={formatMessage('common.action.close')}
      accessibilityState={onPress === undefined ? {disabled: true} : undefined}
      onAccessibilityTap={onPress}
      onPress={onPress}
      style={StyleSheet.absoluteFill}
      testID={testID}
    />
  );
}
