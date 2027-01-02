import type { LocaleService } from "../../i18n";
import { ApiError, authedRequest } from "../../lib/api";
import { isCurrentSession, sessionStamp } from "../../lib/sessionStamp";
import { record, WireShapeError } from "../../lib/wire";

type Format = LocaleService["formatMessage"];
type Problem = "short" | "long" | "unsupported" | "failed" | { duplicate: string } | { excess: number };

export function wordProblem(formatMessage: Format, problem: Problem): string {
  if (typeof problem === "string") return formatMessage(`moderation.words.${problem}`);
  return "duplicate" in problem
    ? formatMessage("moderation.words.duplicate", { word: problem.duplicate })
    : formatMessage("moderation.words.many", { count: problem.excess });
}

export function saveProblem(error: unknown, attempted: readonly string[]): Problem {
  if (error instanceof ApiError && error.status === 400) {
    switch (error.code) {
      case "message_word_too_short": return "short";
      case "message_word_too_long": return "long";
      case "message_word_duplicate": return { duplicate: error.words?.[0] ?? attempted[0] ?? "" };
      case "message_word_too_many": return { excess: Math.max(1, attempted.length - 100) };
    }
    if (error.message.toLowerCase().includes("unknown settings key")) return "unsupported";
  }
  return "failed";
}

/** Even a missing words array must retire the rejected row. */
export function blockedWords(error: unknown): readonly string[] | undefined {
  return error instanceof ApiError && error.status === 422 && error.code === "message_word_blocked"
    ? error.words ?? [] : undefined;
}

export function blockedNotice(formatMessage: Format, words: readonly string[]): string {
  return words.length ? formatMessage("moderation.words.blocked", { words: words.join(", ") })
    : formatMessage("moderation.words.generic");
}

/** UTF-16 offsets in the original input. Only the server decides what matched. */
export function wordRanges(text: string, words: readonly string[]): [number, number][] {
  const hits: [number, number][] = [];
  for (const word of new Set(words)) {
    if (!word) continue;
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) hits.push([i, i + word.length]);
  }
  const merged: [number, number][] = [];
  for (const hit of hits.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && hit[0] < last[1]) last[1] = Math.max(last[1], hit[1]);
    else merged.push(hit);
  }
  return merged;
}

const comparable = (word: string) => word.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "").trim().replace(/\s+/gu, " ");
export const wordSeparator = /[,\r\n、]/;
export const splitWords = (input: string) => input.split(wordSeparator).map(word => word.trim()).filter(Boolean);

export function addWords(words: readonly string[], input: string) {
  const have = new Set(words.map(comparable));
  const added: string[] = [], left: string[] = [];
  let problem: Problem | undefined;
  let excess = 0;
  for (const word of splitWords(input)) {
    const key = comparable(word);
    if ([...key.replace(/\s/gu, "")].length < 2) problem ??= "short";
    else if ([...word].length > 20) problem ??= "long";
    else if (have.has(key)) problem ??= { duplicate: word };
    else if (words.length + added.length >= 100) excess++;
    else {
      added.push(word);
      have.add(key);
      continue;
    }
    left.push(word);
  }
  return { added, input: left.join(", "), problem: problem ?? (excess ? { excess } : undefined) };
}

type Change = { add: string[] } | { remove: string };
interface State {
  words: readonly string[];
  input: string;
  problem?: Problem;
  busy: boolean;
}

/** PATCH replaces the entire list. Replay queued changes against the last acknowledged list, never a failed snapshot. */
export function wordEditor(initial: readonly string[], save: (words: readonly string[]) => Promise<void>) {
  let confirmed = initial;
  let state: State = { words: initial, input: "", busy: false };
  const listeners = new Set<() => void>();
  const queue: Change[] = [];
  function publish(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  }
  function apply(words: readonly string[], change: Change) {
    if ("remove" in change) return words.filter(word => word !== change.remove);
    // A failed removal may leave the next addition already present.
    const have = new Set(words.map(comparable));
    return [...words, ...change.add.filter(word => !have.has(comparable(word)))];
  }
  async function flush() {
    while (queue.length) {
      const change = queue[0];
      const next = apply(confirmed, change);
      try {
        if (next.length !== confirmed.length) {
          if (next.length > 100) throw new ApiError(400, "", "message_word_too_many");
          await save(next);
          confirmed = next;
        }
        queue.shift();
      } catch (error) {
        const problem = saveProblem(error, next);
        const refused = queue.splice(0, problem === "unsupported" ? queue.length : 1);
        const input = [...refused.flatMap(item => "add" in item ? item.add : []), state.input].filter(Boolean).join(", ");
        publish({ input, problem, words: queue.reduce<readonly string[]>(apply, confirmed) });
      }
    }
    publish({ busy: false });
  }
  function enqueue(change: Change) {
    queue.push(change);
    const start = !state.busy;
    publish({ words: apply(state.words, change), busy: true });
    if (start) void flush();
  }
  function add(input = state.input) {
    if (state.problem === "unsupported") return;
    const result = addWords(state.words, input);
    publish({ input: result.input, problem: result.problem });
    if (result.added.length) enqueue({ add: result.added });
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => state,
    change(input: string) {
      if (state.problem === "unsupported") return;
      if (wordSeparator.test(input)) add(input);
      else publish({ input, problem: undefined });
    },
    add,
    remove(word: string) {
      if (state.problem === "unsupported") return;
      publish({ problem: undefined });
      enqueue({ remove: word });
    },
  };
}

export type WordEditor = ReturnType<typeof wordEditor>;

// The settings page can unmount between two PATCHes. Keep just the active writer
// for this sign-in until the last request settles, then read fresh on the next visit.
const writers = new Map<string, WordEditor>();

export async function loadWordEditor(workspaceId: string) {
  const session = sessionStamp();
  const key = JSON.stringify([session.epoch, session.server, session.member, workspaceId]);
  const pending = writers.get(key);
  if (pending) return pending;
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`;
  const response = await authedRequest(path, { cache: "no-store" });
  const bag = record(response.json<unknown>());
  if (!bag) throw new WireShapeError();
  const words = bag.message_word_filter ?? [];
  if (!Array.isArray(words) || !words.every(word => typeof word === "string")) throw new WireShapeError();
  const editor = wordEditor(words, async next => {
    if (!isCurrentSession(session)) throw new Error();
    await authedRequest(path, { method: "PATCH", body: JSON.stringify({ message_word_filter: next }) });
  });
  editor.subscribe(() => {
    if (editor.snapshot().busy) writers.set(key, editor);
    else if (writers.get(key) === editor) writers.delete(key);
  });
  return editor;
}
