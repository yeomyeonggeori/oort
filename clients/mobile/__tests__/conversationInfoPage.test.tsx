import {
  CHANNEL_LEAVE_KEY,
  DM_CLOSE_KEY,
  channelCopyIdKey,
  channelCopyNameKey,
} from '@momo/core/features/channels/model';
import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {copyLinkActionKey} from '@momo/core/features/timeline/copyLabels';
import type {StatusDot as PeerStatus} from '@momo/core/features/presence/statusDot';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import React from 'react';
import {Animated, Dimensions, Image, StyleSheet} from 'react-native';

import {HEADER_PARTS} from '../src/design/headerParts';
import {CONV_ICONS} from '../src/design/icons';
import {EASE_OUT, LAYER_POP_MS, LAYER_PUSH_MS} from '../src/design/motion';
import {FixedScheme} from '../src/design/theme';
import {TOUCH_TARGET} from '../src/design/tokens';
import {
  ConversationInfoPage,
  type ConversationInfoPageProps,
} from '../src/features/conversation/ConversationInfoPage';
import type {DmAgentCalls, DmCallOutcome} from '../src/features/conversation/useDmAgents';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {
  CONVERSATION_INFO_ACTION_KEYS,
  conversationInfoActionItems as base_conversationInfoActionItems,
} from '../src/features/conversation/conversationMenu';
import {faceSquareRingRadius} from '../src/features/profile/ProfileFace';
import type {ChannelRowTarget} from '../src/features/sidebar/channelRowActions';
import {finger, pane} from './fixtures/finger';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';
// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 같은 문장을 그대로 단정한다.
const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const conversationInfoActionItems = (target: Parameters<typeof base_conversationInfoActionItems>[0], copied?: Parameters<typeof base_conversationInfoActionItems>[1], f: typeof koFormat = koFormat) => base_conversationInfoActionItems(target, copied, f);

/**
 * 확인 단계의 위험 단추는 서고 나서 `CONFIRM_ARM_MS` 동안 눌림을 받지 않는다(#5818 검수 High): 사람이 읽고 누르는 것처럼
 * 그 시간이 지난 뒤에 누른다. 가짜 시계가 켜져 있으면 시계를 옮기고, 아니면 실제로 기다린다.
 */
async function armedPress(testID: string, options?: Parameters<typeof screen.getByTestId>[1]) {
  const faked = typeof (setTimeout as unknown as {clock?: unknown}).clock !== 'undefined';
  if (faked) {
    act(() => {
      jest.advanceTimersByTime(CONFIRM_ARM_MS + 40);
    });
  } else {
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 40));
    });
  }
  fireEvent.press(screen.getByTestId(testID, options));
}

// =============================================================================
// 대화·채널 정보 페이지 (#4319, owner 10-27 — 머리 가운데 이름·상태 알약이 여는 곳).
//
// 이 파일은 페이지 **하나**를 props 로 잰다(화면·서버·훅은 없다): 바깥틀(‹ 머리·층·닫는 길 셋), 히어로(사람·사진·에이전트·채널), 행(코어 표의 답을 그대로
// 그리는가), 나가기 확인 단계. 셸 안에서 끝까지(알약·⋮ → 페이지 → 서버 → 걷힘)는 `conversationMenuSheet.test.tsx` 가 잰다.
//
// 인물은 모두 가상이다(이도현·박서연·최민수, 에이전트 달무리 도우미, 회사 달무리 스튜디오).
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BASE_MS = 1_700_000_000_000;
/** 1×1 PNG — `data:` 주소라 서버 주소·받기 없이 `Avatar` 가 이미지로 싣는다. */
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const flatten = (style: unknown) => StyleSheet.flatten(style as never) as Record<string, unknown>;
const HIDDEN = {includeHiddenElements: true} as const;

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'human',
    status: 'active',
    displayName: '최민수',
    handle: 'minsu',
    role: 'member',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const SELF_MEMBER = member({id: SELF, displayName: '이도현', handle: 'dohyun', role: 'owner'});
const HUMAN = member({id: OTHER, displayName: '박서연', handle: 'seoyeon'});
const AGENT_MEMBER = member({
  id: AGENT,
  kind: 'agent',
  displayName: '달무리 도우미',
  handle: 'dalmuri-helper',
  ownerHumanId: SELF,
});
const DIRECTORY = makeDirectory([SELF_MEMBER, HUMAN, AGENT_MEMBER]);

const channelTarget = (over: Partial<ChannelRowTarget> = {}): ChannelRowTarget => ({
  channel: {id: 'ch-general', kind: 'public', topic: ''},
  title: 'general',
  muted: false,
  selfRole: 'admin',
  readState: null,
  ...over,
});
const dmTarget = (over: Partial<ChannelRowTarget> = {}): ChannelRowTarget =>
  channelTarget({
    channel: {id: 'ch-dm', kind: 'dm', topic: ''},
    title: '박서연',
    selfRole: 'member',
    closeOffered: true,
    ...over,
  });

function pageProps(over: Partial<ConversationInfoPageProps> = {}): ConversationInfoPageProps {
  return {
    kind: 'dm',
    title: '박서연',
    directory: DIRECTORY,
    items: conversationInfoActionItems(dmTarget()),
    confirmingLeave: false,
    isPending: () => false,
    error: null,
    leave: {pending: false, error: null},
    onRun: jest.fn(),
    onConfirmLeave: jest.fn(),
    onCancelLeave: jest.fn(),
    onClose: jest.fn(),
    peer: HUMAN,
    status: null,
    nowMs: BASE_MS,
    ...over,
  };
}

/** 한 시험 안에서 다시 세우면 앞의 것을 **내리고** 세운다 — `cleanup()` 뒤에 `render()` 를 부르면 RNTL 이 새 렌더러를 곧바로 내린다. */
let mounted: ReturnType<typeof render> | null = null;
function renderPage(over: Partial<ConversationInfoPageProps> = {}): ConversationInfoPageProps {
  const props = pageProps(over);
  mounted?.unmount();
  mounted = render(
    <FixedScheme scheme="light">
      <ConversationInfoPage {...props} />
    </FixedScheme>,
  );
  return props;
}

afterEach(() => {
  cleanup();
  mounted = null;
  releaseReduceMotion();
});

/** 부르는 손(`useDmAgentCalls`). 부를 수 있는 에이전트 하나가 기본이다. */
const agentCalls = (over: Partial<DmAgentCalls> = {}): DmAgentCalls => ({
  picks: [{member: AGENT_MEMBER, handle: null, state: 'open'}],
  pendingId: null,
  error: null,
  clearError: jest.fn(),
  call: jest.fn(),
  ...over,
});

/** 슬라이드 없이 바로 걷혀 ‹·escape 가 동기 단정이 된다. */
function motionOff() {
  beforeEach(async () => {
    await setReduceMotion(true);
  });
}

/** 정보 페이지의 큰 얼굴(시안 가 `.hero`). */
const INFO_FACE = 92;

/** 「더 보기」 메뉴를 연다 — 복사 셋과 떠나는 행동이 그 안에 있다(#8126). */
const openMore = () => fireEvent.press(screen.getByTestId('conversation-info-more'));

/** 페이지와 「더 보기」가 **그린 순서대로**의 행 이름(`conversation-info-` 뒤). */
const rowKeys = () =>
  screen
    .queryAllByTestId(/^conversation-info-(mute-toggle|copy-name|copy-link|copy-id|close-dm|leave|agent-open|owner)$/)
    .map(node => String(node.props.testID).replace('conversation-info-', ''));

// ---- 1. 바깥틀 ---------------------------------------------------------------

describe('정보 페이지 — 바깥틀: ‹ 머리 · 층 · 닫는 길 셋 (#4319)', () => {
  motionOff();

  it('머리는 ‹ 뒤로(「대화로 돌아가기」)이고 X 가 없다 — 대화 위에 쌓인 안쪽 장이다. 이 화면의 제목은 큰 이름이다', () => {
    renderPage();
    expect(screen.getByTestId('conversation-info-name').props.accessibilityRole).toBe('header');
    // 내려 읽을 때 머리에 서는 작은 이름은 눈으로만 보는 것이다 — 같은 이름을 두 번 읽지 않는다.
    expect(screen.queryByTestId('conversation-info-bar-name')).toBeNull();
    expect(within(screen.getByTestId('conversation-info-bar-name', HIDDEN)).getByText('박서연', HIDDEN)).toBeTruthy();
    const back = screen.getByTestId('conversation-info-back');
    expect(back.props.accessibilityLabel).toBe('대화로 돌아가기');
    expect(back.props.accessibilityRole).toBe('button');
    // 대화에서 열리므로 뒤로 원이 대화 머리와 같은 크기다(#8126).
    expect(StyleSheet.flatten(back.props.style)).toMatchObject({width: HEADER_PARTS.circle, height: HEADER_PARTS.circle});
    // X(닫기)는 이 머리에 없다 — 한 머리에 나가는 문이 둘이면 어느 것이 어디로 가는지 모른다. 머리의 단추는 ‹ 하나다.
    const headerButtons = within(screen.getByTestId('conversation-info-header')).getAllByRole('button');
    expect(headerButtons.map(node => node.props.accessibilityLabel)).toEqual(['대화로 돌아가기']);
    renderPage({kind: 'public', title: 'general', items: conversationInfoActionItems(channelTarget()), peer: null});
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('general');
    expect(screen.getByTestId('conversation-info-name').props.accessibilityRole).toBe('header');
  });

  it('층이다 — 밑의 대화를 VoiceOver 가 못 읽게 모달 경계이고, 대화를 덮는 한 겹이다', () => {
    renderPage();
    const layer = screen.getByTestId('conversation-info-pane');
    expect(layer.props.accessibilityViewIsModal).toBe(true);
    const frame = flatten(layer.props.style);
    expect([frame.position, frame.top, frame.left, frame.right, frame.bottom]).toEqual(['absolute', 0, 0, 0, 0]);
  });

  it('‹ 를 누르면 한 번 걷힌다', () => {
    const props = renderPage();
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('VoiceOver 두 손가락 문지르기(escape)도 한 번 걷는다', () => {
    const props = renderPage();
    act(() => {
      screen.getByTestId('conversation-info-page').props.onAccessibilityEscape();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('왼쪽 가장자리에서 오른쪽으로 밀면 걷힌다', async () => {
    const props = renderPage();
    const touch = finger(pane('conversation-info-pane'));
    touch.down(6, 400);
    touch.move(200, 400);
    touch.move(500, 400);
    touch.up();
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  });

  it('화면 한가운데에서 시작한 밀기는 걷지 않는다 — 가장자리에서만', () => {
    const props = renderPage();
    const touch = finger(pane('conversation-info-pane'));
    touch.down(200, 400);
    touch.move(300, 400);
    touch.move(500, 400);
    touch.up();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

// ---- 2. 히어로 -----------------------------------------------------------------

describe('정보 페이지 — 히어로 (#4319)', () => {
  motionOff();

  describe('DM — 사람', () => {
    it('큰 얼굴 · 이름 · 「@핸들 · 역할」', () => {
      renderPage();
      expect(within(screen.getByTestId('conversation-info-face')).getByTestId('avatar-human', HIDDEN)).toBeTruthy();
      expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('박서연');
      expect(screen.getByTestId('conversation-info-handle')).toHaveTextContent('@seoyeon');
      expect(screen.getByTestId('conversation-info-role')).toHaveTextContent('멤버');
    });

    it('상태 칩은 코어 판정의 낱말을 **전문 그대로** 말한다 — 머리 알약에는 줄어 서는 것이 여기서는 다 선다', () => {
      const status: PeerStatus = {tone: 'muted', label: '조용함 · 마지막 응답 5분 전'};
      renderPage({peer: AGENT_MEMBER, status, title: '달무리 도우미'});
      expect(screen.getByTestId('conversation-info-status')).toHaveTextContent('조용함 · 마지막 응답 5분 전');
      expect(screen.getByTestId('conversation-info-status').props.accessibilityLabel).toBe(
        '상태: 조용함 · 마지막 응답 5분 전',
      );
      expect(screen.getByTestId('conversation-info-status-dot', HIDDEN)).toBeTruthy();
    });

    it('상태를 모르면 칩이 없다 — 모르는 것을 짓지 않는다', () => {
      renderPage({status: null});
      expect(screen.queryByTestId('conversation-info-status')).toBeNull();
    });

    it('활성이 아닌 멤버는 멤버십 낱말이 먼저 말한다(「초대됨」) — 점은 없다', () => {
      renderPage({peer: member({...HUMAN, status: 'invited'}), status: {tone: 'ok', label: '응답함'}});
      expect(screen.getByTestId('conversation-info-status')).toHaveTextContent('초대됨');
      expect(screen.queryByTestId('conversation-info-status-dot', HIDDEN)).toBeNull();
    });

    it('한 줄 상태는 만료 전에만 선다', () => {
      const withStatus = member({
        ...HUMAN,
        statusEmoji: '📅',
        statusText: '회의 중',
        statusExpiresAtMs: BASE_MS + 60_000,
      });
      renderPage({peer: withStatus});
      expect(screen.getByTestId('conversation-info-status-text')).toHaveTextContent('📅 회의 중');
      renderPage({peer: member({...withStatus, statusExpiresAtMs: BASE_MS - 1})});
      expect(screen.queryByTestId('conversation-info-status-text')).toBeNull();
    });
  });

  describe('큰 얼굴 — 사진이 있을 때만 눌려 크게 본다', () => {
    const withPhoto = (over: Partial<RosterMember> = {}) =>
      makeDirectory([SELF_MEMBER, member({...HUMAN, avatarUrl: PHOTO, ...over}), AGENT_MEMBER]);

    it('사진이 있으면 단추다 — 누르면 사진 주소와 이름을 대화 화면에 건넨다(뷰어는 대화 화면이 연다)', () => {
      const onEnlargeAvatar = jest.fn();
      renderPage({directory: withPhoto(), peer: member({...HUMAN, avatarUrl: PHOTO}), onEnlargeAvatar});
      const face = screen.getByTestId('conversation-info-face');
      expect(face.props.accessibilityRole).toBe('button');
      expect(face.props.accessibilityLabel).toBe('박서연 프로필 사진 크게 보기');
      fireEvent.press(face);
      expect(onEnlargeAvatar).toHaveBeenCalledTimes(1);
      expect(onEnlargeAvatar).toHaveBeenCalledWith({uri: PHOTO, label: '박서연 프로필 사진'});
    });

    it('이니셜 얼굴은 단추가 아니다 — 눌러도 아무 일이 없다(눌리는 척하는 얼굴은 없다)', () => {
      const onEnlargeAvatar = jest.fn();
      renderPage({onEnlargeAvatar});
      const face = screen.getByTestId('conversation-info-face');
      expect(face.props.accessibilityRole).toBeUndefined();
      fireEvent.press(face);
      expect(onEnlargeAvatar).not.toHaveBeenCalled();
    });

    it('크게 볼 곳을 모르면(`onEnlargeAvatar` 없음) 사진이 있어도 단추가 아니다', () => {
      renderPage({directory: withPhoto(), peer: member({...HUMAN, avatarUrl: PHOTO})});
      expect(screen.getByTestId('conversation-info-face').props.accessibilityRole).toBeUndefined();
    });
  });

  describe('DM — 에이전트', () => {
    const agentPage = (over: Partial<ConversationInfoPageProps> = {}) =>
      renderPage({peer: AGENT_MEMBER, title: '달무리 도우미', onOpenAgent: jest.fn(), ...over});

    it('얼굴은 둥근 사각이다(사람은 원) — 설정 페이지의 큰 얼굴과 같은 링', () => {
      agentPage();
      expect(within(screen.getByTestId('conversation-info-face')).getByTestId('avatar-agent', HIDDEN)).toBeTruthy();
      expect(flatten(screen.getByTestId('conversation-info-face').props.style).borderRadius).toBe(
        faceSquareRingRadius(INFO_FACE),
      );
      renderPage();
      expect(flatten(screen.getByTestId('conversation-info-face').props.style).borderRadius).not.toBe(
        faceSquareRingRadius(INFO_FACE),
      );
    });

    it('「○○님이 관리」 줄과 「에이전트 정보 ›」 행이 선다 — 행을 누르면 상세 화면을 한 번 연다', () => {
      const props = agentPage();
      expect(screen.getByTestId('conversation-info-owner')).toHaveTextContent('이도현 님이 관리');
      expect(rowKeys()).toEqual(['mute-toggle', 'owner', 'agent-open']);
      fireEvent.press(screen.getByTestId('conversation-info-agent-open'));
      expect(props.onOpenAgent).toHaveBeenCalledTimes(1);
    });

    it('상세 화면으로 가는 문(`onOpenAgent`)이 없으면 행이 서지 않는다 — 눌러도 아무 일 없는 행은 없다', () => {
      agentPage({onOpenAgent: undefined});
      expect(screen.queryByTestId('conversation-info-agent-open')).toBeNull();
      expect(screen.getByTestId('conversation-info-owner')).toBeTruthy();
    });

    it('내 개인 에이전트면 관리자 대신 나만 부를 수 있다고 말한다 (#8124)', () => {
      agentPage({peerOnlyMine: true});
      expect(screen.getByTestId('conversation-info-owner')).toHaveTextContent('나만 부를 수 있어요.');
    });

    it('팀이 함께 쓰는 코메토에는 주인 줄이 없다. 모른다고도 하지 않는다 (#8092)', () => {
      agentPage({peer: member({...AGENT_MEMBER, defaultIdentity: true})});
      expect(screen.queryByTestId('conversation-info-owner')).toBeNull();
      expect(screen.getByTestId('conversation-info-agent-open')).toBeTruthy();
    });

    it('관리자를 모르면 그렇게 말한다 — 이름을 짓지 않는다', () => {
      agentPage({peer: member({...AGENT_MEMBER, ownerHumanId: undefined})});
      expect(screen.getByTestId('conversation-info-owner')).toHaveTextContent('관리자 정보 없음');
    });

    it('사람 DM 에는 에이전트의 줄이 없다', () => {
      renderPage({onOpenAgent: jest.fn()});
      expect(screen.queryByTestId('conversation-info-owner')).toBeNull();
      expect(screen.queryByTestId('conversation-info-agent-open')).toBeNull();
    });
  });

  describe('채널', () => {
    const channelPage = (over: Partial<ConversationInfoPageProps> = {}) =>
      renderPage({
        kind: 'public',
        title: 'agent-lab',
        peer: null,
        items: conversationInfoActionItems(channelTarget()),
        subtitle: '6명 · 달무리 도우미 참여 중',
        ...over,
      });

    it('큰 `#` 얼굴 · 이름 · 긴 부제(「6명 · 달무리 도우미 참여 중」) — 머리 알약이 줄여 낸 문장이 여기서 다 선다', () => {
      channelPage();
      expect(within(screen.getByTestId('conversation-info-face')).getByText('#', HIDDEN)).toBeTruthy();
      expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('agent-lab');
      expect(screen.getByTestId('conversation-info-subtitle')).toHaveTextContent('6명 · 달무리 도우미 참여 중');
      // 공개 채널에는 자물쇠가 없다.
      expect(screen.queryByTestId('conversation-info-lock', HIDDEN)).toBeNull();
    });

    it('비공개 채널은 자물쇠 배지가 앉고 얼굴이 「비공개 채널」이라 읽힌다', () => {
      channelPage({kind: 'private'});
      expect(screen.getByTestId('conversation-info-lock', HIDDEN)).toBeTruthy();
      expect(screen.getByTestId('conversation-info-face').props.accessibilityLabel).toBe('비공개 채널');
    });

    it('주제가 있으면 한 문단으로 서고, 없으면 줄이 없다', () => {
      channelPage({topic: '다음 배포 일정과 장애 대응을 이야기해요.'});
      expect(screen.getByTestId('conversation-info-topic')).toHaveTextContent('다음 배포 일정과 장애 대응을 이야기해요.');
      expect(screen.getByTestId('conversation-info-topic').props.lineBreakStrategyIOS).toBe('hangul-word');
      channelPage({topic: ''});
      expect(screen.queryByTestId('conversation-info-topic')).toBeNull();
      channelPage({topic: undefined});
      expect(screen.queryByTestId('conversation-info-topic')).toBeNull();
    });

    it('부제를 모르면(멤버 목록이 안 왔다) 줄이 없다', () => {
      channelPage({subtitle: undefined});
      expect(screen.queryByTestId('conversation-info-subtitle')).toBeNull();
    });
  });
});

// ---- 3. 행: 코어 표의 답을 그대로 그린다 --------------------------------------------

describe('정보 페이지 — 행은 코어 표의 답이다 (#4319)', () => {
  motionOff();

  it('DM(닫기를 내밂): 알림은 빠른 동작, 「더 보기」에 복사 셋 → 목록에서 숨기기, 낱말은 코어 것이다', () => {
    renderPage();
    expect(rowKeys()).toEqual(['mute-toggle']);
    openMore();
    expect(rowKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id', 'close-dm']);
    expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(false)));
    expect(screen.getByTestId('conversation-info-copy-link')).toHaveTextContent(koFormat(copyLinkActionKey(false)));
    expect(screen.getByTestId('conversation-info-copy-id')).toHaveTextContent(koFormat(channelCopyIdKey(false)));
    expect(screen.getByTestId('conversation-info-close-dm')).toHaveTextContent(koFormat(DM_CLOSE_KEY));
  });

  it('DM: 닫기를 내밀지 않으면(`closeOffered` 거짓) 「목록에서 숨기기」가 없다 — 나머지는 그대로다', () => {
    renderPage({items: conversationInfoActionItems(dmTarget({closeOffered: false}))});
    openMore();
    expect(rowKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id']);
  });

  it('알림은 스위치다 — 이름은 늘 「알림」이고 켜짐 · 꺼짐은 상태가, 눈에는 종과 「꺼짐」이 말한다', () => {
    for (const muted of [false, true]) {
      renderPage({items: conversationInfoActionItems(dmTarget({muted}))});
      const toggle = screen.getByTestId('conversation-info-mute-toggle');
      expect(toggle.props.accessibilityRole).toBe('switch');
      expect(toggle.props.accessibilityLabel).toBe('알림');
      expect(toggle.props.accessibilityState).toMatchObject({checked: !muted});
      expect(toggle).toHaveTextContent(muted ? '꺼짐' : '알림');
      expect(within(toggle).UNSAFE_queryAllByType(Image).map(node => node.props.source)).toEqual([
        muted ? CONV_ICONS.bellOff : CONV_ICONS.bell,
      ]);
    }
  });

  it('채널: 소유자·관리자에게는 「채널 나가기」가 선다 — 위험색이고 DM 의 「목록에서 숨기기」는 없다', () => {
    renderPage({kind: 'public', title: 'general', peer: null, items: conversationInfoActionItems(channelTarget())});
    openMore();
    expect(rowKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id', 'leave']);
    const leave = screen.getByTestId('conversation-info-leave');
    expect(leave).toHaveTextContent(koFormat(CHANNEL_LEAVE_KEY));
    const color = (id: string) =>
      flatten(within(screen.getByTestId(id)).getAllByText(/\S/)[0].props.style).color;
    expect(color('conversation-info-leave')).not.toBe(color('conversation-info-copy-name'));
  });

  it('채널: 일반 멤버·손님에게도 「채널 나가기」가 선다(`canLeaveChannel`) — 본인 나가기 길은 역할을 보지 않는다 (#5778)', () => {
    for (const selfRole of ['member', 'guest'] as const) {
      renderPage({
        kind: 'public',
        title: 'general',
        peer: null,
        items: conversationInfoActionItems(channelTarget({selfRole})),
      });
      openMore();
      expect([selfRole, rowKeys()]).toEqual([selfRole, ['mute-toggle', 'copy-name', 'copy-link', 'copy-id', 'leave']]);
    }
  });

  it('별표·섹션 이동은 없다 — 폰에 그 손이 없다(죽은 항목 금지). 열쇠도 낱말도', () => {
    renderPage({kind: 'public', title: 'general', peer: null, items: conversationInfoActionItems(channelTarget())});
    expect(screen.queryByText(/별표|섹션/)).toBeNull();
    expect(screen.queryByTestId('conversation-info-star')).toBeNull();
    expect(screen.queryByTestId('conversation-info-move-to-section')).toBeNull();
    // 코어 표가 입력에서 이미 막는다 — 읽음·별표·섹션은 이 페이지의 열쇠가 아니다. 열쇠 집합은 **적어 둔 목록**과 견준다(자기가 거른 집합에 자기가 들었는지
    // 묻는 단정은 실패할 수 없다).
    const keys = conversationInfoActionItems(channelTarget()).map(item => item.key);
    expect([...keys].sort()).toEqual(['copy-id', 'copy-link', 'copy-name', 'leave', 'mute']);
    expect([...CONVERSATION_INFO_ACTION_KEYS].sort()).toEqual([
      'close-dm',
      'copy-id',
      'copy-link',
      'copy-name',
      'leave',
      'leave-dm',
      'mute',
    ]);
    // 코어 표에 별표·섹션 이동이 **있어도** 폰이 손이 없다고 입력으로 막은 답이다 — 풀면 열쇠가 늘어난다.
    expect(keys).not.toContain('star');
    expect(keys).not.toContain('move-to-section');
  });

  it('읽음 투영이 있는 대화에도 「읽지 않음으로 표시」·「읽음 처리」는 이 페이지의 행이 아니다 — 지금 읽고 있는 대화에 건네는 말이 아니다', () => {
    const caughtUp = {
      channelId: 'ch-general',
      lastReadSeq: 9,
      latestSeq: 9,
      unreadCount: 0,
      mentionCount: 0,
      markedUnreadBeforeSeq: null,
    } as ChannelRowTarget['readState'];
    const unread = {...caughtUp, lastReadSeq: 4, unreadCount: 5} as ChannelRowTarget['readState'];
    for (const readState of [caughtUp, unread]) {
      const keys = conversationInfoActionItems(channelTarget({readState})).map(item => item.key);
      expect([...keys].sort()).toEqual(['copy-id', 'copy-link', 'copy-name', 'leave', 'mute']);
    }
  });

  it('행을 누르면 그 열쇠로 실행을 부탁한다 — 페이지는 닫히지 않는다(닫는 길이 없다)', () => {
    const props = renderPage();
    const pressed: ChannelActionKey[] = [];
    (props.onRun as jest.Mock).mockImplementation((key: ChannelActionKey) => pressed.push(key));
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    openMore();
    for (const key of ['copy-name', 'copy-link', 'copy-id', 'close-dm']) {
      fireEvent.press(screen.getByTestId(`conversation-info-${key}`));
    }
    expect(pressed).toEqual(['mute', 'copy-name', 'copy-link', 'copy-id', 'close-dm']);
    expect(props.onClose).not.toHaveBeenCalled();
    // 메뉴는 남아 영수증 · 확인 · 실패를 스스로 말한다(#8126).
    expect(screen.getByTestId('conversation-info-more-sheet')).toBeTruthy();
  });

  it('왕복 중에도 현재 알림 상태를 유지하고 busy 를 말한다 — 잠그거나 흐리게 하지 않는다', () => {
    renderPage({isPending: key => key === 'mute'});
    const mute = screen.getByTestId('conversation-info-mute-toggle');
    expect(mute.props.accessibilityState).toMatchObject({checked: true});
    expect(mute.props.accessibilityState).toMatchObject({busy: true, disabled: false});
    openMore();
    expect(screen.getByTestId('conversation-info-close-dm').props.accessibilityState?.busy ?? false).toBe(false);
  });

  it('복사 영수증은 코어의 「복사됨」 낱말이고 그 줄만 바뀐다 — 페이지는 그대로다', () => {
    const props = renderPage({items: conversationInfoActionItems(dmTarget(), {name: true, link: false, id: false})});
    openMore();
    expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(true)));
    expect(screen.getByTestId('conversation-info-copy-link')).toHaveTextContent(koFormat(copyLinkActionKey(false)));
    expect(screen.getByTestId('conversation-info-copy-id')).toHaveTextContent(koFormat(channelCopyIdKey(false)));
    expect(koFormat(channelCopyNameKey(true))).not.toBe(koFormat(channelCopyNameKey(false)));
    expect(screen.getByTestId('conversation-info-name')).toBeTruthy();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('실패는 페이지 안에서 alert 문장으로 말한다 — 토스트가 아니고, 없으면 줄도 없다', () => {
    renderPage({error: '알림을 바꾸지 못했어요. 다시 시도해 주세요.'});
    const error = screen.getByTestId('conversation-info-error');
    expect(error).toHaveTextContent(/알림을 바꾸지 못했어요/);
    expect(error.props.accessibilityRole).toBe('alert');
    renderPage({error: null});
    expect(screen.queryByTestId('conversation-info-error')).toBeNull();
  });

  it('페이지의 카드도 「더 보기」의 줄도 모두 앞 아이콘을 갖는다 (#8126)', () => {
    renderPage({
      peer: AGENT_MEMBER,
      title: '달무리 도우미',
      onOpenAgent: jest.fn(),
      pins: {count: 3, onOpen: jest.fn()},
    });
    for (const key of ['owner', 'agent-open', 'pins']) {
      expect([key, screen.queryByTestId(`conversation-info-${key}-lead`) !== null]).toEqual([key, true]);
    }
    openMore();
    for (const key of ['copy-name', 'copy-link', 'copy-id', 'close-dm']) {
      const glyphs = within(screen.getByTestId(`conversation-info-${key}`)).UNSAFE_queryAllByType(Image);
      expect([key, glyphs.length]).toEqual([key, 1]);
    }
  });

  it('빠른 동작과 행은 엄지에 닿는다(44 이상) — 이름은 어절 단위로 줄바꿈하고 잘리지 않는다', () => {
    renderPage({onOpenSearch: jest.fn()});
    openMore();
    for (const key of rowKeys().filter(name => name !== 'mute-toggle')) {
      const row = screen.getByTestId(`conversation-info-${key}`);
      expect([key, Number(flatten(row.props.style).minHeight) >= TOUCH_TARGET]).toEqual([key, true]);
      const title = within(row).getAllByText(/\S/)[0];
      expect([key, title.props.numberOfLines]).toEqual([key, undefined]);
      expect([key, title.props.lineBreakStrategyIOS]).toEqual([key, 'hangul-word']);
    }
    for (const key of ['search', 'mute-toggle', 'more']) {
      const action = screen.getByTestId(`conversation-info-${key}`, HIDDEN);
      expect([key, Number(flatten(action.props.style).minWidth) >= TOUCH_TARGET]).toEqual([key, true]);
      expect([key, within(action).getByText(/\S/, HIDDEN).props.numberOfLines]).toEqual([key, undefined]);
    }
  });

  it('길이 없는 동작은 서지 않는다 — 검색 · 고정한 메시지 · 에이전트 추가는 줄 때만, 허들은 통화 부품이 있을 때만', () => {
    renderPage({huddle: {channelId: 'ch-dm', selfMemberId: SELF}});
    for (const key of ['huddle', 'search', 'pins', 'add-agent', 'media']) {
      expect([key, screen.queryByTestId(`conversation-info-${key}`)]).toEqual([key, null]);
    }
    const onOpenSearch = jest.fn();
    const onOpenPins = jest.fn();
    renderPage({
      onOpenSearch,
      pins: {count: 3, onOpen: onOpenPins},
      // 이미 다 들어와 있다.
      dmAgentAdd: {calls: agentCalls({picks: [{member: AGENT_MEMBER, handle: null, state: 'here'}]}), onWritten: jest.fn()},
    });
    // 부를 수 있는 에이전트가 없으면 눌러도 할 일이 없는 줄을 세우지 않는다.
    expect(screen.queryByTestId('conversation-info-add-agent')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-info-search'));
    fireEvent.press(screen.getByTestId('conversation-info-pins'));
    expect([onOpenSearch.mock.calls.length, onOpenPins.mock.calls.length]).toEqual([1, 1]);
    expect(screen.getByTestId('conversation-info-pins').props.accessibilityLabel).toBe('고정한 메시지, 3');
    // 개수를 아직 모르면 세지 않는다.
    renderPage({pins: {count: null, onOpen: jest.fn()}});
    expect(screen.getByTestId('conversation-info-pins').props.accessibilityLabel).toBe('고정한 메시지');
  });

  it('에이전트 추가: 고르면 바로 부르고 시트에 남는다. 글 없이 부르는 길이 없는 서버에서만 시트가 내려가 입력칸으로 돌아간다', async () => {
    const onWritten = jest.fn();
    const call = jest.fn<Promise<DmCallOutcome>, [RosterMember]>().mockResolvedValueOnce('waiting').mockResolvedValue('written');
    renderPage({dmAgentAdd: {calls: agentCalls({call}), onWritten}});
    fireEvent.press(screen.getByTestId('conversation-info-add-agent'));
    expect(screen.getByTestId(`agent-pick-${AGENT_MEMBER.handle}`).props.accessibilityLabel).toBe('달무리 도우미 부르기');
    await act(async () => fireEvent.press(screen.getByTestId(`agent-pick-${AGENT_MEMBER.handle}`)));
    expect(call).toHaveBeenCalledWith(AGENT_MEMBER);
    expect(screen.getByTestId('dm-agent-add-sheet')).toBeTruthy();
    expect(onWritten).not.toHaveBeenCalled();
    await act(async () => fireEvent.press(screen.getByTestId(`agent-pick-${AGENT_MEMBER.handle}`)));
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('dm-agent-add-sheet')).toBeNull();

    // 부르지 못한 까닭은 목록 위에 남는다. 기다리는 에이전트는 다시 부르지 못한다.
    renderPage({dmAgentAdd: {calls: agentCalls({error: '쓰던 글이 있어요.', picks: [{member: AGENT_MEMBER, handle: null, state: 'waiting'}]}), onWritten}});
    fireEvent.press(screen.getByTestId('conversation-info-add-agent'));
    expect(screen.getByTestId('dm-agent-add-error')).toHaveTextContent('쓰던 글이 있어요.');
    expect(screen.queryByTestId(`agent-pick-${AGENT_MEMBER.handle}`)).toBeNull();
    expect(screen.getByTestId(`agent-pick-${AGENT_MEMBER.handle}-waiting`).props.accessibilityLabel).toBe('달무리 도우미, 승인 기다리는 중');
  });

  it('에이전트가 함께 있는 대화: 사람의 얼굴 · 이름 뒤에 대표 얼굴과 수가 서고, 내보내기는 한 번 묻는다 (#8126)', async () => {
    const onRemoveDmAgent = jest.fn<Promise<void>, [string]>().mockRejectedValueOnce(new Error('no')).mockResolvedValue(undefined);
    renderPage({
      title: '박서연',
      agents: {agents: [AGENT_MEMBER], spoken: '박서연, 달무리 도우미 함께'},
      dmAgents: [AGENT_MEMBER],
      onRemoveDmAgent,
    });
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('박서연');
    expect(screen.getByTestId('conversation-info-name').props.accessibilityLabel).toBe('박서연, 달무리 도우미 함께');
    expect(screen.getAllByTestId('dm-agent-count', HIDDEN)[0]).toHaveTextContent('1');

    fireEvent.press(screen.getByTestId('dm-agent-remove'));
    expect(onRemoveDmAgent).not.toHaveBeenCalled();
    expect(screen.getByTestId('dm-agent-remove-ask-headline')).toHaveTextContent('달무리 도우미를 내보낼까요?');
    fireEvent.press(screen.getByTestId('dm-agent-remove-cancel'));
    expect(screen.getByTestId('dm-agent-remove')).toBeTruthy();

    fireEvent.press(screen.getByTestId('dm-agent-remove'));
    await armedPress('dm-agent-remove-confirm');
    expect(await screen.findByTestId('dm-agent-remove-error')).toHaveTextContent(/내보내지 못했어요/);
    await act(async () => fireEvent.press(screen.getByTestId('dm-agent-remove-confirm')));
    expect(onRemoveDmAgent.mock.calls).toEqual([[AGENT], [AGENT]]);
    expect(screen.queryByTestId('dm-agent-remove-confirm')).toBeNull();
  });
});

// ---- 4. 채널 나가기의 확인 단계 --------------------------------------------------------

describe('정보 페이지 — 내 비서의 프로필 고치기 (확정 시안 3 A)', () => {
  motionOff();
  const bot = (over: Partial<RosterMember> = {}) => ({...AGENT_MEMBER, tagline: '송장과 재고를 맞춰 봐요', ...over});
  const open = (peer: RosterMember, viewer: RosterMember = member({id: SELF, displayName: '이도현', role: 'member'})) =>
    renderPage({peer, title: peer.displayName, directory: makeDirectory([viewer, peer]), editor: {workspaceId: 'ws', memberId: SELF}, onOpenAgent: jest.fn()});

  it('내 에이전트면 한 줄 소개가 서고, 관리하는 사람과 에이전트 정보 사이에서 연다', () => {
    open(bot());
    expect(screen.getByTestId('conversation-info-tagline')).toHaveTextContent('송장과 재고를 맞춰 봐요');
    const doors = screen.getAllByTestId(/^conversation-info-(owner|edit|agent-open)$/).map(node => node.props.testID);
    expect(doors).toEqual(['conversation-info-owner', 'conversation-info-edit', 'conversation-info-agent-open']);
  });

  it('누르면 프로필 장이 한 겹 쌓이고 밑의 페이지는 낭독에서 빠진다. 뒤로 가면 이 페이지다', () => {
    const peer = bot();
    mounted = render(
      <QueryClientProvider client={new QueryClient()}>
        <FixedScheme scheme="light">
          <ConversationInfoPage
            {...pageProps({peer, title: peer.displayName, directory: makeDirectory([SELF_MEMBER, peer]), editor: {workspaceId: 'ws', memberId: SELF}})}
          />
        </FixedScheme>
      </QueryClientProvider>,
    );
    fireEvent.press(screen.getByTestId('conversation-info-edit'));
    expect(screen.getByTestId('profile-edit-name').props.value).toBe('달무리 도우미');
    expect(screen.getByTestId('conversation-info-page', HIDDEN).props.accessibilityElementsHidden).toBe(true);
    fireEvent.press(screen.getByTestId('settings-back'));
    expect(screen.queryByTestId('profile-edit-page')).toBeNull();
    expect(screen.getByTestId('conversation-info-edit')).toBeTruthy();
  });

  it('이름을 바꿀 수 없는 사람과 기본 신원에는 줄이 없다', () => {
    open(bot({ownerHumanId: OTHER}));
    expect(screen.queryByTestId('conversation-info-edit')).toBeNull();
    open(bot({defaultIdentity: true}), SELF_MEMBER);
    expect(screen.queryByTestId('conversation-info-edit')).toBeNull();
    renderPage({editor: {workspaceId: 'ws', memberId: SELF}});
    expect(screen.queryByTestId('conversation-info-edit')).toBeNull();
  });
});

describe('정보 페이지 — 채널 나가기의 확인 단계 (#4319)', () => {
  motionOff();

  // 제공자 없이 세운 화면은 한국어 사전으로 읽는다(`useFormatMessage` 의 대체) — 같은 사전으로 기대값을 짓는다.
  const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog});
  const confirming = (over: Partial<ConversationInfoPageProps> = {}) =>
    renderPage({
      kind: 'public',
      title: 'general',
      peer: null,
      items: conversationInfoActionItems(channelTarget()),
      confirmingLeave: true,
      ...over,
    });

  it('확인은 「더 보기」 메뉴 안의 물음 하나 · 한 줄 · 단추 둘이다 — 페이지는 뒤에 그대로다', () => {
    confirming();
    expect(screen.getByTestId('conversation-info-leave-confirm-headline')).toHaveTextContent(
      ko.formatMessage('timeline.channelLeave.title'),
    );
    expect(screen.getByTestId('conversation-info-leave-confirm-detail')).toHaveTextContent(ko.formatMessage('mobile.moreMenu.leavePublic'));
    expect(screen.getByTestId('conversation-info-leave-confirm-button')).toHaveTextContent(koFormat(CHANNEL_LEAVE_KEY));
    expect(rowKeys()).toEqual(['mute-toggle']);
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('general');
    expect(screen.getByTestId('conversation-info-back')).toBeTruthy();
  });

  it('「취소」와 「채널 나가기」가 제 일을 한 번씩 부르고 페이지는 닫히지 않는다', async () => {
    const props = confirming();
    fireEvent.press(screen.getByTestId('conversation-info-leave-cancel'));
    expect(props.onCancelLeave).toHaveBeenCalledTimes(1);
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
    // 서자마자의 누름(목록 줄을 누른 자리의 더블탭)은 확정을 누르지 못한다(#5818 검수 High).
    fireEvent.press(screen.getByTestId('conversation-info-leave-confirm-button'));
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
    await armedPress('conversation-info-leave-confirm-button');
    expect(props.onConfirmLeave).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('왕복 중이면 위험 단추가 잠기고 「나가는 중…」이 진행을 말한다', () => {
    const props = confirming({leave: {pending: true, error: null}});
    const button = screen.getByTestId('conversation-info-leave-confirm-button');
    expect(button).toHaveTextContent('나가는 중…');
    expect(button.props.accessibilityState).toMatchObject({busy: true, disabled: true});
    fireEvent.press(button);
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
  });

  it('실패는 확인 단계 안에서 말한다 — 페이지를 닫지 않는다', () => {
    const props = confirming({leave: {pending: false, error: '채널에서 나갈 권한이 없습니다.'}});
    expect(screen.getByTestId('conversation-info-leave-error')).toHaveTextContent(/나갈 권한이 없습니다/);
    expect(screen.getByTestId('conversation-info-leave-confirm')).toBeTruthy();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

// ---- 5. 움직임: 오른쪽에서 밀려 들어오고 ‹ 는 오른쪽으로 물러난다 ----------------------------------------

describe('정보 페이지 — 안쪽 장의 움직임 (#4319, `phone-sheets.md` §1)', () => {
  const {width: WIDTH} = Dimensions.get('window');
  let release: (() => void) | null = null;
  let timing: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    // 시킨 설정만 본다 — 네이티브 구동 애니메이션은 시험 환경에서 끝나지 않는다(`layerMotion.test.tsx` 와 같은 이음매).
    timing = jest
      .spyOn(Animated, 'timing')
      .mockImplementation(() => ({start: jest.fn(), stop: jest.fn(), reset: jest.fn()}) as never);
  });
  afterEach(() => {
    cleanup();
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
    jest.restoreAllMocks();
    release?.();
    release = null;
  });

  const transformOf = () =>
    Object.assign(
      {},
      ...(StyleSheet.flatten(screen.getByTestId('conversation-info-pane').props.style).transform as object[]),
    ) as {translateX?: number; translateY?: number};

  async function mountMoving() {
    release = await pinReduceMotion(false);
    mounted?.unmount();
    const props = pageProps();
    mounted = render(
      <FixedScheme scheme="light">
        <ConversationInfoPage {...props} />
      </FixedScheme>,
    );
    return props;
  }

  it('들어올 때 화면 오른쪽 밖(화면 너비)에서 시작해 0 으로 밀려 들어온다 — 240ms, 세로로는 움직이지 않는다', async () => {
    await mountMoving();
    expect(transformOf()).toEqual({translateX: WIDTH});
    await waitFor(() => expect(timing).toHaveBeenCalledTimes(1));
    expect(timing.mock.calls[0][1]).toMatchObject({
      toValue: 0,
      duration: LAYER_PUSH_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
  });

  it('‹ 는 들어온 길의 반대로 오른쪽 밖까지 물러난 뒤(180ms) 한 번 걷는다 — 누른 즉시가 아니다', async () => {
    const props = await mountMoving();
    timing.mockClear();
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    // 아직 걷지 않았다 — 물러나는 움직임이 먼저다.
    expect(props.onClose).not.toHaveBeenCalled();
    expect(timing).toHaveBeenCalledTimes(1);
    expect(timing.mock.calls[0][1]).toMatchObject({
      toValue: WIDTH,
      duration: LAYER_POP_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    act(() => {
      jest.advanceTimersByTime(LAYER_POP_MS - 1);
    });
    expect(props.onClose).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(2);
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('물러나는 동안 ‹ 를 다시 눌러도 걷는 일은 한 번이다', async () => {
    const props = await mountMoving();
    timing.mockClear();
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    expect(timing).toHaveBeenCalledTimes(1);
    act(() => {
      jest.advanceTimersByTime(LAYER_POP_MS * 3);
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('VoiceOver escape 도 같은 길로 물러난 뒤 한 번 걷는다', async () => {
    const props = await mountMoving();
    act(() => {
      screen.getByTestId('conversation-info-page').props.onAccessibilityEscape();
    });
    expect(props.onClose).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(LAYER_POP_MS + 1);
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('영어 화면 (#6473): 대화 정보의 역할 이름이 영어 사전에서 나오고 한글이 없다', () => {
  it('DM 상대의 기본 역할 네 가지가 영어로 나온다', async () => {
    for (const [role, expected] of [
      ['owner', 'Owner'],
      ['admin', 'Admin'],
      ['member', 'Member'],
      ['guest', 'Guest'],
    ] as const) {
      const enPeer = member({
        id: OTHER,
        displayName: 'Alex Park',
        handle: 'alex',
        role,
      });
      const props = pageProps({
        title: 'Alex Park',
        peer: enPeer,
        directory: makeDirectory([SELF_MEMBER, enPeer, AGENT_MEMBER]),
      });
      const view = render(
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
          <FixedScheme scheme="light">
            <ConversationInfoPage {...props} />
          </FixedScheme>
        </MobileLocaleProvider>,
      );
      const roleNode = await screen.findByTestId('conversation-info-role');
      expect(roleNode).toHaveTextContent(expected);
      expect(String(roleNode.props.children)).not.toMatch(/[가-힣]/);
      view.unmount();
    }
  });
});
