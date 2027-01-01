import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {RUN_CANCELLED_NOTICE_KIND} from '@momo/core/features/timeline/runCancelNotice';
import {hiddenAuthors} from '@momo/core/features/moderation/blocks';
import type {Message} from '@momo/core/lib/api';
import {fireEvent, render, screen, waitFor, within as inside} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {FixedScheme} from '../src/design/theme';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {ReplySwipeContainer} from '../src/features/conversation/ReplySwipeContainer';
import {Timeline} from '../src/features/conversation/Timeline';
import type {HiddenReports} from '../src/features/moderation/hiddenContext';
import {ThreadPanel} from '../src/features/conversation/ThreadPanel';
import {useTimeline} from '../src/features/conversation/useTimeline';
import {ASKER, atMs, blocking, BOT, CH, channels, directory, hiding, leaks, loud, LOUD, MARK, ME, messageId, NOW, PEER, rest, roster, say, SELF, within, words, WS} from './fixtures/hidden';
import {drainRender, installFetch, jsonResponse, makeQueryClient, resetSession, signIn} from './testkit';

// 대화에서 가린 글 (ADR-0241 D5, 시안 「신고와 차단」 물음 2의 A). 진짜 `Timeline` · `MessageRow` · `ThreadPanel`이고 서버만 가짜다.

const actions = {myMemberId: ME, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}, onReply: () => {}, onReplyInThread: () => {}, onOpenThread: () => {}, onJumpToQuoted: () => {}};
type Props = Partial<React.ComponentProps<typeof Timeline>>;

beforeEach(() => {
  resetSession();
  signIn(SELF);
  installFetch(() => jsonResponse(404, {}));
});
afterEach(async () => {
  await drainRender();
  jest.restoreAllMocks();
});

function open(messages: Message[], value: HiddenReports, props: Props = {}, layout: 'bubble' | 'row' = 'bubble') {
  const client = makeQueryClient();
  const tree = (rows: Message[], next: HiddenReports, over: Props) =>
    within(
      <FixedScheme scheme="light" bubble={{shape: 'rounded', density: 'comfortable', layout} as never}>
        <Timeline messages={rows} directory={directory} channelId={CH} channelKind="public" status="ready" reachedStart myMemberId={ME} nowMs={NOW} actions={actions as never} {...over} />
      </FixedScheme>,
      next,
      client,
    );
  const view = render(tree(messages, value, props));
  return {again: (rows: Message[], next: HiddenReports, over: Props = props) => view.rerender(tree(rows, next, over))};
}
const hidden = () => screen.queryAllByTestId('hidden-message');
const names = () => hidden().map(({props}) => props.accessibilityLabel);
const press = (testID: string, at = 0) => fireEvent.press(screen.getAllByTestId(testID)[at]!);
const ids = (...seqs: number[]) => seqs.map(messageId);

/** 가리지 않은 글이 보이는 것 전부. */
const SHOWN = [MARK.body, MARK.name, MARK.file, MARK.link];
/** 화면 읽기에서 뺀 장식까지. */
const drawn = {includeHiddenElements: true};
const talk = [say(1, PEER, '순서 한 번만 봐 주세요.'), loud(2), loud(3), loud(4), say(5, PEER, '그대로 가도 되겠네요.')];

describe.each(['bubble', 'row'] as const)('대화의 가린 글 — %s 꼴', layout => {
  it('본문 · 이름 · 파일 이름 · 링크가 화면에도 낭독에도 없다. 신고하지 않았으면 모두 보인다', async () => {
    const view = open(talk, hiding([]), {}, layout);
    await rest();
    expect(leaks()).toEqual(SHOWN);
    // 보이던 글을 이 자리에서 신고했을 때도 같다.
    view.again(talk, hiding(ids(2, 3, 4)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(names()).toEqual(['신고한 글 3개 보기']);
    // 무늬와 수는 그리기만 하고 읽지 않는다: 단추의 이름이 이미 말한다.
    expect(screen.queryByTestId('hidden-count')).toBeNull();
    expect(screen.getByTestId('hidden-count', drawn)).toHaveTextContent('3');
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);
  });
});

describe('이어진 글', () => {
  it('하나면 수를 안 붙이고, 가리지 않은 글이 사이에 있으면 따로 선다', async () => {
    open([loud(1), say(2, PEER, '네'), loud(3)], hiding(ids(1, 3)));
    await rest();
    expect(names()).toEqual(['신고한 글 보기', '신고한 글 보기']);
    expect(screen.queryByTestId('hidden-count', drawn)).toBeNull();
  });
});

describe('보기와 다시 가리기', () => {
  it('누르면 그 자리에서 묶음이 펴지고, 이름 옆에 표시가 남고, 끝의 「다시 가리기」 하나로 가려진다', async () => {
    open(talk, hiding(ids(2, 3, 4)));
    await rest();
    press('hidden-message');
    await rest();
    expect(hidden()).toEqual([]);
    expect(leaks()).toEqual(SHOWN);
    expect(screen.getAllByTestId('hidden-name-mark').length).toBeGreaterThan(0);
    const close = screen.getAllByTestId('hidden-close');
    expect(close.map(({props}) => props.accessibilityLabel)).toEqual(['다시 가리기']);
    fireEvent.press(close[0]!);
    await rest();
    expect(leaks()).toEqual([]);
  });

  it.each(['public', 'dm'] as const)('펼친 묶음의 첫 줄은 새 사람이 시작할 때와 같은 간격으로 선다. 가린 줄과도 같아서 윗글이 움직이지 않는다 — %s', async channelKind => {
    // 같은 사람이 잇따라 쓴 글의 뒤쪽 둘만 신고했다: 모양은 윗글에 이어지지만 이름이 새로 선다.
    const at = {createdAtMs: NOW - 60_000};
    open([say(1, PEER, '순서 한 번만 봐 주세요.'), ...[2, 3, 4].map(seq => say(seq, LOUD, '조명은 제가 정할게요', at))], hiding(ids(3, 4)), {channelKind});
    await rest();
    const room = (row: ReturnType<typeof screen.getByTestId>, inner: ReturnType<typeof screen.getByTestId>) => {
      const box = StyleSheet.flatten(row.props.style) as Record<string, number | undefined>;
      const pad = StyleSheet.flatten(inner.props.style) as Record<string, number | undefined>;
      return [box.marginTop ?? 0, pad.paddingTop ?? pad.paddingVertical];
    };
    const veiled = screen.getByTestId('hidden-row');
    const shut = room(veiled, inside(veiled).getByTestId('hidden-row-inner'));
    const above = () => screen.getAllByTestId('message-row').slice(0, 2).map(row => room(row, inside(row).getByTestId('message-press')));
    const before = above();
    press('hidden-message');
    await rest();
    const rows = screen.getAllByTestId('message-row').map(row => room(row, inside(row).getByTestId('message-press')));
    expect(rows).toHaveLength(4);
    // 첫 줄은 새 사람의 줄과 같고, 그다음 줄은 이어 붙는다.
    expect(rows[2]).toEqual(rows[0]);
    expect(rows[2]).toEqual(shut);
    expect(rows[3]![0]).toBe(0);
    expect(rows.slice(0, 2)).toEqual(before);
  });

  it('다른 방에 갔다 오면 다시 가려져 있다', async () => {
    const view = open(talk, hiding(ids(2, 3, 4)));
    await rest();
    press('hidden-message');
    await rest();
    expect(leaks()).not.toEqual([]);
    view.again([say(1, PEER, '다른 방', {channelId: 'other'})], hiding(ids(2, 3, 4)), {channelId: 'other'});
    view.again(talk, hiding(ids(2, 3, 4)));
    await rest();
    expect(leaks()).toEqual([]);
  });

  it('가린 줄에는 밀어서 답글도, 꾹 누르기도, 화면 읽기의 동작도 없다: 이름과 말이 다른 자리로 옮겨 가지 않는다', async () => {
    const view = open([loud(2)], hiding([]));
    await rest();
    expect(screen.UNSAFE_queryAllByType(ReplySwipeContainer)).toHaveLength(1);
    view.again([loud(2)], hiding(ids(2)));
    await rest();
    expect(screen.UNSAFE_queryAllByType(ReplySwipeContainer)).toHaveLength(0);
    const row = screen.getByTestId('hidden-row');
    expect([row.props.accessibilityActions, inside(row).getByTestId('hidden-message').props.accessibilityActions]).toEqual([undefined, undefined]);
  });
});

describe('이름이 따로 실려 오는 자리', () => {
  const spoken = () => screen.getByTestId('message-row').props.accessibilityLabel as string;

  it('답장에 인용된 글: 이름 없이 「답장」과 무늬만 선다. 누르면 그 자리에서 펴지고 다시 가려진다', async () => {
    const quoting = say(9, ME, '그 말은 여기서 하지 않으면 좋겠어요.', {replyToId: messageId(2), replyTo: {id: messageId(2), seq: 2, authorMemberId: LOUD, type: 'text', body: MARK.body, state: 'sent'}});
    const view = open([quoting], hiding([]));
    await rest();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    view.again([quoting], hiding(ids(2)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(spoken()).toContain('답장, 가린 글');
    press('quote-hidden');
    await rest();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    press('hidden-quote-close');
    await rest();
    expect(leaks()).toEqual([]);
  });

  it('답글 위의 「○○ 님 스레드에 답글」 줄은 「가린 글에 답글」이 된다. 낭독도 같다', async () => {
    const reply = say(9, PEER, '다시 이야기해요', {rootId: messageId(2)});
    const view = open([loud(2), reply], hiding([]));
    await rest();
    expect(screen.getByTestId('reply-marker')).toHaveTextContent(new RegExp(MARK.name));
    view.again([loud(2), reply], hiding(ids(2)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(screen.getByTestId('reply-marker')).toHaveTextContent('↳ 가린 글에 답글');
    expect(spoken()).toContain('가린 글에 답글');
  });

  it('스레드의 얼굴: 가린 답글을 쓴 사람은 요약에 서지 않는다. 답글 수는 그대로다', async () => {
    const root = say(10, PEER, '제가 이야기해 볼게요.', {thread: {reply_count: 2, last_reply_seq: 12, last_reply_at: say(12, PEER, '').createdAtMs, participant_ids: [LOUD, PEER], participant_count: 2}} as never);
    const replies = [loud(11, {rootId: messageId(10)}), say(12, PEER, '네', {rootId: messageId(10)})];
    const faces = () => screen.queryAllByTestId('thread-face', drawn).length;
    const view = open([root, ...replies], hiding([]));
    await rest();
    const before = faces();
    view.again([root, ...replies], hiding(ids(11)));
    await rest();
    expect([before, faces()]).toEqual([2, 1]);
    expect(leaks()).toEqual([]);
  });

  it('에이전트의 글에 붙는 「○○ 님 요청」의 이름도 글과 함께 가려진다. 부탁한 글만 신고했으면 그 이름만 빠진다', async () => {
    const stub = {id: messageId(800), role: 'origin' as const, kind: 'message' as const, ordinal: 0};
    const sent = say(20, BOT, MARK.body, {refs: [stub], resolvedRefs: [{id: stub.id, role: 'origin', kind: 'message', state: 'ready', onBehalfOfMemberId: ASKER, channelId: CH, messageId: messageId(2), seq: 2}]} as never);
    const view = open([sent], hiding([]), {channels});
    await rest();
    expect(leaks()).toEqual([MARK.body, MARK.asker]);
    view.again([sent], hiding(ids(2)));
    await rest();
    expect(leaks()).toEqual([MARK.body]);
    view.again([sent], hiding(ids(20)));
    await rest();
    expect(leaks()).toEqual([]);
  });

  it('에이전트의 답에 붙는 「쓴 앱」 꼬리: 시킨 글을 신고했으면 누구의 명의로 썼는지는 말하지 않는다. 낭독도 같다', async () => {
    const RUN = messageId(700);
    const plugin = {pluginId: 'linear', name: 'Linear', version: '1', description: '', official: true, recommended: false, recommendedFor: [], installed: true, enabled: true, egressDomains: []};
    installFetch(url => {
      if (url.endsWith('/plugins')) return jsonResponse(200, {plugins: [plugin]});
      if (url.includes(`/agent-runs/${RUN}`)) return jsonResponse(200, {id: RUN, workspaceId: WS, agentMemberId: BOT, channelId: CH, status: 'succeeded', stepCount: 1, maxSteps: 4, createdAtMs: 1, updatedAtMs: 1, appsUsed: [{pluginId: 'linear', tool: 'search_issues', calls: 2}]});
      return jsonResponse(404, {});
    });
    const answer = say(3, BOT, '일정을 찾아 정리했어요.', {
      replyToId: messageId(2), replyTo: {id: messageId(2), seq: 2, authorMemberId: LOUD, type: 'text', body: '일정 찾아 줘', state: 'sent'},
      props: {source: 'hermes_gateway', status: 'succeeded', run_id: RUN},
    });
    const view = open([loud(2), answer], hiding([]), {actions: {...actions, workspaceId: WS} as never});
    await waitFor(() => expect(words()).toContain(`${MARK.name} 명의로 썼어요`));
    view.again([loud(2), answer], hiding(ids(2)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(spoken()).toContain('Linear');
  });

  it.each([['보통 카드', null], ['묶음 카드', {decision_mode: 'inline', can_decide: true}]])('부탁한 글의 스레드에 선 팀 AI의 승인 카드(%s): 부탁한 글을 신고했으면 「요청」 줄만 비고 나머지는 그대로다', async (_name, bundle) => {
    const card = say(11, BOT, '채널을 만들까요?', {
      rootId: messageId(10), type: 'approval_request',
      props: {
        approval_id: messageId(701), action_type: 'workspace_action', status: 'pending', title: '채널 만들기', ...bundle,
        action: {id: 'channel.create', rows: [{label: '채널 이름', value: 'ideas'}], rationale: '아이디어 채널이 필요하대요', required_role: 'member'},
        proposed_via: {kind: 'team_ai', requester_id: LOUD, requester_name: MARK.name},
      },
    });
    const view = open([card], hiding([]));
    await rest();
    expect(screen.queryAllByTestId('request-bundle-card')).toHaveLength(1);
    expect(screen.getByText(new RegExp(`회의봇 제안 · 요청: ${MARK.name}`))).toBeTruthy();
    expect(screen.getByTestId('request-bundle-card').props.accessibilityLabel).toContain(`회의봇 제안 · 요청: ${MARK.name}`);
    view.again([card], hiding(ids(10)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(words()).not.toMatch(/ 제안 · 요청|권한으로 실행/);
    // 카드가 팀 AI의 것이 아닌 것처럼 바뀌지 않는다: 사유의 이름표와 결정 자리의 말이 그대로다.
    fireEvent.press(screen.getByTestId('request-bundle-details-toggle'));
    expect(words()).toContain('회의봇이 쓴 사유');
    expect(screen.getByTestId('request-bundle-waiting')).toHaveTextContent('멤버만 승인할 수 있어요.');
    expect(leaks()).toEqual([]);
  });
});

describe('스레드', () => {
  const root = loud(10);
  const quiet = () => () => {};
  const rail = {subscribeChannel: quiet, subscribeAgent: quiet, subscribeTyping: quiet, subscribeWorkSession: quiet, joinOnlineRollCall: quiet, subscribeWorkBoard: quiet, subscribeRunEvents: quiet};
  function Thread() {
    const timeline = useTimeline(rail, WS, CH, ME);
    return <ThreadPanel root={root} workspaceId={WS} channelId={CH} timeline={timeline} directory={directory} channels={channels} myMemberId={ME} nowMs={NOW} onClose={() => {}} />;
  }
  const thread = (value: HiddenReports, client = makeQueryClient()) => within(<Thread />, value, client);
  beforeEach(() => {
    const messages = [root, loud(11, {rootId: root.id}), loud(12, {rootId: root.id}), say(13, PEER, '네', {rootId: root.id})];
    installFetch(url => (/\/(messages|replies)(\?|$)/.test(url) ? jsonResponse(200, {messages}) : jsonResponse(404, {})));
  });

  it('답글도 겹쳐서 가려지고, 첫 글을 신고했으면 첫 글이 가려진다. 첫 글은 답글과 겹치지 않는다', async () => {
    const client = makeQueryClient();
    const view = render(thread(hiding([]), client));
    await waitFor(() => expect(screen.getAllByTestId('message-row').length).toBeGreaterThan(3));
    expect(leaks()).toEqual(SHOWN);
    view.rerender(thread(hiding(ids(10, 11, 12)), client));
    await rest();
    expect(leaks()).toEqual([]);
    expect(names().sort()).toEqual(['신고한 글 2개 보기', '신고한 글 보기']);
  });
});

describe('목록을 아직 모를 때', () => {
  it('글을 그리지 않고 불러오는 모습만 선다. 답이 오면 신고한 글은 가려진 채로 선다', async () => {
    const view = open(talk, hiding([], {book: null}));
    await rest();
    expect([leaks(), screen.queryAllByTestId('message-row').length, screen.queryAllByTestId('hidden-row').length]).toEqual([[], 0, 0]);
    view.again(talk, hiding(ids(2, 3, 4)));
    await rest();
    expect(leaks()).toEqual([]);
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);
  });
});

describe('목록 밖에 선 줄 (바로 시키기 · 대화 안 찾기)', () => {
  it('묶음을 건네받지 못해도 스스로 가리고, 그 자리에서 펴고 다시 가린다. 아직 모르면 표시 없이 무늬만 선다', async () => {
    const client = makeQueryClient();
    const alone = (value: HiddenReports) => within(<MessageRow message={loud(1)} directory={directory} chips={[]} nowMs={NOW} startsGroup />, value, client);
    const view = render(alone(hiding([])));
    await rest();
    expect(leaks()).toEqual(SHOWN);
    view.rerender(alone(hiding([], {book: null})));
    await rest();
    expect([leaks(), hidden().length, screen.getAllByTestId('hidden-row').length]).toEqual([[], 0, 1]);
    view.rerender(alone(hiding(ids(1))));
    await rest();
    expect([leaks(), names()]).toEqual([[], ['신고한 글 보기']]);
    press('hidden-message');
    await rest();
    expect(leaks()).toEqual(SHOWN);
    press('hidden-close');
    await rest();
    expect(leaks()).toEqual([]);
  });
});

describe('지운 글과 시스템 줄', () => {
  it('쓴 사람이 지운 글도 신고했으면 이름 없이 가려진다', async () => {
    const gone = loud(1, {state: 'deleted', body: undefined, props: {}, attachments: []});
    const view = open([gone, say(3, PEER, '네')], hiding([]));
    await rest();
    expect(hidden()).toEqual([]);
    view.again([gone, say(3, PEER, '네')], hiding(ids(1)));
    await rest();
    expect([names(), leaks()]).toEqual([['신고한 글 보기'], []]);
  });

  it('시스템 줄도 신고했으면 가려지고, 펼치면 「다시 가리기」가 옆에 선다', async () => {
    const line = say(1, LOUD, `${MARK.name} 님이 ${MARK.body}`, {type: 'system', props: {kind: RUN_CANCELLED_NOTICE_KIND}});
    const view = open([line], hiding([]));
    await rest();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    view.again([line], hiding(ids(1)));
    await rest();
    expect(leaks()).toEqual([]);
    press('hidden-message');
    await rest();
    expect(leaks()).toEqual([MARK.body, MARK.name]);
    press('hidden-close');
    await rest();
    expect(leaks()).toEqual([]);
  });
});

describe('차단한 사람', () => {
  const origin = (requester: string, target = 2) => {
    const stub = {id: messageId(800), role: 'origin' as const, kind: 'message' as const, ordinal: 0};
    return {refs: [stub], resolvedRefs: [{id: stub.id, role: 'origin', kind: 'message', state: 'ready', onBehalfOfMemberId: requester, channelId: CH, messageId: messageId(target), seq: target}]} as never;
  };

  it('쓴 글 · 부탁한 글 · 인용 · 스레드의 얼굴에서 함께 가려지고, 누르면 보인다', async () => {
    const root = say(10, PEER, '제가 이야기해 볼게요.', {thread: {reply_count: 2, last_reply_seq: 12, last_reply_at: atMs(12), participant_ids: [LOUD, PEER], participant_count: 2}});
    const quoting = say(9, ME, '네', {replyToId: messageId(2), replyTo: {id: messageId(2), seq: 2, authorMemberId: LOUD, type: 'text', body: MARK.body, state: 'sent'}});
    const rows = [loud(2), loud(3), say(5, BOT, MARK.body, origin(ASKER)), quoting, root];
    const view = open(rows, hiding([]));
    await rest();
    expect(leaks()).toEqual(expect.arrayContaining([...SHOWN, MARK.asker]));
    view.again(rows, blocking([LOUD, ASKER]));
    await rest();
    expect(leaks()).toEqual([]);
    expect(names()).toEqual(['차단한 사람의 글 3개 보기']);
    expect(screen.getByTestId('hidden-face-blocked', drawn)).toBeTruthy();
    press('hidden-message');
    await rest();
    expect(leaks()).toContain(MARK.body);
    press('hidden-close');
    await rest();
    expect(leaks()).toEqual([]);
  });

  it('그 사람의 개인 에이전트가 쓴 글도 가려진다. 팀 에이전트의 글은 주인이 누구든 그대로다', async () => {
    const rows = [say(1, BOT, MARK.body), say(2, PEER, '네')];
    const view = open(rows, hiding([]));
    await rest();
    expect(leaks()).toEqual([MARK.body]);
    const agent = (personal: boolean) => roster.map(one => (one.id === BOT ? {...one, ownerHumanId: LOUD, classification: personal ? 'personal' : 'team'} : one)) as never;
    for (const personal of [true, false]) {
      view.again(rows, blocking([LOUD], {book: {reported: new Set(), blocked: hiddenAuthors([LOUD], agent(personal))}}));
      await rest();
      expect([personal, leaks()]).toEqual([personal, personal ? [] : [MARK.body]]);
    }
  });

  it('누가 부탁했는지 답이 오기 전에는 표시 없이 무늬만 선다', async () => {
    const rows = [say(5, BOT, MARK.body, {refs: [{id: messageId(800), role: 'origin', kind: 'message', ordinal: 0}]} as never)];
    const asked: string[] = [];
    const view = open(rows, hiding([]));
    await rest();
    expect(leaks()).toEqual([MARK.body]);
    view.again(rows, blocking([ASKER], {askRequester: id => void asked.push(id)}));
    await rest();
    expect([leaks(), new Set(asked), hidden().length]).toEqual([[], new Set(ids(5)), 0]);
    view.again(rows, blocking([ASKER], {requesters: new Map([[messageId(5), PEER]])}));
    await rest();
    expect(leaks()).toEqual([MARK.body]);
  });

  it('신고한 글과 나란히 있어도 같은 표시끼리만 겹친다', async () => {
    open([loud(1), loud(2), say(3, PEER, '신고한 말'), say(4, PEER, '네')], blocking([LOUD], {book: {reported: new Set([messageId(3)]), blocked: new Set([LOUD])}}));
    await rest();
    expect(names()).toEqual(['차단한 사람의 글 2개 보기', '신고한 글 보기']);
  });

  it('승인 카드는 그대로 서고, 부탁한 사람의 이름만 빠진다', async () => {
    const card = say(11, BOT, '채널을 만들까요?', {
      type: 'approval_request',
      props: {
        approval_id: messageId(701), action_type: 'workspace_action', status: 'pending', title: '채널 만들기', is_reversible: true,
        action: {id: 'channel.create', rows: [{label: '채널 이름', value: 'ideas'}], rationale: '아이디어 채널이 필요하대요', required_role: 'member'},
        proposed_via: {kind: 'team_ai', requester_id: LOUD, requester_name: MARK.name},
      },
    });
    const view = open([card], hiding([]));
    await rest();
    const buttons = () => screen.queryAllByRole('button').length;
    const before = buttons();
    expect(words()).toContain('채널 만들기');
    view.again([card], blocking([LOUD]));
    await rest();
    expect(leaks()).toEqual([]);
    expect([hidden().length, buttons()]).toEqual([0, before]);
    expect(words()).toContain('채널 만들기');
  });
});
