import type {Member} from '@momo/core/lib/api';
import {ApiError} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {TEAM_QUERY_KEY} from '../src/features/aiConnect/AiConnectCard';
import {WorkspacePages} from '../src/features/workspace/add/WorkspacePages';
import type {WorkspacePage} from '../src/nav/state';
import {AccountsOverride, type AccountFailure, type AccountsDoor} from '../src/session/accounts';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {accountsDoor} from './fixtures/accountsDoor';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

// =============================================================================
// 「워크스페이스 추가」 의 장들 (#4289, ADR-0227 D8 · ADR-0243 D9). 지키는 약속:
//   - 만들기 줄은 서버가 운영자라고 답한 뒤에만 선다. 관리자라는 것만으로는 서지 않는다.
//   - 다른 서버의 초대는 아무것도 보내지 않고 그 자리에서 말한다.
//   - 비밀번호는 로그인 화면과 같은 규칙이고, 틀렸다는 답이면 비운다.
//   - 만든 뒤 들어가기가 안 되어도 다시 만들지 않는다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const HERE = 'https://team.example.com';
const CODE = 'Invite-Code-0123456789abcdef';
const SELF: Member = {id: '11111111-1111-4111-8111-111111111111', workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};

type Answer = {status: number; body: unknown};
let answers: Record<string, () => Answer>;
let sent: {method: string; url: string; body: string}[];
let client: QueryClient;

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
const camera = jest.requireMock('expo-camera') as {useCameraPermissions: unknown};

beforeEach(async () => {
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(HERE);
  sessionPort.applyLogin({accessToken: 'access-token-1', refreshToken: 'refresh-token-1', realtimeWebSocketUrl: 'wss://team.example.com/ws', member: SELF});
  sent = [];
  answers = {'GET /v1/provider/link': () => ({status: 200, body: {schema: 'momo.provider_link.v0', configured: false, source: 'none'}})};
  globalThis.fetch = jest.fn(async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const [method, url] = [init?.method ?? 'GET', String(input)];
    sent.push({method, url, body: String(init?.body ?? '')});
    const answer = answers[`${method} ${url.replace(HERE, '')}`];
    if (answer === undefined) throw new TypeError('Network request failed');
    const {status, body} = answer();
    return {ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: {get: () => 'application/json'}};
  }) as unknown as typeof fetch;
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity, staleTime: Infinity}}});
  await setReduceMotion(true);
});
afterEach(() => {
  cleanup();
  client.clear();
  releaseReduceMotion();
  jest.restoreAllMocks();
});

const onBack = jest.fn();
async function open(page: WorkspacePage, door: AccountsDoor = accountsDoor(), role = 'owner') {
  onBack.mockClear();
  client.setQueryData(['roster', WS], [{...SELF, status: 'active', role, email: 'jihu@example.com'}]);
  render(
    <QueryClientProvider client={client}>
      <SessionProvider member={SELF}>
        <AccountsOverride.Provider value={door}>
          <WorkspacePages page={page} onBack={onBack} />
        </AccountsOverride.Provider>
      </SessionProvider>
    </QueryClientProvider>,
  );
  // 운영자인지 묻는 읽기가 끝날 때까지 기다린다. 「서지 않는다」 가 아직 안 온 답 덕에 초록이면 안 된다.
  const asks = page.kind === 'add' && (role === 'owner' || role === 'admin');
  await waitFor(() => expect(client.getQueryState(TEAM_QUERY_KEY)?.fetchStatus ?? 'idle').toBe('idle'));
  if (asks) await waitFor(() => expect(client.getQueryState(TEAM_QUERY_KEY)?.status).not.toBe('pending'));
  await act(async () => {});
  return door;
}

const press = async (testID: string) => {
  await act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
};
const type = async (testID: string, text: string) => {
  await act(async () => {
    fireEvent.changeText(screen.getByTestId(testID), text);
  });
};
const lockedOf = (testID: string) => (screen.getByTestId(testID).props.accessibilityState as {disabled: boolean}).disabled;
const failure = () => screen.getByTestId('workspace-add-failure');

describe('고르기', () => {
  it('운영자에게는 만들기까지 네 줄이 선다', async () => {
    await open({kind: 'add'});
    for (const id of ['join', 'scan', 'sign-in', 'create']) expect(screen.getByTestId(`workspace-add-${id}`)).toBeTruthy();
  });

  it('관리자여도 서버가 운영자가 아니라고 하면 만들기가 서지 않는다', async () => {
    answers['GET /v1/provider/link'] = () => ({status: 403, body: {error: {code: 'forbidden', message: 'instance operator required'}}});
    await open({kind: 'add'}, accountsDoor(), 'admin');
    expect(sent.some(one => one.url.endsWith('/v1/provider/link'))).toBe(true);
    expect(screen.queryByTestId('workspace-add-create')).toBeNull();
    expect(screen.getByTestId('workspace-add-join')).toBeTruthy();
  });

  it('답을 못 받았을 때도 서지 않는다', async () => {
    delete answers['GET /v1/provider/link'];
    await open({kind: 'add'});
    expect(screen.queryByTestId('workspace-add-create')).toBeNull();
  });

  it('보통 멤버면 묻지도 않는다', async () => {
    await open({kind: 'add'}, accountsDoor(), 'member');
    expect(sent.filter(one => one.url.endsWith('/v1/provider/link'))).toEqual([]);
    expect(screen.queryByTestId('workspace-add-create')).toBeNull();
  });

  it('걸음의 ‹ 는 고르는 장으로, 고르는 장의 ‹ 는 밖으로 간다', async () => {
    await open({kind: 'add'});
    await press('workspace-add-sign-in');
    expect(screen.getByTestId('workspace-sign-in')).toBeTruthy();
    await press('workspace-sign-in-back');
    expect(screen.queryByTestId('workspace-sign-in')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    await press('workspace-add-page-back');
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('QR 찍기', () => {
  const allow = (granted: boolean) =>
    jest.spyOn(camera as never, 'useCameraPermissions' as never).mockReturnValue([null, async () => ({granted}), async () => ({granted})] as never);
  const scan = async (data: string) => {
    await open({kind: 'add'});
    await press('workspace-add-scan');
    await act(async () => {
      fireEvent(screen.getByTestId('qr-camera-view'), 'barcodeScanned', {data});
    });
  };

  it('카메라를 못 쓰면 설정으로 가는 안내가 선다', async () => {
    allow(false);
    await open({kind: 'add'});
    await press('workspace-add-scan');
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(screen.getByTestId('workspace-scan-denied')).toHaveTextContent(/카메라를 쓸 수 없어 QR을 찍지 못해요/);
  });

  it('초대 QR 이면 그 초대가 든 참여 장이 선다', async () => {
    allow(true);
    await scan(`${HERE}/join?code=${CODE}`);
    expect(screen.getByTestId('workspace-invite-server')).toHaveTextContent('team.example.com 초대');
    expect(sent.filter(one => one.method !== 'GET')).toEqual([]);
  });

  it.each([
    ['로그인 QR', `oort://link?server=${encodeURIComponent(HERE)}&token=example-token`, '로그인 QR로는 아직 추가할 수 없어요. 「이미 계정이 있어요」를 눌러 주세요.'],
    // 데스크탑을 로그인시키는 화면은 폰에 없다(ADR-0237). 생길 때까지는 로그인 화면의 스캐너처럼 「그 밖」 과 같은 말이다.
    ['데스크탑 로그인 QR', 'oort://desktop-login?token=example-token', '이 QR은 oort 초대나 기기 연결 QR이 아니에요.'],
    ['코드가 잘린 초대', `${HERE}/join`, '초대 QR이 온전하지 않아요.'],
    ['그 밖', 'https://elsewhere.example.org/menu', '이 QR은 oort 초대나 기기 연결 QR이 아니에요.'],
  ])('%s: 아무 데도 보내지 않고 한 줄로 말한다', async (_, data, line) => {
    allow(true);
    await scan(data);
    expect(screen.getByTestId('workspace-scan-unread')).toHaveTextContent(line);
    expect(sent.filter(one => !one.url.endsWith('/v1/provider/link'))).toEqual([]);
  });
});

describe('초대로 참여', () => {
  const link = (server: string) => ({kind: 'join' as const, serverUrl: server, inviteCode: CODE});

  it('어느 서버의 초대인지 보이고, 이메일과 비밀번호로 참여한다. 코드는 화면에 없다', async () => {
    const door = await open(link(HERE));
    expect(screen.getByTestId('workspace-invite-server')).toHaveTextContent('team.example.com 초대');
    expect(JSON.stringify(screen.toJSON())).not.toContain(CODE);
    expect(screen.getByTestId('workspace-email').props.value).toBe('jihu@example.com');
    expect(lockedOf('workspace-join-submit')).toBe(true);
    await type('workspace-password', 'a-new-example');
    await press('workspace-join-submit');
    expect(door.addByInvite).toHaveBeenCalledWith({code: CODE, email: 'jihu@example.com', password: 'a-new-example', server: HERE});
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('코드만 든 초대는 서버를 적지 않고 넘긴다', async () => {
    const door = await open(link(''));
    await type('workspace-password', 'a-new-example');
    await press('workspace-join-submit');
    expect(door.addByInvite).toHaveBeenCalledWith(expect.objectContaining({server: undefined}));
  });

  it('다른 서버의 초대면 칸이 서지 않고, 아무것도 보내지 않는다', async () => {
    const door = await open(link('https://other.example.com'));
    expect(screen.getByTestId('workspace-invite-problem')).toHaveTextContent('이 앱은 지금 한 서버의 워크스페이스만 함께 써요.');
    expect(screen.queryByTestId('workspace-password')).toBeNull();
    expect(screen.queryByTestId('workspace-join-submit')).toBeNull();
    expect(door.addByInvite).not.toHaveBeenCalled();
    expect(sent.filter(one => one.url.includes('other.example.com'))).toEqual([]);
  });

  it('붙여 넣은 링크는 바로 읽고, 치는 글은 「이동」 을 눌러야 읽는다', async () => {
    await open({kind: 'add'});
    await press('workspace-add-join');
    await type('workspace-invite-input', `여기로 오세요 ${HERE}/join?code=${CODE} 내일 봐요`);
    expect(screen.getByTestId('workspace-invite-server')).toHaveTextContent('team.example.com 초대');
    await press('workspace-invite-clear');
    let typed = '';
    for (const letter of 'team') {
      typed += letter;
      await type('workspace-invite-input', typed);
    }
    expect(screen.queryByTestId('workspace-invite-problem')).toBeNull();
    await type('workspace-invite-input', 'team.example.com');
    await act(async () => {
      fireEvent(screen.getByTestId('workspace-invite-input'), 'submitEditing');
    });
    expect(screen.getByTestId('workspace-invite-problem')).toHaveTextContent('초대 링크를 넣어 주세요. 계정이 있으면 뒤로 가서 로그인해 주세요.');
  });

  it('시스템의 붙여 넣기 단추로 넣는다', async () => {
    await open({kind: 'add'});
    await press('workspace-add-join');
    await act(async () => {
      fireEvent(screen.getByTestId('workspace-invite-paste'), 'press', {type: 'text', text: `oort://join?server=${encodeURIComponent(HERE)}&code=${CODE}`});
    });
    expect(screen.getByTestId('workspace-invite-server')).toBeTruthy();
  });

  it('끝난 초대는 그렇게 말하고, 적은 것은 둔다. 서버의 글은 옮기지 않는다', async () => {
    await open(link(HERE), accountsDoor({
      addByInvite: jest.fn(async () => ({ok: false, reason: 'refused', cause: new ApiError(410, 'invite code has expired')})) as never,
    }));
    await type('workspace-password', 'a-new-example');
    await press('workspace-join-submit');
    expect(failure()).toHaveTextContent(/이 초대는 지금 쓸 수 없어요/);
    expect(failure()).toHaveTextContent(/만료된 초대예요/);
    expect(JSON.stringify(screen.toJSON())).not.toContain('has expired');
    expect(screen.getByTestId('workspace-password').props.value).toBe('a-new-example');
    expect(onBack).not.toHaveBeenCalled();
  });
});

describe('이미 계정이 있어요', () => {
  it('영문 이름까지 다 적어야 눌리고, 적은 곳으로 로그인한다', async () => {
    const door = accountsDoor();
    await open({kind: 'add'}, door);
    await press('workspace-add-sign-in');
    await type('workspace-password', 'example');
    expect(lockedOf('workspace-sign-in-submit')).toBe(true);
    await type('workspace-slug', ' paper-boat ');
    await press('workspace-sign-in-submit');
    expect(door.addByLogin).toHaveBeenCalledWith({workspace: 'paper-boat', email: 'jihu@example.com', password: 'example'});
  });

  it('비밀번호 칸은 가려져 있고 드러내는 단추가 없으며, 암호 자동 채우기의 짝이 붙는다', async () => {
    await open({kind: 'signIn', workspaceId: 'ws-2', name: '종이배 스튜디오', slug: 'paper-boat'});
    const password = screen.getByTestId('workspace-password').props;
    expect(password).toMatchObject({secureTextEntry: true, textContentType: 'password', autoCapitalize: 'none', autoCorrect: false});
    expect(screen.getByTestId('workspace-email').props).toMatchObject({textContentType: 'username', keyboardType: 'email-address'});
    expect(screen.queryByText('보기')).toBeNull();
  });

  it('다시 로그인은 그 워크스페이스로 채워져 있고, 번호로 들어간다', async () => {
    const door = await open({kind: 'signIn', workspaceId: 'ws-2', name: '종이배 스튜디오', slug: 'paper-boat'});
    expect(screen.getByTestId('workspace-sign-in-title')).toHaveTextContent('종이배 스튜디오에 들어가기');
    expect(screen.getByTestId('workspace-place').props.accessibilityLabel).toBe('영문 이름, paper-boat');
    expect(screen.queryByTestId('workspace-slug')).toBeNull();
    await type('workspace-password', 'example');
    await press('workspace-sign-in-submit');
    expect(door.addByLogin).toHaveBeenCalledWith({workspace: 'ws-2', email: 'jihu@example.com', password: 'example'});
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('맞지 않으면 까닭을 말하고 비밀번호만 비운다', async () => {
    await open({kind: 'signIn', workspaceId: 'ws-2', name: '종이배 스튜디오', slug: null}, accountsDoor({
      addByLogin: jest.fn(async () => ({ok: false, reason: 'refused', cause: new ApiError(401, 'invalid credentials')})) as never,
    }));
    await type('workspace-email', 'someone@example.com');
    await type('workspace-password', 'example');
    await press('workspace-sign-in-submit');
    expect(failure()).toHaveTextContent('이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.');
    expect(screen.getByTestId('workspace-password').props.value).toBe('');
    expect(screen.getByTestId('workspace-email').props.value).toBe('someone@example.com');
    expect(onBack).not.toHaveBeenCalled();
  });

  it.each<[AccountFailure, RegExp]>([
    ['full', /아홉 개까지/],
    ['samePlace', /먼저 그 계정에서 로그아웃해 주세요/],
    ['unreachable', /서버에 닿지 못했어요/],
    ['closed', /지금은 워크스페이스를 추가할 수 없어요/],
  ])('다른 까닭: %s', async (reason, line) => {
    await open({kind: 'signIn', workspaceId: 'ws-2', name: '', slug: null}, accountsDoor({addByLogin: jest.fn(async () => ({ok: false, reason})) as never}));
    await type('workspace-password', 'example');
    await press('workspace-sign-in-submit');
    expect(failure()).toHaveTextContent(line);
    expect(screen.getByTestId('workspace-password').props.value).toBe('example');
  });
});

describe('새 워크스페이스 만들기', () => {
  const fill = async (name: string, slug: string) => {
    await press('workspace-add-create');
    await type('workspace-name', name);
    await type('workspace-slug', slug);
  };
  const made = () => sent.filter(one => one.method === 'POST' && one.url.endsWith('/v1/workspaces'));

  it('영문 이름은 비어 있고, 쓸 수 없는 모양이면 눌리지 않는다', async () => {
    await open({kind: 'add'});
    await press('workspace-add-create');
    expect(screen.getByTestId('workspace-slug').props.value).toBe('');
    expect(screen.getByTestId('workspace-slug-rule')).toHaveTextContent('영문 소문자 · 숫자 · 하이픈');
    await type('workspace-name', '겨울 공방');
    await type('workspace-slug', '겨울');
    expect(lockedOf('workspace-create-submit')).toBe(true);
    await type('workspace-slug', 'winter-studio');
    expect(lockedOf('workspace-create-submit')).toBe(false);
  });

  it('만든 뒤 비밀번호를 한 번 묻고 그 워크스페이스로 들어간다. 안 되어도 다시 만들지 않는다', async () => {
    answers['POST /v1/workspaces'] = () => ({status: 201, body: {workspaceId: 'ws-made', slug: 'winter-studio', name: '겨울 공방'}});
    const login = jest.fn(async () => ({ok: true, value: {key: 'new', existing: false}}) as never);
    login.mockResolvedValueOnce({ok: false, reason: 'unreachable'} as never);
    await open({kind: 'add'}, accountsDoor({addByLogin: login as never}));
    await fill('겨울 공방', 'winter-studio');
    await press('workspace-create-submit');
    expect(screen.getByText('겨울 공방')).toBeTruthy();
    expect(onBack).not.toHaveBeenCalled();
    await type('workspace-password', 'example');
    await press('workspace-made-submit');
    expect(failure()).toHaveTextContent(/서버에 닿지 못했어요/);
    await press('workspace-made-submit');
    expect(login).toHaveBeenCalledTimes(2);
    expect(login).toHaveBeenLastCalledWith({workspace: 'ws-made', email: 'jihu@example.com', password: 'example'});
    expect(made()).toHaveLength(1);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, '이미 쓰는 영문 이름이에요. 다른 이름을 넣어 주세요.'],
    [403, '새 워크스페이스는 이 서버의 운영자만 만들 수 있어요.'],
  ])('서버가 %i 로 거절하면 그 까닭을 말하고 적은 것은 둔다', async (status, line) => {
    answers['POST /v1/workspaces'] = () => ({status, body: {error: {code: 'no', message: 'server words'}}});
    await open({kind: 'add'});
    await fill('겨울 공방', 'winter-studio');
    await press('workspace-create-submit');
    expect(failure()).toHaveTextContent(line);
    expect(screen.getByTestId('workspace-slug').props.value).toBe('winter-studio');
    expect(JSON.stringify(screen.toJSON())).not.toContain('server words');
  });
});

it('멤버 초대는 설정과 같은 장이고, ‹ 는 「설정으로 돌아가기」 라고 하지 않는다', async () => {
  await open({kind: 'invite'});
  expect(screen.getByTestId('invite-page')).toBeTruthy();
  expect(screen.getByTestId('settings-back').props.accessibilityLabel).toBe('뒤로');
  await press('settings-back');
  expect(onBack).toHaveBeenCalledTimes(1);
});
