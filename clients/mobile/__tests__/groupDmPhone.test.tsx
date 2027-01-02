import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import {File} from 'expo-file-system';
import React from 'react';
import type {Channel} from '@momo/core/lib/api';
import {addPickedFiles, attachmentSurfaceKey} from '../src/features/attachments/draftStore';
import * as upload from '../src/features/attachments/uploadTransport';
import {Composer} from '../src/features/conversation/Composer';
import {NewConversationPage} from '../src/features/conversation/NewConversationPage';
import * as connectivity from '../src/features/inbox/useOnline';
import {haptics} from '../src/lib/haptics';
import {SessionProvider} from '../src/session/useSession';
import {COMETTO, DOYUN, HARIN, JIAN, ME, ROUTE, SELF, SEOU, TAEGYEONG, openHome, sent, serve, world, type HomeWorld} from './fixtures/homeServer';
import {installAppClock, jsonResponse, makeQueryClient, resetSession, settle, SHELL_WAIT_TEST_TIMEOUT_MS, signIn, WS_ID} from './testkit';

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const ws = `/v1/workspaces/${WS_ID}`;
const room: Channel = {id: 'dm-group', workspaceId: WS_ID, kind: 'dm', isGroup: true, muted: false, memberIds: [ME, JIAN, DOYUN]};
const tap = (id: string) => fireEvent.press(screen.getByTestId(id));
const pick = (id: string) => tap(`group-pick-${id}`);
const chip = (id: string) => `group-chip-${id}`;
const find = (q: string) => fireEvent.changeText(screen.getByTestId('group-find'), q);

function renderPicker(state: HomeWorld, from?: Channel, client = makeQueryClient()) {
  resetSession();
  signIn(SELF);
  serve(state);
  const opened = jest.fn();
  render(
    <QueryClientProvider client={client}>
      <SessionProvider member={SELF}>
        <NewConversationPage from={from} onOpenConversation={opened} onClose={jest.fn()} />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return opened;
}

async function picker(state: HomeWorld, from?: Channel, client = makeQueryClient()) {
  const opened = renderPicker(state, from, client);
  await screen.findByTestId(`group-pick-${JIAN}`);
  return opened;
}

async function menu(flag: unknown) {
  const state = world({answer: ({path}) => path === ws
    ? jsonResponse(200, {workspace: {id: WS_ID, name: '봄', groupDmEnabled: flag}}) : undefined});
  await openHome(state);
  await settle();
  tap('shell-plus');
  tap('plus-menu-dm');
  return state;
}

it.each([undefined, false, 'true'])('옛 서버와 꺼진 공간은 새 DM 시트를 그대로 쓴다 (%s)', async value => {
  const state = await menu(value);
  expect(screen.getByTestId('new-dm-sheet')).toBeTruthy();
  expect(screen.getByTestId('new-dm-search')).toBeTruthy();
  expect(screen.queryByTestId('new-conversation-page')).toBeNull();
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
});

it('켜진 공간은 한 화면으로 열고 한 명이면 기존 1:1로 간다', async () => {
  const state = await menu(true);
  expect(screen.queryByTestId('new-dm-sheet')).toBeNull();
  await screen.findByTestId('new-conversation-page');
  pick(JIAN);
  expect(screen.getByTestId('group-start')).toHaveTextContent('대화 열기');
  tap('group-start');
  await screen.findByTestId('conversation-pane');
  expect(sent(state, 'POST', '/dms')[0]?.body).toEqual({memberId: JIAN});
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
});

it('꺼진 비서도 검색되지만 고를 수 없다', async () => {
  await picker(world({crew: [{id: 'off', displayName: '잠든 비서', over: {kind: 'agent', hostOnline: false}}]}));
  find('잠든 비서');
  const row = screen.getByTestId('group-pick-off');
  expect(within(row).getByText('연결이 꺼져 있어요')).toBeTruthy();
  expect(row).toBeDisabled();
  fireEvent.press(row);
  expect(screen.queryByTestId(chip('off'))).toBeNull();
});

it('아홉 번째 칩을 백 번 넣고 빼도 열 번째 자리는 열리지 않는다', async () => {
  const crew = ['하나', '둘', '셋'].map((displayName, i) => ({id: `other-${i}`, displayName, over: {kind: 'human'}}));
  await picker(world({crew}));
  const select = jest.spyOn(haptics, 'selection');
  for (const id of [JIAN, DOYUN, HARIN, TAEGYEONG, SEOU, ...crew.map(person => person.id)]) pick(id);
  select.mockClear();
  for (let i = 0; i < 100; i++) {
    find('코메토');
    pick(COMETTO);
    expect(screen.getByTestId('group-limit')).toHaveTextContent('10명까지예요');
    if (i === 0) {
      find('배송 길잡이');
      expect(screen.getByTestId(`group-pick-${ROUTE}`)).toBeDisabled();
      pick(ROUTE);
      expect(screen.queryByTestId(chip(ROUTE))).toBeNull();
    }
    tap(chip(COMETTO));
    expect(screen.queryByTestId('group-limit')).toBeNull();
  }
  expect(select).toHaveBeenCalledTimes(100);
});

it('사람 더하기는 사람만 채우고 에이전트 여러 명만으로는 시작하지 않는다', async () => {
  const state = world();
  await picker(state, {...room, memberIds: [ME, JIAN, COMETTO]});
  expect(screen.getByTestId(chip(JIAN))).toBeTruthy();
  expect(screen.queryByTestId(chip(COMETTO))).toBeNull();
  pick(ROUTE);
  expect(screen.getByTestId('group-start')).toHaveTextContent('새 대화 시작');
  expect(screen.getByText('모두 승인하면 들어와요')).toBeTruthy();
  tap(chip(JIAN));
  pick(COMETTO);
  expect(screen.getByTestId('group-limit')).toHaveTextContent('사람을 한 명 이상 골라 주세요');
  expect(screen.getByTestId('group-start')).toBeDisabled();
  expect(screen.queryByText('모두 승인하면 들어와요')).toBeNull();
  pick(JIAN);
  tap('group-start');
  expect(screen.getByTestId('group-draft-agents')).toHaveTextContent(/모두 승인하면 들어와요/);
  expect(screen.getByTestId('group-draft-title')).toHaveTextContent('백지안');
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
});

it('첫 글 실패 뒤 입력칸과 두 번호를 지키고, 받은 방에는 글만 다시 보낸다', async () => {
  const state = world();
  state.answer = ({method, path, body}) => {
    if (method !== 'POST') return;
    if (path.endsWith('/dms/groups')) return sent(state, method, '/dms/groups').length === 1
      ? jsonResponse(429, {error: {message: 'busy'}})
      : jsonResponse(200, {channel: room, created: false, agentRequests: []});
    if (path.endsWith('/messages')) return sent(state, method, '/messages').length === 1
      ? jsonResponse(500, {error: {message: 'busy'}})
      : jsonResponse(200, {...body, id: 'm1', seq: 2, authorMemberId: ME, channelId: room.id, state: 'sent'});
    return;
  };
  const opened = await picker(state);
  pick(JIAN);
  pick(DOYUN);
  tap('group-start');
  const text = '  같이 골라요  ';
  fireEvent.changeText(screen.getByTestId('composer-input'), text);
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
  tap('composer-send');
  expect(await screen.findByTestId('group-send-error')).toHaveTextContent(/요청이 많아요/);
  expect(screen.getByTestId('composer-input').props.value).toBe(text);
  tap('composer-send');
  await waitFor(() => expect(screen.getByTestId('group-send-error')).toHaveTextContent(/처리하지 못했어요/));
  expect(screen.getByTestId('composer-input').props.value).toBe(text);
  tap('composer-send');
  await waitFor(() => expect(opened).toHaveBeenCalledWith(room.id, expect.stringContaining('백지안')));
  const creates = sent(state, 'POST', '/dms/groups');
  expect(creates).toHaveLength(2);
  expect(creates[0].body).toMatchObject({memberIds: [JIAN, DOYUN], clientRequestId: expect.any(String)});
  expect(creates[1].body).toEqual(creates[0].body);
  const sends = sent(state, 'POST', '/dm-group/messages');
  expect(sends).toHaveLength(2);
  expect(sends[0].body).toMatchObject({clientMsgId: expect.any(String), body: text.trim()});
  expect(sends[1].body).toEqual(sends[0].body);
  // 방을 열기 전에 내 첫 글까지 읽었다고 적는다(내 글 위에 「새 메시지」 선이 서지 않게). 이 시험대는 답을 주지 않으니 못 적어도 열린다.
  expect(sent(state, 'PUT', '/dm-group/read-state').map(call => call.body)).toEqual([{last_read_seq: 2, read_intent: 'explicit_open'}]);
});

it('첨부만 보내도 방 번호를 받은 뒤에만 올리고 글 재시도에 파일을 다시 쓴다', async () => {
  const transfer = jest.spyOn(upload, 'putAttachmentBytes').mockReturnValue({abort: jest.fn(), done: Promise.resolve({ok: true})});
  new File('file:///sample.txt').write('글 네');
  const file = {uri: 'file:///sample.txt', name: 'sample.txt', mime: 'text/plain', sizeBytes: 4, sizeKnown: true, uploadSource: 'file' as const};
  const state = world({answer: ({method, path}) => {
    if (method !== 'POST') return;
    if (path.endsWith('/dms/groups')) return jsonResponse(200, {channel: room, created: true, agentRequests: []});
    if (path.endsWith('/uploads')) return jsonResponse(200, {id: 'f1', uploadUrl: 'https://upload.example/f1'});
    if (path.endsWith('/complete')) return jsonResponse(200, {id: 'f1', channelId: room.id, uploaderMemberId: ME, name: file.name, mime: file.mime, size: 4, status: 'complete', createdAtMs: 1});
    if (path.endsWith('/messages')) return jsonResponse(500, {error: {message: 'busy'}});
    return;
  }});
  await picker(state);
  pick(DOYUN);
  pick(JIAN);
  tap('group-start');
  const target = screen.UNSAFE_getByType(Composer).props.attachmentTarget!;
  act(() => addPickedFiles(attachmentSurfaceKey(target), target, [file]));
  expect(sent(state, 'POST', '/uploads')).toHaveLength(0);
  tap('composer-send');
  await screen.findByTestId('group-send-error');
  expect(screen.getByTestId('attachment-draft')).toBeTruthy();
  tap('composer-send');
  await waitFor(() => expect(sent(state, 'POST', '/messages')).toHaveLength(2));
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(1);
  expect(sent(state, 'POST', '/uploads')).toHaveLength(1);
  expect(sent(state, 'POST', '/uploads')[0].path).toContain('/dm-group/');
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(sent(state, 'POST', '/messages')[1].body).toMatchObject({attachmentIds: ['f1']});
});

it('스위치가 꺼져도 두 사람만 남은 그룹은 두 얼굴, 상태 점 없음, 사람 수와 정보가 선다', async () => {
  const state = world({answer: ({path}) => path.endsWith('/channels')
    ? jsonResponse(200, {channels: [{...room, memberIds: [ME, JIAN]}]}) : undefined});
  await openHome(state);
  const row = within(await screen.findByTestId('home-row-dm-group'));
  expect(row.getByTestId('home-row-group-face')).toBeTruthy();
  expect(row.queryByTestId('home-row-status-dot')).toBeNull();
  expect(row.getByTestId('home-row-count')).toHaveTextContent('2명');
  tap('home-row-dm-group');
  await screen.findByTestId('conversation-info-button');
  expect(screen.queryByTestId('conversation-title-status-dot')).toBeNull();
  tap('conversation-info-button');
  await screen.findByTestId('group-members');
  expect(screen.queryByTestId('group-add')).toBeNull();
  tap('group-leave');
  expect(screen.getByTestId('group-leave-step')).toHaveTextContent('나가면 지난 글도 더는 못 봐요.');
  tap('group-leave-cancel');
  expect(sent(state, 'DELETE', '/members/me')).toHaveLength(0);
  tap('group-leave');
  tap('group-leave-confirm');
  await waitFor(() => expect(sent(state, 'DELETE', '/members/me')).toHaveLength(1));
  await waitFor(() => expect(screen.queryByTestId('group-leave-step')).toBeNull());
});

it('1:1 머리에서 사람 더하기를 누르면 상대를 담은 새 대화를 연다', async () => {
  const state = world({answer: ({path}) => path === ws
    ? jsonResponse(200, {workspace: {id: WS_ID, name: '봄', groupDmEnabled: true}}) : undefined});
  await openHome(state);
  await screen.findByTestId('home-row-dm-jian');
  tap('home-row-dm-jian');
  await screen.findByTestId('conversation-info-button');
  tap('conversation-info-button');
  await screen.findByTestId('direct-profile');
  tap('direct-add');
  await settle();
  await screen.findByTestId(chip(JIAN));
  expect(screen.getByTestId('group-start')).toHaveTextContent('대화 열기');
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
});

it('이름을 저장해도 에이전트는 사람 수와 새 대화에 들어가지 않는다', async () => {
  let named = {...room, name: '봄 메뉴', memberIds: [ME, JIAN, COMETTO]};
  let releaseMute!: (result: Response) => void;
  const state = world({answer: ({path, method, body}) => {
    if (path.endsWith('/notification-pref')) return new Promise<Response>(resolve => {releaseMute = resolve;});
    if (path === ws) return jsonResponse(200, {workspace: {id: WS_ID, name: '봄', groupDmEnabled: true}});
    if (path.endsWith('/channels')) return jsonResponse(200, {channels: [named]});
    if (method === 'PATCH' && path.endsWith('/dms/dm-group')) {
      named = {...named, name: String(body?.name)};
      return jsonResponse(200, {channel: named});
    }
  }});
  await openHome(state);
  const row = within(await screen.findByTestId('home-row-dm-group'));
  expect(row.getByTestId('home-row-count')).toHaveTextContent('2명');
  tap('home-row-dm-group');
  await screen.findByTestId('conversation-info-button');
  tap('conversation-info-button');
  await screen.findByTestId(`group-member-${COMETTO}`);
  tap('group-rename');
  expect(screen.queryByTestId('group-leave')).toBeNull();
  fireEvent.changeText(screen.getByTestId('group-name-input'), '  여름 메뉴  ');
  tap('group-name-save');
  expect(await screen.findByTestId('conversation-info-name')).toHaveTextContent('여름 메뉴');
  expect(sent(state, 'PATCH', '/dms/dm-group')[0].body).toEqual({name: '여름 메뉴'});
  tap('conversation-info-mute-toggle');
  await waitFor(() => expect(screen.getByTestId('group-leave')).toBeDisabled());
  expect(sent(state, 'PUT', '/notification-pref')[0].body).toEqual({muted: true});
  await act(async () => releaseMute(jsonResponse(200, {muted: true})));
  await waitFor(() => expect(screen.getByTestId('group-leave')).toBeEnabled());
  tap('group-add');
  await screen.findByTestId(chip(JIAN));
  expect(screen.queryByTestId(chip(COMETTO))).toBeNull();
  expect(sent(state, 'POST', '/dms/groups')).toHaveLength(0);
});

it('명단이 늦고 읽기에 실패할 때 빈 명단과 구분하고 시작을 막는다', async () => {
  let finish!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => {finish = resolve;});
  renderPicker(world({answer: ({path}) => path.endsWith('/roster') ? reply : undefined}));
  expect(screen.getByTestId('group-loading')).toBeTruthy();
  await act(async () => finish(jsonResponse(503, {error: {code: 'busy', message: 'busy'}})));
  await screen.findByTestId('group-load-error');
  expect(screen.queryByTestId('group-empty')).toBeNull();
  expect(screen.getByTestId('group-start')).toBeDisabled();
});

it('끊긴 동안에는 명단이 보여도 대화를 열지 않는다', async () => {
  jest.spyOn(connectivity, 'useOnline').mockReturnValue(false);
  const state = world();
  await picker(state);
  expect(screen.getByTestId('group-roster-notice')).toHaveTextContent(/연결이 끊겼어요/);
  pick(JIAN);
  expect(screen.getByTestId('group-start')).toBeDisabled();
  expect(sent(state, 'POST', '/dms')).toHaveLength(0);
});

it('받는 사람이 명단에서 빠지면 칩을 빼기 전까지 이유를 알리고 시작을 막는다', async () => {
  const client = makeQueryClient();
  await picker(world(), undefined, client);
  pick(JIAN);
  find('no-such-user');
  expect(screen.getByTestId('group-empty')).toBeTruthy();
  act(() => {client.setQueryData(['roster', WS_ID], []);});
  expect(await screen.findByTestId('group-limit')).toHaveTextContent(/받는 사람을 확인해 주세요/);
  expect(screen.getByTestId('group-start')).toBeDisabled();
  tap(chip(JIAN));
  expect(screen.queryByTestId('group-limit')).toBeNull();
});

it('그룹 첫 글이 금칙어에 걸리면 입력칸에서 고쳐요', async () => {
  const state = world();
  state.answer = ({method, path}) => {
    if (method !== 'POST') return;
    if (path.endsWith('/dms/groups')) return jsonResponse(200, {channel: room, created: false, agentRequests: []});
    if (path.endsWith('/messages')) return jsonResponse(422, {error: {code: 'message_word_blocked', words: ['금지']}});
    return;
  };
  await picker(state);
  room.memberIds?.filter(member => member !== ME).forEach(pick);
  tap('group-start');
  const input = screen.getByTestId('composer-input');
  fireEvent.changeText(input, '  금지 낱말  ');
  tap('composer-send');
  await screen.findByText('금칙어가 있어요: 금지');
  expect(input.props.value).toBe('  금지 낱말  ');
  expect(screen.queryByTestId('group-send-error')).toBeNull();
  fireEvent.changeText(input, '다른 말');
  fireEvent.changeText(input, '  금지 낱말  ');
  expect(screen.queryByText('금칙어가 있어요: 금지')).toBeNull();
});
