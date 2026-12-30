import type { PlainMessageKey } from "@momo/core/i18n/keys";
import {
  ApiError,
  completeAttachmentUpload,
  createAttachmentUpload,
  openDirectMessage,
  sendMessage,
  type Channel,
  type Message,
} from "@momo/core/lib/api";
import { verdictForRequestFailure, verdictForTransferFailure } from "@momo/core/features/connection/uploadFailure";
import { sanitizeImageFile } from "@/features/attachments/lazyImageSanitize";
import { putAttachmentBytes, type UploadHandle, type UploadResult } from "@/features/attachments/uploadTransport";

// =============================================================================
// 「AI와 만들기」 요청을 보내는 순서 (#4820 B).
//
// 새 업로드·전송 길이 없다. 이미 있는 것을 이 순서로 부를 뿐이다:
//   1. openDirectMessage          그 에이전트와의 DM을 연다(쌍마다 멱등).
//   2. createAttachmentUpload → putAttachmentBytes → completeAttachmentUpload
//                                 컴포저 트레이(attachments/draftStore)가 쓰는 세 왕복 그대로.
//                                 PUT 은 베어러를 싣지 않고 CSP 감지를 하는 유일한 길이다.
//   3. sendMessage                본문과 첨부를 한 메시지로. clientMsgId 멱등.
//
// 사진이 없으면(#8136) 2는 없고 3이 「말만으로 부탁한 만들기」 표시를 싣는다. 표시는 사진이 있는가 하나로 정해지고 부르는 쪽이 따로 넘기지 않는다.
// 앱 아이콘(#8158, ADR-0240 D2)은 늘 말로만 부탁하고 자기 표시를 싣는다.
//
// 다시 시도는 실패한 단계에서 이어 간다: 이미 연 DM과 올린 첨부를 다시 만들지 않고,
// 보내기를 다시 해도 같은 clientMsgId 라서 서버가 메시지를 하나만 만든다. 입력이 바뀌면
// 바뀐 만큼만 새로 한다(resumeAttempt).
// =============================================================================

export type MakeStep = "dm" | "upload" | "send";

export interface MakeAttempt {
  readonly agentId: string;
  /** 원본 사진. 없으면 말만으로 부탁한다. */
  file: File | null;
  body: string;
  clientMsgId: string;
  channel?: Channel;
  attachmentId?: string;
  /** 보내기 요청이 한 번이라도 나갔는가. 나갔다면 그 첨부는 이미 메시지에 묶였을 수 있다. */
  sendStarted: boolean;
  /** 이모티콘이 아니라 앱 아이콘을 부탁한다. 사진은 없다. */
  readonly appIcon?: boolean;
}

export interface MakeInput {
  agentId: string;
  file: File | null;
  body: string;
  appIcon?: boolean;
}

/** 이전 시도에서 이어 갈 것과 새로 할 것을 가른다. */
export function resumeAttempt(prev: MakeAttempt | null, input: MakeInput, newId: () => string = () => crypto.randomUUID()): MakeAttempt {
  // 다른 에이전트는 다른 DM이고, 첨부는 대화에 묶여 있으므로 처음부터 한다.
  if (prev === null || prev.agentId !== input.agentId) {
    return { agentId: input.agentId, file: input.file, body: input.body, clientMsgId: newId(), sendStarted: false, appIcon: input.appIcon };
  }
  // 다른 사진: 다시 올리고 새 메시지다.
  if (prev.file !== input.file) {
    return { agentId: prev.agentId, file: input.file, body: input.body, clientMsgId: newId(), channel: prev.channel, sendStarted: false };
  }
  // 같은 사진, 다른 본문: 새 메시지다. 앞선 보내기가 나갔다면 그 첨부는 이미 묶였을 수 있어 다시 올린다.
  if (prev.body !== input.body) {
    return { agentId: prev.agentId, file: prev.file, body: input.body, clientMsgId: newId(), channel: prev.channel, attachmentId: prev.sendStarted ? undefined : prev.attachmentId, sendStarted: false, appIcon: prev.appIcon };
  }
  return prev;
}

/** 이 칸이 실패했다는 사실과 원인. 한 줄 문구는 makeFailureKey 이 만든다. */
export class MakeStepError extends Error {
  readonly step: MakeStep;
  readonly cause: unknown;
  constructor(step: MakeStep, cause: unknown) {
    super(`make request failed at ${step}`);
    this.name = "MakeStepError";
    this.step = step;
    this.cause = cause;
  }
}

/** PUT 이 끝나지 못했다. `status` 는 상대가 답한 코드. */
class UploadFailed extends Error {
  readonly failure: UploadResult["failure"];
  readonly status: number | undefined;
  constructor(result: UploadResult) {
    super("attachment bytes were not accepted");
    this.name = "UploadFailed";
    this.failure = result.failure;
    this.status = result.status;
  }
}

export interface MakeRunHooks {
  step: (step: MakeStep) => void;
  /** 올리는 중인 PUT. 화면이 닫히면 호출부가 abort 한다. 끝나면 null. */
  uploading: (handle: UploadHandle | null) => void;
  cancelled: () => boolean;
}

/** 이어 갈 수 있는 곳부터 끝까지. 화면이 사라졌으면 "cancelled", 실패하면 MakeStepError. */
export async function runMakeAttempt(workspaceId: string, attempt: MakeAttempt, hooks: MakeRunHooks): Promise<{ channel: Channel; message: Message } | "cancelled"> {
  if (attempt.channel === undefined) {
    hooks.step("dm");
    try {
      attempt.channel = (await openDirectMessage(workspaceId, attempt.agentId)).channel;
    } catch (cause) {
      throw new MakeStepError("dm", cause);
    }
    if (hooks.cancelled()) return "cancelled";
  }
  const channel = attempt.channel;
  let attachmentId = attempt.attachmentId;
  if (attempt.file !== null && attachmentId === undefined) {
    hooks.step("upload");
    try {
      const sanitized = await sanitizeImageFile(attempt.file);
      if (hooks.cancelled()) return "cancelled";
      if (!sanitized.ok) {
        throw new Error(`image sanitize failed: ${sanitized.reason}`);
      }
      const file = sanitized.file;
      const uploadMime = file.type === "" ? attempt.file.type : file.type;
      const session = await createAttachmentUpload(workspaceId, channel.id, { name: file.name, mime: uploadMime, size: file.size });
      if (hooks.cancelled()) return "cancelled";
      const handle = putAttachmentBytes(session.uploadUrl, file, uploadMime, () => {});
      hooks.uploading(handle);
      const result = await handle.done;
      hooks.uploading(null);
      if (!result.ok) {
        if (result.failure === "aborted") return "cancelled";
        throw new UploadFailed(result);
      }
      attachmentId = (await completeAttachmentUpload(workspaceId, channel.id, session.id)).id;
      attempt.attachmentId = attachmentId;
    } catch (cause) {
      throw new MakeStepError("upload", cause);
    }
    if (hooks.cancelled()) return "cancelled";
  }
  hooks.step("send");
  attempt.sendStarted = true;
  try {
    const words = attempt.appIcon ? { appIconMake: true } : { expressionMake: true };
    const message = await sendMessage(workspaceId, channel.id, attempt.clientMsgId, attempt.body, attachmentId === undefined ? words : { attachmentIds: [attachmentId] });
    return { channel, message };
  } catch (cause) {
    if (attempt.file === null && !attempt.appIcon && isWordsUnsupported(cause)) refusedWorkspaces.add(workspaceId);
    throw new MakeStepError("send", cause);
  }
}

// 말만으로 부탁하는 표시를 모르는 서버는 글을 저장하지 않고 422로 답한다(코드 없음). 능력을 미리 물을 길이 서버에 없어서, 한 번 들은 답을 앱이 켜져 있는
// 동안 기억하고 다음부터는 보내기 전에 말한다.
const UNKNOWN_KEY_STATUS = 422;
// 열쇠는 워크스페이스다: 한 워크스페이스는 한 서버에만 있어서 서버 주소를 읽을 까닭이 없다.
const refusedWorkspaces = new Set<string>();
const isWordsUnsupported = (cause: unknown): boolean => cause instanceof ApiError && cause.status === UNKNOWN_KEY_STATUS && cause.code === undefined;
/** 이 워크스페이스의 서버가 말만으로 부탁하는 길을 모른다고 이미 답했는가. */
export const wordsRefusedIn = (workspaceId: string): boolean => refusedWorkspaces.has(workspaceId);
export function forgetWordsRefusedForTest(): void {
  refusedWorkspaces.clear();
}

function statusOf(cause: unknown): number | undefined {
  if (cause instanceof ApiError) return cause.status;
  if (cause instanceof UploadFailed) return cause.status;
  return undefined;
}

/** 단계별 한 줄: 무슨 일이 있었고 다음에 무엇을 하면 되는가. 영구적인 원인은 그대로 말한다. */
export function makeFailureKey(step: MakeStep, cause: unknown): PlainMessageKey {
  const status = statusOf(cause);
  if (step === "dm") {
    if (status === 403) return "expressions.make.failDmForbidden";
    if (status === 404) return "expressions.make.failDmMissing";
    return "expressions.make.failDm";
  }
  if (step === "upload") {
    if (cause instanceof UploadFailed && cause.failure === "blocked") return "expressions.make.failUploadBlocked";
    // 502·504·코드 없는 503은 「보관소 없음」이 아니라 닿지 못함이다(#5221): 아래 기본 문장(연결을 확인하고 다시 시도)이 맞는다.
    // 우리 서버가 코드를 붙여 직접 낸 503만 보관소 이야기로 남는다.
    const { issue } =
      cause instanceof UploadFailed
        ? verdictForTransferFailure(cause.failure, cause.status, null)
        : verdictForRequestFailure(cause, null);
    switch (issue) {
      case "too-large":
        return "expressions.make.failUploadTooLarge";
      case "forbidden":
        return "expressions.make.failUploadForbidden";
      case "no-archive":
        return "expressions.make.failUploadNoArchive";
      default:
        return "expressions.make.failUpload";
    }
  }
  return isWordsUnsupported(cause) ? "expressions.make.wordsUnsupported" : "expressions.make.failSend";
}
