import {CLAUDE_SUBSCRIPTION_AGENT_PAUSED} from '@momo/core/features/ai/aiHubModel';
import {composerAgentNotice, MENTION_LOCKED_HINT_KEY, mentionAnnotation} from '@momo/core/features/ai/aiMention';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';

// 코어 문장은 사전 키로 만든다(#6831). 시험은 폰이 쓰는 같은 한국어 생성물로 풀어 화면과 맞춘다.
const koFm = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
import type {RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Dimensions, Platform, StyleSheet} from 'react-native';

import {
  Composer,
  composerColumnBudget,
  composerMaxHeight,
  composerCollapsedHeight,
  composerAgentNoticeMaxHeight,
  mentionAnnotationLines,
  noticeEssentialFirst,
  mentionRowHeight,
  mentionSheetMaxHeight,
} from '../src/features/conversation/Composer';
import * as policy from '../src/features/hostedAgents/queries';
import {entryRosterState} from '../src/features/hostedAgents/PhoneEntry';
import {line} from '../src/design/tokens';
import {__setNonSecretStore} from '../src/storage/kv';
import {measureComposerText} from './fixtures/composerMeasurement';

// =============================================================================
// AIH-9b (#3440) — 폰 멘션 시트의 AI 보조 줄·칩·잠금과 입력창 위 한 줄.
//
// 문장은 전부 코어(`mentionAnnotation` · `composerAgentNotice`)가 만든다. 이 파일은 그
// 문장을 **기대값으로 베껴 적지 않고** 같은 코어 함수에서 읽어 비교한다 — 폰에 새 문장이
// 생겼다면 코어 값과 달라져 여기서 빨개진다. 그리고 한 번은 문자열 그대로도 못 박아
// (`코어 문장이 바뀌면 이 파일도 일부러 고친다`) 코어가 비어 가는 경우를 막는다.
// =============================================================================

const VIEWER = 'viewer-human';
const OWNER = 'owner-human';

function member(over: Partial<RosterMember> & {handle: string}): RosterMember {
  return {
    id: `id-${over.handle}`,
    workspaceId: 'ws',
    kind: 'agent',
    status: 'active',
    displayName: over.displayName ?? over.handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as unknown as RosterMember;
}

const human = member({handle: 'jihu', kind: 'human', displayName: '한지후'});
const teamKey = member({
  handle: 'intern',
  displayName: '김인턴',
  brain: 'team_key',
  callableBy: 'everyone',
});
const mineSub = member({
  handle: 'mine',
  displayName: '내 Claude',
  brain: 'subscription',
  callableBy: 'owner_only',
  ownerHumanId: VIEWER,
  owner: {id: VIEWER, displayName: '하늘'},
  hostOnline: true,
});
const otherSub = member({
  handle: 'sj',
  displayName: '지후의 Claude Code',
  brain: 'subscription',
  callableBy: 'owner_only',
  ownerHumanId: OWNER,
  owner: {id: OWNER, displayName: '지후'},
  hostOnline: false,
});
const otherKey = member({
  handle: 'sjkey',
  displayName: '지후 키',
  brain: 'personal_key',
  callableBy: 'owner_only',
  ownerHumanId: OWNER,
  owner: {id: OWNER, displayName: '지후'},
});
const pausedMine = member({
  handle: 'pm',
  displayName: '문의 중 Claude',
  brain: 'subscription',
  callableBy: 'owner_only',
  ownerHumanId: VIEWER,
  hostOnline: true,
  brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
});
const oldServerAgent = member({handle: 'old', displayName: '옛 에이전트'});

const BASE_WINDOW = Dimensions.get('window');
function setWindow(next: {fontScale?: number; height?: number}) {
  const window = {...BASE_WINDOW, ...next};
  Dimensions.set({window, screen: window});
}

const store = new Map<string, string>();
beforeEach(() => {
  setWindow({fontScale: 1, height: 874});
  store.clear();
  __setNonSecretStore({
    getString: (k: string) => store.get(k),
    set: (k: string, v: string) => void store.set(k, String(v)),
    remove: (k: string) => store.delete(k),
  } as never);
});
afterEach(() => {
  cleanup();
  __setNonSecretStore(null);
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
});

function composerElement(members: RosterMember[], props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  return (
    <Composer
      recipient="place"
      channelLabel="배포"
      directory={makeDirectory(members)}
      viewerHumanId={VIEWER}
      onSend={() => {}}
      {...props}
    />
  );
}

function composer(...args: Parameters<typeof composerElement>) {
  return render(composerElement(...args));
}

// 표지는 스크린리더에서 숨긴 도형이다 — 트리에는 있다.
const HIDDEN = {includeHiddenElements: true};
const flat = (node: {props: {style?: unknown}}) => StyleSheet.flatten(node.props.style as never) as Record<string, unknown>;

function openSheet(text = '@') {
  fireEvent.changeText(screen.getByTestId('composer-input'), text);
}

describe('E-5a · E-5a2', () => {
  const self = {...human, id: VIEWER, role: 'member' as const};
  const readRegistration = policy.useRegistrationEnabled;
  const registration = jest.spyOn(policy, 'useRegistrationEnabled');
  beforeEach(() => { registration.mockReturnValue(true); });
  afterAll(() => registration.mockRestore());

  it('등록 허용을 모르면 후보만 보인다', () => {
    registration.mockImplementation(readRegistration);
    composer([self]);
    openSheet();
    expect(screen.getByTestId('mention-list')).toBeTruthy();
    expect(screen.queryByTestId('phone-entry')).toBeNull();
  });

  it.each(['member', 'admin'] as const)('등록이 꺼지면 %s에게 잠긴 까닭을 보인다', role => {
    registration.mockReturnValue(false);
    composer([{...self, role}]);
    openSheet();
    const row = screen.getByTestId('phone-entry');
    expect(row).toBeDisabled();
    expect(within(row).getByText(koFm(role === 'admin'
      ? 'hostedAgents.entry.disabledAdmin' : 'hostedAgents.entry.disabledMember'))).toBeTruthy();
    fireEvent.press(row);
    expect(screen.queryByTestId('desktop-guide')).toBeNull();
  });

  it('게스트에게 명부 상태 줄을 세우지 않는다', () => {
    composer([{...self, role: 'guest'}]);
    openSheet();
    expect(screen.getByTestId('mention-list')).toBeTruthy();
    expect(screen.queryByText(koFm('common.state.loading'))).toBeNull();
    expect(screen.queryByText(koFm('connection.load.membersTitle'))).toBeNull();
  });

  it('명부 오류는 저장된 목록이 없을 때만 보인다', () => {
    const failed = {isError: true, isPending: false};
    expect(entryRosterState({...failed, data: undefined})).toBe('error');
    expect(entryRosterState({...failed, data: []})).toBe('ready');
  });

  it('후보가 없으면 입구만으로 시트를 열지 않는다', () => {
    composer([self]);
    openSheet('@nomatch');
    expect(screen.queryByTestId('mention-list')).toBeNull();
    expect(screen.getByTestId('composer-input').props.value).toBe('@nomatch');
  });

  it('입구를 누르면 안내 한 장만 열리고 쓰던 글로 돌아온다', async () => {
    composer([self]);
    openSheet('글 @');
    expect(flat(screen.getByTestId('phone-entry-chip'))).toMatchObject({minHeight: 20, borderRadius: 10});
    expect(flat(screen.getByText(koFm('hostedAgents.entry.desktop')))).toMatchObject({fontSize: 12, lineHeight: 18});
    fireEvent.press(screen.getByTestId('phone-entry'));
    const guide = within(screen.getByTestId('desktop-guide'));
    expect(flat(guide.getByText(koFm('hostedAgents.entry.guideTitle')))).toMatchObject({fontSize: 15, lineHeight: 22});
    for (const key of ['guideReason', 'guideChannel', 'guideMention', 'guideCard'] as const) {
      expect(guide.getByText(koFm(`hostedAgents.entry.${key}`))).toBeTruthy();
    }
    fireEvent.press(screen.getByTestId('desktop-guide-close'));
    await waitFor(() => expect(screen.queryByTestId('desktop-guide')).toBeNull());
    expect(screen.getByTestId('composer-input').props.value).toBe('글 @');
    expect(screen.getByTestId('phone-entry')).toBeTruthy();
  });

  it('안내를 보는 중 등록이 꺼지면 닫히고 다시 켜도 직접 눌러야 열린다', () => {
    const draft = '글 @';
    const view = composer([self]);
    openSheet(draft);
    fireEvent.press(screen.getByTestId('phone-entry'));
    expect(screen.queryAllByTestId('desktop-guide')).toHaveLength(1);

    registration.mockReturnValue(false);
    view.rerender(composerElement([self]));
    expect(screen.queryAllByTestId('desktop-guide')).toHaveLength(0);
    expect(screen.getByTestId('phone-entry')).toBeDisabled();
    expect(screen.getByTestId('composer-input').props.value).toBe(draft);

    registration.mockReturnValue(true);
    view.rerender(composerElement([self]));
    expect(screen.queryAllByTestId('desktop-guide')).toHaveLength(0);
    expect(screen.getByTestId('phone-entry')).toBeEnabled();
    expect(screen.getByTestId('composer-input').props.value).toBe(draft);

    fireEvent.press(screen.getByTestId('phone-entry'));
    expect(screen.queryAllByTestId('desktop-guide')).toHaveLength(1);
    view.unmount();
  });

  it('오프라인은 까닭만 보이고 안내를 열지 않는다', () => {
    composer([self]);
    openSheet();
    const net = jest.requireMock('@react-native-community/netinfo').default;
    act(() => net.__emit({isConnected: false, isInternetReachable: false}));
    expect(screen.getByText(koFm('hostedAgents.entry.offline'))).toBeTruthy();
    fireEvent.press(screen.getByTestId('phone-entry'));
    expect(screen.queryByTestId('desktop-guide')).toBeNull();
  });

  it.each(['guest', undefined] as const)('역할 %s 에게 입구가 없다', role => {
    composer([{...self, role}]);
    openSheet();
    expect(screen.getByTestId('mention-list')).toBeTruthy();
    expect(screen.queryByTestId('phone-entry')).toBeNull();
  });

  it('명부가 없을 때는 입구와 상태 줄을 숨긴다', () => {
    composer([]);
    openSheet();
    expect(screen.queryByText(koFm('common.state.loading'))).toBeNull();
    expect(screen.queryByText(koFm('connection.load.membersTitle'))).toBeNull();
    expect(screen.queryByTestId('phone-entry')).toBeNull();
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });
});

describe('멘션 시트 — 에이전트 행의 보조 줄·칩·잠금', () => {
  it('두 사람이 데려온 뮤즈는 줄의 맨 앞에서 주인으로 갈리고, 코메토에는 주인이 없다 (#8092)', () => {
    const muse = (handle: string, ownerHumanId: string) =>
      member({handle, displayName: '뮤즈', ownerHumanId, brain: 'external', callableBy: 'everyone', executionPlace: 'external_connection'});
    const cometto = member({handle: 'cometto', displayName: '코메토', defaultIdentity: true, ownerHumanId: OWNER, brain: 'team_key', callableBy: 'everyone'});
    composer([
      member({id: VIEWER, kind: 'human', handle: 'seoyeon', displayName: '이서연'}), member({id: OWNER, kind: 'human', handle: 'doyun', displayName: '박도윤'}),
      muse('seoyeon-muse', VIEWER), muse('doyun-muse', OWNER), cometto,
    ]);
    openSheet();
    expect(screen.getAllByTestId('mention-agent-line').map(n => n.props.children)).toEqual([
      '이서연 · 외부 서비스 · 팀원 누구나',
      '박도윤 · 외부 서비스 · 팀원 누구나',
      '팀 API 키 · 팀원 누구나',
    ]);
  });

  it('개인(classification=personal) 외부 비서는 주인에게 「이서연 · 나만 · 외부 서비스」, 남에게는 「박도윤 님만 · 외부 서비스」다', () => {
    const personal = (handle: string, ownerHumanId: string) =>
      member({
        handle,
        displayName: '뮤즈',
        ownerHumanId,
        brain: 'external',
        callableBy: 'everyone',
        executionPlace: 'external_connection',
        classification: 'personal',
        classificationStatus: 'classified',
      });
    composer([
      member({id: VIEWER, kind: 'human', handle: 'seoyeon', displayName: '이서연'}),
      member({id: OWNER, kind: 'human', handle: 'doyun', displayName: '박도윤'}),
      personal('seoyeon-muse', VIEWER),
      personal('doyun-muse', OWNER),
    ]);
    openSheet();
    expect(screen.getAllByTestId('mention-agent-line').map(n => n.props.children)).toEqual([
      '이서연 · 나만 · 외부 서비스',
      '박도윤 님만 · 외부 서비스',
    ]);
  });

  it('보조 줄과 칩은 코어가 만든 문장 그대로다 — 폰에 새 문장이 없다', () => {
    composer([human, teamKey, mineSub, otherSub, otherKey, pausedMine]);
    openSheet();
    const lines = screen.getAllByTestId('mention-agent-line').map(n => n.props.children);
    const badges = screen.getAllByTestId('mention-badge').map(n => n.props.children);
    const agents = [teamKey, mineSub, otherSub, otherKey, pausedMine];
    expect(lines).toEqual(agents.map(a => mentionAnnotation(koFm, a, VIEWER)?.line));
    expect(badges).toEqual(agents.map(a => mentionAnnotation(koFm, a, VIEWER)?.badge));
    // 코어가 비어 가는 경우를 막는 못: 문자열로도 한 번 못 박는다.
    expect(lines).toEqual([
      '팀 API 키 · 팀원 누구나',
      '내 구독 · 나만 부를 수 있어요',
      '지후 님의 개인 구독 · 지후 님만 부를 수 있어요 · 맥 꺼짐',
      '개인 API 키 · 지후 님만',
      '내 구독 · 나만 부를 수 있어요 · 문의 중',
    ]);
  });

  it('사람 후보와 서버가 쓰는 AI를 안 알려 준 에이전트에는 줄이 없다', () => {
    composer([human, oldServerAgent]);
    openSheet();
    expect(screen.queryAllByTestId('mention-agent-line')).toHaveLength(0);
    expect(screen.queryAllByTestId('mention-badge')).toHaveLength(0);
    // 옛 표지 「에이전트」는 줄 없는 에이전트에 그대로 선다.
    expect(screen.getByText('에이전트')).toBeTruthy();
  });

  it('못 부르는 행만 자물쇠 + 흐림이고, 눌린 동안은 흐리지 않다', () => {
    composer([teamKey, mineSub, otherSub, otherKey]);
    openSheet();
    const rows = screen.getAllByTestId('mention-option');
    const dim = (i: number, id: string) =>
      flat(within(screen.getAllByTestId('mention-option')[i]).getByTestId(id)).opacity;
    // 팀 키 · 내 구독은 흐리지 않다. 남의 구독·개인 키는 이름 묶음과 칩이 흐리다.
    expect(dim(0, 'mention-identity')).toBeUndefined();
    expect(dim(1, 'mention-badge')).toBeUndefined();
    expect(dim(2, 'mention-identity')).toBe(0.6);
    expect(dim(2, 'mention-badge')).toBe(0.6);
    expect(dim(3, 'mention-identity')).toBe(0.6);
    // 까닭을 말하는 보조 줄은 흐리지 않다 — 줄에도 행에도 opacity 가 없다.
    expect(flat(within(rows[2]).getByTestId('mention-agent-line')).opacity).toBeUndefined();
    expect(flat(rows[2]).opacity).toBeUndefined();
    expect(screen.getAllByTestId('mention-locked-mark', {includeHiddenElements: true})).toHaveLength(2);
    // 눌린(고르는) 동안은 흐림이 눌림 신호를 덮지 않는다.
    fireEvent(rows[2], 'responderGrant', {nativeEvent: {touches: []}, persist: () => {}});
    expect(dim(2, 'mention-identity')).toBeUndefined();
    expect(dim(2, 'mention-badge')).toBeUndefined();
  });

  it('모든 후보 행이 앞에 아바타를 든다 — 사람은 원, 에이전트는 표식 (#3821)', () => {
    composer([human, teamKey]);
    openSheet();
    const rows = screen.getAllByTestId('mention-option');
    expect(within(rows[0]).getByTestId('avatar-human', {includeHiddenElements: true})).toBeTruthy();
    expect(within(rows[1]).getByTestId('avatar-agent', {includeHiddenElements: true})).toBeTruthy();
  });

  it('잠긴 행도 고를 수 있다 — 막지 않고 위 한 줄이 말한다', () => {
    const onSend = jest.fn();
    composer([otherSub], {onSend});
    openSheet('@');
    fireEvent.press(screen.getByTestId('mention-option'));
    expect(screen.getByTestId('composer-input').props.value).toBe('@sj ');
  });

  it('읽는 라벨이 보조 줄까지 든다 — 스크린리더가 못 부름을 잃지 않는다', () => {
    composer([otherSub]);
    openSheet();
    const label = screen.getByTestId('mention-option').props.accessibilityLabel as string;
    expect(label).toContain(mentionAnnotation(koFm, otherSub, VIEWER)?.line);
    expect(label).toContain('에이전트');
  });

  it('왼쪽 칸이 자라고 칩은 첫 줄에 고정폭으로 선다', () => {
    composer([otherSub]);
    openSheet();
    const badge = screen.getByTestId('mention-badge');
    expect(flat(badge).flexShrink).toBe(0);
    expect(flat(badge).alignSelf).toBe('flex-start');
    expect(badge.props.numberOfLines).toBe(1);
    const line = screen.getByTestId('mention-agent-line');
    expect(line.props.numberOfLines).toBe(mentionAnnotationLines(1));
  });

  it('접근성 크기에서는 칩을 접고 보조 줄은 한 줄로 줄인다 — 줄은 칩의 말을 이미 한다', () => {
    setWindow({fontScale: 3.143});
    composer([otherSub]);
    openSheet();
    expect(screen.queryByTestId('mention-badge')).toBeNull();
    expect(screen.getByTestId('mention-agent-line').props.numberOfLines).toBe(1);
  });
});

describe('멘션 시트 높이 — 두 줄 행에 맞춘 산식', () => {
  const H = 874;
  const SCALES = [1, 1.3, 1.6, 2, 2.143, 3.143, 3.571];

  it('보조 줄이 없는 시트의 산식은 그대로다', () => {
    for (const fs of SCALES) {
      expect(mentionRowHeight(fs)).toBe(mentionRowHeight(fs, false));
      expect(mentionSheetMaxHeight(fs, H)).toBe(mentionSheetMaxHeight(fs, H, false));
    }
    expect(mentionRowHeight(1)).toBe(44);
  });

  it('보조 줄 행은 이름 한 줄 + 보조 줄 + 여백이고 바닥은 엄지 44다', () => {
    // (line.head 15 + line.meta 16 × 2) × 1 + 8 = 55
    expect(mentionRowHeight(1, true)).toBe(line.head + line.meta * 2 + 8);
    expect(mentionRowHeight(1, true)).toBeGreaterThan(mentionRowHeight(1, false));
    // 줄 수가 1 로 줄면 행도 준다 — 글자가 커져도 행이 두 줄로 부풀지 않는다.
    expect(mentionAnnotationLines(1.3)).toBe(2);
    expect(mentionAnnotationLines(1.6)).toBe(1);
    for (const fs of SCALES) expect(mentionRowHeight(fs, true)).toBeGreaterThanOrEqual(44);
  });

  it('시트 상한은 온전한 행의 정수배이고 바닥은 한 행이다', () => {
    for (const fs of SCALES) {
      for (const h of [667, 812, 874, 956]) {
        const row = mentionRowHeight(fs, true);
        const max = mentionSheetMaxHeight(fs, h, true);
        expect(max / row).toBeCloseTo(Math.round(max / row), 6);
        expect(max).toBeGreaterThanOrEqual(row);
        expect(max).toBeLessThanOrEqual(4 * row);
      }
    }
  });

  it('바닥(한 행)이 아닌 모든 자리에서 도크가 대화 열 안에 든다', () => {
    for (const fs of SCALES) {
      for (const h of [667, 736, 812, 874, 956]) {
        const budget = composerColumnBudget(fs, h, true);
        const row = mentionRowHeight(fs, true);
        const dock = budget.mentions + budget.composer + budget.dockChrome;
        if (budget.mentions > row) expect(dock).toBeLessThanOrEqual(budget.column + 1e-6);
      }
    }
  });

  it('기준 창(874pt · 기본 크기)에서 두 줄 행 시트는 세 행이다', () => {
    expect(mentionSheetMaxHeight(1, H, true)).toBe(3 * (line.head + line.meta * 2 + 8));
  });

  it('시트가 실제로 칠하는 maxHeight 가 이 산식이다 — 보조 줄이 있을 때만', () => {
    setWindow({fontScale: 1, height: H});
    composer([otherSub, teamKey]);
    openSheet();
    expect(flat(screen.getByTestId('mention-list')).maxHeight).toBe(
      mentionSheetMaxHeight(1, H, true),
    );
  });

  it('사람만 있는 시트의 maxHeight 는 옛 산식이다', () => {
    setWindow({fontScale: 1, height: H});
    composer([human]);
    openSheet();
    expect(flat(screen.getByTestId('mention-list')).maxHeight).toBe(
      mentionSheetMaxHeight(1, H, false),
    );
  });

  it('보조 줄 시트의 모든 행이 같은 최소 높이다 — 사람 행도', () => {
    setWindow({fontScale: 1, height: H});
    composer([human, otherSub]);
    openSheet();
    const rows = screen.getAllByTestId('mention-option');
    for (const row of rows) {
      expect(flat(row).minHeight).toBe(mentionRowHeight(1, true));
    }
  });
});

describe('입력창 위 한 줄 — 답하지 않을 에이전트를 부르는 글', () => {
  it('남의 구독을 부르는 글이면 코어 문장이 선다', () => {
    composer([teamKey, otherSub]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 배포 확인해 줘');
    const notice = screen.getByTestId('composer-agent-notice');
    expect(notice.props.children).toBe(composerAgentNotice(koFm, [otherSub], VIEWER));
    expect(notice.props.children).toBe(
      '지후의 Claude Code는 지후 님만 부를 수 있어요. 보내도 답하지 않아요.',
    );
  });

  it('문의 중인 내 에이전트를 부르는 글이면 이유를 말한다', () => {
    composer([pausedMine]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@pm 안녕 ');
    expect(screen.getByTestId('composer-agent-notice').props.children).toBe(
      composerAgentNotice(koFm, [pausedMine], VIEWER),
    );
  });

  it('부를 수 있는 에이전트·사람만 부르면 없다 (실패할 수 있는 가드)', () => {
    composer([teamKey, mineSub, human, otherSub]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@intern @mine @jihu 안녕 ');
    expect(screen.queryByTestId('composer-agent-notice')).toBeNull();
  });

  it('보는 사람을 모르면 남의 것으로 읽지 않는다', () => {
    composer([otherSub], {viewerHumanId: null});
    fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 ');
    expect(screen.queryByTestId('composer-agent-notice')).toBeNull();
  });

  it('글을 고쳐 멘션을 지우면 한 줄도 사라진다', () => {
    composer([otherSub]);
    const input = screen.getByTestId('composer-input');
    fireEvent.changeText(input, '@sj 안녕 ');
    expect(screen.getByTestId('composer-agent-notice')).toBeTruthy();
    fireEvent.changeText(input, '안녕 ');
    expect(screen.queryByTestId('composer-agent-notice')).toBeNull();
  });

  it('두 줄까지만 서고 라벨이 문장 전부를 읽는다', () => {
    composer([otherSub]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 ');
    const notice = screen.getByTestId('composer-agent-notice');
    expect(notice.props.numberOfLines).toBe(2);
    expect(notice.props.accessibilityLabel).toBe(notice.props.children);
  });

  it('두 줄 한 줄이 가장 큰 글자에서도 입력창 상한 뒤 열에 든다 — 도크 예산', () => {
    for (const fs of [1, 2.143, 3.143, 3.571]) {
      for (const h of [812, 874, 956]) {
        // 고지가 실제로 보이는 예산을 읽는다. 두 줄·도구 줄·고지 패딩까지
        // 같은 열에 들어야 하며, 렌더된 입력창도 그 상한을 써야 한다.
        const b = composerColumnBudget(fs, h, false, true);
        const noticeMax = 2 * line.meta * fs; // 두 줄 × line.meta × 글자 배수
        expect(b.composer + b.dockChrome + noticeMax).toBeLessThanOrEqual(b.column);
        setWindow({fontScale: fs, height: h});
        const view = composer([otherSub]);
        const input = screen.getByTestId('composer-input');
        fireEvent.changeText(input, '@sj 안녕 ');
        measureComposerText(10 * line.body * fs);
        const inputStyle = StyleSheet.flatten(screen.getByTestId('composer-input').props.style);
        expect(inputStyle.maxHeight).toBe(b.composer);
        expect(inputStyle.height).toBe(b.composer);
        expect(screen.getByTestId('composer-input').props.scrollEnabled).toBe(true);
        expect(inputStyle.height + b.dockChrome + noticeMax).toBeLessThanOrEqual(b.column);
        // 고지를 지우면 평소 입력창 예산으로 돌아온다.
        fireEvent.changeText(input, '안녕 ');
        expect(StyleSheet.flatten(screen.getByTestId('composer-input').props.style).maxHeight)
          .toBe(composerMaxHeight(fs, h));
        view.unmount();
      }
    }
  });

  it('후보 시트가 열린 동안은 서지 않는다 — 도크가 열 안에 들게', () => {
    composer([otherSub]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 @');
    expect(screen.getByTestId('mention-list')).toBeTruthy();
    expect(screen.queryByTestId('composer-agent-notice')).toBeNull();
  });

  it('SE의 가장 큰 글자에서도 입력 첫 줄과 고지를 함께 남긴다 — 고지는 한 줄씩 스크롤한다', () => {
    for (const fs of [3.143, 3.571]) {
      setWindow({fontScale: fs, height: 667});
      const view = composer([otherSub]);
      fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 ');
      measureComposerText(10 * line.body * fs);
      const b = composerColumnBudget(fs, 667, false, true);
      const notice = screen.getByTestId('composer-agent-notice');
      const viewport = screen.getByTestId('composer-agent-notice-scroll');
      const noticePadding = StyleSheet.flatten(notice.props.style).paddingTop as number;
      const noticeHeight = StyleSheet.flatten(viewport.props.style).maxHeight as number;
      const inputHeight = StyleSheet.flatten(screen.getByTestId('composer-input').props.style).height as number;
      expect(inputHeight).toBeGreaterThanOrEqual(composerCollapsedHeight(fs));
      expect(inputHeight).toBe(b.composer);
      expect(noticeHeight).toBe(composerAgentNoticeMaxHeight(fs, 667));
      expect(noticeHeight).toBe(line.meta * fs + noticePadding);
      expect(inputHeight + b.dockChrome + noticeHeight - noticePadding).toBeLessThanOrEqual(b.column);
      expect(viewport.props.scrollEnabled).toBe(true);
      expect(viewport.props.keyboardShouldPersistTaps).toBe('handled');
      expect(notice.props.numberOfLines).toBe(2);
      expect(notice.props.accessibilityLabel).toBe(notice.props.children);
      view.unmount();
    }
  });
});

describe('후속 (#3459) — 큰 글자에서도 지켜지는 말', () => {
  it('한 줄로 접히면 상태(문의 중·맥 꺼짐)를 앞에 둔 코어 문장을 그리고, 라벨은 본래 순서 전문이다', () => {
    setWindow({fontScale: 2.143});
    composer([otherSub, pausedMine, teamKey]);
    openSheet();
    const lines = screen.getAllByTestId('mention-agent-line').map(n => n.props.children);
    expect(lines).toEqual([otherSub, pausedMine, teamKey].map(a => mentionAnnotation(koFm, a, VIEWER)?.lineStatusFirst));
    // 못 박는 문자열: 꼬리에서 앞으로 옮겼을 뿐 사실은 같다.
    expect(lines).toEqual([
      '맥 꺼짐 · 지후 님의 개인 구독 · 지후 님만 부를 수 있어요',
      '문의 중 · 내 구독 · 나만 부를 수 있어요',
      '팀 API 키 · 팀원 누구나',
    ]);
    // 말줄임이 어디서 자르든 앞 12자 안에 둘을 가르는 말이 있다.
    expect(lines[0].slice(0, 5)).toBe('맥 꺼짐 ');
    expect(lines[1].slice(0, 5)).toBe('문의 중 ');
    const label = screen.getAllByTestId('mention-option')[1].props.accessibilityLabel as string;
    expect(label).toContain(mentionAnnotation(koFm, pausedMine, VIEWER)?.line);
  });

  it('두 줄 크기에서는 본래 순서다', () => {
    composer([pausedMine]);
    openSheet();
    expect(screen.getByTestId('mention-agent-line').props.children).toBe(
      mentionAnnotation(koFm, pausedMine, VIEWER)?.line,
    );
  });

  it('한 행만 보이는 큰 글자에서 「아래에 더 있다」 표지가 서고, 끝까지 내리면 사라진다', () => {
    setWindow({fontScale: 3.571, height: 667});
    composer([teamKey, mineSub, otherSub, otherKey, pausedMine]);
    openSheet();
    const row = mentionRowHeight(3.571, true);
    expect(mentionSheetMaxHeight(3.571, 667, true)).toBe(row);
    expect(screen.getByTestId('mention-more-cue', HIDDEN)).toBeTruthy();
    const list = within(screen.getByTestId('mention-list'));
    expect(list.getByTestId('mention-more-cue', HIDDEN).props.pointerEvents).toBe('none');
    const scroll = screen.UNSAFE_getByType(require('react-native').ScrollView);
    fireEvent.scroll(scroll, {
      nativeEvent: {contentOffset: {y: 0}, layoutMeasurement: {height: row}, contentSize: {height: row * 5}},
    });
    expect(screen.getByTestId('mention-more-cue', HIDDEN)).toBeTruthy();
    fireEvent.scroll(scroll, {
      nativeEvent: {contentOffset: {y: row * 4}, layoutMeasurement: {height: row}, contentSize: {height: row * 5}},
    });
    expect(screen.queryByTestId('mention-more-cue', HIDDEN)).toBeNull();
  });

  it('여러 행이 보이는 시트와 후보가 하나뿐인 시트에는 표지가 없다 (실패할 수 있는 가드)', () => {
    const first = composer([teamKey, mineSub, otherSub]);
    openSheet();
    expect(screen.queryByTestId('mention-more-cue', HIDDEN)).toBeNull();
    first.unmount();
    setWindow({fontScale: 3.571, height: 667});
    composer([otherSub]);
    openSheet();
    expect(screen.queryByTestId('mention-more-cue', HIDDEN)).toBeNull();
  });

  it('큰 글자에서는 핵심 절이 문장 앞에 서서 두 줄 말줄임이 먹지 못한다', () => {
    expect(noticeEssentialFirst(1)).toBe(false);
    expect(noticeEssentialFirst(1.3)).toBe(false);
    expect(noticeEssentialFirst(2.143)).toBe(true);
    setWindow({fontScale: 3.143});
    const large = composer([otherSub]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 ');
    const notice = screen.getByTestId('composer-agent-notice');
    expect(notice.props.children).toBe(composerAgentNotice(koFm, [otherSub], VIEWER, {essentialFirst: true}));
    expect(notice.props.children.startsWith('보내도 답하지 않아요.')).toBe(true);
    // 같은 사실이다: 순서만 다르다.
    expect(notice.props.children).toContain('지후 님만 부를 수 있어요.');
    // 표준 크기에서는 본래 문장이다.
    large.unmount();
    setWindow({fontScale: 1});
    composer([pausedMine]);
    fireEvent.changeText(screen.getByTestId('composer-input'), '@pm 안녕 ');
    expect(screen.getByTestId('composer-agent-notice').props.children).toBe(
      composerAgentNotice(koFm, [pausedMine], VIEWER),
    );
  });

  it('한 줄이 서면 iOS 에서는 직접 알리고, 같은 말은 다시 알리지 않는다', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    announce.mockClear();
    const os = Platform.OS;
    expect(os).toBe('ios');
    composer([otherSub]);
    const input = screen.getByTestId('composer-input');
    fireEvent.changeText(input, '@sj 안');
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(composerAgentNotice(koFm, [otherSub], VIEWER));
    fireEvent.changeText(input, '@sj 안녕');
    expect(announce).toHaveBeenCalledTimes(1);
    fireEvent.changeText(input, '안녕');
    fireEvent.changeText(input, '@sj 다시');
    expect(announce).toHaveBeenCalledTimes(2);
    announce.mockRestore();
  });

  it('Android 에서는 live region 이 읽으므로 겹쳐 알리지 않는다', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    announce.mockClear();
    const original = Platform.OS;
    Object.defineProperty(Platform, 'OS', {get: () => 'android', configurable: true});
    try {
      composer([otherSub]);
      fireEvent.changeText(screen.getByTestId('composer-input'), '@sj 안녕 ');
      expect(announce).not.toHaveBeenCalled();
      expect(screen.getByTestId('composer-agent-notice').props.accessibilityLiveRegion).toBe('polite');
    } finally {
      Object.defineProperty(Platform, 'OS', {get: () => original, configurable: true});
      announce.mockRestore();
    }
  });

  it('잠긴 행은 disabled 가 아니라 힌트로 말한다 — 고를 수 있기 때문이다', () => {
    composer([teamKey, otherSub, otherKey, mineSub]);
    openSheet();
    const rows = screen.getAllByTestId('mention-option');
    expect(rows[0].props.accessibilityHint).toBeUndefined();
    expect(rows[3].props.accessibilityHint).toBeUndefined();
    expect(rows[1].props.accessibilityHint).toBe(koFm(MENTION_LOCKED_HINT_KEY));
    expect(rows[2].props.accessibilityHint).toBe(koFm(MENTION_LOCKED_HINT_KEY));
    expect(koFm(MENTION_LOCKED_HINT_KEY)).toBe('고를 수는 있어요. 보내도 답하지 않아요.');
    // `disabled` 로 말하면 VoiceOver 가 「흐림」이라 읽어 선택까지 막힌 것처럼 들린다.
    expect(rows[1].props.accessibilityState?.disabled).not.toBe(true);
    fireEvent.press(rows[1]);
    expect(screen.getByTestId('composer-input').props.value).toBe('@sj ');
  });
});

// ADR-0201 증보 v2 H2-8 (#3893): 도우미 별칭이 시트에 뜨고, 넣는 글자는 @oort 다.
describe('멘션 시트 — 도우미 별칭', () => {
  const helper = member({
    handle: 'oort-helper',
    displayName: 'oort 도우미',
    aliases: ['oort', '오르트', 'claude'],
  });

  it('@오르 에 도우미가 「@oort · @오르트」로 뜨고, 고르면 @oort 를 넣는다', () => {
    composer([human, helper]);
    openSheet('@오르');
    const rows = screen.getAllByTestId('mention-option');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('@oort · @오르트')).toBeTruthy();
    expect(rows[0].props.accessibilityLabel).toContain('oort 도우미 @oort · @오르트');
    fireEvent.press(rows[0]);
    expect(screen.getByTestId('composer-input').props.value).toBe('@oort ');
  });

  it('별칭이 없는 서버에서는 예전처럼 @핸들이다', () => {
    composer([human, {...helper, aliases: undefined}]);
    openSheet('@oo');
    const rows = screen.getAllByTestId('mention-option');
    expect(within(rows[0]).getByText('@oort-helper')).toBeTruthy();
    fireEvent.press(rows[0]);
    expect(screen.getByTestId('composer-input').props.value).toBe('@oort-helper ');
  });
});
