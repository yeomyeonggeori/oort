import {HOSTED_AGENT_SCOPES} from '@momo/core/features/hostedAgents/model';
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {Keyboard} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {AgentPickList} from '../src/features/agents/AgentPickList';
import {ADDED_SEEN_MS} from '../src/features/conversation/AgentAddDrop';
import {clearAllDrafts} from '../src/features/conversation/drafts';
import {COMETTO, HIDDEN, JIAN, launch, ME, openHome, ROUTE, said, toPane, world, type Call, type HomeWorld, type Room} from './fixtures/homeServer';
import {installAppClock, jsonResponse, SHELL_WAIT_TEST_TIMEOUT_MS, WS_ID} from './testkit';

// 이름 옆의 ＋로 에이전트를 더하는 문 (#8126, ADR-0217 증보 3). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 크기와 자리는 `headerSize.test.tsx`, 누가 목록에
// 서는지는 코어(`channelAgents.test.ts` · `dmAgents.test.ts`)가 잰다. 여기서는 문이 서는 자리, 고르면 서버에 가는 것, 목록이 걷히는 때를 잰다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => {
  installAppClock();
  clearAllDrafts();
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const DOTS = 'ffffffff-3333-4333-8333-333333333333';
const PICKLE = 'ffffffff-4444-4444-8444-444444444444';
const OUTSIDE = {executionPlace: 'external_connection', classification: 'team', classificationStatus: 'classified', callableBy: 'everyone'};
const PLAIN: Room = {id: 'dm-jian', kind: 'dm', others: [JIAN], said: said(JIAN, '첫 줄만 봐 주세요', 5)};
const DUO: Room = {id: 'dm-duo', kind: 'dm', admitted: true, others: [JIAN, COMETTO], said: said(COMETTO, '모두 48장이에요', 3)};
const SHIP: Room = {id: 'ch-ship', kind: 'public', name: '배송', said: said(JIAN, '냉장 칸 비워 뒀어요', 8)};

interface Doing {rooms?: Room[]; role?: HomeWorld['role']; dmAgents?: () => Response; add?: (memberId: string) => Response; guests?: boolean; crew?: HomeWorld['crew']}
const refused = (status: number, code: string) => jsonResponse(status, {error: {code, message: 'x'}});
/** 배송 길잡이는 채널에 있고, 코메토는 서버가 돌리며, 닷츠는 지난 대화까지 읽는 팀의 바깥 에이전트다. */
function doorServer({rooms = [PLAIN, DUO, SHIP], role = 'admin', dmAgents, add, guests = false, crew = [{id: DOTS, displayName: '닷츠', over: {...OUTSIDE, handle: 'dots'}}]}: Doing = {}): HomeWorld {
  const here: Record<string, string[]> = {[ME]: ['ch-ship'], [ROUTE]: ['ch-ship'], [JIAN]: ['ch-ship'], [COMETTO]: [], [DOTS]: [], [PICKLE]: []};
  const state = world({
    role, crew, rooms: rooms.map(room => ({...room})),
    seats: {[JIAN]: {handle: 'jian', role: 'admin', channelIds: here[JIAN]}, [ROUTE]: {handle: 'route', channelIds: here[ROUTE]}, [COMETTO]: {handle: 'cometto', executionPlace: 'same_server', channelIds: here[COMETTO]}, [ME]: {channelIds: here[ME]}, [DOTS]: {channelIds: here[DOTS]}, [PICKLE]: {channelIds: here[PICKLE]}},
  });
  const link = (agentMemberId: string) => ({
    id: `c-${agentMemberId}`, agentMemberId, status: 'active', authMode: 'static_bearer', audience: '/v1/mcp/agent-port', approvedChannelIds: [], approvedScopes: [...HOSTED_AGENT_SCOPES], createdAtMs: 1, updatedAtMs: 1,
  });
  const asked: object[] = [];
  state.answer = ({method, path, body}: Call) => {
    if (path.includes('/dm-agents')) {
      if (method === 'POST') {
        const id = String(body!.agentMemberId);
        return dmAgents?.() ?? jsonResponse(201, {status: 'waiting', created: true, agentMemberId: id, request: {admissionId: `call-${id}`, agentMemberId: id}});
      }
      return jsonResponse(200, {agents: []});
    }
    if (path.endsWith('/hosted-agent-connections')) return jsonResponse(200, {connections: [DOTS, PICKLE].map(link)});
    if (path.endsWith('/seat-requests')) {
      if (method === 'GET') return jsonResponse(200, {connectionId: `c-${PICKLE}`, seatRequests: asked});
      asked.push({seatRequestId: 's-1', channelId: body!.channelId, status: 'pending', requestedAt: new Date(0).toISOString(), decidedAt: null});
      return jsonResponse(201, {...asked[0], hasGuests: false});
    }
    if (path.endsWith('/hosted-team-agents/addable')) {
      return jsonResponse(200, {maxApprovedChannels: 50, candidates: [], channel: {
        channelId: 'ch-ship', channelName: '배송', kind: 'public', browseListed: true, memberCount: 3, hasGuests: guests, isConfidential: false, archived: false,
        eligibleForQuickAdd: !guests, ineligibleReason: guests ? 'has_guests' : null,
      }});
    }
    if (path.endsWith('/members') && method === 'POST') {
      const memberId = String(body!.memberId);
      const answer = add?.(memberId);
      if (answer !== undefined && answer.status !== 200) return answer;
      here[memberId]!.push('ch-ship');
      return answer ?? jsonResponse(200, {membership: {id: 'ms', workspaceId: WS_ID, channelId: 'ch-ship', memberId, role: 'member', joinedAtMs: 1}, ...(memberId === DOTS ? {hostedApproval: {approved: true}} : {})});
    }
    return undefined;
  };
  return state;
}

const door = () => screen.queryByTestId('conversation-add-agent');
const list = () => screen.queryByTestId('agent-add-drop');
const written = () => screen.getByTestId('composer-input').props.value;
const posts = (state: HomeWorld) => state.calls.filter(({method, path}) => method === 'POST' && /\/(messages|members|dm-agents|seat-requests)$/.test(path)).map(({path, body}) => [path.split('/').at(-1), body]);
const press = (id: string) => act(async () => fireEvent.press(await screen.findByTestId(id)));
const pass = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

async function enter(id: string, state = doorServer()) {
  await openHome(state);
  if (id.startsWith('ch-')) toPane('rooms');
  fireEvent.press(await screen.findByTestId(`home-row-${id}`));
  await screen.findByTestId('composer-input');
  return state;
}
async function openList(id: string, state = doorServer()) {
  await enter(id, state);
  if (id === 'ch-ship') {
    await press('dm-agents-button');
    await press('dm-agents-add');
    return state;
  }
  await press('conversation-add-agent');
  // 목록이 펴져 있는 동안 화면을 읽어 주는 기능은 목록 안에만 머문다.
  expect(door()).toBeNull();
  expect(screen.getByTestId('conversation-add-agent', HIDDEN).props.accessibilityState).toEqual({expanded: true});
  return state;
}

describe('사람과의 대화', () => {
  it('고르면 목록이 걷히고 글 없이 부른다. 자판은 그대로이고, 다시 열면 「승인 기다리는 중」이다', async () => {
    const lowered = jest.spyOn(Keyboard, 'dismiss');
    const state = await openList('dm-jian');
    expect(screen.getByTestId('agent-pick-cometto').props.accessibilityLabel).toBe('코메토 부르기');
    await press('agent-pick-cometto');
    await waitFor(() => expect(list()).toBeNull());
    // 글도 @이름도 남기지 않는다.
    expect(posts(state)).toEqual([['dm-agents', {agentMemberId: COMETTO}]]);
    expect(written()).toBe('');
    expect(lowered).not.toHaveBeenCalled();
    await press('conversation-add-agent');
    expect(screen.getByTestId('agent-pick-cometto-waiting')).toBeTruthy();
  });

  it('밖을 누르면 아무것도 보내지 않고 걷힌다', async () => {
    const state = await openList('dm-jian');
    await press('agent-add-away');
    await waitFor(() => expect(list()).toBeNull());
    expect(door()!.props.accessibilityState).toEqual({expanded: false});
    expect(posts(state)).toEqual([]);
  });

  it('부르지 못하면 까닭과 함께 남고, 다시 열면 까닭은 없다. 글 없이 부르는 길이 없는 옛 서버에서는 입력칸에 「@이름 」을 남긴다', async () => {
    let answer = () => refused(409, 'dm_agent_room_full');
    const state = await openList('dm-jian', doorServer({dmAgents: () => answer()}));
    await press('agent-pick-cometto');
    expect(await screen.findByTestId('agent-add-error')).toBeTruthy();
    await press('agent-add-away');
    await waitFor(() => expect(list()).toBeNull());
    await press('conversation-add-agent');
    expect(screen.queryByTestId('agent-add-error')).toBeNull();
    answer = () => refused(404, 'not_found');
    await press('agent-pick-cometto');
    await waitFor(() => expect(list()).toBeNull());
    expect(written()).toBe('@cometto ');
    expect(posts(state).filter(([end]) => end === 'messages')).toEqual([]);
  });

  it('에이전트가 있으면 ＋ 대신 판에서 고른다. 다시 열어도 대기 상태가 남는다', async () => {
    await enter('dm-duo');
    expect(door()).toBeNull();
    await press('dm-agents-button');
    await press('dm-agents-add');
    const rows = () => within(screen.UNSAFE_getByType(AgentPickList).parent!).queryAllByTestId(/^agent-pick-(?!list$)[a-z]+(-here|-waiting)?$/, HIDDEN).map(row => row.props.testID);
    expect(rows()).toEqual(['agent-pick-cometto-here', 'agent-pick-route', 'agent-pick-dots']);
    await press('agent-pick-route');
    await press('dm-agents-pick-back');
    await press('dm-agents-add');
    expect(rows()).toEqual(['agent-pick-cometto-here', 'agent-pick-route-waiting', 'agent-pick-dots']);
  });
});

describe('＋가 서지 않는 곳', () => {
  const alone = (others: string[]): Room => ({id: 'dm-x', kind: 'dm', others, ...(others.length > 1 ? {admitted: true} : {}), said: said(ME, '적어 둔 글', 4)});
  const visit = async (id: string, over: Doing) => {
    launch(doorServer(over), {conversation: {channelId: id, title: '연 순간의 이름'}});
    await waitFor(() => expect(screen.queryByText('연 순간의 이름', HIDDEN)).toBeNull());
    await screen.findByTestId('composer-input');
    await pass(500);
  };
  it.each(['dm-jian', 'dm-duo', 'ch-ship'])('같은 길로 들어간 %s 에는 선다', async id => {
    await visit(id, {});
    if (id === 'dm-jian') expect(door()).not.toBeNull();
    else {
      expect(door()).toBeNull();
      expect(screen.getByTestId('dm-agents-button').props.accessibilityLabel).toBe('에이전트 1');
    }
  });
  it.each<[string, string, Doing]>([
    ['에이전트와의 1:1', 'dm-x', {rooms: [alone([ROUTE])]}],
    ['나만의 대화', 'dm-x', {rooms: [alone([])]}],
    ['나와 에이전트뿐인 방', 'dm-x', {rooms: [alone([ROUTE, COMETTO])]}],
    ['상대가 나간 대화', 'dm-x', {rooms: [alone(['99999999-1111-4111-8111-111111111111'])]}],
    ['게스트의 1:1', 'dm-jian', {role: 'guest'}],
    ['게스트의 채널', 'ch-ship', {role: 'guest'}],
    ['들어가 있지 않은 채널', 'ch-box', {rooms: [{...SHIP, id: 'ch-box'}]}],
  ])('%s', async (_where, id, over) => {
    await visit(id, over);
    expect(door()).toBeNull();
  });
});

describe('채널', () => {
  it('관리자: 바깥 에이전트는 무엇을 읽게 되는지가 먼저 서고, 넣으면 「여기 있어요」를 보여 준 뒤 걷힌다. 여는 것만으로는 아무것도 읽지 않는다', async () => {
    const state = await enter('ch-ship');
    const asks = () => state.calls.filter(({path}) => /hosted-/.test(path)).length;
    await press('dm-agents-button');
    expect(screen.getByTestId('dm-agents-row-route')).toBeTruthy();
    expect(screen.queryByTestId('dm-agents-answer-all')).toBeNull();
    expect(screen.queryByTestId('dm-agents-evict-route')).toBeNull();
    expect(asks()).toBe(0);
    await press('dm-agents-add');
    await waitFor(() => expect(screen.getByTestId('agent-pick-dots-note')).toHaveTextContent('#배송의 지난 대화까지 읽어요'));
    expect(screen.getByTestId('agent-pick-dots').props.accessibilityLabel).toContain('#배송의 지난 대화까지 읽어요');
    expect(screen.getByTestId('agent-pick-route-here')).toBeTruthy();
    await press('agent-pick-dots');
    await waitFor(() => expect(screen.queryByTestId('agent-pick-dots-here')).not.toBeNull());
    await pass(ADDED_SEEN_MS + 400);
    expect(list()).toBeNull();
    expect(posts(state)).toEqual([['members', {memberId: DOTS, role: 'member'}]]);
  });

  it('관리자가 아니면 팀 에이전트의 줄 대신 관리자에게 말하라고 한다. 서버에 아무것도 넣지 않는다', async () => {
    const state = await openList('ch-ship', doorServer({role: 'member'}));
    expect(await screen.findByTestId('agent-add-notice')).toHaveTextContent(/공간 관리자/);
    expect(screen.getByTestId('agent-pick-route-here')).toBeTruthy();
    expect(screen.queryAllByTestId(/^agent-pick-(cometto|dots)/)).toEqual([]);
    expect(posts(state)).toEqual([]);
  });

  it('내 바깥 에이전트는 넣지 않고 추가를 요청한다. 걷힌 뒤 다시 열면 「승인 기다리는 중」이다', async () => {
    const mine = [{id: PICKLE, displayName: '피클', over: {...OUTSIDE, classification: 'personal', callableBy: 'owner_only', handle: 'pickle'}}];
    const state = await openList('ch-ship', doorServer({role: 'member', crew: mine}));
    await waitFor(() => expect(screen.getByTestId('agent-pick-pickle').props.accessibilityState).toMatchObject({disabled: false}));
    expect(screen.getByTestId('agent-pick-pickle')).toHaveTextContent(/추가 요청/);
    await press('agent-pick-pickle');
    await waitFor(() => expect(list()).toBeNull());
    expect(posts(state)).toEqual([['seat-requests', {channelId: 'ch-ship'}]]);
    await press('dm-agents-button');
    await press('dm-agents-add');
    expect(await screen.findByTestId('agent-pick-pickle-waiting')).toBeTruthy();
  });

  it('바로 넣을 수 없는 채널에는 바깥 에이전트의 줄 대신 까닭이 선다. 서버가 돌리는 에이전트는 그대로 넣는다', async () => {
    await openList('ch-ship', doorServer({guests: true}));
    expect(await screen.findByTestId('agent-add-notice')).toHaveTextContent(/게스트가 있는 채널/);
    expect(screen.queryByTestId('agent-pick-dots')).toBeNull();
    expect(screen.getByTestId('agent-pick-cometto')).toBeTruthy();
  });

  it('넣지 못하면 줄이 돌아오고 까닭이 선다. 허락이 남은 바깥 에이전트는 처음 부를 때 묻는다고 말하고 남는다', async () => {
    let answer = refused(403, 'forbidden');
    const state = await openList('ch-ship', doorServer({crew: [{id: DOTS, displayName: '닷츠', over: {...OUTSIDE, handle: 'dots'}}], add: () => answer}));
    await waitFor(() => expect(screen.getByTestId('agent-pick-dots').props.accessibilityState).toMatchObject({disabled: false}));
    await press('agent-pick-dots');
    expect(await screen.findByTestId('agent-add-error')).toBeTruthy();
    expect(screen.getByTestId('agent-pick-dots')).toBeTruthy();
    answer = jsonResponse(200, {membership: {id: 'ms', workspaceId: WS_ID, channelId: 'ch-ship', memberId: DOTS, role: 'member', joinedAtMs: 1}, hostedApproval: {approved: false}});
    await press('agent-pick-dots');
    await waitFor(() => expect(screen.getByTestId('agent-pick-dots-note')).toHaveTextContent(/처음/));
    await pass(ADDED_SEEN_MS + 400);
    expect(list()).not.toBeNull();
    expect(posts(state).map(([end]) => end)).toEqual(['members', 'members']);
  });
});
