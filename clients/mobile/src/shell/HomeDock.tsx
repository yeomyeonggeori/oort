import React, {createContext, useContext, useLayoutEffect, useSyncExternalStore} from 'react';
import {View} from 'react-native';

import {coveredProps, ScrollFade, SHELL} from './ShellChrome';

// =============================================================================
// 홈이 탭바 바로 위에 세우는 것(거르기 알약 · 되돌리기 줄)의 자리 (#8126).
//
// 그것들은 홈의 상태에서 나오지만 홈 안에 그리면 셸의 스크롤 페이드 아래에 깔린다. 그래서 홈은 그릴 것을 넘기기만 하고 셸이 페이드 위에 그린다.
// 바뀔 때마다 다시 그려지는 것은 이 자리 하나뿐이다. 셸 밖(하네스 · 시험)에서는 홈이 제 바닥에 그대로 그린다.
// =============================================================================

export interface HomeDock {
  set: (node: React.ReactNode) => void;
  get: () => React.ReactNode;
  subscribe: (listener: () => void) => () => void;
}

export function createHomeDock(): HomeDock {
  let node: React.ReactNode = null;
  const listeners = new Set<() => void>();
  return {
    set: next => {
      if (next === node) return;
      node = next;
      for (const listener of listeners) listener();
    },
    get: () => node,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const DockContext = createContext<HomeDock | null>(null);
export const HomeDockProvider = DockContext.Provider;

/** 홈이 부른다. 셸 안이면 `null` 을 돌려주고 셸이 그린다. */
export function useHomeDock(node: React.ReactNode): React.ReactNode {
  const dock = useContext(DockContext);
  useLayoutEffect(() => dock?.set(node), [dock, node]);
  useLayoutEffect(() => () => dock?.set(null), [dock]);
  return dock === null && node !== null ? <View pointerEvents="box-none" style={DOCK}>{node}</View> : null;
}

/** 셸의 페이드와 그 위의 자리. 세운 것이 있으면 페이드가 그만큼 높다. */
export function HomeDockHost({dock, active, covered}: {dock: HomeDock; active: boolean; covered: boolean}): React.JSX.Element {
  const node = useSyncExternalStore(dock.subscribe, dock.get, dock.get);
  const shown = active && node !== null;
  return (
    <>
      <ScrollFade tall={shown} />
      {shown ? (
        <View pointerEvents="box-none" style={DOCK} {...coveredProps(covered)} testID="home-dock">
          {node}
        </View>
      ) : null}
    </>
  );
}

const DOCK = {position: 'absolute', left: 0, right: 0, bottom: SHELL.bottom + SHELL.barHeight + SHELL.plusGap} as const;
