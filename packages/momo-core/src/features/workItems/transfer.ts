import type { MessageKey } from "../../i18n/generated/messages";
import type { MessageRef } from "../../i18n/keys";
import { ApiError, authedRequest, authedResponse, authedResponseOnce, uuidEq, type MembershipRole } from "../../lib/api";
import { isCurrentSession, sessionStamp } from "../../lib/sessionStamp";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";
import { titleToSend } from "../projects/work";
import type { WorkItem, WorkItemStatus } from "./model";
import { workItemRights } from "./write";

// =============================================================================
// 채널의 업무를 골라 프로젝트로 옮기기 (#8080, ADR-0236 증보 2027-01-01 · WV-7).
//
//   POST /v1/workspaces/{ws}/work-items/transfer   {preview: true, channelId, projectId, numbers}          쓰지 않고 확인 창을 채운다
//                                                  {preview: false, …, keepInChannel, newViewerIds, items}  모두 옮기거나 하나도 옮기지 않는다
//   GET  …/channels/{channel}/transferred-work-items?cursor=                                                채널에 남긴 한 줄
//
// 확정은 **사람이 본 미리 보기로만** 만든다(`transferConfirmation`): 본 판 · 기한 · 링크 · 새로 볼 사람을 그대로 돌려주고, 하나라도 달라졌으면
// 서버가 409로 모두 그대로 둔다. 확정은 401에도 스스로 다시 보내지 않는다. 같은 확정을 사람이 다시 보내는 것은 안전하다(이미 모두 옮겼으면 같은 답).
// 다만 그 답은 스위치와 제목을 견주지 않는다: 답을 못 받은 뒤 내용을 바꿔 보내면 200이어도 처음 것이 남는다. 그래서 처음 보낸 그대로만 다시 보낸다.
// 길을 모르는 옛 서버와 프로젝트를 끈 서버는 남긴 줄의 읽기가 404다. 옛 서버는 `transfer`를 업무 번호로 읽을 수 있어서 POST로 떠보지 않는다.
// =============================================================================

/** 한 번에 옮기는 수(서버의 상한). */
export const TRANSFER_MAX = 50;
/** 새로 적는 제목의 글자 수(서버의 상한, 코드 포인트). */
export const TRANSFER_TITLE_MAX = 200;
/** 남긴 줄을 한꺼번에 묻는 수. 채널은 모두 읽되, 채널이 많은 사람의 화면이 서버에 몰리지 않게 차례를 기다린다. */
const KEPT_AT_ONCE = 6;

const base = (ws: string) => `/v1/workspaces/${encodeURIComponent(ws)}`;
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// --- 고르기 ------------------------------------------------------------------

/**
 * 이 업무를 고를 수 있나. `none`은 고르는 자리가 없는 줄이다(닫힌 것 · 이미 프로젝트의 것 · 채널 없는 것).
 * 정본은 서버다. 담당이거나 공간의 소유자 · 관리자만 옮긴다(R61). 채널 관리자 자격만으로는 못 옮긴다.
 */
export type TransferStand = "ready" | "handoff" | "unassigned" | "notAllowed" | "none";

export function transferStand(item: WorkItem, viewerId: string, role: MembershipRole | undefined): TransferStand {
  if (item.status === "done" || item.status === "cancelled" || item.projectId !== undefined || item.proposal === true || item.homeChannelId === null) return "none";
  if (item.pendingHandoff) return "handoff";
  if (item.assigneeMemberId === null) return "unassigned";
  return workItemRights(item, viewerId, role).close ? "ready" : "notAllowed";
}

/** 함께 고를 수 없는 까닭. null이면 고를 수 있다(이미 고른 줄은 늘 풀 수 있다). */
export function pickBlock(item: WorkItem, picked: readonly WorkItem[]): "otherChannel" | "full" | null {
  if (picked.some((p) => p.number === item.number)) return null;
  const channel = picked[0]?.homeChannelId;
  if (channel != null && !uuidEq(channel, item.homeChannelId ?? undefined)) return "otherChannel";
  return picked.length >= TRANSFER_MAX ? "full" : null;
}

/** `ready`는 지금 고를 수 있는 줄이다. 한 줄을 켜거나 끈다. 다른 채널과 51번째는 더해지지 않는다. */
export function togglePick(ready: readonly WorkItem[], picked: readonly number[], number: number): number[] {
  if (picked.includes(number)) return picked.filter((n) => n !== number);
  const item = ready.find((i) => i.number === number);
  return item === undefined || pickBlock(item, pickedOf(ready, picked)) !== null ? [...picked] : [...picked, number];
}

/** 고른 번호 가운데 지금도 고를 수 있는 것, 번호순. 그 사이 닫히거나 사라진 줄은 보내지 않는다. 채널은 처음 고른 줄의 것이다. */
export function pickedOf(ready: readonly WorkItem[], picked: readonly number[]): WorkItem[] {
  const rows = picked.flatMap((n) => ready.find((i) => i.number === n) ?? []);
  return rows.filter((i) => uuidEq(i.homeChannelId ?? undefined, rows[0]!.homeChannelId ?? undefined)).slice(0, TRANSFER_MAX).sort((a, b) => a.number - b.number);
}

/** 「모두 고르기」: 고른 것이 있으면 그 채널, 없으면 첫 줄의 채널에서 상한까지. 고른 것은 남는다. */
export function pickAll(ready: readonly WorkItem[], picked: readonly number[]): number[] {
  const had = pickedOf(ready, picked);
  const channel = (had[0] ?? ready[0])?.homeChannelId ?? undefined;
  const more = ready.filter((i) => uuidEq(i.homeChannelId ?? undefined, channel) && !had.some((p) => p.number === i.number));
  return [...had, ...more].slice(0, TRANSFER_MAX).map((i) => i.number);
}

// --- 미리 보기와 확정 -----------------------------------------------------------

export interface TransferTarget { channelId: string; projectId: string; numbers: readonly number[] }
export interface TransferItem {
  number: number;
  /** 원문이 지워졌으면 null이고 `titleRequired`가 참이다. */
  title: string | null;
  titleRequired: boolean;
  description: string | null;
  dueDate: string | null;
  links: { id: string; url: string }[];
  assigneeMemberId: string;
  textVersion: string;
}
export interface TransferPreview {
  items: TransferItem[];
  isPrivate: boolean;
  /** 고른 업무 하나라도 지금 못 보는 프로젝트 사람. 한 번씩. */
  newViewers: { id: string; name: string }[];
}

function transferItemFromWire(value: unknown): TransferItem {
  const number = num(value, "number");
  const assigneeMemberId = str(value, "assigneeMemberId");
  const textVersion = str(value, "textVersion");
  const title = str(value, "title") ?? null;
  const titleRequired = bool(value, "titleRequired");
  const links = arrayField(value, "links");
  if (number === undefined || !assigneeMemberId || !textVersion || titleRequired === undefined || links === null || (title === null && !titleRequired)) throw new WireShapeError();
  return {
    number, title, titleRequired, assigneeMemberId, textVersion,
    description: str(value, "description") || null,
    dueDate: str(value, "dueDate") ?? null,
    links: links.map((row) => {
      const id = str(row, "id");
      const url = str(row, "url");
      if (!id || url === undefined) throw new WireShapeError();
      return { id, url };
    }),
  };
}

/** 한 줄도 버리지 않는다. 다 읽지 못한 답으로는 확인을 받을 수 없다. 사람의 이름과 수, 번호가 물은 것과 맞아야 한다. */
export function transferPreviewFromWire(value: unknown, numbers: readonly number[]): TransferPreview {
  const rows = arrayField(value, "items");
  const people = arrayField(value, "newViewers");
  const isPrivate = bool(value, "isPrivate");
  if (rows === null || people === null || isPrivate === undefined) throw new WireShapeError();
  const items = rows.map(transferItemFromWire).sort((a, b) => a.number - b.number);
  const newViewers = people.map((row) => {
    const id = str(row, "id");
    const name = str(row, "name");
    if (!id || name === undefined) throw new WireShapeError();
    return { id, name };
  });
  const asked = [...numbers].sort((a, b) => a - b);
  if (num(value, "newViewerCount") !== newViewers.length || items.length !== asked.length || items.some((item, i) => item.number !== asked[i])) throw new WireShapeError();
  return { items, isPrivate, newViewers };
}

/** 409의 까닭(openapi). 번호를 함께 말하는 것과 프로젝트 전체의 것. */
const REASONS = {
  closed: "workItems.transfer.closed",
  handoff_pending: "workItems.transfer.handoffPending",
  assignee_missing: "workItems.transfer.assigneeMissing",
  already_transferred: "workItems.transfer.alreadyMoved",
  destination_changed: "workItems.transfer.movedElsewhere",
  confirmation_changed: "workItems.transfer.itemChanged",
  no_first_stage: "workItems.transfer.noFirstStage",
  viewers_changed: "workItems.transfer.viewersChanged",
} as const;
export type TransferReason = keyof typeof REASONS;

/** 409. 하나도 옮기지 않았다. `reason`을 모르면 null이다(새 서버가 더한 까닭). */
export class TransferConflict extends ApiError {
  constructor(readonly errors: readonly { number: number | null; reason: TransferReason | null }[]) {
    super(409, "work item transfer conflict");
    this.name = "TransferConflict";
  }
}

async function send(workspaceId: string, body: unknown, ask: typeof authedResponse): Promise<unknown> {
  const res = await ask(`${base(workspaceId)}/work-items/transfer`, post(body));
  if (res.status === 409) {
    // 까닭은 `errors`로 온다. 보통의 오류 봉투면 달라진 것이 아니라 서버가 바빴던 것이다(잠금 대기 · 교착): 본 것을 그대로 두고 다시 누르면 된다.
    const errors = arrayField(res.jsonOrNull<unknown>(), "errors");
    if (errors === null) throw new ApiError(409, "work item transfer busy");
    throw new TransferConflict(errors.map((row) => ({
      number: num(row, "number") ?? null,
      reason: (Object.keys(REASONS) as TransferReason[]).find((r) => r === str(row, "reason")) ?? null,
    })));
  }
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res.json<unknown>();
}

/** 아무것도 쓰지 않는다. */
export async function previewTransfer(workspaceId: string, target: TransferTarget): Promise<TransferPreview> {
  const { channelId, projectId, numbers } = target;
  return transferPreviewFromWire(await send(workspaceId, { preview: true, channelId, projectId, numbers }, authedResponse), numbers);
}

export interface TransferConfirmation {
  preview: false;
  channelId: string;
  projectId: string;
  keepInChannel: boolean;
  newViewerIds: string[];
  items: { number: number; textVersion: string; dueDate: string | null; linkIds: string[]; title?: string }[];
}

/** 새로 적은 제목. 서버가 거절하는 보이지 않는 글자(제어 · 서식)는 걷고 코드 포인트로 센다. 비었거나 길면 null이다. */
export function checkTransferTitle(raw: string | undefined): string | null {
  const title = titleToSend(raw ?? "");
  return title === "" || [...title].length > TRANSFER_TITLE_MAX ? null : title;
}

/** 적는 동안의 상한. `maxLength`는 UTF-16으로 세어 이모지를 반만 받는다. */
export function capTransferTitle(raw: string): string {
  const title = [...titleToSend(raw)];
  return title.length > TRANSFER_TITLE_MAX ? title.slice(0, TRANSFER_TITLE_MAX).join("") : raw;
}

/** 본 미리 보기와 새로 적은 제목으로 확정을 만든다. 적어야 할 제목이 하나라도 비었으면 null이고 보낼 것이 없다. 제목이 있는 업무에는 제목을 싣지 않는다(서버가 400). */
export function transferConfirmation(
  target: Omit<TransferTarget, "numbers">, seen: TransferPreview, titles: ReadonlyMap<number, string>, keepInChannel: boolean
): TransferConfirmation | null {
  const items: TransferConfirmation["items"] = [];
  for (const item of seen.items) {
    const title = item.titleRequired ? checkTransferTitle(titles.get(item.number)) : undefined;
    if (title === null) return null;
    items.push({ number: item.number, textVersion: item.textVersion, dueDate: item.dueDate, linkIds: item.links.map((l) => l.id), ...(title === undefined ? {} : { title }) });
  }
  if (items.length === 0) return null;
  return { preview: false, channelId: target.channelId, projectId: target.projectId, keepInChannel, newViewerIds: seen.newViewers.map((v) => v.id), items };
}

/** 모두 옮긴 번호. 저절로 다시 보내지 않는다: 401이어도 토큰을 바꿔 다시 보내지 않고 사람이 다시 누른다. */
export async function confirmTransfer(workspaceId: string, body: TransferConfirmation): Promise<number[]> {
  const moved = arrayField(await send(workspaceId, body, authedResponseOnce), "movedNumbers");
  if (moved === null) throw new WireShapeError();
  return moved.filter((n): n is number => typeof n === "number");
}

/** 다시 읽은 미리 보기에서 달라진 번호. 새로 적는 제목은 서버의 것이 아니라 견주지 않는다. */
export function changedInPreview(before: TransferPreview, after: TransferPreview): number[] {
  const facts = (i: TransferItem) => JSON.stringify([i.textVersion, i.dueDate, i.links.map((l) => l.id).sort()]);
  return after.items.filter((now) => before.items.some((was) => was.number === now.number && facts(was) !== facts(now))).map((i) => i.number);
}

/** 확정의 답을 못 받아 옮겨졌는지 모르나. 4xx는 서버가 받지 않은 것이다. 그 밖은 옮긴 뒤 답만 잃었을 수 있다. */
export const transferUnsure = (error: unknown) => !(error instanceof ApiError && error.status >= 400 && error.status < 500);

/** 못 한 까닭 한 줄. `sent`는 확정을 보낸 뒤라는 뜻이다: 답을 못 받았으면 옮겨졌는지 모른다. */
export type TransferWords = MessageRef<Extract<MessageKey, `workItems.transfer.${string}`>>;
export function transferWords(error: unknown, sent: boolean): TransferWords {
  if (error instanceof TransferConflict) {
    const { number, reason } = error.errors[0] ?? { number: null, reason: null };
    if (reason === "no_first_stage" || reason === "viewers_changed") return { key: REASONS[reason] };
    return reason === null || number === null ? { key: "workItems.transfer.changed" } : { key: REASONS[reason], values: { number: String(number) } };
  }
  if (error instanceof ApiError && error.status === 403) return { key: "workItems.transfer.forbidden" };
  if (error instanceof ApiError && error.status === 404) return { key: "workItems.transfer.notFound" };
  if (!sent) return { key: "workItems.transfer.previewFailed" };
  return { key: transferUnsure(error) ? "workItems.transfer.unsure" : "workItems.transfer.failed" };
}

// --- 채널에 남긴 한 줄 ------------------------------------------------------------

/** 옮길 때 확인한 제목과 지금의 큰 상태뿐이다. 담당 · 단계 · 시각 · 프로젝트 이름은 오지 않는다. 읽기만 한다. */
export interface KeptWork { number: number; title: string; status: WorkItemStatus; channelId: string }
const KEPT_STATUS: readonly WorkItemStatus[] = ["planned", "inProgress", "done", "cancelled"];

/** 읽는 동안 계정이 바뀌었거나 화면을 떠났다. 다시 묻지 않는다: 그때의 공간과 채널을 지금의 세션으로 묻게 된다. */
export class KeptReadStopped extends Error {
  constructor() {
    super("kept work read stopped");
    this.name = "KeptReadStopped";
  }
}

let asking = 0;
const queue: (() => void)[] = [];
async function inTurn<T>(run: () => Promise<T>): Promise<T> {
  // 자리는 끝난 쪽이 다음 사람에게 그대로 넘긴다.
  if (asking >= KEPT_AT_ONCE) await new Promise<void>((go) => queue.push(go));
  else asking += 1;
  try {
    return await run();
  } finally {
    const next = queue.shift();
    if (next) next();
    else asking -= 1;
  }
}

/**
 * 이 채널에 남긴 줄 전부. 길이 없거나 프로젝트를 껐거나 읽을 수 없는 채널(기밀 · 보관 · 나간 채널)이면 null이다: 서버가 모두 같은 404로 답한다.
 * 부른 때의 세션으로만 끝까지 읽는다.
 */
export async function listKeptWork(workspaceId: string, channelId: string, signal?: AbortSignal): Promise<KeptWork[] | null> {
  const startedAs = sessionStamp();
  const still = () => { if (signal?.aborted || !isCurrentSession(startedAs)) throw new KeptReadStopped(); };
  const path = `${base(workspaceId)}/channels/${encodeURIComponent(channelId)}/transferred-work-items`;
  const lines: KeptWork[] = [];
  let cursor: number | null = null;
  for (;;) {
    const url: string = cursor === null ? path : `${path}?cursor=${cursor}`;
    let body: unknown;
    try {
      body = await inTurn(async () => {
        still();
        return (await authedRequest(url, signal ? { signal } : {})).json<unknown>();
      });
    } catch (error) {
      still();
      if (error instanceof ApiError && [401, 403, 404, 405].includes(error.status)) return null;
      throw error;
    }
    still();
    const rows = arrayField(body, "items");
    if (rows === null) throw new WireShapeError();
    for (const row of rows) {
      const number = num(row, "number");
      const title = str(row, "title");
      const status = KEPT_STATUS.find((s) => s === str(row, "status"));
      if (number !== undefined && title !== undefined && status !== undefined) lines.push({ number, title, status, channelId });
    }
    const next: number | undefined = num(record(body), "nextCursor");
    // 번호가 작아지는 쪽으로만 간다. 그래서 쪽 수에 상한이 없어도 끝난다.
    if (next === undefined || (cursor !== null && next >= cursor)) return lines;
    cursor = next;
  }
}

/**
 * 목록 곁에 세울 줄: 이미 목록에 선 번호는 뺀다(같은 번호는 한 번만). 목록은 번호가 큰 것부터 온다. 다 읽지 않았으면 읽은 데까지만 견줄 수
 * 있어서, 그보다 작은 번호는 다음 쪽이 올 때까지 세우지 않는다. `elsewhere`는 다른 묶음에 선 번호다.
 */
export function keptBeside(kept: readonly KeptWork[], listed: readonly number[], complete: boolean, elsewhere: readonly number[] = []): KeptWork[] {
  const floor = complete ? 0 : Math.min(Infinity, ...listed);
  const has = new Set([...listed, ...elsewhere]);
  return kept.filter((line) => line.number >= floor && !has.has(line.number));
}
