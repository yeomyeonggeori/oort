import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import React, {useCallback, useRef} from 'react';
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

export interface PasteImagesEvent {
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

export interface PasteInputContainerProps {
  /** 입력창 그림 붙여넣기를 켜는가(`attachmentTarget` 이 있는 컴포저만). */
  enabled: boolean;
  /** 오프라인이라 첨부를 못 받는가(그림 붙여넣기를 가로채고 거절 까닭만 알린다). */
  offline?: boolean;
  /** 남은 첨부 칸 수(0..MAX_ATTACHMENTS_PER_MESSAGE). 네이티브가 이 수까지만 임시 파일로 저장한다. */
  maxImages: number;
  /** 사람이 「붙여넣기」나 ⌘V 로 그림을 붙였을 때. */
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
  onPasteImages,
  testID,
  children,
}: PasteInputContainerProps): React.JSX.Element {
  const onPasteImagesRef = useRef(onPasteImages);
  onPasteImagesRef.current = onPasteImages;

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
      onPasteImages={handleNativePaste}
      testID={testID ?? 'composer-paste-container'}>
      {children}
    </NativeView>
  );
}
