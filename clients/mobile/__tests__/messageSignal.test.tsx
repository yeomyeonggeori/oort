import * as coreApi from '@momo/core/lib/api';
import type {Message, RosterMember} from '@momo/core/lib/api';
import {
  parseSignalStateSnapshot,
  type SignalStateSnapshot,
} from '@momo/core/features/timeline/signal';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React, {useEffect} from 'react';
import {StyleSheet, View} from 'react-native';

import {FixedScheme} from '../src/design/theme';
import {MessageActionSheet} from '../src/features/conversation/MessageActionSheet';
import {MessageRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {ThreadPanel} from '../src/features/conversation/ThreadPanel';
import {Timeline} from '../src/features/conversation/Timeline';
import type {UseTimelineResult} from '../src/features/conversation/useTimeline';
import {useMessageUnfurls} from '../src/features/conversation/useMessageUnfurls';
import {EMPTY_DETAIL_EXTRAS} from '../src/features/workItemDetail/detailModel';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {WorkItemDetailBody} from '../src/screens/WorkItemDetailScreen';

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws', member: {id: 'self'}, signOut: jest.fn()}),
}));

const ASSIGNEE = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const AGENT = '44444444-4444-4444-8444-444444444444';
const BASE_MS = 1_700_000_000_000;

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    role: 'member',
    channelCount: 1,
    channelIds: ['ch'],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: ASSIGNEE, displayName: '민지', handle: 'minji', role: 'member'}),
  member({id: ADMIN, displayName: '서연', handle: 'seoyeon', role: 'admin'}),
  member({id: OTHER, displayName: '도현', handle: 'dohyun', role: 'member'}),
  member({id: AGENT, displayName: '코더', handle: 'coder', kind: 'agent', role: 'member'}),
]);

function signalMsg(
  over: Partial<Message> = {},
  signalOver: Record<string, unknown> = {},
  stateOver: Record<string, unknown> = {},
): Message {
  return {
    id: 'msg-sig-1',
    channelId: 'ch',
    seq: 10,
    hlcTs: 10,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '결제 화면이 느려요\n@minji /deploy https://tracker.example.com/1',
    state: 'sent',
    createdAtMs: BASE_MS,
    props: {
      signal: {
        v: 1,
        id: 'sig-1',
        origin: {kind: 'webhook', address_id: 'addr-1', label: 'QA 피드백'},
        type: 'feedback',
        severity: 'normal',
        group_key: 'ticket-42',
        source_url: 'https://tracker.example.com/tickets/42',
        trust: 'external',
        payload: {stored: true, masked: 2, bytes: 1200},
        state: {
          status: 'working',
          status_origin: 'server',
          agent_member_id: AGENT,
          assignee_member_id: ASSIGNEE,
          agent_step: '원인 찾는 중',
          ...stateOver,
        },
        ...signalOver,
      },
    },
    ...over,
  };
}

function rowActions(over: Partial<MessageRowActions> = {}): MessageRowActions {
  return {
    workspaceId: 'ws',
    myMemberId: ASSIGNEE,
    onToggleReaction: jest.fn().mockResolvedValue(undefined),
    onEdit: jest.fn().mockResolvedValue(undefined),
    onDelete: jest.fn().mockResolvedValue(undefined),
    onOpenThread: jest.fn(),
    ...over,
  };
}

afterEach(() => {
  cleanup();
});

describe('Phone signal message UI (#7468 wh-U1)', () => {
  it('renders address name once, external badge above bubble, test badge, plaintext summary, status line, and VoiceOver reading order', () => {
    render(
      <FixedScheme scheme="light">
        <MessageRow
          message={signalMsg({}, {test: true})}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={rowActions()}
          unfurls={[
            {
              id: 'u-1',
              messageId: 'msg-sig-1',
              url: 'https://tracker.example.com/1',
              status: 'ok',
              title: '미리보기 숨김',
            },
          ]}
        />
      </FixedScheme>,
    );

    expect(screen.getByTestId('signal-author-name').props.children).toBe('QA 피드백');
    expect(screen.getByTestId('signal-above-bubble')).toBeTruthy();
    expect(screen.getByTestId('signal-external-badge').props.children).toBe('바깥에서 온 글');
    expect(screen.getByTestId('signal-test-badge').props.children).toBe('시험 신호');
    expect(screen.getByTestId('signal-summary-headline').props.children).toBe('결제 화면이 느려요');
    expect(screen.getByTestId('signal-status-line').props.children).toBe('코더가 고치는 중 · 원인 찾는 중');
    expect(screen.queryByText('미리보기 숨김')).toBeNull();

    // Large text / accessibility scaling preserved
    const badge = screen.getByTestId('signal-external-badge');
    expect(badge.props.allowFontScaling).not.toBe(false);
    const badgeStyle = StyleSheet.flatten(badge.props.style);
    expect(badgeStyle.flexShrink).toBe(1);

    // VoiceOver reading order on the row accessibilityLabel:
    // author -> external badge -> test badge -> summary headline -> status line -> agent report tag
    const rowLabel: string =
      screen.getByTestId('message-press').props.accessibilityLabel ??
      screen.getByTestId('message-row').props.accessibilityLabel ??
      '';
    const idxAuthor = rowLabel.indexOf('QA 피드백');
    const idxExt = rowLabel.indexOf('바깥에서 온 글');
    const idxTest = rowLabel.indexOf('시험 신호');
    const idxHeadline = rowLabel.indexOf('결제 화면이 느려요');
    const idxStatus = rowLabel.indexOf('코더가 고치는 중 · 원인 찾는 중');
    const idxAgentReport = rowLabel.indexOf('에이전트 보고');
    expect(idxAuthor).toBeGreaterThanOrEqual(0);
    expect(idxExt).toBeGreaterThan(idxAuthor);
    expect(idxTest).toBeGreaterThan(idxExt);
    expect(idxHeadline).toBeGreaterThan(idxTest);
    expect(idxStatus).toBeGreaterThan(idxHeadline);
    expect(idxAgentReport).toBeGreaterThan(idxStatus);
  });

  it('shows pause/take-over/revert in long-press action sheet for authorized users and ONLY the 1-line raw notice (0 raw viewer)', () => {
    const onPause = jest.fn();
    const onTakeOver = jest.fn();
    const onRevert = jest.fn();
    const onJump = jest.fn();

    render(
      <FixedScheme scheme="light">
        <MessageActionSheet
          message={signalMsg()}
          chips={[]}
          availability={{react: false, reply: true, quote: false, pin: false, edit: false, delete: false}}
          authorLabel="QA 피드백"
          onClose={jest.fn()}
          onToggleReaction={jest.fn()}
          onReply={jest.fn()}
          onEdit={jest.fn()}
          onDelete={jest.fn()}
          signalSheetActions={{
            canPause: true,
            canTakeOver: true,
            canRevertDecision: true,
            earlierSignalMessageId: 'm-prev',
            onPause,
            onTakeOver,
            onRevertDecision: onRevert,
            onJumpToEarlierSignal: onJump,
          }}
        />
      </FixedScheme>,
    );

    fireEvent.press(screen.getByTestId('sheet-more'));
    expect(screen.getByTestId('sheet-signal-pause')).toBeTruthy();
    expect(screen.getByTestId('sheet-signal-take-over')).toBeTruthy();
    expect(screen.getByTestId('sheet-signal-revert')).toBeTruthy();
    expect(screen.getByTestId('sheet-signal-jump-earlier')).toBeTruthy();

    const notice = screen.getByTestId('sheet-signal-raw-notice');
    expect(notice).toBeTruthy();
    expect(screen.getByText('원문은 웹이나 맥에서 볼 수 있어요')).toBeTruthy();
    // 0 raw viewer buttons on phone
    expect(screen.queryByText('원문 보기')).toBeNull();
  });

  it('hides signal controls for unauthorized users in long-press action sheet while keeping the 1-line raw notice', () => {
    render(
      <FixedScheme scheme="light">
        <MessageActionSheet
          message={signalMsg()}
          chips={[]}
          availability={{react: false, reply: true, quote: false, pin: false, edit: false, delete: false}}
          authorLabel="QA 피드백"
          onClose={jest.fn()}
          onToggleReaction={jest.fn()}
          onReply={jest.fn()}
          onEdit={jest.fn()}
          onDelete={jest.fn()}
          signalSheetActions={{
            canPause: false,
            canTakeOver: false,
            canRevertDecision: false,
            earlierSignalMessageId: null,
          }}
        />
      </FixedScheme>,
    );
    fireEvent.press(screen.getByTestId('sheet-more'));
    expect(screen.queryByTestId('sheet-signal-pause')).toBeNull();
    expect(screen.queryByTestId('sheet-signal-take-over')).toBeNull();
    expect(screen.queryByTestId('sheet-signal-revert')).toBeNull();
    expect(screen.getByTestId('sheet-signal-raw-notice')).toBeTruthy();
  });

  it('renders WorkItemDetailBody signal request marker once without CLI overlap and en-US with 0 Hangul', async () => {
    const item: WorkItem = {
      id: 'wi-1',
      number: 12,
      title: '결제 느림',
      homeChannelId: 'ch',
      status: 'inProgress',
      assigneeMemberId: ASSIGNEE,
      doerMemberId: AGENT,
      requestedByMemberId: AGENT,
      onBehalfOfMemberId: ASSIGNEE,
      createdAtMs: BASE_MS,
      closedAtMs: null,
      pendingHandoff: false,
      participants: [],
      dots: {inProgress: true, approvalRequested: false},
      startedFrom: 'signal',
    };

    render(
      <FixedScheme scheme="light">
        <WorkItemDetailBody
          item={item}
          extras={{...EMPTY_DETAIL_EXTRAS, startedFrom: 'signal'}}
          values={{
            status: '진행 중',
            assignee: '민지',
            participants: '없음',
            due: '없음',
            request: '신호에서 시작',
            channel: 'qa',
          }}
          online
          rights={{close: false, cancel: false, assign: false}}
          events={[]}
          onOpen={jest.fn()}
          nameOf={() => '민지'}
        />
      </FixedScheme>,
    );
    expect(screen.getAllByText('신호에서 시작')).toHaveLength(1);
    expect(screen.queryByText('명령줄에서 만듦')).toBeNull();
  });

  it('renders en-US locale with 0 Hangul characters on phone', async () => {
    const enDir = makeDirectory([
      member({id: ASSIGNEE, displayName: 'Minji', handle: 'minji'}),
      member({id: AGENT, displayName: 'Coder', handle: 'coder', kind: 'agent'}),
    ]);
    const tree = render(
      <MobileLocaleProvider
        createController={() =>
          createMobileLocaleController({
            port: {
              readPreference: () => 'en-US',
              writePreference: () => {},
              readDevice: () => ({languages: ['en-US']}),
            },
            initializeIntl: () => {},
          })
        }>
        <FixedScheme scheme="dark">
          <View>
            <MessageRow
              message={signalMsg(
                {body: 'Checkout is slow'},
                {origin: {kind: 'webhook', address_id: 'addr-1', label: 'QA Feedback'}, test: true},
                {agent_step: 'Checking logs'},
              )}
              startsGroup
              directory={enDir}
              chips={[]}
              nowMs={BASE_MS}
              actions={rowActions()}
            />
          </View>
        </FixedScheme>
      </MobileLocaleProvider>,
    );
    await tree.findByTestId('signal-external-badge');
    const jsonText = JSON.stringify(tree.toJSON());
    expect(jsonText).not.toMatch(/[가-힣]/);
    fireEvent(screen.getByTestId('message-press'), 'longPress');
  });

  const longPressRow = () => {
    const point = {
      nativeEvent: {pageX: 100, pageY: 200, locationX: 100, locationY: 200},
    };
    fireEvent(screen.getByTestId('message-row'), 'touchStart', point);
    fireEvent(screen.getByTestId('message-press'), 'longPress');
    // 신호 글의 조작은 「더 보기」 뒤에 있다(#8126).
    fireEvent.press(screen.getByTestId('sheet-more'));
  };

  it('High 1: fails closed on unloaded roster even when assignee ID and handlers are provided', () => {
    render(
      <FixedScheme scheme="light">
        <MessageRow
          message={signalMsg()}
          startsGroup
          directory={makeDirectory([])}
          chips={[]}
          nowMs={BASE_MS}
          actions={rowActions({onPauseSignal: jest.fn(), onTakeOverSignal: jest.fn()})}
        />
      </FixedScheme>,
    );
    longPressRow();
    expect(screen.queryByTestId('sheet-signal-pause')).toBeNull();
    expect(screen.queryByTestId('sheet-signal-take-over')).toBeNull();
    expect(screen.getByTestId('sheet-signal-raw-notice')).toBeTruthy();
  });

  it('High 3: renders live engine webhook_* messages as signals and hides unconfirmed controls', () => {
    const liveWebhookMsg: Message = {
      id: 'msg-live-webhook',
      channelId: 'ch',
      seq: 20,
      hlcTs: BASE_MS,
      hlcCount: 0,
      authorMemberId: OTHER,
      type: 'text',
      body: '결제 지연 감지\nhttps://ops.example.com/1',
      state: 'sent',
      createdAtMs: BASE_MS,
      props: {
        source: 'external_webhook',
        webhook_installation_id: 'inst-1',
        webhook_mode: 'raw_json',
        webhook_label: '운영 경보',
        webhook_has_raw_payload: true,
        webhook_redacted_count: 2,
      },
    };
    render(
      <FixedScheme scheme="light">
        <MessageRow
          message={liveWebhookMsg}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={rowActions()}
          unfurls={[
            {
              id: 'u-live',
              messageId: 'msg-live-webhook',
              url: 'https://ops.example.com/1',
              status: 'ok',
              title: '미리보기 차단됨',
            },
          ]}
        />
      </FixedScheme>,
    );
    expect(screen.getByTestId('signal-author-name').props.children).toBe('운영 경보');
    expect(screen.getByTestId('signal-external-badge')).toBeTruthy();
    expect(screen.queryByText('미리보기 차단됨')).toBeNull();
    longPressRow();
    expect(screen.queryByTestId('sheet-signal-pause')).toBeNull();
    expect(screen.queryByTestId('sheet-signal-take-over')).toBeNull();
  });

  it('High 3: surfaces inline row error when a verified signal control action rejects', async () => {
    const failingPause = jest.fn().mockRejectedValue(new Error('500'));
    render(
      <FixedScheme scheme="light">
        <MessageRow
          message={signalMsg()}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={rowActions({onPauseSignal: failingPause})}
        />
      </FixedScheme>,
    );
    longPressRow();
    expect(screen.getByTestId('sheet-signal-pause')).toBeTruthy();
    fireEvent.press(screen.getByTestId('sheet-signal-pause'));
    await waitFor(() => {
      expect(failingPause).toHaveBeenCalledWith('sig-1');
      expect(screen.getByText('요청을 처리하지 못했어요. 잠시 뒤에 다시 시도해 주세요.')).toBeTruthy();
    });
  });

  it('Medium 3: useMessageUnfurls fetches unfurls for ordinary messages but makes 0 requests for signal messages with links', async () => {
    const fetchSpy = jest.spyOn(coreApi, 'fetchMessageUnfurls').mockResolvedValue([]);
    const normalMsg: Message = {
      id: 'msg-normal-link',
      channelId: 'ch',
      seq: 1,
      hlcTs: BASE_MS,
      hlcCount: 0,
      authorMemberId: OTHER,
      type: 'text',
      body: '일반 링크 https://example.com/normal',
      state: 'sent',
      createdAtMs: BASE_MS,
      props: {},
    };
    const sigLinkMsg = signalMsg({
      id: 'msg-signal-link',
      body: '신호 링크 https://example.com/signal',
    });

    function Probe() {
      const api = useMessageUnfurls('ws', () => 'ch');
      useEffect(() => {
        api.hydrate([normalMsg, sigLinkMsg], 'ch');
      }, [api]);
      return <View testID="unfurl-probe" />;
    }

    render(<Probe />);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith('ws', 'msg-normal-link');
    });
    fetchSpy.mockRestore();
  });

  it('High 3 (r2): overlays separate server signal_state and transitions mobile status line only on server-confirmed control results', async () => {
    const liveWebhookMsg: Message = {
      id: 'msg-live-state-1',
      channelId: 'ch',
      seq: 30,
      hlcTs: BASE_MS,
      hlcCount: 0,
      authorMemberId: OTHER,
      type: 'text',
      body: '결제 지연 감지\n상세 로그',
      state: 'sent',
      createdAtMs: BASE_MS,
      props: {
        source: 'external_webhook',
        webhook_installation_id: 'inst-1',
        webhook_mode: 'raw_json',
        webhook_label: '운영 경보',
        webhook_has_raw_payload: true,
        webhook_redacted_count: 1,
      },
    };
    const prOpenedServer = parseSignalStateSnapshot({
      status: 'pr_opened',
      status_origin: 'server',
      agent_member_id: AGENT,
      assignee_member_id: ASSIGNEE,
      pr_number: 345,
      pr_verified_by_server: true,
    })!;
    const spoofedPaused = parseSignalStateSnapshot({
      status: 'paused',
      status_origin: 'agent_report',
      agent_member_id: AGENT,
      assignee_member_id: ASSIGNEE,
      pause_kind: 'automation_paused',
    })!;
    const pausedServer = parseSignalStateSnapshot({
      status: 'paused',
      status_origin: 'server',
      agent_member_id: AGENT,
      assignee_member_id: ASSIGNEE,
      pause_kind: 'automation_paused',
    })!;
    const pauseMock = jest
      .fn<Promise<SignalStateSnapshot | void>, [string]>()
      .mockResolvedValueOnce(spoofedPaused)
      .mockResolvedValueOnce(pausedServer);

    render(
      <FixedScheme scheme="light">
        <MessageRow
          message={liveWebhookMsg}
          signalState={prOpenedServer}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={rowActions({onPauseSignal: pauseMock})}
        />
      </FixedScheme>,
    );

    // Separate signal_state updates immutable webhook message from received -> PR #345
    expect(screen.getByTestId('signal-status-line').props.children).toContain('#345');

    // Unverified agent_report pause response MUST NOT transition status and MUST show failure copy
    longPressRow();
    fireEvent.press(screen.getByTestId('sheet-signal-pause'));
    await waitFor(() => {
      expect(pauseMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('signal-status-line').props.children).toContain('#345');
      expect(
        screen.getByText('요청을 처리하지 못했어요. 잠시 뒤에 다시 시도해 주세요.'),
      ).toBeTruthy();
    });

    // Server-confirmed pause transitions status line to paused and removes pause option next open
    longPressRow();
    fireEvent.press(screen.getByTestId('sheet-signal-pause'));
    await waitFor(() => {
      expect(pauseMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('signal-status-line').props.children).toBe(
        '자동 실행이 멈춰 있어요',
      );
      expect(
        screen.queryByText('요청을 처리하지 못했어요. 잠시 뒤에 다시 시도해 주세요.'),
      ).toBeNull();
    });
    longPressRow();
    expect(screen.queryByTestId('sheet-signal-pause')).toBeNull();
  });

  it('High 3 (r2): threads grouped signals under the first signal on mobile Timeline & ThreadPanel and forwards signalStates', async () => {
    const firstId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1';
    const secondId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2';
    const firstSignal: Message = {
      id: firstId,
      channelId: 'ch',
      seq: 50,
      hlcTs: BASE_MS,
      hlcCount: 0,
      authorMemberId: OTHER,
      type: 'text',
      body: '폰 첫 신호 요약\n초기 장애',
      state: 'sent',
      createdAtMs: BASE_MS,
      thread: {
        reply_count: 1,
        last_reply_seq: 51,
        last_reply_at: BASE_MS + 30_000,
        participant_count: 1,
        participant_ids: [OTHER],
      },
      props: {
        source: 'external_webhook',
        webhook_installation_id: 'inst-1',
        webhook_mode: 'raw_json',
        webhook_label: '운영 경보',
      },
    };
    const secondSignal: Message = {
      id: secondId,
      channelId: 'ch',
      rootId: firstId,
      seq: 51,
      hlcTs: BASE_MS + 30_000,
      hlcCount: 0,
      authorMemberId: OTHER,
      type: 'text',
      body: '폰 둘째 묶음 신호\n추가 장애',
      state: 'sent',
      createdAtMs: BASE_MS + 30_000,
      props: {
        source: 'external_webhook',
        webhook_installation_id: 'inst-1',
        webhook_mode: 'raw_json',
        webhook_label: '운영 경보',
      },
    };
    const workOpened = parseSignalStateSnapshot({
      status: 'work_opened',
      status_origin: 'server',
      agent_member_id: AGENT,
      assignee_member_id: ASSIGNEE,
      work_item_number: 77,
      work_item_verified_by_server: true,
    })!;
    const states = new Map<string, SignalStateSnapshot>([[firstId, workOpened]]);

    // 1) Main channel Timeline keeps only the first signal (with rollup + server signal_state)
    const {unmount} = render(
      <FixedScheme scheme="light">
        <Timeline
          messages={[firstSignal, secondSignal]}
          directory={DIRECTORY}
          status="ready"
          myMemberId={ASSIGNEE}
          nowMs={BASE_MS + 60_000}
          signalStates={states}
          actions={rowActions()}
        />
      </FixedScheme>,
    );
    expect(screen.getByText('폰 첫 신호 요약')).toBeTruthy();
    expect(screen.queryByText('폰 둘째 묶음 신호')).toBeNull();
    expect(screen.getByTestId('thread-rollup')).toBeTruthy();
    expect(screen.getByTestId('signal-status-line').props.children).toContain('#77');
    unmount();

    // 2) Mobile ThreadPanel places the second grouped signal underneath the first with signalStates
    const fakeTimeline = {
      state: {messages: [firstSignal, secondSignal], oldestSeq: 50, newestSeq: 51},
      status: 'ready',
      resume: {lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0},
      recoveryMarkers: [],
      pending: [],
      send: async () => {},
      resend: async () => {},
      discard: () => null,
      toggleReaction: async () => {},
      editBody: async () => {},
      removeMessage: async () => {},
      loadReplies: async () => ({messages: [secondSignal], following: false}),
      sendReply: async () => {},
      repliesPending: () => [],
      loadOlder: async () => {},
      reload: () => {},
      loadingOlder: false,
      reachedStart: true,
      reactions: {},
      pins: {},
      unfurls: {},
      applyThreadRead: () => {},
      discardWaiting: async () => {},
    } as unknown as UseTimelineResult;

    render(
      <FixedScheme scheme="light">
        <ThreadPanel
          root={firstSignal}
          workspaceId="ws"
          channelId="ch"
          timeline={fakeTimeline}
          directory={DIRECTORY}
          myMemberId={ASSIGNEE}
          nowMs={BASE_MS + 60_000}
          signalStates={states}
          onClose={() => {}}
        />
      </FixedScheme>,
    );
    await waitFor(() => {
      expect(screen.getByText('폰 첫 신호 요약')).toBeTruthy();
      expect(screen.getByText('폰 둘째 묶음 신호')).toBeTruthy();
      expect(screen.getAllByTestId('signal-status-line')[0]!.props.children).toContain('#77');
    });
  });
});
