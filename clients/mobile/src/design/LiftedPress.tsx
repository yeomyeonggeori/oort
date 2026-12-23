import React, {createContext, forwardRef, useContext, useRef} from 'react';
import {Pressable, useWindowDimensions, type GestureResponderEvent, type LayoutChangeEvent, type PressableProps, type View} from 'react-native';

// =============================================================================
// 키보드가 들어 올린 칸 안의 누름 (#8185, 추천 줄에서 먼저 찾은 #8110).
//
// `Pressable` 은 손가락이 조금이라도 움직이면 그것이 아직 단추 위인지를 **JS 가 아는 자리**로 본다. 그런데 키보드가 올라온 동안 도크는
// 네이티브 변환으로 그 높이만큼 떠 있어서(`lib/keyboardPane.tsx`) JS 가 아는 자리는 실제보다 아래다: 1pt 만 떨려도 「벗어났다」가 되어 누르기가 끊긴다.
//
// 그래서 떠 있는 칸은 세로 판정을 여기서 한다. RN 에게는 세로를 창 높이만큼 놓아주라고 하고, 떼는 순간 손가락이 실제 자리에서 벗어났으면
// `onPress` 를 버린다. 실제 자리는 닿은 점에서 얻는다: 화면 좌표(`pageY`) − 단추 안 좌표(`locationY`)는 둘 다 네이티브가 재므로 변환이 들어 있다.
// 놓아주는 거리는 RN 의 기본값 그대로라 「누른 채 밀어내서 취소」도 그대로다. 가로는 변환이 없어 RN 의 판정이 맞다.
//
// 쓰는 법: 떠 있는 칸의 뿌리를 `LiftedArea` 로 감싸고, 그 안의 단추는 `Pressable` 대신 `LiftedPressable` 을 쓴다. 밖에서는 `Pressable` 과 같다.
// =============================================================================

/** RN `Pressability` 의 기본 놓아주기(`DEFAULT_PRESS_RECT_OFFSETS`). */
const RETENTION = {top: 20, bottom: 30};

const Lifted = createContext(false);

export function LiftedArea({children}: {children: React.ReactNode}): React.JSX.Element {
  return <Lifted.Provider value>{children}</Lifted.Provider>;
}

export const LiftedPressable = forwardRef<View, PressableProps>(function LiftedPressable(props, ref) {
  return useContext(Lifted) ? <Judged {...props} ref={ref} /> : <Pressable {...props} ref={ref} />;
});

const Judged = forwardRef<View, PressableProps>(function Judged({onPress, onTouchStart, onLayout, hitSlop, ...rest}, ref) {
  const {height: windowHeight} = useWindowDimensions();
  const height = useRef<number | null>(null);
  /** 닿은 단추의 실제 위쪽 끝(화면 좌표). 낭독의 누르기는 터치 없이 와서 비어 있다. */
  const top = useRef<number | null>(null);
  const slop = typeof hitSlop === 'number' ? {top: hitSlop, bottom: hitSlop} : hitSlop;

  const strayed = (event: GestureResponderEvent): boolean => {
    const from = top.current;
    top.current = null;
    const touch = event?.nativeEvent?.changedTouches?.[0] ?? event?.nativeEvent;
    if (from === null || height.current === null || typeof touch?.pageY !== 'number') return false;
    const above = from - (slop?.top ?? 0) - RETENTION.top;
    const below = from + height.current + (slop?.bottom ?? 0) + RETENTION.bottom;
    return touch.pageY < above || touch.pageY > below;
  };

  return (
    <Pressable
      {...rest}
      ref={ref}
      hitSlop={hitSlop}
      // 닿은 점이 안쪽 그림 · 글자가 아니라 이 단추의 좌표로 오게 한다.
      pointerEvents="box-only"
      pressRetentionOffset={{...RETENTION, top: windowHeight, bottom: windowHeight}}
      onLayout={(event: LayoutChangeEvent) => {
        height.current = event.nativeEvent.layout.height;
        onLayout?.(event);
      }}
      onTouchStart={(event: GestureResponderEvent) => {
        const touch = event.nativeEvent.changedTouches?.[0] ?? event.nativeEvent;
        const edge = touch.pageY - touch.locationY;
        top.current = Number.isFinite(edge) ? edge : null;
        onTouchStart?.(event);
      }}
      onPress={
        onPress
          ? event => {
              if (!strayed(event)) onPress(event);
            }
          : onPress
      }
    />
  );
});
