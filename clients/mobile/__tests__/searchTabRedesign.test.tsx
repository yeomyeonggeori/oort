import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {Dimensions, Image, ScrollView, StyleSheet, Text} from 'react-native';
import {cleanup, fireEvent, screen, within} from '@testing-library/react-native';

import {contrast} from '@momo/core/design/color';
import type {LocalePreference} from '@momo/core/i18n/locale';
import type {LocalePreferencePort} from '@momo/core/i18n/preferences';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import {SearchFileSpecimen, SearchSurface} from '../measure/searchSurfaces';
import {CONV_ICONS, HOME_ICONS} from '../src/design/icons';
import {FixedScheme} from '../src/design/theme';
import {
  darkPalette,
  FEED_ROW,
  font,
  lightPalette,
  line,
  SEARCH_CHROME,
  TOUCH_TARGET,
} from '../src/design/tokens';
import {SEARCH_KINDS} from '../src/features/search/localSearch';
import {SCOPE_CHIP_TOKEN, splitScopeChipTemplate} from '../src/features/search/SearchRows';
import {
  __resetSearchRecentsCache,
  recentsFor,
  recentsScope,
  rememberConversation,
  rememberSearch,
} from '../src/features/search/searchRecents';
import {createMobileLocaleController, type MobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import SearchScreen, {SearchView} from '../src/screens/SearchScreen';
import {SessionProvider} from '../src/session/useSession';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {
  callsTo,
  installFetch,
  jsonResponse,
  member,
  renderWithQuery,
  resetSession,
  SELF_ID,
  selfMember,
  settle,
  signIn,
  WS_ID,
} from './testkit';

jest.mock('@momo/core/lib/api', () => {
  const actual = jest.requireActual('@momo/core/lib/api');
  return {...actual, searchMessages: jest.fn()};
});

const {searchMessages} = require('@momo/core/lib/api') as {
  searchMessages: jest.Mock;
};

// =============================================================================
// #7513 IFS-3 검색 탭 개편 계약 시험 (P2-1~P2-5 · S1~S4 · Q10~Q13 · AC1~AC7).
// =============================================================================

const t = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const ME = selfMember({displayName: '한지후', handle: 'jihu'});

function makePerson(
  n: number,
  displayName: string,
  handle: string,
  kind: 'human' | 'agent' = 'human',
): RosterMember {
  return member({
    id: `bbbbbbbb-0000-4000-8000-0000000000${n.toString(16).padStart(2, '0')}`,
    workspaceId: WS_ID,
    kind,
    displayName,
    handle,
  });
}

function makeChannel(n: number, name: string, kind: Channel['kind'] = 'public'): Channel {
  return {
    id: `cccccccc-0000-4000-8000-0000000000${n.toString(16).padStart(2, '0')}`,
    workspaceId: WS_ID,
    kind,
    name,
    muted: false,
  };
}

const P_INTERN = makePerson(1, '김인턴', 'kim-intern', 'agent');
const P_DAON = makePerson(2, '다온', 'daon');
const P_HARU = makePerson(3, '하루', 'haru');
const P_LUNA = makePerson(4, '루나', 'luna');
const P_LUNA_BOT = makePerson(5, '루나 도우미', 'luna-helper', 'agent');
const P_SAEBOM = makePerson(6, '새봄', 'saebom');
const P_EXTRA1 = makePerson(7, '여울', 'yeoul');
const P_EXTRA2 = makePerson(8, '바다', 'bada');
const P_LUNA_3 = makePerson(9, '루나-둘', 'luna-2');
const P_LUNA_4 = makePerson(10, '루나-셋', 'luna-3');

const FULL_ROSTER: RosterMember[] = [
  member({id: SELF_ID, workspaceId: WS_ID, displayName: '한지후', handle: 'jihu'}),
  P_INTERN,
  P_DAON,
  P_HARU,
  P_LUNA,
  P_LUNA_BOT,
  P_SAEBOM,
  P_EXTRA1,
  P_EXTRA2,
  P_LUNA_3,
  P_LUNA_4,
];

const CH_LAUNCH = makeChannel(1, '출시-준비', 'public');
const CH_DESIGN_REVIEW = makeChannel(2, '디자인-리뷰', 'public');
const CH_LUNA_PRIV = makeChannel(3, '루나-디자인', 'private');
const CH_LUNA_PROJ = makeChannel(4, '루나-프로젝트', 'public');
const CH_LUNA_3 = makeChannel(5, '루나-qa', 'public');
const CH_LUNA_4 = makeChannel(6, '루나-일정', 'public');
const CH_LONG_NAME = makeChannel(7, '루나-design-system-릴리스-노트-자동화-안내', 'public');

const DM_LUNA: Channel = {
  id: 'dddddddd-0000-4000-8000-000000000001',
  workspaceId: WS_ID,
  kind: 'dm',
  memberIds: [SELF_ID, P_LUNA.id],
  muted: false,
};

const FULL_CHANNELS: Channel[] = [
  CH_LAUNCH,
  CH_DESIGN_REVIEW,
  CH_LUNA_PRIV,
  CH_LUNA_PROJ,
  CH_LUNA_3,
  CH_LUNA_4,
  CH_LONG_NAME,
  DM_LUNA,
];

const scopeKey = recentsScope(WS_ID, SELF_ID);

function makeHit(n: number, channelId: string, authorId = P_HARU.id) {
  return {
    channelId,
    messageId: `hit-${n}`,
    seq: 100 + n,
    authorMemberId: authorId,
    createdAtMs: Date.UTC(2026, 10, 5, 3, 0, 0),
    snippet: '루나 쪽 배포는 내일 오전으로 잡았어요. 확인 부탁해요.',
    matchOffset: 0,
  };
}

function makePort(initial: LocalePreference): LocalePreferencePort {
  let stored: LocalePreference = initial;
  return {
    readPreference: () => stored,
    writePreference: next => {
      stored = next;
    },
    readDevice: () => ({languages: [initial === 'system' ? 'ko-KR' : initial], timeZone: 'Asia/Seoul'}),
  };
}

const defaultWindow = Dimensions.get('window');

function setWindow(width: number, fontScale: number) {
  Dimensions.set({
    window: {...defaultWindow, width, fontScale},
    screen: {...defaultWindow, width, fontScale},
  });
}

let activeController: MobileLocaleController | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  setWindow(402, 1.0);
  searchMessages.mockReset();
  searchMessages.mockResolvedValue({hits: []});
  resetSession();
  signIn(ME);
  __resetSearchRecentsCache();
});

afterEach(() => {
  activeController?.dispose();
  activeController = null;
  setWindow(defaultWindow.width, defaultWindow.fontScale);
  jest.useRealTimers();
  cleanup();
});

async function mountSearch(locale: LocalePreference = 'ko-KR') {
  const onOpenResult = jest.fn();
  const network = installFetch(url => {
    if (url.includes('/roster')) return jsonResponse(200, {members: FULL_ROSTER});
    if (url.endsWith('/dms')) return jsonResponse(200, {channel: DM_LUNA, created: false});
    if (url.includes('/channels')) return jsonResponse(200, {channels: FULL_CHANNELS});
    return undefined;
  });
  const controller = await createMobileLocaleController({
    port: makePort(locale),
    initializeIntl: () => undefined,
  });
  activeController = controller;
  renderWithQuery(
    <MobileLocaleProvider createController={async () => controller}>
      <SessionProvider member={ME}>
        <SearchScreen onOpenResult={onOpenResult} />
      </SessionProvider>
    </MobileLocaleProvider>,
  );
  await settle(50);
  return {onOpenResult, network, controller};
}

// 디바운스(250ms)가 지나 요청이 나가는 틱 + 응답이 화면에 그려지는 틱 두 박자.
async function searched() {
  await settle(300);
  await settle(100);
}

describe('AC1: 검색 머리(30/36pt · X 0개)와 입력 중 칸 안 지우기 1개', () => {
  it('첫 화면에 「검색」 30/36pt 큰 제목과 입력칸이 서고, 왼쪽 위 X 는 0개이며, 입력 중 칸 안 지우기 1개만 검색어를 지운다', async () => {
    await mountSearch();

    const title = screen.getByTestId('search-title');
    expect(title).toHaveTextContent(t('search.header.title'));
    const titleStyle = StyleSheet.flatten(title.props.style);
    expect(titleStyle.fontSize).toBe(font.display);
    expect(titleStyle.lineHeight).toBe(line.display);
    expect(titleStyle.fontSize).toBe(30);
    expect(titleStyle.lineHeight).toBe(36);

    // 왼쪽 위 X 는 0개, 비어 있을 때 칸 안 지우기도 0개, 네이티브 중복 지우기도 끈다.
    expect(screen.queryByTestId('search-exit')).toBeNull();
    expect(screen.queryByTestId('search-clear')).toBeNull();
    expect(screen.getByTestId('search-input').props.clearButtonMode).toBe('never');

    // 입력 시작: 큰 제목이 접히고 칸 안 지우기 1개가 선다.
    fireEvent.changeText(screen.getByTestId('search-input'), '루나');
    expect(screen.queryByTestId('search-title')).toBeNull();
    expect(screen.queryByTestId('search-exit')).toBeNull();
    expect(screen.getAllByTestId('search-clear')).toHaveLength(1);

    // 칸 안 지우기를 누르면 검색어만 지우고 큰 제목이 돌아온다.
    fireEvent.press(screen.getByTestId('search-clear'));
    expect(screen.getByTestId('search-input').props.value).toBe('');
    expect(screen.queryByTestId('search-clear')).toBeNull();
    expect(screen.getByTestId('search-title')).toBeTruthy();
  });
});

describe('AC2: 최근 연 대화 · 최근 검색 바탕 카드 · 범위 재검색 · 한 줄 지우기 · 모두 지우기', () => {
  it('기록이 있으면 최근 연 대화와 바탕 카드 안 최근 검색을 보이고, 범위 재검색 · 한 줄 지우기 · 모두 지우기가 최근 연 대화를 보존한다', async () => {
    rememberConversation(scopeKey, CH_LAUNCH.id);
    rememberConversation(scopeKey, DM_LUNA.id);
    rememberSearch(scopeKey, '배포 일정', CH_LAUNCH.id);
    rememberSearch(scopeKey, '루나');
    searchMessages.mockResolvedValue({hits: [makeHit(1, CH_LAUNCH.id)]});

    await mountSearch();

    // 기록이 있으므로 제안은 숨고 최근 묶음만 선다.
    expect(screen.queryByTestId('search-suggest-channels')).toBeNull();
    expect(screen.queryByTestId('search-suggest-people')).toBeNull();
    expect(screen.getByTestId('search-recent-conversations')).toBeTruthy();
    expect(screen.getByTestId('search-recent-searches-card')).toBeTruthy();

    // 범위 있는 최근 검색을 누르면 같은 범위(메시지 칩 + #출시-준비)로 즉시 다시 찾는다.
    const rows = screen.getAllByTestId('search-recent-search');
    expect(rows).toHaveLength(2);
    const scopedRow = rows.find(row => within(row).queryByTestId('search-recent-scope') !== null);
    expect(scopedRow).toBeTruthy();
    fireEvent.press(scopedRow!);

    expect(screen.getByTestId('search-input').props.value).toBe('배포 일정');
    expect(screen.getByTestId('search-kind-messages').props.accessibilityState.selected).toBe(true);
    expect(screen.getByTestId('search-scope-chosen')).toHaveTextContent(
      t('search.scope.chosenChip', {name: '출시-준비'}),
    );
    await settle(100);
    expect(searchMessages).toHaveBeenLastCalledWith(
      WS_ID,
      '배포 일정',
      expect.objectContaining({channelId: CH_LAUNCH.id}),
    );

    // 입력을 비우고 돌아와 한 줄 지우기 → 1건만 빠지고, 모두 지우기 → 최근 검색 0 · 최근 연 대화 그대로.
    fireEvent.press(screen.getByTestId('search-clear'));
    expect(screen.getAllByTestId('search-recent-remove')).toHaveLength(2);
    fireEvent.press(screen.getAllByTestId('search-recent-remove')[0]);
    expect(screen.getAllByTestId('search-recent-search')).toHaveLength(1);

    fireEvent.press(screen.getByTestId('search-recent-clear'));
    expect(screen.queryByTestId('search-recent-searches')).toBeNull();
    expect(screen.getByTestId('search-recent-conversations')).toBeTruthy();
    expect(recentsFor(scopeKey).searches).toEqual([]);
    expect(recentsFor(scopeKey).conversations).toEqual([DM_LUNA.id, CH_LAUNCH.id]);
  });
});

describe('AC3: 기록 없음 제안(내 채널 최대 4 · 사람 최대 6 · 추가 요청 0)과 1자 메시지 요청 0', () => {
  it('기록이 없으면 이미 받은 내 채널 4개(홈 순서)와 사람 6명(나 제외)을 추가 요청 0회로 제안하고 1자 메시지 요청은 0회다', async () => {
    const {network, onOpenResult} = await mountSearch();
    const initialFetches = network.mock.calls.length;

    // 내 채널 최대 4개(홈 목록 순서) · 바탕 카드 안.
    expect(screen.getByTestId('search-suggest-channels-card')).toBeTruthy();
    const suggestedChannels = screen.getAllByTestId(/^search-suggest-channel-/);
    expect(suggestedChannels).toHaveLength(4);
    expect(suggestedChannels.map(n => n.props.testID)).toEqual([
      `search-suggest-channel-${CH_LAUNCH.id}`,
      `search-suggest-channel-${CH_DESIGN_REVIEW.id}`,
      `search-suggest-channel-${CH_LUNA_PRIV.id}`,
      `search-suggest-channel-${CH_LUNA_PROJ.id}`,
    ]);

    // 사람 최대 6명(나 제외), 낭독에서 에이전트 · 사람 구분.
    const suggestedPeople = screen.getAllByTestId(/^search-suggest-person-/);
    expect(suggestedPeople).toHaveLength(6);
    expect(screen.queryByTestId('search-suggest-person-jihu')).toBeNull();
    expect(screen.getByTestId('search-suggest-person-kim-intern').props.accessibilityLabel).toContain(
      '에이전트',
    );
    expect(screen.getByTestId('search-suggest-person-daon').props.accessibilityLabel).toContain(
      '사람',
    );

    // 제안용 추가 요청 0회, 메시지 요청 0회, 2자 안내 노출.
    expect(network.mock.calls.length).toBe(initialFetches);
    expect(searchMessages).not.toHaveBeenCalled();
    expect(screen.getByTestId('search-idle')).toHaveTextContent(t('search.state.shortHintMessages'));

    // 제안 채널 누르면 바로 열림.
    fireEvent.press(screen.getByTestId(`search-suggest-channel-${CH_LAUNCH.id}`));
    expect(onOpenResult).toHaveBeenCalledWith(CH_LAUNCH.id, CH_LAUNCH.name);

    // 1자 입력 시 메시지 요청 0회 + 2자 안내.
    fireEvent.changeText(screen.getByTestId('search-input'), '루');
    await searched();
    expect(searchMessages).not.toHaveBeenCalled();
    expect(screen.getByTestId('search-too-short')).toHaveTextContent(
      t('search.state.shortHintMessages'),
    );
  });
});

describe('AC4: 4칩 · 전체 카드 3개 순서(채널→사람→메시지) · S1~S3 대조', () => {
  it('전체는 채널→사람→메시지 순 최대 3개 카드(각 최대 3줄)이고 자물쇠·핸들·에이전트·2줄 발췌를 지킨다', async () => {
    searchMessages.mockResolvedValue({
      hits: [1, 2, 3, 4].map(n => makeHit(n, CH_LAUNCH.id)),
    });
    await mountSearch();

    expect(screen.getAllByTestId(/^search-kind-/).map(n => n.props.testID)).toEqual([
      'search-kind-all',
      'search-kind-messages',
      'search-kind-channels',
      'search-kind-people',
    ]);

    fireEvent.changeText(screen.getByTestId('search-input'), '루나');
    await searched();

    // 3개 바탕 카드와 순서(채널 → 사람 → 메시지).
    const cardIds = ['search-card-channels', 'search-card-people', 'search-card-messages'];
    const serialized = JSON.stringify(screen.toJSON());
    const positions = cardIds.map(id => {
      const idx = serialized.indexOf(id);
      expect(idx).toBeGreaterThan(-1);
      return idx;
    });
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    // 각 카드 최대 3건.
    expect(screen.getAllByTestId(/^search-channel-/)).toHaveLength(3);
    expect(screen.getAllByTestId(/^search-person-/)).toHaveLength(3);
    expect(screen.getAllByTestId('search-result')).toHaveLength(3);

    // 비공개 채널 자물쇠 아이콘 · 공개 채널 해시 아이콘 대조.
    const privateRow = screen.getByTestId(`search-channel-${CH_LUNA_PRIV.id}`);
    const privateImages = within(privateRow).UNSAFE_getAllByType(Image);
    expect(privateImages.some(img => img.props.source === HOME_ICONS.lock)).toBe(true);
    expect(within(privateRow).getByTestId('feed-row-source')).toHaveTextContent(
      t('search.row.privateChannelSubtitle'),
    );

    const publicRow = screen.getByTestId(`search-channel-${CH_LUNA_PROJ.id}`);
    const publicImages = within(publicRow).UNSAFE_getAllByType(Image);
    expect(publicImages.some(img => img.props.source === HOME_ICONS.hash)).toBe(true);

    // 사람 핸들 · 에이전트 표시 대조.
    const humanRow = screen.getByTestId('search-person-luna');
    expect(within(humanRow).getByTestId('person-source-text')).toHaveTextContent('@luna');
    expect(humanRow.props.accessibilityLabel).toContain('사람');

    const agentRow = screen.getByTestId('search-person-luna-helper');
    expect(within(agentRow).getByTestId('person-source-text')).toHaveTextContent('에이전트 · @luna-helper');
    expect(agentRow.props.accessibilityLabel).toContain('에이전트');

    // 메시지 글쓴이 · 출처 · 날짜 · 기본 글자 최대 2줄 발췌 대조.
    const firstMsg = screen.getAllByTestId('search-result')[0];
    expect(firstMsg).toHaveTextContent('하루', {exact: false});
    expect(within(firstMsg).getByTestId('feed-row-source')).toHaveTextContent('#출시-준비');
    expect(within(firstMsg).getByTestId('feed-row-time')).toHaveTextContent('2026. 11. 5.');
    const snippetTexts = within(firstMsg)
      .UNSAFE_getAllByType(Text)
      .filter(node => node.props.numberOfLines === 2);
    expect(snippetTexts.length).toBeGreaterThanOrEqual(1);
  });
});

describe('AC5: 한 대화 0건 안내 + 「모든 대화에서 찾기」 1회로 검색어 유지·범위만 해제', () => {
  it('한 대화에서 0건이면 범위와 검색어를 안내하고 「모든 대화에서 찾기」 1회로 검색어를 유지한 채 범위만 푼다', async () => {
    searchMessages
      .mockResolvedValueOnce({hits: []})
      .mockResolvedValueOnce({hits: [makeHit(9, CH_LUNA_PROJ.id)]});
    await mountSearch();

    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);

    fireEvent.changeText(screen.getByTestId('search-input'), '회의록2');
    await searched();

    const empty = screen.getByTestId('search-empty');
    expect(empty).toHaveTextContent(
      t('search.state.noResultsIn', {where: '#출시-준비', query: '회의록2'}),
      {exact: false},
    );
    expect(empty).toHaveTextContent(t('search.state.scopeNote'), {exact: false});

    // 「모든 대화에서 찾기」 1회 누름 → 검색어 유지, 범위만 해제, 전체 대화 재검색.
    const clearScopeBtn = screen.getByTestId('search-empty-clear-scope');
    expect(clearScopeBtn).toHaveTextContent(t('search.state.searchAllConversations'));
    fireEvent.press(clearScopeBtn);
    await searched();

    expect(screen.getByTestId('search-input').props.value).toBe('회의록2');
    expect(screen.getByTestId('search-kind-messages').props.accessibilityState.selected).toBe(true);
    expect(screen.queryByTestId('search-scope-chosen')).toBeNull();
    expect(searchMessages.mock.lastCall?.[1]).toBe('회의록2');
    expect(searchMessages.mock.lastCall?.[2]).not.toHaveProperty('channelId');
    expect(screen.getAllByTestId('search-result')).toHaveLength(1);
  });
});

describe('AC6: S4 시험용 틀만 두고 실제 파일 칩 · 파일 결과 · 파일 검색 요청은 각 0개', () => {
  it('S4 시험용 틀은 파일 타일·강조·출처·날짜·메타·낭독을 렌더한다', async () => {
    const controller = await createMobileLocaleController({
      port: makePort('ko-KR'),
      initializeIntl: () => undefined,
    });
    activeController = controller;
    renderWithQuery(
      <MobileLocaleProvider createController={async () => controller}>
        <SearchSurface which="s4" />
      </MobileLocaleProvider>,
    );
    await settle(25);

    const row = screen.getByTestId('search-s4-specimen');
    expect(within(row).getByTestId('feed-lead-tile-file', {includeHiddenElements: true})).toBeTruthy();
    expect(within(row).getByTestId('search-s4-match')).toHaveTextContent('루나');
    expect(within(row).getByTestId('feed-row-source')).toHaveTextContent('다온 · #루나-프로젝트');
    expect(within(row).getByTestId('feed-row-time')).toHaveTextContent('2026. 11. 4.');
    expect(row).toHaveTextContent('PDF · 2.4MB', {exact: false});
    expect(String(row.props.accessibilityLabel).trim()).not.toBe('');
  });

  it('실제 검색 탭에는 파일 칩 · 파일 결과 · 파일 검색 요청이 모두 0개다', async () => {
    expect(SEARCH_KINDS).toEqual(['all', 'messages', 'channels', 'people']);
    expect(SEARCH_KINDS).not.toContain('files');

    const {network} = await mountSearch();
    expect(screen.queryByTestId('search-kind-files')).toBeNull();
    expect(screen.queryByTestId('search-s4-specimen')).toBeNull();

    fireEvent.changeText(screen.getByTestId('search-input'), '루나');
    await searched();
    expect(screen.queryByTestId('search-s4-specimen')).toBeNull();
    expect(callsTo(network, '/files')).toBe(0);

    for (const rel of [
      '../src/screens/SearchScreen.tsx',
      '../src/features/search/localSearch.ts',
      '../src/features/search/useMessageSearch.ts',
      '../src/features/search/useSearchWiring.ts',
    ]) {
      const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      expect(src).not.toContain("icon: 'file'");
      expect(src).not.toContain('SearchFileSpecimen');
      expect(src).not.toContain('searchFiles');
    }
  });
});

describe('AC7: 7개 언어 사전 · 영어 화면 한글 0건 · AX5 가려진 조작 0건', () => {
  const NEW_KEYS = [
    'search.header.title',
    'search.suggest.channels',
    'search.state.searchAllConversations',
    'search.recent.removeLabel',
    'search.recent.removeInLabel',
    'search.row.fileLabel',
  ] as const;

  it('새 문구 키 6종이 7개 언어 사전 모두에 비지 않고 들어 있다', () => {
    const locales = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
    for (const locale of locales) {
      const filePath = path.join(
        __dirname,
        '../../../packages/momo-core/src/i18n/catalogs',
        locale,
        'search.json',
      );
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>;
      for (const key of NEW_KEYS) {
        expect(typeof data[key]).toBe('string');
        expect(data[key].trim()).not.toBe('');
      }
    }
  });

  it('영어(en-US) 화면에서 첫 화면(제안 · 최근) · 입력 중 · 한 대화 0건 · S4 틀 모두 새로 남은 한글 문구가 0건이다', async () => {
    const controller = await createMobileLocaleController({
      port: makePort('en-US'),
      initializeIntl: () => undefined,
    });
    activeController = controller;
    const enPeople = [
      member({id: SELF_ID, workspaceId: WS_ID, displayName: 'Alex', handle: 'alex'}),
      makePerson(1, 'Intern Bot', 'intern-bot', 'agent'),
      makePerson(2, 'Mina', 'mina'),
    ];
    const enChannels = [
      makeChannel(1, 'launch-prep', 'public'),
      makeChannel(2, 'design-priv', 'private'),
    ];
    const enDir = makeDirectory(enPeople);

    const baseSearch = {
      query: '',
      setQuery: () => {},
      setQueryNow: () => {},
      phase: 'idle' as const,
      settledQuery: '',
      hits: [],
      hasMore: false,
      loadingMore: false,
      loadMore: () => {},
      retry: () => {},
    };

    const collectStrings = (node: unknown, out: string[] = []): string[] => {
      if (typeof node === 'string') {
        out.push(node);
      } else if (Array.isArray(node)) {
        for (const item of node) collectStrings(item, out);
      } else if (node !== null && typeof node === 'object') {
        const obj = node as {props?: Record<string, unknown>; children?: unknown};
        if (typeof obj.props?.accessibilityLabel === 'string') out.push(obj.props.accessibilityLabel);
        if (typeof obj.props?.accessibilityHint === 'string') out.push(obj.props.accessibilityHint);
        if (typeof obj.props?.placeholder === 'string') out.push(obj.props.placeholder);
        if (obj.children !== undefined) collectStrings(obj.children, out);
      }
      return out;
    };

    const assertNoHangul = () => {
      const joined = collectStrings(screen.toJSON()).join('\n');
      expect(joined).not.toMatch(/[가-힣]/);
    };

    // 1) 제안 첫 화면 (P2-2)
    const view = renderWithQuery(
      <MobileLocaleProvider createController={async () => controller}>
        <SearchView
          search={baseSearch}
          directory={enDir}
          kind="all"
          onKind={() => {}}
          onSubmit={() => {}}
          inputLabel="Search messages"
          scope={null}
          onPickScope={() => {}}
          onClearScope={() => {}}
          channels={[]}
          people={[]}
          suggestedChannels={enChannels}
          suggestedPeople={enPeople.slice(1)}
          localPending={false}
          recentTiles={[]}
          recentSearches={[]}
          onOpenRecent={() => {}}
          onPickRecentSearch={() => {}}
          onRemoveRecentSearch={() => {}}
          onClearRecentSearches={() => {}}
          onOpenChannel={() => {}}
          onOpenPerson={() => {}}
          renderMessage={() => <Text />}
          dmFailure={null}
          clearance={0}
        />
      </MobileLocaleProvider>,
    );
    await settle(25);
    assertNoHangul();

    // 2) 최근 첫 화면 (P2-1)
    view.rerender(
      <MobileLocaleProvider createController={async () => controller}>
        <SearchView
          search={baseSearch}
          directory={enDir}
          kind="all"
          onKind={() => {}}
          onSubmit={() => {}}
          inputLabel="Search messages"
          scope={null}
          onPickScope={() => {}}
          onClearScope={() => {}}
          channels={[]}
          people={[]}
          suggestedChannels={[]}
          suggestedPeople={[]}
          localPending={false}
          recentTiles={[{channelId: enChannels[0].id, title: 'launch-prep', kind: 'channel', peerId: null}]}
          recentSearches={[{query: 'roadmap', channelId: enChannels[0].id, scope: {title: 'launch-prep', isPrivate: false}}]}
          onOpenRecent={() => {}}
          onPickRecentSearch={() => {}}
          onRemoveRecentSearch={() => {}}
          onClearRecentSearches={() => {}}
          onOpenChannel={() => {}}
          onOpenPerson={() => {}}
          renderMessage={() => <Text />}
          dmFailure={null}
          clearance={0}
        />
      </MobileLocaleProvider>,
    );
    assertNoHangul();

    // 3) 한 대화 0건 (P2-5) + S4 틀
    view.rerender(
      <MobileLocaleProvider createController={async () => controller}>
        <>
          <SearchView
            search={{...baseSearch, query: 'minutes2', settledQuery: 'minutes2', phase: 'empty'}}
            directory={enDir}
            kind="messages"
            onKind={() => {}}
            onSubmit={() => {}}
            inputLabel="Search messages"
            scope={{id: enChannels[0].id, title: 'launch-prep', isPrivate: false}}
            onPickScope={() => {}}
            onClearScope={() => {}}
            channels={[]}
            people={[]}
            localPending={false}
            recentTiles={[]}
            recentSearches={[]}
            onOpenRecent={() => {}}
            onPickRecentSearch={() => {}}
            onRemoveRecentSearch={() => {}}
            onClearRecentSearches={() => {}}
            onOpenChannel={() => {}}
            onOpenPerson={() => {}}
            renderMessage={() => <Text />}
            dmFailure={null}
            clearance={0}
          />
          <SearchFileSpecimen
            fileName="roadmap.pdf"
            ranges={[[0, 7]]}
            source="Mina · #launch-prep"
            date="2026. 11. 4."
            meta="PDF · 2.4MB"
          />
        </>
      </MobileLocaleProvider>,
    );
    assertNoHangul();
  });

  it.each([
    ['402pt AX5', 402, 3.571],
    ['375pt AX5', 375, 3.571],
  ] as const)('가장 큰 글자(%s)에서도 지우기 · 칩 · 최근 지우기 · 범위 해제 조작이 가려지거나 잘리지 않는다', async (_label, width, fontScale) => {
    setWindow(width, fontScale);
    rememberConversation(scopeKey, CH_LAUNCH.id);
    rememberSearch(scopeKey, '배포 일정', CH_LAUNCH.id);
    searchMessages.mockResolvedValue({hits: []});
    await mountSearch();

    // 첫 화면(최근): 모두 지우기 · 한 줄 지우기 조작 노출 + 44pt 이상 터치 영역.
    const clearAll = screen.getByTestId('search-recent-clear');
    const removeBtn = screen.getByTestId('search-recent-remove');
    expect(StyleSheet.flatten(clearAll.props.style)?.display).not.toBe('none');
    expect(StyleSheet.flatten(removeBtn.props.style).minHeight ?? StyleSheet.flatten(removeBtn.props.style).height).toBeGreaterThanOrEqual(
      TOUCH_TARGET,
    );
    expect(screen.getAllByTestId(/^search-kind-/)).toHaveLength(4);

    // 한 대화 0건: 칸 안 지우기 · 모든 대화에서 찾기 조작 모두 노출.
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);
    fireEvent.changeText(screen.getByTestId('search-input'), '회의록2');
    await searched();

    const clearBtn = screen.getByTestId('search-clear');
    expect(clearBtn.props.hitSlop).toBeGreaterThanOrEqual(12);
    const clearScopeBtn = screen.getByTestId('search-empty-clear-scope');
    expect(StyleSheet.flatten(clearScopeBtn.props.style)?.display).not.toBe('none');
    expect(clearScopeBtn).toHaveTextContent(t('search.state.searchAllConversations'));
  });
});

describe('r1 수리 High ①: 큰 글자 최근 연 대화 · 제안 사람 이름 전체 표시 및 402 AX5 후속 흐름', () => {
  it('기본 글자(1.0)에서는 68pt 가로 얼굴 타일 규격을 유지한다', async () => {
    setWindow(402, 1.0);
    rememberConversation(scopeKey, CH_LAUNCH.id);
    rememberConversation(scopeKey, DM_LUNA.id);
    await mountSearch();

    const recentsBox = screen.getByTestId('search-recent-conversations');
    expect(within(recentsBox).queryByTestId('search-recent-conversations-card')).toBeNull();
    const scrollers = within(recentsBox).UNSAFE_getAllByType(ScrollView);
    expect(scrollers.some(node => node.props.horizontal === true)).toBe(true);

    const tile = screen.getByTestId(`search-recent-conversation-${CH_LAUNCH.id}`);
    expect(StyleSheet.flatten(tile.props.style).width).toBe(SEARCH_CHROME.recentItemWidth);
    const label = within(tile).getByText('출시-준비');
    expect(label.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(label.props.style).width).toBe(SEARCH_CHROME.recentItemWidth);
  });

  it.each([
    ['402pt AX5', 402, 3.571],
    ['375pt AX5', 375, 3.571],
    ['375pt AX1', 375, 1.5],
  ] as const)(
    '큰 글자(%s)에서는 최근 연 대화가 세로 카드 줄로 바뀌어 이름 전체가 68pt에 갇히지 않고 보인다',
    async (_label, width, fontScale) => {
      setWindow(width, fontScale);
      rememberConversation(scopeKey, CH_LAUNCH.id);
      rememberConversation(scopeKey, CH_LONG_NAME.id);
      rememberConversation(scopeKey, DM_LUNA.id);
      await mountSearch();

      const recentsBox = screen.getByTestId('search-recent-conversations');
      expect(within(recentsBox).getByTestId('search-recent-conversations-card')).toBeTruthy();
      expect(
        within(recentsBox)
          .UNSAFE_queryAllByType(ScrollView)
          .filter(node => node.props.horizontal === true),
      ).toHaveLength(0);

      for (const [id, fullName] of [
        [CH_LAUNCH.id, '출시-준비'],
        [CH_LONG_NAME.id, CH_LONG_NAME.name as string],
        [DM_LUNA.id, '루나'],
      ] as const) {
        const row = screen.getByTestId(`search-recent-conversation-${id}`);
        const rowStyle = StyleSheet.flatten(row.props.style);
        expect(rowStyle.flexDirection).toBe('row');
        expect(rowStyle.width).toBeUndefined();
        expect(rowStyle.minHeight).toBeGreaterThanOrEqual(FEED_ROW.minHeight);

        const label = within(row).getByText(fullName);
        const labelStyle = StyleSheet.flatten(label.props.style);
        expect(label.props.numberOfLines).toBeUndefined();
        expect(label.props.lineBreakStrategyIOS).toBe('hangul-word');
        expect(labelStyle.flex).toBe(1);
        expect(labelStyle.minWidth).toBe(0);
        expect(labelStyle.width).toBeUndefined();
      }
    },
  );

  it.each([
    ['402pt AX5', 402, 3.571],
    ['375pt AX5', 375, 3.571],
    ['375pt AX1', 375, 1.5],
  ] as const)(
    '큰 글자(%s)에서는 기록 없음 제안 사람이 세로 카드 줄로 바뀌어 이름 전체가 68pt에 갇히지 않고 보인다',
    async (_label, width, fontScale) => {
      setWindow(width, fontScale);
      await mountSearch();

      const suggestBox = screen.getByTestId('search-suggest-people');
      expect(within(suggestBox).getByTestId('search-suggest-people-card')).toBeTruthy();
      expect(
        within(suggestBox)
          .UNSAFE_queryAllByType(ScrollView)
          .filter(node => node.props.horizontal === true),
      ).toHaveLength(0);

      for (const [handle, fullName] of [
        ['kim-intern', '김인턴'],
        ['luna-helper', '루나 도우미'],
        ['saebom', '새봄'],
      ] as const) {
        const row = screen.getByTestId(`search-suggest-person-${handle}`);
        const rowStyle = StyleSheet.flatten(row.props.style);
        expect(rowStyle.flexDirection).toBe('row');
        expect(rowStyle.width).toBeUndefined();
        expect(rowStyle.minHeight).toBeGreaterThanOrEqual(FEED_ROW.minHeight);

        const label = within(row).getByText(fullName);
        const labelStyle = StyleSheet.flatten(label.props.style);
        expect(label.props.numberOfLines).toBeUndefined();
        expect(label.props.lineBreakStrategyIOS).toBe('hangul-word');
        expect(labelStyle.flex).toBe(1);
        expect(labelStyle.minWidth).toBe(0);
        expect(labelStyle.width).toBeUndefined();
      }
    },
  );

  it('402 가장 큰 글자(AX5)에서 대화 고르기 뒤 ⓧ · 종류 칩 오가기 · 한 줄 지우기 · 모두 지우기를 끝까지 누를 수 있다', async () => {
    setWindow(402, 3.571);
    rememberConversation(scopeKey, CH_LAUNCH.id);
    rememberSearch(scopeKey, '배포 일정', CH_LAUNCH.id);
    rememberSearch(scopeKey, '루나');
    searchMessages.mockResolvedValue({hits: []});
    await mountSearch();

    // 대화 고르기 → 한 대화 0건
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);
    fireEvent.changeText(screen.getByTestId('search-input'), '회의록2');
    await searched();

    expect(screen.getByTestId('search-scope-chosen')).toHaveTextContent(
      t('search.scope.chosenChip', {name: '출시-준비'}),
    );

    // ⓧ로 검색어 비우기 (누름 면 44 이상)
    const clearField = screen.getByTestId('search-clear');
    expect(SEARCH_CHROME.clearBadge + Number(clearField.props.hitSlop) * 2).toBeGreaterThanOrEqual(
      TOUCH_TARGET,
    );
    fireEvent.press(clearField);
    expect(screen.getByTestId('search-input').props.value).toBe('');
    expect(screen.getByTestId('search-title')).toBeTruthy();

    // 종류 칩 오가기(메시지 → 전체 → 메시지)
    fireEvent.press(screen.getByTestId('search-kind-all'));
    expect(screen.getByTestId('search-kind-all').props.accessibilityState.selected).toBe(true);
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    expect(screen.getByTestId('search-kind-messages').props.accessibilityState.selected).toBe(true);
    fireEvent.press(screen.getByTestId('search-kind-all'));

    // 한 줄 지우기(44×44) → 모두 지우기(도출 hitSlop으로 세로 44 이상)
    const removeButtons = screen.getAllByTestId('search-recent-remove');
    expect(removeButtons).toHaveLength(2);
    const removeStyle = StyleSheet.flatten(removeButtons[0].props.style);
    expect(removeStyle.width).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(removeStyle.height).toBeGreaterThanOrEqual(TOUCH_TARGET);
    fireEvent.press(removeButtons[0]);
    expect(screen.getAllByTestId('search-recent-search')).toHaveLength(1);

    const clearAll = screen.getByTestId('search-recent-clear');
    expect(line.label + Number(clearAll.props.hitSlop) * 2).toBeGreaterThanOrEqual(TOUCH_TARGET);
    fireEvent.press(clearAll);
    expect(screen.queryByTestId('search-recent-searches')).toBeNull();
    expect(screen.getByTestId('search-recent-conversations')).toBeTruthy();
  });
});

describe('r1 수리 High ②: P2-5 고른 대화 칩 순서 · 긴 이름 × 화면 안(누름 면 44) · #/× 대비 토큰 4.5:1 이상', () => {
  it('시안 P2-5대로 고른 대화 칩이 「모든 대화」보다 맨 왼쪽에 서고, 미선택 때는 「모든 대화」가 왼쪽에 선다', async () => {
    await mountSearch();
    fireEvent.press(screen.getByTestId('search-kind-messages'));

    // 미선택: [모든 대화] [대화 고르기]
    const unscopedJson = JSON.stringify(screen.toJSON());
    expect(unscopedJson.indexOf('search-scope-all')).toBeLessThan(
      unscopedJson.indexOf('search-scope-pick'),
    );

    // 대화 선택: [#출시-준비 ×] [모든 대화]
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);

    const scopedJson = JSON.stringify(screen.toJSON());
    const chosenIdx = scopedJson.indexOf('search-scope-chosen');
    const allIdx = scopedJson.indexOf('search-scope-all');
    expect(chosenIdx).toBeGreaterThan(-1);
    expect(allIdx).toBeGreaterThan(-1);
    expect(chosenIdx).toBeLessThan(allIdx);
  });

  it.each([
    ['375pt 기본', 375, 1.0],
    ['375pt AX5', 375, 3.571],
    ['402pt AX5', 402, 3.571],
  ] as const)(
    '긴 채널 이름에서도 범위 줄이 가로 스크롤되지 않고 칩 안 이름만 줄임표로 줄며 ×는 늘 화면 안(누름 면 44)에 남는다 (%s)',
    async (_label, width, fontScale) => {
      setWindow(width, fontScale);
      await mountSearch();
      fireEvent.press(screen.getByTestId('search-kind-messages'));
      fireEvent.press(screen.getByTestId('search-scope-pick'));
      fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LONG_NAME.id}`));
      await settle(600);

      // 범위 줄은 고정 View 여야 shrink 가 화면 폭 안에서 칩을 줄인다(ScrollView 금지).
      const scopeRow = screen.getByTestId('search-scope');
      expect(scopeRow.props.horizontal).toBeUndefined();
      expect(String(scopeRow.type)).not.toContain('ScrollView');

      // 고른 대화 칩: flexShrink: 1 + minWidth: 0, 보이는 높이 36 + hitSlop 4×2 = 44.
      const chosen = screen.getByTestId('search-scope-chosen');
      const chosenStyle = StyleSheet.flatten(chosen.props.style);
      expect(chosenStyle.flexShrink).toBe(1);
      expect(chosenStyle.minWidth).toBe(0);
      expect(chosenStyle.minHeight).toBe(FEED_ROW.chipHeight);
      expect(Number(chosenStyle.minHeight) + Number(chosen.props.hitSlop) * 2).toBeGreaterThanOrEqual(
        TOUCH_TARGET,
      );

      // 칩 안 이름만 한 줄 줄임표로 줄어든다.
      const nameNode = within(chosen).getByText(CH_LONG_NAME.name as string);
      const nameStyle = StyleSheet.flatten(nameNode.props.style);
      expect(nameNode.props.numberOfLines).toBe(1);
      expect(nameNode.props.ellipsizeMode).toBe('tail');
      expect(nameStyle.flexShrink).toBe(1);
      expect(nameStyle.minWidth).toBe(0);

      // # 와 × 아이콘은 모두 렌더되고 flexShrink: 0 으로 잘리지 않는다.
      const icons = within(chosen).UNSAFE_getAllByType(Image);
      const hashIcon = icons.find(img => img.props.source === HOME_ICONS.hash);
      const crossIcon = icons.find(img => img.props.source === CONV_ICONS.cross);
      expect(hashIcon).toBeTruthy();
      expect(crossIcon).toBeTruthy();
      expect(StyleSheet.flatten(hashIcon!.props.style).flexShrink).toBe(0);
      expect(StyleSheet.flatten(crossIcon!.props.style).flexShrink).toBe(0);

      // 옆의 「모든 대화」 칩은 줄어들지 않고(flexShrink: 0) 누름 면 44 를 지킨다.
      const allChip = screen.getByTestId('search-scope-all');
      const allStyle = StyleSheet.flatten(allChip.props.style);
      expect(allStyle.flexShrink).toBe(0);
      expect(Number(allStyle.minHeight) + Number(allChip.props.hitSlop) * 2).toBeGreaterThanOrEqual(
        TOUCH_TARGET,
      );

      // 고른 대화 칩을 누르면 범위가 바로 풀린다.
      fireEvent.press(chosen);
      expect(screen.queryByTestId('search-scope-chosen')).toBeNull();
    },
  );

  it.each([
    ['light', lightPalette, false],
    ['dark', darkPalette, false],
    ['light', lightPalette, true],
    ['dark', darkPalette, true],
  ] as const)(
    '고른 대화 칩의 #/자물쇠 · × 아이콘과 글자가 %s 모드(비공개=%s)에서 accentText/accentSurface 토큰으로 대비 4.5:1 이상을 지킨다',
    async (scheme, palette, isPrivate) => {
      const controller = await createMobileLocaleController({
        port: makePort('ko-KR'),
        initializeIntl: () => undefined,
      });
      activeController = controller;
      renderWithQuery(
        <FixedScheme scheme={scheme}>
          <MobileLocaleProvider createController={async () => controller}>
            <SearchView
              search={{
                query: '회의록2',
                setQuery: () => {},
                setQueryNow: () => {},
                phase: 'empty',
                settledQuery: '회의록2',
                hits: [],
                hasMore: false,
                loadingMore: false,
                loadMore: () => {},
                retry: () => {},
              }}
              directory={makeDirectory(FULL_ROSTER)}
              kind="messages"
              onKind={() => {}}
              onSubmit={() => {}}
              inputLabel="메시지 검색"
              scope={{
                id: isPrivate ? CH_LUNA_PRIV.id : CH_LAUNCH.id,
                title: isPrivate ? '루나-디자인' : '출시-준비',
                isPrivate,
              }}
              onPickScope={() => {}}
              onClearScope={() => {}}
              channels={[]}
              people={[]}
              localPending={false}
              recentTiles={[]}
              recentSearches={[]}
              onOpenRecent={() => {}}
              onPickRecentSearch={() => {}}
              onClearRecentSearches={() => {}}
              onOpenChannel={() => {}}
              onOpenPerson={() => {}}
              renderMessage={() => <Text />}
              dmFailure={null}
              clearance={0}
            />
          </MobileLocaleProvider>
        </FixedScheme>,
      );
      await settle(25);

      const chosen = screen.getByTestId('search-scope-chosen');
      const chipStyle = StyleSheet.flatten(chosen.props.style);
      expect(chipStyle.backgroundColor).toBe(palette.accentSurface);

      const labelNode = within(chosen).getByText(isPrivate ? '루나-디자인' : '출시-준비');
      expect(StyleSheet.flatten(labelNode.props.style).color).toBe(palette.accentText);
      const suffixNode = within(chosen).getByText('에서');
      expect(StyleSheet.flatten(suffixNode.props.style).color).toBe(palette.accentText);
      expect(
        contrast(
          String(StyleSheet.flatten(suffixNode.props.style).color),
          String(chipStyle.backgroundColor),
        ),
      ).toBeGreaterThanOrEqual(4.5);

      const icons = within(chosen).UNSAFE_getAllByType(Image);
      const leadIcon = icons.find(
        img => img.props.source === (isPrivate ? HOME_ICONS.lock : HOME_ICONS.hash),
      );
      const crossIcon = icons.find(img => img.props.source === CONV_ICONS.cross);
      expect(leadIcon).toBeTruthy();
      expect(crossIcon).toBeTruthy();

      const leadTint = StyleSheet.flatten(leadIcon!.props.style).tintColor;
      const crossTint = StyleSheet.flatten(crossIcon!.props.style).tintColor;
      expect(leadTint).toBe(palette.accentText);
      expect(crossTint).toBe(palette.accentText);
      expect(leadTint).not.toBe(palette.onPrimary);
      expect(crossTint).not.toBe(palette.onPrimary);

      expect(contrast(String(leadTint), String(chipStyle.backgroundColor))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(String(crossTint), String(chipStyle.backgroundColor))).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe('#7544: 칩 줄 끝 「초기화」(C1 ①) · 고른 대화 칩 「# <채널>에서 ×」(C2 ①)', () => {
  const RESET_AND_SCOPE_KEYS = [
    'search.kind.reset',
    'search.kind.resetLabel',
    'search.scope.chosenChip',
  ] as const;

  it('AC1: 아무것도 안 켜졌으면 「초기화」가 없고, 좁히기 칩이나 고른 대화가 켜지면 나타나 눌러 한꺼번에 푼다(검색어 · 최근 기록 유지)', async () => {
    rememberConversation(scopeKey, CH_LAUNCH.id);
    rememberSearch(scopeKey, '배포 일정', CH_LAUNCH.id);
    searchMessages.mockResolvedValue({hits: [makeHit(1, CH_LAUNCH.id)]});
    await mountSearch();

    // 초기 상태: 전체 + 범위 없음 → 초기화 숨김.
    expect(screen.queryByTestId('search-reset-filters')).toBeNull();

    // 채널 칩만 켜져도 초기화가 나타난다.
    fireEvent.press(screen.getByTestId('search-kind-channels'));
    expect(screen.getByTestId('search-reset-filters')).toHaveTextContent(t('search.kind.reset'));
    fireEvent.press(screen.getByTestId('search-reset-filters'));
    expect(screen.getByTestId('search-kind-all').props.accessibilityState.selected).toBe(true);
    expect(screen.queryByTestId('search-reset-filters')).toBeNull();

    // 사람 칩만 켜져도 초기화가 나타난다.
    fireEvent.press(screen.getByTestId('search-kind-people'));
    expect(screen.getByTestId('search-reset-filters')).toBeTruthy();
    fireEvent.press(screen.getByTestId('search-reset-filters'));
    expect(screen.queryByTestId('search-reset-filters')).toBeNull();

    // 검색어 + 메시지 칩 + 고른 대화 상태에서 초기화 → 칩·범위만 풀리고 검색어·최근 기록은 유지.
    fireEvent.changeText(screen.getByTestId('search-input'), '회의록');
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);
    await searched();
    expect(searchMessages.mock.lastCall?.[2]).toEqual(
      expect.objectContaining({channelId: CH_LAUNCH.id}),
    );
    expect(screen.getByTestId('search-reset-filters')).toBeTruthy();

    fireEvent.press(screen.getByTestId('search-reset-filters'));
    await searched();

    expect(screen.getByTestId('search-kind-all').props.accessibilityState.selected).toBe(true);
    expect(screen.queryByTestId('search-scope')).toBeNull();
    expect(screen.queryByTestId('search-reset-filters')).toBeNull();
    expect(screen.getByTestId('search-input').props.value).toBe('회의록');
    expect(searchMessages.mock.lastCall?.[2]).not.toHaveProperty('channelId');
    expect(recentsFor(scopeKey).conversations).toEqual([CH_LAUNCH.id]);
    expect(recentsFor(scopeKey).searches).toEqual([{query: '배포 일정', channelId: CH_LAUNCH.id}]);
  });

  it('AC1: 검색어를 ⓧ로 비운 뒤 조건만 남았을 때와 「전체」로 돌아와 고른 대화만 남았을 때도 「초기화」로 모두 푼다', async () => {
    await mountSearch();
    fireEvent.changeText(screen.getByTestId('search-input'), '회의록');
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LAUNCH.id}`));
    await settle(600);

    // ⓧ로 검색어만 비워도 조건과 「초기화」는 남는다.
    fireEvent.press(screen.getByTestId('search-clear'));
    expect(screen.getByTestId('search-input').props.value).toBe('');
    expect(screen.getByTestId('search-scope-chosen')).toBeTruthy();
    expect(screen.getByTestId('search-reset-filters')).toBeTruthy();

    // 「전체」 칩으로 옮겨 고른 대화 상태만 남았을 때도 「초기화」가 보이고, 누르면 범위까지 풀린다.
    fireEvent.press(screen.getByTestId('search-kind-all'));
    expect(screen.getByTestId('search-reset-filters')).toBeTruthy();
    fireEvent.press(screen.getByTestId('search-reset-filters'));
    expect(screen.queryByTestId('search-reset-filters')).toBeNull();

    // 다시 「메시지」로 가면 범위가 풀려 「모든 대화」다.
    fireEvent.press(screen.getByTestId('search-kind-messages'));
    expect(screen.queryByTestId('search-scope-chosen')).toBeNull();
  });

  it.each([
    ['375pt 기본', 375, 1.0],
    ['375pt AX5', 375, 3.571],
    ['402pt AX5', 402, 3.571],
  ] as const)(
    'AC2: 「초기화」는 누름 면 44 · 낭독 문장(검색 조건 모두 지우기) · 스크롤 줄 바깥 오른쪽 끝 고정으로 가로 스크롤 끝에서도 닿는다 (%s)',
    async (_label, width, fontScale) => {
      setWindow(width, fontScale);
      await mountSearch();
      fireEvent.press(screen.getByTestId('search-kind-messages'));

      // 종류 칩 4개는 그대로 스크롤 가능한 search-kinds 안에 있다.
      expect(screen.getAllByTestId(/^search-kind-/)).toHaveLength(4);
      const rail = screen.getByTestId('search-kinds');
      expect(rail.props.horizontal).toBe(true);
      const railStyle = StyleSheet.flatten(rail.props.style);
      expect(railStyle.flex).toBe(1);
      expect(railStyle.minWidth).toBe(0);

      // 초기화 칩은 search-kinds 스크롤 밖 오른쪽 끝에 고정되어 항상 닿는다.
      expect(within(rail).queryByTestId('search-reset-filters')).toBeNull();
      const resetChip = screen.getByTestId('search-reset-filters');
      expect(resetChip.props.accessibilityRole).toBe('button');
      expect(resetChip.props.accessibilityLabel).toBe(t('search.kind.resetLabel'));
      expect(resetChip).toHaveTextContent(t('search.kind.reset'));

      const resetStyle = StyleSheet.flatten(resetChip.props.style);
      expect(resetStyle.minHeight).toBe(FEED_ROW.chipHeight);
      expect(resetStyle.flexShrink).toBe(0);
      expect(Number(resetStyle.minHeight) + Number(resetChip.props.hitSlop) * 2).toBeGreaterThanOrEqual(
        TOUCH_TARGET,
      );

      // 렌더 순서: 4개 종류 칩 뒤(오른쪽 끝)에 선다.
      const treeJson = JSON.stringify(screen.toJSON());
      expect(treeJson.indexOf('search-kind-people')).toBeLessThan(
        treeJson.indexOf('search-reset-filters'),
      );

      fireEvent.press(resetChip);
      expect(screen.queryByTestId('search-reset-filters')).toBeNull();
      expect(screen.getByTestId('search-kind-all').props.accessibilityState.selected).toBe(true);
    },
  );

  it.each([
    ['375pt 기본', 375, 1.0],
    ['375pt AX5', 375, 3.571],
    ['402pt AX5', 402, 3.571],
  ] as const)(
    'AC3: 긴 채널 이름 고른 대화 칩은 「# <이름>에서 ×」 꼴로 이름만 줄임표, 「에서」 · # · ×는 늘 보인다 (%s)',
    async (_label, width, fontScale) => {
      setWindow(width, fontScale);
      await mountSearch();
      fireEvent.press(screen.getByTestId('search-kind-messages'));
      fireEvent.press(screen.getByTestId('search-scope-pick'));
      fireEvent.press(screen.getByTestId(`search-picker-item-${CH_LONG_NAME.id}`));
      await settle(600);

      const chosen = screen.getByTestId('search-scope-chosen');
      expect(chosen).toHaveTextContent(`${CH_LONG_NAME.name}에서`);
      expect(chosen.props.accessibilityLabel).toContain(CH_LONG_NAME.name as string);

      // 이름만 flexShrink: 1 + minWidth: 0 + tail 줄임표.
      const nameNode = within(chosen).getByText(CH_LONG_NAME.name as string);
      const nameStyle = StyleSheet.flatten(nameNode.props.style);
      expect(nameNode.props.numberOfLines).toBe(1);
      expect(nameNode.props.ellipsizeMode).toBe('tail');
      expect(nameStyle.flexShrink).toBe(1);
      expect(nameStyle.minWidth).toBe(0);

      // 「에서」는 flexShrink: 0 으로 줄거나 사라지지 않는다.
      const suffixNode = within(chosen).getByText('에서');
      const suffixStyle = StyleSheet.flatten(suffixNode.props.style);
      expect(suffixNode.props.numberOfLines).toBe(1);
      expect(suffixStyle.flexShrink).toBe(0);

      // # · × 아이콘도 flexShrink: 0 으로 유지된다.
      const icons = within(chosen).UNSAFE_getAllByType(Image);
      expect(
        StyleSheet.flatten(icons.find(img => img.props.source === HOME_ICONS.hash)!.props.style)
          .flexShrink,
      ).toBe(0);
      expect(
        StyleSheet.flatten(icons.find(img => img.props.source === CONV_ICONS.cross)!.props.style)
          .flexShrink,
      ).toBe(0);
    },
  );

  it('AC3: 7개 언어 사전 모두에 초기화 · 고른 대화 칩 3개 키가 비지 않고 들어 있으며 템플릿 분리가 언어별로 정확하다', () => {
    const locales = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
    for (const locale of locales) {
      const filePath = path.join(
        __dirname,
        '../../../packages/momo-core/src/i18n/catalogs',
        locale,
        'search.json',
      );
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>;
      for (const key of RESET_AND_SCOPE_KEYS) {
        expect(typeof data[key]).toBe('string');
        expect(data[key].trim()).not.toBe('');
      }
      expect(data['search.scope.chosenChip']).toContain('{name}');
      const parts = splitScopeChipTemplate(
        data['search.scope.chosenChip'].replace('{name}', SCOPE_CHIP_TOKEN),
      );
      expect(parts.prefix !== '' || parts.suffix !== '').toBe(true);
    }

    expect(splitScopeChipTemplate(`${SCOPE_CHIP_TOKEN}에서`)).toEqual({prefix: '', suffix: '에서'});
    expect(splitScopeChipTemplate(`in ${SCOPE_CHIP_TOKEN}`)).toEqual({prefix: 'in', suffix: ''});
    expect(splitScopeChipTemplate(`在 ${SCOPE_CHIP_TOKEN} 中`)).toEqual({
      prefix: '在',
      suffix: ' 中',
    });
  });

  it('AC3: 영어(en-US) 화면에서 Reset 칩 · in # launch-prep 칩이 한글 0글자로 그려지고, scoped-long 캡처 표면도 정상 렌더된다', async () => {
    const controller = await createMobileLocaleController({
      port: makePort('en-US'),
      initializeIntl: () => undefined,
    });
    activeController = controller;
    renderWithQuery(
      <MobileLocaleProvider createController={async () => controller}>
        <SearchView
          search={{
            query: 'minutes',
            setQuery: () => {},
            setQueryNow: () => {},
            phase: 'empty',
            settledQuery: 'minutes',
            hits: [],
            hasMore: false,
            loadingMore: false,
            loadMore: () => {},
            retry: () => {},
          }}
          directory={makeDirectory(FULL_ROSTER)}
          kind="messages"
          onKind={() => {}}
          onSubmit={() => {}}
          inputLabel="Search messages"
          scope={{id: CH_LAUNCH.id, title: 'launch-prep', isPrivate: false}}
          onPickScope={() => {}}
          onClearScope={() => {}}
          channels={[]}
          people={[]}
          localPending={false}
          recentTiles={[]}
          recentSearches={[]}
          onOpenRecent={() => {}}
          onPickRecentSearch={() => {}}
          onClearRecentSearches={() => {}}
          onOpenChannel={() => {}}
          onOpenPerson={() => {}}
          renderMessage={() => <Text />}
          dmFailure={null}
          clearance={0}
        />
      </MobileLocaleProvider>,
    );
    await settle(25);

    const resetChip = screen.getByTestId('search-reset-filters');
    expect(resetChip).toHaveTextContent('Reset');
    expect(resetChip.props.accessibilityLabel).toBe('Clear all search filters');

    const chosen = screen.getByTestId('search-scope-chosen');
    expect(within(chosen).getByText('in')).toBeTruthy();
    expect(within(chosen).getByText('launch-prep')).toBeTruthy();
    expect(StyleSheet.flatten(within(chosen).getByText('in').props.style).flexShrink).toBe(0);
    expect(JSON.stringify(screen.toJSON())).not.toMatch(/[가-힣]/);

    // 캡처 표면 SEARCH-SCOPED-LONG 스모크 확인.
    cleanup();
    const koCtrl = await createMobileLocaleController({
      port: makePort('ko-KR'),
      initializeIntl: () => undefined,
    });
    activeController = koCtrl;
    renderWithQuery(
      <MobileLocaleProvider createController={async () => koCtrl}>
        <SearchSurface which="scoped-long" />
      </MobileLocaleProvider>,
    );
    await settle(25);
    expect(screen.getByTestId('search-reset-filters')).toHaveTextContent('초기화');
    expect(within(screen.getByTestId('search-scope-chosen')).getByText('에서')).toBeTruthy();
  });
});
