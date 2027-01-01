import {readStateRailChannelName} from '@momo/core/features/inbox/serverInbox';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {AccessibilityInfo, AppState, Dimensions} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {bytesToBase64} from '../src/deviceKey/base64';
import * as enrollment from '../src/deviceKey/enrollment';
import * as native from '../src/deviceKey/native';
import {hex, sha256, utf8} from '../src/deviceKey/sha256';
import {haptics} from '../src/lib/haptics';
import {HIDDEN, ME, openHome, sent, swipeTo, world, type Call} from './fixtures/homeServer';
import {WS_ID, installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

interface Subscription {
  __emit(event: string, context: unknown): void;
  __subscribed(): void;
}
const socket = jest.requireMock('centrifuge') as {__clients: {getSubscription(name: string): Subscription | null}[]; __reset(): void};
const mine = () => socket.__clients.at(-1)?.getSubscription(readStateRailChannelName(ME));
const press = (id: string) => fireEvent.press(screen.getByTestId(id));
const changed = async () => {
  act(() => mine()!.__emit('publication', {data: {type: 'project_pane.changed', payload: {pane_id: 'a', version: 2}}}));
  await settle(100);
};
const reconnect = async () => {
  act(() => mine()!.__subscribed());
  await settle(400);
};
function fixture() {
  const row = (id: string, label: string, projectId: string | null, activity: string | null, laptop = true) => ({
    id, label, projectId, activity, hostId: laptop ? 'book' : 'desk', hostAlias: laptop ? '맥북' : '작업실',
    generation: 'run-' + id, tool: !projectId ? 'shell' : laptop ? 'claude_code' : 'codex', state: 'running', version: 1, startedAtMs: 100,
  });
  const data = {
    enabled: true, online: true, refuse: false, expires: 30_000,
    projects: [{id: 'shop', name: '홈페이지'}, {id: 'mine', name: '가계부', personalOwnerId: ME},
      {id: 'done', name: '새해 상자'}, {id: 'bad', name: '오류 확인'}, {id: 'other', name: '다른 사람의 프로젝트', personalOwnerId: 'else'}],
    groups: [{id: 'g', name: '가게', position: 0, collapsed: false, projectIds: ['shop', 'done']}],
    panes: [
      row('a', '결제 안내 글 고치기', 'shop', 'needs_input'), row('b', '첫 화면 사진 바꾸기', 'shop', 'working', false),
      row('c', '이번 달', 'mine', 'working'), row('d', '마지막 확인', 'done', 'done'), row('e', '고치기', 'bad', 'failed'),
      row('f', '셸', null, null), {...row('hide', '숨길 이름', 'other', 'working'), hostId: 'hidden', hostAlias: '숨길 기기'},
    ],
  };
  const answer = ({path, method, body}: Call) => {
    if (path.endsWith('/panes')) return data.enabled ? jsonResponse(200, {serverTimeMs: Date.now(), panes: data.panes}) : jsonResponse(404, {});
    if (path.endsWith('/projects') && method === 'POST') {
      const project = {id: 'new', name: String(body?.name), personalOwnerId: body?.personal ? ME : undefined};
      data.projects.push(project);
      return jsonResponse(200, {project, members: [], stages: [], milestones: []});
    }
    if (path.endsWith('/projects')) return jsonResponse(200, {projects: data.projects, nextCursor: null});
    if (path.endsWith('/work-hosts')) return jsonResponse(200, {workHosts: [
      {id: 'book', displayName: '등록부 이름', online: data.online}, {id: 'desk', online: true},
    ]});
    if (path.endsWith('/work-items')) return jsonResponse(200, {workItems: [
      {projectId: 'shop', id: 'wi', number: 23, title: '문구 확인', state: 'open', requestedByMemberId: ME, onBehalfOfMemberId: ME},
    ]});
    if (path.endsWith('/project-groups/g')) {
      Object.assign(data.groups[0], body);
      return jsonResponse(200, {id: 'g'});
    }
    if (path.endsWith('/project-groups') && method === 'POST') {
      data.groups.push({id: 'second', name: String(body?.name), position: 1, collapsed: false, projectIds: []});
      return jsonResponse(200, {id: 'second'});
    }
    if (path.endsWith('/project-groups')) return jsonResponse(200, {groups: data.groups});
    if (path.endsWith('/stop')) return data.refuse ? jsonResponse(409, {error: {code: 'pane_offline'}})
      : jsonResponse(200, {nonce: 'receipt', expiresInMs: data.expires});
    return undefined;
  };
  const server = world({answer});
  const start = async () => {
    await openHome(server);
    await waitFor(() => expect(screen.getByTestId('home-pane-title-projects')).toBeTruthy());
    press('home-pane-title-projects');
    await waitFor(() => expect(screen.getByTestId('project-shop')).toBeTruthy());
    await settle(500);
  };
  return {server, data, start, stops: () => sent(server, 'POST', '/stop'), reads: () => sent(server, 'GET', '/panes').length};
}

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => {
  installAppClock();
  socket.__reset();
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('404 leaves exactly the two old pages and makes no group request', async () => {
  const {server, data, reads} = fixture();
  data.enabled = false;
  await openHome(server);
  await waitFor(() => expect(reads()).toBeGreaterThan(0));
  await settle();
  expect(screen.queryAllByTestId(/^home-pane-title-/)).toHaveLength(2);
  expect(screen.queryByTestId('home-pane-projects', HIDDEN)).toBeNull();
  expect(sent(server, 'GET', '/project-groups')).toHaveLength(0);
});

it('swipes into one card per group, folds only that card and keeps every status distinct', async () => {
  const {server} = fixture();
  await openHome(server);
  await waitFor(() => expect(screen.getByTestId('home-pane-title-projects')).toBeTruthy());
  swipeTo(1450);
  expect(screen.getByTestId('home-pane-title-projects').props.accessibilityState.selected).toBe(true);
  await waitFor(() => expect(screen.getByTestId('project-shop')).toBeTruthy());
  expect(screen.getByTestId('project-shop')).toHaveAccessibleName(/응답 필요/);
  expect(screen.getByTestId('project-mine')).toHaveAccessibleName(/개인.*작업 중/);
  expect(screen.getByTestId('project-done')).toHaveAccessibleName(/끝남/);
  expect(screen.getByTestId('project-bad')).toHaveAccessibleName(/실패/);
  expect(screen.queryByTestId('project-other')).toBeNull();
  expect(within(screen.getByTestId('pane-loose')).getByText('셸')).toBeTruthy();
  press('pane-group-g');
  await waitFor(() => expect(screen.queryByTestId('project-shop')).toBeNull());
  expect(sent(server, 'PATCH', '/project-groups/g')[0]?.body).toEqual({collapsed: true, clientRequestId: expect.any(String)});
  expect(screen.getByTestId('project-mine')).toBeTruthy();
  press('pane-group-g');
  await waitFor(() => expect(screen.getByTestId('project-shop')).toBeTruthy());
});

it('selects by host, hides unrelated aliases and opens the only remaining execution directly', async () => {
  const {start} = fixture();
  await start();
  press('pane-devices');
  expect(screen.queryByText('등록부 이름')).toBeNull();
  expect(screen.queryByText('숨길 기기')).toBeNull();
  press('device-desk');
  expect(screen.queryByTestId('pane-loose')).toBeNull();
  press('project-shop');
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/첫 화면 사진 바꾸기/);
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/Codex.*작업실/);
  press('pane-back');
  press('pane-back');
  press('pane-devices');
  press('device-all');
  press('project-shop');
  expect(screen.getByTestId('pane-overview')).toBeTruthy();
});

it('links the project work row to its open items and the existing work detail', async () => {
  const {start, server} = fixture();
  await start();
  press('project-shop');
  expect(screen.getByTestId('pane-a')).toHaveAccessibleName(/결제 안내.*맥북.*응답 필요/);
  expect(screen.getByTestId('pane-b')).toHaveAccessibleName(/작업실.*작업 중/);
  press('project-work');
  await waitFor(() => expect(screen.getByTestId('project-work-23')).toHaveTextContent(/문구 확인/));
  press('project-work-23');
  await waitFor(() => expect(sent(server, 'GET', '/work-items/23')).toHaveLength(1));
});

it('cancel sends nothing, receipt keeps the row, only disappearance from the server removes it', async () => {
  const {start, data, stops} = fixture();
  await start();
  const spoken = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  const pulse = jest.spyOn(haptics, 'event');
  press('project-shop');
  press('pane-a');
  press('pane-stop');
  expect(spoken).toHaveBeenLastCalledWith(expect.stringMatching(/결제 안내 글 고치기.*맥북.*이 터미널을 끌까요/));
  expect(screen.getByTestId('pane-confirm')).toHaveTextContent(/결제 안내 글 고치기.*Claude Code.*맥북.*이 터미널을 끌까요/);
  expect(screen.queryByText(/목록에서만|기록|초대|보관|넘기기/)).toBeNull();
  press('pane-cancel');
  expect(stops()).toHaveLength(0);
  expect(pulse).not.toHaveBeenCalled();
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  expect(pulse).toHaveBeenCalledTimes(1);
  expect(spoken).toHaveBeenLastCalledWith('끄는 중');
  expect(stops()).toHaveLength(1);
  expect(stops()[0].body).toEqual({generation: 'run-a', clientRequestId: expect.any(String)});
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/끄는 중/);
  press('pane-back');
  expect(screen.getByTestId('pane-a')).toHaveAccessibleName(/끄는 중/);
  data.panes = data.panes.filter(p => p.id !== 'a');
  await changed();
  expect(screen.queryByTestId('pane-a')).toBeNull();
  expect(screen.getByTestId('pane-b')).toBeTruthy();
});

it('polls while stopping, checks at 30 seconds and recovers the same live generation on reconnect without replay', async () => {
  const {start, stops, reads} = fixture();
  await start();
  press('project-mine');
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  const before = reads();
  await settle(10_001);
  expect(reads()).toBeGreaterThan(before);
  await settle(19_800);
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/끄는 중/);
  await settle(300);
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/끝났는지 확인하고 있어요/);
  await reconnect();
  expect(screen.getByTestId('pane-stop')).toBeTruthy();
  expect(stops()).toHaveLength(1);
});

it('uses the shorter receipt lifetime and dismisses confirmation when the generation changes', async () => {
  const {start, data, stops} = fixture();
  data.expires = 1_500;
  await start();
  press('project-mine');
  press('pane-stop');
  data.panes[2].generation = 'next';
  await changed();
  expect(screen.queryByTestId('pane-confirm')).toBeNull();
  expect(stops()).toHaveLength(0);
  press('pane-c');
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  await settle(1_600);
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/끝났는지 확인하고 있어요/);
});

it('shows one offline line per host in a project and no stop, then checks again', async () => {
  const {start, data, stops} = fixture();
  data.online = false;
  await start();
  expect(screen.getByTestId('project-mine')).toHaveAccessibleName(/꺼짐/);
  press('project-shop');
  expect(screen.getByText('맥북이 꺼져 있어요')).toBeTruthy();
  press('pane-a');
  expect(screen.getByText('맥북이 꺼져 있어요')).toBeTruthy();
  expect(screen.queryByTestId('pane-stop')).toBeNull();
  data.online = true;
  press('pane-reconnect');
  await waitFor(() => expect(screen.getByTestId('pane-stop')).toBeTruthy());
  expect(stops()).toHaveLength(0);
});

it('does not queue or retry an offline refusal and warns once', async () => {
  const {start, data, stops} = fixture();
  data.refuse = true;
  await start();
  const warning = jest.spyOn(haptics, 'warning');
  press('project-mine');
  press('pane-stop');
  press('pane-confirm-stop');
  await waitFor(() => expect(screen.getByTestId('pane-reconnect')).toBeTruthy());
  expect(warning).toHaveBeenCalledTimes(1);
  await reconnect();
  expect(stops()).toHaveLength(1);
});

it('reads again on foreground, removes a disabled page and restores the ordinary plus menu', async () => {
  const listeners = jest.spyOn(AppState, 'addEventListener');
  const {start, data} = fixture();
  await start();
  data.enabled = false;
  act(() => { for (const [event, callback] of listeners.mock.calls) if (event === 'change') callback('active'); });
  await waitFor(() => expect(screen.queryByTestId('home-pane-title-projects')).toBeNull());
  expect(screen.getByTestId('home-pane-title-rooms').props.accessibilityState.selected).toBe(true);
  expect(screen.getByTestId('shell-plus')).not.toHaveAccessibleName('프로젝트 또는 묶음 만들기');
});

it('creates a personal project via + and edits membership via more', async () => {
  const {start, server} = fixture();
  await start();
  press('shell-plus');
  press('pane-new-project');
  fireEvent.changeText(screen.getByTestId('pane-project-name'), '나의 일');
  press('pane-personal');
  press('pane-create');
  await waitFor(() => expect(screen.getByTestId('project-work')).toBeTruthy());
  expect(sent(server, 'POST', '/projects')[0]?.body).toMatchObject({name: '나의 일', personal: true});
  press('pane-back');
  press('pane-menu');
  press('pane-edit-g');
  fireEvent.changeText(screen.getByTestId('pane-group-name'), '내 가게');
  press('group-choice-mine');
  press('pane-save-group');
  await waitFor(() => expect(screen.getByTestId('pane-group-g')).toHaveTextContent('내 가게'));
  expect(sent(server, 'PATCH', '/project-groups/g')[0]?.body).toMatchObject({name: '내 가게', projectIds: ['shop', 'done', 'mine']});
  press('pane-menu');
  press('pane-new-group');
  fireEvent.changeText(screen.getByTestId('pane-group-name'), '정리');
  press('pane-save-group');
  await waitFor(() => expect(screen.getByText('정리')).toBeTruthy());
});

it('clears a confirmation on notification entry and restores interrupted project drafts only once', async () => {
  const {start, stops} = fixture();
  await start();
  press('project-mine');
  press('pane-stop');
  act(() => dismissTemporarySurfaces());
  expect(screen.queryByTestId('pane-confirm')).toBeNull();
  expect(stops()).toHaveLength(0);
  press('pane-menu');
  press('pane-new-project');
  fireEvent.changeText(screen.getByTestId('pane-project-name'), '가을 상자');
  act(() => dismissTemporarySurfaces());
  expect(screen.queryByTestId('pane-project-name')).toBeNull();
  press('pane-menu');
  press('pane-new-project');
  expect(screen.getByTestId('pane-project-name').props.value).toBe('가을 상자');
});

it('keeps all three tabs and spoken states at width 320 with large text', async () => {
  const sizes = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
  try {
    act(() => Dimensions.set({window: {...sizes.window, width: 320, fontScale: 2.5}, screen: {...sizes.screen, width: 320, fontScale: 2.5}}));
    await fixture().start();
    expect(screen.getAllByTestId(/^home-pane-title-/)).toHaveLength(3);
    expect(screen.getByTestId('project-mine')).toHaveAccessibleName(/개인.*작업 중/);
  } finally {
    act(() => Dimensions.set(sizes));
  }
});

it('binds a registered phone signature to this owner, execution, clock and exact POST id and never downgrades after cancellation', async () => {
  const {server, start, stops, data} = fixture();
  const reply = server.answer;
  const publicKey = bytesToBase64(new Uint8Array(33).fill(2));
  server.answer = call => {
    if (call.path.endsWith('/device-keys')) return jsonResponse(200, {deviceKeys: [{
      id: 'key', workspaceId: WS_ID, memberId: ME, platform: 'ios', publicKey, alg: 'P256', createdAtMs: 1,
      state: 'endorsed', canInstruct: true, current: true,
    }]});
    if (call.path.endsWith('/signing-context')) return jsonResponse(200, {
      instanceId: 'installation', serverTimeMs: 1, maxLifetimeMs: 30000, maxClockSkewMs: 5000,
      humanControlSignatureRequired: false, hostRegisterSignatureRequired: false,
    });
    return reply?.(call);
  };
  await start();
  jest.spyOn(enrollment, 'readLocalDeviceKey').mockResolvedValue({status: 'ready', publicKey});
  let approve!: () => void;
  const prompt = new Promise<Uint8Array>(resolve => { approve = () => resolve(new Uint8Array(64).fill(1)); });
  const sign = jest.spyOn(native, 'signWithDeviceKey')
    .mockRejectedValueOnce(new native.DeviceKeyError('DEVICE_KEY_CANCELLED', 'cancelled'))
    .mockReturnValue(prompt);
  press('project-mine');
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  expect(sign).toHaveBeenCalledTimes(1);
  expect(stops()).toHaveLength(0);
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  expect(sign).toHaveBeenCalledTimes(2);
  data.panes[2].version++;
  await changed();
  expect(stops()).toHaveLength(0);
  approve();
  await settle();
  expect(screen.getByTestId('pane-detail')).toHaveTextContent(/끄는 중/);
  const {clientRequestId, humanSignature} = stops()[0].body!;
  const signature = humanSignature as {issuedAtMs: number; expiresAtMs: number; nonce: string};
  expect(signature.expiresAtMs - signature.issuedAtMs).toBe(30000);
  expect(signature.issuedAtMs).toBeGreaterThan(1);
  const lines = ['momo.human.pane.v1', 'installation', WS_ID.toLowerCase(), 'mine', ME, ME, 'key', 'book', 'c', 'run-c',
    'stop', '-', '-', signature.nonce, signature.issuedAtMs, signature.expiresAtMs, hex(sha256(utf8(JSON.stringify({clientRequestId}))))];
  expect(sign.mock.calls[1][0]).toEqual(utf8(lines.join('\n')));
});

it('stops without a signature when this phone holds a key it cannot use', async () => {
  const {server, start, stops} = fixture();
  const reply = server.answer;
  const publicKey = bytesToBase64(new Uint8Array(33).fill(2));
  server.answer = call => {
    if (call.path.endsWith('/device-keys')) return jsonResponse(200, {deviceKeys: [{
      id: 'key', workspaceId: WS_ID, memberId: ME, platform: 'ios', publicKey, alg: 'P256', createdAtMs: 1,
      state: 'endorsed', canInstruct: true, current: true,
    }]});
    return reply?.(call);
  };
  await start();
  jest.spyOn(enrollment, 'readLocalDeviceKey').mockResolvedValue({status: 'biometryUnavailable', publicKey});
  const sign = jest.spyOn(native, 'signWithDeviceKey');
  sign.mockClear();
  press('project-mine');
  press('pane-stop');
  press('pane-confirm-stop');
  await settle();
  expect(sign).not.toHaveBeenCalled();
  expect(stops()).toHaveLength(1);
  expect(stops()[0].body).not.toHaveProperty('humanSignature');
});
