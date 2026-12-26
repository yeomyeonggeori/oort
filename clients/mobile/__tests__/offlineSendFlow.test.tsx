import NetInfo from '@react-native-community/netinfo';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Member, Message} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet, View} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ComettoMini} from '../src/design/brand/ComettoMini';
import {FixedScheme} from '../src/design/theme';
import {
  ConnectionProvider,
  NO_FEED,
  type SocketFeed,
} from '../src/features/connection/ConnectionProvider';
import {useConnectionBand} from '../src/features/connection/useConnectionBand';
import {useConnectionGates} from '../src/features/connection/useConnectionGates';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {readFailedSends} from '../src/features/conversation/failedSends';
import {stopSendLine} from '../src/features/conversation/sendLine';
import {Timeline} from '../src/features/conversation/Timeline';
import {useTimeline} from '../src/features/conversation/useTimeline';
import type {ChannelRail} from '../src/realtime/channelRail';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// #6027 오프라인 전송 흐름 종단간 시험:
//   - 대화 머리(`ConversationHeader`): 오프라인 동안 좌우로 구르는 한 색 코메토 + 「연결 중…」 (절대 배치, 흐름 밖)
//   - 입력창(`Composer`): 안내 문장 없음, 보내기 단추 열림, 첨부(+) 단추만 오프라인 잠금 유지
//   - 보내기 줄(`useTimeline` → `sendLine` → `sendQueueRunner`): 비행기 모드 대기 → 복귀 자동 1회 전송,
//     5분 한도 후 「전송 실패 · 다시 보내기 · 지우기」, 「다시 보내기」 연타에도 1회 전송
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const CH = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://api.example.com';
const T0 = 1_700_000_000_000;
const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};
const DIRECTORY = makeDirectory([
  {
    id: SELF_ID,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '한지후',
    handle: 'jihu',
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
]);

const netInfo = NetInfo as unknown as {__emit: (state: unknown) => void};
const rail = {subscribeChannel: jest.fn(() => () => undefined)} as unknown as ChannelRail;

interface PostRecord {
  clientMsgId: string;
  body: string;
}

let posts: PostRecord[] = [];
let postResolvers: Array<() => void> = [];
let deferPosts = false;

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function installFetch(): void {
  globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const match = /\/channels\/([^/]+)\/messages$/.exec(url);
    if (method === 'POST' && match !== null) {
      const parsed = JSON.parse(String(init?.body)) as {clientMsgId: string; body: string};
      posts.push({clientMsgId: parsed.clientMsgId, body: parsed.body});
      const makeOk = () =>
        jsonResponse(200, {
          id: `srv-${parsed.clientMsgId}`,
          channelId: decodeURIComponent(match[1]),
          seq: posts.length,
          hlcTs: posts.length,
          hlcCount: 0,
          authorMemberId: SELF_ID,
          type: 'text',
          body: parsed.body,
          state: 'sent',
          createdAtMs: Date.now(),
        } satisfies Partial<Message>);
      if (deferPosts) {
        return new Promise<Response>(resolve => {
          postResolvers.push(() => resolve(makeOk()));
        });
      }
      return Promise.resolve(makeOk());
    }
    if (url.includes('/messages')) {
      return Promise.resolve(jsonResponse(200, {messages: []}));
    }
    return Promise.resolve(jsonResponse(200, {}));
  }) as unknown as typeof fetch;
}

const feedRef: React.MutableRefObject<SocketFeed> = {current: NO_FEED};

function ConversationHarness(): React.JSX.Element {
  const {band} = useConnectionBand();
  const gates = useConnectionGates();
  const timeline = useTimeline(rail, WS, CH, SELF_ID);
  return (
    <View style={{flex: 1}}>
      <ConversationHeader
        title="일반"
        kind="public"
        directory={DIRECTORY}
        onBack={() => undefined}
        band={band}
      />
      <Timeline
        messages={timeline.state.messages}
        pending={timeline.pending}
        directory={DIRECTORY}
        myMemberId={SELF_ID}
        status={timeline.status}
        nowMs={Date.now()}
        onRetry={() => undefined}
        onResendPending={id => void timeline.resend(id)}
        onDiscardPending={id => void timeline.discard(id)}
        failures={timeline.failures}
      />
      <Composer
        channelLabel="일반"
        recipient="place"
        directory={DIRECTORY}
        viewerHumanId={SELF_ID}
        offline={!gates.canSend}
        attachmentTarget={{workspaceId: WS, channelId: CH}}
        onSend={body => void timeline.send(body)}
      />
    </View>
  );
}

function mountScreen() {
  const queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false}, mutations: {retry: false}},
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <FixedScheme scheme="light">
        <SessionProvider member={SELF}>
          <ConnectionProvider feedRef={feedRef}>
            <ConversationHarness />
          </ConnectionProvider>
        </SessionProvider>
      </FixedScheme>
    </QueryClientProvider>,
  );
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function setOnline(online: boolean) {
  await act(async () => {
    netInfo.__emit({isConnected: online, isInternetReachable: online});
  });
}

const realFetch = globalThis.fetch;

beforeEach(async () => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  posts = [];
  postResolvers = [];
  deferPosts = false;
  feedRef.current = NO_FEED;
  stopSendLine();
  __resetSessionStore();
  __resetServerBaseCache();
  await setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'tok',
    refreshToken: 'ref',
    realtimeWebSocketUrl: 'wss://rt.example.com',
    member: SELF,
  });
  installFetch();
  netInfo.__emit({isConnected: true, isInternetReachable: true});
});

afterEach(() => {
  cleanup();
  stopSendLine();
  globalThis.fetch = realFetch;
  jest.useRealTimers();
});

describe('#6027 폰 오프라인 보내기 · 머리 연결 표시 · 안내 문장 제거', () => {
  it('비행기 모드에서 글을 보내면 대기 줄로 서고, 연결이 돌아오면 사람 손 없이 같은 client_msg_id 로 한 번만 전송된다', async () => {
    mountScreen();
    await advance(50);

    // 비행기 모드 진입
    await setOnline(false);

    // 머리: 기존 「오프라인이에요」 대신 좌우로 구르는 한 색 코메토 + 「연결 중…」
    const banner = screen.getByTestId('connection-banner');
    expect(banner).toHaveTextContent('연결 중…');
    expect(within(banner).UNSAFE_getByType(ComettoMini).props.still).toBe(false);
    // 입력창 위 안내 문장 없음
    expect(screen.queryByTestId('composer-offline')).toBeNull();

    // 글 입력 → 보내기 단추 열림, 첨부(+) 단추는 오프라인 잠금 유지
    fireEvent.changeText(screen.getByTestId('composer-input'), '비행기 모드에서 쓴 글');
    expect(screen.getByTestId('composer-send').props.accessibilityState.disabled).toBe(false);
    expect(screen.getByTestId('composer-attach').props.accessibilityState.disabled).toBe(true);

    // 보내기
    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-send'));
    });

    // 입력창은 비워지고 대기 줄 + 기기 저장소에 기록됨, 오프라인 동안 POST 요청 0건
    expect(screen.getByTestId('composer-input').props.value).toBe('');
    expect(screen.getByText('비행기 모드에서 쓴 글')).toBeTruthy();
    const stored = readFailedSends(WS, CH, SELF_ID);
    expect(stored).toHaveLength(1);
    const savedClientMsgId = stored[0].row.clientMsgId;
    expect(posts).toHaveLength(0);

    // 연결 복귀 → 사람 손 없이 자동 1회 전송
    await setOnline(true);
    await advance(500);

    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({clientMsgId: savedClientMsgId, body: '비행기 모드에서 쓴 글'});
    expect(readFailedSends(WS, CH, SELF_ID)).toHaveLength(0);
    expect(screen.getByText('비행기 모드에서 쓴 글')).toBeTruthy();
  });

  it('한도(5분)까지 실패하면 「전송 실패」와 「다시 보내기」·「지우기」가 서고, 「다시 보내기」를 여러 번 눌러도 전송은 한 번이다', async () => {
    mountScreen();
    await advance(50);

    await setOnline(false);
    fireEvent.changeText(screen.getByTestId('composer-input'), '한도 뒤 다시 보낼 글');
    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-send'));
    });
    const stored = readFailedSends(WS, CH, SELF_ID);
    expect(stored).toHaveLength(1);
    const savedClientMsgId = stored[0].row.clientMsgId;

    // 5분 한도 초과 → 실패 줄로 전환
    await advance(300_000);
    expect(screen.getByTestId('pending-resend')).toBeTruthy();
    expect(screen.getByTestId('pending-discard')).toBeTruthy();

    // 말풍선을 눌러 실패 이유(오프라인이라 보내지 못했어요 / 전송 실패 계열) 확인
    fireEvent.press(screen.getByTestId('message-bubble-press'));
    expect(screen.getByTestId('pending-failed-reason')).toBeTruthy();

    // 온라인 복귀 후 서버 응답이 아직 돌아오기 전에 「다시 보내기」를 3번 연타
    deferPosts = true;
    await setOnline(true);
    const resendButton = screen.getByTestId('pending-resend');
    await act(async () => {
      fireEvent.press(resendButton);
      fireEvent.press(resendButton);
      fireEvent.press(resendButton);
    });

    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({clientMsgId: savedClientMsgId, body: '한도 뒤 다시 보낼 글'});

    // 응답 완료 → 확정
    await act(async () => {
      for (const resolve of postResolvers) resolve();
    });
    await advance(50);
    expect(posts).toHaveLength(1);
    expect(screen.queryByTestId('pending-resend')).toBeNull();
  });

  it('끊김 · 복귀 전 구간에서 입력창 안내 문장이 없고 입력창 위 구조와 머리 배치가 흔들리지 않는다', async () => {
    mountScreen();
    await advance(50);

    const composerRoot = screen.getByTestId('composer-root');
    const onlineChildCount = React.Children.toArray(composerRoot.props.children).length;
    expect(screen.queryByTestId('composer-offline')).toBeNull();

    // 오프라인 전환
    await setOnline(false);
    expect(screen.queryByTestId('composer-offline')).toBeNull();
    expect(React.Children.toArray(screen.getByTestId('composer-root').props.children).length).toBe(
      onlineChildCount,
    );
    // 머리 연결 알약은 흐름 밖 절대 배치라 목록·입력창을 밀지 않는다
    const layerStyle = StyleSheet.flatten(screen.getByTestId('connection-banner-layer').props.style);
    expect(layerStyle.position).toBe('absolute');

    // 온라인 복귀
    await setOnline(true);
    await advance(50);
    expect(screen.queryByTestId('composer-offline')).toBeNull();
    expect(React.Children.toArray(screen.getByTestId('composer-root').props.children).length).toBe(
      onlineChildCount,
    );
  });
});
