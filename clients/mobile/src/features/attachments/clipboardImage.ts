import * as Clipboard from 'expo-clipboard';
import {Directory, File, Paths} from 'expo-file-system';

import type {NativePastedImage} from './pasteInput';
import type {PickedAttachmentFile} from './picker';
import {COPY_DIRECTORIES, PASTED_FILE_PREFIX} from './tempNames';

// =============================================================================
// 클립보드의 그림 → 첨부 파일 (#6367 시안 9 V2 · #6589 시안 9 V1 공용 도우미)
//
// 이 파일이 클립보드에 닿는 방법은 둘뿐이다.
//   1. `clipboardHasImage` — 그림이 **있는지만** 묻는다(`UIPasteboard.hasImages`). 내용은 읽지 않고, iOS 의
//      「붙여넣기 허용」 알림이 서지 않는다. 부르는 곳은 첨부 메뉴를 **여는 순간** 하나뿐이다(`Composer`).
//   2. 사람의 붙여넣기 동작 안에서 건네진 그림 — 첨부 메뉴 시스템 단추(`pastedImageToFile`) 또는
//      입력창 로컬 네이티브 모듈(`nativePastedImageToFile`)이 만든 임시 파일을 공용 도우미
//      `attachPastedFiles`(`draftStore.ts`)로 지금의 첨부 흐름에 넣는다.
//
// `Clipboard.getImageAsync` 같은 「앱이 스스로 읽는」 함수는 여기에도 어디에도 부르지 않는다 — 그 읽기는
// 허용 알림을 세운다.
// =============================================================================

/** 「있는지」 물음의 답을 기다리는 상한. 넘으면 「없음」으로 접어 메뉴가 늦지 않게 한다. */
export const CLIPBOARD_ASK_TIMEOUT_MS = 250;

/** 클립보드에 그림이 있는가. 내용은 읽지 않는다. 못 물으면(모듈 없음 · 오류 · 시간 초과) `false`. */
export async function clipboardHasImage(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    if (typeof Clipboard.hasImageAsync !== 'function') return false;
    if (Clipboard.isPasteButtonAvailable !== true) return false;
    const answer = await Promise.race<boolean>([
      Clipboard.hasImageAsync(),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => {
          timer = null;
          resolve(false);
        }, CLIPBOARD_ASK_TIMEOUT_MS);
      }),
    ]);
    return answer === true;
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const DATA_URI = /^data:(image\/(?:png|jpeg));base64,/;

/** 단추가 건넨 `data:image/png;base64,…` 를 바이트로. 모양이 다르면 `null`. */
function decodeDataUri(
  data: string,
): {mime: string; extension: string; bytes: Uint8Array} | null {
  const head = DATA_URI.exec(data);
  if (head === null) return null;
  const binary = atob(data.slice(head[0].length));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return {
    mime: head[1],
    extension: head[1] === 'image/png' ? 'png' : 'jpg',
    bytes,
  };
}

/** 이름에 쓰는 시각 — `20261206-141503`. */
function stamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/**
 * 붙여넣기 단추의 답(`data` = 접두어 붙은 base64)을 캐시 파일 하나로 저장해 첨부 입력으로 돌려준다.
 * 그림이 아니거나 저장에 실패하면 `null` — 부르는 쪽이 「못 붙였다」를 말한다. 만든 파일은
 * `temporary` 로 표시해 `draftStore` 가 첨부를 빼거나 보낸 뒤 지운다.
 */
export function pastedImageToFile(
  payload: {type: string; data?: string},
  now: Date = new Date(),
): PickedAttachmentFile | null {
  if (payload.type !== 'image' || typeof payload.data !== 'string') return null;
  let file: File | null = null;
  try {
    const decoded = decodeDataUri(payload.data);
    if (decoded === null || decoded.bytes.length === 0) return null;
    const name = `image-${stamp(now)}.${decoded.extension}`;
    file = new File(
      Paths.cache,
      `${PASTED_FILE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`,
    );
    file.write(decoded.bytes);
    return {
      uri: file.uri,
      name,
      mime: decoded.mime,
      sizeBytes: decoded.bytes.length,
      sizeKnown: true,
      temporary: true,
      uploadSource: 'picker',
    };
  } catch {
    if (file !== null) {
      try {
        file.delete();
      } catch {
        // 쓰기 도중 실패해 파일이 안 만들어졌거나 지울 수 없다 — 캐시 폴더라 OS가 정리한다.
      }
    }
    return null;
  }
}

/**
 * 첨부가 캐시에 둔 사본을 모두 지운다: 앱을 켤 때(#6589)와 세션이 끝날 때(#4253, `clearAllAttachmentDrafts`). 첨부 초안은
 * 메모리에만 있으므로 두 때 모두 남아 있는 것은 주인이 없다. 던지지 않는다 — 못 지운 것은 다음 시작이 다시 지운다. 지운 개수를 돌려준다.
 *
 * `keep` 은 이 폰에 남은 다른 계정이 올리려고 든 파일의 주소다(#4289). 이름만 견준다: 이름은 고를 때마다 새로 짓는 것이고, 앞의 폴더는 같은 곳도
 * 다르게 적혀 온다.
 */
export function removeLeftoverAttachFilesSync(keep: readonly string[] = []): number {
  const kept = new Set(keep.flatMap(uri => uri.split('/')));
  const nameOf = (item: Directory | File) => item.uri.replace(/\/+$/, '').split('/').pop() ?? '';
  let removed = 0;
  const remove = (item: Directory | File) => {
    try {
      item.delete();
      removed += 1;
    } catch {
      // 다음 시작이 다시 지운다.
    }
  };
  try {
    for (const name of COPY_DIRECTORIES) {
      const copies = new Directory(Paths.cache, name);
      if (!copies.exists) continue;
      if (!kept.has(name)) remove(copies);
      else for (const item of copies.list()) if (!kept.has(nameOf(item))) remove(item);
    }
    for (const item of Paths.cache.list()) {
      const name = nameOf(item);
      if (name.startsWith(PASTED_FILE_PREFIX) && !kept.has(name)) remove(item);
    }
  } catch {
    // 폴더를 못 읽으면 다음 시작이 다시 본다.
  }
  return removed;
}

/** 사람이 폰에서 나갔다: 고르거나 붙인 것의 사본을 지운다(#4289). 우리 캐시 폴더에 선 것만이고, 그 밖의 곳에 있는 파일은 건드리지 않는다. */
export function discardAttachCopy(file: PickedAttachmentFile): void {
  const folders: readonly string[] = COPY_DIRECTORIES;
  if (file.uri.split('/').some(part => folders.includes(part))) discardTemporaryFile({...file, temporary: true});
}

/** 임시 파일(`temporary`)이면 지운다. 사람이 고른 파일은 건드리지 않는다. 실패는 삼킨다(캐시 폴더라 OS가 정리한다). */
export function discardTemporaryFile(file: PickedAttachmentFile): void {
  if (file.temporary !== true) return;
  try {
    new File(file.uri).delete();
  } catch {
    // 이미 없거나 지울 수 없다 — 캐시 폴더라 시스템이 치운다.
  }
}

/**
 * 입력창 네이티브 모듈(`MomoPasteNative`)이 캐시에 저장한 그림 하나를 `PickedAttachmentFile` 로 정규화한다(#6589).
 * 주소·종류·크기가 어긋나면 임시 파일을 지우고 `null` 을 돌려준다.
 */
export function nativePastedImageToFile(
  item: NativePastedImage,
): PickedAttachmentFile | null {
  const uri = typeof item.uri === 'string' ? item.uri.trim() : '';
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const mime = typeof item.mime === 'string' ? item.mime.trim().toLowerCase() : '';
  if (uri === '' || name === '' || !mime.startsWith('image/') || mime.startsWith('image/svg')) {
    if (uri !== '') {
      discardTemporaryFile({
        uri,
        name: name || 'image',
        mime: mime || 'application/octet-stream',
        sizeBytes: 0,
        sizeKnown: false,
        temporary: true,
      });
    }
    return null;
  }

  let sizeBytes =
    typeof item.sizeBytes === 'number' &&
    Number.isFinite(item.sizeBytes) &&
    item.sizeBytes > 0
      ? Math.round(item.sizeBytes)
      : 0;
  if (sizeBytes === 0) {
    try {
      const file = new File(uri);
      const measured = file.size;
      if (file.exists && Number.isFinite(measured) && measured > 0) {
        sizeBytes = measured;
      }
    } catch {
      sizeBytes = 0;
    }
  }
  if (sizeBytes <= 0) {
    discardTemporaryFile({
      uri,
      name,
      mime,
      sizeBytes: 0,
      sizeKnown: false,
      temporary: true,
    });
    return null;
  }

  return {
    uri,
    name,
    mime,
    sizeBytes,
    sizeKnown: true,
    temporary: true,
    uploadSource: 'picker',
  };
}
