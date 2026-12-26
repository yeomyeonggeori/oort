import type { LocaleService } from "../../i18n";
import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { ApiError, authedRequest, boundContentFetch, uuidEq } from "../../lib/api";
import { arrayField, bool, num, record, str, stringArrayField, WireShapeError } from "../../lib/wire";
import { moderationPath } from "./mine";
import { REPORT_REASON_KEYS } from "./report";

// =============================================================================
// 처리함의 사건 하나 (ADR-0241 D3 · D7 · D11). 처리함이 열릴 때만 받는 묶음이고, 웹과 폰이 함께 쓴다.
//
// `fetchCase`를 부르는 것이 「열어 본 것」이다: 서버가 그 사람과 그 사건으로 감사에 한 줄을 남긴다. 화면에 보인 카드만 부른다.
// =============================================================================

const KINDS = ["message", "member", "expression"] as const;
export type CaseKind = (typeof KINDS)[number];

export interface CasePerson {
  memberId: string;
  name: string;
}

export interface CaseFile {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
}

export interface CaseReport {
  id: string;
  reason: string;
  /** 「기타」의 한 줄. */
  note?: string;
  /** 신고한 사람의 이름. 이름을 가린 신고이거나 떠난 사람이면 없다. */
  by?: string;
}

/** 신고한 때의 사본 하나와, 그것을 보고 한 신고들. */
export interface CaseCopy {
  /** 글이면 쓴 사람, 사람이면 그 사람, 이모티콘이면 그 이모티콘의 그때 이름. */
  name: string;
  body: string;
  /** 카드의 말. 보낸 쪽이 적은 값이다. */
  cardWords: string[];
  edited: boolean;
  files: CaseFile[];
  /** 사람의 사진이나 이모티콘의 그림. 파일과 같은 길로 받는다. */
  pictureId?: string;
  /** 신고한 뒤에 글이 바뀌었다. 무엇으로 바뀌었는지는 서버가 주지 않는다. */
  changed: boolean;
  reports: CaseReport[];
}

export interface DeskCase {
  id: string;
  kind: CaseKind;
  openedAtMs: number;
  /** 무엇으로 끝났나. 열려 있으면 `null`이다. */
  outcome: string | null;
  /** 끝낸 사람과 때. 「그대로 두기」 뒤에 지웠으면 지운 쪽이다. */
  ended?: { by?: CasePerson; atMs: number };
  /** 관리자끼리의 메모. */
  notes: { by?: string; text: string }[];
  nameHidden: boolean;
  /** 글은 지워졌고, 사람은 나갔고, 이모티콘은 지워졌다. */
  gone: boolean;
  /** 누구의 것인가. 이모티콘이면 올린 사람이다. */
  whose: CasePerson & { agent: boolean };
  place?: { kind: string; name?: string };
  copies: CaseCopy[];
  /** 신고된 것을 누가 치울 수 있나. 사람의 신고에는 없다. */
  takeDown?: string;
  /** 신고된 사람을 내보낼 수 있나. 에이전트와 이모티콘에는 없다. */
  removal?: string;
}

function person(value: unknown): CasePerson | undefined {
  const memberId = str(value, "memberId");
  const name = str(value, "name");
  return memberId && name !== undefined ? { memberId, name } : undefined;
}

/** 있을 때만 있는 칸. */
const maybe = <K extends string, T>(key: K, value: T | undefined) => (value === undefined ? {} : { [key]: value }) as { [P in K]?: T };

function parseFile(value: unknown): CaseFile[] {
  const id = str(value, "id");
  return id ? [{ id, name: str(value, "name") ?? "", mime: str(value, "mime") ?? "", sizeBytes: num(value, "sizeBytes") ?? 0 }] : [];
}

/** 같은 사본을 보고 한 신고는 한 글 아래에 모은다. */
function parseCopies(kind: CaseKind, rows: unknown[]): CaseCopy[] {
  const copies = new Map<string, CaseCopy>();
  for (const row of rows) {
    const id = str(row, "id") ?? "";
    const copy = record(row)?.copy;
    const pictureId = str(copy, "pictureId");
    const fresh: CaseCopy = {
      name: str(copy, "name") ?? "",
      body: str(copy, "body") ?? "",
      cardWords: stringArrayField(copy, "cardWords") ?? [],
      edited: bool(copy, "edited") ?? false,
      files: (arrayField(copy, "files") ?? []).flatMap(parseFile),
      ...maybe("pictureId", pictureId),
      changed: bool(row, "changed") ?? false,
      reports: [],
    };
    // 이모티콘의 그림은 첫 신고에만 있다. 에이전트의 사진은 신고마다 새로 담겨서 그 신고의 번호를 쓴다: 번호가 달라도 다른 사진이라는 뜻이 아니다.
    const sameAs = {
      message: () => [fresh.body, fresh.cardWords, fresh.edited, fresh.files.map((file) => file.id)],
      member: () => [fresh.name, pictureId === id ? "" : pictureId],
      expression: () => [],
    }[kind];
    const key = JSON.stringify(sameAs());
    const at = copies.get(key) ?? fresh;
    copies.set(key, at);
    at.reports.push({ id, reason: str(row, "reason") ?? "", ...maybe("note", str(row, "note")), ...maybe("by", person(record(row)?.by)?.name) });
  }
  return [...copies.values()];
}

export function parseCase(value: unknown): DeskCase {
  const id = str(value, "id");
  const kind = KINDS.find((one) => one === str(record(value)?.target, "kind"));
  const openedAtMs = num(value, "openedAtMs");
  const whose = person(record(value)?.whose);
  const rows = arrayField(value, "reports");
  if (!id || !kind || openedAtMs === undefined || !whose || !rows?.length) throw new WireShapeError();
  const place = record(record(value)?.place);
  const steps = arrayField(value, "history") ?? [];
  const last = steps.filter((step) => str(step, "action") !== "note").at(-1);
  return {
    id,
    kind,
    openedAtMs,
    outcome: str(value, "outcome") ?? null,
    ...maybe("ended", last === undefined ? undefined : { ...maybe("by", person(record(last)?.by)), atMs: num(last, "atMs") ?? openedAtMs }),
    notes: steps.flatMap((step) => {
      const text = str(step, "note");
      return text === undefined ? [] : [{ ...maybe("by", person(record(step)?.by)?.name), text }];
    }),
    nameHidden: bool(value, "nameHidden") ?? false,
    gone: bool(value, "gone") ?? false,
    whose: { ...whose, agent: str(record(value)?.whose, "kind") !== "human" },
    ...maybe("place", place === null ? undefined : { kind: str(place, "kind") ?? "", ...maybe("name", str(place, "name")) }),
    copies: parseCopies(kind, rows),
    ...maybe("takeDown", str(value, "takeDown")),
    ...maybe("removal", str(value, "removal")),
  };
}

const casePath = (workspaceId: string, caseId: string, tail = "") => moderationPath(workspaceId, `cases/${encodeURIComponent(caseId)}${tail}`);

export async function fetchCase(workspaceId: string, caseId: string): Promise<DeskCase> {
  return parseCase((await authedRequest(casePath(workspaceId, caseId))).json<unknown>());
}

/** 사건이 쥔 파일 하나의 바이트. 보통 첨부의 길로는 열리지 않는다: 볼 사람이 그 방에 없을 수 있다. */
export async function fetchCaseFile(workspaceId: string, caseId: string, fileId: string, signal?: AbortSignal): Promise<Blob> {
  const res = await boundContentFetch(casePath(workspaceId, caseId, `/files/${encodeURIComponent(fileId)}`), signal);
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res.blob();
}

// ---- 끝내기 (D7) ------------------------------------------------------------------------------------------------------------------

export type CasePress =
  | { action: "keep" | "delete_message" | "restore_expression" | "delete_expression" }
  | { action: "remove_member"; deleteMessage: boolean }
  | { action: "note"; note: string };

/** 앱이 본 상태. 그 사이에 달라졌으면 서버가 409로 거절한다. */
export type CaseSeen = "open" | "kept";

/** 답은 서버가 실제로 한 것이다. 누른 것과 다를 수 있다: 이미 나간 사람은 내보내지 않는다. */
export async function pressCase(workspaceId: string, caseId: string, press: CasePress, seen: CaseSeen): Promise<string | null> {
  const note = press.action === "note";
  const res = await authedRequest(casePath(workspaceId, caseId, "/actions"), {
    method: "POST",
    body: JSON.stringify(note ? press : { ...press, seen }),
  });
  const outcome = str(res.json<unknown>(), "outcome") ?? null;
  // 했는데 무엇을 했는지 모른다. 다시 누르면 409를 받고 다시 읽어 안다.
  if (outcome === null && !note) throw new WireShapeError();
  return outcome;
}

/** 409를 받고 다시 읽은 사건 앞에서: 끝낸 것이 방금 누른 내 것인가. 답을 못 받아 다시 보낸 때다. */
export function endedByMyPress(now: DeskCase, press: CasePress, me: string): boolean {
  if (!uuidEq(now.ended?.by?.memberId ?? "", me)) return false;
  const left = now.removal === "left";
  switch (press.action) {
    case "keep":
      return now.outcome === "kept";
    case "delete_message":
      return now.outcome === "message_deleted";
    case "restore_expression":
      return now.outcome === "expression_restored";
    case "delete_expression":
      return now.outcome === "expression_deleted";
    case "remove_member":
      return press.deleteMessage
        ? now.outcome === "message_deleted_member_removed" || (left && now.outcome === "message_deleted")
        : now.outcome === "member_removed" || (left && now.outcome === "kept");
    case "note":
      return false;
  }
}

/** 거절의 뜻. `closed`는 말하지 않고 다시 읽는다. `retry`는 되었는지 모르는 것이다: 같은 것을 다시 눌러도 두 번 되지 않는다. */
export type PressRefusal = "closed" | "missing" | "reasons" | "cannot" | "retry";

export function pressRefusal(error: unknown): PressRefusal {
  if (!(error instanceof ApiError)) return "retry";
  if (error.code === "case_closed") return "closed";
  if (error.status === 404) return "missing";
  if (error.code === "case_other_reasons") return "reasons";
  return error.status === 403 || error.status === 409 || error.status === 422 ? "cannot" : "retry";
}

export const PRESS_REFUSAL_KEYS = {
  missing: "moderation.desk.missing",
  reasons: "moderation.desk.otherReasons",
  cannot: "moderation.desk.cannot",
  retry: "moderation.desk.unsure",
} as const satisfies Record<Exclude<PressRefusal, "closed">, PlainMessageKey>;

/** 지우기 자리에 무엇이 서나. `delete`만 단추이고, 나머지는 왜 못 지우는지 말하는 자리다. */
export function takeDownSlot(c: DeskCase): "delete" | "another" | "operator" | null {
  // 이모티콘은 누가 신고했든 관리자가 지운다. 지워진 것은 다시 지울 것이 없다.
  if (c.kind === "expression") return c.gone ? null : "delete";
  if (c.kind === "member") return "operator";
  return c.takeDown === "you" ? "delete" : c.takeDown === "another" ? "another" : "operator";
}

/** 되살릴 수 있나: 사유가 모두 「기타」이고, 내가 신고한 것이 아니고, 아직 있는 이모티콘. */
export const canRestore = (c: DeskCase): boolean =>
  c.kind === "expression" && !c.gone && c.takeDown === "you" && c.copies.every((copy) => copy.reports.every(({ reason }) => reason === "other"));

/** 내보내며 「이 글도 지우기」를 함께 고를 수 있나. 못 지우는 글이면 칸도 없고 보내지도 않는다. */
export const canDeleteToo = (c: DeskCase): boolean => c.kind === "message" && !c.gone && takeDownSlot(c) === "delete";

// ---- 말 (D11) ----------------------------------------------------------------------------------------------------------------------

const REASON_KEYS: Record<string, PlainMessageKey | undefined> = {
  ...REPORT_REASON_KEYS,
  copyright: "moderation.reason.copyright",
  face: "moderation.reason.face",
};
export const caseReasonKey = (reason: string): PlainMessageKey => REASON_KEYS[reason] ?? REPORT_REASON_KEYS.other;

const DAY_MS = 86_400_000;
export const isLate = (c: Pick<DeskCase, "openedAtMs">, nowMs: number): boolean => nowMs - c.openedAtMs >= DAY_MS;

/** 「방금」 · 「20분 전」 · 「3시간 전」 · 「어제」 · 「3일 전」. */
export function agoWords(locale: Pick<LocaleService, "formatMessage" | "formatRelativeTime">, atMs: number, nowMs: number): string {
  const passed = nowMs - atMs;
  if (passed < 60_000) return locale.formatMessage("moderation.desk.justNow");
  if (passed >= DAY_MS) return locale.formatRelativeTime(atMs, nowMs, "day");
  // 반올림하면 59분 40초가 「60분 전」이 된다. 다 찬 것만 센다.
  const [unit, size] = passed < 3_600_000 ? (["minute", 60_000] as const) : (["hour", 3_600_000] as const);
  return locale.formatRelativeTime(nowMs - Math.floor(passed / size) * size, nowMs, unit);
}

const PLACE_KEYS: Record<string, PlainMessageKey | undefined> = { direct: "moderation.desk.direct", group: "moderation.desk.group" };

/** 어디서 난 일인가. 방의 이름은 서버가 보여도 된다고 한 때에만 온다(볼 사람이 앉은 방이거나 공개 채널). */
export function caseWhere(t: LocaleService["formatMessage"], c: DeskCase): string {
  if (c.kind === "expression") return t("moderation.desk.expression");
  if (c.kind === "member") return t(c.whose.agent ? "moderation.desk.agent" : "moderation.desk.person");
  const known = PLACE_KEYS[c.place?.kind ?? ""];
  if (known) return t(known);
  return c.place?.name ? `#${c.place.name}` : t("moderation.desk.private");
}

/** 누가 신고했나. 누가 시킨 글인지 모르면 이름을 가리고, 글이면 그 까닭을 붙인다. */
export function reportedBy(c: DeskCase, report: CaseReport): MessageRef<"moderation.desk.by" | "moderation.desk.byNobody" | "moderation.desk.byLeft"> {
  if (c.nameHidden) return { key: "moderation.desk.byNobody", values: { target: c.kind } };
  return report.by === undefined ? { key: "moderation.desk.byLeft" } : { key: "moderation.desk.by", values: { name: report.by } };
}

/** 글 지우기를 한 번 더 물을 때. 이미 지워진 글과 에이전트의 글이면 알게 될 사람이 없어서 뒤 문장만이다. */
export function askDelete(c: DeskCase): MessageRef<"moderation.desk.askDelete"> {
  const quiet = c.kind !== "message" || c.gone || c.whose.agent;
  return { key: "moderation.desk.askDelete", values: { told: quiet ? "none" : c.place?.kind === "direct" ? "guess" : "author" } };
}

/** 신고한 때의 글에 붙는 표시. 지워진 것이 먼저이고, 이 신고로 지우고 끝냈으면 붙지 않는다: 끝난 말이 이미 그렇게 말한다. */
export function caseMark(c: Pick<DeskCase, "gone" | "outcome" | "kind">, copy: Pick<CaseCopy, "changed">): MessageRef<"moderation.desk.gone" | "moderation.desk.changed"> | null {
  if (c.gone) return c.outcome === null || c.outcome === "kept" ? { key: "moderation.desk.gone", values: { target: c.kind } } : null;
  return copy.changed ? { key: "moderation.desk.changed" } : null;
}

type DoneKey = `moderation.done.${"kept" | "hidden" | "deleted" | "removed" | "both" | "restored" | "expressionDeleted" | "other"}`;

/** 무엇으로 끝났나. 누른 것이 아니라 서버가 한 것으로 말한다. */
export function doneWords(c: Pick<DeskCase, "kind" | "whose">, outcome: string): MessageRef<DoneKey> {
  const { name } = c.whose;
  switch (outcome) {
    case "kept":
      return { key: c.kind === "expression" ? "moderation.done.hidden" : "moderation.done.kept" };
    case "message_deleted":
      return { key: "moderation.done.deleted" };
    case "member_removed":
      return { key: "moderation.done.removed", values: { name } };
    case "message_deleted_member_removed":
      return { key: "moderation.done.both", values: { name } };
    case "expression_restored":
      return { key: "moderation.done.restored" };
    case "expression_deleted":
      return { key: "moderation.done.expressionDeleted" };
    default:
      return { key: "moderation.done.other" };
  }
}
