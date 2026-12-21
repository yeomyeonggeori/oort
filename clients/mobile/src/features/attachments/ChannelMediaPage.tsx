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
  AccessibilityInfo,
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
  AVATAR_INITIAL_MAX_SCALE,
  BAR_CONTROL_MAX_SCALE,
  EmptyState,
  ErrorState,
  NoticeBlock,
  OutlineButton,
  PrimaryButton,
  QuietButton,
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
  buildChannelMediaRows, CHANNEL_MEDIA_GRID_COLUMNS, channelMediaCellSize,
  channelMediaInitialVisibleRows, classifyChannelMediaTile, mediaFormatLabel, type ChannelMediaListRow,
  CHANNEL_MEDIA_SELECTION_MAX_COUNT, channelMediaSelectionOrderOf, enterChannelMediaSelection,
  exitChannelMediaSelection, reconcileChannelMediaSelection, toggleChannelMediaItem, type ChannelMediaSelectionState,
} from './channelMediaModel';
import {createFreshSaveDownloader, forgetChannelAttachmentContent, useAttachmentPreview} from './content';
import {createBatchSave, type BatchSaveJob, type BatchSaveResult, type SavePorts} from './saveAttachment';
import {nativeSavePorts} from './saveNative';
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
  archived?: boolean;
  /** 시험 · 하네스용 오프라인 주입. 생략하면 기기 연결 상태(`useOnline`)를 읽는다. */
  online?: boolean;
  savePorts?: SavePorts;
}
type BatchUiState = {phase: 'idle' | 'denied' | 'stopped'} | {phase: 'saving'; done: number; total: number} | {phase: 'done'; count: number} | {phase: 'partial'; succeeded: number; failed: number};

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
  selectionOrder,
  selectionLocked,
  onPress,
}: {
  workspaceId: string;
  channelId: string;
  item: ChannelMediaItem;
  size: number;
  visible: boolean;
  selectionOrder?: number | null;
  selectionLocked?: boolean;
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

  const selecting = selectionOrder !== undefined;
  const selected = typeof selectionOrder === 'number';
  return (
    <Pressable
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
  archived = false,
  online: onlineProp,
  savePorts = nativeSavePorts,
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

  const accessRevoked = feed.accessRevoked;
  const revokeFeed = feed.revoke;
  const readable = !archived && !feed.surfaceDisabled && feed.status !== 'error' && !accessRevoked;
  const scope = useMemo(() => ({workspaceId, channelId, readable, archived}), [workspaceId, channelId, readable, archived]);
  const [selection, setSelection] = useState<ChannelMediaSelectionState>(() => ({workspaceId, channelId, active: false, items: [], totalBytes: 0}));
  const selectionRef = useRef(selection); selectionRef.current = selection;
  const [limitNotice, setLimitNotice] = useState<'count-limit' | 'bytes-limit' | null>(null);
  const [batch, setBatch] = useState<BatchUiState>({phase: 'idle'});
  const jobRef = useRef<BatchSaveJob | null>(null); const savingRef = useRef(false); const genRef = useRef(0); const announcedRevokedRef = useRef(false);
  const stopBatch = useCallback(() => { genRef.current += 1; jobRef.current?.stop(); jobRef.current = null; savingRef.current = false; }, []);
  useEffect(() => () => stopBatch(), [stopBatch]);
  useEffect(() => { stopBatch(); announcedRevokedRef.current = false; setLimitNotice(null); setBatch({phase: 'idle'}); setSelection({workspaceId, channelId, active: false, items: [], totalBytes: 0}); }, [workspaceId, channelId, stopBatch]);
  useEffect(() => {
    if (!accessRevoked) return;
    stopBatch(); forgetChannelAttachmentContent(workspaceId, channelId); setViewerIndex(null); setLimitNotice(null);
    setBatch({phase: 'idle'}); setSelection(p => exitChannelMediaSelection(p));
    if (!announcedRevokedRef.current) { announcedRevokedRef.current = true; AccessibilityInfo.announceForAccessibility(formatMessage('mobile.fileCard.failUnavailable')); }
  }, [accessRevoked, workspaceId, channelId, stopBatch, formatMessage]);
  useEffect(() => {
    if (!readable) { stopBatch(); setLimitNotice(null); setBatch({phase: 'idle'}); }
    const prev = selectionRef.current; const next = reconcileChannelMediaSelection(prev, scope, rows);
    if (next !== prev) {
      setSelection(next);
      if (!savingRef.current && next.items.length < prev.items.length) { jobRef.current = null; setBatch(p => (p.phase === 'partial' ? {phase: 'idle'} : p)); }
    }
  }, [readable, scope, rows, stopBatch]);
  const handleBack = useCallback(() => { stopBatch(); goBack(); }, [stopBatch, goBack]);
  const toggleSelectMode = useCallback((enter: boolean) => {
    if (enter && (!readable || feed.items.length === 0)) return;
    stopBatch(); setLimitNotice(null); setBatch({phase: 'idle'}); setSelection(p => (enter ? enterChannelMediaSelection(scope) : exitChannelMediaSelection(p)));
  }, [readable, feed.items.length, scope, stopBatch]);
  const settleBatch = useCallback((gen: number, r: BatchSaveResult) => {
    if (genRef.current !== gen) return;
    savingRef.current = false;
    const done = (next: BatchUiState, msg: string, clearJob = false, exitSel = false) => {
      if (clearJob) jobRef.current = null;
      if (exitSel) setSelection(p => exitChannelMediaSelection(p));
      setBatch(next); AccessibilityInfo.announceForAccessibility(msg);
    };
    if (r.revoked === true) {
      jobRef.current = null; forgetChannelAttachmentContent(workspaceId, channelId); setViewerIndex(null);
      setSelection(p => exitChannelMediaSelection(p)); setBatch({phase: 'idle'}); revokeFeed();
    } else if (r.status === 'denied') done({phase: 'denied'}, formatMessage('mobile.fileCard.photosDenied'));
    else if (r.status === 'stopped') done({phase: 'stopped'}, formatMessage('attachments.mediaList.saveStopped'), true);
    else if (r.status === 'cancelled') {
      if (r.succeededCount === 0 && r.failedCount === 0) { jobRef.current = null; setBatch({phase: 'idle'}); }
      else done({phase: 'stopped'}, formatMessage('attachments.mediaList.saveStopped'), true);
    } else if (r.failedCount > 0) done({phase: 'partial', succeeded: r.succeededCount, failed: r.failedCount}, formatMessage('attachments.mediaList.savedPartial', {succeeded: r.succeededCount, failed: r.failedCount}));
    else done({phase: 'done', count: r.succeededCount}, formatMessage('attachments.mediaList.savedDone', {count: r.succeededCount}), true, true);
  }, [workspaceId, channelId, revokeFeed, formatMessage]);
  const runBatch = useCallback((retry: boolean) => {
    if (savingRef.current || !readable) return;
    const prev = jobRef.current;
    if (retry ? prev === null : selection.items.length === 0) return;
    savingRef.current = true; setLimitNotice(null);
    const gen = retry ? genRef.current : (genRef.current += 1);
    setBatch({phase: 'saving', done: retry && batch.phase === 'partial' ? batch.succeeded : 0, total: retry && batch.phase === 'partial' ? batch.succeeded + batch.failed : selection.items.length});
    const job = retry ? prev! : (jobRef.current = createBatchSave({
      items: selection.items.map(e => e.attachment), ports: savePorts, download: createFreshSaveDownloader(workspaceId, channelId),
      onProgress: p => { if (genRef.current === gen) setBatch(cur => (cur.phase === 'saving' ? {phase: 'saving', done: Math.min(p.totalCount, cur.done + 1), total: p.totalCount} : {phase: 'saving', done: p.succeededCount + p.failedCount, total: p.totalCount})); },
    }));
    void (retry ? job.retryFailed() : job.save()).then(r => settleBatch(gen, r));
  }, [readable, selection.items, savePorts, workspaceId, channelId, batch, settleBatch]);
  const handleTilePress = useCallback((entry: ChannelMediaItem, flatIndex: number) => {
    if (accessRevoked || feed.surfaceDisabled || feed.status === 'error') return;
    if (!selection.active) { if (batch.phase !== 'idle') setBatch({phase: 'idle'}); setViewerIndex(flatIndex); return; }
    if (!readable || savingRef.current) return;
    const res = toggleChannelMediaItem(selection, scope, rows, entry.attachment.id); setSelection(res.state);
    if (res.rejected === 'count-limit' || res.rejected === 'bytes-limit') {
      setLimitNotice(res.rejected);
      AccessibilityInfo.announceForAccessibility(res.rejected === 'count-limit' ? formatMessage('attachments.mediaList.limitCount', {max: CHANNEL_MEDIA_SELECTION_MAX_COUNT}) : formatMessage('attachments.mediaList.limitBytes'));
    } else { setLimitNotice(null); if (batch.phase !== 'idle') { jobRef.current = null; setBatch({phase: 'idle'}); } }
  }, [accessRevoked, feed.surfaceDisabled, feed.status, readable, selection, scope, rows, batch.phase, formatMessage]);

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

  const listExtraData = useMemo(() => ({viewableRowKeys, selection, saving: batch.phase === 'saving'}), [viewableRowKeys, selection, batch.phase]);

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
              selectionOrder={selection.active ? channelMediaSelectionOrderOf(selection, entry.attachment.id) : undefined}
              selectionLocked={batch.phase === 'saving'}
              onPress={() => handleTilePress(entry, row.startIndex + colIndex)}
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
      selection, batch.phase, handleTilePress,
    ],
  );

  const keyExtractor = useCallback((row: ChannelMediaListRow) => row.key, []);

  const showInitialLoading = feed.status === 'loading' && feed.items.length === 0;
  const showInitialError =
    feed.status === 'error' && feed.items.length === 0 && isOnline;
  const showOfflineEmpty = !isOnline && feed.items.length === 0;
  const showEmpty =
    feed.status === 'ready' && isOnline && feed.items.length === 0;

  const showSelectToggle = readable && feed.items.length > 0;
  const showSelectionBar = !accessRevoked && (selection.active || batch.phase !== 'idle');
  const limitMessage = limitNotice === 'count-limit' ? formatMessage('attachments.mediaList.limitCount', {max: CHANNEL_MEDIA_SELECTION_MAX_COUNT}) : limitNotice === 'bytes-limit' ? formatMessage('attachments.mediaList.limitBytes') : null;
  const barTitle = batch.phase === 'saving' ? formatMessage('attachments.mediaList.savingProgress', {done: batch.done, total: batch.total})
    : batch.phase === 'partial' ? formatMessage('attachments.mediaList.savedPartial', {succeeded: batch.succeeded, failed: batch.failed})
    : batch.phase === 'denied' ? formatMessage('mobile.fileCard.photosDenied')
    : batch.phase === 'done' ? formatMessage('attachments.mediaList.savedDone', {count: batch.count})
    : batch.phase === 'stopped' ? formatMessage('attachments.mediaList.saveStopped')
    : formatMessage('attachments.mediaList.selectedCount', {count: selection.items.length});
  const barTitleTestID = batch.phase === 'saving' ? 'channel-media-save-progress' : batch.phase === 'idle' ? 'channel-media-selected-count' : 'channel-media-save-status';

  return (
    <View
      style={styles.root}
      onAccessibilityEscape={handleBack}
      testID="channel-media-page">
      <Screen>
        <PageHeader
          title={formatMessage('attachments.mediaList.title')}
          subtitle={accessRevoked ? undefined : (headerCount ?? undefined)}
          back={{
            label: formatMessage('attachments.mediaList.back'),
            onPress: handleBack,
            testID: 'channel-media-back',
          }}
          trailing={showSelectToggle ? (
            <QuietButton size="small" flush="end" label={formatMessage(selection.active ? 'mobile.convSearch.cancel' : 'attachments.mediaList.select')} onPress={() => toggleSelectMode(!selection.active)} testID={selection.active ? 'channel-media-cancel' : 'channel-media-select'} />
          ) : undefined}
          titleTestID="channel-media-title"
          subtitleTestID="channel-media-count"
          testID="channel-media-header"
        />

        {accessRevoked ? (
          <View style={styles.stateWrap} testID="channel-media-revoked">
            <NoticeBlock
              headline={formatMessage('mobile.fileCard.failUnavailable')}
              testID="channel-media-revoked-notice"
            />
          </View>
        ) : showInitialLoading ? (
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
            extraData={listExtraData}
            initialNumToRender={12}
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
        {showSelectionBar ? (
          <View style={[styles.selectionBar, {paddingBottom: Math.max(insets.bottom, space.sm)}]} testID="channel-media-selection-bar">
            <View style={styles.selectionCopy} accessibilityLiveRegion="polite">
              <Sentence style={styles.selectionTitle} testID={barTitleTestID}>{barTitle}</Sentence>
              {batch.phase === 'idle' && limitMessage !== null ? <Sentence style={styles.selectionNotice} testID="channel-media-limit-notice">{limitMessage}</Sentence> : null}
            </View>
            {batch.phase === 'saving' ? <OutlineButton size="small" label={formatMessage('attachments.mediaList.stop')} onPress={() => jobRef.current?.stop()} testID="channel-media-stop" />
              : batch.phase === 'partial' ? <PrimaryButton size="small" label={formatMessage('attachments.mediaList.retry')} disabled={!isOnline} onPress={() => runBatch(true)} testID="channel-media-save-retry" />
              : batch.phase === 'denied' ? <PrimaryButton size="small" label={formatMessage('mobile.fileCard.openSettings')} onPress={() => savePorts.openSettings()} testID="channel-media-open-settings" />
              : batch.phase === 'idle' ? <PrimaryButton size="small" label={formatMessage('attachments.mediaList.save')} disabled={selection.items.length === 0 || !isOnline} onPress={() => runBatch(false)} testID="channel-media-save" /> : null}
          </View>
        ) : null}
      </Screen>

      {!accessRevoked && viewerIndex !== null && viewerImages.length > 0 ? (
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
    selectedRing: {...StyleSheet.absoluteFill, borderWidth: 3, borderColor: color.accent},
    orderBadge: {position: 'absolute', top: space.xs, right: space.xs, width: space.xl, height: space.xl, borderRadius: radius.pill, backgroundColor: color.accent, alignItems: 'center', justifyContent: 'center'},
    orderBadgeText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '700', color: color.onAccent, fontVariant: ['tabular-nums']},
    unselectedBadge: {position: 'absolute', top: space.xs, right: space.xs, width: space.xl, height: space.xl, borderRadius: radius.pill, borderWidth: 2, borderColor: VIEWER_STAGE.ink, backgroundColor: VIEWER_GLASS_TONE.fallback},
    selectionBar: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: space.sm, paddingHorizontal: SAFE_GUTTER, paddingTop: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border, backgroundColor: color.surface},
    selectionCopy: {flex: 1, minWidth: 0, gap: space.xs / 2},
    selectionTitle: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text, fontVariant: ['tabular-nums']},
    selectionNotice: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
