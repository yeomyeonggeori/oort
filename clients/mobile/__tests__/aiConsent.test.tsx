import React from 'react';
import { installAppClock } from './fixtures/fakeClock';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Member, Message, RosterMember } from '@momo/core/lib/api';
import { createDeferred } from '@momo/core/testkit';
import { consentLine } from '../src/features/aiConsent/consentLine';
import { makeDirectory } from '@momo/core/features/workspace/directory';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import { ConsentProvider, useConsent } from '../src/features/aiConsent/ConsentProvider';
import { ConsentSettings } from '../src/features/aiConsent/ConsentSettings';
import { ConsentNote, ConsentTask } from '../src/features/aiConsent/TeamConsent';
import { Composer } from '../src/features/conversation/Composer';
import {
  listenSendLine,
  restoreSendLine,
  sendLineDeviceOnline,
  sendLineRows,
  stopSendLine,
} from '../src/features/conversation/sendLine';
import { clearAllFailedSends, readStoredSends } from '../src/features/conversation/failedSends';
import { clearAllDrafts } from '../src/features/conversation/drafts';
import { forgetScreenMemory } from '../src/session/accountMemory';
import { recordDeviceOnline } from '../src/features/connection/deviceOnline';
import { useReplyDraft } from '../src/features/conversation/useReplyDraft';
import { useTimeline } from '../src/features/conversation/useTimeline';
import {
  adoptSentAttachments,
  attachmentSurfaceKey,
  resetAttachmentDraftsForTest,
} from '../src/features/attachments/draftStore';
import { __resetSessionStore, sessionPort } from '../src/storage/secureSession';
import { __resetServerBaseCache, setServerBase } from '../src/storage/serverBase';
import type { ChannelRail } from '../src/realtime/channelRail';

const workspaceId = '22222222-2222-4222-8222-222222222222';
const channelId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const id = '11111111-1111-4111-8111-111111111111';
const self: Member = { id, workspaceId, kind: 'human', displayName: '지후', handle: 'jihu' };
const key = 'company:openai';
const agent = {
  id: '00000000-0000-4000-8000-000000000001',
  workspaceId,
  kind: 'agent',
  status: 'active',
  channelIds: [channelId],
  capabilities: [],
  channelCount: 1,
  createdAtMs: 1,
  updatedAtMs: 1,
  displayName: '코메토',
  handle: 'cometto',
  aiConsentTargets: [{ key }],
} as RosterMember;
const directory = makeDirectory([agent]);
const rail = { subscribeChannel: jest.fn(() => () => undefined) } as unknown as ChannelRail;
const text = '  금요일 점검 안내문 써 줘  ';
const sent = {
  id: 'confirmed',
  channelId,
  authorMemberId: id,
  body: text.trim(),
  type: 'text',
  seq: 1,
  hlcTs: 1,
  hlcCount: 0,
  state: 'sent',
  createdAtMs: Date.now(),
} as Message;
const openSettings = jest.fn();
let client: QueryClient;
let mode: 'off' | 'on' | 'asking';
let allowed: boolean | null;
let legacy: boolean;
let failRead: boolean;
let readGate: Promise<void> | undefined;
let requests: string[];
let refuse: boolean | 'empty' | 'words';
let failSave: boolean;
let postGate: Promise<void> | undefined;
let posts: { clientMsgId: string; body: string; attachmentIds?: string[] }[];
let writes: boolean[];
let events: string[];
let unsubscribe: () => void;
function data() {
  return {
    mode,
    onAt: mode === 'asking' ? '2027-01-08T00:00:00Z' : null,
    answeredCount: 3,
    recipients: [
      {
        key,
        label: 'OpenAI',
        companyUnknown: false,
        agents: [{ memberId: agent.id, name: agent.displayName }],
        noticeVersion: 1,
        allowed,
        decidedAt: allowed === null ? null : '2026-12-31T02:00:00Z',
      },
    ],
  };
}

beforeEach(() => {
  installAppClock();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({
    accessToken: 'access',
    refreshToken: 'refresh',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: self,
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  mode = 'on';
  allowed = null;
  legacy = false;
  failRead = false;
  readGate = undefined;
  requests = [];
  refuse = false;
  failSave = false;
  postGate = undefined;
  posts = [];
  writes = [];
  events = [];
  unsubscribe = listenSendLine(event => events.push(event.type));
  recordDeviceOnline(true);
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const response = (status: number, value: unknown) =>
      ({ status, ok: status === 200, text: async () => JSON.stringify(value) } as Response);
    requests.push((init?.method ?? 'GET') + ' ' + url);
    if (url.endsWith('/ai-consents')) {
      if (readGate) await readGate;
      if (failRead) return response(500, {});
      if (legacy) return response(404, { error: { code: 'not_found' } });
      if (init?.method === 'PUT') {
        const next = JSON.parse(String(init.body)).choices[0].allowed;
        writes.push(next);
        if (failSave) return response(500, {});
        allowed = next;
      }
      return response(200, data());
    }
    if (url.endsWith('/roster')) return response(200, { members: [agent] });
    if (init?.method === 'POST' && url.includes('/messages')) {
      posts.push(JSON.parse(String(init.body)));
      if (postGate) await postGate;
      if (refuse === 'words') return response(422, {error: {code: 'message_word_blocked', words: ['월급 도둑']}});
      if (refuse) {
        allowed = null;
        return response(409, { error: { code: 'ai_consent_required', targets: refuse === 'empty' ? [] : [{ key }] } });
      }
      return response(200, sent);
    }
    return response(200, { messages: [] });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  unsubscribe();
  stopSendLine();
  clearAllFailedSends();
  clearAllDrafts();
  recordDeviceOnline(null);
  resetAttachmentDraftsForTest();
  client.clear();
  jest.useRealTimers();
});

function Editor({ channel = false, rootId, early, room = channelId, recipient = agent }: {
  recipient?: RosterMember;
  channel?: boolean;
  rootId?: string;
  early?: boolean;
  room?: string;
}) {
  const timeline = useTimeline(rail, workspaceId, room, id);
  const consent = useConsent();
  if (!early && consent?.q.isLoading) return null;
  return (
    <>
      <Composer
        channelLabel="코메토"
        recipient="person"
        directory={directory}
        dmAgent={channel ? null : recipient}
        attachmentTarget={{ workspaceId, channelId: room, rootId }}
        draftKey={'channel:' + room}
        viewerHumanId={id}
        onSend={(body, options) => {
          if (rootId) void timeline.sendReply(rootId, body, options?.attachments, options);
          else void timeline.send(body, undefined, options?.attachments, undefined, options);
        }}
      />
      <ConsentNote message={sent} isAgent={false} />
      <ConsentTask offline={false} />
    </>
  );
}
const tree = (children: React.ReactNode, role: 'admin' | 'member' = 'member') => (
  <QueryClientProvider client={client}>
    <ConsentProvider workspaceId={workspaceId} id={id} role={role} openSettings={openSettings}>
      {children}
    </ConsentProvider>
  </QueryClientProvider>
);
function mount(children: React.ReactNode = <Editor />, role: 'admin' | 'member' = 'member') {
  render(tree(children, role));
}
async function submit(body = text) {
  fireEvent.changeText(await screen.findByTestId('composer-input'), body);
  fireEvent.press(screen.getByTestId('composer-send'));
}
const allow = () => fireEvent.press(screen.getByTestId('consent-allow'));
const card = () => screen.queryByTestId('consent-card');

it('off 전송의 요청 순서와 수는 허락 기능이 없을 때와 같아요', async () => {
  async function send() {
    await screen.findByTestId('composer-input');
    const start = requests.length;
    const before = posts.length;
    await submit();
    await waitFor(() => expect(posts).toHaveLength(before + 1));
    return requests.slice(start);
  }
  const plain = render(<QueryClientProvider client={client}><Editor /></QueryClientProvider>);
  const baseline = await send();
  expect(baseline).toEqual([expect.stringMatching(/^POST .*messages$/)]);
  plain.unmount();
  mode = 'off';
  mount(<><Editor /><ConsentSettings /><ConsentNote message={{ ...sent, props: { aiConsentOmittedCount: 1 } }} isAgent /></>, 'admin');
  expect(await send()).toEqual(baseline);
  expect(card()).toBeNull();
  for (const name of ['task', 'receipt', 'schedule', 'companies', 'omitted']) {
    expect(screen.queryByTestId('consent-' + name)).toBeNull();
  }
  expect(writes).toEqual([]);
});

it.each(['off', 'on', 'asking', 'pending', 'missing', 'failed'] as const)('사람끼리 쓰는 글은 바로 보내요 (%s)', async phase => {
  if (phase === 'pending') readGate = createDeferred<void>().promise;
  else if (phase === 'missing') legacy = true;
  else if (phase === 'failed') failRead = true;
  else mode = phase;
  const track = jest.spyOn(consentLine, 'track');
  try {
    mount(<Editor channel early={phase === 'pending'} />);
    await screen.findByTestId('composer-input');
    const start = requests.length;
    await submit('사람끼리 쓰는 글');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(requests.slice(start)).toEqual([expect.stringMatching(/^POST .*messages$/)]);
    expect(track).not.toHaveBeenCalled();
    expect(card()).toBeNull();
  } finally {
    track.mockRestore();
  }
});

it.each([false, true])('조회 500이면 평소처럼 보내고 409일 때만 물어요 (%s)', async conflict => {
  failRead = true;
  refuse = conflict;
  mount();
  await screen.findByTestId('composer-input');
  failRead = false;
  await submit();
  await waitFor(() => expect(posts).toHaveLength(1));
  if (conflict) {
    await screen.findByTestId('consent-allow');
    expect(events).not.toContain('failed');
    refuse = false;
    allow();
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual(posts[0]);
  } else {
    expect(card()).toBeNull();
    expect(requests.filter(r => r.endsWith('/ai-consents'))).toHaveLength(1);
  }
});

it('조회 실패 뒤 409면 답글 머리말과 원문을 처음 쓴 대화창으로 돌려줘요', async () => {
  const target = { messageId: 'root', rootId: 'root', authorMemberId: id, mine: true, excerpt: { kind: 'empty' as const } };
  const restored = jest.fn();
  function Reply() {
    const timeline = useTimeline(rail, workspaceId, channelId, id);
    const { replyTarget, restoreReply, cancelReply, sendReply } = useReplyDraft({
      channelId, messages: [sent], myMemberId: id, sendThreadReply: timeline.sendReply,
    });
    React.useEffect(() => restoreReply(target), [restoreReply]);
    if (useConsent()?.q.isLoading) return null;
    return (
      <Composer
        channelLabel="코메토"
        recipient="person"
        directory={directory}
        dmAgent={agent}
        attachmentTarget={{ workspaceId, channelId }}
        viewerHumanId={id}
        replyTarget={replyTarget}
        onCancelReply={cancelReply}
        onRestoreReply={original => { restored(original); restoreReply(original); }}
        onSend={(body, options) => {
          if (!options?.preparedRows) sendReply(body, options);
          else void timeline.sendReply(target.rootId, body, options.attachments, options);
        }}
      />
    );
  }
  failRead = true;
  refuse = true;
  mount(<Reply />);
  await screen.findByTestId('composer-input');
  failRead = false;
  await submit();
  await screen.findByTestId('consent-allow');
  expect(restored).toHaveBeenCalledWith(target);
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(posts[0]).toMatchObject({ rootId: target.rootId });
  expect(posts[0]).not.toHaveProperty('editorDraft');
  refuse = false;
  allow();
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual(posts[0]);
});

it('조회 중 글을 고치면 기다리던 전송을 취소해요', async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  mode = 'off';
  mount(<Editor early />);
  await submit();
  fireEvent.changeText(screen.getByTestId('composer-input'), '수정');
  await act(async () => gate.resolve());
  await act(async () => { jest.advanceTimersByTime(2001); });
  expect(posts).toHaveLength(0);
  expect(screen.getByDisplayValue('수정')).toBeTruthy();
});

it('조회가 2초를 넘기면 한 번만 보내요', async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  mount(<Editor early />);
  await submit();
  expect(screen.getByTestId('composer-send').props.accessibilityState).toMatchObject({ disabled: true, busy: true });
  await act(async () => { jest.advanceTimersByTime(1999); });
  expect(posts).toHaveLength(0);
  await act(async () => { jest.advanceTimersByTime(1); });
  expect(posts).toHaveLength(1);
  await act(async () => gate.resolve());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(posts).toHaveLength(1);
  expect(card()).toBeNull();
});

it('첫 조회가 on이면 그대로 물어요', async () => {
  const gate = createDeferred<void>();
  readGate = gate.promise;
  mount(<Editor early />);
  await submit();
  await act(async () => gate.resolve());
  await screen.findByTestId('consent-allow');
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(posts).toHaveLength(0);
});

it('첫 부탁은 글과 첨부를 두고 취소해요. 허락 뒤 한 번만 보내고 내 기록을 열어요', async () => {
  adoptSentAttachments(attachmentSurfaceKey({ workspaceId, channelId }), [
    { id: 'file-1', name: 'test.txt', mime: 'text/plain', sizeBytes: 12 },
  ]);
  mount();
  await submit();
  expect(card()).toHaveTextContent(/코메토에게 쓴 글은 OpenAI로 보내요./);
  expect(card()).toHaveTextContent(/팀의 답에도 내 글을 써요./);
  expect(posts).toHaveLength(0);
  fireEvent.press(screen.getByText('자세히'));
  expect(card()).toHaveTextContent(/답을 만들려고/);
  fireEvent.press(screen.getByText('취소'));
  expect(card()).toBeNull();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(writes).toEqual([]);
  fireEvent.press(screen.getByTestId('composer-send'));
  allow();
  fireEvent.press(await screen.findByTestId('consent-receipt'));
  expect(openSettings).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([true]);
  expect(posts).toEqual([expect.objectContaining({ body: text.trim(), attachmentIds: ['file-1'] })]);
});

it.each([undefined, 'thread'])('채널과 스레드에서 부르면 한 장만 물어요 %s', async rootId => {
  mount(<Editor channel rootId={rootId} />);
  await submit('@cometto 점검');
  expect(card()).toHaveTextContent(/답에 필요한 대화/);
  expect(posts).toHaveLength(0);
});

it('409는 실패 없이 원문과 같은 열쇠를 돌려줘요', async () => {
  allowed = true;
  refuse = true;
  adoptSentAttachments(attachmentSurfaceKey({ workspaceId, channelId }), [
    { id: 'file-2', name: 'sample.txt', mime: 'text/plain', sizeBytes: 12 },
  ]);
  mount();
  await submit();
  await screen.findByTestId('consent-allow');
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(events).not.toContain('failed');
  expect(events).toContain('dropped');
  refuse = false;
  await waitFor(() => expect(screen.getByTestId('consent-allow')).toBeEnabled());
  allow();
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1].attachmentIds).toEqual(['file-2']);
  expect(posts[1].clientMsgId).toBe(posts[0].clientMsgId);
});

it.each([false, true])('off에서 다시 연결하면 추가 조회 없이 보내고 409일 때만 복원해요 (%s)', async changed => {
  mode = 'off';
  mount();
  await screen.findByTestId('composer-input');
  recordDeviceOnline(false);
  sendLineDeviceOnline(false);
  const start = requests.length;
  await submit();
  expect(posts).toHaveLength(0);
  if (changed) {
    mode = 'on';
    refuse = true;
  }
  recordDeviceOnline(true);
  act(() => sendLineDeviceOnline(true));
  await waitFor(() => expect(posts).toHaveLength(1));
  if (changed) await screen.findByTestId('consent-allow');
  else expect(card()).toBeNull();
  expect(requests.slice(start)).toEqual([
    expect.stringMatching(/^POST .*messages$/),
    ...(changed ? [expect.stringMatching(/^GET .*ai-consents$/)] : []),
  ]);
  expect(events).not.toContain('failed');
});

it('on에서 줄에 둔 사이 허락이 필요해지면 게시하지 않아요', async () => {
  allowed = true;
  mount();
  await screen.findByTestId('composer-input');
  recordDeviceOnline(false);
  sendLineDeviceOnline(false);
  await submit();
  expect(posts).toHaveLength(0);
  expect(screen.getByDisplayValue('')).toBeTruthy();
  mode = 'on';
  allowed = false;
  recordDeviceOnline(true);
  act(() => sendLineDeviceOnline(true));
  await screen.findByTestId('consent-allow');
  expect(events).not.toContain('failed');
  expect(posts).toHaveLength(0);
});

it('설정 저장에 실패하면 스위치가 돌아와요', async () => {
  failSave = true;
  mount(<ConsentSettings />);
  const row = await screen.findByTestId('consent-company-company:openai');
  fireEvent.press(row);
  expect(row.props.accessibilityState).toMatchObject({ checked: true });
  await screen.findByText(/못 바꿨어요/);
  expect(row.props.accessibilityState).toMatchObject({ checked: false });
});

it.each(['member', 'admin'] as const)('시작 날짜와 답한 수는 관리자에게만 보여요 %s', async role => {
  mode = 'asking';
  mount(<ConsentSettings />, role);
  await screen.findByTestId('consent-companies');
  expect(!!screen.queryByTestId('consent-schedule')).toBe(role === 'admin');
  expect(!!screen.queryByText(/답한 사람 3명/)).toBe(role === 'admin');
});

it('적용일 앞당기기를 누르기 전에는 달력이 없고, 누르면 열려요', async () => {
  jest.setSystemTime(new Date('2027-01-01T03:00:00Z'));
  mode = 'asking';
  mount(<ConsentSettings />, 'admin');
  const open = await screen.findByTestId('consent-schedule-open');
  expect(screen.queryByTestId('consent-month')).toBeNull();
  fireEvent.press(open);
  expect(screen.getByTestId('consent-month')).toBeTruthy();
});

it.each([true, false])('처리할 일 한 장에 답하면 사라져요 %s', async answer => {
  mount(<ConsentTask offline={false} />);
  fireEvent.press(await screen.findByText(answer ? '허락하기' : '안 하기'));
  await waitFor(() => expect(screen.queryByTestId('consent-task')).toBeNull());
  expect(writes).toEqual([answer]);
});

it('서버가 준 수만 답 아래에 보여요', async () => {
  mount(
    <>
      <ConsentNote message={sent} isAgent />
      <ConsentNote message={{ ...sent, props: { aiConsentOmittedCount: 1 } }} isAgent />
    </>,
  );
  expect(await screen.findByTestId('consent-omitted')).toHaveTextContent('글 1개는 빼고 봤어요');
});

it('오프라인에서 처음 부른 글은 허락 전 줄에 들어가지 않아요', async () => {
  mount();
  await screen.findByTestId('composer-input');
  recordDeviceOnline(false);
  sendLineDeviceOnline(false);
  await submit();
  expect(card()).toBeTruthy();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  recordDeviceOnline(true);
  act(() => sendLineDeviceOnline(true));
  expect(posts).toHaveLength(0);
  expect(events).toEqual([]);
});

it('첫 조회가 늦게 off로 끝나도 다시 누르지 않고 한 번 보내요', async () => {
  mode = 'off';
  const gate = createDeferred<void>();
  readGate = gate.promise;
  mount(<Editor early />);
  await submit();
  expect(posts).toHaveLength(0);
  expect(card()).toBeNull();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(screen.getByTestId('composer-send')).toBeDisabled();
  await act(async () => gate.resolve());
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(card()).toBeNull();
  expect(screen.getByDisplayValue('')).toBeTruthy();
  expect(requests.filter(r => r.endsWith('/ai-consents'))).toHaveLength(1);
});

it('연결이 끊겨 목적지를 모르면 안내 없이 원래 보내기를 써요', async () => {
  globalThis.fetch = jest.fn().mockRejectedValue(new TypeError());
  const send = jest.fn();
  mount(
    <Composer
      directory={directory}
      channelLabel="코메토"
      recipient="person"
      dmAgent={{ ...agent, id: 'other', aiConsentTargets: undefined } as RosterMember}
      attachmentTarget={{ workspaceId, channelId }}
      onSend={send}
    />,
  );
  await submit();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(card()).toBeNull();
  expect(screen.getByDisplayValue('')).toBeTruthy();
});

it('허락 저장에 실패하면 게시하지 않고 다시 눌러 보낼 수 있어요', async () => {
  failSave = true;
  mount();
  await submit();
  allow();
  await waitFor(() => expect(card()).toHaveTextContent(/못 바꿨어요/));
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(posts).toHaveLength(0);
  failSave = false;
  await waitFor(() => expect(screen.getByTestId('consent-allow')).toBeEnabled());
  allow();
  await waitFor(() => expect(posts).toHaveLength(1));
});

it('기존 허락과 받는 곳이 그대로면 연결이 돌아온 뒤 한 번 보내요', async () => {
  allowed = true;
  mount();
  await screen.findByTestId('composer-input');
  recordDeviceOnline(false);
  sendLineDeviceOnline(false);
  await submit();
  expect(posts).toHaveLength(0);
  recordDeviceOnline(true);
  act(() => sendLineDeviceOnline(true));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(card()).toBeNull();
  expect(writes).toEqual([]);
});

it('옛 서버는 기기에서 한 번만 묻고 회사별 허락은 저장하지 않아요', async () => {
  legacy = true;
  mount();
  await submit();
  expect(card()).toHaveTextContent(/api.example.com/);
  allow();
  await waitFor(() => expect(posts).toHaveLength(1));
  await submit('새 부탁');
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(card()).toBeNull();
  expect(writes).toEqual([]);
});

it('409가 늦게 와도 그 사이 쓴 글을 덮지 않아요', async () => {
  allowed = true;
  refuse = true;
  mount();
  await submit();
  fireEvent.changeText(screen.getByTestId('composer-input'), '새 글');
  await waitFor(() => expect(events).toContain('dropped'));
  expect(screen.getByDisplayValue('새 글')).toBeTruthy();
  fireEvent.changeText(screen.getByTestId('composer-input'), '');
  await screen.findByTestId('consent-allow');
  expect(screen.getByDisplayValue(text)).toBeTruthy();
});

describe('못 보낸 글은 어떤 길에서도 사라지지 않아요', () => {
  const saved = () => readStoredSends(workspaceId, id).map(({ row }) => row.clientMsgId);
  function online(on: boolean) {
    recordDeviceOnline(on);
    act(() => sendLineDeviceOnline(on));
  }
  /** 계정을 옮긴다: 앞 화면이 내려가고 줄이 거둬진다. */
  async function leave() {
    await act(async () => cleanup());
    act(() => forgetScreenMemory());
  }
  /** 허락 읽기를 붙잡거나 실패하게 한다. */
  function spoil(read: string) {
    if (read === '늦어도') readGate = createDeferred<void>().promise;
    else failRead = true;
  }
  /** 연결이 끊긴 사이에 허락된 글 하나를 줄에 둔다. */
  async function queueOne() {
    allowed = true;
    mount();
    await screen.findByTestId('composer-input');
    online(false);
    await submit();
    expect([posts.length, saved().length]).toEqual([0, 1]);
    return saved()[0];
  }

  it.each(['늦어도', '실패해도'])('계정을 오가는 동안 허락 읽기가 %s 글은 바로 한 번 가요', async read => {
    const queued = await queueOne();
    await leave();
    recordDeviceOnline(true);
    spoil(read);
    const start = requests.length;
    await act(async () => restoreSendLine(workspaceId, readStoredSends(workspaceId, id)));
    await act(async () => { jest.advanceTimersByTime(10_000); });
    expect(posts.map(post => post.clientMsgId)).toEqual([queued]);
    expect(requests.slice(start)).toEqual([expect.stringMatching(/^POST .*messages$/)]);
    await waitFor(() => expect(saved()).toEqual([]));
    expect(events).not.toContain('failed');
  });

  it.each(['늦어도', '실패해도'])('연결이 돌아온 뒤 허락 읽기가 %s 2초 안에 한 번 가요', async read => {
    const queued = await queueOne();
    spoil(read);
    online(true);
    // 실패는 곧바로 안다. 2초를 채우는 것은 답이 없을 때뿐이다.
    if (read === '늦어도') await act(async () => { jest.advanceTimersByTime(2_000); });
    await waitFor(() => expect(posts.map(post => post.clientMsgId)).toEqual([queued]));
    await act(async () => { jest.advanceTimersByTime(10_000); });
    await waitFor(() => expect(saved()).toEqual([]));
    expect(posts).toHaveLength(1);
    expect([events.includes('failed'), card()]).toEqual([false, null]);
  });

  it.each(['계정', '대화'])('첫 허락 읽기를 기다리는 사이 옮겨도 누른 글은 한 번 가요 (%s)', async moved => {
    readGate = createDeferred<void>().promise;
    mount(<Editor early />);
    await submit();
    expect(posts).toHaveLength(0);
    if (moved === '계정') await act(async () => cleanup());
    else {
      await act(async () => screen.rerender(tree(<Editor early room="aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa" />)));
      expect(screen.getByTestId('composer-input').props.value).toBe('');
    }
    await waitFor(() => expect(posts).toHaveLength(1));
    await act(async () => { jest.advanceTimersByTime(10_000); });
    expect(posts).toEqual([expect.objectContaining({ body: text.trim() })]);
    expect(requests.filter(line => line.startsWith('POST'))).toEqual([expect.stringContaining(channelId)]);
    await waitFor(() => expect(saved()).toEqual([]));
  });

  it('첫 허락 읽기를 기다리다 떠난 글이 못 갔으면 폰에 남아 있다가 같은 열쇠로 이어 가요', async () => {
    readGate = createDeferred<void>().promise;
    mount(<Editor early />);
    online(false);
    await submit();
    await leave();
    const [queued] = saved();
    expect([posts.length, queued]).toEqual([0, expect.any(String)]);
    recordDeviceOnline(true);
    await act(async () => restoreSendLine(workspaceId, readStoredSends(workspaceId, id)));
    await waitFor(() => expect(posts.map(post => post.clientMsgId)).toEqual([queued]));
  });

  it('되살린 글을 서버가 409로 막으면 입력칸으로 돌아와 같은 열쇠로 가요', async () => {
    const queued = await queueOne();
    await leave();
    recordDeviceOnline(true);
    refuse = true;
    await act(async () => restoreSendLine(workspaceId, readStoredSends(workspaceId, id)));
    await waitFor(() => expect(events).toContain('dropped'));
    mount();
    await screen.findByTestId('consent-allow');
    expect(screen.getByDisplayValue(text.trim())).toBeTruthy();
    expect(saved()).toEqual([]);
    refuse = false;
    await waitFor(() => expect(screen.getByTestId('consent-allow')).toBeEnabled());
    allow();
    await waitFor(() => expect(posts.map(post => post.clientMsgId)).toEqual([queued, queued]));
  });

  it('409로 돌아온 글을 입력칸이 가져가기 전에 계정을 옮겨도 못 보낸 글로 남아요', async () => {
    allowed = true;
    refuse = true;
    mount();
    await submit();
    fireEvent.changeText(screen.getByTestId('composer-input'), '새 글');
    await waitFor(() => expect(events).toContain('dropped'));
    const [first] = posts;
    // 같은 대화를 다시 열어도 입력칸으로 갈 글을 못 보낸 줄로 또 세우지 않는다.
    act(() => restoreSendLine(workspaceId, readStoredSends(workspaceId, id)));
    expect(sendLineRows(workspaceId, channelId, id)).toEqual([]);
    await leave();
    expect(saved()).toEqual([first.clientMsgId]);
    await act(async () => restoreSendLine(workspaceId, readStoredSends(workspaceId, id)));
    expect(sendLineRows(workspaceId, channelId, id)).toEqual([
      expect.objectContaining({ clientMsgId: first.clientMsgId, body: text.trim(), status: 'failed' }),
    ]);
    expect(posts).toHaveLength(1);
  });
});

it.each([true, false])('빈 명부는 허락 없이 보내요 (조회 중 %s)', async pending => {
  if (pending) readGate = createDeferred<void>().promise;
  mount(<Editor early={pending} recipient={{ ...agent, aiConsentTargets: [] }} />);
  await submit();
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(card()).toBeNull();
});

it.each([true, false])('빈 409는 초안을 돌려주고 관리자의 연결 안내를 보여요 (조회 실패 %s)', async failed => {
  failRead = failed;
  refuse = 'empty';
  mount(<Editor channel />);
  await submit();
  expect(await screen.findByText('에이전트 연결은 관리자가 해요.')).toBeTruthy();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(screen.queryByTestId('consent-allow')).toBeNull();
  expect(posts).toHaveLength(1);
});

it.each(['채널', '1:1', '스레드'])('금칙어가 있는 %s 글은 실패 줄 없이 입력칸에 남아요', async where => {
  mode = 'off';
  refuse = 'words';
  const page = <Editor channel={where !== '1:1'} rootId={where === '스레드' ? 'root' : undefined} />;
  const view = render(tree(page));
  const body = '  월급 도둑  ';
  await submit(body);
  await screen.findByText('금칙어가 있어요: 월급 도둑');
  expect(screen.getByTestId('composer-input').props.value).toBe(body);
  expect(events).toContain('dropped');
  expect(events).not.toContain('failed');
  expect(sendLineRows(workspaceId, channelId, id)).toEqual([]);
  expect(posts).toHaveLength(1);
  fireEvent.changeText(screen.getByTestId('composer-input'), '다른 말');
  expect(screen.queryByText('금칙어가 있어요: 월급 도둑')).toBeNull();
  view.rerender(tree(<Editor key="away" channel room="away" />));
  expect(screen.getByTestId('composer-input').props.value).toBe('');
  view.rerender(tree(page));
  expect(screen.getByTestId('composer-input').props.value).toBe('다른 말');
});

it('금칙어 답을 다른 방에서 받아도 돌아왔을 때 다음 글을 덮지 않아요', async () => {
  mode = 'off';
  refuse = 'words';
  const gate = createDeferred<void>();
  postGate = gate.promise;
  const view = render(tree(<Editor channel />));
  await submit('월급 도둑');
  await waitFor(() => expect(posts).toHaveLength(1));
  fireEvent.changeText(screen.getByTestId('composer-input'), '다음 글');
  view.rerender(tree(<Editor channel room="away" />));
  await act(async () => gate.resolve());
  await waitFor(() => expect(events).toContain('dropped'));
  expect(screen.getByTestId('composer-input').props.value).toBe('');
  view.rerender(tree(<Editor channel />));
  expect(screen.getByTestId('composer-input').props.value).toBe('다음 글');
  fireEvent.changeText(screen.getByTestId('composer-input'), '');
  await screen.findByText('금칙어가 있어요: 월급 도둑');
  expect(screen.getByTestId('composer-input').props.value).toBe('월급 도둑');
});
