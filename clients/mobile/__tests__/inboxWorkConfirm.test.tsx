import {projectQueryKeys} from '@momo/core/features/projects/api';
import {workItemQueryKeys} from '@momo/core/features/workItems/api';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Dimensions, FlatList, Keyboard, Linking, View} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {space} from '../src/design/tokens';
import AppShell from '../src/shell/AppShell';
import {SHELL} from '../src/shell/ShellChrome';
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
interface World {
  seats?: typeof seat[];
  deciding?: Promise<void>;
  decisionStatus?: number;
  reads?: number;
  approvals?: Record<string, unknown>[]; steps?: null | {id?: string; note?: Record<string, string>; outcome?: string}; turns: ReturnType<typeof turn>[] | null; refuse?: {status: number; code: string}; posts: {path: string; body: Record<string, unknown>}[]}
const json = (status: number, body: unknown): Response =>
  ({status, ok: status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;

function installFetch(world: World) {
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const {pathname} = new URL(String(url));
    if (pathname.endsWith('/decision')) {
      const body = JSON.parse(init?.body ?? '{}');
      world.posts.push({path: pathname, body});
      await world.deciding;
      if (world.decisionStatus === 0) throw new TypeError('offline');
      world.seats = [];
      return json(world.decisionStatus ?? 200, {seatRequestId: SEAT_ID, status: body.approve ? 'approved' : 'declined'});
    }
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
      world.reads = (world.reads ?? 0) + 1;
      return json(200, {items: [], hostedSeatRequestsPending: world.seats, todoCount: world.seats?.length, nextCursor: null, unreadCount: 0, ...(world.turns?.length ? {workConfirmationsPending: world.turns} : {})});
    }
    if (pathname.includes('/approvals')) return json(200, {approvals: String(url).includes('pending') ? (world.approvals ?? []) : []});
    if (pathname.includes('/roster')) return json(200, {members: [{...SELF, status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}]});
    if (pathname.includes('/read-state')) return json(200, {read_states: []});
    if (pathname.includes('/channels')) return json(200, {channels: []});
    return json(404, {error: {code: 'not_found', message: 'x'}});
  }) as unknown as typeof fetch;
}

/** 기한이 없어 확인 차례들 뒤에 서는 도구 승인 하나. */
const APPROVAL = {
  id: 'ap1', workspaceId: WS, runId: 'run-1', channelId: 'ch-1', requestedBy: 'cccccccc-1111-4111-8111-cccccccccccc', actionType: 'tool_call', status: 'pending',
  payload: {run_id: 'run-1', action_type: 'tool_call', tool_call: {call_id: 'call-1', name: 'work.session.end', arguments: '{}', arguments_json: {}}, approval_reason: 'irreversible tool'},
  createdAtMs: NOW - 1_000_000,
};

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

  it('승인을 물으면 가려진 만큼 목록을 밀어, 단추 줄이 아래 막대 위에 선다', async () => {
    jest.spyOn(View.prototype as unknown as {measureInWindow: (done: (...at: number[]) => void) => void}, 'measureInWindow').mockImplementation(done => done(0, Dimensions.get('window').height - 100, 300, 100));
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openInbox({turns: [turn(1, 's-1')], posts: []});
    await ready('s-1');
    const answer = () => screen.getByTestId('work-confirm-answer-s-1');
    fireEvent(answer(), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 300, height: 40}}});
    // 묻기 전에는 저절로 움직이지 않는다.
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    fireEvent(answer(), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 300, height: 100}}});
    // 물음의 아래 끝이 창의 끝이라, 막대가 가린 높이와 숨 쉴 틈만큼 올린다.
    expect(scroll).toHaveBeenLastCalledWith({offset: SHELL.clearance + space.sm, animated: true});
  });

  it('승인 물음은 줄에서 잘리는 긴 제목을 다 말한다', async () => {
    const long = '지난달에 바꾼 배너의 글자 크기를 작은 화면과 큰 화면에서 모두 다시 맞추고 어두운 화면의 색까지 확인하기';
    await openInbox({turns: [turn(1, 's-1', long)], posts: []});
    await ready('s-1');
    expect(screen.queryByTestId('work-confirm-asked-s-1')).toBeNull();
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    const asked = screen.getByTestId('work-confirm-asked-s-1');
    expect(asked).toHaveTextContent(long);
    expect(asked.props.numberOfLines).toBeUndefined();
  });

  it('답하려고 연 쪽지의 결과물 주소를 열 수 있고, 줄의 한 덩어리 낭독 밖에 선다', async () => {
    const opened = jest.spyOn(Linking, 'openURL').mockClear().mockResolvedValue(true);
    await openInbox({turns: [turn(1, 's-1')], posts: [], steps: {note: {done: '올렸어요', results: 'https://github.com/acme/shop/pull/7'}}});
    await ready('s-1');
    fireEvent.press(screen.getByTestId('work-confirm-approve-s-1'));
    const link = within(screen.getByTestId('work-confirm-answer-s-1')).getByRole('link');
    fireEvent.press(link);
    expect(opened.mock.calls).toEqual([['https://github.com/acme/shop/pull/7']]);
    for (let at = link.parent; at !== null; at = at.parent) expect(at.type === 'View' && at.props.accessible).toBeFalsy();
  });

  it('여럿을 정해도 마지막 하나만 업무 이름과 함께 목록 안에 서고, 닫으면 앞의 것이 다시 서지 않는다', async () => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    const world: World = {turns: [turn(1, 's-1'), turn(2, 's-2', '받기 단추'), turn(3, 's-3', '알림 문구')], posts: []};
    await openInbox(world);
    for (const id of ['s-1', 's-2']) {
      await ready(id);
      scroll.mockClear();
      fireEvent.press(screen.getByTestId(`work-confirm-approve-${id}`));
      fireEvent.press(screen.getByTestId(`work-confirm-send-${id}`));
      await waitFor(() => expect(row(id)).toBeNull(), {timeout: 10_000});
      // 아래쪽 줄에 답해 내려가 있어도 영수증이 보이게 맨 위로 온다.
      expect(scroll.mock.calls).toEqual([[{offset: 0, animated: true}]]);
    }
    const notes = screen.getAllByTestId('inbox-decision-note');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toHaveTextContent(/승인했어요.*받기 단추/);
    expect(said).toHaveBeenCalledWith('받기 단추, 승인했어요');
    // 목록과 함께 움직이고, 그 위에서 당겨도 새로고침된다.
    expect(within(screen.getByTestId('inbox-list')).getByTestId('inbox-decision-note')).toBeTruthy();
    fireEvent.press(screen.getByTestId('inbox-decision-note-dismiss'));
    expect(screen.queryByTestId('inbox-decision-note')).toBeNull();
  });

  it('답이 오기 전에 다른 물음을 열었으면 영수증이 그 자리를 빼앗지 않는다', async () => {
    jest.spyOn(View.prototype as unknown as {measureInWindow: (done: (...at: number[]) => void) => void}, 'measureInWindow').mockImplementation(done => done(0, 100, 300, 100));
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openInbox({turns: [turn(1, 's-1'), turn(2, 's-2', '받기 단추')], posts: []});
    await ready('s-1');
    await ready('s-2');
    const ask = (id: string) => {
      fireEvent.press(screen.getByTestId(`work-confirm-approve-${id}`));
      fireEvent(screen.getByTestId(`work-confirm-answer-${id}`), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 300, height: 100}}});
    };
    ask('s-1');
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    ask('s-2');
    await waitFor(() => expect(screen.getByTestId('inbox-decision-note')).toBeTruthy(), {timeout: 10_000});
    expect(scroll).not.toHaveBeenCalled();
    expect(screen.getByTestId('work-confirm-send-s-2')).toBeTruthy();
  });

  it('열었다가 취소한 물음은 영수증을 막지 않는다', async () => {
    jest.spyOn(View.prototype as unknown as {measureInWindow: (done: (...at: number[]) => void) => void}, 'measureInWindow').mockImplementation(done => done(0, 100, 300, 100));
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openInbox({turns: [turn(1, 's-1'), turn(2, 's-2', '받기 단추')], posts: []});
    await ready('s-1');
    await ready('s-2');
    for (const id of ['s-1', 's-2']) {
      fireEvent.press(screen.getByTestId(`work-confirm-approve-${id}`));
      fireEvent(screen.getByTestId(`work-confirm-answer-${id}`), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 300, height: 100}}});
    }
    fireEvent.press(screen.getByTestId('work-confirm-cancel-s-2'));
    fireEvent.press(screen.getByTestId('work-confirm-send-s-1'));
    await waitFor(() => expect(screen.getByTestId('inbox-decision-note')).toBeTruthy(), {timeout: 10_000});
    expect(scroll.mock.calls).toEqual([[{offset: 0, animated: true}]]);
  });

  describe('답하는 동안 새 확인이 오면', () => {
    const shown = () => screen.getAllByTestId(/^(work-confirm-row-|mailbox-row-approval:[^-]+$)/).map(node => String(node.props.testID).replace(/^work-confirm-row-|^mailbox-row-approval:/g, ''));
    const three = () => [turn(1, 's-1'), turn(2, 's-2', '받기 단추'), turn(3, 's-3', '알림 문구')];
    /** 가장 새것이 하나 온다: 다시 읽은 목록에서는 맨 위다. */
    const arrive = async (world: World, count: string, id = 's-9', number = 9) => {
      world.turns = [{...turn(number, id, '새로 온 업무'), requestedAt: new Date(NOW - 1_000).toISOString()}, ...world.turns!];
      await act(() => client.invalidateQueries({queryKey: projectQueryKeys.confirmations(WS)}));
      await waitFor(() => expect(screen.getByTestId('inbox-tab-count-needs-action')).toHaveTextContent(count), {timeout: 10_000});
    };
    const reason = (id: string) => screen.getByTestId(`work-confirm-reason-${id}`);

    it('「전체」의 셋째 줄과 쓰던 까닭이 그대로이고 수만 바뀐다. 취소하면 새것이 위에 선다', async () => {
      const world: World = {turns: three(), posts: []};
      await openInbox(world);
      await ready('s-3');
      fireEvent.press(screen.getByTestId('work-confirm-return-s-3'));
      fireEvent.changeText(reason('s-3'), '글자를 조금 더');
      await arrive(world, '4');
      expect(shown()).toEqual(['s-1', 's-2', 's-3']);
      expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('4');
      expect(reason('s-3').props.value).toBe('글자를 조금 더');
      fireEvent.press(screen.getByTestId('work-confirm-cancel-s-3'));
      expect(shown()).toEqual(['s-9', 's-1', 's-2']);
      // 「처리할 일」에서 그 줄을 다시 열면 쓰던 글이 있다.
      fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
      await ready('s-3');
      fireEvent.press(screen.getByTestId('work-confirm-return-s-3'));
      expect(reason('s-3').props.value).toBe('글자를 조금 더');
    });

    it('「처리할 일」에서는 열린 물음 아래에 서고, 뒤에 연 물음도 밀지 않으며, 다 답하면 새것부터 선다', async () => {
      const world: World = {turns: three().slice(0, 2), posts: []};
      await openInbox(world);
      fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
      await ready('s-2');
      fireEvent.press(screen.getByTestId('work-confirm-approve-s-2'));
      await arrive(world, '3');
      expect(shown()).toEqual(['s-1', 's-2', 's-9']);
      await ready('s-9');
      fireEvent.press(screen.getByTestId('work-confirm-approve-s-9'));
      fireEvent.press(screen.getByTestId('work-confirm-cancel-s-2'));
      await arrive(world, '4', 's-8', 8);
      expect(shown()).toEqual(['s-1', 's-2', 's-9', 's-8']);
      fireEvent.press(screen.getByTestId('work-confirm-send-s-9'));
      await waitFor(() => expect(row('s-9')).toBeNull(), {timeout: 10_000});
      expect(shown()).toEqual(['s-8', 's-1', 's-2']);
    });

    it('묻던 줄을 다른 데서 정했으면 자리를 더 지키지 않는다', async () => {
      const world: World = {turns: three(), posts: []};
      await openInbox(world);
      await ready('s-3');
      fireEvent.press(screen.getByTestId('work-confirm-approve-s-3'));
      world.turns = world.turns!.slice(0, 2);
      await arrive(world, '3');
      await waitFor(() => expect(shown()).toEqual(['s-9', 's-1', 's-2']), {timeout: 10_000});
    });

    it('도구 승인을 묻는 동안에도 그 줄이 밀려나지 않는다', async () => {
      const world: World = {turns: three().slice(0, 2), posts: [], approvals: [APPROVAL]};
      await openInbox(world);
      await waitFor(() => expect(shown()).toEqual(['s-1', 's-2', 'ap1']), {timeout: 10_000});
      fireEvent.press(screen.getByTestId('mailbox-row-approval:ap1-review'));
      await arrive(world, '4');
      expect(shown()).toEqual(['s-1', 's-2', 'ap1']);
      fireEvent.press(screen.getByTestId('mailbox-row-approval:ap1-cancel'));
      expect(shown()).toEqual(['s-9', 's-1', 's-2']);
    });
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
    expect(screen.queryByTestId('inbox-tab-count-needs-action')).toBeNull();
    // 빈 화면에서도 당겨지는 자리 안에 선다.
    expect(within(screen.getByTestId('inbox-empty')).getByTestId('inbox-decision-note')).toHaveTextContent(/승인했어요.*배너 글자 크기/);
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

const SEAT_ID = '00000000-0000-4000-8000-000000000501';
const seat = {
  kind: 'hosted_seat_request', seatRequestId: SEAT_ID, requestedAt: '2026-12-16T03:00:00.123456Z',
  requester: { memberId: '00000000-0000-4000-8000-000000000502', displayName: '요청자', handle: 'member' },
  agent: { memberId: '00000000-0000-4000-8000-000000000503', displayName: '도우미', handle: 'helper',
    classification: 'personal', executionPlace: 'external_connection', verifiedBrandBadge: null },
  channel: { id: '00000000-0000-4000-8000-000000000504', name: '출시', kind: 'private', hasGuests: true, isConfidential: true },
  effectiveScopes: ['agent:inbox:read', 'agent:port:connect', 'messages:read', 'messages:write'],
  effectiveReadTier: 'mention_thread', effectiveReadGrantId: null, effectiveReadApprovedAtMs: null,
  canWriteMessages: true, canReportRuns: false, canReceiveInbox: true, canClaimJobs: false,
  canProposeWorkspaceActions: false, callableAudience: 'owner_only',
};

describe('seat decisions in the inbox', () => {
  const approve = `seat-approve-${SEAT_ID}`;
  const reject = `seat-reject-${SEAT_ID}`;
  async function pending(world: World) {
    await openInbox(world);
    await waitFor(() => expect(screen.getByTestId(`seat-row-${SEAT_ID}-review`)).toBeTruthy(), {timeout: 10000});
    expect(screen.queryByTestId(approve)).toBeNull();
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    fireEvent.press(await screen.findByTestId(`seat-row-${SEAT_ID}-review`));
    await waitFor(() => expect(screen.getByTestId(approve)).toBeTruthy());
    jest.mocked(Date.now).mockReturnValue(NOW + 1000);
  }
  it('blocks double press and counts the seat once until the server answers', async () => {
    let finish = () => {};
    const deciding = new Promise<void>(r => {finish = r;});
    const world: World = {seats: [seat], posts: [], turns: null, deciding};
    await pending(world);
    expect(screen.getByTestId('inbox-tab-count-needs-action')).toHaveTextContent('1');
    expect(screen.getByText(/도우미 @helper/)).toBeTruthy();
    expect(screen.getByTestId(`seat-row-${SEAT_ID}`)).toHaveTextContent(/#출시/);
    expect(screen.getByText(/게스트.*기밀/)).toBeTruthy();
    act(() => {
      fireEvent.press(screen.getByTestId(approve));
      fireEvent.press(screen.getByTestId(reject));
    });
    await waitFor(() => expect(world.posts).toHaveLength(1));
    expect(world.posts).toEqual([{path: `/v1/workspaces/${WS}/hosted-seat-requests/${SEAT_ID}/decision`, body: {approve: true}}]);
    await waitFor(() => expect(screen.getByTestId(reject)).toBeDisabled());
    expect(screen.getByTestId(approve)).toBeDisabled();
    expect(screen.queryByTestId('seat-note')).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByTestId(approve)).toBeNull());
    expect(screen.queryByTestId('inbox-tab-count-needs-action')).toBeNull();
    expect(screen.getByTestId('seat-note')).toHaveTextContent(/^승인됨 · .+/);
  });
  it.each([[409, '연결이나'], [403, '권한'], [404, '거둔'], [0, '응답을'], [200, '거부됨']] as const)('rereads after %s', async (decisionStatus, reason) => {
    const world: World = {seats: [seat], posts: [], turns: null, decisionStatus};
    await pending(world);
    const reads = world.reads!;
    fireEvent.press(screen.getByTestId(reject));
    await waitFor(() => expect(screen.getByTestId('seat-note')).toHaveTextContent(new RegExp(reason)));
    expect(world.posts[0]?.body).toEqual({approve: false});
    expect(world.reads).toBeGreaterThan(reads);
  });
  it('keeps unrecognized permissions closed while allowing refusal', async () => {
    const world: World = {seats: [{...seat, effectiveReadTier: 'future'}], posts: [], turns: null};
    await pending(world);
    expect(screen.getByText(/권한을 확인할 수 없어요/)).toBeTruthy();
    expect(screen.getByTestId(approve)).toBeDisabled();
    fireEvent.press(screen.getByTestId(approve));
    expect(world.posts).toHaveLength(0);
    fireEvent.press(screen.getByTestId(reject));
    await waitFor(() => expect(screen.getByTestId('seat-note')).toHaveTextContent(/^거부됨 · .+/));
    expect(world.posts.map(post => post.body)).toEqual([{approve: false}]);
  });
  it('does not offer a decision to the requester', async () => {
    await openInbox({seats: [{...seat, requester: {...seat.requester, memberId: ME}}], posts: [], turns: null});
    await waitFor(() => expect(client.getQueryData(projectQueryKeys.confirmations(WS))).toMatchObject({seats: []}));
    expect(screen.queryByTestId(approve)).toBeNull();
  });
  it('keeps late decisions out of another account', async () => {
    let finish = () => {};
    const deciding = new Promise<void>(r => {finish = r;});
    const world: World = {seats: [seat], posts: [], turns: null, deciding};
    await pending(world);
    fireEvent.press(screen.getByTestId(reject));
    await waitFor(() => expect(world.posts).toHaveLength(1));
    screen.rerender(<QueryClientProvider client={client}><AppShell member={{...SELF, id: seat.requester.memberId}} /></QueryClientProvider>);
    await act(async () => finish());
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(screen.queryByTestId('seat-note')).toBeNull();
    expect(screen.queryByTestId(approve)).toBeNull();
  });
});
