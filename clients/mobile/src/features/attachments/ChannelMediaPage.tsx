import {
  channelMediaVideoDuration,
  formatChannelMediaTotal,
  groupChannelMediaByDay,
  type ChannelMediaDayGroup,
  type ChannelMediaItem,
} from '@momo/core/features/attachments/channelMedia';
import {attachmentDisplayName} from '@momo/core/features/attachments/model';
import {
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from '@momo/core/features/workspace/directory';
import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  FlatList,
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ListRenderItemInfo,
  type ViewToken,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {
  BAR_CONTROL_MAX_SCALE,
  EmptyState,
  ErrorState,
  NoticeBlock,
  OutlineButton,
  Screen,
  Sentence,
} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, VIDEO_ICON_SIZE, VIDEO_ICONS} from '../../design/icons';
import {PageHeader} from '../../design/SheetChrome';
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
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {useOnline} from '../inbox/useOnline';
import {AttachmentViewer, type AttachmentViewerItemMeta} from './AttachmentViewer';
import {
  buildChannelMediaRows,
  CHANNEL_MEDIA_GRID_COLUMNS,
  channelMediaCellSize,
  channelMediaInitialVisibleRows,
  classifyChannelMediaTile,
  mediaFormatLabel,
  type ChannelMediaListRow,
} from './channelMediaModel';
import {useAttachmentPreview} from './content';
import {useChannelMediaFeed} from './useChannelMedia';
import {useAttachmentPoster} from './videoContent';
import {VIEWER_GLASS_TONE, VIEWER_STAGE} from './viewerDesign';

// =============================================================================
// 대화의 「사진 · 동영상」 페이지 (#7678, 시안 1 P3 · 시안 11 X12 · ADR-0151 증보 11).
//
//   - 머리: ‹ 뒤로 · 제목 「사진 · 동영상」 · 개수(코어 `formatChannelMediaTotal`, 5,000 상한 도달 시 「5,000개 이상」).
//   - 본문: 날짜 머리(코어 `groupChannelMediaByDay` 그대로 — 폰 날짜 계산 0줄) 아래 3열 정사각 격자.
//   - 동영상 칸: 포스터 + 오른쪽 아래 길이(코어 `channelMediaVideoDuration`).
//   - 못 그리는 형식(WebM 등): 줄을 버리지 않고 형식 이름을 적은 자리 표시 칸.
//   - 보이는 칸만 그림 · 포스터를 요청한다(`onViewableItemsChanged` + 첫 화면 줄 수 상한).
//   - 칸을 누르면 지금 쓰는 `AttachmentViewer`가 열리고, 옆으로 넘길 때 보낸 사람 · 날짜가 그 장의 것으로 바뀌며
//     자리 글은 「N / 전체」 꼴이다.
//   - 네 상태: 불러오는 중(빈 칸이 먼저) · 비어 있음 · 실패(「다시 시도」) · 오프라인(이미 받은 칸은 그대로).
// =============================================================================

export interface ChannelMediaPageProps {
  workspaceId: string;
  channelId: string;
  directory: Directory;
  nowMs: number;
  onClose: () => void;
  /** 시험 · 하네스용 오프라인 주입. 생략하면 기기 연결 상태(`useOnline`)를 읽는다. */
  online?: boolean;
}

const VIEWABILITY_CONFIG = {itemVisiblePercentThreshold: 1} as const;

const MediaDayHeader = memo(function MediaDayHeaderInner({
  group,
}: {
  group: ChannelMediaDayGroup;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={group.accessibleLabel}
      style={styles.dayHeader}
      testID={`channel-media-day-${group.dayKey}`}>
      <Text style={styles.dayTitle} testID="channel-media-day-title">
        {group.segments.map((segment, index) =>
          segment.kind === 'figure' ? (
            <Text key={index} style={styles.figure}>
              {segment.text}
            </Text>
          ) : (
            segment.text
          ),
        )}
      </Text>
    </View>
  );
});

const MediaGridTile = memo(function MediaGridTileInner({
  workspaceId,
  channelId,
  item,
  size,
  visible,
  onPress,
}: {
  workspaceId: string;
  channelId: string;
  item: ChannelMediaItem;
  size: number;
  visible: boolean;
  onPress: () => void;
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

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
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
    </Pressable>
  );
});

function MediaSkeletonGrid({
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

export function ChannelMediaPage({
  onClose,
  ...rest
}: ChannelMediaPageProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <EdgeSwipeBack
      accessibilityViewIsModal
      style={styles.overlay}
      onBack={onClose}
      enter="push"
      testID="channel-media-pane">
      <ChannelMediaBody onClose={onClose} {...rest} />
    </EdgeSwipeBack>
  );
}

function ChannelMediaBody({
  workspaceId,
  channelId,
  directory,
  nowMs,
  onClose,
  online: onlineProp,
}: ChannelMediaPageProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {width, height} = useWindowDimensions();
  const closeLayer = useLayerClose();
  const goBack = closeLayer ?? onClose;
  const deviceOnline = useOnline();
  const isOnline = onlineProp ?? deviceOnline;

  const feed = useChannelMediaFeed({
    workspaceId,
    channelId,
    online: isOnline,
  });

  // 404 · 405 · 501로 표면 열쇠가 접히면 페이지를 닫아 두 문이 함께 사라진 상태와 맞춘다.
  useEffect(() => {
    if (feed.surfaceDisabled) {
      onClose();
    }
  }, [feed.surfaceDisabled, onClose]);

  const tileGap = space.xs / 2;
  const cellSize = channelMediaCellSize(width, tileGap);
  const initialVisibleCount = channelMediaInitialVisibleRows(height, cellSize, tileGap);

  const groups = useMemo(
    () => groupChannelMediaByDay(formatMessage, feed.items, nowMs),
    [formatMessage, feed.items, nowMs],
  );
  const rows = useMemo(() => buildChannelMediaRows(groups), [groups]);

  // 첫 화면 안에 드는 줄 집합(viewability 첫 보고 전까지 화면 밖 칸의 요청을 막는다).
  const initialVisibleKeys = useMemo(() => {
    const keys = new Set<string>();
    let count = 0;
    for (const row of rows) {
      if (row.kind !== 'row') continue;
      if (count >= initialVisibleCount) break;
      keys.add(row.key);
      count += 1;
    }
    return keys;
  }, [rows, initialVisibleCount]);

  const [viewableRowKeys, setViewableRowKeys] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    setViewableRowKeys(null);
  }, [workspaceId, channelId]);

  const onViewableItemsChanged = useRef(
    ({viewableItems}: {viewableItems: Array<ViewToken<ChannelMediaListRow>>}) => {
      const next = new Set<string>();
      for (const token of viewableItems) {
        if (token.isViewable && token.item.kind === 'row') {
          next.add(token.item.key);
        }
      }
      setViewableRowKeys(next);
    },
  ).current;

  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const closeViewer = useCallback(() => setViewerIndex(null), []);
  useEffect(() => {
    setViewerIndex(null);
  }, [workspaceId, channelId]);

  const viewerImages = useMemo(
    () => feed.items.map(entry => entry.attachment),
    [feed.items],
  );
  const viewerMeta = useMemo<AttachmentViewerItemMeta[]>(() => {
    const fallback = formatMessage(missingMemberLabelKey(directory));
    return feed.items.map(entry => ({
      senderName: memberNameParts(
        directory,
        entry.message.authorMemberId,
        fallback,
      ).name,
      sentAtMs: entry.message.createdAtMs,
    }));
  }, [feed.items, directory, formatMessage]);

  const headerCount = formatChannelMediaTotal(
    formatMessage,
    feed.total,
    feed.totalCapped,
  );

  const renderRow = useCallback(
    ({item: row}: ListRenderItemInfo<ChannelMediaListRow>) => {
      if (row.kind === 'day') {
        return <MediaDayHeader group={row.group} />;
      }
      const visible =
        viewableRowKeys !== null
          ? viewableRowKeys.has(row.key)
          : initialVisibleKeys.has(row.key);
      return (
        <View style={styles.gridRow} testID={`channel-media-row-${row.dayKey}-${row.rowIndex}`}>
          {row.items.map((entry, colIndex) => (
            <MediaGridTile
              key={entry.attachment.id}
              workspaceId={workspaceId}
              channelId={channelId}
              item={entry}
              size={cellSize}
              visible={visible}
              onPress={() => setViewerIndex(row.startIndex + colIndex)}
            />
          ))}
        </View>
      );
    },
    [
      viewableRowKeys,
      initialVisibleKeys,
      styles.gridRow,
      workspaceId,
      channelId,
      cellSize,
    ],
  );

  const keyExtractor = useCallback((row: ChannelMediaListRow) => row.key, []);

  const showInitialLoading = feed.status === 'loading' && feed.items.length === 0;
  const showInitialError =
    feed.status === 'error' && feed.items.length === 0 && isOnline;
  const showOfflineEmpty = !isOnline && feed.items.length === 0;
  const showEmpty =
    feed.status === 'ready' && isOnline && feed.items.length === 0;

  return (
    <View
      style={styles.root}
      onAccessibilityEscape={goBack}
      testID="channel-media-page">
      <Screen>
        <PageHeader
          title={formatMessage('attachments.mediaList.title')}
          subtitle={headerCount ?? undefined}
          back={{
            label: formatMessage('attachments.mediaList.back'),
            onPress: goBack,
            testID: 'channel-media-back',
          }}
          titleTestID="channel-media-title"
          subtitleTestID="channel-media-count"
          testID="channel-media-header"
        />

        {showInitialLoading ? (
          <MediaSkeletonGrid
            cellSize={cellSize}
            rowCount={Math.max(4, initialVisibleCount)}
            label={formatMessage('attachments.mediaList.loading')}
            testID="channel-media-loading"
          />
        ) : showOfflineEmpty ? (
          <View style={styles.stateWrap} testID="channel-media-offline">
            <NoticeBlock
              headline={formatMessage('attachments.mediaList.offlineHeadline')}
              detail={formatMessage('attachments.mediaList.offlineEmptyDetail')}
              testID="channel-media-offline-notice"
            />
          </View>
        ) : showInitialError ? (
          <ErrorState
            headline={formatMessage('attachments.mediaList.errorHeadline')}
            detail={formatMessage('attachments.mediaList.errorDetail')}
            onRetry={feed.retry}
            retryLabel={formatMessage('attachments.mediaList.retry')}
            testID="channel-media-error"
          />
        ) : showEmpty ? (
          <EmptyState
            headline={formatMessage('attachments.mediaList.emptyHeadline')}
            detail={formatMessage('attachments.mediaList.emptyDetail')}
            testID="channel-media-empty"
          />
        ) : (
          <FlatList
            data={rows}
            extraData={viewableRowKeys}
            renderItem={renderRow}
            keyExtractor={keyExtractor}
            viewabilityConfig={VIEWABILITY_CONFIG}
            onViewableItemsChanged={onViewableItemsChanged}
            onEndReached={
              feed.nextCursor !== null && isOnline ? feed.loadMore : undefined
            }
            onEndReachedThreshold={0.4}
            contentContainerStyle={{
              paddingBottom: Math.max(insets.bottom, space.lg) + space.lg,
            }}
            ListHeaderComponent={
              !isOnline ? (
                <View style={styles.offlineBanner} testID="channel-media-offline">
                  <NoticeBlock
                    headline={formatMessage('attachments.mediaList.offlineHeadline')}
                    detail={formatMessage('attachments.mediaList.offlineKeptDetail')}
                    flush
                    testID="channel-media-offline-notice"
                  />
                </View>
              ) : null
            }
            ListFooterComponent={
              feed.loadingMore ? (
                <View style={styles.footerLoading}>
                  <MediaSkeletonGrid
                    cellSize={cellSize}
                    rowCount={1}
                    testID="channel-media-loading-more"
                  />
                </View>
              ) : feed.loadMoreError ? (
                <View style={styles.footerError} testID="channel-media-load-more-error">
                  <Sentence style={styles.footerErrorText}>
                    {formatMessage('attachments.mediaList.loadMoreFailed')}
                  </Sentence>
                  <OutlineButton
                    size="small"
                    label={formatMessage('attachments.mediaList.retry')}
                    onPress={feed.retryLoadMore}
                    testID="channel-media-load-more-retry"
                  />
                </View>
              ) : null
            }
            testID="channel-media-grid"
          />
        )}
      </Screen>

      {viewerIndex !== null && viewerImages.length > 0 ? (
        <AttachmentViewer
          workspaceId={workspaceId}
          channelId={channelId}
          images={viewerImages}
          startIndex={viewerIndex}
          itemMeta={viewerMeta}
          positionFormat="fraction"
          totalCount={feed.total ?? viewerImages.length}
          totalCapped={feed.totalCapped}
          lazy
          onClose={closeViewer}
        />
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    overlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: color.bg,
    },
    stateWrap: {
      flex: 1,
      justifyContent: 'center',
    },
    offlineBanner: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.sm,
      paddingBottom: space.xs,
    },
    dayHeader: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.lg,
      paddingBottom: space.sm,
    },
    dayTitle: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    figure: {
      fontVariant: ['tabular-nums'],
    },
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
    footerLoading: {
      paddingTop: space.xs / 2,
    },
    footerError: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.lg,
      alignItems: 'center',
      gap: space.sm,
    },
    footerErrorText: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
    },
  });
