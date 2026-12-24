import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import React, {useCallback, useRef, useState} from 'react';
import type {NativeSyntheticEvent} from 'react-native';

// =============================================================================
// `modules/momo-paste-native` 의 얇은 JS 얼굴 (#6589, 시안 9 V1).
//
// 이 모듈에는 클립보드를 임의로 읽는 함수가 없다. 네이티브 쪽은 감싼 입력창 안의
// `RCTUITextView` 에서만 편집 메뉴 표시 여부(`canPerformAction:paste:` -> `hasImages`)를
// 묻고, 사람이 「붙여넣기」나 ⌘V 를 누른 동작 안에서만 그림을 읽어 임시 파일로 건넨다.
//
// 구 네이티브 빌드나 기본 Jest 환경처럼 `MomoPasteNative` 가 없는 곳에서는
// `requireOptionalNativeModule` 이 `null` 을 돌려주고, 이 래퍼는 자식을 그대로 돌려줘
// 입력창이 지금과 완전히 똑같이 동작한다.
// =============================================================================

const MODULE_NAME = 'MomoPasteNative';

export interface NativePastedImage {
  uri: string;
  name: string;
  mime: string;
  sizeBytes: number;
}

/** 그림을 붙인 바로 그 순간. 네이티브가 파일로 쓰는 동안 화면이 자리를 세우고 보내기를 막는다. */
export interface PasteStartEvent {
  /** 이 붙여넣기의 번호. 그릇이 서 있으면 같은 번호의 `PasteImagesEvent` 가 꼭 한 번 뒤따른다. */
  batch: number;
  /** 파일로 쓰고 있는 그림 수. */
  count: number;
}

export interface PasteImagesEvent {
  /** 앞서 알린 붙여넣기의 번호. 쓸 것이 없던 붙여넣기(거절 · 모두 실패)에는 없다. */
  batch?: number;
  files: NativePastedImage[];
  /** 클립보드에 있던 전체 그림 수(남은 칸 상한으로 네이티브에서 자른 몫 포함). */
  totalCount: number;
  /** 읽거나 임시 파일로 저장하지 못한 그림 수. */
  failedCount: number;
  /** 오프라인이라 첨부를 거절한 경우 `'offline'`. */
  refused?: 'offline';
}

interface NativePasteInputViewProps {
  enabled: boolean;
  offline: boolean;
  maxImages: number;
  onPasteStart: (event: NativeSyntheticEvent<PasteStartEvent>) => void;
  onPasteImages: (event: NativeSyntheticEvent<PasteImagesEvent>) => void;
  testID?: string;
  children?: React.ReactNode;
}

let cachedFactory: unknown = null;
let cachedNativeView: React.ComponentType<NativePasteInputViewProps> | null =
  null;

/** 이 빌드에 `MomoPasteNative` 로컬 모듈이 들어 있는가. */
export function isPasteInputNativeAvailable(): boolean {
  return requireOptionalNativeModule(MODULE_NAME) !== null;
}

function resolveNativePasteView(): React.ComponentType<NativePasteInputViewProps> | null {
  if (!isPasteInputNativeAvailable()) return null;
  if (
    cachedNativeView === null ||
    cachedFactory !== requireNativeViewManager
  ) {
    cachedNativeView =
      requireNativeViewManager<NativePasteInputViewProps>(MODULE_NAME);
    cachedFactory = requireNativeViewManager;
  }
  return cachedNativeView;
}

/** 시험 간 네이티브 뷰 캐시 초기화. */
export function resetPasteInputCacheForTest(): void {
  cachedFactory = null;
  cachedNativeView = null;
}

/** 파일로 쓰이고 있는 붙여넣기 하나: 붙인 입력칸(`key` · `target`)과 장수. */
export interface PasteReading<Target> {
  key: string;
  target: Target;
  count: number;
}

/**
 * 붙인 그림이 파일로 쓰이는 동안을 든다(#6589). **붙인 칸**을 함께 적어 두므로, 그 사이 같은 입력창이 다른 스레드로
 * 옮겨 가도 그림은 붙인 칸의 초안으로 간다.
 */
export function usePasteReadings<Target>(): {
  begin: (batch: number, reading: PasteReading<Target>) => void;
  finish: (batch: number | undefined) => PasteReading<Target> | null;
  /** 이 입력칸에서 아직 파일로 쓰이고 있는 그림 수. */
  countFor: (key: string | null) => number;
} {
  const latest = useRef<ReadonlyMap<number, PasteReading<Target>>>(new Map());
  const [readings, setReadings] = useState(latest.current);

  const begin = useCallback((batch: number, reading: PasteReading<Target>) => {
    latest.current = new Map(latest.current).set(batch, reading);
    setReadings(latest.current);
  }, []);
  const finish = useCallback((batch: number | undefined) => {
    const reading = batch === undefined ? undefined : latest.current.get(batch);
    if (batch === undefined || reading === undefined) return null;
    const next = new Map(latest.current);
    next.delete(batch);
    latest.current = next;
    setReadings(next);
    return reading;
  }, []);
  const countFor = useCallback(
    (key: string | null) =>
      [...readings.values()].reduce(
        (sum, reading) => (reading.key === key ? sum + reading.count : sum),
        0,
      ),
    [readings],
  );
  return {begin, finish, countFor};
}

export interface PasteInputContainerProps {
  /** 입력창 그림 붙여넣기를 켜는가(`attachmentTarget` 이 있는 컴포저만). */
  enabled: boolean;
  /** 오프라인이라 첨부를 못 받는가(그림 붙여넣기를 가로채고 거절 까닭만 알린다). */
  offline?: boolean;
  /** 남은 첨부 칸 수(0..MAX_ATTACHMENTS_PER_MESSAGE). 네이티브가 이 수까지만 임시 파일로 저장한다. */
  maxImages: number;
  /** 사람이 「붙여넣기」나 ⌘V 로 그림을 붙인 순간. 파일은 아직 없다. */
  onPasteStart: (event: PasteStartEvent) => void;
  /** 붙인 그림이 임시 파일로 다 쓰였을 때(또는 거절됐을 때). */
  onPasteImages: (event: PasteImagesEvent) => void;
  testID?: string;
  children: React.ReactNode;
}

/**
 * 입력창 `<TextInput>` 만 감싸는 네이티브 붙여넣기 그릇.
 *
 * 모듈이 없는 빌드·시험 환경에서는 추가 뷰 없이 `children` 을 그대로 돌려준다. 있는 빌드에서는
 * `enabled` 가 바뀌어도 그릇이 그대로 선다: 그릇이 서고 걷히면 입력창이 새로 만들어져 자판과 캐럿을 잃는다.
 * 꺼진 그릇은 글 칸에 아무것도 걸지 않는다(`isPasteEnabled`).
 */
export function PasteInputContainer({
  enabled,
  offline = false,
  maxImages,
  onPasteStart,
  onPasteImages,
  testID,
  children,
}: PasteInputContainerProps): React.JSX.Element {
  const onPasteStartRef = useRef(onPasteStart);
  onPasteStartRef.current = onPasteStart;
  const onPasteImagesRef = useRef(onPasteImages);
  onPasteImagesRef.current = onPasteImages;

  const handleNativeStart = useCallback(
    (event: NativeSyntheticEvent<PasteStartEvent>) => {
      onPasteStartRef.current(event.nativeEvent);
    },
    [],
  );

  const handleNativePaste = useCallback(
    (event: NativeSyntheticEvent<PasteImagesEvent>) => {
      onPasteImagesRef.current(event.nativeEvent);
    },
    [],
  );

  const NativeView = resolveNativePasteView();
  if (NativeView === null) {
    return <>{children}</>;
  }

  return (
    <NativeView
      enabled={enabled}
      offline={offline}
      maxImages={Math.max(0, maxImages)}
      onPasteStart={handleNativeStart}
      onPasteImages={handleNativePaste}
      testID={testID ?? 'composer-paste-container'}>
      {children}
    </NativeView>
  );
}
