import { ApiError, authedRequest, type JsonRequest } from "../../lib/api";
import { responseRecord, WireShapeError } from "../../lib/wire";

export interface Recipient {
  key: string;
  label: string;
  companyUnknown: boolean;
  agents: { memberId: string; name: string }[];
  noticeVersion: number | null;
  allowed: boolean | null;
  /** Opaque compare-and-set token, including after a notice change. */
  decidedAt: string | null;
}

export interface AiConsents {
  mode: "off" | "asking" | "on";
  onAt: string | null;
  answeredCount?: number;
  recipients: Recipient[];
  disconnected: Recipient[];
  unavailable: { slot: number | null; label: string }[];
}

export type ConsentRead = AiConsents | { mode: "missing" };
export type Surface = "composer" | "settings" | "inbox";
export interface Decision { key: string; allowed: boolean }

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new WireShapeError();
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new WireShapeError();
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new WireShapeError();
  return value;
}

function recipient(value: unknown): Recipient {
  const { key, label, companyUnknown, agents, noticeVersion, allowed, decidedAt } = responseRecord(value);
  if (typeof companyUnknown !== "boolean" || !(allowed === null || typeof allowed === "boolean")) {
    throw new WireShapeError();
  }
  return {
    key: text(key), label: text(label), companyUnknown,
    agents: list(agents).map(agent => {
      const { memberId, name } = responseRecord(agent);
      return { memberId: text(memberId), name: text(name) };
    }),
    noticeVersion: noticeVersion === null ? null : integer(noticeVersion),
    allowed, decidedAt: decidedAt === null ? null : text(decidedAt),
  };
}

export function consentsFromWire(value: unknown): AiConsents {
  const { mode, onAt, answeredCount, recipients, disconnected = [], unavailable = [] } = responseRecord(value);
  if (mode !== "off" && mode !== "asking" && mode !== "on") throw new WireShapeError();
  if (onAt !== null && !Number.isFinite(Date.parse(text(onAt)))) throw new WireShapeError();
  const current = list(recipients).map(recipient);
  const removed = list(disconnected).map(recipient);
  const keys = [...current, ...removed].map(row => row.key);
  if (new Set(keys).size !== keys.length) throw new WireShapeError();
  return {
    mode, onAt: onAt === null ? null : text(onAt),
    ...(mode === "asking" && answeredCount !== undefined ? { answeredCount: integer(answeredCount) } : {}),
    recipients: current, disconnected: removed,
    unavailable: list(unavailable).map(item => {
      const { slot, label } = responseRecord(item);
      return { slot: slot === null ? null : integer(slot), label: text(label) };
    }),
  };
}

export function isConsentConflict(error: unknown, code: "required" | "stale" | "not_started"): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === `ai_consent_${code}`;
}

const request = async (...args: Parameters<JsonRequest>) => (await authedRequest(...args)).json<unknown>();

/** Only this GET's 404 indicates an installation without the consent endpoint. */
export function consentApi(workspaceId: string, ask = request) {
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const mine = `${base}/members/me/ai-consents`;
  async function read(): Promise<ConsentRead> {
    try {
      return consentsFromWire(await ask(mine));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return { mode: "missing" };
      throw error;
    }
  }
  async function put(path: string, body: unknown) {
    return consentsFromWire(await ask(path, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
  }
  async function answer(data: ConsentRead, surface: Surface, locale: string, edits: readonly Decision[]) {
    if (data.mode === "off" || data.mode === "missing" || !locale.trim() || locale.length > 35 ||
        !edits.length || new Set(edits.map(edit => edit.key)).size !== edits.length) {
      throw new RangeError("Invalid consent update");
    }
    const choices = edits.map(({ key, allowed }) => {
      const current = data.recipients.find(row => row.key === key);
      const row = current ?? data.disconnected.find(item => item.key === key);
      if (!row || key === "local" || row.noticeVersion === null || typeof allowed !== "boolean" ||
          (!current && (allowed || surface !== "settings"))) throw new RangeError("Invalid recipient");
      return { key, noticeVersion: row.noticeVersion, allowed, expectedAt: row.decidedAt };
    });
    return put(mine, { surface, locale, choices });
  }
  return {
    read, answer,
    schedule: (onAt: string) => put(`${base}/ai-consents/schedule`, { onAt }),
    query: (memberId: string) => ({
      queryKey: ["ai-consents", workspaceId, memberId] as const,
      queryFn: read, freshOnly: true, keepPrevious: true, retry: false,
    }),
  };
}

export type ConsentApi = ReturnType<typeof consentApi>;
