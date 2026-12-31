/* eslint-disable no-bitwise */
import {readFileSync} from 'fs';
import {resolve} from 'path';

import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from '@momo/core/features/attachments/imageSanitizeInspect';
import {
  CAMERA_PHOTO_JPEG_QUALITY,
  CAMERA_PHOTO_MAX_LONG_EDGE,
} from '@momo/core/features/attachments/imageSanitizePolicy';
import {File} from 'expo-file-system';

import {
  sanitizePickedAttachment,
  sanitizeVideoPosterBytes,
  type NativeTranscodeRequest,
} from '../src/features/attachments/imageSanitize';
import type {PickedAttachmentFile} from '../src/features/attachments/picker';

const FIXTURE_DIR = resolve(
  __dirname,
  '../../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize',
);

function loadFixture(relPath: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURE_DIR, relPath)));
}

/**
 * 깨끗한 기준 JPEG 바이트의 SOF0 가로·세로만 지정 크기로 바꾼 합성 JPEG를 만든다.
 * (`parseImageBinaryInfo`와 `stripJpegMetadata`가 실제 SOF0를 읽어 판정한다.)
 */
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
  throw new Error('SOF0 not found in JPEG fixture');
}

/** 깨끗한 기준 PNG 바이트의 IHDR 가로·세로만 지정 크기로 바꾼다. */
function makePngWithDimensions(base: Uint8Array, width: number, height: number): Uint8Array {
  const copy = new Uint8Array(base);
  // IHDR data starts at byte 16 (8B sig + 4B len + 4B 'IHDR')
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return copy;
}

const fileSystem = jest.requireMock('expo-file-system') as {
  __reset: () => void;
};

function writeInputFile(name: string, bytes: Uint8Array): string {
  const uri = `file:///cache/input-${name}`;
  new File(uri).write(bytes);
  return uri;
}

beforeEach(() => {
  fileSystem.__reset();
});

describe('sanitizePickedAttachment — #7344 시험 자료 전수 및 줄이기 규칙 (#7346)', () => {
  it.each([
    ['photo-gps-meta.jpg', 'image/jpeg', 1],
    ['photo-gps-meta.png', 'image/png', 1],
    ['photo-gps-meta.webp', 'image/webp', 1],
    ['anim-gps-meta.webp', 'image/webp', 3],
    ['anim-gps-meta.gif', 'image/gif', 3],
  ] as const)(
    '%s: 무손실 정리 뒤 표지 0건 · 프레임 수 %d 유지 · evaluateSanitizeResult 통과',
    async (filename, mime, expectedFrames) => {
      const before = loadFixture(filename);
      expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

      const uri = writeInputFile(filename, before);
      const transcode = jest.fn();
      const outcome = await sanitizePickedAttachment(
        {
          uri,
          name: filename,
          mime,
          sizeBytes: before.length,
          sizeKnown: true,
          uploadSource: 'library',
        },
        {transcode},
      );

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.rewritten).toBe(true);
      expect(transcode).not.toHaveBeenCalled();

      const after = await new File(outcome.file.uri).bytes();
      expect(inspectImageMarkers(after).count).toBe(0);

      const evaluation = evaluateSanitizeResult(before, after);
      expect(evaluation.passed).toBe(true);
      expect(evaluation.afterFrameCount).toBe(expectedFrames);
      expect(outcome.declaredSize).toEqual(evaluation.afterDisplay);
    },
  );

  it('HEIC: JPEG 품질 0.8로 변환한 뒤 잔여 표지까지 제거해 표지 0건으로 만든다', async () => {
    const before = loadFixture('photo-gps-meta.heic');
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);
    const beforeInfo = parseImageBinaryInfo(before);
    expect(beforeInfo.format).toBe('heic');

    // 네이티브 변환기가 EXIF를 남긴 JPEG를 돌려줘도 후처리 스트리퍼가 표지를 0건으로 지운다.
    const dirtyJpeg = loadFixture('photo-gps-meta.jpg');
    const calls: NativeTranscodeRequest[] = [];
    const transcode = jest.fn(async (req: NativeTranscodeRequest) => {
      calls.push(req);
      return makeJpegWithDimensions(dirtyJpeg, req.targetWidth, req.targetHeight);
    });

    const uri = writeInputFile('photo-gps-meta.heic', before);
    const outcome = await sanitizePickedAttachment(
      {
        uri,
        name: 'IMG_0412.HEIC',
        mime: 'image/heic',
        sizeBytes: before.length,
        sizeKnown: true,
        uploadSource: 'library',
      },
      {transcode},
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      format: 'jpeg',
      quality: CAMERA_PHOTO_JPEG_QUALITY,
      targetWidth: beforeInfo.displayWidth,
      targetHeight: beforeInfo.displayHeight,
    });
    expect(outcome.file.mime).toBe('image/jpeg');
    expect(outcome.file.name).toBe('IMG_0412.jpg');

    const after = await new File(outcome.file.uri).bytes();
    expect(inspectImageMarkers(after).count).toBe(0);
    expect(evaluateSanitizeResult(before, after).passed).toBe(true);
  });

  it('세로 EXIF 6 JPEG는 표시 크기(16×24)로 방향을 구워 표지 0건·방향 없음으로 만든다', async () => {
    const before = loadFixture('portrait-orientation-6.jpg');
    const beforeInfo = parseImageBinaryInfo(before);
    expect(beforeInfo.exifOrientation).toBe(6);
    expect(beforeInfo.displayWidth).toBe(16);
    expect(beforeInfo.displayHeight).toBe(24);

    const cleanBaked = loadFixture('clean/portrait-baked-16x24.jpg');
    const transcode = jest.fn(async (req: NativeTranscodeRequest) => {
      expect(req.targetWidth).toBe(16);
      expect(req.targetHeight).toBe(24);
      expect(req.format).toBe('jpeg');
      return cleanBaked;
    });

    const uri = writeInputFile('portrait-orientation-6.jpg', before);
    const outcome = await sanitizePickedAttachment(
      {
        uri,
        name: 'portrait.jpg',
        mime: 'image/jpeg',
        sizeBytes: before.length,
        sizeKnown: true,
        uploadSource: 'camera',
      },
      {transcode},
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(transcode).toHaveBeenCalledTimes(1);

    const after = await new File(outcome.file.uri).bytes();
    const evaluation = evaluateSanitizeResult(before, after);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.orientationBaked).toBe(true);
    expect(evaluation.afterOrientation).toBeNull();
    expect(evaluation.afterDisplay).toEqual({width: 16, height: 24});
    expect(outcome.declaredSize).toEqual({width: 16, height: 24});
  });

  it('줄이기: 카메라 4032×3024 JPEG는 2560×1920 · JPEG 품질 0.8로 줄인다', async () => {
    const before = makeJpegWithDimensions(loadFixture('photo-gps-meta.jpg'), 4032, 3024);
    const cleanBase = loadFixture('clean/photo-clean.jpg');
    const transcode = jest.fn(async (req: NativeTranscodeRequest) =>
      makeJpegWithDimensions(cleanBase, req.targetWidth, req.targetHeight),
    );

    const uri = writeInputFile('camera-4032.jpg', before);
    const outcome = await sanitizePickedAttachment(
      {
        uri,
        name: 'IMG_4032.JPG',
        mime: 'image/jpeg',
        sizeBytes: before.length,
        sizeKnown: true,
        uploadSource: 'camera',
      },
      {transcode},
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(transcode).toHaveBeenCalledWith({
      uri,
      targetWidth: CAMERA_PHOTO_MAX_LONG_EDGE,
      targetHeight: 1920,
      format: 'jpeg',
      quality: CAMERA_PHOTO_JPEG_QUALITY,
    });
    expect(outcome.declaredSize).toEqual({width: 2560, height: 1920});

    const after = await new File(outcome.file.uri).bytes();
    const evaluation = evaluateSanitizeResult(before, after, {
      expectedDimensions: {width: 2560, height: 1920},
    });
    expect(evaluation.passed).toBe(true);
  });

  it('줄이기 예외: 긴 변 2560 이하 · PNG · 스크린샷 JPEG는 화소 수와 형식을 그대로 두고 정리만 한다', async () => {
    const transcode = jest.fn();

    // 1) 긴 변 2560 이하 카메라 JPEG
    const withinEdge = makeJpegWithDimensions(loadFixture('photo-gps-meta.jpg'), 2560, 1440);
    const withinRes = await sanitizePickedAttachment(
      {
        uri: writeInputFile('within-2560.jpg', withinEdge),
        name: 'IMG_2560.JPG',
        mime: 'image/jpeg',
        sizeBytes: withinEdge.length,
        sizeKnown: true,
        uploadSource: 'camera',
      },
      {transcode},
    );
    expect(withinRes.ok).toBe(true);
    if (withinRes.ok) expect(withinRes.declaredSize).toEqual({width: 2560, height: 1440});

    // 2) 큰 PNG (4032×3024)
    const bigPng = makePngWithDimensions(loadFixture('photo-gps-meta.png'), 4032, 3024);
    const pngRes = await sanitizePickedAttachment(
      {
        uri: writeInputFile('big-4032.png', bigPng),
        name: 'diagram.png',
        mime: 'image/png',
        sizeBytes: bigPng.length,
        sizeKnown: true,
        uploadSource: 'library',
      },
      {transcode},
    );
    expect(pngRes.ok).toBe(true);
    if (pngRes.ok) {
      expect(pngRes.file.mime).toBe('image/png');
      expect(pngRes.declaredSize).toEqual({width: 4032, height: 3024});
    }

    // 3) 스크린샷 표시 큰 JPEG (4032×3024)
    const bigShot = makeJpegWithDimensions(loadFixture('photo-gps-meta.jpg'), 4032, 3024);
    const shotRes = await sanitizePickedAttachment(
      {
        uri: writeInputFile('screenshot-4032.jpg', bigShot),
        name: 'Screenshot.jpg',
        mime: 'image/jpeg',
        sizeBytes: bigShot.length,
        sizeKnown: true,
        uploadSource: 'library',
        isScreenshot: true,
      },
      {transcode},
    );
    expect(shotRes.ok).toBe(true);
    if (shotRes.ok) {
      expect(shotRes.file.mime).toBe('image/jpeg');
      expect(shotRes.declaredSize).toEqual({width: 4032, height: 3024});
    }

    expect(transcode).not.toHaveBeenCalled();
  });

  it('「파일」 길(uploadSource: file)로 보낸 사진도 원본을 보존하고 정리한 사본을 보낸다', async () => {
    const before = loadFixture('photo-gps-meta.jpg');
    const uri = writeInputFile('as-file.jpg', before);
    const picked: PickedAttachmentFile = {
      uri,
      name: 'photo-gps-meta.jpg',
      mime: 'image/jpeg',
      sizeBytes: before.length,
      sizeKnown: true,
      uploadSource: 'file',
    };

    const outcome = await sanitizePickedAttachment(picked);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rewritten).toBe(true);
    expect(outcome.file.uri).not.toBe(uri);

    const after = await new File(outcome.file.uri).bytes();
    expect(inspectImageMarkers(after).count).toBe(0);
    expect(await new File(uri).bytes()).toEqual(before);
  });

  it.each(['file', 'share'] as const)('%s 경로의 HEIC는 그림을 다시 압축하지 않는다', async source => {
    const before = loadFixture('photo-gps-meta.heic');
    const uri = writeInputFile('sample.heic', before);
    const outcome = await sanitizePickedAttachment({
      uri, name: 'sample.heic', mime: 'image/heic', sizeBytes: before.length,
      sizeKnown: true, uploadSource: source,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const after = await new File(outcome.file.uri).bytes();
    expect(outcome.file.mime).toBe('image/heic');
    expect(inspectImageMarkers(after).count).toBe(0);
    expect(parseImageBinaryInfo(after).valid).toBe(true);
  });

  it.each([
    ['application/pdf', '%PDF-1.7'],
    ['application/zip', 'PK\x03\x04'],
    ['video/mp4', '\0\0\0\x10ftypmp42\0\0\0\0'],
  ])('%s 첨부는 같은 파일을 쓴다', async (mime, header) => {
    const data = new Uint8Array(Buffer.from(header));
    const uri = writeInputFile('other', data);
    const picked: PickedAttachmentFile = {
      uri, name: 'other', mime, sizeBytes: data.length, sizeKnown: true, uploadSource: 'file',
    };
    const result = await sanitizePickedAttachment(picked);
    expect(result.ok && result.file).toBe(picked);
    expect(await new File(uri).bytes()).toEqual(data);
  });

  it('깨진 사진(corrupt.jpg)과 변환 실패는 ok: false 로 거절한다(원본 폴백 없음)', async () => {
    const corrupt = loadFixture('corrupt.jpg');
    const corruptOutcome = await sanitizePickedAttachment({
      uri: writeInputFile('corrupt.jpg', corrupt),
      name: 'corrupt.jpg',
      mime: 'image/jpeg',
      sizeBytes: corrupt.length,
      sizeKnown: true,
      uploadSource: 'camera',
    });
    expect(corruptOutcome).toEqual({ok: false, reason: 'invalid-image'});

    const heic = loadFixture('photo-gps-meta.heic');
    const failOutcome = await sanitizePickedAttachment(
      {
        uri: writeInputFile('fail.heic', heic),
        name: 'fail.heic',
        mime: 'image/heic',
        sizeBytes: heic.length,
        sizeKnown: true,
        uploadSource: 'library',
      },
      {
        transcode: async () => {
          throw new Error('decoder crashed');
        },
      },
    );
    expect(failOutcome).toEqual({ok: false, reason: 'transcode-failed'});
  });
});

describe('sanitizeVideoPosterBytes — 영상 포스터 정리 (ADR-0151 증보 5 · #7346)', () => {
  it('EXIF·GPS·XMP·꼬리 바이트가 든 JPEG · WebP 포스터에서 표지를 0건으로 지운다', () => {
    for (const fixture of ['photo-gps-meta.jpg', 'photo-gps-meta.webp'] as const) {
      const before = loadFixture(fixture);
      expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

      const cleaned = sanitizeVideoPosterBytes(before);
      expect(cleaned).not.toBeNull();
      expect(inspectImageMarkers(cleaned!).count).toBe(0);
      expect(parseImageBinaryInfo(cleaned!).valid).toBe(true);
    }
  });

  it('깨진 포스터 바이트는 null로 거절한다', () => {
    expect(sanitizeVideoPosterBytes(loadFixture('corrupt.jpg'))).toBeNull();
  });
});
