import {
  ATTACH_COPY,
  attachmentDisplayName,
  isInAppPlayableVideo,
  showsInlinePreview,
  type MessageAttachment,
} from '@momo/core/features/attachments/model';
import { mediaFormatLabel } from './channelMediaModel';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  type GestureResponderHandlers,
  Image,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { BAR_CONTROL_MAX_SCALE } from '../../design/atoms';
import { LiquidGlassAllowed } from '../../design/glass';
import {
  ATTACH_MENU_ICONS,
  CONV_ICON_SIZE,
  CONV_ICONS,
  VIDEO_ICON_SIZE,
  VIDEO_ICONS,
  VIEWER_ICON_SIZE,
  VIEWER_ICONS,
} from '../../design/icons';
import {
  EASE_OUT,
  VIEWER_CHROME_HIDE_MS,
  VIEWER_SNAP_SPRING,
  MENU_CLOSE_WATCHDOG_MS,
  VIEWER_CHROME_SHOW_MS,
} from '../../design/motion';
import { font, line, radius, slopTo, space, type Palette } from '../../design/tokens';
import { useStyles } from '../../design/theme';
import { useFormatMessage } from '../../i18n/useFormatMessage';
import { ReplySwipeGuardContext } from '../conversation/ReplySwipeContainer';
import { useDismissOnEntry } from '../../lib/useDismissOnEntry';
import { useReduceMotion } from '../../lib/useReduceMotion';
import { useAttachmentPreview, measuredAttachmentSize, rememberAttachmentSize } from './content';
import {initialStage, stageTransition, fitStageRect, stageExitRect, type StageRect} from '@momo/core/lib/stageTransition';
import { GlassButton } from './GlassButton';
import {StageHero} from './StageHero';
import { VideoControls } from './VideoControls';
import { VideoViewerPage, type ActiveVideoHandle } from './VideoViewerPage';
import { PLAYBACK, useAttachmentPoster } from './videoContent';
import { LAYOUT } from './videoDesign';
import type {MeasureHeroSource} from './heroSource';
import { ShareSheetTouchShield } from '../../lib/ShareSheetTouchShield';
import { useSaveAttachment, saveNoticeKey } from './useSaveAttachment';
import { useShareAttachment } from './useShareAttachment';
import { useViewerDismiss, type ViewerProgressRef } from './useViewerDismiss';
import {
  backdropStops,
  chromeStops,
  evaluate,
  scaleStops,
  type DragPoint,
} from './viewerDismiss';
import {
  NOTICE_HEIGHT,
  VIEWER,
  VIEWER_GLASS_TONE,
  VIEWER_STAGE,
  viewerCaption,
  viewerCaptionLabel,
  viewerStamp,
  VIEWER_TEXT_SHADOW,
  viewerScrimFade,
  viewerScrimPlateau,
  viewerStripOffset,
} from './viewerDesign';
import {
  DOUBLE_TAP_MS,
  doubleTapScale,
  fullRect,
  isDoubleTap,
  isZoomed,
  maxZoomScale,
  ZOOM_MIN,
  ZOOMED_A11Y_KEY,
  zoomRectAt,
  type ZoomRect,
} from './viewerZoom';

// =============================================================================
// 사진 전체 화면 보기 (#1681 · #3820 → #4293 → #4297).
//
// ## 이 판의 모양 (#4297 — 카카오톡 아이폰 사진 미리보기를 본으로)
//
// **검정 무대** 위에 사진이 화면 가득 서고 막대는 없다. 조작은 사진 위에 **떠 있는 반투명 유리**다(`viewerDesign.ts` 머리말에
// 그림과 값이 있다). 무대는 라이트 테마에서도 검정이다 — 사진은 어두운 방에서 가장 잘 보인다.
//
//   위     왼쪽 둥근 유리 ‹ 뒤로, 그 옆에 보낸 사람 이름·날짜·시각(눌리지 않는다 — 갈 곳이 없다)
//   아래   (두 장 이상) 썸네일 줄 — 누르면 그 장으로 — 과 「N장 중 n번」, 맨 아래 왼쪽 [저장] · 오른쪽 [공유]
//   탭     사진을 한 번 누르면 위·아래 조작이 같이 사라지고 다시 나타난다(불투명도만, 모션 사다리).
//
// 이 전체 화면은 앱의 「페이지」다 — 대화 위에 한 겹 쌓이고 한 겹만 벗기며 돌아가므로 나가는 문이 X 가 아니라 **‹ 뒤로(왼쪽)** 다
// (`docs/design-system/phone-sheets.md` §3 「페이지 머리의 나가는 문은 둘 중 하나다」).
//
// [저장]과 [공유]는 **다른 일을 한다** (#5209, ADR-0168 증보 3, owner 2026-11-03):
//   [저장]  사진·영상을 **사진 보관함에 바로 추가**한다(`useSaveAttachment` — 추가 전용 권한, 처음 한 번만 묻는다. 영상 쪽(#5208)도 같은 훅이다:
//           지금 쪽(`current`)이 영상이면 그 영상을 통째로 받아 보관함에 더한다). 끝나면 아래 상태 알약이 「사진에 저장했어요」라고 말하고
//           (곧 걷힌다), 사진 접근이 꺼져 있으면 「설정 열기」 알약이 서서 남는다.
//   [공유]  내려받아 iOS 공유 시트를 연다(`useShareAttachment`) — 앞 판 그대로다.
// 앞 판은 둘이 같은 일(공유 시트)이었고 사진 보관함에 직접 쓰는 길을 `projectShape.test.ts` 가 막았다. 이제 그 길은 하나로 열려 있고
// 삭제·앨범 같은 나머지 쓰기는 계속 막힌다.
//
// ## 조작은 리퀴드 글래스를 쓰지 않는다 — 블러 + 어두운 틴트다
//
// 이 앱의 유리는 iOS 26 에서 `GlassView`(리퀴드)가 맨 위 갈래지만, **조상에 불투명도 애니메이션이 걸린 유리는 리퀴드가 될 수
// 없다**(`design/glass.tsx` 머리말 — UIKit 이 알파가 낮은 동안 효과를 건너뛰고, 한 번 페이드된 곳이 세션 내내 평평해졌다,
// design-review #3580 High). 조작 덩어리는 두 가지로 불투명도가 움직인다: 사진을 눌러 숨길 때, 그리고 쓸어 닫는 동안
// (`chromeStops`, #4293). 그래서 `LiquidGlassAllowed` 를 끄고 블러 갈래(`expo-blur`)에 어두운 틴트(`VIEWER_GLASS_TONE`)를
// 얹는다. 앱 셸도 같은 이유로 자기 자식에게 이미 끈다 — 이 Modal 은 React 로는 그 자손이다.
//
// ## 안전 영역 (#4293 — 베타 테스터가 뷰어에 갇혔다)
//
// 앞 판은 Modal 안의 첫 줄에 단추 띠를 놓았다. Modal 은 화면 **전체**를 덮으므로 그 줄은 상태 막대·다이내믹 아일랜드 밑에
// 깔렸고, 닫기·공유는 눌리지 않았다. 지금도 같은 규칙이다: 위쪽 조작은 `insets.top` 아래에서 시작하고 가로 여백은 `insets.left·
// right` 보다 좁아지지 않으며, 아래쪽 조작은 `insets.bottom` 위에서 끝난다. 인셋은 Modal **안의** `SafeAreaProvider` 에서 읽는다
// — Modal 은 앱 루트와 다른 네이티브 계층이다(`PageSheet` 와 같다). 사진 자체는 **화면 가득**이다(조작이 그 위에 뜬다).
//
// 아래로 쓸어 닫기도 그대로다(`viewerDismiss.ts` 의 규칙, `useViewerDismiss.ts` 의 배선): 단추가 어떤 이유로든 가려져도 사진을
// 쓸어 내리면 닫힌다. 끄는 동안 배경이 옅어져 뒤의 대화가 비치므로 Modal 이 `transparent` 이고 배경은 이 파일이 그린다.
//
// ## 응답을 쥐는 자리 — 쪽이다 (design-review r2 B-1)
//
// 사진 위에 닿은 손가락은 뿌리가 아니라 **쪽**(`ViewerPage` 의 View)이 쥔다. 뿌리는 가로 ScrollView 의 조상이고, iOS 의
// ScrollView 는 조상이 JS 응답자이면 스크롤을 시작하지 못한다 — 둘째 판은 이것 때문에 옆으로 넘기기가 죽었다(jest 에는 네이티브
// 스크롤뷰가 없어 초록이었다). 뿌리는 사진 밖에 닿은 손가락만 쥔다. 자세한 까닭은 `useViewerDismiss.ts` 머리말이다.
//
// **조작이 사진 위에 뜨면서 이 위험이 되살아났다.** 조작 덩어리의 빈 곳(단추 옆·썸네일 줄 둘레)에 닿은 손가락이 위로 번져
// 뿌리에 닿으면 뿌리가 JS 응답자가 되어 그 아래 쪽의 옆으로 넘기기가 죽는다. 그래서 조작 덩어리는 **`pointerEvents="box-none"`**
// (보일 때) 이라 빈 곳을 통과시키고, 글자(이름·캡션·안내)는 `none` 이라 닿지 않으며, 숨었을 때는 덩어리가 통째로 `none` 이다
// (보이지 않는 44pt 단추가 눌리지 않게). 이 구조를 지키는 것은 `attachmentViewer.test.tsx` 의 「조작 덩어리는 빈 곳을 통과시킨다」와
// 「사진 위에 닿은 손가락을 쥐는 뷰는 가로 스크롤뷰의 조상이 아니다」, 그리고 Maestro 105 의 「3장 중 3번」 단정이다.
//
// ## 확대 (#4769) — 쪽 안의 스크롤뷰가 하고, 응답자는 그 **안**에 있다
//
// 쪽마다 iOS 스크롤뷰(`maximumZoomScale` 3 — 아주 긴 그림만 화면을 채우는 배율까지, #5224 · `minimumZoomScale` 1 · `centerContent`)를 두고 사진을 그 안에 놓는다 — 두 손가락 확대·끌어 옮기기·
// 놓으면 1 로 돌아오기는 UIKit 이 한다(새 의존 없음). JS 가 하는 일은 셋이다(값과 계산은 `viewerZoom.ts`).
//   ① 확대 상태를 `onScroll`·`onScrollEndDrag` 의 `zoomScale` 로 읽어, 확대 중이면 가로 넘기기(`scrollEnabled`)와 쓸어 닫기(`enabled`)를 끈다.
//      원래 크기로 돌아오면 다시 켠다.
//   ② 두 번 탭이면 `scrollResponderZoomTo` 로 탭한 곳 둘레 2배(아주 긴 그림은 높이·폭 맞춤) ↔ 원래 크기(동작 줄이기면 움직임 없이 바로).
//   ③ 장이 바뀌면(썸네일·넘기기) 앞 장의 확대를 푼다.
//
// **응답자는 확대 스크롤뷰의 자손이어야 한다.** 위 「응답을 쥐는 자리」와 같은 까닭이다: iOS 스크롤뷰는 superview 사슬에 JS 응답자가 있으면 스크롤·확대를
// 시작하지 못한다. 그래서 `pageHandlers` 는 쪽 바깥이 아니라 확대 스크롤뷰의 **첫 자식 View**(`attachment-viewer-page`)에 펼친다 — 스크롤뷰 안의
// `Pressable` 과 같은 모양이다. 이 View 는 확대 스크롤뷰의 내용이라 확대 중에도 탭(조작 숨김·두 번 탭)을 받는다. 확대 스크롤뷰는
// `alwaysBounceVertical`·`alwaysBounceHorizontal` 이 꺼져 있어 **원래 크기에서는 팬을 시작하지 못한다** — 아래로 쓸어 닫기와 가로 넘김이 그대로 산다
// (jest 에는 네이티브 스크롤뷰가 없어 이것은 Maestro 의 확대 흐름이 잰다).
//
// **한 번 탭은 두 번 탭 문턱(`DOUBLE_TAP_MS`)만큼 늦다**: 두 번째 탭이 오는지 보고서야 조작을 숨긴다(안 그러면 두 번 탭이 조작을 깜박이게 한다).
//
// ## 화면 어디서든 확대 (#5224) — 빈 곳 받이는 확대 스크롤뷰의 **안**에 있다
//
// 팀 피드백: 가로로 엄청 긴 화면 캡처는 가운데 얇은 선처럼 보이고, **정확히 그 선 위에서만** 핀치가 확대됐다(카카오톡은 그림 밖 검은 빈 곳에서도 되고,
// 엄지는 그림·검지는 빈 곳이어도 된다). 원인은 위 「응답은 확대 스크롤뷰의 자손이어야 한다」의 거울상이었다: 사진을 맞춤 크기로 줄이고(#4775) 나면
// 그림 밖 빈 곳의 터치는 확대 스크롤뷰 **자신**이 맞는 대상이 되어, 응답이 그 **조상**으로 올라갔다 — 앞 판의 빈 곳 응답자(쪽을 감싼 View)와 그 위의 뿌리
// (`frameHandlers`). 조상이 JS 응답자이면 iOS 는 확대·팬을 시작하지 못한다(`_shouldDisableScrollInteraction`). 시뮬레이터에서 손가락 자리를 정해 합성한 핀치로
// 확정했다: 고치기 전에는 그림 밖 두 손가락도, 그림 위 한 손가락 + 빈 곳 한 손가락도 확대되지 않았다. 감싼 View 의 응답자만 빼도, 빈 곳에 받이만 두고 응답자를 안 달아도
// 여전히 안 됐다 — 뿌리의 `frameHandlers` 가 사진 밖 빈 곳을 쥐는 것으로 보인다. 쥐는 뷰가 **스크롤뷰 안**에 있어야 한다. 같은 합성이 그림 위 두 손가락은 확대시켜서(고친 뒤 빌드)
// 합성이 진짜 핀치라는 것은 대조로 확인했다.
//
// 그래서 **빈 곳 받이**(`attachment-viewer-blank`)를 확대 스크롤뷰의 내용 안, 사진 쪽 View 의 **뒤**에 둔다: 쪽 전체(창 크기)를 덮는 투명한 View 이고, 내용 컨테이너
// (맞춤 사진 크기)의 좌상단에서 (-x, -y) 만큼 물러나 컨테이너 밖으로 넘친다. 내용 크기(확대·팬의 범위)는 그대로 맞춤 사진이다 — 검은 여백을 확대·팬하지 않는다(#4775).
// Fabric 의 히트 테스트(`betterHitTest:`)는 넘침이 보이는(`overflow: visible`) 뷰의 범위 밖에 있는 자식도 맞추므로 넘친 받이도 맞는다(시뮬레이터에서 확인). 받이가 맞은 빈 곳의
// 터치는 사진 위와 같은 응답자(`pageHandlers`)가 쥐고 같은 규칙을 쓴다 — 한 번 탭(조작 숨김)·두 번 탭(확대)·아래로 쓸어 닫기·가로 넘기기 양보·둘째 손가락 거절(방패).
// 확대 중에도 받이는 내용과 함께 커져 창을 계속 덮는다(같은 중심에서 같은 배율).
//
// ## 그림 비율에 맞는 최대 배율 (#5224) — `viewerZoom.ts`
//
// 보통 사진은 그대로다(최대 3배·두 번 탭 2배). 채움 배율(창을 가득 채우는 배율)이 5 를 넘는 **아주 긴 그림**(세로 화면에서 약 2.3:1 이상 — 21:9 파노라마·긴 캡처)은
//   · 최대 배율(핀치 상한)이 채움 배율까지(상한 48) 올라간다 — 2072×110 은 폭에 맞추면 높이 약 21pt 라 3배(62pt)로는 읽을 수 없고, 41배면 화면 높이를 채운다.
//   · 두 번 탭은 **원본 글자가 또렷하게 남는 크기까지만** 키운다(owner 결정, 2단계): 원본 1픽셀 = 화면 1pt 가 되는 배율(2072×110 은 약 5.15배 — 보이는 높이 110pt)을
//     `clamp(…, 2, 최대 배율)` 로 자른다. 더 크게는 두 손가락으로 벌린다. 원본 크기는 불러온 그림의 크기(`natural`)이고 모르면 높이·폭 맞춤까지 간다.
//   다시 두 번 탭하면 처음 크기다. 가로로 긴 그림은 높이, 세로로 긴 그림은 폭이 기준이다 — 끌어서 읽는다.
//
// ## Hero와 확대의 경계 (#4775)
//
// Modal 자체의 전환은 없다. 썸네일을 잰 뒤 `StageHero`가 맞춤 사진 영역으로 자라고, 조작은 도착 후에 선다.
// 닫기는 현재 첨부 ID를 다시 잰다. 확대 중이면 네이티브 맞춤 완료 후 hero가 시작하고, 끌어 닫기는 놓은 위치를 잇는다.
// 확대 스크롤 내용도 실제 맞춤 사진 크기다(검은 여백을 확대·팬하지 않는다). 사진 밖의 손짓은 확대 스크롤뷰 안의
// 빈 곳 받이가 받으므로(위 「화면 어디서든 확대」), 여백에서 시작한 옆 넘기기·핀치도 살아 있다. 상태 기계는 공용 `stageTransition`에 있다.
//
// ## 조작을 숨길 때 보조기술
//
// 숨은 조작은 보이지 않을 뿐 아니라 **읽히지도 않는다**(`accessibilityElementsHidden`) — 보이지 않는 단추에 초점이 가면 사람은
// 무엇이 있는지 모른다. 반대로 VoiceOver 가 켜져 있으면 **숨기지 않는다**(탭이 아무것도 하지 않는다): 숨은 조작을 다시 불러올
// 길이 화면의 빈 곳을 누르는 것뿐이라, 화면을 보지 않는 사람에게는 닫는 길(뒤로)을 잃는 일이다.
// =============================================================================

/** 쪽이 프레임에 내미는 확대 손잡이. 프레임이 두 번 탭·장 바뀜을 쪽에 전한다. */
interface PageZoom {
  /** 두 번 탭: 확대 중이면 원래 크기로, 아니면 `point`(창 좌표) 둘레 2배로. */
  toggleAt: (point: DragPoint, animated: boolean) => void;
  /** 원래 크기로 되돌린다(다른 장으로 넘어갔을 때). 확대돼 있지 않으면 아무것도 하지 않는다. */
  reset: (animated: boolean) => void;
}

/** Both the pager and hero read the same fitted geometry, including grid photos first measured on open. */
function usePhotoSize(id: string, uri: string | null) {
  const [measured, setMeasured] = useState<{id: string; size: ReturnType<typeof measuredAttachmentSize>;}>(() => ({id, size: measuredAttachmentSize(id)}));
  useEffect(() => {
    const cached = measuredAttachmentSize(id);
    if (cached) { setMeasured({id, size: cached}); return; }
    if (!uri) return;
    let live = true;
    Image.getSize(uri, (width, height) => {
      const size = rememberAttachmentSize(id, width, height);
      if (live) setMeasured({id, size});
    }, () => {});
    return () => { live = false; };
  }, [id, uri]);
  return ( measuredAttachmentSize(id) ?? (measured.id === id ? measured.size : null)
  );
}

/** 전체 화면 보기의 한 쪽. 쪽마다 자기 미리보기를 받고, 확대 스크롤뷰 안에 사진을 놓는다. */
function ViewerPage({
  workspaceId,
  channelId,
  attachment,
  position,
  width,
  height,
  responder,
  zoomPages,
  onZoomedChange,
  enabled = true,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 0부터. 프레임이 확대 손잡이를 이 번호로 찾는다. */
  position: number;
  width: number;
  /** 쪽의 높이 — 사진은 화면 가득이라 창 높이다(두 번 탭이 키울 사각형의 크기). */
  height: number;
  /**
   * 사진 위에 닿은 손가락을 쥐는 핸들러 — 확대 스크롤뷰의 **자손**에 펼친다(파일 머리 「확대」). 사진 쪽 View 와 **빈 곳 받이** 둘에 같이 펼친다
   * (파일 머리 「화면 어디서든 확대」) — 쪽 안의 어느 자리에 닿든 쥐는 뷰는 확대 스크롤뷰의 조상이 아니다.
   */
  responder: GestureResponderHandlers;
  /** 프레임이 쥔 확대 손잡이 모음. 쪽은 올라와 있는 동안 자기 자리를 채운다. */
  zoomPages: MutableRefObject<Array<PageZoom | null>>;
  /** 이 쪽의 확대 여부가 **바뀔 때만** 부른다. */
  onZoomedChange: (position: number, zoomed: boolean) => void;
  /** 거짓이면(큰 목록의 먼 쪽) 미리보기 내려받기를 보류한다. */
  enabled?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment,
    enabled,
  );
  const natural = usePhotoSize(attachment.id, preview.status === 'ready' ? preview.uri : null);
  const fitted = fitStageRect(natural, {width, height});
  const ready = preview.status === 'ready';
  const zoomRef = useRef<ScrollView>(null);
  const [zoomed, setZoomed] = useState(false);
  const zoomedRef = useRef(false);

  // 네이티브가 알려 주는 배율(`zoomScale`)이 확대 여부의 유일한 출처다. 문턱을 넘을 때만 상태를 바꾼다(핀치 중 매 프레임 다시 그리지 않는다).
  const report = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = isZoomed(event.nativeEvent.zoomScale);
      if (zoomedRef.current === next) return;
      zoomedRef.current = next;
      setZoomed(next);
      onZoomedChange(position, next);
    },
    [onZoomedChange, position],
  );

  const handle = useMemo<PageZoom>(() => {
    // RN 0.86 의 `scrollResponderZoomTo`: 움직임 여부는 **둘째 인자**가 정한다(안 주면 언제나 움직인다). 첫 인자의 `animated` 는 그 값을
    // 따로 적어 둘 뿐 네이티브 명령에 닿지 않는다. 둘 다 같은 값을 줘야 꺼지고, 둘째 인자만 주면 폐기 경고가 뜬다.
    const zoomTo = (rect: ZoomRect, animated: boolean) =>
      zoomRef.current?.scrollResponderZoomTo({ ...rect, animated }, animated);
    const size = {width: fitted.width, height: fitted.height};
    // 보통 사진은 2배, 아주 긴 그림은 원본 1픽셀 = 화면 1pt 까지(원본 크기 = 불러온 그림의 크기 `natural`, 모르면 높이·폭 맞춤까지 — `viewerZoom.ts`).
    // 다시 두 번 탭하면 처음 크기다.
    const scale = doubleTapScale(size, {width, height}, natural);
    return {
      toggleAt: (point, animated) => {
        if (zoomedRef.current) zoomTo(fullRect(size), animated);
        // centerContent places the fitted content at the hero's window-space origin.
        else if (ready) zoomTo(zoomRectAt({x: point.x - fitted.x, y: point.y - fitted.y}, size, scale), animated);
      },
      reset: animated => {
        if (zoomedRef.current) zoomTo(fullRect(size), animated);
      },
    };
  }, [fitted.x, fitted.y, fitted.width, fitted.height, ready, width, height, natural]);
  useEffect(() => {
    const pages = zoomPages.current; // 모음 자체는 바뀌지 않는다 — 칸만 채우고 비운다
    pages[position] = handle;
    return () => {
      pages[position] = null;
    };
  }, [zoomPages, position, handle]);

  return (
    <ScrollView
      ref={zoomRef}
      style={[styles.zoomScroll, { width, height }]}
      contentContainerStyle={[styles.zoomContent, {width: fitted.width, height: fitted.height}]}
      // 사진이 아직 없으면 키울 것이 없다(「불러오는 중」 글자를 키우지 않는다) — 최소와 같으면 iOS 는 확대를 켜지 않는다.
      // 보통 사진은 3배, 아주 긴 그림만 화면을 채우는 배율까지(#5224 — `viewerZoom.ts` 의 `maxZoomScale`).
      maximumZoomScale={ready ? maxZoomScale({width: fitted.width, height: fitted.height}, {width, height}) : ZOOM_MIN}
      minimumZoomScale={ZOOM_MIN}
      bouncesZoom
      bounces={false}
      centerContent
      // 원래 크기에서 팬을 시작하지 못하게 한다 — 이 둘이 켜져 있으면(세로 스크롤뷰의 기본) 스크롤뷰가 아래로 쓸기·옆으로 넘기기를 가져간다.
      alwaysBounceVertical={false}
      alwaysBounceHorizontal={false}
      showsVerticalScrollIndicator={false}
      showsHorizontalScrollIndicator={false}
      scrollEventThrottle={16}
      onScroll={report}
      // 핀치가 끝나는 순간의 마지막 배율은 이 끝 이벤트로 온다(`scrollViewDidEndZooming`).
      onScrollEndDrag={report}
      testID="attachment-viewer-zoom"
    >
      {/* 빈 곳 받이 (#5224): 쪽 전체를 덮는 투명한 View. 내용 컨테이너(맞춤 사진 크기)의 좌상단에서 (-x, -y) 만큼 물러나 창과 같은 크기로 서서 컨테이너 밖으로
          넘친다 — 내용 크기(확대·팬의 범위)는 그대로 맞춤 사진이고, 넘친 자손도 맞추는 것은 Fabric 스크롤뷰의 히트 테스트다. 그림 밖 빈 곳의 터치는 확대 스크롤뷰 **자신**이
          아니라 이 받이가 맞고 쥔다 — 응답자가 스크롤뷰의 조상이면 iOS 는 핀치를 시작하지 못한다(파일 머리 「화면 어디서든 확대」). 사진 쪽 View 보다 **먼저**
          그려 사진 뒤에 선다(그림 위의 터치는 사진이, 나머지는 이 받이가 맞춘다). */}
      <View
        // `absoluteFill` 은 절대 위치의 바탕이고, 자리(left·top)와 크기는 쪽에서 준다(맞춤 사각형을 창 크기로 넓힌 만큼). 그 바탕의 right·bottom 0 은 크기가
        // 정해져 있어 쓰이지 않는다 — 크기가 정해진 절대 위치 자식은 앞쪽 오프셋(left·top)을 따른다.
        style={[StyleSheet.absoluteFill, {left: -fitted.x, top: -fitted.y, width, height}]}
        collapsable={false}
        testID="attachment-viewer-blank"
        {...responder}
      />
      <View
        style={[styles.viewerPage, {width: fitted.width, height: fitted.height}]}
        // 레이아웃 속성만 있는 View 는 평탄화되어 네이티브 뷰가 사라질 수 있다 — 그러면 닿는 대상이 못 된다.
        collapsable={false}
        testID="attachment-viewer-page"
        {...responder}
      >
        {ready ? (
          <Image
            source={{ uri: preview.uri }}
            resizeMode="contain"
            style={styles.viewerImage}
            // 확대 상태는 접근성 값이다(원래 크기에서는 말하지 않는다). `accessible` 이 있어야 보조기술이 사진에 닿아 값을 읽는다.
            accessible
            accessibilityRole="image"
            accessibilityLabel={attachmentDisplayName(formatMessage, attachment)}
            accessibilityValue={zoomed ? { text: formatMessage(ZOOMED_A11Y_KEY) } : undefined}
            testID="attachment-viewer-image"
          />
        ) : (
          <Text style={styles.viewerState}>
            {formatMessage(
              preview.status === 'loading'
                ? ATTACH_COPY.previewLoading
                : ATTACH_COPY.previewFailed,
            )}
          </Text>
        )}
      </View>
    </ScrollView>
  );
}

/** 이 기기에서 바로 그리지 못하는 형식(WebM 등)의 뷰어 쪽. 내려받기·공유는 아래 단추가 맡는다. */
function UnsupportedViewerPage({
  attachment,
  width,
  height,
  responder,
  blankResponder,
}: {
  attachment: MessageAttachment;
  width: number;
  height: number;
  responder: GestureResponderHandlers;
  blankResponder: GestureResponderHandlers;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const format = mediaFormatLabel(attachment);
  const name = attachmentDisplayName(formatMessage, attachment);
  return (
    <View style={{ width, height }} {...blankResponder}>
      <View
        style={[styles.viewerPage, styles.unsupportedPage, { width, height }]}
        collapsable={false}
        accessible
        accessibilityLabel={`${name}, ${format}`}
        testID="attachment-viewer-page"
        {...responder}
      >
        <View style={styles.unsupportedBadge} testID="attachment-viewer-unsupported-format">
          <Text style={styles.unsupportedFormat}>{format}</Text>
        </View>
        <Text numberOfLines={2} style={styles.unsupportedName}>
          {name}
        </Text>
        <Text style={styles.viewerState} testID="attachment-viewer-unsupported-detail">
          {formatMessage('attachments.mediaList.unsupportedDetail')}
        </Text>
      </View>
    </View>
  );
}

/** 썸네일 한 장. 같은 사진의 미리보기를 쪽과 나눠 쓴다(캐시·진행 중 요청이 한 벌이라 내려받기가 늘지 않는다). */
function ViewerThumb({
  workspaceId,
  channelId,
  attachment,
  position,
  selected,
  onPress,
  enabled = true,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 1부터. */
  position: number;
  selected: boolean;
  onPress: () => void;
  enabled?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  // 영상의 바이트를 미리보기로 받지 않는다(#5208): 썸네일은 포스터다. 사진만 `useAttachmentPreview` 를 켠다.
  const isVideo = isInAppPlayableVideo(attachment);
  const isImage = showsInlinePreview(attachment);
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment,
    enabled && isImage,
  );
  const posterUri = useAttachmentPoster(workspaceId, channelId, attachment, enabled && isVideo);
  const uri = isVideo ? posterUri : isImage && preview.status === 'ready' ? preview.uri : null;
  const unsupported = !isVideo && !isImage;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={isVideo ? formatMessage('attachments.video.thumbLabel', { position }) : formatMessage('attachments.viewer.photoThumbLabel', {position})}
      accessibilityHint={isVideo ? formatMessage('attachments.video.thumbHint') : formatMessage('attachments.viewer.photoThumbHint')}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.thumb, selected ? styles.thumbSelected : styles.thumbIdle]}
      testID="attachment-viewer-thumb"
    >
      {uri !== null ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          style={styles.thumbImage}
          testID="attachment-viewer-thumb-image"
        />
      ) : unsupported ? (
        <View style={styles.thumbUnsupported}>
          <Text numberOfLines={1} style={styles.thumbUnsupportedText}>
            {mediaFormatLabel(attachment)}
          </Text>
        </View>
      ) : null}
      {isVideo ? (
        <View pointerEvents="none" style={styles.thumbBadge} testID="attachment-viewer-thumb-video">
          <Image source={VIDEO_ICONS.video} style={styles.thumbBadgeGlyph} />
        </View>
      ) : null}
    </Pressable>
  );
}

/** VoiceOver 가 켜져 있는가. 켜져 있으면 조작을 숨기지 않는다(파일 머리 「조작을 숨길 때 보조기술」). */
function useScreenReader(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isScreenReaderEnabled().then(
      value => {
        if (alive) setOn(value);
      },
      () => {
        /* 모름은 꺼짐으로 남는다 */
      },
    );
    const subscription = AccessibilityInfo.addEventListener(
      'screenReaderChanged',
      value => setOn(value),
    );
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);
  return on;
}

/** 닿는 모든 시작에 「내가 쥔다」고 답한다 — 아래 방패 View 의 한 줄이다. */
const CLAIM_EVERY_START = () => true;
const SHIELD = { flex: 1 } as const;

export interface AttachmentViewerItemMeta {
  /** 이 장을 보낸 사람 이름. */
  senderName?: string;
  /** 이 장을 보낸 시각(ms). */
  sentAtMs?: number;
}

interface AttachmentViewerProps {
  workspaceId: string;
  channelId: string;
  images: MessageAttachment[];
  startIndex: number;
  onClose: () => void;
  /** 보낸 사람 이름. 위쪽 띠의 첫 줄이다. 모르면 줄이 서지 않는다. */
  senderName?: string;
  /** 보낸 시각(ms). 위쪽 띠의 둘째 줄이다. 모르거나 유한하지 않으면 줄이 서지 않는다. */
  sentAtMs?: number;
  /** 장마다 보낸 사람 · 시각이 다를 때(대화 「사진 · 동영상」 페이지, #7678). 있으면 현재 장의 값을 읽는다. */
  itemMeta?: ReadonlyArray<AttachmentViewerItemMeta>;
  /** 자리 글 꼴. 기본은 문장(「N장 중 n번」), `'fraction'`이면 「N / 전체」(#7678). */
  positionFormat?: 'sentence' | 'fraction';
  /** 자리 글의 분모(전체 개수). 생략하면 `images.length`다. */
  totalCount?: number;
  /** 전체 개수가 서버 상한(5,000+)에 닿았는가. */
  totalCapped?: boolean;
  /** 참이면 현재 장 주변만 미리보기 · 포스터를 요청한다(긴 목록에서 화면 밖 요청 방지). */
  lazy?: boolean;
  /**
   * 호출부가 아래로 쓸어 닫기를 끌 수 있는가. 기본은 참이다. 확대 중에는 뷰어가 **스스로** 끈다(`dismissEnabled && !zoomed`, #4769) —
   * 확대된 사진을 끌어 옮기는 손가락이 뷰어를 닫으면 안 되기 때문이다. 호출부가 확대 때문에 이 값을 거짓으로 넘길 일은 없다.
   */
  dismissEnabled?: boolean;
  /** 시험이 끄는 거리를 읽는 이음매(`EdgeSwipeBack` 의 `progressRef` 와 같다). */
  progressRef?: ViewerProgressRef;
  /** Opening source in window coordinates; destinations are remeasured by ID when closing. */
  origin?: StageRect | null;
  /** Present the Modal while its opening source is still being measured. */
  originPending?: boolean;
  measureSource?: MeasureHeroSource;
}

export function AttachmentViewer({
  onClose,
  ...frame
}: AttachmentViewerProps): React.JSX.Element {
  const closeRequest = useRef(onClose);
  const [presented, setPresented] = useState(false);
  // 알림이 새 입구로 들어오면 걷는다(#4667). 쓸어 내리는 되돌아가기 모션(`closeRequest`)이 아니라 부모의 `onClose` 다 —
  // 그 모션은 뷰어를 연 행으로 돌아가는 것인데, 알림은 그 행이 있는 자리에서 사람을 데려가는 입구다.
  useDismissOnEntry(onClose);
  return (
    <Modal
      visible
      transparent
      animationType="none"
      onShow={() => setPresented(true)}
      onRequestClose={() => closeRequest.current()}
      testID="attachment-viewer-modal"
    >
      <SafeAreaProvider>
        <View
          style={SHIELD}
          // 방패: 뷰어 Modal 은 메시지 행의 React 자손이라, 뷰어 안에서 아무도 쥐지 않은 시작은 위로 번져 행의
          // `Pressable` 이 묻는다. 둘째 손가락이 닿을 때(쪽·뿌리는 쥐지 않고 쪽은 양보도 거절한다) 그 묻는 길의 끝에 이
          // View 가 있어서 행까지 가지 못한다 — 행은 `onResponderGrant` 를 받는 순간 길게 누르기 타이머를 시작하기
          // 때문이다(RN 은 양보를 묻기 **전에** 청한 쪽에 Grant 를 알린다). 첫 손가락은 더 깊은 쪽·뿌리가 먼저 쥐므로
          // 여기까지 오지 않는다.
          collapsable={false}
          onStartShouldSetResponder={CLAIM_EVERY_START}
          testID="attachment-viewer-shield"
        >
          <ViewerFrame onClose={onClose} {...frame} closeRequest={closeRequest} presented={presented} />
          {/* 이 Modal 은 자기 네이티브 창이라 셸의 공유 시트 막이가 덮지 못한다 — 시트를 닫는 탭이 사진에 새어 조작을 숨기지 않게 여기에도 한 번 선다(#5207). */}
          <ShareSheetTouchShield />
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

interface NoticePillProps {
  text: string;
  /** 실패의 알약은 위험색 글자로 선다. */
  failed: boolean;
  /** 있으면 누르는 알약이다. 알약 안의 「· 동사」(「· 설정 열기」「· 다시 시도」)는 눌러서 그 일을 한다. */
  onPress?: () => void;
  /** 누르는 알약(`Pressable`)의 testID. 글자의 `attachment-viewer-status` 는 늘 그대로다. */
  testID?: string;
}

/**
 * 아래 조작 덩어리의 상태 알약(내려받는 중 · 사진에 저장했어요 · 저장하지 못했어요 · 사진 접근이 꺼져 있어요 …).
 *
 * `onPress` 가 없으면 읽기만 한다(`pointerEvents="none"` — 탭이 사진으로 내려가 조작 숨김·보임이 된다). `onPress` 가 있으면 눌린다: 같은 모양의
 * 알약 둘이 하나는 눌리고 하나는 탭이 사진으로 새서 조작을 숨기는 일이 없게 눌리는 알약은 한 곳에서 선다(#5273). 알약은 글줄 높이라 누르는 면 44 는
 * `hitSlop` 이 채운다(`NOTICE_HEIGHT`).
 */
function NoticePill({ text, failed, onPress, testID }: NoticePillProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  if (onPress === undefined) {
    return (
      <Text
        pointerEvents="none"
        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
        style={[styles.notice, failed && styles.noticeFailed]}
        testID="attachment-viewer-status"
      >
        {text}
      </Text>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      hitSlop={{ top: slopTo(NOTICE_HEIGHT), bottom: slopTo(NOTICE_HEIGHT) }}
      onPress={onPress}
      style={styles.noticeHit}
      testID={testID}
    >
      <Text
        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
        style={[styles.notice, failed && styles.noticeFailed]}
        testID="attachment-viewer-status"
      >
        {text}
      </Text>
    </Pressable>
  );
}

function ViewerFrame({
  workspaceId,
  channelId,
  images,
  startIndex,
  onClose,
  senderName,
  sentAtMs,
  itemMeta,
  positionFormat = 'sentence',
  totalCount,
  totalCapped = false,
  lazy = false,
  dismissEnabled = true,
  progressRef,
  origin = null,
  originPending = false,
  measureSource,
  closeRequest,
  presented,
}: AttachmentViewerProps & {closeRequest: MutableRefObject<() => void>; presented: boolean;}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const reduceMotion = useReduceMotion(false);
  const [transition, dispatch] = useReducer(stageTransition, reduceMotion || (!originPending && origin === null), initialStage);
  const stageFade = useRef(new Animated.Value(transition.phase === 'opening' ? 0 : 1)).current;
  const heroRect = useRef<StageRect | null>(origin);
  const [closingFrame, setClosingFrame] = useState<{from: StageRect; to: StageRect;} | null>(null);
  const screenReader = useScreenReader();
  const [index, setIndex] = useState(startIndex);
  // 끌기를 쥐는 동안 가로 스크롤을 잠근다(대각선으로 내릴 때 옆 장이 끌려 들어오는 것을 막는다).
  const [dragging, setDragging] = useState(false);
  // 사진을 한 번 눌러 조작을 숨겼는가. 보조기술이 켜져 있으면 숨기지 않는다(`shown`).
  const [hidden, setHidden] = useState(false);
  const [pressedBy, setPressedBy] = useState<'save' | 'share'>('share');
  const scrollRef = useRef<ScrollView>(null);
  const stripRef = useRef<ScrollView>(null);
  const current = images[index] ?? images[0];
  // 영상 쪽(#5208): 지금 쪽이 앱 안에서 재생하는 영상인가, 그리고 그 쪽의 플레이어가 내민 손잡이. 자동 재생은 카드를 눌러 연
  // 그 영상 하나뿐이고 옆으로 넘기면 꺼진다(`VideoViewerPage.tsx`).
  const currentIsVideo = current !== undefined && isInAppPlayableVideo(current);
  const [activeVideo, setActiveVideo] = useState<ActiveVideoHandle | null>(null);
  // 지금 쪽의 손잡이. 쪽이 바뀌는 한 번의 그림에서 옛 플레이어를 읽지 않게 지금 쪽의 것일 때만 쥔다.
  const videoHandle =
    currentIsVideo && activeVideo !== null && activeVideo.attachmentId === current?.id ? activeVideo : null;
  // 재생 실패·영상 사라짐(#5273, 화면 검수 4회차 B1): 틀(뒤로 · 썸네일 줄 · 위치)만 남고 영상 쪽이 오류 문장과 (실패면) 「다시 시도」 하나를 말한다.
  //   · 재생 줄(▶ · 막대 · 소리)을 세우지 않는다 — 실패한 항목 위의 플레이어는 재생하지 않아서 ▶ 가 눌려도 아무 일이 없는 죽은 단추였다.
  //   · [저장]·[공유]도 세우지 않는다 — 다음 행동이 「다시 시도」 하나로 읽혀야 하고(사라짐이면 행동이 없다), 두 단추는 재생과 같은 서버 길을 다시 부르는
  //     것이라 대개 같은 이유로 같은 오류 알약만 돌려준다. 사진 쪽으로 넘기거나 「다시 시도」가 잘 열리면 두 단추가 다시 선다.
  const videoBroken =
    videoHandle !== null && (videoHandle.phase === PLAYBACK.FAILED || videoHandle.phase === PLAYBACK.GONE);
  const autoPlayId = useRef<string | null>(images[startIndex]?.id ?? null);
  const mixed = images.some(isInAppPlayableVideo);
  const formatMessage = useFormatMessage();
  const [download, share] = useShareAttachment(
    workspaceId,
    channelId,
    current as MessageAttachment,
  );
  const saving = useSaveAttachment(workspaceId, channelId, current as MessageAttachment);
  const { save: startSave } = saving;
  const toggleChrome = useCallback(() => setHidden(value => !value), []);

  // 뷰어 안의 터치는 아래 행의 「밀어서 답글」(#4869)의 것이 아니다. 이 뷰어는 메시지 행의 React 자손이라(Modal 도 React 트리로는 행 안이다)
  // 행의 밀기 컨테이너가 **capture 길**에서 오른쪽→왼쪽 쓸기를 먼저 가져간다 — 뷰어 안에서 다음 장으로 넘기는 바로 그 쓸기다. 가져가면
  // 사진·영상을 넘기는 동시에 뒤 대화에 답글 입력칸이 열리고 자판이 올라와 아래 조작(영상 조작 줄)을 덮고, 그 자판을 내리는 첫 탭이 재생 단추를
  // 삼킨다(#5208 시뮬레이터 실측). 길게 눌러 시트를 연 손가락에 세우는 것과 같은 표지(`ReplySwipeGuardContext`)를 뷰어의 모든 터치 시작에 세운다 —
  // 컨테이너가 새 터치 시작에서 표지를 거두고(capture, 뿌리 먼저) 이 `onTouchStart` 가 그 **뒤에** 다시 세우므로 이 터치는 밀리지 않는다.
  const replySwipeGuard = useContext(ReplySwipeGuardContext);
  const holdReplySwipe = useCallback(() => {
    if (replySwipeGuard !== null) replySwipeGuard.current = true;
  }, [replySwipeGuard]);

  // ---- 확대 (#4769) -----------------------------------------------------------------------
  // 현재 쪽이 확대돼 있는가. 확대 중에는 가로 넘기기와 쓸어 닫기가 꺼진다. 쪽이 `zoomScale` 로 알려 온다(다른 쪽의 알림은 무시한다).
  const [zoomed, setZoomed] = useState(false);
  const zoomPages = useRef<Array<PageZoom | null>>([]);
  const indexRef = useRef(index);
  indexRef.current = index;
  const onZoomedChange = useCallback((position: number, next: boolean) => {
    if (position === indexRef.current) setZoomed(next);
  }, []);

  // 영상 · 미지원 형식의 바이트를 사진 미리보기로 받지 않는다(#5208 · #7678).
  const currentIsImage = current !== undefined && showsInlinePreview(current);
  const preview = useAttachmentPreview(workspaceId, channelId, current as MessageAttachment, currentIsImage);
  const photoUri = preview.status === 'ready' ? preview.uri : null;
  const natural = usePhotoSize(current?.id ?? '', currentIsImage ? photoUri : null);
  const fitted = fitStageRect(natural, {width, height});
  const requestClose = useCallback(() => {
    if (pendingTap.current) { clearTimeout(pendingTap.current.timer); pendingTap.current = null; }
    // 영상은 맞는 사진 모양이 없어 hero 로 돌아갈 곳이 없다 — 바로 닫는다.
    dispatch({type: 'close', zoomed, reduceMotion: reduceMotion || currentIsVideo || (!origin && !measureSource)});
  }, [zoomed, reduceMotion, origin, measureSource, currentIsVideo]);
  closeRequest.current = requestClose;
  useEffect(() => {
    if (origin && heroRect.current === null) heroRect.current = origin;
    if (!originPending && origin === null && transition.phase === 'opening') {
      stageFade.setValue(1);
      dispatch({type: 'arrived', ticket: transition.ticket});
    }
  }, [originPending, origin, transition.phase, transition.ticket, stageFade]);
  useEffect(() => {
    if (reduceMotion) dispatch({type: 'reduce'});
  }, [reduceMotion]);
  useEffect(() => {
    if (transition.phase === 'closed') latestClose.current();
    if (transition.phase !== 'fitting') return;
    zoomPages.current[index]?.reset(!reduceMotion);
    if (!zoomed) { dispatch({type: 'fit'}); return; }
    // OS/background interruptions may omit the final zoom callback. Settle before exiting in that case too.
    const timeout = setTimeout(() => {
      zoomPages.current[index]?.reset(false);
      dispatch({type: 'fit'});
    }, MENU_CLOSE_WATCHDOG_MS);
    return () => clearTimeout(timeout);
  }, [transition.phase, zoomed, index, reduceMotion]);
  useEffect(() => {
    if (transition.phase !== 'closing') return;
    let live = true;
    // Keep the pager at its released drag position until measurement has finished.
    void (measureSource && current ? measureSource(current.id) : Promise.resolve(null)).then(source => {
      if (!live) return;
      drag.stopAnimation();
      const offset = getOffset();
      const scaleAtRelease = evaluate(scaleStops(height), offset);
      const from = heroRect.current && transition.ticket === 1 && origin ? heroRect.current : {
        x: fitted.x + ( fitted.width * (1 - scaleAtRelease)) / 2,
        y: height / 2 + (fitted.y - height / 2) * scaleAtRelease + offset,
        width: fitted.width * scaleAtRelease, height: fitted.height * scaleAtRelease,
      };
      setClosingFrame({from, to: stageExitRect(source, fitted, {width, height})});
    });
    return () => { live = false; };
    // Snapshot once for this close; later content or dimension updates cannot redirect it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transition.phase]);
  const heroActive = !reduceMotion && ((transition.phase === 'opening' && origin !== null) ||
    (transition.phase === 'closing' && closingFrame !== null));
  useEffect(() => {
    if (!presented || originPending || (transition.phase === 'closing' && !closingFrame)) return;
    if (transition.phase !== 'opening' && transition.phase !== 'closing') return;
    const ticket = transition.ticket;
    const animation = Animated.spring(stageFade, {
      toValue: transition.phase === 'opening' ? 1 : 0,
      ...VIEWER_SNAP_SPRING, overshootClamping: true, useNativeDriver: true,
    });
    animation.start(({finished}) => {
      if (finished && !heroActive) dispatch({type: 'arrived', ticket});
    });
    return () => animation.stop();
  }, [presented, originPending, transition.phase, transition.ticket, closingFrame, heroActive, stageFade]);
  useEffect(() => {
    if (!presented || !heroActive) return;
    const ticket = transition.ticket;
    const watchdog = setTimeout(() => dispatch({type: 'arrived', ticket}), MENU_CLOSE_WATCHDOG_MS);
    return () => clearTimeout(watchdog);
  }, [presented, heroActive, transition.ticket]);
  useEffect(() => {
    if (reduceMotion) { stageFade.stopAnimation(); stageFade.setValue(1); }
  }, [reduceMotion, stageFade]);

  // 첫 탭은 두 번째 탭이 오는지 보고서야 한 번 탭(조작 숨김)이 된다. 두 번째 탭이 같은 자리에 문턱 안에 오면 두 번 탭 — 확대한다.
  const pendingTap = useRef<{
    point: DragPoint;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const onTap = (point: DragPoint) => {
    if (transition.phase !== 'open') return;
    const pending = pendingTap.current;
    pendingTap.current = null;
    if (pending !== null) {
      clearTimeout(pending.timer);
      if (isDoubleTap(pending.point, point)) {
        zoomPages.current[index]?.toggleAt(point, !reduceMotion);
        return;
      }
      toggleChrome(); // 앞 탭은 멀리 떨어진 한 번 탭이었다 — 지금 일어난다
    }
    pendingTap.current = {
      point,
      timer: setTimeout(() => {
        pendingTap.current = null;
        toggleChrome();
      }, DOUBLE_TAP_MS),
    };
  };
  useEffect(
    () => () => {
      if (pendingTap.current !== null) clearTimeout(pendingTap.current.timer);
    },
    [],
  );

  const { drag, getOffset, pageHandlers, frameHandlers } = useViewerDismiss({
    enabled: dismissEnabled && !zoomed && transition.phase === 'open',
    height,
    onDismiss: requestClose,
    progressRef,
    onDraggingChange: setDragging,
    onTap,
  });
  const shown = (!hidden || screenReader) && transition.phase === 'open';

  // 다른 장으로 넘어가면(썸네일·넘기기) 앞 장의 확대가 풀린다. 이 장은 원래 크기에서 시작한다.
  useEffect(() => {
    if (images[index]?.id !== autoPlayId.current) autoPlayId.current = null;
    setZoomed(false);
    zoomPages.current.forEach((page, position) => {
      if (position !== index) page?.reset(!reduceMotion);
    });
    // `reduceMotion` 은 일부러 뺐다: 장이 바뀔 때만 푼다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  // 끌기가 쥐어지거나 끝나면 현재 쪽의 정확한 자리에 다시 맞춘다. 잠기기 전에 스크롤뷰가 가로로 몇 pt 따라갔다면 그
  // 어긋남이 끌기가 끝난 뒤에도 남는다(`pagingEnabled` 는 스스로 맞추지 않는다). 첫 렌더에서는 이미 맞다.
  const pinned = useRef(false);
  useEffect(() => {
    if (!pinned.current) {
      pinned.current = true;
      return;
    }
    scrollRef.current?.scrollTo({ x: index * width, y: 0, animated: false });
    // `index`·`width` 는 일부러 뺐다: 이 맞춤은 끌기의 시작·끝에만 한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging]);

  // 끄는 거리(`drag`) 한 값에서 세 모양이 파생한다. 표는 `viewerDismiss.ts` 에 한 벌이다.
  const backdropOpacity = useMemo(
    () => Animated.multiply(stageFade, drag.interpolate({ ...backdropStops(), extrapolate: 'clamp' })),
    [drag, stageFade],
  );
  const dragChromeOpacity = useMemo(
    () => drag.interpolate({ ...chromeStops(), extrapolate: 'clamp' }),
    [drag],
  );
  const scale = useMemo(
    () => drag.interpolate({ ...scaleStops(height), extrapolate: 'clamp' }),
    [drag, height],
  );

  // 조작의 보임·숨김: 불투명도 하나(1 ↔ 0). 쓸어 닫는 동안의 옅어짐(`dragChromeOpacity`)과 곱해 한 값으로 쓴다.
  const chromeFade = useRef(new Animated.Value(shown ? 1 : 0)).current;
  const chromeOpacity = useMemo(
    () => Animated.multiply(dragChromeOpacity, chromeFade),
    [dragChromeOpacity, chromeFade],
  );
  const fadeStarted = useRef(false);
  useEffect(() => {
    if (!fadeStarted.current) {
      fadeStarted.current = true; // 첫 렌더는 현재 전환 상태의 보임값이다.
      return;
    }
    const toValue = shown ? 1 : 0;
    if (reduceMotion) {
      chromeFade.setValue(toValue); // 사다리 D9: 0 으로 만든다, 상태는 착지한다.
      return;
    }
    const animation = Animated.timing(chromeFade, {
      toValue,
      duration: shown ? VIEWER_CHROME_SHOW_MS : VIEWER_CHROME_HIDE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [shown, reduceMotion, chromeFade]);

  // 썸네일 줄: 가로 폭은 창 폭에서 양쪽 여백을 뺀 값이다(측정을 기다리지 않는다).
  const sideLeft = Math.max(VIEWER.edge, insets.left);
  const sideRight = Math.max(VIEWER.edge, insets.right);
  const stripWidth = width - sideLeft - sideRight;
  const stripStarted = useRef(false);
  useEffect(() => {
    if (!stripStarted.current) {
      stripStarted.current = true; // 첫 자리는 `contentOffset` 이 잡는다.
      return;
    }
    stripRef.current?.scrollTo({
      x: viewerStripOffset(index, images.length, stripWidth),
      y: 0,
      animated: !reduceMotion,
    });
    // 줄은 고른 장이 **바뀔 때만** 따라간다(폭이 바뀌는 회전은 줄을 다시 맞추지 않는다).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  const goTo = useCallback(
    (position: number) => {
      setIndex(position);
      scrollRef.current?.scrollTo({
        x: position * width,
        y: 0,
        animated: !reduceMotion,
      });
    },
    [width, reduceMotion],
  );

  // 내려받기 실패를 보조기술에도 알린다(눈에 보이는 안내와 같은 말).
  useEffect(() => {
    if (download.status === 'failed') {
      AccessibilityInfo.announceForAccessibility(
        formatMessage('attachments.status.failedWithNext', {
          reason: formatMessage(ATTACH_COPY.downloadFailed),
          next: formatMessage(ATTACH_COPY.retry),
        }),
      );
    }
  }, [download.status, formatMessage]);

  const busy = download.status === 'downloading' || saving.state.status === 'working';
  const save = useCallback(() => {
    setPressedBy('save');
    startSave();
  }, [startSave]);
  const sendOut = useCallback(() => {
    setPressedBy('share');
    share();
  }, [share]);

  // 저장 알약의 글. [공유]를 마지막으로 눌렀으면 저장의 알약은 서지 않는다(남은 영수증·실패가 공유의 알약을 가리지 않게).
  const saveKey = pressedBy === 'save' ? saveNoticeKey(saving.state) : null;
  const saveNotice = saveKey === null ? null : formatMessage(saveKey);
  // 상태 알약은 마지막으로 누른 단추의 일을 말한다. 저장의 영수증만 걷히고, 실패·거부는 다음 저장이 지울 때까지 선다.
  // 알약 안의 「· 동사」는 누르면 그 일을 한다(#5273): 거부 → 설정 앱, 저장 실패 → 다시 저장, 내려받기(공유) 실패 → 다시 공유.
  // 같은 모양의 알약이 어떤 것은 눌리고 어떤 것은 탭이 사진으로 새서 조작을 숨기지 않는다. 하는 중·영수증은 읽기만 한다.
  let pill: NoticePillProps | null = null;
  if (saveNotice !== null) {
    pill =
      saving.state.status === 'denied'
        ? { text: saveNotice, failed: false, onPress: saving.openSettings, testID: 'attachment-viewer-save-settings' }
        : saving.state.status === 'failed'
          ? { text: saveNotice, failed: true, onPress: save, testID: 'attachment-viewer-save-retry' }
          : { text: saveNotice, failed: false };
  } else if (pressedBy === 'share' && download.status !== 'idle') {
    pill =
      download.status === 'downloading'
        ? { text: formatMessage(ATTACH_COPY.downloading), failed: false }
        : {
            text: formatMessage('attachments.status.pairDot', {
              first: formatMessage(ATTACH_COPY.downloadFailed),
              second: formatMessage(ATTACH_COPY.retry),
            }),
            failed: true,
            onPress: sendOut,
            testID: 'attachment-viewer-share-retry',
          };
  }

  const currentMeta = itemMeta?.[index];
  const activeSenderName = currentMeta !== undefined ? currentMeta.senderName : senderName;
  const activeSentAtMs = currentMeta !== undefined ? currentMeta.sentAtMs : sentAtMs;
  const hasSender = activeSenderName !== undefined && activeSenderName.trim() !== '';
  const hasTime = activeSentAtMs !== undefined && Number.isFinite(activeSentAtMs);
  const stamp = hasTime ? viewerStamp(formatMessage, activeSentAtMs) : null;
  const total = images.length;
  const isFraction = positionFormat === 'fraction';
  const displayTotal = totalCount !== undefined && totalCount > 0 ? totalCount : total;

  // 조작 덩어리의 공통: 보일 때는 빈 곳을 통과시키고(`box-none`), 숨으면 통째로 닿지도 읽히지도 않는다.
  const chromeProps = {
    pointerEvents: shown ? ('box-none' as const) : ('none' as const),
    accessibilityElementsHidden: !shown,
    importantForAccessibility: shown
      ? ('auto' as const)
      : ('no-hide-descendants' as const),
  };

  // The retained native Modal paints only an inaccessible exit stage after close.
  const exiting = (origin !== null || measureSource !== undefined) &&
    (transition.phase === 'fitting' || transition.phase === 'closing' || transition.phase === 'closed');
  // 쪽을 숨기는 때: 사진이 칸과 맞춤 자리 사이를 나는 동안, 누른 칸을 재는 첫 프레임, 다 돌아간 뒤 창이 걷히기까지의 마지막 프레임. 앞뒤 두 때를
  // 비우면 맞춘 사진이 제자리에서 한 번 번쩍인다(#8126, 격자에서 열고 닫는 녹화로 봄).
  const pagerHidden = heroActive || (originPending && transition.phase === 'opening') || transition.phase === 'closed';
  return (
    <View
      accessibilityViewIsModal={!exiting}
      accessibilityElementsHidden={exiting}
      importantForAccessibility={exiting ? 'no-hide-descendants' : 'auto'}
      pointerEvents={exiting ? 'none' : 'auto'}
      // VoiceOver 두 손가락 문지르기(escape)가 닫는다 — 단추를 찾지 못하는 사람의 길이다.
      onAccessibilityEscape={requestClose}
      style={styles.viewer}
      testID={exiting ? "attachment-viewer-exit" : "attachment-viewer"}
      onTouchStart={holdReplySwipe}
      // 사진 밖에 닿은 손가락만 쥔다(부분 집합). 사진 위는 쪽이 쥔다 — 위 「응답을 쥐는 자리」.
      {...frameHandlers}
    >
      {/* 상태 막대 글자는 무대에 맞춰 밝다. 앱 바탕이 라이트여도 무대는 검정이라 어두운 글자는 묻힌다. 뷰어가 내려가면
          앱 루트의 값(`App.tsx`)으로 돌아간다(RN 의 StatusBar 는 쌓인 값을 되살린다). */}
      <StatusBar barStyle="light-content" />
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          styles.backdrop,
          { opacity: backdropOpacity },
        ]}
        testID="attachment-viewer-backdrop"
      />
      <Animated.View
        style={[styles.pager, pagerHidden && styles.heroHidden, {transform: [{ translateY: drag }, { scale }] }]}
        pointerEvents={transition.phase === 'open' ? 'auto' : 'none'}
        testID="attachment-viewer-pager"
      >
        <ScrollView
          ref={scrollRef}
          horizontal
          pagingEnabled
          // 끌기를 쥔 동안과 확대 중에는 넘기지 않는다 — 확대된 사진을 끌어 옮기는 손가락이 옆 장을 끌어오면 안 된다.
          scrollEnabled={!dragging && !zoomed}
          testID="attachment-viewer-scroll"
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: startIndex * width, y: 0 }}
          onMomentumScrollEnd={event =>
            setIndex(Math.round(event.nativeEvent.contentOffset.x / width))
          }
        >
          {images.map((image, position) => {
            const pageEnabled = !lazy || Math.abs(position - index) <= 1;
            if (isInAppPlayableVideo(image)) {
              return (
                <VideoViewerPage
                  key={image.id}
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={image}
                  width={width}
                  height={height}
                  responder={pageHandlers}
                  blankResponder={frameHandlers}
                  // 플레이어는 지금 보는 영상에만 선다. 닫으면 Modal 이 내려가며 플레이어가 풀려 소리가 멎는다.
                  active={position === index}
                  autoPlay={image.id === autoPlayId.current}
                  posterEnabled={pageEnabled}
                  onActiveVideo={setActiveVideo}
                />
              );
            }
            if (!showsInlinePreview(image)) {
              return (
                <UnsupportedViewerPage
                  key={image.id}
                  attachment={image}
                  width={width}
                  height={height}
                  responder={pageHandlers}
                  blankResponder={frameHandlers}
                />
              );
            }
            return (
              <ViewerPage
                key={image.id}
                workspaceId={workspaceId}
                channelId={channelId}
                attachment={image}
                position={position}
                width={width}
                height={height}
                responder={pageHandlers}
                zoomPages={zoomPages}
                onZoomedChange={onZoomedChange}
                enabled={pageEnabled}
              />
            );
          })}
        </ScrollView>
      </Animated.View>
      {heroActive ? ( <StageHero
        key={transition.ticket}
        uri={photoUri}
        from={closingFrame?.from ?? origin ?? fitted}
        to={closingFrame?.to ?? fitted}
        closing={transition.phase === 'closing'}
        running={presented}
        rectRef={heroRect}
        onArrive={() => dispatch({type: 'arrived', ticket: transition.ticket})}
      />
      ) : null}
      {/* 리퀴드 글래스는 조상의 불투명도가 움직이는 곳에서 쓸 수 없다 — 파일 머리 「조작은 리퀴드 글래스를 쓰지 않는다」. */}
      {!exiting ? ( <LiquidGlassAllowed.Provider value={false}>
        <Animated.View
          {...chromeProps}
          style={[
            styles.topChrome,
            {
              // 상태 막대·다이내믹 아일랜드 아래에서 시작한다. 이 한 줄이 #4293 의 P0 다.
              paddingTop: insets.top,
              paddingLeft: sideLeft,
              paddingRight: sideRight,
              opacity: chromeOpacity,
            },
          ]}
          testID="attachment-viewer-bar"
        >
          {/* 글자 뒤의 어두운 스크림 — 밝은 사진 위에서도 이름·시각·상태 막대 글자가 읽힌다. 덩어리 안이라 같이 숨고, 닿지 않는다. */}
          <View
            pointerEvents="none"
            style={styles.scrimTop}
            testID="attachment-viewer-scrim-top"
          />
          <View
            pointerEvents="none"
            style={styles.scrimTopFade}
            testID="attachment-viewer-scrim-top-fade"
          />
          <GlassButton
            label={formatMessage('attachments.viewer.back')}
            onPress={requestClose}
            testID="attachment-viewer-back"
          >
            <Image source={CONV_ICONS.left} style={styles.backGlyph} />
          </GlassButton>
          {hasSender || stamp !== null ? (
            <View
              // 닿지 않는다: 눌러도 갈 곳이 없고, 닿지 않아야 이 자리에서 시작한 손가락이 아래 사진으로 통과한다.
              pointerEvents="none"
              accessible
              accessibilityLabel={[hasSender ? activeSenderName : null, stamp]
                .filter(Boolean)
                .join(', ')}
              style={styles.stamp}
              testID="attachment-viewer-stamp"
            >
              {hasSender ? (
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  style={styles.stampName}
                  testID="attachment-viewer-sender"
                >
                  {activeSenderName}
                </Text>
              ) : null}
              {stamp !== null ? (
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  style={styles.stampTime}
                  testID="attachment-viewer-sent-at"
                >
                  {stamp}
                </Text>
              ) : null}
            </View>
          ) : null}
        </Animated.View>
        <Animated.View
          {...chromeProps}
          style={[
            styles.bottomChrome,
            {
              // 홈 인디케이터 위에서 끝난다.
              paddingBottom: insets.bottom + VIEWER.bottomLift,
              paddingLeft: sideLeft,
              paddingRight: sideRight,
              opacity: chromeOpacity,
            },
          ]}
          testID="attachment-viewer-actions"
        >
          <View
            pointerEvents="none"
            style={styles.scrimBottom}
            testID="attachment-viewer-scrim-bottom"
          />
          <View
            pointerEvents="none"
            style={styles.scrimBottomFade}
            testID="attachment-viewer-scrim-bottom-fade"
          />
          {videoHandle !== null && !videoBroken ? (
            <VideoControls
              key={videoHandle.attachmentId}
              player={videoHandle.player}
              controller={videoHandle.controller}
              durationHintSeconds={videoHandle.durationHintSeconds}
            />
          ) : null}
          {pill !== null ? <NoticePill {...pill} /> : null}
          {total > 1 ? (
            <ScrollView
              ref={stripRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentOffset={{
                x: viewerStripOffset(startIndex, total, stripWidth),
                y: 0,
              }}
              style={styles.strip}
              contentContainerStyle={styles.stripContent}
              testID="attachment-viewer-strip"
            >
              {images.map((image, position) => (
                <ViewerThumb
                  key={image.id}
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={image}
                  position={position + 1}
                  selected={position === index}
                  enabled={!lazy || Math.abs(position - index) <= 4}
                  onPress={() => goTo(position)}
                />
              ))}
            </ScrollView>
          ) : null}
          {total > 1 || isFraction ? (
            <View pointerEvents="none" style={styles.captionRow}>
              <Image
                source={currentIsVideo ? VIDEO_ICONS.video : ATTACH_MENU_ICONS.photo}
                style={styles.captionGlyph}
              />
              {/* 이름은 글자 자체에 둔다(행을 `accessible` 로 묶으면 안의 testID 가 접근성 트리에서 사라진다 — Maestro 가 이 글자를
                  id 로 짚는다). 보이는 글은 「3장 중 2번」 또는 「2 / 3」이다. */}
              <Text
                accessibilityLabel={
                  isFraction
                    ? totalCapped
                      ? formatMessage('attachments.viewer.fractionCaptionCappedLabel', {
                          position: index + 1,
                          total: displayTotal,
                        })
                      : formatMessage('attachments.viewer.fractionCaptionLabel', {
                          position: index + 1,
                          total: displayTotal,
                        })
                    : mixed
                      ? formatMessage('attachments.viewer.mixedCaptionLabel', { position: index + 1, total })
                      : viewerCaptionLabel(formatMessage, index + 1, total)
                }
                maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                style={styles.caption}
                testID="attachment-viewer-position"
              >
                {isFraction
                  ? totalCapped
                    ? formatMessage('attachments.viewer.fractionCaptionCapped', {
                        position: index + 1,
                        total: displayTotal,
                      })
                    : formatMessage('attachments.viewer.fractionCaption', {
                        position: index + 1,
                        total: displayTotal,
                      })
                  : mixed
                    ? formatMessage('attachments.viewer.mixedCaption', { position: index + 1, total })
                    : viewerCaption(formatMessage, index + 1, total)}
              </Text>
            </View>
          ) : null}
          {/* 재생 실패·영상 사라짐에는 [저장]·[공유]가 없다 — 다음 행동은 「다시 시도」 하나다(위 `videoBroken`). */}
          {videoBroken ? null : (
            <View pointerEvents="box-none" style={styles.actionRow}>
              <GlassButton
                label={formatMessage('common.action.save')}
                // 사진·영상은 사진 보관함에 바로 추가한다(파일 머리). 길이 파일 앱이면(보관함이 못 받는 형식이 뷰어에 들어온 경우) 그 말로.
                hint={formatMessage(
                  saving.route !== 'photos'
                    ? 'mobile.attachmentSave.toFiles'
                    : currentIsVideo
                    ? 'attachments.video.saveHint'
                    : 'mobile.attachmentSave.saveHintPhotos',
                )}
                onPress={save}
                disabled={busy}
                testID="attachment-viewer-save"
              >
                {busy && pressedBy === 'save' ? (
                  <ActivityIndicator color={VIEWER_STAGE.ink} />
                ) : (
                  <Image
                    source={VIEWER_ICONS.download}
                    style={styles.actionGlyph}
                  />
                )}
              </GlassButton>
              <GlassButton
                label={formatMessage('attachments.viewer.share')}
                onPress={sendOut}
                disabled={busy}
                testID="attachment-viewer-share"
              >
                {busy && pressedBy === 'share' ? (
                  <ActivityIndicator color={VIEWER_STAGE.ink} />
                ) : (
                  <Image source={VIEWER_ICONS.share} style={styles.actionGlyph} />
                )}
              </GlassButton>
            </View>
          )}
        </Animated.View>
      </LiquidGlassAllowed.Provider>
      ) : null}
    </View>
  );
}

// 무대는 테마와 무관해서 팔레트를 읽지 않는다(`viewerDesign.ts` 머리말) — 값은 한 벌이다. 그래도 길은 다른 화면과 같다
// (`useStyles(buildStyles)`): 정적 `StyleSheet.create` 상수는 import 시점에 굳는다는 규칙(`themeSwitch.test.tsx`)이 기계라서, 이 화면도
// 그 상수를 만들지 않는다.
const buildStyles = (_color: Palette) =>
  StyleSheet.create({
    // 바탕은 따로 그린다(`backdrop`): 끄는 동안 옅어져야 해서 이 뿌리는 투명이다.
    viewer: { flex: 1 },
    backdrop: { backgroundColor: VIEWER_STAGE.bg },
    // 사진은 화면 가득이다 — 조작이 그 위에 뜬다.
    pager: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
    // 확대 프레임은 창 전체다. 높이를 생략하면 가로 사진의 맞춤 높이로 줄어 hero 도착 위치와 어긋나고 확대가 잘린다.
    zoomScroll: { flexGrow: 0, flexShrink: 0 },
    heroHidden: {opacity: 0},
    // 내용만 맞춤 사진 크기다. centerContent가 창 중앙에 놓아 hero·두 번 탭이 같은 fitted 원점을 쓴다.
    zoomContent: { alignItems: 'center', justifyContent: 'center' },
    viewerPage: { alignItems: 'center', justifyContent: 'center' },
    viewerImage: { width: '100%', height: '100%' },
    viewerState: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: VIEWER_STAGE.inkMuted,
      textAlign: 'center',
    },
    unsupportedPage: {
      paddingHorizontal: space.xl,
      gap: space.sm,
    },
    unsupportedBadge: {
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
      backgroundColor: VIEWER_GLASS_TONE.fallback,
    },
    unsupportedFormat: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: VIEWER_STAGE.ink,
    },
    unsupportedName: {
      fontSize: font.body,
      lineHeight: line.body,
      fontWeight: '600',
      color: VIEWER_STAGE.ink,
      textAlign: 'center',
    },
    thumbUnsupported: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: space.xs,
    },
    thumbUnsupportedText: {
      fontSize: font.meta,
      fontWeight: '600',
      color: VIEWER_STAGE.inkMuted,
    },

    // ---- 위: 뒤로 + 보낸 사람 -----------------------------------------------------
    topChrome: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: VIEWER.stampOffset,
    },
    stamp: { flex: 1, minWidth: 0 },
    stampName: {
      fontSize: font.heading,
      lineHeight: line.heading,
      fontWeight: '600',
      color: VIEWER_STAGE.ink,
      ...VIEWER_TEXT_SHADOW,
    },
    stampTime: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: VIEWER_STAGE.inkMuted,
      fontVariant: ['tabular-nums'],
      ...VIEWER_TEXT_SHADOW,
    },

    // 조작 덩어리 뒤의 스크림 두 겹(`design/tokens.ts` 의 `photoStage.scrim`). 판은 덩어리 안을 가득 덮고(덩어리가 글자와 함께 자라므로
    // 접근성 큰 글씨에서도 글자는 판 위에 선다), 자락은 덩어리 **밖**으로 `scrimReach` 만큼 풀린다. 자락의 자리는 **음수 오프셋**이다(`bottom: -reach`):
    // 퍼센트(`top: '100%'`)는 쓰지 않는다 — Yoga 가 퍼센트를 부모의 **안쪽 높이(패딩을 뺀)** 로 풀어, 안전 영역 패딩을 진 덩어리에서는 자락이 덩어리 안으로
    // 들어와 판과 겹쳤다(밝은 사진 캡처에서 이중으로 어두운 띠와 단차가 보였다).
    scrimTop: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      experimental_backgroundImage: viewerScrimPlateau('down'),
    },
    scrimTopFade: {
      position: 'absolute',
      bottom: -VIEWER.scrimReach,
      right: 0,
      left: 0,
      height: VIEWER.scrimReach,
      experimental_backgroundImage: viewerScrimFade('down'),
    },
    scrimBottom: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      experimental_backgroundImage: viewerScrimPlateau('up'),
    },
    scrimBottomFade: {
      position: 'absolute',
      top: -VIEWER.scrimReach,
      right: 0,
      left: 0,
      height: VIEWER.scrimReach,
      experimental_backgroundImage: viewerScrimFade('up'),
    },

    // ---- 아래: 안내 · 썸네일 줄 · 캡션 · [저장] [공유] ---------------------------------
    bottomChrome: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      gap: VIEWER.stackStep,
    },
    strip: { flexGrow: 0, height: VIEWER.thumb },
    // 줄이 화면보다 짧으면 가운데에 선다.
    stripContent: {
      flexGrow: 1,
      justifyContent: 'center',
      alignItems: 'center',
      gap: VIEWER.thumbStep,
    },
    thumb: {
      width: VIEWER.thumb,
      height: VIEWER.thumb,
      borderRadius: radius.sm,
      borderWidth: VIEWER.thumbRing,
      overflow: 'hidden',
      backgroundColor: VIEWER_STAGE.thumbPlaceholder,
    },
    thumbSelected: { borderColor: VIEWER_STAGE.ring },
    // 같은 두께의 투명 테두리 — 고를 때 사진이 자리를 옮기지 않는다.
    thumbIdle: { borderColor: 'transparent', opacity: VIEWER.thumbDim },
    thumbImage: { width: '100%', height: '100%' },
    // 영상 썸네일의 표지(#5208): 포스터를 가리지 않게 왼쪽 아래 모서리에 영상기만 얹는다.
    thumbBadge: {
      ...LAYOUT.floating,
      left: space.xs,
      bottom: space.xs,
    },
    thumbBadgeGlyph: {
      width: VIDEO_ICON_SIZE.video,
      height: VIDEO_ICON_SIZE.video,
      tintColor: VIEWER_STAGE.ink,
    },
    captionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.xs,
    },
    captionGlyph: {
      width: VIEWER.captionGlyph,
      height: VIEWER.captionGlyph,
      tintColor: VIEWER_STAGE.inkMuted,
    },
    caption: {
      fontSize: font.label,
      lineHeight: line.label,
      color: VIEWER_STAGE.inkMuted,
      textAlign: 'center',
      fontVariant: ['tabular-nums'],
      ...VIEWER_TEXT_SHADOW,
    },
    // 상태 안내(내려받는 중·실패)는 어두운 알약 위에 선다 — 어떤 사진 위에서도 읽혀야 하는 피드백이다(스크림이 약한 맨 위 줄이라 따로 면을 깐다).
    notice: {
      alignSelf: 'center',
      overflow: 'hidden',
      paddingHorizontal: VIEWER.noticePadX,
      paddingVertical: VIEWER.noticePadY,
      borderRadius: radius.pill,
      backgroundColor: VIEWER_GLASS_TONE.fallback,
      fontSize: font.label,
      lineHeight: line.label,
      color: VIEWER_STAGE.ink,
      textAlign: 'center',
    },
    noticeFailed: { color: VIEWER_STAGE.danger },
    // 거부 알약은 눌린다(설정 열기) — 알약 자체는 글줄 높이라 44 는 `hitSlop` 이 채운다(`NOTICE_HEIGHT`).
    noticeHit: { alignSelf: 'center' },
    actionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },

    backGlyph: {
      width: CONV_ICON_SIZE.left,
      height: CONV_ICON_SIZE.left,
      tintColor: VIEWER_STAGE.ink,
    },
    actionGlyph: {
      width: VIEWER_ICON_SIZE,
      height: VIEWER_ICON_SIZE,
      tintColor: VIEWER_STAGE.ink,
    },
  });
