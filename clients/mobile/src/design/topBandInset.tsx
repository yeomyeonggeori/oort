import React, {createContext, useCallback, useContext, useEffect, useMemo, useRef} from 'react';
import {View, type LayoutChangeEvent} from 'react-native';

// =============================================================================
// 화면 위 띠(통화 띠 등)가 차지하는 세로 자리와, 지금 열린 화면의 실제 머리 높이를 셸과 나눈다 (#2768 H1).
//
// 셸이 화면마다 머리 높이를 숫자로 적어 두면(하드코딩) 홈 · 받은함 · 대화 머리가 다르거나 큰 글자로 자랄 때
// 띠가 머리와 겹치거나 떠 버린다. 대신 각 화면의 머리가 자기 실제 높이를 `onLayout`으로 셸에 알리고, 띠가 서는 동안
// 셸이 돌려주는 `clearance`만큼 머리 아래 내용이 비켜 선다. 공급자 밖(단독 시험 · 모달)에서는 `clearance`가 0이다.
// =============================================================================

interface TopBandContextValue {
  activeSurface: string;
  clearance: number;
  reportHeaderHeight: (surfaceId: string, height: number) => void;
}

const TopBandContext = createContext<TopBandContextValue | null>(null);
const SurfaceIdContext = createContext<string | null>(null);

export function TopBandInsetProvider({
  activeSurface,
  clearance,
  onHeaderHeight,
  children,
}: {
  activeSurface: string;
  clearance: number;
  onHeaderHeight: (surfaceId: string, height: number) => void;
  children: React.ReactNode;
}): React.JSX.Element {
  const value = useMemo<TopBandContextValue>(
    () => ({
      activeSurface,
      clearance,
      reportHeaderHeight: onHeaderHeight,
    }),
    [activeSurface, clearance, onHeaderHeight],
  );
  return <TopBandContext.Provider value={value}>{children}</TopBandContext.Provider>;
}

/** 화면 하나(탭 · 층)에 이름을 붙여 셸이 지금 위에 선 화면의 머리 높이와 띠 자리를 맞춘다. */
export function TopBandSurfaceScope({
  surfaceId,
  children,
}: {
  surfaceId: string | null;
  children: React.ReactNode;
}): React.JSX.Element {
  return <SurfaceIdContext.Provider value={surfaceId}>{children}</SurfaceIdContext.Provider>;
}

/** 지금 이 화면이 띠를 위해 머리 아래에 비워야 할 높이(pt). 띠가 없거나 공급자 · 범위 밖이면 0. */
export function useTopBandClearance(): number {
  const ctx = useContext(TopBandContext);
  const surfaceId = useContext(SurfaceIdContext);
  if (ctx === null || surfaceId === null) return 0;
  return ctx.activeSurface === surfaceId ? ctx.clearance : 0;
}

/** 이미 계산해 둔 머리 높이(안전 영역 제외 pt)를 셸에 알린다(대화 화면의 `measuredHeaderHeight`용). */
export function useReportHeaderHeightValue(height: number): void {
  const ctx = useContext(TopBandContext);
  const surfaceId = useContext(SurfaceIdContext);
  const report = ctx?.reportHeaderHeight;
  useEffect(() => {
    if (report === undefined || surfaceId === null || height <= 0) return;
    report(surfaceId, height);
  }, [height, report, surfaceId]);
}

/**
 * 화면 머리의 `onLayout`에 달아 실제 높이를 셸에 알린다.
 * 첫 레이아웃 전(그리고 레이아웃 엔진이 없는 시험)을 위해 토큰으로 셈한 기본 높이를 함께 받는다.
 */
export function useReportHeaderHeight(
  initialHeight?: number,
): (event: LayoutChangeEvent) => void {
  const ctx = useContext(TopBandContext);
  const surfaceId = useContext(SurfaceIdContext);
  const report = ctx?.reportHeaderHeight;
  const measuredRef = useRef(false);
  useEffect(() => {
    if (measuredRef.current || report === undefined || surfaceId === null) return;
    if (initialHeight !== undefined && initialHeight > 0) {
      report(surfaceId, initialHeight);
    }
  }, [initialHeight, report, surfaceId]);
  return useCallback(
    (event: LayoutChangeEvent) => {
      if (report === undefined || surfaceId === null) return;
      const height = Math.ceil(event.nativeEvent.layout.height);
      if (height <= 0) return;
      measuredRef.current = true;
      report(surfaceId, height);
    },
    [report, surfaceId],
  );
}

/** 띠가 서는 동안 머리 바로 아래에 자리를 차지하는 빈 칸. 띠가 걷히면 아무것도 그리지 않는다. */
export function TopBandSpacer(): React.JSX.Element | null {
  const clearance = useTopBandClearance();
  if (clearance <= 0) return null;
  return <View style={{height: clearance}} testID="huddle-band-spacer" />;
}
