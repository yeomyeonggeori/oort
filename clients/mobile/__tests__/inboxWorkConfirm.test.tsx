import {workItemQueryKeys} from '@momo/core/features/workItems/api';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {FlatList, Keyboard, View} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 인박스의 「내 확인 차례」 (#8202). 서버가 「할 일 1」이라고 하는데 인박스가 비어 있다고 말하던 자리다. 가짜는 `fetch`의 답뿐이다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const NOW = 1_700_000_000_000;
const SELF: Member = {id: ME, workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};
const turn = (number: number, stepId: string, title = '배너 글자 크기') => ({
  number, title, projectId: 'p-1', projectName: '랜딩', stageName: '확인', stepId, requestedAt: new Date(NOW - 60_000 * number).toISOString(),
});

/** 확인 앞에 넘긴 쪽지. `steps: null`이면 읽기가 실패한다. */
const NOTE = {done: '세 크기를 넣어 봤어요', caution: '아이폰 작은 화면은 못 봤어요', left: '어두운 화면 확인'};
interface World {steps?: null | {id?: string; note?: Record<string, string>; outcome?: string}; turns: ReturnType<typeof turn>[] | null; refuse?: {status: number; code: string}; posts: {path: string; body: Record<string, unknown>}[]}
const json = (status: number, body: unknown): Response =>
  ({status, ok: status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;

function installFetch(world: World) {
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const {pathname} = new URL(String(url));
    if (pathname.endsWith('/confirm')) {
      const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      world.posts.push({path: pathname, body});
      const settled = world.refuse === undefined || world.refuse.status === 409;
      if (settled) world.turns = (world.turns ?? []).filter(row => row.stepId !== body.stepId);
      return world.refuse ? json(world.refuse.status, {error: {code: world.refuse.code, message: 'x'}}) : json(200, {});
    }
    if (pathname.endsWith('/steps')) {
      if (world.steps === null) return json(500, {error: {code: 'internal', message: 'x'}});
      const number = Number(pathname.split('/').at(-2));
      return json(200, {
        steps: [
          {id: world.steps?.id ?? world.turns?.find(row => row.number === number)?.stepId ?? 'gone', seq: 2, stageId: 'b', stageName: '확인', actor: 'person', outcome: 'open', agentReport: false, note: {}},
          {id: 'before', seq: 1, stageId: 'a', stageName: '만들기', actor: 'agent', outcome: world.steps?.outcome ?? 'handed_on', agentReport: true, note: world.steps?.note ?? NOTE},
        ],
        needs: [], stageChoices: [], skippedStageIds: [],
      });
    }
    if (pathname.endsWith('/inbox')) {
      return json(200, {items: [], nextCursor: null, unreadCount: 0, ...(world.turns?.length ? {workConfirmationsPending: world.turns} : {})});
    }
    if (pathname.includes('/approvals')) return json(200, {approvals: []});
    if (pathname.includes('/roster')) return json(200, {members: [{...SELF, status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}]});
    if (pathname.includes('/read-state')) return json(200, {read_states: []});
    if (pathname.includes('/channels')) return json(200, {channels: []});
    return json(404, {error: {code: 'not_found', message: 'x'}});
  }) as unknown as typeof fetch;
}

let client: QueryClient;
async function openInbox(world: World) {
  installFetch(world);
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(<QueryClientProvider client={client}><AppShell member={SELF} /></QueryClientProvider>);
  await waitFor(() => expect(screen.getByTestId('tab-inbox')).toBeTruthy(), {timeout: 10_000});
  fireEvent.press(screen.getByTestId('tab-inbox'));
}
/** 근거를 다 읽어 답할 수 있게 됐다. */
const ready = (id: string) => waitFor(() => expect(screen.getByTestId(`work-confirm-approve-${id}`)).toBeTruthy(), {timeout: 10_000});
const row = (id: string) => screen.queryByTestId(`work-confirm-row-${id}`);

jest.setTimeout(30_000);
beforeEach(() => {
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({accessToken: 'a', refreshToken: 'r', realtimeWebSocketUrl: 'wss://api.example.com/c', member: SELF});
});
afterEach(() => {
  cleanup();
  client.clear();
  jest.restoreAllMocks();
});

describe('인박스의 「내 확인 차례」 (#8202)', () => {
  it('업무가 처리할 일에 서고 탭의 수와 같으며, 비어 있다고 말하지 않는다', async () => {
    await openInbox({turns: [turn(1, 's-1'), turn(2, 's-2', '받기 단추')], posts: []});
    await waitFor(() => expect(row('s-1')).toBeTruthy(), {timeout: 10_000});
    expect(row('s-2')).toBeTruthy();
    expect(screen.queryByTestId('inbox-empty')).toBeNull();
    expect(screen.getByTestId('inbox-tab-count-needs-action')).toHaveTextContent('2');
    expect(within(screen.getByTestId('inbox-section-todo')).getAllByText('확인할 차례예요')).toHaveLength(2);
  });

  it('근거가 승인 앞에 서고, 답하려고 누르면 쪽지 전부가 보인다', async () => {
    await openInbox({turns: [turn(1, 's-1')], posts: []});
    await ready('s-1');
    const note = () => screen.getByTestId('work-confirm-note-s-1');
    expect(note()).toHaveTextContent(/조심할 것.*아이폰 작은 화면은 못 봤어요.*세 크기를 넣어 봤어요/);
    expect(note()).not.toHaveTextContent(/어두운 화면 확인/);
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    expect(note()).toHaveTextContent(/에이전트 보고.*세 크기를 넣어 봤어요.*어두운 화면 확인.*아이폰 작은 화면은 못 봤어요/);
  });

  it.each([
    ['읽기가 실패하면', null],
    ['받은 줄에 이 확인이 없으면', {id: 's-0'}],
  ] as const)('%s 답하는 단추 대신 그 사실을 말하고, 다시 읽으면 단추가 선다', async (_name, steps) => {
    const world: World = {turns: [turn(1, 's-1')], posts: [], steps};
    await openInbox(world);
    await waitFor(() => expect(screen.getByTestId('work-confirm-unread-s-1')).toHaveTextContent('기록을 불러오지 못했어요'), {timeout: 10_000});
    expect(screen.queryByTestId('work-confirm-approve-s-1')).toBeNull();
    expect(screen.queryByTestId('work-confirm-return-s-1')).toBeNull();
    world.steps = undefined;
    fireEvent.press(screen.getByTestId('work-confirm-reread-s-1'));
    await ready('s-1');
    expect(screen.getByTestId('work-confirm-note-s-1')).toHaveTextContent(/못 봤어요/);
  });

  it('쪽지 없이 온 확인은 읽지 못한 것과 다르다: 없다고 말하고 답할 수 있다', async () => {
    await openInbox({turns: [turn(1, 's-1')], posts: [], steps: {outcome: 'moved', note: {}}});
    await ready('s-1');
    expect(screen.getByTestId('work-confirm-note-s-1')).toHaveTextContent('단계 기록이 없어요');
  });

  it('수정 요청을 쓰는 동안 자판에 가린 만큼 목록을 밀어, 단추 줄이 자판 위에 선다', async () => {
    const heard = new Map<string, () => void>();
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((name: string, on: () => void) => {
      heard.set(name, on);
      return {remove: () => heard.delete(name)};
    }) as never);
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
    jest.spyOn(Keyboard, 'metrics').mockReturnValue({screenX: 0, screenY: 500, width: 390, height: 344});
    jest.spyOn(View.prototype as unknown as {measureInWindow: (done: (...at: number[]) => void) => void}, 'measureInWindow').mockImplementation(done => done(0, 400, 300, 150));
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openInbox({turns: [turn(1, 's-1')], posts: []});
    await ready('s-1');
    fireEvent.press(screen.getByTestId('work-confirm-return-s-1'));
    heard.get('keyboardDidShow')!();
    expect(scroll).toHaveBeenLastCalledWith({offset: 58, animated: true});
  });

  it('승인은 한 번 묻고 본 단계로 보내며, 줄과 수가 사라지고 한 문장이 남는다', async () => {
    const world: World = {turns: [turn(1, 's-1')], posts: []};
    await openInbox(world);
    await ready('s-1');
    const refreshed = jest.spyOn(client, 'invalidateQueries');
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    expect(world.posts).toHaveLength(0);
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    await waitFor(() => expect(row('s-1')).toBeNull(), {timeout: 10_000});
    expect(world.posts).toEqual([{path: expect.stringContaining('/work-items/1/confirm'), body: {stepId: 's-1', decision: 'pass'}}]);
    // 「내 업무」도 같은 답을 다시 읽는다.
    expect(refreshed.mock.calls.map(([filters]) => filters?.queryKey)).toContainEqual(workItemQueryKeys.lists(WS));
    expect(screen.getByTestId('inbox-decision-note')).toHaveTextContent(/승인했어요/);
    expect(screen.queryByTestId('inbox-tab-count-needs-action')).toBeNull();
    expect(screen.getByTestId('inbox-empty')).toBeTruthy();
  });

  it('수정 요청은 까닭을 써야 보내진다', async () => {
    const world: World = {turns: [turn(1, 's-1')], posts: []};
    await openInbox(world);
    await ready('s-1');
    fireEvent.press(screen.getByTestId('work-confirm-return-s-1'));
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    expect(world.posts).toHaveLength(0);
    fireEvent.changeText(screen.getByTestId('work-confirm-reason-s-1'), ' 글자를 조금 더 크게요 ');
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    await waitFor(() => expect(row('s-1')).toBeNull(), {timeout: 10_000});
    expect(world.posts[0].body).toEqual({stepId: 's-1', decision: 'return', reason: '글자를 조금 더 크게요'});
  });

  it('이미 끝난 확인은 실패가 아니고, 보내지 못한 것은 그 줄에서 다시 할 수 있다', async () => {
    const world: World = {turns: [turn(1, 's-1')], posts: [], refuse: {status: 500, code: 'internal'}};
    await openInbox(world);
    await ready('s-1');
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    await waitFor(() => expect(screen.getByTestId('work-confirm-failure-s-1')).toHaveTextContent('보내지 못했어요'), {timeout: 10_000});
    world.refuse = {status: 409, code: 'work_item_step_closed'};
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    await waitFor(() => expect(screen.getByTestId('inbox-decision-note')).toHaveTextContent(/이미 정해졌어요/), {timeout: 10_000});
  });

  it('기능이 꺼진 서버에서는 예전 그대로다', async () => {
    await openInbox({turns: null, posts: []});
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), {timeout: 10_000});
    expect(screen.queryByTestId('inbox-section-todo')).toBeNull();
    expect(screen.queryByTestId('inbox-tab-count-needs-action')).toBeNull();
  });
});
