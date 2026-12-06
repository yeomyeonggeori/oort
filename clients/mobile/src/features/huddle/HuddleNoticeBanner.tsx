import React from 'react';
import {View, type ViewStyle} from 'react-native';
import {NoticeBlock} from '../../design/atoms';

export interface HuddleNoticeContent {
  text: string;
  dismissLabel: string;
  onDismiss: () => void;
}

/**
 * 허들 안내 한 줄 — 폰 디자인 시스템의 기존 `NoticeBlock`을 그대로 쓴다(#2768 B1).
 * 띠가 서 있으면 띠 바로 아래(zIndex 15), 통화 화면이 열려 있으면 통화 화면 안 단추 줄 위에 선다.
 */
export function HuddleNoticeBanner({
  notice,
  floatingTop,
}: {
  notice: HuddleNoticeContent;
  /** 떠 있을 때 화면 위에서의 y(pt). 통화 화면 안에서는 흐름에 앉아 생략한다. */
  floatingTop?: number;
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
      style={floatingTop === undefined ? undefined : [NOTICE_FLOAT, {top: floatingTop}]}
      testID="huddle-notice">
      <NoticeBlock
        headline={notice.text}
        onDismiss={notice.onDismiss}
        testID="huddle-notice-block"
      />
    </View>
  );
}

// 색이 없는 자리 값뿐이라 팔레트 팩토리 없이 낱 상수로 둔다(즉시 부르는 StyleSheet.create 금지 규칙).
const NOTICE_FLOAT: ViewStyle = {position: 'absolute', left: 0, right: 0, zIndex: 15};
