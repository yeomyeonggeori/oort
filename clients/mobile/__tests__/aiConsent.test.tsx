import React from 'react';
import { installAppClock } from './fixtures/fakeClock';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Member, Message, RosterMember } from '@momo/core/lib/api';
import { makeDirectory } from '@momo/core/features/workspace/directory';
import { consentsFromWire } from '@momo/core/features/aiConsent/api';
import { consentModel } from '@momo/core/features/aiConsent/model';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import { ConsentProvider, useConsent } from '../src/features/aiConsent/ConsentProvider';
import { ConsentSettings } from '../src/features/aiConsent/ConsentSettings';
import { ConsentNote, ConsentTask, JoinConsent } from '../src/features/aiConsent/TeamConsent';
import { Composer } from '../src/features/conversation/Composer';
import { listenSendLine, sendLineDeviceOnline, stopSendLine } from '../src/features/conversation/sendLine';
import { recordDeviceOnline } from '../src/features/connection/deviceOnline';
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
let refuse: boolean;
let failSave: boolean;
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
  refuse = false;
  failSave = false;
  posts = [];
  writes = [];
  events = [];
  unsubscribe = listenSendLine(event => events.push(event.type));
  recordDeviceOnline(true);
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const response = (status: number, value: unknown) =>
      ({ status, ok: status === 200, text: async () => JSON.stringify(value) } as Response);
    if (url.endsWith('/ai-consents')) {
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
      if (refuse) {
        allowed = null;
        return response(409, { error: { code: 'ai_consent_required', targets: [{ key }] } });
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
  recordDeviceOnline(null);
  resetAttachmentDraftsForTest();
  client.clear();
  jest.useRealTimers();
});

function Editor({ channel = false, rootId }: { channel?: boolean; rootId?: string }) {
  const timeline = useTimeline(rail, workspaceId, channelId, id);
  const consent = useConsent();
  if (!consent?.view) return null;
  return (
    <>
      <Composer
        channelLabel="코메토"
        recipient="person"
        directory={directory}
        dmAgent={channel ? null : agent}
        attachmentTarget={{ workspaceId, channelId, rootId }}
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
function mount(children: React.ReactNode = <Editor />, role: 'admin' | 'member' = 'member') {
  render(
    <QueryClientProvider client={client}>
      <ConsentProvider workspaceId={workspaceId} id={id} role={role} openSettings={openSettings}>
        {children}
      </ConsentProvider>
    </QueryClientProvider>,
  );
}
async function submit(body = text) {
  fireEvent.changeText(await screen.findByTestId('composer-input'), body);
  fireEvent.press(screen.getByTestId('composer-send'));
}
const allow = () => fireEvent.press(screen.getByTestId('consent-allow'));
const card = () => screen.queryByTestId('consent-card');

it('off면 카드 없이 바로 보내요', async () => {
  mode = 'off';
  mount();
  await submit();
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(card()).toBeNull();
  expect(screen.queryByTestId('consent-task')).toBeNull();
  expect(writes).toEqual([]);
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

it.each(['on', 'off'] as const)('줄에 둔 사이 허락이 필요해지면 게시하지 않아요 %s', async initial => {
  mode = initial;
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

it('참여 모형은 처음에 꺼져 있고 본 회사와 고지 판만 넘겨요', async () => {
  const choice = jest.fn();
  function Preview() {
    const consent = useConsent();
    const prompt = consent && consentModel(consentsFromWire(data()), consent.locale, { server: consent.server }).join;
    return prompt ? <JoinConsent prompt={prompt} disabled={false} onChoice={choice} /> : null;
  }
  mount(<Preview />);
  const row = await screen.findByRole('switch');
  expect(row.props.accessibilityState).toMatchObject({ checked: false });
  fireEvent.press(row);
  expect(choice).toHaveBeenCalledWith([{ key, noticeVersion: 1 }], true);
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

it('첫 조회가 늦게 off로 끝나도 안내가 남지 않아요', async () => {
  mode = 'off';
  const read = globalThis.fetch;
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  globalThis.fetch = async (...args) => {
    await pending;
    return read(...args);
  };
  const send = jest.fn();
  mount(
    <Composer
      directory={directory}
      channelLabel="코메토"
      recipient="person"
      dmAgent={agent}
      attachmentTarget={{ workspaceId, channelId }}
      onSend={send}
    />,
  );
  await submit();
  expect(send).not.toHaveBeenCalled();
  expect(card()).toBeNull();
  await act(async () => {
    release();
  });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(card()).toBeNull();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  fireEvent.press(screen.getByTestId('composer-send'));
  expect(send).toHaveBeenCalledTimes(1);
});

it('첫 조회에 실패하고 목적지도 모르면 글을 남기고 안내해요', async () => {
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
  expect(await screen.findByText('받는 곳을 다시 확인해 주세요.')).toBeTruthy();
  expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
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
