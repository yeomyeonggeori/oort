import fs from 'node:fs';
import path from 'node:path';
import {groupChannelMediaByDay, mergeChannelMediaPages, type ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {
  buildChannelMediaRows, CHANNEL_MEDIA_SELECTION_MAX_BYTES, CHANNEL_MEDIA_SELECTION_MAX_COUNT,
  channelMediaSelectionOrderOf, classifyChannelMediaTile, deselectChannelMediaItem,
  enterChannelMediaSelection, exitChannelMediaSelection, reconcileChannelMediaSelection,
  reorderChannelMediaItems, selectChannelMediaItem, toggleChannelMediaItem,
  type ChannelMediaSelectionScope,
} from '../src/features/attachments/channelMediaModel';
import {canOfferChannelMedia} from '../src/features/attachments/channelMediaSurface';

const WS_A = '22222222-2222-4222-8222-222222222222';
const WS_B = '99999999-9999-4999-8999-999999999999';
const CH_A = '33333333-3333-4333-8333-333333333333';
const CH_B = '44444444-4444-4444-8444-444444444444';
const MIB = 1024 * 1024;
const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const fsMock = jest.requireMock('expo-file-system') as {
  File: {downloadFileAsync: (...args: unknown[]) => Promise<unknown>}; __state: {downloads: Array<{url: string}>}; __reset: () => void;
};
const mediaLibMock = jest.requireMock('expo-media-library/legacy') as {
  getPermissionsAsync: jest.Mock; requestPermissionsAsync: jest.Mock; saveToLibraryAsync: jest.Mock; __reset: () => void;
};
const dayMs = (day: number, hour = 12) => Date.UTC(2026, 11, day, hour, 0, 0);
const item = (id: string, sizeBytes: number, over: {mime?: string; name?: string; seq?: number; createdAtMs?: number} = {}): ChannelMediaItem => ({
  attachment: {id, name: over.name ?? `${id}.jpg`, mime: over.mime ?? 'image/jpeg', sizeBytes},
  message: {id: `msg-${id}`, seq: over.seq ?? 1, authorMemberId: '11111111-1111-4111-8111-111111111111', createdAtMs: over.createdAtMs ?? dayMs(5, 14)},
});
const rowsOf = (items: readonly ChannelMediaItem[], nowMs = dayMs(5, 18)) =>
  buildChannelMediaRows(groupChannelMediaByDay(koFormat, items, nowMs));
const idsOf = (items: readonly ChannelMediaItem[]) => items.map(x => x.attachment.id);

describe('채널 미디어 선택 순서 · 두 가지 상한 · 보안 경계 (#7830)', () => {
  const scope: ChannelMediaSelectionScope = {workspaceId: WS_A, channelId: CH_A, readable: true};
  beforeEach(() => {
    fsMock.__reset();
    mediaLibMock.__reset();
    mediaLibMock.getPermissionsAsync.mockClear();
    mediaLibMock.requestPermissionsAsync.mockClear();
    mediaLibMock.saveToLibraryAsync.mockClear();
  });

  it('AC 1: 30개와 정확히 300MB까지 허용하고 31번째 · 1바이트 초과 · 비정상 크기는 이전 선택 그대로다', () => {
    const manyRows = rowsOf(Array.from({length: 31}, (_, i) => item(`c-${i + 1}`, i === 30 ? 0 : MIB, {seq: 40 - i})));
    let state = enterChannelMediaSelection(scope);
    for (let i = 0; i < CHANNEL_MEDIA_SELECTION_MAX_COUNT; i += 1) {
      const r = selectChannelMediaItem(state, scope, manyRows, `c-${i + 1}`);
      expect(r.rejected).toBeUndefined();
      state = r.state;
    }
    expect([state.items.length, state.totalBytes]).toEqual([30, 30 * MIB]);
    expect(selectChannelMediaItem(state, scope, manyRows, 'c-1')).toEqual({changed: false, state});
    expect(selectChannelMediaItem(state, scope, manyRows, 'c-31')).toEqual({changed: false, rejected: 'count-limit', state});

    const heavyRows = rowsOf([
      item('h-1', 100 * MIB, {seq: 4}), item('h-2', 100 * MIB, {seq: 3}), item('h-3', 100 * MIB, {seq: 2}),
      item('h-plus1', 1, {seq: 1}), item('h-over', CHANNEL_MEDIA_SELECTION_MAX_BYTES + 1, {seq: 0}),
      item('h-bad', -10, {seq: 0}), item('h-nan', Number.NaN, {seq: 0}),
    ]);
    let bState = enterChannelMediaSelection(scope);
    expect(selectChannelMediaItem(bState, scope, heavyRows, 'h-over').rejected).toBe('bytes-limit');
    for (const id of ['h-1', 'h-2', 'h-3']) bState = selectChannelMediaItem(bState, scope, heavyRows, id).state;
    expect(bState.totalBytes).toBe(CHANNEL_MEDIA_SELECTION_MAX_BYTES);
    expect(selectChannelMediaItem(bState, scope, heavyRows, 'h-plus1')).toEqual({changed: false, rejected: 'bytes-limit', state: bState});
    expect(selectChannelMediaItem(bState, scope, heavyRows, 'h-bad').rejected).toBe('invalid-size');
    expect(selectChannelMediaItem(bState, scope, heavyRows, 'h-nan').rejected).toBe('invalid-size');
  });

  it('AC 2: 중복 선택은 멱등, 해제 뒤 차감 · 재선택은 맨 뒤, 날짜 묶음 · 다음 쪽 변경 유지 · 미리보기 불가 포함', () => {
    const page1 = [
      item('p-a', 10 * MIB, {seq: 30, createdAtMs: dayMs(5, 15)}),
      item('p-webm', 20 * MIB, {name: 'clip.webm', mime: 'video/webm', seq: 20, createdAtMs: dayMs(4, 10)}),
      item('p-c', 30 * MIB, {seq: 10, createdAtMs: dayMs(4, 9)}),
    ];
    expect(classifyChannelMediaTile(page1[1].attachment)).toBe('unsupported');
    const rows1 = rowsOf(page1, dayMs(5, 18));
    let state = enterChannelMediaSelection(scope);
    for (const id of ['p-webm', 'p-a', 'p-c']) state = selectChannelMediaItem(state, scope, rows1, id).state;
    const dup = selectChannelMediaItem(state, scope, rows1, 'P-WEBM');
    expect(dup).toEqual({changed: false, state});
    expect([idsOf(dup.state.items), dup.state.totalBytes]).toEqual([['p-webm', 'p-a', 'p-c'], 60 * MIB]);

    const removed = toggleChannelMediaItem(state, scope, rows1, 'p-a');
    expect([idsOf(removed.state.items), removed.state.totalBytes]).toEqual([['p-webm', 'p-c'], 50 * MIB]);
    const readded = toggleChannelMediaItem(removed.state, scope, rows1, 'p-a');
    expect([idsOf(readded.state.items), readded.state.totalBytes, channelMediaSelectionOrderOf(readded.state, 'p-a')])
      .toEqual([['p-webm', 'p-c', 'p-a'], 60 * MIB, 3]);

    const afterDayShift = reconcileChannelMediaSelection(readded.state, scope, rowsOf(page1, dayMs(6, 18)));
    expect(idsOf(afterDayShift.items)).toEqual(['p-webm', 'p-c', 'p-a']);
    const merged = reorderChannelMediaItems(mergeChannelMediaPages([
      {items: page1, nextCursor: 'cur-2', total: 4, totalCapped: false},
      {items: [item('p-page2', 5 * MIB, {seq: 5, createdAtMs: dayMs(3, 8)})], nextCursor: null},
    ]).items);
    const rowsPage2 = rowsOf(merged, dayMs(6, 18));
    const withPage2 = selectChannelMediaItem(reconcileChannelMediaSelection(afterDayShift, scope, rowsPage2), scope, rowsPage2, 'p-page2');
    expect([idsOf(withPage2.state.items), withPage2.state.totalBytes]).toEqual([['p-webm', 'p-c', 'p-a', 'p-page2'], 65 * MIB]);
  });

  it('AC 3: 선택 종료 · 공간 전환 · 읽기 회수 비움, 게스트 · 비공개 · 보관 경계, 다운로드 · 권한 0건', () => {
    const fetchSpy = jest.fn();
    const downloadSpy = jest.spyOn(fsMock.File, 'downloadFileAsync');
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      const allowedRows = rowsOf([item('ok-1', 5 * MIB, {seq: 2}), item('ok-2', 7 * MIB, {seq: 1})]);
      let state = selectChannelMediaItem(enterChannelMediaSelection(scope), scope, allowedRows, 'ok-1').state;
      expect(selectChannelMediaItem(state, scope, allowedRows, 'outside-id')).toEqual({changed: false, rejected: 'not-in-allowed-list', state});
      const exited = exitChannelMediaSelection(state);
      expect(exited).toMatchObject({active: false, items: [], totalBytes: 0});
      expect(selectChannelMediaItem(exited, scope, allowedRows, 'ok-1').rejected).toBe('inactive');

      state = selectChannelMediaItem(enterChannelMediaSelection(scope), scope, allowedRows, 'ok-1').state;
      expect(reconcileChannelMediaSelection(state, {workspaceId: WS_B, channelId: CH_A, readable: true}, allowedRows))
        .toMatchObject({workspaceId: WS_B, active: false, items: [], totalBytes: 0});
      expect(selectChannelMediaItem(state, {workspaceId: WS_A, channelId: CH_B, readable: true}, allowedRows, 'ok-1'))
        .toMatchObject({rejected: 'scope-changed', state: {channelId: CH_B, active: false, items: [], totalBytes: 0}});
      expect(reconcileChannelMediaSelection(state, {...scope, readable: false}, allowedRows))
        .toMatchObject({active: false, items: [], totalBytes: 0});
      const shrunk = reconcileChannelMediaSelection(
        selectChannelMediaItem(state, scope, allowedRows, 'ok-2').state, scope, rowsOf([item('ok-2', 7 * MIB, {seq: 1})]),
      );
      expect([idsOf(shrunk.items), shrunk.totalBytes]).toEqual([['ok-2'], 7 * MIB]);

      expect(enterChannelMediaSelection({workspaceId: WS_A, channelId: CH_A, readable: canOfferChannelMedia({archivedAtMs: dayMs(1)}, true), archived: true}).active).toBe(false);
      expect(selectChannelMediaItem(state, {...scope, archived: true}, allowedRows, 'ok-1'))
        .toMatchObject({rejected: 'not-readable', state: {active: false, items: [], totalBytes: 0}});
      expect(deselectChannelMediaItem(state, {...scope, readable: false}, 'ok-1').rejected).toBe('not-readable');

      expect([fetchSpy.mock.calls.length, downloadSpy.mock.calls.length, fsMock.__state.downloads.length]).toEqual([0, 0, 0]);
      expect([mediaLibMock.getPermissionsAsync.mock.calls.length, mediaLibMock.requestPermissionsAsync.mock.calls.length, mediaLibMock.saveToLibraryAsync.mock.calls.length]).toEqual([0, 0, 0]);
      const src = fs.readFileSync(path.resolve(__dirname, '../src/features/attachments/channelMediaModel.ts'), 'utf8');
      expect(/expo-file-system|expo-media-library|photosNative|saveNative|saveAttachment|\bfetch\s*\(/.test(src)).toBe(false);
    } finally {
      downloadSpy.mockRestore();
      globalThis.fetch = prevFetch;
    }
  });
});
