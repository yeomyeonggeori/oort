import {requireOptionalNativeModule} from 'expo-modules-core';
import {Directory, File, Paths} from 'expo-file-system';

import {presentShareSheet} from '../../lib/shareSheet';
import {safeFileName} from './content';
import {extensionOf} from './photoLibrary';
import {PREVIEW_DIRECTORY} from './tempNames';

// =============================================================================
// 받은 파일의 앱 안 미리보기(QuickLook) · 다른 앱으로 열기 · 공유 사전 확인 (#6675).
//
// 네이티브 쪽은 로컬 Expo 모듈 `modules/momo-file-preview-native` (`MomoFilePreview`)다.
// Apple 내장 프레임워크(`QuickLook`, `UIKit`)만 쓰므로 외부 의존이 없다.
//
//   1. 「열기」는 먼저 `QLPreviewController`(앱 안 미리보기)로 시도한다.
//   2. QuickLook 이 미리보기할 수 없는 형식(`unsupported` — zip · bin · webm 등)은
//      `UIDocumentInteractionController.presentOpenInMenu`(「다른 앱으로 열기」)로 잇는다.
//   3. 기기에 그 형식을 열 앱이 없으면(`no_app`) 공유 시트(`presentShareSheet`)로 폴백해
//      파일 앱·AirDrop 같은 시스템 길을 열고, 그마저 못 열면 실패 이유를 화면에 남긴다.
//   4. 공유 시트(`presentShareSheet`)를 열기 전에도 `checkPresenterReady` 로 로컬 파일 존재와
//      UIScene 최상단 뷰 컨트롤러 상태를 확인해, iOS `RCTActionSheetManager` 가 조용히 창을
//      떨구고 콜백을 부르지 않는 함정을 막는다.
// =============================================================================

export interface FilePreviewFile {
  readonly uri: string;
  readonly name: string;
  readonly mime: string;
  /** 미리보기 제목 줄과 공유 제목에 쓰는 사람이 읽는 이름(`attachmentDisplayName`). */
  readonly title: string;
}

export type NativePreviewResult = 'previewed' | 'unsupported';
export type NativeOpenInResult = 'opened' | 'no_app';

interface MomoFilePreviewNative {
  checkPresenterReady(uri: string): Promise<boolean>;
  previewFile(uri: string, title: string): Promise<NativePreviewResult>;
  openInOtherApp(uri: string, title: string): Promise<NativeOpenInResult>;
}

const nativePreviewModule =
  requireOptionalNativeModule<MomoFilePreviewNative>('MomoFilePreview');

export type OpenFileOutcome =
  | {kind: 'previewed'}
  | {kind: 'opened_other_app'}
  | {kind: 'shared_fallback'}
  | {kind: 'failed'; reason: 'missing' | 'no_app' | 'open_failed'};

export interface FilePreviewPorts {
  fileExists(uri: string): boolean;
  checkPresenterReady(uri: string): Promise<void>;
  previewFile(uri: string, title: string): Promise<NativePreviewResult>;
  openInOtherApp(uri: string, title: string): Promise<NativeOpenInResult>;
  shareFile(file: FilePreviewFile): Promise<void>;
  preparePreviewFile(file: FilePreviewFile): Promise<{uri: string; cleanup?: () => void}>;
}

/**
 * 확장자가 없는 파일이 QuickLook 에서 제 형식으로 읽히도록 MIME → 확장자 표를 둔다.
 * 이미 확장자가 있는 파일은 원본 캐시 파일 그대로 쓴다(사본 0).
 */
const PREVIEW_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'application/json': 'json',
  'application/rtf': 'rtf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
};

function mimeEssence(mime: string): string {
  return mime.trim().toLowerCase().split(';')[0]?.trim() ?? '';
}

/** 파일 이름에 확장자가 없고 MIME 이 알려진 미리보기 형식이면 그 확장자를 돌려준다. */
export function previewExtension(mime: string, name: string): string | null {
  if (extensionOf(name) !== '') return null;
  return PREVIEW_EXTENSIONS[mimeEssence(mime)] ?? null;
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const code = (error as {code?: unknown}).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

function isLocalFileUri(uri: string): boolean {
  return uri.trim().toLowerCase().startsWith('file:');
}

let previewCopySeq = 0;

export const nativeFilePreviewPorts: FilePreviewPorts = {
  fileExists(uri) {
    if (!isLocalFileUri(uri)) return false;
    try {
      return new File(uri).exists;
    } catch {
      return false;
    }
  },
  async checkPresenterReady(uri) {
    if (!this.fileExists(uri)) {
      throw Object.assign(new Error('file missing'), {code: 'ERR_FILE_MISSING'});
    }
    if (nativePreviewModule !== null) {
      await nativePreviewModule.checkPresenterReady(uri);
    }
  },
  async previewFile(uri, title) {
    if (nativePreviewModule === null) return 'unsupported';
    return nativePreviewModule.previewFile(uri, title);
  },
  async openInOtherApp(uri, title) {
    if (nativePreviewModule === null) return 'no_app';
    return nativePreviewModule.openInOtherApp(uri, title);
  },
  async shareFile(file) {
    await this.checkPresenterReady(file.uri);
    await presentShareSheet({
      title: file.title,
      url: file.uri,
    });
  },
  async preparePreviewFile(file) {
    const ext = previewExtension(file.mime, file.name);
    if (ext === null) return {uri: file.uri};
    const dir = new Directory(Paths.cache, PREVIEW_DIRECTORY);
    if (!dir.exists) {
      dir.create({intermediates: true, idempotent: true});
    }
    const base = safeFileName(file.name);
    previewCopySeq += 1;
    const temp = new File(dir, `${Date.now()}-${previewCopySeq}-${base}.${ext}`);
    await new File(file.uri).copy(temp);
    return {
      uri: temp.uri,
      cleanup: () => {
        try {
          if (temp.exists) temp.delete();
        } catch {
          // 임시 사본 정리 실패는 미리보기 결과를 바꾸지 않는다.
        }
      },
    };
  },
};

let overridePorts: FilePreviewPorts | null = null;

/** 현재 활성 미리보기 포트. 앱은 `nativeFilePreviewPorts`, 시험은 주입 포트를 쓴다. */
export function currentFilePreviewPorts(): FilePreviewPorts {
  return overridePorts ?? nativeFilePreviewPorts;
}

/** 시험 전용: 미리보기·다른 앱 열기·공유 포트를 바꿔 끼운다. */
export function setFilePreviewPortsForTest(ports: FilePreviewPorts | null): void {
  overridePorts = ports;
}

/**
 * 이미 내려받은 파일 한 건을 연다.
 *   1. 파일이 캐시에 없으면 `failed(missing)`(호출부가 투명하게 다시 받거나 실패를 안내한다).
 *   2. 앱 안 미리보기(`previewFile`) → 지원하면 `previewed`.
 *   3. 미지원(`unsupported`) → 다른 앱으로 열기(`openInOtherApp`) → 열리면 `opened_other_app`.
 *   4. 열 수 있는 앱이 없으면(`no_app`) → 공유 시트(`shareFile`) 폴백 → 열리면 `shared_fallback`,
 *      그마저 실패하면 `failed(no_app)`.
 *   5. 그 밖의 예외는 `failed(open_failed)` — 절대 조용히 넘어가지 않는다.
 */
export async function openDownloadedFile(
  file: FilePreviewFile,
  ports: FilePreviewPorts = currentFilePreviewPorts(),
): Promise<OpenFileOutcome> {
  if (!ports.fileExists(file.uri)) {
    return {kind: 'failed', reason: 'missing'};
  }
  let prepared: {uri: string; cleanup?: () => void};
  try {
    prepared = await ports.preparePreviewFile(file);
  } catch (error) {
    return {
      kind: 'failed',
      reason: errorCodeOf(error) === 'ERR_FILE_MISSING' ? 'missing' : 'open_failed',
    };
  }
  try {
    const preview = await ports.previewFile(prepared.uri, file.title);
    if (preview === 'previewed') {
      return {kind: 'previewed'};
    }
    const opened = await ports.openInOtherApp(prepared.uri, file.title);
    if (opened === 'opened') {
      return {kind: 'opened_other_app'};
    }
    try {
      await ports.shareFile({...file, uri: prepared.uri});
      return {kind: 'shared_fallback'};
    } catch (shareError) {
      return {
        kind: 'failed',
        reason: errorCodeOf(shareError) === 'ERR_FILE_MISSING' ? 'missing' : 'no_app',
      };
    }
  } catch (error) {
    return {
      kind: 'failed',
      reason: errorCodeOf(error) === 'ERR_FILE_MISSING' ? 'missing' : 'open_failed',
    };
  } finally {
    prepared.cleanup?.();
  }
}

/** 이미 내려받은 파일을 공유 시트로 연다. 조용히 실패하지 않고 결과를 돌려준다. */
export async function shareDownloadedFile(
  file: FilePreviewFile,
  ports: FilePreviewPorts = currentFilePreviewPorts(),
): Promise<{kind: 'shared'} | {kind: 'failed'; reason: 'missing' | 'share_failed'}> {
  if (!ports.fileExists(file.uri)) {
    return {kind: 'failed', reason: 'missing'};
  }
  try {
    await ports.shareFile(file);
    return {kind: 'shared'};
  } catch (error) {
    return {
      kind: 'failed',
      reason: errorCodeOf(error) === 'ERR_FILE_MISSING' ? 'missing' : 'share_failed',
    };
  }
}
