import {attachmentLayout} from '@momo/core/features/attachments/attachmentLayout';
import {
  ATTACH_COPY,
  attachmentDisplayName,
  attachmentImageSizeOf,
  attachmentMediaOf,
  attachmentMetaLine,
  formatVideoDuration,
  imageGridColumns,
  isImageMime,
  isInAppPlayableVideo,
  isVideoAttachment,
  showsInlinePreview,
  splitFileName,
  type MessageAttachment,
} from '@momo/core/features/attachments/model';
import React, { useCallback, useContext, useState } from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ViewStyle,
} from 'react-native';
import {
  ATTACHMENT_INLINE_IMAGE,
  photoCaption,
  font,
  line,
  radius,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {OutlineButton, PrimaryButton, Sentence} from '../../design/atoms';
import type {PhoneShape} from '../conversation/groupEnds';
import {bubbleFor, conversationFloor, fileStatusInk} from '../conversation/bubble';
import { useStyles, useTheme } from '../../design/theme';
import {
  CONV_ICONS,
  CONV_ICON_SIZE,
  VIDEO_ICON_SIZE,
  VIDEO_ICONS,
} from '../../design/icons';
import { useFormatMessage } from '../../i18n/useFormatMessage';
import { bubbleStack, CONV, type BodyJoin } from '../conversation/convDesign';
import { MediaCapContext } from '../conversation/rowContexts';
import type { LongPressTiming } from '../conversation/useLongPress';
import { useSession } from '../../session/useSession';
import {
  measuredAttachmentSize,
  rememberAttachmentSize,
  useAttachmentPreview,
  type MeasuredSize,
} from './content';
import { AttachmentViewer } from './AttachmentViewer';
import { posterSize, VideoPosterCard } from './VideoPosterCard';
import {useHeroSources} from './heroSource';
import type {StageRect} from '@momo/core/lib/stageTransition';
import {
  actionFailureMessageKey,
  downloadFailureMessageKey,
  downloadProgressPercent,
  fileCardHeaderAria,
  type FileCardState,
} from './fileCardModel';
import {useFileCard} from './fileCardStore';
import { themeFileCardIds } from '@momo/core/design/themeFileCard';
import { ThemeFileCard } from './ThemeFileCard';

// =============================================================================
// 타임라인의 첨부 — 웹 컴포넌트를 공유하지 않고 폰 문법으로 번역한다 (#1681 · #3820).
//
// 모양은 두 가지다.
//   · 8MB 이하의 안전한 래스터 이미지: **테두리 없는 인라인 그림**. 한 장은 폭 280 ·
//     높이 320 안에서 비율을 지키고, 여러 장은 격자(2~4장 2열, 5장부터 3열, 말풍선은 첫 장 확장과 더보기 적용).
//     파일명·타입·크기 줄이 없다. 탭하면 전체 화면 보기(좌우로 넘기고, 공유한다).
//   · SVG·큰 이미지·나머지 파일(PDF 포함): 컴팩트 카드(QA 시안 12-09 Q2 ①~④, #6675).
//     장면 ①에서 누르면 진행 표시와 함께 앱 캐시로 내려받고(장면 ②), 받은 뒤 「열기」 · 「공유」 ·
//     「파일에 저장」(큰 사진은 「사진에 저장」)을 나눠 보여 준다(장면 ③). 「열기」는 앱 안 미리보기(QuickLook)로
//     열고 미지원 형식은 「다른 앱으로 열기」로 잇는다. 시스템 창을 닫아도 「받았어요」를 지키고, 실패는 까닭과
//     「다시」로 보여 준다(장면 ④).
//   · 영상(mp4·mov·m4v, #5208): 앱 안에서 바로 재생한다. 보낸 기기가 포스터를 만들었으면 **포스터 카드**(`VideoPosterCard.tsx` —
//     사진처럼 테두리 없는 그림, 한가운데 재생 표지, 오른쪽 아래 길이), 아니면 파일 카드의 모양에 **영상기 아이콘 · 길이 · ▶**.
//     탭하면 사진과 같은 전체 화면 보기에서 구간 읽기로 재생이 시작된다(사진과 섞인 묶음은 한 줄로 넘긴다). 앱이 못 읽는 영상(WebM)만
//     위 파일 카드로 남는다(아이콘은 영상기다 — 문서 아이콘이 아니다): 먼저 내려받은 뒤 「열기」 · 「공유」 · 「파일에 저장」을
//     보여 준다. 재생되는 영상의 「저장」은 전체 화면 보기의 [저장]이 맡는다(#5209) — 그 카드에는 ▶ 가 선다.
//
// 이름은 `attachmentDisplayName` 만 거친다: 무작위 토큰 같은 이름은 「이미지」
// 「PDF 문서」 「파일」로 갈음한다. 웹의 같은 이슈(#3820)와 같은 규칙이다.
//
// 앞 판의 16:9 고정 프레임은 **받는 동안의 자리**로만 남는다(도착하면 그림의 비율). 한 번 잰 그림은 새 마운트가 첫
// 프레임부터 그 비율로 선다 — 보낸 사진의 메아리가 서버 사본으로 바뀌는 순간 행이 줄었다 자라지 않게(`content.ts` 의
// 「잰 크기」, #4455).
//
// **처음 보는 사진도 첫 프레임부터 제 칸이다**(ADR-0151 증보 9, #5469): 보내는 기기가 가로세로를 선언해 서버가 `media: {kind: "image"}` 로
// 싣는다. 선언은 **그림이 오기 전까지의 칸**일 뿐이다 — 상태에는 **잰 크기**만 두고, 칸은 `잰 크기 ?? 선언` 이다. 그래서 ① 선언은 잰 크기
// 기억(`content.ts`·기기)에 **쓰이지 않고**(틀린 선언이 기억으로 굳지 않는다), ② 그림을 읽으면(`Image.getSize`·`onLoad`) 실제 크기가 이기며
// (선언과 같으면 칸은 움직이지 않는다), ③ 못 재면 선언으로 남는다. 선언이 없으면(옛 메시지·옛 판이 보낸 사진) 위와 같다.
// =============================================================================

const PREVIEW_ASPECT_RATIO = 16 / 9;

export interface AttachmentGesture {
  onLongPress: () => void;
  /** 행과 같은 한 쌍(칠하기 지연 + 길게 누르기) — `Pressable` 에 그대로 펼친다(#4664). */
  pressTiming: LongPressTiming;
  consumeTap: () => boolean;
}

function FileName({name, ink}: {name: string; ink?: {color: string}}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const parts = splitFileName(name);
  return (
    <View style={styles.fileNameRow}>
      <Text style={[styles.fileNameHead, ink]} numberOfLines={1}>
        {parts.head}
      </Text>
      {parts.tail ? (
        <Text style={[styles.fileNameTail, ink]}>{parts.tail}</Text>
      ) : null}
    </View>
  );
}

/** 격자 타일의 한 변: 토큰 값, 폭 상한이 오면 「상한 − 틈」을 칸 수로 나눈 값까지 줄어든다(#6188 — 393에서 두 칸 132). */
function gridTile(columns: 2 | 3, maxWidth: number | undefined, gap: number = space.xs): number {
  const token = columns === 3 ? ATTACHMENT_INLINE_IMAGE.tileSmall : ATTACHMENT_INLINE_IMAGE.tile;
  if (maxWidth === undefined) return token;
  return Math.min(token, Math.floor((maxWidth - (columns - 1) * gap) / columns));
}

/** 안에 들어가는 그림 크기: 상한 안에서 비율을 지킨다. */
function fitInside(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function ImageTile({
  workspaceId,
  channelId,
  attachment,
  layout,
  gesture,
  onOpen,
  registerSource,
  maxWidth,
  edge, photoEdge, cell,
}: {
  cell?: NonNullable<ReturnType<typeof attachmentLayout>[number]['grid']>['tiles'][number];
  photoEdge?: (height: number) => ViewStyle;
  edge?: ViewStyle;
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  layout: 'single' | 'grid-2' | 'grid-3';
  /** 한 장 · 격자 전체의 폭 상한(pt, #6188). 안 주면 토큰 값 그대로다. */
  maxWidth?: number;
  gesture?: AttachmentGesture;
  onOpen: () => void;
  registerSource: (id: string, node: View | null) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const label = attachmentDisplayName(formatMessage, attachment);
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment,
    true,
  );
  // 비율은 **첫 프레임부터** 알아야 한다(#4455 design-review r2 H2). 이 그림을 이미 잰 마운트가 있으면(보낸 사진의 메아리가
  // 서버 사본으로 바뀔 때, 화면 밖에서 돌아온 행, 다시 들어온 방) 그 크기로 곧바로 서고, 못 쟀을 때만 16:9 자리표시로 선다.
  // 효과에서 읽으면 한 프레임 늦어서 새 마운트가 16:9 로 한 번 선다 — 그 한 프레임이 곧 행이 53~163pt 줄었다 자라는 이음매다.
  //
  // 처음 보는 그림은 **보낸 기기의 선언**(`attachmentImageSizeOf`: 서버가 범위만 보고 저장한 값을 다시 범위로 막고, 이미지 첨부일 때만)이
  // 첫 프레임의 칸이다(ADR-0151 증보 9). 선언은 상태에 넣지도 잰 크기 기억에 적지도 않는다: 상태(`measured`)는 **잰 값**만 담고 칸은
  // `measured ?? declared` 로 매 렌더 셈한다. 그래서 잰 값(기억·`getSize`·`onLoad`)이 늘 선언을 이기고, 재기가 실패해 `measured` 가 비어도
  // 선언으로 돌아갈 뿐 16:9 로 되튀지 않는다.
  const [measured, setMeasured] = useState<MeasuredSize | null>(() =>
    measuredAttachmentSize(attachment.id),
  );
  const declared = attachmentImageSizeOf(attachment);
  const natural: MeasuredSize | null = measured ?? declared;
  const uri = preview.status === 'ready' ? preview.uri : null;
  React.useEffect(() => {
    if (uri === null) return undefined;
    const known = measuredAttachmentSize(attachment.id);
    if (known !== null) {
      // 잰 값이 있으면 다시 재지 않는다 — 같은 그림의 크기는 바뀌지 않는다. 마운트 뒤에 다른 타일이 먼저 쟀을 수도 있어서
      // 상태는 맞춰 둔다(같은 객체면 갱신이 곧 끝난다).
      setMeasured(known);
      return undefined;
    }
    let live = true;
    Image.getSize(
      uri,
      (width, height) => {
        const size = rememberAttachmentSize(attachment.id, width, height);
        if (live) setMeasured(size);
      },
      () => {
        if (live) setMeasured(null);
      },
    );
    return () => {
      live = false;
    };
  }, [uri, layout, attachment.id]);

  // 남의 글(#6188)은 시각 칸을 비운 상한 안으로 들어온다: 한 장은 그 폭까지, 격자는 타일이 줄어 한 줄에 그대로 나란히 선다.
  const tile = cell?.height ?? gridTile(layout === 'grid-3' ? 3 : 2, maxWidth);
  const singleMax =
    maxWidth === undefined ? ATTACHMENT_INLINE_IMAGE.maxWidth : Math.min(ATTACHMENT_INLINE_IMAGE.maxWidth, maxWidth);
  const frameStyle =
    layout !== 'single'
      ? { width: cell?.width ?? tile, height: tile }
      : natural !== null
      ? fitInside(
          natural.width,
          natural.height,
          singleMax,
          ATTACHMENT_INLINE_IMAGE.maxHeight,
        )
      : { width: singleMax, aspectRatio: PREVIEW_ASPECT_RATIO };

  const clip = photoEdge?.('height' in frameStyle ? frameStyle.height : frameStyle.width / frameStyle.aspectRatio) ?? edge;

  const onPress = (event?: GestureResponderEvent) => {
    event?.stopPropagation();
    if (gesture?.consumeTap()) return;
    onOpen();
  };

  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={formatMessage('attachments.action.expandNamed', {label})}
      {...gesture?.pressTiming}
      onLongPress={gesture?.onLongPress}
      onPress={onPress}
      style={({ pressed }) => [styles.imageItem, (cell || photoEdge) && clip, pressed && styles.pressed]}
      testID="attachment-item"
    >
      <View
        ref={node => registerSource(attachment.id, node)}
        collapsable={false}
        style={[styles.previewFrame, frameStyle, clip]}
        testID="attachment-preview"
        accessibilityLabel={
          preview.status === 'loading'
            ? formatMessage(ATTACH_COPY.previewLoading)
            : preview.status === 'failed'
            ? formatMessage(ATTACH_COPY.previewFailed)
            : label
        }
        accessibilityValue={{ text: preview.status }}
      >
        {preview.status === 'ready' ? (
          <Image
            source={{ uri: preview.uri }}
            onLoad={event => {
              const {width, height} = event.nativeEvent.source;
              setMeasured(rememberAttachmentSize(attachment.id, width, height));
            }}
            resizeMode={layout === 'single' ? 'contain' : 'cover'}
            style={styles.previewImage}
            testID="attachment-preview-image"
          />
        ) : (
          <Text
            style={styles.previewState}
            testID={`attachment-preview-${preview.status}`}
          >
            {formatMessage(
              preview.status === 'loading'
                ? ATTACH_COPY.previewLoading
                : ATTACH_COPY.previewFailed,
            )}
          </Text>
        )}
        {cell?.more ? (
          <View pointerEvents="none" style={styles.more}>
            <Text style={styles.moreCount}>{formatMessage('chat.row.reactionMore', {count: cell.more})}</Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function FileCardStatusLine({state, ink, okInk}: {
  state: FileCardState;
  ink?: {color: string};
  okInk?: {color: string};
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();

  if (state.phase === 'downloading') {
    const percent = downloadProgressPercent(state.progress);
    return (
      <Sentence style={[styles.downloadBusy, ink]} testID="attachment-downloading">
        {percent === null
          ? formatMessage('mobile.fileCard.downloading')
          : formatMessage('mobile.fileCard.downloadingPercent', {percent})}
      </Sentence>
    );
  }

  // 장면 ④ 실패 까닭은 좁은 머리 칸 대신 카드 전체 폭의 failedFooter 에 띄워 여러 줄 깨짐을 막는다(#6675).
  if (state.phase === 'failed') {
    return null;
  }

  if (state.phase === 'ready') {
    if (state.notice?.kind === 'opening') {
      return (
        <Sentence style={[styles.downloadBusy, ink]} testID="attachment-action-status">
          {formatMessage('mobile.fileCard.opening')}
        </Sentence>
      );
    }
    if (state.notice?.kind === 'sharing') {
      return (
        <Sentence style={[styles.downloadBusy, ink]} testID="attachment-action-status">
          {formatMessage('mobile.fileCard.sharing')}
        </Sentence>
      );
    }
    if (state.notice?.kind === 'saving') {
      return (
        <Sentence style={[styles.downloadBusy, ink]} testID="attachment-save-status">
          {formatMessage('mobile.attachmentSave.saving')}
        </Sentence>
      );
    }
    if (state.notice?.kind === 'saved') {
      return (
        <Sentence style={[styles.downloadOk, okInk]} testID="attachment-save-status">
          {formatMessage(
            state.notice.route === 'photos'
              ? 'mobile.attachmentSave.savedToPhotos'
              : 'mobile.attachmentSave.savedToFiles',
          )}
        </Sentence>
      );
    }
    return (
      <Sentence style={[styles.downloadOk, okInk]} testID="attachment-download-ready">
        {formatMessage('mobile.fileCard.downloaded')}
      </Sentence>
    );
  }

  return (
    <Sentence style={[styles.downloadIdle, ink]} testID="attachment-download-idle">
      {formatMessage('mobile.fileCard.download')}
    </Sentence>
  );
}

function FileCard({
  workspaceId,
  channelId,
  attachment,
  gesture,
  onPlay,
  maxWidth,
  edge, bubbleCard,
}: {
  bubbleCard?: boolean;
  edge?: ViewStyle;
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  gesture?: AttachmentGesture;
  /** 앱 안에서 재생하는 영상일 때만 온다 — 누르면 전체 화면 재생이 열린다(#5208). */
  onPlay?: () => void;
  /** 파일 칸 폭 상한(pt, #6188). 토큰(250)보다 좁을 때만 걸린다. */
  maxWidth?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {palette, bubble, signal} = useTheme();
  const formatMessage = useFormatMessage();
  const label = attachmentDisplayName(formatMessage, attachment);
  const meta = attachmentMetaLine(formatMessage, attachment);
  const card = useFileCard(workspaceId, channelId, attachment, {enabled: onPlay === undefined});
  const isVideo = isVideoAttachment(attachment);
  const duration = attachmentMediaOf(attachment);

  const openLabel = formatMessage('mobile.fileCard.open');
  const shareLabel = formatMessage('mobile.fileCard.share');
  const saveLabel = formatMessage(
    card.saveRoute === 'photos'
      ? 'mobile.attachmentSave.toPhotos'
      : 'mobile.attachmentSave.toFiles',
  );
  const retryLabel = formatMessage('mobile.fileCard.retry');
  const retryAriaLabel = formatMessage('mobile.fileCard.retryNamed', {name: label});

  const onHeaderPress = useCallback(
    (event?: GestureResponderEvent) => {
      event?.stopPropagation();
      if (gesture?.consumeTap()) return;
      if (onPlay !== undefined) {
        onPlay();
        return;
      }
      if (card.busy) return;
      if (card.state.phase === 'ready') {
        card.open();
        return;
      }
      card.download();
    },
    [card, gesture, onPlay],
  );

  const runAction = useCallback(
    (run: () => void, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      if (gesture?.consumeTap()) return;
      run();
    },
    [gesture],
  );

  const onOpen = useCallback(
    (event?: GestureResponderEvent) => runAction(card.open, event),
    [card.open, runAction],
  );
  const onShare = useCallback(
    (event?: GestureResponderEvent) => runAction(card.share, event),
    [card.share, runAction],
  );
  const onSave = useCallback(
    (event?: GestureResponderEvent) => runAction(card.save, event),
    [card.save, runAction],
  );
  const onRetryDownload = useCallback(
    (event?: GestureResponderEvent) => runAction(card.download, event),
    [card.download, runAction],
  );
  const onRetryAction = useCallback(
    (event?: GestureResponderEvent) => runAction(card.retryAction, event),
    [card.retryAction, runAction],
  );
  const onOpenSettings = useCallback(
    (event?: GestureResponderEvent) => runAction(card.openSettings, event),
    [card.openSettings, runAction],
  );

  const progressPercent =
    card.state.phase === 'downloading' ? downloadProgressPercent(card.state.progress) : null;
  const progressFillWidth = {
    width: (progressPercent === null ? '35%' : `${Math.max(4, progressPercent)}%`) as `${number}%`,
  };
  const tone = bubbleCard ? bubbleFor(palette, bubble, signal).other : undefined;
  const ink = tone && {color: tone.fg};
  const okInk = tone && card.state.phase === 'ready' ? {color: fileStatusInk(palette.ok, tone)} : undefined;
  const readyNotice = card.state.phase === 'ready' ? card.state.notice : null;

  const failedInk = tone && (card.state.phase === 'failed' || readyNotice)
    ? {color: fileStatusInk(palette.danger, tone)}
    : undefined;

  return (
    <View
      style={[
        styles.fileCardOuter, edge,
        tone ? {backgroundColor: tone.bg} : styles.outlined,
        maxWidth !== undefined && maxWidth < CONV.fileMaxWidth ? {maxWidth} : null,
      ]}
      testID="attachment-file-card"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          onPlay !== undefined
            ? duration === null
              ? formatMessage('attachments.video.cardLabelNoDuration', {name: label})
              : formatMessage('attachments.video.cardLabel', {
                  name: label,
                  duration: formatVideoDuration(duration.durationMs),
                })
            : fileCardHeaderAria(formatMessage, {label, meta, state: card.state})
        }
        accessibilityState={{busy: onPlay === undefined ? card.busy : false}}
        {...gesture?.pressTiming}
        onLongPress={gesture?.onLongPress}
        onPress={onHeaderPress}
        style={({pressed}) => [styles.fileCardHeader, pressed && (tone ? styles.muted : styles.pressed)]}
        testID="attachment-item"
      >
        <View style={[styles.fileIcon, bubbleCard && {backgroundColor: conversationFloor(palette)}]} testID="attachment-card-icon">
          {isImageMime(attachment.mime) ? (
            <Text style={styles.fileIconText}>▧</Text>
          ) : isVideo ? (
            // 영상은 문서 아이콘이 아니다(#5208). 포스터가 없는 영상도 영상기로 읽힌다.
            <Image
              source={VIDEO_ICONS.video}
              style={[styles.videoGlyph, {tintColor: palette.textMuted}]}
              testID="attachment-card-video-icon"
            />
          ) : (
            <Image
              source={CONV_ICONS.file}
              style={[styles.fileGlyph, {tintColor: palette.textMuted}]}
            />
          )}
        </View>
        <View style={styles.metaRow}>
          <View style={styles.metaText}>
            <FileName name={label} ink={ink} />
            <Text style={[styles.fileMeta, ink]} testID="attachment-meta">
              {meta}
            </Text>
            {onPlay === undefined ? <FileCardStatusLine state={card.state} ink={ink} okInk={okInk} /> : null}
          </View>
          {onPlay !== undefined ? (
            <View style={styles.downloadMark}>
              <Image
                source={VIDEO_ICONS.play}
                style={[styles.playGlyph, {tintColor: palette.textMuted}]}
                testID="attachment-card-play"
              />
            </View>
          ) : (
            <View
              style={styles.downloadMark}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              {card.state.phase === 'ready' ? (
                <Image
                  source={CONV_ICONS.check}
                  style={[styles.checkGlyph, {tintColor: palette.ok}]}
                  testID="attachment-ready-check"
                />
              ) : (
                <Text
                  style={[
                    styles.downloadMarkText,
                    ink,
                    card.state.phase === 'failed' && (failedInk ?? styles.downloadMarkFailed),
                  ]}
                >
                  {card.state.phase === 'downloading'
                    ? '…'
                    : card.state.phase === 'failed'
                    ? '↻'
                    : '↓'}
                </Text>
              )}
            </View>
          )}
        </View>
      </Pressable>

      {onPlay === undefined && card.state.phase === 'downloading' ? (
        <View
          style={styles.progressWrap}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          testID="attachment-progress-track"
        >
          <View style={styles.progressTrack}>
            <View
              style={[styles.progressFill, progressFillWidth]}
              testID="attachment-progress-fill"
            />
          </View>
        </View>
      ) : null}

      {onPlay === undefined && card.state.phase === 'ready' ? (
        <View style={styles.readyFooter} testID="attachment-ready-actions">
          <View style={styles.actionRow}>
            <OutlineButton
              size="small"
              onCard
              label={shareLabel}
              accessibilityLabel={formatMessage('mobile.fileCard.shareNamed', {name: label})}
              busy={readyNotice?.kind === 'sharing'}
              disabled={card.busy && readyNotice?.kind !== 'sharing'}
              {...gesture?.pressTiming}
              onLongPress={gesture?.onLongPress}
              onPress={onShare}
              testID="attachment-card-share"
            />
            <OutlineButton
              size="small"
              onCard
              label={saveLabel}
              accessibilityLabel={formatMessage(
                card.saveRoute === 'photos'
                  ? 'mobile.fileCard.saveToPhotosNamed'
                  : 'mobile.fileCard.saveToFilesNamed',
                {name: label},
              )}
              busy={readyNotice?.kind === 'saving'}
              disabled={card.busy && readyNotice?.kind !== 'saving'}
              {...gesture?.pressTiming}
              onLongPress={gesture?.onLongPress}
              onPress={onSave}
              testID="attachment-card-save"
            />
            <PrimaryButton
              size="small"
              label={openLabel}
              accessibilityLabel={formatMessage('mobile.fileCard.openNamed', {name: label})}
              busy={readyNotice?.kind === 'opening'}
              disabled={card.busy && readyNotice?.kind !== 'opening'}
              {...gesture?.pressTiming}
              onLongPress={gesture?.onLongPress}
              onPress={onOpen}
              testID="attachment-card-open"
            />
          </View>
          {readyNotice?.kind === 'failed' ? (
            <View style={styles.noticeBlock} testID="attachment-action-notice">
              <Sentence style={[styles.downloadFailed, failedInk]} testID="attachment-action-error">
                {formatMessage(actionFailureMessageKey(readyNotice.reason))}
              </Sentence>
              <OutlineButton
                size="small"
                onCard
                label={retryLabel}
                accessibilityLabel={retryAriaLabel}
                {...gesture?.pressTiming}
                onLongPress={gesture?.onLongPress}
                onPress={onRetryAction}
                testID="attachment-action-retry"
              />
            </View>
          ) : null}
          {readyNotice?.kind === 'photos_denied' ? (
            <View style={styles.noticeBlock} testID="attachment-save-denied-box">
              <Sentence style={[styles.downloadFailed, failedInk]} testID="attachment-save-status">
                {formatMessage('mobile.fileCard.photosDenied')}
              </Sentence>
              <OutlineButton
                size="small"
                onCard
                label={formatMessage('mobile.fileCard.openSettings')}
                {...gesture?.pressTiming}
                onLongPress={gesture?.onLongPress}
                onPress={onOpenSettings}
                testID="attachment-save-settings"
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {onPlay === undefined && card.state.phase === 'failed' ? (
        <View style={styles.failedFooter} testID="attachment-failed-actions">
          <Sentence style={[styles.downloadFailed, failedInk]} testID="attachment-download-failed">
            {formatMessage(downloadFailureMessageKey(card.state.reason))}
          </Sentence>
          <OutlineButton
            size="small"
            onCard
            label={retryLabel}
            accessibilityLabel={retryAriaLabel}
            {...gesture?.pressTiming}
            onLongPress={gesture?.onLongPress}
            onPress={onRetryDownload}
            testID="attachment-download-retry"
          />
        </View>
      ) : null}
    </View>
  );
}

/** 한 메시지의 첨부 전부. 빈 배열이면 어떤 자리도 만들지 않는다. */
export function AttachmentList({
  channelId,
  attachments,
  muted,
  gesture,
  senderName,
  sentAtMs,
  maxWidth,
  trailing,
  renderContent,
  side = 'end',
  bleed = 0,
  themeCard,
  join, followed, shape, onPillAnchor,
}: {
  shape?: PhoneShape;
  onPillAnchor?: (width: number, emojiOnly: boolean) => void;
  join?: BodyJoin;
  followed?: boolean;
  channelId: string;
  attachments: MessageAttachment[];
  /**
   * 남의 글(#6188, 시안 6 덧물음 ㄷ): 사진 · 영상 · 파일 칸의 폭 상한(pt) — 본문 칸에서 시각 칸을 비운 값. 안 주면 토큰 값 그대로다(내 글 · 메아리).
   */
  maxWidth?: number;
  /**
   * 맨 아래 칸(파일 → 영상 → 사진 묶음 순으로 마지막 것)의 오른쪽 아래에 세울 것 — 남의 글의 시각 칸(#6188, 시안 6 B4).
   * `null` 은 「칸은 있되 지금 빈다」(남의 글에서 시각이 다른 줄로 간 때)다: 줄 모양을 그대로 둬서 카드가 다시 만들어지지 않는다(수리 1).
   * 안 주면(`undefined`, 내 글 · 메아리) 줄 없이 예전 그대로다.
   */
  trailing?: React.ReactNode;
  /** 첨부만 있는 실패 글의 누름 영역. 옆의 다시 보내기와 지우기는 포함하지 않는다. */
  renderContent?: (content: React.ReactNode) => React.ReactNode;
  /**
   * 시각 칸이 덩어리의 어느 쪽에 서는가(#6365, 시안 6 B4). `'end'`(기본)는 남의 글이다 — 덩어리가 왼쪽이고 칸이 오른쪽. `'start'`는 내 글의 거울이다:
   * **모든** 칸이 줄의 오른쪽 끝에 서고(시각이 있든 없든 같은 줄 — `trailing` 이 `null` 이어도), 시각 칸은 맨 아래 칸의 왼쪽에 선다. `maxWidth` 는 말풍선과
   * 같은 폭 상한(화면 × `CONV.mineMaxRatio`)이고 사진 묶음은 그 pt 안에서 줄을 바꾼다.
   */
  side?: 'start' | 'end';
  /** `'start'` 줄이 본문 칸 왼쪽 밖까지 쓸 수 있는 폭 — 말풍선 줄(`BubbleEdge.bleed`)과 같은 값이라 시각 칸이 설 자리를 얻는다. */
  bleed?: number;
  muted?: boolean;
  gesture?: AttachmentGesture;
  /**
   * 세팅 파일 첨부를 카드로 그릴 때의 그 메시지 사실(#6244): 쓴 이의 종류(모르면 `null` → 카드 0) · 메시지 종류(보통 글 `text`만 카드) ·
   * 표시 이름 · 내 글인가.
   * 없으면 세팅 파일도 파일 카드다.
   */
  themeCard?: { authorKind: string | null; messageType: string | null; authorName: string; mine: boolean };
  /** 이 메시지를 보낸 사람 — 사진을 열면 뷰어 위쪽 띠에 선다(#4297). */
  senderName?: string;
  /** 이 메시지를 보낸 시각(ms) — 이름 아래 날짜·시각이 된다. */
  sentAtMs?: number;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const { workspaceId } = useSession();
  const [viewing, setViewing] = useState<{index: number; origin: StageRect | null; pending: boolean;} | null>(null);
  const sources = useHeroSources();
  const mediaCap = useContext(MediaCapContext);
  if (attachments.length === 0) return null;
  const images = attachments.filter(showsInlinePreview);
  // 앱 안에서 재생하는 영상(mp4·mov)은 자기 카드를 갖는다. WebM 같은 나머지 영상은 파일 카드와 공유시트로 남는다(#5208).
  const videos = attachments.filter(isInAppPlayableVideo);
  const files = attachments.filter(
    attachment =>
      !showsInlinePreview(attachment) && !isInAppPlayableVideo(attachment),
  );
  // 전체 화면 보기가 넘기는 순서는 화면에 선 순서다: 사진 격자 → 영상 카드. 사진과 영상이 섞인 묶음도 한 줄로 넘긴다.
  const viewables = [...images, ...videos];
  const cardIds = themeCard === undefined ? null : themeFileCardIds(files, themeCard.authorKind, themeCard.messageType);
  const mediaMax = mediaCap === null ? maxWidth : Math.min(maxWidth ?? Number.POSITIVE_INFINITY, images.length > 1 ? mediaCap.many : mediaCap.one);
  const columns = imageGridColumns(images.length);
  const layout =
    columns === 1 ? 'single' : columns === 2 ? 'grid-2' : 'grid-3';
  // 맨 아래 칸에 `trailing`(남의 글의 시각 칸, #6188)을 옆에 세운다. 칸은 줄지 않고 시각 칸이 남는 자리에 선다.
  // 시각이 있든 없든(`null`) 같은 부모 · 같은 줄로 그린다 — 줄을 빼면 그 아래 카드가 새로 마운트돼 저장 중 표시 · 완료 안내가 풀린다(수리 1).
  const lastAt =
    files.length > 0 ? `f${files.length - 1}` : videos.length > 0 ? `v${videos.length - 1}` : 'images';
  // 파일 칸은 그릇 폭의 100%(상한 250)라 옆에 시각 칸이 서는 줄에서는 그 폭을 못 박아 준다 — 사진 · 영상은 제 크기가 있다.
  const fileWidth = Math.min(CONV.fileMaxWidth, maxWidth ?? CONV.fileMaxWidth);
  const mineSide = side === 'start' && trailing !== undefined;
  // 모양 정보가 없는 전송 중 행도 확정된 행과 같은 격자 폭을 쓴다.
  const grouped = (!!shape && !cardIds?.size) || (columns !== 1 && trailing !== undefined);
  const sizes = videos.map(video => attachmentMediaOf(video)?.hasPoster ? posterSize(video, mediaMax) : undefined);
  const layoutInput = grouped ? {
    mine: shape?.mine ?? mineSide,
    cornerPosition: shape?.cornerPosition ?? ('single' as const),
    radius: shape?.mine ? shape.corners.topLeft : shape?.corners.topRight,
    hasText: !!join, hasLink: followed, photoCount: images.length,
    tileSizes: {2: gridTile(2, mediaMax, bubbleStack.gap), 3: gridTile(3, mediaMax, bubbleStack.gap)},
    cards: [...sizes.map(size => size ? 'video' as const : 'file' as const), ...files.map(() => 'file' as const)],
    cardHeights: sizes.map(size => size?.height),
  } : undefined;
  // 한 장의 높이는 ImageTile에서만 확정된다. 뒤 카드에는 앞 덩어리가 있다는 사실만 필요하다.
  const chunks = layoutInput && (columns !== 1 || layoutInput.cards.length > 0)
    ? attachmentLayout(columns === 1 && images.length ? {...layoutInput, photoCount: 0, hasText: true} : layoutInput)
    : undefined;
  const grid = chunks?.find(chunk => chunk.kind === 'grid')?.grid;
  const cards = cardIds?.size ? undefined : chunks?.filter(chunk => chunk.kind === 'video' || chunk.kind === 'file');
  const edgeOf = ({corners}: Pick<PhoneShape, 'corners'>): ViewStyle => ({
    borderTopLeftRadius: corners.topLeft, borderTopRightRadius: corners.topRight,
    borderBottomLeftRadius: corners.bottomLeft, borderBottomRightRadius: corners.bottomRight,
  });
  const photoEdge = layoutInput && columns === 1 ? (photoHeight: number) =>
    edgeOf(attachmentLayout({...layoutInput, photoHeight})[Number(layoutInput.hasText)]) : undefined;
  const measure = grouped && !cardIds?.size && onPillAnchor ? (event: LayoutChangeEvent) =>
    onPillAnchor(event.nativeEvent.layout.width, false) : undefined;
  // 내 글의 사진 묶음(#6365 · #6413): 덜 찬 마지막 줄도 오른쪽 맞춤(`justifyContent: 'flex-end'` — 줄마다 오른쪽 끝에 붙는다). 줄 바꿈 상자는 두 줄 이상이면 가용 폭을 다 받아 오른쪽에 틈이 생긴다 — 타일이 채우는 폭으로 못 박아 오른쪽 끝을 말풍선과 맞춘다.
  // 본문 칸 왼쪽 밖(`bleed`)까지 쓰는 줄이라 폭 상한이 없으면 넓은 폰에서 한 줄에 네 장이 서므로, 열 수 · 타일(`gridTile`) 값으로 폭을 정한다.
  const gridStyle = grid && {
    width: grid.columns * grid.tiles[0].height + (grid.columns - 1) * grid.gap,
    gap: grid.gap, justifyContent: mineSide ? 'flex-end' as const : undefined,
  };
  const withTrailing = (node: React.ReactNode, at: string, width?: number): React.ReactNode =>
    mineSide ? (
      // 내 글(#6365): 모든 칸이 오른쪽 끝 줄에 선다. 시각 칸은 맨 아래 칸의 왼쪽(시각이 없으면 `null` — 줄 모양은 그대로).
      <View style={[styles.trailingLine, styles.trailingLineStart, {marginLeft: -bleed}]} testID="attachment-trailing-line">
        {at === lastAt ? trailing : null}
        <View onLayout={at === lastAt ? measure : undefined} style={[styles.trailingChunk, width === undefined ? null : {width}]}>
          {renderContent ? renderContent(node) : node}
        </View>
      </View>
    ) : trailing === undefined || at !== lastAt ? (
      node
    ) : (
      <View style={styles.trailingLine} testID="attachment-trailing-line">
        <View onLayout={measure} style={[styles.trailingChunk, width === undefined ? null : {width}]}>{node}</View>
        {trailing}
      </View>
    );
  return (
    <View style={[styles.list, (join || grouped) && styles.joined, muted && styles.muted]} testID="attachment-list">
      {images.length > 0 ? withTrailing(
        <View style={[styles.imageGroup, gridStyle]} testID="attachment-image-group">
          {images.slice(0, grid?.tiles.length).map((attachment, position) => (
            <ImageTile
              key={attachment.id}
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={attachment}
              cell={grid?.tiles[position]}
              edge={grid ? edgeOf(grid.tiles[position]) : join?.edge(lastAt === 'images' && !followed)}
              photoEdge={photoEdge}
              layout={layout}
              gesture={gesture}
              registerSource={grid?.tiles[position].more ? (id, node) => {
                sources.register(id, node);
                for (const hidden of images.slice(position + 1)) sources.register(hidden.id, node);
              } : sources.register}
              maxWidth={mediaMax}
              onOpen={() => {
                // Present immediately; native measurement prepares only the floating picture.
                const opening = {index: position, origin: null, pending: sources.has(attachment.id)};
                setViewing(opening);
                if (opening.pending) void sources.measure(attachment.id).then(origin => {
                  setViewing(current => current === opening ? {...opening, origin, pending: false} : current);
                });
              }}
            />
          ))}
        </View>,
        'images',
      ) : null}
      {videos.map((attachment, position) => {
        const size = sizes[position];
        const edge = cards && edgeOf(cards[position]);
        const open = () =>
          setViewing({ index: images.length + position, origin: null, pending: false });
        return (
          <React.Fragment key={attachment.id}>
            {withTrailing(
              size ? (
                <VideoPosterCard
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={attachment}
                  gesture={gesture}
                  onOpen={open}
                  size={size} edge={edge}
                />
              ) : (
                <FileCard edge={edge} bubbleCard={!!cards}
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={attachment}
                  gesture={gesture}
                  onPlay={open}
                  maxWidth={maxWidth}
                />
              ),
              `v${position}`,
              size ? undefined : fileWidth,
            )}
          </React.Fragment>
        );
      })}
      {files.map((attachment, position) => {
        const fileCard = (
          <FileCard
            bubbleCard={!!cards}
            edge={cards ? edgeOf(cards[videos.length + position]) : join?.edge(position === files.length - 1 && !followed)}
            workspaceId={workspaceId}
            channelId={channelId}
            attachment={attachment}
            gesture={gesture}
            maxWidth={maxWidth}
          />
        );
        const card =
          themeCard !== undefined && cardIds?.has(attachment.id) ? (
            <ThemeFileCard
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={attachment}
              authorName={themeCard.authorName}
              mine={themeCard.mine}
              fallback={fileCard}
            />
          ) : (
            fileCard
          );
        return (
          <React.Fragment key={attachment.id}>
            {withTrailing(card, `f${position}`, fileWidth)}
          </React.Fragment>
        );
      })}
      {viewing !== null ? (
        <AttachmentViewer
          workspaceId={workspaceId}
          channelId={channelId}
          images={viewables}
          startIndex={viewing.index}
          origin={viewing.origin}
          originPending={viewing.pending}
          measureSource={sources.has(viewables[viewing.index]?.id ?? '') ? sources.measure : undefined}
          senderName={senderName}
          sentAtMs={sentAtMs}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    joined: { ...bubbleStack, paddingTop: 0 },
    list: { paddingTop: space.xs, gap: space.sm },
    muted: { opacity: 0.7 },
    /**
     * 파일 카드 — 시안 A `.a-file` 틀 위에 QA 시안 12-09 Q2 ①~④ 상태·동작을 올린다(#6675).
     */
    fileCardOuter: {
      width: '100%',
      maxWidth: CONV.fileMaxWidth,
      overflow: 'hidden',
    },
    outlined: {
      borderRadius: CONV.fileRadius,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    fileCardHeader: {
      width: '100%',
      minHeight: TOUCH_TARGET,
      flexDirection: 'row',
      alignItems: 'center',
      gap: CONV.fileGap,
      paddingVertical: CONV.filePadY,
      paddingHorizontal: CONV.filePadX,
    },
    pressed: { backgroundColor: color.surfacePressed },
    imageGroup: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
    // 남의 글의 맨 아래 칸 + 시각 칸(#6188): 왼쪽 맞춤 · 아래 맞춤. 칸은 줄지 않고 시각 칸이 남는 자리를 받는다(말풍선 줄과 같은 모양).
    trailingLine: { flexDirection: 'row', alignItems: 'flex-end', gap: space.xs },
    // 내 글의 거울(#6365): 줄의 오른쪽 끝에 서고, 시각 칸은 칸의 왼쪽.
    trailingLineStart: { justifyContent: 'flex-end', alignSelf: 'stretch' },
    trailingChunk: { flexShrink: 0 },
    more: {...StyleSheet.absoluteFill, backgroundColor: photoCaption.cover, alignItems: 'center', justifyContent: 'center'},
    moreCount: {...ATTACHMENT_INLINE_IMAGE.moreCount, color: photoCaption.ink},
    imageItem: { borderRadius: radius.md },
    // 테두리 없음: 그림이 곧 내용이다(Buzz). 중립 면은 그림이 서기 전의 자리를 지킨다 — 받는 동안, 그리고 **새로 마운트된 이미지 뷰의 첫
    // 프레임**(네이티브 첫 페인트는 한 프레임 늦다, 8~23ms). 보낸 사진이 서버 사본으로 바뀔 때 눈에 보이는 프레임에 이 면이 드러나지 않게
    // 서버 사본을 먼저 마운트해 둔다(`sendArrival.ts` 「사진은 서버 사본을 먼저 마운트해 두고」, #4455).
    previewFrame: {
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      borderRadius: radius.md,
      backgroundColor: color.surface,
    },
    previewImage: { width: '100%', height: '100%' },
    previewState: {
      paddingHorizontal: space.md,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      textAlign: 'center',
    },
    /** 시안 `.a-file .tile{width:38px;height:38px;border-radius:11px;background:var(--surface2)}`. */
    fileIcon: {
      width: CONV.fileTile,
      height: CONV.fileTile,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: CONV.fileTileRadius,
      backgroundColor: color.surfaceMuted,
    },
    fileGlyph: { width: CONV_ICON_SIZE.file, height: CONV_ICON_SIZE.file },
    checkGlyph: { width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check },
    videoGlyph: { width: VIDEO_ICON_SIZE.video, height: VIDEO_ICON_SIZE.video },
    playGlyph: { width: VIDEO_ICON_SIZE.play, height: VIDEO_ICON_SIZE.play },
    fileIconText: { fontSize: font.title, color: color.textMuted },
    metaRow: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingTop: space.xs,
    },
    metaText: { flex: 1, minWidth: 0 },
    fileNameRow: { flexDirection: 'row', minWidth: 0 },
    fileNameHead: {
      flexShrink: 1,
      minWidth: 0,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    fileNameTail: {
      flexShrink: 0,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    fileMeta: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    downloadIdle: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.accentText,
    },
    downloadBusy: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    downloadOk: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.ok,
    },
    downloadFailed: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.danger,
    },
    downloadMark: {
      width: space.xl,
      height: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    downloadMarkText: { fontSize: font.title, color: color.textMuted },
    downloadMarkFailed: { color: color.danger },
    progressWrap: {
      paddingHorizontal: space.md,
      paddingBottom: space.sm,
    },
    progressTrack: {
      height: space.xs,
      width: '100%',
      borderRadius: radius.pill,
      backgroundColor: color.surfaceMuted,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      borderRadius: radius.pill,
      backgroundColor: color.accent,
    },
    readyFooter: {
      paddingHorizontal: space.md,
      paddingTop: space.sm,
      paddingBottom: space.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      gap: space.sm,
    },
    actionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.sm,
    },
    noticeBlock: {
      alignItems: 'flex-start',
      gap: space.xs,
    },
    failedFooter: {
      paddingHorizontal: space.md,
      paddingTop: space.sm,
      paddingBottom: space.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      alignItems: 'flex-start',
      gap: space.xs,
    },
  });
