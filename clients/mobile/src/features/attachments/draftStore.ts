import {useSyncExternalStore} from 'react';

import {
  admitDrafts,
  beginUpload,
  completeUpload,
  draftFor,
  failUpload,
  INLINE_PREVIEW_MAX_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  progressUpload,
  removeDraft as removeDraftFrom,
  requeueUpload,
  rewindUpload,
  sentAttachmentsOf,
  verifyUpload,
  type AttachmentDraft,
  type MessageAttachment,
  type UploadIssue,
} from '@momo/core/features/attachments/model';
import {declareImageSize} from '@momo/core/features/attachments/declareImageSize';
import {
  completeAttachmentUpload,
  createAttachmentUpload,
  uuidEq,
} from '@momo/core/lib/api';
import {canDeclareImageSize} from '@momo/core/lib/attachmentMedia';
import {
  verdictForRequestFailure,
  verdictForTransferFailure,
} from '@momo/core/features/connection/uploadFailure';
import {accountRows, getPersistedSession} from '../../storage/secureSession';
import {deviceOnlineNow} from '../connection/deviceOnline';
import {discardAttachCopy, discardTemporaryFile, removeLeftoverAttachFilesSync} from './clipboardImage';
import {sanitizePickedAttachment} from './imageSanitize';
import {measurePickedImage, type ImageSize} from './imageSize';
import type {PickedAttachmentFile} from './picker';
import {putAttachmentBytes, type UploadHandle} from './uploadTransport';

export interface AttachmentTarget {
  workspaceId: string;
  channelId: string;
  rootId?: string;
  /** 첫 글을 보내기 전에는 channelId가 기기 안의 초안 번호다. */
  deferUpload?: boolean;
}

interface AttachmentSurface {
  drafts: AttachmentDraft[];
  pickerIssue: UploadIssue | null;
  /** 상한(20개)을 넘어 넣지 못한 개수(#6367). 트레이가 기존 상한 거절 문장으로 말한다. */
  rejected: number;
}

const EMPTY: AttachmentSurface = {drafts: [], pickerIssue: null, rejected: 0};

let surfaces: ReadonlyMap<string, AttachmentSurface> = new Map();
const files = new Map<string, PickedAttachmentFile>();

/**
 * 고른 파일을 잊는다. 붙여넣기 단추가 만든 임시 파일(`temporary`, #6367)이면 디스크에서도 지운다 —
 * 첨부를 빼거나 · 보내거나 · 세션이 끝날 때가 모두 이 한 길을 지난다.
 */
function forgetFile(localId: string): void {
  const picked = files.get(localId);
  files.delete(localId);
  if (picked !== undefined) discardTemporaryFile(picked);
}
const inflight = new Map<string, UploadHandle>();
const pumping = new Map<string, number>();
const listeners = new Set<() => void>();
// 로그아웃 뒤 도착한 create/complete 응답이 새 계정의 bearer로 이어지지 않게 한다.
// reset 때마다 증가하고, 비동기 경계마다 시작 세대와 대조한다.
let sessionGeneration = 0;

/** 고른 로컬 이미지의 주소. 칩 썸네일이 쓴다(없으면 아이콘). */
export function draftPickedUri(localId: string): string | undefined {
  return files.get(localId)?.uri;
}

export function attachmentSurfaceKey(target: AttachmentTarget): string {
  return `${target.workspaceId}|${target.channelId}|${target.rootId ?? ''}`;
}

function emit(next: ReadonlyMap<string, AttachmentSurface>): void {
  surfaces = next;
  for (const listener of listeners) listener();
}

function read(key: string): AttachmentSurface {
  return surfaces.get(key) ?? EMPTY;
}

function write(key: string, surface: AttachmentSurface): void {
  const next = new Map(surfaces);
  if (
    surface.drafts.length === 0 &&
    surface.pickerIssue === null &&
    surface.rejected === 0
  ) {
    next.delete(key);
  } else {
    next.set(key, surface);
  }
  emit(next);
}

function update(
  key: string,
  fn: (drafts: AttachmentDraft[]) => AttachmentDraft[],
): void {
  const surface = read(key);
  write(key, {...surface, drafts: fn(surface.drafts)});
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 이미 올라간 첨부를 입력창에 되돌린다(#6838 — 서버가 거절한 글의 「입력창으로」). 메시지에 묶이지 않은 첨부라 같은 id 로 다시 보낼 수 있다.
 * 올리기가 끝난 칩(`uploaded`)으로 서고, 고른 파일이 없으니 썸네일 대신 아이콘이다. 상한(20개)을 넘는 것은 기존 거절 문장으로 말한다.
 */
export function adoptSentAttachments(key: string, attachments: readonly MessageAttachment[]): void {
  if (attachments.length === 0) return;
  const surface = read(key);
  const incoming: AttachmentDraft[] = attachments
    .filter(attachment => !surface.drafts.some(draft => draft.attachmentId === attachment.id))
    .map(attachment => ({
      localId: `sent-${attachment.id}`,
      name: attachment.name,
      mime: attachment.mime,
      sizeBytes: attachment.sizeBytes,
      sizeKnown: true,
      status: 'uploaded',
      progress: 1,
      attachmentId: attachment.id,
    }));
  const {next, rejected} = admitDrafts(surface.drafts, incoming);
  write(key, {...surface, drafts: next, rejected: surface.rejected + rejected});
}

/** null key is the attachment-free Composer shape used by isolated tests. */
export function useAttachmentSurface(key: string | null): AttachmentSurface {
  return useSyncExternalStore(
    subscribe,
    () => (key === null ? EMPTY : read(key)),
    () => EMPTY,
  );
}

async function uploadOne(
  key: string,
  target: AttachmentTarget,
  draft: AttachmentDraft,
  generation: number,
): Promise<void> {
  const picked = files.get(draft.localId);
  if (picked === undefined) {
    update(key, list => failUpload(list, draft.localId, 'unavailable'));
    return;
  }
  update(key, list => beginUpload(list, draft.localId));

  // 올리기 전에 사진을 정리·축소한다(#7346). 「파일」 길(`uploadSource: 'file'`)과 비이미지는
  // 원본 그대로 통과한다. 깨졌거나 정리하지 못한 사진은 올리기 요청을 0건으로 막고 기존 실패 상태로 둔다.
  const sanitized = await sanitizePickedAttachment(picked);
  if (generation !== sessionGeneration) {
    if (sanitized.ok && sanitized.rewritten) {
      discardTemporaryFile(sanitized.file);
    }
    return;
  }
  if (!sanitized.ok) {
    update(key, list => failUpload(list, draft.localId, 'unavailable'));
    return;
  }

  let activePicked = picked;
  let activeDraft = draft;
  if (sanitized.rewritten) {
    activePicked = sanitized.file;
    // 사용자가 정리 도중 칩을 뺐으면 새 임시 파일을 남기지 않고 곧장 끝낸다.
    if (!files.has(draft.localId)) {
      discardTemporaryFile(sanitized.file);
      return;
    }
    files.set(draft.localId, sanitized.file);
    if (picked.uri !== sanitized.file.uri) {
      discardTemporaryFile(picked);
    }
    activeDraft = {
      ...draft,
      name: sanitized.file.name,
      mime: sanitized.file.mime,
      sizeBytes: sanitized.file.sizeBytes,
      sizeKnown: sanitized.file.sizeKnown,
    };
    update(key, list =>
      list.map(item =>
        item.localId === draft.localId
          ? {
              ...item,
              name: activeDraft.name,
              mime: activeDraft.mime,
              sizeBytes: activeDraft.sizeBytes,
              sizeKnown: activeDraft.sizeKnown,
            }
          : item,
      ),
    );
  }

  // 사진·GIF 의 표시 크기는 올리는 동안 재 둔다(ADR-0151 증보 9 I7): 업로드가 끝날 때쯤 답이 이미 있어서 아래 선언이 기다리지 않는다.
  // **받는 쪽이 인라인 그림으로 그리는 사진만** 잰다: 닫힌 목록(JPEG·PNG·GIF·WebP) 안이고 인라인 미리보기 한도(`INLINE_PREVIEW_MAX_BYTES`, 받는 쪽
  // `showsInlinePreview` 와 같은 한도) 이하여야 한다. 그 위의 큰 사진은 받는 쪽이 파일 카드로 그리므로 아무도 안 그리는 칸을 재자고 디코드하지도,
  // 선언을 보내지도 않는다. 어떤 실패도 던지지 않는다(`null`).
  const measuring: Promise<ImageSize | null> | null =
    canDeclareImageSize(activeDraft.mime) &&
    activeDraft.sizeBytes <= INLINE_PREVIEW_MAX_BYTES
      ? sanitized.declaredSize !== null
        ? Promise.resolve(sanitized.declaredSize)
        : measurePickedImage(activePicked.uri, activeDraft.mime)
      : null;

  let session;
  try {
    session = await createAttachmentUpload(
      target.workspaceId,
      target.channelId,
      {
        name: activeDraft.name,
        mime: activeDraft.mime,
        size: activeDraft.sizeBytes,
      },
    );
  } catch (error: unknown) {
    if (generation !== sessionGeneration) return;
    // 상태 코드가 아니라 분류로 말한다(#5222): 닿지 못함(오프라인 · 서버에 닿지 못함)이면 보관소 이야기를 하지 않고 그 원인으로, 칩은 「다시 올리기」다.
    const verdict = verdictForRequestFailure(error, deviceOnlineNow());
    update(key, list =>
      failUpload(list, draft.localId, verdict.issue, verdict.cause),
    );
    return;
  }

  // `create upload`은 abort 가능한 native PUT보다 먼저다. 로그아웃이 그 왕복 중에
  // 일어나면 구 bearer로 발급된 session.id를 새 계정에서 절대 소비하지 않는다.
  if (generation !== sessionGeneration) return;

  let handle: UploadHandle;
  try {
    handle = putAttachmentBytes(
      session.uploadUrl,
      activePicked.uri,
      activeDraft.mime,
      fraction =>
        update(key, list => progressUpload(list, draft.localId, fraction)),
    );
  } catch {
    update(key, list => failUpload(list, draft.localId, 'unavailable'));
    return;
  }
  inflight.set(draft.localId, handle);
  const result = await handle.done;
  inflight.delete(draft.localId);

  if (generation !== sessionGeneration) return;

  if (!result.ok) {
    if (result.failure === 'aborted') {
      update(key, list => rewindUpload(list, draft.localId));
      return;
    }
    const verdict = verdictForTransferFailure(
      result.failure,
      result.status,
      deviceOnlineNow(),
    );
    update(key, list =>
      failUpload(list, draft.localId, verdict.issue, verdict.cause),
    );
    return;
  }

  update(key, list => verifyUpload(list, draft.localId));
  try {
    const row = await completeAttachmentUpload(
      target.workspaceId,
      target.channelId,
      session.id,
    );
    if (generation !== sessionGeneration) return;
    // **보내기 가능으로 바꾸기 전에** 가로세로를 선언한다(ADR-0151 증보 9 I7): 서버는 아직 메시지에 안 묶인 첨부에만 쓰므로, 바꾼 뒤에
    // 부르면 빠른 전송이 먼저 묶어 이 호출이 조용히 404 가 된다. 덤이다 — 던지지 않고(코어 `declareImageSize`), 예산이 넘으면 기다리기를
    // 그만두며, 실패해도 사진은 요약 없이 간다. 아래 `catch {}` 는 그 약속이 어떤 사정으로도 깨지지 않게 하는 자리다: 선언 때문에 올리기가
    // 「실패」가 되는 일은 없다.
    // 크기를 모르고 올린 파일(`sizeKnown: false`)은 완료가 돌려준 **실제 크기**(`row.size`)로 한 번 더 한도를 본다.
    if (measuring !== null && row.size <= INLINE_PREVIEW_MAX_BYTES) {
      try {
        await declareImageSize({
          workspaceId: target.workspaceId,
          channelId: target.channelId,
          attachmentId: row.id,
          mime: activeDraft.mime,
          measure: () => measuring,
        });
      } catch {
        // 선언은 덤이다.
      }
    }
    // 그 사이 로그아웃했으면 옛 계정의 초안을 새 계정 표면에서 「끝남」으로 바꾸지 않는다(위 `complete` 뒤와 같은 자물쇠).
    if (generation !== sessionGeneration) return;
    update(key, list => completeUpload(list, draft.localId, row.id));
  } catch (error: unknown) {
    if (generation !== sessionGeneration) return;
    const verdict = verdictForRequestFailure(error, deviceOnlineNow());
    update(key, list =>
      failUpload(list, draft.localId, verdict.issue, verdict.cause),
    );
  }
}

/** 이 트레이의 계정을 지금 보고 있는가. 로그인이 서 있지 않으면 실릴 토큰도 없다. */
function onScreen({workspaceId}: AttachmentTarget): boolean {
  const here = getPersistedSession()?.member.workspaceId;
  return here === undefined || uuidEq(here, workspaceId);
}

async function pump(key: string, target: AttachmentTarget): Promise<void> {
  if (target.deferUpload) return;
  // 올리기에는 지금 보는 계정의 토큰이 실린다. 고르는 창이 떠 있는 사이 다른 계정으로 옮겼으면 올리지 않는다(#4289): 고른 것은 제 계정에 「다시 올리기」로 서 있고,
  // 그 계정이 이 폰에 없으면 남기지 않는다.
  if (!onScreen(target)) {
    if (accountRows().some(row => row.state === 'ok' && uuidEq(row.workspaceId, target.workspaceId))) restTray(key);
    else forgetAttachmentTrays(target.workspaceId);
    return;
  }
  const generation = sessionGeneration;
  if (pumping.get(key) === generation) return;
  pumping.set(key, generation);
  try {
    for (;;) {
      if (generation !== sessionGeneration) return;
      const next = read(key).drafts.find(draft => draft.status === 'ready');
      if (next === undefined) return;
      await uploadOne(key, target, next, generation);
    }
  } finally {
    // reset 뒤 같은 surface에서 새 계정 pump가 시작됐을 수 있다. 옛 finally가 새
    // 자물쇠를 지우지 않는다.
    if (pumping.get(key) === generation) pumping.delete(key);
  }
}

/** 방을 받은 뒤에만 기존 정리·업로드 경로로 보낸다. 실패하면 완료된 파일까지 트레이에 두고 재사용한다. */
export async function uploadFirstAttachments(key: string, workspaceId: string, channelId: string, localIds: string[]): Promise<string[]> {
  const matches = (drafts: AttachmentDraft[]) =>
    drafts.length === localIds.length && drafts.every((draft, index) => draft.localId === localIds[index]);
  if (!matches(read(key).drafts)) throw new Error('Attachment selection changed');
  await pump(key, {workspaceId, channelId});
  const drafts = read(key).drafts;
  const uploaded = sentAttachmentsOf(drafts);
  if (!matches(drafts) || uploaded.length !== drafts.length) throw new Error('Incomplete upload');
  return uploaded.map(file => file.id);
}

export function setPickerIssue(key: string, issue: UploadIssue | null): void {
  const surface = read(key);
  write(key, {...surface, pickerIssue: issue});
}

/** 이 입력칸에 더 붙일 수 있는 남은 칸 수(0..MAX_ATTACHMENTS_PER_MESSAGE). */
export function attachmentRoom(key: string): number {
  return Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - read(key).drafts.length);
}

/** 상한을 넘어 넣지 못한 개수를 기록한다(#6367). */
export function recordAttachmentOverflow(key: string, count: number): void {
  if (count <= 0) return;
  const surface = read(key);
  write(key, {...surface, pickerIssue: null, rejected: surface.rejected + count});
}

/**
 * 붙여넣은 그림(1장 또는 여러 장)을 남은 칸만큼만 원자적으로 받아들이고, 넘친 임시 파일은
 * 즉시 지운 뒤 못 넣은 개수를 `rejected` 로 남긴다(#6589). 예외로 끝나지 않는다.
 *
 * `totalCount` 는 네이티브가 남은 칸 상한으로 미리 자른 몫까지 포함한 전체 그림 수다.
 */
export function addPastedFiles(
  key: string,
  target: AttachmentTarget,
  picked: PickedAttachmentFile[],
  totalCount: number = picked.length,
): {admitted: number; rejected: number} {
  const surface = read(key);
  const total = Math.max(picked.length, totalCount);
  if (total === 0) return {admitted: 0, rejected: 0};

  const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - surface.drafts.length);
  const accepted = picked.slice(0, room);
  const dropped = picked.slice(room);
  for (const file of dropped) discardTemporaryFile(file);

  const overflow = Math.max(0, total - accepted.length);
  if (accepted.length === 0) {
    if (overflow > 0) {
      write(key, {
        ...surface,
        pickerIssue: null,
        rejected: surface.rejected + overflow,
      });
    }
    return {admitted: 0, rejected: overflow};
  }

  const incoming = accepted.map(file => {
    const localId = crypto.randomUUID();
    files.set(localId, file);
    return draftFor(localId, file);
  });
  write(key, {
    drafts: [...surface.drafts, ...incoming],
    pickerIssue: null,
    rejected: overflow > 0 ? surface.rejected + overflow : 0,
  });
  void pump(key, target);
  return {admitted: accepted.length, rejected: overflow};
}

export type PastedAttachOutcome =
  | {kind: 'attached'; admitted: number; rejected: number}
  | {kind: 'overflow'; rejected: number}
  | {kind: 'offline'}
  | {kind: 'failed'};

/**
 * 붙여넣은 그림(첨부 메뉴 단추 V2 · 입력창 바로 붙여넣기 V1 공용)을 트레이에 넣는다(#6589).
 *
 * - 오프라인이면 임시 파일을 모두 지우고 `{kind: 'offline'}` 만 돌려준다(조용히 버리지 않음).
 * - 남은 칸을 넘기면 남은 자리만큼만 넣고, 넘친 임시 파일은 즉시 지우며, 못 넣은 수를 트레이에 기록한다.
 * - 여러 장 가운데 못 읽은 것이 있으면 나머지를 넣고, 못 넣었다는 말도 함께 남긴다.
 * - 어떤 예외도 화면으로 올리지 않고 실패·정리로 접는다.
 */
export function attachPastedFiles(
  key: string,
  target: AttachmentTarget,
  picked: PickedAttachmentFile[],
  options: {
    offline?: boolean;
    totalCount?: number;
    failedCount?: number;
  } = {},
): PastedAttachOutcome {
  if (options.offline === true) {
    for (const file of picked) discardTemporaryFile(file);
    return {kind: 'offline'};
  }

  const total = Math.max(picked.length, options.totalCount ?? picked.length);
  const failedCount = options.failedCount ?? 0;

  if (total === 0) {
    if (failedCount > 0) {
      setPickerIssue(key, 'unavailable');
      return {kind: 'failed'};
    }
    return {kind: 'attached', admitted: 0, rejected: 0};
  }

  try {
    const result = addPastedFiles(key, target, picked, total);
    if (failedCount > 0) setPickerIssue(key, 'unavailable');
    if (result.admitted === 0 && result.rejected > 0) {
      return {kind: 'overflow', rejected: result.rejected};
    }
    return {
      kind: 'attached',
      admitted: result.admitted,
      rejected: result.rejected,
    };
  } catch {
    for (const file of picked) discardTemporaryFile(file);
    setPickerIssue(key, 'unavailable');
    return {kind: 'failed'};
  }
}

export function addPickedFiles(
  key: string,
  target: AttachmentTarget,
  picked: PickedAttachmentFile[],
): void {
  if (picked.length === 0) return;
  const incoming = picked.map(file => {
    const localId = crypto.randomUUID();
    files.set(localId, file);
    return draftFor(localId, file);
  });
  const surface = read(key);
  const admitted = admitDrafts(surface.drafts, incoming);
  // 현재 picker는 한 번에 한 건이고, Composer는 20개에서 진입점을 잠근다. 따라서
  // rejected는 도달 불가 불변식이다. 향후 multiple picker가 들어오며 이 경계를
  // 바꾸려면 웹처럼 거절 개수를 말하는 UI를 먼저 만들어야 한다. 그 전에는 일부만
  // 말없이 받아 사람이 전부 붙었다고 믿게 하지 않는다 (#1703 Nit-3).
  if (admitted.rejected !== 0) {
    for (const draft of incoming) forgetFile(draft.localId);
    throw new Error(
      'attachment picker invariant: rejected files need a visible notice',
    );
  }
  const acceptedIds = new Set(admitted.next.map(draft => draft.localId));
  for (const draft of incoming) {
    if (!acceptedIds.has(draft.localId)) forgetFile(draft.localId);
  }
  write(key, {drafts: admitted.next, pickerIssue: null, rejected: 0});
  void pump(key, target);
}

export function retryDraft(
  key: string,
  target: AttachmentTarget,
  localId: string,
): void {
  update(key, list => requeueUpload(list, localId));
  void pump(key, target);
}

export function dropDraft(key: string, localId: string): void {
  inflight.get(localId)?.abort();
  inflight.delete(localId);
  forgetFile(localId);
  const surface = read(key);
  write(key, {
    ...surface,
    drafts: removeDraftFrom(surface.drafts, localId),
    rejected: 0,
  });
}

export function clearSurface(key: string): void {
  for (const draft of read(key).drafts) {
    inflight.get(draft.localId)?.abort();
    inflight.delete(draft.localId);
    forgetFile(draft.localId);
  }
  write(key, EMPTY);
}

/**
 * 한 대화의 첨부 트레이를 모두 비운다 — 대화 입력칸과 그 대화의 스레드 입력칸(열쇠 `워크스페이스|채널|뿌리`). 1:1 대화 나가기
 * (ADR-0177 증보 2026-11-14 D17 기기 줄) 뒤에 부른다. 다른 대화의 트레이는 건드리지 않는다.
 */
export function clearChannelSurfaces(workspaceId: string, channelId: string): void {
  const prefix = `${workspaceId}|${channelId}|`.toLowerCase();
  for (const key of [...surfaces.keys()]) {
    if (key.toLowerCase().startsWith(prefix)) clearSurface(key);
  }
}

/** 전송 payload와 낙관적 echo가 함께 쓰는 완료 메타데이터를 꺼낸다. */
export function takeSent(key: string): {attachments: MessageAttachment[]} {
  const drafts = read(key).drafts;
  const attachments = sentAttachmentsOf(drafts);
  for (const draft of drafts) forgetFile(draft.localId);
  write(key, EMPTY);
  return {attachments};
}

/** 떠 있던 올리기를 모두 멈춘다. 세대가 올라 그 뒤의 답은 어느 계정의 요청으로도 이어지지 않는다(#1703). */
function stopUploads(): void {
  sessionGeneration += 1;
  for (const handle of inflight.values()) handle.abort();
  inflight.clear();
  pumping.clear();
}

/** 다 올라가지 않은 것을 「다시 올리기」로 세운다. */
function restTray(key: string): void {
  for (const {localId, status} of read(key).drafts) {
    if (status !== 'uploaded' && status !== 'failed') update(key, list => failUpload(list, localId, 'unavailable'));
  }
}

/**
 * 보던 계정의 화면이 내려가고 이 폰에 로그인된 계정이 남는다(#4289). 트레이는 그대로 둔다: 열쇠에 워크스페이스가 있어 다음 계정에 보이지 않고, 돌아오면 이어 쓴다. 다
 * 올라간 것은 그대로 보낼 수 있고, 올리던 것과 차례를 기다리던 것은 「다시 올리기」로 선다. 보고 있지 않은 계정의 이름으로는 올리지 않는다(웹의 같은 규칙).
 */
export function leaveAttachmentTrays(): void {
  stopUploads();
  for (const key of [...surfaces.keys()]) restTray(key);
  // 이미 보낸 것의 사본은 여기서 간다. 트레이가 든 것은 둔다.
  removeLeftoverAttachFilesSync([...files.values()].map(picked => picked.uri));
}

/** 이 워크스페이스의 계정이 이 폰에서 나갔거나 로그인이 끝났다: 그 사람의 트레이와 고른 것의 사본만 지운다(#4289). */
export function forgetAttachmentTrays(workspaceId: string): void {
  const prefix = `${workspaceId}|`.toLowerCase();
  for (const [key, {drafts}] of [...surfaces]) {
    if (!key.toLowerCase().startsWith(prefix)) continue;
    for (const {localId} of drafts) {
      const picked = files.get(localId);
      if (picked !== undefined) discardAttachCopy(picked);
    }
    clearSurface(key);
  }
}

/**
 * 인증 세션 경계의 첨부 청소. 모든 surface와 native PUT을 한 번에 끝낸다. 이 폰에 로그인된 계정이 남지 않을 때다.
 *
 * `resetAttachmentDraftsForTest`와 달리 제품 코드가 부르는 공개 수명주기 훅이다.
 */
export function clearAllAttachmentDrafts(): void {
  stopUploads();
  for (const id of [...files.keys()]) forgetFile(id);
  // 이미 보낸 것의 사본까지(#4253).
  removeLeftoverAttachFilesSync();
  emit(new Map());
}

export function resetAttachmentDraftsForTest(): void {
  clearAllAttachmentDrafts();
}
