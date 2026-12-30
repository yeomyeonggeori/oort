import { dismissTemporarySurfaces } from '@momo/core/features/notifications/entryDismiss';
import type { Message, RosterMember } from '@momo/core/lib/api';
import type { StatusDot as PeerStatus } from '@momo/core/features/presence/statusDot';
import { makeDirectory } from '@momo/core/features/workspace/directory';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Image } from 'react-native';

import { CONV } from '../src/features/conversation/convDesign';
import {
  COPY_RECEIPT_MS,
  copyText,
} from '../src/features/conversation/copy';
import { CONV_ICONS, SHEET_ICONS } from '../src/design/icons';
import { darkPalette, lightPalette, slopTo, TOUCH_TARGET } from '../src/design/tokens';
import {
  MessageRow,
  type MessageRowActions,
} from '../src/features/conversation/MessageRow';
import { MemberFaceCard } from '../src/features/directory/MemberFaceCard';
import { createMobileLocaleController } from '../src/i18n/controller';
import { MobileLocaleProvider } from '../src/i18n/LocaleProvider';
import { faceSquareRadius } from '../src/features/profile/ProfileFace';
import { modalLowered } from './fixtures/moreMenu';
import {
  releaseReduceMotion,
  setReduceMotion,
} from './fixtures/sheetContract';

// =============================================================================
// 얼굴을 누르면 뜨는 카드 (#4319 시트 → #8126 카드): 누른 얼굴이 커지고 이름 · 상태 · 단추 셋이 선다.
//
// 인물은 모두 가상이다(이도현·박서연·최민수·정하윤, 회사 「달무리 스튜디오」).
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BASE_MS = 1_700_000_000_000;
/** 1×1 PNG — 업로드 사진이 아니라 `data:` 주소라 서버 주소·받기 없이 `Avatar` 가 이미지로 싣는다. */
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// 복사 실패는 클립보드 모듈이 아니라 **복사 길**(`copyText`)의 답(`false`)으로 흉내 낸다 — 기본은 진짜 구현(상자에 담는다)을 그대로 부른다.
jest.mock('../src/features/conversation/copy', () => {
  const actual = jest.requireActual('../src/features/conversation/copy');
  return { ...actual, copyText: jest.fn(actual.copyText) };
});

const clipboard = jest.requireMock('expo-clipboard') as {
  __box: { value: string | null };
};

function member(over: Partial<RosterMember> & { id: string }): RosterMember {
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

const SELF_MEMBER = member({
  id: SELF,
  displayName: '이도현',
  handle: 'dohyun',
  role: 'owner',
});
const HUMAN = member({ id: OTHER, displayName: '박서연', handle: 'seoyeon' });
const AGENT_MEMBER = member({
  id: AGENT,
  kind: 'agent',
  displayName: '달무리 도우미',
  handle: 'dalmuri-helper',
  ownerHumanId: SELF,
});
const DIRECTORY = makeDirectory([SELF_MEMBER, HUMAN, AGENT_MEMBER]);

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 10,
    hlcTs: 10,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '프로필을 엽니다.',
    state: 'sent',
    createdAtMs: BASE_MS,
    ...over,
  };
}

function actions(over: Partial<MessageRowActions> = {}): MessageRowActions {
  return {
    myMemberId: SELF,
    onToggleReaction: async () => {},
    onEdit: async () => {},
    onDelete: async () => {},
    ...over,
  };
}

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map(flatten));
  }
  return (style ?? {}) as Record<string, unknown>;
}

type Props = React.ComponentProps<typeof MemberFaceCard>;

function renderProfile(profileMember: RosterMember, over: Partial<Props> = {}) {
  return render(
    <MemberFaceCard
      member={profileMember}
      directory={makeDirectory([SELF_MEMBER, AGENT_MEMBER, profileMember])}
      selfMemberId={SELF}
      online
      dmPending={false}
      dmError={null}
      nowMs={BASE_MS}
      onClose={jest.fn()}
      onMessage={jest.fn()}
      {...over}
    />,
  );
}

const TILE_IDS = [
  'profile-open-settings',
  'profile-open-dm',
  'profile-copy-mention',
  'profile-delegate',
  'profile-open-page',
] as const;

/** 카드에 서 있는 단추의 testID — **그려진 순서**대로. */
function tilesOnScreen(): string[] {
  return within(screen.getByTestId('member-profile-scroll'))
    .getAllByRole('button')
    .map(node => String(node.props.testID))
    .filter(id => (TILE_IDS as readonly string[]).includes(id));
}

/**
 * 움직임 없이 바로 닫혀 행동이 동기 단정이 된다.
 */
function motionOff() {
  beforeEach(async () => {
    await setReduceMotion(true);
  });
  afterEach(() => {
    releaseReduceMotion();
  });
}

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.clearAllMocks();
  clipboard.__box.value = null;
});

describe('얼굴 카드 — 자리와 닫는 길 (#8126)', () => {
  motionOff();
  it.each([
    ['카드 밖을 누르면', () => fireEvent.press(screen.getByTestId('member-profile-backdrop'))],
    ['VoiceOver 두 손가락 문지르기(escape)로', () => act(() => screen.getByLabelText('박서연 프로필').props.onAccessibilityEscape())],
    ['안드로이드 뒤로 가기로', () => act(() => screen.getByTestId('member-face-card').props.onRequestClose())],
    ['알림이 새 입구로 들어오면', () => act(() => dismissTemporarySurfaces())],
  ])('%s 한 번 닫힌다', (_name, leave) => {
    const onClose = jest.fn();
    renderProfile(HUMAN, { onClose });
    leave();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('카드는 화면 안에 선다 — 누른 얼굴이 맨 위여도 맨 아래여도', () => {
    const { height } = Dimensions.get('window');
    for (const y of [60, height - 60]) {
      const view = renderProfile(HUMAN, { from: { x: 30, y, size: 28 } });
      const card = flatten(screen.getByTestId('member-profile-card').props.style);
      expect(Number(card.top)).toBeGreaterThanOrEqual(50);
      expect(Number(card.top) + Number(card.maxHeight)).toBeLessThanOrEqual(height);
      view.unmount();
    }
  });
});

describe('얼굴 카드 — 가운데 큰 얼굴과 이름 (#4319)', () => {
  motionOff();
  it('이름·핸들·역할이 한 덩어리로 가운데에 선다 — 옛 「구분·상태·역할」 키-값 줄은 없다', () => {
    renderProfile(HUMAN);
    expect(screen.getByTestId('profile-name').props.children).toBe('박서연');
    expect(screen.getByTestId('profile-handle').props.children).toBe(
      '@seoyeon',
    );
    expect(screen.getByTestId('profile-role').props.children).toBe('멤버');
    expect(screen.queryByText('구분')).toBeNull();
    expect(screen.queryByText('역할')).toBeNull();
    expect(screen.queryByTestId('profile-kind')).toBeNull();
  });

  it('워크스페이스 역할 표시명 오버라이드를 기본 라벨보다 먼저 쓴다', () => {
    renderProfile(HUMAN, { roleLabels: { member: '동료' } });
    expect(screen.getByTestId('profile-role').props.children).toBe('동료');
    expect(screen.queryByText('멤버')).toBeNull();
  });

  it('사람의 얼굴은 큰 원이다', () => {
    renderProfile(HUMAN);
    const face = flatten(screen.getByTestId('avatar-human', { includeHiddenElements: true }).props.style);
    expect(face.width).toBe(100);
    expect(face.height).toBe(100);
    expect(face.borderRadius).toBe(100 / 2);
  });

  it('에이전트의 얼굴은 둥근 사각이고 모서리가 큰 얼굴의 비율로 자란다 — 원이 아니다', () => {
    renderProfile(AGENT_MEMBER);
    const face = flatten(screen.getByTestId('avatar-agent', { includeHiddenElements: true }).props.style);
    expect(face.width).toBe(100);
    expect(face.borderRadius).toBe(faceSquareRadius(100));
    expect(face.borderRadius).not.toBe(100 / 2);
    // 에이전트는 역할이 없다 — 이름 아래 한 줄이 「에이전트」라고 말한다(얼굴은 보조기술에서 숨는다).
    expect(screen.getByTestId('profile-role').props.children).toBe('에이전트');
  });

  it('에이전트는 이름 아래 줄에 주인의 이름을 말하고, 사람과 코메토에는 없다 (#8092)', () => {
    renderProfile(AGENT_MEMBER);
    expect(screen.getByTestId('profile-owner').props.children).toBe(SELF_MEMBER.displayName);
    screen.unmount();
    renderProfile(HUMAN);
    expect(screen.queryByTestId('profile-owner')).toBeNull();
    screen.unmount();
    renderProfile({...AGENT_MEMBER, displayName: '코메토', defaultIdentity: true});
    expect(screen.queryByTestId('profile-owner')).toBeNull();
  });

  it('개인(classification=personal) 에이전트는 주인에게 「○○ · 나만」, 남에게는 주인 이름만 보인다', () => {
    const personal = {
      ...AGENT_MEMBER,
      brain: 'external' as const,
      executionPlace: 'external_connection' as const,
      classification: 'personal' as const,
      classificationStatus: 'classified' as const,
      callableBy: 'everyone' as const,
    };
    renderProfile(personal, {selfMemberId: SELF});
    expect(screen.getByTestId('profile-owner').props.children).toBe(`${SELF_MEMBER.displayName} · 나만`);
    screen.unmount();
    renderProfile(personal, {selfMemberId: OTHER});
    expect(screen.getByTestId('profile-owner').props.children).toBe(SELF_MEMBER.displayName);
  });
});

describe('얼굴 카드 — 상태 칩과 한 줄 상태 (#4319)', () => {
  motionOff();
  const DND: PeerStatus = { tone: 'danger', label: '방해 금지' };
  const RESPONSIVE: PeerStatus = { tone: 'ok', label: '응답함 3분 전' };

  it('활성 사람에게 말할 상태가 없으면 칩이 없다 — 「활성」을 모든 사람에게 붙이지 않는다', () => {
    renderProfile(HUMAN, { status: null });
    expect(screen.queryByTestId('profile-status')).toBeNull();
    expect(screen.queryByText('활성')).toBeNull();
  });

  it('상태가 있으면 점과 낱말이 한 칩에 선다 — 점의 톤은 core 판정 그대로다', () => {
    renderProfile(HUMAN, { status: DND });
    const chip = screen.getByTestId('profile-status');
    expect(within(chip).getByText('방해 금지')).toBeTruthy();
    expect(chip.props.accessibilityLabel).toBe('상태: 방해 금지');
    const dot = within(chip).getByTestId('profile-status-dot', { includeHiddenElements: true });
    expect(flatten(dot.props.style).backgroundColor).toBeDefined();
  });

  it('사람의 오프라인은 회색으로 채운 점, 에이전트 꺼짐은 그대로 속 빈 고리다 (#6023)', () => {
    const MUTED_GREY = [lightPalette.textMuted, darkPalette.textMuted];
    renderProfile(HUMAN, { status: { tone: 'muted', label: '오프라인' } });
    const human = flatten(screen.getByTestId('profile-status-dot', { includeHiddenElements: true }).props.style);
    expect(MUTED_GREY).toContain(human.backgroundColor);
    screen.unmount();
    renderProfile(AGENT_MEMBER, { status: { tone: 'muted', label: '꺼짐' } });
    const agent = flatten(screen.getByTestId('profile-status-dot', { includeHiddenElements: true }).props.style);
    expect(MUTED_GREY).not.toContain(agent.backgroundColor);
    expect([lightPalette.textFaint, darkPalette.textFaint]).toContain(agent.borderColor);
  });

  it('에이전트의 생존 판정도 같은 칩이다', () => {
    renderProfile(AGENT_MEMBER, { status: RESPONSIVE });
    expect(
      within(screen.getByTestId('profile-status')).getByText('응답함 3분 전'),
    ).toBeTruthy();
  });

  it.each([
    ['invited', '초대됨'],
    ['suspended', '이용 정지됨'],
    ['deleted', '삭제됨'],
  ] as const)(
    '%s 멤버십은 칩이 그 낱말을 말한다 — 점이 없고, 같이 온 상태보다 먼저 말한다',
    (status, word) => {
      renderProfile(member({ id: OTHER, status }), { status: RESPONSIVE });
      const chip = screen.getByTestId('profile-status');
      expect(within(chip).getByText(word)).toBeTruthy();
      expect(within(chip).queryByTestId('profile-status-dot', { includeHiddenElements: true })).toBeNull();
      expect(screen.queryByText('응답함 3분 전')).toBeNull();
    },
  );

  it('보이는 한 줄 상태는 이모지와 글이 한 줄로 선다', () => {
    renderProfile(
      member({
        id: OTHER,
        statusEmoji: '📅',
        statusText: '회의 중',
        statusExpiresAtMs: BASE_MS + 60_000,
      }),
    );
    expect(screen.getByTestId('profile-status-text').props.children).toBe(
      '📅 회의 중',
    );
    // 글이 있으면 글이 이름이고 이모지는 장식이다(core `customStatusAccessibleText`).
    expect(screen.getByTestId('profile-status-text').props.accessibilityLabel).toBe(
      '회의 중',
    );
  });

  it('이모지만 있는 상태는 이모지가 읽힌다', () => {
    renderProfile(member({ id: OTHER, statusEmoji: '🌴' }));
    expect(screen.getByTestId('profile-status-text').props.children).toBe('🌴');
    expect(screen.getByTestId('profile-status-text').props.accessibilityLabel).toBe(
      '🌴',
    );
  });

  it('만료된 한 줄 상태는 그리지 않는다 — 옛 명부 행이 만료 도장을 들고 있어도', () => {
    renderProfile(
      member({
        id: OTHER,
        statusEmoji: '📅',
        statusText: '회의 중',
        statusExpiresAtMs: BASE_MS - 1,
      }),
    );
    expect(screen.queryByTestId('profile-status-text')).toBeNull();
  });
});

describe('얼굴 카드 — 어느 단추가 서는가 (#8126)', () => {
  motionOff();
  const doors = { onOpenProfile: jest.fn(), onDelegate: jest.fn() };
  it('사람은 메시지 · 멘션 · 프로필이고 까닭 문장이 없다 — 맡기기는 사람에게 없다', () => {
    renderProfile(HUMAN, doors);
    expect(tilesOnScreen()).toEqual(['profile-open-dm', 'profile-copy-mention', 'profile-open-page']);
    expect(screen.queryByTestId('profile-dm-unavailable')).toBeNull();
  });

  it('에이전트는 메시지 · 맡기기 · 프로필이다 — 맡길 길이 없는 자리에서는 멘션이 대신 선다', () => {
    const view = renderProfile(AGENT_MEMBER, doors);
    expect(tilesOnScreen()).toEqual(['profile-open-dm', 'profile-delegate', 'profile-open-page']);
    view.unmount();
    renderProfile(AGENT_MEMBER, { onOpenProfile: jest.fn() });
    expect(tilesOnScreen()).toEqual(['profile-open-dm', 'profile-copy-mention', 'profile-open-page']);
  });

  it('나(자기 자신)는 DM 타일 자리에 「설정 열기」가 선다 — 옛 「내 프로필입니다」 상자는 없다', () => {
    renderProfile(SELF_MEMBER, { onOpenSettings: jest.fn() });
    expect(tilesOnScreen()).toEqual([
      'profile-open-settings',
      'profile-copy-mention',
    ]);
    expect(screen.queryByTestId('profile-open-dm')).toBeNull();
    expect(screen.queryByTestId('profile-dm-unavailable')).toBeNull();
    expect(screen.queryByText('내 프로필이에요.')).toBeNull();
  });

  it('설정으로 가는 문이 없는 호스트(`onOpenSettings` 없음)의 나는 타일 없이 까닭 문장이 선다', () => {
    renderProfile(SELF_MEMBER);
    expect(tilesOnScreen()).toEqual(['profile-copy-mention']);
    const reason = screen.getByTestId('profile-dm-unavailable');
    expect(within(reason).getByText('내 프로필이에요.')).toBeTruthy();
    expect(
      within(reason).getByText('자기 자신과는 다이렉트 메시지를 열 수 없어요.'),
    ).toBeTruthy();
  });

  it.each([
    ['invited', '초대됨'],
    ['suspended', '이용 정지됨'],
    ['deleted', '삭제됨'],
  ] as const)(
    '%s 멤버는 죽은 DM 타일 대신 까닭을 말한다 — 멘션 복사는 그대로다',
    (status, word) => {
      renderProfile(member({ id: OTHER, status }));
      expect(tilesOnScreen()).toEqual(['profile-copy-mention']);
      const reason = screen.getByTestId('profile-dm-unavailable');
      expect(within(reason).getByText(`이 멤버는 ${word} 상태예요.`)).toBeTruthy();
      expect(
        within(reason).getByText(
          '활성 멤버가 되면 다이렉트 메시지를 열 수 있어요.',
        ),
      ).toBeTruthy();
    },
  );

  it('오프라인에서는 DM 타일 대신 까닭을 말한다', () => {
    renderProfile(HUMAN, { online: false });
    expect(tilesOnScreen()).toEqual(['profile-copy-mention']);
    expect(
      screen.getByText('오프라인에서는 대화를 열 수 없어요.'),
    ).toBeTruthy();
    expect(screen.getByText('연결이 돌아오면 다시 시도하세요.')).toBeTruthy();
  });
});

describe('얼굴 카드 — 행동 (#4319)', () => {
  motionOff();
  it('메시지 보내기는 DM 열기를 한 번 부르고 시트를 닫지 않는다 — 진행·실패를 이 시트가 보인다', () => {
    const onMessage = jest.fn();
    const onClose = jest.fn();
    renderProfile(HUMAN, { onMessage, onClose });
    fireEvent.press(screen.getByTestId('profile-open-dm'));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // `closesSheet` 로 보내면 시트가 먼저 걷혀 `profile-dm-error` 가 말할 곳이 없다(`phone-sheets.md` §2).
    expect(onClose).not.toHaveBeenCalled();
  });

  it('DM 을 여는 동안(`dmPending`)은 타일이 바쁘고 다시 눌러도 요청은 하나다', () => {
    const onMessage = jest.fn();
    renderProfile(HUMAN, { dmPending: true, onMessage });
    const tile = screen.getByTestId('profile-open-dm');
    expect(tile.props.accessibilityState.busy).toBe(true);
    fireEvent.press(tile);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('DM 열기가 실패하면 문장과 「다시 시도」가 선다 — 재시도는 같은 요청을 다시 부른다', () => {
    const onMessage = jest.fn();
    renderProfile(HUMAN, { dmError: new Error('boom'), onMessage });
    expect(screen.getByTestId('profile-dm-error')).toBeTruthy();
    fireEvent.press(screen.getByTestId('profile-dm-error-retry'));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('DM 을 열 수 없는 사람의 실패 문장에는 「다시 시도」가 없다 — 눌러도 할 수 있는 일이 없다', () => {
    renderProfile(HUMAN, { online: false, dmError: new Error('boom') });
    expect(screen.getByTestId('profile-dm-error')).toBeTruthy();
    expect(screen.queryByTestId('profile-dm-error-retry')).toBeNull();
  });

  it('「프로필」은 카드를 내린 뒤 한 번 부르고, 「맡기기」는 이 Modal 이 다 내려간 뒤에 부른다', () => {
    const calls: string[] = [];
    const over = {
      onClose: () => calls.push('close'),
      onOpenProfile: () => calls.push('profile'),
      onDelegate: () => calls.push('delegate'),
    };
    const view = renderProfile(AGENT_MEMBER, over);
    fireEvent.press(screen.getByTestId('profile-open-page'));
    expect(calls).toEqual(['close', 'profile']);
    view.unmount();
    calls.length = 0;
    renderProfile(AGENT_MEMBER, over);
    fireEvent.press(screen.getByTestId('profile-delegate'));
    expect(calls).toEqual([]);
    modalLowered();
    expect(calls).toEqual(['close', 'delegate']);
  });

  it('「설정 열기」는 시트를 내린 뒤 한 번 부른다', () => {
    const calls: string[] = [];
    renderProfile(SELF_MEMBER, {
      onClose: () => calls.push('close'),
      onOpenSettings: () => calls.push('settings'),
    });
    fireEvent.press(screen.getByTestId('profile-open-settings'));
    expect(calls).toEqual(['close', 'settings']);
  });
});

describe('얼굴 카드 — 멘션 복사 (#4319)', () => {
  motionOff();
  const flushCopy = () =>
    act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

  it('「@핸들」이 클립보드에 들어가고 「복사됨」 영수증이 서며 시트는 닫히지 않는다 — 영수증은 때가 되면 걷힌다', async () => {
    jest.useFakeTimers();
    const onClose = jest.fn();
    renderProfile(HUMAN, { onClose });
    const tile = () => screen.getByTestId('profile-copy-mention');
    expect(tile().props.accessibilityLabel).toBe('멘션 복사');

    fireEvent.press(tile());
    await flushCopy();
    // 화면에 그려진 모양이 아니라 사람이 붙여 넣을 글이다.
    expect(clipboard.__box.value).toBe('@seoyeon');
    expect(tile().props.accessibilityLabel).toBe('복사됨');
    expect(onClose).not.toHaveBeenCalled();
    // 영수증이 서 있는 동안 글리프도 복사에서 ✓ 로 바뀐다.
    expect(within(tile()).UNSAFE_getByType(Image).props.source).toBe(
      SHEET_ICONS.check,
    );

    act(() => {
      jest.advanceTimersByTime(COPY_RECEIPT_MS - 1);
    });
    expect(tile().props.accessibilityLabel).toBe('복사됨');
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(tile().props.accessibilityLabel).toBe('멘션 복사');
    expect(within(tile()).UNSAFE_getByType(Image).props.source).toBe(
      CONV_ICONS.mention,
    );
  });

  it('복사가 안 되면 같은 자리에서 그렇게 말하고 영수증은 서지 않는다', async () => {
    (copyText as jest.Mock).mockResolvedValueOnce(false);
    renderProfile(HUMAN);
    fireEvent.press(screen.getByTestId('profile-copy-mention'));
    await flushCopy();
    expect(screen.getByTestId('profile-copy-error')).toBeTruthy();
    expect(screen.getByTestId('profile-copy-mention').props.accessibilityLabel).toBe(
      '멘션 복사',
    );
  });

  it('시트가 걷히면 영수증 타이머도 걷힌다 — 걷힌 시트가 1.5 초 뒤에 상태를 넣으려고 대기하지 않는다', async () => {
    jest.useFakeTimers();
    const setSpy = jest.spyOn(global, 'setTimeout');
    const clearSpy = jest.spyOn(global, 'clearTimeout');
    try {
      const view = renderProfile(HUMAN);
      fireEvent.press(screen.getByTestId('profile-copy-mention'));
      await flushCopy();
      // 영수증 타이머가 서 있다 — 그 타이머의 번호를 잡아 둔다(다른 부품의 타이머와 섞이지 않게 영수증 시간으로 찾는다).
      const at = setSpy.mock.calls.findIndex(([, delay]) => delay === COPY_RECEIPT_MS);
      expect(at).toBeGreaterThanOrEqual(0);
      const receiptTimer = setSpy.mock.results[at].value;
      expect(clearSpy).not.toHaveBeenCalledWith(receiptTimer);
      view.unmount();
      // 언마운트가 그 타이머를 지웠다.
      expect(clearSpy).toHaveBeenCalledWith(receiptTimer);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

describe('얼굴 카드 — 잠든 기본 신원 (#6826, 장면 K-10)', () => {
  motionOff();
  it.each([
    [true, '정해진 말만 해요 · AI를 붙이면 깨어나요'],
    [false, null],
    [undefined, null],
  ] as const)('기본 신원 asleep=%s → 상태 글 %s', (asleep, text) => {
    const cometto = { ...AGENT_MEMBER, displayName: '코메토', handle: 'cometto', defaultIdentity: true as const, asleep };
    renderProfile(cometto, { directory: makeDirectory([SELF_MEMBER, HUMAN, cometto]) });
    if (text === null) expect(screen.queryByTestId('profile-asleep')).toBeNull();
    else expect(screen.getByTestId('profile-asleep')).toHaveTextContent(text);
    expect(screen.getAllByTestId('avatar-default-identity-badge', { includeHiddenElements: true }).length).toBeGreaterThan(0);
  });
});

describe('얼굴 카드 — 큰 얼굴 크게 보기 (#4319)', () => {
  motionOff();
  const withPhoto = (over: Partial<RosterMember> = {}) =>
    member({ id: OTHER, displayName: '박서연', handle: 'seoyeon', avatarUrl: PHOTO, ...over });

  it('사진이 있는 얼굴만 단추다 — 시트를 내린 뒤 사진 주소와 이름을 한 번 넘긴다', () => {
    const calls: unknown[] = [];
    renderProfile(withPhoto(), {
      onClose: () => calls.push('close'),
      onEnlargeAvatar: photo => calls.push(photo),
    });
    const face = screen.getByTestId('profile-face', { includeHiddenElements: true });
    expect(face.props.accessibilityRole).toBe('button');
    expect(face.props.accessibilityLabel).toBe('박서연 프로필 사진 크게 보기');
    fireEvent.press(face);
    modalLowered();
    expect(calls).toEqual([
      'close',
      { uri: PHOTO, label: '박서연 프로필 사진' },
    ]);
  });

  it('에이전트의 사진도 같다', () => {
    const onEnlargeAvatar = jest.fn();
    renderProfile(
      member({ ...AGENT_MEMBER, avatarUrl: PHOTO }),
      { onEnlargeAvatar },
    );
    fireEvent.press(screen.getByTestId('profile-face', { includeHiddenElements: true }));
    modalLowered();
    expect(onEnlargeAvatar).toHaveBeenCalledWith({
      uri: PHOTO,
      label: '달무리 도우미 프로필 사진',
    });
  });

  it('사진이 없는 얼굴(이니셜)은 단추가 아니고 눌러도 아무 일도 없다', () => {
    const onEnlargeAvatar = jest.fn();
    const onClose = jest.fn();
    renderProfile(HUMAN, { onEnlargeAvatar, onClose });
    const face = screen.getByTestId('profile-face', { includeHiddenElements: true });
    expect(screen.getByTestId('avatar-initial', { includeHiddenElements: true })).toBeTruthy();
    expect(face.props.accessibilityRole).toBeUndefined();
    expect(face.props.onClick).toBeUndefined();
    fireEvent.press(face);
    expect(onEnlargeAvatar).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('크게 볼 문(`onEnlargeAvatar`)이 없는 호스트에서는 사진이 있어도 단추가 아니다', () => {
    renderProfile(withPhoto());
    const face = screen.getByTestId('profile-face', { includeHiddenElements: true });
    expect(screen.getByTestId('avatar-image', { includeHiddenElements: true })).toBeTruthy();
    expect(face.props.accessibilityRole).toBeUndefined();
  });
});

describe('메시지의 프로필 문은 얼굴이다 — 이름은 문이 아니다 (#4666)', () => {
  it('얼굴이 프로필을 열고 목표 크기는 44pt를 채운다', () => {
    const onOpenProfile = jest.fn();
    render(
      <MessageRow
        message={message()}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions({ onOpenProfile })}
      />,
    );
    const avatar = screen.getByTestId('profile-avatar-target');
    fireEvent.press(avatar);
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenProfile).toHaveBeenCalledWith(OTHER);

    const avatarSlop = avatar.props.hitSlop.top;
    // 대화의 얼굴은 40 이다(DS2-4, owner 표). 슬롭은 그 크기에서 도출된다.
    expect(CONV.avatar + avatarSlop * 2).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(avatarSlop).toBe(slopTo(CONV.avatar));
  });

  it('작성자 이름 줄은 눌리는 단추가 아니다 — 길게 누르기·탭 회귀는 messageTap 이 잰다', () => {
    render(
      <MessageRow
        message={message()}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions({ onOpenProfile: jest.fn() })}
      />,
    );
    expect(screen.queryByTestId('profile-author-target')).toBeNull();
    expect(screen.getByText('박서연')).toBeTruthy();
  });
});

describe('영어 화면 (#6473): 얼굴 카드의 역할 이름이 영어 사전에서 나오고 한글이 없다', () => {
  it('네 기본 역할 모두 영어로 보이고 워크스페이스 덮어쓰기는 그대로 남는다', async () => {
    for (const [role, expected] of [
      ['owner', 'Owner'],
      ['admin', 'Admin'],
      ['member', 'Member'],
      ['guest', 'Guest'],
    ] as const) {
      const enPerson = member({
        id: OTHER,
        displayName: 'Alex Park',
        handle: 'alex',
        role,
      });
      const view = render(
        <MobileLocaleProvider
          createController={() =>
            createMobileLocaleController({
              port: {
                readPreference: () => 'en-US',
                writePreference: () => {},
                readDevice: () => ({ languages: ['en-US'] }),
              },
              initializeIntl: () => {},
            })
          }>
          <MemberFaceCard
            member={enPerson}
            directory={makeDirectory([SELF_MEMBER, AGENT_MEMBER, enPerson])}
            selfMemberId={SELF}
            online
            dmPending={false}
            dmError={null}
            nowMs={BASE_MS}
            onClose={jest.fn()}
            onMessage={jest.fn()}
          />
        </MobileLocaleProvider>,
      );
      const roleNode = await screen.findByTestId('profile-role');
      expect(roleNode).toHaveTextContent(expected);
      expect(String(roleNode.props.children)).not.toMatch(/[가-힣]/);
      view.unmount();
    }
  });
});
