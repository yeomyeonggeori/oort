import type { Channel, Message } from "../../lib/api";
import { arrayField, bool, num, str } from "../../lib/wire";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface NewsChannel {
  linked: boolean;
  stopped: boolean;
  channel?: { channelId: string; name: string; kind: "public" | "private" };
}

export function newsChannelFromWire(value: unknown): NewsChannel | undefined {
  const linked = bool(value, "linked");
  const stopped = bool(value, "stopped");
  if (linked === undefined || stopped === undefined || (!linked && stopped)) return;
  const channelId = str(value, "channelId");
  const name = str(value, "name");
  const kind = str(value, "kind");
  if (linked && channelId && UUID.test(channelId) && name && (kind === "public" || kind === "private")) {
    return { linked, stopped, channel: { channelId, name, kind } };
  }
  return { linked, stopped };
}

// 가입한 채널 목록만 사용한다. 기밀 여부는 목록에 없어서 조회 · 저장 때 서버가 가린다.
export function newsRoom(channel: (Channel & { isConfidential?: boolean }) | null | undefined): boolean {
  return channel?.archivedAtMs === undefined && !channel?.isConfidential && (channel?.kind === "public" || channel?.kind === "private");
}

export function isProjectNews(message: Pick<Message, "type" | "props"> & Partial<Pick<Message, "state">>): boolean {
  return message.type === "system" && message.state !== "deleted" && str(message.props, "kind") === "project_news";
}

export interface NewsCard {
  title: string;
  result?: string;
  /** 완료한 경우 다음 단계가 없다. */
  stageName: string | null;
  item?: { projectId: string; number: number };
}

const line = (value?: string) => value?.replace(/[\r\n\u2028\u2029]+/g, " ");

export function newsCardsFromWire(value: unknown): Map<string, NewsCard> {
  const cards = new Map<string, NewsCard>();
  for (const row of arrayField(value, "cards") ?? []) {
    const id = str(row, "messageId")?.toLowerCase();
    const title = line(str(row, "title"));
    const result = line(str(row, "result"));
    const done = bool(row, "done");
    const stage = line(str(row, "stageName"));
    if (!id || !UUID.test(id) || !title?.trim() || done === undefined || (!done && !stage?.trim())) continue;
    const projectId = str(row, "projectId");
    const number = num(row, "number");
    const item = projectId && UUID.test(projectId) && number && number > 0 && Number.isSafeInteger(number)
      ? { projectId, number } : undefined;
    cards.set(id, { title, result: result?.trim() ? result : undefined, stageName: done ? null : stage!, item });
  }
  return cards;
}

interface Entry {
  listeners: Set<() => void>;
  card?: NewsCard;
  request?: symbol;
}

// 방 구독 하나의 화면에 서 있는 줄만 든다. Message · QueryClient · 영속 저장소에는 합치지 않는다.
export class ProjectNews {
  private readonly rows = new Map<string, Entry>();
  private readonly pending = new Set<string>();
  private live = false;
  private timer?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private misses = 0;

  constructor(private readonly lookup: (ids: string[]) => Promise<unknown>) {}

  read(id: string): NewsCard | undefined {
    return this.rows.get(id.toLowerCase())?.card;
  }

  watch(messageId: string, notify: () => void): () => void {
    if (!UUID.test(messageId)) return () => {};
    const id = messageId.toLowerCase();
    let entry = this.rows.get(id);
    if (!entry) {
      entry = { listeners: new Set() };
      this.rows.set(id, entry);
      if (this.live) this.enqueue(id);
    }
    entry.listeners.add(notify);
    return () => {
      entry.listeners.delete(notify);
      if (entry.listeners.size) return;
      this.rows.delete(id);
      this.pending.delete(id);
      if (!this.rows.size) this.stopTimer();
    };
  }

  connect(): void {
    this.disconnect();
    this.live = true;
    for (const id of this.rows.keys()) this.enqueue(id);
  }

  disconnect(): void {
    this.live = false;
    this.stopTimer();
    this.pending.clear();
    for (const entry of this.rows.values()) this.clear(entry);
  }

  edited(messageId: string): void {
    const id = messageId.toLowerCase();
    const entry = this.rows.get(id);
    if (!entry) return;
    this.clear(entry);
    if (this.live) this.enqueue(id);
  }

  private stopTimer(): void {
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    this.timer = undefined;
    this.retry = undefined;
    this.misses = 0;
  }

  // 붐비거나 끊겨서 못 물은 줄은 30초를 기다리지 않는다: 3 · 6 · 12초 뒤, 서버가 말한 시간이 더 길면 그때.
  private askAgainSoon(ids: string[], error: unknown): void {
    const status = num(error, "status");
    if (status !== undefined && status !== 429 && status < 500) return;
    if (!this.live || this.retry !== undefined || this.misses >= 3) return;
    const wait = Math.max(3 * 2 ** this.misses, num(error, "retryAfterSeconds") ?? 0);
    if (wait >= 30) return;
    this.misses += 1;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      for (const id of ids) if (this.rows.has(id)) this.enqueue(id);
    }, wait * 1000);
  }

  private clear(entry: Entry): void {
    entry.request = undefined;
    entry.card = undefined;
    entry.listeners.forEach((notify) => notify());
  }

  private enqueue(id: string): void {
    if (!this.pending.size) queueMicrotask(() => this.flush());
    this.pending.add(id);
  }

  private flush(): void {
    if (!this.live || !this.pending.size) return;
    const ids = [...this.pending];
    this.pending.clear();
    for (let start = 0; start < ids.length; start += 50) void this.load(ids.slice(start, start + 50));
    // 기밀 전환처럼 별도 신호가 없는 권한 변경도 열린 화면에서 다시 확인한다.
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        for (const id of this.rows.keys()) this.enqueue(id);
      }, 30_000);
    }
  }

  private async load(ids: string[]): Promise<void> {
    const request = Symbol();
    for (const id of ids) this.rows.get(id)!.request = request;
    let cards: Map<string, NewsCard> | undefined;
    try {
      cards = newsCardsFromWire(await this.lookup(ids));
      this.misses = 0;
    } catch (error) {
      // 404, 거절, 통신 실패 모두 같은 고정 문장으로 돌아간다.
      this.askAgainSoon(ids, error);
    }
    for (const id of ids) {
      const entry = this.rows.get(id);
      if (entry?.request !== request) continue;
      entry.card = cards?.get(id);
      entry.listeners.forEach((notify) => notify());
    }
  }
}
