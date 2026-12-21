import fs from 'node:fs';
import path from 'node:path';
import {contrast} from '@momo/core/design/color';
import type {MessageRefStub, ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import * as api from '@momo/core/lib/api';
import {createDeferred, selfMember} from '@momo/core/testkit';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import '../src/boot/polyfills';
import {HEAD_MAX_SCALE} from '../src/design/atoms';
import {FixedScheme} from '../src/design/theme';
import {darkPalette, font, lightPalette, line, type Palette} from '../src/design/tokens';
import {MessageRow, sameMessageRowProps, type MessageRowProps} from '../src/features/conversation/MessageRow';
import {EMPTY_ORIGIN_REFS, OriginLine, originLineCopy, useOriginRefs} from '../src/features/conversation/OriginLine';
import {ThreadPanel} from '../src/features/conversation/ThreadPanel';
import {Timeline} from '../src/features/conversation/Timeline';
import {useTimeline, type UseTimelineResult} from '../src/features/conversation/useTimeline';
import {resetRosterServerState, useChannels, useDirectory} from '../src/features/workspace/queries';
import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';
import type {ChannelRail} from '../src/realtime/channelRail';
import {SessionProvider} from '../src/session/useSession';
import {flat, member, message, OTHER_ID, SELF_ID} from './testkit';

const AGENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', GONE = 'dddddddd-1111-4111-8111-dddddddddddd';
const CH_PUB = 'cccccccc-1111-4111-8111-000000000001', CH_PRIV = 'cccccccc-1111-4111-8111-000000000002', CH_DM = 'cccccccc-1111-4111-8111-000000000003', CH_ARCH = 'cccccccc-1111-4111-8111-000000000004';
const STUB: MessageRefStub = {id: 'ref-origin-1', role: 'origin', kind: 'message', ordinal: 0}, MENTION: MessageRefStub = {id: 'ref-mention-1', role: 'mention', kind: 'message', ordinal: 1};
const DIR = makeDirectory([member({id: SELF_ID, displayName: '이서준', handle: 'seojun'}), member({id: OTHER_ID, displayName: '김인턴', handle: 'intern-kim'}), member({id: AGENT, displayName: '코메토', handle: 'cometo', kind: 'agent'})]);
const CHS: api.Channel[] = [{id: CH_PUB, workspaceId: 'ws', kind: 'public', name: '배포', muted: false}, {id: CH_PRIV, workspaceId: 'ws', kind: 'private', name: '비밀방', muted: false}, {id: CH_DM, workspaceId: 'ws', kind: 'dm', name: '', memberIds: [SELF_ID, OTHER_ID], muted: false}, {id: CH_ARCH, workspaceId: 'ws', kind: 'public', name: '보관방', archivedAtMs: 1_700_000_000_000, muted: false}];
const READY: ResolvedMessageRef = {id: STUB.id, role: 'origin', kind: 'message', state: 'ready', onBehalfOfMemberId: OTHER_ID, channelId: CH_PUB, messageId: 'orig-1', seq: 3};
const ROW = (over: Partial<MessageRowProps> = {}): MessageRowProps => ({message: message(1, {authorMemberId: AGENT, body: '보고합니다', refs: [STUB], resolvedRefs: [READY]}), startsGroup: true, directory: DIR, chips: [], nowMs: 1_700_000_010_000, channels: CHS, actions: {myMemberId: SELF_ID, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}}, ...over});
afterEach(() => { cleanup(); resetRosterServerState(); jest.restoreAllMocks(); });

const NOOP_RAIL: ChannelRail = {
  subscribeChannel: () => () => {},
  subscribeAgent: () => () => {},
  subscribeTyping: () => () => {},
  subscribeWorkSession: () => () => {},
  joinOnlineRollCall: () => () => {},
  subscribeWorkBoard: () => () => {},
  subscribeRunEvents: () => () => {},
};
const NOW_MS = 1_700_000_010_000;

function originTextsAndLabels(root: ReturnType<typeof render>): {visual: string[]; labels: string[]} {
  const visual = root.queryAllByTestId('origin-line-text').map(n => String(n.props.children));
  const labels = root.queryAllByTestId('message-row').map(n => String(n.props.accessibilityLabel ?? ''));
  return {visual, labels};
}

describe('OriginLine · MessageRow 출처 한 줄 (#7842)', () => {
  it('묶음 첫 글에만 답글 줄 크기로 한 줄, origin 없음·모방·mention·이어지는 줄 0건, VoiceOver 순서', () => {
    const {rerender} = render(<MessageRow {...ROW()} />);
    const node = screen.getByTestId('origin-line-text');
    expect(node.props).toMatchObject({children: '김인턴 님 요청 · #배포', numberOfLines: 1, maxFontSizeMultiplier: HEAD_MAX_SCALE});
    expect(String(node.props.children)).not.toContain('↗');
    expect(flat(node.props.style)).toMatchObject({fontSize: font.meta, lineHeight: line.meta});
    expect(screen.queryByRole('button', {name: /배포/})).toBeNull();
    const label = String(screen.getByTestId('message-row').props.accessibilityLabel);
    expect(label.indexOf('김인턴 님 요청, #배포')).toBeGreaterThan(-1);
    expect(label.indexOf('김인턴 님 요청, #배포')).toBeLessThan(label.indexOf('보고합니다'));
    expect(label).not.toContain('↗');
    for (const next of [ROW({startsGroup: false}), ROW({message: message(2, {authorMemberId: AGENT, body: '김인턴 님 요청 · ↗ #배포'})}), ROW({message: message(3, {authorMemberId: AGENT, body: '멘션만', refs: [MENTION]})})]) { rerender(<MessageRow {...next} />); expect(screen.queryByTestId('origin-line')).toBeNull(); }
  });
  it('D7 여섯 경우 · hidden 비공개 경계 · 목록 밖 deleted 숨김 · 보관 채널 서버 범위 · sameMessageRowProps 교체', () => {
    const ctx = {directory: DIR, channels: CHS, myMemberId: SELF_ID, formatMessage: formatIsolatedKoreanMessage};
    expect([originLineCopy(READY, ctx).visual, originLineCopy({...READY, rootId: 'r-1'}, ctx).visual, originLineCopy({...READY, channelId: CH_DM}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: SELF_ID}, ctx).visual]).toEqual(['김인턴 님 요청 · #배포', '김인턴 님 요청 · #배포 › 스레드', '김인턴 님 요청 · 김인턴 님과의 대화', '내 요청 · #배포']);
    const hid = originLineCopy({id: STUB.id, role: 'origin', kind: 'message', state: 'hidden', onBehalfOfMemberId: OTHER_ID, channelId: CH_PRIV, excerpt: '비밀발췌'}, ctx);
    expect(hid).toMatchObject({visual: '김인턴 님 요청 · 볼 수 없는 대화', spoken: '김인턴 님 요청, 볼 수 없는 대화', muted: true});
    for (const leak of ['↗', '비밀방', '비밀발췌']) { expect(hid.visual).not.toContain(leak); expect(hid.spoken).not.toContain(leak); }
    expect([originLineCopy({...READY, state: 'deleted'}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: GONE}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: undefined}, ctx).visual, originLineCopy({...READY, channelId: CH_ARCH}, ctx).visual, originLineCopy({...READY, channelId: CH_ARCH}, {...ctx, channels: CHS.filter(c => !c.archivedAtMs)}).visual]).toEqual(['김인턴 님 요청 · 지워진 글', '나간 멤버 요청 · #배포', '요청으로 보낸 글 · #배포', '김인턴 님 요청 · #보관방', '김인턴 님 요청 · 볼 수 없는 대화']);
    // 목록 밖 대화의 deleted는 「지워진 글」로 구분하지 않고 「볼 수 없는 대화」로 숨긴다.
    const delOutside = originLineCopy({...READY, state: 'deleted', channelId: CH_PRIV}, {...ctx, channels: CHS.filter(c => c.id !== CH_PRIV)});
    const delNoList = originLineCopy({...READY, state: 'deleted'}, {...ctx, channels: undefined});
    const delNoId = originLineCopy({...READY, state: 'deleted', channelId: undefined}, ctx);
    const delDmNoMe = originLineCopy({...READY, state: 'deleted', channelId: CH_DM}, {...ctx, myMemberId: undefined});
    for (const masked of [delOutside, delNoList, delNoId, delDmNoMe]) {
      expect(masked).toMatchObject({visual: '김인턴 님 요청 · 볼 수 없는 대화', spoken: '김인턴 님 요청, 볼 수 없는 대화', muted: true});
      expect(masked.visual).not.toContain('지워진 글');
      expect(masked.spoken).not.toContain('지워진 글');
    }
    const a = ROW({message: message(9, {authorMemberId: AGENT, refs: [STUB]})});
    expect(sameMessageRowProps(a, {...a, resolvedOriginRefs: new Map([['msg-9', [READY]]])})).toBe(false);
    const inlineRow = ROW();
    expect(sameMessageRowProps(inlineRow, {...inlineRow, resolvedOriginRefs: EMPTY_ORIGIN_REFS})).toBe(false);
  });
  it('읽을 때 풀린 글 0회 · 중복 1회 · 지연/실패 0이동 · 계정 전환/403 옛 응답 폐기 · 영속 저장 0건', async () => {
    let settle!: (v: {refs: Record<string, ResolvedMessageRef[]>}) => void;
    const spy = jest.spyOn(api, 'resolveVisibleOriginRefs').mockImplementation(() => new Promise(r => { settle = r; }));
    let hook!: ReturnType<typeof useOriginRefs>;
    function Harness({viewer}: {viewer: string}) { hook = useOriginRefs('ws', 'ch', viewer); return null; }
    const {rerender} = render(<Harness viewer={SELF_ID} />);
    const pre = message(10, {authorMemberId: AGENT, refs: [STUB], resolvedRefs: [READY]}), live = message(11, {authorMemberId: AGENT, refs: [STUB]});
    act(() => { hook.resolveVisible([pre]); }); expect(spy).toHaveBeenCalledTimes(0);
    act(() => { hook.resolveVisible([live, live]); hook.resolveVisible([live]); });
    expect(spy).toHaveBeenCalledTimes(1); expect(spy.mock.calls[0][1].map(m => m.id)).toEqual([live.id]);
    rerender(<Harness viewer={OTHER_ID} />); await act(async () => { settle({refs: {[live.id]: [READY]}}); }); expect(hook.originRefs.size).toBe(0);
    spy.mockRejectedValueOnce(new api.ApiError(403, 'forbidden', 'forbidden'));
    await act(async () => { hook.resolveVisible([message(12, {authorMemberId: AGENT, refs: [STUB]})]); }); expect(hook.originRefs.size).toBe(0);
    render(<OriginLine originRef={undefined} directory={DIR} channels={CHS} myMemberId={SELF_ID} />);
    expect(flat(screen.getByTestId('origin-line-hold', {includeHiddenElements: true}).props.style)).toMatchObject({fontSize: font.meta, lineHeight: line.meta, opacity: 0});
    expect(fs.readFileSync(path.resolve(__dirname, '../src/features/conversation/OriginLine.tsx'), 'utf8')).not.toMatch(/mmkv|storage\/kv|searchIndex/i);
  });
  it('권한 거절 · 늦은 이력/답글/채널/추가 조회 · 권한 복귀 전 옛 답 차단 (대화 + 스레드 화면 · 낭독)', async () => {
    const WS = 'ws-sec', CH = 'ch-sec';
    const visibleChannels = CHS.filter(c => c.id !== CH_PRIV);
    const rosterRows: api.RosterMember[] = [...DIR.members];
    const DELETED_PUB: ResolvedMessageRef = {id: STUB.id, role: 'origin', kind: 'message', state: 'deleted', onBehalfOfMemberId: OTHER_ID, channelId: CH_PUB};
    const DELETED_PRIV: ResolvedMessageRef = {id: STUB.id, role: 'origin', kind: 'message', state: 'deleted', onBehalfOfMemberId: OTHER_ID, channelId: CH_PRIV};
    const HIDDEN_REF: ResolvedMessageRef = {id: STUB.id, role: 'origin', kind: 'message', state: 'hidden', onBehalfOfMemberId: OTHER_ID};

    const mRoot = message(1, {id: 'msg-root', channelId: CH, authorMemberId: AGENT, body: '대화 루트', refs: [STUB], resolvedRefs: [READY]});
    const mDelPub = message(2, {id: 'msg-del-pub', channelId: CH, authorMemberId: SELF_ID, body: '대화 삭제출', refs: [STUB], resolvedRefs: [DELETED_PUB]});
    const mDelPriv = message(3, {id: 'msg-del-priv', channelId: CH, authorMemberId: OTHER_ID, body: '목록밖 삭제출', refs: [STUB], resolvedRefs: [DELETED_PRIV]});
    const rInlineReady = message(4, {id: 'reply-ready', channelId: CH, rootId: mRoot.id, authorMemberId: AGENT, body: '답글 정상출', createdAtMs: 1_700_000_400_000, refs: [STUB], resolvedRefs: [READY]});
    const rInlineDel = message(5, {id: 'reply-del', channelId: CH, rootId: mRoot.id, authorMemberId: SELF_ID, body: '답글 삭제출', createdAtMs: 1_700_000_401_000, refs: [STUB], resolvedRefs: [DELETED_PUB]});
    const rLive = message(6, {id: 'reply-live', channelId: CH, rootId: mRoot.id, authorMemberId: OTHER_ID, body: '답글 실시간출', createdAtMs: 1_700_000_402_000, refs: [STUB]});

    const fetchRosterMock = jest.spyOn(api, 'fetchRoster').mockResolvedValue(rosterRows);
    const listChannelsMock = jest.spyOn(api, 'listChannels').mockResolvedValue(visibleChannels);
    const fetchMessagesMock = jest.spyOn(api, 'fetchMessages').mockResolvedValue({messages: [mRoot, mDelPub, mDelPriv], nextBefore: undefined});
    const fetchThreadRepliesMock = jest.spyOn(api, 'fetchThreadReplies').mockResolvedValue({messages: [rInlineReady, rInlineDel, rLive], following: false, nextCursor: undefined});
    const resolveOriginsMock = jest.spyOn(api, 'resolveVisibleOriginRefs').mockResolvedValue({refs: {[rLive.id]: [READY]}});
    jest.spyOn(api, 'fetchReactionSnapshot').mockResolvedValue({reactions: {}});
    jest.spyOn(api, 'fetchChannelPins').mockResolvedValue([]);

    const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 0}}});
    let timelineHandle!: UseTimelineResult;
    let channelsValue: api.Channel[] | undefined;

    function Surface({mode}: {mode: 'conversation' | 'thread'}) {
      const {directory} = useDirectory(WS);
      const channelsQuery = useChannels(WS);
      channelsValue = channelsQuery.data;
      const timeline = useTimeline(NOOP_RAIL, WS, CH, SELF_ID);
      timelineHandle = timeline;
      const actions = {myMemberId: SELF_ID, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}};
      if (mode === 'thread') {
        return (
          <ThreadPanel
            root={mRoot}
            workspaceId={WS}
            channelId={CH}
            timeline={timeline}
            directory={directory}
            channels={channelsQuery.data}
            myMemberId={SELF_ID}
            nowMs={NOW_MS}
            onClose={() => {}}
          />
        );
      }
      return (
        <Timeline
          messages={timeline.state.messages}
          directory={directory}
          channels={channelsQuery.data}
          originRefs={timeline.originRefs}
          onVisibleMessages={timeline.resolveVisibleOrigins}
          status={timeline.status}
          reachedStart
          nowMs={NOW_MS}
          myMemberId={SELF_ID}
          actions={actions}
        />
      );
    }

    const wrap = (mode: 'conversation' | 'thread') => (
      <QueryClientProvider client={client}>
        <SessionProvider member={selfMember({id: SELF_ID, workspaceId: WS})}>
          <Surface mode={mode} />
        </SessionProvider>
      </QueryClientProvider>
    );

    // 1) 허용 상태: 대화에서 이름(#배포)·삭제 표시(지워진 글)와 목록 밖 삭제 숨김을 먼저 확인한다.
    const view = render(wrap('conversation'));
    await act(async () => {});
    await act(async () => {});
    expect(channelsValue?.map(c => c.id)).toContain(CH_PUB);
    let snap = originTextsAndLabels(view);
    expect(snap.visual).toContain('김인턴 님 요청 · #배포');
    expect(snap.visual).toContain('김인턴 님 요청 · 지워진 글');
    expect(snap.visual).toContain('김인턴 님 요청 · 볼 수 없는 대화');
    expect(snap.labels.some(l => l.includes('김인턴 님 요청, #배포'))).toBe(true);
    expect(snap.labels.some(l => l.includes('김인턴 님 요청, 지워진 글'))).toBe(true);
    // 목록 밖(CH_PRIV) 삭제 글의 행 낭독은 지워진 글이 아니라 볼 수 없는 대화여야 한다.
    const outsideRowLabel = snap.labels.find(l => l.includes('목록밖 삭제출')) ?? '';
    expect(outsideRowLabel).toContain('볼 수 없는 대화');
    expect(outsideRowLabel).not.toContain('지워진 글');

    // 스레드에서도 허용 상태의 이름(#배포)·삭제 표시(지워진 글)·실시간 출처(rLive)를 확인한다.
    await act(async () => { view.rerender(wrap('thread')); });
    await act(async () => {});
    snap = originTextsAndLabels(view);
    expect(snap.visual).toContain('김인턴 님 요청 · #배포');
    expect(snap.visual).toContain('김인턴 님 요청 · 지워진 글');
    expect(snap.labels.some(l => l.includes('답글 정상출') && l.includes('김인턴 님 요청, #배포'))).toBe(true);
    expect(snap.labels.some(l => l.includes('답글 삭제출') && l.includes('김인턴 님 요청, 지워진 글'))).toBe(true);
    expect(snap.labels.some(l => l.includes('답글 실시간출') && l.includes('김인턴 님 요청, #배포'))).toBe(true);

    // 2) 거절 직전 진행 중인 요청(채널 목록 · 대화 이력 · 스레드 답글 · 출처 추가 조회)을 띄워 둔다.
    const lateChannels = createDeferred<api.Channel[]>();
    const lateHistory = createDeferred<{messages: api.Message[]; nextBefore?: number}>();
    const lateReplies = createDeferred<{messages: api.Message[]; following: boolean; nextCursor?: number}>();
    const lateResolve = createDeferred<{refs: Record<string, ResolvedMessageRef[]>}>();
    const lateLiveMsg = message(7, {id: 'msg-late-live', channelId: CH, rootId: mRoot.id, authorMemberId: AGENT, body: '늦은 실시간출', refs: [STUB]});
    listChannelsMock.mockReturnValueOnce(lateChannels.promise);
    fetchMessagesMock.mockReturnValueOnce(lateHistory.promise);
    fetchThreadRepliesMock.mockReturnValueOnce(lateReplies.promise);
    resolveOriginsMock.mockReturnValueOnce(lateResolve.promise);

    act(() => {
      void client.refetchQueries({queryKey: ['channels', WS]});
      void timelineHandle.catchUp();
      void timelineHandle.loadReplies(mRoot.id);
      timelineHandle.resolveVisibleOrigins([lateLiveMsg]);
    });

    // 3) 명부 조회가 403으로 거절된다.
    fetchRosterMock.mockRejectedValueOnce(new api.ApiError(403, 'forbidden', 'forbidden'));
    await act(async () => { await client.refetchQueries({queryKey: ['roster', WS]}); });

    const assertCleared = (current: ReturnType<typeof originTextsAndLabels>) => {
      expect(current.visual).toEqual([]);
      for (const label of current.labels) {
        expect(label).not.toContain('#배포');
        expect(label).not.toContain('배포');
        expect(label).not.toContain('지워진 글');
        expect(label).not.toContain('김인턴 님 요청');
      }
    };

    expect(channelsValue).toBeUndefined();
    assertCleared(originTextsAndLabels(view)); // 스레드 즉시 차단(루트 prop inline 포함)
    await act(async () => { view.rerender(wrap('conversation')); });
    assertCleared(originTextsAndLabels(view)); // 대화 즉시 차단

    // 4) 거절 전에 시작한 늦은 응답들이 모두 뒤늦게 도착해도 화면·낭독에 나타나지 않는다.
    const mLateHist = message(8, {id: 'msg-late-hist', channelId: CH, authorMemberId: AGENT, body: '늦은 이력출', refs: [STUB], resolvedRefs: [READY]});
    const rLateReply = message(9, {id: 'reply-late', channelId: CH, rootId: mRoot.id, authorMemberId: AGENT, body: '늦은 답글출', refs: [STUB], resolvedRefs: [DELETED_PUB]});
    await act(async () => {
      lateChannels.resolve(visibleChannels);
      lateHistory.resolve({messages: [mLateHist], nextBefore: undefined});
      lateReplies.resolve({messages: [rLateReply], following: false, nextCursor: undefined});
      lateResolve.resolve({refs: {[lateLiveMsg.id]: [READY]}});
    });
    expect(channelsValue).toBeUndefined();
    assertCleared(originTextsAndLabels(view)); // 대화
    await act(async () => { view.rerender(wrap('thread')); });
    assertCleared(originTextsAndLabels(view)); // 스레드

    // 5) 권한이 돌아와 명부가 200이 되어도, 새 확인 응답이 오기 전에는 옛 답(inline·추가 조회·채널 목록)을 다시 쓰지 않는다.
    const freshResolve = createDeferred<{refs: Record<string, ResolvedMessageRef[]>}>();
    const freshChannels = createDeferred<api.Channel[]>();
    resolveOriginsMock.mockImplementation(() => freshResolve.promise);
    listChannelsMock.mockReturnValueOnce(freshChannels.promise);
    fetchRosterMock.mockResolvedValueOnce(rosterRows);
    await act(async () => { await client.refetchQueries({queryKey: ['roster', WS]}); });
    expect(channelsValue).toBeUndefined();
    assertCleared(originTextsAndLabels(view)); // 스레드(새 확인 전)
    await act(async () => { view.rerender(wrap('conversation')); });
    assertCleared(originTextsAndLabels(view)); // 대화(새 확인 전)

    // 5b) 새 출처 확인이 먼저 도착해도 채널 목록이 새로 확인되기 전에는 이름(#배포)과 삭제 표시(지워진 글)를 숨긴다.
    await act(async () => {
      freshResolve.resolve({refs: {[mRoot.id]: [READY], [mDelPub.id]: [DELETED_PUB]}});
    });
    expect(channelsValue).toBeUndefined();
    snap = originTextsAndLabels(view);
    for (const text of snap.visual) {
      expect(text).not.toContain('#배포');
      expect(text).not.toContain('지워진 글');
    }
    for (const label of snap.labels) {
      expect(label).not.toContain('#배포');
      expect(label).not.toContain('지워진 글');
    }

    // 6) 채널 목록과 출처를 새로 확인한 뒤에는 새 서버 답만 표시·낭독한다.
    listChannelsMock.mockResolvedValueOnce(visibleChannels);
    resolveOriginsMock.mockResolvedValue({refs: {}});
    fetchMessagesMock.mockResolvedValueOnce({
      messages: [
        message(1, {id: 'msg-root', channelId: CH, authorMemberId: AGENT, body: '대화 루트', refs: [STUB], resolvedRefs: [HIDDEN_REF]}),
      ],
      nextBefore: undefined,
    });
    await act(async () => {
      freshChannels.resolve(visibleChannels);
      await client.refetchQueries({queryKey: ['channels', WS]});
      timelineHandle.reload();
    });
    await act(async () => {});
    snap = originTextsAndLabels(view);
    expect(snap.visual).toEqual(['김인턴 님 요청 · 볼 수 없는 대화']);
    expect(snap.labels.some(l => l.includes('김인턴 님 요청, 볼 수 없는 대화'))).toBe(true);
    expect(snap.labels.some(l => l.includes('#배포'))).toBe(false);

    view.unmount();
    client.clear();
  });
  it('출처 추가 조회 403도 기존 inline resolvedRefs와 채널 목록을 함께 무효화한다', async () => {
    const WS = 'ws-resolve-403', CH = 'ch-resolve-403';
    const mInline = message(1, {id: 'msg-inline-1', channelId: CH, authorMemberId: AGENT, body: '이력 출처글', refs: [STUB], resolvedRefs: [READY]});
    const mLive = message(2, {id: 'msg-live-2', channelId: CH, authorMemberId: OTHER_ID, body: '실시간 출처글', refs: [STUB]});
    jest.spyOn(api, 'fetchRoster').mockResolvedValue([...DIR.members]);
    jest.spyOn(api, 'listChannels').mockResolvedValue([CHS[0]]);
    jest.spyOn(api, 'fetchMessages').mockResolvedValue({messages: [mInline], nextBefore: undefined});
    jest.spyOn(api, 'fetchReactionSnapshot').mockResolvedValue({reactions: {}});
    jest.spyOn(api, 'fetchChannelPins').mockResolvedValue([]);
    const resolveMock = jest.spyOn(api, 'resolveVisibleOriginRefs').mockRejectedValueOnce(new api.ApiError(403, 'forbidden', 'forbidden'));

    const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 0}}});
    let timelineHandle!: UseTimelineResult;
    let channelsValue: api.Channel[] | undefined;

    function Surface() {
      const {directory} = useDirectory(WS);
      const channelsQuery = useChannels(WS);
      channelsValue = channelsQuery.data;
      const timeline = useTimeline(NOOP_RAIL, WS, CH, SELF_ID);
      timelineHandle = timeline;
      return (
        <Timeline
          messages={timeline.state.messages}
          directory={directory}
          channels={channelsQuery.data}
          originRefs={timeline.originRefs}
          onVisibleMessages={timeline.resolveVisibleOrigins}
          status={timeline.status}
          reachedStart
          nowMs={NOW_MS}
          myMemberId={SELF_ID}
          actions={{myMemberId: SELF_ID, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}}}
        />
      );
    }

    const view = render(
      <QueryClientProvider client={client}>
        <SessionProvider member={selfMember({id: SELF_ID, workspaceId: WS})}>
          <Surface />
        </SessionProvider>
      </QueryClientProvider>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(originTextsAndLabels(view).visual).toEqual(['김인턴 님 요청 · #배포']);
    expect(channelsValue?.map(c => c.id)).toEqual([CH_PUB]);

    await act(async () => { timelineHandle.resolveVisibleOrigins([mLive]); });
    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(channelsValue).toBeUndefined();
    const after = originTextsAndLabels(view);
    expect(after.visual).toEqual([]);
    for (const label of after.labels) expect(label).not.toContain('#배포');

    view.unmount();
    client.clear();
  });
  it.each([['light', lightPalette], ['dark', darkPalette]] as ReadonlyArray<readonly ['light' | 'dark', Palette]>)('밝고 어두운 화면(%s) AA 대비와 일곱 언어 사전 누락 0건', (scheme, palette) => {
    render(<FixedScheme scheme={scheme}><OriginLine originRef={READY} directory={DIR} channels={CHS} myMemberId={SELF_ID} /></FixedScheme>);
    const color = String(flat(screen.getByTestId('origin-line-text').props.style).color);
    for (const bg of [palette.bg, palette.surface]) expect(contrast(color, bg)).toBeGreaterThanOrEqual(4.5);
    const keys = ['timeline.origin.requester', 'timeline.origin.requesterSelf', 'timeline.origin.requesterGone', 'timeline.origin.requesterAnonymous', 'timeline.origin.channelThread', 'timeline.origin.dm', 'timeline.origin.deleted', 'timeline.origin.lineReady', 'timeline.origin.linePlain', 'timeline.sentPlaces.hidden'];
    for (const loc of ['en-US', 'es-419', 'fr-FR', 'ja-JP', 'ko-KR', 'zh-Hans', 'zh-Hant']) {
      const cat = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../packages/momo-core/src/i18n/catalogs/${loc}/timeline.json`), 'utf8')) as Record<string, string>;
      for (const k of keys) expect((cat[k] ?? '').trim().length).toBeGreaterThan(0);
      expect(cat['timeline.origin.lineReady']).not.toContain('↗');
    }
  });
  it('누를 수 없는 출처 줄에는 ↗ 없이 요청자와 출처만 일반 글자로 남긴다 (#7990)', () => {
    const cases: Array<[ResolvedMessageRef, string, string]> = [
      [READY, '김인턴 님 요청', '#배포'],
      [{...READY, rootId: 'r-1'}, '김인턴 님 요청', '#배포 › 스레드'],
      [{...READY, channelId: CH_DM}, '김인턴 님 요청', '김인턴 님과의 대화'],
      [{...READY, onBehalfOfMemberId: SELF_ID}, '내 요청', '#배포'],
    ];
    for (const [ref, who, where] of cases) {
      const view = render(<OriginLine originRef={ref} directory={DIR} channels={CHS} myMemberId={SELF_ID} />);
      const text = String(view.getByTestId('origin-line-text').props.children);
      expect(view.queryAllByRole('button')).toHaveLength(0);
      expect(text).not.toContain('↗');
      expect(text).toContain(who);
      expect(text).toContain(where);
      view.unmount();
    }
  });
});
