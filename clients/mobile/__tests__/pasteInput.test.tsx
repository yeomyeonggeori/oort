import {
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@momo/core/features/attachments/model';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, View} from 'react-native';

import {
  nativePastedImageToFile,
  removeLeftoverAttachFilesSync,
} from '../src/features/attachments/clipboardImage';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  clearAllAttachmentDrafts,
  draftPickedUri,
  dropDraft,
  resetAttachmentDraftsForTest,
  useAttachmentSurface,
} from '../src/features/attachments/draftStore';
import {
  isPasteInputNativeAvailable,
  resetPasteInputCacheForTest,
  type PasteImagesEvent,
  type PasteStartEvent,
} from '../src/features/attachments/pasteInput';
import {
  PASTED_FILE_PREFIX,
  SANITIZE_CACHE_DIRECTORY,
} from '../src/features/attachments/tempNames';
import {Composer} from '../src/features/conversation/Composer';
import {installAppClock} from './fixtures/fakeClock';

const ko = createMessageService({
  messageLocale: 'ko-KR',
  catalog: koCatalog,
}).formatMessage;

const mockCreateUpload = jest.fn(() => new Promise(() => {}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  createAttachmentUpload: (...args: unknown[]) =>
    (mockCreateUpload as (...a: unknown[]) => unknown)(...args),
  completeAttachmentUpload: jest.fn(() => new Promise(() => {})),
}));

const expoModules = jest.requireMock('expo-modules-core') as {
  requireOptionalNativeModule: jest.Mock;
  requireNativeViewManager: jest.Mock;
};
const fileSystem = jest.requireMock('expo-file-system') as {
  File: new (...parts: unknown[]) => {uri: string; write: (bytes: Uint8Array) => void};
  Directory: new (...parts: unknown[]) => {exists: boolean; create: () => void};
  Paths: {cache: unknown};
  __files: Set<string>;
  __state: {sizes: Map<string, number>};
  __reset: () => void;
};
const clipboard = jest.requireMock('expo-clipboard') as {
  __paste: {
    available: boolean;
    hasImage: boolean;
    asked: number;
    pasteButtons: Array<Record<string, unknown>>;
  };
};

const TARGET = {workspaceId: 'ws-1', channelId: 'ch-1'};
const THREAD_TARGET = {workspaceId: 'ws-1', channelId: 'ch-1', rootId: 'root-42'};
const DIRECTORY = makeDirectory([]);
const PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function enableNativePasteModule() {
  expoModules.requireOptionalNativeModule.mockImplementation((name: string) =>
    name === 'MomoPasteNative' ? {} : null,
  );
  expoModules.requireNativeViewManager.mockImplementation(() => View);
  resetPasteInputCacheForTest();
}

function disableNativePasteModule() {
  expoModules.requireOptionalNativeModule.mockImplementation(() => null);
  resetPasteInputCacheForTest();
}

function seedTempFile(name: string, sizeBytes = 128): string {
  const file = new fileSystem.File(fileSystem.Paths.cache, name);
  file.write(new Uint8Array(sizeBytes));
  return file.uri;
}

function emitNativePaste(
  event: PasteImagesEvent,
  testID = 'composer-paste-container',
) {
  const container = screen.getByTestId(testID);
  act(() => {
    container.props.onPasteImages({nativeEvent: event});
  });
}

function emitNativeStart(event: PasteStartEvent) {
  const container = screen.getByTestId('composer-paste-container');
  act(() => {
    container.props.onPasteStart({nativeEvent: event});
  });
}

function renderComposer(
  over: Partial<React.ComponentProps<typeof Composer>> = {},
) {
  const onSend = jest.fn();
  const view = render(
    <Composer
      recipient="place"
      channelLabel="일반"
      directory={DIRECTORY}
      attachmentTarget={TARGET}
      onSend={onSend}
      {...over}
    />,
  );
  return {view, onSend};
}

beforeEach(() => {
  installAppClock();
  mockCreateUpload.mockReset();
  mockCreateUpload.mockReturnValue(new Promise(() => {}));
  fileSystem.__reset();
  resetAttachmentDraftsForTest();
  clipboard.__paste.available = true;
  clipboard.__paste.hasImage = false;
  clipboard.__paste.asked = 0;
  clipboard.__paste.pasteButtons.length = 0;
  disableNativePasteModule();
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
  disableNativePasteModule();
  resetAttachmentDraftsForTest();
});

describe('보내지 않은 채 앱이 꺼졌을 때 (#6589)', () => {
  it('켤 때 붙인 그림과 줄인 사본을 지우고, 다른 캐시는 두고, 두 번째에는 지울 것이 없다', () => {
    seedTempFile(`${PASTED_FILE_PREFIX}1.png`);
    const other = seedTempFile('oort-expr-img-v1.png');
    new fileSystem.Directory(fileSystem.Paths.cache, SANITIZE_CACHE_DIRECTORY).create();
    seedTempFile(`${SANITIZE_CACHE_DIRECTORY}/2.jpg`);
    expect(removeLeftoverAttachFilesSync()).toBe(2);
    expect([...fileSystem.__files]).toEqual([other]);
    expect(removeLeftoverAttachFilesSync()).toBe(0);
  });

  it('세션이 끝나면 고른 사진 · 파일의 사본도 지운다 — 이미 보낸 것까지 (#4253)', () => {
    const other = seedTempFile('oort-expr-img-v1.png');
    for (const name of [
      'oort-sanitized-attach', 'oort-photo-attach', 'oort-file-preview',
      // 시스템 고르기 창 · 줄이기 · 올리기가 만드는 이름이다.
      'ImagePicker', 'DocumentPicker', 'ImageManipulator', 'uploads',
    ]) {
      new fileSystem.Directory(fileSystem.Paths.cache, name).create();
      seedTempFile(`${name}/1.jpg`);
    }
    clearAllAttachmentDrafts();
    expect([...fileSystem.__files]).toEqual([other]);
  });
});

describe('모듈이 없는 빌드 · 시험 환경 폴백 (#6589 Acceptance A8)', () => {
  it('MomoPasteNative 가 없으면 래퍼 뷰를 세우지 않고 입력창이 지금 그대로 동작한다', () => {
    expect(isPasteInputNativeAvailable()).toBe(false);
    const {onSend} = renderComposer();
    expect(screen.queryByTestId('composer-paste-container')).toBeNull();
    const input = screen.getByTestId('composer-input');
    fireEvent.changeText(input, '평범한 글');
    expect(input.props.value).toBe('평범한 글');
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledWith('평범한 글');
  });
});

describe('입력창 그림 바로 붙여넣기 (#6589 시안 9 V1)', () => {
  beforeEach(() => {
    enableNativePasteModule();
  });

  it('첨부할 곳이 없으면 그릇은 서되 꺼져 있고, 생겨도 그릇이 새로 서지 않는다 — 입력창이 그대로라 자판이 안 내려간다', () => {
    const mounted = jest.fn();
    expoModules.requireNativeViewManager.mockImplementation(() => (props: React.ComponentProps<typeof View>) => {
      React.useEffect(() => {
        mounted();
      }, []);
      return <View {...props} />;
    });
    resetPasteInputCacheForTest();
    const props = {recipient: 'place', channelLabel: '일반', directory: DIRECTORY, onSend: jest.fn()} as const;
    const {rerender} = render(<Composer {...props} />);
    expect(screen.getByTestId('composer-paste-container').props.enabled).toBe(false);
    rerender(<Composer {...props} attachmentTarget={TARGET} />);
    expect(screen.getByTestId('composer-paste-container').props.enabled).toBe(true);
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it('여러 장 가운데 못 읽은 것이 있으면 나머지를 넣고, 못 넣었다고도 말한다', () => {
    renderComposer();
    emitNativePaste({
      files: [{uri: seedTempFile('oort-pasted-a.png'), name: 'a.png', mime: 'image/png', sizeBytes: 128}],
      totalCount: 1,
      failedCount: 1,
    });
    const {result} = renderHook(() => useAttachmentSurface(attachmentSurfaceKey(TARGET)));
    expect(result.current.drafts).toHaveLength(1);
    expect(result.current.pickerIssue).toBe('unavailable');
  });

  // 글 붙여넣기 자체(원래 붙여넣기가 꼭 한 번 불리는가)는 네이티브의 일이라 `sim-check/run-view.sh` 가 잰다.
  it('그릇 안에서도 글은 지금처럼 들어가고 첨부는 0개다', () => {
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    renderComposer();
    expect(screen.getByTestId('composer-paste-container')).toBeTruthy();

    fireEvent.changeText(screen.getByTestId('composer-input'), '회의 메모 붙여넣기');
    expect(screen.getByTestId('composer-input').props.value).toBe('회의 메모 붙여넣기');
    expect(surface.result.current.drafts).toHaveLength(0);
    expect(screen.queryByTestId('attachment-tray')).toBeNull();
  });

  it('단일 그림을 붙여넣으면 기존 초안 글은 유지되고 첨부 1개가 서며 보내지지는 않는다 — 빼면 임시 파일이 지워진다', () => {
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    const {onSend} = renderComposer();

    fireEvent.changeText(screen.getByTestId('composer-input'), '이 화면 봐 주세요');
    const uri = seedTempFile('oort-pasted-1-image-20261207-140500.png', 2048);

    emitNativePaste({
      files: [
        {
          uri,
          name: 'image-20261207-140500.png',
          mime: 'image/png',
          sizeBytes: 2048,
        },
      ],
      totalCount: 1,
      failedCount: 0,
    });

    expect(screen.getByTestId('composer-input').props.value).toBe('이 화면 봐 주세요');
    expect(surface.result.current.drafts).toHaveLength(1);
    expect(surface.result.current.drafts[0]).toMatchObject({
      name: 'image-20261207-140500.png',
      mime: 'image/png',
      sizeBytes: 2048,
    });
    expect(screen.getByTestId('attachment-tray')).toBeTruthy();
    expect(screen.getByTestId('attachment-draft-thumb')).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();

    act(() => {
      dropDraft(key, surface.result.current.drafts[0].localId);
    });
    expect(fileSystem.__files.has(uri)).toBe(false);
  });

  it('붙인 그림이 파일로 쓰이는 동안 자리가 먼저 서고 보내기가 막힌다 — 글만 먼저 나가지 않는다', () => {
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    const {onSend} = renderComposer();
    fireEvent.changeText(screen.getByTestId('composer-input'), '이 화면 봐 주세요');
    expect(screen.getByTestId('composer-paste-container').props.maxImages).toBe(20);

    emitNativeStart({batch: 7, count: 2});
    expect(screen.getAllByTestId('attachment-reading', {includeHiddenElements: true})).toHaveLength(2);
    expect(screen.getByTestId('attachment-blocked')).toHaveTextContent(ko('attachments.sendBlock.uploading'));
    // 쓰이는 몫도 남은 칸에서 빠진다: 이어서 붙여도 20개를 넘지 않는다.
    expect(screen.getByTestId('composer-paste-container').props.maxImages).toBe(18);
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('composer-input').props.value).toBe('이 화면 봐 주세요');

    emitNativePaste({
      batch: 7,
      files: [0, 1].map(index => ({uri: seedTempFile(`${PASTED_FILE_PREFIX}slow-${index}.png`), name: `${index}.png`, mime: 'image/png', sizeBytes: 128})),
      totalCount: 2,
      failedCount: 0,
    });
    expect(screen.queryByTestId('attachment-reading', {includeHiddenElements: true})).toBeNull();
    expect(surface.result.current.drafts).toHaveLength(2);
  });

  it('파일로 쓰지 못하면 자리를 거두고 까닭을 말하며 글은 다시 보낼 수 있다', () => {
    const {onSend} = renderComposer();
    fireEvent.changeText(screen.getByTestId('composer-input'), '글은 남아요');
    emitNativeStart({batch: 1, count: 1});
    emitNativePaste({batch: 1, files: [], totalCount: 0, failedCount: 1});
    expect(screen.queryByTestId('attachment-reading', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('attachment-picker-issue-unavailable')).toBeTruthy();
    fireEvent.press(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledWith('글은 남아요');
  });

  it('쓰는 사이 다른 스레드로 옮겨 가도 그림은 붙인 칸의 초안으로 간다', () => {
    const here = renderHook(() => useAttachmentSurface(attachmentSurfaceKey(TARGET)));
    const there = renderHook(() => useAttachmentSurface(attachmentSurfaceKey(THREAD_TARGET)));
    const props = {recipient: 'place', channelLabel: '일반', directory: DIRECTORY, onSend: jest.fn()} as const;
    const {rerender} = render(<Composer {...props} attachmentTarget={TARGET} />);
    emitNativeStart({batch: 3, count: 1});
    rerender(<Composer {...props} attachmentTarget={THREAD_TARGET} />);
    // 옮겨 간 칸은 막히지도, 남의 자리가 서지도 않는다.
    expect(screen.queryByTestId('attachment-reading', {includeHiddenElements: true})).toBeNull();
    emitNativePaste({
      batch: 3,
      files: [{uri: seedTempFile(`${PASTED_FILE_PREFIX}moved.png`), name: 'moved.png', mime: 'image/png', sizeBytes: 128}],
      totalCount: 1,
      failedCount: 0,
    });
    expect(here.result.current.drafts).toHaveLength(1);
    expect(there.result.current.drafts).toHaveLength(0);
  });

  it('움직이는 그림(GIF)은 원본 형식(image/gif)과 크기 그대로 첨부된다', () => {
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    renderComposer();

    const gifUri = seedTempFile('oort-pasted-gif-image-20261207-140501.gif', 65_536);

    emitNativePaste({
      files: [
        {
          uri: gifUri,
          name: 'image-20261207-140501.gif',
          mime: 'image/gif',
          sizeBytes: 65_536,
        },
      ],
      totalCount: 1,
      failedCount: 0,
    });

    expect(surface.result.current.drafts).toHaveLength(1);
    expect(surface.result.current.drafts[0]).toMatchObject({
      name: 'image-20261207-140501.gif',
      mime: 'image/gif',
      sizeBytes: 65_536,
    });
    expect(draftPickedUri(surface.result.current.drafts[0].localId)).toBe(gifUri);
  });

  it('18개가 붙은 채 5장을 붙이면 20개만 받고 못 넣은 3개를 한 줄로 알린다 — 오류로 끝나지 않는다 (Acceptance A6)', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(
      key,
      TARGET,
      Array.from({length: 18}, (_, index) => ({
        uri: `file:///docs/${index}.txt`,
        name: `${index}.txt`,
        mime: 'text/plain',
        sizeBytes: 10,
        sizeKnown: true,
      })),
    );
    const surface = renderHook(() => useAttachmentSurface(key));
    renderComposer();

    // 네이티브 래퍼에 남은 칸(2)이 전달된다.
    expect(screen.getByTestId('composer-paste-container').props.maxImages).toBe(2);

    // 경합으로 5장이 모두 파일로 넘어와도 JS 쪽에서 2장만 받고 나머지 3장의 임시 파일을 즉시 지운다.
    const five = Array.from({length: 5}, (_, idx) => {
      const uri = seedTempFile(`oort-pasted-batch-${idx}.png`, 512);
      return {
        uri,
        name: `image-20261207-140500-${idx + 1}.png`,
        mime: 'image/png',
        sizeBytes: 512,
      };
    });

    expect(() => {
      emitNativePaste({files: five, totalCount: 5, failedCount: 0});
    }).not.toThrow();

    expect(surface.result.current.drafts).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(surface.result.current.rejected).toBe(3);
    const overflowText = ko('attachments.tray.overflow', {
      count: 3,
      max: MAX_ATTACHMENTS_PER_MESSAGE,
    });
    expect(screen.getByTestId('attachment-rejected')).toBeTruthy();
    expect(screen.getByText(overflowText)).toBeTruthy();
    expect(announce).toHaveBeenCalledWith(overflowText);

    // 들어간 2장의 임시 파일만 남고 넘친 3장의 임시 파일은 즉시 삭제됐다.
    expect([...fileSystem.__files].sort()).toEqual([five[0].uri, five[1].uri]);
  });

  it('네이티브가 2장만 저장하고 totalCount=5 를 넘겨도 동일하게 20개 + 3개 초과 한 줄이 선다', () => {
    const key = attachmentSurfaceKey(TARGET);
    addPickedFiles(
      key,
      TARGET,
      Array.from({length: 18}, (_, index) => ({
        uri: `file:///docs/${index}.txt`,
        name: `${index}.txt`,
        mime: 'text/plain',
        sizeBytes: 10,
        sizeKnown: true,
      })),
    );
    const surface = renderHook(() => useAttachmentSurface(key));
    renderComposer();

    const two = [0, 1].map(idx => {
      const uri = seedTempFile(`oort-pasted-pretrim-${idx}.png`, 512);
      return {
        uri,
        name: `image-20261207-140502-${idx + 1}.png`,
        mime: 'image/png',
        sizeBytes: 512,
      };
    });

    emitNativePaste({files: two, totalCount: 5, failedCount: 0});

    expect(surface.result.current.drafts).toHaveLength(20);
    expect(surface.result.current.rejected).toBe(3);
    expect(
      screen.getByText(ko('attachments.tray.overflow', {count: 3, max: 20})),
    ).toBeTruthy();
  });

  it('오프라인에서 붙이면 첨부 0개 + 오프라인 까닭 한 줄이 서고, 다시 연결되면 지워진다 (Acceptance A7)', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    const {view} = renderComposer({offline: true});

    fireEvent.changeText(screen.getByTestId('composer-input'), '오프라인 초안');
    expect(screen.getByTestId('composer-paste-container').props.offline).toBe(true);

    emitNativePaste({
      files: [],
      totalCount: 0,
      failedCount: 0,
      refused: 'offline',
    });

    const expectedNotice = ko('connection.upload.failedOffline');
    expect(surface.result.current.drafts).toHaveLength(0);
    expect(screen.getByTestId('composer-input').props.value).toBe('오프라인 초안');
    expect(screen.getByTestId('attachment-paste-notice')).toBeTruthy();
    expect(screen.getByText(expectedNotice)).toBeTruthy();
    expect(announce).toHaveBeenCalledWith(expectedNotice);

    // 경합으로 오프라인 상태에서 임시 파일이 넘어와도 첨부하지 않고 임시 파일을 지운다.
    const strayUri = seedTempFile('oort-pasted-offline-race.png', 300);
    emitNativePaste({
      files: [
        {uri: strayUri, name: 'race.png', mime: 'image/png', sizeBytes: 300},
      ],
      totalCount: 1,
      failedCount: 0,
    });
    expect(surface.result.current.drafts).toHaveLength(0);
    expect(fileSystem.__files.has(strayUri)).toBe(false);

    // 다시 온라인이 되면 오프라인 거절 안내 줄이 지워지고 초안 글은 유지된다.
    view.rerender(
      <Composer
        recipient="place"
        channelLabel="일반"
        directory={DIRECTORY}
        attachmentTarget={TARGET}
        offline={false}
        onSend={jest.fn()}
      />,
    );
    expect(screen.queryByTestId('attachment-paste-notice')).toBeNull();
    expect(screen.getByTestId('composer-input').props.value).toBe('오프라인 초안');
  });

  it('스레드 입력창도 같은 부품으로 그림 붙여넣기가 되고, 채널 트레이와 섞이지 않는다', () => {
    const channelKey = attachmentSurfaceKey(TARGET);
    const threadKey = attachmentSurfaceKey(THREAD_TARGET);
    const channelSurface = renderHook(() => useAttachmentSurface(channelKey));
    const threadSurface = renderHook(() => useAttachmentSurface(threadKey));

    render(
      <Composer
        recipient="place"
        channelLabel="스레드"
        directory={DIRECTORY}
        attachmentTarget={THREAD_TARGET}
        onSend={jest.fn()}
      />,
    );

    const uri = seedTempFile('oort-pasted-thread.png', 1024);
    emitNativePaste({
      files: [{uri, name: 'thread.png', mime: 'image/png', sizeBytes: 1024}],
      totalCount: 1,
      failedCount: 0,
    });

    expect(threadSurface.result.current.drafts).toHaveLength(1);
    expect(channelSurface.result.current.drafts).toHaveLength(0);
  });

  it('SVG 나 크기 0 파일은 거절하고 임시 파일을 지우며, 모든 그림이 실패하면 unavailable 을 알린다', () => {
    const svgUri = seedTempFile('oort-pasted-bad.svg', 64);
    expect(
      nativePastedImageToFile({
        uri: svgUri,
        name: 'bad.svg',
        mime: 'image/svg+xml',
        sizeBytes: 64,
      }),
    ).toBeNull();
    expect(fileSystem.__files.has(svgUri)).toBe(false);

    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    renderComposer();
    emitNativePaste({files: [], totalCount: 0, failedCount: 1});
    expect(surface.result.current.drafts).toHaveLength(0);
    expect(surface.result.current.pickerIssue).toBe('unavailable');
  });

  it('첨부 메뉴 붙여넣기 단추(V2)가 V1 과 함께 켜져도 앞 칸의 값 그대로 동작한다 (Acceptance A9)', async () => {
    clipboard.__paste.hasImage = true;
    const key = attachmentSurfaceKey(TARGET);
    const surface = renderHook(() => useAttachmentSurface(key));
    const {onSend} = renderComposer();

    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-attach'));
    });
    expect(clipboard.__paste.asked).toBe(1);
    await act(async () => {
      screen.getByTestId('attachment-paste-button').props.onPress({
        type: 'image',
        data: PNG_DATA_URI,
        size: {width: 1, height: 1},
      });
    });

    expect(surface.result.current.drafts).toHaveLength(1);
    expect(surface.result.current.drafts[0].mime).toBe('image/png');
    expect(onSend).not.toHaveBeenCalled();
  });
});
