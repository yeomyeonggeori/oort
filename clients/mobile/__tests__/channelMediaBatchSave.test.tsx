import fs from 'node:fs';
import path from 'node:path';
import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {NetworkError} from '@momo/core/lib/http';
import type {Member, RosterMember} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {FixedScheme} from '../src/design/theme';
import {TOUCH_TARGET} from '../src/design/tokens';
import {ChannelMediaPage} from '../src/features/attachments/ChannelMediaPage';
import {CHANNEL_MEDIA_GRID_COLUMNS, channelMediaCellSize} from '../src/features/attachments/channelMediaModel';
import {resetChannelMediaSurfaceStore} from '../src/features/attachments/channelMediaSurface';
import {cachedAttachmentFile, createFreshSaveDownloader, resetAttachmentContentForTest} from '../src/features/attachments/content';
import {createBatchSave, isAccessRevokedError, type AddPermission, type SaveFile, type SavePorts} from '../src/features/attachments/saveAttachment';
import {resetVideoContentForTest} from '../src/features/attachments/videoContent';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

const WS = '22222222-2222-4222-8222-222222222222'; const CH_A = '33333333-3333-4333-8333-333333333333';
const CH_B = '44444444-4444-4444-8444-444444444444'; const SELF_ID = '11111111-1111-4111-8111-111111111111';
const MIB = 1024 * 1024; const NOW_MS = Date.UTC(2026, 11, 5, 18, 0, 0);
const MEMBER: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '합성 사용자', handle: 'member-1'};
const DIR = makeDirectory([{...MEMBER, status: 'active', role: 'owner', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember]);
const fsMock = jest.requireMock('expo-file-system') as {
  File: {downloadFileAsync: (u: string, d: unknown, o?: unknown) => Promise<{uri: string; exists: boolean; delete: () => void}>};
  __state: {downloads: Array<{url: string}>; failure: Error | null}; __reset: () => void;
};
const item = (id: string, sizeBytes = 1024, seq = 1, mime = 'image/jpeg'): ChannelMediaItem => ({
  attachment: {id, name: `${id}.${mime === 'video/webm' ? 'webm' : 'jpg'}`, mime, sizeBytes},
  message: {id: `msg-${id}`, seq, authorMemberId: SELF_ID, createdAtMs: NOW_MS - 3600_000},
});
const mockFetch = (items: readonly ChannelMediaItem[], nextCursor: string | null = null) => {
  const fn = jest.fn(async () => ({status: 200, ok: true, text: async () => JSON.stringify({items, nextCursor, total: items.length, totalCapped: false})}));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
};
const makePorts = (init: AddPermission = 'undetermined', req: AddPermission = 'granted') => {
  let perm = init; const saved: SaveFile[] = []; const openSettings = jest.fn();
  const requestAddPermission = jest.fn(async (): Promise<AddPermission> => { perm = req; return req; });
  return {ports: {getAddPermission: jest.fn(async () => perm), requestAddPermission, saveToLibrary: jest.fn(async f => { saved.push(f); }), saveToFiles: jest.fn(async () => 'saved' as const), openSettings} as SavePorts, saved, requestAddPermission, openSettings};
};
const mount = (over: Partial<React.ComponentProps<typeof ChannelMediaPage>> = {}, scheme: 'light' | 'dark' = 'light') =>
  render(<FixedScheme scheme={scheme}><ChannelMediaPage workspaceId={WS} channelId={CH_A} directory={DIR} nowMs={NOW_MS} online={true} onClose={jest.fn()} {...over} /></FixedScheme>);
beforeEach(async () => {
  await setReduceMotion(true); resetAttachmentContentForTest(); resetVideoContentForTest(); resetChannelMediaSurfaceStore();
  __resetSessionStore(); __resetServerBaseCache(); fsMock.__reset(); setServerBase('https://api.example.com');
  sessionPort.applyLogin({accessToken: 'sess-a', refreshToken: 'sess-r', realtimeWebSocketUrl: 'wss://api.example.com/ws', member: MEMBER});
});
afterEach(() => { cleanup(); releaseReduceMotion(); jest.restoreAllMocks(); });

describe('채널 미디어 선택 · 일괄 저장 · 보안 경계 (#7901)', () => {
  it('AC 1: 선택 · N개 선택 · 30개/300MB 경계 · 3열 · 누르는 자리 44 이상', async () => {
    mockFetch(Array.from({length: 31}, (_, i) => item(`p-${i + 1}`, MIB, 40 - i)));
    const v1 = mount({savePorts: makePorts('granted').ports}); await screen.findByTestId('channel-media-tile-p-31');
    expect([CHANNEL_MEDIA_GRID_COLUMNS, channelMediaCellSize(320, 2) >= TOUCH_TARGET]).toEqual([3, true]);
    fireEvent.press(screen.getByTestId('channel-media-select'));
    expect(screen.getByTestId('channel-media-selected-count')).toHaveTextContent('0개 선택');
    expect(screen.getByTestId('channel-media-save').props.accessibilityState).toMatchObject({disabled: true});
    for (let i = 1; i <= 30; i += 1) fireEvent.press(screen.getByTestId(`channel-media-tile-p-${i}`));
    expect([screen.getByTestId('channel-media-order-p-1').props.children, screen.getByTestId('channel-media-tile-p-1').props.accessibilityState]).toEqual([1, {selected: true, disabled: false}]);
    fireEvent.press(screen.getByTestId('channel-media-tile-p-31'));
    expect(screen.getByTestId('channel-media-selected-count')).toHaveTextContent('30개 선택');
    expect(screen.getByTestId('channel-media-limit-notice')).toHaveTextContent(/30개/);
    v1.unmount();

    mockFetch([item('b1', 100 * MIB, 4), item('b2', 100 * MIB, 3), item('b3', 100 * MIB, 2), item('b4', 1, 1)]);
    mount({savePorts: makePorts('granted').ports}); await screen.findByTestId('channel-media-tile-b4');
    fireEvent.press(screen.getByTestId('channel-media-select'));
    for (const id of ['b1', 'b2', 'b3', 'b4']) fireEvent.press(screen.getByTestId(`channel-media-tile-${id}`));
    expect(screen.getByTestId('channel-media-selected-count')).toHaveTextContent('3개 선택');
    expect(screen.getByTestId('channel-media-limit-notice')).toHaveTextContent(/300MB/);
  });

  it('AC 2: 저장 두 번 누름 단일 작업 · 추가 권한 1회 · 30개 중 실패 3개만 재시도 · 권한 거절', async () => {
    mockFetch(Array.from({length: 30}, (_, i) => item(`s-${i + 1}`, MIB, 40 - i)));
    const p = makePorts('undetermined', 'granted'); const failOnce = new Set(['s-3', 's-15', 's-29']);
    const origDl = fsMock.File.downloadFileAsync.bind(fsMock.File); const batchDls: string[] = [];
    jest.spyOn(fsMock.File, 'downloadFileAsync').mockImplementation(async (u, d, o) => {
      const m = /\/attachments\/(s-\d+)\/content/.exec(u);
      if (m && p.requestAddPermission.mock.calls.length > 0) batchDls.push(m[1]);
      if (m && p.requestAddPermission.mock.calls.length > 0 && failOnce.has(m[1])) { failOnce.delete(m[1]); throw new Error('transient'); }
      return origDl(u, d, o);
    });
    const v1 = mount({savePorts: p.ports}); await screen.findByTestId('channel-media-tile-s-30');
    fireEvent.press(screen.getByTestId('channel-media-select'));
    for (let i = 1; i <= 30; i += 1) fireEvent.press(screen.getByTestId(`channel-media-tile-s-${i}`));
    const saveBtn = screen.getByTestId('channel-media-save'); act(() => { fireEvent.press(saveBtn); fireEvent.press(saveBtn); });
    expect(screen.getByTestId('channel-media-stop')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('27개 저장 · 3개 실패'));
    expect([p.requestAddPermission.mock.calls.length, p.saved.length]).toEqual([1, 27]);
    batchDls.length = 0; fireEvent.press(screen.getByTestId('channel-media-save-retry'));
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('30개 저장했어요'));
    expect([batchDls, p.requestAddPermission.mock.calls.length, p.saved.length]).toEqual([['s-3', 's-15', 's-29'], 1, 30]);
    v1.unmount();

    const denied = makePorts('denied', 'denied'); mockFetch([item('d1', MIB, 2)]); mount({savePorts: denied.ports});
    await screen.findByTestId('channel-media-tile-d1'); fireEvent.press(screen.getByTestId('channel-media-select')); fireEvent.press(screen.getByTestId('channel-media-tile-d1'));
    const before = fsMock.__state.downloads.length; fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('사진 접근이 꺼져 있어요'));
    expect([fsMock.__state.downloads.length - before, denied.saved.length]).toEqual([0, 0]);
    fireEvent.press(screen.getByTestId('channel-media-open-settings')); expect(denied.openSettings).toHaveBeenCalledTimes(1);
  });

  it('AC 3: 멈추기·화면 이탈·열람 회수 뒤 요청 0건 · 보관 입구 숨김 · 다른 채널 미전이', async () => {
    const revDl = jest.fn(async (it: {id: string}) => { if (it.id === 'r1') throw new Error('HTTP 403 Forbidden'); return {uri: `file:///${it.id}`, name: `${it.id}.jpg`, mime: 'image/jpeg'}; });
    const revRes = await createBatchSave({items: [item('r1').attachment, item('r2').attachment, item('r3').attachment], ports: makePorts('granted').ports, download: revDl}).save();
    expect([revRes.status, revRes.revoked, revRes.failedCount, revDl.mock.calls.length]).toEqual(['stopped', true, 1, 1]);

    let gate!: () => void; const seen: string[] = []; const origDl = fsMock.File.downloadFileAsync.bind(fsMock.File);
    jest.spyOn(fsMock.File, 'downloadFileAsync').mockImplementation(async (u, d, o) => {
      const m = /\/attachments\/(k\d)\/content/.exec(u);
      if (m) { seen.push(m[1]); if (m[1] === 'k1') await new Promise<void>(r => { gate = r; }); }
      return origDl(u, d, o);
    });
    mockFetch([item('k1', MIB, 3), item('k2', MIB, 2), item('k3', MIB, 1)]);
    const vStop = mount({savePorts: makePorts('granted').ports}); await screen.findByTestId('channel-media-tile-k3');
    await waitFor(() => expect(seen).toContain('k1')); await act(async () => { gate(); }); await waitFor(() => expect(seen).toContain('k3'));
    seen.length = 0; fireEvent.press(screen.getByTestId('channel-media-select'));
    for (const id of ['k1', 'k2', 'k3']) fireEvent.press(screen.getByTestId(`channel-media-tile-${id}`));
    fireEvent.press(screen.getByTestId('channel-media-save')); await waitFor(() => expect(seen).toContain('k1'));
    fireEvent.press(screen.getByTestId('channel-media-stop')); await act(async () => { gate(); });
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('저장을 멈췄어요'));
    expect(seen).toEqual(['k1']); vStop.unmount();

    seen.length = 0; const vLeave = mount({savePorts: makePorts('granted').ports}); await screen.findByTestId('channel-media-tile-k3');
    seen.length = 0; fireEvent.press(screen.getByTestId('channel-media-select'));
    for (const id of ['k1', 'k2', 'k3']) fireEvent.press(screen.getByTestId(`channel-media-tile-${id}`));
    fireEvent.press(screen.getByTestId('channel-media-save')); await waitFor(() => expect(seen).toContain('k1'));
    vLeave.unmount(); await act(async () => { gate(); }); expect(seen).toEqual(['k1']);

    jest.restoreAllMocks(); mockFetch([item('c1', MIB, 2)]);
    const vArch = mount({archived: true, savePorts: makePorts('granted').ports}); await screen.findByTestId('channel-media-tile-c1');
    expect(screen.queryByTestId('channel-media-select')).toBeNull();
    vArch.rerender(<FixedScheme scheme="light"><ChannelMediaPage workspaceId={WS} channelId={CH_A} directory={DIR} nowMs={NOW_MS} online={true} archived={false} savePorts={makePorts('granted').ports} onClose={jest.fn()} /></FixedScheme>);
    fireEvent.press(screen.getByTestId('channel-media-select')); fireEvent.press(screen.getByTestId('channel-media-tile-c1'));
    expect(screen.getByTestId('channel-media-selected-count')).toHaveTextContent('1개 선택');
    vArch.rerender(<FixedScheme scheme="light"><ChannelMediaPage workspaceId={WS} channelId={CH_B} directory={DIR} nowMs={NOW_MS} online={true} archived={false} savePorts={makePorts('granted').ports} onClose={jest.fn()} /></FixedScheme>);
    await screen.findByTestId('channel-media-tile-c1'); expect(screen.queryByTestId('channel-media-selection-bar')).toBeNull();
  });

  it('AC 4: 일곱 언어 사전 키 완비 · 밝게/어둡게 · 잘림 방지 · 낭독 순서', async () => {
    const keys = ['select', 'selectedCount', 'save', 'stop', 'savingProgress', 'savedDone', 'savedPartial', 'saveStopped', 'limitCount', 'limitBytes', 'tileOrder'].map(k => `attachments.mediaList.${k}`);
    for (const loc of ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const) {
      const cat = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../packages/momo-core/src/i18n/catalogs', loc, 'attachments.json'), 'utf8')) as Record<string, string>;
      for (const k of keys) expect([loc, k, typeof cat[k] === 'string' && cat[k].trim().length > 0]).toEqual([loc, k, true]);
    }
    mockFetch([item('d-1', MIB, 1)]); const vDark = mount({savePorts: makePorts('granted').ports}, 'dark');
    await screen.findByTestId('channel-media-tile-d-1'); fireEvent.press(screen.getByTestId('channel-media-select'));
    expect((StyleSheet.flatten(screen.getByTestId('channel-media-selection-bar').props.style) as Record<string, unknown>).flexWrap).toBe('wrap');
    expect(screen.getAllByTestId(/^channel-media-(header|grid|selection-bar)$/).map(n => n.props.testID)).toEqual(['channel-media-header', 'channel-media-grid', 'channel-media-selection-bar']);
    vDark.unmount();
  });

  it('H1: 저장 중 403·401 회수와 loadMore 403 뒤 격자·개수·뷰어·캐시를 닫고 추가 요청·보관함 쓰기 0건 + 일시 오류 양성 대조', async () => {
    // 1) 마운트된 ChannelMediaPage에서 일괄 저장 중 403 회수
    const fetch403 = mockFetch([item('r1', MIB, 3), item('r2', MIB, 2), item('r3', MIB, 1)], 'cur-next');
    const ports403 = makePorts('granted');
    let failSave403 = false;
    const origDl = fsMock.File.downloadFileAsync.bind(fsMock.File);
    const saveAttempts403: string[] = [];
    jest.spyOn(fsMock.File, 'downloadFileAsync').mockImplementation(async (u, d, o) => {
      const m = /\/attachments\/(r\d)\/content/.exec(u);
      if (m && failSave403) {
        saveAttempts403.push(m[1]);
        if (m[1] === 'r1') throw new Error('HTTP 403 Forbidden');
      }
      return origDl(u, d, o);
    });
    const v403 = mount({savePorts: ports403.ports});
    await screen.findByTestId('channel-media-tile-r3');
    await waitFor(() => expect(cachedAttachmentFile(WS, CH_A, 'r2')).not.toBeNull());
    const fetchCallsBefore403 = fetch403.mock.calls.length;
    fireEvent.press(screen.getByTestId('channel-media-select'));
    for (const id of ['r1', 'r2', 'r3']) fireEvent.press(screen.getByTestId(`channel-media-tile-${id}`));
    failSave403 = true;
    fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(screen.getByTestId('channel-media-revoked')).toBeTruthy());
    expect(screen.getByTestId('channel-media-revoked-notice')).toHaveTextContent('파일을 찾을 수 없거나 볼 권한이 없어요');
    expect(screen.queryByTestId('channel-media-grid')).toBeNull();
    expect(screen.queryByTestId('channel-media-count')).toBeNull();
    expect(screen.queryByTestId('channel-media-select')).toBeNull();
    expect(screen.queryByTestId('channel-media-selection-bar')).toBeNull();
    expect(screen.queryByTestId('attachment-viewer')).toBeNull();
    expect([
      cachedAttachmentFile(WS, CH_A, 'r1'),
      cachedAttachmentFile(WS, CH_A, 'r2'),
      cachedAttachmentFile(WS, CH_A, 'r3'),
    ]).toEqual([null, null, null]);
    expect([saveAttempts403, ports403.saved.length, fetch403.mock.calls.length - fetchCallsBefore403]).toEqual([['r1'], 0, 0]);
    v403.unmount();

    // 2) 마운트된 ChannelMediaPage에서 일괄 저장 중 401 회수 (refresh 없음)
    jest.restoreAllMocks(); resetAttachmentContentForTest(); fsMock.__reset();
    sessionPort.applyLogin({accessToken: 'sess-a', refreshToken: '', realtimeWebSocketUrl: 'wss://api.example.com/ws', member: MEMBER});
    const fetch401 = mockFetch([item('u1', MIB, 2), item('u2', MIB, 1)]);
    const ports401 = makePorts('granted');
    let failSave401 = false;
    const saveAttempts401: string[] = [];
    jest.spyOn(fsMock.File, 'downloadFileAsync').mockImplementation(async (u, d, o) => {
      const m = /\/attachments\/(u\d)\/content/.exec(u);
      if (m && failSave401) {
        saveAttempts401.push(m[1]);
        if (m[1] === 'u1') throw new Error('HTTP 401 Unauthorized');
      }
      return origDl(u, d, o);
    });
    const v401 = mount({savePorts: ports401.ports});
    await screen.findByTestId('channel-media-tile-u2');
    await waitFor(() => expect(cachedAttachmentFile(WS, CH_A, 'u2')).not.toBeNull());
    const fetchCallsBefore401 = fetch401.mock.calls.length;
    fireEvent.press(screen.getByTestId('channel-media-select'));
    for (const id of ['u1', 'u2']) fireEvent.press(screen.getByTestId(`channel-media-tile-${id}`));
    failSave401 = true;
    fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(screen.getByTestId('channel-media-revoked')).toBeTruthy());
    expect(screen.queryByTestId('channel-media-grid')).toBeNull();
    expect(screen.queryByTestId('channel-media-count')).toBeNull();
    expect(cachedAttachmentFile(WS, CH_A, 'u2')).toBeNull();
    expect([saveAttempts401, ports401.saved.length, fetch401.mock.calls.length - fetchCallsBefore401]).toEqual([['u1'], 0, 0]);
    v401.unmount();

    // 3) loadMore 중 403 회수 -> 열린 뷰어·격자·개수·캐시 모두 닫고 추가 요청 0건
    jest.restoreAllMocks(); resetAttachmentContentForTest(); fsMock.__reset();
    sessionPort.applyLogin({accessToken: 'sess-a', refreshToken: 'sess-r', realtimeWebSocketUrl: 'wss://api.example.com/ws', member: MEMBER});
    const fetchLoadMore403 = jest.fn(async (url: string) => {
      if (url.includes('cursor=cur-2')) {
        return {status: 403, ok: false, text: async () => JSON.stringify({error: {message: 'forbidden'}})};
      }
      return {status: 200, ok: true, text: async () => JSON.stringify({items: [item('m1', MIB, 2), item('m2', MIB, 1)], nextCursor: 'cur-2', total: 4, totalCapped: false})};
    });
    globalThis.fetch = fetchLoadMore403 as unknown as typeof fetch;
    const vLm = mount({savePorts: makePorts('granted').ports});
    const grid = await screen.findByTestId('channel-media-grid');
    await waitFor(() => expect(cachedAttachmentFile(WS, CH_A, 'm1')).not.toBeNull());
    fireEvent.press(screen.getByTestId('channel-media-tile-m1'));
    await screen.findByTestId('attachment-viewer');
    const dlCountBeforeLm403 = fsMock.__state.downloads.length;
    await act(async () => { grid.props.onEndReached?.(); });
    await waitFor(() => expect(screen.getByTestId('channel-media-revoked')).toBeTruthy());
    expect(screen.queryByTestId('attachment-viewer')).toBeNull();
    expect(screen.queryByTestId('channel-media-grid')).toBeNull();
    expect(screen.queryByTestId('channel-media-count')).toBeNull();
    expect(screen.queryByTestId('channel-media-select')).toBeNull();
    expect(cachedAttachmentFile(WS, CH_A, 'm1')).toBeNull();
    expect([fetchLoadMore403.mock.calls.length, fsMock.__state.downloads.length - dlCountBeforeLm403]).toEqual([2, 0]);
    vLm.unmount();

    // 4) 양성 대조: NetworkError · status 4031 등 일반 일시 오류는 회수로 오인하지 않고 재시도 가능
    jest.restoreAllMocks(); resetAttachmentContentForTest(); fsMock.__reset();
    expect(isAccessRevokedError(new Error('status 4031'))).toBe(false);
    let failLmOnce = true;
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('cursor=cur-retry')) {
        if (failLmOnce) { failLmOnce = false; throw new NetworkError('unreachable', 15000); }
        return {status: 200, ok: true, text: async () => JSON.stringify({items: [item('n2', MIB, 1)], nextCursor: null})};
      }
      return {status: 200, ok: true, text: async () => JSON.stringify({items: [item('n1', MIB, 2)], nextCursor: 'cur-retry', total: 2, totalCapped: false})};
    }) as unknown as typeof fetch;
    let failSaveNetOnce = true;
    const portsPos = makePorts('granted');
    jest.spyOn(fsMock.File, 'downloadFileAsync').mockImplementation(async (u, d, o) => {
      if (u.includes('/attachments/n1/content') && portsPos.ports.getAddPermission && failSaveNetOnce && (portsPos.ports.getAddPermission as jest.Mock).mock.calls.length > 0) {
        failSaveNetOnce = false;
        throw new NetworkError('unreachable', 15000);
      }
      return origDl(u, d, o);
    });
    const vPos = mount({savePorts: portsPos.ports});
    const posGrid = await screen.findByTestId('channel-media-grid');
    await act(async () => { posGrid.props.onEndReached?.(); });
    await screen.findByTestId('channel-media-load-more-retry');
    expect(screen.queryByTestId('channel-media-revoked')).toBeNull();
    fireEvent.press(screen.getByTestId('channel-media-load-more-retry'));
    await screen.findByTestId('channel-media-tile-n2');
    fireEvent.press(screen.getByTestId('channel-media-select'));
    fireEvent.press(screen.getByTestId('channel-media-tile-n1'));
    fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('0개 저장 · 1개 실패'));
    expect(screen.queryByTestId('channel-media-revoked')).toBeNull();
    expect(screen.getByTestId('channel-media-grid')).toBeTruthy();
    // 오프라인 전환 시 partial 재시도 단추도 비활성(L2)
    vPos.rerender(<FixedScheme scheme="light"><ChannelMediaPage workspaceId={WS} channelId={CH_A} directory={DIR} nowMs={NOW_MS} online={false} savePorts={portsPos.ports} onClose={jest.fn()} /></FixedScheme>);
    expect(screen.getByTestId('channel-media-save-retry').props.accessibilityState).toMatchObject({disabled: true});
    vPos.rerender(<FixedScheme scheme="light"><ChannelMediaPage workspaceId={WS} channelId={CH_A} directory={DIR} nowMs={NOW_MS} online={true} savePorts={portsPos.ports} onClose={jest.fn()} /></FixedScheme>);
    fireEvent.press(screen.getByTestId('channel-media-save-retry'));
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('1개 저장했어요'));
    expect(portsPos.saved).toHaveLength(1);
    vPos.unmount();
  });

  it('M1 · M2: 중단 경쟁 창(401 회전 직후·권한 재확인 직후) 요청/쓰기 0건 · 파일 앱(WebM) 취소 시 완료 오표시 방지', async () => {
    // M1-a: 401 토큰 회전 대기 중 stop() -> 회전 뒤 streamToFile 2차 요청 0건
    let resolveRefresh!: () => void;
    globalThis.fetch = jest.fn((url: string) => {
      if (url.includes('/auth/refresh')) {
        return new Promise(resolve => {
          resolveRefresh = () => resolve({
            status: 200, ok: true,
            text: async () => JSON.stringify({accessToken: 'sess-a2', refreshToken: 'sess-r2'}),
          });
        });
      }
      return Promise.resolve({status: 200, ok: true, text: async () => '{}'});
    }) as unknown as typeof fetch;
    const dlSpy = jest.spyOn(fsMock.File, 'downloadFileAsync').mockRejectedValueOnce(new Error('HTTP 401 Unauthorized'));
    const portsRot = makePorts('granted');
    const rotJob = createBatchSave({
      items: [item('rot1').attachment],
      ports: portsRot.ports,
      download: createFreshSaveDownloader(WS, CH_A),
    });
    const rotPromise = rotJob.save();
    await waitFor(() => expect(resolveRefresh).toBeDefined());
    rotJob.stop();
    resolveRefresh();
    const rotRes = await rotPromise;
    expect([rotRes.status, dlSpy.mock.calls.length, portsRot.saved.length]).toEqual(['stopped', 1, 0]);
    jest.restoreAllMocks();

    // M1-b: batchPorts.saveToLibrary 안의 getAddPermission 대기 중 stop() -> saveToLibrary 쓰기 0건
    let permCalls = 0;
    let releasePerm!: (v: AddPermission) => void;
    const saveToLibrarySpy = jest.fn(async () => {});
    const racePorts: SavePorts = {
      getAddPermission: jest.fn(() => {
        permCalls += 1;
        if (permCalls === 1) return Promise.resolve('granted');
        return new Promise<AddPermission>(r => { releasePerm = r; });
      }),
      requestAddPermission: jest.fn(async () => 'granted'),
      saveToLibrary: saveToLibrarySpy,
      saveToFiles: jest.fn(async () => 'saved' as const),
      openSettings: jest.fn(),
    };
    const raceJob = createBatchSave({
      items: [item('perm1').attachment],
      ports: racePorts,
      download: async it => ({uri: `file:///${it.id}`, name: it.name, mime: it.mime}),
    });
    const racePromise = raceJob.save();
    await waitFor(() => expect(releasePerm).toBeDefined());
    raceJob.stop();
    releasePerm('granted');
    const raceRes = await racePromise;
    expect([raceRes.status, saveToLibrarySpy.mock.calls.length]).toEqual(['stopped', 0]);

    // M2: 파일 앱 저장(WebM) 취소 시 「0개 저장했어요」 오표시·선택 해제 없음
    mockFetch([item('w1', MIB, 2, 'video/webm'), item('j1', MIB, 1)]);
    const cancelPorts = makePorts('granted');
    cancelPorts.ports.saveToFiles = jest.fn(async () => 'cancelled' as const);
    const vCancel = mount({savePorts: cancelPorts.ports});
    await screen.findByTestId('channel-media-tile-w1');
    fireEvent.press(screen.getByTestId('channel-media-select'));
    fireEvent.press(screen.getByTestId('channel-media-tile-w1'));
    fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(cancelPorts.ports.saveToFiles).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('channel-media-save')).toBeTruthy());
    expect(screen.queryByTestId('channel-media-save-status')).toBeNull();
    expect(screen.getByTestId('channel-media-selected-count')).toHaveTextContent('1개 선택');
    expect(screen.getByTestId('channel-media-cancel')).toBeTruthy();

    // 일부(JPG) 저장 후 WebM 취소 시 완료 오표시 없이 멈춤 유지 · 선택 유지
    fireEvent.press(screen.getByTestId('channel-media-cancel'));
    fireEvent.press(screen.getByTestId('channel-media-select'));
    fireEvent.press(screen.getByTestId('channel-media-tile-j1'));
    fireEvent.press(screen.getByTestId('channel-media-tile-w1'));
    fireEvent.press(screen.getByTestId('channel-media-save'));
    await waitFor(() => expect(screen.getByTestId('channel-media-save-status')).toHaveTextContent('저장을 멈췄어요'));
    expect(screen.getByTestId('channel-media-cancel')).toBeTruthy();
    expect(cancelPorts.saved).toHaveLength(1);
    vCancel.unmount();
  });
});
