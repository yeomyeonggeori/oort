import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme, type ColorScheme} from '../src/design/theme';
import {controlLook, lightPalette} from '../src/design/tokens';
import {channelListText, spokenChannels} from '../src/features/agents/channelTags';
import AppShell from '../src/shell/AppShell';
import {
  __resetSessionStore,
  sessionPort,
} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {
  installAppClock,
  SHELL_WAIT_TEST_TIMEOUT_MS,
} from './fixtures/fakeClock';

// =============================================================================
// 「에이전트」 — 폰에서 에이전트를 부린다 (goal RN-A1).
//
// Everything below the `fetch` mock is real: the core's decoders, the core's
// agent judgements, the react-query wiring, the pure row model, the views. What
// is faked is one thing — what the server answered — and the shapes it answers
// with are `server-rust`'s own, measured 2026-08-03:
//
//   * a roster row CARRIES pause state (goal SRV-R2), so 상태 costs no request at
//     all — and against a server whose roster predates that field the list says
//     상태를 볼 수 없음 rather than guessing (`ROSTER_WITHOUT_PAUSED`);
//   * a work session carries `hostId` and nothing else about the machine, so the
//     ADR-0137 D5 host tier is a join against `GET …/work-hosts`;
//   * `PUT …/agents/{id}/pause` answers with the whole stored profile.
//
// The roster is the awkward one again: two 김인턴, one human and one agent.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const KIM_AGENT = 'cccccccc-1111-4111-8111-cccccccccccc';
const HERMES = 'dddddddd-1111-4111-8111-dddddddddddd';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function rosterMember(over: Record<string, unknown>): Record<string, unknown> {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

/**
 * 명부가 답하는 모양 (goal SRV-R2). `paused`는 **에이전트 행에만** 실린다 —
 * 사람에게는 그런 상태가 없고, 서버는 `CASE WHEN m.kind = 'agent'`로 그것을
 * 인코딩한다. 사람 행에 이 키를 넣지 않는 것이 이 픽스처의 요점 중 하나다.
 */
const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  rosterMember({
    id: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
    displayName: '김인턴',
    handle: 'intern-kim',
  }),
  rosterMember({
    id: KIM_AGENT,
    kind: 'agent',
    displayName: '김인턴',
    handle: 'kim-intern',
    channelCount: 2,
    channelIds: ['ch-general', 'ch-secret'],
    agentModel: 'gpt-5.6',
    paused: false,
  }),
  rosterMember({
    id: HERMES,
    kind: 'agent',
    displayName: '헤르메스',
    handle: 'hermes',
    paused: false,
  }),
];

/**
 * 같은 명부에서 `paused`만 빠진 것 — `paused` 프로젝션 이전의 서버.
 *
 * 이 배열이 있는 이유는 goal RN-C1이 목록의 프로필 N+1을 걷어냈기 때문이다. 그
 * 전에는 에이전트당 403이 「상태를 볼 수 없음」을 만들었는데, 이제 그 문장이 나오는
 * 자리는 **명부가 그 사실을 싣지 않는 서버**뿐이다. 그 갈래가 사라지지 않았음을
 * 이것으로 잠근다 — 모르는 것을 「활성」으로 채우는 순간이 이 화면이 조용히
 * 거짓말을 시작하는 순간이다.
 */
const ROSTER_WITHOUT_PAUSED = ROSTER.map(member => {
  const copy: Record<string, unknown> = {...member};
  delete copy.paused;
  return copy;
});

const CHANNELS = [
  {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
];

const PROFILE = {
  agentMemberId: KIM_AGENT,
  workspaceId: WS,
  instructions: '검증 없이 머지하지 않는다.',
  modelPref: 'claude-opus-5',
  enabledTools: [],
  triggers: {mention: true},
  paused: false,
  version: 3,
  updatedBy: SELF_ID,
  updatedAtMs: 1_700_000_000_000,
};

const WORK_SESSIONS = [
  {
    // The agent's own session, on a DESKTOP host: the one that dies if the
    // machine is turned off.
    id: 'SESSION-APP',
    workspaceId: WS,
    channelId: 'ch-general',
    memberId: KIM_AGENT,
    hostId: 'HOST-APP',
    rootMessageId: 'm-1',
    tool: 'codex',
    label: '타임라인 리팩터링',
    status: 'running',
    observation: 'open',
    observerGrantCount: 0,
    remoteAttachAvailable: false,
    remoteDisplayAvailable: false,
    startedAtMs: 1_700_000_000_000,
  },
  {
    // Same agent, always-on host, still going.
    id: 'SESSION-CLOUD',
    workspaceId: WS,
    channelId: 'ch-general',
    memberId: KIM_AGENT,
    hostId: 'HOST-CLOUD',
    rootMessageId: 'm-2',
    tool: 'claude',
    label: '야간 배치',
    status: 'running',
    observation: 'open',
    observerGrantCount: 0,
    remoteAttachAvailable: false,
    remoteDisplayAvailable: false,
    startedAtMs: 1_699_000_000_000,
  },
  {
    // Same agent, desktop host, ALREADY OVER. The row that used to warn — in
    // orange — that turning a computer off would stop work that had finished.
    id: 'SESSION-DONE',
    workspaceId: WS,
    channelId: 'ch-general',
    memberId: KIM_AGENT,
    hostId: 'HOST-APP',
    rootMessageId: 'm-4',
    tool: 'codex',
    label: '어제 끝난 작업',
    status: 'ended',
    observation: 'open',
    observerGrantCount: 0,
    remoteAttachAvailable: false,
    remoteDisplayAvailable: false,
    startedAtMs: 1_698_000_000_000,
    endedAtMs: 1_698_000_100_000,
  },
  {
    // Someone else's. Must never appear under this agent.
    id: 'SESSION-HUMAN',
    workspaceId: WS,
    channelId: 'ch-general',
    memberId: SELF_ID,
    hostId: 'HOST-APP',
    rootMessageId: 'm-3',
    tool: 'codex',
    label: '내가 연 세션',
    status: 'running',
    observation: 'open',
    observerGrantCount: 0,
    remoteAttachAvailable: false,
    remoteDisplayAvailable: false,
    startedAtMs: 1_700_000_000_000,
  },
];

const WORK_HOSTS = [
  {
    id: 'HOST-APP',
    workspaceId: WS,
    scope: 'member',
    ownerMemberId: SELF_ID,
    type: 'app',
    displayName: '지후의 맥',
    publicKey: 'k',
    capabilities: {},
    createdAtMs: 0,
    online: true,
  },
  {
    id: 'HOST-CLOUD',
    workspaceId: WS,
    scope: 'workspace',
    ownerMemberId: SELF_ID,
    type: 'cloud',
    displayName: 'oort 클라우드',
    publicKey: 'k',
    capabilities: {},
    createdAtMs: 0,
    online: true,
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface RouteOverrides {
  /** 이 서버의 명부. 기본은 `paused`를 싣는 현행 서버다. */
  roster?: () => Response | Promise<Response>;
  profile?: (agentId: string) => Response | Promise<Response>;
  pause?: (body: unknown) => Response | Promise<Response>;
  allowedModels?: () => Response | Promise<Response>;
  workSessions?: () => Response | Promise<Response>;
  workHosts?: () => Response | Promise<Response>;
  /** 「기본 AI」 표. 기본은 운영자가 아닌 사람이 받는 403이다. */
  defaultAi?: () => Response | Promise<Response>;
  /** 이 서버의 채널 목록(사이드바가 그리는 것). 기본은 #general 하나. */
  channels?: () => unknown[];
}

/**
 * What the fixture believes it has stored.
 *
 * The fixture REMEMBERS what was written, because the screen re-reads the
 * profile after a successful pause (`onSettled` invalidates). A mock that kept
 * answering `paused: false` would make the switch snap back a moment later, and
 * the test would be asserting the fixture's amnesia rather than the client.
 */
let storedPaused = PROFILE.paused;

function setStoredPaused(value: boolean): void {
  storedPaused = value;
}

function installFetch(overrides: RouteOverrides = {}): jest.Mock {
  const mock = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/pause')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (overrides.pause) return overrides.pause(body);
      setStoredPaused(body.paused);
      return jsonResponse(200, {profile: {...PROFILE, paused: storedPaused, version: 4}});
    }
    if (url.includes('/provider/default-ai')) {
      return overrides.defaultAi ? overrides.defaultAi() : jsonResponse(403, {error: {message: 'operator required'}});
    }
    if (url.includes('/allowed-models')) {
      return overrides.allowedModels
        ? overrides.allowedModels()
        : jsonResponse(200, {allowedAgentModels: ['claude-opus-5', 'gpt-5.6']});
    }
    if (url.includes('/profile')) {
      const agentId = url.split('/agents/')[1].split('/')[0];
      if (overrides.profile) return overrides.profile(agentId);
      // Only 김인턴 is one this person may read. 헤르메스 answers 403, which is
      // a PERMISSION and not a fault — the exact case the roster cannot express.
      return agentId === KIM_AGENT
        ? jsonResponse(200, {profile: {...PROFILE, paused: storedPaused}})
        : jsonResponse(403, {error: {message: 'agent owner or workspace admin required'}});
    }
    if (url.includes('/work-sessions')) {
      return overrides.workSessions
        ? overrides.workSessions()
        : jsonResponse(200, {workSessions: WORK_SESSIONS});
    }
    if (url.includes('/work-hosts')) {
      return overrides.workHosts
        ? overrides.workHosts()
        : jsonResponse(200, {workHosts: WORK_HOSTS});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {channels: overrides.channels ? overrides.channels() : CHANNELS});
    }
    if (url.includes('/roster')) {
      return overrides.roster
        ? overrides.roster()
        : jsonResponse(200, {members: ROSTER});
    }
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/dms')) {
      return jsonResponse(200, {
        channel: {
          id: 'ch-dm-kim',
          workspaceId: WS,
          kind: 'dm',
          muted: false,
          memberIds: [SELF_ID, KIM_AGENT],
        },
        created: true,
      });
    }
    throw new Error(`unrouted request: ${url}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

let queryClient: QueryClient | null = null;

/**
 * 셸 하나. `scheme` 을 주면 그 스킴에 **못 박아** 그린다 — 색을 재는 테스트만
 * 그것을 쓴다. 스킴을 안 주면 기기가 말하는 것을 따르고(앱과 같다), 색을 재지 않는
 * 테스트에는 그쪽이 맞다.
 */
function renderShell(scheme?: ColorScheme) {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      mutations: {retry: false, gcTime: 0},
    },
  });
  const shell = <AppShell member={SELF} />;
  return render(
    <QueryClientProvider client={queryClient}>
      {scheme === undefined ? shell : <FixedScheme scheme={scheme}>{shell}</FixedScheme>}
    </QueryClientProvider>,
  );
}

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  installAppClock();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  storedPaused = PROFILE.paused;
  sessionPort.applyLogin(LOGIN_BODY);
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  jest.useRealTimers();
});

async function openAgentsTab(scheme?: ColorScheme) {
  renderShell(scheme);
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  // 탭이던 것이 + 메뉴의 행이 되었다 (ADR-0189 D1, #2714 → #2750).
  fireEvent.press(screen.getByTestId('shell-plus'));
  fireEvent.press(screen.getByTestId('plus-menu-ai'));
  fireEvent.press(screen.getByTestId('ai-row-agents'));
  await waitFor(() => expect(screen.getByTestId('agents-list')).toBeTruthy());
}

describe('the 에이전트 tab exists at all', () => {
  it('is reached from the + menu, and does not fetch anything until it is opened', async () => {
    // The whole point of the lazy mount: a person who never opens this tab must
    // not pay for the ledger, the host registry and one profile read per agent.
    const fetchMock = installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.getByTestId('shell-plus')).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/work-sessions')),
    ).toBe(false);

    // 탭이던 것이 + 메뉴의 행이 되었다 (ADR-0189 D1, #2714 → #2750).

    fireEvent.press(screen.getByTestId('shell-plus'));

    fireEvent.press(screen.getByTestId('plus-menu-ai'));
    fireEvent.press(screen.getByTestId('ai-row-agents'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes('/work-sessions')),
      ).toBe(true),
    );
  });

  it('lists the agents from the ROSTER, and no humans', async () => {
    installFetch();
    await openAgentsTab();
    // Both agents, neither human. 김인턴 appears once here even though the
    // workspace holds two of them, because the human one is not an agent.
    expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).toBeTruthy();
    expect(screen.getByTestId(`agent-row-${HERMES}`)).toBeTruthy();
    expect(screen.queryByText('한지후')).toBeNull();
    expect(screen.getAllByText('김인턴')).toHaveLength(1);
  });

  it('빈 목록의 첫 줄은 한 문장이라 마침표가 없다 (#8126 8번)', async () => {
    installFetch({roster: () => jsonResponse(200, {members: ROSTER.filter(member => member.kind !== 'agent')})});
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-ai'));
    fireEvent.press(screen.getByTestId('ai-row-agents'));
    await waitFor(() => expect(screen.getByTestId('agents-empty')).toBeTruthy());
    expect(within(screen.getByTestId('agents-empty')).getByText('아직 에이전트가 없어요')).toBeTruthy();
  });

  it('draws the agent avatar (not a dot) at the head of each row (#3821)', async () => {
    installFetch();
    await openAgentsTab();
    for (const id of [KIM_AGENT, HERMES]) {
      const row = screen.getByTestId(`agent-row-${id}`);
      expect(within(row).getByTestId('avatar-agent', {includeHiddenElements: true})).toBeTruthy();
    }
  });
});

describe('a row says what state the agent is in', () => {
  it('names 활성, the channels it is in, and the ledger it read', async () => {
    const fetchMock = installFetch();
    await openAgentsTab();
    // 명부가 상태를 실어 주므로 목록은 프로필을 **한 번도** 읽지 않는다
    // (goal RN-C1). 예전에는 에이전트당 한 번이었고, 일반 멤버에게는 그 한 번이
    // 전부 403이었다.
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/profile')),
    ).toHaveLength(0);
    // 상태는 명부와 함께 **이미** 와 있다 — 기다릴 것은 원장(ledger)뿐이다.
    // 예전에는 프로필 왕복이 그 대기를 대신 만들어 줬고, 그것이 사라지면서
    // 이 `waitFor`의 대상도 실제로 늦게 오는 것으로 바뀌었다.
    expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).toHaveTextContent(/활성/);
    await waitFor(() =>
      expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).toHaveTextContent(
        /작업 세션 2개 실행 중/,
      ),
    );
    const row = screen.getByTestId(`agent-row-${KIM_AGENT}`);
    // Two of this agent's three sessions are running; the finished one is not
    // counted. And the word is 작업 세션, never the web's 작업 중 — see below.
    expect(row).toHaveTextContent(/#general/);
    // ch-secret is a membership this client cannot name; it is COUNTED, never
    // dropped and never invented (`channelPlacement.unresolved`).
    expect(row).toHaveTextContent(/그 밖에 1곳/);
  });

  it('does not call the session ledger 「작업 중」 (R1 High-2)', async () => {
    // Web's 작업 중 means an OPEN TURN on the realtime rail, and it explicitly
    // excludes a turn parked on an approval. Measured on server-rust: a
    // work_session stays `running` for the whole duration of an approval hold
    // (no FK between work_session and agent_run; approvals write neither), so
    // borrowing the word would claim an agent is working while it waits on a
    // person — the exact thing the web module forbids.
    installFetch();
    await openAgentsTab();
    const row = screen.getByTestId(`agent-row-${KIM_AGENT}`);
    await waitFor(() => expect(row).toHaveTextContent(/세션 실행 중/));
    expect(row).not.toHaveTextContent(/작업 중/);
  });

  it('says 일시정지 when the ROSTER says so, without asking anything else', async () => {
    // 이 단정은 goal RN-C1에서 **고쳐졌지, 지워지지 않았다.** 예전에는 같은
    // 사실을 `GET …/agents/{id}/profile`에서 읽었다. 컬럼도 값도 그대로이고,
    // 바뀐 것은 그것이 이미 손에 있는 목록에 실려 온다는 것뿐이다.
    const fetchMock = installFetch({
      roster: () =>
        jsonResponse(200, {
          members: ROSTER.map(member =>
            member.id === KIM_AGENT ? {...member, paused: true} : member,
          ),
        }),
    });
    await openAgentsTab();
    await waitFor(() =>
      expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).toHaveTextContent(
        /일시정지/,
      ),
    );
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/profile')),
    ).toHaveLength(0);
  });

  it('읽을 수 없는 paused 는 필드만 버리고 행은 남긴다 (2R M4)', async () => {
    // 이 goal의 첫 판은 불리언이 아닌 `paused`를 만나면 **행 전체를 버렸다**.
    // 컬럼 하나를 못 읽는 것과 그 멤버가 없는 것은 같은 진술이 아니고, 후자는
    // 훨씬 큰 거짓말이다 — 목록은 「아직 에이전트가 없습니다」라고 말하게 되고,
    // 바로 거기 있는 에이전트가 화면에서 사라진다.
    //
    // 필드만 버리면 이미 있는 갈래로 착지한다: 명부가 그 사실을 싣지 않은 것과
    // 같은 자리, 즉 「상태를 볼 수 없음」이다. 절대 일어나면 안 되는 것은 문자열
    // `"false"`가 truthy로 살아남는 것뿐이다.
    installFetch({
      roster: () =>
        jsonResponse(200, {
          members: ROSTER.map(member =>
            member.id === KIM_AGENT ? {...member, paused: 'false'} : member,
          ),
        }),
    });
    await openAgentsTab();
    const row = screen.getByTestId(`agent-row-${KIM_AGENT}`);
    expect(row).toBeTruthy();
    expect(row).toHaveTextContent(/상태를 볼 수 없음/);
    // 그리고 「활성」도 「일시정지」도 아니다 — 읽지 못한 것을 어느 쪽으로도 접지
    // 않는다.
    expect(row).not.toHaveTextContent(/활성/);
    expect(row).not.toHaveTextContent(/일시정지/);
  });

  // #6826 (장면 K-10): 기본 신원(코메토)이 잠든 동안 목록 줄에 상태 글이 서고 행의 이름도 그것을 말한다. 깨어났거나
  // 서버가 판정을 적지 않았으면 없다. 다른 에이전트 줄은 변화 0.
  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ] as const)('기본 신원 asleep=%s → 잠든 상태 글 %s', async (asleep, shown) => {
    installFetch({
      roster: () =>
        jsonResponse(200, {
          members: ROSTER.map(member =>
            member.id === HERMES
              ? {...member, displayName: '코메토', handle: 'cometto', defaultIdentity: true, ...(asleep === undefined ? {} : {asleep})}
              : member,
          ),
        }),
    });
    await openAgentsTab();
    const sentence = '정해진 말만 해요 · AI를 붙이면 깨어나요';
    const row = await waitFor(() => screen.getByTestId(`agent-row-${HERMES}`));
    if (shown) {
      expect(within(row).getByTestId(`agent-asleep-${HERMES}`)).toHaveTextContent(sentence);
      expect(row.props.accessibilityLabel).toContain(sentence);
    } else {
      expect(within(row).queryByTestId(`agent-asleep-${HERMES}`)).toBeNull();
      expect(row).not.toHaveTextContent(/정해진 말만/);
    }
    expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).not.toHaveTextContent(/정해진 말만/);
  });

  it('says 상태를 볼 수 없음 when the roster does not carry the fact', async () => {
    // 예전에는 이 문장이 **403 때문에** 나왔다(에이전트당 한 번의 거절). 이제
    // 그 문장이 나오는 자리는 명부가 `paused`를 싣지 않는 서버 하나뿐이고,
    // 여기서 지키는 것은 같은 성질이다: 모르는 것을 「활성」으로 채우지 않는다.
    // 그리고 모른다고 말하기 위해 요청을 더 쏘지도 않는다.
    const fetchMock = installFetch({
      roster: () => jsonResponse(200, {members: ROSTER_WITHOUT_PAUSED}),
    });
    await openAgentsTab();
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/profile')),
    ).toHaveLength(0);
    await waitFor(() =>
      expect(screen.getByTestId(`agent-row-${HERMES}`)).toHaveTextContent(
        /상태를 볼 수 없음/,
      ),
    );
  });

  it('says the ledger is missing rather than claiming nothing is running', async () => {
    installFetch({
      workSessions: () => jsonResponse(500, {error: {message: 'boom'}}),
    });
    await openAgentsTab();
    await waitFor(() =>
      expect(screen.getByTestId('agent-sessions-error')).toBeTruthy(),
    );
    expect(screen.getByTestId('agent-sessions-error')).toHaveTextContent(
      /실행 중인 세션만 지금 알 수 없어요\./,
    );
    // The list itself is unharmed.
    expect(screen.getByTestId(`agent-row-${KIM_AGENT}`)).toBeTruthy();
    expect(screen.queryByText(/boom/)).toBeNull();
  });
});

describe('폰 에이전트 상세 (owner 2026-10-16)', () => {
  const THREE_CHANNELS = () => [
    {id: 'ch-agent-lab', workspaceId: WS, kind: 'public', name: 'agent-lab', muted: false},
    {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
    {id: 'ch-grokbot', workspaceId: WS, kind: 'public', name: 'grokbot-lab', muted: false},
  ];
  const ROSTER_THREE = () =>
    jsonResponse(200, {
      members: ROSTER.map(m =>
        m.id === KIM_AGENT
          ? {
              ...m,
              channelIds: ['ch-agent-lab', 'ch-general', 'ch-grokbot'],
              avatarUrl: 'data:image/png;base64,iVBORw0KGgo=',
            }
          : m,
      ),
    });

  async function openKim(over: RouteOverrides = {}) {
    installFetch(over);
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-open-dm')).toBeTruthy());
  }

  it('재우기·깨우기 카드와 스위치가 폰에 없다 (서버 PUT 도 부르지 않는다)', async () => {
    const fetchMock = installFetch();
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-model')).toBeTruthy());
    for (const id of [
      'agent-pause-toggle',
      'agent-pause-effect',
      'agent-state',
      'agent-state-forbidden',
      'agent-pause-receipt',
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.queryByText('재우기')).toBeNull();
    expect(screen.queryByText('깨우기')).toBeNull();
    expect(screen.queryByLabelText('이 에이전트를 재우기')).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/pause')),
    ).toHaveLength(0);
  });

  it('권한이 없는 에이전트(프로필 403)도 상태 칸 없이 열린다', async () => {
    installFetch();
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${HERMES}`));
    await waitFor(() => expect(screen.getByTestId('agent-open-dm')).toBeTruthy());
    expect(screen.queryByTestId('agent-state-forbidden')).toBeNull();
    expect(screen.queryByText(/재우고 깨우는 것은/)).toBeNull();
  });

  it('머리에 에이전트 목록과 같은 출처의 아바타가 선다 (사진이 있으면 사진)', async () => {
    await openKim({roster: ROSTER_THREE, channels: THREE_CHANNELS});
    const header = screen.getByTestId('agent-detail-face');
    const image = await waitFor(() =>
      within(header).getByTestId('avatar-image', {includeHiddenElements: true}),
    );
    expect(image.props.source).toEqual({uri: 'data:image/png;base64,iVBORw0KGgo='});
  });

  it('사진이 없으면 머리에 에이전트 모양(둥근 사각)의 이니셜이 선다', async () => {
    await openKim();
    const header = screen.getByTestId('agent-detail-face');
    expect(
      within(header).getByTestId('avatar-agent', {includeHiddenElements: true}),
    ).toBeTruthy();
    expect(
      within(header).getByTestId('avatar-initial', {includeHiddenElements: true}),
    ).toBeTruthy();
  });

  it('「대화 열기」가 주 버튼, 「작업 맡기기」가 보조 버튼이고 둘 다 44pt 이상이다', async () => {
    installFetch();
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-open-dm')).toBeTruthy());
    const flat = (n: {props: {style?: unknown}}) =>
      StyleSheet.flatten(n.props.style) as Record<string, unknown>;
    const primary = flat(screen.getByTestId('agent-open-dm'));
    // 주 행동은 잉크다(#5100) — 신호색(`accent`)이 아니라 첫 화면·로그인·승인 알약과 같은 역할이다.
    expect(primary.backgroundColor).toBe(lightPalette.primary);
    expect(primary.backgroundColor).not.toBe(lightPalette.accent);
    expect(primary.minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId('agent-open-dm')).toHaveTextContent('대화 열기');
    expect(screen.getByTestId('agent-open-dm').props.accessibilityLabel).toBe(
      '김인턴과의 대화 열기',
    );
    const secondary = screen.getByTestId('agent-delegate-work');
    const sec = flat(secondary);
    expect(secondary).toHaveTextContent('작업 맡기기');
    // 보조는 잉크 채움이 아니라 면 + 테두리(폰 단추 네 종류 #6075, ADR-0189 증보 9) — 주 행동과 같은 위계가 아니다.
    expect(sec.backgroundColor).not.toBe(lightPalette.primary);
    expect(sec.backgroundColor).toBe(controlLook(lightPalette).fill);
    expect(sec.minHeight).toBeGreaterThanOrEqual(44);
    // 나란히 선 두 단추에서 주가 오른쪽 끝이다(ADR-0189 증보 9).
    const group = screen.getByTestId('agent-actions');
    const ids = within(group)
      .getAllByRole('button')
      .map(n => n.props.testID);
    expect(ids).toEqual(['agent-delegate-work', 'agent-open-dm']);
  });

  // 상세는 불투명한 판으로 에이전트 목록을 덮는다 — 맨 위인 동안 VoiceOver 의 모달 경계다(#5546). 상세에서 연 대화가 위에 서면 경계는
  // 대화로 넘어가고(상세·목록이 판 뒤에서 빠진다), 뒤로 하면 상세가 다시 경계다. 기본 찾기는 낭독에서 빠진 요소를 찾지 않으므로
  // 「기본 찾기 0 · 숨은 것까지 1」이 「마운트는 그대로, 낭독에서만 빠짐」을 잰다.
  it('상세가 맨 위면 밑의 에이전트 목록이 낭독에서 빠지고, 상세에서 연 대화가 그다음 경계다 (#5546)', async () => {
    const HIDDEN = {includeHiddenElements: true} as const;
    await openKim();
    expect(screen.getByTestId('agent-detail-pane')).toHaveProp('accessibilityViewIsModal', true);
    expect(screen.getByTestId(`agent-row-${KIM_AGENT}`, HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId(`agent-row-${KIM_AGENT}`)).toBeNull();

    fireEvent.press(screen.getByTestId('agent-open-dm'));
    await waitFor(() => expect(screen.getByTestId('conversation-pane', HIDDEN)).toBeTruthy());
    expect(screen.getByTestId('conversation-pane')).toHaveProp('accessibilityViewIsModal', true);
    expect(screen.getByTestId('agent-detail-pane', HIDDEN)).toHaveProp('accessibilityViewIsModal', false);
    expect(screen.getByTestId('agent-open-dm', HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId('agent-open-dm')).toBeNull();
    expect(screen.queryByTestId(`agent-row-${KIM_AGENT}`)).toBeNull();

    const backs = screen.getAllByTestId('header-back');
    fireEvent.press(backs[backs.length - 1]);
    await waitFor(() => expect(screen.queryByTestId('conversation-pane', HIDDEN)).toBeNull());
    expect(screen.getByTestId('agent-detail-pane')).toHaveProp('accessibilityViewIsModal', true);
    expect(screen.getByTestId('agent-open-dm')).toBeTruthy();
    expect(screen.queryByTestId(`agent-row-${KIM_AGENT}`)).toBeNull();
  });
});

describe('「에이전트가 포함된 채널」 칩', () => {
  const THREE_CHANNELS = () => [
    {id: 'ch-agent-lab', workspaceId: WS, kind: 'public', name: 'agent-lab', muted: false},
    {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
    {id: 'ch-grokbot', workspaceId: WS, kind: 'public', name: 'grokbot-lab', muted: false},
    {id: 'ch-extra', workspaceId: WS, kind: 'public', name: 'extra', muted: false},
  ];
  const ROSTER_CH = () =>
    jsonResponse(200, {
      members: ROSTER.map(m =>
        m.id === KIM_AGENT
          ? {...m, channelIds: ['ch-agent-lab', 'ch-general', 'ch-grokbot', 'ch-extra']}
          : m,
      ),
    });

  it('머리글이 바뀌고, 채널마다 칩 하나, 스크린리더는 쉼표로 이은 이름을 읽는다', async () => {
    installFetch({roster: ROSTER_CH, channels: THREE_CHANNELS});
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    const tags = await waitFor(() => screen.getByTestId('agent-channel-tags'));
    expect(screen.getByText('에이전트가 포함된 채널')).toBeTruthy();
    expect(screen.queryByText('있는 채널')).toBeNull();
    expect(within(tags).getAllByTestId('channel-tag')).toHaveLength(4);
    expect(within(tags).getByText('#agent-lab')).toBeTruthy();
    expect(tags.props.accessibilityLabel).toBe('agent-lab, general, grokbot-lab, extra');
    expect(tags.props.accessible).toBe(true);
  });

  it('목록 줄은 세 곳까지 쉼표로 쓰고 나머지는 +N 으로 접는다, 낭독에는 전부 읽는다', async () => {
    installFetch({roster: ROSTER_CH, channels: THREE_CHANNELS});
    await openAgentsTab();
    const row = screen.getByTestId(`agent-row-${KIM_AGENT}`);
    expect(row).toHaveTextContent('#agent-lab, #general, #grokbot-lab +1', {exact: false});
    expect(row.props.accessibilityLabel).toContain('채널 agent-lab, general, grokbot-lab, extra');
    expect(row.props.accessibilityLabel).not.toContain('#');
  });

  it('순수 함수: 접기·낭독', () => {
    expect(channelListText(['a', 'b'])).toBe('#a, #b');
    expect(channelListText(['a', 'b', 'c', 'd', 'e'])).toBe('#a, #b, #c +2');
    expect(channelListText([])).toBe('');
    expect(spokenChannels(['a', 'b'])).toBe('a, b');
  });
});

describe('what the agent is doing, and whether you can turn things off', () => {
  async function openKimWork(scheme?: ColorScheme) {
    await openAgentsTab(scheme);
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-work-list')).toBeTruthy());
  }

  it('shows only this agent’s sessions', async () => {
    installFetch();
    await openKimWork();
    expect(screen.getByTestId('agent-session-SESSION-APP')).toBeTruthy();
    expect(screen.getByTestId('agent-session-SESSION-CLOUD')).toBeTruthy();
    expect(screen.getByTestId('agent-session-SESSION-DONE')).toBeTruthy();
    // The human's session belongs to the human.
    expect(screen.queryByTestId('agent-session-SESSION-HUMAN')).toBeNull();
  });

  it('answers "지금 이거 꺼도 되나" per LIVE row, per ADR-0137 D5', async () => {
    installFetch();
    await openKimWork();
    await waitFor(() =>
      expect(screen.getByTestId('agent-session-tier-SESSION-APP')).toHaveTextContent(
        /컴퓨터를 끄거나 앱을 닫으면 이 작업도 멈춰요/,
      ),
    );
    expect(screen.getByTestId('agent-session-tier-SESSION-CLOUD')).toHaveTextContent(
      /폰을 꺼도 계속돼요/,
    );
  });

  it('does NOT warn about a session that is already over (R1 High-1)', async () => {
    // This assertion used to say the opposite: the ended cloud session was
    // asserted to promise "폰을 꺼도 계속됩니다" about work that had
    // finished, and an ended desktop session warned in orange that turning a
    // computer off would stop it. The test was locking the defect in.
    installFetch();
    await openKimWork();
    await waitFor(() =>
      expect(screen.getByTestId('agent-session-tier-SESSION-DONE')).toHaveTextContent(
        /끝난 작업이에요\. 지금 무엇을 꺼도 이 작업에는 영향이 없어요\./,
      ),
    );
    const done = screen.getByTestId('agent-session-tier-SESSION-DONE');
    expect(done).not.toHaveTextContent(/멈춥니다/);
    expect(done).not.toHaveTextContent(/계속돼요/);
  });

  it('speaks the whole row to VoiceOver, which needs `accessible` (R1 Medium-3)', async () => {
    // A View with a label but no `accessible` is not an accessibility element
    // on iOS, so the assembled sentence was never announced.
    installFetch();
    await openKimWork();
    await waitFor(() =>
      expect(
        screen.getByLabelText(
          /어제 끝난 작업, 종료됨, 데스크탑 앱\. 끝난 작업이에요\./,
        ),
      ).toBeTruthy(),
    );
  });

  it('uses the shared exact execution-location labels on existing agent detail rows', async () => {
    installFetch();
    await openKimWork();
    await waitFor(() =>
      expect(screen.getByTestId('agent-session-SESSION-APP')).toHaveTextContent(
        /데스크탑 앱/,
      ),
    );
    expect(screen.getByTestId('agent-session-SESSION-CLOUD')).toHaveTextContent(
      /클라우드/,
    );
  });

  it('세션 상태는 공용 칩이 칠한다 — 실행 중은 warn 이고 초록이 아니다 (#1503)', async () => {
    // 이 행은 자기 글자 스타일로 상태를 칠했고 실행 중이 `color.ok`(초록)였다 —
    // 코어 역할표와 폰의 다른 두 표면(`WorkStatusBadge`)은 같은 상태를 warn 으로
    // 부른다. #1500 이탈 1 이 그 어긋남을 적어 두고 남겼던 자리다.
    //
    // 여기서 재는 것은 「그 자리가 무슨 색인가」가 아니라 **어느 표를 지나는가**다:
    // 값이 코어 역할과 맞는지는 `workStatusTone.test.tsx` 가 코어 문자열을 잣대로
    // 여섯 칸 전부 재고, 이 단정은 이 화면이 그 칩에 실제로 도달했는지를 잰다.
    installFetch();
    await openKimWork('light');
    const ink = (sessionId: string): string => {
      const badge = screen.getByTestId(`agent-session-status-${sessionId}`);
      const label = within(badge).getByText(/./);
      return String(StyleSheet.flatten(label.props.style).color);
    };
    expect({running: ink('SESSION-APP')}).toEqual({running: lightPalette.warn});
    expect({running: ink('SESSION-APP')}).not.toEqual({running: lightPalette.ok});
    // 끝난 세션은 낱말로만 말한다(#1491) — 그 결정이 이 화면에도 그대로 선다.
    expect({done: ink('SESSION-DONE')}).toEqual({done: lightPalette.textMuted});
  });

  it('원장이 아니라 연속성 상태를 부른다 — 신호 없는 호스트는 여기서도 「연결 안 됨」 (#1503, owner 2026-11-09 낱말)', async () => {
    // 이 카드는 `workSessionStatus` 로 원장을 그대로 읽던 **유일한** 자리였고,
    // 나머지 다섯 표면은 `workSessionContinuityStatus` 를 지난다. 그 차이는 색이
    // 아니라 문장으로 드러난다: 같은 세션을 작업 콘솔은 「호스트 응답 없음」이라
    // 부르는데 이 카드만 「실행 중」이라 부르고, 그 아래에 「그 컴퓨터를 끄거나
    // 앱을 닫으면」을 얹는다 — 이미 사라졌을 수도 있는 기계에 대해.
    installFetch({
      workHosts: () =>
        jsonResponse(200, {
          workHosts: WORK_HOSTS.map(host =>
            host.id === 'HOST-APP' ? {...host, online: false} : host,
          ),
        }),
    });
    await openKimWork('light');
    // 세션 목록은 등록기보다 먼저 온다 — 상태가 뒤집히는 것은 등록기가 도착한
    // 뒤다(그때까지는 원장 그대로이고, 그것도 정직한 중간 상태다).
    await waitFor(() =>
      expect(screen.getByTestId('agent-session-SESSION-APP')).toHaveTextContent(
        /연결 안 됨/,
      ),
    );
    const row = screen.getByTestId('agent-session-SESSION-APP');
    expect(row).not.toHaveTextContent(/실행 중/);
    // 그리고 그 낱말은 코어 표대로 중립을 입는다(강조는 고아 세션 하나뿐).
    const label = within(
      screen.getByTestId('agent-session-status-SESSION-APP'),
    ).getByText(/./);
    expect(String(StyleSheet.flatten(label.props.style).color)).toBe(
      lightPalette.textMuted,
    );
    // 같은 등록기를 읽는 클라우드 행은 움직이지 않는다 — 호스트별 판정이다.
    expect(screen.getByTestId('agent-session-SESSION-CLOUD')).toHaveTextContent(
      /실행 중/,
    );
  });

  it('refuses to answer it when the host registry is not readable', async () => {
    // A session row carries only `hostId`. Without the registry there is no tier
    // to show, and guessing "계속 됩니다" is how someone shuts a laptop on a
    // running job.
    installFetch({workHosts: () => jsonResponse(403, {error: {message: 'nope'}})});
    await openKimWork();
    await waitFor(() =>
      expect(screen.getByTestId('agent-session-tier-SESSION-APP')).toHaveTextContent(
        /무엇을 꺼도 되는지 말할 수 없어요/,
      ),
    );
    expect(screen.getByTestId('agent-session-SESSION-APP')).toHaveTextContent(
      /실행 위치 확인 필요/,
    );
    // 그리고 상태는 **원장 그대로**다. 「못 읽었다」와 「오프라인이다」는 다른
    // 사실이고, 못 읽은 것을 응답 없음으로 부르면 이 화면이 등록기의 침묵을
    // 호스트의 침묵으로 옮겨 적는다 (`workHostOnline` 이 그래서 `null` 을 답한다).
    expect(screen.getByTestId('agent-session-SESSION-APP')).toHaveTextContent(
      /실행 중/,
    );
    expect(screen.getByTestId('agent-session-SESSION-APP')).not.toHaveTextContent(
      /연결 안 됨/,
    );
  });

  it('sends the terminal to the desktop instead of opening 80 columns here', async () => {
    installFetch();
    await openKimWork();
    expect(screen.getByText('터미널 화면은 데스크탑 앱에서 열어요.')).toBeTruthy();
  });

  it('calls an empty ledger empty now that the run history is readable', async () => {
    // 이 테스트는 #1223 이전에 정확히 반대를 쟀다: 그때는 읽는 경로가 없어서
    // (POST 전용 경로라 GET 은 405) 빈 목록을 "조용하다"로 부르면 거짓말이었고,
    // 화면은 못 본다는 사실을 먼저 말해야 했다. 이제 경로가 섰으므로 빈 목록은
    // 정말로 비어 있다는 뜻이고, 그 자리에 못 본다는 말이 남아 있으면 그것이
    // 새 거짓말이 된다.
    //
    // 두 문장의 정본은 여전히 코어 하나이고(`noSessionsDetail`), 양쪽 가지는
    // packages/momo-core 의 agentOps.test.ts 가 계속 못으로 박는다 — 표가
    // 되돌아가는 날(또는 더 오래된 서버에 붙는 날) 쓸 문장이라 지우지 않는다.
    installFetch({workSessions: () => jsonResponse(200, {workSessions: []})});
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-work-empty')).toBeTruthy());
    const empty = screen.getByTestId('agent-work-empty');
    expect(empty).toHaveTextContent('이 에이전트가 연 작업 세션이 없어요');
    expect(empty).not.toHaveTextContent(/기록을 아직 보여주지 못해요/);
    // 덧붙일 말이 없으면 덧붙이지 않는다: 코어의 provided=true 문장은 headline 과
    // 같은 문장이라, 그대로 넘기면 한 화면이 같은 말을 두 번 한다.
    expect(screen.queryAllByText(/이 에이전트가 연 작업 세션이 없어요/)).toHaveLength(
      1,
    );
  });
});

describe('the profile, and getting to the conversation', () => {
  it('shows the models the SERVER says are allowed, not a hardcoded list', async () => {
    installFetch();
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() =>
      expect(screen.getByTestId('agent-allowed-models')).toHaveTextContent(
        'claude-opus-5, gpt-5.6',
      ),
    );
    // The effective model is the profile's preference, not the roster default.
    expect(screen.getByTestId('agent-model')).toHaveTextContent('claude-opus-5');
  });

  // 모델은 에이전트의 것이다(#8126, ADR-0134 증보 2026-12-28).
  const openWith = async (over: Record<string, unknown>, models: string[], role = 'owner', extra: RouteOverrides = {}) => {
    const fetched = installFetch({
      ...extra,
      roster: () => jsonResponse(200, {members: ROSTER.map(m => (m.id === KIM_AGENT ? {...m, ...over} : m.id === SELF_ID ? {...m, role} : m))}),
      profile: () => jsonResponse(200, {profile: {...PROFILE, modelPref: undefined, instructions: ''}}),
      allowedModels: () => jsonResponse(200, {allowedAgentModels: models}),
    });
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-open-dm')).toBeTruthy());
    return () => fetched.mock.calls.filter(([url]) => String(url).includes('/provider/default-ai')).length;
  };
  // 서버의 자리 이름은 보이는 글에도 읽어 주는 말에도 없다.
  const saidOnScreen = (node: unknown): string[] => {
    if (typeof node === 'string') return [node];
    if (Array.isArray(node)) return node.flatMap(saidOnScreen);
    if (typeof node !== 'object' || node === null) return [];
    const {props, children} = node as {props: Record<string, unknown>; children: unknown};
    const spoken = ['accessibilityLabel', 'accessibilityHint', 'aria-label', 'placeholder'].map(key => props[key]);
    return [...spoken.filter((word): word is string => typeof word === 'string'), ...saidOnScreen(children)];
  };
  const noPlaceholder = () => {
    const words = saidOnScreen(screen.toJSON()).join('\n');
    expect(words).toContain('쓰는 AI');
    expect(words).not.toMatch(/team-ai-default|hosted-agent|hermes-agent/i);
  };
  const COMETTO_ROW = {displayName: '코메토', handle: 'cometto', agentModel: 'team-ai-default', brain: 'instance_default', executionPlace: 'shared_runner'};
  const defaultAi = (modelId: string | null) => () =>
    jsonResponse(200, {
      schema: 'momo.provider.default_ai.v0',
      teamAgent: {source: 'team_link', linkPosition: 0, endpointLabel: 'https://api.anthropic.com/v1', linkResolved: true, modelId, isDefault: true, updatedBy: null, updatedAtMs: null},
      summary: null,
      guardrail: {mode: 'off', available: false},
    });

  it('says 「기본 AI를 따라요」 instead of the server placeholder name', async () => {
    await openWith(COMETTO_ROW, ['team-ai-default']);
    await waitFor(() => expect(screen.getByTestId('agent-model')).toHaveTextContent('기본 AI를 따라요'));
    expect(screen.getByText('코메토가 쓰는 AI')).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('agent-allowed-models')).toBeNull());
    noPlaceholder();
  });

  it('names the default AI in use to an admin the server answers', async () => {
    const asked = await openWith(COMETTO_ROW, ['team-ai-default'], 'owner', {defaultAi: defaultAi('claude-sonnet-5-6')});
    await waitFor(() => expect(screen.getByTestId('agent-model')).toHaveTextContent('기본 AI를 따라요 · Claude Sonnet 5.6'));
    expect(asked()).toBe(1);
    noPlaceholder();
  });

  it('does not ask the server when the viewer is not an admin', async () => {
    const asked = await openWith(COMETTO_ROW, ['team-ai-default'], 'member', {defaultAi: defaultAi('claude-sonnet-5-6')});
    await waitFor(() => expect(screen.getByTestId('agent-model')).toHaveTextContent('기본 AI를 따라요'));
    expect(asked()).toBe(0);
  });

  it('never shows a placeholder name the server answers with', async () => {
    const asked = await openWith(COMETTO_ROW, ['team-ai-default'], 'admin', {defaultAi: defaultAi('hermes-agent')});
    await waitFor(() => expect(asked()).toBe(1));
    await waitFor(() => expect(screen.getByTestId('agent-model')).toHaveTextContent('기본 AI를 따라요'));
    noPlaceholder();
  });

  it('says the Hermes on this server answers with its own model', async () => {
    const asked = await openWith({displayName: '헤르메스', agentModel: 'hermes-agent', brain: 'instance_default', executionPlace: 'same_server'}, ['hermes-agent']);
    await waitFor(() => expect(screen.getByTestId('agent-model')).toHaveTextContent('Hermes가 정한 모델로 답해요'));
    expect(asked()).toBe(0);
    noPlaceholder();
  });

  it('gives an agent connected from outside one line and no model rows', async () => {
    await openWith({displayName: '닷츠', handle: 'dots', agentModel: 'hosted-agent', brain: 'external'}, ['hosted-agent']);
    expect(screen.getByTestId('agent-model-outside')).toHaveTextContent('닷츠는 ChatGPT가 정한 모델로 답해요');
    for (const id of ['agent-model', 'agent-effort', 'agent-allowed-models']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByText(/hosted-agent/)).toBeNull();
  });

  it('shows no AI row at all to a person who may not read it', async () => {
    await openWith(
      {displayName: '지후의 비서', classification: 'personal', classificationStatus: 'classified', ownerHumanId: 'someone-else', agentModel: 'gpt-6'},
      ['gpt-6'],
    );
    for (const id of ['agent-profile-card', 'agent-model', 'agent-model-outside', 'agent-allowed-models']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByText(/쓰는 AI/)).toBeNull();
    expect(screen.queryByText(/gpt-6/)).toBeNull();
  });

  it('says the list is missing rather than showing an empty one', async () => {
    installFetch({allowedModels: () => jsonResponse(200, {allowedAgentModels: []})});
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() =>
      expect(screen.getByTestId('agent-allowed-models')).toHaveTextContent(
        /고를 수 있는 모델 목록을 주지 않았어요/,
      ),
    );
  });

  it('opens the DM and comes BACK to the agent, not to the list', async () => {
    installFetch();
    await openAgentsTab();
    fireEvent.press(screen.getByTestId(`agent-row-${KIM_AGENT}`));
    await waitFor(() => expect(screen.getByTestId('agent-open-dm')).toBeTruthy());

    fireEvent.press(screen.getByTestId('agent-open-dm'));
    await waitFor(() => expect(screen.getByTestId('composer-input')).toBeTruthy());

    // Two backs are mounted at once — the agent's ("에이전트 목록으로") under the
    // conversation's ("뒤로"). Naming them apart is exactly what `backLabel`
    // exists for: a screen-reader user has to be able to tell which of the two
    // stacked things is about to close.
    fireEvent.press(screen.getByLabelText('뒤로'));
    // One back press lands on the agent's own screen, with its state still there.
    await waitFor(() =>
      expect(screen.getByTestId('agent-detail-title')).toHaveTextContent('김인턴'),
    );
  });
});
