import { installCoreHost, resetCoreHost, type SessionPort } from '@momo/core/runtime/host';

import { downloadAttachmentFile, forgetAttachmentContent, resetAttachmentContentForTest } from '../src/features/attachments/content';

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
