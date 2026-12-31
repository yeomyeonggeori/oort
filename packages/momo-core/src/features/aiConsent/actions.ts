import type { LocaleService } from "../../i18n/context";
import { classifyGuardedFailure } from "../../lib/guardedQuery";
import { isConsentConflict, type AiConsents, type ConsentApi, type ConsentRead, type Decision, type Surface } from "./api";
import { canAnswer } from "./model";

interface DeviceStore {
  getItem(key: string): string | null | undefined;
  setItem(key: string, value: string): void;
}

export function deviceChoice(store: DeviceStore, server: string, workspaceId: string, memberId: string) {
  const key = "momo.ai-consent.v1:" + JSON.stringify([server, workspaceId.toLowerCase(), memberId.toLowerCase()]);
  return {
    read: () => store.getItem(key) === "1",
    write: (allowed: boolean) => store.setItem(key, allowed ? "1" : "0"),
  };
}

const DAY = 86_400_000;

/** UTC midnight tomorrow through 90 days from now, including an idempotent retry. */
export function scheduleTime(data: ConsentRead, when: number, now: number): string | null {
  if (data.mode !== "off" && data.mode !== "asking") return null;
  if (!Number.isSafeInteger(when) || !Number.isFinite(now)) return null;
  if (when < (Math.floor(now / DAY) + 1) * DAY || when > now + 90 * DAY) return null;
  if (data.mode === "asking" && (!data.onAt || when > Date.parse(data.onAt))) return null;
  return new Date(when).toISOString();
}

export type Change =
  | { kind: "saved"; data: AiConsents }
  | { kind: "review" | "device"; data: ConsentRead; message: string }
  | { kind: "failed"; error: unknown; message: string }
  | { kind: "denied"; status: number; error: unknown; message: string }
  | { kind: "expired" };

/** Bind once to the signed-in session. A second device's answer always requires a new gesture. */
export function consentActions(api: ConsentApi, locale: LocaleService, isCurrent: () => boolean) {
  const t = locale.formatMessage;
  function failure(error: unknown): Change {
    if (!isCurrent()) return { kind: "expired" };
    const refusal = classifyGuardedFailure(error);
    const message = t("teamAi.consent.failed");
    return refusal.kind === "denied" ? { ...refusal, error, message } : { kind: "failed", error, message };
  }
  async function save(write: () => Promise<AiConsents>): Promise<Change> {
    if (!isCurrent()) return { kind: "expired" };
    try {
      const data = await write();
      return isCurrent() ? { kind: "saved", data } : { kind: "expired" };
    } catch (error) {
      if (!isCurrent() || !(isConsentConflict(error, "stale") || isConsentConflict(error, "not_started"))) {
        return failure(error);
      }
      try {
        const data = await api.read();
        if (!isCurrent()) return { kind: "expired" };
        return data.mode === "off" || data.mode === "missing"
          ? { kind: "device", data, message: t("teamAi.consent.device") }
          : { kind: "review", data, message: t("teamAi.consent.stale") };
      } catch (readError) {
        return failure(readError);
      }
    }
  }
  function answer(data: ConsentRead, surface: Surface, choices: readonly Decision[]) {
    return save(() => api.answer(data, surface, locale.messageLocale, choices));
  }
  return {
    isCurrent,
    approve: (data: ConsentRead, choices: readonly Decision[]) => answer(data, "composer", choices),
    inbox(data: AiConsents, allowed: boolean) {
      return answer(data, "inbox", data.recipients
        .filter(row => canAnswer(row) && row.allowed === null)
        .map(({ key }) => ({ key, allowed })));
    },
    async toggle(data: AiConsents, edit: Decision, pending: (value?: Decision) => void) {
      if (!isCurrent()) return { kind: "expired" } as const;
      pending(edit);
      try {
        return await answer(data, "settings", [edit]);
      } finally {
        pending();
      }
    },
    schedule(data: ConsentRead, when: number, now: number) {
      return save(() => {
        const onAt = scheduleTime(data, when, now);
        if (!onAt) throw new RangeError("Invalid start date");
        return api.schedule(onAt);
      });
    },
  };
}
