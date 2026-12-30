import * as pillLayout from '@momo/core/features/timeline/reactionLayout';
import * as hero from '../src/features/attachments/heroSource';
import {contrast} from '@momo/core/design/color';
import type {Message} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {FIXTURE_EXPRESSIONS} from '@momo/core/features/expressions/fixtures';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {paletteFrom} from '../src/design/tokens';
import {bubbleFor, conversationFloor} from '../src/features/conversation/bubble';
import {FixedScheme} from '../src/design/theme';
import {CONV} from '../src/features/conversation/convDesign';
import {AttachmentList} from '../src/features/attachments/AttachmentList';
import * as attachmentContent from '../src/features/attachments/content';
import {resetFileCardStoreForTest} from '../src/features/attachments/fileCardStore';
import {resetThemeFileCardsForTest} from '../src/features/attachments/ThemeFileCard';
import {PhoneExpressions} from '../src/features/expressions/ExpressionProvider';
import {timeLabel} from '../src/features/conversation/MessageActionSheet';
import {MessageRow, PendingRow, WorkingRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {ROW_FACE} from '../src/features/conversation/rowFace';
import {SEND_ACTIONS_ROOM} from '../src/features/conversation/sendMark';
import {Timeline} from '../src/features/conversation/Timeline';
import {drainRender, flat, member} from './testkit';

// =============================================================================
// #6187 — 폰 대화의 좌우 배치 ① 내 글 뼈대 (시안 6 B1 · B2 · B3 · B5 · B7, owner 2026-11-30 확정, ADR-0189 증보 4).
//
// 계약: 내 글은 오른쪽 끝(화면에서 16)에 묶이고 폭은 화면의 75%까지, 그 줄에는 얼굴 · 이름이 없다. 시각 · 느린 전송 표시 · 상태 칩은 말풍선
// 바깥 아래 한 칸에 서고 묶음(같은 사람 · 같은 분)의 마지막 줄만 시각을 진다. 남의 글 줄과 「줄로 보기」 배치는 예전 그대로다.
//
// jest 는 레이아웃을 하지 않는다 — pt 는 시뮬레이터가 잰다(PR 본문). 여기서는 그 pt 를 만드는 **값과 구조**를 잰다: 말풍선의 정렬 · 폭 상한,
// 줄이 쓰는 자리, 시각 노드의 수와 자리. 이름은 모두 지어낸 것이다.
// =============================================================================

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws', member: {id: '11111111-1111-4111-8111-111111111111'}, signOut: jest.fn()}),
}));
// 큰 이모티콘 줄(#6188 수리 1)의 폭만 잰다 — 그림을 받는 층은 이 시험의 몫이 아니라 정사각 칸 하나로 세운다.
jest.mock('../src/features/expressions/ExpressionImage', () => {
  const {View} = jest.requireActual('react-native');
  return {ExpressionImage: () => <View testID="expression-image-stub" />};
});

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const AGENT = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const HIDDEN = {includeHiddenElements: true} as const;
const MINUTE = 60_000;
const BASE = Date.UTC(2026, 10, 30, 5, 0, 0);
const ROW_LAYOUT = {layout: 'row'} as const;

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '나', handle: 'me'}),
  member({id: OTHER, displayName: '김도현', handle: 'dohyun'}),
  member({id: AGENT, displayName: '정리 도우미', handle: 'tidy', kind: 'agent'}),
]);

const ACTIONS = {
  myMemberId: SELF,
  onToggleReaction: async () => {},
  onEdit: async () => {},
  onDelete: async () => {},
} as unknown as MessageRowActions;

function message(seq: number, author: string, body: string, atMs: number, over: Partial<Message> = {}): Message {
  return {
    id: `00000000-0000-4000-8000-0000000061${String(seq).padStart(2, '0')}`,
    channelId: 'ch',
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs: atMs,
    ...over,
  };
}

// Jest 의 창은 글자 배율이 2 다. 이 파일의 수는 기본 글자의 것이고, 큰 글자를 보는 시험은 배율을 직접 준다.
const BASE_WINDOW = {...Dimensions.get('window'), fontScale: 1};
function setWidth(width: number, fontScale = 1) {
  const window = {...BASE_WINDOW, width, fontScale};
  Dimensions.set({window, screen: window});
}

beforeEach(() => Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW}));

afterEach(async () => {
  await drainRender();
  cleanup();
  resetFileCardStoreForTest();
});

function row(m: Message, extra: Partial<React.ComponentProps<typeof MessageRow>> = {}, bubble?: typeof ROW_LAYOUT) {
  return render(
    <FixedScheme scheme="light" bubble={bubble}>
      <MessageRow message={m} startsGroup directory={DIRECTORY} chips={[]} nowMs={BASE} actions={ACTIONS} {...extra} />
    </FixedScheme>,
  );
}

/** 노드에서 위로 올라가며 펼친 스타일들. */
function ancestors(node: {parent: unknown; props: {style?: unknown}} | null): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (let at = node; at !== null && at !== undefined; at = at.parent as typeof node) out.push(flat(at.props?.style));
  return out;
}

describe('내 글은 오른쪽, 남의 글은 왼쪽 — 판정이 자리를 정한다', () => {
  it.each([320, 393, 430])('폭 %ipt: 내 말풍선은 오른쪽 끝에 묶이고 폭 상한은 화면 × 0.75, 줄에 얼굴 · 이름이 없다', width => {
    setWidth(width);
    row(message(1, SELF, '지금 볼게요', BASE));
    const bubble = flat(screen.getByTestId('message-bubble').props.style);
    expect(bubble.alignSelf).toBe('flex-end');
    expect(bubble.maxWidth).toBeCloseTo(width * 0.75, 5);
    // 393 에서 295 이하(이슈 수용 기준의 수).
    if (width === 393) expect(bubble.maxWidth).toBeLessThanOrEqual(295);
    // 오른쪽 끝 16 = 행 그릇 바깥 + 안쪽 여백(줄은 본문 칸의 오른쪽 끝까지 쓴다).
    const line = flat(screen.getByTestId('message-bubble-line').props.style);
    expect(line.justifyContent).toBe('flex-end');
    expect(ROW_FACE.outer + ROW_FACE.inner).toBe(16);
    // 줄이 아바타 칸까지 왼쪽으로 쓴다 — 시각 칸이 설 자리다(본문 칸 밖의 것들은 그대로).
    expect(line.marginLeft).toBe(-(CONV.avatar + CONV.avatarGap));
    expect(screen.queryByTestId('message-avatar-slot')).toBeNull();
    expect(screen.queryByText('나')).toBeNull();
  });

  // #6188(시안 6 B1 · 덧물음 ㄷ): 남의 글은 왼쪽 그대로이고 얼굴 · 이름 줄도 그대로다. 시각만 이름 줄에서 빠져 말풍선 오른쪽 아래 칸에 서고,
  // 말풍선의 폭 상한은 본문 칸에서 시각 칸 42를 비운 값이다(화면 − 82 − 42).
  it.each([
    [320, 196],
    [393, 269],
    [430, 306],
  ])('폭 %ipt: 남의 말풍선은 왼쪽 · 폭 상한 %ipt(본문 칸 − 42), 시각은 말풍선 오른쪽 칸 — 얼굴 · 이름은 그대로, 줄 확장 없음', (width, cap) => {
    setWidth(width);
    row(message(1, OTHER, '시안 3판 올렸어요', BASE));
    const bubble = flat(screen.getByTestId('message-bubble').props.style);
    expect(bubble.alignSelf).toBe('flex-start');
    expect(bubble.maxWidth).toBe(cap);
    expect(screen.getByTestId('message-avatar-slot')).toBeTruthy();
    expect(screen.getByText('김도현')).toBeTruthy();
    // [말풍선][시각 칸] — 칸이 말풍선 **뒤**(오른쪽)이고 줄은 왼쪽 맞춤, 아바타 칸으로 넓히지 않는다.
    const line = screen.getByTestId('message-bubble-line');
    const lineStyle = flat(line.props.style);
    expect(lineStyle.justifyContent).toBe('flex-start');
    expect(lineStyle.marginLeft ?? 0).toBe(0);
    type Json = {props: {testID?: string}; children: Array<Json | string> | null};
    const find = (node: Json | Json[] | string | null, id: string): Json | null => {
      if (node === null || typeof node === 'string') return null;
      if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean) ?? null;
      if (node.props?.testID === id) return node;
      return (node.children ?? []).map(child => find(child, id)).find(Boolean) ?? null;
    };
    const lineJson = find(screen.toJSON() as never, 'message-bubble-line')!;
    expect((lineJson.children ?? []).map(child => (typeof child === 'string' ? child : child.props.testID))).toEqual(['message-bubble', 'row-side-meta']);
    // 이름 줄은 시각을 내려놓아도 높이가 그대로다: 같은 글자 · 같은 줄 상자의 보이지 않는 폭 0 글자가 이름과 기준선을 맞춘다(393 실측 21.33 유지).
    const hold = screen.getByTestId('row-time-hold', HIDDEN);
    // 지킴이에서 올라가 이름을 처음 품는 상자 = 이름 줄(말풍선은 품지 않는다).
    let nameLine = hold.parent;
    while (nameLine !== null && within(nameLine).queryAllByText('김도현', HIDDEN).length === 0) nameLine = nameLine.parent;
    expect(nameLine).not.toBeNull();
    expect(within(nameLine!).queryAllByTestId('message-bubble', HIDDEN)).toHaveLength(0);
    expect(flat(hold.props.style)).toMatchObject({width: 0, opacity: 0, lineHeight: CONV.whoLine});
    expect(hold.props.accessibilityElementsHidden).toBe(true);
    // 시각 노드는 하나이고 그 칸 안이다(이름 줄에는 없다). 낭독에서는 숨고, 행의 낭독 문장이 글쓴이와 시각을 그대로 말한다.
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    const time = within(line).getByTestId('row-time', HIDDEN);
    expect(time.props.accessibilityElementsHidden).toBe(true);
    const label: string = screen.getByTestId('message-row').props.accessibilityLabel;
    expect(label).toContain('김도현');
    expect(label).toContain(timeLabel(BASE));
  });

  it('줄로 보기 배치에서는 내 글도 예전처럼 왼쪽 — 얼굴 · 이름 줄의 시각, 시각 칸 없음', () => {
    row(message(1, SELF, '지금 볼게요', BASE), {}, ROW_LAYOUT);
    expect(screen.getByTestId('message-avatar-slot')).toBeTruthy();
    expect(screen.getByText('나')).toBeTruthy();
    expect(screen.queryByTestId('message-bubble')).toBeNull();
    expect(screen.queryByTestId('row-side-meta')).toBeNull();
    expect(flat(screen.getByTestId('row-time', HIDDEN).props.style).lineHeight).toBe(CONV.whoLine);
  });

  it('내 글의 시각은 말풍선 왼쪽 칸에 서고 낭독에서는 숨는다 — 행의 낭독 문장은 글쓴이와 시각을 그대로 말한다', () => {
    row(message(1, SELF, '지금 볼게요', BASE));
    const line = screen.getByTestId('message-bubble-line');
    // [시각 칸][말풍선] — 칸이 말풍선 **앞**(왼쪽)이다(그려진 호스트 트리의 자식 차례).
    type Json = {props: {testID?: string}; children: Array<Json | string> | null};
    const find = (node: Json | Json[] | string | null, id: string): Json | null => {
      if (node === null || typeof node === 'string') return null;
      if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean) ?? null;
      if (node.props?.testID === id) return node;
      return (node.children ?? []).map(child => find(child, id)).find(Boolean) ?? null;
    };
    const lineJson = find(screen.toJSON() as never, 'message-bubble-line')!;
    const kids = (lineJson.children ?? []).map(child => (typeof child === 'string' ? child : child.props.testID));
    expect(kids).toEqual(['row-side-meta', 'message-bubble']);
    const time = within(line).getByTestId('row-time', HIDDEN);
    expect(time.props.accessibilityElementsHidden).toBe(true);
    const label: string = screen.getByTestId('message-row').props.accessibilityLabel;
    expect(label).toContain('나');
    expect(label).toContain('지금 볼게요');
  });
});

describe('묶음의 마지막 줄만 시각을 진다', () => {
  const surfaces = [
    ['대화', {}],
    // 스레드 판이 같은 목록 부품에 주는 값(`ThreadPanel`).
    ['스레드 판', {markReplies: false, showRollup: false}],
  ] as const;

  function timeline(messages: Message[], extra: object) {
    return (
      <FixedScheme scheme="light">
        <Timeline
          messages={messages}
          directory={DIRECTORY}
          status="ready"
          channelKind="dm"
          myMemberId={SELF}
          nowMs={BASE + 10 * MINUTE}
          actions={ACTIONS}
          {...extra}
        />
      </FixedScheme>
    );
  }
  const rowOf = (body: string) =>
    screen.getAllByTestId('message-row').find(node => within(node).queryAllByText(body).length > 0)!;
  const timesIn = (body: string) => within(rowOf(body)).queryAllByTestId('row-time', HIDDEN).length;

  it.each(surfaces)('%s: 같은 분에 이어 보낸 내 글 셋 — 시각 노드는 1개, 마지막 줄. 넷째가 붙으면 그 줄로 옮겨 간다', (_name, extra) => {
    const three = [
      message(1, SELF, '첫째 줄', BASE + 2_000),
      message(2, SELF, '둘째 줄', BASE + 10_000),
      message(3, SELF, '셋째 줄', BASE + 30_000),
    ];
    const view = render(timeline(three, extra));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect([timesIn('첫째 줄'), timesIn('둘째 줄'), timesIn('셋째 줄')]).toEqual([0, 0, 1]);

    view.rerender(timeline([...three, message(4, SELF, '넷째 줄', BASE + 40_000)], extra));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect([timesIn('셋째 줄'), timesIn('넷째 줄')]).toEqual([0, 1]);
  });

  it.each(surfaces)('%s: 남의 글이 끼면 묶음이 갈린다 — 내 묶음마다 시각이 하나', (_name, extra) => {
    render(
      timeline(
        [
          message(1, SELF, '내 첫 묶음', BASE + 2_000),
          message(2, OTHER, '남의 글', BASE + 5_000),
          message(3, SELF, '내 둘째 묶음 하나', BASE + 8_000),
          message(4, SELF, '내 둘째 묶음 둘', BASE + 9_000),
        ],
        extra,
      ),
    );
    expect([timesIn('내 첫 묶음'), timesIn('내 둘째 묶음 하나'), timesIn('내 둘째 묶음 둘')]).toEqual([1, 0, 1]);
  });

  it('말풍선이 없는 묶음도 시각이 하나 — 코드 블록만 보낸 글은 블록 아래 오른쪽, 블록은 줄 확장 밖(폭 그대로)', () => {
    render(timeline([message(1, SELF, '```\nconst gap = 20;\n```', BASE + 2_000)], {}));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    const below = screen.getByTestId('row-side-meta-below');
    // 칸이 줄 폭을 받고(칩이 쓸 폭을 재려고) 안의 것들이 오른쪽 끝에 붙는다.
    expect(flat(within(below).getByTestId('row-side-meta').props.style).alignItems).toBe('flex-end');
    // 블록의 조상 어디에도 왼쪽으로 넓히는 음수 마진이 없다 — 블록은 예전 본문 칸 그대로다.
    const block = screen.getByTestId('message-code-block');
    expect(ancestors(block as never).some(style => typeof style.marginLeft === 'number' && style.marginLeft < 0)).toBe(false);
    expect(screen.queryByTestId('message-bubble-line')).toBeNull();
  });

  // 회귀(#6187 코드 High 5): 코드만 보낸 줄 뒤에 같은 분의 글이 붙으면 그 줄의 아래 칸이 통째로 빠져 줄이 낮아졌다.
  it('코드만 보낸 줄 뒤에 같은 분의 글이 붙어도 그 줄의 아래 칸은 남는다 — 시각만 새 마지막 줄로 옮기고, 같은 글자 크기의 자리 지킴이가 높이를 지킨다', () => {
    const code = message(1, SELF, '```\nconst gap = 20;\n```', BASE + 2_000);
    const view = render(timeline([code], {}));
    const codeRow = () => screen.getAllByTestId('message-row')[0]!;
    const time = within(codeRow()).getByTestId('row-time', HIDDEN);
    const timeStyle = flat(time.props.style);
    const timeScaleCap = time.props.maxFontSizeMultiplier;
    view.rerender(timeline([code, message(2, SELF, '이어서 보낸 글', BASE + 9_000)], {}));
    const below = within(codeRow()).getByTestId('row-side-meta-below');
    expect(within(below).queryAllByTestId('row-time', HIDDEN)).toHaveLength(0);
    const hold = within(below).getByTestId('row-time-hold', HIDDEN);
    // 같은 글자 · 같은 줄 상자 · 같은 배율 상한 — 보이지 않을 뿐이다.
    const {opacity, ...holdStyle} = flat(hold.props.style);
    expect(opacity).toBe(0);
    expect(holdStyle).toEqual(timeStyle);
    expect(hold.props.maxFontSizeMultiplier).toBe(timeScaleCap);
    expect(hold.props.accessibilityElementsHidden).toBe(true);
    expect(timesIn('이어서 보낸 글')).toBe(1);
  });

  it('파일만 보낸 글도 시각이 하나 — 그 파일 칸의 왼쪽 칸(#6365: 맨 아래 덩어리의 왼쪽 아래, 아래 오른쪽 한 줄은 덩어리가 없을 때만)', () => {
    render(
      timeline(
        [message(1, SELF, '', BASE + 2_000, {attachments: [{id: 'att-1', name: '회의록.pdf', mime: 'application/pdf', sizeBytes: 2048}]})],
        {},
      ),
    );
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(screen.getByTestId('attachment-trailing-line')).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(screen.queryByTestId('row-side-meta-below')).toBeNull();
  });
});

describe('상태 칩 · 메아리 · 실패 — 같은 칸, 말풍선은 제자리', () => {
  const chip = {kind: 'working', word: '작업 중', mark: 'dot', tone: 'working', label: '코메토가 작업 중이에요.', runIds: ['run-1']} as const;

  it('에이전트를 부른 내 글이 묶음의 첫 줄이 아니어도 칩이 선다 — 시각 위, 말풍선 왼쪽 칸. 칩이 따로 낭독되게 행을 합치지 않는다', () => {
    row(message(2, SELF, '@kometo 표로 정리해 줘요', BASE), {startsGroup: false, endsGroup: false, requestChip: chip as never, runStatus: []});
    const meta = screen.getByTestId('row-side-meta');
    expect(within(meta).getByTestId('request-status-chip')).toBeTruthy();
    expect(within(meta).queryAllByTestId('row-time', HIDDEN)).toHaveLength(0);
    expect(screen.getByTestId('message-row').props.accessible).toBe(false);
  });

  it('칩 때문에 행을 합치지 않는 내 글 줄은 말풍선이 행의 낭독 문장(글쓴이 · 시각 · 본문)을 말한다 — 이름 줄이 없어도 누구의 언제 글인지 귀에 닿는다', () => {
    row(message(1, SELF, '@kometo 표로 정리해 줘요', BASE), {requestChip: chip as never, runStatus: []});
    expect(screen.getByTestId('message-row').props.accessible).toBe(false);
    const bubble = screen.getByTestId('message-bubble');
    expect(bubble.props.accessible).toBe(true);
    expect(bubble.props.accessibilityLabel).toContain('나');
    expect(bubble.props.accessibilityLabel).toContain(timeLabel(BASE));
    // 시각 글자는 같은 말을 두 번 하지 않는다.
    expect(screen.getByTestId('row-time', HIDDEN).props.accessibilityElementsHidden).toBe(true);
  });

  it('합친 내 글 줄의 시각은 낭독에서 숨는다 — 행의 낭독 문장이 이미 말한다(두 번 읽지 않는다)', () => {
    row(message(1, SELF, '지금 볼게요', BASE));
    expect(screen.getByTestId('message-row').props.accessible).toBe(true);
    expect(screen.getByTestId('row-time', HIDDEN).props.accessibilityElementsHidden).toBe(true);
  });

  it('칩이 서고 져도 말풍선의 펼친 스타일이 같다 — 칸은 말풍선의 폭을 정하지 않는다', () => {
    const view = row(message(1, SELF, '@kometo 표로 정리해 줘요', BASE), {requestChip: chip as never, runStatus: []});
    const withChip = flat(screen.getByTestId('message-bubble').props.style);
    view.unmount();
    row(message(1, SELF, '@kometo 표로 정리해 줘요', BASE), {requestChip: undefined, runStatus: []});
    expect(flat(screen.getByTestId('message-bubble').props.style)).toEqual(withChip);
  });

  const pending = (status: PendingMessage['status'], createdAtMs = Date.now()): PendingMessage =>
    ({clientMsgId: 'c-1', channelId: 'ch', authorMemberId: SELF, body: '회의실은 3층이에요', status, sinceSeq: null, createdAtMs}) as never;

  it('보내는 중인 글과 서버 사본은 같은 줄 · 같은 말풍선이다(바뀔 때 x · 폭이 움직이지 않는다)', () => {
    setWidth(393);
    const echo = render(
      <FixedScheme scheme="light">
        <PendingRow pending={pending('sending', BASE)} startsGroup directory={DIRECTORY} />
      </FixedScheme>,
    );
    const echoLine = flat(screen.getByTestId('message-bubble-line').props.style);
    const echoBubble = flat(screen.getByTestId('message-bubble').props.style);
    echo.unmount();
    row(message(1, SELF, '회의실은 3층이에요', BASE));
    expect(flat(screen.getByTestId('message-bubble-line').props.style)).toEqual(echoLine);
    expect(flat(screen.getByTestId('message-bubble').props.style)).toEqual(echoBubble);
  });

  it('실패한 글: 옅은 말풍선 아래 오른쪽 맞춘 줄(문장 + 단추 둘), 시각 칸은 없다', () => {
    render(
      <FixedScheme scheme="light">
        <PendingRow pending={pending('failed')} startsGroup directory={DIRECTORY} onResend={() => {}} onDiscard={() => {}} />
      </FixedScheme>,
    );
    for (const bubble of screen.getAllByTestId('message-bubble-press')) fireEvent.press(bubble); // 이유는 눌러 펼친다(#6838)
    const reason = screen.getByTestId('pending-failed-reason');
    const failedRow = reason.parent as unknown as {props: {style?: unknown}};
    expect(ancestors(failedRow as never).some(style => style.justifyContent === 'flex-end' && style.flexDirection === 'row')).toBe(true);
    expect(screen.queryByTestId('row-side-meta')).toBeNull();
  });

  // 회귀(#6187 코드 High 3 · 화면 M-3): 칩이 선 내 글이 묶음의 마지막 줄이 아니거나, 실패한 글이 혼자 있으면 글쓴이 · 시각을 말할 원소가 없었다.
  it('칩이 선 내 글 뒤에 내 글이 이어져도, 실패한 글이 혼자여도 — 말풍선이 글쓴이 · 시각을 말하고 칩 · 재시도 단추는 따로 읽힌다', () => {
    const view = row(message(2, SELF, '@kometo 표로 정리해 줘요', BASE), {startsGroup: false, endsGroup: false, requestChip: chip as never, runStatus: []});
    const bubble = screen.getByTestId('message-bubble');
    expect(bubble.props.accessible).toBe(true);
    expect(bubble.props.accessibilityLabel).toContain('나');
    expect(bubble.props.accessibilityLabel).toContain(timeLabel(BASE));
    // 칩은 말풍선 밖 — 자기 라벨로 따로 읽힌다.
    expect(within(bubble).queryByTestId('request-status-chip')).toBeNull();
    expect(screen.getByTestId('request-status-chip').props.accessibilityLabel).toContain('코메토가 작업 중이에요.');
    view.unmount();

    render(
      <FixedScheme scheme="light">
        <PendingRow pending={pending('failed', BASE)} startsGroup directory={DIRECTORY} onResend={() => {}} onDiscard={() => {}} />
      </FixedScheme>,
    );
    // 실패한 말풍선은 이유를 펼치는 단추다(#6838): 단추가 글쓴이 · 시각을 말하고, 아이콘 둘은 말풍선 밖에서 따로 읽힌다.
    const failed = screen.getByTestId('message-bubble-press');
    expect(failed.props.accessibilityRole).toBe('button');
    expect(failed.props.accessibilityLabel).toContain('나');
    expect(failed.props.accessibilityLabel).toContain(timeLabel(BASE));
    expect(within(failed).queryByTestId('pending-resend')).toBeNull();
    expect(within(failed).queryByTestId('pending-discard')).toBeNull();
  });
});

// =============================================================================
// #6188 — 남의 글의 시각(시안 6 B1 · 덧물음 ㄱ · ㄴ · ㄷ · B4, owner 2026-11-30 확정).
//
// 시각은 묶음(같은 사람 · 같은 분)마다 한 번, 묶음에서 덩어리(말풍선 · 사진 · 파일 · 링크 카드 · 큰 이모티콘)를 가진 맨 아래 줄의 그 덩어리
// 오른쪽 아래에 선다(ㄴ). 덩어리가 없는 묶음은 이름 줄 오른쪽 끝이다(ㄱ). 덩어리는 모두 본문 칸 − 42 안이다(ㄷ). 스레드 판은 같은 목록 부품이다.
// =============================================================================
describe('남의 글의 시각 — 묶음의 맨 아래 덩어리 옆에 하나', () => {
  const surfaces = [
    ['대화', {}],
    ['스레드 판', {markReplies: false, showRollup: false}],
  ] as const;
  function timeline(messages: Message[], extra: object = {}, bubble?: {radius?: number; layout?: 'row'},
    background?: React.ComponentProps<typeof FixedScheme>['background']) {
    return (
      <FixedScheme scheme="light" bubble={bubble} background={background}>
        <Timeline
          messages={messages}
          directory={DIRECTORY}
          status="ready"
          channelKind="dm"
          myMemberId={SELF}
          nowMs={BASE + 10 * MINUTE}
          actions={ACTIONS}
          {...extra}
        />
      </FixedScheme>
    );
  }
  const rowOf = (body: string) =>
    screen.getAllByTestId('message-row').find(node => within(node).queryAllByText(body).length > 0)!;
  const timesIn = (body: string) => within(rowOf(body)).queryAllByTestId('row-time', HIDDEN).length;
  const bubbleOf = (body: string) => flat(within(rowOf(body)).getByTestId('message-bubble').props.style);
  /** 이 노드가 이름 줄(작성자 이름과 같은 줄 상자)에 있는가 — 시각 칸(`row-side-meta`) 안이 아닌가. */
  const inSideMeta = (node: {parent: unknown; props: {testID?: string}} | null): boolean => {
    for (let at = node; at !== null && at !== undefined; at = at.parent as typeof node) if (at.props?.testID === 'row-side-meta') return true;
    return false;
  };
  const approval = (seq: number, atMs: number): Message =>
    message(seq, OTHER, '승인 요청', atMs, {
      type: 'approval_request',
      props: {approval_id: `ap-${seq}`, title: '배포 글 올리기', approval_status: 'pending'},
    } as never);

  it.each([[393, 294.75, 283], [320, 240, 210]])('M-2~4 · P-1: 폭 %i, 분을 건너도 이름과 사진은 한 번', (width, max, groupMax) => {
    setWidth(width);
    const messages = [message(1, OTHER, 'a', BASE), message(2, OTHER, 'b', BASE + MINUTE), message(3, SELF, 'c', BASE + MINUTE)];
    const view = render(timeline(messages));
    const left = () => ROW_FACE.outer + flat(within(rowOf('a')).getByTestId('message-press').props.style).paddingLeft;
    expect(left()).toBe(16);
    expect(screen.queryByText('김도현')).toBeNull();
    expect(screen.queryByTestId('message-avatar-slot')).toBeNull();
    expect(['a', 'b', 'c'].map(id => bubbleOf(id).maxWidth)).toEqual([max, max, max]);
    for (const extra of [{dmGroup: {count: 3, agentCount: 0}}, {channelKind: 'public'}]) {
      view.rerender(timeline(messages, extra));
      const kind = extra.dmGroup ? 'groupDm' : 'channel';
      expect(screen.getByTestId('timeline-list').props.data.find((r: {shape?: unknown}) => r.shape).shape.conversation).toBe(kind);
      expect(left()).toBe(52);
      expect(['a', 'b', 'c'].map(id => bubbleOf(id).maxWidth)).toEqual([groupMax, groupMax, max]);
      expect(['a', 'b', 'c'].map(timesIn)).toEqual([1, 1, 1]);
      const name = screen.getByText('김도현');
      expect(within(rowOf('a')).getByText('김도현')).toBe(name);
      expect(flat(name.props.style)).toMatchObject({fontSize: 13, lineHeight: 18, fontWeight: '600'});
      expect(ancestors(name as never)).toContainEqual(expect.objectContaining({paddingLeft: 12}));
      const face = screen.getByTestId('message-avatar-slot');
      expect(within(rowOf('b')).getByTestId('message-avatar-slot')).toBe(face);
      expect(flat(face.props.style)).toMatchObject({left: 0, bottom: 0});
      expect(flat(within(face).getByTestId('avatar-human', HIDDEN).props.style).width).toBe(28);
      expect(ancestors(face as never)).toContainEqual(expect.objectContaining({paddingLeft: 36}));
    }
  });

  it('A-4: 글 아래 사진과 파일은 보낸 쪽만 잇는다', () => {
    const photo = {id: 'p', name: 'p.png', mime: 'image/png', sizeBytes: 1024};
    render(timeline([message(1, OTHER, 'a', BASE, {attachments: [photo]}),
      message(2, SELF, 'b', BASE, {attachments: [{...photo, id: 'f', name: 'f.pdf', mime: 'application/pdf'}]})]));
    expect(bubbleOf('a').borderBottomLeftRadius).toBe(4);
    expect(flat(screen.getByTestId('attachment-preview').props.style).borderTopLeftRadius).toBe(4);
    expect(bubbleOf('b').borderBottomRightRadius).toBe(4);
    expect(flat(screen.getByTestId('attachment-file-card').props.style).borderTopRightRadius).toBe(4);
    expect(['a', 'b'].map(timesIn)).toEqual([1, 1]);
  });

  it('C-1b · C-2 · M-2: 분이 넘어도 모서리는 이어지고 정확히 3분이면 끊긴다', () => {
    const messages = [0, MINUTE, MINUTE + 1000, 4 * MINUTE + 1000].map((offset, i) =>
      message(i + 1, OTHER, String(i), BASE + offset));
    render(timeline(messages));
    expect(bubbleOf('0')).toMatchObject({minWidth: 45, borderTopLeftRadius: 18, borderBottomLeftRadius: 4});
    expect(bubbleOf('1')).toMatchObject({borderTopLeftRadius: 4, borderBottomLeftRadius: 4, borderBottomRightRadius: 18});
    expect(bubbleOf('2')).toMatchObject({borderTopLeftRadius: 4, borderBottomLeftRadius: 18});
    expect(bubbleOf('3').borderTopLeftRadius).toBe(18);
    expect(['0', '1', '2', '3'].map(timesIn)).toEqual([1, 0, 1, 1]);
    const inner = (body: string) => flat(within(rowOf(body)).getByTestId('message-press').props.style);
    const gap = (prev: string, body: string) => Number(flat(rowOf(body).props.style).marginTop ?? 0) +
      Number(inner(prev).paddingBottom ?? inner(prev).paddingVertical) +
      Number(inner(body).paddingTop ?? inner(body).paddingVertical);
    expect(gap('0', '1')).toBe(2);
    expect(gap('1', '2')).toBe(2);
    expect(gap('2', '3')).toBe(16);
  });

  const single = {mine: false, conversation: 'dm', cornerPosition: 'single', shapePosition: 'single',
    showName: false, avatarSize: 0, corners: {topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18}} as const;
  const reacted = {shape: single, chips: [{emoji: '👍', count: 1, mine: false}]};
  const stripBottom = () => flat(screen.getByTestId('reaction-chips').props.style).marginBottom + (44 - 24) / 2;
  it('실패 줄은 알약 아래 6', () => {
    row(message(1, OTHER, 'x', BASE, {state: 'failed'}), {...reacted, onResend: jest.fn()});
    const failure = ancestors(screen.getByTestId('message-resend') as never).find(style => style.flexWrap === 'wrap')!;
    expect(stripBottom() + flat(screen.getByTestId('message-press').props.style).gap + failure.paddingTop).toBe(6);
  });

  it.each(['approval_rejected', 'approval_expired', undefined])('실제 상태 줄만 알약 아래 6 (%s)', endReason => {
    const m = message(1, OTHER, 'x', BASE);
    row(m, {...reacted, runStatus: [{id: 'r', channelId: 'ch', agentMemberId: AGENT, triggerMessageId: m.id,
      phase: endReason === 'approval_rejected' ? 'cancelled' : endReason ? 'timed_out' : 'failed', endReason,
      status: 'failed', leaseState: 'live', stepCount: 1, ahead: [], createdAtMs: BASE, updatedAtMs: BASE}]});
    if (endReason) {
      expect(screen.queryByTestId('message-run-status-row-r')).toBeNull();
      const groupGap = 16;
      const gapBelowPills = 14;
      expect(stripBottom() + groupGap).toBe(gapBelowPills);
    } else {
      const status = flat(screen.getByTestId('message-run-status-open-r').props.style);
      expect(stripBottom() + flat(screen.getByTestId('message-press').props.style).gap + status.marginTop).toBe(6);
    }
  });

  it('숨은 후보 뒤 실제 첫 상태 줄만 위 여백을 빼요', () => {
    const m = message(1, OTHER, 'x', BASE);
    row(m, {...reacted, runStatus: ['hidden', 'first', 'second'].map(id => ({
      id, channelId: 'ch', agentMemberId: AGENT, triggerMessageId: m.id,
      phase: id === 'hidden' ? 'cancelled' : 'failed', endReason: id === 'hidden' ? 'approval_rejected' : undefined,
      status: 'failed', leaseState: 'live', stepCount: 1, ahead: [], createdAtMs: BASE, updatedAtMs: BASE,
    }))});
    expect(['first', 'second'].map(id =>
      flat(screen.getByTestId(`message-run-status-open-${id}`).props.style).marginTop)).toEqual([0, 4]);
  });

  it('반응 없는 말풍선은 폭을 다시 재지 않아요', () => {
    render(timeline([message(1, OTHER, 'x', BASE)]));
    expect(screen.getByTestId('message-bubble').props.onLayout).toBeUndefined();
  });

  it.each(['sending', 'failed'])('A-1: 내 사진 %s, 실패할 때만 옅어져요', status => {
    const pending = [{authorMemberId: SELF, body: '', clientMsgId: 'photo', channelId: 'ch', status,
      createdAtMs: BASE + 1, attachments: [{id: 'p-only', name: 'p.png', mime: 'image/png', sizeBytes: 1024}]}];
    render(timeline([message(1, SELF, 'x', BASE)], {pending}));
    const echo = within(screen.getByTestId('pending-row'));
    expect(echo.queryByTestId('message-bubble')).toBeNull();
    expect(flat(echo.getByTestId('attachment-preview').props.style)).toMatchObject({
      borderTopRightRadius: 4, borderBottomRightRadius: 18, borderTopLeftRadius: 18});
    expect(flat(echo.getByTestId('attachment-list').props.style).opacity ?? 1).toBe(status === 'failed' ? 0.7 : 1);
  });

  it('A-1: 사진은 표시 높이에 맞춰 자르고 아래 모서리만 이어요', () => {
    const photo = {id: 'wide', name: 'a.png', mime: 'image/png', sizeBytes: 1024,
      media: {kind: 'image', width: 560, height: 80} as const};
    setWidth(393);
    render(timeline([message(1, SELF, '', BASE, {attachments: [photo]}), message(2, SELF, 'x', BASE + 1)]));
    const frame = flat(screen.getByTestId('attachment-preview').props.style);
    expect(frame.width).toBeLessThanOrEqual(280);
    expect(frame.height).toBeLessThanOrEqual(40);
    expect(frame).toMatchObject({borderTopRightRadius: frame.height / 4, borderBottomRightRadius: 4,
      borderBottomLeftRadius: frame.height / 4});
  });

  it('A-1: 영상 포스터는 원본 대신 표시 높이 36의 1/4', () => {
    const video = {id: 'clip', name: 'a.mp4', mime: 'video/mp4', sizeBytes: 1024,
      media: {kind: 'video', width: 1280, height: 720, durationMs: 1000, hasPoster: true} as const};
    render(<FixedScheme scheme="light"><AttachmentList channelId="ch" shape={{...single, cornerPosition: 'last'}}
      attachments={[video]} maxWidth={64} /></FixedScheme>);
    expect(flat(screen.getByTestId('attachment-video-frame').props.style)).toMatchObject({
      width: 64, height: 36, borderTopLeftRadius: 4, borderTopRightRadius: 9, borderBottomLeftRadius: 9});
  });

  const photos = (length: number) => Array.from({length}, (_, i) =>
    ({id: 'grid' + i, name: 'p.png', mime: 'image/png', sizeBytes: 1024}));

  it.each([false, true])('링크 카드 폭이 알약의 기준이에요 (사진 %s)', attached => {
    setWidth(430);
    const plan = jest.spyOn(pillLayout, 'reactionLayout');
    const url = 'https://example.com/post';
    const m = message(1, SELF, url, BASE, {attachments: attached ? photos(1) : []});
    render(timeline([m], {reactions: {[m.id]: {'👍': [SELF]}},
      unfurls: {[m.id]: [{id: 'u', messageId: m.id, url, status: 'ok', title: '글', domain: 'example.com'}]}}));
    const width = flat(screen.getByTestId('unfurl-group').props.style).width;
    expect(width).toBe(300);
    expect(plan).toHaveBeenLastCalledWith(expect.objectContaining({bubbleWidth: width}));
    plan.mockRestore();
  });

  it('A-2 · A-4: 글 아래 세 장은 첫 장만 두 칸이고 알약과 시각은 격자에 붙어요', () => {
    setWidth(393);
    const m = message(1, OTHER, 'x', BASE, {attachments: photos(3)});
    render(timeline([m], {reactions: {[m.id]: {'👍': [SELF]}}}));
    const group = screen.getByTestId('attachment-image-group');
    expect(flat(group.props.style)).toMatchObject({gap: 2, width: 274});
    expect(flat(screen.getByTestId('message-press').props.style).gap).toBe(2);
    expect(flat(screen.getByTestId('attachment-list').props.style).paddingTop).toBe(0);
    expect(bubbleOf('x').borderBottomLeftRadius).toBe(4);
    const [top, left, right] = screen.getAllByTestId('attachment-preview').map(n => flat(n.props.style));
    expect(top).toMatchObject({width: 274, height: 136, borderTopLeftRadius: 4, borderTopRightRadius: 18,
      borderBottomLeftRadius: 0, borderBottomRightRadius: 0});
    expect(left).toMatchObject({width: 136, borderTopLeftRadius: 0, borderBottomLeftRadius: 18, borderBottomRightRadius: 0});
    expect(right).toMatchObject({borderTopRightRadius: 0, borderBottomRightRadius: 18, borderBottomLeftRadius: 0});
    expect(within(screen.getByTestId('attachment-trailing-line')).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    fireEvent(group.parent!, 'layout', {nativeEvent: {layout: {width: 41}}});
    expect(flat(screen.getByTestId('reaction-chips').props.style).paddingLeft).toBe(6);
  });

  it('A-2: 여덟 장의 낭독은 전체 수를 읽고 여섯째 칸에만 남은 수가 보여요', () => {
    setWidth(393);
    const register = jest.fn();
    const source = jest.spyOn(hero, 'useHeroSources').mockReturnValue({register, has: () => false, measure: async () => null});
    render(timeline([message(1, SELF, '', BASE, {attachments: photos(8)})]));
    expect(screen.getByTestId('message-row').props.accessibilityLabel).not.toContain('p.png');
    expect(screen.getByTestId('message-row').props.accessibilityLabel).toContain('사진 8장');
    const tiles = screen.getAllByTestId('attachment-preview');
    expect(tiles).toHaveLength(6);
    expect(flat(tiles[5].props.style)).toMatchObject({width: 88, height: 88, borderBottomRightRadius: 18});
    const count = screen.getByText('+2');
    const destination = {};
    const last = screen.UNSAFE_root.find((node: typeof count) => node.props.attachment?.id === 'grid5' && !!node.props.registerSource);
    last.props.registerSource('grid5', destination);
    expect(register.mock.calls.slice(-3)).toEqual(['grid5', 'grid6', 'grid7'].map(id => [id, destination]));
    source.mockRestore();
    expect(within(tiles[5]).getByText('+2')).toBeTruthy();
    expect(screen.getAllByText('+2')).toHaveLength(1);
    const cover = ancestors(count.parent).find(style => style.backgroundColor)?.backgroundColor;
    expect(cover).toMatch(/^rgba\(/);
    const [r, g, b, alpha] = cover.slice(5, -1).split(',').map(Number);
    const whitePhoto = '#' + [r, g, b].map(c =>
      Math.round(c * alpha + 255 * (1 - alpha)).toString(16).padStart(2, '0')).join('');
    expect(contrast(flat(count.props.style).color, whitePhoto)).toBeGreaterThanOrEqual(3);
  });

  it('A-2: 좁은 세 열은 실제 높이의 1/4까지만 둥글어요', () => {
    setWidth(320);
    render(timeline([message(1, SELF, '', BASE, {attachments: photos(5)})]));
    const frames = screen.getAllByTestId('attachment-preview').map(n => flat(n.props.style));
    expect(screen.getByTestId('message-row').props.accessibilityLabel).toContain('사진 5장');
    expect(frames[0]).toMatchObject({height: 68, width: 68, borderTopLeftRadius: 17});
    expect(frames[3].borderBottomLeftRadius).toBe(0);
    expect(frames[4].borderBottomRightRadius).toBe(17);
  });

  it('A-3: 꾸민 받은 말풍선 위에서 이름과 정보, 내려받기 글자 대비는 4.5 이상이에요', () => {
    const palette = paletteFrom('dawnsky', 'light');
    const bubble = {other: {bg: palette.text, fg: palette.surface}};
    const file = {id: 'custom', name: 'a.pdf', mime: 'application/pdf', sizeBytes: 1024};
    render(<FixedScheme scheme="light" bubble={bubble}><AttachmentList channelId="ch" shape={single}
      attachments={[file]} /></FixedScheme>);
    const bg = flat(screen.getByTestId('attachment-file-card').props.style).backgroundColor;
    expect(bg).toBe(bubble.other.bg);
    for (const node of [screen.getByText('a'), screen.getByText('.pdf'), screen.getByTestId('attachment-meta'),
      screen.getByTestId('attachment-download-idle')]) {
      const fg = flat(node.props.style).color;
      expect(fg).toBe(bubble.other.fg);
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('A-1 · A-3: 사진 뒤 포스터 없는 영상은 파일 칸으로 이어져요', () => {
    const photo = {id: 'still', name: 'a.png', mime: 'image/png', sizeBytes: 1024};
    const video = {id: 'movie', name: 'a.mp4', mime: 'video/mp4', sizeBytes: 1024};
    render(timeline([message(1, OTHER, '', BASE, {attachments: [photo, video]})]));
    expect(flat(screen.getByTestId('attachment-preview').props.style).borderBottomLeftRadius).toBe(4);
    expect(flat(screen.getByTestId('attachment-file-card').props.style)).toMatchObject({
      borderTopLeftRadius: 4, borderBottomLeftRadius: 18});
    expect(flat(screen.getByTestId('attachment-list').props.style).gap).toBe(2);
  });

  it.each([SELF, OTHER])('A-3: %s 파일은 중립 채움과 폭·여백을 지키고 알약은 파일 폭을 따라요', author => {
    setWidth(393);
    const file = {id: 'doc', name: 'a.pdf', mime: 'application/pdf', sizeBytes: 1024};
    const m = message(2, author, '', BASE + 1, {attachments: [file]});
    render(timeline([message(1, author, 'x', BASE), m], {reactions: {[m.id]: {'👍': [OTHER]}}}));
    const card = screen.getByTestId('attachment-file-card');
    const style = flat(card.props.style);
    expect(style.borderWidth ?? 0).toBe(0);
    expect(flat(screen.getByTestId('attachment-card-icon').props.style).backgroundColor)
      .toBe(conversationFloor(paletteFrom('dawnsky', 'light')));
    expect(style).toMatchObject({maxWidth: 250, backgroundColor: bubbleFor(paletteFrom('dawnsky', 'light')).other.bg,
      borderTopLeftRadius: author === SELF ? 18 : 4, borderTopRightRadius: author === SELF ? 4 : 18, borderBottomRightRadius: 18});
    expect(flat(screen.getByTestId('attachment-item').props.style)).toMatchObject({paddingVertical: 10, paddingHorizontal: 12});
    const inset = () => flat(screen.getByTestId('reaction-chips').props.style)[author === SELF ? 'paddingRight' : 'paddingLeft'];
    expect(inset()).toBe(author === SELF ? 8 : 5);
    fireEvent(card.parent!, 'layout', {nativeEvent: {layout: {width: 41}}});
    expect(inset()).toBe(6);
  });

  it.each([false, true])('R-1: 그림 배경 %s, 같은 바닥 토큰과 면, 수는 둘부터', image => {
    const first = message(1, OTHER, 'a', BASE);
    const reactions = {[first.id]: {'👍': [OTHER], '🎉': [SELF, OTHER]}};
    render(timeline([first], {reactions}, undefined, image ? {kind: 'preset', id: 'bam'} : undefined));
    const palette = paletteFrom('dawnsky', 'light', undefined, image);
    const rims = screen.getAllByTestId('reaction-rim');
    expect(rims).toHaveLength(2);
    for (const rim of rims) {
      expect(flat(rim.props.style)).toMatchObject({padding: 2, backgroundColor: conversationFloor(palette)});
    }
    const one = screen.getByTestId('reaction-chip-👍');
    const two = screen.getByTestId('reaction-chip-🎉');
    expect(flat(one.props.style)).toMatchObject({width: 25, height: 20, backgroundColor: bubbleOf('a').backgroundColor});
    expect(flat(two.props.style)).toMatchObject({width: 33, height: 20, backgroundColor: palette.accentSurface});
    for (const button of [one, two]) expect(flat(button.props.style).borderWidth ?? 0).toBe(0);
    expect(flat(within(one).getByText('👍').props.style).fontSize).toBe(14);
    expect(within(one).queryByText('1')).toBeNull();
    expect(flat(within(two).getByText('2').props.style).fontSize).toBe(11);
    expect(flat(screen.getByTestId('reaction-chips').props.style).columnGap).toBe(2);
  });

  // #8126 25번: 면의 높이가 20 으로 멈춰 있어 접근성 글자에서 이모지(14pt × 배율)가 반쯤 잘렸다.
  it.each([[0.8, 1], [1, 1], [1.3, 1.3], [2.35, 1.6], [3.1, 1.6]])('R-1: 글자 배율 %s 에서 알약의 면 · 틈 · 글자가 함께 %s 배다', (fontScale, scale) => {
    setWidth(393, fontScale);
    const first = message(1, OTHER, 'a', BASE);
    render(timeline([first, message(2, OTHER, 'b', BASE + 1)], {reactions: {[first.id]: {'👍': [OTHER], '🎉': [SELF, OTHER]}}}));
    const one = screen.getByTestId('reaction-chip-👍');
    const two = screen.getByTestId('reaction-chip-🎉');
    expect(flat(one.props.style).height).toBeCloseTo(20 * scale, 5);
    expect(flat(one.props.style).width).toBeCloseTo(25 * scale, 5);
    expect(flat(two.props.style).width).toBeCloseTo(33 * scale, 5);
    for (const rim of screen.getAllByTestId('reaction-rim')) expect(flat(rim.props.style).height).toBeCloseTo(20 * scale + 4, 5);
    // 글자는 면과 같은 끝에서 멈춘다. 한쪽만 자라면 다시 잘린다.
    const glyph = within(one).getByText('👍');
    expect(glyph.props.maxFontSizeMultiplier).toBe(1.6);
    expect(within(two).getByText('2').props.maxFontSizeMultiplier).toBe(1.6);
    expect(flat(glyph.props.style).fontSize * Math.min(fontScale, 1.6)).toBeLessThan(flat(one.props.style).height);
    // 누르는 자리는 세로 44 그대로이고, 다음 글까지의 빈칸도 14 그대로다.
    expect(flat(one.props.style).height + one.props.hitSlop.top + one.props.hitSlop.bottom).toBeGreaterThanOrEqual(44);
    const inner = (body: string) => flat(within(rowOf(body)).getByTestId('message-press').props.style);
    const strip = flat(screen.getByTestId('reaction-chips').props.style);
    const height = 20 * scale + 4;
    const extra = (flat(screen.getAllByTestId('reaction-slot')[0].props.style).height - height) / 2;
    expect(inner('a').gap + strip.marginTop + extra).toBeCloseTo(-8, 5);
    expect(strip.marginBottom + extra + (inner('a').paddingBottom ?? inner('a').paddingVertical) +
      (flat(rowOf('b').props.style).marginTop ?? 0) + (inner('b').paddingTop ?? inner('b').paddingVertical)).toBeCloseTo(14, 5);
  });

  it.each([[OTHER, OTHER], [OTHER, SELF], [SELF, SELF], [SELF, OTHER]])(
    'R-1 · M-2: %s → %s, 틈 안 8 밖 16, 다음 글까지 14', (author, next) => {
      const first = message(1, author, 'a', BASE);
      render(timeline([first, message(2, next, 'b', BASE + 1)], {reactions: {[first.id]: {'👍': [OTHER]}}}));
      const inner = (body: string) => flat(within(rowOf(body)).getByTestId('message-press').props.style);
      const strip = flat(screen.getByTestId('reaction-chips').props.style);
      expect(author === SELF ? strip.paddingRight : strip.paddingLeft).toBe(author === SELF ? 8 : 5);
      expect(strip.justifyContent).toBe(author === SELF ? 'flex-end' : undefined);
      const face = flat(screen.getByTestId('reaction-chip-👍').props.style);
      const rim = flat(screen.getByTestId('reaction-rim').props.style).padding;
      expect([face.width + rim * 2, face.height + rim * 2]).toEqual([29, 24]);
      const extra = (flat(screen.getByTestId('reaction-slot').props.style).height - face.height) / 2 - rim;
      const top = inner('a').gap + strip.marginTop + extra;
      expect(top).toBe(-8);
      expect(top + face.height + rim * 2).toBe(16);
      expect(strip.marginBottom + extra + (inner('a').paddingBottom ?? inner('a').paddingVertical) +
        (flat(rowOf('b').props.style).marginTop ?? 0) + (inner('b').paddingTop ?? inner('b').paddingVertical)).toBe(14);
    },
  );

  const measureBubble = (width: number) =>
    fireEvent(screen.getByTestId('message-bubble'), 'layout', {nativeEvent: {layout: {width}}});

  describe.each([
    {width: 320, author: SELF, side: '내 글'},
    {width: 320, author: OTHER, side: '받은 글'},
    {width: 393, author: SELF, side: '내 글'},
    {width: 393, author: OTHER, side: '받은 글'},
  ])('A-4 · R-7 폭 $width, $side', ({width, author}) => {
    it.each([5, 11])('사진 아래 링크 카드 폭으로 반응 %i개를 한 줄에 놓는다', async count => {
      setWidth(width);
      const url = 'https://example.com/post';
      const m = message(1, author, `[x](${url})`, BASE);
      const keys = Array.from('👍🎉👏🚀🙂💡🍎🌱🔥🎯✨').slice(0, count);
      const reactions = {[m.id]: Object.fromEntries(keys.map(key => [key, [OTHER]]))};
      // 카드가 뜨면 본문은 더 재지 않는다. 같은 행에 짧은 본문의 측정값을 먼저 남긴다.
      const {rerenderAsync} = render(timeline([m], {reactions}));
      const bodyWidth = 45;
      measureBubble(bodyWidth);
      expect(screen.getAllByTestId(/^reaction-chip-/)).toHaveLength(3);
      expect(screen.getByText('+' + (count - 3))).toBeTruthy();

      const plan = jest.spyOn(pillLayout, 'reactionLayout');
      try {
        await rerenderAsync(timeline([{...m, attachments: photos(3)}], {
          reactions,
          unfurls: {[m.id]: [{id: 'u', messageId: m.id, url, status: 'ok', title: 'x', domain: 'example.com'}]},
        }));
        const cardWidth = flat(screen.getByTestId('unfurl-group').props.style).width;
        expect(cardWidth).toBeGreaterThan(bodyWidth);
        expect(plan).toHaveBeenLastCalledWith(expect.objectContaining({bubbleWidth: cardWidth, expanded: false}));

        // R-1 · R-7: 한 명씩 누른 알약은 틈까지 29, 더 보기는 31 + 양쪽 2, 사이 간격은 2다.
        const room = cardWidth - 2 * (author === SELF ? 8 : 5);
        const gap = 2;
        const step = 29 + gap;
        const more = 31 + 2 * 2;
        const fits = count * step - gap <= room;
        expect(fits).toBe(count === 5);
        const shown = fits ? count : Math.floor((room - more) / step);
        const checkFolded = () => {
          const blocks = screen.getAllByTestId(/^(message-bubble|attachment-image-group|unfurl-group|reaction-chips)$/);
          expect(blocks.map(node => node.props.testID)).toEqual([
            'message-bubble', 'attachment-image-group', 'unfurl-group', 'reaction-chips',
          ]);
          const strip = screen.getByTestId('reaction-chips');
          const style = flat(strip.props.style);
          expect(style.flexDirection).toBe('row');
          expect(style.flexWrap ?? 'nowrap').toBe('nowrap');
          expect(within(strip).getAllByTestId(/^reaction-chip-/)).toHaveLength(shown);
          if (fits) {
            expect(screen.queryByTestId('reaction-fold')).toBeNull();
          } else {
            const fold = within(strip).getByTestId('reaction-fold');
            expect(within(fold).getByText('+' + (count - shown))).toBeTruthy();
          }
        };
        checkFolded();
        if (fits) return;
        fireEvent.press(screen.getByTestId('reaction-fold'));
        expect(screen.getByTestId('reaction-fold').props.accessibilityState.expanded).toBe(true);
        expect(screen.getAllByTestId(/^reaction-chip-/)).toHaveLength(count);
        for (const key of keys) expect(screen.getByTestId('reaction-chip-' + key)).toBeTruthy();
        fireEvent.press(screen.getByTestId('reaction-fold'));
        checkFolded();
      } finally {
        plan.mockRestore();
      }
    });
  });

  it.each([OTHER, SELF])('R-6: %s, 평소 자리와 가운데, 넘치면 시각을 올린다', author => {
    const first = message(1, author, 'x', BASE);
    const view = (many: boolean) => timeline([first], {reactions: {[first.id]:
      many ? {'👍': [OTHER], '🎉': [SELF], '👏': [OTHER]} : {'👍': [OTHER]}}});
    const {rerender} = render(view(false));
    const inset = () => flat(screen.getByTestId('reaction-chips').props.style)[author === SELF ? 'paddingRight' : 'paddingLeft'];
    expect(bubbleOf('x').minWidth).toBe(45);
    measureBubble(53);
    expect(inset()).toBe(author === SELF ? 8 : 5);
    measureBubble(45);
    expect(inset()).toBe(8);
    expect(flat(screen.getByTestId('row-side-meta').props.style).transform).toBeUndefined();
    rerender(view(true));
    expect(inset()).toBe(0);
    expect(flat(screen.getByTestId('row-side-meta').props.style).transform).toEqual([{translateY: -10}]);
  });

  it.each([[5, 2, 58], [8, 3, 86]])('R-7: %i개를 펼쳐 %i줄, 다음 글까지 %i', (count, lines, gap) => {
    const first = message(1, OTHER, 'x', BASE);
    const reactions = Object.fromEntries(Array.from('👍🎉👏🚀🙂💡🍎🌱').slice(0, count).map(key => [key, [OTHER]]));
    render(timeline([first, message(2, SELF, 'y', BASE + 1)], {reactions: {[first.id]: reactions}}));
    fireEvent(within(rowOf('x')).getByTestId('message-bubble'), 'layout', {nativeEvent: {layout: {width: 45}}});
    const distance = () => {
      const inner = (body: string) => flat(within(rowOf(body)).getByTestId('message-press').props.style);
      return screen.getAllByTestId('reaction-chips').reduce((sum, band) => {
        const strip = flat(band.props.style);
        return sum + inner('x').gap + strip.marginTop + flat(within(band).getAllByTestId('reaction-slot')[0].props.style).height + strip.marginBottom;
      }, 0) + (inner('x').paddingBottom ?? inner('x').paddingVertical) + (flat(rowOf('y').props.style).marginTop ?? 0) +
        (inner('y').paddingTop ?? inner('y').paddingVertical);
    };
    expect(screen.getAllByTestId(/^reaction-chip-/)).toHaveLength(3);
    expect(screen.getByText('+' + (count - 3))).toBeTruthy();
    expect(distance()).toBe(30);
    expect(screen.getByTestId('reaction-fold').props.accessibilityLabel).toBe(`반응 ${count - 3}개 더 보기`);
    fireEvent.press(screen.getByTestId('reaction-fold'));
    const bands = screen.getAllByTestId('reaction-chips');
    expect(bands).toHaveLength(lines);
    for (const band of bands.slice(1)) expect(flat(band.props.style).marginTop + flat(within(rowOf('x')).getByTestId('message-press').props.style).gap).toBe(0);
    expect(screen.getAllByTestId(/^reaction-chip-/)).toHaveLength(count);
    expect(screen.getByTestId('reaction-fold').props.accessibilityState.expanded).toBe(true);
    expect(screen.getByText('접기')).toBeTruthy();
    expect(screen.getByTestId('reaction-fold').props.accessibilityLabel).toBe('반응 접기');
    expect(distance()).toBe(gap);
    expect(screen.getByText('접기').props.adjustsFontSizeToFit).toBe(false);
    fireEvent(screen.getByTestId('reaction-collapse-width', HIDDEN), 'layout', {nativeEvent: {layout: {width: 62}}});
    expect(flat(screen.getByTestId('reaction-fold').props.style).width).toBe(72);
    expect(screen.getAllByTestId('reaction-chips')).toHaveLength(2);
    fireEvent.press(screen.getByTestId('reaction-fold'));
    expect(distance()).toBe(30);
  });

  it('R-1: 가로는 이웃 경계까지, 세로는 부모 안에서 44', () => {
    const first = message(1, OTHER, 'x', BASE);
    render(timeline([first], {reactions: {[first.id]: {'👍': [OTHER], '🎉': [SELF, OTHER], '👏': [OTHER]}}}));
    const strip = flat(screen.getByTestId('reaction-chips').props.style);
    let left = 0;
    let right = 0;
    screen.getAllByTestId('reaction-slot').forEach((slot, i) => {
      const box = flat(slot.props.style);
      const button = within(slot).getByTestId(/^reaction-chip-/);
      const face = flat(button.props.style);
      const slop = button.props.hitSlop;
      expect(box.width).toBe([31, 39, 31][i]);
      expect(box.height).toBe(44);
      expect(face.height + slop.top + slop.bottom).toBe(44);
      const x = left + (box.width - face.width) / 2;
      expect(x - slop.left).toBe(right);
      right = x + face.width + slop.right;
      expect(right).toBe(left + box.width);
      left += box.width + box.marginRight + strip.columnGap;
    });
  });

  it.each([OTHER, SELF])('꼬리 간격은 다음 글 작성자 %s와 무관하게 6', next => {
    const first = message(1, OTHER, 'x', BASE, {state: 'edited', editedAtMs: BASE + 1});
    render(timeline([first, message(2, next, 'y', BASE + 2)], {reactions: {[first.id]: {'👍': [OTHER]}}}));
    const strip = flat(screen.getByTestId('reaction-chips').props.style);
    const tail = ancestors(screen.getByTestId('edited-mark') as never).find(style => style.flexWrap === 'wrap')!;
    const inner = flat(within(rowOf('x')).getByTestId('message-press').props.style);
    expect(strip.marginBottom + (44 - 24) / 2 + inner.gap + tail.paddingTop).toBe(6);
  });

  it('R-5a: 반응 아래만 끊고 같은 분 시각은 끝에 둔다', () => {
    const messages = [1, 2, 3].map(i => message(i, SELF, String(i), BASE + i));
    render(timeline(messages, {reactions: {[messages[1].id]: {'👍': [OTHER]}}}));
    expect(bubbleOf('2')).toMatchObject({borderTopRightRadius: 4, borderBottomRightRadius: 18, borderTopLeftRadius: 18});
    expect(bubbleOf('3').borderTopRightRadius).toBe(18);
    expect(['1', '2', '3'].map(timesIn)).toEqual([0, 0, 1]);
  });

  it('보내는 중인 글은 서버 시각으로 잇고 인용 띠도 맞닿는 모서리를 쓴다', () => {
    const first = message(1, SELF, '가', BASE);
    const pending = [{authorMemberId: SELF, body: '나', clientMsgId: 'echo', channelId: 'ch',
      status: 'sending', createdAtMs: BASE - MINUTE, replyToId: first.id}];
    render(timeline([first], {pending, serverOffsetMs: MINUTE + 1000}));
    expect(bubbleOf('가').borderBottomRightRadius).toBe(4);
    const echo = within(screen.getByTestId('pending-row'));
    expect(flat(echo.getByTestId('message-bubble').props.style).borderTopRightRadius).toBe(4);
    expect(flat(echo.getByTestId('quote-block').props.style).borderTopRightRadius).toBe(4);
    expect(timesIn('가')).toBe(0);
  });

  it.each([
    ['dm', SELF, '나'], ['dm', OTHER, '김도현'], ['public', OTHER, '김도현'],
  ])('줄 보기 %s · %s는 묶음 첫 행에 사진 40과 이름 옆 시각을 둔다', (channelKind, author, name) => {
    const messages = [1, 2].map(i => message(i, author, String(i), BASE + i));
    const view = render(timeline(messages, {channelKind}));
    const {shape} = screen.getByTestId('timeline-list').props.data.find((r: {shape?: unknown}) => r.shape);
    const checkHead = () => {
      const head = within(rowOf('1'));
      expect(flat(head.getByTestId('avatar-human', HIDDEN).props.style).width).toBe(40);
      expect(within(head.getByText(name).parent!.parent!).getByTestId('row-time', HIDDEN)).toBeTruthy();
    };
    view.rerender(timeline(messages, {channelKind}, ROW_LAYOUT));
    checkHead();
    expect(timesIn('2')).toBe(0);
    view.unmount();
    // Timeline은 줄 보기에서 shape를 빼지만, 행에 말풍선 shape가 남아도 같은 머리를 그려야 한다.
    row(messages[0], {shape}, ROW_LAYOUT);
    checkHead();
  });

  it('작은 개인 반경 · 구분 줄 · 줄 보기', () => {
    const messages = [1, 2].map(i => message(i, OTHER, String(i), BASE + i));
    const view = render(timeline(messages, {}, {radius: 3}));
    expect(bubbleOf('1')).toMatchObject({borderTopLeftRadius: 3, borderBottomLeftRadius: 3,
      borderTopRightRadius: 3, borderBottomRightRadius: 3});
    view.rerender(timeline(messages, {lastReadSeq: 1, unreadCount: 1}, {radius: 28}));
    expect(bubbleOf('1').borderBottomLeftRadius).toBe(28);
    expect(bubbleOf('2').borderTopLeftRadius).toBe(28);
    view.rerender(timeline(messages, {}, ROW_LAYOUT));
    expect(screen.queryByTestId('message-bubble')).toBeNull();
    expect(Number(flat(within(rowOf('2')).getByTestId('message-press').props.style).paddingVertical) * 2).toBe(6);
  });

  it.each(surfaces)('%s: 같은 분에 이어 온 남의 글 셋 — 시각 노드 1개가 셋째 줄 말풍선 옆. 넷째가 붙으면 그 줄로 옮기고 앞 줄들의 말풍선 상한은 그대로', (_name, extra) => {
    setWidth(393);
    const three = [
      message(1, OTHER, '첫째 줄', BASE + 2_000),
      message(2, OTHER, '둘째 줄', BASE + 10_000),
      message(3, OTHER, '셋째 줄', BASE + 30_000),
    ];
    const view = render(timeline(three, extra));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect([timesIn('첫째 줄'), timesIn('둘째 줄'), timesIn('셋째 줄')]).toEqual([0, 0, 1]);
    expect(inSideMeta(within(rowOf('셋째 줄')).getByTestId('row-time', HIDDEN) as never)).toBe(true);
    const before = ['첫째 줄', '둘째 줄', '셋째 줄'].map(bubbleOf);
    expect(before.map(style => style.maxWidth)).toEqual([294.75, 294.75, 294.75]);

    view.rerender(timeline([...three, message(4, OTHER, '넷째 줄', BASE + 40_000)], extra));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect([timesIn('셋째 줄'), timesIn('넷째 줄')]).toEqual([0, 1]);
    // 시각이 옮겨 가도 앞 줄의 말풍선은 다시 흐르지 않는다 — 칸을 늘 비워 둔다(덧물음 ㄷ).
    expect(before[2].borderBottomLeftRadius).toBe(18);
    expect(['첫째 줄', '둘째 줄', '셋째 줄'].map(bubbleOf)).toEqual([
      before[0], before[1], {...before[2], borderBottomLeftRadius: 4},
    ]);
  });

  it('같은 분 끝에 넓은 카드가 둘이면 앞 말풍선에만 시각을 남긴다', () => {
    const first = message(1, SELF, '가', BASE);
    const cards = [2, 3].map(i => ({...approval(i, BASE + i), authorMemberId: SELF}));
    const view = render(timeline([first, ...cards]));
    expect(timesIn('가')).toBe(1);
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(bubbleOf('가').borderBottomRightRadius).toBe(18);
    view.rerender(timeline([first, ...cards, message(4, SELF, '끝', BASE + 4)]));
    expect([timesIn('가'), timesIn('끝')]).toEqual([0, 1]);
    expect(bubbleOf('끝').borderTopRightRadius).toBe(18);
  });

  it('카드만 있는 남의 묶음은 이름 줄 오른쪽 끝에 시각 하나, 말풍선과 카드가 같은 묶음이면 말풍선 옆에 하나뿐(덧물음 ㄱ)', () => {
    const view = render(timeline([approval(1, BASE + 2_000)]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    const head = screen.getByTestId('row-time', HIDDEN);
    expect(inSideMeta(head as never)).toBe(false);
    expect(flat(head.props.style).marginLeft).toBe('auto');
    expect(flat(head.props.style).lineHeight).toBe(CONV.whoLine);
    view.unmount();

    render(timeline([message(1, OTHER, '올리기 전에 봐 주세요', BASE + 2_000), approval(2, BASE + 5_000)]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(timesIn('올리기 전에 봐 주세요')).toBe(1);
    expect(inSideMeta(screen.getByTestId('row-time', HIDDEN) as never)).toBe(true);
  });

  it('코드 블록만 보낸 남의 글은 이름 줄 오른쪽 끝 — 블록은 폭 상한 없이 본문 칸 그대로', () => {
    render(timeline([message(1, OTHER, '```\nconst gap = 20;\n```', BASE + 2_000)]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(inSideMeta(screen.getByTestId('row-time', HIDDEN) as never)).toBe(false);
    const block = screen.getByTestId('message-code-block');
    expect(ancestors(block as never).some(style => typeof style.maxWidth === 'number')).toBe(false);
    expect(screen.queryByTestId('message-bubble-line')).toBeNull();
  });

  it('글 + 산문 뒤 코드 블록: 시각은 코드 블록 아래가 아니라 산문 말풍선 옆이다', () => {
    render(timeline([message(1, OTHER, '이렇게 바꿨어요\n\n```\nconst gap = 20;\n```', BASE + 2_000)]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(screen.getByTestId('message-bubble-line')).getByTestId('row-time', HIDDEN)).toBeTruthy();
  });

  it.each([
    [393, 294.75, 136],
    [375, 281.25, 136],
  ])('폭 %ipt: 남의 사진 · 파일 · 링크 카드는 상한 %ipt 안 — 사진 둘은 타일 %ipt로 한 줄, 시각은 맨 아래 덩어리 옆 하나', (width, cap, tile) => {
    setWidth(width);
    const photo = (id: string) => ({id, name: `${id}.png`, mime: 'image/png', sizeBytes: 4_000});
    const view = render(timeline([message(1, OTHER, '', BASE + 2_000, {attachments: [photo('a'), photo('b')]})]));
    const tiles = screen.getAllByTestId('attachment-preview').map(node => flat(node.props.style));
    expect(tiles.map(style => [style.width, style.height])).toEqual([
      [tile, tile],
      [tile, tile],
    ]);
    expect(2 * tile + 2).toBeLessThanOrEqual(cap);
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(screen.getByTestId('attachment-trailing-line')).getByTestId('row-time', HIDDEN)).toBeTruthy();
    view.unmount();

    const one = render(timeline([message(1, OTHER, '', BASE + 2_000, {attachments: [photo('c')]})]));
    expect(flat(screen.getByTestId('attachment-preview').props.style).width).toBe(Math.min(280, cap));
    one.unmount();

    // 글 + 링크 카드: 시각은 카드 옆 하나(말풍선 옆이 아니다), 카드 묶음은 상한 안.
    const linked = message(1, OTHER, '참고한 글 https://example.com/post', BASE + 2_000);
    render(
      timeline([linked], {
        unfurls: {[linked.id]: [{id: 'u1', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      }),
    );
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(flat(screen.getByTestId('message-bubble').props.style).borderBottomLeftRadius).toBe(4);
    expect(flat(screen.getByTestId('unfurl-card').props.style).borderTopLeftRadius).toBe(4);
    const cardLine = screen.getByTestId('unfurl-trailing-line');
    expect(within(cardLine).getByTestId('row-time', HIDDEN)).toBeTruthy();
    expect(flat(within(cardLine).getByTestId('unfurl-group').props.style).width).toBe(Math.min(300, cap));
    expect(bubbleOf('참고한 글 https://example.com/post').maxWidth).toBe(cap);
  });

  it('남의 글에 세팅 파일 하나만 붙으면 세팅 카드가 맨 아래 칸이고 시각이 그 카드의 줄 오른쪽에 선다', async () => {
    setWidth(393);
    resetThemeFileCardsForTest();
    const body = JSON.stringify({
      format: 'oort-theme',
      version: 1,
      id: 'look',
      name: '노을 산책',
      extends: 'oort:noeul',
      text: {density: 'spacious'},
    });
    const bytes = new TextEncoder().encode(body).length;
    const spy = jest.spyOn(attachmentContent, 'downloadAttachmentFile').mockResolvedValue({
      uri: 'file:///cache/theme-side-1',
      exists: true,
      size: bytes,
      text: async () => body,
    } as never);
    try {
      render(
        timeline([
          message(1, OTHER, '', BASE + 2_000, {
            attachments: [{id: 'theme-side-1', name: '세팅.oort-theme.json', mime: 'application/json', sizeBytes: bytes}],
          }),
        ]),
      );
      await waitFor(() => expect(screen.getByTestId('theme-file-card')).toBeTruthy());
      expect(screen.queryByTestId('attachment-item')).toBeNull();
      const line = screen.getByTestId('attachment-trailing-line');
      expect(within(line).getByTestId('theme-file-card')).toBeTruthy();
      expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
      expect(inSideMeta(within(line).getByTestId('row-time', HIDDEN) as never)).toBe(true);
      const chunk = ancestors(within(line).getByTestId('theme-file-card') as never).find(style => typeof style.width === 'number');
      expect(chunk?.width).toBe(CONV.fileMaxWidth);
    } finally {
      spy.mockRestore();
      resetThemeFileCardsForTest();
    }
  });

  // #6365: 내 글의 사진 · 링크 카드는 남의 글의 상한(269)이 아니라 내 첨부 상한(#6898 — 화면 × 0.75 = 294.75과 실패 단추 자리를 남긴 281 중 작은 값)을
  // 입는다 — 사진은 280 · 136 그대로이고 링크 카드만 300 → 상한.
  it('내 글의 사진 · 사진 둘 · 링크 카드는 남의 글의 상한(269)을 입지 않는다 — 내 첨부 상한(281), 시각 칸은 왼쪽', () => {
    setWidth(393);
    const photo = (id: string) => ({id, name: `${id}.png`, mime: 'image/png', sizeBytes: 4_000});
    const one = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: [photo('m1')]})]));
    expect(flat(screen.getByTestId('attachment-preview').props.style).width).toBe(280);
    expect(flat(screen.getByTestId('attachment-trailing-line').props.style).justifyContent).toBe('flex-end');
    one.unmount();
    const two = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: [photo('m2'), photo('m3')]})]));
    expect(screen.getAllByTestId('attachment-preview').map(node => flat(node.props.style).width)).toEqual([136, 136]);
    expect(flat(screen.getByTestId('attachment-trailing-line').props.style).justifyContent).toBe('flex-end');
    two.unmount();
    const linked = message(1, SELF, '참고한 글 https://example.com/post', BASE + 2_000);
    render(
      timeline([linked], {
        unfurls: {[linked.id]: [{id: 'u2', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      }),
    );
    expect(flat(screen.getByTestId('unfurl-group').props.style).maxWidth).toBeCloseTo(
      Math.min(393 * CONV.mineMaxRatio, 393 - 2 * ROW_FACE.outer - ROW_FACE.inner - SEND_ACTIONS_ROOM),
      5,
    );
    expect(flat(screen.getByTestId('unfurl-trailing-line').props.style).justifyContent).toBe('flex-end');
  });

  it('가장 큰 글자: 시각 칸이 시각 글자와 같은 배율(상한 1.6)로 넓어지고 말풍선 상한이 그만큼 준다', () => {
    const window = {...BASE_WINDOW, width: 393, fontScale: 3.1};
    Dimensions.set({window, screen: window});
    row(message(1, OTHER, '시안 3판 올렸어요', BASE));
    // 311 − 4 − ⌈38 × 1.6⌉ = 246.
    expect(flat(screen.getByTestId('message-bubble').props.style).maxWidth).toBe(246);
    expect(screen.getByTestId('row-time', HIDDEN).props.maxFontSizeMultiplier).toBe(BAR_CONTROL_MAX_SCALE);
  });

  it('줄로 보기 배치에서는 남의 글도 예전 그대로 — 이름 옆 시각, 말풍선 · 시각 칸 없음', () => {
    row(message(1, OTHER, '시안 3판 올렸어요', BASE), {}, ROW_LAYOUT);
    expect(screen.queryByTestId('message-bubble')).toBeNull();
    expect(screen.queryByTestId('row-side-meta')).toBeNull();
    const time = screen.getByTestId('row-time', HIDDEN);
    expect(flat(time.props.style).lineHeight).toBe(CONV.whoLine);
    expect(flat(time.props.style).marginLeft).toBeUndefined();
  });
});

// =============================================================================
// #6188 수리 1회차 — 검수가 막은 셋: 단독 인용 머리도 덩어리 · 이모티콘 줄도 상한 안 · 시각이 떠나도 덩어리는 다시 만들어지지 않는다.
// =============================================================================
describe('남의 글의 덩어리 — 단독 인용 머리 · 이모티콘 줄 · 시각이 떠날 때', () => {
  function timeline(messages: Message[], extra: object = {}) {
    return (
      <FixedScheme scheme="light">
        <Timeline
          messages={messages}
          directory={DIRECTORY}
          status="ready"
          channelKind="public"
          myMemberId={SELF}
          nowMs={BASE + 10 * MINUTE}
          actions={ACTIONS}
          {...extra}
        />
      </FixedScheme>
    );
  }
  const rows = () => screen.getAllByTestId('message-row');
  const timesAt = (index: number) => within(rows()[index]!).queryAllByTestId('row-time', HIDDEN).length;
  const inTestId = (node: unknown, testID: string): boolean => {
    for (let at = node as {parent: unknown; props: {testID?: string}} | null; at; at = at.parent as typeof at) if (at.props?.testID === testID) return true;
    return false;
  };
  const CODE = '```\nconst gap = 20;\n```';
  const asked = message(1, SELF, '이 간격 값 맞아요?', BASE);

  it('인용 + 코드 블록만 보낸 남의 글이 묶음의 맨 아래면 시각은 단독 인용 머리 옆 하나 — 이름 줄 0, 같은 분의 앞 말풍선 0', () => {
    setWidth(393);
    const view = render(timeline([asked, message(2, OTHER, CODE, BASE + 30_000, {replyToId: asked.id})]));
    expect(timesAt(1)).toBe(1);
    const time = within(rows()[1]!).getByTestId('row-time', HIDDEN);
    expect(inTestId(time, 'row-side-meta')).toBe(true);
    expect(inTestId(time, 'quote-head-line')).toBe(true);
    view.unmount();

    render(
      timeline([
        asked,
        message(2, OTHER, '먼저 볼게요', BASE + 20_000),
        message(3, OTHER, CODE, BASE + 30_000, {replyToId: asked.id}),
      ]),
    );
    expect([timesAt(1), timesAt(2)]).toEqual([0, 1]);
    expect(inTestId(within(rows()[2]!).getByTestId('row-time', HIDDEN), 'quote-head-line')).toBe(true);
  });

  it('인용한 카드만 보낸 남의 글도 단독 인용 머리 옆에 시각 — 이름 줄 0', () => {
    setWidth(393);
    const card = message(2, OTHER, '승인 요청', BASE + 30_000, {
      type: 'approval_request',
      replyToId: asked.id,
      props: {approval_id: 'ap-q', title: '배포 글 올리기', approval_status: 'pending'},
    } as never);
    render(timeline([asked, card]));
    expect(timesAt(1)).toBe(1);
    expect(inTestId(within(rows()[1]!).getByTestId('row-time', HIDDEN), 'quote-head-line')).toBe(true);
  });

  it('바로 위 글을 인용한 에이전트의 코드 답은 머리를 그리지 않으므로 덩어리가 아니다 — 시각은 같은 분의 앞 말풍선 옆에 남는다', () => {
    setWidth(393);
    const said = message(2, AGENT, '간격을 정리했어요', BASE + 20_000);
    render(timeline([asked, said, message(3, AGENT, CODE, BASE + 30_000, {replyToId: said.id})]));
    expect(within(rows()[2]!).queryAllByTestId('quote-head-bubble')).toHaveLength(0);
    expect([timesAt(1), timesAt(2)]).toEqual([1, 0]);
    expect(inTestId(within(rows()[1]!).getByTestId('row-time', HIDDEN), 'row-side-meta')).toBe(true);
  });

  const SHELF = {
    subscribe: () => () => {},
    snapshot: () => SNAPSHOT,
  };
  const SNAPSHOT = {items: FIXTURE_EXPRESSIONS, shelf: FIXTURE_EXPRESSIONS, state: 'ready', revision: 0};
  const PARROTS = ':party_parrot: '.repeat(6).trim();
  function emojiRow(sideTime: 'chunk' | null) {
    return (
      <PhoneExpressions.Provider value={SHELF as never}>
        <FixedScheme scheme="light">
          <MessageRow message={message(1, OTHER, PARROTS, BASE)} startsGroup sideTime={sideTime} directory={DIRECTORY} chips={[]} nowMs={BASE} actions={ACTIONS} />
        </FixedScheme>
      </PhoneExpressions.Provider>
    );
  }

  it.each([
    [393, 269],
    [375, 251],
    [320, 196],
  ])('폭 %ipt: 남의 큰 이모티콘 여섯 개 줄은 시각이 있든 없든 상한 %ipt 안에서 줄을 바꾼다', (width, cap) => {
    setWidth(width);
    for (const spot of ['chunk', null] as const) {
      const view = render(emojiRow(spot));
      const emojiLine = screen.getByTestId('expression-body-medium');
      const capped = ancestors(emojiLine as never).find(style => typeof style.maxWidth === 'number');
      expect(capped?.maxWidth).toBe(cap);
      expect(screen.queryAllByTestId('row-time', HIDDEN)).toHaveLength(spot === 'chunk' ? 1 : 0);
      view.unmount();
    }
  });

  /** 호스트 노드의 실체(마운트마다 새로 만들어진다). 같은 실체면 그 아래 부품도 다시 만들어지지 않았다. */
  const hostOf = (node: unknown) => (node as {_fiber: {stateNode: object}})._fiber.stateNode;
  const photo = (id: string) => ({id, name: `${id}.png`, mime: 'image/png', sizeBytes: 4_000});
  const pdf = {id: 'f1', name: '배포-결과.pdf', mime: 'application/pdf', sizeBytes: 120_000};

  it.each([
    ['말풍선', message(1, OTHER, '시안 3판 올렸어요', BASE), {}, 'message-bubble'],
    ['큰 이모티콘', message(1, OTHER, PARROTS, BASE), {}, 'expression-body-medium'],
    ['사진 묶음', message(1, OTHER, '', BASE, {attachments: [photo('a'), photo('b')]}), {}, 'attachment-image-group'],
    ['파일 카드', message(1, OTHER, '', BASE, {attachments: [pdf]}), {}, 'attachment-item'],
    [
      '링크 카드',
      message(1, OTHER, '참고한 글 https://example.com/post', BASE),
      {unfurls: [{id: 'u1', messageId: message(1, OTHER, '', BASE).id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      'unfurl-group',
    ],
  ] as const)('%s: 시각이 그 줄을 떠나도(덩어리 옆 → 없음) 같은 부품이 그대로다 — 다시 만들어지지 않는다', (_name, m, extra, testID) => {
    setWidth(393);
    const el = (sideTime: 'chunk' | null) => (
      <PhoneExpressions.Provider value={SHELF as never}>
        <FixedScheme scheme="light">
          <MessageRow message={m} startsGroup sideTime={sideTime} directory={DIRECTORY} chips={[]} nowMs={BASE} actions={ACTIONS} {...(extra as object)} />
        </FixedScheme>
      </PhoneExpressions.Provider>
    );
    const view = render(el('chunk'));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    const before = hostOf(screen.getByTestId(testID));
    view.rerender(el(null));
    expect(screen.queryAllByTestId('row-time', HIDDEN)).toHaveLength(0);
    // 실체끼리 견준다(실패해도 거대한 객체를 그려 내지 않게 참 · 거짓으로).
    expect(hostOf(screen.getByTestId(testID)) === before).toBe(true);
    view.rerender(el('chunk'));
    expect(hostOf(screen.getByTestId(testID)) === before).toBe(true);
  });

  it('남이 보낸 파일을 저장하는 중에 같은 분의 새 글이 와도 저장 중 표시가 이어지고 완료 안내가 선다', async () => {
    setWidth(393);
    const sent = message(1, OTHER, '', BASE + 2_000, {attachments: [pdf]});
    const view = render(timeline([sent]));
    expect(timesAt(0)).toBe(1);
    // #6675: 먼저 내려받아 장면 ③ 에 선 뒤 「파일에 저장」을 누른다.
    fireEvent.press(screen.getByTestId('attachment-item'));
    const saveButton = await screen.findByTestId('attachment-card-save');
    fireEvent.press(saveButton);
    const busy = screen.getByTestId('attachment-save-status').props.children;
    expect(busy).toBe('저장하는 중이에요');
    view.rerender(timeline([sent, message(2, OTHER, '하나 더 올렸어요', BASE + 10_000)]));
    expect([timesAt(0), timesAt(1)]).toEqual([0, 1]);
    expect(screen.getByTestId('attachment-save-status').props.children).toBe(busy);
    await waitFor(() => expect(screen.getByTestId('attachment-save-status').props.children).toBe('파일에 저장했어요'));
  });
});

// =============================================================================
// #6365 — 폰 좌우 배치 ③ 내 글에 딸린 것(시안 6 B4 「내 글에 붙는 여덟 가지」, owner 2026-11-30 확정, ADR-0189 증보 4).
//
// 계약: 내 말풍선에 딸린 것(반응 칩 · 꼬리 · 「↳ 스레드에 답글」 · 단독 인용 머리 · 링크 카드 · 사진 · 파일 · 큰 이모티콘)은 말풍선과 같은 오른쪽 끝에 서고
// 폭은 말풍선과 같은 상한(화면 × 0.75) 안이다. 시각은 맨 아래 덩어리의 왼쪽 아래 칸이다. 남의 글에 딸린 것 · 폭 전체 카드 · 코드 블록 · 「줄로 보기」 배치는
// 예전 그대로다. 보내는 중인 글(메아리)은 서버 사본과 같은 줄 모양이다.
// =============================================================================
describe('내 글에 딸린 것은 말풍선과 같은 오른쪽 끝에 선다 (#6365)', () => {
  function timeline(messages: Message[], extra: object = {}) {
    return (
      <FixedScheme scheme="light">
        <Timeline
          messages={messages}
          directory={DIRECTORY}
          status="ready"
          channelKind="dm"
          myMemberId={SELF}
          nowMs={BASE + 10 * MINUTE}
          actions={ACTIONS}
          {...extra}
        />
      </FixedScheme>
    );
  }
  const photo = (id: string) => ({id, name: `${id}.png`, mime: 'image/png', sizeBytes: 4_000});
  const pdf = {id: 'f1', name: '배포-결과.pdf', mime: 'application/pdf', sizeBytes: 120_000};
  const hostOf = (node: unknown) => (node as {_fiber: {stateNode: object}})._fiber.stateNode;
  const inTestId = (node: unknown, testID: string): boolean => {
    for (let at = node as {parent: unknown; props: {testID?: string}} | null; at; at = at.parent as typeof at) if (at.props?.testID === testID) return true;
    return false;
  };
  const cap = (width: number) => width * CONV.mineMaxRatio;
  // 내 첨부 · 링크 카드의 상한(#6898): 말풍선 상한과 「화면 − 줄 그릇 − 실패 단추 자리」 중 작은 값.
  const attachmentCap = (width: number) => Math.min(cap(width), width - 2 * ROW_FACE.outer - ROW_FACE.inner - SEND_ACTIONS_ROOM);
  const BLEED = CONV.avatar + CONV.avatarGap;
  const root = message(1, OTHER, '배포 글 올릴 시간 정해요', BASE);
  const SNAPSHOT = {items: FIXTURE_EXPRESSIONS, shelf: FIXTURE_EXPRESSIONS, state: 'ready', revision: 0};
  const SHELF = {subscribe: () => () => {}, snapshot: () => SNAPSHOT};

  it.each([320, 393, 430])('폭 %ipt: 반응 칩 줄 · 꼬리 줄 · 답글 표식 줄이 오른쪽 끝에 서고, 남의 글의 것은 왼쪽 그대로', width => {
    setWidth(width);
    const chips = [{emoji: '👍', count: 2, mine: true}];
    const edited = (author: string) => message(2, author, '오후 두 시요', BASE + 2_000, {state: 'edited', editedAtMs: BASE + 9_000, rootId: root.id});
    const mine = row(edited(SELF), {chips: chips as never, replyParent: root});
    expect(flat(screen.getByTestId('reaction-chips').props.style).justifyContent).toBe('flex-end');
    expect(ancestors(screen.getByTestId('edited-mark') as never).some(style => style.flexWrap === 'wrap' && style.justifyContent === 'flex-end')).toBe(true);
    expect(flat(screen.getByTestId('reply-marker').props.style).alignSelf).toBe('flex-end');
    mine.unmount();
    row(edited(OTHER), {chips: chips as never, replyParent: root});
    expect(flat(screen.getByTestId('reaction-chips').props.style).justifyContent).toBeUndefined();
    expect(ancestors(screen.getByTestId('edited-mark') as never).some(style => style.flexWrap === 'wrap' && style.justifyContent === 'flex-end')).toBe(false);
    expect(flat(screen.getByTestId('reply-marker').props.style).alignSelf).toBeUndefined();
  });

  it('줄로 보기 배치에서는 내 글에 딸린 것도 예전 그대로 왼쪽', () => {
    const chips = [{emoji: '👍', count: 2, mine: true}];
    row(message(2, SELF, '오후 두 시요', BASE + 2_000, {state: 'edited', editedAtMs: BASE + 9_000, rootId: root.id}), {chips: chips as never, replyParent: root}, ROW_LAYOUT);
    expect(flat(screen.getByTestId('reaction-chips').props.style).justifyContent).toBeUndefined();
    expect(flat(screen.getByTestId('reply-marker').props.style).alignSelf).toBeUndefined();
  });

  it.each([
    [320, 103],
    [393, 136],
    [375, 130],
    [430, 136],
  ])('폭 %ipt: 내 사진 · 사진 둘 · 링크 카드 · 파일은 오른쪽 끝 줄에서 첨부 상한(화면 × 0.75와 실패 단추 자리를 남긴 폭 중 작은 값) 안, 시각은 그 왼쪽 칸 하나', (width, tile) => {
    setWidth(width);
    const lineOf = (testID: string) => {
      const line = screen.getByTestId(testID);
      const style = flat(line.props.style);
      expect(style.justifyContent).toBe('flex-end');
      expect(style.marginLeft).toBe(-BLEED);
      expect(within(line).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
      expect(inTestId(within(line).getByTestId('row-time', HIDDEN), 'row-side-meta')).toBe(true);
      return line;
    };
    const one = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: [photo('m1')]})]));
    lineOf('attachment-trailing-line');
    const singleWidth = flat(screen.getByTestId('attachment-preview').props.style).width;
    expect(singleWidth).toBeGreaterThan(0);
    expect(singleWidth).toBeLessThanOrEqual(attachmentCap(width));
    one.unmount();
    const two = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: [photo('m2'), photo('m3')]})]));
    lineOf('attachment-trailing-line');
    expect(screen.getAllByTestId('attachment-preview').map(node => flat(node.props.style).width)).toEqual([tile, tile]);
    expect(tile).toBeGreaterThan(0);
    expect(2 * tile + 2).toBeLessThanOrEqual(attachmentCap(width));
    two.unmount();
    const file = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: [pdf]})]));
    lineOf('attachment-trailing-line');
    const fileWidth = ancestors(screen.getByTestId('attachment-item') as never).find(style => typeof style.width === 'number')?.width;
    expect(fileWidth).toBeGreaterThan(0);
    expect(fileWidth).toBeLessThanOrEqual(attachmentCap(width));
    expect(screen.queryByTestId('row-side-meta-below')).toBeNull();
    file.unmount();
    const linked = message(1, SELF, '참고한 글 https://example.com/post', BASE + 2_000);
    render(
      timeline([linked], {
        unfurls: {[linked.id]: [{id: 'u2', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      }),
    );
    lineOf('unfurl-trailing-line');
    const unfurlWidth = flat(screen.getByTestId('unfurl-group').props.style).width;
    expect(unfurlWidth).toBeGreaterThan(0);
    expect(unfurlWidth).toBeLessThanOrEqual(attachmentCap(width));
    expect(unfurlWidth).toBeCloseTo(Math.min(300, attachmentCap(width)), 5);
    // 맨 아래 덩어리가 카드라 말풍선 줄에는 시각 칸이 없다.
    expect(within(screen.getByTestId('message-bubble-line')).queryAllByTestId('row-side-meta', HIDDEN)).toHaveLength(0);
  });

  it('폭 320: 사진과 링크 카드가 함께 있는 내 글은 사진과 카드의 폭이 같다 — 둘 다 첨부 상한(#6898 검수 M3)', () => {
    setWidth(320);
    const linked = message(1, SELF, '참고한 글 https://example.com/post', BASE + 2_000, {attachments: [photo('lp')]});
    render(
      timeline([linked], {
        unfurls: {[linked.id]: [{id: 'u4', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      }),
    );
    const photoWidth = flat(screen.getByTestId('attachment-preview').props.style).width;
    const cardWidth = flat(screen.getByTestId('unfurl-group').props.style).width;
    expect(photoWidth).toBeCloseTo(attachmentCap(320), 5);
    expect(cardWidth).toBeCloseTo(photoWidth, 5);
    expect(flat(screen.getByTestId('attachment-preview').props.style)).toMatchObject({
      borderTopRightRadius: 4, borderBottomRightRadius: 4, borderBottomLeftRadius: 18});
    expect(flat(screen.getByTestId('unfurl-card').props.style).borderTopRightRadius).toBe(4);
    expect(within(screen.getByTestId('unfurl-trailing-line')).getByTestId('row-time', HIDDEN)).toBeTruthy();
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
  });

  // 남의 글에 딸린 것의 줄은 거울이 아니다(#6188 그대로): 왼쪽 맞춤이고 줄이 본문 칸 밖으로 나가지 않는다.
  it('남의 글의 사진 · 링크 카드 줄은 왼쪽 맞춤 그대로 — 오른쪽 끝 줄 · 음수 마진을 입지 않는다', () => {
    setWidth(393);
    const one = render(timeline([message(1, OTHER, '', BASE + 2_000, {attachments: [photo('o1')]})]));
    const photoLine = flat(screen.getByTestId('attachment-trailing-line').props.style);
    expect(photoLine.justifyContent).toBeUndefined();
    expect(photoLine.marginLeft).toBeUndefined();
    one.unmount();
    const linked = message(1, OTHER, '참고한 글 https://example.com/post', BASE + 2_000);
    render(
      timeline([linked], {
        unfurls: {[linked.id]: [{id: 'u3', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      }),
    );
    const cardLine = flat(screen.getByTestId('unfurl-trailing-line').props.style);
    expect(cardLine.justifyContent).toBeUndefined();
    expect(cardLine.marginLeft).toBeUndefined();
  });

  it.each([
    [320, 5, 208],
    [393, 4, 274],
    [430, 5, 268],
    [375, 6, 262],
  ])('폭 %ipt: 사진 %i장 묶음은 열 수 · 타일로 폭을 못 박아 오른쪽 끝을 맞추고 상한 안에서 줄을 바꾼다(한 줄 네 장 없음)', (width, count, expected) => {
    setWidth(width);
    const photos = Array.from({length: count}, (_, index) => photo(`g${index}`));
    render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: photos})]));
    const group = flat(screen.getByTestId('attachment-image-group').props.style);
    expect(group.width).toBe(expected);
    expect(group.width).toBeGreaterThan(0);
    expect(group.width).toBeLessThanOrEqual(cap(width));
  });

  // #6413: 덜 찬 마지막 줄(3 + 2 · 3 + 3 의 둘째 줄)도 오른쪽 끝에 선다 — 묶음이 줄마다 오른쪽 맞춤이다. 남의 글의 묶음은 왼쪽 그대로.
  it.each([320, 375, 393, 430])('폭 %ipt: 내 사진 5 · 6장 묶음은 줄마다 오른쪽 맞춤이고 남의 글의 묶음은 왼쪽 그대로', width => {
    setWidth(width);
    for (const count of [5, 6]) {
      const photos = Array.from({length: count}, (_, index) => photo(`h${index}`));
      const mine = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments: photos})]));
      expect(flat(screen.getByTestId('attachment-image-group').props.style).justifyContent).toBe('flex-end');
      mine.unmount();
      const theirs = render(timeline([message(1, OTHER, '', BASE + 2_000, {attachments: photos})]));
      expect(flat(screen.getByTestId('attachment-image-group').props.style).justifyContent).toBeUndefined();
      theirs.unmount();
    }
  });

  // #6413: 시안 B4 밖의 딸린 것도 내 글에서는 말풍선과 같은 오른쪽 끝 · 같은 폭 상한이다. 남의 글 · 줄로 보기는 그대로.
  // jest 는 Yoga 를 돌리지 않아 폭 pt 를 못 잰다 — 그 대신 폭 0 결함의 원인(내용 폭 상자 안의 `flex: 1`)이 **없다**는 것을 스타일로 잰다. pt 는 캡처가 잰다.
  const grows = (style: Record<string, any>) => style.flex !== undefined && style.flex > 0;
  // 「일의 상태」 줄 안(글자 · 칩 줄)의 flex 는 `phoneSideEnd.test.tsx` 가 잰다 — 여기서는 MessageRow 가 `end` 를 내 글에만 넘기는지 본다.
  it.each([375, 393, 430])('폭 %ipt: 「일의 상태」 한 줄은 내 글에서 오른쪽 끝 · 말풍선 상한 안, 남의 글 · 줄로 보기는 그대로', width => {
    setWidth(width);
    const slot = () => flat(screen.getByTestId('request-thinking-slot').props.style);
    const mine = row(message(2, SELF, '정리해 주세요', BASE + 2_000), {requestThinking: true});
    expect(slot().alignSelf).toBe('flex-end');
    expect(slot().maxWidth).toBeCloseTo(cap(width), 5);
    mine.unmount();
    const other = row(message(2, OTHER, '정리해 주세요', BASE + 2_000), {requestThinking: true});
    expect(slot().alignSelf).toBeUndefined();
    expect(slot().maxWidth).toBeUndefined();
    other.unmount();
    row(message(2, SELF, '정리해 주세요', BASE + 2_000), {requestThinking: true}, ROW_LAYOUT);
    expect(slot().alignSelf).toBeUndefined();
  });

  async function failRow(author: string, bubble?: typeof ROW_LAYOUT) {
    const view = row(
      message(3, author, '지울 거예요', BASE + 2_000),
      {
        chips: [{emoji: '👍', count: 1, mine: false}],
        actions: {...ACTIONS, onToggleReaction: jest.fn().mockRejectedValue(new Error('boom'))} as never,
      },
      bubble,
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('reaction-chip-👍'));
    });
    return view;
  }

  it.each([375, 393, 430])('폭 %ipt: 실패 상자는 내 글에서 오른쪽 끝 · 말풍선 상한 안이고 오류 문장이 flex: 1 이 아니다, 남의 글 · 줄로 보기는 그대로', async width => {
    setWidth(width);
    const box = () => flat(screen.getByTestId('message-action-error').props.style);
    const text = () => flat(within(screen.getByTestId('message-action-error')).getAllByText(/./)[0].props.style);
    const mine = await failRow(SELF);
    expect(box().alignSelf).toBe('flex-end');
    expect(box().maxWidth).toBeCloseTo(cap(width), 5);
    expect(grows(text())).toBe(false);
    expect(text().flexShrink).toBe(1);
    mine.unmount();
    const other = await failRow(OTHER);
    expect(box().alignSelf).toBeUndefined();
    expect(box().maxWidth).toBeUndefined();
    expect(text().flex).toBe(1);
    other.unmount();
    await failRow(SELF, ROW_LAYOUT);
    expect(box().alignSelf).toBeUndefined();
    expect(text().flex).toBe(1);
  });

  async function copyRow(author: string, bubble?: typeof ROW_LAYOUT) {
    const view = row(message(4, author, '복사할 내용', BASE + 2_000), {}, bubble);
    const point = {nativeEvent: {pageX: 100, pageY: 200, locationX: 100, locationY: 200}};
    fireEvent(screen.getByTestId('message-row'), 'touchStart', point);
    fireEvent(screen.getByTestId('message-press'), 'longPress');
    fireEvent.press(screen.getByTestId('sheet-copy'));
    await waitFor(() => expect(screen.getByTestId('message-copy-receipt')).toBeTruthy());
    return view;
  }

  it.each([375, 393, 430])('폭 %ipt: 복사 영수증은 내 글에서 오른쪽 끝 · 말풍선 상한 안, 남의 글 · 줄로 보기는 그대로', async width => {
    setWidth(width);
    const receipt = () => flat(screen.getByTestId('message-copy-receipt').props.style);
    const mine = await copyRow(SELF);
    expect(receipt().alignSelf).toBe('flex-end');
    expect(receipt().maxWidth).toBeCloseTo(cap(width), 5);
    mine.unmount();
    const other = await copyRow(OTHER);
    expect(receipt().alignSelf).toBeUndefined();
    expect(receipt().maxWidth).toBeUndefined();
    other.unmount();
    await copyRow(SELF, ROW_LAYOUT);
    expect(receipt().alignSelf).toBeUndefined();
  });

  it('말풍선 + 사진이면 시각은 맨 아래 덩어리(사진) 왼쪽에 서고 말풍선 줄에는 없다 — 큰 이모티콘은 이모티콘 왼쪽', () => {
    setWidth(393);
    const withFile = render(timeline([message(1, SELF, '고친 판 올려요', BASE + 2_000, {attachments: [pdf]})]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(screen.getByTestId('message-bubble-line')).queryAllByTestId('row-time', HIDDEN)).toHaveLength(0);
    expect(inTestId(screen.getByTestId('row-time', HIDDEN), 'attachment-trailing-line')).toBe(true);
    withFile.unmount();
    render(
      <PhoneExpressions.Provider value={SHELF as never}>
        {timeline([message(1, SELF, ':party_parrot: :party_parrot:', BASE + 2_000)])}
      </PhoneExpressions.Provider>,
    );
    const emojiLine = screen.getByTestId('message-bubble-line');
    expect(flat(emojiLine.props.style).marginLeft).toBe(-BLEED);
    expect(within(emojiLine).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(ancestors(screen.getByTestId('expression-body-medium') as never).find(style => typeof style.maxWidth === 'number')?.maxWidth).toBeCloseTo(cap(393), 5);
    expect(screen.queryByTestId('row-side-meta-below')).toBeNull();
  });

  it.each([320, 375, 393])('폭 %ipt: 단독 인용 머리는 오른쪽 끝 줄 · 말풍선 상한 그대로이고 시각이 그 왼쪽이다', width => {
    setWidth(width);
    const quoted = message(1, OTHER, '이 간격 값 맞아요?', BASE);
    const reply = message(2, SELF, '', BASE + 30_000, {
      type: 'approval_request',
      replyToId: quoted.id,
      props: {approval_id: 'ap-q', title: '배포 글 올리기', approval_status: 'pending'},
    } as never);
    render(timeline([quoted, reply]));
    const mineRow = screen.getAllByTestId('message-row')[1]!;
    const headLine = within(mineRow).getByTestId('quote-head-line');
    expect(ancestors(within(headLine).getByTestId('quote-head-bubble') as never)).toContainEqual(
      expect.objectContaining({maxWidth: cap(width)}),
    );
    expect(flat(headLine.props.style).justifyContent).toBe('flex-end');
    expect(flat(headLine.props.style).marginLeft).toBe(-BLEED);
    expect(within(headLine).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
  });

  // 회귀(#6188 수리 1의 거울): 시각이 그 줄을 떠나도 덩어리가 다시 만들어지면 저장 중 표시 · 링크 카드 읽음이 풀린다.
  it.each([
    ['말풍선', message(1, SELF, '시안 3판 올렸어요', BASE), {}, 'message-bubble'],
    ['큰 이모티콘', message(1, SELF, ':party_parrot: :party_parrot:', BASE), {}, 'expression-body-medium'],
    ['사진 묶음', message(1, SELF, '', BASE, {attachments: [photo('a'), photo('b')]}), {}, 'attachment-image-group'],
    ['파일 카드', message(1, SELF, '', BASE, {attachments: [pdf]}), {}, 'attachment-item'],
    [
      '링크 카드',
      message(1, SELF, '참고한 글 https://example.com/post', BASE),
      {unfurls: [{id: 'u1', messageId: message(1, SELF, '', BASE).id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}]},
      'unfurl-group',
    ],
  ] as const)('%s: 같은 분의 새 글이 붙어 시각이 떠나도 같은 부품이 그대로다 — 다시 만들어지지 않는다', (_name, m, extra, testID) => {
    setWidth(393);
    const el = (endsGroup: boolean) => (
      <PhoneExpressions.Provider value={SHELF as never}>
        <FixedScheme scheme="light">
          <MessageRow message={m} startsGroup endsGroup={endsGroup} directory={DIRECTORY} chips={[]} nowMs={BASE} actions={ACTIONS} {...(extra as object)} />
        </FixedScheme>
      </PhoneExpressions.Provider>
    );
    const view = render(el(true));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    const before = hostOf(screen.getByTestId(testID));
    view.rerender(el(false));
    expect(screen.queryAllByTestId('row-time', HIDDEN)).toHaveLength(0);
    expect(hostOf(screen.getByTestId(testID)) === before).toBe(true);
    view.rerender(el(true));
    expect(hostOf(screen.getByTestId(testID)) === before).toBe(true);
  });

  it.each([320, 375, 393])('폭 %ipt: 사진 한 장 · 두 칸과 파일은 메아리와 서버 사본의 줄 모양 · 폭 · 시각 자리가 같다', width => {
    setWidth(width);
    for (const attachments of [[photo('s1'), pdf], [photo('s2'), photo('s3'), pdf]]) {
      const echo = render(
        <FixedScheme scheme="light">
          <PendingRow
            pending={{clientMsgId: 'c-swap', channelId: 'ch', authorMemberId: SELF, body: '', createdAtMs: BASE + 2_000, sinceSeq: 1, status: 'sending', attachments} as PendingMessage}
            startsGroup
            directory={DIRECTORY}
          />
        </FixedScheme>,
      );
      const shape = () => ({
        photos: screen.getAllByTestId('attachment-preview').map(node => flat(node.props.style).width),
        file: flat(screen.getByTestId('attachment-file-card').props.style).maxWidth,
        lines: screen.getAllByTestId('attachment-trailing-line').map(line => flat(line.props.style)),
        group: screen.queryByTestId('attachment-image-group') ? flat(screen.getByTestId('attachment-image-group').props.style) : null,
        times: screen.getAllByTestId('row-time', HIDDEN).map(node => inTestId(node, 'attachment-trailing-line')),
        below: screen.queryByTestId('row-side-meta-below') !== null,
      });
      const echoShape = shape();
      echo.unmount();
      const sent = render(timeline([message(1, SELF, '', BASE + 2_000, {attachments})]));
      expect(echoShape.photos).toEqual(attachments.slice(0, -1).map(() => expect.any(Number)));
      expect(echoShape.file).toBeGreaterThan(0);
      expect(shape()).toEqual(echoShape);
      sent.unmount();
      expect(echoShape.lines).toHaveLength(2);
      expect(echoShape.times).toEqual([true]);
    }
  });

  // 회귀(#6365 수리 1): 사진 · 파일 · 링크 카드가 있던 내 글을 지우면 행에 attachments · unfurls 자료가 남는다.
  // 지운 글은 묘비만 그리므로 시각 덩어리가 없고, 아래 오른쪽 시각 줄에 시각이 정확히 1개 서야 한다.
  it('첨부가 남은 지운 내 글은 아래 오른쪽 시각 줄에 시각 1개 · 첨부 0개이고, 지우지 않은 같은 글은 첨부 옆 시각 · 아래 줄 없음', () => {
    setWidth(393);
    const alive = message(1, SELF, '배포 결과 올려요', BASE + 2_000, {attachments: [photo('d1'), pdf]});
    const deletedMsg = {...alive, state: 'deleted' as const, body: undefined, deletedAtMs: BASE + 5_000};
    const view = render(timeline([deletedMsg]));
    const below = screen.getByTestId('row-side-meta-below');
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(below).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(flat(within(below).getByTestId('row-side-meta').props.style).alignItems).toBe('flex-end');
    expect(screen.queryAllByTestId('attachment-list')).toHaveLength(0);
    expect(screen.queryAllByTestId('attachment-item')).toHaveLength(0);
    expect(screen.queryAllByTestId('unfurl-group')).toHaveLength(0);
    view.unmount();

    render(timeline([alive]));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(inTestId(screen.getByTestId('row-time', HIDDEN), 'attachment-trailing-line')).toBe(true);
    expect(screen.queryByTestId('row-side-meta-below')).toBeNull();
  });

  it('링크 카드 자료가 남은 지운 내 글도 아래 오른쪽 시각 줄에 시각 1개 · 카드 0개다', () => {
    setWidth(393);
    const linked = message(1, SELF, '참고한 글 https://example.com/post', BASE + 2_000);
    const deletedLinked = {...linked, state: 'deleted' as const, body: undefined, deletedAtMs: BASE + 5_000};
    const unfurls = {
      [linked.id]: [{id: 'u-del', messageId: linked.id, url: 'https://example.com/post', status: 'ok', title: '글', domain: 'example.com'}],
    };
    const view = render(timeline([deletedLinked], {unfurls}));
    const below = screen.getByTestId('row-side-meta-below');
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(within(below).getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(flat(within(below).getByTestId('row-side-meta').props.style).alignItems).toBe('flex-end');
    expect(screen.queryAllByTestId('attachment-list')).toHaveLength(0);
    expect(screen.queryAllByTestId('unfurl-group')).toHaveLength(0);
    view.unmount();

    render(timeline([linked], {unfurls}));
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(inTestId(screen.getByTestId('row-time', HIDDEN), 'unfurl-trailing-line')).toBe(true);
    expect(screen.queryByTestId('row-side-meta-below')).toBeNull();
  });

  // 고치기 전에는 tombstone 스타일에 오른쪽 정렬이 없어 내 지운 글도 왼쪽에 서서 빨개진다.
  it('지운 내 글의 삭제 표시는 말풍선 배치에서 오른쪽에 서고, 상대 글과 줄 보기에서는 왼쪽에 남는다', () => {
    setWidth(393);
    const mine = row(message(1, SELF, '', BASE, {state: 'deleted', deletedAtMs: BASE + 1_000}));
    const mineStyle = flat(screen.getByTestId('tombstone').props.style);
    expect(mineStyle.alignSelf).toBe('flex-end');
    expect(mineStyle.textAlign).toBe('right');
    mine.unmount();

    const theirs = row(message(2, OTHER, '', BASE, {state: 'deleted', deletedAtMs: BASE + 1_000}));
    const theirsStyle = flat(screen.getByTestId('tombstone').props.style);
    expect(theirsStyle.alignSelf).not.toBe('flex-end');
    theirs.unmount();

    row(message(3, SELF, '', BASE, {state: 'deleted', deletedAtMs: BASE + 1_000}), {}, ROW_LAYOUT);
    const rowModeStyle = flat(screen.getByTestId('tombstone').props.style);
    expect(rowModeStyle.alignSelf).not.toBe('flex-end');
  });

  // 되돌리면 빨개지는 줄: `MessageRow.tsx`의 `Author`·`WorkingRow`·`rowAccessibilityLabel`에서 에이전트 핸들 제외 또는 「· 이름 님이 관리」 표시·낭독을 되돌리면 실패한다.
  it('에이전트 이름 줄에는 @핸들을 빼고 「· 관리」만 세우며 화면 낭독도 같게 읽는다 (#8126)', () => {
    const OWNER = 'cccccccc-1111-4111-8111-cccccccccccc';
    const MUSE_A = 'dddddddd-1111-4111-8111-dddddddddddd';
    const MUSE_B = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
    const HUMAN_B = 'ffffffff-1111-4111-8111-ffffffffffff';
    const dir = makeDirectory([
      member({id: SELF, displayName: '나', handle: 'me'}),
      member({id: OTHER, displayName: '김도현', handle: 'dohyun-1'}),
      member({id: HUMAN_B, displayName: '김도현', handle: 'dohyun-2'}),
      member({id: OWNER, displayName: '정하윤', handle: 'hayoon'}),
      member({
        id: MUSE_A,
        displayName: '쥬쥬',
        handle: 'hayoon-muse-3',
        kind: 'agent',
        ownerHumanId: OWNER,
      }),
      member({
        id: MUSE_B,
        displayName: '쥬쥬',
        handle: 'other-muse',
        kind: 'agent',
        ownerHumanId: OTHER,
      }),
    ]);

    const agentMsg = message(1, MUSE_A, '초안을 정리했어요', BASE);
    const view = row(agentMsg, {directory: dir});
    expect(screen.getByText('쥬쥬')).toBeTruthy();
    expect(screen.getByText('· 정하윤 님이 관리')).toBeTruthy();
    expect(screen.queryByText('@hayoon-muse-3')).toBeNull();
    const groupedLabel = String(screen.getByTestId('message-row').props.accessibilityLabel);
    expect(groupedLabel).toContain('쥬쥬, 에이전트');
    expect(groupedLabel).toContain('정하윤 님이 관리');
    expect(groupedLabel).not.toContain('@hayoon-muse-3');
    view.unmount();

    // 작업 중 줄도 같은 이름 줄과 낭독을 따른다.
    const working = render(<WorkingRow memberId={MUSE_A} directory={dir} />);
    expect(screen.getByText('쥬쥬')).toBeTruthy();
    expect(screen.getByText('· 정하윤 님이 관리')).toBeTruthy();
    expect(screen.queryByText('@hayoon-muse-3')).toBeNull();
    const workingLabel = String(screen.getByTestId(`working-row-${MUSE_A}`).props.accessibilityLabel);
    expect(workingLabel).toContain('정하윤 님이 관리');
    expect(workingLabel).not.toContain('@hayoon-muse-3');
    working.unmount();

    // 동명이인 사람의 @핸들 구분은 그대로 남는다.
    row(message(2, OTHER, '확인했어요', BASE), {directory: dir});
    expect(screen.getByText('김도현')).toBeTruthy();
    expect(screen.getByText('@dohyun-1')).toBeTruthy();
  });
});
