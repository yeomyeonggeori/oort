import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';

// =============================================================================
// 폰(`clients/mobile/src`)에서 파일을 서버로 보내는 자리 전수 대조 (#7365).
//
// 목적:
// - 첨부 올리기 전송(`createAttachmentUpload` · `putAttachmentBytes`)이나
//   네이티브/multipart 업로드(`createUploadTask` · `uploadAsync` · `UploadType.*` ·
//   `new FormData`)가 새로 생기면 즉시 빨강으로 알린다.
// - 전송 공용 모듈(`uploadTransport.ts`)을 제외한 모든 파일 올리기 자리가
//   공용 정리 진입점(`sanitizePickedAttachment` 또는 `stripImageMetadata` +
//   `inspectImageMarkers`)을 실제로 호출함을 코드 수준에서 보증한다.
// =============================================================================

const MOBILE_SRC_ROOT = join(__dirname, '..', 'src');

/** 파일 바이트를 서버로 올리는 호출 패턴(주석 제거 뒤 검사). */
const FILE_UPLOAD_CALL_PATTERNS: readonly RegExp[] = [
  /\bcreateUploadTask\s*\(/,
  /\buploadAsync\s*\(/,
  /\bUploadType\.(?:MULTIPART|BINARY_CONTENT)\b/,
  /\bputAttachmentBytes\s*\(/,
  /\bcreateAttachmentUpload\s*\(/,
  /\bnew\s+FormData\s*\(/,
];

interface UploadSiteContract {
  /** 공용 전송 모듈인지(직접 올리기 호출부가 아니라 아래 호출부들이 거치는 전송 층). */
  readonly kind: 'transport' | 'caller';
  /** 호출부라면 반드시 실행 코드에 존재해야 하는 정리 진입점 호출 패턴. */
  readonly requiredSanitizeCalls: readonly RegExp[];
}

/**
 * 현재 승인된 파일 올리기 자리 목록(`clients/mobile/src` 기준 상대 경로).
 * 새 업로드 경로를 추가할 때는 먼저 사진 정리(#7344 · #7346)를 연결하고 이 목록에 등록한다.
 */
const KNOWN_UPLOAD_SITES: Readonly<Record<string, UploadSiteContract>> = {
  'features/attachments/uploadTransport.ts': {
    kind: 'transport',
    requiredSanitizeCalls: [],
  },
  'features/attachments/draftStore.ts': {
    kind: 'caller',
    requiredSanitizeCalls: [/\bsanitizePickedAttachment\s*\(/],
  },
  'features/expressions/makeFlow.ts': {
    kind: 'caller',
    requiredSanitizeCalls: [/\bsanitizePickedAttachment\s*\(/],
  },
  'features/expressions/transport.ts': {
    kind: 'caller',
    requiredSanitizeCalls: [/\bsanitizePickedAttachment\s*\(/],
  },
  'features/profile/avatarPhotoNative.ts': {
    kind: 'caller',
    requiredSanitizeCalls: [
      /\bstripImageMetadata\s*\(/,
      /\binspectImageMarkers\s*\(/,
    ],
  },
};

/** 한 줄 주석(`//`)과 블록 주석(`/* ... *\/`)을 걷어내 주석 속 식별자 오탐/누락을 막는다. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

function hasFileUploadCall(codeWithoutComments: string): boolean {
  return FILE_UPLOAD_CALL_PATTERNS.some(pattern =>
    pattern.test(codeWithoutComments),
  );
}

describe('clients/mobile/src 파일 올리기 자리 전수 대조 (#7365)', () => {
  it('파일을 서버로 보내는 모든 자리가 목록과 정확히 일치하고, 사진이 지날 수 있는 길 중 미정리 길이 0건이다', () => {
    const files = collectSourceFiles(MOBILE_SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const discovered = new Map<string, string>();
    for (const fullPath of files) {
      const rel = relative(MOBILE_SRC_ROOT, fullPath).replace(/\\/g, '/');
      const code = stripComments(readFileSync(fullPath, 'utf8'));
      if (hasFileUploadCall(code)) {
        discovered.set(rel, code);
      }
    }

    // 1) 새 업로드 자리가 생기거나 목록과 어긋나면 즉시 빨강.
    const discoveredPaths = [...discovered.keys()].sort();
    const expectedPaths = Object.keys(KNOWN_UPLOAD_SITES).sort();
    expect(discoveredPaths).toEqual(expectedPaths);

    // 2) 공용 전송 층을 제외한 모든 업로드 호출부가 정리 진입점을 실제로 호출한다.
    const unsanitized: string[] = [];
    for (const [rel, contract] of Object.entries(KNOWN_UPLOAD_SITES)) {
      if (contract.kind === 'transport') continue;
      const code = discovered.get(rel);
      expect(code).toBeDefined();
      const missing = contract.requiredSanitizeCalls.some(
        pattern => !pattern.test(code ?? ''),
      );
      if (missing) unsanitized.push(rel);
    }
    expect(unsanitized).toEqual([]);
  });

  it('검사기 자체 대조: 주석만 있는 파일은 제외하고, 새 multipart·바이너리 업로드는 잡는다', () => {
    expect(
      hasFileUploadCall(
        stripComments('// putAttachmentBytes(url, uri) /* createUploadTask() */'),
      ),
    ).toBe(false);
    expect(hasFileUploadCall(stripComments('const fd = new FormData();'))).toBe(
      true,
    );
    expect(
      hasFileUploadCall(
        stripComments('new File(uri).createUploadTask(url, opts);'),
      ),
    ).toBe(true);
    expect(
      hasFileUploadCall(stripComments('putAttachmentBytes(url, uri, mime, cb);')),
    ).toBe(true);
  });
});
