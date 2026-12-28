import { authedRequest, holdRefusedRequest, refusedRequestHeld, refusedRequestKey, rotateAfterUnauthorized } from "@momo/core/lib/api";
import { sessionStamp } from "@momo/core/lib/sessionStamp";
import { sanitizeImageFile } from "@/features/attachments/lazyImageSanitize";
import { AUTHED_REDIRECT, bearerHeaders, bindCredential, credentialUrl, isRedirectAnswer } from "@momo/core/lib/requestBinding";
import { createExpressionFixtureServer } from "@momo/core/features/expressions/fixtureServer";
import { errorCodeOf } from "@momo/core/features/expressions/photo";
import { FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID } from "@momo/core/features/expressions/fixtures";
import type { ExpressionFixtureRequest } from "@momo/core/features/expressions/fixtureServer";
import type { PhotoFailureCode, PhotoProvider } from "@momo/core/features/expressions/photo";
import type { ManualUploadCode } from "@momo/core/features/expressions/types";

export interface ExpressionRequest extends ExpressionFixtureRequest {
  file?: File;
  /** 이 요청이 기다릴 수 있는 시간. 없으면 15초(사진을 모델에 보내는 요청만 더 길다). */
  timeoutMs?: number;
}
/** 서버가 답한 상태와 닫힌 `error.code`(있으면). 그 밖의 글은 싣지 않는다. */
export class ExpressionHttpError extends Error {
  constructor(readonly status: number, readonly code: string | undefined) { super(String(status)); }
}
export interface ExpressionTransport {
  json(request: ExpressionRequest): Promise<unknown>;
  image(path: string): Promise<string>;
}
function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("image"));
    reader.onerror = () => reject(new Error("image"));
    reader.readAsDataURL(blob);
  });
}
// Binary/multipart exchanges share the core's single rotation rule. Paths are
// constructed by the library, never supplied by media metadata or an external URL.
async function binaryRequest(path: string, init: RequestInit = {}, timeoutMs = 15000) {
  if (!/^\/v1\/workspaces\/[^/]+\/(expressions|expression-drafts)(\/|\?|$)/.test(path)) throw new Error("expression path");
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  // Sent again only as the session that sent it (#5816), to the server and pin read with it (ADR-0227 I-1 · I-2).
  const sentAs = sessionStamp();
  const bound = bindCredential();
  const send = async () => {
    // Its own account's token, whichever account is current by now (ADR-0227 I-2).
    const token = sentAs.account.getAccessToken();
    const url = credentialUrl({ token, base: bound.base, pin: bound.pin }, path);
    const response = await fetch(url, { ...init, headers: bearerHeaders(token, init.headers), signal: controller.signal, cache: "no-store", ...(token ? { redirect: AUTHED_REDIRECT } : {}) });
    if (token && isRedirectAnswer(response)) throw new ExpressionHttpError(0, undefined);
    return response;
  };
  try {
    let response = await send();
    // `live`: a rotation was accepted, or this same request was refused right after one moments ago (ADR-0227 D7).
    const key = refusedRequestKey(path, init);
    let live = response.status === 401 && refusedRequestHeld(sentAs, key);
    if (!live && response.status === 401 && sentAs.account.getRefreshToken() && await rotateAfterUnauthorized(sentAs)) {
      live = true;
      response = await send();
      if (response.status === 401) holdRefusedRequest(sentAs, key);
    }
    // On a live session a 401 is this request's answer, not the session's end (ADR-0227 D7).
    if (response.status === 401 && !live) sentAs.account.markAuthExpired();
    if (!response.ok) throw new ExpressionHttpError(response.status, errorCodeOf(await response.text()));
    // Read bytes inside the request deadline as well.
    return await response.blob();
  } finally { window.clearTimeout(timeout); }
}
export const expressionHttpTransport: ExpressionTransport = {
  async json(request) {
    if (request.file) {
      // 사진은 서버(와 모델 제공자)로 가기 전에 정리한다. 정리하지 못하면 요청 0건으로 기존 실패 처리에 맡긴다(#7359).
      const sanitized = await sanitizeImageFile(request.file);
      if (!sanitized.ok) throw new ExpressionHttpError(0, undefined);
      const form = new FormData();
      if (request.body) form.append("metadata", new Blob([JSON.stringify(request.body)], { type: "application/json" }));
      form.append("file", sanitized.file);
      const blob = await binaryRequest(request.path, { method: request.method, body: form }, request.timeoutMs);
      return JSON.parse(await blob.text()) as unknown;
    }
    const response = await authedRequest(request.path, { method: request.method, body: request.body === undefined ? undefined : JSON.stringify(request.body) });
    return response.json<unknown>();
  },
  async image(path) {
    const blob = await binaryRequest(path);
    if (!["image/png", "image/gif"].includes(blob.type)) throw new Error("expression image type");
    return dataUrl(blob);
  },
};

/** Same port and paths as production; only the transport is replaced. */
export function createExpressionFixtureTransport(workspaceId: string, memberId: string, importFailure?: ManualUploadCode, photo: { model?: "none" | PhotoProvider; failure?: PhotoFailureCode } = {}): ExpressionTransport {
  const server = createExpressionFixtureServer({ nowMs: Date.now(), importFailure, photoModel: photo.model, photoFailure: photo.failure });
  const pathFor = (path: string) => path.replace(`/workspaces/${workspaceId}/`, `/workspaces/${FIXTURE_WORKSPACE_ID}/`);
  return {
    async json(request) {
      const response = server.request({ ...request, path: pathFor(request.path) });
      if (response.status >= 400) {
        const code = (response.json as { error?: { code?: unknown } } | undefined)?.error?.code;
        throw new ExpressionHttpError(response.status, typeof code === "string" ? code : undefined);
      }
      return JSON.parse(JSON.stringify(response.json).replaceAll(FIXTURE_WORKSPACE_ID, workspaceId).replaceAll(FIXTURE_MEMBER_ID, memberId)) as unknown;
    },
    async image(path) {
      const response = server.request({ method: "GET", path: pathFor(path) });
      if (response.status !== 200 || !response.bodyBase64) throw new Error("expression image");
      return `data:${response.headers?.["Content-Type"]};base64,${response.bodyBase64}`;
    },
  };
}
