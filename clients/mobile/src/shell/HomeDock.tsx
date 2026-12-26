import React, {createContext, useContext, useLayoutEffect, useSyncExternalStore} from 'react';
import {View} from 'react-native';

import type {HomeShelf} from '../features/home/latest/homeShelf';
import {coveredProps, SHELL} from './ShellChrome';

// =============================================================================
// 홈이 제 판 밖에 내주는 것 (#8126). 홈의 상태에서 나오지만 자리는 홈의 것이 아니다. 홈은 넘기기만 하고, 바뀔 때마다 다시 그려지는 것은 받는 자리 하나뿐이다.
//
//   bar     탭바 바로 위의 되돌리기 줄. 대화에 들어가면 탭바와 함께 내려간다.
//   menu    꾹 누른 줄의 메뉴. 찾기의 줄도 같은 메뉴를 여는데, 숨은 판(`display: none`) 안의 모달은 크기가 없어 서지 못한다.
//   shelf   홈이 아는 대화들(`HomeShelf`). 찾기가 읽는다.
//
// 셸 밖(하네스 · 시험)에서는 홈이 제 바닥에 그대로 그리고, 찾기에는 홈의 줄이 없다.
// =============================================================================

interface Slot<T> {
  set: (value: T) => void;
  get: () => T;
  subscribe: (listener: () => void) => () => void;
}

export interface HomeDock {
  bar: Slot<React.ReactNode>;
  menu: Slot<React.ReactNode>;
  shelf: Slot<HomeShelf | null>;
}

function createSlot<T>(first: T): Slot<T> {
  let value = first;
  const listeners = new Set<() => void>();
  return {
    set: next => {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
    get: () => value,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const createHomeDock = (): HomeDock => ({bar: createSlot<React.ReactNode>(null), menu: createSlot<React.ReactNode>(null), shelf: createSlot<HomeShelf | null>(null)});

const DockContext = createContext<HomeDock | null>(null);
export const HomeDockProvider = DockContext.Provider;

function useHandOver<T>(slot: Slot<T | null> | undefined, value: T | null): void {
  useLayoutEffect(() => slot?.set(value), [slot, value]);
  useLayoutEffect(() => () => slot?.set(null), [slot]);
}

/** 되돌리기 줄. 셸 안이면 `null` 을 돌려주고 셸이 그린다. */
export function useHomeDock(node: React.ReactNode): React.ReactNode {
  const dock = useContext(DockContext);
  useHandOver(dock?.bar, node);
  return dock === null && node !== null ? <View pointerEvents="box-none" style={DOCK}>{node}</View> : null;
}

/** 꾹 누른 줄의 메뉴. 셸 안이면 `null` 을 돌려주고 셸이 그린다. */
export function useHomeMenu(node: React.ReactNode): React.ReactNode {
  const dock = useContext(DockContext);
  useHandOver(dock?.menu, node);
  return dock === null ? node : null;
}

export function useLendShelf(shelf: HomeShelf | null): void {
  useHandOver(useContext(DockContext)?.shelf, shelf);
}

const still = () => () => undefined;
/** 홈이 내준 대화들. 보이지 않는 동안에는 새 글마다 다시 그리지 않는다. */
export function useHomeShelf(active: boolean): HomeShelf | null {
  const shelf = useContext(DockContext)?.shelf;
  const get = () => shelf?.get() ?? null;
  return useSyncExternalStore(active && shelf !== undefined ? shelf.subscribe : still, get, get);
}

/** 셸이 탭바 바로 위에 두는 자리. */
export function HomeDockHost({dock, active, covered}: {dock: HomeDock; active: boolean; covered: boolean}): React.JSX.Element | null {
  const node = useSyncExternalStore(dock.bar.subscribe, dock.bar.get, dock.bar.get);
  if (!active || node === null) return null;
  return (
    <View pointerEvents="box-none" style={DOCK} {...coveredProps(covered)} testID="home-dock">
      {node}
    </View>
  );
}

/** 되돌리기 줄이 지금 서 있는가. */
export function useHomeDockShown(dock: HomeDock): boolean {
  return useSyncExternalStore(dock.bar.subscribe, () => dock.bar.get() !== null);
}

export function HomeMenuHost({dock}: {dock: HomeDock}): React.JSX.Element {
  return <>{useSyncExternalStore(dock.menu.subscribe, dock.menu.get, dock.menu.get)}</>;
}

const DOCK = {position: 'absolute', left: 0, right: 0, bottom: SHELL.bottom + SHELL.barHeight + SHELL.plusGap} as const;
