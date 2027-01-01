import 'react-native-url-polyfill/auto';
import React from 'react';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import {AccessibilityInfo, Dimensions, Keyboard, ScrollView, StyleSheet} from 'react-native';
import type {CatalogEmoji} from '@momo/core/features/emoji/catalog';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {createExpressionFixtureServer, type ExpressionFixtureRequest} from '@momo/core/features/expressions/fixtureServer';
import {FIXTURE_EXPRESSIONS, FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID} from '@momo/core/features/expressions/fixtures';
import {FIXTURE_MEDIA} from '@momo/core/features/expressions/fixtureMedia';
import {emptyExpressionFavorites, toggleExpressionFavorite} from '@momo/core/features/expressions/favorites';
import type {Expression} from '@momo/core/features/expressions/types';
import {LONG_PRESS_MS} from '@momo/core/features/timeline/longPressModel';
import {emptyExpressionUsage, recordExpressionUse} from '@momo/core/features/expressions/usage';
import {space, TOUCH_TARGET} from '../src/design/tokens';
import {Composer} from '../src/features/conversation/Composer';
import {composerFloat} from '../src/features/conversation/convDesign';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {channelDraftKey, readDraft, saveDraft} from '../src/features/conversation/drafts';
import type {ReplyTarget} from '../src/features/conversation/replyTarget';
import {loadPhoneEmojiCatalog} from '../src/features/emoji/catalog';
import {rememberEmojiCatalog} from '../src/features/emoji/catalogMemory';
import {emojiFrequency, emojiSkinTone} from '../src/features/emoji/preferences';
import {resetPanelTab} from '../src/features/expressions/ExpressionKeyboardPanel';
import {PhoneExpressions} from '../src/features/expressions/ExpressionProvider';
import {createPhoneExpressionStore, type PhoneExpressionStore} from '../src/features/expressions/store';
import {readExpressionFavorites, writeExpressionFavorites} from '../src/features/expressions/useExpressionFavorites';
import {__setNonSecretStore, type NonSecretStore} from '../src/storage/kv';
import {EdgeSwipeBack} from '../src/nav/EdgeSwipeBack';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {finger, pane} from './fixtures/finger';
import {pressLifted} from './fixtures/liftedFinger';
import {FRESH_MS, suggestCellWidth, suggestTurnWidth, SWIPE_DISMISS_PT} from '../src/features/expressions/ComposerExpressionSuggest';
import {resetSuggestMemoryForTest} from '../src/features/expressions/suggestMemory';
import {SUGGEST_UNDO_MS} from '../src/features/expressions/useExpressionSuggest';

jest.mock('../src/features/emoji/catalog', () => ({loadPhoneEmojiCatalog: jest.fn()}));
jest.mock('../src/lib/haptics', () => ({haptics: {event: jest.fn(), light: jest.fn()}}));
// 그림 부품은 자리만 선다: 이 시험은 줄의 동작(언제 서고 무엇을 하는가)을 잰다. 그림 칸 자체는 `expressionImageStable.test` 의 몫이다. 어떤 크기로 그리는지는 `img-<크기>-<이름>` 이 말한다.
jest.mock('../src/features/expressions/ExpressionImage', () => {
  const {View: Box} = require('react-native');
  return {ExpressionImage: ({expression, size}: {expression: {name: string}; size: string}) => <Box testID={`img-${size}-${expression.name}`} />};
});

// =============================================================================
// 이모티콘 추천 줄 - 폰 (#5478 → #8110, 웹 #8109 의 짝). 언제 뜨고 지는지의 가장자리 표는 코어 `suggestPace.test.ts` 가 잰다. 여기서는 진짜 입력창의 배선과 손짓을 잰다:
//   · 치는 동안 서고, 더 쳐도 그대로이고, 사람이 친 글에만 선다
//   · 누르면 미리 보기, 저절로 보내지 않는다. 그림으로 바꾼 글은 미리 보기를 치우면 돌아온다
//   · 바뀐 직후 0.2초 안의 탭은 받지 않는다. 꾹 누르기 → 옆으로 밀기 → 떼기는 아무것도 고르지 않는다
//   · ✕ 는 비슷한 말까지 끄고 5초 동안 되돌릴 수 있다. 쓸어내리기·낭독 동작은 「이번만 닫기」
//   · 서고 바뀌고 크게 보고 져도 흐름 안의 화면은 똑같다
// 진짜 `Composer`·`ConversationLayout`·폰 저장소·코어 맞추기. 가짜: 서버(코어 fixture)·표준 이모지 목록·그림 부품. 실제 자리와 폭은 시뮬레이터가 잰다.
// =============================================================================

const PNG = FIXTURE_MEDIA.png.image;
const PNG_MEDIA = {...FIXTURE_EXPRESSIONS[1].media!, small: {...PNG}, large: {...PNG}};
const base = `/v1/workspaces/${FIXTURE_WORKSPACE_ID}/expressions`;
const sticker = (n: number, name: string, tags: string[], kind: Expression['kind'] = 'sticker'): Expression => ({
  ...FIXTURE_EXPRESSIONS[2],
  id: `00000000-0000-4000-8000-0000000005${String(n).padStart(2, '0')}`,
  name,
  displayName: `${name} 표시`,
  tags,
  kind,
  media: PNG_MEDIA,
});
const laughA = sticker(1, 'laugh_a', ['ㅋㅋ', '웃음']);
const laughB = sticker(2, 'laugh_b', ['ㅋㅋ']);
const laughC = sticker(3, 'laugh_c', ['ㅋㅋ']);
const sigh = sticker(4, 'sigh_a', ['한숨']);
const hungry = sticker(5, 'hungry_a', ['배고픔']);
const tinyLaugh = sticker(6, 'tiny_laugh', ['ㅋㅋ'], 'emoji');
const other = sticker(7, 'hello_a', ['안녕']);
const sincere = sticker(8, 'sincere_a', ['진심']);
const LIBRARY = [laughA, laughB, laughC, sigh, hungry, tinyLaugh, other, sincere];
const party: CatalogEmoji = {glyph: '🎉', name: 'party popper', koreanName: '축하', shortcodes: ['tada'], keywords: [], category: 'activity', version: 1};
const DIRECTORY = makeDirectory([]);
const TARGET = {workspaceId: 'ws', channelId: 'ch'};
const OTHER_TARGET = {workspaceId: 'ws', channelId: 'ch-other'};

function memoryKv(): NonSecretStore {
  const map = new Map<string, string>();
  return {getString: (key: string) => map.get(key), set: (key: string, value: string) => void map.set(key, value), remove: (key: string) => void map.delete(key)} as unknown as NonSecretStore;
}

const stores: PhoneExpressionStore[] = [];
let release: (() => void) | undefined;
async function loadedStore(usage: unknown = null, library: Expression[] = LIBRARY) {
  const server = createExpressionFixtureServer();
  const request = jest.fn(async (input: ExpressionFixtureRequest) => {
    const response = server.request(input);
    const json = response.json as {items?: Expression[]} | undefined;
    return input.method === 'GET' && input.path.split('?')[0] === base && json?.items ? {...response, json: {...json, items: library}} : response;
  });
  const store = createPhoneExpressionStore(
    FIXTURE_WORKSPACE_ID,
    FIXTURE_MEMBER_ID,
    {request},
    {write: jest.fn((key: string) => `file:///fixture/${key}`), remove: jest.fn()},
    {read: () => usage, write: jest.fn()},
  );
  stores.push(store);
  await store.refresh(true);
  return {store, request};
}

function mount(store: PhoneExpressionStore, composerProps: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const onSend = jest.fn();
  const element = (target: typeof TARGET) => (
    <PhoneExpressions.Provider value={store}>
      <EdgeSwipeBack onBack={() => {}}>
        <ConversationLayout
          list={null}
          composer={<Composer recipient="place" channelLabel="agent-lab" directory={DIRECTORY} attachmentTarget={target} onSend={onSend} expressionBundle {...composerProps} />}
        />
      </EdgeSwipeBack>
    </PhoneExpressions.Provider>
  );
  let view = render(element(TARGET));
  // 입력창을 내리고 다른 대화에서 새로 세운다(끈 낱말의 기억은 입력창이 아니라 모듈에 있다).
  const remountIn = (target: typeof TARGET) => {
    view.unmount();
    view = render(element(target));
  };
  return {onSend, remountIn};
}

const input = () => screen.getByTestId('composer-input');
const row = () => screen.queryByTestId('composer-expression-suggest');
const names = () => within(screen.getByTestId('composer-expression-suggest')).queryAllByTestId(/^composer-expression-suggest-item-/).map(node => String(node.props.testID).replace('composer-expression-suggest-item-', ''));
const typeText = (text: string) => act(() => void fireEvent.changeText(input(), text));
const focusInput = () => act(() => void fireEvent(input(), 'focus'));
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
/** 이만큼 쉬면 이름말로도 쓰는 말(코어 `soft`)도 뜬다. */
const REST_MS = 1000;
/** 입력창에 포커스를 주고 글을 친 뒤 손을 쉰다. */
const typeAndPause = (text: string) => {
  focusInput();
  typeText(text);
  wait(REST_MS);
};
const cellOf = (name: string) => screen.getByTestId(`composer-expression-suggest-item-${name}`);
const mute = () => screen.getByTestId('composer-expression-suggest-mute');
const undo = () => screen.queryByTestId('composer-expression-suggest-undo');
const peek = () => screen.queryByTestId('composer-expression-suggest-peek', {hidden: true});
const preview = () => screen.queryByTestId('composer-expression-preview');
/** 크게 보기에 선 그림의 이름. */
const peeked = () => within(peek()!).getByTestId(/^img-large-/, {hidden: true}).props.testID.replace('img-large-', '');

/** 칸 하나를 누르는 손가락: 날 터치(칸 → 띠로 올라온다. `fireEvent` 는 올려 보내지 않아서 띠의 처리기는 직접 부른다)와 `Pressable` 의 눌림을 실제 차례대로 보낸다. */
function thumb(name: string, elsewhere: ReadonlyArray<{identifier: string}> = []) {
  const cell = cellOf(name);
  /** `elsewhere`: 화면의 다른 곳에 얹힌 손가락. 실제 알림의 `touches` 에는 그것도 들어 있다. */
  const touch = (pageX: number, down: boolean) => {
    const point = {identifier: 'thumb', pageX, pageY: 400, locationX: 30, locationY: 30};
    return {nativeEvent: {...point, changedTouches: [point], touches: down ? [...elsewhere, point] : elsewhere}};
  };
  return {
    down: (x: number) =>
      act(() => {
        fireEvent(cell, 'touchStart', touch(x, true));
        row()!.props.onTouchStart(touch(x, true));
      }),
    long: () => act(() => void fireEvent(cell, 'longPress')),
    move: (x: number) => act(() => void row()!.props.onTouchMove(touch(x, true))),
    /** 떼기. 꾹 누른 뒤 칸을 나갔다 돌아온 손가락에는 RN 이 `onPress` 를 부른다. */
    up: (x: number, press: boolean) =>
      act(() => {
        if (press) fireEvent.press(cell);
        row()?.props.onTouchEnd(touch(x, false));
      }),
    cancel: () => act(() => void row()!.props.onTouchCancel(touch(0, false))),
  };
}

let kv: NonSecretStore;
beforeEach(async () => {
  jest.clearAllMocks();
  kv = memoryKv();
  __setNonSecretStore(kv);
  resetSuggestMemoryForTest();
  resetPanelTab();
  rememberEmojiCatalog(null);
  release = await pinReduceMotion(true);
  (loadPhoneEmojiCatalog as jest.Mock).mockResolvedValue([party]);
  emojiFrequency.reset();
  emojiSkinTone.reset();
  jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
  jest.useFakeTimers();
});
afterEach(async () => {
  await act(async () => {});
  cleanup();
  jest.useRealTimers();
  stores.splice(0).forEach(store => store.dispose());
  __setNonSecretStore(null);
  release?.();
  jest.restoreAllMocks();
});

describe('치는 동안 뜬다 - 기기 안에서만', () => {
  it('「ㅋㅋㅋ」: 기다림 없이 큰 이모티콘만 뜬다(작은 이모지 제외). 글 없는 줄·접근성 이름만·요청 0', async () => {
    const {store, request} = await loadedStore();
    mount(store);
    const before = request.mock.calls.length;
    focusInput();
    typeText('ㅋㅋㅋ');
    expect(names()).toEqual(['laugh_a', 'laugh_b', 'laugh_c']);
    const found = row()!;
    // 줄에서는 멈춘 그림이다(`tile`). (그림은 칸의 이름이 대신해서 접근성 트리에서 숨겨져 있다 -> hidden 도 찾는다.)
    expect(within(found).getByTestId('img-tile-laugh_a', {hidden: true})).toBeTruthy();
    expect(found.props.accessibilityRole).toBe('toolbar');
    expect(found.props.accessibilityLabel).toBe('이모티콘 추천');
    expect(cellOf('laugh_a').props.accessibilityLabel).toBe('laugh_a 표시 미리 보기에 올리기');
    expect(mute().props.accessibilityLabel).toBe('이런 말 추천 끄기');
    expect(within(found).queryAllByText(/./)).toHaveLength(0); // 안내 글 없음 - 보이는 글자가 하나도 없다
    expect(request.mock.calls.length).toBe(before); // 친 글이 어떤 요청에도 실리지 않는다(맞추기는 기기 안)
  });

  it('조합 중인 꼴(배 → 배고 → 배곺 → 배고파)을 빨리 쳐도 뜨고, 이어서 쳐도 줄이 그대로다', async () => {
    const {store} = await loadedStore();
    mount(store);
    focusInput();
    for (const text of ['ㅂ', '배', '백', '배고', '배곺', '배고파']) {
      typeText(text);
      wait(120);
    }
    wait(400);
    expect(names()).toEqual(['hungry_a']);
    const same = row();
    for (const text of ['배고파 ', '배고파 ㅈ', '배고파 저']) {
      typeText(text);
      expect(row()).toBe(same);
      wait(120);
    }
    expect(names()).toEqual(['hungry_a']);
  });

  it('안 맞는 글·공백뿐인 글에는 없고, 글을 다 지우면 바로 걷힌다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('회의록 정리');
    expect(row()).toBeNull();
    typeAndPause('   ');
    expect(row()).toBeNull();
    typeAndPause('ㅋㅋㅋ');
    expect(row()).not.toBeNull();
    typeText('');
    expect(row()).toBeNull();
  });

  it('최근 쓴 것이 앞이고 즐겨찾기가 다음이다 - 즐겨찾기는 줄이 뜨는 순간 저장소에서 읽는다(입력창을 연 뒤에 바뀌어도 낡지 않는다)', async () => {
    const used = recordExpressionUse(emptyExpressionUsage(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID), laughC.id, 5);
    const {store} = await loadedStore(used);
    mount(store);
    writeExpressionFavorites(toggleExpressionFavorite(emptyExpressionFavorites(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID), laughB.id));
    typeAndPause('ㅋㅋㅋ');
    expect(names()).toEqual(['laugh_c', 'laugh_b', 'laugh_a']);
  });

  it('꺼내 온 초안에는 안 뜨고, 이어서 친 글에는 뜬다', async () => {
    const DRAFT = channelDraftKey('ch');
    const {store} = await loadedStore();
    saveDraft(DRAFT, 'ㅋㅋㅋ', undefined, 'ch');
    mount(store, {draftKey: DRAFT});
    focusInput();
    wait(REST_MS);
    expect(input().props.value).toBe('ㅋㅋㅋ');
    expect(row()).toBeNull();
    typeText('ㅋㅋㅋㅋ');
    expect(row()).not.toBeNull();
  });
});

describe('누르면 판에 크게 서고 줄은 남는다 - 저절로 보내지 않는다', () => {
  const chosen = () => names().filter(name => cellOf(name).props.accessibilityState.selected === true);
  const DRAFT = channelDraftKey('ch');

  it('글이 그 낱말뿐이면(「ㅋㅋㅋ!!」) 글과 초안이 그림으로 바뀌고, 낭독으로 한 번 알린다. 보내기 한 번에 그림만 간다 (#5588 · #5602)', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const {store} = await loadedStore();
    const {onSend} = mount(store, {draftKey: DRAFT});
    typeAndPause('ㅋㅋㅋ!!');
    expect(readDraft(DRAFT)).toBe('ㅋㅋㅋ!!');
    fireEvent.press(cellOf('laugh_b'));
    expect(preview()).toBeTruthy();
    expect(chosen()).toEqual(['laugh_b']);
    expect(input().props.value).toBe('');
    expect(readDraft(DRAFT)).toBe('');
    expect(announce.mock.calls).toEqual([['쓴 글을 laugh_b 표시 이모티콘으로 바꿨어요']]);
    wait(5000);
    expect(onSend).not.toHaveBeenCalled(); // 자동 전송 없음
    expect(chosen()).toEqual(['laugh_b']);
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('');
    expect(onSend.mock.calls[0][1].expression.name).toBe('laugh_b');
    expect(preview()).toBeNull();
    expect(row()).toBeNull();
  });

  it('다른 칸을 누르면 바로 바뀌고, 고른 칸을 한 번 더 누르면 보낸다 - 그림만', async () => {
    const {store} = await loadedStore();
    const {onSend} = mount(store, {draftKey: DRAFT});
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    fireEvent.press(cellOf('laugh_c'));
    expect(chosen()).toEqual(['laugh_c']);
    expect(cellOf('laugh_c').props.accessibilityLabel).toBe('laugh_c 표시 보내기');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.press(cellOf('laugh_c'));
    expect(onSend.mock.calls.map(([body, options]) => [body, options.expression.name])).toEqual([['', 'laugh_c']]);
    expect(preview()).toBeNull();
    expect(row()).toBeNull();
  });

  it('글과 함께도 같다: 고른 칸을 한 번 더 누르면 글과 그림이 한 번에 나간다', async () => {
    const {store} = await loadedStore();
    const {onSend} = mount(store);
    typeAndPause('오늘 진심');
    fireEvent.press(cellOf('sincere_a'));
    fireEvent.press(cellOf('sincere_a'));
    expect(onSend.mock.calls.map(([body, options]) => [body, options.expression.name])).toEqual([['오늘 진심', 'sincere_a']]);
  });

  it('키보드를 내려도 고른 그림과 줄은 남는다. 이모티콘 창을 열면 줄만 쉰다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    act(() => void fireEvent(input(), 'blur'));
    expect(chosen()).toEqual(['laugh_a']);
    fireEvent.press(screen.getByTestId('composer-expression'));
    expect(row()).toBeNull();
    expect(preview()).toBeTruthy();
  });

  it('⇄ 는 여섯째부터를 다섯씩 넘긴다. 다섯까지면 서지 않는다', async () => {
    const {store} = await loadedStore(null, [1, 2, 3, 4, 5, 6, 7].map(n => sticker(n, `laugh_${n}`, ['ㅋㅋ'])));
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const first = names();
    const turn = screen.getByTestId('composer-expression-suggest-turn');
    expect(turn.props.accessibilityLabel).toBe('다음 이모티콘');
    fireEvent.press(turn);
    const rest = names();
    expect([first.length, rest.length]).toEqual([5, 2]);
    expect(new Set([...first, ...rest]).size).toBe(7);
    fireEvent.press(cellOf(rest[0]));
    expect(chosen()).toEqual([rest[0]]);
    fireEvent.press(screen.getByTestId('composer-expression-suggest-turn'));
    expect(names()).toEqual(first);
  });

  it('돋보기: 키보드 자리에 비슷한 것이 서고 줄과 판은 남는다. 고르면 바뀌고 키보드가 돌아온다', async () => {
    const {store} = await loadedStore();
    const {onSend} = mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    fireEvent.press(screen.getByTestId('composer-expression-preview-similar'));
    const panel = screen.getByTestId('expression-similar');
    expect(within(screen.getByTestId('composer-panel')).getByTestId('expression-similar')).toBeTruthy();
    expect(row()).not.toBeNull();
    expect(preview()).toBeTruthy();
    fireEvent(panel.findByType(ScrollView), 'layout', {nativeEvent: {layout: {width: 402, height: 300}}});
    fireEvent.press(screen.getByTestId('expression-similar-item-laugh_b'));
    expect(chosen()).toEqual(['laugh_b']);
    wait(1000);
    expect(screen.queryByTestId('composer-panel')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    // 다음에 ☺ 를 누르면 이모티콘 창이다.
    fireEvent.press(screen.getByTestId('composer-expression'));
    expect(screen.queryByTestId('expression-similar')).toBeNull();
    expect(screen.getByTestId('expression-panel')).toBeTruthy();
  });

  it('☆ 는 이모티콘 창과 같은 즐겨찾기다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_b'));
    const star = () => screen.getByTestId('composer-expression-preview-favorite');
    expect(star().props.accessibilityLabel).toBe('즐겨찾기에 추가');
    fireEvent.press(star());
    expect(star().props.accessibilityState).toEqual({selected: true});
    expect(readExpressionFavorites(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID).ids).toEqual([laughB.id]);
  });

  it('바꾼 글은 판의 ✕ 로 치우면 초안까지 돌아온다 - 사이에 다른 칸으로 바꿨어도 같고, 줄도 그대로 서 있다', async () => {
    const {store} = await loadedStore();
    mount(store, {draftKey: DRAFT});
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    fireEvent.press(cellOf('laugh_b'));
    fireEvent.press(screen.getByTestId('composer-expression-preview-clear'));
    expect(preview()).toBeNull();
    expect(input().props.value).toBe('ㅋㅋㅋ');
    expect(readDraft(DRAFT)).toBe('ㅋㅋㅋ');
    wait(REST_MS);
    expect(row()).not.toBeNull();
    expect(chosen()).toEqual([]);
  });

  it('바꾼 뒤 새로 쓴 글이 있으면 치워도 새 글이 그대로다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    typeText('회의');
    typeText('');
    fireEvent.press(screen.getByTestId('composer-expression-preview-clear'));
    expect(input().props.value).toBe('');
  });

  it('낱말이 문구 안에 있으면 글은 그대로 두고 그림을 더한다 - 보내기 한 번에 글과 그림이 같이 간다. 알림은 없다', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const {store} = await loadedStore();
    const {onSend} = mount(store, {draftKey: DRAFT});
    typeAndPause('오늘 진심');
    fireEvent.press(cellOf('sincere_a'));
    expect(preview()).toBeTruthy();
    expect(chosen()).toEqual(['sincere_a']);
    expect(input().props.value).toBe('오늘 진심');
    expect(readDraft(DRAFT)).toBe('오늘 진심');
    expect(announce).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('오늘 진심');
    expect(onSend.mock.calls[0][1].expression.name).toBe('sincere_a');
  });

  it('고른 그림이 있어도 다른 말을 치면 줄의 그림이 바뀐다 - 판의 그림은 그대로다(보내기 한 번에 큰 그림은 하나)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_a'));
    typeAndPause('오늘 배고파');
    expect(names()[0]).toBe('hungry_a');
    expect(screen.getAllByTestId('composer-expression-preview')).toHaveLength(1);
    expect(within(preview()!).getByTestId('img-large-laugh_a', {hidden: true})).toBeTruthy();
  });

  it('이 대화에서 고른 그림이 다음에 앞에 선다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_c'));
    fireEvent.press(screen.getByTestId('composer-send'));
    typeAndPause('ㅋㅋ');
    expect(names()).toEqual(['laugh_c', 'laugh_a', 'laugh_b']);
  });

  it('답글 머리말이 걸린 입력창에도 선다 (#5490)', async () => {
    const {store} = await loadedStore();
    const reply: ReplyTarget = {messageId: 'message-1', authorMemberId: 'author-1', rootId: 'root-1', mine: true, excerpt: {kind: 'text', text: '금요일에 배포해요'}};
    const {onSend} = mount(store, {replyTarget: reply, onCancelReply: jest.fn()});
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(cellOf('laugh_b'));
    expect(preview()).toBeTruthy();
    expect(screen.getByTestId('reply-draft-card')).toBeTruthy();
    wait(5000);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe('물드는 낱말', () => {
  it('입력칸과 같은 부품이 같은 옷을 입고 겹친다 - 줄 높이를 나누는 법까지 같아야 글자가 두 겹으로 보이지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('오늘 진심');
    const mark = screen.getByTestId('composer-suggest-mark', {hidden: true});
    const {color, ...over} = StyleSheet.flatten(mark.props.style);
    const {color: ink, ...field} = StyleSheet.flatten(input().props.style);
    expect(mark.type).toBe(input().type);
    expect(over).toEqual(field);
    expect([color, ink]).toEqual(['transparent', expect.not.stringMatching('transparent')]);
    expect([mark.props.lineBreakStrategyIOS, mark.props.multiline]).toEqual([input().props.lineBreakStrategyIOS, true]);
    expect(mark.props.editable).toBe(false);
    expect(within(mark).getByText('진심', {hidden: true})).toBeTruthy();
    fireEvent.press(cellOf('sincere_a'));
    expect(screen.queryByTestId('composer-suggest-mark', {hidden: true})).toBeNull();
  });
});

describe('바뀐 직후의 탭', () => {
  it('뜬 지 0.2초 안에 닿은 손가락은 고르지 않고, 0.2초 뒤에 닿은 손가락은 고른다', async () => {
    const {store} = await loadedStore();
    mount(store);
    focusInput();
    typeText('ㅋㅋㅋ');
    wait(FRESH_MS - 1);
    const early = thumb('laugh_a');
    early.down(50);
    wait(100); // 떼는 때가 아니라 닿은 때로 잰다
    early.up(50, true);
    wait(0);
    expect(preview()).toBeNull();
    expect(row()).not.toBeNull();
    const late = thumb('laugh_a');
    late.down(50);
    late.up(50, true);
    expect(preview()).toBeTruthy();
  });

  it('같은 자리에서 다른 뜻으로 바뀐 직후에도 같다. 손가락이 닿아 있는 동안에는 바뀌지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    typeText('ㅋㅋㅋ 배고파!');
    expect(names()).toEqual(['hungry_a', 'laugh_a', 'laugh_b', 'laugh_c']);
    const swapped = thumb('hungry_a');
    swapped.down(50);
    swapped.up(50, true);
    wait(0);
    expect(preview()).toBeNull();
    // 닿아 있는 동안: 글이 딴말이 되어도 줄이 그대로 선다.
    wait(2000);
    const holding = thumb('laugh_a');
    holding.down(120);
    typeText('ㅋㅋㅋ 배고파! 그런데 회의 자료를 먼저 볼게요');
    wait(3000);
    expect(names()).toEqual(['hungry_a', 'laugh_a', 'laugh_b', 'laugh_c']);
    holding.up(120, false);
    wait(3000);
    expect(row()).toBeNull();
  });
});

describe('꾹 눌러 크게 보기', () => {
  it('꾹 누르기 → 옆으로 밀기 → 떼기: 그림만 바뀌고 아무것도 고르지 않는다. 다음 탭은 고른다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const hand = thumb('laugh_a');
    hand.down(50);
    expect(peek()).toBeNull();
    hand.long();
    expect(peeked()).toBe('laugh_a');
    hand.move(50 + 66); // 칸 64 + 틈 2
    expect(peeked()).toBe('laugh_b');
    hand.move(1000); // 끝 칸을 지나도 끝 그림이다
    expect(peeked()).toBe('laugh_c');
    hand.move(50);
    expect(peeked()).toBe('laugh_a');
    hand.up(50, true); // 나갔다 돌아온 손가락에는 RN 이 onPress 를 부른다
    wait(0);
    expect(peek()).toBeNull();
    expect(preview()).toBeNull();
    expect(input().props.value).toBe('ㅋㅋㅋ');
    expect(row()).not.toBeNull();
    fireEvent.press(cellOf('laugh_a')); // 낭독의 누르기는 터치 없이 온다
    expect(preview()).toBeTruthy();
  });

  it('키보드가 도크를 띄워 JS 가 아는 칸의 자리가 실제보다 아래여도, 조금 떨린 손가락이 꾹 누르기와 누르기를 잃지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const responder = () => cellOf('laugh_a').props as Record<string, (event: unknown) => void>;
    const lifted = {measure: (done: (...box: number[]) => void) => done(14, 6, 64, 64, 14, 400 + 260)};
    const event = (pageX: number) => ({persist: () => {}, currentTarget: lifted, nativeEvent: {pageX, pageY: 420, touches: [{pageX, pageY: 420}], changedTouches: [{pageX, pageY: 420}]}});
    const hand = thumb('laugh_a');
    hand.down(40);
    act(() => responder().onResponderGrant(event(40)));
    act(() => responder().onResponderMove(event(41)));
    wait(LONG_PRESS_MS);
    expect(peek()).not.toBeNull();
    act(() => responder().onResponderRelease(event(41)));
    hand.up(41, false);
    wait(0);
    expect(peek()).toBeNull();
    expect(preview()).toBeNull();
    act(() => responder().onResponderGrant(event(40)));
    act(() => responder().onResponderMove(event(41)));
    act(() => responder().onResponderRelease(event(41)));
    expect(preview()).toBeTruthy();
  });

  it('「되돌리기」 · 미리 보기 ✕ · ☺ 도 떨리는 손가락에 눌린다 (#8185)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(mute());
    pressLifted('composer-expression-suggest-unmute', 4);
    expect(undo()).toBeNull();
    fireEvent.press(cellOf('laugh_a'));
    expect(preview()).toBeTruthy();
    pressLifted('composer-expression-preview-clear', 4);
    expect(preview()).toBeNull();
    pressLifted('composer-expression', 4);
    expect(screen.getByTestId('composer-expression').props.accessibilityState.selected).toBe(true);
  });

  it('누른 채 칸 밖으로 나가 뗀 손가락은 고르지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const hand = thumb('laugh_a');
    hand.down(50);
    hand.move(150);
    hand.up(150, true);
    expect(preview()).toBeNull();
  });

  it('크게 보는 손가락은 쓸어내리기도 화면 가장자리 밀기도 가져가지 못한다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const edge = finger(pane()); // 첫 칸은 왼쪽 가장자리 24pt 안에서 시작한다
    const press = thumb('laugh_a');
    edge.down(20, 400);
    press.down(20);
    press.long();
    expect(edge.move(60, 400)).toBe(false);
    const down = finger(row() as unknown as Parameters<typeof finger>[0]);
    down.down(50, 400);
    expect(down.move(50, 440)).toBe(false);
    press.up(60, false);
    wait(0);
    // 떼고 나면 둘 다 돌아온다.
    const after = finger(pane());
    after.down(20, 400);
    expect(after.move(60, 400)).toBe(true);
  });

  it('크게 보기는 눈으로만 보는 것이다: 누를 수 없고 낭독에서 빠진다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const hand = thumb('laugh_a');
    hand.down(50);
    hand.long();
    expect(peek()!.props.pointerEvents).toBe('none');
    expect(peek()!.props.accessibilityElementsHidden).toBe(true);
  });

  it('다른 손가락이 대화 목록에 얹혀 있어도: 떼면 크게 보기가 닫히고 줄이 풀리고 아무것도 고르지 않는다. 바뀐 직후의 탭도 받지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    focusInput();
    typeText('ㅋㅋㅋ');
    const resting = [{identifier: 'other'}];
    const early = thumb('laugh_a', resting);
    early.down(50);
    early.up(50, true);
    wait(0);
    expect(preview()).toBeNull();
    wait(FRESH_MS);
    const hand = thumb('laugh_a', resting);
    hand.down(50);
    hand.long();
    hand.move(50 + 66);
    expect(peeked()).toBe('laugh_b');
    hand.up(50, true);
    wait(0);
    expect(peek()).toBeNull();
    expect(preview()).toBeNull();
    typeText('ㅋㅋㅋ 그런데 회의 자료를 먼저 볼게요'); // 풀렸으면 딴말 뒤에 걷힌다
    wait(3000);
    expect(row()).toBeNull();
  });

  it('시스템이 터치를 가져가면 닫히고 줄이 다시 풀린다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const hand = thumb('laugh_a');
    hand.down(50);
    hand.long();
    hand.cancel();
    wait(0);
    expect(peek()).toBeNull();
    typeText('');
    expect(row()).toBeNull();
  });
});

describe('✕ - 이 대화에서 비슷한 말까지 끈다', () => {
  it('끄면 「되돌리기」가 5초 서고 낭독으로 알린다. 되돌리면 줄이 다시 선다', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(mute());
    expect(row()).toBeNull();
    expect(undo()).toHaveTextContent('‘ㅋㅋ’ 추천을 껐어요되돌리기');
    expect(announce.mock.calls).toEqual([['‘ㅋㅋ’ 추천을 껐어요']]);
    typeText('ㅋㅋㅋㅋ'); // 계속 쳐도 남는다
    expect(undo()).not.toBeNull();
    fireEvent.press(screen.getByTestId('composer-expression-suggest-unmute'));
    expect(undo()).toBeNull();
    expect(names()).toEqual(['laugh_a', 'laugh_b', 'laugh_c']);
    fireEvent.press(mute());
    wait(SUGGEST_UNDO_MS - 1);
    expect(undo()).not.toBeNull();
    wait(1);
    expect(undo()).toBeNull();
  });

  it('끈 말은 비슷한 말(「웃겨」)도, 입력창을 다시 세워도, 그 대화의 스레드에서도 안 뜬다. 다른 말·다른 대화에는 뜬다', async () => {
    const {store} = await loadedStore();
    const {remountIn} = mount(store);
    typeAndPause('ㅋㅋㅋ');
    fireEvent.press(mute());
    for (const text of ['', 'ㅋㅋㅋ', '', '웃겨']) typeAndPause(text);
    expect(row()).toBeNull();
    typeAndPause('배고파');
    expect(names()).toEqual(['hungry_a']);
    remountIn(OTHER_TARGET);
    typeAndPause('웃겨');
    expect(names()).toEqual(['laugh_a', 'laugh_b', 'laugh_c']);
    remountIn({...TARGET, rootId: 'root-1'} as typeof TARGET);
    typeAndPause('ㅋㅋ');
    expect(row()).toBeNull();
  });
});

describe('「이번만 닫기」 - 줄을 아래로 쓸어내리기, 낭독은 같은 일을 하는 접근성 동작 (#5602)', () => {
  const tray = () => row() as unknown as Parameters<typeof finger>[0];

  it('반 칸 넘게 쓸어내리면 닫힌다: 같은 말에는 안 서고 다음 말에는 선다. 끄지 않는다(✕ 와 다르다)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋ');
    const hand = finger(tray());
    hand.down(100, 400);
    expect(hand.move(102, 410)).toBe(true); // 아래로, 문턱(8) 넘게 → 줄이 가져간다
    // 가져간 자리부터 잰다(`PanResponder` 는 가져가는 순간 거리를 0으로 둔다): 문턱보다 2 더, 천천히(속도로 닫히지 않게).
    hand.move(102, 410 + SWIPE_DISMISS_PT + 2, 400);
    hand.up();
    expect(row()).toBeNull();
    expect(undo()).toBeNull();
    typeAndPause('ㅋㅋㅋ');
    expect(row()).toBeNull();
    typeAndPause('ㅋㅋㅋ 배고파');
    expect(names()).toEqual(['hungry_a']);
    typeAndPause('');
    typeAndPause('ㅋㅋ'); // 다 지우면 풀린다
    expect(row()).not.toBeNull();
  });

  it('짧게·천천히 끌다 놓으면 닫히지 않고, 가로로 먼저 움직인 손가락과 탭은 줄이 가져가지 않는다(그림 누르기 그대로)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋ');
    const slow = finger(tray());
    slow.down(100, 400);
    expect(slow.move(100, 412, 200)).toBe(true);
    slow.move(100, 412 + SWIPE_DISMISS_PT - 2, 400);
    slow.up();
    expect(row()).not.toBeNull();
    const sideways = finger(tray());
    sideways.down(100, 400);
    expect(sideways.move(130, 410)).toBe(false);
    const up = finger(tray());
    up.down(100, 400);
    expect(up.move(100, 380)).toBe(false);
    const tap = finger(tray());
    tap.down(100, 400);
    expect(tap.move(101, 404)).toBe(false);
    expect(row()).not.toBeNull();
    // 짧아도 아래로 빠르게 튕기면 닫는다(0.7pt/ms 넘게).
    const flick = finger(tray());
    flick.down(100, 400);
    expect(flick.move(100, 410, 10)).toBe(true);
    flick.move(100, 420, 10);
    flick.up();
    expect(row()).toBeNull();
  });

  it('낭독: 칸·✕ 의 동작 목록에 「이번만 닫기」가 있고 두 손가락 Z(나가기)도 같다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋ');
    const cell = cellOf('laugh_a');
    expect(cell.props.accessibilityActions).toEqual([{name: expect.any(String), label: '이번만 닫기'}]);
    expect(mute().props.accessibilityActions).toEqual(cell.props.accessibilityActions);
    fireEvent(cell, 'accessibilityAction', {nativeEvent: {actionName: cell.props.accessibilityActions[0].name}});
    expect(row()).toBeNull();
    typeAndPause('ㅋㅋ 배고파');
    expect(row()).not.toBeNull();
    act(() => void row()!.props.onAccessibilityEscape());
    expect(row()).toBeNull();
  });
});

describe('줄이 서지 않는 때', () => {
  it('이모티콘 창이 열려 있는 동안에는 없다(키보드로 칠 때만)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    expect(row()).not.toBeNull();
    fireEvent.press(screen.getByTestId('composer-expression'));
    expect(row()).toBeNull();
    wait(1000);
    expect(row()).toBeNull();
  });

  it('입력창에 포커스가 없으면(키보드를 내렸으면) 없고, 돌아오면 다시 맞춘다', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    act(() => void fireEvent(input(), 'blur'));
    expect(row()).toBeNull();
    wait(1000);
    expect(row()).toBeNull();
    focusInput();
    wait(REST_MS);
    expect(row()).not.toBeNull();
  });

  it.each([
    ['묶음 보내기를 켜지 않은 입력창(올릴 곳이 없다)', {expressionBundle: false}],
    ['오프라인(그림을 받을 수 없다)', {offline: true}],
  ])('%s 에는 없다', async (_name, props) => {
    const {store} = await loadedStore();
    mount(store, props);
    typeAndPause('ㅋㅋㅋ');
    expect(row()).toBeNull();
  });
});

type JsonNode = {type: string; props: Record<string, unknown>; children: Array<JsonNode | string> | null};
/** 흐름 안의 화면: 절대 위치 층(흐름 밖이라 자리를 먹지 않는다)을 뺀 나머지 트리. 이것이 같으면 도크·목록의 배치 입력이 같다. 입력칸의 글은 뺀다(글의 높이는 거울이 정한다). */
function flowTree(node: JsonNode | JsonNode[] | string | null): unknown {
  if (node === null || typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(flowTree);
  if ((StyleSheet.flatten(node.props.style as never) as {position?: string} | undefined)?.position === 'absolute') return null;
  // 손잡이(함수)는 렌더마다 새 값이라 뺀다: 배치를 정하는 것은 값(스타일·글·속성)이다.
  const values = Object.fromEntries(Object.entries(node.props).filter(([, value]) => typeof value !== 'function'));
  return {type: node.type, props: {...values, style: StyleSheet.flatten(node.props.style as never)}, children: (node.children ?? []).map(flowTree).filter(child => child !== null)};
}

describe('자리', () => {
  it('서기 → 크게 보기 → 끄기 → 되돌리기 → 고르기 → 닫기까지 흐름 안의 화면이 똑같다: 도크 높이가 그대로라 입력창과 대화가 밀리지 않는다', async () => {
    const {store} = await loadedStore();
    mount(store);
    const flow = () => flowTree(screen.toJSON() as JsonNode);
    focusInput();
    typeText('배고파');
    expect(row()).toBeNull();
    const before = flow();
    wait(REST_MS);
    expect(row()).not.toBeNull();
    expect(flow()).toEqual(before);
    const hand = thumb('hungry_a');
    hand.down(50);
    hand.long();
    expect(peek()).not.toBeNull();
    expect(flow()).toEqual(before);
    hand.up(50, false);
    wait(0);
    fireEvent.press(mute());
    expect(undo()).not.toBeNull();
    expect(flow()).toEqual(before);
    fireEvent.press(screen.getByTestId('composer-expression-suggest-unmute'));
    expect(row()).not.toBeNull();
    // 판도 흐름 밖이다. 글은 낱말 하나가 아니라서 그대로 남는다(글이 비면 보내기의 모양이 바뀐다).
    typeText('오늘 배고파');
    const typed = flow();
    fireEvent.press(cellOf('hungry_a'));
    expect(preview()).toBeTruthy();
    expect(flow()).toEqual(typed);
    act(() => void row()!.props.onAccessibilityEscape());
    expect(row()).toBeNull();
    expect(flow()).toEqual(typed);
  });

  it('도크 밖으로 뜨고 바깥 칸은 눌림을 받지 않는다. 띠의 양끝은 알약의 양쪽 가장자리와 맞는다 (#5492)', async () => {
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const host = screen.getByTestId('composer-expression-suggest-host');
    const style = StyleSheet.flatten(host.props.style);
    expect([style.position, style.bottom, style.left, style.right]).toEqual(['absolute', '100%', 0, 0]);
    expect(style.marginBottom).toBe(space.sm);
    expect(host.props.pointerEvents).toBe('box-none');
    expect(within(screen.getByTestId('composer-root')).getByTestId('composer-expression-suggest-host')).toBeTruthy();
    const {width, fontScale} = Dimensions.get('window');
    expect(style.paddingHorizontal).toBe(composerFloat(width, fontScale));
    expect(StyleSheet.flatten(screen.getByTestId('composer-pill').props.style).marginHorizontal).toBe(style.paddingHorizontal);
  });

  it.each([
    [430, 63],
    [402, 57],
    [390, 55],
    [375, 52],
    [320, 50],
  ])('창 폭 %i: 칸이 %i 이고 다섯 칸과 양 끝이 한 줄에 다 들어간다. 누르는 자리는 44 이상이고 서로 겹치지 않는다', async (width, expected) => {
    const tray = width - 2 * composerFloat(width, 1);
    const cell = suggestCellWidth(tray);
    expect(cell).toBe(expected);
    expect(cell).toBeGreaterThanOrEqual(TOUCH_TARGET);
    const {store} = await loadedStore();
    mount(store);
    typeAndPause('ㅋㅋㅋ');
    const style = StyleSheet.flatten(row()!.props.style);
    const cross = StyleSheet.flatten(mute().props.style);
    const slop = Number(mute().props.hitSlop);
    expect(cross.width + 2 * slop).toBe(TOUCH_TARGET);
    const pad = style.borderWidth + style.paddingHorizontal;
    // ⇄ 의 자리 · 다섯 칸 · 세로줄 · ✕ 의 자리.
    expect(2 * pad + suggestTurnWidth(tray) + 5 * cell + 1 + TOUCH_TARGET).toBeLessThanOrEqual(tray);
  });
});
