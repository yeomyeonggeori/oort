import type {Message} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions} from 'react-native';

import {FixedScheme} from '../src/design/theme';
import {CONV} from '../src/features/conversation/convDesign';
import {timeLabel} from '../src/features/conversation/MessageActionSheet';
import {MessageRow, PendingRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {ROW_FACE} from '../src/features/conversation/rowFace';
import {Timeline} from '../src/features/conversation/Timeline';
import {drainRender, flat, member} from './testkit';

// =============================================================================
// #6187 — 폰 대화의 좌우 배치 ① 내 글 뼈대 (시안 6 B1 · B2 · B3 · B5 · B7, owner 2026-11-30 확정, ADR-0189 증보 4).
//
// 계약: 내 글은 오른쪽 끝(화면에서 16)에 묶이고 폭은 화면의 72%까지, 그 줄에는 얼굴 · 이름이 없다. 시각 · 느린 전송 표시 · 상태 칩은 말풍선
// 바깥 아래 한 칸에 서고 묶음(같은 사람 · 같은 분)의 마지막 줄만 시각을 진다. 남의 글 줄과 「줄로 보기」 배치는 예전 그대로다.
//
// jest 는 레이아웃을 하지 않는다 — pt 는 시뮬레이터가 잰다(PR 본문). 여기서는 그 pt 를 만드는 **값과 구조**를 잰다: 말풍선의 정렬 · 폭 상한,
// 줄이 쓰는 자리, 시각 노드의 수와 자리. 이름은 모두 지어낸 것이다.
// =============================================================================

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws', member: {id: '11111111-1111-4111-8111-111111111111'}, signOut: jest.fn()}),
}));

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HIDDEN = {includeHiddenElements: true} as const;
const MINUTE = 60_000;
const BASE = Date.UTC(2026, 10, 30, 5, 0, 0);
const ROW_LAYOUT = {layout: 'row'} as const;

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '나', handle: 'me'}),
  member({id: OTHER, displayName: '김도현', handle: 'dohyun'}),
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

const BASE_WINDOW = Dimensions.get('window');
function setWidth(width: number) {
  const window = {...BASE_WINDOW, width, fontScale: 1};
  Dimensions.set({window, screen: window});
}

afterEach(async () => {
  await drainRender();
  cleanup();
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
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
  it.each([320, 393, 430])('폭 %ipt: 내 말풍선은 오른쪽 끝에 묶이고 폭 상한은 화면 × 0.72, 줄에 얼굴 · 이름이 없다', width => {
    setWidth(width);
    row(message(1, SELF, '지금 볼게요', BASE));
    const bubble = flat(screen.getByTestId('message-bubble').props.style);
    expect(bubble.alignSelf).toBe('flex-end');
    expect(bubble.maxWidth).toBeCloseTo(width * 0.72, 5);
    // 393 에서 283 이하(이슈 수용 기준의 수).
    if (width === 393) expect(bubble.maxWidth).toBeLessThanOrEqual(283);
    // 오른쪽 끝 16 = 행 그릇 바깥 + 안쪽 여백(줄은 본문 칸의 오른쪽 끝까지 쓴다).
    const line = flat(screen.getByTestId('message-bubble-line').props.style);
    expect(line.justifyContent).toBe('flex-end');
    expect(ROW_FACE.outer + ROW_FACE.inner).toBe(16);
    // 줄이 아바타 칸까지 왼쪽으로 쓴다 — 시각 칸이 설 자리다(본문 칸 밖의 것들은 그대로).
    expect(line.marginLeft).toBe(-(CONV.avatar + CONV.avatarGap));
    expect(screen.queryByTestId('message-avatar-slot')).toBeNull();
    expect(screen.queryByText('나')).toBeNull();
  });

  it('남의 글은 왼쪽 그대로 — 얼굴 칸 · 이름 줄의 시각 · 내용 폭 말풍선, 시각 칸도 줄 확장도 없다', () => {
    setWidth(393);
    row(message(1, OTHER, '시안 3판 올렸어요', BASE));
    const bubble = flat(screen.getByTestId('message-bubble').props.style);
    expect(bubble.alignSelf).toBe('flex-start');
    expect(bubble.maxWidth).toBe('100%');
    expect(screen.getByTestId('message-avatar-slot')).toBeTruthy();
    expect(screen.getByText('김도현')).toBeTruthy();
    expect(screen.queryByTestId('message-bubble-line')).toBeNull();
    expect(screen.queryByTestId('row-side-meta')).toBeNull();
    // 시각은 이름 줄(이름과 같은 줄 상자)에 그대로 있다.
    const time = screen.getByTestId('row-time', HIDDEN);
    expect(flat(time.props.style).lineHeight).toBe(CONV.whoLine);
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

  it('파일만 보낸 글도 시각이 하나 — 그 덩어리 아래 오른쪽', () => {
    render(
      timeline(
        [message(1, SELF, '', BASE + 2_000, {attachments: [{id: 'att-1', name: '회의록.pdf', mime: 'application/pdf', sizeBytes: 2048}]})],
        {},
      ),
    );
    expect(screen.getAllByTestId('row-time', HIDDEN)).toHaveLength(1);
    expect(screen.getByTestId('row-side-meta-below')).toBeTruthy();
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
    const failed = screen.getByTestId('message-bubble');
    expect(failed.props.accessible).toBe(true);
    expect(failed.props.accessibilityLabel).toContain('나');
    expect(failed.props.accessibilityLabel).toContain(timeLabel(BASE));
    expect(within(failed).queryAllByRole('button')).toHaveLength(0);
  });
});
