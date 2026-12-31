/* eslint-disable no-bitwise */
import {readFileSync} from 'fs';
import {resolve} from 'path';

import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from '@momo/core/features/attachments/imageSanitizeInspect';
import * as api from '@momo/core/lib/api';
import {File} from 'expo-file-system';

import {pastedImageToFile} from '../src/features/attachments/clipboardImage';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  resetAttachmentDraftsForTest,
  retryDraft,
  useAttachmentSurface,
} from '../src/features/attachments/draftStore';
import {nativePhotoPorts} from '../src/features/attachments/photosNative';
import {
  pickCamera,
  pickDocument,
  pickPhoto,
  type PickedAttachmentFile,
} from '../src/features/attachments/picker';
import * as uploadTransport from '../src/features/attachments/uploadTransport';
import {act, renderHook, waitFor} from '@testing-library/react-native';

const FIXTURE_DIR = resolve(
  __dirname,
  '../../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize',
);

function loadFixture(relPath: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURE_DIR, relPath)));
}

function makeJpegWithDimensions(base: Uint8Array, width: number, height: number): Uint8Array {
  const copy = new Uint8Array(base);
  for (let i = 2; i < copy.length - 9; i += 1) {
    if (copy[i] === 0xff && copy[i + 1] === 0xc0) {
      copy[i + 5] = (height >> 8) & 0xff;
      copy[i + 6] = height & 0xff;
      copy[i + 7] = (width >> 8) & 0xff;
      copy[i + 8] = width & 0xff;
      return copy;
    }
  }
  throw new Error('SOF0 not found');
}

const TARGET = {workspaceId: 'ws-1', channelId: 'ch-1'};
const KEY = attachmentSurfaceKey(TARGET);

const fileSystem = jest.requireMock('expo-file-system') as {
  __reset: () => void;
};
const imagePicker = jest.requireMock('expo-image-picker') as {
  __reset: () => void;
  __state: {
    result: unknown;
    cameraResult: unknown;
  };
};
const documentPicker = jest.requireMock('expo-document-picker') as {
  __reset: () => void;
  __state: {result: unknown};
};
const mediaLibrary = jest.requireMock('expo-media-library/legacy') as {
  __reset: () => void;
  __state: {info: Map<string, unknown>};
};
const manipulator = jest.requireMock('expo-image-manipulator') as {
  ImageManipulator: {manipulate: jest.Mock};
};

// 가짜 서버 저장소: putAttachmentBytes가 올린 실제 바이트를 저장하고, 테스트가 다시 내려받아 검사한다.
const serverStoredBytes = new Map<string, Uint8Array>();
let uploadSeq = 0;

function installManipulatorOutput(outputBytes: Uint8Array, width: number, height: number): void {
  const outUri = `file:///cache/ImageManipulator/out-${++uploadSeq}.jpg`;
  const context = {
    resize: jest.fn(),
    release: jest.fn(),
    renderAsync: jest.fn(async () => ({
      width,
      height,
      release: jest.fn(),
      saveAsync: jest.fn(async () => {
        new File(outUri).write(outputBytes);
        return {uri: outUri, width, height};
      }),
    })),
  };
  context.resize.mockReturnValue(context);
  manipulator.ImageManipulator.manipulate.mockImplementationOnce(() => context);
}

let createSpy: jest.SpyInstance;
let completeSpy: jest.SpyInstance;
let setMediaSpy: jest.SpyInstance;
let putSpy: jest.SpyInstance;

beforeEach(() => {
  resetAttachmentDraftsForTest();
  fileSystem.__reset();
  imagePicker.__reset();
  documentPicker.__reset();
  mediaLibrary.__reset();
  serverStoredBytes.clear();
  uploadSeq = 0;

  createSpy = jest
    .spyOn(api, 'createAttachmentUpload')
    .mockImplementation(async (_ws, _ch, body) => {
      const id = `att-${++uploadSeq}`;
      return {
        id,
        uploadUrl: `https://upload.test/${id}`,
        name: body.name,
        mime: body.mime,
        size: body.size,
      } as never;
    });

  putSpy = jest
    .spyOn(uploadTransport, 'putAttachmentBytes')
    .mockImplementation((uploadUrl, uri) => {
      const id = uploadUrl.split('/').pop()!;
      const done = new File(uri).bytes().then(bytes => {
        serverStoredBytes.set(id, new Uint8Array(bytes));
        return {ok: true as const};
      });
      return {done, abort: jest.fn()};
    });

  completeSpy = jest
    .spyOn(api, 'completeAttachmentUpload')
    .mockImplementation(async (_ws, _ch, id) => {
      const stored = serverStoredBytes.get(id);
      return {
        id,
        name: 'uploaded',
        mime: 'image/jpeg',
        size: stored?.length ?? 0,
      } as never;
    });

  setMediaSpy = jest
    .spyOn(api, 'setAttachmentMedia')
    .mockImplementation(async (_ws, _ch, _id, body) => body as never);
});

afterEach(() => {
  resetAttachmentDraftsForTest();
  jest.restoreAllMocks();
});

async function uploadPickedAndDownload(picked: PickedAttachmentFile): Promise<{
  attachmentId: string;
  downloaded: Uint8Array;
}> {
  const {result, unmount} = renderHook(() => useAttachmentSurface(KEY));
  act(() => {
    addPickedFiles(KEY, TARGET, [picked]);
  });
  await waitFor(() => {
    expect(result.current.drafts[0]?.status).toBe('uploaded');
  });
  const attachmentId = result.current.drafts[0]!.attachmentId!;
  unmount();
  const downloaded = serverStoredBytes.get(attachmentId);
  expect(downloaded).toBeDefined();
  return {attachmentId, downloaded: downloaded!};
}

describe('폰 사진 입력 길 4종 + 「파일」 길 + 깨진 사진 차단 (#7346)', () => {
  it('길 1 — 카메라(pickCamera): 4032×3024 EXIF JPEG가 2560×1920으로 줄고 서버 수신 바이트 표지 0건 · 선언 크기 일치', async () => {
    const before = makeJpegWithDimensions(loadFixture('photo-gps-meta.jpg'), 4032, 3024);
    const inputUri = 'file:///cache/ImagePicker/cam-4032.jpg';
    new File(inputUri).write(before);

    const resizedOutput = makeJpegWithDimensions(
      loadFixture('clean/photo-clean.jpg'),
      2560,
      1920,
    );
    installManipulatorOutput(resizedOutput, 2560, 1920);

    imagePicker.__state.cameraResult = {
      canceled: false,
      assets: [
        {
          uri: inputUri,
          fileName: 'IMG_CAM.JPG',
          fileSize: before.length,
          mimeType: 'image/jpeg',
        },
      ],
    };

    const picked = await pickCamera();
    expect(picked.kind).toBe('picked');
    if (picked.kind !== 'picked') return;

    const {downloaded} = await uploadPickedAndDownload(picked.files[0]!);
    expect(inspectImageMarkers(downloaded).count).toBe(0);
    expect(
      evaluateSanitizeResult(before, downloaded, {
        expectedDimensions: {width: 2560, height: 1920},
      }).passed,
    ).toBe(true);
    expect(setMediaSpy).toHaveBeenCalledWith(
      TARGET.workspaceId,
      TARGET.channelId,
      expect.any(String),
      {kind: 'image', width: 2560, height: 1920},
    );
  });

  it('길 2 — 사진 고르기(pickPhoto): JPEG · PNG · 움직이는 WebP · 움직이는 GIF · HEIC 모두 서버 수신 바이트 표지 0건', async () => {
    for (const [fixture, mime, expectedFrames] of [
      ['photo-gps-meta.jpg', 'image/jpeg', 1],
      ['photo-gps-meta.png', 'image/png', 1],
      ['photo-gps-meta.webp', 'image/webp', 1],
      ['anim-gps-meta.webp', 'image/webp', 3],
      ['anim-gps-meta.gif', 'image/gif', 3],
    ] as const) {
      resetAttachmentDraftsForTest();
      const before = loadFixture(fixture);
      const uri = `file:///photos/${fixture}`;
      new File(uri).write(before);

      imagePicker.__state.result = {
        canceled: false,
        assets: [{uri, fileName: fixture, fileSize: before.length, mimeType: mime}],
      };
      const picked = await pickPhoto();
      expect(picked.kind).toBe('picked');
      if (picked.kind !== 'picked') return;

      const {downloaded} = await uploadPickedAndDownload(picked.files[0]!);
      expect(inspectImageMarkers(downloaded).count).toBe(0);
      const evaluation = evaluateSanitizeResult(before, downloaded);
      expect(evaluation.passed).toBe(true);
      expect(evaluation.afterFrameCount).toBe(expectedFrames);
    }

    // HEIC도 pickPhoto 길에서 JPEG로 바뀌어 올라가고 표지 0건
    resetAttachmentDraftsForTest();
    const heicBefore = loadFixture('photo-gps-meta.heic');
    const heicInfo = parseImageBinaryInfo(heicBefore);
    const heicUri = 'file:///photos/IMG_HEIC.HEIC';
    new File(heicUri).write(heicBefore);
    installManipulatorOutput(
      makeJpegWithDimensions(
        loadFixture('clean/photo-clean.jpg'),
        heicInfo.displayWidth,
        heicInfo.displayHeight,
      ),
      heicInfo.displayWidth,
      heicInfo.displayHeight,
    );

    imagePicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: heicUri,
          fileName: 'IMG_HEIC.HEIC',
          fileSize: heicBefore.length,
          mimeType: 'image/heic',
        },
      ],
    };
    const pickedHeic = await pickPhoto();
    expect(pickedHeic.kind).toBe('picked');
    if (pickedHeic.kind !== 'picked') return;

    const {downloaded: heicDownloaded} = await uploadPickedAndDownload(pickedHeic.files[0]!);
    expect(parseImageBinaryInfo(heicDownloaded).format).toBe('jpeg');
    expect(inspectImageMarkers(heicDownloaded).count).toBe(0);
    expect(evaluateSanitizeResult(heicBefore, heicDownloaded).passed).toBe(true);
  });

  it('길 3 — 앱 안 사진 카드(nativePhotoPorts.resolvePhoto): 보관함 사진과 스크린샷 모두 서버 수신 바이트 표지 0건', async () => {
    const before = loadFixture('photo-gps-meta.jpg');
    const sourceUri = 'file:///library/IMG_CARD.JPG';
    new File(sourceUri).write(before);
    mediaLibrary.__state.info.set('card-1', {localUri: sourceUri});

    const resolved = await nativePhotoPorts.resolvePhoto(
      {
        id: 'card-1',
        uri: 'ph://card-1',
        filename: 'IMG_CARD.JPG',
        width: 24,
        height: 16,
        creationTimeMs: 1_700_000_000_000,
      },
      {onDownloading: jest.fn()},
    );

    const {downloaded} = await uploadPickedAndDownload(resolved);
    expect(inspectImageMarkers(downloaded).count).toBe(0);
    expect(evaluateSanitizeResult(before, downloaded).passed).toBe(true);
  });

  it('길 4 — 붙여넣기(pastedImageToFile): 메타데이터가 든 PNG를 붙여넣어 올려도 서버 수신 바이트 표지 0건', async () => {
    const before = loadFixture('photo-gps-meta.png');
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

    const dataUri = `data:image/png;base64,${Buffer.from(before).toString('base64')}`;
    const pasted = pastedImageToFile({type: 'image', data: dataUri});
    expect(pasted).not.toBeNull();
    expect(pasted!.uploadSource).toBe('picker');

    const {downloaded} = await uploadPickedAndDownload(pasted!);
    expect(inspectImageMarkers(downloaded).count).toBe(0);
    expect(evaluateSanitizeResult(before, downloaded).passed).toBe(true);
  });

  it('「파일」 길(pickDocument)로 보낸 사진도 위치를 지우고 올라간다', async () => {
    const before = loadFixture('photo-gps-meta.jpg');
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);
    const docUri = 'file:///docs/original-photo.jpg';
    new File(docUri).write(before);

    documentPicker.__state.result = {
      canceled: false,
      assets: [
        {
          uri: docUri,
          name: 'original-photo.jpg',
          size: before.length,
          mimeType: 'image/jpeg',
        },
      ],
    };

    const picked = await pickDocument();
    expect(picked.kind).toBe('picked');
    if (picked.kind !== 'picked') return;

    const {downloaded} = await uploadPickedAndDownload(picked.files[0]!);
    expect(inspectImageMarkers(downloaded).count).toBe(0);
  });

  it('공유 입력에 확장자와 MIME이 없어도 받은 바이트의 방향만 남긴다', async () => {
    const before = loadFixture('portrait-orientation-6.jpg');
    const uri = 'file:///cache/shared';
    new File(uri).write(before);
    const {downloaded} = await uploadPickedAndDownload({
      uri, name: 'shared', mime: 'application/octet-stream',
      sizeBytes: before.length, sizeKnown: true, uploadSource: 'share',
    });
    expect(inspectImageMarkers(downloaded).count).toBe(0);
    expect(parseImageBinaryInfo(downloaded).exifOrientation).toBe(6);
  });

  it('세로 사진(portrait-orientation-6.jpg)은 받은 쪽 세로 크기(16×24)와 선언 가로·세로가 같다', async () => {
    const before = loadFixture('portrait-orientation-6.jpg');
    const uri = 'file:///photos/portrait-6.jpg';
    new File(uri).write(before);
    installManipulatorOutput(loadFixture('clean/portrait-baked-16x24.jpg'), 16, 24);

    imagePicker.__state.result = {
      canceled: false,
      assets: [{uri, fileName: 'portrait-6.jpg', fileSize: before.length, mimeType: 'image/jpeg'}],
    };
    const picked = await pickPhoto();
    expect(picked.kind).toBe('picked');
    if (picked.kind !== 'picked') return;

    const {downloaded} = await uploadPickedAndDownload(picked.files[0]!);
    const info = parseImageBinaryInfo(downloaded);
    expect(info.displayWidth).toBe(16);
    expect(info.displayHeight).toBe(24);
    expect(info.exifOrientation).toBeNull();
    expect(inspectImageMarkers(downloaded).count).toBe(0);
    expect(setMediaSpy).toHaveBeenCalledWith(
      TARGET.workspaceId,
      TARGET.channelId,
      expect.any(String),
      {kind: 'image', width: 16, height: 24},
    );
  });

  it('깨진 사진(corrupt.jpg)은 올리기 요청 0건 · 기존 실패 상태(unavailable) · 재시도해도 요청 0건', async () => {
    const corrupt = loadFixture('corrupt.jpg');
    const uri = 'file:///photos/corrupt.jpg';
    new File(uri).write(corrupt);

    imagePicker.__state.result = {
      canceled: false,
      assets: [{uri, fileName: 'corrupt.jpg', fileSize: corrupt.length, mimeType: 'image/jpeg'}],
    };
    const picked = await pickPhoto();
    expect(picked.kind).toBe('picked');
    if (picked.kind !== 'picked') return;

    const {result, unmount} = renderHook(() => useAttachmentSurface(KEY));
    act(() => {
      addPickedFiles(KEY, TARGET, picked.files);
    });
    await waitFor(() => {
      expect(result.current.drafts[0]?.status).toBe('failed');
    });

    expect(result.current.drafts[0]?.issue).toBe('unavailable');
    expect(createSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(completeSpy).not.toHaveBeenCalled();
    expect(setMediaSpy).not.toHaveBeenCalled();

    // 재시도해도 깨진 사진은 절대 올리지 않는다.
    const localId = result.current.drafts[0]!.localId;
    act(() => {
      retryDraft(KEY, TARGET, localId);
    });
    await waitFor(() => {
      expect(result.current.drafts[0]?.status).toBe('failed');
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    unmount();
  });
});
