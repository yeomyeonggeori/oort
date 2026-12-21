import fs from 'node:fs';
import path from 'node:path';
import type {MessageAttachment} from '@momo/core/features/attachments/model';
import {installCoreHost, resetCoreHost, type SessionPort} from '@momo/core/runtime/host';
import {cachedAttachmentFile, createFreshSaveDownloader, downloadAttachmentFile, resetAttachmentContentForTest} from '../src/features/attachments/content';
import {nativeLibrarySave} from '../src/features/attachments/photosNative';
import {createBatchSave, type AddPermission, type SaveFile, type SavePorts} from '../src/features/attachments/saveAttachment';

const mediaLibrary = jest.requireMock('expo-media-library/legacy') as {
  __state: {addPermission: {status: string}; saved: string[]}; __reset: () => void; requestPermissionsAsync: jest.Mock; saveToLibraryAsync: jest.Mock;
};
const fileSystem = jest.requireMock('expo-file-system') as {__state: {downloads: Array<{url: string}>; failure: Error | null}; __reset: () => void};
const photo = (id: string, mime = 'image/jpeg'): MessageAttachment => ({id, name: `${id}.jpg`, mime, sizeBytes: 4096});
const mockFile = (it: MessageAttachment): SaveFile => ({uri: `file:///cache/${it.id}.jpg`, name: it.name, mime: it.mime});
const mockPorts = (over: Partial<SavePorts> = {}): SavePorts => ({
  getAddPermission: jest.fn(async (): Promise<AddPermission> => 'granted'),
  requestAddPermission: jest.fn(async (): Promise<AddPermission> => 'granted'),
  saveToLibrary: jest.fn(async () => {}), saveToFiles: jest.fn(async () => 'saved' as const), openSettings: jest.fn(), ...over,
});
const nativePorts = (): SavePorts => ({...nativeLibrarySave, saveToFiles: jest.fn(async () => 'saved' as const)});
const installSession = (): void => {
  const member = {id: 'm-self', workspaceId: 'ws-1'};
  const session: SessionPort = {
    getAccessToken: () => 'session-stub', getRefreshToken: () => null,
    getPersistedSession: () => ({refreshToken: '', realtimeWebSocketUrl: '', member} as never),
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
  };
  installCoreHost({apiBase: () => 'http://oort.test', absoluteApiBase: () => 'http://oort.test', buildMode: () => 'test', session});
};

describe('선택 사진 일괄 저장 · 실패 재시도 · 권한/캐시 경계 (#7831)', () => {
  beforeEach(() => { mediaLibrary.__reset(); fileSystem.__reset(); resetAttachmentContentForTest(); jest.clearAllMocks(); });
  afterEach(() => resetCoreHost());

  it('AC 1: 동시 요청 <= 1, 같은 저장 요청 동시·연속 두 번에도 항목별 성공 1회, 중단 뒤 다음 요청 0건', async () => {
    let active = 0; let maxConcurrent = 0; const downloaded: string[] = []; const saved: string[] = [];
    const job = createBatchSave({
      items: [photo('a1'), photo('b2'), photo('c3'), photo('A1')],
      ports: mockPorts({saveToLibrary: jest.fn(async (f: SaveFile) => { saved.push(f.name); })}),
      download: async item => {
        active += 1; maxConcurrent = Math.max(maxConcurrent, active); downloaded.push(item.id);
        await Promise.resolve(); active -= 1; return mockFile(item);
      },
    });
    const first = job.save(); const second = job.save(); const [r1, r2] = await Promise.all([first, second]);
    expect([second === first, r2 === r1, r1.status, r1.succeededCount, r1.failedCount, maxConcurrent]).toEqual([true, true, 'completed', 3, 0, 1]);
    expect([downloaded, saved, (await job.save()).succeededCount, downloaded.length, saved.length]).toEqual([['a1', 'b2', 'c3'], ['a1.jpg', 'b2.jpg', 'c3.jpg'], 3, 3, 3]);

    const preAborted = new AbortController(); preAborted.abort();
    const preDownload = jest.fn(async (it: MessageAttachment) => mockFile(it)); const prePorts = mockPorts();
    const preRes = await createBatchSave({items: [photo('z1')], ports: prePorts, download: preDownload, signal: preAborted.signal}).save();
    expect([preRes.status, preDownload.mock.calls.length, (prePorts.saveToLibrary as jest.Mock).mock.calls.length]).toEqual(['stopped', 0, 0]);

    let releaseSecond!: () => void; const stopOrder: string[] = []; const stopSaved: string[] = [];
    const stopJob = createBatchSave({
      items: [photo('s1'), photo('s2'), photo('s3'), photo('s4')],
      ports: mockPorts({saveToLibrary: jest.fn(async (f: SaveFile) => { stopSaved.push(f.name); })}),
      download: async (item, sig) => {
        stopOrder.push(item.id);
        if (item.id === 's2') { await new Promise<void>(r => { releaseSecond = r; }); expect(sig.aborted).toBe(true); }
        return mockFile(item);
      },
    });
    const running = stopJob.save();
    await new Promise<void>(r => setImmediate(r));
    stopJob.stop(); releaseSecond();
    const stoppedRes = await running;
    expect([stoppedRes.status, stoppedRes.succeededCount, stoppedRes.remainingItems.map(x => x.id), stopOrder, stopSaved])
      .toEqual(['stopped', 1, ['s2', 's3', 's4'], ['s1', 's2'], ['s1.jpg']]);
    await stopJob.save(); await stopJob.retryFailed();
    expect([stopOrder.length, stopSaved.length]).toEqual([2, 1]);
  });

  it('AC 2: 30개 중 3건 실패 → 성공 27·실패 3 반환, 실패 3건만 원래 순서 재시도, 추가 권한 최대 1회 · 읽기 권한 0회', async () => {
    const items = Array.from({length: 30}, (_, i) => photo(`p-${String(i + 1).padStart(2, '0')}`));
    const failOnce = new Set(['p-03', 'p-15']); const downloaded: string[] = [];
    const origSave = mediaLibrary.saveToLibraryAsync.getMockImplementation()!; let failP29Once = true;
    mediaLibrary.saveToLibraryAsync.mockImplementation(async (uri: string) => {
      if (failP29Once && uri.includes('p-29')) { failP29Once = false; throw new Error('disk-busy'); }
      return origSave(uri);
    });
    const job = createBatchSave({
      items, ports: nativePorts(),
      download: async item => {
        downloaded.push(item.id);
        if (failOnce.has(item.id)) { failOnce.delete(item.id); throw new Error('net-transient'); }
        return mockFile(item);
      },
    });
    const first = await job.save();
    expect([first.status, first.succeededCount, first.failedCount, first.failedItems.map(x => x.id)]).toEqual(['completed', 27, 3, ['p-03', 'p-15', 'p-29']]);
    expect(mediaLibrary.requestPermissionsAsync.mock.calls).toEqual([[true]]);

    downloaded.length = 0;
    const retryA = job.retryFailed(); const retryB = job.retryFailed(); const retried = await retryA;
    expect([retryB === retryA, retried.status, retried.succeededCount, retried.failedCount, retried.failedItems]).toEqual([true, 'completed', 30, 0, []]);
    expect([downloaded, mediaLibrary.__state.saved.length]).toEqual([['p-03', 'p-15', 'p-29'], 30]);
    expect(mediaLibrary.requestPermissionsAsync.mock.calls).toEqual([[true]]);
    expect(mediaLibrary.requestPermissionsAsync.mock.calls.filter(c => c[0] !== true)).toHaveLength(0);

    const stickyPorts = mockPorts({getAddPermission: jest.fn(async () => 'undetermined' as const)});
    const stickyRes = await createBatchSave({items: [photo('u1'), photo('u2')], ports: stickyPorts, download: async it => mockFile(it)}).save();
    expect([stickyRes.status, stickyRes.succeededCount, (stickyPorts.requestAddPermission as jest.Mock).mock.calls.length]).toEqual(['denied', 1, 1]);
  });

  it('AC 3: 기기 권한 거절·회수 뒤 쓰기 0건, 비공개 탈퇴·게스트 자격 변경 읽기 거절 캐시 우회 차단, 보관 채널 허용 읽기 유지', async () => {
    installSession();
    mediaLibrary.__state.addPermission = {status: 'denied'};
    const deniedDl = jest.fn(async (it: MessageAttachment) => mockFile(it));
    const deniedRes = await createBatchSave({items: [photo('d1'), photo('d2')], ports: nativePorts(), download: deniedDl}).save();
    expect([deniedRes.status, deniedRes.succeededCount, deniedDl.mock.calls.length, mediaLibrary.__state.saved.length, mediaLibrary.requestPermissionsAsync.mock.calls.length])
      .toEqual(['denied', 0, 0, 0, 0]);

    mediaLibrary.__reset(); mediaLibrary.__state.addPermission = {status: 'granted'};
    const revBeforeDl: string[] = [];
    const revBeforeRes = await createBatchSave({
      items: [photo('b1'), photo('b2'), photo('b3')], ports: nativePorts(),
      download: async item => { revBeforeDl.push(item.id); return mockFile(item); },
      onProgress: ({item}) => { if (item.id === 'b1') mediaLibrary.__state.addPermission = {status: 'denied'}; },
    }).save();
    expect([revBeforeRes.status, revBeforeRes.succeededCount, revBeforeDl, mediaLibrary.__state.saved]).toEqual(['denied', 1, ['b1'], ['file:///cache/b1.jpg']]);

    mediaLibrary.__reset(); mediaLibrary.__state.addPermission = {status: 'granted'};
    const revMidRes = await createBatchSave({
      items: [photo('r1'), photo('r2'), photo('r3')], ports: nativePorts(),
      download: async item => { if (item.id === 'r2') mediaLibrary.__state.addPermission = {status: 'denied'}; return mockFile(item); },
    }).save();
    expect([revMidRes.status, revMidRes.succeededCount, revMidRes.remainingItems.map(x => x.id), mediaLibrary.__state.saved]).toEqual(['denied', 1, ['r2', 'r3'], ['file:///cache/r1.jpg']]);

    mediaLibrary.__reset(); mediaLibrary.__state.addPermission = {status: 'granted'};
    const privPhoto = photo('priv-1'); const guestPhoto = photo('guest-1');
    await downloadAttachmentFile('ws-1', 'ch-private', privPhoto);
    await downloadAttachmentFile('ws-1', 'ch-guest', guestPhoto);
    expect([cachedAttachmentFile('ws-1', 'ch-private', 'priv-1') !== null, cachedAttachmentFile('ws-1', 'ch-guest', 'guest-1') !== null]).toEqual([true, true]);
    const downloadsBefore = fileSystem.__state.downloads.length;

    fileSystem.__state.failure = new Error('HTTP 403 Forbidden');
    const privRes = await createBatchSave({items: [privPhoto], ports: nativePorts(), download: createFreshSaveDownloader('ws-1', 'ch-private')}).save();
    const guestRes = await createBatchSave({items: [guestPhoto], ports: nativePorts(), download: createFreshSaveDownloader('ws-1', 'ch-guest')}).save();
    expect([privRes.succeededCount, privRes.failedCount, guestRes.succeededCount, guestRes.failedCount, fileSystem.__state.downloads.length, mediaLibrary.__state.saved.length])
      .toEqual([0, 1, 0, 1, downloadsBefore + 2, 0]);
    expect([cachedAttachmentFile('ws-1', 'ch-private', 'priv-1'), cachedAttachmentFile('ws-1', 'ch-guest', 'guest-1')]).toEqual([null, null]);

    fileSystem.__state.failure = null;
    const archRes = await createBatchSave({items: [photo('arch-1'), photo('arch-2')], ports: nativePorts(), download: createFreshSaveDownloader('ws-1', 'ch-archived')}).save();
    expect([archRes.status, archRes.succeededCount, archRes.failedCount, mediaLibrary.__state.saved.length]).toEqual(['completed', 2, 0, 2]);
    const saveCode = fs.readFileSync(path.resolve(__dirname, '../src/features/attachments/saveAttachment.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(/expo-media-library|saveToLibraryAsync/.test(saveCode)).toBe(false);
  });
});
