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

/** 날짜로 나누지 않은 세 칸 줄(대화 · 채널 정보의 격자, #8126). `startIndex`는 전체 보기를 여는 자리다. */
export function chunkChannelMedia(
  items: readonly ChannelMediaItem[],
): Array<{key: string; items: ChannelMediaItem[]; startIndex: number}> {
  const rows: Array<{key: string; items: ChannelMediaItem[]; startIndex: number}> = [];
  for (let start = 0; start < items.length; start += CHANNEL_MEDIA_GRID_COLUMNS) {
    rows.push({
      key: `media-row-${start / CHANNEL_MEDIA_GRID_COLUMNS}`,
      items: items.slice(start, start + CHANNEL_MEDIA_GRID_COLUMNS),
      startIndex: start,
    });
  }
  return rows;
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

// ---- 선택 순서와 두 가지 상한 계산 (#7830, 시안 1 P3 · ADR-0151 증보 11) ----

/** 한 번에 고를 수 있는 최대 항목 수. */
export const CHANNEL_MEDIA_SELECTION_MAX_COUNT = 30;
/** 한 번에 고를 수 있는 최대 합계 크기(300 MiB, ADR-0151 1024진법 관례). */
export const CHANNEL_MEDIA_SELECTION_MAX_BYTES = 300 * 1024 * 1024;

export interface ChannelMediaSelectionScope {
  workspaceId: string;
  channelId: string;
  /** 현재 이 대화의 목록을 읽고 선택할 수 있는가(읽기 회수 · 표면 꺼짐 · 보관 시 false). */
  readable: boolean;
  archived?: boolean;
}
export type ChannelMediaSelectionRejection =
  | 'inactive' | 'scope-changed' | 'not-readable'
  | 'not-in-allowed-list' | 'invalid-size' | 'count-limit' | 'bytes-limit';
export interface ChannelMediaSelectionState {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly active: boolean;
  readonly items: readonly ChannelMediaItem[];
  readonly totalBytes: number;
}
export interface ChannelMediaSelectionResult {
  readonly state: ChannelMediaSelectionState;
  readonly changed: boolean;
  readonly rejected?: ChannelMediaSelectionRejection;
}

const normKey = (v: string): string => v.trim().toLowerCase();
const isScopeReadable = (s: ChannelMediaSelectionScope): boolean =>
  s.readable && s.archived !== true && normKey(s.workspaceId) !== '' && normKey(s.channelId) !== '';
const sameScope = (a: ChannelMediaSelectionState, b: ChannelMediaSelectionScope): boolean =>
  normKey(a.workspaceId) === normKey(b.workspaceId) && normKey(a.channelId) === normKey(b.channelId);
const validSize = (n: number): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const emptySelection = (scope: Pick<ChannelMediaSelectionScope, 'workspaceId' | 'channelId'>, active = false): ChannelMediaSelectionState =>
  ({workspaceId: scope.workspaceId, channelId: scope.channelId, active, items: [], totalBytes: 0});

function indexRowItems(rows: readonly ChannelMediaListRow[]): Map<string, ChannelMediaItem> {
  const allowed = new Map<string, ChannelMediaItem>();
  for (const row of rows) {
    if (row.kind !== 'row') continue;
    for (const item of row.items) {
      const key = normKey(item.attachment.id);
      if (key !== '' && !allowed.has(key)) allowed.set(key, item);
    }
  }
  return allowed;
}

function reconcileWithAllowed(state: ChannelMediaSelectionState, allowed: ReadonlyMap<string, ChannelMediaItem>): ChannelMediaSelectionState {
  const nextItems: ChannelMediaItem[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let identical = true;
  for (const prev of state.items) {
    const key = normKey(prev.attachment.id);
    const fresh = allowed.get(key);
    if (fresh === undefined || seen.has(key) || !validSize(fresh.attachment.sizeBytes) ||
      nextItems.length >= CHANNEL_MEDIA_SELECTION_MAX_COUNT || totalBytes + fresh.attachment.sizeBytes > CHANNEL_MEDIA_SELECTION_MAX_BYTES) {
      identical = false;
      continue;
    }
    seen.add(key);
    nextItems.push(fresh);
    totalBytes += fresh.attachment.sizeBytes;
    if (fresh !== prev) identical = false;
  }
  return identical && nextItems.length === state.items.length && totalBytes === state.totalBytes ? state : {...state, items: nextItems, totalBytes};
}

function guardScope(state: ChannelMediaSelectionState, scope: ChannelMediaSelectionScope): ChannelMediaSelectionResult | null {
  if (!sameScope(state, scope)) {
    const changed = state.active || state.items.length > 0 || state.workspaceId !== scope.workspaceId || state.channelId !== scope.channelId;
    return {state: emptySelection(scope), changed, rejected: 'scope-changed'};
  }
  if (!isScopeReadable(scope)) {
    const cleared = exitChannelMediaSelection(state);
    return {state: cleared, changed: cleared !== state, rejected: 'not-readable'};
  }
  return state.active ? null : {state, changed: false, rejected: 'inactive'};
}

/** 선택 모드를 연다. 읽기 불가 · 보관 채널에서는 닫힌 빈 상태 그대로다. */
export const enterChannelMediaSelection = (scope: ChannelMediaSelectionScope): ChannelMediaSelectionState =>
  emptySelection(scope, isScopeReadable(scope));
/** 선택 종료 시 선택 항목과 합계를 모두 비운다. */
export const exitChannelMediaSelection = (state: ChannelMediaSelectionState): ChannelMediaSelectionState =>
  !state.active && state.items.length === 0 && state.totalBytes === 0 ? state : emptySelection(state);
/** 공간 전환 · 읽기 회수 시 선택을 비우고, 날짜 묶음 · 다음 쪽 변경 시 고른 순서를 유지한다. */
export function reconcileChannelMediaSelection(
  state: ChannelMediaSelectionState, scope: ChannelMediaSelectionScope, rows: readonly ChannelMediaListRow[],
): ChannelMediaSelectionState {
  if (!sameScope(state, scope)) return emptySelection(scope);
  if (!isScopeReadable(scope)) return exitChannelMediaSelection(state);
  return !state.active || state.items.length === 0 ? state : reconcileWithAllowed(state, indexRowItems(rows));
}

/** 허용된 `buildChannelMediaRows` 항목 하나를 고른 순서 끝에 더한다(중복 선택 멱등). */
export function selectChannelMediaItem(
  state: ChannelMediaSelectionState, scope: ChannelMediaSelectionScope, rows: readonly ChannelMediaListRow[], attachmentId: string,
): ChannelMediaSelectionResult {
  const blocked = guardScope(state, scope);
  if (blocked !== null) return blocked;
  const allowed = indexRowItems(rows);
  const base = state.items.length === 0 ? state : reconcileWithAllowed(state, allowed);
  const key = normKey(attachmentId);
  const target = key === '' ? undefined : allowed.get(key);
  if (target === undefined) return {state: base, changed: base !== state, rejected: 'not-in-allowed-list'};
  if (base.items.some(e => normKey(e.attachment.id) === key)) return {state: base, changed: base !== state};
  const sizeBytes = target.attachment.sizeBytes;
  if (!validSize(sizeBytes)) return {state: base, changed: base !== state, rejected: 'invalid-size'};
  if (base.items.length >= CHANNEL_MEDIA_SELECTION_MAX_COUNT) return {state: base, changed: base !== state, rejected: 'count-limit'};
  const nextTotalBytes = base.totalBytes + sizeBytes;
  if (nextTotalBytes > CHANNEL_MEDIA_SELECTION_MAX_BYTES) return {state: base, changed: base !== state, rejected: 'bytes-limit'};
  return {state: {...base, items: [...base.items, target], totalBytes: nextTotalBytes}, changed: true};
}

/** 선택된 항목 하나를 해제하고 합계에서 그 크기를 뺀다. */
export function deselectChannelMediaItem(
  state: ChannelMediaSelectionState, scope: ChannelMediaSelectionScope, attachmentId: string,
): ChannelMediaSelectionResult {
  const blocked = guardScope(state, scope);
  if (blocked !== null) return blocked;
  const key = normKey(attachmentId);
  const nextItems = state.items.filter(e => normKey(e.attachment.id) !== key);
  if (nextItems.length === state.items.length) return {state, changed: false};
  return {state: {...state, items: nextItems, totalBytes: nextItems.reduce((sum, e) => sum + e.attachment.sizeBytes, 0)}, changed: true};
}

/** 이미 고른 항목이면 해제하고, 아니면 허용 목록 안에서 선택한다. */
export function toggleChannelMediaItem(
  state: ChannelMediaSelectionState, scope: ChannelMediaSelectionScope, rows: readonly ChannelMediaListRow[], attachmentId: string,
): ChannelMediaSelectionResult {
  const blocked = guardScope(state, scope);
  if (blocked !== null) return blocked;
  const key = normKey(attachmentId);
  if (key !== '' && state.items.some(e => normKey(e.attachment.id) === key)) {
    const synced = reconcileChannelMediaSelection(state, scope, rows);
    return synced.items.some(e => normKey(e.attachment.id) === key)
      ? deselectChannelMediaItem(synced, scope, attachmentId)
      : {state: synced, changed: synced !== state, rejected: 'not-in-allowed-list'};
  }
  return selectChannelMediaItem(state, scope, rows, attachmentId);
}

/** 고른 항목의 1-기반 선택 순번을 돌려준다. 선택되지 않았으면 `null`. */
export const channelMediaSelectionOrderOf = (state: ChannelMediaSelectionState, attachmentId: string): number | null => {
  const key = normKey(attachmentId);
  const idx = key === '' ? -1 : state.items.findIndex(e => normKey(e.attachment.id) === key);
  return idx < 0 ? null : idx + 1;
};
