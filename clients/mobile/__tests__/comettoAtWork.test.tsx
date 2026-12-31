import {COMETTO_LAP_MS, COMETTO_LINES, type ComettoMove} from '@momo/core/features/cometto/motion';
import {comettoPlan} from '@momo/core/features/cometto/doing';
import {parseTurnPlaceholderKey, turnPlaceholderKey, type AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import {AppState, ScrollView, StyleSheet, Text, View, type AppStateStatus} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ComettoSprite} from '../src/design/brand/ComettoSprite';
import {usePullRefresh} from '../src/design/refresh';
import {COMETTO_WORK} from '../src/design/tokens';
import {useComettoFloor} from '../src/features/agents/comettoFloor';
import {ComettoSpot, wearsCometto, type ComettoTurn} from '../src/features/agents/ComettoSpot';
import {observeAgentProgress, resetEndedRuns} from '../src/features/agents/endedRuns';
import {agentTurnsInChannel, clearAgentWorking, markAgentWorking, resetAgentWorking, useAgentWorkingSignals} from '../src/features/agents/workingSignal';
import {ComettoWorkingRow, useComettoFinale} from '../src/features/conversation/ComettoWorkingRow';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// 일하는 코메토의 자리 (#8097, ADR-0179 증보 2026-12-26). 무엇을 하는지의 규칙은 코어가 잰다(`doing.test.ts`). 여기서 재는 것은 폰이 그 대본을 끝까지 도는가 ·
// 한 화면에 하나만 도는가 · 끝나면 한 번 신난 뒤 원래 얼굴인가 · 멈추는 때 · 코메토가 아닌 에이전트에게 서지 않는가다.

const heard = new Set<(state: AppStateStatus) => void>();
const appState = AppState as unknown as {currentState: AppStateStatus; addEventListener: jest.Mock};
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
/** 지금 서 있는 그림들. 새로 선 그림만 폰에서처럼 한 번 풀린다: 서 있던 그림은 이름이 바뀌어도(다음 장 → 보이는 장) 다시 알리지 않는다. */
let standing = new Set<string>();
async function decode(): Promise<void> {
  const counts = new Map<string, number>();
  const now = screen.queryAllByTestId(/^cometto-(next-|idle|curious|greeting|excited|surprised|tap|roll)/, {includeHiddenElements: true}).map(pane => {
    const move = String(pane.props.testID).replace('cometto-', '').replace('next-', '').split('-')[0]!;
    const nth = counts.get(move) ?? 0;
    counts.set(move, nth + 1);
    return {pane, id: `${move}${nth}`};
  });
  const fresh = now.filter(({id}) => !standing.has(id));
  standing = new Set(now.map(({id}) => id));
  for (const {pane} of fresh) await act(async () => void fireEvent(pane, 'load'));
}
const shownAll = () => screen.queryAllByTestId(/^cometto-(idle|curious|greeting|excited|surprised|tap|roll)-\d+$/, {includeHiddenElements: true}).map(each => String(each.props.testID));
/** `ms` 동안 보인 움직임들과 저마다의 길이. */
async function watch(ms: number): Promise<{move: string; ms: number}[]> {
  const all: {move: string; ms: number}[] = [];
  for (let left = ms; left > 0; left -= 10) {
    await decode();
    const move = shownAll()[0]?.split('-')[1] ?? '얼굴';
    const last = all[all.length - 1];
    if (last?.move === move) last.ms += 10;
    else all.push({move, ms: 10});
    await pass(10);
  }
  return all;
}

let release = () => {};
beforeEach(async () => {
  installAppClock();
  heard.clear();
  standing = new Set();
  resetAgentWorking();
  resetEndedRuns();
  appState.currentState = 'active';
  appState.addEventListener.mockImplementation((_type: string, listener: (state: AppStateStatus) => void) => {
    heard.add(listener);
    return {remove: () => heard.delete(listener)};
  });
  release = await pinReduceMotion(false);
});
afterEach(() => {
  cleanup();
  release();
  jest.useRealTimers();
});

const FACE = <Text testID="face">얼굴</Text>;
const TALK: ComettoTurn = {state: 'working', runId: 'run'};
const HANDED: ComettoTurn = {...TALK, server: {phase: 'running', leaseState: 'live', queuedAtMs: 0}};
const end = (run_status: string) =>
  act(async () => observeAgentProgress({type: 'agent.status', v: 1, ts: 0, payload: {run_id: 'run', channel_id: 'dm', run_status, phase: run_status}} as never));
const spot = (turn: ComettoTurn | null, more: {place?: 'talk' | 'card' | 'home'; live?: boolean} = {}) => (
  <ComettoSpot turn={turn} face={FACE} place={more.place ?? 'home'} size={62} room={44} live={more.live ?? true} />
);

describe('대본을 도는 재생기', () => {
  it('맡긴 일: 톡톡 한 번과 굴리기 네 번을 끝없이 되풀이한다', async () => {
    render(<ComettoSprite size={62} pad={0} plan={comettoPlan({doing: 'working', forMs: 0, handed: true})} />);
    const round = COMETTO_LAP_MS.tap + COMETTO_LAP_MS.roll * 4;
    const seen = await watch(round * 3 + 1_500);
    expect(seen.slice(0, 6).map(({move}) => move)).toEqual(['tap', 'roll', 'tap', 'roll', 'tap', 'roll']);
    // 한 번 뛰는 동안(절반 150ms)을 더한 만큼이다. 어느 그림에도 멈춰 있지 않다.
    for (const {move, ms} of seen.slice(1, 5)) {
      const laps = COMETTO_LAP_MS[move as ComettoMove] * (move === 'roll' ? 4 : 1);
      expect(ms).toBeGreaterThanOrEqual(laps);
      expect(ms).toBeLessThan(laps + 260);
    }
  });

  it('칸의 차례와 시간이 표와 같다', async () => {
    render(<ComettoSprite size={62} pad={0} plan={comettoPlan({doing: 'working', forMs: 0, handed: false})} />);
    const frames: string[] = [];
    const times: number[] = [];
    for (let left = COMETTO_LAP_MS.tap; left > 0; left -= 10) {
      const now = shownAll()[0]!;
      if (frames[frames.length - 1] !== now) {
        frames.push(now);
        times.push(0);
      }
      times[times.length - 1]! += 10;
      await pass(10);
    }
    expect(frames).toEqual(COMETTO_LINES.tap.map(({frame}) => `cometto-tap-${frame}`));
    COMETTO_LINES.tap.forEach(({ms}, at) => expect(Math.abs(times[at]! - ms)).toBeLessThanOrEqual(10));
  });

  it('승인을 기다리면 궁금 한 번 다음에 쉬고, 다 쉬면 타이머가 없다', async () => {
    render(<ComettoSprite size={62} pad={0} plan={comettoPlan({doing: 'asking', forMs: 0, handed: false})} />);
    const seen = await watch(COMETTO_LAP_MS.curious + COMETTO_LAP_MS.idle * 23);
    expect(seen.map(({move}) => move)).toEqual(['curious', 'idle']);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('얼굴 자리', () => {
  it('일하는 동안 몸으로 서고, 끝나면 신남 한 번 뒤 원래 얼굴이다', async () => {
    const view = render(spot(TALK));
    // 그림이 풀리기 전에는 얼굴이 그대로다.
    expect(screen.getByTestId('face')).toBeTruthy();
    expect((await watch(2_000)).map(({move}) => move)).toEqual(['tap']);
    expect(screen.queryByTestId('face')).toBeNull();
    await end('succeeded');
    view.rerender(spot(null));
    // 마지막 모습을 하는 동안에도 원래 얼굴이 뒤에 비치지 않는다.
    await watch(300);
    expect(screen.queryByTestId('face')).toBeNull();
    const seen = await watch(COMETTO_LAP_MS.excited + 600);
    expect(seen.map(({move}) => move).filter(move => move !== 'tap')).toEqual(['excited', '얼굴']);
    expect(screen.getByTestId('face')).toBeTruthy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('굴리던 중에 끝나면 바퀴를 기다리지 않고 한 번 뛰어 신난다', async () => {
    const view = render(spot(HANDED));
    await watch(COMETTO_LAP_MS.tap + 700);
    expect(shownAll()[0]).toMatch(/^cometto-roll-/);
    await end('succeeded');
    view.rerender(spot(null));
    const [roll, next] = await watch(600);
    expect(next?.move).toBe('excited');
    // 뛰어오르는 절반(150ms)만큼이다: 바로 끊지도, 바퀴를 마저 돌지도 않는다.
    expect(roll!.ms).toBeGreaterThanOrEqual(130);
    expect(roll!.ms).toBeLessThanOrEqual(200);
  });

  it('실패하면 놀람 한 번 뒤 잠깐 쉬고, 취소와 모르는 끝은 곧바로 원래 얼굴이다', async () => {
    const view = render(spot(TALK));
    await watch(300);
    await end('failed');
    view.rerender(spot(null));
    const seen = await watch(COMETTO_LAP_MS.surprised + COMETTO_LAP_MS.idle * 3 + 800);
    expect(seen.map(({move}) => move).filter(move => move !== 'tap')).toEqual(['surprised', 'idle', '얼굴']);

    resetEndedRuns();
    view.rerender(spot(TALK));
    await watch(300);
    await end('cancelled');
    view.rerender(spot(null));
    expect(shownAll()).toEqual([]);
  });

  it('쉬던 중에 실패하거나 승인을 물어도 이미 서 있는 쉬기 그림을 다시 기다리지 않는다', async () => {
    // 쉬기는 다음 줄이기도 해서 내려가지 않는다. 서 있는 그림은 풀렸다고 다시 알리지 않으므로, 잊으면 놀란 장에 멈춰 서고 원래 얼굴로 돌아오지 못한다.
    const view = render(spot({...TALK, state: 'awaiting_approval'}));
    expect((await watch(COMETTO_LAP_MS.curious + 1_000)).map(({move}) => move)).toEqual(['curious', 'idle']);
    await end('failed');
    view.rerender(spot(null));
    const seen = await watch(COMETTO_LAP_MS.surprised + COMETTO_LAP_MS.idle * 3 + 800);
    expect(seen.map(({move}) => move)).toEqual(['surprised', 'idle', '얼굴']);

    standing = new Set();
    view.rerender(spot({...HANDED, server: {phase: 'queued', leaseState: 'stale', queuedAtMs: 0}}));
    expect((await watch(1_000)).map(({move}) => move)).toEqual(['idle']);
    view.rerender(spot({...TALK, state: 'awaiting_approval'}));
    expect((await watch(COMETTO_LAP_MS.curious + 1_000)).map(({move}) => move).slice(-2)).toEqual(['curious', 'idle']);
  });

  it('20초를 넘긴 답은 그때부터 굴린다', async () => {
    render(spot({...TALK, startedAtMs: Date.now() - 18_000}));
    expect((await watch(1_900)).map(({move}) => move)).toEqual(['tap']);
    expect((await watch(2_000)).map(({move}) => move)).toEqual(['tap', 'roll']);
  });

  it('「동작 줄이기」와 뒤에 있는 앱에서는 타이머가 없다', async () => {
    release();
    release = await pinReduceMotion(true);
    const view = render(spot(HANDED));
    await decode();
    expect((await watch(3_000)).length).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    view.unmount();
    release();
    release = await pinReduceMotion(false);
    render(spot(HANDED));
    await watch(500);
    appState.currentState = 'background';
    await act(async () => heard.forEach(listener => listener('background')));
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('한 화면에 움직임은 하나', () => {
  const moving = async () => {
    const seen = new Set<string>();
    for (let left = 1_200; left > 0; left -= 40) {
      await decode();
      shownAll().forEach((id, at) => seen.add(`${at}:${id}`));
      await pass(40);
    }
    return [0, 1].map(at => [...seen].filter(each => each.startsWith(`${at}:`)).length > 1);
  };
  const Peek = () => {
    useComettoFloor('ask', true);
    return null;
  };

  it('대화가 서 있으면 홈의 줄은 멈추고, 대화가 지면 홈의 줄이 돈다', async () => {
    const view = render(<>{spot(TALK)}{spot(TALK, {place: 'talk'})}</>);
    expect(await moving()).toEqual([false, true]);
    view.rerender(<>{spot(TALK)}</>);
    expect((await moving())[0]).toBe(true);
  });

  it('하단 줄에서 고개가 나와 있으면 홈의 줄은 가만히 있고, 덮인 화면은 줄을 서지 않는다', async () => {
    const view = render(<>{spot(TALK)}<Peek /></>);
    expect((await moving())[0]).toBe(false);
    view.rerender(<>{spot(TALK, {live: false})}</>);
    expect((await moving())[0]).toBe(false);
  });

  /** 당겨서 새로 받는 목록. */
  const List = ({active = true}: {active?: boolean}) => {
    const {refreshControl, scrollProps} = usePullRefresh(() => {}, 'list-refresh', {active});
    return <ScrollView testID="list" refreshControl={refreshControl} {...scrollProps} />;
  };
  const pullTo = (y: number) => fireEvent.scroll(screen.getByTestId('list'), {nativeEvent: {contentOffset: {x: 0, y}}});

  it('당기기 시작하면 서 있던 장에서 멈추고, 물러나면 다시 돈다. 그사이 끝났으면 곧바로 원래 얼굴이다', async () => {
    const view = render(<>{spot(TALK)}<List /></>);
    expect((await moving())[0]).toBe(true);
    pullTo(-60);
    expect(screen.getByTestId('pull-refresh-loader', {includeHiddenElements: true})).toBeTruthy();
    expect((await moving())[0]).toBe(false);
    pullTo(0);
    expect((await moving())[0]).toBe(true);
    pullTo(-60);
    await end('succeeded');
    view.rerender(<>{spot(null)}<List /></>);
    expect(shownAll()).toEqual([]);
    expect(screen.getByTestId('face')).toBeTruthy();
  });

  it('덮이거나 떠난 화면의 새로고침은 보이는 자리를 멈추지 않는다', async () => {
    const view = render(<>{spot(HANDED, {place: 'card'})}<List /></>);
    pullTo(-60);
    expect((await moving())[0]).toBe(false);
    // 다른 탭으로 갔다.
    view.rerender(<>{spot(HANDED, {place: 'card'})}<List active={false} /></>);
    expect((await moving())[0]).toBe(true);
    // 목록에서 대화를 열었다. 목록은 그 밑에 그대로 있고, 덮인 줄은 알려 주지 않는다.
    view.rerender(<><View key="talk">{spot(TALK, {place: 'talk'})}</View><List /></>);
    expect((await moving())[0]).toBe(true);
  });
});

// ---- 대화 ---------------------------------------------------------------------------

const agent = (id: string, more: object = {}) =>
  ({id, workspaceId: 'ws', kind: 'agent', status: 'active', displayName: '달무리봇', handle: id, channelIds: [], capabilities: [], ...more}) as unknown as RosterMember;
const cometto = agent('cometto', {displayName: '코메토', defaultIdentity: true});
const signal = (more: object = {}): AgentWorkingSignal =>
  ({memberId: 'cometto', channelId: 'dm', state: 'working', source: 'run', runId: 'run', startedAtMs: Date.now(), headlines: ['사진 고르는 중'], lastActivityAtMs: Date.now(), ...more}) as AgentWorkingSignal;

describe('대화의 하는 일 줄', () => {
  it('기본 신원의 얼굴로 서는 에이전트만이다', () => {
    expect([cometto, agent('other'), agent('photo', {defaultIdentity: true, avatarUrl: '/v1/workspaces/ws/members/photo/avatar/content?v=1'})].map(wearsCometto)).toEqual([true, false, false]);
    expect(makeDirectory([cometto]).members).toHaveLength(1);
  });

  it('하는 일을 한마디 적고, 화면 읽기에는 한 문장이다. 모르면 「작업 중…」', async () => {
    await act(async () => markAgentWorking(signal()));
    render(<ComettoWorkingRow channelId="dm" memberId="cometto" name="코메토" nowMs={Date.now()} />);
    expect(screen.getByTestId('cometto-doing').props.children).toBe('사진 고르는 중');
    expect(screen.getByTestId('working-row-cometto').props.accessibilityLabel).toBe('코메토가 하고 있어요: 사진 고르는 중');
    await act(async () => markAgentWorking(signal({headlines: []})));
    expect(screen.getByTestId('cometto-doing').props.children).toBe('작업 중…');
    await act(async () => markAgentWorking(signal({headlines: [], server: {...HANDED.server!, latestStage: '표지 고르는 중'}})));
    expect(screen.getByTestId('cometto-doing').props.children).toBe('표지 고르는 중');
    // 채널의 줄은 눌리지 않는다. 기록은 부른 글에서 연다.
    expect(screen.getByTestId('working-row-cometto').props.accessibilityRole).toBeUndefined();
  });

  it('소식이 끊긴 일은 얼마나 조용한지를 그 자리에 적는다 (#8126)', async () => {
    const quiet = {phase: 'running', leaseState: 'stale', queuedAtMs: 0, lastEventAtMs: Date.now() - 4 * 60_000} as const;
    await act(async () => markAgentWorking(signal({server: quiet})));
    render(<ComettoWorkingRow channelId="dm" memberId="cometto" name="코메토" nowMs={Date.now()} onOpen={() => {}} />);
    expect(screen.getByTestId('cometto-doing').props.children).toBe('4분째 소식 없음');
    expect(screen.getByTestId('working-row-cometto').props.accessibilityLabel).toBe('코메토 · 4분째 소식 없음');
  });

  /** 대화 화면이 하는 것 그대로: 신호에서 자리표시를 만들고, 마지막 모습까지 남긴다. `cell` 이 바뀌면 목록이 줄을 새로 세운 것이다. */
  const Talk = ({cell = 0}: {cell?: number}) => {
    const turns = agentTurnsInChannel(useAgentWorkingSignals(), 'dm', Date.now());
    const key = useComettoFinale('dm', turnPlaceholderKey(turns), turns, directory);
    return <View>{parseTurnPlaceholderKey(key).map(({memberId}) => <ComettoWorkingRow key={`${memberId}-${cell}`} channelId="dm" memberId={memberId} name="코메토" nowMs={Date.now()} />)}</View>;
  };
  const directory = makeDirectory([cometto]);

  it('끝나면 말이 먼저 지고, 한 번 신난 뒤 줄이 걷힌다', async () => {
    await act(async () => markAgentWorking(signal()));
    render(<Talk />);
    await watch(2_000);
    await end('succeeded');
    await act(async () => clearAgentWorking('dm', 'cometto'));
    expect(screen.queryByTestId('cometto-doing', {includeHiddenElements: true})).toBeNull();
    const seen = await watch(COMETTO_LAP_MS.excited + 600);
    expect(seen.map(({move}) => move).filter(move => move !== 'tap')).toEqual(['excited', '얼굴']);
    expect(screen.queryByTestId('working-row-cometto', {includeHiddenElements: true})).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('답과 끝이 한꺼번에 와서 목록이 줄을 새로 세워도, 말은 지고 한 번 신난 뒤 걷힌다 (#8126)', async () => {
    await act(async () => markAgentWorking(signal()));
    const view = render(<Talk />);
    await watch(300);
    standing = new Set();
    await act(async () => {
      observeAgentProgress({type: 'agent.status', v: 1, ts: 0, payload: {run_id: 'run', channel_id: 'dm', run_status: 'succeeded', phase: 'done'}} as never);
      clearAgentWorking('dm', 'cometto');
      view.rerender(<Talk cell={1} />);
    });
    expect(screen.queryByTestId('cometto-doing', {includeHiddenElements: true})).toBeNull();
    expect((await watch(COMETTO_LAP_MS.excited + 600)).map(({move}) => move)).toEqual(['excited', '얼굴']);
    expect(screen.queryByTestId('working-row-cometto', {includeHiddenElements: true})).toBeNull();
  });

  /** 걷히는 동안 줄이 지나간 높이들. 접히지 않은 줄에는 높이가 없다. */
  const heights = async (ms: number) => {
    const seen: number[] = [];
    for (let left = ms; left > 0; left -= 20) {
      await decode();
      const line = (screen.toJSON() as {children: {props: {style?: object}}[] | null}).children?.[0];
      const tall = (StyleSheet.flatten(line?.props.style) as {height?: number} | undefined)?.height;
      if (tall !== undefined && tall !== seen[seen.length - 1]) seen.push(tall);
      await pass(20);
    }
    return seen;
  };
  const finish = async () => {
    await end('succeeded');
    await act(async () => clearAgentWorking('dm', 'cometto'));
  };

  it('줄은 접히며 걷히고(읽던 글이 한 번에 내려오지 않는다), 「동작 줄이기」면 바로 걷힌다 (#8126)', async () => {
    await act(async () => markAgentWorking(signal()));
    const view = render(<Talk />);
    await watch(300);
    await finish();
    const seen = await heights(COMETTO_LAP_MS.excited + 1_000);
    expect(seen.length).toBeGreaterThan(5);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
    expect(seen[0]).toBeLessThanOrEqual(COMETTO_WORK.top + COMETTO_WORK.talk + COMETTO_WORK.bottom);
    expect(seen[seen.length - 1]).toBeLessThan(2);
    expect(screen.queryByTestId('working-row-cometto', {includeHiddenElements: true})).toBeNull();
    view.unmount();

    release();
    release = await pinReduceMotion(true);
    resetEndedRuns();
    await act(async () => markAgentWorking(signal()));
    render(<Talk />);
    await decode();
    await finish();
    expect(await heights(9_000)).toEqual([]);
    expect(screen.queryByTestId('working-row-cometto', {includeHiddenElements: true})).toBeNull();
  });

  it('1:1에서는 누르면 그 에이전트의 일을 열고, 마지막 모습은 눌리지 않는다 (#8126)', async () => {
    const open = jest.fn();
    await act(async () => markAgentWorking(signal()));
    const {rerender} = render(<ComettoWorkingRow channelId="dm" memberId="cometto" name="코메토" nowMs={Date.now()} onOpen={open} />);
    fireEvent.press(screen.getByTestId('working-row-cometto'));
    expect(open.mock.calls).toEqual([['cometto']]);
    await finish();
    rerender(<ComettoWorkingRow channelId="dm" memberId="cometto" name="코메토" nowMs={Date.now()} onOpen={open} />);
    fireEvent.press(screen.getByTestId('working-row-cometto', {includeHiddenElements: true}));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('무엇으로 끝났는지 모르거나 취소했으면 줄이 곧바로 걷힌다', async () => {
    for (const status of [null, 'cancelled']) {
      resetEndedRuns();
      await act(async () => markAgentWorking(signal()));
      const view = render(<Talk />);
      await watch(300);
      if (status !== null) await end(status);
      await act(async () => clearAgentWorking('dm', 'cometto'));
      expect(screen.queryByTestId('working-row-cometto', {includeHiddenElements: true})).toBeNull();
      view.unmount();
    }
  });
});

describe('서는 자리', () => {
  it('닫힌 목록이다 (ADR-0179 증보 §1 표 D)', () => {
    const src = path.join(__dirname, '../src');
    const users = (fs.readdirSync(src, {recursive: true}) as string[])
      .filter(file => /\.tsx$/.test(file) && /<ComettoSpot\b/.test(fs.readFileSync(path.join(src, file), 'utf8')))
      .sort();
    expect(users).toEqual([
      // 입력창 바로 위(#8092). 그 줄이 서면 목록의 줄(`ComettoWorkingRow`)은 서지 않는다: 대화의 코메토는 늘 하나다.
      'features/agents/AssistantRail.tsx',
      'features/conversation/ComettoWorkingRow.tsx',
      'features/home/latest/homeParts.tsx',
      'features/workItems/ComettoWorkCard.tsx',
    ]);
  });
});
