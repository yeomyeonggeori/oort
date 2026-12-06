import React from 'react';
import {View} from 'react-native';
import {NoticeBlock} from '../../design/atoms';

export interface HuddleNoticeContent {
  text: string;
  dismissLabel: string;
  onDismiss: () => void;
}

/**
 * 허들 안내 한 줄 — 폰 디자인 시스템의 기존 `NoticeBlock`을 그대로 쓴다(#2768 B1 · H-1).
 * 띠 그릇(`HuddleHost`) 안에서는 `flush`로 바깥 여백을 걷어 띠와 같은 `space.sm` 간격으로 흐르고,
 * 통화 화면(`HuddleCallScreen`) 안에서는 단추 줄 위에 인라인으로 선다.
 */
export function HuddleNoticeBanner({
  notice,
  flush = false,
}: {
  notice: HuddleNoticeContent;
  /** 띠 그릇 안처럼 바깥 그릇이 좌우 · 위아래 간격을 쥐는 자리면 `NoticeBlock`의 바깥 여백을 걷는다. */
  flush?: boolean;
}): React.JSX.Element {
  return (
    <View
      accessibilityRole="alert"
      accessibilityLabel={notice.text}
      accessibilityLiveRegion="polite"
      accessibilityActions={[{name: 'dismiss', label: notice.dismissLabel}]}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'dismiss') notice.onDismiss();
      }}
      onAccessibilityEscape={notice.onDismiss}
      testID="huddle-notice">
      <NoticeBlock
        headline={notice.text}
        onDismiss={notice.onDismiss}
        flush={flush}
        testID="huddle-notice-block"
      />
    </View>
  );
}
