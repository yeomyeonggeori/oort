import fs from 'node:fs';
import path from 'node:path';
import {
  isChannelMediaSurfaceEnabled,
  type ChannelMediaItem,
  type ChannelMediaPage as ChannelMediaPageData,
} from '@momo/core/features/attachments/channelMedia';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Member, RosterMember} from '@momo/core/lib/api';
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
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {SHEET, slopTo, TOUCH_TARGET} from '../src/design/tokens';
import {ChannelMediaPage} from '../src/features/attachments/ChannelMediaPage';
import {
  buildChannelMediaRows,
  channelMediaCellSize,
  classifyChannelMediaTile,
  mediaFormatLabel,
  reorderChannelMediaItems,
} from '../src/features/attachments/channelMediaModel';
import {
  canOfferChannelMedia,
  resetChannelMediaSurfaceStore,
} from '../src/features/attachments/channelMediaSurface';
import {resetAttachmentContentForTest} from '../src/features/attachments/content';
import {resetVideoContentForTest} from '../src/features/attachments/videoContent';
import {viewerStamp} from '../src/features/attachments/viewerDesign';
import {
  ConversationInfoPage,
  type ConversationInfoPageProps,
} from '../src/features/conversation/ConversationInfoPage';
import {ConversationMenuSheet} from '../src/features/conversation/ConversationMenuSheet';
import {RealtimeProvider} from '../src/realtime/RealtimeProvider';
import ConversationScreen from '../src/screens/ConversationScreen';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

// =============================================================================
// 대화의 「사진 · 동영상」 페이지 ① (#7678) — 수용기준 전수 시험.
//
// 인물은 모두 합성 표본이다(이도현 · 박서연 · 최민수). 시안 장면에 등장한 지어낸
// 이름 · 대화 · 날짜는 어디에도 옮기지 않는다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const CH = '33333333-3333-4333-8333-333333333333';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_A_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HUMAN_B_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE = 'https://api.example.com';

const koFormat = createMessageService({
  messageLocale: 'ko-KR',
  catalog: koCatalog,
}).formatMessage;

const flatten = (style: unknown) =>
  StyleSheet.flatten(style as never) as Record<string, unknown>;

const fsMock = jest.requireMock('expo-file-system') as {
  File: {downloadFileAsync: jest.Mock};
  __state: {downloads: Array<{url: string}>};
  __reset: () => void;
};

function at(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

const NOW_MS = at(2026, 12, 5, 18, 0);

function makeMember(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    role: 'member',
    displayName: '합성 사용자',
    handle: 'user',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const SELF_MEMBER = makeMember({
  id: SELF_ID,
  displayName: '이도현',
  handle: 'dohyun',
  role: 'owner',
});
const MEMBER_A = makeMember({
  id: HUMAN_A_ID,
  displayName: '박서연',
  handle: 'seoyeon',
});
const MEMBER_B = makeMember({
  id: HUMAN_B_ID,
  displayName: '최민수',
  handle: 'minsu',
});
const DIRECTORY = makeDirectory([SELF_MEMBER, MEMBER_A, MEMBER_B]);

const SESSION_MEMBER: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '이도현',
  handle: 'dohyun',
};

function mediaItem(
  id: string,
  opts: {
    name?: string;
    mime?: string;
    sizeBytes?: number;
    media?: ChannelMediaItem['attachment']['media'];
    messageId?: string;
    seq?: number;
    authorMemberId?: string;
    createdAtMs?: number;
  } = {},
): ChannelMediaItem {
  return {
    attachment: {
      id,
      name: opts.name ?? `${id}.jpg`,
      mime: opts.mime ?? 'image/jpeg',
      sizeBytes: opts.sizeBytes ?? 120_000,
      ...(opts.media === undefined ? {} : {media: opts.media}),
    },
    message: {
      id: opts.messageId ?? `msg-${id}`,
      seq: opts.seq ?? 1,
      authorMemberId: opts.authorMemberId ?? SELF_ID,
      createdAtMs: opts.createdAtMs ?? at(2026, 12, 5, 14, 30),
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function installSession(): void {
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'session-a',
    refreshToken: 'session-r',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SESSION_MEMBER,
  });
}

beforeEach(async () => {
  await setReduceMotion(true);
  resetAttachmentContentForTest();
  resetVideoContentForTest();
  resetChannelMediaSurfaceStore();
  __resetSessionStore();
  __resetServerBaseCache();
  fsMock.__reset();
  installSession();
});

afterEach(() => {
  cleanup();
  releaseReduceMotion();
  resetAttachmentContentForTest();
  resetVideoContentForTest();
  resetChannelMediaSurfaceStore();
  __resetSessionStore();
  __resetServerBaseCache();
  jest.restoreAllMocks();
});

// ---- 1. 순수 모델 단정 (AC 5 · AC 6 · AC 4 날짜 계산 0줄) --------------------

describe('순수 모델 — 글 안 차례 복원 · 형식 분류 · 날짜 계산 0줄', () => {
  it('AC 5: 같은 글의 석 장을 서버 역순(3 · 2 · 1)으로 받아도 글의 차례(1 · 2 · 3)로 되돌린다', () => {
    const serverItems = [
      mediaItem('att-3', {messageId: 'msg-10', seq: 10}),
      mediaItem('att-2', {messageId: 'msg-10', seq: 10}),
      mediaItem('att-1', {messageId: 'msg-10', seq: 10}),
      mediaItem('att-older', {messageId: 'msg-9', seq: 9}),
    ];
    expect(reorderChannelMediaItems(serverItems).map(x => x.attachment.id)).toEqual([
      'att-1',
      'att-2',
      'att-3',
      'att-older',
    ]);
  });

  it('AC 6: WebM은 미지원 형식으로 분류되고 형식 이름 WEBM을 돌려준다', () => {
    const webm = mediaItem('att-webm', {
      name: 'demo.webm',
      mime: 'video/webm',
    }).attachment;
    expect(classifyChannelMediaTile(webm)).toBe('unsupported');
    expect(mediaFormatLabel(webm)).toBe('WEBM');

    const mp4 = mediaItem('att-mp4', {
      name: 'clip.mp4',
      mime: 'video/mp4',
    }).attachment;
    expect(classifyChannelMediaTile(mp4)).toBe('video');

    const jpg = mediaItem('att-jpg', {
      name: 'photo.jpg',
      mime: 'image/jpeg',
    }).attachment;
    expect(classifyChannelMediaTile(jpg)).toBe('image');
  });

  it('AC 4: 폰 코드에 날짜를 다시 계산하는 코드가 0줄이다(코어 groupChannelMediaByDay만 사용)', () => {
    const files = [
      path.resolve(__dirname, '../src/features/attachments/ChannelMediaPage.tsx'),
      path.resolve(__dirname, '../src/features/attachments/channelMediaModel.ts'),
      path.resolve(__dirname, '../src/features/attachments/MediaGridTile.tsx'),
    ];
    for (const file of files) {
      const source = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect([path.basename(file), /\bnew Date\s*\(/.test(source)]).toEqual([
        path.basename(file),
        false,
      ]);
      expect([
        path.basename(file),
        /\.(?:getFullYear|getMonth|getDate|toLocaleDateString)\s*\(/.test(source),
      ]).toEqual([path.basename(file), false]);
    }
  });

  it('AC 11: 격자 칸 치수는 좁은 폰에서도 44pt 이상이다', () => {
    expect(channelMediaCellSize(320, 2)).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(channelMediaCellSize(375, 2)).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(channelMediaCellSize(393, 2)).toBeGreaterThanOrEqual(TOUCH_TARGET);
  });

  it('buildChannelMediaRows가 각 날짜 묶음을 3열 줄과 평탄한 startIndex로 펼친다', () => {
    const dayItems = [1, 2, 3, 4].map(n => mediaItem(`a${n}`, {seq: 10 - n}));
    const rows = buildChannelMediaRows([
      {
        dayKey: '2026-12-5',
        atMs: NOW_MS,
        segments: [{kind: 'prose', text: '오늘'}],
        title: '오늘',
        accessibleLabel: '2026년 12월 5일, 오늘',
        items: dayItems,
      },
    ]);
    expect(rows.map(r => r.kind)).toEqual(['day', 'row', 'row']);
    if (rows[1].kind === 'row' && rows[2].kind === 'row') {
      expect(rows[1].items).toHaveLength(3);
      expect(rows[1].startIndex).toBe(0);
      expect(rows[2].items).toHaveLength(1);
      expect(rows[2].startIndex).toBe(3);
    }
  });
});

// ---- 2. AC 1: ⋮ 시트 문 위치 · 순서 · 시트 내려간 뒤 열림 --------------------

describe('AC 1: ⋮ 시트의 「사진 · 동영상」 문', () => {
  it('「대화 정보」 바로 아래, 「고정한 메시지」 위에 서고 누르면 시트가 내려간 뒤 열린다', () => {
    const calls: string[] = [];
    render(
      <FixedScheme scheme="light">
        <ConversationMenuSheet
          title="박서연"
          kind="dm"
          pinLabel="고정한 메시지"
          onOpenInfo={() => calls.push('info')}
          onOpenMedia={() => calls.push('media')}
          onOpenPins={() => calls.push('pins')}
          onDelegateWork={() => calls.push('delegate')}
          items={[]}
          confirmingLeave={false}
          isPending={() => false}
          error={null}
          leave={{pending: false, error: null}}
          onRun={jest.fn()}
          onConfirmLeave={jest.fn()}
          onCancelLeave={jest.fn()}
          onClose={() => calls.push('close')}
        />
      </FixedScheme>,
    );

    const doors = within(screen.getByTestId('conversation-menu-doors'))
      .queryAllByTestId(/^conversation-menu-(info|media|pins|delegate)$/)
      .map(node => String(node.props.testID).replace('conversation-menu-', ''));
    expect(doors).toEqual(['info', 'media', 'pins', 'delegate']);

    const mediaRow = screen.getByTestId('conversation-menu-media');
    expect(mediaRow).toHaveTextContent('사진 · 동영상');
    expect(Number(flatten(mediaRow.props.style).minHeight)).toBeGreaterThanOrEqual(
      TOUCH_TARGET,
    );

    fireEvent.press(mediaRow);
    // 시트 닫기(onClose)가 먼저, 페이지 열기(onOpenMedia)가 그다음.
    expect(calls).toEqual(['close', 'media']);
  });
});

// ---- 3. AC 2: 대화 정보 「사진 · 동영상」 줄 ----------------------------------

describe('AC 2: 대화 정보의 「사진 · 동영상」 격자', () => {
  function infoProps(
    over: Partial<ConversationInfoPageProps> = {},
  ): ConversationInfoPageProps {
    return {
      kind: 'dm',
      title: '박서연',
      directory: DIRECTORY,
      items: [],
      confirmingLeave: false,
      isPending: () => false,
      error: null,
      leave: {pending: false, error: null},
      onRun: jest.fn(),
      onConfirmLeave: jest.fn(),
      onCancelLeave: jest.fn(),
      onClose: jest.fn(),
      peer: MEMBER_A,
      status: null,
      nowMs: NOW_MS,
      ...over,
    };
  }

  it('제목이 개수를 말하고 날짜별 페이지를 연다. 칸을 누르면 그 자리에서 전체 보기가 열린다', async () => {
    const items = [1, 2, 3, 4].map(n =>
      mediaItem(`p-${n}`, {seq: 10 - n, messageId: `m-${n}`}),
    );
    const fetchMock = jest.fn(async (_url: string) =>
      jsonResponse(200, {
        items,
        nextCursor: null,
        total: 42,
        totalCapped: false,
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onOpen = jest.fn();
    render(
      <FixedScheme scheme="light">
        <ConversationInfoPage
          {...infoProps({
            media: {workspaceId: WS, channelId: CH, onOpen},
          })}
        />
      </FixedScheme>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-media-row-value')).toHaveTextContent(
        '42',
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('kind=media');
    // 세 칸씩 — 넷째는 둘째 줄이다.
    expect(within(screen.getByTestId('conversation-info-media-row-0')).getAllByRole('button')).toHaveLength(3);
    expect(within(screen.getByTestId('conversation-info-media-row-1')).getAllByRole('button')).toHaveLength(1);

    fireEvent.press(screen.getByTestId('conversation-info-media-row'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.press(screen.getByTestId('channel-media-tile-p-4'));
    expect(await screen.findByTestId('attachment-viewer-modal', {includeHiddenElements: true})).toBeTruthy();
    // 파일 · 링크는 서버에 목록이 없어 자리도 없다.
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
  });

  it('개수가 상한에 닿으면(totalCapped: true) 「5,000+」, 정확히 5,000개면(totalCapped: false) 「5,000」이다', async () => {
    globalThis.fetch = jest.fn(async () =>
      jsonResponse(200, {
        items: [mediaItem('p-1')],
        nextCursor: 'cur-2',
        total: 5000,
        totalCapped: true,
      }),
    ) as unknown as typeof fetch;

    const {unmount} = render(
      <FixedScheme scheme="light">
        <ConversationInfoPage
          {...infoProps({
            media: {workspaceId: WS, channelId: CH, onOpen: jest.fn()},
          })}
        />
      </FixedScheme>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-media-row-value')).toHaveTextContent(
        '5,000+',
      ),
    );
    unmount();

    globalThis.fetch = jest.fn(async () =>
      jsonResponse(200, {
        items: [mediaItem('p-1')],
        nextCursor: null,
        total: 5000,
        totalCapped: false,
      }),
    ) as unknown as typeof fetch;

    render(
      <FixedScheme scheme="light">
        <ConversationInfoPage
          {...infoProps({
            media: {workspaceId: WS, channelId: CH, onOpen: jest.fn()},
          })}
        />
      </FixedScheme>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-media-row-value')).toHaveTextContent(
        /^5,000$/,
      ),
    );
  });
});

// ---- 4. AC 3 ~ AC 8 · AC 10 · AC 11: 「사진 · 동영상」 페이지 ----------------

describe('「사진 · 동영상」 페이지 — 머리 · 격자 · 차례 · WebM · 지연 요청 · 뷰어 · 네 상태', () => {
  function mountPage(over: Partial<React.ComponentProps<typeof ChannelMediaPage>> = {}) {
    const onClose = over.onClose ?? jest.fn();
    const rendered = render(
      <FixedScheme scheme="light">
        <ChannelMediaPage
          workspaceId={WS}
          channelId={CH}
          directory={DIRECTORY}
          nowMs={NOW_MS}
          online={true}
          onClose={onClose}
          {...over}
        />
      </FixedScheme>,
    );
    return {onClose, ...rendered};
  }

  it('AC 3: 페이지 머리 개수는 숫자가 아니라 서버의 totalCapped 불리언으로 가른다(5,000개 vs 5,000개 이상)', async () => {
    // 1) total: 5000, totalCapped: true -> "5,000개 이상"
    globalThis.fetch = jest.fn(async () =>
      jsonResponse(200, {
        items: [mediaItem('a1')],
        nextCursor: null,
        total: 5000,
        totalCapped: true,
      }),
    ) as unknown as typeof fetch;

    const first = mountPage();
    await waitFor(() =>
      expect(screen.getByTestId('channel-media-count')).toHaveTextContent('5,000개 이상'),
    );
    expect(screen.getByTestId('channel-media-title')).toHaveTextContent('사진 · 동영상');
    // 뒤로 원 누르는 자리는 44 이상(보이는 원 40 + 양쪽 hitSlop).
    const back = screen.getByTestId('channel-media-back');
    expect(SHEET.circle + 2 * slopTo(SHEET.circle)).toBeGreaterThanOrEqual(TOUCH_TARGET);
    fireEvent.press(back);
    expect(first.onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    // 2) total: 5000, totalCapped: false -> "5,000개" (상한 아님)
    globalThis.fetch = jest.fn(async () =>
      jsonResponse(200, {
        items: [mediaItem('a1')],
        nextCursor: null,
        total: 5000,
        totalCapped: false,
      }),
    ) as unknown as typeof fetch;

    mountPage();
    await waitFor(() =>
      expect(screen.getByTestId('channel-media-count')).toHaveTextContent(/^5,000개$/),
    );
  });

  it('AC 4 · AC 5: 날짜 머리 · 3열 정사각 격자 · 동영상 포스터+길이 · 한 글 석 장 1·2·3 차례', async () => {
    // 한 글(msg-triple)의 석 장을 서버가 역순(3, 2, 1)으로 내려 준다.
    const page: ChannelMediaPageData = {
      items: [
        mediaItem('att-3', {
          messageId: 'msg-triple',
          seq: 30,
          createdAtMs: at(2026, 12, 5, 15, 0),
        }),
        mediaItem('att-2', {
          messageId: 'msg-triple',
          seq: 30,
          createdAtMs: at(2026, 12, 5, 15, 0),
        }),
        mediaItem('att-1', {
          messageId: 'msg-triple',
          seq: 30,
          createdAtMs: at(2026, 12, 5, 15, 0),
        }),
        mediaItem('att-vid', {
          name: 'clip.mp4',
          mime: 'video/mp4',
          media: {
            kind: 'video',
            durationMs: 42_000,
            width: 1280,
            height: 720,
            hasPoster: true,
          },
          messageId: 'msg-yesterday',
          seq: 20,
          createdAtMs: at(2026, 12, 4, 10, 0),
        }),
      ],
      nextCursor: null,
      total: 4,
      totalCapped: false,
    };

    globalThis.fetch = jest.fn(async () => jsonResponse(200, page)) as unknown as typeof fetch;

    mountPage();
    await screen.findByTestId('channel-media-grid');

    // 날짜 머리: 코어 groupChannelMediaByDay 그대로("오늘", "어제")
    const dayTitles = screen
      .getAllByTestId('channel-media-day-title')
      .map(node => node.props.children);
    expect(dayTitles).toHaveLength(2);
    expect(screen.getByTestId('channel-media-day-2026-12-5')).toHaveTextContent('오늘');
    expect(screen.getByTestId('channel-media-day-2026-12-4')).toHaveTextContent('어제');

    // 한 글의 석 장이 1 · 2 · 3 차례로 선다.
    const orderedIds = screen
      .getAllByTestId(/^channel-media-tile-/)
      .map(node => String(node.props.testID).replace('channel-media-tile-', ''));
    expect(orderedIds).toEqual(['att-1', 'att-2', 'att-3', 'att-vid']);

    // 정사각 칸 · 44 이상.
    const tileStyle = flatten(screen.getByTestId('channel-media-tile-att-1').props.style);
    expect(tileStyle.width).toBe(tileStyle.height);
    expect(Number(tileStyle.width)).toBeGreaterThanOrEqual(TOUCH_TARGET);

    // 동영상 칸: 포스터 요청 + 오른쪽 아래 길이("0:42"), content 바이트 요청은 0건.
    expect(screen.getByTestId('channel-media-duration-att-vid')).toHaveTextContent('0:42');
    await waitFor(() =>
      expect(
        fsMock.__state.downloads.some(d => d.url.includes('/attachments/att-vid/poster')),
      ).toBe(true),
    );
    expect(
      fsMock.__state.downloads.some(d => d.url.includes('/attachments/att-vid/content')),
    ).toBe(false);
  });

  it('AC 6: WebM 표본은 줄을 버리지 않고 형식 이름(WEBM) 자리 표시 칸으로 서고 그림 요청 0건이다', async () => {
    const page: ChannelMediaPageData = {
      items: [
        mediaItem('jpg-1', {seq: 3}),
        mediaItem('webm-2', {
          name: 'recording.webm',
          mime: 'video/webm',
          seq: 2,
        }),
        mediaItem('jpg-3', {seq: 1}),
      ],
      nextCursor: null,
      total: 3,
      totalCapped: false,
    };

    globalThis.fetch = jest.fn(async () => jsonResponse(200, page)) as unknown as typeof fetch;

    mountPage();
    await screen.findByTestId('channel-media-grid');

    // 칸 수 === 목록의 줄 수(3)
    expect(screen.getAllByTestId(/^channel-media-tile-/)).toHaveLength(3);
    const placeholder = screen.getByTestId('channel-media-placeholder-webm-2');
    expect(within(placeholder).getByTestId('channel-media-format-label')).toHaveTextContent(
      'WEBM',
    );

    await waitFor(() =>
      expect(
        fsMock.__state.downloads.some(d => d.url.includes('/attachments/jpg-1/content')),
      ).toBe(true),
    );
    expect(
      fsMock.__state.downloads.some(d => d.url.includes('/attachments/webm-2/')),
    ).toBe(false);

    // WebM 칸을 눌러도 크래시나 이미지 내려받기 없이 뷰어의 미지원 안내가 선다.
    fireEvent.press(screen.getByTestId('channel-media-tile-webm-2'));
    await screen.findByTestId('attachment-viewer');
    expect(screen.getByTestId('attachment-viewer-position')).toHaveTextContent('2 / 3');
    expect(screen.getByTestId('attachment-viewer-unsupported-format')).toHaveTextContent(
      'WEBM',
    );
    expect(
      fsMock.__state.downloads.some(d => d.url.includes('/attachments/webm-2/')),
    ).toBe(false);
  });

  it('AC 7: 화면 밖 칸의 그림 요청은 0건이고, 스크롤해 들어온 칸만 요청한다', async () => {
    // 30장(10줄 × 3열) — 첫 화면 밖 줄(7 · 8 · 9번째 줄)은 요청이 0건이어야 한다.
    const items = Array.from({length: 30}, (_, i) =>
      mediaItem(`img-${i + 1}`, {
        seq: 100 - i,
        messageId: `msg-${i + 1}`,
        createdAtMs: at(2026, 12, 5, 14, 0),
      }),
    );
    globalThis.fetch = jest.fn(async () =>
      jsonResponse(200, {
        items,
        nextCursor: null,
        total: 30,
        totalCapped: false,
      }),
    ) as unknown as typeof fetch;

    mountPage();
    const list = await screen.findByTestId('channel-media-grid');

    // 첫 화면 안 칸은 요청된다.
    await waitFor(() =>
      expect(
        fsMock.__state.downloads.some(d => d.url.includes('/attachments/img-1/content')),
      ).toBe(true),
    );

    // 화면 밖 9번째 줄(img-25, img-26, img-27)과 10번째 줄(img-28..30)은 그림 요청 0건.
    for (const offId of ['img-25', 'img-26', 'img-27', 'img-28', 'img-29', 'img-30']) {
      expect(
        fsMock.__state.downloads.some(d => d.url.includes(`/attachments/${offId}/content`)),
      ).toBe(false);
    }

    // 9번째 줄(rowIndex 8: img-25..27)이 화면 안으로 스크롤해 들어온 상황을 보고한다.
    const row8 = (list.props.data as Array<{kind: string; key: string}>).find(
      r => r.key === 'row:2026-12-5:8',
    );
    expect(row8).toBeDefined();
    act(() => {
      list.props.onViewableItemsChanged({
        viewableItems: [{item: row8, isViewable: true, key: row8!.key, index: 9}],
        changed: [],
      });
    });

    // 스크롤해 들어온 9번째 줄(img-25..27)만 요청되고, 여전히 밖인 10번째 줄(img-28..30)은 0건이다.
    await waitFor(() =>
      expect(
        fsMock.__state.downloads.some(d => d.url.includes('/attachments/img-25/content')),
      ).toBe(true),
    );
    expect(
      fsMock.__state.downloads.some(d => d.url.includes('/attachments/img-26/content')),
    ).toBe(true);
    expect(
      fsMock.__state.downloads.some(d => d.url.includes('/attachments/img-27/content')),
    ).toBe(true);
    for (const stillOff of ['img-28', 'img-29', 'img-30']) {
      expect(
        fsMock.__state.downloads.some(d => d.url.includes(`/attachments/${stillOff}/content`)),
      ).toBe(false);
    }
  });

  it('AC 7: 끝에 여러 번 닿아도 같은 커서로 두 번 요청하지 않는다(요청 수 1건)', async () => {
    let resolvePage2!: (res: Response) => void;
    const page2Promise = new Promise<Response>(resolve => {
      resolvePage2 = resolve;
    });

    const fetchMock = jest.fn((url: string) => {
      if (url.includes('cursor=cur-2')) {
        return page2Promise;
      }
      return Promise.resolve(
        jsonResponse(200, {
          items: [mediaItem('p1-a', {seq: 20}), mediaItem('p1-b', {seq: 19})],
          nextCursor: 'cur-2',
          total: 3,
          totalCapped: false,
        }),
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    mountPage();
    const list = await screen.findByTestId('channel-media-grid');

    // 끝에 닿는 이벤트가 연달아 세 번 들어와도 cur-2 요청은 1번만 나간다.
    act(() => {
      list.props.onEndReached?.();
      list.props.onEndReached?.();
      list.props.onEndReached?.();
    });

    const cur2Calls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('cursor=cur-2'),
    );
    expect(cur2Calls).toHaveLength(1);

    await act(async () => {
      resolvePage2(
        jsonResponse(200, {
          items: [mediaItem('p2-c', {seq: 10})],
          nextCursor: null,
        }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId('channel-media-tile-p2-c')).toBeTruthy(),
    );
  });

  it('AC 8: 칸을 누르면 뷰어가 열리고, 옆으로 넘기면 보낸 사람 · 날짜가 그 장의 것으로 바뀌며 자리 글은 「N / 전체」다', async () => {
    const t0 = at(2026, 12, 5, 14, 30);
    const t1 = at(2026, 12, 4, 9, 15);
    const t2 = at(2026, 12, 3, 18, 0);
    const page: ChannelMediaPageData = {
      items: [
        mediaItem('v-1', {seq: 30, authorMemberId: SELF_ID, createdAtMs: t0}),
        mediaItem('v-2', {seq: 20, authorMemberId: HUMAN_A_ID, createdAtMs: t1}),
        mediaItem('v-3', {seq: 10, authorMemberId: HUMAN_B_ID, createdAtMs: t2}),
      ],
      nextCursor: null,
      total: 3,
      totalCapped: false,
    };
    globalThis.fetch = jest.fn(async () => jsonResponse(200, page)) as unknown as typeof fetch;

    mountPage();
    await screen.findByTestId('channel-media-grid');

    // 첫 칸 누르기 -> 보낸 사람 이도현 · 날짜 t0 · "1 / 3"
    fireEvent.press(screen.getByTestId('channel-media-tile-v-1'));
    await screen.findByTestId('attachment-viewer');
    expect(screen.getByTestId('attachment-viewer-sender')).toHaveTextContent('이도현');
    expect(screen.getByTestId('attachment-viewer-sent-at')).toHaveTextContent(
      viewerStamp(koFormat, t0),
    );
    expect(screen.getByTestId('attachment-viewer-position')).toHaveTextContent('1 / 3');

    // 둘째 장으로 넘기기 -> 보낸 사람 박서연 · 날짜 t1 · "2 / 3"
    const pager = screen.getByTestId('attachment-viewer-scroll');
    const pageWidth = 375;
    fireEvent(pager, 'momentumScrollEnd', {
      nativeEvent: {contentOffset: {x: pageWidth, y: 0}},
    });

    await waitFor(() =>
      expect(screen.getByTestId('attachment-viewer-sender')).toHaveTextContent('박서연'),
    );
    expect(screen.getByTestId('attachment-viewer-sent-at')).toHaveTextContent(
      viewerStamp(koFormat, t1),
    );
    expect(screen.getByTestId('attachment-viewer-position')).toHaveTextContent('2 / 3');
  });

  it('AC 10: 네 상태 — 불러오는 중(빈 칸 먼저) · 비어 있음 · 실패(다시 시도) · 오프라인(이미 받은 칸 유지)', async () => {
    // 1) 불러오는 중: 빈 자리표시 칸이 먼저 선다.
    let resolveLoading!: (res: Response) => void;
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveLoading = resolve;
        }),
    ) as unknown as typeof fetch;

    const loadingView = mountPage();
    expect(screen.getByTestId('channel-media-loading')).toBeTruthy();
    expect(screen.getAllByTestId('channel-media-skeleton-cell').length).toBeGreaterThanOrEqual(
      9,
    );

    // 2) 비어 있음
    await act(async () => {
      resolveLoading(
        jsonResponse(200, {items: [], nextCursor: null, total: 0, totalCapped: false}),
      );
    });
    await waitFor(() => expect(screen.getByTestId('channel-media-empty')).toBeTruthy());
    loadingView.unmount();

    // 3) 실패 + 「다시 시도」로 복구
    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(500, {error: {message: 'boom'}});
      }
      return jsonResponse(200, {
        items: [mediaItem('ok-1', {seq: 5}), mediaItem('ok-2', {seq: 4})],
        nextCursor: null,
        total: 2,
        totalCapped: false,
      });
    }) as unknown as typeof fetch;

    const retryView = mountPage();
    await waitFor(() => expect(screen.getByTestId('channel-media-error')).toBeTruthy());
    expect(screen.getByTestId('channel-media-error-retry')).toHaveTextContent('다시 시도');
    fireEvent.press(screen.getByTestId('channel-media-error-retry'));
    await waitFor(() => expect(screen.getByTestId('channel-media-tile-ok-1')).toBeTruthy());

    // 4) 오프라인: 이미 받은 칸(ok-1, ok-2)은 그대로 남고 오프라인 안내가 선다.
    retryView.rerender(
      <FixedScheme scheme="light">
        <ChannelMediaPage
          workspaceId={WS}
          channelId={CH}
          directory={DIRECTORY}
          nowMs={NOW_MS}
          online={false}
          onClose={retryView.onClose}
        />
      </FixedScheme>,
    );
    expect(screen.getByTestId('channel-media-offline')).toBeTruthy();
    expect(screen.getByTestId('channel-media-tile-ok-1')).toBeTruthy();
    expect(screen.getByTestId('channel-media-tile-ok-2')).toBeTruthy();
  });
});

// ---- 5. AC 9: 보관된 대화 · 꺼진 서버(404/405/501) 숨김 · 403/429/5xx/연결 유지 --

describe('AC 9: 문 두 곳의 숨김 · 유지 경계 (보관 · 404/405/501 · 403/429/5xx/네트워크)', () => {
  function renderConversation(routes: {
    archived?: boolean;
    mediaStatus?: number;
    mediaNetworkError?: boolean;
  }) {
    const channel = {
      id: CH,
      workspaceId: WS,
      kind: 'public',
      name: 'general',
      muted: false,
      memberIds: [SELF_ID, HUMAN_A_ID],
      ...(routes.archived ? {archivedAtMs: at(2026, 12, 1, 9, 0)} : null),
    };
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/attachments') && url.includes('kind=media')) {
        if (routes.mediaNetworkError) {
          throw new TypeError('Network request failed');
        }
        const status = routes.mediaStatus ?? 200;
        if (status !== 200) {
          return jsonResponse(status, {error: {message: `HTTP ${status}`}});
        }
        return jsonResponse(200, {
          items: [mediaItem('m-1')],
          nextCursor: null,
          total: 1,
          totalCapped: false,
        });
      }
      if (url.includes('/pins')) return jsonResponse(200, {pins: []});
      if (url.includes('/messages')) return jsonResponse(200, {messages: []});
      if (url.includes('/channels')) return jsonResponse(200, {channels: [channel]});
      if (url.includes('/roster')) {
        return jsonResponse(200, {members: [SELF_MEMBER, MEMBER_A]});
      }
      if (url.includes('/read-state')) {
        return jsonResponse(200, {
          read_states: [
            {
              channel_id: CH,
              last_read_seq: 1,
              latest_seq: 1,
              unread_count: 0,
              mention_count: 0,
            },
          ],
        });
      }
      if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
      return jsonResponse(200, {});
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 0}},
    });
    return render(
      <FixedScheme scheme="light">
        <QueryClientProvider client={queryClient}>
          <SessionProvider member={SESSION_MEMBER}>
            <RealtimeProvider>
              <ConversationScreen channelId={CH} title="general" onBack={jest.fn()} />
            </RealtimeProvider>
          </SessionProvider>
        </QueryClientProvider>
      </FixedScheme>,
    );
  }

  it('보관된 대화에서는 ⋮ 시트와 대화 정보 두 곳 모두 「사진 · 동영상」 문이 안 보인다', async () => {
    const archivedChannel = {archivedAtMs: at(2026, 12, 1, 9, 0)};
    expect(canOfferChannelMedia(archivedChannel, true)).toBe(false);

    // 1) ConversationScreen에서 보관된 채널: ⋮ 시트에 문 없음, 정보 페이지 문도 없음
    const first = renderConversation({archived: true});
    await screen.findByTestId('conversation-menu');
    fireEvent.press(screen.getByTestId('conversation-menu'));
    await screen.findByTestId('conversation-menu-sheet');
    expect(screen.queryByTestId('conversation-menu-media')).toBeNull();
    expect(screen.queryByTestId('conversation-info-button')).toBeNull();

    // 2) 보관된 채널 판정을 정보 페이지에 직접 연결해도 문 없음
    first.unmount();
    const offer = canOfferChannelMedia(archivedChannel, true);
    render(
      <FixedScheme scheme="light">
        <ConversationInfoPage
          kind="public"
          title="general"
          directory={DIRECTORY}
          items={[]}
          confirmingLeave={false}
          isPending={() => false}
          error={null}
          leave={{pending: false, error: null}}
          onRun={jest.fn()}
          onConfirmLeave={jest.fn()}
          onCancelLeave={jest.fn()}
          onClose={jest.fn()}
          nowMs={NOW_MS}
          media={offer ? {workspaceId: WS, channelId: CH, onOpen: jest.fn()} : undefined}
        />
      </FixedScheme>,
    );
    expect(screen.queryByTestId('conversation-info-media')).toBeNull();
  });

  it('정상 대화에서는 두 문(⋮ 시트 · 대화 정보) 모두 같은 「사진 · 동영상」 페이지를 연다', async () => {
    renderConversation({mediaStatus: 200});
    await waitFor(() =>
      expect(screen.getByTestId('conversation-info-button')).toBeTruthy(),
    );

    // 문 1: ⋮ 시트 -> 시트 내려간 뒤 페이지 열림 -> ‹ 로 닫힘
    fireEvent.press(screen.getByTestId('conversation-menu'));
    await screen.findByTestId('conversation-menu-sheet');
    fireEvent.press(screen.getByTestId('conversation-menu-media'));
    await waitFor(() =>
      expect(screen.queryByTestId('conversation-menu-sheet')).toBeNull(),
    );
    await screen.findByTestId('channel-media-page');
    fireEvent.press(screen.getByTestId('channel-media-back'));
    await waitFor(() =>
      expect(screen.queryByTestId('channel-media-page')).toBeNull(),
    );

    // 문 2: 대화 정보 -> 「사진 · 동영상」 줄 -> 페이지 열림 -> ‹ 로 정보 페이지 복귀
    fireEvent.press(screen.getByTestId('conversation-info-button'));
    await screen.findByTestId('conversation-info-page');
    await screen.findByTestId('conversation-info-media-row');
    fireEvent.press(screen.getByTestId('conversation-info-media-row'));
    await screen.findByTestId('channel-media-page');
    fireEvent.press(screen.getByTestId('channel-media-back'));
    await waitFor(() =>
      expect(screen.queryByTestId('channel-media-page')).toBeNull(),
    );
    expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
  });

  it.each([404, 405, 501] as const)(
    '서버가 %i를 돌려주면 코어 표면 열쇠가 접히고 두 곳 문이 모두 숨는다',
    async absentStatus => {
      renderConversation({mediaStatus: absentStatus});
      await waitFor(() =>
        expect(screen.getByTestId('conversation-info-button')).toBeTruthy(),
      );

      // 대화 정보를 열어 목록 요청이 404/405/501을 받으면 두 문이 모두 숨는다.
      fireEvent.press(screen.getByTestId('conversation-info-button'));
      await screen.findByTestId('conversation-info-page');
      await waitFor(() =>
        expect(screen.queryByTestId('conversation-info-media')).toBeNull(),
      );
      expect(isChannelMediaSurfaceEnabled(WS)).toBe(false);

      fireEvent.press(screen.getByTestId('conversation-info-back'));
      await waitFor(() =>
        expect(screen.queryByTestId('conversation-info-page')).toBeNull(),
      );

      fireEvent.press(screen.getByTestId('conversation-menu'));
      await screen.findByTestId('conversation-menu-sheet');
      expect(screen.queryByTestId('conversation-menu-media')).toBeNull();
    },
  );

  it.each([
    ['403', {mediaStatus: 403}],
    ['429', {mediaStatus: 429}],
    ['500', {mediaStatus: 500}],
    ['503', {mediaStatus: 503}],
    ['연결 실패', {mediaNetworkError: true}],
  ] as const)(
    '양성 대조: %s 는 표면 열쇠를 끄지 않고 두 곳 문이 그대로 남는다',
    async (_label, route) => {
      renderConversation(route);
      await waitFor(() =>
        expect(screen.getByTestId('conversation-info-button')).toBeTruthy(),
      );

      fireEvent.press(screen.getByTestId('conversation-info-button'));
      await screen.findByTestId('conversation-info-page');
      await waitFor(() =>
        expect(
          (globalThis.fetch as jest.Mock).mock.calls.some(([url]) =>
            String(url).includes('kind=media'),
          ),
        ).toBe(true),
      );
      // 403 · 429 · 5xx · 연결 실패는 문을 숨기지 않는다.
      expect(isChannelMediaSurfaceEnabled(WS)).toBe(true);
      expect(screen.getByTestId('conversation-info-media')).toBeTruthy();

      fireEvent.press(screen.getByTestId('conversation-info-back'));
      await waitFor(() =>
        expect(screen.queryByTestId('conversation-info-page')).toBeNull(),
      );

      fireEvent.press(screen.getByTestId('conversation-menu'));
      await screen.findByTestId('conversation-menu-sheet');
      expect(screen.getByTestId('conversation-menu-media')).toBeTruthy();
    },
  );
});

// ---- 6. AC 12: 일곱 언어 사전 키 완비 ----------------------------------------

describe('AC 12: 새 사전 키가 일곱 언어 사전에 모두 있다', () => {
  const LOCALES = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
  const CATALOG_ROOT = path.resolve(
    __dirname,
    '../../../packages/momo-core/src/i18n/catalogs',
  );
  const NEW_CHAT_KEYS = [
    'chat.menu.media',
    'chat.menu.openMediaHint',
    'chat.info.mediaHint',
  ] as const;
  const NEW_ATTACHMENT_KEYS = [
    'attachments.mediaList.title',
    'attachments.mediaList.back',
    'attachments.mediaList.countShort',
    'attachments.mediaList.countCappedShort',
    'attachments.mediaList.loading',
    'attachments.mediaList.emptyHeadline',
    'attachments.mediaList.emptyDetail',
    'attachments.mediaList.errorHeadline',
    'attachments.mediaList.errorDetail',
    'attachments.mediaList.retry',
    'attachments.mediaList.loadMoreFailed',
    'attachments.mediaList.offlineHeadline',
    'attachments.mediaList.offlineEmptyDetail',
    'attachments.mediaList.offlineKeptDetail',
    'attachments.mediaList.tilePhoto',
    'attachments.mediaList.tileVideo',
    'attachments.mediaList.tileVideoNoDuration',
    'attachments.mediaList.tileUnsupported',
    'attachments.mediaList.unsupportedDetail',
    'attachments.viewer.fractionCaption',
    'attachments.viewer.fractionCaptionCapped',
    'attachments.viewer.fractionCaptionLabel',
    'attachments.viewer.fractionCaptionCappedLabel',
  ] as const;

  it('일곱 언어 모두에 새 chat · attachments 키가 비어 있지 않은 문자열로 들어 있다', () => {
    for (const locale of LOCALES) {
      const chat = JSON.parse(
        fs.readFileSync(path.join(CATALOG_ROOT, locale, 'chat.json'), 'utf8'),
      ) as Record<string, string>;
      for (const key of NEW_CHAT_KEYS) {
        expect([locale, key, typeof chat[key] === 'string' && chat[key].trim().length > 0]).toEqual([
          locale,
          key,
          true,
        ]);
      }

      const attachments = JSON.parse(
        fs.readFileSync(path.join(CATALOG_ROOT, locale, 'attachments.json'), 'utf8'),
      ) as Record<string, string>;
      for (const key of NEW_ATTACHMENT_KEYS) {
        expect([
          locale,
          key,
          typeof attachments[key] === 'string' && attachments[key].trim().length > 0,
        ]).toEqual([locale, key, true]);
      }
    }
  });
});
