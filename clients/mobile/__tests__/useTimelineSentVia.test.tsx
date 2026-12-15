// #7449 (ADR-0216 D8 · D24 · R12) — 폰 글 모델(`useTimeline` + `createChannelRail`)이
// 목록(채널 · 스레드 답글) · 단건(전송 · 편집) · 실시간(`message.new` · `message.edited`)에서
// 서버 `sentVia` / `sent_via` 값을 원 응답과 같게 유지하고, 옛 응답(필드 없음)에도 글 손실이 0건임을 고정한다.

import type {Member} from '@momo/core/lib/api';
import {centrifugoChannelName} from '@momo/core/lib/realtimeEvents';
import {act, renderHook, waitFor} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {type ChannelRail, createChannelRail} from '../src/realtime/channelRail';
import {useTimeline} from '../src/features/conversation/useTimeline';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {drainRender, jsonResponse} from './testkit';

const WS = '22222222-2222-4222-8222-222222222222';
const CH = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE = 'https://api.example.com';

const DEV_LIST_ID = 'cccccccc-1111-4111-8111-cccccccccc01';
const APP_LIST_ID = 'cccccccc-1111-4111-8111-cccccccccc02';
const LIVE_DEV_ID = 'cccccccc-1111-4111-8111-cccccccccc03';
const LIVE_LEGACY_ID = 'cccccccc-1111-4111-8111-cccccccccc04';
const SINGLE_APP_ID = 'cccccccc-1111-4111-8111-cccccccccc05';
const REPLY_DEV_ID = 'cccccccc-1111-4111-8111-cccccccccc06';
const REPLY_LEGACY_ID = 'cccccccc-1111-4111-8111-cccccccccc07';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '테스터',
  handle: 'tester',
};

const tick = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

function wireMessage(
  id: string,
  seq: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    channelId: CH,
    seq,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
    authorMemberId: SELF_ID,
    type: 'text',
    body: `폰 글 ${seq}`,
    state: 'sent',
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
    ...extra,
  };
}

function makeRail(): {
  rail: ChannelRail;
  subscription: () => {
    __subscribed: (options?: {recovered?: boolean}) => void;
    __emit: (event: string, ctx: unknown) => void;
  };
} {
  const centrifuge = jest.requireMock('centrifuge') as {
    Centrifuge: new (url: string, options: unknown) => never;
  };
  const client = new centrifuge.Centrifuge('ws://stub', {});
  const rail = createChannelRail(() => client as never);
  return {
    rail,
    subscription: () =>
      (client as unknown as {
        getSubscription: (name: string) => never;
      }).getSubscription(centrifugoChannelName(WS, CH)),
  };
}

describe('폰 글 모델 sentVia 전달 계약 (#7449)', () => {
  beforeEach(() => {
    (
      jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
    ).__store.clear();
    __resetSessionStore();
    __resetServerBaseCache();
    setServerBase(BASE);
    sessionPort.applyLogin({
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: SELF,
    });
    (jest.requireMock('centrifuge') as {__reset: () => void}).__reset();
  });

  afterEach(drainRender);

  it('목록 · 스레드 답글 · 단건(전송 · 편집) · 실시간(message.new · message.edited) 값이 원 응답과 일치하고 옛 응답 글 손실은 0건이다', async () => {
    const rawDevList = wireMessage(DEV_LIST_ID, 1, {
      body: '연결로 보낸 글',
      sentVia: 'dev',
    });
    const rawAppList = wireMessage(APP_LIST_ID, 2, {
      body: '앱 글(키 없음)',
    });
    const rawEditedDev = wireMessage(DEV_LIST_ID, 1, {
      body: '연결 글 단건 편집',
      state: 'edited',
      editedAtMs: 1_700_000_050_000,
      sentVia: 'dev',
    });
    const rawSingleApp = wireMessage(SINGLE_APP_ID, 5, {
      body: '폰에서 보낸 앱 글',
    });
    const rawDevReply = wireMessage(REPLY_DEV_ID, 6, {
      rootId: DEV_LIST_ID,
      body: '연결 답글',
      sentVia: 'dev',
    });
    const rawLegacyReply = wireMessage(REPLY_LEGACY_ID, 7, {
      rootId: DEV_LIST_ID,
      body: '옛 응답 답글',
    });

    const postBodies: Record<string, unknown>[] = [];
    const patchBodies: Record<string, unknown>[] = [];
    let historyReads = 0;

    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/reactions')) return jsonResponse(200, {});
      if (url.includes('/pins')) return jsonResponse(200, {pins: []});
      if (url.includes('/unfurls')) return jsonResponse(200, {unfurls: []});
      if (url.includes('/read-state')) return jsonResponse(200, {});
      if (url.includes('/replies')) {
        return jsonResponse(200, {
          messages: [rawDevReply, rawLegacyReply],
          following: true,
        });
      }
      if (url.includes('/messages') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postBodies.push(body);
        return jsonResponse(201, {...rawSingleApp, clientMsgId: body.clientMsgId});
      }
      if (url.includes('/messages') && method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse(200, rawEditedDev);
      }
      if (url.includes('/messages') && method === 'GET') {
        historyReads += 1;
        return jsonResponse(200, {
          messages: historyReads === 1 ? [rawAppList, rawDevList] : [],
        });
      }
      throw new Error(`unrouted request: ${method} ${url}`);
    }) as unknown as typeof fetch;

    const {rail, subscription} = makeRail();
    const {result} = renderHook(() => useTimeline(rail, WS, CH, SELF_ID));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => {
      subscription().__subscribed({recovered: false});
    });
    await tick();

    // 1) 목록(GET …/messages): dev 글은 "dev", 앱 글(키 없음)은 키 없음, 글 손실 0건.
    expect(result.current.state.messages).toHaveLength(2);
    expect(result.current.state.messages[0].id).toBe(DEV_LIST_ID);
    expect(result.current.state.messages[0].sentVia).toBe(rawDevList.sentVia);
    expect(result.current.state.messages[1].id).toBe(APP_LIST_ID);
    expect('sentVia' in result.current.state.messages[1]).toBe(false);

    // 2) 실시간 message.new: dev 글은 sent_via -> sentVia("dev"), 옛 형식(필드 없음)은 글 손실 0건.
    // 사보타주: 코어 `payloadToMessage` 에서 `sent_via` 변환을 빼면 아래 `sentVia` 단정이 RED 다.
    const liveDevFrame = {
      type: 'message.new',
      v: 1,
      ts: 1_700_000_003_000,
      seq: 3,
      payload: {
        id: LIVE_DEV_ID,
        channel_id: CH,
        seq: 3,
        type: 'text',
        body: '실시간 연결 글',
        author_member_id: OTHER_ID,
        hlc_ts: 1_700_000_003_000,
        hlc_count: 0,
        created_at_ms: 1_700_000_003_000,
        state: 'sent',
        sent_via: 'dev',
      },
    };
    const liveLegacyFrame = {
      type: 'message.new',
      v: 1,
      ts: 1_700_000_004_000,
      seq: 4,
      payload: {
        id: LIVE_LEGACY_ID,
        channel_id: CH,
        seq: 4,
        type: 'text',
        body: '실시간 옛 형식 글',
        author_member_id: OTHER_ID,
        hlc_ts: 1_700_000_004_000,
        hlc_count: 0,
        created_at_ms: 1_700_000_004_000,
        state: 'sent',
      },
    };
    act(() => {
      subscription().__emit('publication', {data: liveDevFrame});
      subscription().__emit('publication', {data: liveLegacyFrame});
    });

    expect(result.current.state.messages).toHaveLength(4);
    expect(
      result.current.state.messages.find(m => m.id === LIVE_DEV_ID)?.sentVia,
    ).toBe(liveDevFrame.payload.sent_via);
    const liveLegacy = result.current.state.messages.find(
      m => m.id === LIVE_LEGACY_ID,
    )!;
    expect(liveLegacy.body).toBe('실시간 옛 형식 글');
    expect('sentVia' in liveLegacy).toBe(false);

    // 3) 실시간 message.edited: dev 글 편집 프레임이 와도 sentVia("dev")가 유지된다.
    const liveEditedFrame = {
      type: 'message.edited',
      v: 1,
      ts: 1_700_000_040_000,
      seq: 3,
      payload: {
        ...liveDevFrame.payload,
        body: '실시간 연결 글 편집됨',
        state: 'edited',
        edited_at_ms: 1_700_000_040_000,
        sent_via: 'dev',
      },
    };
    act(() => {
      subscription().__emit('publication', {data: liveEditedFrame});
    });
    const editedLive = result.current.state.messages.find(
      m => m.id === LIVE_DEV_ID,
    )!;
    expect(editedLive.body).toBe('실시간 연결 글 편집됨');
    expect(editedLive.sentVia).toBe('dev');

    // 4) 단건 편집(PATCH …/messages/{id}): 요청에 sentVia 없이 보내고 응답의 sentVia("dev")를 유지한다.
    await act(async () => {
      await result.current.editBody(
        result.current.state.messages[0],
        '연결 글 단건 편집',
      );
    });
    expect(patchBodies).toEqual([{body: '연결 글 단건 편집'}]);
    const patched = result.current.state.messages.find(
      m => m.id === DEV_LIST_ID,
    )!;
    expect(patched.body).toBe('연결 글 단건 편집');
    expect(patched.sentVia).toBe('dev');

    // 5) 단건 전송(POST …/messages): 앱 글 요청 본문에 sentVia 키가 없고 응답도 기존 값(키 없음)이다.
    await act(async () => {
      await result.current.send('폰에서 보낸 앱 글');
    });
    await tick();
    expect(postBodies).toHaveLength(1);
    expect(Object.keys(postBodies[0])).not.toContain('sentVia');
    expect(Object.keys(postBodies[0])).not.toContain('sent_via');
    const sent = result.current.state.messages.find(
      m => m.id === SINGLE_APP_ID,
    )!;
    expect(sent.body).toBe('폰에서 보낸 앱 글');
    expect('sentVia' in sent).toBe(false);

    // 6) 스레드 답글 목록(GET …/replies -> loadReplies): dev 답글과 옛 응답 답글 모두 상태에 유지.
    await act(async () => {
      await result.current.loadReplies(DEV_LIST_ID);
    });
    const devReply = result.current.state.messages.find(
      m => m.id === REPLY_DEV_ID,
    )!;
    const legacyReply = result.current.state.messages.find(
      m => m.id === REPLY_LEGACY_ID,
    )!;
    expect(devReply.sentVia).toBe(rawDevReply.sentVia);
    expect(legacyReply.body).toBe(rawLegacyReply.body);
    expect('sentVia' in legacyReply).toBe(false);
  });
});
