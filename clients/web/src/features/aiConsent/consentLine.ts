import { blockedWords } from "@momo/core/features/moderation/wordFilter";
import { ApiError, type Message } from "@momo/core/lib/api";
import type { Expression } from "@momo/core/features/expressions/types";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import type { QuoteDraft } from "@momo/core/features/timeline/quote";
import { recheckTargets, returnToComposer, type Submission } from "@momo/core/features/aiConsent/send";
import type { Destination } from "@momo/core/features/aiConsent/model";

export interface EditorDraft {
  text: string;
  quote?: QuoteDraft | null;
  expression?: Expression | null;
  suppressUnfurl?: boolean;
}
interface Waiting {
  retry: () => Promise<readonly Destination[] | null>;
  attempted: Set<string>;
  resolve(message: Message): void;
  reject(error: unknown): void;
}
type Returned = Submission<EditorDraft> & {error: unknown};

/** 줄이 멈췄다. 글은 기기에 적혀 있고 다음 줄이 이어 보내므로 입력창으로 돌리지 않는다. */
export const LINE_STOPPED = Symbol();

interface Keeper {
  keep(row: PendingMessage): void;
  forget(row: PendingMessage): void;
}

// Owned by the session send line, not the currently mounted channel or thread.
export function consentLine(device: Keeper) {
  // Keep presentation details in memory only, for ordinary sends that unexpectedly return 409.
  const drafts = new WeakMap<PendingMessage, EditorDraft>();
  const waiting = new Map<string, Waiting>();
  const returned: Returned[] = [];
  const listeners = new Set<() => void>();
  function finish(entry: Waiting) {
    for (const [id, owner] of waiting) if (owner === entry) waiting.delete(id);
  }
  function restore(submission: Submission<EditorDraft>, error: unknown) {
    // 입력창이 가져갈 때까지 기기에도 적어 둔다. 그사이 계정을 옮기거나 새로 고쳐도 못 보낸 글로 남는다.
    if (!blockedWords(error)) submission.rows.forEach(device.keep);
    returned.push({...submission, error});
    for (const notify of listeners) notify();
  }
  return {
    restore,
    remember(rows: readonly PendingMessage[], draft: EditorDraft) {
      drafts.set(rows[rows.length - 1], draft);
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    take(channelId: string, rootId?: string, clientMsgId?: string) {
      const index = returned.findIndex(({rows: [row]}) => row.channelId === channelId && row.rootId === rootId &&
        (clientMsgId === undefined || row.clientMsgId === clientMsgId));
      if (index === -1) return;
      const [one] = returned.splice(index, 1);
      one.rows.forEach(device.forget);
      return one;
    },
    /** 입력창으로 돌아갈 글이다. 기기에 적힌 것을 못 보낸 줄로 또 세우지 않는다. */
    holds(id: string) {
      return returned.some(({rows}) => rows.some(row => row.clientMsgId === id));
    },
    track(rows: readonly PendingMessage[], retry: Waiting["retry"]) {
      return new Promise<Message>((resolve, reject) => {
        const entry = {retry, resolve, reject, attempted: new Set<string>()};
        for (const row of rows) waiting.set(row.clientMsgId, entry);
      });
    },
    beforePost(id: string) {
      const entry = waiting.get(id);
      if (!entry) return;
      if (entry.attempted.has(id)) {
        return recheckTargets(entry.retry).then(targets => {
          if (targets) throw Object.assign(new ApiError(409, "", "ai_consent_required"), {consentTargets: targets.length ? targets : undefined});
        });
      }
      entry.attempted.add(id);
    },
    confirmed(id: string, message: Message) {
      const entry = waiting.get(id);
      if (!entry) return;
      waiting.delete(id);
      if (![...waiting.values()].includes(entry)) entry.resolve(message);
    },
    failed(id: string, error: unknown) {
      const entry = waiting.get(id);
      if (!entry) return;
      finish(entry);
      entry.reject(error);
    },
    required(rows: readonly PendingMessage[], error: unknown) {
      const entry = waiting.get(rows[0].clientMsgId);
      if (entry) {
        finish(entry);
        entry.reject(error);
      } else {
        // A send restored after restart has only its persisted row.
        const last = rows[rows.length - 1];
        const result = returnToComposer({rows, draft: drafts.get(last) ?? {text: last.body, suppressUnfurl: last.suppressUnfurl}}, error);
        if (blockedWords(error) || result.kind === "required") restore(result.submission, error);
      }
    },
    stop() {
      for (const entry of new Set(waiting.values())) entry.reject(LINE_STOPPED);
      waiting.clear();
      listeners.clear();
    },
  };
}
export type ConsentLine = ReturnType<typeof consentLine>;
