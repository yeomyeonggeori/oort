import {
  type ChannelMediaDayGroup,
  type ChannelMediaItem,
} from '@momo/core/features/attachments/channelMedia';
import {
  isInAppPlayableVideo,
  showsInlinePreview,
  type MessageAttachment,
} from '@momo/core/features/attachments/model';
import type {LocaleService} from '@momo/core/i18n';
import {TOUCH_TARGET} from '../../design/tokens';

// =============================================================================
// 대화 「사진 · 동영상」 페이지의 순수 계산 모델 (#7678, ADR-0151 증보 11).
//
// 날짜 묶기(`groupChannelMediaByDay`)와 전체 개수 문구(`formatChannelMediaTotal`)는 코어 함수를
// 그대로 쓰므로 이 파일은 날짜 계산을 0줄도 하지 않는다.
// =============================================================================

/** 3열 정사각 격자 열 수(시안 1 P3). */
export const CHANNEL_MEDIA_GRID_COLUMNS = 3;

/** 대화 정보 줄의 최근 미리보기 장 수(요청 1번으로 6장과 개수를 함께 받는다). */
export const CHANNEL_MEDIA_PREVIEW_LIMIT = 6;

export type ChannelMediaTileKind = 'image' | 'video' | 'unsupported';

/**
 * 한 글에 올린 여러 장을 글에 보이던 차례로 되돌린다(시안 11 X12 확정).
 *
 * 서버는 `(message.seq DESC, attachment.id DESC)` 차례로 주므로 한 글 안에서는 뒤에 붙인 첨부가
 * 먼저 온다. 글 사이의 최신순은 지키면서 같은 `message.id`로 연속된 묶음만 뒤집어 1 · 2 · 3 차례로
 * 세운다. 같은 글의 첨부는 시각이 같아 날짜 묶기 결과에도 어긋나지 않는다.
 */
export function reorderChannelMediaItems(
  items: readonly ChannelMediaItem[],
): ChannelMediaItem[] {
  if (items.length <= 1) return [...items];
  const out: ChannelMediaItem[] = [];
  let start = 0;
  while (start < items.length) {
    const msgKey = items[start].message.id.toLowerCase();
    let end = start + 1;
    while (
      end < items.length &&
      items[end].message.id.toLowerCase() === msgKey
    ) {
      end += 1;
    }
    if (end - start === 1) {
      out.push(items[start]);
    } else {
      for (let i = end - 1; i >= start; i -= 1) {
        out.push(items[i]);
      }
    }
    start = end;
  }
  return out;
}

/**
 * 폰 격자와 뷰어가 이 첨부를 어떻게 그릴지 가른다.
 *
 * - `video`: 앱 안에서 바로 재생하는 영상(mp4 · mov · m4v). 포스터와 길이를 그린다.
 * - `image`: 인라인 미리보기를 지원하는 래스터 이미지.
 * - `unsupported`: WebM 등 이 폰이 직접 그리지 못하는 형식. 줄을 버리지 않고 형식 이름 자리 표시 칸으로 세운다.
 */
export function classifyChannelMediaTile(
  attachment: MessageAttachment,
): ChannelMediaTileKind {
  if (isInAppPlayableVideo(attachment)) return 'video';
  if (showsInlinePreview(attachment)) return 'image';
  return 'unsupported';
}

const MIME_FORMAT_NAMES: Readonly<Record<string, string>> = {
  'video/webm': 'WEBM',
  'video/x-matroska': 'MKV',
  'video/ogg': 'OGG',
  'video/x-msvideo': 'AVI',
  'video/mp4': 'MP4',
  'video/quicktime': 'MOV',
  'video/x-m4v': 'M4V',
  'video/3gpp': '3GP',
  'video/mpeg': 'MPEG',
  'image/svg+xml': 'SVG',
  'image/heic': 'HEIC',
  'image/heif': 'HEIF',
  'image/avif': 'AVIF',
  'image/tiff': 'TIFF',
  'image/bmp': 'BMP',
  'image/x-icon': 'ICO',
};

/**
 * 자리 표시 칸에 적을 짧은 형식 이름(예: `video/webm` → `"WEBM"`, 시안 11 X12 확정).
 */
export function mediaFormatLabel(
  attachment: Pick<MessageAttachment, 'mime' | 'name'>,
): string {
  const mime = (attachment.mime ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const mapped = MIME_FORMAT_NAMES[mime];
  if (mapped !== undefined) return mapped;

  const dot = attachment.name.lastIndexOf('.');
  if (dot > 0 && dot < attachment.name.length - 1) {
    const ext = attachment.name.slice(dot + 1).trim();
    if (/^[a-zA-Z0-9]{1,6}$/.test(ext)) {
      return ext.toUpperCase();
    }
  }

  const slash = mime.indexOf('/');
  if (slash >= 0 && slash < mime.length - 1) {
    const subtype = mime
      .slice(slash + 1)
      .replace(/^x-/, '')
      .split('+')[0]
      .trim();
    if (/^[a-z0-9.-]{1,8}$/.test(subtype)) {
      return subtype.toUpperCase();
    }
  }
  return 'MEDIA';
}

/** 3열 정사각 칸 한 변 길이(pt). 어느 폰 폭에서도 터치 최소(44) 이상이고 가로 넘침이 없다. */
export function channelMediaCellSize(viewportWidth: number, cellGap: number): number {
  const raw = Math.floor(
    (viewportWidth - cellGap * (CHANNEL_MEDIA_GRID_COLUMNS - 1)) /
      CHANNEL_MEDIA_GRID_COLUMNS,
  );
  return Math.max(TOUCH_TARGET, raw);
}

/**
 * 첫 그림에서 화면 안에 보이는 격자 줄 수 추정.
 * `onViewableItemsChanged`가 첫 보고를 보내기 전에도 화면 밖 칸이 그림을 미리 요청하지 않게 막는다.
 */
export function channelMediaInitialVisibleRows(
  viewportHeight: number,
  cellSize: number,
  cellGap: number,
): number {
  const headerAndDayHeadroom = 140;
  const usable = Math.max(cellSize, viewportHeight - headerAndDayHeadroom);
  return Math.max(1, Math.ceil(usable / (cellSize + cellGap)));
}

export type ChannelMediaListRow =
  | {
      kind: 'day';
      key: string;
      group: ChannelMediaDayGroup;
    }
  | {
      kind: 'row';
      key: string;
      dayKey: string;
      rowIndex: number;
      items: ChannelMediaItem[];
      /** 평탄한 전체 목록에서 이 줄 첫 칸의 0-기반 순번(뷰어 열기 위치). */
      startIndex: number;
    };

/**
 * 코어 `groupChannelMediaByDay` 결과를 가상화 `FlatList`의 날짜 머리 + 3열 줄 목록으로 펼친다.
 */
export function buildChannelMediaRows(
  groups: readonly ChannelMediaDayGroup[],
): ChannelMediaListRow[] {
  const rows: ChannelMediaListRow[] = [];
  let flatIndex = 0;
  for (const group of groups) {
    rows.push({
      kind: 'day',
      key: `day:${group.dayKey}`,
      group,
    });
    for (let i = 0; i < group.items.length; i += CHANNEL_MEDIA_GRID_COLUMNS) {
      const slice = group.items.slice(i, i + CHANNEL_MEDIA_GRID_COLUMNS);
      const rowIndex = Math.floor(i / CHANNEL_MEDIA_GRID_COLUMNS);
      rows.push({
        kind: 'row',
        key: `row:${group.dayKey}:${rowIndex}`,
        dayKey: group.dayKey,
        rowIndex,
        items: slice,
        startIndex: flatIndex,
      });
      flatIndex += slice.length;
    }
  }
  return rows;
}

/**
 * 대화 정보 줄의 짧은 개수 표기(상한 도달 시 「5,000+」, 아니면 숫자 그대로).
 * 숫자 크기가 아니라 서버가 돌려준 `totalCapped` 불리언으로 분기한다(ADR-0151 증보 11 VD8).
 */
export function formatChannelMediaShortCount(
  formatMessage: LocaleService['formatMessage'],
  total: number | null | undefined,
  totalCapped: boolean | undefined = false,
): string | null {
  if (total === null || total === undefined || !Number.isFinite(total) || total < 0) {
    return null;
  }
  const count = Math.trunc(total);
  return totalCapped === true
    ? formatMessage('attachments.mediaList.countCappedShort', {count})
    : formatMessage('attachments.mediaList.countShort', {count});
}
