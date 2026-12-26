import { installCoreHost, resetCoreHost, type SessionPort } from '@momo/core/runtime/host';
import { Directory, File, Paths } from 'expo-file-system';

import {
  cachedAttachmentFile,
  downloadAttachmentFile,
  downloadAttachmentFileFresh,
  fetchToFile,
  forgetAttachmentContent,
  receivingFile,
  resetAttachmentContentForTest,
} from '../src/features/attachments/content';

// 받은 첨부 파일의 기억은 계정 · 로그인 세대마다다(#6244): 같은 폰의 다음 계정은 앞 계정이 받은 파일 · 진행 중 요청을 이어받지 않고
// 자기 세션으로 다시 받는다. 세션 경계(`forgetAttachmentContent`) 전에 떠난 요청의 답은 다음 세대의 기억에 남지 않는다.

const fsMock = jest.requireMock('expo-file-system') as {
  __state: { downloads: { url: string }[] };
  __reset: () => void;
};

let member: { id: string; workspaceId: string } | null = null;
function signInAs(id: string) {
  member = { id, workspaceId: 'ws' };
  const port: SessionPort = {
    getAccessToken: () => (member ? 'at' : null),
    getRefreshToken: () => (member ? 'rt' : null),
    getPersistedSession: () => (member ? ({ refreshToken: 'rt', realtimeWebSocketUrl: '', member } as never) : null),
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({ apiBase: () => 'http://oort.test', absoluteApiBase: () => 'http://oort.test', buildMode: () => 'test', session: port });
}

const attachment = { id: 'att-1', name: '세팅.oort-theme.json', mime: 'application/json', sizeBytes: 10 };

beforeEach(() => {
  fsMock.__reset();
  resetAttachmentContentForTest();
});
afterEach(() => resetCoreHost());

it('받은 첨부 파일은 계정마다 따로 기억하고, 세션 경계 뒤 늦게 온 답은 기억하지 않는다', async () => {
  signInAs('doyun');
  await downloadAttachmentFile('ws', 'ch', attachment);
  await downloadAttachmentFile('ws', 'ch', attachment);
  expect(fsMock.__state.downloads).toHaveLength(1);

  signInAs('seoyeon');
  await downloadAttachmentFile('ws', 'ch', attachment);
  expect(fsMock.__state.downloads).toHaveLength(2);

  // 경계를 지나는 동안 떠 있던 요청: 답은 부른 쪽에만 가고 다음 세대에는 남지 않는다.
  const inFlight = downloadAttachmentFile('ws', 'ch', { ...attachment, id: 'att-2' });
  forgetAttachmentContent();
  await inFlight;
  await downloadAttachmentFile('ws', 'ch', { ...attachment, id: 'att-2' });
  expect(fsMock.__state.downloads).toHaveLength(4);
});

it('세션 경계는 받은 파일을 기기에서도 지운다 — 앞선 실행이 받은 것과 늦게 온 답까지 (#4253)', async () => {
  const received = () => new Directory(Paths.cache, 'oort-attachments').list().map(file => file.uri);
  signInAs('doyun');
  await downloadAttachmentFile('ws', 'ch', attachment);
  new File(Paths.cache, 'oort-attachments', 'from-an-earlier-run').write('x');
  expect(received()).toHaveLength(2);

  let arrive = () => {};
  jest.spyOn(File, 'downloadFileAsync').mockImplementationOnce(async (_url, to) => {
    await new Promise<void>(resolve => { arrive = resolve; });
    (to as File).write('x');
    return to as File;
  });
  const inFlight = downloadAttachmentFile('ws', 'ch', { ...attachment, id: 'att-2' });
  forgetAttachmentContent();
  expect(received()).toEqual([]);
  arrive();
  await inFlight;
  expect(received()).toEqual([]);
});

/** 다음 받기 하나를 붙잡아 둔다. 돌려준 함수가 그 답(또는 실패)을 도착시킨다. */
function holdNextDownload(): (failure?: Error) => void {
  let settle: (failure?: Error) => void = () => {};
  jest.spyOn(File, 'downloadFileAsync').mockImplementationOnce(async (_url, to) => {
    const failure = await new Promise<Error | undefined>(resolve => { settle = resolve; });
    if (failure !== undefined) throw failure;
    (to as File).write('x');
    return to as File;
  });
  return failure => settle(failure);
}

it.each([['늦게 온 답', undefined], ['늦은 실패', new Error('offline')]])(
  '앞 세션의 %s은 다음 세션이 받은 같은 첨부에 닿지 않는다 (#4253)',
  async (_what, failure) => {
    signInAs('doyun');
    const arrive = holdNextDownload();
    const inFlight = downloadAttachmentFile('ws', 'ch', attachment).catch(() => null);
    forgetAttachmentContent();
    signInAs('seoyeon');
    const received = await downloadAttachmentFile('ws', 'ch', attachment);
    arrive(failure);
    await inFlight;
    expect(cachedAttachmentFile('ws', 'ch', attachment.id)?.uri).toBe(received.uri);
    expect(new Directory(Paths.cache, 'oort-attachments').list().map(file => file.uri)).toEqual([received.uri]);
  },
);

it.each([
  ['저장하려고 받는 파일', () => downloadAttachmentFileFresh('ws', 'ch', attachment)],
  ['영상 포스터', () => fetchToFile('https://api.example.com/poster', receivingFile('att-1-poster'))],
])('%s도 세션 경계 뒤에 오면 기기에 남지 않는다 (#4253)', async (_what, download) => {
  signInAs('doyun');
  const arrive = holdNextDownload();
  const inFlight = download();
  forgetAttachmentContent();
  arrive();
  await inFlight;
  expect(new Directory(Paths.cache, 'oort-attachments').list()).toEqual([]);
});
