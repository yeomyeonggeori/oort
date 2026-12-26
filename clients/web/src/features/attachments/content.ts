import { useCallback, useEffect, useState } from "react";
import { hasPdfSignature } from "@momo/core/features/attachments/model";
import { fetchAttachmentContent, type AttachmentProgress } from "@momo/core/lib/api";
import { downloads } from "@/features/downloads/downloadsStore";
import { IS_TAURI } from "@/lib/env";
import { subscribeAccountErased } from "@/lib/session";
import { createSlotEraseGeneration, slotOfAccountKey } from "@/lib/slotEraseGeneration";
import { openPdfInDesktopViewer } from "@/lib/tauri";
import { currentAccountKey } from "@/app/queryClient";

// =============================================================================
// 첨부 바이트를 화면으로 (ADR-0151 D2 / #1202 첨부 축).
//
// 바이트로 가는 길은 하나다: `GET …/attachments/{id}/content`, 베어러를 실은
// 인가 프록시. Drive URL 은 클라에 오지 않고, 서버가 채널 멤버십을 확인한 뒤에야
// 스트림을 연다. 그래서 이 파일이 하는 일은 「받아서 화면에 거는 것」뿐이고,
// 「누가 볼 수 있는가」는 한 줄도 여기서 판정하지 않는다 — 서버가 404 로 답하면
// 카드가 실패를 말하고 끝이다(클라가 임의로 잠그면 서버 판정과 두 개의 답이 생긴다).
//
// ## 왜 `data:` URL 인가 — 고른 것이 아니라 남은 것이다
//
// 세 제약이 동시에 걸린다.
//
//   1. `<img src>` 는 `Authorization` 헤더를 실을 수 없다. 그래서 프록시 주소를
//      그대로 걸 수 없고, 바이트를 먼저 받아야 한다.
//   2. 받은 `Blob` 을 `URL.createObjectURL` 로 걸면 `blob:` 스킴이 되는데,
//      배포된 CSP 는 `img-src 'self' data:` 다 — `blob:` 은 `'self'` 가 아니고
//      (스킴이 다르다) 목록에도 없다. 깨진 상자로 그려진다.
//   3. CSP 를 넓히는 것은 이 티켓의 권한이 아니다(보안 경계 = ADR 사안).
//
// 남는 것이 `data:` 다. 대가는 base64 의 약 1.33배 메모리이고, 그래서 코어가
// `INLINE_PREVIEW_MAX_BYTES` 로 상한을 둔다. 상한을 넘는 이미지는 미리보기 대신
// 파일 카드로 서고, 그것은 잘린 미리보기보다 정직하다.
//
// 내려받기는 다른 이야기다. `<a download>` 는 `img-src` 의 관할이 아니므로
// `blob:` 을 그대로 쓸 수 있고, 100 MB 를 base64 로 만들 이유가 없다.
// =============================================================================

/**
 * 이미 만든 미리보기. **모듈 전역**인 이유는 react-virtuoso 가 화면 밖 행을
 * 언마운트하기 때문이다: 컴포넌트 상태에 두면 스크롤을 올렸다 내릴 때마다 같은
 * 이미지를 다시 받는다. 서버가 `Cache-Control: private, no-store` 를 붙이므로
 * 브라우저 캐시는 그것을 대신해 주지 않는다.
 */
const previews = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();
const previewListeners = new Map<string, Set<(state: PreviewState) => void>>();
const eraseGen = createSlotEraseGeneration();

// 미리보기 · 진행 중 요청 · 구독은 **계정(칸 · 세대)마다** 따로다(ADR-0227 D5 · I-3, #6176). 첨부 id 는 서버마다 따로 발급돼
// 두 계정에서 같을 수 있고, 전환 전에 떠난 요청의 답은 그 계정의 자리에만 내려앉는다 — 다음 계정의 화면에는 실리지 않는다.
function previewKey(accountKey: string, attachmentId: string): string {
  return `${accountKey}|${attachmentId}`;
}

// 칸이 비워지면 그 계정의 미리보기와 진행 중 요청도 함께 간다(I-5). 비우기 전에 떠난 요청의 늦은 답은
// 지움 세대(`eraseGen`)로 버려 캐시에 다시 들어오지 못하게 한다. 다른 계정의 것은 그대로다.
subscribeAccountErased(({ slot }) => {
  eraseGen.bump(slot);
  const prefix = `${slot}:`;
  for (const key of [...previews.keys()]) if (key.startsWith(prefix)) previews.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
});

/** 세션 하나가 무한정 쌓지 않게. 오래된 것부터 놓는다(Map 은 삽입 순서를 안다). */
const PREVIEW_LIMIT = 60;

function remember(id: string, dataUrl: string): void {
  previews.set(id, dataUrl);
  while (previews.size > PREVIEW_LIMIT) {
    const oldest = previews.keys().next();
    if (oldest.done) break;
    previews.delete(oldest.value);
  }
}

function publishPreviewState(id: string, state: PreviewState): void {
  for (const listener of previewListeners.get(id) ?? []) listener(state);
}

function subscribePreviewState(
  id: string,
  listener: (state: PreviewState) => void
): () => void {
  let listeners = previewListeners.get(id);
  if (listeners === undefined) {
    listeners = new Set();
    previewListeners.set(id, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) previewListeners.delete(id);
  };
}

export function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result === "string") resolve(result);
      else reject(new Error("preview"));
    };
    reader.onerror = () => reject(new Error("preview"));
    reader.readAsDataURL(blob);
  });
}

export type PreviewState =
  | { status: "loading" }
  | { status: "ready"; dataUrl: string }
  | { status: "failed" };

export type AttachmentPreviewState = PreviewState & { retry: () => void };

function loadAttachmentPreview(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
  accountKey: string = currentAccountKey()
): Promise<string> {
  const key = previewKey(accountKey, attachmentId);
  const hit = previews.get(key);
  if (hit !== undefined) {
    publishPreviewState(key, { status: "ready", dataUrl: hit });
    return Promise.resolve(hit);
  }

  let request = inflight.get(key);
  if (request !== undefined) return request;

  publishPreviewState(key, { status: "loading" });
  const slot = slotOfAccountKey(accountKey);
  const startedErase = eraseGen.current(slot);
  request = fetchAttachmentContent(workspaceId, channelId, attachmentId)
    .then(readAsDataUrl)
    .then((dataUrl) => {
      if (!eraseGen.isCurrent(slot, startedErase)) throw new Error("preview");
      remember(key, dataUrl);
      publishPreviewState(key, { status: "ready", dataUrl });
      return dataUrl;
    })
    .catch((error: unknown) => {
      if (eraseGen.isCurrent(slot, startedErase)) {
        publishPreviewState(key, { status: "failed" });
      }
      throw error;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

/**
 * 인라인 미리보기 한 장. `enabled` 가 거짓이면 요청 자체를 하지 않는다 — 미리보기를
 * 안 여는 첨부까지 바이트를 받아 오면 타임라인 한 화면이 수십 MB 를 긷는다.
 */
export function useAttachmentPreview(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
  enabled: boolean
): AttachmentPreviewState {
  // 이 화면이 그리는 계정. 전환하면 공급자가 아래를 다시 붙이므로 렌더마다 읽어도 한 화면 안에서는 같다.
  const accountKey = currentAccountKey();
  const cached = previews.get(previewKey(accountKey, attachmentId));
  const [state, setState] = useState<PreviewState>(
    cached === undefined
      ? { status: "loading" }
      : { status: "ready", dataUrl: cached }
  );

  useEffect(() => {
    if (!enabled) return;
    const key = previewKey(accountKey, attachmentId);
    const unsubscribe = subscribePreviewState(key, setState);
    const hit = previews.get(key);
    if (hit !== undefined) {
      setState({ status: "ready", dataUrl: hit });
      return unsubscribe;
    }
    setState({ status: "loading" });
    // 같은 첨부를 두 행이 동시에 그릴 수 있다(스레드 패널과 채널). 요청은 하나고,
    // 라이트박스의 재시도 결과도 이 구독으로 타임라인 미리보기에 함께 돌아온다.
    void loadAttachmentPreview(workspaceId, channelId, attachmentId, accountKey).catch(() => {});
    return unsubscribe;
  }, [workspaceId, channelId, attachmentId, enabled, accountKey]);

  const retry = useCallback(() => {
    if (!enabled) return;
    setState({ status: "loading" });
    void loadAttachmentPreview(workspaceId, channelId, attachmentId, accountKey).catch(() => {});
  }, [workspaceId, channelId, attachmentId, enabled, accountKey]);

  return { ...state, retry };
}

/**
 * 파일을 디스크로.
 *
 * 데스크탑 셸에서는 다운로드 매니저를 거친다(#4587): 받는 동안의 진행을 재고, 셸이 다운로드
 * 폴더에 쓰고, 상단 오른쪽 패널의 목록이 그 기록을 든다. 셸에서 `<a download>`도 파일은 쓴다
 * (wry의 기본 다운로드 핸들러가 받아들여 OS 다운로드 폴더에 저장한다: 실기 확인, #4587). 다만 앱은
 * 진행도, 끝난 이름도, 어디에 놓였는지도 알 길이 없어 패널이 보여 줄 것이 없다. 끝나면 resolve,
 * 못 끝나면 reject하므로 부르는 카드의 바쁨·실패 표시는 그대로다.
 *
 * 브라우저 탭은 아래 그대로다: `<a href download>`를 만들어 누르고 곧바로 치운다. 서버가 이미
 * `Content-Disposition: attachment` 를 붙이지만 그 헤더는 **주소로 이동할 때만**
 * 뜻이 있고, 여기서는 바이트가 이미 손에 있다 — 이름을 붙이는 것은 이 쪽이다.
 *
 * 실패는 던진다. 부르는 카드가 자기 자리에서 문장으로 말한다.
 */
export async function downloadAttachment(
  workspaceId: string,
  channelId: string,
  attachment: { id: string; name: string; mime?: string; sizeBytes?: number },
  onProgress?: AttachmentProgress
): Promise<void> {
  if (IS_TAURI) {
    await downloads.start({ workspaceId, channelId, attachment });
    return;
  }
  const blob =
    onProgress === undefined
      ? await fetchAttachmentContent(workspaceId, channelId, attachment.id)
      : await fetchAttachmentContent(
          workspaceId,
          channelId,
          attachment.id,
          undefined,
          onProgress
        );
  saveInBrowser(blob, attachment.name);
}

/** 받은 바이트를 브라우저의 내려받기로 넘긴다. */
export function saveInBrowser(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = name;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // 즉시 놓으면 Safari 가 저장을 시작하기 전에 주소가 죽는다. 한 틱 뒤에.
    setTimeout(() => URL.revokeObjectURL(href), 0);
  }
}

// ---- PDF 열기 (#2701) ------------------------------------------------------
//
// 임베드 뷰어가 아니라 새 창인 이유는 CSP 다. 웹은 `default-src 'self'`(그래서
// `frame-src`·`object-src` 도 'self'), 데스크탑은 `frame-src 'none'; object-src
// 'none'` 이다. 받은 바이트는 `blob:` 이나 `data:` 로만 화면에 걸 수 있는데 둘 다
// 'self' 가 아니므로 `<iframe>`·`<embed>` 는 빈 상자가 된다. CSP 를 넓히는 것은
// 보안 경계 변경이라 이 티켓의 권한이 아니다.
//
// 새 **최상위** 창의 탐색은 CSP 의 관할이 아니므로 `blob:` 을 걸 수 있다. 그 대신
// 그 창은 이 앱과 같은 출처의 문서다. 그래서 두 가지를 못 박는다:
//   1. Blob 타입은 서버가 준 타입이 아니라 이 쪽이 정한 `application/pdf` 다.
//      브라우저는 그것을 PDF 뷰어로 열지 HTML 로 해석하지 않는다.
//   2. 바이트 머리가 `%PDF-` 가 아니면 열지 않는다(`hasPdfSignature`).
//
// 창은 **클릭 순간** 먼저 연다(`window.open("")`). 바이트를 기다린 뒤에 열면
// 사용자 활성화가 만료돼 팝업 차단에 걸린다. 그 빈 창은 같은 출처라 `opener` 를
// 끊고, 바이트가 오면 `location.replace` 로 주소만 바꾼다.

export type PdfOpenFailure = "blocked" | "not-pdf" | "failed";

export class PdfOpenError extends Error {
  readonly reason: PdfOpenFailure;
  constructor(reason: PdfOpenFailure) {
    super(`pdf open ${reason}`);
    this.name = "PdfOpenError";
    this.reason = reason;
  }
}

/**
 * 새 창에 걸린 `blob:` 주소를 놓을 때까지의 시간. 즉시 놓으면 뷰어가 문서를 읽기
 * 전에 주소가 죽는다. 1분이면 느린 뷰어도 읽고, 탭 하나가 PDF 를 무한정 쥐지 않는다.
 *
 * 알고 둔 대가 (design-review L2): 1분 뒤 그 탭을 새로고침하면 오류 페이지가 되고,
 * 뷰어의 제목·저장 이름은 파일명이 아니라 blob UUID 다. 저장은 카드의 내려받기가
 * 맡는다(이름이 붙는다). 이것을 「고치려고」 수명을 늘리면 탭마다 PDF 전체가
 * 메모리에 남는다.
 */
const PDF_URL_LIFETIME_MS = 60_000;

/** 머리 판정에 읽는 바이트 수. `hasPdfSignature` 의 창과 같다. */
const PDF_HEAD_BYTES = 1024;

function readAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (result instanceof ArrayBuffer) resolve(result);
      else reject(new Error("pdf head"));
    };
    reader.onerror = () => reject(new Error("pdf head"));
    reader.readAsArrayBuffer(blob);
  });
}

/** 클릭 순간 부른다. 막혔으면 null 이다. */
export function openPdfWindow(openingText: string): Window | null {
  const target = window.open("", "_blank");
  if (target === null) return null;
  try {
    target.opener = null;
  } catch {
    /* 교차 출처가 되는 브라우저는 없지만, 끊지 못해도 열기는 계속한다. */
  }
  try {
    // 바이트가 오기 전의 빈 창이 흰 면으로만 서 있지 않게 한 줄을 적는다.
    // 마크업이 아니라 텍스트 노드다: 이 문서는 이 앱과 같은 출처다.
    target.document.title = openingText;
    target.document.body.textContent = openingText;
  } catch {
    /* 적지 못해도 열기는 계속한다. */
  }
  return target;
}

/**
 * 열어 둔 창에 PDF 를 건다. 실패하면 그 창을 닫고 `PdfOpenError` 를 던진다 —
 * 빈 창을 남겨 두는 것은 화면이 아무 말도 안 하는 것과 같다.
 */
export async function openPdfAttachment(
  workspaceId: string,
  channelId: string,
  attachment: { id: string; name: string },
  target: Window
): Promise<void> {
  try {
    target.opener = null;
  } catch {
    /* openPdfWindow 와 같은 이유 */
  }
  let body: Blob;
  let head: ArrayBuffer;
  try {
    body = await fetchAttachmentContent(workspaceId, channelId, attachment.id);
    // 머리만 읽는다. 판정에 필요한 것은 앞 1 KB 이고, 본문은 Blob 째로 다시
    // 감싸면 된다 — 100 MB PDF 를 ArrayBuffer 로 한 번 더 복사할 이유가 없다.
    head = await readAsArrayBuffer(body.slice(0, PDF_HEAD_BYTES));
  } catch {
    target.close();
    throw new PdfOpenError("failed");
  }
  if (!hasPdfSignature(new Uint8Array(head))) {
    target.close();
    throw new PdfOpenError("not-pdf");
  }
  const href = URL.createObjectURL(new Blob([body], { type: "application/pdf" }));
  target.location.replace(href);
  setTimeout(() => URL.revokeObjectURL(href), PDF_URL_LIFETIME_MS);
}

/**
 * 데스크탑 셸의 PDF 열기 (#2701).
 *
 * 셸에는 새 창도 임베드도 없다(wry 가 `window.open` 을 버리고, CSP 가
 * `frame-src 'none'; object-src 'none'`). 그래서 같은 프록시 바이트를 네이티브
 * 명령(`open_pdf_attachment`, `pdf_viewer.rs`)에 넘겨 OS 기본 PDF 뷰어로 연다.
 * 머리 판정은 여기서 한 번, 셸에서 한 번 더 한다 — 네이티브 경계는 호출자의
 * 규율을 물려받지 않는다.
 */
export async function openPdfAttachmentInDesktop(
  workspaceId: string,
  channelId: string,
  attachment: { id: string; name: string }
): Promise<void> {
  let bytes: Uint8Array;
  try {
    const blob = await fetchAttachmentContent(workspaceId, channelId, attachment.id);
    bytes = new Uint8Array(await readAsArrayBuffer(blob));
  } catch {
    throw new PdfOpenError("failed");
  }
  if (!hasPdfSignature(bytes.subarray(0, PDF_HEAD_BYTES))) {
    throw new PdfOpenError("not-pdf");
  }
  try {
    await openPdfInDesktopViewer(bytes, attachment.name);
  } catch {
    throw new PdfOpenError("failed");
  }
}

/** 테스트 전용. 모듈 전역 캐시가 테스트 사이를 넘어가지 않게 한다. */
export function resetAttachmentPreviewsForTest(): void {
  previews.clear();
  inflight.clear();
  previewListeners.clear();
  eraseGen.reset();
}
