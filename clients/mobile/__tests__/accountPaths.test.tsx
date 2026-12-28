// 자료가 섞이는 길 (#4289, ADR-0227 I-2 · I-3 · I-4 · I-11): 한 계정의 일이 다른 계정의 토큰 · 이름 · 자리로 가지 않는다. 저장소와 토큰은 `accountSlots.test.ts`, 화면과 캐시는
// `accountMove.test.tsx` 에 있고, 여기는 폰이 코어의 요청 층 밖에서 스스로 하는 일이다: 네이티브가 나르는 파일, 푸시, 쓰던 글.
import {authenticate, login, logout} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
import {File} from 'expo-file-system';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {downloadAttachmentFile, resetAttachmentContentForTest} from '../src/features/attachments/content';
import {openVideoSource, PLAYBACK} from '../src/features/attachments/videoContent';
import {__resetMemberAvatarCache, loadMemberAvatar} from '../src/features/conversation/memberAvatarImage';
import {expressionTransport} from '../src/features/expressions/transport';
import {PUSH_KEYCHAIN_SERVICE} from '../src/push/contract';
import {registerDevice, revokeOwnDevice} from '../src/push/devices';
import {clearPushFetchSession, parkedPushFetchToken, publishPushFetchSession} from '../src/push/pushFetchSession';
import {asPushOwner} from '../src/push/pushOwner';
import {addAccount, moveTo} from '../src/session/accountMove';
import {
  accountRows,
  getAuthExpired,
  getCurrentSlot,
  getPersistedSession,
  initSessionStore,
  signOutSlot,
} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {accountServer, emailOf, forgetProcess, keychain, newPhone, person, quiet, type AccountServer} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const A = person(1);
const B = person(2);
const C = person(3);
const CHANNEL = '77777777-0000-4000-8000-777777777777';

jest.mock('../src/push/native', () => ({
  ...jest.requireActual('../src/push/native'),
  keychainAccessGroup: () => 'YWQQFQM38J.app.momo.ios.shared',
}));

const disk = jest.requireMock('expo-file-system') as {
  __state: {downloads: {url: string; options: Carried}[]; uploads: {url: string; options: Carried}[]; uploadStatus: number; failures: Error[]};
  __reset: () => void;
};
type Carried = {headers?: Record<string, string>};

let server: AccountServer;

const add = (who = B) => addAccount(undefined, base => authenticate(emailOf(who), 'pw', undefined, base));
const states = () => accountRows().map(row => `${row.slot} ${row.state}`);
/** 네이티브가 나른 것마다 누구의 토큰이 실렸나. */
const carriedBy = (sent: readonly {options: Carried}[]) => sent.map(({options}) => ownerOf(options.headers));
const ownerOf = (headers: Record<string, string> | undefined) => /access-(\w+)-/.exec(headers?.Authorization ?? '')?.[1] ?? '-';

/** A 가 첫 칸, B 가 둘째 칸. 보고 있는 것은 B 다. */
beforeEach(async () => {
  newPhone();
  disk.__reset();
  __resetMemberAvatarCache();
  resetAttachmentContentForTest();
  server = accountServer([A, B, C]);
  setServerBase(BASE_URL);
  await login(emailOf(A), 'pw');
  await quiet();
  expect(await add()).toMatchObject({ok: true, value: {slot: 2}});
  await quiet();
  server.said.length = 0;
});
afterEach(() => jest.restoreAllMocks());

describe('네이티브가 나르는 파일은 부른 계정의 것이다 (I-2)', () => {
  const picture = new Uint8Array(
    readFileSync(join(__dirname, '../../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize/clean/photo-clean.png')),
  );
  const photo = {uri: 'file:///cache/wave.png', name: 'wave.png', mime: 'image/png'};
  const attachment = {id: 'att-1', name: '자료.pdf', mime: 'application/pdf', sizeBytes: 10};

  /** 첫 내려받기가 떠 있는 동안 A 로 옮겨 가고, 그 뒤에 401 이 온다. */
  function moveThenRefuse(): void {
    jest.spyOn(File, 'downloadFileAsync').mockImplementationOnce(async (...args: unknown[]) => {
      const [url, , options] = args as [string, unknown, Carried];
      disk.__state.downloads.push({url, options});
      expect(await moveTo(1)).toMatchObject({ok: true});
      throw new Error('HTTP 401');
    });
  }
  const downloads = {
    첨부: () => downloadAttachmentFile(B.workspaceId, CHANNEL, attachment),
    '멤버 사진': () => loadMemberAvatar(`/v1/workspaces/${B.workspaceId}/members/${B.id}/avatar/content?v=1`),
    '이모티콘 그림': () =>
      expressionTransport.request({method: 'GET', path: `/v1/workspaces/${B.workspaceId}/expressions/e1/image?size=small&v=1`}),
  };

  it.each(Object.entries(downloads))('%s: 받는 사이 옮겨 가면 제 토큰을 돌려 제 이름으로 다시 받는다', async (_, download) => {
    moveThenRefuse();
    await Promise.resolve(download()).catch(() => null);
    expect(carriedBy(disk.__state.downloads)).toEqual([B.handle, B.handle]);
    expect(server.said).toEqual([`${B.handle} POST /v1/auth/refresh`]);
    expect([getCurrentSlot(), states()]).toEqual([1, ['1 ok', '2 ok']]);
  });

  it.each(Object.entries(downloads))('%s: 새 토큰까지 거절되면 그 칸만 다시 로그인을 묻는다', async (_, download) => {
    moveThenRefuse();
    disk.__state.failures.push(new Error('HTTP 401'));
    await Promise.resolve(download()).catch(() => null);
    expect(carriedBy(disk.__state.downloads)).toEqual([B.handle, B.handle]);
    expect([states(), getAuthExpired()]).toEqual([['1 ok', '2 reauth'], false]);
  });

  it.each(Object.entries(downloads))('%s: 그사이 그 칸에 들어온 다음 사람의 로그인은 끝났다고 하지 않는다', async (_, download) => {
    jest
      .spyOn(File, 'downloadFileAsync')
      .mockRejectedValueOnce(new Error('HTTP 401'))
      .mockImplementationOnce(async () => {
        void logout();
        await login(emailOf(C), 'pw');
        throw new Error('HTTP 401');
      });
    await Promise.resolve(download()).catch(() => null);
    expect([getCurrentSlot(), getPersistedSession()?.member.id, getAuthExpired()]).toEqual([2, C.id, false]);
  });

  it('올리기: 사진을 정리하는 사이 옮겨 가도 누른 계정의 이름으로 가고, 401 뒤에도 그렇다', async () => {
    new File(photo.uri).write(picture);
    jest.spyOn(File.prototype, 'bytes').mockImplementationOnce(async () => {
      expect(await moveTo(1)).toMatchObject({ok: true});
      return picture;
    });
    disk.__state.uploadStatus = 401;
    const path = `/v1/workspaces/${B.workspaceId}/expressions/uploads`;
    expect(await expressionTransport.request({method: 'POST', path, body: {name: 'wave'}, file: photo})).toMatchObject({status: 401});
    expect(getCurrentSlot()).toBe(1);
    expect(carriedBy(disk.__state.uploads)).toEqual([B.handle, B.handle]);
  });

  it('영상: 볼 수 있는지 묻는 사이 옮겨 가도 플레이어에 넘기는 토큰은 물어본 계정의 것이다', async () => {
    server.special = async ({method}) => {
      if (method === 'HEAD') await moveTo(1);
      return undefined;
    };
    const opened = await openVideoSource(B.workspaceId, CHANNEL, attachment);
    expect(getCurrentSlot()).toBe(1);
    expect(ownerOf((opened as {source: Carried}).source.headers)).toBe(B.handle);
  });

  it('영상: 묻는 사이 그 칸에 다음 사람이 들어왔으면 그 사람의 토큰으로 열지 않는다', async () => {
    server.special = async ({method}) => {
      if (method !== 'HEAD') return undefined;
      void logout();
      await login(emailOf(C), 'pw');
      return {status: 200};
    };
    expect(await openVideoSource(B.workspaceId, CHANNEL, attachment)).toEqual({phase: PLAYBACK.FAILED});
  });
});

describe('푸시 (I-11)', () => {
  const registration = {workspaceId: B.workspaceId, deviceId: '44444444-4444-4444-8444-444444444444', apnsToken: 'ab', env: 'sandbox', appBuild: null} as const;

  it('등록하는 사이 옮겨 가면 제 토큰을 돌려 제 이름으로 다시 등록한다', async () => {
    let refused = false;
    server.special = async ({path}) => {
      if (refused || !path.endsWith('/devices')) return undefined;
      refused = true;
      await moveTo(1);
      return {status: 401};
    };
    expect(await registerDevice(registration)).toEqual({kind: 'registered'});
    const door = `POST /v1/workspaces/${B.workspaceId}/devices`;
    expect(server.said).toEqual([`${B.handle} ${door}`, `${B.handle} POST /v1/auth/refresh`, `${B.handle} ${door}`]);
  });

  it('쉬는 계정을 깨우는 사이 그 칸에 다음 사람이 들어왔으면 그 사람의 토큰으로 묻지 않는다', async () => {
    forgetProcess();
    await initSessionStore();
    await quiet();
    const hold = createDeferred<undefined>();
    server.special = ({who, path}) => (who === A.handle && path === '/v1/auth/refresh' ? hold.promise : undefined);
    const asked = asPushOwner({workspaceId: A.workspaceId, memberId: A.id}).post('/v1/auth/push-fetch-token');
    await quiet();
    expect(server.said).toEqual([`${A.handle} POST /v1/auth/refresh`]);
    void signOutSlot(1);
    await quiet();
    expect(await add(C)).toMatchObject({ok: true, value: {slot: 1}});
    hold.resolve(undefined);
    expect(await asked).toBeNull();
    expect(server.said.filter(line => line.includes('push-'))).toEqual([]);
  });

  it('알림 확장의 토큰을 놓는 사이 지웠으면 놓은 것으로 기억하지 않는다: 다음에는 새로 받는다', async () => {
    const hold = createDeferred<void>();
    const write = keychain.setGenericPassword.getMockImplementation()!;
    keychain.setGenericPassword.mockImplementation(async (...args) => {
      if (args[2].service === PUSH_KEYCHAIN_SERVICE) await hold.promise;
      return write(...args);
    });
    const minted = {token: 'fetch-1', expiresAtMs: Date.now() + 1_000, ttlSeconds: 1, workspaceId: A.workspaceId};
    const put = () => publishPushFetchSession({baseUrl: BASE_URL, workspaceId: A.workspaceId, fetchToken: minted.token, minted});
    const putting = put();
    const clearing = clearPushFetchSession();
    hold.resolve();
    await Promise.all([putting, clearing]);
    expect(parkedPushFetchToken()).toBeNull();
    await put();
    expect(parkedPushFetchToken()).toEqual(minted);
  });

  it.each([
    [200, {kind: 'revoked'}],
    [404, {kind: 'gone'}],
    [403, {kind: 'rejected', status: 403}],
  ])('등록을 지우는 것도 그렇다: 돌린 뒤의 답이 %s', async (status, outcome) => {
    let refused = false;
    server.special = async ({method}) => {
      if (method !== 'DELETE') return undefined;
      if (refused) return {status};
      refused = true;
      await moveTo(1);
      return {status: 401};
    };
    expect(await revokeOwnDevice(B.workspaceId, registration.deviceId)).toEqual(outcome);
    const door = `DELETE /v1/workspaces/${B.workspaceId}/devices/${registration.deviceId}`;
    expect(server.said).toEqual([`${B.handle} ${door}`, `${B.handle} POST /v1/auth/refresh`, `${B.handle} ${door}`]);
  });
});
