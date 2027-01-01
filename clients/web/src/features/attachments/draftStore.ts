import { useSyncExternalStore } from "react";
import {
  admitDrafts,
  attachmentIdsOf,
  beginUpload,
  completeUpload,
  draftFor,
  failUpload,
  INLINE_PREVIEW_MAX_BYTES,
  MAX_ATTACHMENT_BYTES,
  progressUpload,
  removeDraft as removeDraftFrom,
  requeueUpload,
  rewindUpload,
  sentAttachmentsOf,
  verifyUpload,
  type AttachmentDraft,
  type MessageAttachment,
} from "@momo/core/features/attachments/model";
import { declareImageSize } from "@momo/core/features/attachments/declareImageSize";
import { completeAttachmentUpload, createAttachmentUpload } from "@momo/core/lib/api";
import { isCurrentSession, sessionStamp, type SessionStamp } from "@momo/core/lib/sessionStamp";
import { canDeclareImageSize } from "@momo/core/lib/attachmentMedia";
import {
  verdictForRequestFailure,
  verdictForTransferFailure,
} from "@momo/core/features/connection/uploadFailure";
import { FIRST_SLOT } from "@momo/core/lib/accountSet";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { getCurrentSlot } from "@/lib/session";
import { measureImageFile, type PixelSize } from "./imageDimensions";
import { sanitizeImageFile } from "./lazyImageSanitize";
import { putAttachmentBytes, type UploadHandle } from "./uploadTransport";

// =============================================================================
// 컴포저가 들고 있는 첨부, 그리고 그것을 올리는 일 (#1202 첨부 축).
//
// 규칙은 전부 `@momo/core/features/attachments/model`에 있다. 여기 남는 것은 그
// 규칙이 아닌 것뿐이다: 모듈 전역 맵, `File` 객체, `useSyncExternalStore` 구독,
// 그리고 세 왕복의 순서. `workLogStore.ts`가 같은 이유로 같은 모양이다.
//
// ## 왜 모듈 전역인가
//
// 컴포저는 채널을 옮겨도 **언마운트되지 않는다**(ChatShell이 key를 걸지 않는다).
// 그리고 언마운트되더라도, 올리던 파일이 그것과 함께 사라지면 안 된다: 30 MB를
// 60% 올려 둔 상태에서 스레드를 열었다 닫는 것이 그 60%를 버릴 이유는 없다.
// 초안 본문이 `draftStore.ts`에서 같은 성질을 갖는 것과 같다 — 다만 이쪽은
// `File`을 들고 있어서 localStorage로 갈 수 없고, 그래서 세션 메모리다.
//
// ## 왜 한 번에 하나씩 올리는가
//
// mac이 그렇게 한다(`MessageListView.submit` :1653-1692, 순차 루프). 그리고 웹
// 에서는 이유가 하나 더 있다: 같은 회선을 20개가 나눠 쓰면 20개의 막대가 전부
// 느리게 움직이고, 어느 것도 언제 끝날지 말하지 못한다. 하나씩이면 움직이는
// 막대가 하나이고 그 하나는 진짜 속도를 말한다.
//
// ## 사진·GIF 의 가로세로 선언 (ADR-0151 증보 9 I7, #5469)
//
// 사진·GIF 는 완료 뒤에 **네 번째 왕복**이 하나 더 있다: 보내는 기기가 아는 표시 크기를 `PUT …/media` 로 선언한다. 받는 쪽이 그림이
// 오기 전에 칸을 잡는 데 쓴다(처음 보는 사진도 대화에 들어갈 때 흔들리지 않는다). 순서가 요점이다 — **완료 뒤, 칩이 「올림」으로 바뀌기
// 전**이다. 서버는 아직 메시지에 안 묶인 첨부에만 쓰므로, 칩이 바뀐 뒤에 부르면 빠른 전송이 먼저 묶어 이 호출이 조용히 404 가 된다.
// 이 왕복은 덤이라 실패해도 칩은 올림이 되고 보내기는 요약 없이 간다. 재기는 바이트가 다 올라간 때 시작한다(`imageDimensions.ts`).
//
// ## 지운 첨부와 서버의 pending 행
//
// 올리다 만 것을 지우면 서버에는 `pending` 행이 남는다. 되돌리는 라우트는 계약에
// 없고(openapi의 첨부는 3경로가 전부다), 서버는 그 행을 청소하는 인덱스를 이미
// 갖고 있다(`attachment_pending_cleanup_idx … WHERE status = 'pending' AND
// message_id IS NULL`). 그러니 여기서 할 일은 **아무것도 안 하는 것**이고, 그
// 판단은 mac이 실패한 업로드에 대해 내린 것과 같다.
// =============================================================================

/** 한 컴포저를 가리키는 열쇠. 스레드 컴포저는 채널 컴포저와 다른 트레이다. 첫 칸은 앞 판 열쇠 그대로이고 둘째 칸부터 칸 번호가 붙는다(ADR-0227 D5 · I-4). */
export function surfaceKey(
  workspaceId: string,
  channelId: string,
  rootId?: string,
  slot: number = getCurrentSlot()
): string {
  const base = `${workspaceId}|${channelId}|${rootId ?? ""}`;
  return slot === FIRST_SLOT ? base : `slot${slot}|${base}`;
}

interface Surface {
  drafts: AttachmentDraft[];
  /** 한 메시지에 담기지 못하고 버려진 개수. 말없이 사라지지 않게 세어 둔다. */
  rejected: number;
  /** 폴더라서 받지 못한 개수 (design-review M-4). 같은 규율, 다른 이유. */
  folders: number;
}

const EMPTY: Surface = { drafts: [], rejected: 0, folders: 0 };

let surfaces: ReadonlyMap<string, Surface> = new Map();
const files = new Map<string, File>();
const inflight = new Map<string, UploadHandle>();
/** 이 표면에서 지금 올리는 중인 건이 있는가. 순차 업로드의 자물쇠. */
const pumping = new Set<string>();
const listeners = new Set<() => void>();

function emit(next: ReadonlyMap<string, Surface>): void {
  surfaces = next;
  for (const listener of listeners) listener();
}

function write(key: string, surface: Surface): void {
  const next = new Map(surfaces);
  if (
    surface.drafts.length === 0 &&
    surface.rejected === 0 &&
    surface.folders === 0
  ) {
    next.delete(key);
  } else {
    next.set(key, surface);
  }
  emit(next);
}

function read(key: string): Surface {
  return surfaces.get(key) ?? EMPTY;
}

function update(
  key: string,
  fn: (drafts: AttachmentDraft[]) => AttachmentDraft[]
): void {
  const surface = read(key);
  write(key, { ...surface, drafts: fn(surface.drafts) });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 이 표면의 현재 상태. 참조가 안정적이어야 `useSyncExternalStore`가 조용하다. */
export function readSurface(key: string): Surface {
  return read(key);
}

/**
 * 이 초안이 들고 있는 `File`. 트레이 썸네일(#2701)이 읽는다. 지운 초안은
 * undefined 다 — 썸네일 캐시는 `File` 을 키로 한 WeakMap 이라 여기서 놓으면
 * 같이 놓인다.
 */
export function draftFile(localId: string): File | undefined {
  return files.get(localId);
}

export function useAttachmentSurface(key: string): Surface {
  return useSyncExternalStore(
    subscribe,
    () => readSurface(key),
    () => EMPTY
  );
}

// ---- 세 왕복 ----------------------------------------------------------------

interface UploadTarget {
  workspaceId: string;
  channelId: string;
}

/**
 * 한 건을 끝까지 올린다. 세 왕복이 전부 여기 있고, 그 사이의 칸 이동도 여기서
 * 한다 — 화면은 칸을 읽기만 한다.
 */
async function uploadOne(
  key: string,
  target: UploadTarget,
  draft: AttachmentDraft,
  startedAs: SessionStamp
): Promise<void> {
  const originalFile = files.get(draft.localId);
  if (originalFile === undefined) {
    update(key, (list) => failUpload(list, draft.localId, "unavailable"));
    return;
  }
  update(key, (list) => beginUpload(list, draft.localId));

  // 사진은 서버 세션을 열기 전에 메타데이터를 지운다(#7345).
  // 깨졌거나 정리하지 못한 사진은 올리기 요청 0건으로 막고 기존 실패 상태로 둔다.
  const sanitized = await sanitizeImageFile(originalFile);
  if (!files.has(draft.localId)) return;
  if (!isCurrentSession(startedAs)) {
    update(key, (list) => failUpload(list, draft.localId, "unavailable"));
    return;
  }
  if (!sanitized.ok) {
    update(key, (list) => failUpload(list, draft.localId, "unavailable"));
    return;
  }

  const file = sanitized.file;
  const uploadMime = file.type === "" ? draft.mime : file.type;
  const uploadSizeBytes = file.size;
  if (uploadSizeBytes > MAX_ATTACHMENT_BYTES) {
    update(key, (list) => failUpload(list, draft.localId, "too-large"));
    return;
  }
  if (sanitized.changed) {
    // 정리된 바이트로 교체해 초안 썸네일·선언 가로세로·실제 업로드가 모두 같은 그림을 보게 한다.
    files.set(draft.localId, file);
    update(key, (list) =>
      list.map((row) =>
        row.localId === draft.localId
          ? { ...row, name: file.name, mime: uploadMime, sizeBytes: uploadSizeBytes }
          : row
      )
    );
  }
  const activeDraft: AttachmentDraft = sanitized.changed
    ? { ...draft, name: file.name, mime: uploadMime, sizeBytes: uploadSizeBytes }
    : draft;

  let session;
  try {
    session = await createAttachmentUpload(target.workspaceId, target.channelId, {
      name: activeDraft.name,
      mime: activeDraft.mime,
      size: activeDraft.sizeBytes,
    });
  } catch (error) {
    if (!files.has(draft.localId)) return;
    const verdict = verdictForRequestFailure(error, deviceOnlineNow());
    update(key, (list) => failUpload(list, draft.localId, verdict.issue, verdict.cause));
    return;
  }
  // 기다리는 사이 트레이가 비워졌다(지운 칩·로그아웃, #5799): 놓은 파일의 바이트를 보내지 않는다.
  if (!files.has(draft.localId)) return;

  const handle = putAttachmentBytes(
    session.uploadUrl,
    file,
    activeDraft.mime,
    (fraction) => {
      if (files.has(draft.localId)) update(key, (list) => progressUpload(list, draft.localId, fraction));
    }
  );
  inflight.set(draft.localId, handle);
  const result = await handle.done;
  inflight.delete(draft.localId);
  if (!files.has(draft.localId)) return;
  // 이어지는 요청(완료 · 크기 선언)은 올리기를 시작한 세션으로만 간다(#5816).
  if (!isCurrentSession(startedAs)) {
    update(key, (list) => failUpload(list, draft.localId, "unavailable"));
    return;
  }

  if (!result.ok) {
    if (result.failure === "aborted") {
      // 취소는 실패가 아니다. 칩이 이미 지워졌다면 되감을 행도 없다.
      update(key, (list) => rewindUpload(list, draft.localId));
      return;
    }
    const verdict = verdictForTransferFailure(result.failure, result.status, deviceOnlineNow());
    update(key, (list) => failUpload(list, draft.localId, verdict.issue, verdict.cause));
    return;
  }

  update(key, (list) => verifyUpload(list, draft.localId));
  // 가로세로 재기는 바이트가 다 올라간 지금 시작한다: 완료 왕복과 겹치고, 트레이가 같은 파일로 이미 시작한 풀기가 있으면 그것을 쓴다
  // (`imageDimensions.ts` 가 한 번만 풀게 한다 — 트레이 썸네일 시험이 「파일당 한 번」을 재고 있다). 선언할 수 없는 종류(닫힌 목록 밖, 인라인
  // 미리보기 상한을 넘는 큰 파일: 받는 쪽이 칸으로 그리지 않는다)는 풀지도 않는다.
  const sizing = wantsImageSize(activeDraft) ? measureImageFile(file).catch(() => null) : null;
  let row;
  try {
    row = await completeAttachmentUpload(
      target.workspaceId,
      target.channelId,
      session.id
    );
  } catch (error) {
    if (!files.has(draft.localId)) return;
    const verdict = verdictForRequestFailure(error, deviceOnlineNow());
    update(key, (list) => failUpload(list, draft.localId, verdict.issue, verdict.cause));
    return;
  }
  if (!files.has(draft.localId)) return;
  if (!isCurrentSession(startedAs)) {
    update(key, (list) => failUpload(list, draft.localId, "unavailable"));
    return;
  }
  // 완료 뒤, 「올림」으로 바꾸기 전: 아직 메시지에 안 묶였을 때만 서버가 받는다(위 「사진·GIF 의 가로세로 선언」).
  if (sizing !== null) await declareSize(target, row.id, activeDraft.mime, sizing);
  if (!files.has(draft.localId)) return;
  update(key, (list) => completeUpload(list, draft.localId, row.id));
}

/** 이 초안의 가로세로를 선언할 만한가: 서버의 닫힌 목록 안이고, 받는 쪽이 칸으로 그리는 크기(인라인 미리보기 상한 이하)다. */
function wantsImageSize(draft: AttachmentDraft): boolean {
  return canDeclareImageSize(draft.mime) && draft.sizeBytes <= INLINE_PREVIEW_MAX_BYTES;
}

/**
 * 선언 한 걸음. **덤이다**: 무엇이 잘못돼도 칩을 실패시키지 않는다. 코어의 `declareImageSize` 는 던지지 않고 예산(4초)이 넘으면
 * 기다리기를 그만두지만, 그것이 던지는 일이 생겨도 이 칸에서 끝난다 — 요약 없이 보내기가 계속된다.
 */
async function declareSize(
  target: UploadTarget,
  attachmentId: string,
  mime: string,
  size: Promise<PixelSize | null>
): Promise<void> {
  try {
    await declareImageSize({
      workspaceId: target.workspaceId,
      channelId: target.channelId,
      attachmentId,
      mime,
      measure: () => size,
    });
  } catch {
    // 요약 없이 간다. 받는 쪽이 지금처럼 기기 기억을 쓴다.
  }
}

/** 올릴 것이 남아 있는 동안 하나씩. 표면당 하나만 돈다. */
async function pump(key: string, target: UploadTarget): Promise<void> {
  if (pumping.has(key)) return;
  pumping.add(key);
  // 다음 건도 이 차례를 시작한 세션으로만 올린다(#5816).
  const startedAs = sessionStamp();
  try {
    for (;;) {
      if (!isCurrentSession(startedAs)) {
        // 이 차례에 남은 건은 시작한 세션의 것이다: 다른 세션으로 올리지 않고 실패로 둔다.
        update(key, (list) =>
          list.reduce(
            (rows, draft) => (draft.status === "ready" ? failUpload(rows, draft.localId, "unavailable") : rows),
            list
          )
        );
        return;
      }
      const next = read(key).drafts.find((draft) => draft.status === "ready");
      if (next === undefined) return;
      await uploadOne(key, target, next, startedAs);
    }
  } finally {
    pumping.delete(key);
  }
}

// ---- 바깥에서 부르는 것들 ----------------------------------------------------

export function addFiles(
  key: string,
  target: UploadTarget | null,
  picked: File[],
  batch?: { folders?: number }
): void {
  const folders = batch?.folders ?? 0;
  if (picked.length === 0) {
    if (folders > 0) {
      const surface = read(key);
      write(key, { ...surface, folders: surface.folders + folders });
    }
    return;
  }
  const incoming = picked.map((file) => {
    const localId = crypto.randomUUID();
    files.set(localId, file);
    return draftFor(localId, {
      name: file.name,
      // 빈 문자열은 브라우저가 확장자를 모른다는 뜻이다. 서버의 mime 검증은
      // `type/subtype` 형상을 요구하므로 빈 값은 400이 된다. mac이 같은 자리에서
      // 고른 기본값과 같은 값을 쓴다.
      mime: file.type === "" ? "application/octet-stream" : file.type,
      sizeBytes: file.size,
    });
  });
  const surface = read(key);
  const { next, rejected } = admitDrafts(surface.drafts, incoming);
  // 자리를 못 얻은 파일은 메모리에서도 놓는다.
  for (const draft of incoming.slice(incoming.length - rejected)) {
    files.delete(draft.localId);
  }
  write(key, {
    drafts: next,
    rejected: surface.rejected + rejected,
    folders: surface.folders + folders,
  });
  // 첫 글을 보내기 전에는 방이 없어서 파일만 담아 둬요.
  if (target) void pump(key, target);
}

/** 첫 글을 보낼 때 실제 방에 올려요. 글을 보내기 전까지는 올린 파일도 초안에 남겨요. */
export async function uploadFirstAttachments(key: string, target: UploadTarget): Promise<string[]> {
  await pump(key, target);
  const ids = peekSent(key).attachmentIds;
  if (ids.length !== read(key).drafts.length) throw new Error("attachments");
  return ids;
}

export function retryDraft(key: string, target: UploadTarget | null, localId: string): void {
  update(key, (list) => requeueUpload(list, localId));
  if (target) void pump(key, target);
}

export function dropDraft(key: string, localId: string): void {
  inflight.get(localId)?.abort();
  inflight.delete(localId);
  files.delete(localId);
  update(key, (list) => removeDraftFrom(list, localId));
}

export function clearSurface(key: string): void {
  for (const draft of read(key).drafts) {
    inflight.get(draft.localId)?.abort();
    inflight.delete(draft.localId);
    files.delete(draft.localId);
  }
  write(key, EMPTY);
}

/**
 * 한 대화의 트레이를 모두 비운다 - 대화 입력칸과 그 대화의 스레드 입력칸들(ADR-0177 증보 2026-11-14 D17 기기 줄, #5825). 1:1 대화에서
 * 나간 뒤 그 대화의 올리던 파일이 새 대화로 다시 나가지 않게 한다. 열쇠가 (워크스페이스, 채널, 뿌리)라 다른 대화의 트레이는 남는다.
 */
export function clearChannelSurfaces(
  workspaceId: string,
  channelId: string,
  slot: number = getCurrentSlot()
): void {
  const prefix = surfaceKey(workspaceId, channelId, "", slot);
  for (const key of [...surfaces.keys()]) {
    if (key.toLowerCase().startsWith(prefix.toLowerCase())) clearSurface(key);
  }
}

/** 받지 못한 것들에 대한 고지를 사람이 읽고 나면 지운다. */
export function acknowledgeNotices(key: string): void {
  const surface = read(key);
  if (surface.rejected === 0 && surface.folders === 0) return;
  write(key, { ...surface, rejected: 0, folders: 0 });
}

/**
 * 전송에 실을 것을 **보기만** 한다.
 *
 * 낙관적 echo 가 없는 표면(스레드 컴포저)이 쓴다. 거기서는 전송이 실패해도
 * 다시 보내기를 대신해 줄 행이 없으므로, 트레이를 비우는 것은 서버가 받았다는
 * 사실을 확인한 **뒤**여야 한다. 먼저 비우면 실패한 답글의 파일이 사라지고,
 * 사람은 같은 파일을 다시 찾아 붙여야 한다.
 */
export function peekSent(key: string): {
  attachmentIds: string[];
  attachments: MessageAttachment[];
} {
  const drafts = read(key).drafts;
  return {
    attachmentIds: attachmentIdsOf(drafts),
    attachments: sentAttachmentsOf(drafts),
  };
}

/**
 * 전송에 실을 것을 꺼내고 트레이를 비운다.
 *
 * 꺼내는 것과 비우는 것이 한 함수인 이유: 둘 사이에 렌더가 끼면 이미 보낸 파일이
 * 한 프레임 동안 트레이에 남고, 그 프레임에 전송을 한 번 더 누를 수 있다.
 */
export function takeSent(key: string): {
  attachmentIds: string[];
  attachments: MessageAttachment[];
} {
  const drafts = read(key).drafts;
  const attachmentIds = attachmentIdsOf(drafts);
  const attachments = sentAttachmentsOf(drafts);
  for (const draft of drafts) files.delete(draft.localId);
  write(key, EMPTY);
  return { attachmentIds, attachments };
}

/**
 * 거절된 글의 첨부를 입력창 트레이로 되돌린다(#6852 연필 「입력창으로」). 바이트는 이미 서버에 올라가 있고 거절된 글에 묶이지 않았으므로
 * 같은 id 로 다시 실을 수 있다 — 칩은 처음부터 「올림」이다. 트레이에 이미 무엇이 있으면 덮지 않고 `false`(쓰던 것을 지키는 규칙은
 * `seedComposerText`와 같다). 들였거나 들일 것이 없으면 `true`.
 */
export function adoptSentAttachments(key: string, attachments: readonly MessageAttachment[]): boolean {
  if (attachments.length === 0) return true;
  if (read(key).drafts.length > 0) return false;
  const drafts: AttachmentDraft[] = attachments.map((attachment) => ({
    localId: `sent:${attachment.id}`,
    name: attachment.name,
    mime: attachment.mime,
    sizeBytes: attachment.sizeBytes,
    sizeKnown: true,
    status: "uploaded",
    progress: 1,
    attachmentId: attachment.id,
  }));
  update(key, () => drafts);
  return true;
}

/**
 * 예약이 점유한 첨부**만** 트레이에서 뺀다 (ADR-0208 D11·D16).
 *
 * 보내기는 트레이를 통째로 비우지만(`takeSent`) 예약은 요청이 나는 동안 새로 붙인 파일이 있을 수 있어
 * **스냅샷에 든 것만** 뺀다. 예약이 첨부를 점유하므로(서버가 `attachment_reserved`로 지킨다) 남겨 두고
 * 그대로 보내면 `attachment_unavailable`이 된다. 서버가 201을 준 **뒤에만** 부른다. 파일 자체는 서버에
 * 남는다(초안과 같은 상태).
 *
 * id는 서버가 대소문자를 섞어 줄 수 있어 접어서 비교한다.
 */
export function dropClaimed(key: string, attachmentIds: readonly string[]): void {
  const claimed = new Set(attachmentIds.map((id) => id.toLowerCase()));
  if (claimed.size === 0) return;
  const isClaimed = (draft: { attachmentId?: string }): boolean =>
    draft.attachmentId !== undefined && claimed.has(draft.attachmentId.toLowerCase());
  for (const draft of read(key).drafts) {
    if (!isClaimed(draft)) continue;
    inflight.get(draft.localId)?.abort();
    inflight.delete(draft.localId);
    files.delete(draft.localId);
  }
  update(key, (list) => list.filter((draft) => !isClaimed(draft)));
}

function ownsSurfaceKey(key: string, slot: number): boolean {
  return slot === FIRST_SLOT ? !/^slot[2-9]\|/.test(key) : key.startsWith(`slot${slot}|`);
}

/**
 * 세션이 끝났다(로그아웃·토큰 만료, #5799 · ADR-0227 D5 · #6368). `slot`이 주어지면 그 칸의 트레이만 비우고 올리던 것을 멈춘다
 * (다른 칸의 첨부 초안은 남긴다). 인자가 없으면 모든 칸의 트레이를 비운다.
 */
export function clearAllAttachmentTrays(slot?: number): void {
  if (slot === undefined) {
    for (const handle of inflight.values()) handle.abort();
    inflight.clear();
    files.clear();
    emit(new Map());
    return;
  }
  const next = new Map(surfaces);
  let changed = false;
  for (const [key, surface] of surfaces) {
    if (!ownsSurfaceKey(key, slot)) continue;
    changed = true;
    next.delete(key);
    for (const draft of surface.drafts) {
      inflight.get(draft.localId)?.abort();
      inflight.delete(draft.localId);
      files.delete(draft.localId);
    }
  }
  if (changed) emit(next);
}

/** 테스트 전용 초기화. 모듈 전역이 테스트 사이를 넘어가지 않게 한다. */
export function resetAttachmentDraftsForTest(): void {
  for (const handle of inflight.values()) handle.abort();
  inflight.clear();
  files.clear();
  pumping.clear();
  emit(new Map());
}
