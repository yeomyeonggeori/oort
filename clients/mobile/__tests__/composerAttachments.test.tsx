import {stopSendLine} from '../src/features/conversation/sendLine';
import {
  ATTACH_COPY as ATTACH_KEYS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  beginUpload,
  completeUpload as completeDraftUpload,
  draftFor,
  failUpload,
  INLINE_PREVIEW_MAX_BYTES,
  progressUpload,
  uploadIssueKey,
  uploadIssueNextKey,
  verifyUpload,
  type AttachmentDraft,
} from '@momo/core/features/attachments/model';
import * as declareModule from '@momo/core/features/attachments/declareImageSize';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageCopy} from '@momo/core/testkit';
import type {LocalePreferencePort} from '@momo/core/i18n';
import {ApiError} from '@momo/core/lib/api';
import * as api from '@momo/core/lib/api';
import {NetworkError} from '@momo/core/lib/http';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Image, Linking, StyleSheet, View} from 'react-native';

import {
  ATTACHMENT_TRAY_MAX_HEIGHT,
  lightPalette,
  space,
} from '../src/design/tokens';
import {FixedScheme} from '../src/design/theme';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {MENU_CLOSE_WATCHDOG_MS} from '../src/design/motion';
import {ATTACH_MENU} from '../src/features/attachments/AttachMenu';
import {AttachmentTray} from '../src/features/attachments/AttachmentTray';
import {Composer} from '../src/features/conversation/Composer';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  clearAllAttachmentDrafts,
  draftPickedUri,
  dropDraft,
  resetAttachmentDraftsForTest,
  takeSent,
  useAttachmentSurface,
} from '../src/features/attachments/draftStore';
import * as imageSizeModule from '../src/features/attachments/imageSize';
import {measurePickedImage} from '../src/features/attachments/imageSize';
import {
  pickCamera,
  pickDocument,
  pickPhoto,
  type PickedAttachmentFile,
} from '../src/features/attachments/picker';
import {putAttachmentBytes} from '../src/features/attachments/uploadTransport';
import * as uploadTransport from '../src/features/attachments/uploadTransport';
import {SessionProvider, useSession} from '../src/session/useSession';
import {recordDeviceOnline} from '../src/features/connection/deviceOnline';
import {installAppClock} from './fixtures/fakeClock';

// 이 스위트는 가짜 파일 경로(`file:///photos/a.jpg` 등)로 업로드 상태 전이와 가로세로 선언을 격리 시험한다.
// 실제 바이트 정리 · 축소 · 실패 차단은 `imageSanitize.test.ts`와 `imageSanitize.entryPaths.test.tsx`가 목 없이 검증한다.
jest.mock('../src/features/attachments/imageSanitize', () => ({
  sanitizePickedAttachment: jest.fn(async (file: unknown) => ({
    ok: true,
    file,
    declaredSize: null,
    rewritten: false,
  })),
}));

// 문장은 사전에 있고 `ATTACH_COPY`·`uploadIssueKey`는 키다(#6058). 폰은 공급자 밖에서 한국어로 물러나므로 이 시험은 제품과 같은 한국어
// 생성물로 키를 풀어 예전 한국어 문장을 그대로 단정한다.
const ko = createMessageCopy({messageLocale: 'ko-KR', catalog: koCatalog});
const ATTACH_COPY = Object.fromEntries(
  Object.entries(ATTACH_KEYS).map(([name, key]) => [name, ko(key as never)]),
) as Record<keyof typeof ATTACH_KEYS, string>;
const uploadIssueCopy = (issue: Parameters<typeof uploadIssueKey>[0]) =>
  ko(uploadIssueKey(issue));
const uploadIssueNext = (issue: Parameters<typeof uploadIssueNextKey>[0]) => {
  const key = uploadIssueNextKey(issue);
  return key === null ? null : ko(key);
};

const EMPTY = makeDirectory([]);
const TARGET = {workspaceId: 'ws-1', channelId: 'channel-1'};

interface ImagePickerMock {
  __state: {
    result: unknown;
    failure: Error | null;
    permission: {status: string; accessPrivileges?: string};
    cameraPermission: {status: string; granted: boolean; canAskAgain: boolean};
    cameraResult: unknown;
    cameraFailure: Error | null;
  };
  __reset: () => void;
  requestCameraPermissionsAsync: jest.Mock;
  launchCameraAsync: jest.Mock;
  launchImageLibraryAsync: jest.Mock;
}

interface DocumentPickerMock {
  __state: {result: unknown; failure: Error | null};
  __reset: () => void;
}

interface FileSystemMock {
  __files: Set<string>;
  __state: {
    uploads: Array<{
      url: string;
      options: {headers?: Record<string, string>; onProgress?: unknown};
    }>;
    uploadFailure: Error | null;
    uploadStatus: number;
    uploadProgress: Array<{bytesSent: number; totalBytes: number}>;
    sizes: Map<string, number>;
  };
  __reset: () => void;
}

const hapticCalls = (jest.requireMock('expo-haptics') as {__calls: string[]})
  .__calls;
const imagePicker = jest.requireMock('expo-image-picker') as ImagePickerMock;
const documentPicker = jest.requireMock(
  'expo-document-picker',
) as DocumentPickerMock;
const fileSystem = jest.requireMock('expo-file-system') as FileSystemMock;

const createUpload = jest.spyOn(api, 'createAttachmentUpload');
const completeUpload = jest.spyOn(api, 'completeAttachmentUpload');
// 올린 사진·GIF 는 완료 뒤 가로세로를 선언한다(ADR-0151 증보 9, #5469). 이 파일의 사진 흐름이 서버로 진짜 요청을 보내지 않게 늘 가짜로 받고,
// 선언 자체를 보는 시험은 맨 아래 묶음이 이 가짜를 갈아 끼운다.
const declareMedia = jest.spyOn(api, 'setAttachmentMedia');

function completedRow(id: string) {
  return {
    id,
    channelId: TARGET.channelId,
    uploaderMemberId: 'member-1',
    name: 'picked',
    mime: 'application/octet-stream',
    size: 4,
    status: 'complete' as const,
    createdAtMs: 1,
  };
}

function successfulUploads(id: string): void {
  createUpload.mockResolvedValue({
    id: `upload-${id}`,
    status: 'pending',
    uploadUrl: `https://upload.example/${id}`,
  });
  completeUpload.mockResolvedValue(completedRow(id));
}

async function openPicker(kind: 'camera' | 'photo' | 'file'): Promise<void> {
  fireEvent.press(screen.getByTestId('composer-attach'));
  // 열린 직후의 누름은 무시한다(연타 방어) — 사람이 메뉴를 본 뒤의 선택이 되도록 그 시간을 보낸다.
  act(() => {
    jest.advanceTimersByTime(ATTACH_MENU.touchGuardMs);
  });
  fireEvent.press(screen.getByTestId(`attachment-pick-${kind}`));
  if (kind === 'photo') {
    // 「사진」 행은 메뉴를 **사진 카드로 변신**시킨다(#4181). 시스템 사진 창(기존 `pickPhoto`)으로 가는
    // 길은 그 카드의 「전체 사진에서 고르기」다 — 이 시험들이 지키는 그 뒤의 계약은 그대로다.
    fireEvent.press(await screen.findByTestId('photo-pick-from-all'));
  }
}

function renderComposer(onSend = jest.fn()) {
  return {
    onSend,
    ...render(
      <Composer
        recipient="place"
        channelLabel="general"
        directory={EMPTY}
        attachmentTarget={TARGET}
        onSend={onSend}
      />,
    ),
  };
}

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map(flatten));
  }
  return (style ?? {}) as Record<string, unknown>;
}

function draft(
  localId: string,
  over: Partial<AttachmentDraft> = {},
): AttachmentDraft {
  return {
    ...draftFor(localId, {
      name: `${localId}.txt`,
      mime: 'text/plain',
      sizeBytes: 2048,
    }),
    ...over,
  };
}

function renderTray(drafts: AttachmentDraft[]) {
  const node = (next: AttachmentDraft[]) => (
    <FixedScheme scheme="light">
      <AttachmentTray
        drafts={next}
        pickerIssue={null}
        onRemove={jest.fn()}
        onRetry={jest.fn()}
        onClear={jest.fn()}
      />
    </FixedScheme>
  );
  const view = render(node(drafts));
  return {
    ...view,
    rerenderDrafts: (next: AttachmentDraft[]) => view.rerender(node(next)),
  };
}

function renderSignedInComposer(): {
  signOut: () => void;
  switchAccount: () => void;
  endSession: () => void;
} {
  let signOut: (() => void) | null = null;
  function Probe(): null {
    signOut = useSession().signOut;
    return null;
  }
  const client = new QueryClient({
    defaultOptions: {queries: {retry: false, gcTime: 0}},
  });
  const tree = (memberId: string, displayName: string) => (
    <QueryClientProvider client={client}>
      <SessionProvider
        member={
          {
            id: memberId,
            workspaceId: TARGET.workspaceId,
            kind: 'human',
            displayName,
            handle: memberId,
          } as never
        }
      >
        <Probe />
        <Composer
          recipient="place"
          channelLabel="general"
          directory={EMPTY}
          attachmentTarget={TARGET}
          onSend={jest.fn()}
        />
      </SessionProvider>
    </QueryClientProvider>
  );
  const view = render(tree('member-1', '첫 계정'));
  if (signOut === null) throw new Error('signOut을 잡지 못했다');
  return {
    signOut,
    switchAccount: () => view.rerender(tree('member-2', '다음 계정')),
    endSession: view.unmount,
  };
}

beforeEach(() => {
  // 카메라·사진·파일 고르기는 메뉴가 닫힌 뒤(폴백 타이머 `MENU_CLOSE_WATCHDOG_MS + 100` = 600ms)에
  // 뜬다. 실제 시계의 `waitFor` 1000ms 에서 그 타이머가 60% 를 먹는다(옛 시트의 400ms 는 41% 였다) —
  // 가짜 시계에서는 타이머가 가짜 시간으로 돌아 대기가 횟수 예산이 된다(fixtures/fakeClock.ts).
  installAppClock();
  (
    AccessibilityInfo.announceForAccessibility as unknown as jest.Mock
  ).mockClear();
  hapticCalls.length = 0;
  imagePicker.launchImageLibraryAsync.mockClear();
  imagePicker.launchCameraAsync.mockClear();
  imagePicker.requestCameraPermissionsAsync.mockClear();
  imagePicker.__reset();
  documentPicker.__reset();
  fileSystem.__reset();
  resetAttachmentDraftsForTest();
  createUpload.mockReset();
  completeUpload.mockReset();
  declareMedia.mockReset();
  declareMedia.mockResolvedValue({kind: 'image', width: 320, height: 240});
});

afterEach(() => {
  cleanup();
  resetAttachmentDraftsForTest();
  jest.useRealTimers();
});

describe('picker·native upload 단위 배선', () => {
  it('사진과 파일 메타데이터를 코어 초안 입력으로 정규화한다', async () => {
    imagePicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///photos/launch%20day.jpg',
          fileName: null,
          fileSize: 7,
          mimeType: 'image/jpeg',
        },
      ],
    };
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/brief.pdf',
          name: 'brief.pdf',
          size: 9,
          mimeType: 'application/pdf',
        },
      ],
    };

    await expect(pickPhoto()).resolves.toEqual({
      kind: 'picked',
      files: [
        {
          uri: 'file:///photos/launch%20day.jpg',
          name: 'launch day.jpg',
          mime: 'image/jpeg',
          sizeBytes: 7,
          sizeKnown: true,
          uploadSource: 'library',
        },
      ],
    });
    await expect(pickDocument()).resolves.toEqual({
      kind: 'picked',
      files: [
        {
          uri: 'file:///docs/brief.pdf',
          name: 'brief.pdf',
          mime: 'application/pdf',
          sizeBytes: 9,
          sizeKnown: true,
          uploadSource: 'file',
        },
      ],
    });
  });

  describe('pickCamera (#4180)', () => {
    const photo = {
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/ImagePicker/shot.jpg',
          fileName: null,
          fileSize: 12,
          mimeType: 'image/jpeg',
        },
      ],
    };

    it('권한을 먼저 받고 사진만 찍는다 — 동영상 모드는 마이크를 쓰므로 요청하지 않는다', async () => {
      imagePicker.__state.cameraResult = photo;
      await expect(pickCamera()).resolves.toEqual({
        kind: 'picked',
        files: [
          {
            uri: 'file:///cache/ImagePicker/shot.jpg',
            name: 'shot.jpg',
            mime: 'image/jpeg',
            sizeBytes: 12,
            sizeKnown: true,
            uploadSource: 'camera',
          },
        ],
      });
      // 순서: `launchCameraAsync` 는 묻지 않고 거절하므로 요청이 반드시 먼저다.
      expect(imagePicker.requestCameraPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(imagePicker.launchCameraAsync).toHaveBeenCalledTimes(1);
      expect(
        imagePicker.requestCameraPermissionsAsync.mock.invocationCallOrder[0],
      ).toBeLessThan(imagePicker.launchCameraAsync.mock.invocationCallOrder[0]);
      expect(imagePicker.launchCameraAsync.mock.calls[0][0]).toMatchObject({
        mediaTypes: ['images'],
      });
    });

    it('권한 거부는 촬영을 열지 않고 카메라 권한 이슈로 접는다(사진 이슈가 아니다)', async () => {
      imagePicker.__state.cameraPermission = {
        status: 'denied',
        granted: false,
        canAskAgain: false,
      };
      await expect(pickCamera()).resolves.toEqual({
        kind: 'issue',
        issue: 'camera-permission-denied',
      });
      expect(imagePicker.launchCameraAsync).not.toHaveBeenCalled();
    });

    it('카메라가 없는 곳(시뮬레이터)에서는 권한만 묻고 촬영은 열지 않는다 — 열면 네이티브 예외로 앱이 죽는다', async () => {
      const device = jest.requireMock('expo-device') as {
        __state: {isDevice: boolean};
      };
      device.__state.isDevice = false;
      try {
        await expect(pickCamera()).resolves.toEqual({
          kind: 'issue',
          issue: 'camera-unavailable',
        });
        expect(imagePicker.requestCameraPermissionsAsync).toHaveBeenCalledTimes(1);
        expect(imagePicker.launchCameraAsync).not.toHaveBeenCalled();
        // 권한을 거부했다면 그 문장이 먼저다(거부 길은 시뮬레이터에서도 같다).
        imagePicker.__state.cameraPermission = {
          status: 'denied',
          granted: false,
          canAskAgain: false,
        };
        await expect(pickCamera()).resolves.toEqual({
          kind: 'issue',
          issue: 'camera-permission-denied',
        });
      } finally {
        device.__state.isDevice = true;
      }
    });

    it('촬영 취소와 촬영 실패는 서로 다른 이슈다', async () => {
      await expect(pickCamera()).resolves.toEqual({
        kind: 'issue',
        issue: 'selection-cancelled',
      });
      imagePicker.__state.cameraFailure = new Error('camera unavailable');
      await expect(pickCamera()).resolves.toEqual({
        kind: 'issue',
        issue: 'camera-unavailable',
      });
    });
  });

  it('provider와 native 파일 모두 크기를 못 읽은 경우만 unknown으로 보존한다', async () => {
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/provider.bin',
          name: 'provider.bin',
          mimeType: 'application/octet-stream',
        },
      ],
    };

    await expect(pickDocument()).resolves.toEqual({
      kind: 'picked',
      files: [
        {
          uri: 'file:///docs/provider.bin',
          name: 'provider.bin',
          mime: 'application/octet-stream',
          sizeBytes: 0,
          sizeKnown: false,
          uploadSource: 'file',
        },
      ],
    });
  });

  it('capability PUT에는 momo bearer를 싣지 않고 99% 뒤 확인 단계에 맡긴다', async () => {
    const progress: number[] = [];
    const handle = putAttachmentBytes(
      'https://upload.example/file',
      'file:///cache/file.bin',
      'application/octet-stream',
      value => progress.push(value),
    );

    await expect(handle.done).resolves.toEqual({ok: true});
    expect(progress).toEqual([0.5, 0.99]);
    expect(fileSystem.__state.uploads[0].options.headers).toEqual({
      'Content-Type': 'application/octet-stream',
    });
    expect(fileSystem.__state.uploads[0].options.headers).not.toHaveProperty(
      'Authorization',
    );
  });
});

describe('Composer 첨부 렌더·발송', () => {
  it('사진 1장을 골라 트레이→업로드→파일만 발송한다', async () => {
    let resolveCreate:
      | ((
          value: Awaited<ReturnType<typeof api.createAttachmentUpload>>,
        ) => void)
      | undefined;
    createUpload.mockReturnValue(
      new Promise(resolve => {
        resolveCreate = resolve;
      }),
    );
    completeUpload.mockResolvedValue(completedRow('attachment-photo'));
    imagePicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///photos/photo.jpg',
          fileName: 'photo.jpg',
          fileSize: 4,
          mimeType: 'image/jpeg',
        },
      ],
    };
    const {onSend} = renderComposer();

    await openPicker('photo');

    // 사진 칩은 썸네일뿐이라 상태 문장은 낭독 라벨에 산다 (#3820).
    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft').props.accessibilityLabel,
      ).toMatch(new RegExp(ATTACH_COPY.uploading)),
    );
    expect(screen.getByTestId('attachment-draft-thumb')).toBeTruthy();
    await act(async () => {
      resolveCreate?.({
        id: 'upload-attachment-photo',
        status: 'pending',
        uploadUrl: 'https://upload.example/attachment-photo',
      });
    });
    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft').props.accessibilityLabel,
      ).toMatch(new RegExp(ATTACH_COPY.uploaded)),
    );
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain('photo.jpg');
    fireEvent.press(screen.getByTestId('composer-send'));

    expect(onSend).toHaveBeenCalledWith('', {
      attachments: [
        {
          id: 'attachment-photo',
          name: 'photo.jpg',
          mime: 'image/jpeg',
          sizeBytes: 4,
        },
      ],
    });
    expect(screen.queryByTestId('attachment-tray')).toBeNull();
  });

  it('파일 1개를 골라 트레이→업로드→본문과 함께 발송한다', async () => {
    successfulUploads('attachment-file');
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/brief.pdf',
          name: 'brief.pdf',
          size: 8,
          mimeType: 'application/pdf',
        },
      ],
    };
    const {onSend} = renderComposer();

    fireEvent.changeText(screen.getByTestId('composer-input'), '검토 부탁해요');
    await openPicker('file');
    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft').props.accessibilityLabel,
      ).toMatch(new RegExp(ATTACH_COPY.uploaded)),
    );
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '8 B',
    );
    fireEvent.press(screen.getByTestId('composer-send'));

    expect(onSend).toHaveBeenCalledWith('검토 부탁해요', {
      attachments: [
        {
          id: 'attachment-file',
          name: 'brief.pdf',
          mime: 'application/pdf',
          sizeBytes: 8,
        },
      ],
    });
  });

  it('+ 를 누르면 같은 프레임에 햅틱 light 한 번 — 메뉴는 + 원을 잰 자리에서 열린다 (#4180)', () => {
    // 목 `View` 의 `measureInWindow` 는 콜백을 부르지 않는다. Buzz 에서 잰 + 원(중심 67.5, 819)을 건네
    // 컴포저가 **자기 + 단추의 참조**를 메뉴에 넘기는지(측정이 그 단추에서 오는지)를 잰다.
    const measure = jest
      .spyOn(
        View.prototype as unknown as {
          measureInWindow: (cb: (...n: number[]) => void) => void;
        },
        'measureInWindow',
      )
      .mockImplementation(cb => cb(50, 801.5, 35, 35));
    renderComposer();
    expect(hapticCalls).toEqual([]);
    fireEvent.press(screen.getByTestId('composer-attach'));
    // 누르는 핸들러 안에서 동기로 한 번(await·타이머 없음).
    expect(hapticCalls).toEqual(['impact:light']);
    expect(measure).toHaveBeenCalled();
    const card = StyleSheet.flatten(
      screen.getByTestId('attach-menu').props.style,
    ) as {left: number; top: number; height: number};
    expect(card.left).toBe(10);
    expect(card.top + card.height).toBe(830);
    measure.mockRestore();
  });

  describe('복사해 둔 그림 붙여넣기 단추 (#6367)', () => {
    const paste = (
      jest.requireMock('expo-clipboard') as {
        __paste: {hasImage: boolean; asked: number; pasteButtons: Array<Record<string, unknown>>};
      }
    ).__paste;
    const PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

    beforeEach(() => {
      paste.hasImage = false;
      paste.asked = 0;
      paste.pasteButtons.length = 0;
      createUpload.mockReturnValue(new Promise(() => {}));
    });

    const openMenu = async () => {
      await act(async () => {
        fireEvent.press(screen.getByTestId('composer-attach'));
      });
    };

    it('그림이 없으면 메뉴를 열 때 한 번 「있는지」만 묻고 단추는 없다 — 열 때마다 한 번이다', async () => {
      renderComposer();
      expect(paste.asked).toBe(0);
      await openMenu();
      expect(paste.asked).toBe(1);
      expect(screen.queryByTestId('attachment-paste-button')).toBeNull();
      expect(screen.getByTestId('attach-menu')).toBeTruthy();
      // 메뉴를 닫았다가 다시 열면 그때 한 번 더 묻는다(재열기 2회).
      fireEvent.press(
        screen.getByTestId('attach-menu-backdrop', {includeHiddenElements: true}),
      );
      act(() => {
        jest.advanceTimersByTime(MENU_CLOSE_WATCHDOG_MS);
      });
      expect(screen.queryByTestId('attach-menu')).toBeNull();
      expect(paste.asked).toBe(1);
      await openMenu();
      expect(paste.asked).toBe(2);
      expect(screen.queryByTestId('attachment-paste-button')).toBeNull();
      expect(screen.getByTestId('attach-menu')).toBeTruthy();
    });

    it('그림이 있으면 화면에 단추가 하나 서고, 누르면 첨부 1개가 서며 메뉴가 닫힌다 — 보내지는 않는다', async () => {
      paste.hasImage = true;
      const surface = renderHook(() =>
        useAttachmentSurface(attachmentSurfaceKey(TARGET)),
      );
      const {onSend} = renderComposer();
      await openMenu();
      expect(paste.asked).toBe(1);
      expect(
        screen.getAllByTestId('attachment-paste-button', {
          includeHiddenElements: true,
        }),
      ).toHaveLength(1);
      expect(surface.result.current.drafts).toHaveLength(0);
      await act(async () => {
        screen.getByTestId('attachment-paste-button').props.onPress({
          type: 'image',
          data: PNG,
          size: {width: 1, height: 1},
        });
      });
      expect(surface.result.current.drafts).toHaveLength(1);
      expect(surface.result.current.drafts[0].mime).toBe('image/png');
      expect(surface.result.current.pickerIssue).toBeNull();
      expect(onSend).not.toHaveBeenCalled();
      // 닫힘이 끝나면 메뉴가 내려간다.
      act(() => {
        jest.advanceTimersByTime(MENU_CLOSE_WATCHDOG_MS);
      });
      expect(screen.queryByTestId('attach-menu')).toBeNull();
      // 단추를 누른 뒤 클립보드를 다시 묻지 않는다.
      expect(paste.asked).toBe(1);
      expect(imagePicker.launchImageLibraryAsync).not.toHaveBeenCalled();
    });

    it('받은 그림이 깨져 있으면 첨부 없이 실패를 말한다', async () => {
      paste.hasImage = true;
      const surface = renderHook(() =>
        useAttachmentSurface(attachmentSurfaceKey(TARGET)),
      );
      renderComposer();
      await openMenu();
      await act(async () => {
        screen.getByTestId('attachment-paste-button').props.onPress({
          type: 'image',
          data: 'data:image/png;base64,',
        });
      });
      expect(surface.result.current.drafts).toHaveLength(0);
      expect(surface.result.current.pickerIssue).toBe('unavailable');
    });

    it('19개가 채워진 상태에서 2장을 붙여넣으면 20개만 받고, 기존 상한 거절 문장을 한 번 보이며, 넘친 임시 파일은 남지 않는다', async () => {
      const key = attachmentSurfaceKey(TARGET);
      addPickedFiles(
        key,
        TARGET,
        Array.from({length: MAX_ATTACHMENTS_PER_MESSAGE - 1}, (_, index) => ({
          uri: `file:///docs/${index}.txt`,
          name: `${index}.txt`,
          mime: 'text/plain',
          sizeBytes: 1,
          sizeKnown: true,
        })),
      );
      paste.hasImage = true;
      const surface = renderHook(() => useAttachmentSurface(key));
      renderComposer();
      await openMenu();
      const pasteButton = screen.getByTestId('attachment-paste-button');
      const payload = {type: 'image', data: PNG, size: {width: 1, height: 1}};
      expect(() => {
        act(() => {
          pasteButton.props.onPress(payload);
          pasteButton.props.onPress(payload);
        });
      }).not.toThrow();
      expect(surface.result.current.drafts).toHaveLength(
        MAX_ATTACHMENTS_PER_MESSAGE,
      );
      const notices = screen.getAllByTestId('attachment-rejected');
      expect(notices).toHaveLength(1);
      expect(
        screen.getByText(
          ko('attachments.tray.overflow', {
            count: 1,
            max: MAX_ATTACHMENTS_PER_MESSAGE,
          }),
        ),
      ).toBeTruthy();
      // 20번째로 들어간 1장의 임시 파일만 존재하고, 넘친 2번째 그림의 임시 파일은 남지 않는다.
      const admittedUri = draftPickedUri(
        surface.result.current.drafts[MAX_ATTACHMENTS_PER_MESSAGE - 1].localId,
      );
      expect(admittedUri).toBeDefined();
      expect([...fileSystem.__files]).toEqual([admittedUri]);
      // 20번째 첨부를 빼면 남은 임시 파일은 0개다.
      act(() => {
        dropDraft(
          key,
          surface.result.current.drafts[MAX_ATTACHMENTS_PER_MESSAGE - 1].localId,
        );
      });
      expect(fileSystem.__files.size).toBe(0);
    });

    it('메뉴가 닫히는 동안 두 번째 onPaste 가 와도 첨부 수가 변하지 않는다', async () => {
      const key = attachmentSurfaceKey(TARGET);
      paste.hasImage = true;
      const surface = renderHook(() => useAttachmentSurface(key));
      renderComposer();
      await openMenu();
      const pasteButton = screen.getByTestId('attachment-paste-button');
      const payload = {type: 'image', data: PNG, size: {width: 1, height: 1}};
      await act(async () => {
        pasteButton.props.onPress(payload);
      });
      expect(surface.result.current.drafts).toHaveLength(1);
      // 닫힘 애니메이션 중이라 메뉴가 아직 화면에 서 있다.
      expect(screen.getByTestId('attach-menu')).toBeTruthy();
      await act(async () => {
        screen.getByTestId('attachment-paste-button').props.onPress(payload);
      });
      expect(surface.result.current.drafts).toHaveLength(1);
      expect(screen.queryByTestId('attachment-rejected')).toBeNull();
      expect(fileSystem.__files.size).toBe(1);
    });
  });

  it('첨부 상한에 닿으면 + 가 막히고 이유는 해요체로 말한다 — 메뉴도 햅틱도 없다 (#4180)', () => {
    createUpload.mockReturnValue(new Promise(() => {}));
    addPickedFiles(
      attachmentSurfaceKey(TARGET),
      TARGET,
      Array.from({length: MAX_ATTACHMENTS_PER_MESSAGE}, (_, index) => ({
        uri: `file:///docs/${index}.txt`,
        name: `${index}.txt`,
        mime: 'text/plain',
        sizeBytes: 1,
        sizeKnown: true,
      })),
    );
    renderComposer();
    const attach = screen.getByTestId('composer-attach');
    expect(attach.props.accessibilityState).toEqual({disabled: true});
    expect(attach.props.accessibilityHint).toBe(
      `첨부는 ${MAX_ATTACHMENTS_PER_MESSAGE}개까지 고를 수 있어요`,
    );
    fireEvent.press(attach);
    expect(hapticCalls).toEqual([]);
    expect(screen.queryByTestId('attach-menu')).toBeNull();
  });

  it('비활성(+ 가 막힌 오프라인·상한)이면 햅틱도 메뉴도 없다 (#4180)', () => {
    render(
      <Composer
        recipient="place"
        channelLabel="general"
        directory={EMPTY}
        attachmentTarget={TARGET}
        onSend={jest.fn()}
        offline
      />,
    );
    fireEvent.press(screen.getByTestId('composer-attach'));
    expect(hapticCalls).toEqual([]);
    expect(screen.queryByTestId('attach-menu')).toBeNull();
  });

  it('카메라로 찍은 사진 1장을 트레이→업로드→파일만 발송한다 (#4180)', async () => {
    successfulUploads('attachment-camera');
    imagePicker.__state.cameraResult = {
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/ImagePicker/shot.jpg',
          fileName: 'shot.jpg',
          fileSize: 6,
          mimeType: 'image/jpeg',
        },
      ],
    };
    const {onSend} = renderComposer();

    await openPicker('camera');

    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft').props.accessibilityLabel,
      ).toMatch(new RegExp(ATTACH_COPY.uploaded)),
    );
    expect(imagePicker.launchImageLibraryAsync).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledWith('', {
      attachments: [
        {
          id: 'attachment-camera',
          name: 'shot.jpg',
          mime: 'image/jpeg',
          sizeBytes: 6,
        },
      ],
    });
  });

  it('카메라 권한 거부를 카메라라고 말하는 코어 문장과 설정 이동 행동으로 잇는다 (#4180)', async () => {
    imagePicker.__state.cameraPermission = {
      status: 'denied',
      granted: false,
      canAskAgain: false,
    };
    const openSettings = jest
      .spyOn(Linking, 'openSettings')
      .mockResolvedValue(undefined);
    renderComposer();
    await openPicker('camera');

    await waitFor(() =>
      expect(
        screen.getByText(uploadIssueCopy('camera-permission-denied')),
      ).toBeTruthy(),
    );
    // 사진 이슈의 문장이 아니다 — 설정의 「카메라」와 「사진」은 다른 행이다.
    expect(screen.queryByText(uploadIssueCopy('permission-denied'))).toBeNull();
    expect(
      screen.getByTestId('attachment-picker-issue-camera-permission-denied'),
    ).toBeTruthy();
    expect(imagePicker.launchCameraAsync).not.toHaveBeenCalled();
    expect(createUpload).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('attachment-open-settings'));
    expect(openSettings).toHaveBeenCalledTimes(1);
    openSettings.mockRestore();
  });

  it('카메라가 열리지 못하면 「업로드 실패」가 아니라 카메라가 안 열렸다고 말한다 (#4180)', async () => {
    // 올린 것이 없는데 「업로드 실패」라고 하면 화면이 사실과 다른 말을 한다(design-review 2차 M2).
    // 시뮬레이터는 허용 뒤에도 카메라가 없어 늘 이 길이다.
    imagePicker.__state.cameraFailure = new Error('camera unavailable');
    renderComposer();
    openPicker('camera');

    await waitFor(() =>
      expect(
        screen.getByText(uploadIssueCopy('camera-unavailable')),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(uploadIssueCopy('unavailable'))).toBeNull();
    expect(
      screen.getByTestId('attachment-picker-issue-camera-unavailable'),
    ).toBeTruthy();
    expect(createUpload).not.toHaveBeenCalled();
  });

  it('선택 취소를 코어의 인라인 문장으로 남긴다', async () => {
    renderComposer();
    await openPicker('file');

    await waitFor(() =>
      expect(
        screen.getByText(uploadIssueCopy('selection-cancelled')),
      ).toBeTruthy(),
    );
    expect(createUpload).not.toHaveBeenCalled();
  });

  it('사진 권한 거부를 코어 문장과 설정 이동 행동으로 잇는다', async () => {
    imagePicker.__state.failure = new Error('permission denied');
    imagePicker.__state.permission = {
      status: 'denied',
      accessPrivileges: 'none',
    };
    const openSettings = jest
      .spyOn(Linking, 'openSettings')
      .mockResolvedValue(undefined);
    renderComposer();
    await openPicker('photo');

    await waitFor(() =>
      expect(
        screen.getByText(uploadIssueCopy('permission-denied')),
      ).toBeTruthy(),
    );
    const next = uploadIssueNext('permission-denied');
    expect(next).not.toBeNull();
    fireEvent.press(screen.getByText(next as string));
    expect(openSettings).toHaveBeenCalledTimes(1);
    openSettings.mockRestore();
  });

  it('100MB 초과를 업로드 전에 코어 문장으로 막는다', async () => {
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/too-large.zip',
          name: 'too-large.zip',
          size: MAX_ATTACHMENT_BYTES + 1,
          mimeType: 'application/zip',
        },
      ],
    };
    renderComposer();
    await openPicker('file');

    await waitFor(() =>
      expect(
        screen.getByText(new RegExp(uploadIssueCopy('too-large'))),
      ).toBeTruthy(),
    );
    expect(createUpload).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('composer-send').props.accessibilityState,
    ).toEqual({disabled: true});
  });

  it('소비·만료된 업로드 URL(404)은 새 세션으로 재시도하고 옛 URL을 다시 쓰지 않는다 (#2615)', async () => {
    // 서버의 업로드 URL은 1회용이고 만료된다(#2615). 옛 URL로 다시 PUT하면 영원히
    // 404이므로 재시도는 세션부터 새로 연다.
    createUpload
      .mockResolvedValueOnce({
        id: 'upload-spent',
        status: 'pending',
        uploadUrl: 'https://upload.example/spent',
      })
      .mockResolvedValueOnce({
        id: 'upload-fresh',
        status: 'pending',
        uploadUrl: 'https://upload.example/fresh',
      });
    completeUpload.mockResolvedValue(completedRow('attachment-fresh'));
    fileSystem.__state.uploadStatus = 404;
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/brief.pdf',
          name: 'brief.pdf',
          size: 8,
          mimeType: 'application/pdf',
        },
      ],
    };
    renderComposer();
    await openPicker('file');

    await waitFor(() =>
      expect(screen.getByTestId('attachment-draft-retry')).toBeTruthy(),
    );
    expect(completeUpload).not.toHaveBeenCalled();

    fileSystem.__state.uploadStatus = 200;
    fireEvent.press(screen.getByTestId('attachment-draft-retry'));
    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft').props.accessibilityLabel,
      ).toMatch(new RegExp(ATTACH_COPY.uploaded)),
    );
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '8 B',
    );

    expect(createUpload).toHaveBeenCalledTimes(2);
    expect(fileSystem.__state.uploads.map(upload => upload.url)).toEqual([
      'https://upload.example/spent',
      'https://upload.example/fresh',
    ]);
    expect(completeUpload.mock.calls).toEqual([
      [TARGET.workspaceId, TARGET.channelId, 'upload-fresh'],
    ]);
  });

  it('보관소 미연결을 토스트 없이 트레이 안 코어 문장으로 남긴다 - 서버가 이름(error.code)을 붙여 거절한 503만이다', async () => {
    // #5222: 코드 없는 503 은 길 위의 장비가 낸 것일 수 있다(아래 장면). 우리 서버가 코드를 붙여 직접 낸 503 만 보관소 미연결이다.
    createUpload.mockRejectedValue(new ApiError(503, 'archive unavailable', 'drive_error'));
    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///docs/brief.pdf',
          name: 'brief.pdf',
          size: 8,
          mimeType: 'application/pdf',
        },
      ],
    };
    renderComposer();
    await openPicker('file');

    await waitFor(() =>
      expect(
        screen.getByText(new RegExp(uploadIssueCopy('no-archive'))),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId('attachment-tray')).toBeTruthy();
    expect(
      screen.getByTestId('composer-send').props.accessibilityState,
    ).toEqual({disabled: true});
  });

  // ---- 올리기 실패는 상태 코드가 아니라 분류로 말한다 (#5222, #5201 S-D) -----------------------------------------------------
  describe('올리기 실패의 분류', () => {
    const pickBrief = () => {
      documentPicker.__state.result = {
        canceled: false,
        assets: [
          {uri: 'file:///docs/brief.pdf', name: 'brief.pdf', size: 8, mimeType: 'application/pdf'},
        ],
      };
    };
    const statusLine = () => screen.getByTestId('attachment-draft-status');
    const retryButton = () => screen.queryByTestId('attachment-draft-retry');
    afterEach(() => recordDeviceOnline(null));

    it.each([
      ['코드 없는 503', new ApiError(503, 'unavailable')],
      ['502', new ApiError(502, 'bad gateway')],
      ['504', new ApiError(504, 'gateway timeout')],
    ])('%s 은 보관소 이야기가 아니라 「서버가 응답하지 않아」다 - 관리자를 부르지 않고 다시 올리기가 선다', async (_name, failure) => {
      createUpload.mockRejectedValue(failure);
      pickBrief();
      renderComposer();
      await openPicker('file');
      await waitFor(() => expect(statusLine()).toHaveTextContent('서버가 응답하지 않아 올리지 못했어요', {exact: false}));
      expect(statusLine()).not.toHaveTextContent('보관소', {exact: false});
      expect(statusLine()).not.toHaveTextContent('관리자', {exact: false});
      expect(statusLine()).not.toHaveTextContent('503', {exact: false});
      expect(retryButton()).toBeTruthy();
    });

    it('응답이 없는 실패는 기기가 꺼져 있을 때 「오프라인이라」, 아니면 「서버가 응답하지 않아」다', async () => {
      recordDeviceOnline(false);
      createUpload.mockRejectedValue(new NetworkError('unreachable', 15_000));
      pickBrief();
      renderComposer();
      await openPicker('file');
      await waitFor(() => expect(statusLine()).toHaveTextContent('오프라인이라 올리지 못했어요', {exact: false}));
      expect(retryButton()).toBeTruthy();
    });

    it('기기 온라인을 모르면(null) 오프라인이라 말하지 않는다', async () => {
      recordDeviceOnline(null);
      createUpload.mockRejectedValue(new NetworkError('timeout', 15_000));
      pickBrief();
      renderComposer();
      await openPicker('file');
      await waitFor(() => expect(statusLine()).toHaveTextContent('서버가 응답하지 않아 올리지 못했어요', {exact: false}));
    });

    it('바이트를 올리는 쪽(capability 주소)의 503도 같은 분류다 - 칩에 상태 코드가 없다', async () => {
      successfulUploads('byte-503');
      fileSystem.__state.uploadStatus = 503;
      pickBrief();
      renderComposer();
      await openPicker('file');
      await waitFor(() => expect(statusLine()).toHaveTextContent('서버가 응답하지 않아 올리지 못했어요', {exact: false}));
      expect(statusLine()).not.toHaveTextContent('503', {exact: false});
    });

    it('서버가 직접 거절한 상태(413 너무 큼)는 분류로 접지 않고 기존 문장이다', async () => {
      createUpload.mockRejectedValue(new ApiError(413, 'too large'));
      pickBrief();
      renderComposer();
      await openPicker('file');
      await waitFor(() => expect(statusLine()).toHaveTextContent(uploadIssueCopy('too-large'), {exact: false}));
      expect(statusLine()).not.toHaveTextContent('응답하지 않아', {exact: false});
    });
  });
});

describe('검수 수리 회귀 (design-review High-1·High-2)', () => {
  it('picker 제시는 메뉴가 사라진 뒤다 — 닫는 같은 틱에 제시하지 않는다', async () => {
    // High-1: 닫히는 Modal과 같은 틱의 제시는 iOS가 거절할 수 있고, 그 거절은
    // 「업로드 실패」 오탐으로 접힌다. 제시는 onDismiss 또는 폴백 타이머 뒤다.
    renderComposer();
    await openPicker('photo');
    const launch = imagePicker.launchImageLibraryAsync;
    expect(launch).not.toHaveBeenCalled();
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
  });

  it.each(['camera', 'photo', 'file'] as const)(
    '%s: 접히는 동안(Modal 이 아직 서 있는 동안)에는 제시하지 않고 onDismiss 가 와야 한 번 제시한다',
    async kind => {
      // 폴백 타이머(600ms)보다 먼저 온 iOS `onDismiss` 가 1차 신호다. 그 전에는 어떤 picker 도 뜨지
      // 않고, 신호가 오면 한 번만 뜨며, 뒤늦게 도착하는 폴백 타이머가 두 번째를 만들지 않는다.
      const launcher = {
        camera: imagePicker.launchCameraAsync,
        photo: imagePicker.launchImageLibraryAsync,
        file: documentPicker as unknown as {getDocumentAsync: jest.Mock},
      };
      const calls = () =>
        kind === 'file'
          ? launcher.file.getDocumentAsync.mock.calls.length
          : launcher[kind].mock.calls.length;
      if (kind === 'file') launcher.file.getDocumentAsync.mockClear();
      renderComposer();
      await openPicker(kind);
      // 닫는 요청은 갔지만 Modal 은 아직 서 있다.
      const modal = screen.getByTestId('attach-menu-modal');
      expect(modal).toBeTruthy();
      expect(calls()).toBe(0);
      await act(async () => {
        modal.props.onDismiss();
      });
      await waitFor(() => expect(calls()).toBe(1));
      // 폴백 타이머가 지나도 두 번째 제시는 없다.
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(calls()).toBe(1);
    },
  );

  it('첨부 상태 전이를 announceForAccessibility로 말한다 (iOS 낭독)', async () => {
    // High-2: accessibilityLiveRegion은 Android 전용이다. 폰의 전달 관례대로
    // announce를 쓰고, 문장은 코어 draftAnnouncement가 만든다(바뀐 것만).
    successfulUploads('announce');
    imagePicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: 'file:///photos/notes.jpg',
          fileName: 'notes.jpg',
          fileSize: 4,
          mimeType: 'image/jpeg',
        },
      ],
    };
    renderComposer();
    await openPicker('photo');
    const announce =
      AccessibilityInfo.announceForAccessibility as unknown as jest.Mock;
    await waitFor(() =>
      expect(
        announce.mock.calls.some(([sentence]) =>
          String(sentence).includes('notes.jpg'),
        ),
      ).toBe(true),
    );
  });

  it('권한 거부 사유도 낭독된다 — 문장과 다음 행동을 함께', async () => {
    imagePicker.__state.failure = new Error('permission denied');
    imagePicker.__state.permission = {
      status: 'denied',
      accessPrivileges: 'none',
    };
    renderComposer();
    await openPicker('photo');
    const announce =
      AccessibilityInfo.announceForAccessibility as unknown as jest.Mock;
    await waitFor(() =>
      expect(
        announce.mock.calls.some(([sentence]) =>
          String(sentence).includes(uploadIssueCopy('permission-denied')),
        ),
      ).toBe(true),
    );
  });
});

describe('#1703 M-2 후속 폴리시', () => {
  it('진행 트랙 자리를 전 상태 예약하고 첫 측정 전에는 indeterminate로 말한다', () => {
    const ready = draft('slot');
    const view = renderTray([ready]);
    expect(
      flatten(screen.getByTestId('attachment-draft-progress-slot').props.style)
        .height,
    ).toBe(space.xs);
    expect(screen.queryByTestId('attachment-draft-progress')).toBeNull();

    const uploading = beginUpload([ready], ready.localId)[0];
    view.rerenderDrafts([uploading]);
    expect(
      screen.getByTestId('attachment-draft-progress').props.accessibilityValue,
    ).toEqual({
      text: ATTACH_COPY.uploading,
    });
    expect(
      flatten(
        screen.getByTestId('attachment-draft-progress-indeterminate').props
          .style,
      ).alignSelf,
    ).toBe('center');
    expect(screen.queryByTestId('attachment-draft-progress-fill')).toBeNull();

    const measured = progressUpload([uploading], ready.localId, 0.34)[0];
    view.rerenderDrafts([measured]);
    expect(
      flatten(screen.getByTestId('attachment-draft-progress-fill').props.style)
        .width,
    ).toBe('34%');
    expect(
      screen.getByTestId('attachment-draft-progress').props.accessibilityValue,
    ).toEqual({
      min: 0,
      max: 100,
      now: 34,
    });
    expect(
      screen.queryByTestId('attachment-draft-progress-indeterminate'),
    ).toBeNull();

    const verifying = verifyUpload([measured], ready.localId)[0];
    const settled = [
      verifying,
      completeDraftUpload([verifying], ready.localId, 'att-slot')[0],
      failUpload([ready], ready.localId, 'unavailable')[0],
    ];
    for (const nonUploading of settled) {
      view.rerenderDrafts([nonUploading]);
      expect(
        flatten(
          screen.getByTestId('attachment-draft-progress-slot').props.style,
        ).height,
      ).toBe(space.xs);
      expect(screen.queryByTestId('attachment-draft-progress')).toBeNull();
    }
  });

  it('발치 경고색은 failed 존재가 아니라 웹과 같은 sendBlockReason을 따른다', () => {
    const queued = draft('queued');
    const failed = failUpload([draft('failed')], 'failed', 'unavailable')[0];
    const view = renderTray([queued, failed]);
    expect(
      flatten(screen.getByTestId('attachment-blocked').props.style).color,
    ).toBe(lightPalette.textMuted);

    view.rerenderDrafts([failed]);
    expect(
      flatten(screen.getByTestId('attachment-blocked').props.style).color,
    ).toBe(lightPalette.warn);
  });

  it('크기를 읽지 못한 파일은 0 B라고 측정한 척하지 않는다', () => {
    renderTray([draft('unknown-size', {sizeBytes: 0, sizeKnown: false})]);
    const status = String(
      screen.getByTestId('attachment-draft-status').props.children,
    );
    expect(status).toBe(ATTACH_COPY.queued);
    expect(status).not.toContain('0 B');
  });

  it('올리는 중인 파일 칩은 이름 · 크기 · 진행 막대만 보이고, 진행률은 낭독에 남으며, 끝나면 막대가 사라지고 높이 변화 0 (#6678)', () => {
    const ready = draft('q5', {
      name: '보고서.pdf',
      mime: 'application/pdf',
      sizeBytes: 2048,
      sizeKnown: true,
    });
    const uploading = beginUpload([ready], ready.localId)[0];
    const view = renderTray([uploading]);

    // 첫 측정 전: 보이는 글은 크기만, 진행 막대 indeterminate + 낭독 이름 유지
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '2 KB',
    );
    expect(
      String(screen.getByTestId('attachment-draft-status').props.children),
    ).not.toContain(ATTACH_COPY.uploading);
    expect(
      String(screen.getByTestId('attachment-draft-status').props.children),
    ).not.toContain('%');
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain(ATTACH_COPY.uploading);
    expect(
      screen.getByTestId('attachment-draft-progress').props.accessibilityLabel,
    ).toBe('보고서.pdf 업로드 중');
    const uploadingChipStyle = flatten(
      screen.getByTestId('attachment-draft').props.style,
    );
    const uploadingSlotStyle = flatten(
      screen.getByTestId('attachment-draft-progress-slot').props.style,
    );
    expect(uploadingSlotStyle.position).toBe('absolute');

    // 측정 후: 보이는 글은 여전히 크기만(진행률 글 0), 낭독 이름과 progressbar 값에 42% 유지
    const measured = progressUpload([uploading], ready.localId, 0.42)[0];
    view.rerenderDrafts([measured]);
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '2 KB',
    );
    expect(
      String(screen.getByTestId('attachment-draft-status').props.children),
    ).not.toContain(ATTACH_COPY.uploading);
    expect(
      String(screen.getByTestId('attachment-draft-status').props.children),
    ).not.toContain('42%');
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain('42%');
    expect(
      screen.getByTestId('attachment-draft-status').props.accessibilityLabel,
    ).toContain('42%');
    expect(
      screen.getByTestId('attachment-draft-progress').props.accessibilityValue,
    ).toEqual({min: 0, max: 100, now: 42});

    // 완료: 막대 사라짐, 보이는 글은 크기만 그대로, 칩 최소 높이와 절대 배치 슬롯 유지(높이 변화 0)
    const done = completeDraftUpload([measured], ready.localId, 'att-q5')[0];
    view.rerenderDrafts([done]);
    expect(screen.queryByTestId('attachment-draft-progress')).toBeNull();
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '2 KB',
    );
    expect(
      screen.getByTestId('attachment-draft-status').props.accessibilityLabel,
    ).toContain(ATTACH_COPY.uploaded);
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain(ATTACH_COPY.uploaded);
    expect(
      flatten(screen.getByTestId('attachment-draft').props.style).minHeight,
    ).toBe(uploadingChipStyle.minHeight);
    expect(
      flatten(screen.getByTestId('attachment-draft-progress-slot').props.style),
    ).toEqual(uploadingSlotStyle);

    // 실패: 실패 문장과 「다시 시도」 단추가 그대로 선다
    const failed = failUpload([ready], ready.localId, 'unavailable')[0];
    view.rerenderDrafts([failed]);
    expect(
      String(screen.getByTestId('attachment-draft-status').props.children),
    ).toContain(uploadIssueCopy('unavailable'));
    expect(screen.getByTestId('attachment-draft-retry')).toBeTruthy();

    // 크기 미측정 + 업로드 중: 0 B도 진행률 글도 보이지 않고 낭독에만 남는다
    const unknownUploading = progressUpload(
      beginUpload(
        [draft('q5-unk', {sizeBytes: 0, sizeKnown: false})],
        'q5-unk',
      ),
      'q5-unk',
      0.5,
    )[0];
    view.rerenderDrafts([unknownUploading]);
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '',
    );
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain(ATTACH_COPY.uploading);
    expect(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    ).toContain('50%');

    // 대기 중 · 확인 중은 진행 막대 없이 상태 문장을 그대로 보인다
    const verifying = {
      ...verifyUpload([measured], ready.localId)[0],
      localId: 'q5-verifying',
    };
    view.rerenderDrafts([ready, verifying]);
    expect(screen.queryByTestId('attachment-draft-progress')).toBeNull();
    const statuses = screen.getAllByTestId('attachment-draft-status');
    expect(String(statuses[0].props.children)).toContain(ATTACH_COPY.queued);
    expect(String(statuses[1].props.children)).toContain(ATTACH_COPY.verifying);
  });

  it('영어 기기의 올리는 중 파일 칩에는 한글 0, 보이는 진행률 글 0, 낭독 이름 유지 (#6678)', async () => {
    const enPort: LocalePreferencePort = {
      readPreference: () => 'system',
      writePreference: () => {},
      readDevice: () => ({languages: ['en-US'], timeZone: 'UTC'}),
    };
    const uploading = progressUpload(
      beginUpload(
        [
          draft('q5-en', {
            name: 'report.pdf',
            mime: 'application/pdf',
            sizeBytes: 2048,
            sizeKnown: true,
          }),
        ],
        'q5-en',
      ),
      'q5-en',
      0.65,
    )[0];
    render(
      <MobileLocaleProvider
        createController={() => createMobileLocaleController({port: enPort})}>
        <FixedScheme scheme="light">
          <AttachmentTray
            drafts={[uploading]}
            pickerIssue={null}
            onRemove={jest.fn()}
            onRetry={jest.fn()}
            onClear={jest.fn()}
          />
        </FixedScheme>
      </MobileLocaleProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId('attachment-draft-progress').props
          .accessibilityLabel,
      ).toBe('Uploading report.pdf'),
    );
    expect(screen.getByTestId('attachment-draft-status').props.children).toBe(
      '2 KB',
    );
    const chipLabel = String(
      screen.getByTestId('attachment-draft').props.accessibilityLabel,
    );
    expect(chipLabel).toContain('Uploading');
    expect(chipLabel).toContain('65%');
    expect(chipLabel).not.toMatch(/[가-힣]/);
  });

  it('트레이 상한은 TOUCH_TARGET 대신 명명 측정을 소비한다', () => {
    render(
      <FixedScheme scheme="light">
        <AttachmentTray
          drafts={[draft('measure')]}
          pickerIssue={null}
          onRemove={jest.fn()}
          onRetry={jest.fn()}
          onClear={jest.fn()}
        />
      </FixedScheme>,
    );
    expect(
      flatten(screen.getByTestId('attachment-tray-list').props.style).maxHeight,
    ).toBe(ATTACHMENT_TRAY_MAX_HEIGHT);
  });

  it('현재 단건 picker 불변식에서 rejected를 일부 수락 뒤 무음 폐기하지 않는다', () => {
    const tooMany = Array.from(
      {length: MAX_ATTACHMENTS_PER_MESSAGE + 1},
      (_, index) => ({
        uri: `file:///docs/${index}.txt`,
        name: `${index}.txt`,
        mime: 'text/plain',
        sizeBytes: 1,
        sizeKnown: true,
      }),
    );
    const key = attachmentSurfaceKey(TARGET);

    expect(() => addPickedFiles(key, TARGET, tooMany)).toThrow(
      /rejected files need a visible notice/,
    );
    renderComposer();
    expect(screen.queryByTestId('attachment-tray')).toBeNull();
    expect(createUpload).not.toHaveBeenCalled();
  });

  it('로그아웃은 드래프트 0건으로 만들고 진행 중 native PUT을 취소한다', async () => {
    let settleUpload:
      | ((value: {ok: false; failure: 'aborted'}) => void)
      | undefined;
    const abort = jest.fn();
    const put = jest
      .spyOn(uploadTransport, 'putAttachmentBytes')
      .mockReturnValue({
        done: new Promise(resolve => {
          settleUpload = resolve;
        }),
        abort,
      });
    createUpload.mockResolvedValue({
      id: 'old-bearer-upload',
      status: 'pending',
      uploadUrl: 'https://upload.example/old-bearer-upload',
    });
    const {signOut} = renderSignedInComposer();

    act(() => {
      addPickedFiles(attachmentSurfaceKey(TARGET), TARGET, [
        {
          uri: 'file:///docs/private.txt',
          name: 'private.txt',
          mime: 'text/plain',
          sizeBytes: 8,
          sizeKnown: true,
        },
      ]);
    });
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId('attachment-draft')).toHaveLength(1);

    act(() => signOut());

    expect(abort).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByTestId('attachment-draft')).toHaveLength(0);
    expect(screen.queryByTestId('attachment-tray')).toBeNull();

    await act(async () => {
      settleUpload?.({ok: false, failure: 'aborted'});
      await Promise.resolve();
    });
    expect(completeUpload).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('attachment-draft')).toHaveLength(0);
    put.mockRestore();
  });

  it('계정 전환은 늦은 구 bearer upload session id를 native PUT에 넘기지 않는다', async () => {
    let resolveCreate:
      | ((
          value: Awaited<ReturnType<typeof api.createAttachmentUpload>>,
        ) => void)
      | undefined;
    createUpload.mockReturnValue(
      new Promise(resolve => {
        resolveCreate = resolve;
      }),
    );
    const put = jest.spyOn(uploadTransport, 'putAttachmentBytes');
    const {switchAccount} = renderSignedInComposer();

    act(() => {
      addPickedFiles(attachmentSurfaceKey(TARGET), TARGET, [
        {
          uri: 'file:///docs/old-account.txt',
          name: 'old-account.txt',
          mime: 'text/plain',
          sizeBytes: 8,
          sizeKnown: true,
        },
      ]);
    });
    await waitFor(() => expect(createUpload).toHaveBeenCalledTimes(1));

    act(() => switchAccount());
    expect(screen.queryAllByTestId('attachment-draft')).toHaveLength(0);

    await act(async () => {
      resolveCreate?.({
        id: 'old-account-upload',
        status: 'pending',
        uploadUrl: 'https://upload.example/old-account-upload',
      });
      await Promise.resolve();
    });
    expect(put).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('attachment-draft')).toHaveLength(0);
    put.mockRestore();
  });

  it('토큰 만료처럼 provider가 내려가도 진행 중 native PUT과 드래프트를 끝낸다', async () => {
    let settleUpload:
      | ((value: {ok: false; failure: 'aborted'}) => void)
      | undefined;
    const abort = jest.fn();
    const put = jest
      .spyOn(uploadTransport, 'putAttachmentBytes')
      .mockReturnValue({
        done: new Promise(resolve => {
          settleUpload = resolve;
        }),
        abort,
      });
    createUpload.mockResolvedValue({
      id: 'expired-session-upload',
      status: 'pending',
      uploadUrl: 'https://upload.example/expired-session-upload',
    });
    const {endSession} = renderSignedInComposer();

    act(() => {
      addPickedFiles(attachmentSurfaceKey(TARGET), TARGET, [
        {
          uri: 'file:///docs/expired.txt',
          name: 'expired.txt',
          mime: 'text/plain',
          sizeBytes: 8,
          sizeKnown: true,
        },
      ]);
    });
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));

    act(() => endSession());
    expect(abort).toHaveBeenCalledTimes(1);
    renderComposer();
    expect(screen.queryAllByTestId('attachment-draft')).toHaveLength(0);

    await act(async () => {
      settleUpload?.({ok: false, failure: 'aborted'});
      await Promise.resolve();
    });
    expect(completeUpload).not.toHaveBeenCalled();
    put.mockRestore();
  });
});

// =============================================================================
// #5469 (ADR-0151 증보 9 I7) — 올린 사진·GIF 의 가로세로를 서버에 선언한다
//
// 보내는 폰은 올리기가 끝나(`complete`) **끝남으로 바뀌기 전에** 가로세로를 `PUT …/media` 로 선언한다: 서버는 아직 메시지에 안 묶인 첨부에만
// 쓰므로, 끝남(= 보내기 가능) 뒤에 부르면 빠른 전송이 먼저 묶어 선언이 조용히 404 가 된다. 선언은 **덤**이다 — 어떤 실패도 올리기를 실패로
// 만들지 않고, 예산(4초)을 넘기면 기다리기를 그만둔다. 가로세로는 받는 쪽이 같은 바이트에서 재는 것과 같은 자(`Image.getSize`)로 재고,
// 받는 쪽이 인라인 그림으로 그리지 않는 사진(8 MiB 초과)과 서버가 받지 않는 종류는 재지도 선언하지도 않는다.
// =============================================================================
describe('올린 사진·GIF 의 가로세로 선언 (#5469, ADR-0151 증보 9)', () => {
  const KEY = attachmentSurfaceKey(TARGET);
  const SHOWN = {width: 4032, height: 3024};
  const PHOTO: PickedAttachmentFile = {
    uri: 'file:///photos/shot.jpg',
    name: 'shot.jpg',
    mime: 'image/jpeg',
    sizeBytes: 4096,
    sizeKnown: true,
  };

  type GetSizeMode = 'size' | 'fail' | 'throw';
  let getSize: jest.SpyInstance;
  let putBytes: jest.SpyInstance;
  /** 업로드 흐름이 사진의 크기를 재러 들어갔는가(통과 호출 — 진짜 `measurePickedImage` 가 그대로 돈다). */
  let measureSpy: jest.SpyInstance;
  /** 시험 안에서 만든 spy — 끝나면 **이것만** 푼다(전체 복원은 파일 맨 위의 공용 spy 까지 풀어 다음 시험이 진짜 API 를 부르게 한다). */
  let extraSpies: jest.SpyInstance[] = [];
  const spy = <T extends jest.SpyInstance>(made: T): T => {
    extraSpies.push(made);
    return made;
  };

  /** `Image.getSize` 를 즉시 답하는 가짜로 — 시험이 무엇을 재라고 물었는지 `getSize.mock.calls` 로 본다. */
  function stubGetSize(mode: GetSizeMode = 'size', size = SHOWN): void {
    getSize?.mockRestore();
    getSize = jest.spyOn(Image, 'getSize').mockImplementation(((
      _uri: string,
      success: (width: number, height: number) => void,
      failure?: (error: unknown) => void,
    ) => {
      if (mode === 'size') success(size.width, size.height);
      else if (mode === 'fail') failure?.(new Error('unreadable'));
      else throw new Error('native image loader is gone');
    }) as never);
  }

  function photoRow(id: string, over: Partial<ReturnType<typeof completedRow>> = {}) {
    return {...completedRow(id), name: 'shot.jpg', mime: 'image/jpeg', size: 4096, ...over};
  }

  function pick(over: Partial<PickedAttachmentFile> = {}): void {
    addPickedFiles(KEY, TARGET, [{...PHOTO, ...over}]);
  }

  /** 올리기·완료·선언의 비동기 마디를 다 흘린다(가짜 시계의 `setImmediate` 는 진짜다). */
  const settle = () =>
    act(async () => {
      for (let turn = 0; turn < 4; turn += 1) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((ok, no) => {
      resolve = ok;
      reject = no;
    });
    return {promise, resolve, reject};
  }

  function watchSurface() {
    const surface = renderHook(() => useAttachmentSurface(KEY));
    return {
      surface,
      draft: () => surface.result.current.drafts[0],
      status: () => surface.result.current.drafts[0]?.status,
    };
  }

  beforeEach(() => {
    stubGetSize();
    measureSpy = spy(jest.spyOn(imageSizeModule, 'measurePickedImage'));
    putBytes = jest
      .spyOn(uploadTransport, 'putAttachmentBytes')
      .mockReturnValue({done: Promise.resolve({ok: true}), abort: jest.fn()});
    createUpload.mockResolvedValue({
      id: 'upload-1',
      status: 'pending',
      uploadUrl: 'https://upload.example/1',
    });
    completeUpload.mockResolvedValue(photoRow('att-1'));
  });

  afterEach(() => {
    getSize.mockRestore();
    putBytes.mockRestore();
    for (const made of extraSpies) made.mockRestore();
    extraSpies = [];
  });

  it('완료가 돌아온 **뒤에** 선언하고, 선언한 사진이 그대로 보낼 첨부가 된다(호출 순서·본문)', async () => {
    const seen: string[] = [];
    const watch = watchSurface();
    completeUpload.mockImplementation(async () => {
      seen.push('complete');
      return photoRow('att-1');
    });
    declareMedia.mockImplementation(async () => {
      seen.push('선언');
      return {kind: 'image', width: SHOWN.width, height: SHOWN.height};
    });

    act(() => pick());
    await settle();

    expect(seen).toEqual(['complete', '선언']);
    expect(measureSpy).toHaveBeenCalledTimes(1);
    expect(measureSpy).toHaveBeenCalledWith(PHOTO.uri, 'image/jpeg');
    expect(completeUpload.mock.invocationCallOrder[0]).toBeLessThan(declareMedia.mock.invocationCallOrder[0]);
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(declareMedia).toHaveBeenCalledWith(TARGET.workspaceId, TARGET.channelId, 'att-1', {
      kind: 'image',
      width: 4032,
      height: 3024,
    });
    expect(watch.status()).toBe('uploaded');
    expect(watch.draft()?.attachmentId).toBe('att-1');
    expect(takeSent(KEY).attachments).toEqual([
      {id: 'att-1', name: 'shot.jpg', mime: 'image/jpeg', sizeBytes: 4096},
    ]);
  });

  // 순서의 증거는 이 시험이다: 선언이 **아직 돌아오지 않은** 때의 초안은 끝남이 아니다 — 끝남(= 보내기 가능)은 선언 뒤에 온다. 끝남 뒤에 선언을
  // 부르면(그 사이에 전송이 첨부를 묶으면 서버가 같은 404 로 돌려준다) 이 시점의 초안이 이미 `uploaded` 다.
  it('선언이 아직 끝나지 않았으면 초안은 끝남이 아니다 — 끝나는 순간에 끝남이 된다(선언은 보내기 가능으로 바뀌기 전이다)', async () => {
    const held = deferred<api.AttachmentMedia>();
    declareMedia.mockReturnValue(held.promise);
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(watch.status()).toBe('verifying');
    expect(watch.draft()?.attachmentId).toBeUndefined();
    await act(async () => {
      held.resolve({kind: 'image', width: SHOWN.width, height: SHOWN.height});
    });
    await settle();
    expect(watch.status()).toBe('uploaded');
    expect(watch.draft()?.attachmentId).toBe('att-1');
  });

  it.each([
    ['image/jpeg', 'a.jpg'],
    ['image/png', 'a.png'],
    ['image/gif', 'a.gif'],
    ['image/webp', 'a.webp'],
  ])('%s 도 선언한다 — 서버가 가로세로를 받는 닫힌 목록 전부', async (mime, name) => {
    completeUpload.mockResolvedValue(photoRow('att-1', {mime, name}));
    const watch = watchSurface();
    act(() => pick({mime, name, uri: `file:///photos/${name}`}));
    await settle();
    expect(getSize).toHaveBeenCalledTimes(1);
    expect(getSize.mock.calls[0][0]).toBe(`file:///photos/${name}`);
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(declareMedia.mock.calls[0][3]).toEqual({kind: 'image', width: 4032, height: 3024});
    expect(watch.status()).toBe('uploaded');
  });

  it('가로세로는 `Image.getSize` 가 잰 값이다 — 사진 고르개가 알려 준 크기가 아니다(받는 쪽과 같은 자)', async () => {
    stubGetSize('size', {width: 3024, height: 4032});
    act(() => pick({width: 999, height: 111} as Partial<PickedAttachmentFile>));
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(declareMedia.mock.calls[0][3]).toEqual({kind: 'image', width: 3024, height: 4032});
  });

  it('재는 일은 올리기를 시작할 때 한다 — 완료를 기다리지 않는다', async () => {
    const heldComplete = deferred<ReturnType<typeof photoRow>>();
    completeUpload.mockReturnValue(heldComplete.promise);
    act(() => pick());
    await settle();
    // 완료는 아직인데 이미 쟀다.
    expect(completeUpload).toHaveBeenCalledTimes(1);
    expect(getSize).toHaveBeenCalledTimes(1);
    expect(getSize.mock.calls[0][0]).toBe(PHOTO.uri);
    expect(declareMedia).not.toHaveBeenCalled();
    await act(async () => {
      heldComplete.resolve(photoRow('att-1'));
    });
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['HEIC(닫힌 목록 밖)', 'image/heic'],
    ['SVG', 'image/svg+xml'],
    ['PDF', 'application/pdf'],
    ['글', 'text/plain'],
    ['영상', 'video/mp4'],
    ['종류를 모르는 파일', 'application/octet-stream'],
  ])('%s 는 재지도 선언하지도 않는다 — 올리기는 그대로 끝난다', async (_label, mime) => {
    completeUpload.mockResolvedValue(photoRow('att-1', {mime}));
    const watch = watchSurface();
    act(() => pick({mime, name: 'file.bin'}));
    await settle();
    // 올리기 흐름이 재러 들어가지도 않는다(호출 자리의 문) — 그 안쪽의 문(`measurePickedImage`·코어 선언)은 따로 시험한다.
    expect(measureSpy).not.toHaveBeenCalled();
    expect(getSize).not.toHaveBeenCalled();
    expect(declareMedia).not.toHaveBeenCalled();
    expect(watch.status()).toBe('uploaded');
  });

  it('받는 쪽이 인라인 그림으로 그리지 않는 큰 사진(한도 초과)은 디코드하지도 선언하지도 않는다 — 올리기는 끝난다', async () => {
    completeUpload.mockResolvedValue(photoRow('att-1', {size: INLINE_PREVIEW_MAX_BYTES + 1}));
    const watch = watchSurface();
    act(() => pick({sizeBytes: INLINE_PREVIEW_MAX_BYTES + 1}));
    await settle();
    expect(createUpload.mock.calls[0][2].size).toBe(INLINE_PREVIEW_MAX_BYTES + 1);
    expect(measureSpy).not.toHaveBeenCalled();
    expect(getSize).not.toHaveBeenCalled();
    expect(declareMedia).not.toHaveBeenCalled();
    expect(watch.status()).toBe('uploaded');
    expect(takeSent(KEY).attachments).toHaveLength(1);
  });

  it('한도 딱 그만큼의 사진은 받는 쪽이 그리므로 재고 선언한다', async () => {
    completeUpload.mockResolvedValue(photoRow('att-1', {size: INLINE_PREVIEW_MAX_BYTES}));
    const watch = watchSurface();
    act(() => pick({sizeBytes: INLINE_PREVIEW_MAX_BYTES}));
    await settle();
    expect(measureSpy).toHaveBeenCalledTimes(1);
    expect(getSize).toHaveBeenCalledTimes(1);
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(watch.status()).toBe('uploaded');
  });

  it('크기를 모르고 올린 사진이 완료 때 한도를 넘는 것으로 밝혀지면 선언은 하지 않는다(완료가 돌려준 실제 크기로 다시 본다)', async () => {
    completeUpload.mockResolvedValue(photoRow('att-1', {size: INLINE_PREVIEW_MAX_BYTES + 1}));
    const watch = watchSurface();
    act(() => pick({sizeBytes: 0, sizeKnown: false}));
    await settle();
    // 올릴 때는 크기를 몰라 재 두었고(그 사이 아무도 모른다), 완료가 실제 크기를 알려 준 뒤에야 선언을 거른다.
    expect(measureSpy).toHaveBeenCalledTimes(1);
    expect(declareMedia).not.toHaveBeenCalled();
    expect(watch.status()).toBe('uploaded');
  });

  it.each([
    ['getSize 가 실패 콜백을 부른다', 'fail' as const],
    ['getSize 가 던진다', 'throw' as const],
  ])('못 재면(%s) 아무것도 선언하지 않는다 — 잘못된 크기를 보내느니 요약 없이 간다', async (_label, mode) => {
    stubGetSize(mode);
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(getSize).toHaveBeenCalledTimes(1);
    expect(declareMedia).not.toHaveBeenCalled();
    expect(watch.status()).toBe('uploaded');
  });

  it.each([
    ['꺼져 있다(네트워크)', new Error('offline')],
    ['한도에 막혔다(429)', new ApiError(429, 'rate limited', undefined, 30)],
    ['이미 묶였다(404)', new ApiError(404, 'completed attachment not found')],
    ['거절했다(400)', new ApiError(400, 'width and height must be integers from 1 to 16384')],
    ['서버 오류(500)', new ApiError(500, 'boom')],
  ])('서버가 %s 해도 올리기는 실패가 아니다 — 사진은 요약 없이 끝남이 된다', async (_label, error) => {
    declareMedia.mockRejectedValue(error);
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(watch.status()).toBe('uploaded');
    expect(watch.draft()?.issue).toBeUndefined();
    expect(takeSent(KEY).attachments.map(attachment => attachment.id)).toEqual(['att-1']);
  });

  it('선언 단계 자체가 던져도(약속이 깨져도) 올리기는 실패가 되지 않는다', async () => {
    spy(jest.spyOn(declareModule, 'declareImageSize')).mockRejectedValue(new Error('the helper broke its promise'));
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(watch.status()).toBe('uploaded');
    expect(watch.draft()?.issue).toBeUndefined();
  });

  it('서버가 답하지 않으면 예산(4초) 뒤에 기다리기를 그만둔다 — 4초 전에는 끝남이 아니다', async () => {
    declareMedia.mockReturnValue(new Promise(() => {}));
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(watch.status()).toBe('verifying');
    await act(async () => {
      jest.advanceTimersByTime(3_999);
    });
    await settle();
    expect(watch.status()).toBe('verifying');
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    await settle();
    expect(watch.status()).toBe('uploaded');
  });

  it('올리기가 실패하면(바이트·완료) 선언까지 가지 않는다', async () => {
    putBytes.mockReturnValueOnce({done: Promise.resolve({ok: false, failure: 'network'}), abort: jest.fn()});
    const failedBytes = watchSurface();
    act(() => pick());
    await settle();
    expect(failedBytes.status()).toBe('failed');
    expect(completeUpload).not.toHaveBeenCalled();
    expect(declareMedia).not.toHaveBeenCalled();

    resetAttachmentDraftsForTest();
    completeUpload.mockRejectedValue(new ApiError(409, 'attachment bytes do not match'));
    const failedComplete = watchSurface();
    act(() => pick());
    await settle();
    expect(failedComplete.status()).toBe('failed');
    expect(declareMedia).not.toHaveBeenCalled();
  });

  it('선언하는 동안 로그아웃하면 옛 초안이 새 계정 표면에서 끝남이 되지 않는다', async () => {
    // 새 계정의 초안이 옛 초안과 같은 로컬 id 를 받게 해서, 옛 흐름이 되살아나 새 초안을 건드리면 눈에 보이게 한다.
    spy(jest.spyOn(globalThis.crypto, 'randomUUID')).mockReturnValue('00000000-0000-4000-8000-0000000000aa');
    const held = deferred<api.AttachmentMedia>();
    declareMedia.mockReturnValue(held.promise);
    const watch = watchSurface();
    act(() => pick());
    await settle();
    expect(declareMedia).toHaveBeenCalledTimes(1);
    expect(watch.status()).toBe('verifying');

    // 로그아웃 — 그리고 다음 계정이 같은 칸에서 새 사진을 올리기 시작한다(올리기는 끝나지 않는다).
    act(() => clearAllAttachmentDrafts());
    createUpload.mockReturnValueOnce(new Promise(() => {}));
    act(() => pick({uri: 'file:///photos/next-account.jpg', name: 'next.jpg'}));
    await settle();
    expect(watch.status()).toBe('uploading');

    // 옛 선언이 이제 끝난다.
    await act(async () => {
      held.resolve({kind: 'image', width: SHOWN.width, height: SHOWN.height});
    });
    await settle();
    expect(watch.status()).toBe('uploading');
    expect(watch.draft()?.attachmentId).toBeUndefined();
    expect(takeSent(KEY).attachments).toEqual([]);
  });
});

describe('measurePickedImage (#5469)', () => {
  let spies: jest.SpyInstance[] = [];
  const track = <T extends jest.SpyInstance>(made: T): T => {
    spies.push(made);
    return made;
  };
  afterEach(() => {
    for (const made of spies) made.mockRestore();
    spies = [];
  });

  it('받는 쪽과 같은 자 — `Image.getSize` 로 고른 파일의 크기를 잰다', async () => {
    const asked = track(jest.spyOn(Image, 'getSize')).mockImplementation(((
      _uri: string,
      success: (width: number, height: number) => void,
    ) => success(1170, 2532)) as never);
    await expect(measurePickedImage('file:///a.png', 'image/png')).resolves.toEqual({width: 1170, height: 2532});
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked.mock.calls[0][0]).toBe('file:///a.png');
  });

  it.each(['image/heic', 'image/svg+xml', 'application/pdf', 'video/mp4', 'text/plain', ''])(
    '닫힌 목록 밖의 종류(%s)는 묻지도 않고 null 이다',
    async mime => {
      // 묻기만 하면 답이 오도록 해 둔다 — 문이 없으면 크기가 돌아와 `null` 단정이 바로 붉다(답을 안 주는 가짜는 시간 초과로만 붉다).
      const asked = track(jest.spyOn(Image, 'getSize')).mockImplementation(((
        _uri: string,
        success: (width: number, height: number) => void,
      ) => success(10, 10)) as never);
      await expect(measurePickedImage('file:///a.bin', mime)).resolves.toBeNull();
      expect(asked).not.toHaveBeenCalled();
    },
  );

  it('못 읽거나 던지면 null 이다 — 던지지 않는다', async () => {
    const failing = track(jest.spyOn(Image, 'getSize')).mockImplementation(((
      _uri: string,
      _success: unknown,
      failure: (error: unknown) => void,
    ) => failure(new Error('unreadable'))) as never);
    await expect(measurePickedImage('file:///a.jpg', 'image/jpeg')).resolves.toBeNull();
    failing.mockImplementation((() => {
      throw new Error('native');
    }) as never);
    await expect(measurePickedImage('file:///a.jpg', 'image/jpeg')).resolves.toBeNull();
  });
});

// 보내기 줄은 세션에 하나라(#6805) 시험 사이에 거둔다: 앞 시험이 남긴 글이 다음 시험의 요청 수에 섞이지 않게.
afterEach(() => stopSendLine());
