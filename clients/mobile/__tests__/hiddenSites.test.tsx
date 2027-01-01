import '../src/boot/polyfills';
import '../src/boot/coreHost';

import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import {quoteBlockFrom} from '@momo/core/features/timeline/quote';
import type {AgentRunProgress, Message} from '@momo/core/lib/api';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import {RunLedgerSheet} from '../src/features/agents/RunLedgerSheet';
import {ChannelMediaPage} from '../src/features/attachments/ChannelMediaPage';
import {resetChannelMediaSurfaceStore} from '../src/features/attachments/channelMediaSurface';
import {PinListPanel} from '../src/features/conversation/PinListPanel';
import {QuoteDraftBar} from '../src/features/conversation/Quote';
import {ReplyDraftCard} from '../src/features/conversation/ReplyDraftCard';
import {useConversationSearch, type ConversationSearch} from '../src/features/conversation/useConversationSearch';
import {DecisionStageScope} from '../src/features/decisionStage/DecisionStageScope';
import {useOpenDecisionStage} from '../src/features/decisionStage/openDecisionStage';
import {MemoryProposalCards} from '../src/features/memory/MemoryProposalCard';
import {formatIsolatedKoreanMessage as t} from '../src/i18n/useFormatMessage';
import {PreviewRow} from '../src/screens/ChannelPreviewScreen';
import InboxScreen from '../src/screens/InboxScreen';
import SearchScreen from '../src/screens/SearchScreen';
import WorkJobsScreen from '../src/screens/WorkJobsScreen';
import {ASKER, atMs, blocking, BOT, CH, channels, directory, hiding, leaks, loud, LOUD, MARK, ME, messageId, NOW, PEER, rest, roster, say, SELF, within, words, WS} from './fixtures/hidden';
import {approval, JIAN, openHome, rowIds, world as homeWorld, type HomeWorld} from './fixtures/homeServer';
import {drainRender, installFetch, jsonResponse, makeQueryClient, resetSession, signIn} from './testkit';

// 대화 밖에서 이름과 말이 실려 오는 자리마다 하나씩 (ADR-0241 D5의 「이름과 말이 따로 실려 오는 자리」 · 「에이전트를 부른 말」). 화면은 제품의
// 것이고 서버만 가짜다. 시험마다 먼저 표식이 **보이는 것**을 확인하고, 같은 화면에서 그 글을 신고한 다음 0인지 센다.

const HIDDEN = '가린 글';
/** 신고된 글. */
const BAD = 2;
const RUN = messageId(700);
const APPROVAL = messageId(701);

let answers: Record<string, unknown>;
beforeEach(() => {
  resetSession();
  resetChannelMediaSurfaceStore();
  signIn(SELF);
  answers = {'/roster': {members: roster}, '/channels': {channels}, '/approvals': {approvals: []}, '/read-state': {read_states: [{channel_id: CH, last_read_seq: 0, latest_seq: 100, unread_count: 2, mention_count: 2}]}};
  installFetch(url => {
    const {pathname} = new URL(url);
    const end = Object.keys(answers).find(path => pathname.endsWith(path));
    return end === undefined ? jsonResponse(404, {}) : jsonResponse(200, answers[end]);
  });
});
afterEach(async () => {
  await drainRender();
  jest.restoreAllMocks();
});

/** 보이던 표식(`shown`)이 그 글을 신고하면 하나도 남지 않는가. */
async function masked(node: React.ReactElement, shown: string[], {act: go, reported = messageId(BAD), blocked = []}: {act?: () => void | Promise<void>; reported?: string; blocked?: string[] | null} = {}) {
  const client = makeQueryClient();
  const view = render(within(node, hiding([]), client));
  await rest();
  await go?.();
  await waitFor(() => expect(leaks().sort()).toEqual([...shown].sort()));
  // 신고하지 않고 쓴 사람과 부탁한 사람을 차단했을 때. `blocked`는 차단해도 남는 표식이다(승인과 업무는 그대로다, D6).
  if (blocked !== null) {
    view.rerender(within(node, blocking([LOUD, ASKER]), client));
    await rest(20);
    expect(leaks().sort()).toEqual([...blocked].sort());
  }
  view.rerender(within(node, hiding([reported]), client));
  await rest();
  expect(leaks()).toEqual([]);
  return view;
}
const by = (testID: string) => screen.getByTestId(testID);

const run = (over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({
  id: RUN, channelId: CH, agentMemberId: BOT, status: 'running', phase: 'running', leaseState: 'live', stepCount: 1, ahead: [],
  triggerMessageId: messageId(BAD), requestedByMemberId: LOUD, triggerSummary: MARK.body, startedAtMs: NOW - 60_000, createdAtMs: NOW - 90_000, updatedAtMs: NOW, ...over,
});

describe('대화 곁의 자리', () => {
  it('입력창에 걸어 둔 인용', async () => {
    const block = quoteBlockFrom(t, {id: messageId(BAD), seq: BAD, authorMemberId: LOUD, type: 'text', body: MARK.body, state: 'sent'});
    await masked(<QuoteDraftBar block={block} directory={directory} onCancel={() => {}} />, [MARK.body, MARK.name]);
    expect(by('quote-draft-label')).toHaveTextContent('답장');
  });

  it('쓰던 답글의 머리', async () => {
    const target = {messageId: messageId(BAD), authorMemberId: LOUD, rootId: messageId(BAD), mine: false, excerpt: {kind: 'text', text: MARK.body}} as never;
    await masked(<ReplyDraftCard target={target} directory={directory} textLeft={0} onCancel={() => {}} />, [MARK.body, MARK.name]);
    expect(by('reply-draft-header')).toHaveTextContent('가린 글에 답글');
  });

  it('고정한 글의 목록', async () => {
    const pin = {...loud(BAD), messageId: messageId(BAD), pinnedBy: ME, pinnedAtMs: 1};
    await masked(<PinListPanel pins={{[messageId(BAD)]: pin} as never} status="ready" directory={directory} nowMs={NOW} onJump={() => {}} onClose={() => {}} onRetry={() => {}} />, [MARK.body, MARK.name, MARK.link]);
    expect(by('pin-list-item')).toHaveTextContent(new RegExp(HIDDEN));
  });

  const proposal = (over: object = {}) => say(30, BOT, '고정할까요?', {
    type: 'approval_request',
    props: {
      approval_id: APPROVAL, approval_status: 'pending', status: 'pending', title: '승인 요청: 메시지 고정', summary: `${MARK.name} 님의 글`, requested_by: BOT,
      action: {
        id: 'message.pin', required_role: 'admin', rationale: `${MARK.body}라는 안내예요`,
        rows: [{label: '쓴 사람', value: MARK.name}, {label: '내용', value: MARK.body}],
        preview: {kind: 'message', messageId: messageId(BAD), channelId: CH, totalChars: 200, truncated: true},
      },
      ...over,
    },
  });
  function Opener({id}: {id: string}) {
    const open = useOpenDecisionStage();
    React.useEffect(() => open?.(id), [open, id]);
    return null;
  }
  const stage = (messages: Message[], open: string) => (
    <DecisionStageScope messages={messages} directory={directory} viewerMemberId={ME} gates={new Map()} receipts={new Map()} nowMs={NOW} offline={false} onSettled={() => {}}>
      <Opener id={open} />
    </DecisionStageScope>
  );

  it('결정 무대: 신고한 글을 가리키는 카드는 말과 이름을 비우고, 신고한 카드 글은 올리지 않는다', async () => {
    const view = await masked(stage([proposal()], APPROVAL), [MARK.body, MARK.name], {blocked: [MARK.body, MARK.name]});
    // 무엇을 정하는 자리인지는 남는다.
    expect(words()).toContain('승인 요청: 메시지 고정');
    view.unmount();
    await masked(stage([proposal()], APPROVAL), [MARK.body, MARK.name], {reported: messageId(30), blocked: [MARK.body, MARK.name]});
  });

  it('기억 제안의 근거 글', async () => {
    answers['/messages'] = {messages: [say(BAD, LOUD, MARK.body), say(3, PEER, '그럼 두 배로 늘려요.')]};
    answers['/memory/proposals'] = {proposals: [{
      id: messageId(600), channelId: CH, runId: RUN, agentMemberId: BOT, requesterMemberId: PEER, kind: 'decision', status: 'pending', text: '큐 크기를 늘린다',
      evidenceMessageIds: [messageId(BAD), messageId(3)], callerIsRequester: false, createdAtMs: 1, expiresAtMs: 4_000_000_000_000,
      evidence: [{messageId: messageId(BAD), seq: BAD, authorMemberId: LOUD}, {messageId: messageId(3), seq: 3, authorMemberId: PEER}],
    }]};
    await masked(<MemoryProposalCards workspaceId={WS} channelId={CH} runId={RUN} directory={directory} role="member" />, [MARK.body, MARK.name]);
    expect(words()).toContain('도윤재');
  });

  it('채널 둘러보기의 미리 보기: 줄이 「가린 글」뿐이고 누를 것이 없다', async () => {
    const message = {id: messageId(BAD), body: `${MARK.body} ${MARK.link}`, author: {kind: 'human' as const, displayName: MARK.name}, createdAtMs: 1, edited: true, deleted: false, replyCount: 3, attachmentNames: [MARK.file]};
    // 차단한 사람의 글은 서버가 이름과 말을 비우고 `hidden`으로 알린다: 앱은 누가 썼는지 모른다.
    const view = await masked(<PreviewRow message={message} />, [MARK.body, MARK.name, MARK.file, MARK.link], {blocked: null});
    const covered = () => {
      const row = by(`channel-preview-message-${messageId(BAD)}`);
      expect([row.props.accessibilityLabel, screen.queryAllByRole('button')]).toEqual([HIDDEN, []]);
      expect(row).toHaveTextContent(HIDDEN);
    };
    covered();
    view.unmount();
    render(within(<PreviewRow message={{...message, body: undefined, author: {kind: 'human'}, attachmentNames: [], hidden: true}} />, hiding([])));
    covered();
  });
});

describe('찾은 글', () => {
  const hit = (message: Message) => ({channelId: CH, messageId: message.id, seq: message.seq, authorMemberId: message.authorMemberId, createdAtMs: message.createdAtMs, snippet: message.body, matchOffset: 0});
  beforeEach(() => {
    answers['/search/messages'] = {hits: [hit(say(BAD, LOUD, `배포 ${MARK.body}`)), hit(say(1, PEER, '배포 순서'))], totalCount: 2};
  });

  it('검색 화면: 어디의 언제 글인지만 남는다', async () => {
    await masked(<SearchScreen onOpenResult={() => {}} />, [MARK.body, MARK.name], {
      act: async () => {
        fireEvent.changeText(by('search-input'), '배포');
        await waitFor(() => expect(screen.getAllByTestId('search-result')).toHaveLength(2));
      },
    });
    const rows = screen.getAllByTestId('search-result');
    expect(rows[0]).toHaveTextContent(new RegExp(`${HIDDEN}.*#제품`));
    expect(rows[1]).toHaveTextContent(/도윤재/);
  });

  it('대화 안에서 찾기는 가린 글에 서지 않고, 센 수에도 넣지 않는다', async () => {
    let find!: ConversationSearch;
    function Finds() {
      find = useConversationSearch({workspaceId: WS, memberId: ME, channelId: CH, messages: [say(1, PEER, '배포 순서'), say(BAD, LOUD, `배포 ${MARK.body}`)], nowMs: NOW, onJump: () => {}});
      return null;
    }
    const client = makeQueryClient();
    const view = render(within(<Finds />, hiding([]), client));
    act(() => find.open());
    act(() => find.setQuery('배포'));
    await waitFor(() => expect(find.count?.total).toBe(2));
    view.rerender(within(<Finds />, hiding([messageId(BAD)]), client));
    await rest();
    expect([find.count?.total, find.hits.map(({messageId: id}) => id)]).toEqual([1, [messageId(1)]]);
  });
});

describe('사진 · 동영상', () => {
  const item = (seq: number, authorMemberId: string, name: string): ChannelMediaItem => ({
    attachment: {id: messageId(900 + seq), name, mime: 'image/png', sizeBytes: 1200},
    message: {id: messageId(seq), seq, authorMemberId, createdAtMs: atMs(seq)},
  });

  it('모음에서는 이름 없는 칸으로 서고 받지도 않으며, 크게 보기에서 넘길 때는 건너뛰고 세지도 않는다', async () => {
    answers['/attachments'] = {items: [item(3, PEER, '셋.png'), item(BAD, LOUD, MARK.file), item(1, PEER, '하나.png')], nextCursor: null, total: 3, totalCapped: false};
    await masked(<ChannelMediaPage workspaceId={WS} channelId={CH} directory={directory} nowMs={NOW} online onClose={() => {}} />, [MARK.file]);
    expect(by('channel-media-hidden').props.accessibilityLabel).toBe(HIDDEN);
    expect(screen.queryByTestId(`channel-media-tile-${messageId(902)}`)).toBeNull();
    // 가린 칸은 고를 수도 없다.
    fireEvent.press(by('channel-media-select'));
    fireEvent.press(by('channel-media-hidden'));
    expect(screen.queryByTestId(`channel-media-order-${messageId(902)}`)).toBeNull();
    fireEvent.press(by('channel-media-cancel'));
    // 마지막 장을 열면 「2 / 2」다.
    fireEvent.press(by(`channel-media-tile-${messageId(901)}`));
    await rest(50);
    expect(leaks()).toEqual([]);
    expect(words()).toMatch(/2 ?\/ ?2|2\/2/);
  });
});

describe('받은함', () => {
  const place = {id: CH, name: '제품', kind: 'public'};
  const iso = (seq: number) => new Date(atMs(seq)).toISOString();
  const item = (n: number, message: Message, over: object = {}) => ({
    id: messageId(800 + n), kind: 'mention', reasons: ['mention'], channel: place, actorMemberId: message.authorMemberId, createdAt: iso(message.seq), readAt: null,
    message: {id: message.id, seq: message.seq, authorMemberId: message.authorMemberId, preview: message.body, deleted: false}, ...over,
  });
  const inbox = (props: object = {}) => <InboxScreen active reportsAsked={0} onOpenConversation={() => {}} {...props} />;

  it('줄과 다시 부른 멘션의 이름과 말이 비고, 자리와 안 읽음은 남는다', async () => {
    const now = Date.now();
    answers['/inbox'] = {
      items: [item(1, say(BAD, LOUD, MARK.body)), item(2, say(1, PEER, '보통 글'))], unreadCount: 2, nextCursor: null,
      mentionRenotify: {inboxItemId: messageId(801), messageId: messageId(BAD), channelId: CH, requesterMemberId: LOUD, requestedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString()},
    };
    let rows = 0;
    await masked(inbox(), [MARK.body, MARK.name], {act: () => { rows = screen.getAllByTestId(/^mailbox-row-/).length; }});
    expect(rows).toBeGreaterThan(0);
    expect(words()).toContain(HIDDEN);
    expect(screen.getAllByTestId(/^mailbox-row-/).length).toBe(rows);
  });

  it('처리할 일의 승인은 부탁한 사람을 차단했어도 그대로 서고 정할 수 있다. 그 이름만 빠진다', async () => {
    answers['/approvals'] = {approvals: [{
      id: APPROVAL, workspaceId: WS, runId: RUN, channelId: CH, requestedBy: BOT, onBehalfOf: LOUD, actionType: 'tool_call', decisionMode: 'inline', status: 'pending', requestMessageId: messageId(BAD),
      payload: {run_id: RUN, action_type: 'tool_call', tool_call: {call_id: 'c', name: 'work.session.end', arguments: '{}'}}, expiresAtMs: Date.now() + 3_600_000, createdAtMs: Date.now() - 60_000,
    }]};
    const client = makeQueryClient();
    const view = render(within(inbox({initialTab: 'needs-action'}), hiding([]), client));
    await screen.findByTestId(`inbox-approval-${APPROVAL}-approve`);
    view.rerender(within(inbox({initialTab: 'needs-action'}), blocking([LOUD]), client));
    await rest();
    expect(leaks()).toEqual([]);
    expect(by(`inbox-approval-${APPROVAL}-approve`)).toBeTruthy();
    expect(words()).toContain('회의봇');
  });

  it('「○○ 님 요청」 글의 줄: 부탁한 사람을 차단했으면 가린다. 답이 오기 전에도 비치지 않는다', async () => {
    const said = item(1, say(BAD, BOT, MARK.body), {refs: [{id: messageId(900), role: 'origin', kind: 'message', ordinal: 0}]});
    answers['/inbox'] = {items: [{...said, message: {...said.message, refs: [{id: messageId(900), role: 'origin', kind: 'message', ordinal: 0}]}}, item(2, say(1, PEER, '보통 글'))], unreadCount: 2, nextCursor: null};
    const client = makeQueryClient();
    const view = render(within(inbox(), hiding([]), client));
    await waitFor(() => expect(leaks()).toEqual([MARK.body]));
    const asked: string[] = [];
    view.rerender(within(inbox(), blocking([ASKER], {askRequester: id => void asked.push(id)}), client));
    await rest();
    expect([leaks(), new Set(asked)]).toEqual([[], new Set([messageId(BAD)])]);
    view.rerender(within(inbox(), blocking([ASKER], {requesters: new Map([[messageId(BAD), ASKER]])}), client));
    await rest();
    expect(leaks()).toEqual([]);
    expect(words()).toContain(HIDDEN);
    view.rerender(within(inbox(), blocking([ASKER], {requesters: new Map([[messageId(BAD), PEER]])}), client));
    await rest();
    expect(leaks()).toEqual([MARK.body]);
  });

  it('처리할 일의 승인: 카드 글을 신고했으면 무엇을 묻는지 비우고 그 자리에서 정하지 않는다', async () => {
    answers['/approvals'] = {approvals: [{
      id: APPROVAL, workspaceId: WS, runId: RUN, channelId: CH, requestedBy: BOT, actionType: 'tool_call', decisionMode: 'inline', status: 'pending', requestMessageId: messageId(BAD),
      payload: {run_id: RUN, action_type: 'tool_call', tool_call: {call_id: 'c', name: 'work.session.end', arguments: '{}'}}, expiresAtMs: Date.now() + 3_600_000, createdAtMs: Date.now() - 60_000,
    }]};
    const client = makeQueryClient();
    const view = render(within(inbox({initialTab: 'needs-action'}), hiding([]), client));
    await screen.findByTestId(`inbox-approval-${APPROVAL}-approve`);
    expect(words()).toContain('회의봇');
    view.rerender(within(inbox({initialTab: 'needs-action'}), hiding([messageId(BAD)]), client));
    await rest();
    expect(screen.queryByTestId(`inbox-approval-${APPROVAL}-approve`)).toBeNull();
    expect(words()).toContain(HIDDEN);
    expect(words()).not.toContain('회의봇');
  });
});

describe('홈', () => {
  /** 진짜 셸이다: 신고 목록도 서버의 답으로 온다. */
  const reports = (...targets: string[]): HomeWorld['answer'] => ({path}) =>
    path.endsWith('/moderation/reports/mine') ? jsonResponse(200, {reports: targets.map(id => ({target: {kind: 'message', id}, reportedAtMs: 1, state: 'received'}))}) : undefined;
  const rowsOf = (name: string) => screen.getByTestId(`home-row-${name}`);

  it('마지막 글은 「가린 글」이 되고 이름과 순서는 그대로다', async () => {
    await openHome(homeWorld());
    await screen.findByTestId('home-row-dm-jian');
    const before = rowIds();
    expect(rowsOf('dm-jian')).toHaveTextContent(/첫 줄만 봐 주세요/);
    await drainRender();
    await openHome(homeWorld({answer: reports('m-dm-jian')}));
    await screen.findByTestId('home-row-dm-jian');
    await waitFor(() => expect(rowsOf('dm-jian')).toHaveTextContent(new RegExp(HIDDEN)));
    expect(words()).not.toContain('첫 줄만 봐 주세요');
    expect(rowsOf('dm-jian')).toHaveTextContent(/백지안/);
    expect(rowIds()).toEqual(before);
  });

  it('차단한 사람의 마지막 글도 「가린 글」이 되고 이름과 순서는 그대로다', async () => {
    const blocks = (...people: string[]): HomeWorld['answer'] => ({path}) => path.endsWith('/members/me/blocks') ? jsonResponse(200, {blocks: people.map(memberId => ({memberId, blockedAtMs: 1}))}) : undefined;
    await openHome(homeWorld({answer: blocks()}));
    await screen.findByTestId('home-row-dm-jian');
    expect(rowsOf('dm-jian')).toHaveTextContent(/첫 줄만 봐 주세요/);
    const before = rowIds();
    await drainRender();
    await openHome(homeWorld({answer: blocks(JIAN)}));
    await screen.findByTestId('home-row-dm-jian');
    await waitFor(() => expect(rowsOf('dm-jian')).toHaveTextContent(new RegExp(HIDDEN)));
    expect(words()).not.toContain('첫 줄만 봐 주세요');
    expect(rowIds()).toEqual(before);
  });

  it('답할 것 카드: 신고한 카드 글이면 그 자리에서 허락할 수 없고 「보기」만 선다', async () => {
    await openHome(homeWorld({approvals: [approval('ap-1', {decisionMode: 'inline'})]}));
    await screen.findByTestId('home-waiting-approve-ap-1');
    await drainRender();
    await openHome(homeWorld({approvals: [approval('ap-1', {decisionMode: 'inline'})], answer: reports('m-ap-1')}));
    await screen.findByTestId('home-waiting-go-ap-1');
    expect(screen.queryByTestId('home-waiting-approve-ap-1')).toBeNull();
  });
});

describe('에이전트를 부른 말', () => {
  it('실행 자세히: 말 자리에 「가린 글」만 서고 상태는 그대로다', async () => {
    await masked(<RunLedgerSheet progress={run()} directory={directory} onClose={() => {}} />, [MARK.body]);
    expect(by('run-ledger-summary')).toHaveTextContent(new RegExp(HIDDEN));
    expect(by('run-ledger-phase')).toBeTruthy();
  });

  it('작업 목록: 부른 글의 말과 쓴 사람을 비우고, 내가 맡긴 일이면 나는 남는다', async () => {
    const job = (n: number, requestedBy: object, over: object = {}) => ({
      source: 'run', runId: messageId(710 + n), label: MARK.body, status: 'running', state: 'running', trigger: 'mention', phase: 'running', origin: 'agent_run', harness: 'hosted',
      owner: {memberId: BOT, displayName: '회의봇'}, requestedBy, homeChannel: {id: CH, name: '제품'}, startedAtMs: Date.now() - 60_000, lastActivityAt: Date.now() / 1000, stages: [], diff: {}, triggerMessageId: messageId(BAD), ...over,
    });
    answers['/work-sessions/shared'] = {sessions: [job(1, {memberId: LOUD, displayName: MARK.name}), job(2, {memberId: ME, displayName: '서하늘'}), job(3, {memberId: PEER, displayName: '도윤재'}, {label: '보통 일', triggerMessageId: messageId(1)})], nextCursor: null};
    await masked(<WorkJobsScreen active onOpenConversation={() => {}} />, [MARK.body, MARK.name], {blocked: [MARK.body]});
    const all = words();
    expect(all.split(HIDDEN).length - 1).toBeGreaterThanOrEqual(2);
    expect(all).toContain('보통 일');
  });
});
