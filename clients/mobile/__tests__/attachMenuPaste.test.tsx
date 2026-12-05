import {
  act,
  cleanup,
  render,
  screen,
} from '@testing-library/react-native';
import React from 'react';
import {Animated, StyleSheet} from 'react-native';

import {FixedScheme} from '../src/design/theme';
import {
  ATTACH_MENU,
  AttachMenu,
  attachMenuFrame,
  type AttachMenuPaste,
  type Rect,
} from '../src/features/attachments/AttachMenu';
import {
  clipboardHasImage,
  CLIPBOARD_ASK_TIMEOUT_MS,
  discardTemporaryFile,
  pastedImageToFile,
} from '../src/features/attachments/clipboardImage';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  clearAllAttachmentDrafts,
  clearSurface,
  dropDraft,
  resetAttachmentDraftsForTest,
  takeSent,
} from '../src/features/attachments/draftStore';
import {installAppClock} from './fixtures/fakeClock';

// 업로드는 끝나지 않는 약속으로 둔다 — 이 시험은 임시 파일의 수명만 본다.
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  createAttachmentUpload: jest.fn(() => new Promise(() => {})),
  completeAttachmentUpload: jest.fn(() => new Promise(() => {})),
}));

const clipboard = jest.requireMock('expo-clipboard') as {
  __paste: {available: boolean; hasImage: boolean; asked: number; pasteButtons: Array<Record<string, unknown>>};
};
const fileSystem = jest.requireMock('expo-file-system') as {
  File: {prototype: {write: (bytes: unknown) => void}};
  __files: Set<string>;
  __reset: () => void;
};

const ANCHOR: Rect = {x: 50, y: 801.5, width: 35, height: 35};
const WINDOW = {width: 402, height: 874};
const NO_INSETS = {top: 0, left: 0, right: 0};
const PNG_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function fakeAnchor() {
  return {
    current: {
      props: {accessibilityLabel: '파일 첨부'},
      measureInWindow: (
        done: (x: number, y: number, w: number, h: number) => void,
      ) => done(ANCHOR.x, ANCHOR.y, ANCHOR.width, ANCHOR.height),
    },
  } as never;
}

function renderMenu(
  paste?: AttachMenuPaste,
  opts: {
    visible?: boolean;
    photos?: React.ComponentProps<typeof AttachMenu>['photos'];
  } = {},
) {
  const onClose = jest.fn();
  const element = (
    next?: AttachMenuPaste,
    visible = opts.visible ?? true,
  ) => (
    <FixedScheme scheme="light">
      <AttachMenu
        visible={visible}
        anchorRef={fakeAnchor()}
        onClose={onClose}
        onPickCamera={jest.fn()}
        onPickPhoto={jest.fn()}
        onPickFile={jest.fn()}
        photos={opts.photos}
        paste={next}
      />
    </FixedScheme>
  );
  const view = render(element(paste));
  return {
    view,
    rerender: (next?: AttachMenuPaste, visible?: boolean) =>
      view.rerender(element(next, visible)),
  };
}

const flat = (testID: string) =>
  StyleSheet.flatten(screen.getByTestId(testID).props.style) as Record<string, unknown>;

beforeEach(() => {
  installAppClock();
  clipboard.__paste.hasImage = false;
  clipboard.__paste.asked = 0;
  clipboard.__paste.pasteButtons.length = 0;
  clipboard.__paste.available = true;
  fileSystem.__reset();
  resetAttachmentDraftsForTest();
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
  resetAttachmentDraftsForTest();
});

describe('첨부 메뉴 붙여넣기 단추 — 있을 때만, 맨 위에 (#6367)', () => {
  it('그림이 없으면(prop 없음 · none) 단추도 칸도 없고 카드 높이는 지금과 같다', () => {
    for (const paste of [undefined, {state: 'none' as const, onPaste: jest.fn()}]) {
      const {view} = renderMenu(paste);
      expect(screen.queryByTestId('attach-menu-paste-slot')).toBeNull();
      expect(screen.queryByTestId('attachment-paste-button')).toBeNull();
      expect(flat('attach-menu').height).toBe(
        attachMenuFrame(ANCHOR, WINDOW, NO_INSETS).height,
      );
      expect(flat('attach-menu').height).toBe(3 * ATTACH_MENU.rowHeight + 24);
      view.unmount();
    }
  });

  it('그림이 있으면 카드가 위로 pasteBlock 만큼 자란다 — 아래 끝(세 줄의 자리)은 그대로다', () => {
    const without = attachMenuFrame(ANCHOR, WINDOW, NO_INSETS);
    const withPaste = attachMenuFrame(ANCHOR, WINDOW, NO_INSETS, ATTACH_MENU.pasteBlock);
    expect(withPaste.height).toBe(without.height + ATTACH_MENU.pasteBlock);
    expect(withPaste.top + withPaste.height).toBe(without.top + without.height);
    expect(withPaste.left).toBe(without.left);
    renderMenu({state: 'image', onPaste: jest.fn()});
    expect(flat('attach-menu').height).toBe(withPaste.height);
  });

  it('단추는 세 줄보다 위(첫 자식)에 서고, 이미지만 받고 PNG 로 건네 달라고 한다', () => {
    renderMenu({state: 'image', onPaste: jest.fn()});
    const slot = screen.getByTestId('attach-menu-paste-slot');
    const rows = slot.parent!;
    // 붙여넣기 칸이 줄 묶음의 첫 자식이다.
    expect(rows.children[0]).toBe(slot);
    expect(
      screen.getAllByTestId('attachment-paste-button', {
        includeHiddenElements: true,
      }),
    ).toHaveLength(1);
    const props = clipboard.__paste.pasteButtons[0]!;
    expect(props.acceptedContentTypes).toEqual(['image']);
    expect(props.imageOptions).toEqual({format: 'png'});
    expect(props.displayMode).toBe('iconAndLabel');
    expect(
      StyleSheet.flatten(props.style as never),
    ).toMatchObject({height: ATTACH_MENU.pasteButtonHeight});
  });

  it('사진 카드 대기 사본(PhotoMorphFrame)에는 붙여넣기 단추를 세우지 않고, 렌더마다 고정 옵션 참조를 재사용한다', () => {
    const photos = {
      ports: {
        getPermission: jest.fn(),
        requestPermission: jest.fn(),
        presentLimitedPicker: jest.fn(),
        loadPage: jest.fn(),
        resolveAssets: jest.fn(),
      },
      room: 20,
      onAttach: jest.fn(),
    } as unknown as React.ComponentProps<typeof AttachMenu>['photos'];
    const paste: AttachMenuPaste = {state: 'image', onPaste: jest.fn()};
    const {rerender} = renderMenu(paste, {photos});
    // 숨은 변신 대기 사본을 포함해도 단추와 칸은 화면의 하나뿐이다.
    expect(
      screen.getAllByTestId('attachment-paste-button', {
        includeHiddenElements: true,
      }),
    ).toHaveLength(1);
    expect(
      screen.getAllByTestId('attach-menu-paste-slot', {
        includeHiddenElements: true,
      }),
    ).toHaveLength(1);
    const first = clipboard.__paste.pasteButtons[0]!;
    rerender({state: 'image', onPaste: jest.fn()}, true);
    const last = clipboard.__paste.pasteButtons[clipboard.__paste.pasteButtons.length - 1]!;
    expect(last.acceptedContentTypes).toBe(first.acceptedContentTypes);
    expect(last.imageOptions).toBe(first.imageOptions);
    expect(last.onPress).toBe(first.onPress);
  });

  it('화면의 단추 누름이 그림 payload 째로 onPaste 에 간다', () => {
    const onPaste = jest.fn();
    renderMenu({state: 'image', onPaste});
    const payload = {type: 'image', data: PNG_URI, size: {width: 1, height: 1}};
    act(() => {
      screen.getByTestId('attachment-paste-button').props.onPress(payload);
    });
    expect(onPaste).toHaveBeenCalledTimes(1);
    expect(onPaste).toHaveBeenCalledWith(payload);
  });

  it('메뉴가 닫히기 시작하면(visible=false) 그 뒤의 onPaste 는 받지 않는다', () => {
    const onPaste = jest.fn();
    const {rerender} = renderMenu({state: 'image', onPaste});
    const button = screen.getByTestId('attachment-paste-button');
    const payload = {type: 'image', data: PNG_URI, size: {width: 1, height: 1}};
    rerender({state: 'image', onPaste}, false);
    expect(screen.getByTestId('attach-menu')).toBeTruthy();
    expect(screen.getByTestId('attach-menu-paste-slot').props.pointerEvents).toBe('none');
    act(() => {
      button.props.onPress(payload);
      screen.getByTestId('attachment-paste-button').props.onPress(payload);
    });
    expect(onPaste).not.toHaveBeenCalled();
  });

  it('묻는 중(asking)에는 움직임을 시작하지 않고, 답이 오면 한 번만 시작한다', () => {
    const spring = jest.spyOn(Animated, 'spring');
    const {rerender} = renderMenu({state: 'asking', onPaste: jest.fn()});
    act(() => {
      jest.advanceTimersByTime(ATTACH_MENU.anchorWaitMs + 50);
    });
    expect(spring).not.toHaveBeenCalled();
    rerender({state: 'none', onPaste: jest.fn()});
    expect(spring).toHaveBeenCalledTimes(1);
  });

  it('스위치(pasteAfterSettle)를 켜면 칸은 처음부터 잡히고 단추는 카드가 다 선 뒤에 그려진다', () => {
    const mutable = ATTACH_MENU as unknown as {pasteAfterSettle: boolean};
    mutable.pasteAfterSettle = true;
    try {
      const finishers: Array<(r: {finished: boolean}) => void> = [];
      jest.spyOn(Animated, 'spring').mockImplementation((() => ({
        start: (cb?: (r: {finished: boolean}) => void) => {
          if (cb) finishers.push(cb);
        },
        stop: () => {},
      })) as never);
      renderMenu({state: 'image', onPaste: jest.fn()});
      expect(screen.getByTestId('attach-menu-paste-slot')).toBeTruthy();
      expect(screen.queryByTestId('attachment-paste-button')).toBeNull();
      act(() => finishers[0]({finished: true}));
      expect(screen.getByTestId('attachment-paste-button')).toBeTruthy();
    } finally {
      mutable.pasteAfterSettle = false;
    }
  });
});

describe('클립보드는 「있는지」만 묻는다', () => {
  it('그림이 있으면 true, 없으면 false 이고 내용 읽기(getImageAsync)는 부르지 않으며, 빨리 답이 오면 타이머를 끈다', async () => {
    const mock = jest.requireMock('expo-clipboard') as Record<string, unknown>;
    expect(mock.getImageAsync).toBeUndefined();
    clipboard.__paste.hasImage = true;
    await expect(clipboardHasImage()).resolves.toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    clipboard.__paste.hasImage = false;
    await expect(clipboardHasImage()).resolves.toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(clipboard.__paste.asked).toBe(2);
  });

  it('붙여넣기 단추를 못 쓰는 기기에서는 묻지도 않고 false 다', async () => {
    clipboard.__paste.available = false;
    clipboard.__paste.hasImage = true;
    await expect(clipboardHasImage()).resolves.toBe(false);
    expect(clipboard.__paste.asked).toBe(0);
  });

  it('답이 늦으면 상한(CLIPBOARD_ASK_TIMEOUT_MS) 뒤 false 로 접는다', async () => {
    const mock = jest.requireMock('expo-clipboard') as {hasImageAsync: () => Promise<boolean>};
    const original = mock.hasImageAsync;
    mock.hasImageAsync = () => new Promise(() => {});
    try {
      const answer = clipboardHasImage();
      await act(async () => {
        jest.advanceTimersByTime(CLIPBOARD_ASK_TIMEOUT_MS);
      });
      await expect(answer).resolves.toBe(false);
    } finally {
      mock.hasImageAsync = original;
    }
  });
});

describe('붙여넣은 그림 → 임시 파일 → 첨부', () => {
  it('PNG data URI 를 캐시 파일로 저장하고 temporary 로 표시한다', () => {
    const file = pastedImageToFile(
      {type: 'image', data: PNG_URI},
      new Date(2026, 11, 6, 14, 5, 3),
    )!;
    expect(file).not.toBeNull();
    expect(file.name).toBe('image-20261206-140503.png');
    expect(file.mime).toBe('image/png');
    expect(file.temporary).toBe(true);
    expect(file.sizeKnown).toBe(true);
    expect(file.sizeBytes).toBeGreaterThan(0);
    expect(file.uri).toMatch(/\/cache\/oort-pasted-/);
    expect(fileSystem.__files.has(file.uri)).toBe(true);
  });

  it('그림이 아니거나 모양이 틀리면 null 이고 파일을 만들지 않는다', () => {
    expect(pastedImageToFile({type: 'text'})).toBeNull();
    expect(pastedImageToFile({type: 'image', data: 'data:text/plain;base64,QQ=='})).toBeNull();
    expect(pastedImageToFile({type: 'image', data: 'data:image/png;base64,'})).toBeNull();
    expect(fileSystem.__files.size).toBe(0);
  });

  it('file.write 가 도중에 실패하면 만들다 만 파일을 지우고 null 을 돌려준다', () => {
    const write = jest
      .spyOn(fileSystem.File.prototype, 'write')
      .mockImplementation(function (this: {uri: string}) {
        // 쓰기 도중 파일이 생긴 뒤 예외가 난 상황을 흉내 낸다.
        fileSystem.__files.add(this.uri);
        throw new Error('disk full');
      });
    try {
      expect(pastedImageToFile({type: 'image', data: PNG_URI})).toBeNull();
      expect(fileSystem.__files.size).toBe(0);
    } finally {
      write.mockRestore();
    }
  });

  it('임시 파일만 지운다 — 사람이 고른 파일은 건드리지 않는다', () => {
    const temp = pastedImageToFile({type: 'image', data: PNG_URI})!;
    discardTemporaryFile({...temp, temporary: undefined});
    expect(fileSystem.__files.has(temp.uri)).toBe(true);
    discardTemporaryFile(temp);
    expect(fileSystem.__files.has(temp.uri)).toBe(false);
  });

  const TARGET = {workspaceId: 'ws-1', channelId: 'channel-1'};

  it('첨부를 빼면(dropDraft) 임시 파일이 지워진다', () => {
    const temp = pastedImageToFile({type: 'image', data: PNG_URI})!;
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(key, TARGET, [temp]);
    expect(fileSystem.__files.has(temp.uri)).toBe(true);
    const {useAttachmentSurface} = require('../src/features/attachments/draftStore');
    const {renderHook} = require('@testing-library/react-native');
    const surface = renderHook(() => useAttachmentSurface(key));
    const localId = surface.result.current.drafts[0].localId as string;
    act(() => dropDraft(key, localId));
    expect(fileSystem.__files.has(temp.uri)).toBe(false);
  });

  it('트레이를 비우면(clearSurface) 임시 파일이 지워지고, 고른 파일의 주소는 남는다', () => {
    const temp = pastedImageToFile({type: 'image', data: PNG_URI})!;
    const pickedUri = 'file:///photos/user-picked.jpg';
    fileSystem.__files.add(pickedUri);
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(key, TARGET, [
      temp,
      {
        uri: pickedUri,
        name: 'user-picked.jpg',
        mime: 'image/jpeg',
        sizeBytes: 4,
        sizeKnown: true,
      },
    ]);
    act(() => clearSurface(key));
    expect(fileSystem.__files.has(temp.uri)).toBe(false);
    expect(fileSystem.__files.has(pickedUri)).toBe(true);
  });

  it('보낸 뒤(takeSent) 임시 파일이 지워지고, 고른 파일은 남는다', () => {
    const temp = pastedImageToFile({type: 'image', data: PNG_URI})!;
    const pickedUri = 'file:///photos/sent-picked.jpg';
    fileSystem.__files.add(pickedUri);
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(key, TARGET, [
      temp,
      {
        uri: pickedUri,
        name: 'sent-picked.jpg',
        mime: 'image/jpeg',
        sizeBytes: 4,
        sizeKnown: true,
      },
    ]);
    act(() => {
      takeSent(key);
    });
    expect(fileSystem.__files.has(temp.uri)).toBe(false);
    expect(fileSystem.__files.has(pickedUri)).toBe(true);
  });

  it('세션 청소(clearAllAttachmentDrafts)에서 임시 파일이 지워지고, 고른 파일은 남는다', () => {
    const temp = pastedImageToFile({type: 'image', data: PNG_URI})!;
    const pickedUri = 'file:///photos/session-picked.jpg';
    fileSystem.__files.add(pickedUri);
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(key, TARGET, [
      temp,
      {
        uri: pickedUri,
        name: 'session-picked.jpg',
        mime: 'image/jpeg',
        sizeBytes: 4,
        sizeKnown: true,
      },
    ]);
    act(() => {
      clearAllAttachmentDrafts();
    });
    expect(fileSystem.__files.has(temp.uri)).toBe(false);
    expect(fileSystem.__files.has(pickedUri)).toBe(true);
  });
});
