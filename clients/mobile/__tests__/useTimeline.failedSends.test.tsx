import {stopSendLine} from '../src/features/conversation/sendLine';
import {
  ApiError,
  fetchChannelPins,
  fetchMessages,
  fetchReactionSnapshot,
  sendMessage,
  sendThreadReply,
  type Message,
} from '@momo/core/lib/api';
import {NetworkError} from '@momo/core/lib/http';
import {act, cleanup, renderHook} from '@testing-library/react-native';

import '../src/boot/polyfills';
import {recordDeviceOnline} from '../src/features/connection/deviceOnline';
import {readFailedSends, rememberFailedSend} from '../src/features/conversation/failedSends';
import {useTimeline} from '../src/features/conversation/useTimeline';
import type {ChannelRail} from '../src/realtime/channelRail';
import {__setNonSecretStore} from '../src/storage/kv';

// =============================================================================
// 보내지 못한 글: 보낸 때부터 이 기기에 남고(채널을 떠나도 · 앱이 죽어도), 다시 열면 같은 키의 행으로 돌아온다(#5222, 웹
// `useTimeline.failedSends.test.tsx` 의 짝). #6805부터 서버에 닿지 못한 글은 보내기 줄(`sendLine.ts` → 코어 #6720)이 5분 동안 스스로 다시 보내고,
// 그 뒤에야 실패 행이 된다 - 그래서 「실패한 글」은 5분(300_000ms)을 지나게 해서 만든다. 줄의 배선(신호 · 오프라인 · 마감 · 요청 수)은
// `sendLine.wiring.test.tsx` 가 잰다.
//
// 숫자는 상수가 아니라 글자 그대로(5분 = 300_000ms)로 단정한다 - 상수를 깨뜨려도 같이 움직여 초록으로 남는 일이 없게.
// =============================================================================

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  sendMessage: jest.fn(),
  sendThreadReply: jest.fn(),
  fetchMessages: jest.fn(),
  fetchReactionSnapshot: jest.fn(),
  fetchChannelPins: jest.fn(),
}));

const WS = 'workspace';
const CH = 'channel';
const ME = 'self';
const T0 = 1_700_000_000_000;

function memoryStore() {
  const map = new Map<string, string>();
  return {
    map,
    getString: (key: string) => map.get(key),
    set: (key: string, value: string) => void map.set(key, String(value)),
    remove: (key: string) => map.delete(key),
  };
}

/** 구독만 받아 주는 레일: 이 시험은 실시간이 아니라 보내기를 잰다. */
const rail = {subscribeChannel: jest.fn(() => () => undefined)} as unknown as ChannelRail;

const send = jest.mocked(sendMessage);
const sendReply = jest.mocked(sendThreadReply);

function ok(id: string): Message {
  return {
    id,
    channelId: CH,
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: ME,
    type: 'text',
    body: id,
    state: 'sent',
    createdAtMs: 1,
  } as Message;
}

const hook = (channel = CH, member = ME) =>
  renderHook(() => useTimeline(rail, WS, channel, member));
const noNetwork = () => new NetworkError('unreachable', 15_000);

async function settle(ms = 0) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

const realFetch = globalThis.fetch;
let store = memoryStore();

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  store = memoryStore();
  __setNonSecretStore(store);
  recordDeviceOnline(null);
  globalThis.fetch = jest.fn() as unknown as typeof fetch;
  send.mockReset();
  sendReply.mockReset();
  send.mockRejectedValue(noNetwork());
  sendReply.mockRejectedValue(noNetwork());
  jest.mocked(fetchMessages).mockReset().mockResolvedValue({messages: [], nextBefore: undefined} as never);
  jest.mocked(fetchReactionSnapshot).mockReset().mockResolvedValue({} as never);
  jest.mocked(fetchChannelPins).mockReset().mockResolvedValue([] as never);
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  __setNonSecretStore(null);
  recordDeviceOnline(null);
});

/** 서버에 닿지 못한 글은 줄이 5분 동안 다시 보낸 뒤에야 실패 행이 된다(#6805). 거절이면 곧바로다. */
async function failOne(view: ReturnType<typeof hook>, body = '내일 봐요') {
  await act(async () => {
    await view.result.current.send(body);
  });
  await settle(300_000);
}

describe('이 기기에 남고, 다시 열면 같은 키의 실패 행으로 돌아온다', () => {
  it('실패한 글: 새 마운트(채널을 떠났다 돌아옴 · 앱 재시작)가 같은 멱등 키 · 본문 · 첨부로 되살리고 원인 종류도 이어진다', async () => {
    const first = hook();
    await act(async () => {
      await first.result.current.send('보고서 올려요', undefined, [
        {id: 'att-1', name: '보고서.pdf', mime: 'application/pdf', sizeBytes: 10},
      ]);
    });
    // 서버에 닿지 못한 글은 5분 동안 줄이 다시 보내고, 그동안은 보내는 모양이다(#6805).
    await settle(299_000);
    expect(first.result.current.pending[0].status).toBe('sending');
    await settle(1_000);
    const [failed] = first.result.current.pending;
    expect(failed).toMatchObject({status: 'failed', body: '보고서 올려요'});
    expect(first.result.current.failureKinds.get(failed.clientMsgId)).toBe('server');
    first.unmount();
    // 앱을 다시 켠다: 줄이 처음부터 서고 이 기기의 저장본에서 되살린다.
    stopSendLine();

    const second = hook();
    await settle();
    expect(second.result.current.pending).toHaveLength(1);
    expect(second.result.current.pending[0]).toMatchObject({
      clientMsgId: failed.clientMsgId,
      status: 'failed',
      body: '보고서 올려요',
      attachments: [{id: 'att-1', name: '보고서.pdf'}],
    });
    expect(second.result.current.failureKinds.get(failed.clientMsgId)).toBe('server');

    // 되살린 행의 다시 보내기는 같은 키로 나간다 - 서버가 이미 받았어도 한 메시지다.
    send.mockReset();
    send.mockResolvedValue(ok('m-1'));
    await act(async () => {
      await second.result.current.resend(failed.clientMsgId);
    });
    expect(send.mock.calls[0][2]).toBe(failed.clientMsgId);
    expect(second.result.current.pending).toEqual([]);
    // 보냈으니 저장본도 없다: 세 번째로 열어도 되살아나지 않는다.
    second.unmount();
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
  });

  it('원인 종류: 기기가 꺼져 있었으면 오프라인, 서버가 거절했으면 거절 - 둘 다 이 기기에 종류가 남는다', async () => {
    const view = hook();
    recordDeviceOnline(false);
    await failOne(view, '오프라인에서');
    recordDeviceOnline(true);
    send.mockRejectedValue(new ApiError(422, 'invalid', 'invalid_request'));
    await failOne(view, '거절될 글');
    const [offline, rejected] = view.result.current.pending;
    expect(view.result.current.failureKinds.get(offline.clientMsgId)).toBe('offline');
    expect(view.result.current.failureKinds.get(rejected.clientMsgId)).toBe('rejected');
    view.unmount();
    const again = hook();
    await settle();
    expect(again.result.current.pending.map(p => again.result.current.failureKinds.get(p.clientMsgId))).toEqual([
      'offline',
      'rejected',
    ]);
  });

  it('서버가 이미 받았던 글(응답만 유실됐다)은 되살린 행이 머리를 읽은 뒤 확정 메시지와 만나 행도 저장본도 스스로 사라진다', async () => {
    const first = hook();
    await failOne(first, '응답을 못 받은 글');
    first.unmount();
    expect(readFailedSends(WS, CH, ME, T0)).toHaveLength(1);
    // 서버는 그 글을 갖고 있다: 채널 머리에 같은 사람이 쓴 같은 본문이 있다.
    jest.mocked(fetchMessages).mockResolvedValue({
      messages: [{...ok('server-copy'), body: '응답을 못 받은 글', seq: 9}],
      nextBefore: undefined,
    } as never);
    const again = hook();
    await settle();
    expect(again.result.current.pending).toEqual([]);
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
  });

  it('지운 글은 저장본에서도 사라져 되살아나지 않는다', async () => {
    const view = hook();
    await failOne(view);
    const id = view.result.current.pending[0].clientMsgId;
    act(() => {
      view.result.current.discard(id);
    });
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
    view.unmount();
    const again = hook();
    await settle();
    expect(again.result.current.pending).toEqual([]);
  });

  it('다른 사람이 쓴 글은 되살리지 않는다 - 같은 기기를 나눠 쓰는 계정', async () => {
    const mine = hook(CH, ME);
    await failOne(mine);
    mine.unmount();
    const other = hook(CH, 'someone-else');
    await settle();
    expect(other.result.current.pending).toEqual([]);
  });

  it('다른 채널의 글은 그 채널을 열 때만 돌아온다', async () => {
    const here = hook(CH);
    await failOne(here);
    here.unmount();
    const there = hook('another-channel');
    await settle();
    expect(there.result.current.pending).toEqual([]);
    there.unmount();
    const back = hook(CH);
    await settle();
    expect(back.result.current.pending).toHaveLength(1);
  });

  it('글은 보낸 때부터 이 기기에 남고, 채널을 떠나도 줄이 이어 보낸다: 늦게 실패하면 같은 키로 다시 나가고, 늦게 성공하면 저장본이 사라진다 (#6805)', async () => {
    let fail: (error: unknown) => void = () => undefined;
    let succeed: (message: Message) => void = () => undefined;
    send.mockReset();
    send.mockImplementationOnce(() => new Promise<Message>((_ok, reject) => { fail = reject; }));
    send.mockImplementationOnce(() => new Promise<Message>(resolve => { succeed = resolve; }));
    send.mockImplementation(() => new Promise<Message>(() => undefined));
    const view = hook();
    await act(async () => {
      void view.result.current.send('날아가는 글');
      void view.result.current.send('이것도 날아가요');
    });
    expect(view.result.current.pending.map(p => p.status)).toEqual(['sending', 'sending']);
    const [first, second] = view.result.current.pending;
    // 한 대화에서는 앞 글이 끝나기 전에 뒤 글의 요청이 없다.
    expect(send).toHaveBeenCalledTimes(1);
    // 보낸 때부터 두 글 모두 이 기기에 있다(앱이 죽어도 돌아온다).
    expect(readFailedSends(WS, CH, ME, T0).map(r => r.row.clientMsgId).sort()).toEqual(
      [first.clientMsgId, second.clientMsgId].sort(),
    );
    view.unmount();
    // 떠난 뒤 앞 글이 닿지 못한다: 실패 줄이 아니라 줄이 같은 키로 다시 보낸다.
    await act(async () => {
      fail(noNetwork());
    });
    await settle(1_000);
    expect(send.mock.calls.map(call => call[2])).toEqual([first.clientMsgId, first.clientMsgId]);
    expect(readFailedSends(WS, CH, ME, T0)).toHaveLength(2);
    // 늦게 성공한다: 그 글의 저장본이 지워지고, 뒤 글이 이어서 나간다.
    await act(async () => {
      succeed(ok('late'));
    });
    await settle();
    expect(readFailedSends(WS, CH, ME, T0).map(r => r.row.clientMsgId)).toEqual([second.clientMsgId]);
    expect(send.mock.calls.map(call => call[2])).toEqual([first.clientMsgId, first.clientMsgId, second.clientMsgId]);
    // 돌아오면 이어 보내는 글은 보내는 모양이다(실패 모양이 아니다).
    const back = hook();
    await settle();
    expect(back.result.current.pending.map(p => [p.clientMsgId, p.status])).toEqual([[second.clientMsgId, 'sending']]);
  });

  it('스레드 답글의 실패 행도 이 기기에 남는다 - 뿌리를 행이 싣고 있다', async () => {
    const view = hook();
    await act(async () => {
      await view.result.current.sendReply('root-1', '답글이에요');
    });
    await settle(300_000);
    expect(view.result.current.repliesPending('root-1')).toHaveLength(1);
    const stored = readFailedSends(WS, CH, ME, T0);
    expect(stored).toHaveLength(1);
    expect(stored[0].row).toMatchObject({
      rootId: 'root-1',
      body: '답글이에요',
      status: 'failed',
    });
    expect(stored[0].row).not.toHaveProperty('alsoInChannel');
    expect(stored[0].kind).toBe('server');
  });

  it('채널을 다시 열면 답글 실패 행이 같은 키 · 같은 뿌리로 돌아오고(스레드와 대화 목록 둘 다), 다시 보내기는 답글 길로 나간다', async () => {
    const first = hook();
    await act(async () => {
      await first.result.current.sendReply('root-1', '답글이에요');
    });
    await settle(300_000);
    const [failed] = first.result.current.repliesPending('root-1');
    first.unmount();

    const second = hook();
    await settle();
    // 스레드 화면이 읽는 자리(`repliesPending`)와, 실패한 답글이 서는 대화 목록의 자리(`pending`)에 모두 같은 행이 돌아왔다.
    expect(second.result.current.repliesPending('root-1').map(p => p.clientMsgId)).toEqual([failed.clientMsgId]);
    expect(second.result.current.pending.map(p => p.clientMsgId)).toEqual([failed.clientMsgId]);
    expect(second.result.current.pending[0]).toMatchObject({status: 'failed', rootId: 'root-1'});
    expect(second.result.current.failureKinds.get(failed.clientMsgId)).toBe('server');

    // 되살린 답글의 다시 보내기는 글 길(`sendMessage`)이 아니라 답글 길로, 같은 키 · 같은 뿌리 · 같은 옵션으로 나간다.
    send.mockClear();
    sendReply.mockReset();
    sendReply.mockResolvedValue({...ok('r-1'), rootId: 'root-1'} as Message);
    await act(async () => {
      await second.result.current.resend(failed.clientMsgId);
    });
    expect(send).not.toHaveBeenCalled();
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(sendReply.mock.calls[0].slice(0, 5)).toEqual([WS, CH, 'root-1', failed.clientMsgId, '답글이에요']);
    expect(sendReply.mock.calls[0][5]).toBeUndefined();
    expect(second.result.current.pending).toEqual([]);
    second.unmount();
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
  });

  // 사보타주: `post` 에 `...(row.alsoInChannel === true ? {alsoInChannel: true} : {})` 를 되살리면 이 시험이 RED 여야 한다(옛 판이 남긴 저장본도 키를 싣지 않는다).
  it('옛 판이 「대화에도 보내기」를 켠 채 남긴 저장본도 다시 보낼 때 그 키를 싣지 않는다 - 답글은 스레드에만 간다 (#5324)', async () => {
    const stale = {
      clientMsgId: 'stale-1',
      channelId: CH,
      authorMemberId: ME,
      body: '옛 판의 답글',
      createdAtMs: T0,
      sinceSeq: 0,
      status: 'failed',
      rootId: 'root-1',
      alsoInChannel: true,
    };
    rememberFailedSend(WS, stale as never, 'server', T0);
    const view = hook();
    await settle();
    expect(view.result.current.repliesPending('root-1').map(p => p.clientMsgId)).toEqual(['stale-1']);
    sendReply.mockReset();
    sendReply.mockResolvedValue({...ok('r-stale'), rootId: 'root-1'} as Message);
    await act(async () => {
      await view.result.current.resend('stale-1');
    });
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(sendReply.mock.calls[0].slice(0, 5)).toEqual([WS, CH, 'root-1', 'stale-1', '옛 판의 답글']);
    expect(sendReply.mock.calls[0][5]).toBeUndefined();
    view.unmount();
  });

  it('날아가던 답글도 보낸 때부터 이 기기에 남는다 - 결과를 모르는 글은 같은 키의 행으로 돌아온다', async () => {
    sendReply.mockReset();
    sendReply.mockImplementation(() => new Promise<Message>(() => undefined));
    const view = hook();
    await act(async () => {
      void view.result.current.sendReply('root-1', '날아가는 답글');
    });
    expect(view.result.current.repliesPending('root-1').map(p => p.status)).toEqual(['sending']);
    const kept = readFailedSends(WS, CH, ME, T0);
    expect(kept).toHaveLength(1);
    expect(kept[0].row).toMatchObject({rootId: 'root-1', body: '날아가는 답글'});
    expect(kept[0].kind).toBeNull();
    view.unmount();
    expect(readFailedSends(WS, CH, ME, T0)).toHaveLength(1);
  });

  it('API 키 모양이 든 답글은 저장소에 남기지 않는다 - 화면의 실패 행은 그대로 있다', async () => {
    // 접두와 꼬리를 10자 아래 조각으로 이어 붙인다(저장소 비밀 검사가 시험 속 가짜 키를 진짜로 읽지 않게).
    const keyLike = ['s', 'k-', 'ant-', 'api03-', 'aB3xK9mQ', '2vL7nR4t', 'Y8wZ1cD5', 'fG6hJ0pS'].join('');
    const view = hook();
    await act(async () => {
      await view.result.current.sendReply('root-1', `키는 ${keyLike} 이에요`);
    });
    await settle(300_000);
    expect(view.result.current.repliesPending('root-1')).toHaveLength(1);
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
  });

  it('서버가 이미 받았던 답글(응답만 유실됐다)은 되살린 행이 확정 답글과 만나 행도 저장본도 스스로 사라진다', async () => {
    const first = hook();
    await act(async () => {
      await first.result.current.sendReply('root-1', '응답을 못 받은 답글');
    });
    await settle(300_000);
    first.unmount();
    expect(readFailedSends(WS, CH, ME, T0)).toHaveLength(1);
    jest.mocked(fetchMessages).mockResolvedValue({
      messages: [{...ok('server-copy'), body: '응답을 못 받은 답글', seq: 9, rootId: 'root-1'}],
      nextBefore: undefined,
    } as never);
    const again = hook();
    await settle();
    expect(again.result.current.repliesPending('root-1')).toEqual([]);
    expect(again.result.current.pending).toEqual([]);
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
  });

  it('앱이 뒤로 가기 전에도 날아가던 글은 이미 이 기기에 있다(프로세스가 죽을 수 있다) - 보낸 때부터 남는다 (#6805)', async () => {
    send.mockReset();
    send.mockImplementation(() => new Promise<Message>(() => undefined));
    const view = hook();
    expect(readFailedSends(WS, CH, ME, T0)).toEqual([]);
    await act(async () => {
      void view.result.current.send('날아가는 글');
    });
    expect(readFailedSends(WS, CH, ME, T0).map(r => r.row.body)).toEqual(['날아가는 글']);
  });

});

// 보내기 줄은 세션에 하나라(#6805) 시험 사이에 거둔다: 앞 시험이 남긴 글이 다음 시험의 요청 수에 섞이지 않게.
afterEach(() => stopSendLine());
