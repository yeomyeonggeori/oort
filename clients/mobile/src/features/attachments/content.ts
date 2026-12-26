import { rotateAfterUnauthorized, type MessageAttachment } from '@momo/core/lib/api';
import { sessionStamp } from '@momo/core/lib/sessionStamp';
import { NetworkError } from '@momo/core/lib/http';
import { apiBase, coreSession } from '@momo/core/runtime/host';
import { Directory, File, Paths } from 'expo-file-system';
import { useEffect, useState } from 'react';
import { attachmentSizeMemory } from '../../storage/measureMemory';
import type { BatchSaveItem, SaveFile } from './saveAttachment';

// =============================================================================
// 첨부 바이트의 폰 어댑터 (ADR-0151 D2 / #1681).
//
// 권한 판정은 서버의 인가 프록시가 한다. 이 파일은 Drive 주소를 알지 못하고,
// `GET …/attachments/{id}/content`에 현재 bearer를 실어 앱 캐시로 스트리밍한다.
// `fetch().arrayBuffer()`를 쓰지 않는 이유는 100MB 상한 전체를 JS heap에 한 번 더
// 올리지 않기 위해서다. ExpoFileSystem은 이 bare 앱에 Expo가 이미 링크해 둔 모듈
// (Podfile.lock의 ExpoFileSystem)이고, 이 티켓은 그 모듈을 직접 소비할 뿐 새 native
// surface를 추가하지 않는다.
// =============================================================================

const CACHE_DIRECTORY_NAME = 'oort-attachments';
const PREVIEW_CACHE_LIMIT = 60;

const cached = new Map<string, File>();
const inflight = new Map<string, Promise<File>>();
const inflightProgress = new Map<string, Set<(progress: number | null) => void>>();

// =============================================================================
// 첨부 그림의 **잰 크기** (#4455 design-review r2 H2).
//
// 한 장짜리 사진 타일(`AttachmentList` 의 `ImageTile`)은 마운트 때 비율을 모른다. 그래서 폭 280 · 16:9 자리표시로 서고,
// `Image.getSize` 가 돌아온 뒤에야 실제 비율(가로 4:3 은 280x210, 세로 3:4 는 240x320)이 된다. 같은 사진을 그리는 **새 마운트**는
// 전부 이 한 걸음을 다시 밟는다 — 보낸 사진의 메아리가 서버 사본으로 교체될 때(키가 `p-…` → `m-…` 라 새 마운트다), 기록을 읽다가
// 화면 밖에서 돌아온 행, 방에 다시 들어왔을 때. 메아리 타일이 이미 잰 크기를 서버 사본이 이어받지 못하면 교체 순간 행이
// 53~163pt 줄었다가(목록이 꼬리에 붙어 있으면 스크롤 오프셋이 되감긴다) 약 300ms 뒤 다시 자란다.
//
// 그래서 잰 크기를 **첨부 id 별로** 모듈에 둔다. 새 마운트는 첫 프레임부터 그 크기로 선다(`ImageTile` 의 `useState` 초기값).
// 미리보기 캐시(`cached`)와 같은 수명이다(앱이 사는 동안, 시험은 `resetAttachmentContentForTest`).
//
// - 키는 **첨부 id 의 소문자**다. 첨부 id 는 서버가 만든 uuid 라 워크스페이스·채널 없이도 유일하고, 코어의 `confirmsPending` 이 id 를
//   소문자로 맞춰 대조하는 것처럼(대소문자가 갈려도 같은 첨부다) 같은 규칙을 따른다. 메아리의 채널 id 와 서버 사본의 채널 id 는 쓰는 쪽이
//   다르니(경로 인자 대 서버 응답) 키에 넣지 않는다.
// - 항목은 숫자 두 개라 미리보기 캐시(파일 60개)보다 훨씬 넉넉히 둔다. 오래된 것부터 잊는다 — 잊히면 한 번 더 재면 되는 값이다.
// - 실패는 적지 않는다. 못 잰 그림은 다음 마운트가 다시 시도한다.
// =============================================================================

/** 잰 크기 저장소의 상한(항목은 숫자 둘이라 미리보기 캐시보다 넉넉하다). 시험이 경계를 읽는다. */
export const MEASURED_SIZE_LIMIT = 500;

export interface MeasuredSize {
  readonly width: number;
  readonly height: number;
}

const measuredSizes = new Map<string, MeasuredSize>();

const sizeKey = (attachmentId: string): string => attachmentId.toLowerCase();

/**
 * 이 첨부의 잰 크기. 아직 못 쟀으면 `null`. 같은 크기는 **같은 객체**를 돌려준다(상태 갱신이 비교만으로 끝난다).
 * 앱이 사는 동안의 지도(`measuredSizes`)에 없으면 **기기에 기억해 둔 값**(`attachmentSizeMemory`, #5451)을 읽는다 — 앱을 다시 켠 뒤 들어간
 * 대화도 사진이 첫 프레임부터 제 비율로 선다.
 */
export function measuredAttachmentSize(attachmentId: string): MeasuredSize | null {
  const key = sizeKey(attachmentId);
  const known = measuredSizes.get(key);
  if (known !== undefined) return known;
  const remembered = attachmentSizeMemory.get(key);
  if (remembered === null) return null;
  const size: MeasuredSize = { width: remembered[0], height: remembered[1] };
  measuredSizes.set(key, size);
  return size;
}

/** 잰 크기를 적는다. 유한하고 0보다 큰 가로·세로만 받는다(그림이 아닌 값이 자리를 굳히지 않게). */
export function rememberAttachmentSize(
  attachmentId: string,
  width: number,
  height: number,
): MeasuredSize | null {
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) {
    return null;
  }
  const key = sizeKey(attachmentId);
  const earlier = measuredAttachmentSize(attachmentId);
  if (earlier !== null && earlier.width === width && earlier.height === height) {
    return earlier;
  }
  attachmentSizeMemory.set(key, [width, height]);
  const size: MeasuredSize = { width, height };
  measuredSizes.delete(key);
  measuredSizes.set(key, size);
  while (measuredSizes.size > MEASURED_SIZE_LIMIT) {
    const oldest = measuredSizes.keys().next();
    if (oldest.done) break;
    measuredSizes.delete(oldest.value);
  }
  return size;
}

export type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; uri: string }
  | { status: 'failed' };

// 받은 파일 · 진행 중 요청은 **계정 · 로그인 세대마다** 따로다(#6244): 열쇠 머리에 지금 세션의 멤버를 넣고, 세션 경계
// (`forgetAttachmentContent` — 로그아웃 · 만료 · 계정 교체)에서 세대를 올려 둘 다 비운다. 경계 전에 떠난 요청의 답은 다음 세대의
// 자리에 남지 않는다. 같은 폰의 다음 계정이 앞 계정의 파일 · 진행 중 요청을 이어받지 않는다.
let contentGeneration = 0;
const channelGenerations = new Map<string, number>();
const forgottenListeners = new Set<() => void>();

/**
 * 세션 경계: 받은 파일 · 진행 중 요청을 모두 놓고 세대를 올린다. 이 기억 위에 선 다른 기억(세팅 카드)도 함께 비운다.
 * 받은 파일은 폴더째 지운다(#4253): 이번 실행이 기억하지 않는, 앞선 실행이 받은 것까지. 영상 포스터도 같은 폴더다(`videoContent.ts`).
 * 앱을 켤 때도 부른다(`App.tsx`): 앞선 실행이 받은 파일은 다시 쓰이지 않는다.
 */
export function forgetAttachmentContent(): void {
  contentGeneration += 1;
  channelGenerations.clear();
  cached.clear();
  inflight.clear();
  inflightProgress.clear();
  try {
    const received = new Directory(Paths.cache, CACHE_DIRECTORY_NAME);
    if (received.exists) received.delete();
  } catch {
    // 못 지운 것은 다음 세션 경계가 다시 지운다.
  }
  for (const listener of forgottenListeners) listener();
}

function channelCachePrefix(workspaceId: string, channelId: string): string {
  const account = sessionStamp().member ?? '-';
  return `${account}|${workspaceId}:${channelId}:`.toLowerCase();
}

/** 특정 대화의 열람 회수 시 해당 대화의 캐시 파일을 메모리·디스크에서 비우고 진행 중 답이 다시 쓰이지 않게 막는다(#7901). */
export function forgetChannelAttachmentContent(workspaceId: string, channelId: string): void {
  const prefix = channelCachePrefix(workspaceId, channelId);
  channelGenerations.set(prefix, (channelGenerations.get(prefix) ?? 0) + 1);
  for (const [key, file] of cached) {
    if (!key.startsWith(prefix)) continue;
    if (file.exists) file.delete();
    cached.delete(key);
  }
}

/** `forgetAttachmentContent`가 불릴 때 같이 비울 기억. */
export function subscribeAttachmentContentForgotten(listener: () => void): () => void {
  forgottenListeners.add(listener);
  return () => {
    forgottenListeners.delete(listener);
  };
}

function cacheKey(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
): string {
  const account = sessionStamp().member ?? '-';
  // 대소문자를 가리지 않는다(#4455 design-review r3 L13). 워크스페이스·채널·첨부 id 는 uuid 이고, 같은 사진을 그리는 두 마운트가 이 값을
  // 서로 다른 곳에서 받는다 — 보낸 사진의 메아리는 화면의 경로 인자에서, 서버 사본은 서버 응답에서. 대소문자만 달라도 같은 파일이다
  // (코어 `confirmsPending` 이 첨부 id 를 소문자로 맞춰 대조하는 것과 같은 규칙). 위 「잰 크기」 저장소의 키와 같은 정규화다 —
  // 둘이 어긋나면 서버 사본은 크기만 이어받고 바이트는 못 찾아 「불러오는 중」 칸으로 서서 다시 내려받는다.
  return `${account}|${workspaceId}:${channelId}:${attachmentId}`.toLowerCase();
}

export function safeFileName(name: string): string {
  // `#`·`?`·`%` 는 `file://` URL 로 넘길 때 조각·질의·이중 인코딩 함정이 되고, 선두 `.` 은 숨김 파일·상위 경로 조각이 된다(#6675).
  const cleaned = Array.from(name.normalize('NFC').replace(/[\\/:#?%]/g, '-'))
    .map(character => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127 ? '-' : character;
    })
    .join('')
    .trim()
    .replace(/^\.+/, '');
  return cleaned === '' ? 'attachment' : cleaned.slice(0, 120);
}

/** 첨부 바이트의 주소. 영상 재생(`videoContent.ts`)이 같은 주소를 쓴다(#5208). */
export function contentUrl(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
): string {
  return `${apiBase()}/v1/workspaces/${encodeURIComponent(
    workspaceId,
  )}/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(
    attachmentId,
  )}/content`;
}

/** 지금 세대. 세션을 넘겨 이어 쓰면 안 되는 기억이 열쇠에 넣는다. */
export function attachmentContentGeneration(): number {
  return contentGeneration;
}

/**
 * 받는 파일이 설 자리. 이름을 세대로 시작한다(#4253): 앞 세션의 요청이 늦게 끝나거나 늦게 실패해도, 다음 세션이 받은 같은 첨부의 파일에 닿지 않는다.
 */
export function receivingFile(name: string): File {
  const directory = new Directory(Paths.cache, CACHE_DIRECTORY_NAME);
  if (!directory.exists) {
    directory.create({ intermediates: true, idempotent: true });
  }
  return new File(directory, `${contentGeneration}-${name}`);
}

function destinationFor(attachment: Pick<MessageAttachment, 'id' | 'name'>): File {
  return receivingFile(`${attachment.id}-${safeFileName(attachment.name)}`);
}

/** 지금 세션의 bearer 머리. 바이트를 받는 모든 길(내려받기·영상 포스터·영상 소스)이 이 한 곳에서 읽는다. */
export function authHeaders(): Record<string, string> {
  const token = coreSession().getAccessToken();
  return token === null ? {} : { Authorization: `Bearer ${token}` };
}

function isUnauthorized(error: unknown): boolean {
  // 서버에 닿지 못한 실패(코어 `rotateAfterUnauthorized` 가 던지는 연결 오류)는 문구가 무엇이든
  // 인가 판정이 아니다. 아래 정규식은 메시지를 읽으므로, 그 문구가 훗날 바뀌어 401 처럼
  // 읽혀도 바깥 catch 의 선언으로 새지 않게 종류로 먼저 거른다(#3997).
  if (error instanceof NetworkError) return false;
  return /(?:status(?: code)?\s*[:=]?\s*401|http\s*401|unauthori[sz]ed)/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function streamToFile(
  url: string,
  destination: File,
  onProgress?: (progress: number | null) => void,
): Promise<File> {
  const generation = contentGeneration;
  const downloaded = await File.downloadFileAsync(
    url,
    destination,
    {
      headers: authHeaders(),
      idempotent: true,
      onProgress: ({ bytesWritten, totalBytes }) => {
        onProgress?.(
          totalBytes > 0 ? Math.min(1, bytesWritten / totalBytes) : null,
        );
      },
    },
  );
  // 세션 경계를 지난 늦은 답은 기기에 두지 않는다(#4253). 부른 쪽에는 그대로 돌려준다 — 그 쪽도 자기 세대를 본다.
  if (generation !== contentGeneration && downloaded.exists) downloaded.delete();
  onProgress?.(1);
  return downloaded;
}

/**
 * 한 주소의 바이트를 앱 캐시 파일로 받는다. 401 은 코어의 단 한 번의 회전(`rotateAfterUnauthorized`) 뒤 한 번 더 시도하고, 실패하면
 * 반쯤 쓰인 파일을 지우며, 끝내 401 이면 세션 만료를 선언한다. 사진 미리보기·공유시트·영상 포스터(`videoContent.ts`)가 같은 길이다 —
 * 같은 규칙을 두 번 적지 않는다(#5208 에서 `downloadAttachmentFile` 안의 본문을 그대로 옮겼다).
 */
export async function fetchToFile(
  url: string,
  destination: File,
  onProgress?: (progress: number | null) => void,
  signal?: AbortSignal,
): Promise<File> {
  if (signal?.aborted) throw new Error('batch-aborted');
  // 다시 받을 때는 처음 받은 세션으로만(#5816).
  const sentAs = sessionStamp();
  try {
    try {
      const file = await streamToFile(url, destination, onProgress);
      if (signal?.aborted) throw new Error('batch-aborted');
      return file;
    } catch (error: unknown) {
      if (signal?.aborted) throw new Error('batch-aborted');
      if (
        !isUnauthorized(error) ||
        coreSession().getRefreshToken() === null
      ) {
        throw error;
      }
      // 회전이 어떻게 끝났는지 읽는 규칙은 코어의 것이다(#3997): 거절이면 `false` 라서
      // 원래의 401 이 바깥 catch 로 가 선언되고, 서버에 닿지 못했으면 코어가 연결
      // 오류를 던진다. 그 문구는 401 로 읽히지 않으므로 바깥 catch 가 선언하지 않고,
      // 이 다운로드만 실패한다(다음 요청이 다시 갱신한다).
      if (!(await rotateAfterUnauthorized(sentAs))) throw error;
      if (signal?.aborted) throw new Error('batch-aborted');
      const retried = await streamToFile(url, destination, onProgress);
      if (signal?.aborted) throw new Error('batch-aborted');
      return retried;
    }
  } catch (error: unknown) {
    if (destination.exists) destination.delete();
    if (!signal?.aborted && isUnauthorized(error)) coreSession().markAuthExpired();
    throw error;
  }
}

/**
 * 지금 세션에서 이미 캐시에 받아 둔 파일이 디스크에 살아 있으면 돌려준다. 없으면 `null`.
 * OS 캐시 정리로 사라진 파일은 기억에서도 걷어 낸다(#6675).
 */
export function cachedAttachmentFile(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
): File | null {
  const key = cacheKey(workspaceId, channelId, attachmentId);
  const hit = cached.get(key);
  if (hit === undefined) return null;
  if (!hit.exists) {
    cached.delete(key);
    return null;
  }
  return hit;
}

/**
 * 첨부 한 건을 캐시로 받는다. 미리보기와 공유시트가 같은 파일을 재사용하고,
 * 채널 타임라인과 스레드가 동시에 같은 첨부를 그려도 네트워크 요청은 하나다.
 */
export async function downloadAttachmentFile(
  workspaceId: string,
  channelId: string,
  attachment: MessageAttachment,
  onProgress?: (progress: number | null) => void,
): Promise<File> {
  const key = cacheKey(workspaceId, channelId, attachment.id);
  const hit = cached.get(key);
  if (hit?.exists) {
    onProgress?.(1);
    return hit;
  }
  if (hit !== undefined) {
    cached.delete(key);
  }

  const active = inflight.get(key);
  if (active !== undefined) {
    if (onProgress !== undefined) {
      let listeners = inflightProgress.get(key);
      if (listeners === undefined) {
        listeners = new Set();
        inflightProgress.set(key, listeners);
      }
      listeners.add(onProgress);
      // 진행률 구독만 걷어 낸다. 성공 · 실패 둘 다 같은 정리라서 `then(detach, detach)`로 받아 곁가지 약속이 거절로
      // 남지 않게 한다 — 원 요청의 결과(실패 포함)는 아래 `return active`로 부른 쪽에 그대로 간다.
      const detach = (): void => {
        listeners?.delete(onProgress);
      };
      void active.then(detach, detach);
    }
    return active;
  }

  const listeners = new Set<(progress: number | null) => void>();
  if (onProgress !== undefined) listeners.add(onProgress);
  inflightProgress.set(key, listeners);

  const destination = destinationFor(attachment);
  const prefix = channelCachePrefix(workspaceId, channelId);
  const generation = contentGeneration;
  const channelGen = channelGenerations.get(prefix) ?? 0;
  const request: Promise<File> = fetchToFile(
    contentUrl(workspaceId, channelId, attachment.id),
    destination,
    progress => {
      for (const listener of listeners) listener(progress);
    },
  )
    .then(file => {
      // 세션 경계 또는 채널 회수를 지난 늦은 답은 기억하지 않는다(부른 쪽에는 그대로 돌려준다 — 그 쪽도 자기 세대를 본다).
      if (generation !== contentGeneration || (channelGenerations.get(prefix) ?? 0) !== channelGen) return file;
      cached.set(key, file);
      while (cached.size > PREVIEW_CACHE_LIMIT) {
        const oldest = cached.keys().next();
        if (oldest.done) break;
        cached.delete(oldest.value);
      }
      return file;
    })
    .finally(() => {
      if (inflight.get(key) === request) {
        inflight.delete(key);
        inflightProgress.delete(key);
      }
    });

  inflight.set(key, request);
  return request;
}

/** 저장 전 캐시를 우회해 서버 인가를 다시 확인하며 첨부를 받는다(#7831). 거절·실패 시 기존 캐시 항목도 지운다. */
export async function downloadAttachmentFileFresh(
  workspaceId: string, channelId: string, attachment: Pick<MessageAttachment, 'id' | 'name'>,
  onProgress?: (progress: number | null) => void, signal?: AbortSignal,
): Promise<File> {
  if (signal?.aborted) throw new Error('batch-aborted');
  const key = cacheKey(workspaceId, channelId, attachment.id);
  const prefix = channelCachePrefix(workspaceId, channelId);
  const generation = contentGeneration;
  const channelGen = channelGenerations.get(prefix) ?? 0;
  try {
    const file = await fetchToFile(contentUrl(workspaceId, channelId, attachment.id), destinationFor(attachment), onProgress, signal);
    if (signal?.aborted) { if (file.exists) file.delete(); throw new Error('batch-aborted'); }
    if (generation === contentGeneration && (channelGenerations.get(prefix) ?? 0) === channelGen) {
      cached.set(key, file);
      while (cached.size > PREVIEW_CACHE_LIMIT) { const oldest = cached.keys().next(); if (oldest.done) break; cached.delete(oldest.value); }
    }
    return file;
  } catch (error) { cached.delete(key); throw error; }
}

/** 일괄 저장용 신선 내려받기 어댑터: 매 항목 캐시를 우회해 서버 인가를 거친다(#7831). */
export const createFreshSaveDownloader = (workspaceId: string, channelId: string) =>
  async (attachment: BatchSaveItem, signal?: AbortSignal): Promise<SaveFile> => {
    if (signal?.aborted) throw new Error('batch-aborted');
    const file = await downloadAttachmentFileFresh(workspaceId, channelId, attachment, undefined, signal);
    if (signal?.aborted) throw new Error('batch-aborted');
    return { uri: file.uri, name: attachment.name, mime: attachment.mime };
  };

/** 이미지 미리보기의 고정된 세 상태. 비활성일 때는 요청하지 않는다. */
export function useAttachmentPreview(
  workspaceId: string,
  channelId: string,
  attachment: MessageAttachment,
  enabled: boolean,
): PreviewState {
  const key = cacheKey(workspaceId, channelId, attachment.id);
  const hit = cached.get(key);
  const [state, setState] = useState<PreviewState>(
    hit?.exists ? { status: 'ready', uri: hit.uri } : { status: 'loading' },
  );

  useEffect(() => {
    if (!enabled) return;
    const current = cached.get(key);
    if (current?.exists) {
      setState({ status: 'ready', uri: current.uri });
      return;
    }

    let live = true;
    setState({ status: 'loading' });
    void downloadAttachmentFile(workspaceId, channelId, attachment)
      .then(file => {
        if (live) setState({ status: 'ready', uri: file.uri });
      })
      .catch(() => {
        if (live) setState({ status: 'failed' });
      });
    return () => {
      live = false;
    };
  }, [workspaceId, channelId, attachment, enabled, key]);

  return state;
}

/** 테스트 사이에 모듈 전역 캐시가 바이트 상태를 흘리지 않게 한다. */
export function resetAttachmentContentForTest(): void {
  forgetAttachmentContent();
  measuredSizes.clear();
  attachmentSizeMemory.clearForTest();
}
