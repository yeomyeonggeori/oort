import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import React from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {VIDEO_ICON_SIZE, VIDEO_ICONS} from '../../design/icons';
import {GroupCard, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {
  ds2Radius,
  font,
  PRESSED_OPACITY,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {
  CHANNEL_MEDIA_PREVIEW_LIMIT,
  classifyChannelMediaTile,
  formatChannelMediaShortCount,
  mediaFormatLabel,
} from './channelMediaModel';
import {useAttachmentPreview} from './content';
import {useChannelMediaPreview} from './useChannelMedia';
import {useAttachmentPoster} from './videoContent';
import {VIEWER_GLASS_TONE, VIEWER_STAGE} from './viewerDesign';

// =============================================================================
// 대화 정보 페이지의 「사진 · 동영상」 줄 (#7678, 시안 1 P3 · 시안 11 X12).
//
// 목록 요청 **1번**(`limit: 6`)으로 최근 6장과 개수(`total` · `totalCapped`)를 함께 얻는다.
// 상한에 닿으면 개수는 「5,000+」로 서고, 줄이나 › 또는 미리보기 칸을 누르면 같은 페이지가 열린다.
// =============================================================================

function PreviewThumb({
  workspaceId,
  channelId,
  item,
}: {
  workspaceId: string;
  channelId: string;
  item: ChannelMediaItem;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const kind = classifyChannelMediaTile(item.attachment);
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    item.attachment,
    kind === 'image',
  );
  const posterUri = useAttachmentPoster(
    workspaceId,
    channelId,
    item.attachment,
    kind === 'video',
  );
  const uri =
    kind === 'video'
      ? posterUri
      : kind === 'image' && preview.status === 'ready'
        ? preview.uri
        : null;

  return (
    <View
      style={styles.thumb}
      testID={`conversation-info-media-thumb-${item.attachment.id}`}>
      {uri !== null ? (
        <Image
          source={{uri}}
          resizeMode="cover"
          style={styles.thumbImage}
          testID="conversation-info-media-thumb-image"
        />
      ) : kind === 'unsupported' ? (
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          style={styles.thumbFormat}
          testID="conversation-info-media-thumb-format">
          {mediaFormatLabel(item.attachment)}
        </Text>
      ) : null}
      {kind === 'video' ? (
        <View
          pointerEvents="none"
          style={styles.thumbVideoBadge}
          testID="conversation-info-media-thumb-video">
          <Image source={VIDEO_ICONS.video} style={styles.thumbVideoGlyph} />
        </View>
      ) : null}
    </View>
  );
}

export function ChannelMediaPreviewRow({
  workspaceId,
  channelId,
  onOpen,
}: {
  workspaceId: string;
  channelId: string;
  onOpen: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const preview = useChannelMediaPreview({
    workspaceId,
    channelId,
    enabled: true,
  });
  const countText = formatChannelMediaShortCount(
    formatMessage,
    preview.total,
    preview.totalCapped,
  );
  const title = formatMessage('attachments.mediaList.title');
  const hint = formatMessage('chat.info.mediaHint');
  const stripLabel = countText !== null ? `${title}, ${countText}` : title;
  const emptySlots = Math.max(
    0,
    CHANNEL_MEDIA_PREVIEW_LIMIT - preview.items.length,
  );

  return (
    <GroupCard testID="conversation-info-media">
      <View>
        <ListRow
          title={title}
          value={countText ?? undefined}
          accessory="chevron"
          accessibilityHint={hint}
          onPress={onOpen}
          testID="conversation-info-media-row"
        />
        {preview.items.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={stripLabel}
            accessibilityHint={hint}
            onPress={onOpen}
            style={({pressed}) => [styles.strip, pressed && styles.pressed]}
            testID="conversation-info-media-strip">
            {preview.items.map(item => (
              <PreviewThumb
                key={item.attachment.id}
                workspaceId={workspaceId}
                channelId={channelId}
                item={item}
              />
            ))}
            {Array.from({length: emptySlots}, (_, index) => (
              <View key={`empty-${index}`} style={styles.thumbSpacer} />
            ))}
          </Pressable>
        ) : null}
      </View>
    </GroupCard>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    strip: {
      flexDirection: 'row',
      gap: space.xs,
      paddingHorizontal: space.lg,
      paddingBottom: space.md,
      minHeight: TOUCH_TARGET,
    },
    pressed: {
      opacity: PRESSED_OPACITY,
    },
    thumb: {
      flex: 1,
      aspectRatio: 1,
      borderRadius: ds2Radius.badge,
      overflow: 'hidden',
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    thumbSpacer: {
      flex: 1,
      aspectRatio: 1,
    },
    thumbImage: {
      width: '100%',
      height: '100%',
    },
    thumbFormat: {
      fontSize: font.meta,
      fontWeight: '600',
      color: color.textMuted,
    },
    thumbVideoBadge: {
      position: 'absolute',
      right: space.xs / 2,
      bottom: space.xs / 2,
      paddingHorizontal: space.xs / 2,
      paddingVertical: space.xs / 2,
      borderRadius: ds2Radius.badge,
      backgroundColor: VIEWER_GLASS_TONE.fallback,
    },
    thumbVideoGlyph: {
      width: VIDEO_ICON_SIZE.video / 1.5,
      height: VIDEO_ICON_SIZE.video / 1.5,
      tintColor: VIEWER_STAGE.ink,
    },
  });
