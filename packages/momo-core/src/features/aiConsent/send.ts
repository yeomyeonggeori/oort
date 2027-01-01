import type { LocaleService } from "../../i18n/context";
import type { RosterMember } from "../../lib/api";
import type { PendingMessage } from "../timeline/model";
import { isConsentConflict, type ConsentRead } from "./api";
import type { consentActions, deviceChoice } from "./actions";
import { consentModel, type Destination, type RequestContext } from "./model";

// Only the roster can name destinations. A legacy device choice uses the agent ID locally.
export function targetsFor(agents: readonly Pick<RosterMember, "id" | "displayName" | "aiConsentTargets">[], legacy: boolean): Destination[] | undefined {
  const targets: Destination[] = [];
  for (const agent of agents) {
    const values = agent.aiConsentTargets;
    if (Array.isArray(values) && values.length === 0) continue;
    if (legacy) {
      targets.push({ key: agent.id });
      continue;
    }
    if (!Array.isArray(values) || !values.every(value => typeof value?.key === "string" && value.key.trim())) return;
    for (const { key } of values) targets.push({ key, name: agent.displayName });
  }
  return targets;
}

export const CONSENT_WAIT_MS = 2_000;

/**
 * 줄에 둔 글을 다시 내기 전의 확인. 다시 물을 곳을 돌려주고, 그대로 보내도 되면 `null`이다.
 * 읽지 못했거나 2초 안에 답이 없으면 보낸다. 허락이 빠졌으면 서버가 409로 막는다.
 */
export function recheckTargets(read: () => Promise<readonly Destination[] | null>) {
  return new Promise<readonly Destination[] | null>(resolve => {
    const timer = setTimeout(() => resolve(null), CONSENT_WAIT_MS);
    const done = (targets: readonly Destination[] | null) => {
      clearTimeout(timer);
      resolve(targets);
    };
    read().then(done, () => done(null));
  });
}

/** A name without an explicit agent mention is resolved by the server at POST time. */
export function consentSendRoute(
  query: {data?: ConsentRead; isFetching: boolean; isError: boolean} | undefined,
  hasAgentOrReturnedDraft: boolean,
) {
  if (!hasAgentOrReturnedDraft || !query || query.isError || query.data?.mode === "off") return "send";
  if (query.data) return "check";
  return query.isFetching ? "wait" : "send";
}

/** Keep the whole unsplit editor state alongside the already-keyed rows, including upload handles. */
export interface Submission<Draft> {
  draft: Draft;
  rows: readonly PendingMessage[];
}

/** Also used by the send line when the rejection arrives after an offline retry. */
export function returnToComposer<Draft>(submission: Submission<Draft>, error: unknown) {
  return isConsentConflict(error, "required")
    ? { kind: "required" as const, submission, showFailure: false, openCard: true, error }
    : { kind: "sendFailed" as const, submission, showFailure: true, error };
}

export type CanResume = (fresh: ConsentRead, request: RequestContext) => boolean;

interface SendPorts {
  actions: ReturnType<typeof consentActions>;
  server: string;
  device: ReturnType<typeof deviceChoice>;
  /** Resolve on confirmation, not when queued. Keep the existing transport and retry policy. */
  post(rows: readonly PendingMessage[], canResume: CanResume): Promise<void>;
}

/** Compare only actual targets. Other new or changed workspace recipients are unrelated. */
function resumeCheck(data: ConsentRead, request: RequestContext, ports: SendPorts): CanResume {
  const keys = new Set(request.targets.map(target => target.key));
  return (fresh, next) => {
    if (!ports.actions.isCurrent()) return false;
    const current = new Set(next.targets.map(target => target.key));
    if (keys.size !== current.size || [...keys].some(key => !current.has(key))) return false;
    if (!keys.size) return true;
    if (fresh.mode !== data.mode) return false;
    if (data.mode === "missing" || fresh.mode === "missing") return ports.device.read();
    return [...keys].every(key => {
      const before = data.recipients.find(row => row.key === key);
      const after = fresh.recipients.find(row => row.key === key);
      return before && after && before.noticeVersion === after.noticeVersion &&
        before.allowed === after.allowed && before.decidedAt === after.decidedAt;
    });
  };
}

/** One user gesture per submission, before any part can enter the queue. */
export function prepareConsentSend<Draft>(
  submission: Submission<Draft>, data: ConsentRead, request: RequestContext, locale: LocaleService, ports: SendPorts,
) {
  const { actions, device, server } = ports;
  const card = consentModel(data, locale, {
    server, deviceAllowed: data.mode === "missing" && device.read(),
  }).composer(request);
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    return { kind: "cancelled" as const, submission };
  };
  if (card?.kind === "refresh") return { kind: "refresh" as const, card, submission, cancel };

  async function submit() {
    if (cancelled) return cancel();
    let latest = data;
    if (!actions.isCurrent()) return { kind: "expired" as const, submission };
    if (card?.kind === "ask") {
      const change = await actions.approve(data, card.choices);
      if (change.kind === "saved") {
        latest = change.data;
        // Recheck every target, including previously granted destinations.
        if (latest.mode === "off" || consentModel(latest, locale, { server }).composer(request)) {
          return { kind: "refresh" as const, data: latest, submission };
        }
      } else {
        return { kind: "paused" as const, change, submission };
      }
    } else if (card?.kind === "device") {
      try {
        device.write(true);
      } catch (error) {
        return { kind: "deviceFailed" as const, submission, error, message: locale.formatMessage("teamAi.consent.failed") };
      }
    }
    if (!actions.isCurrent()) return { kind: "expired" as const, submission };
    if (cancelled) return { ...cancel(), data: latest };
    try {
      await ports.post(submission.rows, resumeCheck(latest, request, ports));
      if (!actions.isCurrent()) return { kind: "expired" as const, submission };
      return { kind: "sent" as const, data: latest, receipt: card?.kind === "ask" ? card.sent : null };
    } catch (error) {
      if (!actions.isCurrent()) return { kind: "expired" as const, submission };
      return { ...returnToComposer(submission, error), data: latest };
    }
  }

  let attempt: ReturnType<typeof submit> | undefined;
  const once = () => attempt ??= submit();
  return card ? { kind: "ask" as const, card, cancel, allowAndSend: once }
    : { kind: "ready" as const, send: once };
}
