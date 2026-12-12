import { contrast } from '@momo/core/design/color';
import { blend } from '@momo/core/design/scrim';
import type {
  Member,
  Message,
  MessageAttachment,
  RosterMember,
} from '@momo/core/lib/api';
import { makeDirectory } from '@momo/core/features/workspace/directory';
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
import { AccessibilityInfo, Linking, Share, StyleSheet } from 'react-native';

import { FixedScheme } from '../src/design/theme';
import { rgbaToHex8, TOUCH_TARGET } from '../src/design/tokens';
import { AttachmentList } from '../src/features/attachments/AttachmentList';
import { resetAttachmentContentForTest } from '../src/features/attachments/content';
import { SAVE_RECEIPT_MS } from '../src/features/attachments/useSaveAttachment';
import {
  MessageRow,
  type MessageRowActions,
} from '../src/features/conversation/MessageRow';

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({
    workspaceId: 'ws',
    member: { id: 'self' },
    signOut: jest.fn(),
  }),
}));

interface FileSystemMock {
  __reset: () => void;
  __state: {
    downloads: Array<{
      url: string;
      destination: { uri: string };
      options: {
        onProgress?: (value: {
          bytesWritten: number;
          totalBytes: number;
        }) => void;
      };
    }>;
    failure: Error | null;
    progress: Array<{ bytesWritten: number; totalBytes: number }>;
  };
}

interface MediaLibraryMock {
  __reset: () => void;
  __state: {
    addPermission: { status: string };
    addAnswer: { status: string; accessPrivileges: string; granted: boolean; canAskAgain: boolean };
    saved: string[];
    saveFailure: Error | null;
  };
  requestPermissionsAsync: jest.Mock;
  saveToLibraryAsync: jest.Mock;
}

const fileSystem = jest.requireMock('expo-file-system') as FileSystemMock;
const mediaLibrary = jest.requireMock('expo-media-library/legacy') as MediaLibraryMock;

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BASE_MS = 1_700_000_000_000;

const SESSION_MEMBER: Member = {
  id: SELF,
  workspaceId: 'ws',
  kind: 'human',
  displayName: '나',
  handle: 'self',
};

function member(over: Partial<RosterMember> & { id: string }): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'human',
    status: 'active',
    displayName: '김모모',
    handle: 'momo',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({ id: SELF, displayName: SESSION_MEMBER.displayName }),
  member({ id: OTHER }),
]);

function attachment(over: Partial<MessageAttachment> = {}): MessageAttachment {
  return {
    id: 'att-1',
    name: '배포-결과.pdf',
    mime: 'application/pdf',
    sizeBytes: 2048,
    ...over,
  };
}

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 10,
    hlcTs: 10,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '첨부를 확인해 주세요.',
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

beforeEach(() => {
  fileSystem.__reset();
  mediaLibrary.__reset();
  // `__reset` 은 상태만 되돌린다 — 목 함수의 호출 기록은 시험 사이로 흐른다(「부르지 않았다」 단정이 앞 시험의 호출에 빨개진다).
  mediaLibrary.requestPermissionsAsync.mockClear();
  mediaLibrary.saveToLibraryAsync.mockClear();
  resetAttachmentContentForTest();
  jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction });
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('첨부는 메시지에서 조용히 사라지지 않는다', () => {
  it('Message.attachments n개를 모두 읽어 카드로 그리고 낭독 라벨에도 남긴다', () => {
    const attachments = [
      attachment(),
      attachment({
        id: 'att-svg',
        name: '도식.svg',
        mime: 'image/svg+xml',
        sizeBytes: 1024,
      }),
    ];
    render(
      <MessageRow
        message={message({ attachments })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions()}
      />,
    );

    expect(screen.getAllByTestId('attachment-item')).toHaveLength(
      attachments.length,
    );
    // SVG는 이미지 MIME이어도 실행 가능한 XML이므로 미리보기 길을 얻지 않는다.
    expect(screen.queryByTestId('attachment-preview')).toBeNull();
    const label = String(
      screen.getByTestId('message-row').props.accessibilityLabel,
    );
    expect(label).toContain('첨부 배포-결과.pdf');
    expect(label).toContain('첨부 도식.svg');
  });

  it('인용 표기와 현재 메시지 첨부가 함께 선다', () => {
    render(
      <MessageRow
        message={message({ attachments: [attachment()] })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        quote={{
          kind: 'ready',
          targetId: 'origin',
          targetSeq: 1,
          authorMemberId: OTHER,
          lines: ['원본 본문'],
          truncated: false,
          quotesAnother: false,
          edited: false,
        }}
        quoteAttachmentCount={2}
        actions={actions()}
      />,
    );

    expect(screen.getByTestId('quote-block')).toBeTruthy();
    expect(screen.getByTestId('quote-attachments').props.children).toBe(
      '첨부 파일 2개',
    );
    expect(screen.getAllByTestId('attachment-item')).toHaveLength(1);
  });
});

describe('미리보기와 내려받기는 상태를 숨기지 않는다', () => {
  it('미리보기는 고정 16:9 프레임에서 loading → ready로 간다', async () => {
    render(
      <AttachmentList
        channelId="ch"
        attachments={[
          attachment({ name: '화면.png', mime: 'image/png', sizeBytes: 4096 }),
        ]}
      />,
    );
    const preview = screen.getByTestId('attachment-preview');
    expect(preview.props.accessibilityValue.text).toBe('loading');
    expect(flatten(preview.props.style).aspectRatio).toBe(16 / 9);
    await waitFor(() => {
      expect(
        screen.getByTestId('attachment-preview').props.accessibilityValue.text,
      ).toBe('ready');
    });
  });

  it('미리보기 실패는 같은 프레임 안에서 말하고 파일 카드를 없애지 않는다', async () => {
    fileSystem.__state.failure = new Error('network');
    render(
      <AttachmentList
        channelId="ch"
        attachments={[
          attachment({ name: '화면.png', mime: 'image/png', sizeBytes: 4096 }),
        ]}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('attachment-preview-failed')).toBeTruthy(),
    );
    expect(screen.getByTestId('attachment-item')).toBeTruthy();
  });

  it('idle → 진행률 → 실패(장면 ④) → 다시 → 받았어요(장면 ③) → 공유 시트를 실측한다', async () => {
    fileSystem.__state.failure = new Error('network');
    fileSystem.__state.progress = [{ bytesWritten: 1, totalBytes: 4 }];
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    const item = screen.getByTestId('attachment-item');
    expect(screen.getByTestId('attachment-download-idle').props.children).toBe('내려받기');
    expect(flatten(item.props.style).minHeight).toBe(TOUCH_TARGET);

    fireEvent.press(item);
    expect(screen.getByTestId('attachment-downloading').props.children).toBe(
      '내려받는 중 25%',
    );
    await waitFor(() =>
      expect(screen.getByTestId('attachment-download-failed')).toBeTruthy(),
    );
    expect(screen.getByTestId('attachment-download-retry')).toBeTruthy();

    fileSystem.__state.failure = null;
    fireEvent.press(screen.getByTestId('attachment-download-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-download-ready')).toBeTruthy(),
    );
    expect(Share.share).not.toHaveBeenCalled();

    fireEvent.press(screen.getByTestId('attachment-card-share'));
    await waitFor(() => expect(Share.share).toHaveBeenCalledTimes(1));
    expect(Share.share).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '배포-결과.pdf',
        url: expect.stringMatching(/^file:/),
      }),
    );
    // #6675: 공유 시트를 닫아도 카드는 「받았어요」 상태를 지킨다.
    await waitFor(() =>
      expect(screen.getByTestId('attachment-download-ready')).toBeTruthy(),
    );
  });
});

describe('첨부 탭과 메시지 롱프레스는 서로의 행동을 훔치지 않는다', () => {
  it('카드 탭은 스레드를 열지 않고, 같은 카드의 롱프레스는 기존 액션시트를 연다', async () => {
    const onOpenThread = jest.fn();
    render(
      <MessageRow
        message={message({ attachments: [attachment()] })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions({ onOpenThread })}
      />,
    );
    const item = screen.getByTestId('attachment-item');
    fireEvent.press(item);
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());
    expect(onOpenThread).not.toHaveBeenCalled();

    fireEvent(screen.getByTestId('message-row'), 'touchStart', {
      nativeEvent: { pageX: 10, pageY: 10 },
    });
    fireEvent(item, 'longPress');
    expect(screen.getByTestId('message-action-sheet')).toBeTruthy();
    // 손을 뗄 때 따라오는 탭은 열기·공유를 시작하지 않는다.
    await act(async () => fireEvent.press(item));
    expect(Share.share).not.toHaveBeenCalled();
  });
});

describe('Buzz 식 첨부 (#3820)', () => {
  const HASH = 'geGngQxZ3pLmK9aVbT2wRq-pQ';

  it('무작위 토큰 같은 이름은 어디에도 찍히지 않고 일반 이름이 된다', async () => {
    render(
      <AttachmentList
        channelId="ch"
        attachments={[
          attachment({ id: 'h1', name: `${HASH}.webp`, mime: 'image/webp', sizeBytes: 9400 }),
          attachment({ id: 'h2', name: `${HASH}.pdf`, mime: 'application/pdf', sizeBytes: 9400 }),
        ]}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId('attachment-item')).toHaveLength(2));
    // 화면에 보이는 글자와 낭독 라벨에 없어야 한다(앱 캐시 파일 경로는 화면이 아니다).
    expect(screen.queryByText(/geGngQ/)).toBeNull();
    for (const item of screen.getAllByTestId('attachment-item')) {
      expect(String(item.props.accessibilityLabel)).not.toContain('geGngQ');
    }
    expect(screen.getByText('PDF 문서')).toBeTruthy();
  });

  it('이미지는 이름·크기 줄 없이 서고, 탭하면 전체 화면 보기가 열린다', async () => {
    render(
      <AttachmentList
        channelId="ch"
        attachments={[
          attachment({ id: 'p1', name: '화면.png', mime: 'image/png', sizeBytes: 4096 }),
        ]}
      />,
    );
    expect(screen.queryByTestId('attachment-meta')).toBeNull();
    expect(screen.queryByText(/4 KB|이미지 ·/)).toBeNull();
    fireEvent.press(screen.getByTestId('attachment-item'));
    expect(screen.getByTestId('attachment-viewer')).toBeTruthy();
    // #4775: the Modal opens immediately; controls arrive after source measurement/hero.
    fireEvent.press(await screen.findByTestId('attachment-viewer-back'));
    expect(screen.queryByTestId('attachment-viewer')).toBeNull();
  });

  function photoGrid(length: number) {
    return <AttachmentList channelId="ch" shape={{mine: true, conversation: 'dm', cornerPosition: 'single',
      shapePosition: 'single', showName: false, avatarSize: 0,
      corners: {topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18}}}
      attachments={Array.from({length}, (_, i) =>
        attachment({id: String(i), name: 'p.png', mime: 'image/png', sizeBytes: 4096}))} />;
  }

  describe.each(['light', 'dark'] as const)('A-2 사진 격자 (%s)', scheme => {
    it.each([
      {length: 6, label: null},
      {length: 7, label: '+1'},
      {length: 8, label: '+2'},
    ])('$length장일 때 여섯째 칸의 남은 장수와 흰 사진 위 대비를 확인해요', async ({length, label}) => {
      render(<FixedScheme scheme={scheme}>{photoGrid(length)}</FixedScheme>);
      const tiles = screen.getAllByTestId('attachment-preview');
      expect(tiles).toHaveLength(6);
      await waitFor(() => expect(screen.getAllByTestId('attachment-preview-image')).toHaveLength(6));
      const grid = within(screen.getByTestId('attachment-image-group'));
      expect(grid.queryAllByText(/.+/)).toHaveLength(label === null ? 0 : 1);
      if (label === null) return;

      const count = within(tiles[5]).getByText(label);
      const ink = StyleSheet.flatten(count.props.style);
      // Text를 감싼 React 컴포넌트를 건너뛰고 바로 뒤에 그려진 덮개를 읽어요.
      let parent = count.parent;
      while (parent && typeof parent.type !== 'string') parent = parent.parent;
      const cover = StyleSheet.flatten(parent?.props.style);
      const rgba = rgbaToHex8(cover.backgroundColor);
      const alpha = parseInt(rgba.slice(7), 16) / 255;
      // blend는 앞 여섯 자리만 읽으므로 글자색의 알파를 놓치지 않게 해요.
      expect(ink.color).toMatch(/^#[0-9a-f]{6}$/i);
      const onWhite = (opacity: number) => {
        const background = blend(rgba.slice(0, 7), '#ffffff', opacity * (cover.opacity ?? 1));
        const text = blend(ink.color, background, ink.opacity ?? 1);
        return contrast(text, background);
      };
      expect(onWhite(alpha)).toBeGreaterThanOrEqual(4.5);
      expect(onWhite(0)).toBeLessThan(4.5);
    });
  });

  it('A-2: 여덟 장 중 여섯째 +2를 열어도 보기에는 여덟 장이 남아요', async () => {
    render(photoGrid(8));
    const items = screen.getAllByTestId('attachment-item');
    expect(items).toHaveLength(6);
    expect(flatten(screen.getByText('+2').props.style).fontSize).toBe(18);
    fireEvent.press(screen.getByText('+2'));
    expect((await screen.findByTestId('attachment-viewer-position')).props.children).toBe('8장 중 6번');
  });

  it('여러 장은 한 묶음 격자이고 누른 장에서 시작한다', async () => {
    render(
      <AttachmentList
        channelId="ch"
        attachments={['a', 'b', 'c'].map(id =>
          attachment({ id, name: `${id}.png`, mime: 'image/png', sizeBytes: 4096 }),
        )}
      />,
    );
    expect(screen.getAllByTestId('attachment-image-group')).toHaveLength(1);
    fireEvent.press(screen.getAllByTestId('attachment-item')[1] as never);
    // #4775: position is in the controls that arrive after the opening hero.
    expect((await screen.findByTestId('attachment-viewer-position')).props.children).toBe('3장 중 2번');
  });
});

// ---- 파일 카드의 받은 뒤 동작 (#5209 · #6675) ------------------------------------------------------------------------------
describe('파일 카드는 받은 뒤 「열기」 · 「공유」 · 「파일에 저장」을 갈라 보인다', () => {
  interface PickMock {
    __files: Set<string>;
    __state: {
      pick: { directory: string; cancel: boolean; failure: Error | null };
      pickCalls: number;
      downloads: unknown[];
    };
    File: new (...parts: unknown[]) => { uri: string };
  }
  const fs = fileSystem as unknown as PickMock;
  const save = () => screen.getByTestId('attachment-card-save');
  const shareBtn = () => screen.getByTestId('attachment-card-share');
  const line = () => screen.queryByTestId('attachment-save-status')?.props.children;
  // 8 MB 를 넘는 래스터 이미지는 인라인 그림이 아니라 파일 카드로 서지만 **사진 갈래**다(보관함이 받는다). 영상(mp4·mov)은 #5208 이후 재생 카드이고
  // ↓ 가 없다 — 영상의 저장은 뷰어 [저장]이다(`attachmentVideoSave.test.tsx`).
  const BIG_PHOTO = attachment({ id: 'b1', name: '큰사진.jpg', mime: 'image/jpeg', sizeBytes: 9 * 1024 * 1024 });
  const SVG = attachment({ id: 's1', name: '로고.svg', mime: 'image/svg+xml', sizeBytes: 1024 });

  async function downloadFirst(): Promise<void> {
    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');
  }

  it('PDF: 받은 뒤 「파일에 저장」은 파일 앱에서 위치를 고르게 하고 첨부 이름으로 복사한다 — 다시 받지 않고 공유 시트도 열리지 않는다', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    await downloadFirst();
    expect(save().props.accessibilityLabel).toBe('배포-결과.pdf 파일에 저장');
    expect(save().props.accessibilityRole).toBe('button');
    fireEvent.press(save());
    await waitFor(() => expect(line()).toBe('파일에 저장했어요'));
    expect(fs.__state.downloads).toHaveLength(1);
    expect(fs.__state.pickCalls).toBe(1);
    // 사람의 폴더에는 캐시 이름(첨부 id 가 앞에 붙는다)이 아니라 사람이 보던 이름으로 선다.
    const target = new fs.File(new fs.File('file:///picked'), '배포-결과.pdf');
    expect(fs.__files.has(target.uri)).toBe(true);
    expect(Share.share).not.toHaveBeenCalled();
    expect(mediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledWith('파일에 저장했어요');
  });

  it('받은 뒤 「공유」는 공유 시트다 — 저장과 서로의 일을 하지 않고 다시 받지 않는다', async () => {
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    await downloadFirst();
    fireEvent.press(shareBtn());
    await waitFor(() => expect(Share.share).toHaveBeenCalledTimes(1));
    expect(fs.__state.downloads).toHaveLength(1);
    expect(fs.__state.pickCalls).toBe(0);
    expect(mediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
  });

  it('폴더 선택 창을 닫으면 실패가 아니다 — 카드는 「받았어요」 상태를 지킨다', async () => {
    fs.__state.pick.cancel = true;
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    await downloadFirst();
    fireEvent.press(save());
    await waitFor(() => expect(fs.__state.pickCalls).toBe(1));
    await act(async () => {});
    expect(line()).toBeUndefined();
    expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();
    expect(screen.getByTestId('attachment-ready-actions')).toBeTruthy();
  });

  it('큰 사진(파일 카드): 받은 뒤 「사진에 저장」은 사진 보관함에 더한다 — 처음 한 번 추가 전용으로 묻고, 파일 앱 창은 열지 않는다', async () => {
    render(<AttachmentList channelId="ch" attachments={[BIG_PHOTO]} />);
    await downloadFirst();
    expect(save().props.accessibilityLabel).toBe('큰사진.jpg 사진에 저장');
    fireEvent.press(save());
    await waitFor(() => expect(line()).toBe('사진에 저장했어요'));
    expect(mediaLibrary.requestPermissionsAsync.mock.calls).toEqual([[true]]);
    expect(mediaLibrary.__state.saved).toEqual([expect.stringMatching(/^file:.*b1-큰사진\.jpg$/)]);
    expect(fs.__state.pickCalls).toBe(0);
    expect(Share.share).not.toHaveBeenCalled();
  });

  it('SVG 는 보관함이 읽지 못한다 — 처음부터 파일 갈래다', async () => {
    render(<AttachmentList channelId="ch" attachments={[SVG]} />);
    await downloadFirst();
    expect(save().props.accessibilityLabel).toBe('로고.svg 파일에 저장');
    fireEvent.press(save());
    await waitFor(() => expect(line()).toBe('파일에 저장했어요'));
    expect(mediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
    expect(mediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('거부: 사진 보관함에 쓰지 않고 「설정 열기」 단추가 서서 남고, 누르면 설정 앱으로 간다', async () => {
    mediaLibrary.__state.addAnswer = { status: 'denied', accessPrivileges: 'none', granted: false, canAskAgain: false };
    const open = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    render(<AttachmentList channelId="ch" attachments={[BIG_PHOTO]} />);
    await downloadFirst();
    fireEvent.press(save());
    await waitFor(() => expect(line()).toBe('사진 접근이 꺼져 있어요'));
    expect(mediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('attachment-save-settings'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('실패: 까닭과 「다시」 단추가 서고, 「다시」를 누르면 저장을 다시 시도한다 — 공유 시트가 열리지 않는다', async () => {
    mediaLibrary.__state.addPermission = { status: 'granted' };
    mediaLibrary.__state.saveFailure = new Error('boom');
    render(<AttachmentList channelId="ch" attachments={[BIG_PHOTO]} />);
    await downloadFirst();
    fireEvent.press(save());
    await waitFor(() => expect(screen.getByTestId('attachment-action-error').props.children).toBe('사진에 저장하지 못했어요'));
    expect(mediaLibrary.saveToLibraryAsync).toHaveBeenCalledTimes(1);
    const retry = screen.getByTestId('attachment-action-retry');
    expect(retry.props.accessibilityRole).toBe('button');

    mediaLibrary.__state.saveFailure = null;
    fireEvent.press(retry);
    await waitFor(() => expect(line()).toBe('사진에 저장했어요'));
    expect(mediaLibrary.saveToLibraryAsync).toHaveBeenCalledTimes(2);
    expect(Share.share).not.toHaveBeenCalled();
  });

  it('단추 위의 롱프레스는 메시지 메뉴를 열고 따라오는 탭은 동작을 시작하지 않는다 (#5273 · #6675)', async () => {
    mediaLibrary.__state.addPermission = { status: 'granted' };
    mediaLibrary.__state.saveFailure = new Error('boom');
    render(
      <MessageRow
        message={message({ attachments: [BIG_PHOTO] })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions()}
      />,
    );
    await downloadFirst();
    fireEvent.press(save());
    await waitFor(() => expect(screen.getByTestId('attachment-action-retry')).toBeTruthy());
    mediaLibrary.__state.saveFailure = null;
    mediaLibrary.saveToLibraryAsync.mockClear();

    const pressable = (testID: string) => screen.UNSAFE_getAllByProps({ testID })[0];
    const saveControl = pressable('attachment-card-save');
    const retryControl = pressable('attachment-action-retry');
    expect(typeof retryControl?.props.onLongPress).toBe('function');
    expect(retryControl?.props.onLongPress).toBe(saveControl?.props.onLongPress);
    expect(retryControl?.props.delayLongPress).toBe(saveControl?.props.delayLongPress);
    expect(retryControl?.props.unstable_pressDelay).toBe(saveControl?.props.unstable_pressDelay);

    fireEvent(screen.getByTestId('message-row'), 'touchStart', {
      nativeEvent: { pageX: 10, pageY: 10 },
    });
    fireEvent(screen.getByTestId('attachment-action-retry'), 'longPress');
    expect(screen.getByTestId('message-action-sheet')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('attachment-action-retry')));
    expect(mediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
  });

  it('저장의 영수증이 걷히면 카드는 「받았어요」(장면 ③)를 지킨다 — 처음 모습으로 돌아가지 않는다', async () => {
    jest.useFakeTimers();
    try {
      render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
      await downloadFirst();
      fireEvent.press(save());
      await waitFor(() => expect(line()).toBe('파일에 저장했어요'));
      act(() => {
        jest.advanceTimersByTime(SAVE_RECEIPT_MS);
      });
      expect(line()).toBeUndefined();
      expect(screen.queryByTestId('attachment-download-idle')).toBeNull();
      expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();
      expect(screen.getByTestId('attachment-ready-actions')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('VoiceOver 는 장면 ③ 의 열기 · 공유 · 파일에 저장을 각각 독립 단추로 읽는다', async () => {
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    await downloadFirst();
    expect(screen.getByTestId('attachment-card-open').props.accessibilityRole).toBe('button');
    expect(screen.getByTestId('attachment-card-open').props.accessibilityLabel).toBe('배포-결과.pdf 열기');
    expect(screen.getByTestId('attachment-card-share').props.accessibilityRole).toBe('button');
    expect(screen.getByTestId('attachment-card-share').props.accessibilityLabel).toBe('배포-결과.pdf 공유');
    expect(save().props.accessibilityRole).toBe('button');
    expect(save().props.accessibilityLabel).toBe('배포-결과.pdf 파일에 저장');
  });

  it('장면 ③ 의 세 단추는 누르는 면이 44 이상이다(높이 38 + 위아래 hitSlop)', async () => {
    render(<AttachmentList channelId="ch" attachments={[attachment()]} />);
    await downloadFirst();
    for (const id of ['attachment-card-open', 'attachment-card-share', 'attachment-card-save'] as const) {
      const node = screen.getByTestId(id);
      const style = flatten(node.props.style);
      const slop = node.props.hitSlop as { top: number; bottom: number };
      expect((style.minHeight as number) + slop.top + slop.bottom).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }
  });
});
