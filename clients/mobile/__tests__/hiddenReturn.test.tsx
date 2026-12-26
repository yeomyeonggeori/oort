import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {act, waitFor} from '@testing-library/react-native';
import React from 'react';
import {AppState, type AppStateStatus} from 'react-native';

import {Timeline} from '../src/features/conversation/Timeline';
import {HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {createQueryClient, installReactQueryBridges} from '../src/query/queryClient';
import {BACKGROUND_GRACE_MS} from '../src/realtime/backgroundPolicy';
import {RealtimeProvider} from '../src/realtime/RealtimeProvider';
import {SessionProvider} from '../src/session/useSession';
import {CH, directory, leaks, loud, MARK, ME, messageId, NOW, PEER, rest, say, SELF} from './fixtures/hidden';
import {drainRender, installFetch, jsonResponse, renderWithQuery, resetSession, signIn} from './testkit';

// 앱을 뒤에 뒀다 돌아온 사이 다른 기기에서 신고한 글 (ADR-0241 D5의 「다른 기기에서도 가려짐」). 소켓을 언제 내리고 올리는지(`backgroundPolicy`) ·
// 구독 · 앱의 질의 클라이언트는 모두 제품의 것이고, 가짜는 Centrifuge와 AppState뿐이다.

interface Sub {
  channel: string;
  state: string;
  subscribeCount: number;
  subscribe(): void;
  __subscribed(): void;
}
const fake = jest.requireMock('centrifuge') as {__clients: {subs: Map<string, Sub>}[]; __reset(): void; Centrifuge: {prototype: {newSubscription(channel: string, options: unknown): Sub}}};
// 진짜 centrifuge-js는 `subscribe()`에서 `subscribing`이 되고 서버가 답해야 `subscribed`다. 앱 전체의 가짜는 곧바로 `subscribed`라서, 여기서 맞추지 않으면
// 돌아온 뒤의 신호가 오지 않아도 초록이다.
const {newSubscription} = fake.Centrifuge.prototype;
beforeAll(() => {
  fake.Centrifuge.prototype.newSubscription = function (channel, options) {
    const sub = newSubscription.call(this, channel, options);
    sub.subscribe = () => {
      sub.subscribeCount += 1;
      sub.state = 'subscribing';
    };
    return sub;
  };
});
afterAll(() => {
  fake.Centrifuge.prototype.newSubscription = newSubscription;
});
const personal = () => fake.__clients.flatMap(client => [...client.subs.values()].filter(sub => sub.channel.startsWith('user:')));
/** 서버가 개인 통로의 구독에 답한다. */
const join = () => act(() => personal().forEach(sub => sub.__subscribed()));

const listen = AppState.addEventListener as unknown as jest.Mock;
const preset = listen.getMockImplementation();
const heard = new Set<(state: AppStateStatus) => void>();
const turn = (state: AppStateStatus) => {
  (AppState as {currentState: AppStateStatus}).currentState = state;
  return act(async () => [...heard].forEach(tell => tell(state)));
};

/** 소켓을 내리는 시계(15초)만 시험이 쥔다. 나머지 시계는 진짜다. */
let lapse: (() => void) | null;
const realSetTimeout = global.setTimeout;

const mine = (...seqs: number[]) => jsonResponse(200, {reports: seqs.map(seq => ({target: {kind: 'message', id: messageId(seq)}, reportedAtMs: 1, state: 'received'}))});
let reply: () => Response;
let reads: number;
let off: () => void;
beforeEach(() => {
  fake.__reset();
  heard.clear();
  resetSession();
  signIn(SELF);
  (AppState as {currentState: AppStateStatus}).currentState = 'active';
  listen.mockImplementation((type: string, tell: (state: AppStateStatus) => void) => {
    if (type === 'change') heard.add(tell);
    return {remove: () => heard.delete(tell)};
  });
  lapse = null;
  // `jest.spyOn`은 쓰지 않는다: 시험 도구가 시계 전체를 가짜로 알고 `waitFor`가 달리 돈다.
  global.setTimeout = ((run: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== BACKGROUND_GRACE_MS) return realSetTimeout(run, ms, ...args);
    lapse = run;
    return 0;
  }) as never;
  off = installReactQueryBridges();
  reads = 0;
  reply = () => mine();
  installFetch(url => {
    if (!url.endsWith('/moderation/reports/mine')) return jsonResponse(404, {});
    reads += 1;
    return reply();
  });
});
afterEach(async () => {
  await drainRender();
  off();
  global.setTimeout = realSetTimeout;
  listen.mockImplementation(preset);
});

it.each([['15초 안에', false], ['15초가 지나 소켓을 내린 뒤에', true]])('앱을 뒤에 뒀다 %s 돌아오면 그 사이 다른 기기에서 신고한 글이 가려진다', async (_name, parked) => {
  renderWithQuery(
    <SessionProvider member={SELF}>
      <RealtimeProvider>
        <HiddenProvider>
          <Timeline messages={[say(1, PEER, '보통 글'), loud(2)]} directory={directory} channelId={CH} channelKind="public" status="ready" reachedStart myMemberId={ME} nowMs={NOW} />
        </HiddenProvider>
      </RealtimeProvider>
    </SessionProvider>,
    createQueryClient(),
  );
  await waitFor(() => expect(leaks()).toContain(MARK.body));
  join();
  await rest(50);
  const before = reads;
  await turn('inactive');
  await turn('background');
  expect(lapse).not.toBeNull();
  if (parked) await act(async () => lapse!());
  // 소켓을 내렸으면 구독도 버려져서, 그 사이의 신호는 돌아와도 오지 않는다.
  expect(personal()).toHaveLength(parked ? 0 : 1);
  reply = () => mine(2);
  await turn('active');
  await rest(50);
  expect(personal()).toHaveLength(1);
  join();
  await waitFor(() => expect(leaks()).toEqual([]));
  expect(reads).toBeGreaterThan(before);
});
