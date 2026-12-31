import { ApiError, fetchRoster, listChannels, uuidEq, type Message, type RosterMember } from '@momo/core/lib/api';
import { isCurrentSession, sessionStamp } from '@momo/core/lib/sessionStamp';
import { dmAutoReplyAgent, makeDirectory } from '@momo/core/features/workspace/directory';
import { mentionedAgents } from '@momo/core/features/routing/mentionTargets';
import { consentApi } from '@momo/core/features/aiConsent/api';
import { returnToComposer, type Submission } from '@momo/core/features/aiConsent/send';
import type { Destination } from '@momo/core/features/aiConsent/model';
import type { Expression } from '@momo/core/features/expressions/types';
import type { PendingMessage } from '@momo/core/features/timeline/model';
import type { QuoteDraft } from '@momo/core/features/timeline/quote';
import type { ReplyTarget } from '../conversation/replyTarget';

export interface EditorDraft {
  text: string;
  quote?: QuoteDraft | null;
  reply?: ReplyTarget | null;
  expression?: Expression | null;
  suppressUnfurl?: boolean;
}
export type Draft = Submission<EditorDraft>;
type Returned = Draft & { error: unknown };
type Retry = () => Promise<readonly Destination[] | null>;
interface Waiting {
  confirmation: Promise<Message>;
  retry: Retry;
  rows: readonly PendingMessage[];
  attempted: Set<string>;
  resolve(message: Message): void;
  reject(error: unknown): void;
}

// E1의 agents는 표시용이다. 실제 목적지는 명부의 대상 키 또는 서버의 409만 쓴다.
export function targetsFor(agents: RosterMember[], legacy: boolean): Destination[] | undefined {
  const targets: Destination[] = [];
  for (const agent of agents) {
    if (legacy) {
      targets.push({ key: agent.id });
      continue;
    }
    const values = 'aiConsentTargets' in agent ? agent.aiConsentTargets : null;
    if (
      !Array.isArray(values) ||
      !values.length ||
      !values.every(value => typeof value?.key === 'string' && value.key.trim())
    )
      return;
    for (const { key } of values) targets.push({ key, name: agent.displayName });
  }
  return targets;
}

// 재시작 후에는 전에 본 고지 판을 대조할 수 없다. AI 글만 입력칸에서 다시 확인한다.
async function checkRestored(workspaceId: string, row: PendingMessage) {
  const stamp = sessionStamp();
  const data = await consentApi(workspaceId).read();
  if (!isCurrentSession(stamp)) throw new Error();
  if (data.mode === 'off') return null;
  const [members, channels] = await Promise.all([fetchRoster(workspaceId), listChannels(workspaceId)]);
  const channel = channels.find(item => uuidEq(item.id, row.channelId));
  if (!channel || !isCurrentSession(stamp)) throw new Error();
  const dm = dmAutoReplyAgent(channel, makeDirectory(members), row.authorMemberId);
  const agents = mentionedAgents(row.body, members);
  if (dm) agents.unshift(dm);
  return agents.length ? targetsFor(agents, data.mode === 'missing') ?? [] : null;
}

// 화면을 옮겨도 세션의 줄이 응답을 받는다. 같은 방에 새 글이 있으면 비워질 때까지 기다린다.
const waiting = new Map<string, Waiting>();
const returned: Returned[] = [];
const listeners = new Set<() => void>();
function restore(submission: Draft, error: unknown) {
  returned.push({ ...submission, error });
  for (const notify of listeners) notify();
}
function finish(entry: Waiting) {
  for (const [id, owner] of waiting) if (owner === entry) waiting.delete(id);
}
export const OPEN_FAILED = Symbol();
export const consentLine = {
  restore,
  subscribe(notify: () => void) {
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  },
  take(channelId: string, rootId: string | undefined, author: string) {
    const index = returned.findIndex(
      ({ rows: [row], draft }) =>
        uuidEq(row.channelId, channelId) &&
        uuidEq(row.authorMemberId, author) &&
        (draft.reply ? undefined : row.rootId) === rootId,
    );
    if (index !== -1) return returned.splice(index, 1)[0];
  },
  track(rows: readonly PendingMessage[], retry: Retry, offline: boolean) {
    let resolve!: Waiting['resolve'];
    let reject!: Waiting['reject'];
    const confirmation = new Promise<Message>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const entry = {
      rows,
      retry,
      resolve,
      reject,
      confirmation,
      attempted: new Set(offline ? rows.map(row => row.clientMsgId) : []),
    };
    for (const row of rows) waiting.set(row.clientMsgId, entry);
    return confirmation;
  },
  confirmation(id: string) {
    return waiting.get(id)?.confirmation;
  },
  // 새 1:1은 허락 후에야 방 번호가 생긴다. 복원할 원본에도 같은 번호를 붙인다.
  bind(id: string, channelId: string) {
    const entry = waiting.get(id);
    if (entry) for (const row of entry.rows) if (!row.channelId) row.channelId = channelId;
  },
  abandon(id: string) {
    const entry = waiting.get(id);
    if (!entry) return;
    finish(entry);
    entry.reject(OPEN_FAILED);
  },
  reconnect() {
    for (const [id, entry] of waiting) entry.attempted.add(id);
  },
  beforePost(workspaceId: string, row: PendingMessage, restored: boolean) {
    const entry = waiting.get(row.clientMsgId);
    if (!entry && (!restored || !sessionStamp().member)) return;
    if (entry && !entry.attempted.has(row.clientMsgId)) {
      entry.attempted.add(row.clientMsgId);
      return;
    }
    const check = entry ? entry.retry() : checkRestored(workspaceId, row);
    return check.then(targets => {
      if (targets) throw Object.assign(new ApiError(409, '', 'ai_consent_required'), { consentTargets: targets });
    });
  },
  confirmed(id: string, message: Message) {
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    if (![...waiting.values()].includes(entry)) entry.resolve(message);
  },
  failed(id: string) {
    const entry = waiting.get(id);
    if (!entry) return;
    finish(entry);
    entry.reject(new Error());
  },
  required(rows: readonly PendingMessage[], error: unknown, original?: EditorDraft) {
    const entry = waiting.get(rows[0].clientMsgId);
    if (entry) {
      finish(entry);
      entry.reject(error);
    } else {
      const last = rows[rows.length - 1];
      const result = returnToComposer(
        { rows, draft: original ?? { text: last.body, suppressUnfurl: last.suppressUnfurl } },
        error,
      );
      if (result.kind === 'required') restore(result.submission, error);
    }
  },
  stop() {
    for (const entry of new Set(waiting.values())) entry.reject(new Error());
    waiting.clear();
    returned.length = 0;
  },
};
