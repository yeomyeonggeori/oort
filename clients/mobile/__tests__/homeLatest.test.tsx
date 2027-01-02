import {FIXTURE_EXPRESSIONS} from '@momo/core/features/expressions/fixtures';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {createLocaleService, resolveLocaleContext} from '@momo/core/i18n';
import type {LocaleService} from '@momo/core/i18n/context';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {centrifugoChannelName, type MessageNewEvent} from '@momo/core/lib/realtimeEvents';
import {nextSessionEpoch} from '@momo/core/lib/sessionStamp';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, renderHook, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions, FlatList, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {darkPalette, homeLook, lightPalette} from '../src/design/tokens';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {AppRunsCard} from '../src/features/appRuns/AppRunsCard';
import {AppUpdateBanner} from '../src/features/appUpdate/AppUpdateBanner';
import {useAppUpdateOffer} from '../src/features/appUpdate/useAppUpdateOffer';
import {resetAgentWorking} from '../src/features/agents/workingSignal';
import {PRESS_MENU} from '../src/features/conversation/pressMenuLayout';
import {homeColumns, homeRowHeight, listenOrder} from '../src/features/home/latest/homeColumns';
import {homeRows, initialOf, type HomeRow} from '../src/features/home/latest/homeRows';
import {LATEST_HOME} from '../src/features/home/latest/layout';
import {useLatestConversations, useListenToRooms} from '../src/features/home/latest/useLatestConversations';
import {usePins, type PinOutcome} from '../src/features/home/latest/usePins';
import {PHONE_CHANNEL_ACTION_KEYS} from '../src/features/sidebar/channelRowActions';
import {__resetSpawnPort, registerSpawnPort} from '../src/features/work/ask/spawnPort';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import {SessionProvider} from '../src/session/useSession';
import {knownServer} from '../src/storage/knownServer';
import {
  approval, choose, COMETTO, DOYUN, flatOf, HARIN, HIDDEN, hold, JIAN, landedOn, launch, LONG, ME, openHome, relaunch, ROUTE, rowIds, run, said, scrollTo, SELF, sent, SEOU, serve, TAEGYEONG, toPane, world, type HomeWorld, type Room,
} from './fixtures/homeServer';
import {menuRow, menuRowKeys, pressMenuBackdrop} from './fixtures/moreMenu';
import {createDeferred, drainRender, installAppClock, jsonResponse, makeQueryClient, member, resetSession, settle, SHELL_WAIT_TEST_TIMEOUT_MS, signIn, WS_ID} from './testkit';

// 폰 홈의 목록 (#8126, 확정 시안 phone-home-3 · ADR-0239). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 재는 것은 틀리면 조용히 새거나 잃는 것들이다: 옛 서버의
// 예전 목록 · 두 모습이 번갈아 서지 않는 것 · 줄의 높이 · 미리 보기 글이 남지 않는 것 · 늦은 답이 새 글을 덮지 않는 것 · 읽지 못한 고정을 덮어쓰지 않는 것.

// 새 판의 제안은 전역 설정이 막아 둔다. 안내 카드를 보는 시험만 쥐어 준다.
jest.mock('../src/features/appUpdate/useAppUpdateOffer', () => ({useAppUpdateOffer: jest.fn(() => null)}));

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const window = Dimensions.get('window');
const letters = (fontScale: number) => act(() => Dimensions.set({window: {...window, fontScale}, screen: {...Dimensions.get('screen'), fontScale}}));
beforeEach(() => {
  installAppClock();
  resetAgentWorking();
});
afterEach(() => {
  cleanup();
  letters(window.fontScale);
  resetAgentWorking();
  jest.useRealTimers();
  jest.restoreAllMocks();
  (useAppUpdateOffer as jest.Mock).mockReturnValue(null);
  __resetSpawnPort();
});

const row = (id: string) => within(screen.getByTestId(`home-row-${id}`));
const words = (id: string) => String(flatText(row(id).getByTestId('home-row-words').props.children));
/** 겹쳐 적은 글(「나: 」 + 글)을 한 줄로. */
function flatText(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(flatText).join('');
  if (React.isValidElement(node)) return flatText((node.props as {children?: React.ReactNode}).children);
  return typeof node === 'string' ? node : '';
}
/** 화면 끝에서 이 요소까지의 왼쪽 거리: 위로 올라가며 양옆 여백을 더한다. */
function sideGap(node: ReturnType<typeof screen.getByTestId>): number {
  let sum = Number(flatOf(node).marginHorizontal ?? 0);
  for (let at = node.parent; at !== null && !String(at.props.testID ?? '').startsWith('home-list-'); at = at.parent) {
    if (typeof at.type !== 'string') continue;
    const style = flatOf(at);
    sum += Number(style.marginHorizontal ?? 0) + Number(style.paddingHorizontal ?? 0);
  }
  return sum;
}
const answered = () => waitFor(() => expect(rowIds().length).toBeGreaterThan(0));
/** 무엇이 서 있나: 새 홈 · 예전 목록 · 아직 아무것도. */
const standing = () => (screen.queryByTestId('home-list') ? 'new' : screen.queryByTestId('sidebar-list') ? 'old' : 'none');
const heading = () => (screen.queryByTestId('home-pane-title-people') ? 'new' : 'old');
/** 마지막 글을 다시 묻고, 답은 아직 오지 않은 때. */
async function asksAgain(state: HomeWorld, client: QueryClient) {
  const before = sent(state, 'GET', '/conversations/latest').length;
  state.answer = ({path}) => (path.endsWith('/conversations/latest') ? new Promise<Response>(() => undefined) : undefined);
  act(() => void client.refetchQueries({queryKey: ['conversations-latest', WS_ID]}));
  await waitFor(() => expect(sent(state, 'GET', '/conversations/latest').length).toBe(before + 1));
  await settle(50);
}

describe('어느 홈이 서는가', () => {
  it('켜져 나간다. 마지막 글을 주는 서버에서 두 칸이 서고, 예전 목록 · 거르기 알약 · 따로 된 고정 줄 · 「내 업무」 줄은 없다', async () => {
    expect(LATEST_HOME.on).toBe(true);
    await openHome(world({pins: ['ch-box']}));
    await answered();
    expect([standing(), heading()]).toEqual(['new', 'new']);
    for (const id of ['sidebar-list', 'home-filters', 'home-pins', 'my-work-entry']) expect(screen.queryByTestId(id, HIDDEN)).toBeNull();
  });

  it('그 길이 없는 옛 서버에서는 예전 목록과 머리 그대로이고, 새 홈의 읽기는 당겨도 나가지 않는다. 다시 켜도 처음부터 예전 모습이다', async () => {
    const state = world({latest: 404});
    launch(state);
    await waitFor(() => expect(screen.getByTestId('sidebar-row-channel:ch-box')).toBeTruthy());
    expect([standing(), heading()]).toEqual(['old', 'old']);
    await act(async () => void (await screen.getByTestId('sidebar-list').props.refreshControl.props.onRefresh()));
    // 고정은 어느 서버인지 모르는 처음에만 한 번 읽는다(마지막 글과 함께 읽어서).
    const asked = (of: typeof state) => ['/sidebar-prefs', '/agent-runs'].map(end => sent(of, 'GET', end).length);
    expect(asked(state)).toEqual([1, 0]);
    expect(standing()).toBe('old');
    expect(knownServer(WS_ID).latest).toBe(false);
    const again = world({latest: 404});
    await relaunch(again);
    expect(heading()).toBe('old');
    await waitFor(() => expect(standing()).toBe('old'));
    expect(heading()).toBe('old');
    expect(asked(again)).toEqual([0, 0]);
  });

  it.each([
    ['마지막 글', '/conversations/latest', {conversations: []}],
    ['고정', '/sidebar-prefs', {prefs: {version: 1, sections: [], starredChannelIds: ['dm-seou']}}],
  ] as const)('고정한 줄은 처음 설 때부터 맨 위다: 둘을 함께 읽고, %s의 답이 늦으면 그 답까지 기다린다', async (_name, late, body) => {
    let give = (): void => undefined;
    const held = new Promise<void>(resolve => { give = resolve; });
    const state = world({pins: ['dm-seou'], answer: ({path}) => (path.endsWith(late) ? held.then(() => jsonResponse(200, body)) : undefined)});
    launch(state);
    for (const end of ['/conversations/latest', '/sidebar-prefs', '/channels', '/roster']) await waitFor(() => expect(sent(state, 'GET', end)).toHaveLength(1));
    await settle(50);
    expect([standing(), heading()]).toEqual(['none', 'new']);
    await act(async () => { give(); await held; });
    await waitFor(() => expect(standing()).toBe('new'));
    expect(rowIds()[0]).toBe('dm-seou');
  });

  it('고정을 읽지 못해도 목록은 서고, 다시 읽는 동안에도 선 채다', async () => {
    const boom = ({path}: {path: string}) => (path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'x'}}) : undefined);
    const state = world({pins: ['dm-seou'], answer: boom});
    const {client} = await openHome(state);
    await answered();
    expect(rowIds()[0]).toBe('dm-jian');
    state.answer = ({path}) => (path.endsWith('/sidebar-prefs') ? new Promise<Response>(() => undefined) : undefined);
    act(() => void client.refetchQueries({queryKey: ['sidebar-prefs', WS_ID]}));
    await waitFor(() => expect(sent(state, 'GET', '/sidebar-prefs')).toHaveLength(2));
    await settle(50);
    expect(standing()).toBe('new');
  });

  it('바쁘거나(503) 닿지 못해도 서 있던 모습을 지킨다: 두 모습이 번갈아 서지 않는다', async () => {
    const state = world();
    const {client} = await openHome(state);
    await answered();
    const read = async () => {
      await act(async () => { await client.refetchQueries({queryKey: ['conversations-latest', WS_ID]}); });
      await settle(50);
      return [standing(), heading(), words('dm-jian')];
    };
    const before = ['new', 'new', '첫 줄만 봐 주세요'];
    state.latest = 503;
    expect(await read()).toEqual(before);
    const cut = ({path}: {path: string}): undefined => {
      if (path.endsWith('/conversations/latest')) throw new TypeError('Network request failed');
    };
    state.answer = cut;
    expect(await read()).toEqual(before);
    state.answer = undefined;
    state.latest = 200;
    expect(await read()).toEqual(before);
    await drainRender();

    // 옛 서버도 마찬가지다: 닿지 못했다고 새 홈이 서지 않는다.
    const old = world({latest: 404});
    const shown = launch(old);
    await waitFor(() => expect(standing()).toBe('old'));
    old.answer = cut;
    await act(async () => { await shown.client.refetchQueries({queryKey: ['conversations-latest', WS_ID]}); });
    await settle(50);
    expect([standing(), heading()]).toEqual(['old', 'old']);
  });

  it('첫 답이 503이어도 그 길을 아는 서버다: 이름과 안 읽은 수만 서고, 다시 묻는 동안에도 그대로다', async () => {
    const state = world({latest: 503});
    const {client} = await openHome(state);
    await answered();
    await asksAgain(state, client);
    expect([standing(), heading()]).toEqual(['new', 'new']);
    expect(row('dm-jian').getByTestId('home-row-name')).toHaveTextContent('백지안');
    expect(row('dm-jian').getByTestId('home-badge-unread')).toHaveTextContent('2');
    expect(row('dm-jian').queryByTestId('home-row-words')).toBeNull();
  });

  // 서버를 다시 켜는 사이 앞의 문이 대신 준 답은 그 서버의 답이 아니다. 새 홈이 섰다가 1분 뒤 예전 목록으로 바뀌던 일이다.
  it.each([
    ['502', '예전 목록이던', false, 'old', 502],
    ['까닭을 말하지 않은 503', '예전 목록이던', false, 'old', 503],
    ['502', '새 홈이 섰던', true, 'new', 502],
  ] as const)('켤 때 앞의 문이 %s 로 답하면 %s 서버를 따른다. 다시 물어 진짜 답이 와도 다른 모습이 끼어들지 않는다', async (_code, _name, latest, expected, status) => {
    const state = world({latest: latest ? 200 : 404});
    let front = true;
    state.answer = ({path}) => (front && path.endsWith('/conversations/latest') ? jsonResponse(status, {}) : undefined);
    launch(state, {}, JSON.stringify({[WS_ID]: {latest}}));
    const seen = new Set<string>();
    const look = async (times: number, ms: number) => {
      for (let at = 0; at < times; at += 1) {
        await settle(ms);
        if (standing() !== 'none') seen.add(standing());
      }
    };
    await look(40, 5);
    await look(20, 50);
    expect(standing()).toBe(expected);
    front = false;
    const before = sent(state, 'GET', '/conversations/latest').length;
    await look(65, 1_000);
    expect(sent(state, 'GET', '/conversations/latest').length).toBeGreaterThan(before);
    expect([...seen]).toEqual([expected]);
    expect(knownServer(WS_ID).latest).toBe(latest);
  });

  it.each([['새 홈이 섰던', 200, 'new'], ['처음 보는', null, 'old']] as const)('답이 아예 오지 않으면 %s 서버를 따르고, 다시 묻는 동안에도 그대로다', async (_name, first, expected) => {
    const state = world({answer: ({path}) => {
      if (path.endsWith('/conversations/latest')) throw new TypeError('Network request failed');
      return undefined;
    }});
    if (first !== null) {
      await openHome(world());
      await waitFor(() => expect(knownServer(WS_ID).latest).toBe(true));
    }
    const {client} = first === null ? launch(state) : await relaunch(state);
    // 기다리는 동안의 머리도 곧 설 모습이다.
    expect(heading()).toBe('new');
    await waitFor(() => expect(standing()).toBe(expected));
    expect(heading()).toBe(expected);
    await asksAgain(state, client);
    expect([standing(), heading()]).toEqual([expected, expected]);
  });
});

describe('한 줄', () => {
  /** 줄이 겪는 모든 처지: 승인을 기다리는 방 · 일하는 에이전트 · 알림 끔 · 긴 글 · 글 없음 · 아무도 안 가져간 일. */
  const every = () => {
    const state = world({pins: ['dm-group', 'ch-pay'], approvals: [approval('ap-1', {channelId: 'ch-ship'})], runs: [run('dm-route'), run('ch-box'), run('dm-doyun', {
      status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, createdAtMs: Date.now() - 5 * 3_600_000, updatedAtMs: Date.now() - 5 * 3_600_000,
    })]});
    state.rooms.push({id: 'ch-new', kind: 'public', name: '새-채널'}, {id: 'ch-long', kind: 'public', name: '이름이-아주-긴-채널이라-한-줄에-다-서지-않는다', unread: 120, said: said(JIAN, LONG, 3)});
    return state;
  };

  it.each([1, 1.35, 2])('글자 배율 %s: 승인 · 일하는 중 · 알림 끔 · 긴 글이어도 모든 줄의 높이가 같고 글은 한 줄에서 잘린다', async scale => {
    letters(scale);
    await openHome(every());
    await answered();
    await waitFor(() => expect(screen.getAllByTestId('responding-dots', HIDDEN).length).toBeGreaterThan(0));
    const seen: number[] = [];
    for (const pane of ['people', 'rooms'] as const) {
      toPane(pane);
      for (const id of rowIds()) {
        seen.push(flatOf(screen.getByTestId(`home-row-${id}`)).height as number);
        for (const text of row(id).queryAllByTestId(/^home-row-(name|words|note)$/)) expect(text.props.numberOfLines).toBe(1);
      }
    }
    expect(seen).toHaveLength(10);
    expect(new Set(seen)).toEqual(new Set([homeRowHeight(scale)]));
    if (scale === 1) expect(seen[0]).toBe(72);
    else expect(seen[0]).toBeGreaterThan(72);
  });

  it('멤버와 채널이 같은 두 줄 모양이다. 말풍선은 없고, 내가 마지막에 말했으면 「나: 」', async () => {
    await openHome(world());
    await answered();
    expect(words('dm-jian')).toBe('첫 줄만 봐 주세요');
    expect(words('dm-doyun')).toBe('나: 네, 이따 볼게요');
    // 셋 넘게 모인 대화는 누가 말했는지 적는다.
    expect(words('dm-group')).toBe(`윤서우: ${LONG}`);
    expect(row('dm-jian').queryByTestId('home-row-bubble')).toBeNull();
    // 글이 없는 대화는 이름만 선다.
    expect(row('dm-seou').queryByTestId('home-row-words')).toBeNull();
    toPane('rooms');
    expect(words('ch-box')).toBe('강도윤: 안내문만 정해지면 오늘 인쇄 넘길게요');
    expect(row('ch-box').queryByTestId('home-row-bubble')).toBeNull();
    expect([row('ch-box').queryByTestId('home-row-hash') !== null, row('ch-pay').queryByTestId('home-row-lock') !== null]).toEqual([true, true]);
  });

  it('에이전트가 일하는 동안에는 마지막 글 자리에 이름과 점 셋이 에이전트 색으로 선다. 채널에만 작은 얼굴(20)이 붙는다', async () => {
    const state = world({runs: [run('dm-route'), run('ch-ship')]});
    await openHome(state);
    await answered();
    await waitFor(() => expect(row('dm-route').getByTestId('responding-dots', HIDDEN)).toBeTruthy());
    expect(words('dm-route')).toBe('배송 길잡이');
    expect(words('dm-route')).not.toContain('48건');
    expect(flatOf(row('dm-route').getByTestId('home-row-words')).color).toBe(lightPalette.agent);
    // 1:1 에서는 큰 얼굴 하나뿐이고 둘째 줄에 작은 얼굴을 겹쳐 세우지 않는다.
    expect(row('dm-route').getAllByTestId('avatar-agent', HIDDEN)).toHaveLength(1);
    expect(row('dm-jian').queryByTestId('responding-dots', HIDDEN)).toBeNull();
    toPane('rooms');
    expect(row('ch-ship').getByTestId('responding-dots', HIDDEN)).toBeTruthy();
    expect(words('ch-ship')).toBe('배송 길잡이');
    expect(flatOf(row('ch-ship').getByTestId('home-row-words')).color).toBe(lightPalette.agent);
    // 이름 옆의 대표 얼굴이 아니라 둘째 줄의 일하는 얼굴이다.
    expect(flatOf(within(row('ch-ship').getByTestId('home-row-sub')).getByTestId('avatar-agent', HIDDEN))).toMatchObject({width: 20, height: 20, borderRadius: 6});
  });

  it('일하는 것이 코메토면 얼굴 자리에 몸으로 서고 줄의 높이는 그대로다. 다른 에이전트의 얼굴은 바뀌지 않는다 (#8097)', async () => {
    const state = world({runs: [run('dm-comet', {agentMemberId: COMETTO}), run('dm-route')], seats: {[COMETTO]: {defaultIdentity: true}}});
    state.rooms.push({id: 'dm-comet', kind: 'dm', others: [COMETTO], said: said(COMETTO, '네, 볼게요', 2)}, {id: 'dm-comet-idle', kind: 'dm', others: [COMETTO, JIAN], said: said(JIAN, '좋아요', 3)});
    await openHome(state);
    await answered();
    await waitFor(() => expect(row('dm-comet').getByTestId('cometto-spot-home', HIDDEN)).toBeTruthy());
    expect(screen.getAllByTestId('cometto-spot-home', HIDDEN)).toHaveLength(1);
    expect(flatOf(screen.getByTestId('home-row-dm-comet')).height).toBe(flatOf(screen.getByTestId('home-row-dm-jian')).height);
    expect(row('dm-route').queryByTestId(/^cometto-/, HIDDEN)).toBeNull();
  });

  // 고치기 전에는 homeRows가 conversationLineText에 viewerId·nameOf를 넘기지 않고, 앞의 「나: 」·이름 접두도 그대로 붙여 빨개진다.
  it('에이전트를 부른 줄은 부른 사람을 명부에서 풀어 적고 앞에 「나: 」나 이름을 또 붙이지 않는다', () => {
    const locale = createLocaleService(resolveLocaleContext('ko-KR', {languages: ['ko-KR'], timeZone: 'Asia/Seoul'}));
    locale.updateContext({...locale.context, messageLocale: 'ko-KR', catalog: koCatalog});
    const directory = makeDirectory([
      member({id: ME, displayName: '사용자A', handle: 'user-a'}),
      member({id: JIAN, displayName: '동료B', handle: 'user-b'}),
      member({id: COMETTO, kind: 'agent', displayName: '코메토', handle: 'cometto'}),
    ]);
    const nowMs = Date.UTC(2026, 11, 30, 3, 0, 0);
    const makeSectionRow = (id: string, kind: 'channel' | 'dm') => ({
      key: `${kind}:${id}`,
      kind,
      targetId: id,
      title: kind === 'channel' ? '일반' : '대화',
      handle: null,
      avatarMemberId: kind === 'dm' ? JIAN : null,
      isAgent: false,
      labelKind: kind === 'channel' ? ('channel' as const) : ('peer' as const),
      isPrivate: false,
      muted: false,
      unreadCount: 0,
      mentionCount: 0,
      emphasis: {bold: false, dim: false, chip: null},
      accessibilityLabel: '대화',
      searchText: '대화',
    });
    const rows = homeRows({
      sections: [{key: 'channels', labelKey: 'sidebar.section.channels', data: [makeSectionRow('ch-other', 'channel'), makeSectionRow('ch-mine', 'channel')]}],
      lines: {
        'ch-other': {
          id: 'm-1', seq: 1, authorMemberId: JIAN, createdAtMs: nowMs, type: 'approval_request',
          agentCall: {agentMemberId: COMETTO, requestedBy: JIAN}, edited: false, images: 0, videos: 0, files: 0,
        },
        'ch-mine': {
          id: 'm-2', seq: 2, authorMemberId: ME, createdAtMs: nowMs - 1_000, type: 'approval_request',
          agentCall: {agentMemberId: COMETTO, requestedBy: ME}, edited: false, images: 0, videos: 0, files: 0,
        },
      },
      working: {},
      directory,
      expressions: [],
      selfMemberId: ME,
      groupDms: new Set(),
      locale,
      nowMs,
    });
    const byOther = rows.find(r => r.id === 'ch-other');
    const byMine = rows.find(r => r.id === 'ch-mine');
    expect(byOther?.words).toBe('동료B 님이 코메토를 불렀어요');
    expect(byOther?.lead).toBeNull();
    expect(byMine?.words).toBe('코메토를 불렀어요');
    expect(byMine?.lead).toBeNull();
  });

  it('차단한 사람이 부탁한 글도 「가린 글」이다. 누가 부탁했는지 답이 오기 전에는 말이 서지 않는다 (ADR-0241 D5)', async () => {
    const ref = {id: 'ref-1', role: 'origin', kind: 'message', ordinal: 0};
    const asked = createDeferred<Response>();
    const rooms: Room[] = [{id: 'dm-route', kind: 'dm', others: [ROUTE], said: {who: ROUTE, text: '부탁받은 말이에요', ago: 1, refs: [ref]}}];
    const home = (...people: string[]) => openHome(world({
      rooms,
      answer: ({path}) => {
        if (path.endsWith('/members/me/blocks')) return jsonResponse(200, {blocks: people.map(memberId => ({memberId, blockedAtMs: 1}))});
        return path.endsWith('/message-refs/resolve') ? asked.promise : undefined;
      },
    }));
    const shown = async () => screen.findByTestId('home-row-dm-route');
    await home();
    expect(await shown()).toHaveTextContent(/부탁받은 말이에요/);
    await drainRender();
    await home(JIAN);
    expect(await shown()).not.toHaveTextContent(/부탁받은 말이에요|가린 글/);
    await act(async () => asked.resolve(jsonResponse(200, {refs: {'m-dm-route': [{...ref, state: 'ready', onBehalfOfMemberId: JIAN}]}})));
    await waitFor(async () => expect(await shown()).toHaveTextContent(/가린 글/));
    expect(await shown()).not.toHaveTextContent(/부탁받은 말이에요/);
  });

  // 고치기 전에는 목록에 에이전트가 있어도 개인 에이전트만 세어 맥 앱 연결 안내 카드가 서서 빨개진다.
  it('안 읽은 줄은 이름이 굵고 글이 본문색이다. 알림을 끈 대화는 굵어지지 않고 글과 수가 흐리다', async () => {
    await openHome(world());
    await answered();
    const look = (id: string) => ({
      name: flatOf(row(id).getByTestId('home-row-name')).fontWeight,
      wordsColor: flatOf(row(id).getByTestId('home-row-words')).color,
      bubble: row(id).queryByTestId('home-row-bubble') !== null,
    });
    expect(look('dm-jian')).toEqual({name: '700', wordsColor: lightPalette.text, bubble: false});
    expect(look('dm-doyun')).toEqual({name: '600', wordsColor: lightPalette.textMuted, bubble: false});
    expect(look('dm-group')).toEqual(look('dm-doyun'));
    expect(row('dm-group').getByTestId('home-badge-muted')).toHaveTextContent('6');
    expect(flatOf(row('dm-group').getByTestId('home-badge-muted')).backgroundColor).toBe(lightPalette.surfaceMuted);
    expect(flatOf(row('dm-jian').getByTestId('home-badge-unread')).backgroundColor).toBe(lightPalette.accent);
  });

  it('쉬는 비서의 줄에는 점도 상태 말도 없다 (#8092)', async () => {
    const state = world({outside: true});
    await openHome(state);
    await answered();
    await waitFor(() => expect(sent(state, 'GET', `/agents/${ROUTE}/liveness`).length).toBeGreaterThan(0));
    await settle(50);
    expect(row('dm-route').queryByTestId('home-row-status-dot', HIDDEN)).toBeNull();
    expect(String(screen.getByTestId('home-row-dm-route').props.accessibilityLabel)).not.toMatch(/연결|온라인|오프라인|쉬는/);
  });

  it('얼굴 옆의 점이 말하는 접속 상태를 화면 읽기도 말한다. 점이 없는 줄은 말하지 않는다', async () => {
    await openHome(world({pins: ['dm-seou'], seats: {
      [JIAN]: {online: true}, [DOYUN]: {online: true, presenceStatus: 'away'}, [SEOU]: {online: false},
    }, answer: ({path}) => (path.endsWith(`/agents/${ROUTE}/liveness`) ? jsonResponse(200, {agentMemberId: ROUTE, state: 'inactive'}) : undefined)}));
    await answered();
    const label = (id: string) => String(screen.getByTestId(`home-row-${id}`).props.accessibilityLabel);
    const dotted = (id: string) => row(id).queryByTestId('home-row-status-dot', HIDDEN) !== null;
    await waitFor(() => expect(dotted('dm-route')).toBe(true));
    expect(label('dm-jian')).toContain('온라인');
    expect(label('dm-doyun')).toContain('자리 비움');
    expect(label('dm-seou')).toMatch(/오프라인.*고정됨/);
    expect(label('dm-route')).toContain('연결 안 됨');
    expect(rowIds().filter(id => !dotted(id))).toEqual(['dm-group']);
    toPane('rooms');
    expect(rowIds().filter(dotted)).toEqual([]);
    for (const id of ['ch-box', 'ch-ship', 'ch-pay']) expect(label(id)).not.toMatch(/온라인|오프라인|자리 비움|연결/);
  });

  it('이모티콘만 보낸 글은 「(이모티콘)」이다: 여러 개를 이어 보내 서버가 끝을 잘랐어도 그렇다. 말이 섞였거나 모르는 이름이면 적힌 그대로다', async () => {
    const state = world({answer: ({path}) => (path.endsWith('/expressions')
      ? jsonResponse(200, {workspaceId: WS_ID, version: '3', baseVersion: null, reset: true, addPolicy: 'members', items: FIXTURE_EXPRESSIONS.map(item => ({...item, workspaceId: WS_ID}))})
      : undefined)});
    const says: Record<string, string> = {
      'dm-jian': ':party_parrot:',
      'dm-route': `${':ki_jeol:'.repeat(8)}:ki_jeo…`,
      // 이름이 끝나는 자리에서 꼭 맞게 잘렸다.
      'dm-group': `${':party_parrot::ki_jeol:'.repeat(2)}:party_parrot:…`,
      'dm-doyun': '좋아요 :thumbs_up:',
      'dm-seou': ':nobody_knows:',
    };
    state.rooms = state.rooms.map((room): Room => (says[room.id] === undefined ? room : {...room, said: said(room.id === 'dm-doyun' ? ME : SEOU, says[room.id], 3)}));
    await openHome(state);
    await waitFor(() => expect(words('dm-jian')).toBe('(이모티콘)'));
    expect(words('dm-route')).toBe('(이모티콘)');
    expect(words('dm-group')).toBe('윤서우: (이모티콘)');
    expect(words('dm-doyun')).toBe('나: 좋아요 :thumbs_up:');
    expect(words('dm-seou')).toBe(':nobody_knows:');
    // 화면 읽기도 같은 말이다.
    expect(screen.getByTestId('home-row-dm-jian').props.accessibilityLabel).toMatch(/\(이모티콘\)/);
    expect(screen.getByTestId('home-row-dm-jian').props.accessibilityLabel).not.toContain('party_parrot');
  });

  it('여섯이 모인 긴 이름에 사람 수 · 고정 · 알림 끔이 다 붙어도 표시와 시각은 줄지 않는다: 상태 한마디 → 이름 차례로 준다', async () => {
    await openHome(world({pins: ['dm-group', 'dm-jian']}));
    await waitFor(() => expect(rowIds()[0]).toBe('dm-group'));
    const group = row('dm-group');
    const head = group.getByTestId('home-row-name').parent!.parent!;
    const order = within(head).getAllByTestId(/^home-row-(name|count|pinned|muted|note|time)$/).map(node => node.props.testID);
    // 이름 바로 옆에 사람 수 → 고정 → 알림 끔, 시각은 오른쪽 끝에 혼자.
    expect(order).toEqual(['home-row-name', 'home-row-count', 'home-row-pinned', 'home-row-muted', 'home-row-time']);
    expect(group.getByTestId('home-row-name')).toHaveTextContent(/강도윤.*윤서우/);
    expect(group.getByTestId('home-row-name')).not.toHaveTextContent(/6명/);
    expect(group.getByTestId('home-row-count')).toHaveTextContent('6');
    const shrink = (id: string, of = group) => flatOf(of.getByTestId(id)).flexShrink;
    expect([shrink('home-row-name'), shrink('home-row-count'), shrink('home-row-pinned'), shrink('home-row-muted'), shrink('home-row-time')]).toEqual([1, 0, 0, 0, 0]);
    expect(flatOf(group.getByTestId('home-row-time')).marginLeft).toBe('auto');
    // 상태 한마디는 남은 자리만 쓴다(제 폭을 조르지 않는다). 이름은 제 폭에서 시작해, 한마디가 사라진 뒤에야 준다.
    const note = row('dm-jian').getByTestId('home-row-note');
    expect(note).toHaveTextContent('오전엔 촬영장');
    expect(flatOf(note.parent!.parent!)).toMatchObject({flexBasis: 0, flexShrink: 1, overflow: 'hidden'});
    expect(flatOf(row('dm-jian').getByTestId('home-row-name')).flexBasis).toBeUndefined();
  });

  it('시각과 안 읽은 수의 오른쪽 끝이 한 줄(여백 20)에 서고, 채널 둘러보기(높이 56)의 글은 이름과 같은 세로선에 선다', async () => {
    letters(1);
    await openHome(world());
    await answered();
    const rowNode = screen.getByTestId('home-row-dm-jian');
    expect(flatOf(rowNode)).toMatchObject({paddingHorizontal: 20, gap: 14, height: 72});
    const time = row('dm-jian').getByTestId('home-row-time');
    const sub = row('dm-jian').getByTestId('home-row-sub');
    const badge = row('dm-jian').getByTestId('home-badge-unread');
    const wordsNode = row('dm-jian').getByTestId('home-row-words');
    // 첫 줄의 시각과 둘째 줄의 수가 같은 열(flex: 1)의 오른쪽 끝에서 끝난다.
    expect(flatOf(time)).toMatchObject({marginLeft: 'auto', flexShrink: 0, fontSize: 13, fontWeight: '500'});
    expect(flatOf(sub)).toMatchObject({flexDirection: 'row', alignItems: 'center', minHeight: 22});
    expect(flatOf(wordsNode)).toMatchObject({flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20});
    expect(flatOf(badge)).toMatchObject({flexShrink: 0, minWidth: 22, minHeight: 22, paddingHorizontal: 6});
    expect(within(sub).getByTestId('home-badge-unread')).toBeTruthy();

    toPane('rooms');
    const browse = screen.getByTestId('home-end-browse');
    expect(flatOf(browse)).toMatchObject({minHeight: 56, paddingHorizontal: 20, gap: 14});
    // 아이콘 칸 폭 48 + 틈 14 + 여백 20 = 82 — 다른 줄의 이름과 같은 세로선이다.
    const iconRoom = browse.findAll((node: typeof browse) => typeof node.type === 'string' && flatOf(node).width === 48);
    expect(iconRoom.length).toBeGreaterThanOrEqual(1);
    expect(flatOf(row('ch-box').getByTestId('home-row-hash'))).toMatchObject({width: 48, height: 48, borderRadius: 14});
  });

  it('여럿이 있는 대화는 이름 차례 앞 둘의 얼굴(33)이 겹치고, 뒤 얼굴은 바탕색 테두리 없이 2pt 파인다', async () => {
    const state = world();
    state.rooms.push({id: 'dm-with-ai', kind: 'dm', others: [JIAN, ROUTE], admitted: true, said: said(JIAN, '같이 봐요', 2)});
    await openHome(state);
    await answered();
    const group = row('dm-group');
    const box = group.getByTestId('home-row-group-face');
    expect(flatOf(box)).toMatchObject({width: 48, height: 48});
    const back = group.getByTestId('home-group-face-back');
    const front = group.getByTestId('home-group-face-front');
    expect(flatOf(back)).toMatchObject({position: 'absolute', left: 0, top: 0, width: 33, height: 33});
    expect(flatOf(front)).toMatchObject({position: 'absolute', right: 0, bottom: 0, width: 33, height: 33});
    // 48 - 33/2 = 31.5, 33/2 + 2 = 18.5 — 바탕색 테두리가 아니라 2pt 투명 파임이다.
    expect(back.props).toMatchObject({holeX: 31.5, holeY: 31.5, holeRadius: 18.5});
    for (const face of [back, front]) {
      expect(flatOf(face).borderWidth).toBeUndefined();
      expect(flatOf(face).borderColor).toBeUndefined();
    }
    // 이름 차례 앞 둘: 강도윤(강) → 백지안(백).
    expect(within(back).getByTestId('avatar-initial', HIDDEN)).toHaveTextContent('강');
    expect(within(front).getByTestId('avatar-initial', HIDDEN)).toHaveTextContent('백');
    // 사람 하나 + 에이전트는 겹친 두 얼굴이 아니라 한 얼굴이고, 목록에 대표 얼굴과 수는 서지 않는다. 같은 사람 대화가 둘이라 옅은 글만 붙는다(#8126 증보 5).
    expect(row('dm-with-ai').queryByTestId('home-row-group-face')).toBeNull();
    expect(row('dm-with-ai').queryByTestId('dm-agent-tag', HIDDEN)).toBeNull();
    expect(row('dm-with-ai').getByTestId('home-row-agent-note')).toHaveTextContent('배송 길잡이');
  });

  it('미리 보기의 여섯 가지 말과 실시간 사진(images: 0 → 장수 바로잡힘)이 줄에 그대로 선다', async () => {
    const wire = jest.requireMock('centrifuge') as {__clients: {subs: Map<string, {__emit: (event: string, ctx: unknown) => void}>}[]; __reset: () => void};
    wire.__reset();
    const state = world({rooms: [
      {id: 'dm-photo1', kind: 'dm', others: [JIAN], unread: 1, said: {who: JIAN, ago: 1, attachments: {images: 1, videos: 0, files: 0}}},
      {id: 'dm-photo3', kind: 'dm', others: [DOYUN], said: {who: ME, ago: 2, attachments: {images: 3, videos: 0, files: 0}}},
      {id: 'dm-video', kind: 'dm', others: [HARIN], unread: 2, said: {who: HARIN, ago: 3, attachments: {images: 0, videos: 1, files: 0}}},
      {id: 'dm-file1', kind: 'dm', others: [TAEGYEONG], said: {who: TAEGYEONG, ago: 4, attachments: {images: 0, videos: 0, files: 1}}},
      {id: 'dm-file2', kind: 'dm', others: [SEOU], said: {who: SEOU, ago: 5, attachments: {images: 0, videos: 0, files: 2}}},
      {id: 'dm-appr', kind: 'dm', others: [ROUTE], unread: 1, said: {who: ROUTE, ago: 6, type: 'approval_request'}},
    ]});
    await openHome(state);
    await answered();
    expect(words('dm-photo1')).toBe('(사진)');
    expect(words('dm-photo3')).toBe('나: (사진 3장)');
    expect(words('dm-video')).toBe('(동영상)');
    expect(words('dm-file1')).toBe('(파일)');
    expect(words('dm-file2')).toBe('(파일 2개)');
    expect(words('dm-appr')).toBe('(승인 요청)');

    // 실시간 사진이 장수 없이(images: 0) 도착해도 먼저 「(사진)」이 서고, 다시 읽은 뒤 장수가 바로잡힌다.
    await waitFor(() => expect(wire.__clients.at(-1)!.subs.has(centrifugoChannelName(WS_ID, 'dm-file1'))).toBe(true));
    const sub = wire.__clients.at(-1)!.subs.get(centrifugoChannelName(WS_ID, 'dm-file1'))!;
    state.rooms = state.rooms.map(room => (room.id === 'dm-file1' ? {...room, said: {who: TAEGYEONG, ago: 0, seq: 105, attachments: {images: 3, videos: 0, files: 0}}} : room));
    act(() => sub.__emit('publication', {data: {
      type: 'message.new', v: 1, ts: Date.now(), seq: 105,
      payload: {id: 'live-photo', channel_id: 'dm-file1', seq: 105, type: 'image', body: '', author_member_id: TAEGYEONG, hlc_ts: 1, hlc_count: 0, created_at_ms: Date.now()},
    }}));
    expect(words('dm-file1')).toBe('(사진)');
    await settle(2_500);
    await waitFor(() => expect(words('dm-file1')).toBe('(사진 3장)'));
  });

  it('320 폭과 가장 큰 글자에서도 이름만 줄어들고 수 · 표시 · 시각 · 안 읽은 수는 줄지 않는다', async () => {
    const savedScreen = Dimensions.get('screen');
    act(() => Dimensions.set({window: {...window, width: 320, fontScale: 3}, screen: {...savedScreen, width: 320, fontScale: 3}}));
    try {
      const state = world({pins: ['dm-group']});
      state.rooms = state.rooms.map(room => (room.id === 'dm-group' ? {...room, others: [DOYUN, JIAN, HARIN, TAEGYEONG, SEOU, ROUTE], admitted: true, unread: 12} : room));
      await openHome(state);
      await waitFor(() => expect(rowIds()[0]).toBe('dm-group'));
      const group = row('dm-group');
      expect(flatOf(screen.getByTestId('home-row-dm-group')).height).toBe(homeRowHeight(3));
      expect(group.getByTestId('home-row-name').props.numberOfLines).toBe(1);
      expect(flatOf(group.getByTestId('home-row-name')).flexShrink).toBe(1);
      expect(group.queryByTestId('dm-agent-tag', HIDDEN)).toBeNull();
      for (const id of ['home-row-count', 'home-row-pinned', 'home-row-muted', 'home-row-time', 'home-badge-muted']) {
        expect([id, flatOf(group.getByTestId(id, HIDDEN)).flexShrink]).toEqual([id, 0]);
      }
      expect(group.getByTestId('home-row-words').props.numberOfLines).toBe(1);
    } finally {
      act(() => Dimensions.set({window, screen: savedScreen}));
    }
  });
});

describe('차례', () => {
  it('고정한 것이 정한 차례로 맨 위에, 나머지는 최근 글부터다', async () => {
    const state = world({pins: ['ch-ship', 'dm-doyun', 'DM-JIAN']});
    await openHome(state);
    await waitFor(() => expect(rowIds()).toEqual(['dm-doyun', 'dm-jian', 'dm-route', 'dm-group', 'dm-seou']));
    expect(row('dm-doyun').getByTestId('home-row-pinned')).toBeTruthy();
    expect(row('dm-route').queryByTestId('home-row-pinned')).toBeNull();
    toPane('rooms');
    expect(rowIds()).toEqual(['ch-ship', 'ch-box', 'ch-pay']);
  });

  it('내려가 읽는 동안 새 글이 와도 차례는 그대로이고 「새 글 N」이 선다. 누르면 맨 위로 가며 새 차례가 된다. 칸마다 따로다', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    const state = world();
    const {client} = await openHome(state);
    await answered();
    scrollTo('people', 300);
    const speak = async (id: string, text: string) => {
      state.rooms = state.rooms.map(room => (room.id === id ? {...room, said: {...room.said!, text, ago: 0, seq: 101}} : room));
      await act(async () => { await client.refetchQueries({queryKey: ['conversations-latest', WS_ID]}); });
    };
    await speak('dm-group', '목요일로 정했어요');
    await waitFor(() => expect(words('dm-group')).toBe('윤서우: 목요일로 정했어요'));
    expect(rowIds()).toEqual(['dm-jian', 'dm-route', 'dm-doyun', 'dm-group', 'dm-seou']);
    expect(screen.getByTestId('home-new-posts')).toHaveTextContent('새 글 1');
    // 채널 칸은 맨 위에 있어 바로 새 차례다.
    toPane('rooms');
    expect(screen.queryByTestId('home-new-posts')).toBeNull();
    await speak('ch-pay', '다시 셌어요');
    await waitFor(() => expect(rowIds()[0]).toBe('ch-pay'));
    toPane('people');
    fireEvent.press(screen.getByTestId('home-new-posts'));
    expect(scroll).toHaveBeenLastCalledWith({offset: 0, animated: true});
    scrollTo('people', 0);
    expect(rowIds()[0]).toBe('dm-group');
    expect(screen.queryByTestId('home-new-posts')).toBeNull();
  });
});

describe('새 글을 바로 듣는 방', () => {
  type Sub = {unsubscribeCount: number; subscribeCount: number; __emit: (event: string, ctx: unknown) => void};
  const wire = jest.requireMock('centrifuge') as {__clients: {subs: Map<string, Sub>}[]; __reset: () => void};
  beforeEach(() => wire.__reset());
  /** 지금 듣고 있는 방. */
  const heard = (state: HomeWorld) => {
    const {subs} = wire.__clients.at(-1)!;
    return state.rooms.map(({id}) => id).filter(id => subs.has(centrifugoChannelName(WS_ID, id)));
  };

  it('말이 많은 채널이 자리를 다 가져가지 않는다: 사람 칸의 위쪽도 처음부터 듣고, 그 글은 1분을 기다리지 않고 바로 바뀐다. 칸을 넘겨도 구독은 그대로다', async () => {
    const people = [JIAN, DOYUN, HARIN, TAEGYEONG, SEOU];
    const state = world({rooms: [
      // 채널 45개가 모두 사람보다 새 글을 가졌다.
      ...Array.from({length: 45}, (_, at): Room => ({id: `ch-${at}`, kind: 'public', name: `방-${at}`, unread: 1, said: said(JIAN, `소식 ${at}`, at + 1)})),
      ...people.map((who, at): Room => ({id: `dm-${at}`, kind: 'dm', others: [who], said: said(who, '지난 글', 600 + at)})),
    ]});
    await openHome(state);
    await answered();
    await waitFor(() => expect(heard(state).filter(id => id.startsWith('dm-'))).toEqual(['dm-0', 'dm-1', 'dm-2', 'dm-3', 'dm-4']));
    // 한 칸이 짧으면 남은 자리는 다른 칸의 것이다. 모두 마흔이다.
    const before = heard(state);
    expect(before).toHaveLength(40);
    expect(before).toContain('ch-34');
    expect(before).not.toContain('ch-35');

    const asked = sent(state, 'GET', '/conversations/latest').length;
    act(() => wire.__clients.at(-1)!.subs.get(centrifugoChannelName(WS_ID, 'dm-4'))!.__emit('publication', {data: {
      type: 'message.new', v: 1, ts: Date.now(), seq: 101,
      payload: {channel_id: 'dm-4', type: 'text', author_member_id: SEOU, hlc_ts: 1, hlc_count: 0, id: 'fresh', seq: 101, body: '지금 도착했어요', created_at_ms: Date.now()},
    }}));
    expect(words('dm-4')).toBe('지금 도착했어요');
    expect(rowIds()[0]).toBe('dm-4');
    expect(sent(state, 'GET', '/conversations/latest')).toHaveLength(asked);
    toPane('rooms');
    await settle(100);
    expect(heard(state)).toEqual(before);
  });

  it('고정한 줄부터, 두 칸을 번갈아 센다. 아직 1:1 이 없는 에이전트는 들을 방이 없다', () => {
    const line = (id: string, kind: 'person' | 'channel' | 'agent', from: 'dm' | 'channel' | 'agent'): HomeRow =>
      ({id, kind, unspoken: from === 'agent', row: {kind: from, unreadCount: 0, mentionCount: 0, muted: false}}) as unknown as HomeRow;
    const rows = [line('a', 'person', 'dm'), line('b', 'person', 'dm'), line('c', 'person', 'dm'), line('x', 'channel', 'channel'), line('y', 'channel', 'channel'), line(COMETTO, 'agent', 'agent')];
    const locale = {compareDisplay: () => 0} as unknown as LocaleService;
    const columns = homeColumns(rows, ['y', 'c'], locale);
    expect(columns.people.newcomers.map(({id}) => id)).toEqual([COMETTO]);
    expect(listenOrder(columns)).toEqual(['c', 'y', 'a', 'x', 'b']);
    expect(listenOrder(homeColumns([], [], locale))).toEqual([]);
  });
});

describe('꾹 누른 메뉴와 되돌리기 줄', () => {
  it('메뉴가 서고 읽음은 보내지 않는다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    hold('dm-jian');
    expect(await screen.findByTestId('channel-sheet-pin')).toBeTruthy();
    await settle(2_000);
    expect(state.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  });

  it('밤에는 답할 것 카드가 한 단 밝은 면이다', async () => {
    launch(world({approvals: [approval('ap-1')]}), {}, undefined, true);
    await answered();
    expect(flatOf(await screen.findByTestId('home-waiting')).backgroundColor).toBe(homeLook(darkPalette).lift);
  });

  it('밤에는 그 아래 서는 두 카드(앱이 꺼진 횟수 · 새 버전)도 같은 면이다', () => {
    render(
      <FixedScheme scheme="dark">
        <AppRunsCard off={false} onOff={() => undefined} onOk={() => undefined} />
        <AppUpdateBanner offer={{version: '0.1.53', latestBuild: 3130, currentBuild: 3120, testflight: true}} onPress={() => undefined} testID="banner" flush />
      </FixedScheme>,
    );
    for (const card of ['home-app-runs', 'banner']) expect(flatOf(screen.getByTestId(card, HIDDEN)).backgroundColor).toBe(homeLook(darkPalette).lift);
  });

  it('밤에는 사진 없는 얼굴이 배경보다, 메뉴가 누른 줄보다 한 단 밝다', async () => {
    launch(world(), {}, undefined, true);
    await answered();
    const {lift} = homeLook(darkPalette);
    expect(lift).not.toBe(darkPalette.surface);
    expect(flatOf(row('dm-doyun').getByTestId('avatar-human', HIDDEN)).backgroundColor).toBe(lift);
    hold('dm-jian');
    await screen.findByTestId('channel-sheet-pin');
    expect(flatOf(screen.getByTestId('press-menu')).backgroundColor).toBe(lift);
  });

  it.each([
    ['1:1', 'people', 'dm-jian'], ['여럿이 모인 대화', 'people', 'dm-group'], ['에이전트', 'people', 'dm-route'], ['채널', 'rooms', 'ch-box'],
  ] as const)('%s의 알림을 끄면 그 자리에서 이름 옆에 종이 붙고 되돌릴 수 있다', async (_what, pane, id) => {
    const state = world();
    state.rooms = state.rooms.map(room => ({...room, muted: false}));
    await openHome(state);
    await answered();
    toPane(pane);
    expect(row(id).queryByTestId('home-row-muted')).toBeNull();
    await choose(id, 'mute-toggle', 'quiet-always');
    await waitFor(() => expect(row(id).getByTestId('home-row-muted')).toBeTruthy());
    expect(sent(state, 'PUT', `/channels/${id}/notification-pref`).map(call => call.body)).toEqual([{muted: true}]);
    expect(screen.getByTestId('home-toast')).toHaveTextContent(/알림을 껐어요/);
    fireEvent.press(screen.getByTestId('home-toast-undo'));
    await waitFor(() => expect(row(id).queryByTestId('home-row-muted')).toBeNull());
    expect(sent(state, 'PUT', `/channels/${id}/notification-pref`).map(call => call.body)).toEqual([{muted: true}, {muted: false}]);
  });

  it('내일 아침까지 조용히 하고, 켠 것을 되돌리면 끝나는 때까지 돌아온다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    const puts = () => sent(state, 'PUT', '/channels/dm-jian/notification-pref').map(call => call.body);
    // 때가 서는 메뉴만 넓다: 「내일 아침까지」와 「오전 9:00」가 한 줄에 선다(확정 시안 1-01 A).
    const wide = (): number | undefined => {
      for (let node = screen.getByTestId('press-menu').parent; node !== null; node = node.parent) {
        const width = StyleSheet.flatten(node.props.style as never)?.['width' as never] as unknown;
        if (typeof width === 'number') return width;
      }
      return undefined;
    };
    hold('dm-jian');
    await screen.findByTestId('channel-sheet-mute-toggle');
    const narrow = wide() as number;
    fireEvent.press(screen.getByTestId('channel-sheet-mute-toggle'));
    await screen.findByTestId('channel-sheet-quiet-morning');
    expect(wide()).toBeCloseTo((narrow * PRESS_MENU.timedWidth) / PRESS_MENU.width);
    fireEvent.press(screen.getByTestId('channel-sheet-quiet-morning'));
    await waitFor(() => expect(puts()).toHaveLength(1));
    const until = puts()[0]?.mutedUntilMs as number;
    expect(puts()).toEqual([{muted: true, mutedUntilMs: until}]);
    expect(until).toBeGreaterThan(Date.now());
    expect(until - Date.now()).toBeLessThanOrEqual(33 * 3_600_000);
    expect(screen.getByTestId('home-toast')).toHaveTextContent(/내일 오전 9:00까지 조용해요/);
    // 뒤집힌 띠가 아니라 메뉴와 같은 떠 있는 면이다(확정 시안 2장 A).
    expect(StyleSheet.flatten(screen.getByTestId('home-toast').props.style).backgroundColor).toBe(homeLook(lightPalette).lift);

    // 조용한 동안 메뉴는 「알림 켜기」이고, 곁에 끝나는 때가 선다. 펼칠 것은 없다.
    hold('dm-jian');
    const on = await screen.findByTestId('channel-sheet-mute-toggle');
    expect(on).toHaveTextContent(/알림 켜기.*내일 오전 9:00까지/);
    fireEvent.press(on);
    await act(async () => { await jest.advanceTimersByTimeAsync(600); });
    expect(screen.queryByTestId('channel-sheet-quiet-hour')).toBeNull();
    expect(puts()[1]).toEqual({muted: false});
    fireEvent.press(screen.getByTestId('home-toast-undo'));
    await waitFor(() => expect(puts()[2]).toEqual({muted: true, mutedUntilMs: until}));
  });

  it('예전 목록의 메뉴에 있던 일은 새 홈의 메뉴에도 모두 있다. 더해진 것은 고정뿐이다', async () => {
    const every = /^channel-sheet-(?!more$|back$|backdrop$|error$)/;
    const read = async (ids: Record<string, string>) => {
      const found: Record<string, string[]> = {};
      for (const [id, testID] of Object.entries(ids)) {
        if (id.startsWith('ch-') && screen.queryByTestId('home-list') !== null) toPane('rooms');
        const node = screen.getByTestId(testID);
        fireEvent(node, 'touchStart', {nativeEvent: {pageX: 100, pageY: 300, locationX: 100, locationY: 10}});
        fireEvent(node, 'longPress');
        await screen.findByTestId('channel-action-sheet');
        found[id] = menuRowKeys('channel-sheet', every).sort();
        pressMenuBackdrop('channel-sheet');
        await settle(600);
      }
      return found;
    };
    // 한 갈래씩만 둔다: 예전 목록은 첫 화면만큼만 그려서 뒤의 줄은 여기 서지 않는다.
    const kinds = ['dm-jian', 'dm-doyun', 'dm-group', 'dm-route', 'ch-box'];
    const few = (over: Partial<HomeWorld> = {}) => {
      const state = world({role: 'admin', ...over});
      return {...state, rooms: state.rooms.filter(room => kinds.includes(room.id))};
    };
    launch(few({latest: 404}));
    await waitFor(() => expect(screen.getByTestId('sidebar-row-dm:dm-group')).toBeTruthy());
    const before = await read(Object.fromEntries(kinds.map(id => [id, id.startsWith('ch-') ? `sidebar-row-channel:${id}` : `sidebar-row-dm:${id}`])));
    await drainRender();
    await openHome(few());
    await answered();
    const after = await read(Object.fromEntries(kinds.map(id => [id, `home-row-${id}`])));
    // 폰의 메뉴가 아는 일이 모두 한 번은 견줘졌다.
    expect(new Set(Object.values(before).flat().map(key => key.replace('-toggle', '')))).toEqual(new Set(PHONE_CHANNEL_ACTION_KEYS));
    for (const [id, keys] of Object.entries(before)) expect(after[id]).toEqual([...keys, 'pin'].sort());
  });

  it('채널 나가기는 한 번 더 묻고, 나가면 줄이 사라진다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    toPane('rooms');
    hold('ch-box');
    await screen.findByTestId('channel-action-sheet');
    fireEvent.press(menuRow('channel-sheet-leave', 'channel-sheet'));
    expect(state.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    await settle(CONFIRM_ARM_MS + 40);
    fireEvent.press(screen.getByTestId('channel-leave-confirm-button'));
    await waitFor(() => expect(rowIds()).toEqual(['ch-ship', 'ch-pay']));
    expect(sent(state, 'DELETE', '/channels/ch-box/members/me')).toHaveLength(1);
  });

  it('고정하면 고정한 것의 맨 끝에 선다', async () => {
    const state = world({pins: ['dm-group']});
    await openHome(state);
    await waitFor(() => expect(rowIds()[0]).toBe('dm-group'));
    await choose('dm-doyun', 'pin');
    await waitFor(() => expect(rowIds().slice(0, 2)).toEqual(['dm-group', 'dm-doyun']));
    expect(state.pins).toEqual(['dm-group', 'dm-doyun']);
    expect(row('dm-doyun').getByTestId('home-row-pinned')).toBeTruthy();
  });

  it('읽음을 되돌리면 처음 안 읽은 글부터 다시 안 읽음이다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    await choose('dm-jian', 'mark-read');
    await waitFor(() => expect(row('dm-jian').queryByTestId('home-badge-unread')).toBeNull());
    fireEvent.press(await screen.findByTestId('home-toast-undo'));
    await waitFor(() => expect(sent(state, 'PUT', '/channels/dm-jian/read-state')).toHaveLength(2));
    expect(sent(state, 'PUT', '/channels/dm-jian/read-state')[1]?.body).toEqual({last_read_seq: 98, mark_unread_before_seq: 99});
    await waitFor(() => expect(row('dm-jian').getByTestId('home-badge-unread')).toHaveTextContent('2'));
  });

  it('읽음을 저장하지 못하면 되돌리기 자리에서 그렇다고 말하고, 줄은 안 읽은 채로 돌아온다', async () => {
    const state = world({answer: ({method, path}) => (method === 'PUT' && path.endsWith('/read-state') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined)});
    await openHome(state);
    await answered();
    await choose('dm-jian', 'mark-read');
    expect(await screen.findByText('바꾸지 못했어요. 다시 해 주세요.')).toBeTruthy();
    expect(screen.queryByTestId('home-toast-undo')).toBeNull();
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    expect(row('dm-jian').getByTestId('home-badge-unread')).toHaveTextContent('2');
  });
});

describe('오래 아무도 가져가지 않은 요청', () => {
  const asked = (triggerMessageId: string) => {
    const at = Date.now() - 5 * 3_600_000;
    return run('ch-ship', {triggerMessageId, triggerSummary: '비밀 요약', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, createdAtMs: at, updatedAtMs: at});
  };
  async function openRooms(state: HomeWorld) {
    const shown = await openHome(state);
    await answered();
    toPane('rooms');
    await waitFor(() => expect(words('ch-ship')).toBe('배송 길잡이: 아직 못 봤어요'));
    return shown;
  }

  it('답글에 남긴 부름은 해당 스레드에서 연다', async () => {
    const root = {id: 'root', channelId: 'ch-ship', seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME,
      type: 'text', body: '배송 일정', state: 'sent', createdAtMs: Date.now()};
    const reply = {...root, id: 'reply', rootId: root.id, seq: 2, body: '정리해 줘'};
    await openRooms(world({outside: true, runs: [asked(reply.id)], answer: ({path}) =>
      path.endsWith('/ch-ship/messages') ? jsonResponse(200, {messages: [root, reply]}) :
        path.endsWith('/messages/root/replies') ? jsonResponse(200, {messages: [reply]}) : undefined}));
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    await screen.findByTestId('thread-header-overlay');
    expect(screen.queryByTestId('jump-missed')).toBeNull();
    expect(screen.getByText(reply.body)).toBeTruthy();
    expect(screen.UNSAFE_root.findAll((node: {props: {landOn?: {messageId: string}}}) => node.props.landOn?.messageId === reply.id)).not.toHaveLength(0);
  });

  it('큰 글자는 승인 카드도 멤버와 채널 목록 안에서 함께 굴러간다', async () => {
    letters(2);
    await openHome(world({approvals: [approval('ap-1', {channelId: 'ch-ship'})]}));
    await answered();
    for (const pane of ['people', 'rooms'] as const) {
      toPane(pane);
      const list = within(screen.getByTestId(`home-list-${pane}`));
      expect(await list.findByTestId('home-waiting')).toBeTruthy();
      expect(list.queryByTestId('home-waiting-words')).toBeNull();
    }
  });

  it('우리 워커의 줄에서 기다리는 일에는 그 말을 하지 않는다: 가져갈 바깥 에이전트가 없다 (ADR-0245 CQ7-9)', async () => {
    // 코메토는 두 방에서 기다리고, 길잡이는 연결이 꺼져 있다. 서버의 줄은 셋 다 순번이 없다.
    const old = (channelId: string, agentMemberId: string) => ({...asked(`m-${channelId}`), id: `run-${channelId}`, channelId, agentMemberId});
    const state = world({outside: true, runs: [old('ch-box', COMETTO), old('ch-ship', ROUTE)], seats: {[COMETTO]: {channelIds: ['ch-box', 'ch-ship']}}});
    await openRooms(state);
    expect(words('ch-box')).toBe('강도윤: 안내문만 정해지면 오늘 인쇄 넘길게요');
  });

  it('「일하는 중」이라 하지 않고, 줄을 누르면 「취소」가 있는 그 글로 간다', async () => {
    const state = world({outside: true, runs: [asked('m-ch-ship')]});
    state.rooms = state.rooms.map(room => (room.id === 'ch-ship' ? {...room, said: said(ME, '지연된 곳을 정리해 줘', 300)} : room));
    const {client} = await openRooms(state);
    expect(JSON.stringify(client.getQueryData(['home-active-rooms', WS_ID]))).not.toContain('비밀');
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    // 대화 안에도 같은 「취소」가 있다 — 새 홈에는 「작업 중」 카드가 없어서 이것이 그 자리를 잇는다.
    // 입력창 위 한 줄이 「아직 못 봤어요」라 하고, 누르면 작은 창에 취소가 있다(#8092). 글 아래에서 되풀이하지 않는다.
    const rail = await screen.findByTestId('assistant-open');
    expect(rail).toHaveTextContent(/아직 못 봤어요/);
    expect(screen.queryByTestId('run-exception-stop-run-ch-ship-arm')).toBeNull();
    fireEvent.press(rail);
    expect(await screen.findByTestId(`turn-stop-${ROUTE}-arm`)).toHaveTextContent('취소');
    expect(landedOn()).toBe('m-ch-ship');
    expect(screen.queryByTestId('jump-missed')).toBeNull();
  });

  // 어제 안 가져간 부름 하나가 그 뒤의 새 글 아홉을 모두 가리고, 누르면 어제 글로 가던 일이다(#8092).
  it('그 뒤로 안 읽은 새 글이 있으면 줄은 마지막 글을 말하고, 누르면 새 글로 간다. 거두는 길은 남는다', async () => {
    const state = world({outside: true, runs: [asked('m-long-ago')]});
    state.rooms = state.rooms.map(room => (room.id === 'ch-ship' ? {...room, unread: 9, said: said(JIAN, '새 상자가 왔어요', 1)} : room));
    await openHome(state);
    await answered();
    toPane('rooms');
    hold('ch-ship');
    // 메뉴의 「요청 취소」가 서면 안 가져간 일을 이미 읽은 것이다.
    await screen.findByTestId('channel-sheet-cancel-request');
    expect(words('ch-ship')).toBe('백지안: 새 상자가 왔어요');
    expect(row('ch-ship').getByTestId('home-badge-unread')).toHaveTextContent('9');
    expect(row('ch-ship').queryByTestId('responding-dots', HIDDEN)).toBeNull();
    pressMenuBackdrop('channel-sheet');
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    await screen.findByTestId('assistant-open');
    expect(landedOn()).toBeUndefined();
  });

  it.each([[0, '배송 길잡이: 아직 못 봤어요'], [2, '백지안: 새 상자가 왔어요']] as const)('승인을 기다리는 일은 안 읽은 글이 %s개여도 맨 위 카드가 먼저 묻고, 줄은 그 일을 말하지 않는다', async (count, expected) => {
    const waits = run('ch-ship', {id: 'run-ap-1', status: 'awaiting_approval', phase: 'awaiting_approval', approvalId: 'ap-1'});
    const state = world({outside: true, runs: [waits, asked('m-long-ago')], approvals: [approval('ap-1', {channelId: 'ch-ship'})]});
    state.rooms = state.rooms.map(room => (room.id === 'ch-ship' ? {...room, unread: count, said: said(JIAN, '새 상자가 왔어요', 1)} : room));
    await openHome(state);
    await answered();
    expect(await screen.findByTestId('home-waiting')).toBeTruthy();
    toPane('rooms');
    await waitFor(() => expect(sent(state, 'GET', '/agent-runs').length).toBeGreaterThan(0));
    await settle(50);
    expect(words('ch-ship')).toBe(expected);
    expect(screen.getByTestId('home-waiting')).toBeTruthy();
  });

  it('그 줄을 꾹 누르면 요청을 거둘 수 있다 — 한 번 묻고, 실패하면 물음이 남는다', async () => {
    const state = world({outside: true, runs: [asked('m-long-ago')]});
    await openRooms(state);
    hold('ch-ship');
    fireEvent.press(await screen.findByTestId('channel-sheet-cancel-request'));
    await screen.findByTestId('channel-request-cancel-go');
    expect(sent(state, 'POST', '/cancel')).toHaveLength(0);
    // 위험 단추는 서고 나서 잠깐 눌림을 받지 않는다. 사람이 읽고 누르는 만큼 기다린다.
    const press = async () => {
      await settle(CONFIRM_ARM_MS + 40);
      fireEvent.press(screen.getByTestId('channel-request-cancel-go'));
    };
    state.answer = ({path}) => (path.endsWith('/cancel') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined);
    await press();
    expect(await screen.findByText('취소하지 못했어요. 다시 해 주세요.')).toBeTruthy();
    state.answer = undefined;
    state.progress = state.runs.map(one => ({...one, status: 'cancelled', phase: 'cancelled', updatedAtMs: Date.now(), endedAtMs: Date.now()}));
    state.runs = [];
    await press();
    expect(await screen.findByText('요청을 취소했어요')).toBeTruthy();
    expect(sent(state, 'POST', '/agent-runs/run-ch-ship/cancel')).toHaveLength(2);
    await waitFor(() => expect(words('ch-ship')).toBe('배송 길잡이: 성수 쪽 20분 늦어요'));
  });

  it('[한계] 그 글이 아직 읽어 오지 않은 옛 글이면 거기까지 가지 못하고, 그렇다고 말한다', async () => {
    await openRooms(world({outside: true, runs: [asked('m-long-ago')]}));
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    expect(await screen.findByTestId('jump-missed')).toBeTruthy();
    expect(screen.queryByTestId('run-exception-stop-run-ch-ship-arm')).toBeNull();
  });
});

describe('칸의 끝과 빈 칸', () => {
  it('채널 칸의 끝에는 채널 둘러보기가 선다', async () => {
    await openHome(world());
    await answered();
    toPane('rooms');
    expect(screen.getAllByTestId(/^home-end-/).map(node => node.props.testID)).toEqual(['home-end-browse']);
    fireEvent.press(screen.getByTestId('home-end-browse'));
    await waitFor(() => expect(screen.queryByTestId('home-end-browse')).toBeNull());
  });

  it('새 버전 안내는 두 칸 모두 목록의 첫머리에, 내 에이전트 자리는 멤버 칸의 끝에만 선다', async () => {
    (useAppUpdateOffer as jest.Mock).mockReturnValue({version: '0.1.53', latestBuild: 2, currentBuild: 1, testflight: true});
    // 내 맥으로 보내는 길이 있는 빌드이고, 내 개인 에이전트는 아직 없다.
    registerSpawnPort({wired: true, spawn: async () => ({kind: 'sent', controlId: 'ctl', replayed: false})});
    await openHome(world());
    await answered();
    for (const pane of ['people', 'rooms'] as const) {
      toPane(pane);
      const shown = within(screen.getByTestId(`home-list-${pane}`)).getAllByTestId(/^home-(update-banner|row-(dm|ch)-.+|end-.+|mac-agent-card)$/).map(node => String(node.props.testID));
      expect(shown[0]).toBe('home-update-banner');
      expect(shown.filter(id => id === 'home-mac-agent-card')).toHaveLength(pane === 'people' ? 1 : 0);
      if (pane === 'people') expect(shown.at(-1)).toBe('home-mac-agent-card');
      // 두 카드는 제 양옆 여백이 없다. 칸이 주지 않으면 화면 끝에 붙는다: 위의 「답할 것」 카드와 같은 12.
      const cards = pane === 'people' ? ['home-update-banner', 'home-mac-agent-card'] : ['home-update-banner'];
      for (const id of cards) expect([id, sideGap(within(screen.getByTestId(`home-list-${pane}`)).getByTestId(id))]).toEqual([id, 12]);
    }
  });

  it.each(['people', 'rooms'] as const)('%s 칸을 당기면 줄 · 마지막 글 · 고정 · 답할 것을 모두 다시 읽는다', async pane => {
    const state = world();
    await openHome(state);
    await answered();
    toPane(pane);
    await settle(3_000);
    state.calls = [];
    await act(async () => { void screen.getByTestId(`home-list-${pane}`).props.refreshControl.props.onRefresh(); });
    await settle(1_000);
    for (const end of ['/channels', '/roster', '/read-state', '/conversations/latest', '/sidebar-prefs', '/approvals', '/inbox']) expect([end, sent(state, 'GET', end).length]).toEqual([end, 1]);
  });

  it('게스트에게는 채널 둘러보기가 없다', async () => {
    await openHome(world({role: 'guest'}));
    await answered();
    toPane('rooms');
    await settle(500);
    expect(screen.queryByTestId('home-end-browse')).toBeNull();
  });

  it('빈 칸에는 할 수 있는 한 가지가 선다: 새 대화 시작 · 채널 둘러보기. 같은 문을 두 번 세우지 않는다', async () => {
    await openHome(world({rooms: [], seats: {[ROUTE]: {status: 'inactive'}, [COMETTO]: {status: 'inactive'}}}));
    // 부를 에이전트도 없는 공간이다. 에이전트가 있으면 그 줄이 선다(`homeMembers`).
    await waitFor(() => expect(screen.getByTestId('home-start-people')).toBeTruthy());
    expect(screen.getByTestId('home-start-people')).toHaveTextContent('새 대화 시작');
    // 위의 「답할 것」 카드 · 아래의 안내 카드와 같은 선이다(#8126).
    expect(sideGap(screen.getByTestId('home-start-people'))).toBe(12);
    toPane('rooms');
    expect(screen.getByTestId('home-start-rooms')).toHaveTextContent('채널 둘러보기');
    expect(screen.queryByTestId('home-end-browse')).toBeNull();
  });
});

describe('마지막 글의 답과 프레임', () => {
  let state: HomeWorld;
  let client: QueryClient;
  const lines = (seq = 12, text = '리본은 빨강으로 가요') => jsonResponse(200, {conversations: [
    {channelId: 'ch-box', lastMessage: {id: 'ch-box-12', seq, authorMemberId: JIAN, createdAtMs: Date.now() - 60_000, type: 'text', text, edited: false}},
  ]});
  let latest: () => Response | Promise<Response>;
  beforeEach(() => {
    resetSession();
    signIn(SELF);
    latest = () => lines();
    state = world({answer: ({method, path}) => (method === 'GET' && path.endsWith('/conversations/latest') ? latest() : undefined)});
    serve(state);
    client = makeQueryClient();
  });
  const wrap = ({children}: {children: React.ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const inSession = ({children}: {children: React.ReactNode}) => wrap({children: <SessionProvider member={SELF}>{children}</SessionProvider>});
  const payload = {channel_id: 'CH-BOX', type: 'text', author_member_id: JIAN, hlc_ts: 1, hlc_count: 0};
  const frame = (type: 'message.new' | 'message.edited', id: string, seq: number, body: string) =>
    ({type, v: 1, ts: Date.now(), seq, payload: {...payload, id, seq, body, created_at_ms: Date.now()}}) as MessageNewEvent;
  const asks = () => sent(state, 'GET', '/conversations/latest').length;

  it('새 답에 없는 방의 글은 바로 사라지고, 방은 이름으로 남는다', async () => {
    const day = world();
    const shown = await openHome(day);
    await answered();
    expect(words('dm-jian')).toBe('첫 줄만 봐 주세요');
    day.rooms = day.rooms.map((room): Room => (room.id === 'dm-jian' ? {...room, said: undefined} : room));
    await act(async () => { await shown.client.refetchQueries({queryKey: ['conversations-latest', WS_ID]}); });
    await waitFor(() => expect(screen.queryByText('첫 줄만 봐 주세요', HIDDEN)).toBeNull());
    expect(row('dm-jian').getByTestId('home-row-name')).toHaveTextContent('백지안');
  });

  /** 늦게 답하는 읽기를 시작하고, 그 답을 줄 손을 돌려준다. 답은 읽기를 시작할 때의 옛 글이다. */
  async function lateRead(refetch: () => Promise<unknown>) {
    const before = asks();
    let answer: (value: Response) => void = () => {};
    latest = () => new Promise<Response>(resolve => {
      answer = resolve;
    });
    let reading: Promise<unknown> = Promise.resolve();
    act(() => {
      reading = refetch();
    });
    await waitFor(() => expect(asks()).toBeGreaterThan(before));
    return () => act(async () => {
      answer(lines());
      await reading;
    });
  }

  it.each([
    ['새 글', '방금 보냈어요', (feed: ReturnType<typeof useLatestConversations>) => feed.listen.message(frame('message.new', 'new', 13, '방금 보냈어요'))],
    ['고친 글', '리본은 초록으로 가요', (feed: ReturnType<typeof useLatestConversations>) => feed.listen.message(frame('message.edited', 'ch-box-12', 12, '리본은 초록으로 가요'))],
    ['지운 글', undefined, (feed: ReturnType<typeof useLatestConversations>) => feed.listen.deleted('ch-box', {type: 'message.deleted', v: 1, ts: 1, seq: 12, payload: {message_id: 'ch-box-12'}})],
  ])('읽기가 도는 사이 온 것(%s)을 늦게 온 답이 되돌리지 않는다', async (_what, expected, arrive) => {
    const {result} = renderHook(() => useLatestConversations(WS_ID, true), {wrapper: inSession});
    await waitFor(() => expect(result.current.lines['ch-box']?.text).toBe('리본은 빨강으로 가요'));
    const finish = await lateRead(result.current.refetch);
    act(() => arrive(result.current));
    await finish();
    expect(result.current.lines['ch-box']?.text).toBe(expected);
  });

  it('새 글이 1분보다 자주 와도 1분마다 다시 읽고, 일하는 에이전트도 함께 읽는다', async () => {
    const {result} = renderHook(() => useLatestConversations(WS_ID, true), {wrapper: inSession});
    await settle(100);
    expect(result.current.state).toBe('ready');
    state.calls = [];
    for (let at = 0; at < 9; at += 1) {
      act(() => result.current.listen.message(frame('message.new', `n${at}`, 20 + at, '새 글')));
      await settle(20_000);
    }
    expect(asks()).toBeGreaterThanOrEqual(2);
    expect(sent(state, 'GET', '/agent-runs').length).toBeGreaterThanOrEqual(2);
  });

  it('새 글이 와도 이미 듣던 방의 구독은 그대로 두고, 빠진 방만 끊는다', async () => {
    const started: string[] = [];
    const stopped: string[] = [];
    const rail = {
      subscribeChannel: (_ws: string, id: string) => {
        started.push(id);
        return () => stopped.push(id);
      },
    };
    const live = {rail, status: 'connected', subscriptionsWanted: true} as unknown as React.ContextType<typeof RealtimeContext>;
    const {result, rerender} = renderHook(
      ({ids}: {ids: string[]}) => {
        const feed = useLatestConversations(WS_ID, true);
        useListenToRooms(WS_ID, ids, true, feed.listen);
        return feed;
      },
      {wrapper: ({children}: {children: React.ReactNode}) => inSession({children: <RealtimeContext.Provider value={live}>{children}</RealtimeContext.Provider>}), initialProps: {ids: ['ch-box', 'ch-ship']}},
    );
    await waitFor(() => expect(result.current.lines['ch-box']).toBeDefined());
    act(() => result.current.listen.message(frame('message.new', 'new', 13, '방금 보냈어요')));
    rerender({ids: ['ch-ship', 'ch-box']});
    expect([started, stopped]).toEqual([['ch-box', 'ch-ship'], []]);
    rerender({ids: ['ch-box']});
    expect(stopped).toEqual(['ch-ship']);
  });

  /** 방 `rooms` 개를 가진 홈의 읽기와 듣기. `on` 은 지금 붙어 있는 구독이다. */
  function listening(rooms: number) {
    const on = new Map<string, {onSubscribed: () => void}>();
    const rail = {
      subscribeChannel: (_ws: string, id: string, handlers: {onSubscribed: () => void}) => {
        on.set(id, handlers);
        return () => on.delete(id);
      },
    };
    const live = {rail, status: 'connected', subscriptionsWanted: true} as unknown as React.ContextType<typeof RealtimeContext>;
    const ids = Array.from({length: rooms}, (_, at) => `r${at}`);
    const shown = renderHook(
      ({visible}: {visible: boolean}) => {
        const feed = useLatestConversations(WS_ID, visible);
        useListenToRooms(WS_ID, ids, visible, feed.listen);
        return feed;
      },
      {wrapper: ({children}: {children: React.ReactNode}) => inSession({children: <RealtimeContext.Provider value={live}>{children}</RealtimeContext.Provider>}), initialProps: {visible: true}},
    );
    return {on, ids, ...shown};
  }

  it('방이 60개여도 앞의 40개만 듣는다. 그 40개가 한꺼번에 다시 붙어도 마지막 글은 한 번만 읽는다', async () => {
    const {on, ids, result} = listening(60);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect([...on.keys()]).toEqual(ids.slice(0, 40));
    await settle(3_000);
    const before = asks();
    act(() => on.forEach(({onSubscribed}) => onSubscribed()));
    await settle(3_000);
    expect(asks()).toBe(before + 1);
  });

  it('다시 붙으면 안 읽은 수도 한 번 다시 묻는다 — 붙기 전에 온 글이 굵기 없이 서 있지 않게', async () => {
    const {on, result} = listening(60);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await settle(3_000);
    const asked = jest.spyOn(QueryClient.prototype, 'invalidateQueries');
    act(() => on.forEach(({onSubscribed}) => onSubscribed()));
    await settle(3_000);
    expect(asked.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === 'read-state')).toHaveLength(1);
  });

  it('홈이 숨으면 듣지도 읽지도 않는다. 돌아오면 다시 듣고 한 번 읽는다', async () => {
    const {on, result, rerender} = listening(60);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await settle(3_000);
    rerender({visible: false});
    const before = asks();
    expect(on.size).toBe(0);
    await settle(180_000);
    expect(asks()).toBe(before);
    rerender({visible: true});
    await settle(3_000);
    expect([on.size, asks()]).toEqual([40, before + 1]);
  });

  it('처음 보는 서버가 바쁘다고(503) 한 번 답했으면, 그 뒤 연결이 끊겨도 새 홈 그대로다', async () => {
    latest = () => jsonResponse(503, {error: {code: 'conversations_busy', message: 'x'}});
    const states: string[] = [];
    const {result} = renderHook(() => {
      const feed = useLatestConversations(WS_ID, true);
      if (states.at(-1) !== feed.state) states.push(feed.state);
      return feed;
    }, {wrapper: inSession});
    await waitFor(() => expect(result.current.state).toBe('ready'));
    latest = () => { throw new TypeError('Network request failed'); };
    const before = asks();
    await act(async () => { await result.current.refetch(); });
    await settle(100);
    expect(asks()).toBeGreaterThan(before);
    expect(states).toEqual(['waiting', 'ready']);
    // 글을 받은 적이 없으니 그 길을 아는 서버라고 적어 두지는 않는다.
    expect(knownServer(WS_ID).latest).toBeUndefined();
  });

  it('이름의 첫 글자: 한글은 첫소리(된소리는 예사소리로), 라틴 글자는 대문자, 그 밖은 #', () => {
    expect(['겨울-상자', '까치', '빵', '하린', 'éclair', 'design', '3층', '事務'].map(initialOf)).toEqual(['ㄱ', 'ㄱ', 'ㅂ', 'ㅎ', 'E', 'D', '#', '#']);
  });

  /** 저장이 끝나고 얹어 둔 것을 내려놓을 때까지. */
  async function kept(ask: () => Promise<PinOutcome>): Promise<PinOutcome | undefined> {
    let outcome: PinOutcome | undefined;
    await act(async () => {
      void ask().then(answer => { outcome = answer; });
      await jest.advanceTimersByTimeAsync(50);
    });
    return outcome;
  }

  it('고정을 읽지 못하면 쓰지 않는다 — 통째로 바꿔 쓰는 길이라 다른 기기의 섹션을 지운다', async () => {
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ready).toBe(true));
    state.answer = ({path}) => (path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined);
    expect(await kept(() => result.current.set('ch-box', true))).toBe('failed');
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(0);
    expect(result.current.ids).toEqual([]);
  });

  it('고정은 방금 읽은 배치에서 하나만 바꾼다', async () => {
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ready).toBe(true));
    state.answer = ({method, path}) => (method === 'GET' && path.endsWith('/sidebar-prefs')
      ? jsonResponse(200, {prefs: {version: 1, sections: [{id: 's2', name: '다른 기기에서', order: 0, channelIds: ['ch-ship']}], starredChannelIds: ['ch-ship']}})
      : undefined);
    expect(await kept(() => result.current.set('ch-box', true))).toBe('done');
    expect(sent(state, 'PUT', '/sidebar-prefs')[0]?.body?.prefs).toMatchObject({sections: [{id: 's2'}], starredChannelIds: ['ch-ship', 'ch-box']});
  });

  it('읽는 사이 다른 계정으로 옮기면 쓰지 않고, 줄 서 있던 것은 읽지도 않는다 (#4289, ADR-0227 I-2)', async () => {
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ready).toBe(true));
    state.calls = [];
    state.answer = ({path}) => {
      if (path.endsWith('/sidebar-prefs')) nextSessionEpoch();
      return undefined;
    };
    expect(await kept(() => {
      void result.current.set('ch-box', true);
      return result.current.set('ch-ship', true);
    })).toBe('failed');
    expect(state.calls.filter(({path}) => path.endsWith('/sidebar-prefs')).map(({method}) => method)).toEqual(['GET']);
  });

  it('차례도 방금 읽은 목록 위에서 옮긴다: 그 사이 다른 기기에서 푼 것은 되살리지 않고, 늘어난 것과 다른 칸의 것은 잃지 않는다', async () => {
    state.pins = ['dm-jian', 'ch-ship', 'dm-doyun', 'dm-seou'];
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ids).toHaveLength(4));
    // 다른 기기가 도윤을 풀고 그룹 대화를 새로 고정했다. 이 기기는 아직 모른다.
    state.pins = ['dm-jian', 'ch-ship', 'dm-seou', 'dm-group'];
    state.calls = [];
    expect(await kept(() => result.current.move(['dm-jian', 'dm-doyun', 'dm-seou'], 'dm-seou', 0))).toBe('done');
    expect(state.calls.map(({method}) => method)).toEqual(['GET', 'PUT']);
    expect(state.pins).toEqual(['dm-seou', 'ch-ship', 'dm-jian', 'dm-group']);
    await waitFor(() => expect(result.current.ids).toEqual(state.pins));
  });

  it('옮긴 차례는 바로 보이고, 저장이 끝날 때까지 옛 차례가 한 번도 다시 서지 않는다. 연달아 옮겨도 그렇다', async () => {
    state.pins = ['dm-jian', 'dm-doyun', 'dm-seou'];
    const drawn = new Set<string>();
    const {result} = renderHook(() => {
      const pins = usePins(WS_ID, true);
      drawn.add(pins.ids.join());
      return pins;
    }, {wrapper: wrap});
    await waitFor(() => expect(result.current.ids).toHaveLength(3));
    // 답마다 20ms 가 걸리고 그 사이를 5ms 씩 그려 본다: 읽는 중 · 저장하는 중의 모습도 재야 한다.
    state.answer = ({method, path, body}) => (path.endsWith('/sidebar-prefs')
      ? new Promise<Response>(done => setTimeout(() => {
        if (method === 'PUT') state.pins = (body!.prefs as {starredChannelIds: string[]}).starredChannelIds;
        done(jsonResponse(200, {prefs: {version: 1, sections: [], starredChannelIds: state.pins}}));
      }, 20))
      : undefined);
    drawn.clear();
    const pane = state.pins;
    act(() => void result.current.move(pane, 'dm-jian', 2));
    expect(result.current.ids).toEqual(['dm-doyun', 'dm-seou', 'dm-jian']);
    act(() => void result.current.move(['dm-doyun', 'dm-seou', 'dm-jian'], 'dm-seou', 0));
    for (let at = 0; at < 24; at += 1) await settle(5);
    expect(state.pins).toEqual(['dm-seou', 'dm-doyun', 'dm-jian']);
    expect([...drawn]).toEqual(['dm-doyun,dm-seou,dm-jian', 'dm-seou,dm-doyun,dm-jian']);
  });

  it('차례를 저장하지 못하면 되돌린다. 바뀐 것이 없으면 쓰지 않는다', async () => {
    state.pins = ['dm-jian', 'dm-doyun'];
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ids).toHaveLength(2));
    expect(await kept(() => result.current.move(state.pins, 'dm-jian', 0))).toBe('done');
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(0);
    state.answer = ({method, path}) => (method === 'PUT' && path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined);
    expect(await kept(() => result.current.move(state.pins, 'dm-jian', 1))).toBe('failed');
    expect(result.current.ids).toEqual(['dm-jian', 'dm-doyun']);
    expect(result.current.ready).toBe(true);
  });

  it('먼저 떠난 읽기가 늦게 와도 방금 옮긴 차례를 덮지 않는다', async () => {
    state.pins = ['dm-jian', 'dm-doyun'];
    const {result} = renderHook(() => usePins(WS_ID, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ids).toHaveLength(2));
    let late: (response: Response) => void = () => undefined;
    let asked = 0;
    state.answer = ({method, path}) => {
      if (method !== 'GET' || !path.endsWith('/sidebar-prefs') || (asked += 1) > 1) return undefined;
      return new Promise<Response>(done => { late = done; });
    };
    act(() => void result.current.refetch());
    await waitFor(() => expect(asked).toBe(1));
    expect(await kept(() => result.current.move(['dm-jian', 'dm-doyun'], 'dm-jian', 1))).toBe('done');
    late(jsonResponse(200, {prefs: {version: 1, sections: [], starredChannelIds: ['dm-jian', 'dm-doyun']}}));
    await settle(50);
    expect(result.current.ids).toEqual(['dm-doyun', 'dm-jian']);
  });
});
