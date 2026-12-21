import fs from 'node:fs';
import path from 'node:path';
import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {makeDirectory} from '@momo/core/features/workspace/directory';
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
import {resetAttachmentContentForTest} from '../src/features/attachments/content';
import {createBatchSave, type AddPermission, type SaveFile, type SavePorts} from '../src/features/attachments/saveAttachment';
import {resetVideoContentForTest} from '../src/features/attachments/videoContent';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

const WS = '22222222-2222-4222-8222-222222222222'; const CH_A = '33333333-3333-4333-8333-333333333333';
const CH_B = '44444444-4444-4444-8444-444444444444'; const SELF_ID = '11111111-1111-4111-8111-111111111111';
const MIB = 1024 * 1024; const NOW_MS = Date.UTC(2026, 11, 5, 18, 0, 0);
const MEMBER: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '이도현', handle: 'dohyun'};
const DIR = makeDirectory([{...MEMBER, status: 'active', role: 'owner', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember]);
const fsMock = jest.requireMock('expo-file-system') as {
  File: {downloadFileAsync: (u: string, d: unknown, o?: unknown) => Promise<{uri: string; exists: boolean; delete: () => void}>};
  __state: {downloads: Array<{url: string}>; failure: Error | null}; __reset: () => void;
};
const item = (id: string, sizeBytes = 1024, seq = 1): ChannelMediaItem => ({attachment: {id, name: `${id}.jpg`, mime: 'image/jpeg', sizeBytes}, message: {id: `msg-${id}`, seq, authorMemberId: SELF_ID, createdAtMs: NOW_MS - 3600_000}});
const mockFetch = (items: readonly ChannelMediaItem[]) => { globalThis.fetch = jest.fn(async () => ({status: 200, ok: true, text: async () => JSON.stringify({items, nextCursor: null, total: items.length, totalCapped: false})})) as unknown as typeof fetch; };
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
});
