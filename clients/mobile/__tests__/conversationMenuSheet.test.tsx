import {readStoredSend, writeStoredSend} from '../src/features/conversation/failedSends';
import {stopSendLine} from '../src/features/conversation/sendLine';
import {channelDraftKey, readDraft, saveDraft, threadDraftKey} from '../src/features/conversation/drafts';
import {
  CHANNEL_COPY_FAILURE_KEY,
  CHANNEL_LEAVE_KEY,
  CHANNEL_MUTE_FAILURE_KEY,
  DM_CLOSE_FAILURE_KEY,
  DM_CLOSE_KEY,
  channelCopyIdKey,
  channelCopyNameKey,
} from '@momo/core/features/channels/model';
import {channelShareUrlFromServerBase} from '@momo/core/features/channels/shareLink';
import {copyLinkActionKey} from '@momo/core/features/timeline/copyLabels';
import type {ChannelActionItem} from '@momo/core/features/channels/actionModel';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import React from 'react';
import {AccessibilityInfo, Dimensions, Image, Keyboard, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {CONV_ICONS} from '../src/design/icons';
import {COPY_RECEIPT_MS, copyText} from '../src/features/conversation/copy';
import {TOUCH_TARGET} from '../src/design/tokens';
import {ConversationMoreMenu} from '../src/features/conversation/ConversationMoreMenu';
import {
  CONVERSATION_MENU_ACTION_KEYS,
  conversationMenuAccessibleLabel as base_conversationMenuAccessibleLabel,
  conversationMenuActionItems as base_conversationMenuActionItems,
} from '../src/features/conversation/conversationMenu';
import {
  PHONE_CHANNEL_ACTION_KEYS,
  type ChannelRowTarget,
} from '../src/features/sidebar/channelRowActions';
import PushProvider from '../src/push/PushProvider';
import {RealtimeProvider} from '../src/realtime/RealtimeProvider';
import ConversationScreen from '../src/screens/ConversationScreen';
import {SessionProvider} from '../src/session/useSession';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {openConversationMenu} from './fixtures/conversationMenu';
import {finger, pane} from './fixtures/finger';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {menuRow, menuRowKeys, modalLowered, pressMenuBackdrop} from './fixtures/moreMenu';
import {pinReduceMotion} from './fixtures/reduceMotion';
// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 같은 문장을 그대로 단정한다.
const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const conversationMenuActionItems = (target: Parameters<typeof base_conversationMenuActionItems>[0], f: typeof koFormat = koFormat) => base_conversationMenuActionItems(target, f);
const conversationMenuAccessibleLabel = (name: string, kind: Parameters<typeof base_conversationMenuAccessibleLabel>[1], f: typeof koFormat = koFormat) => base_conversationMenuAccessibleLabel(name, kind, f);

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
// 대화 머리 ⋮ 가 여는 공용 행동 시트 (#4319, owner 10-27). 옛 ⋮ 는 시스템 액션 시트(제목 + 「취소」 + 「고정한 메시지」)였다.
//
// 이 파일이 재는 것은 네 묶음이다:
//
//   1. 항목의 판정 — 코어 표에서 알림·닫기·나가기만 거른 답(`conversationMenuActionItems`)이 종류·역할·닫기 조건마다 맞는가.
//   2. 시트 하나 — 그려지는 카드·행의 차례와 닫는 길(`closesSheet` 인 문 · 아닌 행동), 진행·실패·확인 단계.
//   3. 셸 안에서 끝까지 — ⋮ → 시트 → 서버(`fetch` 하나만 가짜) → 시트 닫힘·대화 걷힘·낭독. 알림 켜기·끄기, 채널 나가기, DM 닫기.
//   4. 화면 하나 — 채널 목록을 모르는 동안의 ⋮, 채널이 바뀔 때, 요청이 도는 사이 대화가 바뀔 때.
//
// 인물은 모두 가상이다(이도현·박서연, 에이전트 달무리 도우미, 회사 달무리 스튜디오).
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const AGENT_ID = 'cccccccc-1111-4111-8111-cccccccccccc';
const BASE = 'https://api.example.com';
const BASE_MS = 1_700_000_000_000;

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '이도현',
  handle: 'dohyun',
};

const flatten = (style: unknown) =>
  StyleSheet.flatten(style as never) as Record<string, unknown>;

// 복사 실패는 클립보드 모듈이 아니라 **복사 길**(`copyText`)의 답(`false`)으로 흉내 낸다 — 기본은 진짜 구현(상자에 담는다)을 그대로 부른다.
jest.mock('../src/features/conversation/copy', () => {
  const actual = jest.requireActual('../src/features/conversation/copy');
  return {...actual, copyText: jest.fn(actual.copyText)};
});

// 셸을 가짜 시계로 폴링하는 시험의 방 — 실패가 정직한 단정 문장으로 나오게(`fakeClock.ts`). `jest.setTimeout` 은 파일이 시작할 때 한 번 읽힌다.
jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

// ---- 1. 항목의 판정 -------------------------------------------------------------

function target(over: Partial<ChannelRowTarget> = {}): ChannelRowTarget {
  return {
    channel: {id: 'ch-general', kind: 'public', topic: ''},
    title: 'general',
    muted: false,
    selfRole: 'admin',
    readState: null,
    ...over,
  };
}

const dmTarget = (over: Partial<ChannelRowTarget> = {}): ChannelRowTarget =>
  target({
    channel: {id: 'ch-dm-human', kind: 'dm', topic: ''},
    title: '박서연',
    selfRole: 'member',
    ...over,
  });

const keysOf = (items: ChannelActionItem[]) => items.map(item => item.key);

describe('항목은 코어 표의 답에서 거른다 — 새로 짓지 않는다 (#4319)', () => {
  it('채널: 링크 복사 · 알림 · 채널 나가기. 이름 · ID 복사와 읽음 같은 사이드바 행의 항목은 이 메뉴의 것이 아니다', () => {
    expect(keysOf(conversationMenuActionItems(target()))).toEqual(['copy-link', 'mute', 'leave']);
  });

  it('채널 나가기는 역할과 무관하게 선다(`canLeaveChannel`) — 본인 나가기 길이다 (#5778)', () => {
    for (const selfRole of ['member', 'guest', 'owner', 'admin'] as const) {
      expect([selfRole, keysOf(conversationMenuActionItems(target({selfRole})))]).toEqual([
        selfRole,
        ['copy-link', 'mute', 'leave'],
      ]);
    }
    // 역할을 아직 모르면 내놓고 서버가 마지막 말을 한다(코어 규칙).
    expect(keysOf(conversationMenuActionItems(target({selfRole: undefined})))).toEqual(['copy-link', 'mute', 'leave']);
  });

  it('DM: 닫기를 내밀 때만 「목록에서 숨기기」가 서고, 나가기는 DM 에 없다 — 역할이 관리자여도', () => {
    expect(keysOf(conversationMenuActionItems(dmTarget({closeOffered: true})))).toEqual(['copy-link', 'mute', 'close-dm']);
    expect(keysOf(conversationMenuActionItems(dmTarget({closeOffered: false})))).toEqual(['copy-link', 'mute']);
    expect(keysOf(conversationMenuActionItems(dmTarget()))).toEqual(['copy-link', 'mute']);
    expect(
      keysOf(conversationMenuActionItems(dmTarget({closeOffered: true, selfRole: 'owner'}))),
    ).toEqual(['copy-link', 'mute', 'close-dm']);
  });

  it('채널에는 닫기를 내밀지 않는다 — `closeOffered` 가 참이어도', () => {
    expect(keysOf(conversationMenuActionItems(target({closeOffered: true})))).toEqual(['copy-link', 'mute', 'leave']);
  });

  it('낱말·위험색·진행 낱말은 코어 표의 것 그대로다 — 알림은 상태로 뒤집히고, 나가기만 위험색이다', () => {
    const [, off] = conversationMenuActionItems(target({muted: false}));
    expect([off.label, off.busyLabel]).toEqual(['알림 끄기', undefined]);
    const [, on] = conversationMenuActionItems(target({muted: true}));
    expect([on.label, on.busyLabel]).toEqual(['알림 켜기', undefined]);
    const leave = conversationMenuActionItems(target()).find(item => item.key === 'leave');
    expect([leave?.label, leave?.tone]).toEqual([koFormat(CHANNEL_LEAVE_KEY), 'danger']);
    // 「목록에서 숨기기」는 되돌릴 수 있는 닫기라 위험색이 아니다(웹·사이드바 시트와 같은 표).
    const close = conversationMenuActionItems(dmTarget({closeOffered: true})).find(item => item.key === 'close-dm');
    expect([close?.label, close?.tone]).toEqual([koFormat(DM_CLOSE_KEY), undefined]);
  });

  it('이 시트가 거르는 열쇠는 폰이 실행할 줄 아는 열쇠의 부분집합이다 — 실행 못 하는 항목을 내밀지 않는다', () => {
    for (const key of CONVERSATION_MENU_ACTION_KEYS) expect([key, PHONE_CHANNEL_ACTION_KEYS.has(key)]).toEqual([key, true]);
    expect([...CONVERSATION_MENU_ACTION_KEYS].sort()).toEqual(['close-dm', 'copy-link', 'leave', 'leave-dm', 'mute', 'rename']);
  });

  it('시트가 보조기술에 자기를 부르는 이름은 사이드바 행 시트와 같은 코어 문장이다', () => {
    expect(conversationMenuAccessibleLabel('박서연', 'dm')).toBe('박서연 다이렉트 메시지 메뉴');
    expect(conversationMenuAccessibleLabel('general', 'public')).toBe('general 채널 메뉴');
    expect(conversationMenuAccessibleLabel('general', undefined)).toBe('general 메뉴');
  });
});

// ---- 2. 시트 하나 ---------------------------------------------------------------

type SheetProps = React.ComponentProps<typeof ConversationMoreMenu>;

function sheetProps(over: Partial<SheetProps> = {}): SheetProps {
  return {
    open: true,
    title: '박서연',
    kind: 'dm',
    pinCount: null,
    onOpenPins: jest.fn(),
    items: [],
    confirmingLeave: false,
    isPending: () => false,
    error: null,
    leave: {pending: false, error: null},
    onRun: jest.fn(),
    onConfirmLeave: jest.fn(),
    onCancelLeave: jest.fn(),
    onConfirmDmLeave: jest.fn(),
    onCancelDmLeave: jest.fn(),
    onConfirmRename: jest.fn(),
    onClearRenameFailure: jest.fn(),
    onClose: jest.fn(),
    ...over,
  };
}

/** 이 시험이 지금 세워 둔 시트. 한 시험 안에서 다시 세우면 앞의 것을 **내리고** 세운다 — `cleanup()` 뒤에 `render()` 를 부르면 RNTL 이 새 렌더러를 곧바로 내린다. */
let mountedSheet: ReturnType<typeof render> | null = null;

function renderSheet(over: Partial<SheetProps> = {}): SheetProps {
  const props = sheetProps(over);
  mountedSheet?.unmount();
  mountedSheet = render(<ConversationMoreMenu {...props} />);
  return props;
}

afterEach(() => {
  mountedSheet = null;
});

/** 두 장에 서는 줄 이름(`conversation-menu-` 뒤)을 차례대로. */
const rowKeys = () => menuRowKeys('conversation-menu', /^conversation-menu-(info|pins|delegate|mute-toggle|rename|copy-link|close-dm|leave)$/);

/** 「알림 끄기」를 펼쳐 얼마나인지를 고른다(#4344). */
function quietFor(choice: 'hour' | 'morning' | 'always'): void {
  fireEvent.press(screen.getByTestId('conversation-menu-mute-toggle'));
  fireEvent.press(screen.getByTestId(`conversation-menu-quiet-${choice}`));
}

const muteItem = (muted: boolean) =>
  conversationMenuActionItems(target({muted})).find(item => item.key === 'mute') as ChannelActionItem;
const MUTE_OFF = muteItem(false);
const COPY_LINK = conversationMenuActionItems(target()).find(item => item.key === 'copy-link') as ChannelActionItem;
const LEAVE = conversationMenuActionItems(target()).find(item => item.key === 'leave') as ChannelActionItem;
const CLOSE_DM = conversationMenuActionItems(dmTarget({closeOffered: true})).find(
  item => item.key === 'close-dm',
) as ChannelActionItem;

/** 슬라이드 없이 바로 닫혀 `closesSheet` 행이 동기 단정이 된다. 이 묶음 안에서만 켠다 — 닫는 계약(`describeCloseContract`)은 제 상태를 스스로 정한다. */
function motionOff() {
  let release: (() => void) | null = null;
  beforeEach(async () => {
    release = await pinReduceMotion(true);
  });
  afterEach(() => {
    release?.();
    release = null;
  });
}

describe('메뉴 — 두 장과 줄의 차례 (#8126)', () => {
  motionOff();

  it('첫 장은 정보 · 고정 · 알림 · 작업 맡기기이고, 나머지는 「더 보기」 뒤다', () => {
    renderSheet({onOpenInfo: jest.fn(), onDelegateWork: jest.fn(), items: [COPY_LINK, MUTE_OFF, CLOSE_DM]});
    expect(rowKeys()).toEqual(['info', 'pins', 'mute-toggle', 'delegate', 'copy-link', 'close-dm']);
    expect(screen.queryByTestId('conversation-menu-close-dm')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-menu-more'));
    expect(screen.queryByTestId('conversation-menu-info')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-menu-back'));
    expect(menuRow('conversation-menu-info', 'conversation-menu')).toBeTruthy();
  });

  it('뒤에 하나뿐이면 「더 보기」 없이 바로 선다 — 위험한 줄은 하나여도 뒤에 둔다', () => {
    renderSheet({items: [MUTE_OFF, CLOSE_DM]});
    expect(screen.queryByTestId('conversation-menu-more')).toBeNull();
    expect(screen.getByTestId('conversation-menu-close-dm')).toBeTruthy();
    renderSheet({kind: 'public', title: 'general', items: [MUTE_OFF, LEAVE]});
    expect(screen.queryByTestId('conversation-menu-leave')).toBeNull();
    expect(screen.getByTestId('conversation-menu-more')).toBeTruthy();
  });

  it('고정한 메시지는 늘 서고, 정보·작업 맡기기·알림·닫기는 줄 때만 선다 — 눌러도 아무 일 없는 행은 없다', () => {
    renderSheet();
    expect(rowKeys()).toEqual(['pins']);
    expect(screen.queryByTestId('conversation-menu-more')).toBeNull();
  });

  it('정보 행: `onOpenInfo` 가 없으면 서지 않고(문이 없다), 있으면 DM 은 「대화 정보」, 채널은 「채널 정보」다', () => {
    renderSheet({kind: 'dm'});
    expect(screen.queryByTestId('conversation-menu-info')).toBeNull();

    renderSheet({kind: 'dm', onOpenInfo: jest.fn()});
    expect(menuRow('conversation-menu-info', 'conversation-menu')).toHaveTextContent('대화 정보');

    renderSheet({kind: 'public', title: 'general', onOpenInfo: jest.fn()});
    expect(menuRow('conversation-menu-info', 'conversation-menu')).toHaveTextContent('채널 정보');
  });

  it('종류를 모르는 동안(채널 목록이 오기 전)에는 `onOpenInfo` 가 있어도 정보 행이 서지 않는다 — 무엇이라 부를지 모른다', () => {
    renderSheet({kind: undefined, onOpenInfo: jest.fn()});
    expect(screen.queryByTestId('conversation-menu-info')).toBeNull();
    expect(rowKeys()).toEqual(['pins']);
  });

  it('고정한 메시지의 수는 셀 수 있을 때만 줄 끝에 선다', () => {
    renderSheet({pinCount: 3});
    expect(screen.getByTestId('conversation-menu-pins')).toHaveTextContent('고정한 메시지3');
    for (const pinCount of [null, 0]) {
      renderSheet({pinCount});
      expect(screen.getByTestId('conversation-menu-pins')).toHaveTextContent('고정한 메시지');
    }
  });

  it('메뉴의 이름은 어느 대화인지 말한다', () => {
    renderSheet({kind: 'dm', title: '박서연'});
    expect(screen.getByLabelText('박서연 다이렉트 메시지 메뉴')).toBeTruthy();
    renderSheet({kind: 'public', title: 'general'});
    expect(screen.getByLabelText('general 채널 메뉴')).toBeTruthy();
  });

  it('줄마다 20pt 아이콘 하나와 44 이상의 높이를 갖고, 제목은 어절 단위로 줄바꿈하고 잘리지 않는다', () => {
    renderSheet({onOpenInfo: jest.fn(), onDelegateWork: jest.fn(), items: [MUTE_OFF, CLOSE_DM]});
    for (const key of ['info', 'pins', 'delegate', 'mute-toggle', 'close-dm']) {
      const row = screen.getByTestId(`conversation-menu-${key}`);
      expect([key, Number(flatten(row.props.style).minHeight) >= TOUCH_TARGET]).toEqual([key, true]);
      expect([key, within(row).UNSAFE_queryAllByType(Image).length]).toEqual([key, 1]);
      const title = within(row).getAllByText(/\S/)[0];
      expect([key, title.props.numberOfLines]).toEqual([key, undefined]);
      expect([key, title.props.lineBreakStrategyIOS]).toEqual([key, 'hangul-word']);
    }
  });

  it('알림 줄은 낱말도 종도 하는 일을 말한다', () => {
    for (const [muted, word, source] of [[false, '알림 끄기', CONV_ICONS.bellOff], [true, '알림 켜기', CONV_ICONS.bell]] as const) {
      renderSheet({items: [muteItem(muted)]});
      const row = screen.getByTestId('conversation-menu-mute-toggle');
      expect(row).toHaveTextContent(word);
      expect(within(row).UNSAFE_queryAllByType(Image).map(node => node.props.source)).toEqual([source]);
    }
  });
});

describe('메뉴 — 닫는 길: 문은 시트를 먼저 내리고, 행동은 시트가 진행을 보인다 (#4319)', () => {
  motionOff();

  it('고정 · 정보 · 작업 맡기기는 메뉴가 먼저 닫히고(onClose) 그 뒤에 문이 한 번 열린다', () => {
    const calls: string[] = [];
    const over: Partial<SheetProps> = {
      onOpenInfo: jest.fn(() => calls.push('info')),
      onOpenPins: jest.fn(() => calls.push('pins')),
      onDelegateWork: jest.fn(() => calls.push('delegate')),
      onClose: jest.fn(() => calls.push('close')),
    };
    for (const key of ['info', 'pins', 'delegate']) {
      // 눌린 시트는 닫는 중이라 다시 누르지 못한다 — 행마다 새로 세운다.
      renderSheet(over);
      calls.length = 0;
      fireEvent.press(screen.getByTestId(`conversation-menu-${key}`));
      // 작업 맡기기는 다른 Modal 을 세운다 — iOS 가 이 Modal 을 다 내렸다고 알린 뒤다(#5417).
      if (key === 'delegate') modalLowered();
      // 순서가 약속이다: 닫기가 먼저, 문이 나중, 각각 한 번.
      expect([key, calls]).toEqual([key, ['close', key]]);
    }
  });

  it('알림 · 목록에서 숨기기 · 채널 나가기는 메뉴를 닫지 않고 바로 실행을 부탁한다', () => {
    const dm = renderSheet({items: [MUTE_OFF, CLOSE_DM]});
    quietFor('always');
    fireEvent.press(menuRow('conversation-menu-close-dm', 'conversation-menu'));
    expect(dm.onRun).toHaveBeenNthCalledWith(1, 'mute', 'always');
    expect(dm.onRun).toHaveBeenNthCalledWith(2, 'close-dm');
    expect(dm.onClose).not.toHaveBeenCalled();

    const channel = renderSheet({kind: 'public', title: 'general', items: [LEAVE]});
    fireEvent.press(menuRow('conversation-menu-leave', 'conversation-menu'));
    expect(channel.onRun).toHaveBeenCalledWith('leave');
    expect(channel.onClose).not.toHaveBeenCalled();
  });

  it('「알림 끄기」는 같은 자리에서 얼마나인지를 묻고, 「뒤로」로 돌아온다', () => {
    const dm = renderSheet({items: [MUTE_OFF, CLOSE_DM]});
    fireEvent.press(screen.getByTestId('conversation-menu-mute-toggle'));
    expect(screen.queryByTestId('conversation-menu-mute-toggle')).toBeNull();
    expect(screen.getByTestId('conversation-menu-quiet-hour')).toHaveTextContent(/^한 시간오[전후] \d/);
    expect(screen.getByTestId('conversation-menu-quiet-morning')).toHaveTextContent('내일 아침까지오전 9:00');
    expect(screen.getByTestId('conversation-menu-quiet-always')).toHaveTextContent(/^계속$/);
    expect(dm.onRun).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('conversation-menu-back'));
    expect(screen.getByTestId('conversation-menu-mute-toggle')).toBeTruthy();
    quietFor('hour');
    expect(dm.onRun).toHaveBeenCalledWith('mute', 'hour');
  });

  it('왕복 중에도 현재 알림 상태를 유지하고 busy 를 말한다 — 잠그거나 흐리게 하지 않는다', () => {
    renderSheet({items: [MUTE_OFF, CLOSE_DM], isPending: key => key === 'mute'});
    const mute = screen.getByTestId('conversation-menu-mute-toggle');
    expect(mute).toHaveTextContent('알림 끄기');
    expect(mute.props.accessibilityState).toMatchObject({busy: true, disabled: false});
    const close = menuRow('conversation-menu-close-dm', 'conversation-menu');
    expect(close.props.accessibilityState?.busy ?? false).toBe(false);
  });

  it('위험색은 코어 표가 정한 행에만 선다 — 채널 나가기는 위험색, 알림·목록에서 숨기기는 아니다', () => {
    renderSheet({kind: 'public', title: 'general', items: [MUTE_OFF, LEAVE]});
    const titleOf = (key: string) =>
      flatten(within(menuRow(`conversation-menu-${key}`, 'conversation-menu')).getByText(/\S/).props.style);
    const muteColor = titleOf('mute-toggle').color;
    const leaveColor = titleOf('leave').color;
    expect(muteColor).not.toBe(leaveColor);
    renderSheet({items: [MUTE_OFF, CLOSE_DM]});
    expect(
      flatten(within(menuRow('conversation-menu-close-dm', 'conversation-menu')).getByText(/\S/).props.style).color,
    ).not.toBe(leaveColor);
  });

  it('알림·닫기가 거절되면 시트 안에서 이유를 말한다 — 토스트가 아니라 alert 문장', () => {
    renderSheet({items: [MUTE_OFF], error: koFormat(CHANNEL_MUTE_FAILURE_KEY)});
    const error = screen.getByTestId('conversation-menu-error');
    expect(error).toHaveTextContent(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    expect(error.props.accessibilityRole).toBe('alert');
  });

  it('실패 문장이 없으면 줄도 없다', () => {
    renderSheet({items: [MUTE_OFF]});
    expect(screen.queryByTestId('conversation-menu-error')).toBeNull();
  });
});

describe('메뉴 — 채널 나가기의 확인 단계 (#4319)', () => {
  motionOff();

  // 제공자 없이 세운 시트는 한국어 사전으로 읽는다(`useFormatMessage` 의 대체) — 같은 사전으로 기대값을 짓는다.
  const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog});
  const channelSheet = (over: Partial<SheetProps> = {}) =>
    renderSheet({kind: 'public', title: 'general', items: [MUTE_OFF, LEAVE], confirmingLeave: true, ...over});

  it('확인은 물음 하나 · 한 줄 · 단추 둘이고, 줄은 사라진다', () => {
    channelSheet();
    expect(screen.getByTestId('conversation-menu-leave-confirm-headline')).toHaveTextContent(ko.formatMessage('timeline.channelLeave.title'));
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(ko.formatMessage('mobile.moreMenu.leavePublic'));
    expect(screen.getByTestId('conversation-menu-leave-confirm-button')).toHaveTextContent(koFormat(CHANNEL_LEAVE_KEY));
    for (const key of ['pins', 'mute-toggle', 'leave']) {
      expect([key, screen.queryByTestId(`conversation-menu-${key}`) === null]).toEqual([key, true]);
    }
    channelSheet({leave: {pending: false, error: null, browseListed: true, selfRole: 'member'}});
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(ko.formatMessage('mobile.moreMenu.leavePublicBrowse'));
    // 게스트에게는 둘러보기가 없다 — 켜진 채널이어도 그 길을 약속하지 않는다.
    channelSheet({leave: {pending: false, error: null, browseListed: true, selfRole: 'guest'}});
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(ko.formatMessage('mobile.moreMenu.leavePublic'));
    // 비공개 채널은 다시 초대받아야 돌아온다 — 짧아도 그 사실은 남는다.
    channelSheet({kind: 'private'});
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(ko.formatMessage('mobile.moreMenu.leavePrivate'));
  });

  it('「취소」와 「채널 나가기」가 제 일을 한 번씩 부른다', async () => {
    const props = channelSheet();
    fireEvent.press(screen.getByTestId('conversation-menu-leave-cancel'));
    expect(props.onCancelLeave).toHaveBeenCalledTimes(1);
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
    // 서자마자의 누름(목록 줄을 누른 자리의 더블탭)은 확정을 누르지 못한다(#5818 검수 High).
    fireEvent.press(screen.getByTestId('conversation-menu-leave-confirm-button'));
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
    await armedPress('conversation-menu-leave-confirm-button');
    expect(props.onConfirmLeave).toHaveBeenCalledTimes(1);
  });

  it('왕복 중이면 위험 단추가 잠기고 「나가는 중…」이 진행을 말한다', () => {
    const props = channelSheet({leave: {pending: true, error: null}});
    const confirm = screen.getByTestId('conversation-menu-leave-confirm-button');
    expect(confirm).toHaveTextContent('나가는 중…');
    expect(confirm.props.accessibilityState).toMatchObject({busy: true, disabled: true});
    fireEvent.press(confirm);
    expect(props.onConfirmLeave).not.toHaveBeenCalled();
  });

  it('실패는 확인 단계 안에서 말한다 — 시트를 닫지 않는다', () => {
    const props = channelSheet({leave: {pending: false, error: '채널에서 나갈 권한이 없습니다.'}});
    expect(screen.getByTestId('conversation-menu-leave-error')).toHaveTextContent(/나갈 권한이 없습니다/);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('conversation-menu-leave-confirm')).toBeTruthy();
  });
});

describe('메뉴 — 바깥 닫는 길 (#8126)', () => {
  motionOff();

  const ways: [string, () => void][] = [
    ['메뉴 밖을 누르면', () => pressMenuBackdrop('conversation-menu')],
    ['VoiceOver 두 손가락 문지르기(escape)로', () => act(() => screen.getByLabelText('박서연 다이렉트 메시지 메뉴').props.onAccessibilityEscape())],
    ['안드로이드 뒤로 가기로', () => act(() => screen.getByTestId('conversation-menu-sheet').props.onRequestClose?.())],
  ];
  it.each(ways)('%s 한 번 닫힌다', (_name, leave) => {
    const props = renderSheet({items: [MUTE_OFF, CLOSE_DM]});
    leave();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

// ---- 3. 셸 안에서 끝까지 ----------------------------------------------------------
//
// 가짜는 `fetch` 하나뿐이다. 화면·훅·시트·셸은 전부 진짜이고, 그래서 이 단정들은 「호출했는가」가 아니라 **서버가 무엇을 받았고 화면이 어떻게 됐는가**다.

const CHANNELS = [
  {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: 'ch-quiet', workspaceId: WS, kind: 'public', name: 'quiet', muted: true},
  {id: 'ch-dm-human', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, HUMAN_ID]},
  {id: 'ch-dm-agent', workspaceId: WS, kind: 'dm', muted: false, memberIds: [SELF_ID, AGENT_ID]},
];

const ROW = {
  general: 'sidebar-row-channel:ch-general',
  quiet: 'sidebar-row-channel:ch-quiet',
  human: 'sidebar-row-dm:ch-dm-human',
  agent: 'sidebar-row-dm:ch-dm-agent',
} as const;

function rosterMember(over: Record<string, unknown>) {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    role: 'member',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const CHANNEL_TOPIC = '다음 배포 일정과 장애 대응을 이야기해요.';
/** 1×1 PNG — `data:` 주소라 서버 주소·받기 없이 `Avatar` 가 이미지로 싣는다. */
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const PINNED_WIRE = {
  messageId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
  channelId: 'ch-general',
  seq: 3,
  authorMemberId: HUMAN_ID,
  type: 'text',
  state: 'sent',
  body: '배포 순서는 이 문서가 정본입니다.',
  createdAtMs: BASE_MS,
  pinnedBy: SELF_ID,
  pinnedAtMs: BASE_MS + 1_000,
};

interface Routes {
  groupDm?: boolean;
  /** 서버가 닫기를 싣는 투영(`latest_readable_seq`·`closed_at_seq` 가 모든 행에 있다)인가. 기본은 옛 서버 — 닫기를 내밀지 않는다. */
  serverClosure?: boolean;
  /** 사람 DM 에 안 읽은 메시지가 있다(닫기는 안 읽은 것이 없을 때만 내밀어진다). */
  dmUnread?: boolean;
  /** 사람 DM 에 멘션이 하나 있다(안 읽은 수는 0). 멘션이 있으면 닫기를 내밀지 않는다. */
  dmMention?: boolean;
  /**
   * 사람 DM 을 「여기부터 안 읽음」으로 표시해 뒀다 — 서버는 이 표시를 `unread_count` 에 접지 않는다(wire 의 안 읽음은 0). 화면이 코어의
   * 합성(`composedUnreadCount`, ADR-0178 D3)으로 읽어야만 안 읽음이 1 로 보인다.
   */
  dmMarkedUnread?: boolean;
  /** 사람 DM 의 읽음 투영 행이 없다(메시지가 한 번도 없는 DM) — 닫을 때 적을 행이 없다. */
  noDmRow?: boolean;
  selfRole?: string;
  pins?: unknown[];
  /** 박서연의 프로필 사진(`data:` 주소) — 정보 페이지의 큰 얼굴이 사진 단추가 된다. */
  photo?: boolean;
  /** 에이전트가 호스트에 닿아 있다(`hostOnline`) — 머리 알약과 정보 페이지에 상태 낱말(「연결됨」)이 선다. */
  agentOnline?: boolean;
  /** 일반 채널 `general` 이 멤버 목록·주제를 싣는다 — 머리 알약의 멤버 수와 정보 페이지의 부제·주제. */
  channelInfo?: boolean;
  /** 일반 채널 `general` 이 둘러보기에 보인다 — 나간 뒤 스스로 다시 들어온다. */
  browseListed?: boolean;
  /** 응답 상태. 기본은 성공. */
  muteStatus?: number;
  closeStatus?: number;
  leaveStatus?: number;
  /** 이 요청들은 `releaseHeld()` 전까지 끝나지 않는다 — 진행 중의 화면을 본다. */
  hold?: Array<'mute' | 'close' | 'leave'>;
}

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

let calls: Call[] = [];
let muted = new Set<string>();
let left = new Set<string>();
let closedDms = new Map<string, number>();
let held: Array<() => void> = [];

function releaseHeld(): void {
  const waiting = held;
  held = [];
  for (const resume of waiting) resume();
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const callsTo = (suffix: string) => calls.filter(call => call.url.endsWith(suffix) || call.url.includes(suffix));

function readStates(routes: Routes) {
  const human = {channel_id: 'ch-dm-human', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0};
  const rows = [
    {channel_id: 'ch-general', last_read_seq: 15, latest_seq: 15, unread_count: 0, mention_count: 0},
    {channel_id: 'ch-quiet', last_read_seq: 7, latest_seq: 7, unread_count: 0, mention_count: 0},
    ...(routes.noDmRow
      ? []
      : [
          routes.dmUnread
            ? {...human, last_read_seq: 1, unread_count: 1}
            : routes.dmMention
              ? {...human, mention_count: 1}
              : routes.dmMarkedUnread
                ? {...human, marked_unread_before_seq: 2}
                : human,
        ]),
    {channel_id: 'ch-dm-agent', last_read_seq: 2, latest_seq: 2, unread_count: 0, mention_count: 0},
  ];
  return routes.serverClosure
    ? rows.map(row => ({
        ...row,
        latest_readable_seq: row.latest_seq,
        closed_at_seq: closedDms.get(row.channel_id) ?? null,
      }))
    : rows;
}

function installFetch(routes: Routes = {}) {
  calls = [];
  muted = new Set(CHANNELS.filter(channel => channel.muted).map(channel => channel.id));
  left = new Set();
  closedDms = new Map();
  held = [];
  const gate = (kind: 'mute' | 'close' | 'leave') =>
    routes.hold?.includes(kind)
      ? new Promise<void>(resolve => held.push(resolve))
      : Promise.resolve();
  const channelList = () =>
    CHANNELS.filter(channel => !left.has(channel.id)).map(channel => ({
      ...channel,
      muted: muted.has(channel.id),
      ...(routes.groupDm && channel.id === 'ch-dm-agent' ? {memberIds: [SELF_ID, HUMAN_ID, AGENT_ID]} : null),
      ...(routes.channelInfo && channel.id === 'ch-general'
        ? {memberIds: [SELF_ID, HUMAN_ID, AGENT_ID], topic: CHANNEL_TOPIC}
        : null),
      ...(routes.browseListed && channel.id === 'ch-general' ? {browseListed: true} : null),
    }));
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    if (method !== 'GET') calls.push({method, url, body});
    const closure = /\/channels\/([^/]+)\/closure$/.exec(url);
    if (closure && method === 'PUT') {
      await gate('close');
      if ((routes.closeStatus ?? 204) !== 204) {
        return jsonResponse(routes.closeStatus as number, {error: {message: 'nope'}});
      }
      closedDms.set(closure[1], Number(body?.seenSeq));
      return jsonResponse(204, {});
    }
    const pref = /\/channels\/([^/]+)\/notification-pref$/.exec(url);
    if (pref && method === 'PUT') {
      await gate('mute');
      if ((routes.muteStatus ?? 200) !== 200) {
        return jsonResponse(routes.muteStatus as number, {error: {message: 'nope'}});
      }
      if (body?.muted === true) muted.add(pref[1]);
      else muted.delete(pref[1]);
      return jsonResponse(200, {muted: body?.muted});
    }
    if (method === 'PUT' && url.includes('/read-state')) {
      // 읽음 커서는 서버 상태를 바꾸지 않는다 — 이 시험의 안 읽음은 시험이 정한 값 그대로다.
      return jsonResponse(200, {
        channel_id: 'ch-general',
        last_read_seq: body?.last_read_seq,
        latest_seq: 15,
        unread_count: 0,
        mention_count: 0,
      });
    }
    // 본인 나가기 길(#5778). 서버처럼 역할을 보지 않는다.
    const self = /\/channels\/([^/]+)\/members\/me$/.exec(url);
    if (self && method === 'DELETE') {
      await gate('leave');
      if ((routes.leaveStatus ?? 200) !== 200) {
        return jsonResponse(routes.leaveStatus as number, {error: {message: 'direct message channels cannot be left'}});
      }
      left.add(self[1]);
      return jsonResponse(200, {channelId: self[1], memberId: SELF_ID, archived: false});
    }
    // 관리자 전용 길(`…/members/{id}`). 서버처럼 소유자·관리자만 받는다 — 일반 멤버의 나가기가 이 길로 새면 403 이다.
    const member = /\/channels\/([^/]+)\/members\/[^/]+$/.exec(url);
    if (member && method === 'DELETE') {
      await gate('leave');
      const role = routes.selfRole ?? 'admin';
      if (role !== 'owner' && role !== 'admin') {
        return jsonResponse(403, {error: {message: 'workspace owner or admin role required'}});
      }
      left.add(member[1]);
      return jsonResponse(200, {
        membership: {
          id: 'm1',
          workspaceId: WS,
          channelId: member[1],
          memberId: SELF_ID,
          role: 'member',
          joinedAtMs: 1,
          leftAtMs: 2,
        },
      });
    }
    if (url.includes('/pins')) return jsonResponse(200, {pins: routes.pins ?? []});
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/dm-agents')) return jsonResponse(404, {error: {message: 'not found'}});
    if (url.includes('/channels')) return jsonResponse(200, {channels: channelList()});
    if (url.includes('/roster')) {
      return jsonResponse(200, {
        members: [
          rosterMember({id: SELF_ID, displayName: '이도현', handle: 'dohyun', role: routes.selfRole ?? 'admin'}),
          rosterMember({
            id: HUMAN_ID,
            displayName: '박서연',
            handle: 'seoyeon',
            ...(routes.photo ? {avatarUrl: PHOTO} : null),
          }),
          rosterMember({
            id: AGENT_ID,
            kind: 'agent',
            displayName: '달무리 도우미',
            handle: 'dalmuri-helper',
            ownerHumanId: SELF_ID,
            ...(routes.agentOnline ? {hostOnline: true} : null),
          }),
        ],
      });
    }
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: readStates(routes)});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    if (url.includes('/work-sessions')) return jsonResponse(200, {sessions: []});
    if (url.includes('/liveness')) return jsonResponse(404, {error: {message: 'not found'}});
    if (/\/v1\/workspaces\/[^/]+$/.test(url)) {
      return jsonResponse(200, {workspace: {id: WS, slug: 'dalmuri', name: '달무리 스튜디오', updatedAtMs: 0}});
    }
    return jsonResponse(200, {});
  }) as unknown as typeof fetch;
}

let queryClient: QueryClient | null = null;

function newClient(): QueryClient {
  queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
  });
  return queryClient;
}

async function mountShell(routes: Routes = {}) {
  installFetch(routes);
  render(
    <QueryClientProvider client={newClient()}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId(ROW.general)).toBeTruthy());
}

/** 사이드바 행을 눌러 대화를 열고, 머리의 ⋮ 가 서기를 기다린다. */
async function openConversation(rowTestID: string) {
  fireEvent.press(screen.getByTestId(rowTestID));
  await screen.findByTestId('conversation-menu');
}

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
const hapticCalls = (jest.requireMock('expo-haptics') as {__calls: string[]}).__calls;

/** 이 파일의 셸·화면 시험이 공유하는 환경: 로그인한 세션, 가짜 시계(`installAppClock`), 슬라이드 없는 닫힘. */
function liveWorld() {
  let release: (() => void) | null = null;
  beforeEach(async () => {
    installAppClock();
    release = await pinReduceMotion(true);
    mmkvStore.clear();
    __resetSessionStore();
    __resetServerBaseCache();
    setServerBase(BASE);
    sessionPort.applyLogin({
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: SELF,
    });
    hapticCalls.length = 0;
  });
  afterEach(() => {
    releaseHeld();
    cleanup();
    queryClient?.clear();
    queryClient = null;
    release?.();
    release = null;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
}

const menuKeys = rowKeys;
const announce = () => jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});

describe('셸 — ⋮ 시트의 항목은 대화마다 다르다 (#4319)', () => {
  liveWorld();

  it('채널(관리자): 고정한 메시지 · 알림 끄기 · 채널 나가기 — 머리는 `# 이름`, 정보 행이 첫 줄이다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openConversationMenu();
    expect(screen.getByLabelText('general 채널 메뉴')).toBeTruthy();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'leave']);
    expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 끄기');
    expect(menuRow('conversation-menu-leave', 'conversation-menu')).toHaveTextContent(koFormat(CHANNEL_LEAVE_KEY));
  });

  it('일반 멤버에게도 채널 나가기가 선다 (#5778)', async () => {
    await mountShell({selfRole: 'member'});
    await openConversation(ROW.general);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'leave']);
  });

  it('알림이 꺼진 채널은 「알림 켜기」다', async () => {
    await mountShell();
    await openConversation(ROW.quiet);
    await openConversationMenu();
    expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 켜기');
  });

  it('사람 DM(서버가 닫기를 싣고 다 읽음): 고정 · 알림 · 목록에서 숨기기 — 머리는 상대 이름이고 나가기는 없다', async () => {
    await mountShell({serverClosure: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(screen.getByLabelText('박서연 다이렉트 메시지 메뉴')).toBeTruthy();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'close-dm']);
    expect(menuRow('conversation-menu-close-dm', 'conversation-menu')).toHaveTextContent(koFormat(DM_CLOSE_KEY));
  });

  it('에이전트 DM: 작업 맡기기가 고정 다음에 서고, 사람 DM 에는 서지 않는다', async () => {
    await mountShell({serverClosure: true});
    await openConversation(ROW.agent);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'delegate', 'copy-link', 'close-dm']);
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    fireEvent.press(screen.getByTestId('header-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).not.toContain('delegate');
  });

  it('안 읽은 메시지가 있는 DM 에는 닫기를 내밀지 않는다 — 지금 서버가 말하는 안 읽음을 본다 (2026-10-17 소유자 결정)', async () => {
    await mountShell({serverClosure: true, dmUnread: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link']);
  });

  it('멘션이 있는 DM 에도 닫기를 내밀지 않는다 — 안 읽은 수가 0 이어도', async () => {
    await mountShell({serverClosure: true, dmMention: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link']);
  });

  it('「여기부터 안 읽음」 표시가 있는 DM 에도 내밀지 않는다 — wire 의 안 읽음이 0 이어도 코어 합성(ADR-0178 D3)으로 읽는다', async () => {
    await mountShell({serverClosure: true, dmMarkedUnread: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link']);
  });

  it('읽음 투영 행이 없는 DM(메시지가 한 번도 없다)에는 내밀지 않는다 — 눌러도 아무 일도 못 하는 행은 없다', async () => {
    await mountShell({serverClosure: true, noDmRow: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link']);
  });

  it('서버가 닫기를 싣지 않는 옛 서버에서는 닫기를 내밀지 않는다 — 폰에 기기 로컬 닫기는 없다', async () => {
    await mountShell({serverClosure: false});
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link']);
  });

  it('채널에는 서버가 닫기를 실어도 닫기가 없다 — 일반 멤버도(표의 차례가 닫기 → 나가기라, 새면 닫기가 나가기 자리를 먼저 차지한다)', async () => {
    await mountShell({serverClosure: true, selfRole: 'member'});
    await openConversation(ROW.general);
    await openConversationMenu();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'leave']);
    expect(screen.queryByTestId('conversation-menu-close-dm')).toBeNull();
  });

  it('고정 줄은 고정 읽기가 끝나면 개수를 말한다', async () => {
    await mountShell({pins: [PINNED_WIRE]});
    await openConversation(ROW.general);
    await openConversationMenu();
    // 읽기가 오기 전에는 이름만(「고정한 메시지」) — 모르는 개수를 말하지 않는다. 끝나면 시트가 열린 채로 개수를 말한다.
    await waitFor(() => expect(screen.getByTestId('conversation-menu-pins')).toHaveTextContent('고정한 메시지1'));
  });
});

describe('셸 — 문은 시트를 먼저 내린다 (#4319)', () => {
  liveWorld();

  it('「고정한 메시지」: 시트가 걷히고 고정 목록이 선다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openConversationMenu();
    expect(screen.queryByTestId('pin-list-pane')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-menu-pins'));
    await waitFor(() => expect(screen.getByTestId('pin-list-pane')).toBeTruthy());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });

  it('「작업 맡기기」: 시트가 걷히고 그 에이전트로 정해진 작업 시트가 선다', async () => {
    await mountShell();
    await openConversation(ROW.agent);
    await openConversationMenu();
    expect(screen.queryByTestId('delegate-sheet')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-menu-delegate'));
    modalLowered();
    await waitFor(() => expect(screen.getByTestId('delegate-sheet')).toBeTruthy());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });

  it('⋮ 를 누르면 가벼운 햅틱 한 번이다 — 행을 길게 눌러 여는 무거운 진동이 아니다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    hapticCalls.length = 0;
    fireEvent.press(screen.getByTestId('conversation-menu'));
    await screen.findByTestId('conversation-menu-sheet');
    expect(hapticCalls).toEqual(['impact:light']);
  });
});

describe('셸 — 알림 끄기·켜기 (#4319)', () => {
  liveWorld();

  it('끄기: notification-pref 에 muted:true 를 보내고, 성공하면 시트가 걷히고 낭독하며, 다시 열면 「알림 켜기」다', async () => {
    const spoken = announce();
    await mountShell();
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() => expect(callsTo('/notification-pref')).toHaveLength(1));
    const put = callsTo('/notification-pref')[0];
    expect(put.method).toBe('PUT');
    expect(put.url).toContain('/channels/ch-general/notification-pref');
    expect(put.body).toEqual({muted: true});
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    expect(spoken).toHaveBeenCalledWith('알림을 껐어요');
    // 대화는 그대로 열려 있다 — 알림은 대화를 걷지 않는다.
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    // 서버가 진실이다: 채널 목록을 다시 읽어 새 값이 흘러 내려온다.
    await openConversationMenu();
    await waitFor(() =>
      expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 켜기'),
    );
  });

  it('켜기: 꺼진 채널은 muted:false 를 보내고 「알림을 켰어요」를 낭독한다', async () => {
    const spoken = announce();
    await mountShell();
    await openConversation(ROW.quiet);
    await openConversationMenu();
    fireEvent.press(screen.getByTestId('conversation-menu-mute-toggle'));
    await waitFor(() => expect(callsTo('/notification-pref')).toHaveLength(1));
    expect(callsTo('/notification-pref')[0].url).toContain('/channels/ch-quiet/notification-pref');
    expect(callsTo('/notification-pref')[0].body).toEqual({muted: false});
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    expect(spoken).toHaveBeenCalledWith('알림을 켰어요');
  });

  it('요청이 도는 동안 시트는 열려 있고 행이 「알림 꺼짐」으로 바뀐다 — 끝나야 닫힌다', async () => {
    await mountShell({hold: ['mute']});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() =>
      expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 켜기'),
    );
    expect(screen.getByTestId('conversation-menu-mute-toggle').props.accessibilityState).toMatchObject({
      busy: true,
    });
    expect(screen.getByTestId('conversation-menu-sheet')).toBeTruthy();
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
  });

  it('도는 중에 다시 눌러도 요청은 한 번이다', async () => {
    await mountShell({hold: ['mute']});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() =>
      expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 켜기'),
    );
    fireEvent.press(screen.getByTestId('conversation-menu-mute-toggle'));
    fireEvent.press(screen.getByTestId('conversation-menu-mute-toggle'));
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    expect(callsTo('/notification-pref')).toHaveLength(1);
  });

  it('거절되면 시트가 열린 채 그 자리에서 이유를 말하고 낭독한다 — 행은 원래 낱말로 돌아온다', async () => {
    const spoken = announce();
    await mountShell({muteStatus: 500});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() => expect(screen.getByTestId('conversation-menu-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-menu-error')).toHaveTextContent(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    expect(spoken).toHaveBeenCalledWith(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    expect(screen.getByTestId('conversation-menu-sheet')).toBeTruthy();
    expect(screen.getByTestId('conversation-menu-mute-toggle')).toHaveTextContent('알림 끄기');
    expect(muted.has('ch-general')).toBe(false);
  });

  it('도는 중에 시트를 내렸는데 거절되면 시트가 다시 서서 이유를 말한다 — 실패는 삼켜지지 않는다 (훅의 `failed`)', async () => {
    const spoken = announce();
    await mountShell({muteStatus: 500, hold: ['mute']});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() => expect(callsTo('/notification-pref')).toHaveLength(1));
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.getByTestId('conversation-menu-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-menu-error')).toHaveTextContent(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    expect(spoken).toHaveBeenCalledWith(koFormat(CHANNEL_MUTE_FAILURE_KEY));
  });

  it('실패한 뒤 X 로 닫았다 다시 열면 지난 실패 문장이 없다 — X 가 훅의 상태를 비운다', async () => {
    await mountShell({muteStatus: 500});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() => expect(screen.getByTestId('conversation-menu-error')).toBeTruthy());
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    await openConversationMenu();
    expect(screen.queryByTestId('conversation-menu-error')).toBeNull();
  });
});

describe('셸 — 채널 나가기는 확인 단계를 지난다 (#4319)', () => {
  liveWorld();

  async function toConfirm(routes: Routes = {}) {
    await mountShell(routes);
    await openConversation(ROW.general);
    await openConversationMenu();
    fireEvent.press(menuRow('conversation-menu-leave', 'conversation-menu'));
  }

  it('둘러보기에 보이는 채널이면 스스로 돌아오는 길을 말한다', async () => {
    await toConfirm({browseListed: true});
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(koFormat('mobile.moreMenu.leavePublicBrowse'));
  });

  it('둘러보기에 보이는 채널이어도 게스트에게는 그 길을 약속하지 않는다', async () => {
    await toConfirm({browseListed: true, selfRole: 'guest'});
    expect(screen.getByTestId('conversation-menu-leave-confirm-detail')).toHaveTextContent(koFormat('mobile.moreMenu.leavePublic'));
  });

  it('누르면 DELETE 가 아니라 확인이 먼저다 — 취소하면 항목으로 돌아온다', async () => {
    await toConfirm();
    expect(screen.getByTestId('conversation-menu-leave-confirm')).toBeTruthy();
    expect(screen.queryByTestId('conversation-menu-mute-toggle')).toBeNull();
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    fireEvent.press(screen.getByTestId('conversation-menu-leave-cancel'));
    expect(screen.queryByTestId('conversation-menu-leave-confirm')).toBeNull();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'leave']);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('확인하면 내 멤버십을 지우고, 서버가 답한 뒤에 시트가 걷히고 열려 있던 대화도 걷힌다', async () => {
    const spoken = announce();
    await toConfirm();
    await armedPress('conversation-menu-leave-confirm-button');
    await waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    const del = calls.find(call => call.method === 'DELETE')!;
    expect(del.url).toMatch(/\/channels\/ch-general\/members\/me$/);
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    expect(spoken).toHaveBeenCalledWith('채널에서 나갔어요.');
    // 나간 채널은 목록에서 사라진다.
    await waitFor(() => expect(screen.queryByTestId(ROW.general)).toBeNull());
  });

  it('403: 확인 단계가 그대로 서서 이유를 말한다 — 시트도 대화도 사라지지 않는다', async () => {
    await toConfirm({leaveStatus: 403});
    await armedPress('conversation-menu-leave-confirm-button');
    await waitFor(() => expect(screen.getByTestId('conversation-menu-leave-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-menu-leave-error')).toHaveTextContent(/나갈 수 없어요/);
    expect(screen.getByTestId('conversation-menu-leave-confirm')).toBeTruthy();
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });

  it('도는 중에는 위험 단추가 잠겨 두 번 눌러도 DELETE 는 한 번이다', async () => {
    await toConfirm({hold: ['leave']});
    await armedPress('conversation-menu-leave-confirm-button');
    await waitFor(() =>
      expect(screen.getByTestId('conversation-menu-leave-confirm-button')).toHaveTextContent('나가는 중…'),
    );
    await armedPress('conversation-menu-leave-confirm-button');
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('확인 단계에서 X 로 닫으면 시트가 걷히고, 다시 열면 항목 목록이다', async () => {
    await toConfirm();
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    await openConversationMenu();
    expect(screen.queryByTestId('conversation-menu-leave-confirm')).toBeNull();
    expect(menuKeys()).toEqual(['info', 'pins', 'mute-toggle', 'copy-link', 'leave']);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('배경(스크림)을 눌러도 닫힌다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openConversationMenu();
    fireEvent.press(screen.getByTestId('conversation-menu-backdrop', {includeHiddenElements: true}));
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });
});

describe('셸 — DM 의 「목록에서 숨기기」 (#4319, ADR-0177 증보 D7)', () => {
  liveWorld();

  const closeRow = 'conversation-menu-close-dm';

  it('누르면 서버에 PUT …/closure 를 seenSeq(투영의 latestSeq)로 한 번 보내고, 대화가 걷히고, 「대화를 목록에서 숨겼습니다.」를 낭독하고, 행이 목록에서 사라진다', async () => {
    const spoken = announce();
    await mountShell({serverClosure: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    const put = callsTo('/closure')[0];
    expect(put.method).toBe('PUT');
    expect(put.url).toContain('/channels/ch-dm-human/closure');
    expect(put.body).toEqual({seenSeq: 2});
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    // 대화가 걷히며 낭독이 삼켜지지 않는다 — 훅이 걷기 전에 알린다.
    expect(spoken).toHaveBeenCalledWith('대화를 목록에서 숨겼어요.');
    await waitFor(() => expect(screen.queryByTestId(ROW.human)).toBeNull());
  });

  it('확인 단계가 없다 — 되돌릴 수 있는 닫기라 누르면 곧 서버로 간다', async () => {
    await mountShell({serverClosure: true});
    await openConversation(ROW.human);
    await openConversationMenu();
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    expect(screen.queryByTestId('conversation-menu-leave-confirm')).toBeNull();
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
  });

  it('서버가 거절하면(500) 시트가 열린 채 그 자리에서 이유를 말하고, 대화는 그대로다', async () => {
    const spoken = announce();
    await mountShell({serverClosure: true, closeStatus: 500});
    await openConversation(ROW.human);
    await openConversationMenu();
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    await waitFor(() => expect(screen.getByTestId('conversation-menu-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-menu-error')).toHaveTextContent(koFormat(DM_CLOSE_FAILURE_KEY));
    expect(spoken).toHaveBeenCalledWith(koFormat(DM_CLOSE_FAILURE_KEY));
    expect(screen.getByTestId('conversation-menu-sheet')).toBeTruthy();
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    expect(closedDms.size).toBe(0);
  });

  it('도는 중에 다시 눌러도 닫기는 한 번이고 대화는 한 겹만 걷힌다', async () => {
    await mountShell({serverClosure: true, hold: ['close']});
    await openConversation(ROW.human);
    await openConversationMenu();
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(callsTo('/closure')).toHaveLength(1);
    // 한 겹만 걷혔다: 사이드바가 그대로 서 있다.
    expect(screen.getByTestId('sidebar-list')).toBeTruthy();
  });

  it('도는 중에 시트를 X 로 내려도 요청은 훅이 쥐고 끝까지 간다 — 성공하면 대화가 걷히고 낭독한다', async () => {
    const spoken = announce();
    await mountShell({serverClosure: true, hold: ['close']});
    await openConversation(ROW.human);
    await openConversationMenu();
    fireEvent.press(menuRow(closeRow, 'conversation-menu'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(spoken).toHaveBeenCalledWith('대화를 목록에서 숨겼어요.');
    expect(closedDms.get('ch-dm-human')).toBe(2);
  });
});

// ---- 3b. 정보 페이지 — 머리 알약과 ⋮ 시트의 「정보」 행이 같은 문이다 ---------------------------------

const clipboardBox = (jest.requireMock('expo-clipboard') as {__box: {value: string | null}}).__box;

/** 정보 페이지의 행 이름(`conversation-info-` 뒤)을 그려진 순서로. */
const infoKeys = () =>
  screen
    .queryAllByTestId(/^conversation-info-(mute-toggle|copy-name|copy-link|copy-id|close-dm|leave|agent-open|owner)$/, {includeHiddenElements: true})
    .map(node => String(node.props.testID).replace('conversation-info-', ''));

/** 머리 알약을 눌러 정보 페이지를 연다. */
async function openInfoPage(): Promise<void> {
  fireEvent.press(screen.getByTestId('conversation-info-button'));
  await screen.findByTestId('conversation-info-page');
}

/** 「더 보기」 — 복사와 떠나는 행동이 그 안에 있다(#8126). */
function openInfoMore(): void {
  fireEvent.press(screen.getByTestId('conversation-info-more'));
}

/** 「더 보기」에서 떠나는 행동을 고른다 — 확인도 같은 메뉴 안에 선다. */
async function leaveFromInfo(testID: string): Promise<void> {
  openInfoMore();
  fireEvent.press(screen.getByTestId(testID));
}

/** 알림 스위치가 켜져 있는가(보조기술이 읽는 상태). */
const infoMuted = () =>
  screen.getByTestId('conversation-info-mute-toggle', {includeHiddenElements: true}).props.accessibilityState.checked === false;

describe('셸 — 머리 알약과 ⋮ 시트의 정보 행이 같은 정보 페이지를 연다 (#4319)', () => {
  liveWorld();

  it('알약: 채널이면 「채널 정보」 페이지가 서고 ⋮ 시트는 서지 않는다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    expect(screen.queryByTestId('conversation-info-page')).toBeNull();
    await openInfoPage();
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('general');
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });

  it('알약: DM 이면 「대화 정보」 페이지에 상대의 얼굴·이름·핸들이 선다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openInfoPage();
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('박서연');
    expect(screen.getByTestId('conversation-info-handle')).toHaveTextContent('@seoyeon');
    // 얼굴은 알약·사이드바에도 있다 — 이 페이지의 큰 얼굴만 본다.
    expect(
      within(screen.getByTestId('conversation-info-face')).getByTestId('avatar-human', {includeHiddenElements: true}),
    ).toBeTruthy();
  });

  it('알약을 누르면 자판이 내려간다 — 알약은 모달이 아니라서 iOS 가 접어 주지 않는다', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
    await mountShell();
    await openConversation(ROW.general);
    dismiss.mockClear();
    fireEvent.press(screen.getByTestId('conversation-info-button'));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('⋮ 시트의 「채널 정보」 행: 시트가 먼저 걷히고 그 뒤에 페이지가 선다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openConversationMenu();
    expect(menuRow('conversation-menu-info', 'conversation-menu')).toHaveTextContent('채널 정보');
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await waitFor(() => expect(screen.getByTestId('conversation-info-page')).toBeTruthy());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('general');
  });

  it('⋮ 시트의 「대화 정보」 행(DM): 같은 길로 페이지가 선다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openConversationMenu();
    expect(menuRow('conversation-menu-info', 'conversation-menu')).toHaveTextContent('대화 정보');
    fireEvent.press(menuRow('conversation-menu-info', 'conversation-menu'));
    await waitFor(() => expect(screen.getByTestId('conversation-info-page')).toBeTruthy());
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('박서연');
  });

  it('‹ 를 누르면 대화로 돌아온다 — 대화는 그대로이고 알약으로 다시 열 수 있다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    await openInfoPage();
  });

  it('VoiceOver escape 와 왼쪽 가장자리 밀기도 한 겹만 걷는다 — 대화는 남는다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    act(() => {
      screen.getByTestId('conversation-info-page').props.onAccessibilityEscape();
    });
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();

    await openInfoPage();
    const touch = finger(pane('conversation-info-pane'));
    touch.down(6, 400);
    touch.move(200, 400);
    touch.move(500, 400);
    touch.up();
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    // 밀기는 정보 페이지 한 겹만 벗겼다 — 대화(바깥 래퍼)까지 닫지 않는다.
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });

  it('채널은 짧은 멤버 수가 알약에, 긴 부제와 주제가 페이지에 선다 — 같은 사실을 두 길이로', async () => {
    // 알약의 보조 글은 글자 배율이 1.5 미만일 때 선다 — RN jest 프리셋의 기본 배율은 2 라서 배율 1 을 직접 고른다.
    const base = Dimensions.get('window');
    Dimensions.set({window: {...base, fontScale: 1}, screen: {...base, fontScale: 1}});
    try {
      await mountShell({channelInfo: true});
      await openConversation(ROW.general);
      await waitFor(() => expect(screen.getByTestId('conversation-member-count')).toHaveTextContent('3명'));
      await openInfoPage();
      expect(screen.getByTestId('conversation-info-subtitle')).toHaveTextContent('3명 · 달무리 도우미 참여 중');
      expect(screen.getByTestId('conversation-info-topic')).toHaveTextContent(CHANNEL_TOPIC);
    } finally {
      Dimensions.set({window: base, screen: base});
    }
  });

  it.each([ROW.general, ROW.human])('채널과 사람 DM은 기존 정보 알약을 쓴다 (%s)', async row => {
    await mountShell();
    await openConversation(row);
    expect(screen.queryByTestId('agent-dm-header')).toBeNull();
    await openInfoPage();
  });

  it('사람과 에이전트가 함께 있는 그룹 대화는 기존 머리를 쓴다', async () => {
    await mountShell({groupDm: true});
    await openConversation(ROW.agent);
    expect(screen.queryByTestId('agent-dm-header')).toBeNull();
    expect(screen.getByTestId('dm-agents-button')).toBeTruthy();
  });

  it('에이전트 DM에서 쉴 때는 이름만 보이고 정보에도 상태 칩이 없다', async () => {
    const base = Dimensions.get('window');
    Dimensions.set({window: {...base, fontScale: 1}, screen: {...base, fontScale: 1}});
    try {
      await mountShell({agentOnline: true});
      await openConversation(ROW.agent);
      await screen.findByTestId('agent-dm-header');
      expect(screen.getByTestId('conversation-info-button').props.accessibilityLabel).toBe('달무리 도우미');
      expect(screen.queryByTestId('conversation-title-status')).toBeNull();
      expect(screen.queryByTestId('agent-dm-status', {includeHiddenElements: true})).toBeNull();
      await openInfoPage();
      expect(screen.queryByTestId('conversation-info-status')).toBeNull();
      // 에이전트: 관리자 줄과 「에이전트 정보」 행.
      expect(screen.getByTestId('conversation-info-owner')).toHaveTextContent('이도현 님이 관리');
      expect(screen.getByTestId('conversation-info-agent-open')).toBeTruthy();
      // 내가 관리하는 에이전트라 이름을 고치는 줄도 선다(확정 시안 3 A).
      expect(screen.getByTestId('conversation-info-edit')).toBeTruthy();
    } finally {
      Dimensions.set({window: base, screen: base});
    }
  });

  it('「에이전트 정보」 행: 에이전트 상세 화면이 선다', async () => {
    await mountShell();
    await openConversation(ROW.agent);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-agent-open'));
    await waitFor(() => expect(screen.getByTestId('agent-detail-scroll')).toBeTruthy());
  });
});

describe('셸 — 정보 페이지의 복사: 영수증이 서도 페이지는 남는다 (#4319)', () => {
  liveWorld();

  beforeEach(() => {
    clipboardBox.value = null;
  });

  it('이름 복사: 클립보드에 이름이 담기고, 그 줄이 「복사됨」이 되고, ⋮ 시트는 서지 않는다 — 영수증이 걷혀도 페이지는 남는다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    openInfoMore();
    fireEvent.press(screen.getByTestId('conversation-info-copy-name'));
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(true))),
    );
    expect(clipboardBox.value).toBe('general');
    // 같은 훅이 시트를 세우던 길(`setActive`)을 타지 않는다 — 정보 페이지 위에 ⋮ 시트가 뜨면 안 된다.
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    // 다른 줄은 그대로다.
    expect(screen.getByTestId('conversation-info-copy-link')).toHaveTextContent(koFormat(copyLinkActionKey(false)));
    // 영수증 시간이 지나면 훅이 `close()` 를 부른다 — 시트였다면 여기서 사라진다. 페이지는 남고 낱말만 돌아온다.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(COPY_RECEIPT_MS + 50);
    });
    expect(screen.getByTestId('conversation-info-page', {includeHiddenElements: true})).toBeTruthy();
    expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(false)));
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });

  it('링크 복사와 ID 복사는 각자 서버 주소 · 채널 id 를 담는다 — 한 번에 한 줄만 「복사됨」이다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    openInfoMore();
    fireEvent.press(screen.getByTestId('conversation-info-copy-link'));
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-copy-link')).toHaveTextContent(koFormat(copyLinkActionKey(true))),
    );
    expect(clipboardBox.value).toBe(channelShareUrlFromServerBase(BASE, 'ch-general'));
    fireEvent.press(screen.getByTestId('conversation-info-copy-id'));
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-copy-id')).toHaveTextContent(koFormat(channelCopyIdKey(true))),
    );
    expect(clipboardBox.value).toBe('ch-general');
    // 앞 줄의 영수증은 새 영수증이 밀어낸다.
    expect(screen.getByTestId('conversation-info-copy-link')).toHaveTextContent(koFormat(copyLinkActionKey(false)));
  });

  it('DM 의 이름 복사는 상대의 이름이다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openInfoPage();
    openInfoMore();
    fireEvent.press(screen.getByTestId('conversation-info-copy-name'));
    await waitFor(() => expect(clipboardBox.value).toBe('박서연'));
  });

  it('클립보드가 거절하면 「더 보기」 안에서 이유를 말하고 낭독한다 — ⋮ 시트가 대신 서지 않고 「복사됨」도 없다', async () => {
    const spoken = announce();
    (copyText as jest.Mock).mockResolvedValueOnce(false);
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    openInfoMore();
    fireEvent.press(screen.getByTestId('conversation-info-copy-name'));
    await waitFor(() => expect(screen.getByTestId('conversation-info-more-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-info-more-error')).toHaveTextContent(koFormat(CHANNEL_COPY_FAILURE_KEY));
    expect(spoken).toHaveBeenCalledWith(koFormat(CHANNEL_COPY_FAILURE_KEY));
    expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(false)));
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    expect(clipboardBox.value).toBeNull();
  });

  it('페이지를 닫았다 다시 열면 지난 영수증이 없다', async () => {
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    openInfoMore();
    fireEvent.press(screen.getByTestId('conversation-info-copy-name'));
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(true))),
    );
    pressMenuBackdrop('conversation-info-more');
    await waitFor(() => expect(screen.queryByTestId('conversation-info-more-sheet')).toBeNull());
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    await openInfoPage();
    openInfoMore();
    expect(screen.getByTestId('conversation-info-copy-name')).toHaveTextContent(koFormat(channelCopyNameKey(false)));
  });
});

describe('셸 — 정보 페이지의 알림 끄기·켜기 (#4319)', () => {
  liveWorld();

  it('끄기: notification-pref 에 muted:true 를 보내고, 성공해도 페이지는 남고 행이 「알림 켜기」로 바뀐다', async () => {
    const spoken = announce();
    await mountShell();
    await openConversation(ROW.general);
    await openInfoPage();
    expect(infoMuted()).toBe(false);
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await waitFor(() => expect(callsTo('/notification-pref')).toHaveLength(1));
    expect(callsTo('/notification-pref')[0].url).toContain('/channels/ch-general/notification-pref');
    expect(callsTo('/notification-pref')[0].body).toEqual({muted: true});
    // 서버가 진실이다: 채널 목록을 다시 읽어 새 값이 흘러 내려오면 같은 행이 다른 낱말을 말한다.
    await waitFor(() =>
      expect(infoMuted()).toBe(true),
    );
    expect(spoken).toHaveBeenCalledWith('알림을 껐어요');
    // 시트였다면 성공에서 걷히는 자리다 — 페이지는 남고, ⋮ 시트는 서지 않는다.
    expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });

  it('켜기: 꺼진 채널은 muted:false 를 보낸다', async () => {
    await mountShell();
    await openConversation(ROW.quiet);
    await openInfoPage();
    expect(infoMuted()).toBe(true);
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await waitFor(() => expect(callsTo('/notification-pref')).toHaveLength(1));
    expect(callsTo('/notification-pref')[0].body).toEqual({muted: false});
    await waitFor(() =>
      expect(infoMuted()).toBe(false),
    );
  });

  it('요청이 도는 동안 행이 「알림 꺼짐」이 되고 다시 눌러도 요청은 한 번이다', async () => {
    await mountShell({hold: ['mute']});
    await openConversation(ROW.general);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await waitFor(() =>
      expect(infoMuted()).toBe(true),
    );
    expect(screen.getByTestId('conversation-info-mute-toggle').props.accessibilityState).toMatchObject({busy: true});
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await act(async () => releaseHeld());
    await waitFor(() =>
      expect(infoMuted()).toBe(true),
    );
    expect(callsTo('/notification-pref')).toHaveLength(1);
  });

  it('거절되면 페이지 안에서 이유를 말하고 낭독한다 — ⋮ 시트가 대신 서지 않고 행은 원래 낱말이다', async () => {
    const spoken = announce();
    await mountShell({muteStatus: 500});
    await openConversation(ROW.general);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await waitFor(() => expect(screen.getByTestId('conversation-info-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-info-error')).toHaveTextContent(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    expect(spoken).toHaveBeenCalledWith(koFormat(CHANNEL_MUTE_FAILURE_KEY));
    // 훅의 `failed` 는 시트를 다시 세우는 길(`setActive`)이다 — 정보 페이지는 둘째 인스턴스를 읽어서 ⋮ 시트가 서지 않는다.
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    expect(infoMuted()).toBe(false);
    expect(muted.has('ch-general')).toBe(false);
  });

  it('페이지를 닫았다 다시 열면 지난 실패 문장이 없다', async () => {
    await mountShell({muteStatus: 500});
    await openConversation(ROW.general);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-mute-toggle'));
    await waitFor(() => expect(screen.getByTestId('conversation-info-error')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    await openInfoPage();
    expect(screen.queryByTestId('conversation-info-error')).toBeNull();
  });

  it('⋮ 시트와 정보 페이지는 서로 모르는 상태를 쥔다 — 한쪽의 실패가 다른 쪽에 비치지 않는다', async () => {
    await mountShell({muteStatus: 500});
    await openConversation(ROW.general);
    await openConversationMenu();
    quietFor('always');
    await waitFor(() => expect(screen.getByTestId('conversation-menu-error')).toBeTruthy());
    pressMenuBackdrop('conversation-menu');
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
    await openInfoPage();
    expect(screen.queryByTestId('conversation-info-error')).toBeNull();
  });
});

describe('셸 — 정보 페이지의 채널 나가기 (#4319)', () => {
  liveWorld();

  async function toConfirm(routes: Routes = {}) {
    await mountShell(routes);
    await openConversation(ROW.general);
    await openInfoPage();
    await leaveFromInfo('conversation-info-leave');
  }

  it('둘러보기에 보이는 채널이면 스스로 돌아오는 길을 말한다', async () => {
    await toConfirm({browseListed: true});
    expect(screen.getByTestId('conversation-info-leave-confirm-detail')).toHaveTextContent(koFormat('mobile.moreMenu.leavePublicBrowse'));
  });

  it('둘러보기에 보이는 채널이어도 게스트에게는 그 길을 약속하지 않는다', async () => {
    await toConfirm({browseListed: true, selfRole: 'guest'});
    expect(screen.getByTestId('conversation-info-leave-confirm-detail')).toHaveTextContent(koFormat('mobile.moreMenu.leavePublic'));
  });

  it('누르면 DELETE 가 아니라 확인이 먼저다 — 취소하면 항목으로 돌아온다', async () => {
    await toConfirm();
    expect(screen.getByTestId('conversation-info-leave-confirm')).toBeTruthy();
    expect(infoKeys()).toEqual(['mute-toggle']);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-info-leave-cancel'));
    expect(screen.queryByTestId('conversation-info-leave-confirm')).toBeNull();
    expect(infoKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id', 'leave']);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('확인하면 내 멤버십을 지우고, 서버가 답한 뒤 열려 있던 대화가 페이지째 걷힌다', async () => {
    const spoken = announce();
    await toConfirm();
    await armedPress('conversation-info-leave-confirm-button');
    await waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    expect(calls.find(call => call.method === 'DELETE')!.url).toMatch(/\/channels\/ch-general\/members\/me$/);
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('conversation-info-page')).toBeNull();
    expect(spoken).toHaveBeenCalledWith('채널에서 나갔어요.');
    await waitFor(() => expect(screen.queryByTestId(ROW.general)).toBeNull());
  });

  it('403: 확인 단계가 그대로 서서 이유를 말한다 — 페이지도 대화도 사라지지 않는다', async () => {
    await toConfirm({leaveStatus: 403});
    await armedPress('conversation-info-leave-confirm-button');
    await waitFor(() => expect(screen.getByTestId('conversation-info-leave-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-info-leave-error')).toHaveTextContent(/나갈 수 없어요/);
    expect(screen.getByTestId('conversation-info-leave-confirm')).toBeTruthy();
    expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });

  it('도는 중에는 위험 단추가 잠겨 두 번 눌러도 DELETE 는 한 번이다', async () => {
    await toConfirm({hold: ['leave']});
    await armedPress('conversation-info-leave-confirm-button');
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-leave-confirm-button')).toHaveTextContent('나가는 중…'),
    );
    await armedPress('conversation-info-leave-confirm-button');
    await act(async () => releaseHeld());
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('확인 단계에서 ‹ 로 나갔다 다시 열면 항목 목록이다', async () => {
    await toConfirm();
    fireEvent.press(screen.getByTestId('conversation-info-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    await openInfoPage();
    expect(screen.queryByTestId('conversation-info-leave-confirm')).toBeNull();
    openInfoMore();
    expect(infoKeys()).toContain('leave');
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('일반 멤버도 나가기가 서고, 확인하면 본인 나가기 길로 나간다 — 관리자 길이면 서버가 403 이다 (#5778)', async () => {
    await mountShell({selfRole: 'member'});
    await openConversation(ROW.general);
    await openInfoPage();
    await leaveFromInfo('conversation-info-leave');
    await armedPress('conversation-info-leave-confirm-button');
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('conversation-info-leave-error')).toBeNull();
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.url.replace(/^.*\/channels\//, ''))).toEqual([
      'ch-general/members/me',
    ]);
  });
});

describe('셸 — 정보 페이지의 DM 「목록에서 숨기기」 (#4319)', () => {
  liveWorld();

  it('닫기를 내미는 DM: 누르면 PUT …/closure 를 한 번 보내고 대화가 페이지째 걷히며 낭독한다', async () => {
    const spoken = announce();
    await mountShell({serverClosure: true});
    await openConversation(ROW.human);
    await openInfoPage();
    openInfoMore();
    expect(infoKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id', 'close-dm']);
    expect(screen.getByTestId('conversation-info-close-dm')).toHaveTextContent(koFormat(DM_CLOSE_KEY));
    fireEvent.press(screen.getByTestId('conversation-info-close-dm'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    expect(callsTo('/closure')[0].body).toEqual({seenSeq: 2});
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('conversation-info-page')).toBeNull();
    expect(spoken).toHaveBeenCalledWith('대화를 목록에서 숨겼어요.');
    // 한 겹만 걷혔다: 사이드바가 그대로 서 있다.
    expect(screen.getByTestId('sidebar-list')).toBeTruthy();
  });

  it('닫기를 내밀지 않는 DM(안 읽은 메시지가 있다)에는 「목록에서 숨기기」가 없다', async () => {
    await mountShell({serverClosure: true, dmUnread: true});
    await openConversation(ROW.human);
    await openInfoPage();
    openInfoMore();
    expect(infoKeys()).toEqual(['mute-toggle', 'copy-name', 'copy-link', 'copy-id']);
  });

  it('서버가 거절하면(500) 페이지 안에서 이유를 말하고 대화는 그대로다', async () => {
    await mountShell({serverClosure: true, closeStatus: 500});
    await openConversation(ROW.human);
    await openInfoPage();
    await leaveFromInfo('conversation-info-close-dm');
    await waitFor(() => expect(screen.getByTestId('conversation-info-more-error')).toBeTruthy());
    expect(screen.getByTestId('conversation-info-more-error')).toHaveTextContent(koFormat(DM_CLOSE_FAILURE_KEY));
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
    expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull();
  });
});

describe('셸 — 프로필의 빠른 동작과 줄이 대화로 이어진다 (#8126)', () => {
  liveWorld();

  it('검색 · 고정한 메시지: 정보 페이지가 걷히고 대화의 검색 줄 · 고정 목록이 선다. 허들은 통화 부품이 없는 판이라 없다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openInfoPage();
    expect(screen.queryByTestId('conversation-info-huddle')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-info-pins'));
    await screen.findByTestId('pin-list-pane');
    expect(screen.queryByTestId('conversation-info-page')).toBeNull();
    fireEvent.press(screen.getByTestId('header-back', {includeHiddenElements: false}));
    await waitFor(() => expect(screen.queryByTestId('pin-list-pane')).toBeNull());
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-search'));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    expect(screen.getByTestId('conversation-search-input')).toBeTruthy();
  });

  // 이 서버는 글 없이 부르는 길을 모른다(404). 그 길이 있는 서버는 `dmAgents.test.tsx` 가 잰다.
  it('에이전트 추가, 옛 서버: 고르면 대화로 돌아가 입력창에 「@핸들 」이 들어가 있다 — 보내는 것은 사람이다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openInfoPage();
    fireEvent.press(await screen.findByTestId('conversation-info-add-agent'));
    const [first] = within(screen.getByTestId('agent-pick-list')).getAllByTestId(/^agent-pick-(?!list)/);
    await act(async () => fireEvent.press(first));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
    expect(String(screen.getByTestId('composer-input').props.value)).toMatch(/^@\S+ $/);
    expect(calls.filter(call => call.method === 'POST' && call.url.includes('/messages'))).toHaveLength(0);
  });

  it('에이전트와의 1:1 에는 「에이전트 추가」가 없다 — 허락할 다른 사람이 없다', async () => {
    await mountShell();
    await openConversation(ROW.agent);
    await openInfoPage();
    expect(screen.queryByTestId('conversation-info-add-agent')).toBeNull();
  });
});

describe('셸 — 정보 페이지의 큰 얼굴: 사진이 있을 때만 크게 본다 (#4319)', () => {
  liveWorld();

  // 정보 페이지 층이 `accessibilityViewIsModal` 이라 RNTL 은 같은 부모의 다른 가지(뷰어 Modal)를 접근성에서 숨은 것으로 센다 — 실기기에서는 Modal 이
  // 별도 표시 층이라 VoiceOver 가 뷰어를 읽는다. 시험은 숨은 요소까지 조회한다.
  const VIEWER = {includeHiddenElements: true} as const;

  it('사진이 있으면 눌러서 크게 본다 — 뷰어는 페이지 위에 서고, 닫으면 페이지로 돌아온다', async () => {
    await mountShell({photo: true});
    await openConversation(ROW.human);
    await openInfoPage();
    expect(screen.queryByTestId('avatar-viewer', VIEWER)).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-info-face'));
    await waitFor(() => expect(screen.getByTestId('avatar-viewer', VIEWER)).toBeTruthy());
    const image = screen.getByTestId('avatar-viewer-image', VIEWER);
    expect(image.props.source).toEqual({uri: PHOTO});
    expect(image.props.accessibilityLabel).toBe('박서연 프로필 사진');
    // 뷰어를 닫으면 대화가 아니라 **정보 페이지**로 돌아온다 — 페이지가 닫히지 않았다.
    fireEvent.press(screen.getByTestId('avatar-viewer-close', VIEWER));
    await waitFor(() => expect(screen.queryByTestId('avatar-viewer', VIEWER)).toBeNull());
    expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
  });

  it('사진이 없으면 얼굴은 눌러도 아무 일이 없다', async () => {
    await mountShell();
    await openConversation(ROW.human);
    await openInfoPage();
    fireEvent.press(screen.getByTestId('conversation-info-face'));
    expect(screen.queryByTestId('avatar-viewer', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('conversation-info-face').props.accessibilityRole).toBeUndefined();
  });
});

// ---- 4. 화면 하나 ------------------------------------------------------------------

describe('화면 — 채널 목록을 모르는 동안과 대화가 바뀔 때 (#4319)', () => {
  liveWorld();

  const WORLD = {
    general: 'ch-general',
    other: 'ch-dm-human',
  } as const;

  function mountScreen(onBack: () => void, which: string = WORLD.general) {
    const client = newClient();
    const tree = (channelId: string) => (
      <QueryClientProvider client={client}>
        <SessionProvider member={SELF}>
          <PushProvider>
            <RealtimeProvider>
              <ConversationScreen
                channelId={channelId}
                title={channelId === WORLD.general ? 'general' : '박서연'}
                onBack={onBack}
              />
            </RealtimeProvider>
          </PushProvider>
        </SessionProvider>
      </QueryClientProvider>
    );
    const view = render(tree(which));
    return {view, tree};
  }

  function storeRejectedReply() {
    const rootId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const body = '다시 쓸 답글';
    const now = Date.now();
    const channelId = WORLD.general;
    saveDraft(channelDraftKey(channelId), '대화 초안', now, channelId);
    expect(writeStoredSend(WS, {
      row: {clientMsgId: 'reply', channelId, rootId, authorMemberId: SELF_ID, body, status: 'failed', sinceSeq: null, createdAtMs: now},
      kind: 'rejected', atMs: now,
      send: {firstSentAt: now, attempts: 1, serverErrors: 0, state: 'rejected', reason: 'forbidden', owner: 'phone', aliveAt: now},
    })).toBe(true);
    return {rootId, body, now, channelId};
  }

  it.each([403, 404])('연필로 연 스레드가 %i로 거절되면 실패 줄과 대화 초안을 남긴다', async status => {
    installFetch();
    const {rootId, body, channelId} = storeRejectedReply();
    const real = globalThis.fetch as unknown as jest.Mock;
    const base = real.getMockImplementation() as (url: string, init?: unknown) => Promise<Response>;
    real.mockImplementation(async (url: string, init?: unknown) =>
      url.includes(`/messages/${rootId}/replies`) ? jsonResponse(status, {}) : base(url, init),
    );
    const {view} = mountScreen(jest.fn());
    try {
      fireEvent.press(await screen.findByTestId('pending-pencil'));
      const error = await screen.findByTestId('thread-error');
      expect(readStoredSend('reply')?.row.body).toBe(body);
      expect(readDraft(threadDraftKey(rootId))).toBe('');
      expect(readDraft(channelDraftKey(channelId))).toBe('대화 초안');
      expect(screen.getByTestId('pending-pencil', {includeHiddenElements: true})).toBeEnabled();
      expect(within(error).getByText(koFormat(status === 403
        ? 'timeline.workRecord.failureNotAuthorized'
        : 'timeline.actionFailure.replyOriginalNotFound'))).toBeTruthy();

      real.mockImplementation(base);
      fireEvent.press(screen.getByTestId('thread-error-retry'));
      await waitFor(() => expect(screen.getByTestId('composer-input').props.value).toBe(body));
      expect(readStoredSend('reply')).toBeNull();
      expect(readDraft(channelDraftKey(channelId))).toBe('대화 초안');
    } finally {
      view.unmount();
      stopSendLine();
    }
  });

  it('거절된 답글의 연필은 대화 초안을 보존하고 원글이 아직 없어도 스레드 입력창을 연다', async () => {
    installFetch();
    const {rootId, body, now, channelId} = storeRejectedReply();
    const {view} = mountScreen(jest.fn());
    try {
      const pencil = await screen.findByTestId('pending-pencil');
      act(() => saveDraft(threadDraftKey(rootId), '기존 답글', now, channelId));
      expect(pencil).toBeDisabled();
      fireEvent.press(pencil);
      expect(screen.queryByTestId('thread-title')).toBeNull();
      expect(readDraft(threadDraftKey(rootId))).toBe('기존 답글');
      act(() => saveDraft(threadDraftKey(rootId), '', now, channelId));
      fireEvent.press(pencil);
      await screen.findByTestId('thread-title');
      await waitFor(() => expect(screen.getByTestId('composer-input').props.value).toBe(body));
      expect(readDraft(threadDraftKey(rootId))).toBe(body);
      expect(await screen.findByText(koFormat('timeline.actionFailure.replyOriginalNotFound'))).toBeTruthy();
      expect(screen.queryByText(koFormat('timeline.emptyChannel.channelHeadline'))).toBeNull();
      expect(readDraft(channelDraftKey(channelId))).toBe('대화 초안');
      expect(screen.queryByTestId('pending-pencil', {includeHiddenElements: true})).toBeNull();
    } finally {
      view.unmount();
      stopSendLine();
    }
  });

  it('채널 목록이 이 대화를 모르면 ⋮ 는 그래도 열린다 — 고정 목록만 서고 정보·알림·닫기·나가기는 없다, 머리는 이름만이다', async () => {
    installFetch({serverClosure: true});
    // 서버 채널 목록이 이 대화를 싣지 않는다(목록이 오기 전 · 보관된 채널을 연 경우).
    const real = globalThis.fetch as unknown as jest.Mock;
    const base = real.getMockImplementation() as (url: string, init?: unknown) => Promise<Response>;
    real.mockImplementation(async (url: string, init?: unknown) =>
      /\/channels(\?|$)/.test(url) ? jsonResponse(200, {channels: []}) : base(url, init),
    );
    mountScreen(jest.fn());
    await screen.findByTestId('conversation-menu');
    await openConversationMenu();
    // 정보 행도 없다 — 종류를 모르면 정보 페이지가 무엇의 정보인지 모른다. 머리 알약도 단추가 아니라 이름만 선다(눌러도 열 곳이 없다).
    expect(menuKeys()).toEqual(['pins']);
    expect(screen.queryByTestId('conversation-info-button')).toBeNull();
    expect(screen.getByTestId('conversation-title')).toHaveTextContent('general');
    expect(screen.getByLabelText('general 메뉴')).toBeTruthy();
    // 고정 목록은 채널 없이도 열린다.
    fireEvent.press(screen.getByTestId('conversation-menu-pins'));
    await waitFor(() => expect(screen.getByTestId('pin-list-pane')).toBeTruthy());
  });

  it('채널이 바뀌면 열린 시트를 걷는다 — 앞 방의 시트가 이 방 위에 남지 않는다', async () => {
    installFetch();
    const {view, tree} = mountScreen(jest.fn());
    await screen.findByTestId('conversation-menu');
    await openConversationMenu();
    expect(screen.getByLabelText('general 채널 메뉴')).toBeTruthy();
    view.rerender(tree(WORLD.other));
    await waitFor(() => expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull());
  });

  it('채널이 바뀌면 열린 정보 페이지도 걷는다 — 앞 방의 정보가 이 방 위에 남지 않는다', async () => {
    installFetch();
    const {view, tree} = mountScreen(jest.fn());
    await screen.findByTestId('conversation-info-button');
    fireEvent.press(screen.getByTestId('conversation-info-button'));
    await screen.findByTestId('conversation-info-page');
    expect(screen.getByTestId('conversation-info-name')).toHaveTextContent('general');
    view.rerender(tree(WORLD.other));
    await waitFor(() => expect(screen.queryByTestId('conversation-info-page')).toBeNull());
  });

  it('대조: 요청이 도는 사이 그 대화가 그대로면 닫기가 끝난 뒤 뒤로가기를 한 번 부른다', async () => {
    installFetch({serverClosure: true, hold: ['close']});
    const onBack = jest.fn();
    mountScreen(onBack, WORLD.other);
    await screen.findByTestId('conversation-menu');
    await openConversationMenu();
    await waitFor(() => expect(menuRow('conversation-menu-close-dm', 'conversation-menu')).toBeTruthy());
    fireEvent.press(menuRow('conversation-menu-close-dm', 'conversation-menu'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => releaseHeld());
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
  });

  it('요청이 도는 사이 셸이 다른 대화로 바꿔 놨으면 뒤로가기를 부르지 않는다 — 새로 열린 대화를 걷지 않는다 (`channelLeft` 와 같은 규칙)', async () => {
    installFetch({serverClosure: true, hold: ['close']});
    const onBack = jest.fn();
    const {view, tree} = mountScreen(onBack, WORLD.other);
    await screen.findByTestId('conversation-menu');
    await openConversationMenu();
    await waitFor(() => expect(menuRow('conversation-menu-close-dm', 'conversation-menu')).toBeTruthy());
    fireEvent.press(menuRow('conversation-menu-close-dm', 'conversation-menu'));
    await waitFor(() => expect(callsTo('/closure')).toHaveLength(1));
    // 같은 화면이 다른 방을 그린다(언마운트 없음) — 알림 탭·ADE 카드의 「대화로」 가 하는 일.
    view.rerender(tree(WORLD.general));
    await act(async () => releaseHeld());
    // 요청이 끝났다는 증거를 기다린 뒤에도 뒤로가기는 불리지 않았다.
    await waitFor(() => expect(closedDms.get('ch-dm-human')).toBe(2));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(onBack).not.toHaveBeenCalled();
  });
});
