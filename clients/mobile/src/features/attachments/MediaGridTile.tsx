import {channelMediaVideoDuration, type ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {attachmentDisplayName} from '@momo/core/features/attachments/model';
import React, {memo, useCallback} from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {AVATAR_INITIAL_MAX_SCALE, BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, VIDEO_ICON_SIZE, VIDEO_ICONS} from '../../design/icons';
import type {HiddenVerdict} from '@momo/core/features/moderation/hidden';
import {MODERATION_ICONS} from '../../design/icons/moderationIcons';
import {useStyles} from '../../design/theme';
import {
  ds2Radius,
  font,
  line,
  PRESSED_OPACITY,
  radius,
  SAFE_GUTTER,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {CHANNEL_MEDIA_GRID_COLUMNS, classifyChannelMediaTile, mediaFormatLabel} from './channelMediaModel';
import {rememberAttachmentSize, useAttachmentPreview} from './content';
import {useAttachmentPoster} from './videoContent';
import {VIEWER_GLASS_TONE, VIEWER_STAGE} from './viewerDesign';

// =============================================================================
// 사진 · 동영상 격자의 한 칸과 빈 칸 — 「사진 · 동영상」 페이지(#7678)와 대화 · 채널 정보(#8126)가 같이 쓴다.
// =============================================================================

export const MediaGridTile = memo(function MediaGridTileInner({
  workspaceId,
  channelId,
  item,
  size,
  visible,
  selectionOrder,
  selectionLocked,
  onPress,
  registerSource,
}: {
  workspaceId: string;
  channelId: string;
  item: ChannelMediaItem;
  size: number;
  visible: boolean;
  selectionOrder?: number | null;
  selectionLocked?: boolean;
  onPress: () => void;
  /** 이 칸이 놓인 자리를 알린다 — 사진이 이 칸에서 자라고 이 칸으로 돌아온다(`useGridStage`). */
  registerSource?: (id: string, node: View | null) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const kind = classifyChannelMediaTile(item.attachment);
  const duration = channelMediaVideoDuration(item.attachment);
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    item.attachment,
    visible && kind === 'image',
  );
  const posterUri = useAttachmentPoster(
    workspaceId,
    channelId,
    item.attachment,
    visible && kind === 'video',
  );
  const format = kind === 'unsupported' ? mediaFormatLabel(item.attachment) : null;
  const name = attachmentDisplayName(formatMessage, item.attachment);
  const label =
    kind === 'video'
      ? duration !== null
        ? formatMessage('attachments.mediaList.tileVideo', {name, duration})
        : formatMessage('attachments.mediaList.tileVideoNoDuration', {name})
      : kind === 'unsupported'
        ? formatMessage('attachments.mediaList.tileUnsupported', {
            name,
            format: format ?? '',
          })
        : formatMessage('attachments.mediaList.tilePhoto', {name});

  const imageUri =
    kind === 'video'
      ? posterUri
      : kind === 'image' && preview.status === 'ready'
        ? preview.uri
        : null;

  const sourceId = item.attachment.id;
  const sourceRef = useCallback(
    (node: View | null) => registerSource?.(sourceId, node),
    [registerSource, sourceId],
  );

  const selecting = selectionOrder !== undefined;
  const selected = typeof selectionOrder === 'number';
  return (
    <Pressable
      ref={sourceRef}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selecting ? {selected, disabled: selectionLocked === true} : undefined}
      accessibilityValue={selected ? {text: formatMessage('attachments.mediaList.tileOrder', {order: selectionOrder})} : undefined}
      disabled={selecting && selectionLocked === true}
      onPress={onPress}
      style={({pressed}) => [
        styles.tile,
        {width: size, height: size},
        pressed && styles.pressed,
      ]}
      testID={`channel-media-tile-${item.attachment.id}`}>
      {imageUri !== null ? (
        <Image
          source={{uri: imageUri}}
          resizeMode="cover"
          // 잰 크기를 적어 둔다 — 전체 보기가 첫 프레임부터 맞춘 자리를 알아 그 자리로 자란다.
          onLoad={
            kind === 'image'
              ? event => {
                  const {width, height} = event.nativeEvent.source;
                  rememberAttachmentSize(sourceId, width, height);
                }
              : undefined
          }
          style={styles.tileImage}
          testID={`channel-media-image-${item.attachment.id}`}
        />
      ) : kind === 'unsupported' ? (
        <View
          style={styles.unsupportedTile}
          testID={`channel-media-placeholder-${item.attachment.id}`}>
          <Image
            source={CONV_ICONS.file}
            style={styles.unsupportedIcon}
            accessibilityElementsHidden
          />
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            style={styles.unsupportedFormat}
            testID="channel-media-format-label">
            {format}
          </Text>
        </View>
      ) : kind === 'video' ? (
        <View pointerEvents="none" style={styles.videoFallback}>
          <Image source={VIDEO_ICONS.video} style={styles.videoFallbackGlyph} />
        </View>
      ) : null}

      {kind === 'video' && duration !== null ? (
        <View
          pointerEvents="none"
          style={styles.durationChip}
          testID={`channel-media-duration-${item.attachment.id}`}>
          <Text
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            style={styles.durationText}>
            {duration}
          </Text>
        </View>
      ) : kind === 'video' ? (
        <View
          pointerEvents="none"
          style={styles.durationChip}
          testID={`channel-media-video-badge-${item.attachment.id}`}>
          <Image source={VIDEO_ICONS.video} style={styles.durationGlyph} />
        </View>
      ) : kind === 'unsupported' && duration !== null ? (
        <View
          pointerEvents="none"
          style={styles.durationChip}
          testID={`channel-media-duration-${item.attachment.id}`}>
          <Text
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            style={styles.durationText}>
            {duration}
          </Text>
        </View>
      ) : null}
      {selecting && selected ? (
        <>
          <View pointerEvents="none" style={styles.selectedRing} testID={`channel-media-ring-${item.attachment.id}`} />
          <View pointerEvents="none" style={styles.orderBadge}>
            <Text maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE} style={styles.orderBadgeText} testID={`channel-media-order-${item.attachment.id}`}>{selectionOrder}</Text>
          </View>
        </>
      ) : selecting ? <View pointerEvents="none" style={styles.unselectedBadge} /> : null}
    </Pressable>
  );
});

/** 가린 글의 사진 · 동영상 자리(ADR-0241 D5). 아직 모르는 글이면 표시도 없다. 파일을 받지 않고, 이름도 보낸 사람도 없고, 눌리지 않는다. 펼치는 곳은 그 글이다. */
export function HiddenMediaTile({size, mark}: {size: number; mark: HiddenVerdict}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <View accessible accessibilityLabel={formatMessage('moderation.hidden.text')} style={[styles.tile, {width: size, height: size}]} testID="channel-media-hidden">
      {mark === 'unknown' ? null : <Image source={mark === 'blocked' ? MODERATION_ICONS.banRow : MODERATION_ICONS.flagRow} style={[styles.hiddenFlag, mark === 'blocked' && styles.hiddenBan]} />}
    </View>
  );
}

export function MediaSkeletonGrid({
  cellSize,
  rowCount,
  label,
  testID,
}: {
  cellSize: number;
  rowCount: number;
  label?: string;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View
      accessible={label !== undefined}
      accessibilityLabel={label}
      accessibilityState={label !== undefined ? {busy: true} : undefined}
      style={styles.skeletonWrap}
      testID={testID}>
      {label !== undefined ? (
        <View style={styles.skeletonDayHeader}>
          <View style={styles.skeletonDayBar} />
        </View>
      ) : null}
      {Array.from({length: rowCount}, (_row, rowIndex) => (
        <View key={rowIndex} style={styles.gridRow}>
          {Array.from({length: CHANNEL_MEDIA_GRID_COLUMNS}, (_col, colIndex) => (
            <View
              key={colIndex}
              style={[styles.skeletonTile, {width: cellSize, height: cellSize}]}
              testID="channel-media-skeleton-cell"
            />
          ))}
        </View>
      ))}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    gridRow: {
      flexDirection: 'row',
      gap: space.xs / 2,
      marginBottom: space.xs / 2,
    },
    tile: {
      minWidth: TOUCH_TARGET,
      minHeight: TOUCH_TARGET,
      backgroundColor: color.surfaceMuted,
      overflow: 'hidden',
      alignItems: 'center',
      justifyContent: 'center',
    },
    pressed: {
      opacity: PRESSED_OPACITY,
    },
    tileImage: {
      width: '100%',
      height: '100%',
    },
    unsupportedTile: {
      flex: 1,
      width: '100%',
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: space.sm,
      gap: space.xs,
    },
    unsupportedIcon: {
      width: CONV_ICON_SIZE.file,
      height: CONV_ICON_SIZE.file,
      tintColor: color.textMuted,
    },
    unsupportedFormat: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '600',
      color: color.textMuted,
    },
    hiddenFlag: {width: 20, height: 20, tintColor: color.textMuted},
    hiddenBan: {tintColor: color.danger},
    videoFallback: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    videoFallbackGlyph: {
      width: VIDEO_ICON_SIZE.video,
      height: VIDEO_ICON_SIZE.video,
      tintColor: color.textMuted,
    },
    durationChip: {
      position: 'absolute',
      right: space.xs,
      bottom: space.xs,
      paddingHorizontal: space.xs + space.xs / 2,
      paddingVertical: space.xs / 2,
      borderRadius: radius.pill,
      backgroundColor: VIEWER_GLASS_TONE.fallback,
      alignItems: 'center',
      justifyContent: 'center',
    },
    durationText: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: VIEWER_STAGE.ink,
      fontVariant: ['tabular-nums'],
    },
    durationGlyph: {
      width: VIDEO_ICON_SIZE.video / 1.5,
      height: VIDEO_ICON_SIZE.video / 1.5,
      tintColor: VIEWER_STAGE.ink,
    },
    skeletonWrap: {
      flex: 1,
    },
    skeletonDayHeader: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.lg,
      paddingBottom: space.sm,
    },
    skeletonDayBar: {
      width: TOUCH_TARGET + space.xl,
      height: font.label,
      borderRadius: ds2Radius.badge,
      backgroundColor: color.surfaceMuted,
    },
    skeletonTile: {
      backgroundColor: color.surfaceMuted,
    },
    selectedRing: {...StyleSheet.absoluteFill, borderWidth: 3, borderColor: color.accent},
    orderBadge: {position: 'absolute', top: space.xs, right: space.xs, width: space.xl, height: space.xl, borderRadius: radius.pill, backgroundColor: color.accent, alignItems: 'center', justifyContent: 'center'},
    orderBadgeText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '700', color: color.onAccent, fontVariant: ['tabular-nums']},
    unselectedBadge: {position: 'absolute', top: space.xs, right: space.xs, width: space.xl, height: space.xl, borderRadius: radius.pill, borderWidth: 2, borderColor: VIEWER_STAGE.ink, backgroundColor: VIEWER_GLASS_TONE.fallback},
  });
