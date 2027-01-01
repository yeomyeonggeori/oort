// 토큰과 서버 주소를 직접 읽는 자리의 표와 지킴이 (#4289, ADR-0227 D4 · I-1 · I-2). 웹의 `testing/credentialReadSites.test.ts` 와 같은 생각이고, 코어는 그 시험이 본다.
//
// 코어의 요청 함수(`authedRequest` …)를 부르는 일은 코어가 계정을 붙든다. 스스로 나르거나 요청을 만드는 자리는 `session/boundSend.ts` 의 `bindSend` 를 요청을 만드는
// 그 자리에서 한 번 부른다. 새 줄이 빨개지면 먼저 그렇게 할 수 있는지 보고, 토큰을 싣지 않는 읽기일 때만 까닭을 적어 표에 더한다.
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as ts from 'typescript';

const APP = join(__dirname, '..');
const READERS = new Set(['getAccessToken', 'getRefreshToken', 'getPersistedSession', 'apiBase', 'absoluteApiBase']);

type Counts = Record<string, number>;
const KEY = '열쇠나 견주기에 쓴다. 토큰을 싣지 않는다';
const GATE = '로그인이 있는지, 누구인지만 본다';
const SITES: Readonly<Record<string, readonly [Counts, why: string]>> = {
  'src/session/boundSend.ts': [{getAccessToken: 3, getPersistedSession: 1, getRefreshToken: 1}, '묶음 그 자체: 부른 계정의 토큰 · 서버 · 고정을 한 번에 읽고, 다시 읽는 것도 그 계정의 것이다'],
  'src/storage/secureSession.ts': [{apiBase: 5, getAccessToken: 1, getPersistedSession: 3, getRefreshToken: 4}, '저장소: 칸마다의 것을 지금 칸으로 내보이고, 로그인할 때 그 서버를 함께 적는다'],
  'src/storage/serverBase.ts': [{apiBase: 1, getRefreshToken: 1}, '서버 주소: 바꾸기 전에 지금 로그인을 끝낸다'],
  'src/session/accountMove.ts': [{apiBase: 1, getAccessToken: 2}, '옮겨 갈 칸의 토큰이 되살아났는지와, 더할 계정이 같은 서버인지 본다'],
  'src/session/useSession.tsx': [{getAccessToken: 2, getPersistedSession: 3}, GATE],
  'src/push/pushOwner.ts': [{getAccessToken: 4, getPersistedSession: 1}, '알림 계정이 깨어 있는지 본다. 보내는 것은 그 계정의 `bindSend` 다'],
  'src/push/narrowTokenPost.ts': [{apiBase: 1, getAccessToken: 1}, '계정을 말하지 않고 부르면 지금 계정: 토큰과 주소를 한 번에 읽고, 다시 보내지 않는다'],
  'src/push/PushProvider.tsx': [{absoluteApiBase: 2, getAccessToken: 2}, '앱에 로그인이 서 있는지 본다. 주소는 알림 확장과 잠금 화면에 토큰과 함께 놓는다: 모든 계정이 한 서버다'],
  'src/push/presentation.ts': [{absoluteApiBase: 3}, KEY],
  'src/push/queuedReplies.ts': [{getPersistedSession: 1}, GATE],
  'src/realtime/RealtimeProvider.tsx': [{getPersistedSession: 2}, '실시간 연결의 주소와 내 멤버 id. 토큰은 코어의 요청 함수로 받는다'],
  'src/features/conversation/Avatar.tsx': [{apiBase: 1}, '로그인 없이 받는 그림의 주소. 토큰을 싣지 않는다'],
  'src/features/conversation/appsTail.ts': [{absoluteApiBase: 1}, '사람이 브라우저로 여는 웹 앱의 주소. 토큰을 싣지 않는다'],
  'src/features/aiConsent/ConsentProvider.tsx': [{absoluteApiBase: 2}, '기기에 둔 허락의 열쇠(서버 · 공간 · 사람)와 화면에 적는 주소. 토큰을 싣지 않는다'],
  'src/features/attachments/draftStore.ts': [{getPersistedSession: 1}, GATE],
  'src/features/conversation/drafts.ts': [{getPersistedSession: 1}, GATE],
  'src/features/conversation/memberAvatarImage.ts': [{apiBase: 1}, KEY],
  'src/features/conversation/sendLine.ts': [{getPersistedSession: 1}, GATE],
  'src/features/conversation/useMentionRenotify.ts': [{apiBase: 1}, KEY],
  'src/features/home/WorkspaceLogoSlot.tsx': [{apiBase: 1}, '서버를 골랐는지만 본다. 그림은 `bindSend` 로 받는다'],
  'src/features/inbox/useMailbox.ts': [{apiBase: 1}, KEY],
  'src/features/sidebar/useChannelRowActions.ts': [{apiBase: 1}, '사람에게 주는 채널 링크. 토큰을 싣지 않는다'],
  'App.tsx': [{getPersistedSession: 1}, GATE],
};

function sources(rel: string): string[] {
  return readdirSync(join(APP, rel), {withFileTypes: true}).flatMap(entry => {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(path) && !/\.(?:test|d)\.tsx?$/.test(path) ? [path] : [];
  });
}

function readsIn(code: string): Counts {
  const counts: Counts = {};
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      if (READERS.has(name)) counts[name] = (counts[name] ?? 0) + 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('t.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return counts;
}

it('토큰과 주소를 직접 읽는 자리는 표와 꼭 같다', () => {
  const found = ['App.tsx', ...sources('src')]
    .map(path => [path, readsIn(readFileSync(join(APP, path), 'utf8'))] as const)
    .filter(([, counts]) => Object.keys(counts).length > 0);
  expect(Object.fromEntries(found)).toEqual(Object.fromEntries(Object.entries(SITES).map(([path, [counts]]) => [path, counts])));
});

it('찾는 눈: 부르는 것만 세고, 물건을 거쳐 부르는 것도 센다', () => {
  expect(readsIn('const read = getAccessToken; getAccessToken(); coreSession().getAccessToken(); host?.apiBase();')).toEqual({getAccessToken: 2, apiBase: 1});
});
