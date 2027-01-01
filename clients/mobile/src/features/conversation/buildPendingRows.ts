import { bundleCarriesOptions, planSendBundle } from '@momo/core/features/expressions/sendBundle';
import type { PendingMessage } from '@momo/core/features/timeline/model';
import type { MessageAttachment } from '@momo/core/features/attachments/model';
import type { Expression } from '@momo/core/features/expressions/types';

export function buildPendingRows({
  channel,
  authorMemberId,
  sinceSeq,
  rootId,
  replyToId,
  reuseClientMsgId,
  body,
  attachments,
  flags,
}: {
  channel: string;
  authorMemberId: string;
  sinceSeq: number | null;
  rootId?: string;
  replyToId?: string;
  reuseClientMsgId?: string;
  body: string;
  attachments?: MessageAttachment[];
  flags?: { expression?: Expression; suppressUnfurl?: boolean };
}): PendingMessage[] {
  const expression = flags?.expression ?? null;
  // 이모티콘과 글을 한 번에(#5452): 표현 메시지 → 글 메시지. 표현이 없으면 메시지 하나이고 아래 행은 예전과 한 글자도 다르지 않다.
  const bundle =
    expression === null
      ? null
      : planSendBundle({
          expression,
          text: body,
          hasAttachments: (attachments?.length ?? 0) > 0,
          newId: () => crypto.randomUUID(),
        });
  if (bundle !== null && !bundle.ok) return [];
  // 인용·첨부·링크 미리보기 끄기는 마지막 메시지(글)가 나른다. 표현 메시지는 `:이름:` 하나뿐이다(코어 `bundleCarriesOptions`).
  const makeRow = (clientMsgId: string, rowBody: string, carries: boolean, after?: string): PendingMessage => ({
    // `crypto.randomUUID()` — React Native has no `crypto` global at all, so
    // this call lands on the polyfill installed by `src/boot/polyfills.ts`
    // (RFC 4122 v4 over the platform CSPRNG). Without that import first,
    // every send would throw `ReferenceError` here.
    clientMsgId,
    channelId: channel,
    authorMemberId,
    body: rowBody,
    // Local clock. The timers compare it with this device's `Date.now()`;
    // grouping and the label add the server offset (#5624, `echoAtMs`).
    // Ordering still waits for seq.
    createdAtMs: Date.now(),
    sinceSeq: sinceSeq,
    status: 'sending',
    ...(rootId === undefined ? {} : { rootId }),
    ...(carries && replyToId !== undefined ? { replyToId } : {}),
    ...(carries && attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    ...(carries && flags?.suppressUnfurl === true ? { suppressUnfurl: true } : {}),
    ...(after === undefined ? {} : { after }),
  });
  return bundle === null
    ? [makeRow(reuseClientMsgId ?? crypto.randomUUID(), body, true)]
    : bundle.messages.map((message, index) =>
        makeRow(message.clientMsgId, message.body, bundleCarriesOptions(bundle.messages, index), message.after),
      );
}
