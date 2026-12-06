import type {LocalePreference} from '@momo/core/i18n/locale';
import type {LocalePreferencePort} from '@momo/core/i18n/preferences';
import type {Channel} from '@momo/core/lib/api';
import {act, cleanup, fireEvent, screen} from '@testing-library/react-native';
import React from 'react';

import {__resetSearchRecentsCache} from '../src/features/search/searchRecents';
import {createMobileLocaleController, type MobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import SearchScreen from '../src/screens/SearchScreen';
import {SessionProvider} from '../src/session/useSession';
import {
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
// 폰 검색 화면·대화 고르기 시트의 채널 정렬 순서와 한글 조합 배선 (#5911 · ADR-0225 D12).
//
// `localSearch.test.ts` 는 순수 함수만 잰다. 여기서는 실제 `SearchScreen` 과
// `ConversationPickerSheet` 가 `MobileLocaleProvider` 의 화면 언어를 받아 숫자 값 차례·
// 화면 언어 차례·엄격 우선·한글 조합 거르기를 화면 목록 순서 그대로 그리는지 잠근다.
// =============================================================================

const ME = selfMember({displayName: '한지후', handle: 'jihu'});
const ROSTER = [member({id: SELF_ID, workspaceId: WS_ID, displayName: '한지후', handle: 'jihu'})];

function channel(id: string, name: string, kind: Channel['kind'] = 'public'): Channel {
  return {id, workspaceId: WS_ID, kind, name, muted: false};
}

function makePort(initial: LocalePreference): LocalePreferencePort {
  let stored: LocalePreference = initial;
  return {
    readPreference: () => stored,
    writePreference: next => {
      stored = next;
    },
    readDevice: () => ({languages: ['ko-KR'], timeZone: 'Asia/Seoul'}),
  };
}

let activeController: MobileLocaleController | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  searchMessages.mockReset();
  searchMessages.mockResolvedValue({hits: []});
  resetSession();
  signIn(ME);
  __resetSearchRecentsCache();
});

afterEach(() => {
  activeController?.dispose();
  activeController = null;
  jest.useRealTimers();
  cleanup();
});

async function mountScreen(channels: readonly Channel[], initialLocale: LocalePreference = 'ko-KR') {
  installFetch(url => {
    if (url.includes('/roster')) return jsonResponse(200, {members: ROSTER});
    if (url.includes('/channels')) return jsonResponse(200, {channels});
    return undefined;
  });
  const controller = await createMobileLocaleController({
    port: makePort(initialLocale),
    initializeIntl: () => undefined,
  });
  activeController = controller;
  renderWithQuery(
    <MobileLocaleProvider createController={async () => controller}>
      <SessionProvider member={ME}>
        <SearchScreen onOpenResult={jest.fn()} onClose={jest.fn()} />
      </SessionProvider>
    </MobileLocaleProvider>,
  );
  await settle(50);
  return {controller};
}

function renderedChannelIds(): string[] {
  return screen
    .getAllByTestId(/^search-channel-/)
    .map(node => String(node.props.testID).replace(/^search-channel-/, ''));
}

function renderedPickerIds(): string[] {
  return screen
    .getAllByTestId(/^search-picker-item-/)
    .map(node => String(node.props.testID))
    .filter(testID => !testID.endsWith('-lead'))
    .map(testID => testID.replace(/^search-picker-item-/, ''));
}

describe('SearchScreen · ConversationPickerSheet 채널 정렬과 한글 조합 배선 (#5911 · ADR-0225 D12)', () => {
  it('채널 검색 결과가 숫자 값 차례(sprint-1 → sprint-2 → sprint-10)로 그려진다', async () => {
    const channels = [
      channel('c10', 'sprint-10'),
      channel('c2', 'sprint-2'),
      channel('c1', 'sprint-1'),
    ];
    await mountScreen(channels, 'ko-KR');

    fireEvent.changeText(screen.getByTestId('search-input'), 'sprint');
    expect(renderedChannelIds()).toEqual(['c1', 'c2', 'c10']);
  });

  it('화면 언어가 ko-KR 에서 en-US 로 바뀌면 채널 검색 결과 차례가 한글 앞 → 라틴 앞으로 바뀐다', async () => {
    const channels = [channel('c-en', 'x-abc'), channel('c-ko', 'x-가나')];
    const {controller} = await mountScreen(channels, 'ko-KR');

    fireEvent.changeText(screen.getByTestId('search-input'), 'x-');
    expect(renderedChannelIds()).toEqual(['c-ko', 'c-en']);

    await act(async () => {
      await controller.setPreference('en-US');
    });
    await settle(25);

    expect(renderedChannelIds()).toEqual(['c-en', 'c-ko']);
  });

  it('채널 검색에서 한글 조합(`디장`)은 「디자인」을 남기고, `복` 은 글자 그대로(복지)가 느슨(보고) 앞이다', async () => {
    const channels = [
      channel('c-bogo', '보고'),
      channel('c-bokji', '복지'),
      channel('c-design', '디자인'),
      channel('c-dessert', '디저트'),
    ];
    await mountScreen(channels, 'ko-KR');

    fireEvent.changeText(screen.getByTestId('search-input'), '디장');
    expect(renderedChannelIds()).toEqual(['c-design']);

    fireEvent.changeText(screen.getByTestId('search-input'), '복');
    expect(renderedChannelIds()).toEqual(['c-bokji', 'c-bogo']);
  });

  it('대화 고르기 시트의 채널 묶음이 숫자 값 차례와 화면 언어(ko-KR ↔ en-US) 차례를 따른다', async () => {
    const channels = [
      channel('c10', 'sprint-10'),
      channel('c2', 'sprint-2'),
      channel('c1', 'sprint-1'),
      channel('c-en', 'abc'),
      channel('c-ko', '가나'),
    ];
    const {controller} = await mountScreen(channels, 'ko-KR');

    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    expect(screen.getByTestId('search-picker-sheet')).toBeTruthy();

    expect(renderedPickerIds()).toEqual(['c-ko', 'c-en', 'c1', 'c2', 'c10']);

    await act(async () => {
      await controller.setPreference('en-US');
    });
    await settle(25);

    expect(renderedPickerIds()).toEqual(['c-en', 'c1', 'c2', 'c10', 'c-ko']);
  });

  it('대화 고르기 시트 입력칸도 한글 조합 중(`디장`)에 「디자인」을 남기고 「디저트」는 빠진다', async () => {
    const channels = [channel('c-design', '디자인'), channel('c-dessert', '디저트')];
    await mountScreen(channels, 'ko-KR');

    fireEvent.press(screen.getByTestId('search-kind-messages'));
    fireEvent.press(screen.getByTestId('search-scope-pick'));
    fireEvent.changeText(screen.getByTestId('search-picker-filter'), '디장');

    expect(renderedPickerIds()).toEqual(['c-design']);
  });
});
