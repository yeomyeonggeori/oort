import type { LocaleService } from "../../i18n/context";
import type { MembershipRole, Message } from "../../lib/api";
import { attachDirection, attachRecipient } from "../../lib/koreanParticle";
import type { ConsentRead, Decision, Recipient } from "./api";

export interface ConsentContext {
  server: string;
  role?: MembershipRole;
  deviceAllowed?: boolean;
  /** Visual overlay only. Never use it to release a send. */
  pending?: Decision;
}

export interface Destination {
  key: string;
  /** An explicit display name for an external connection, never a routing hint. */
  name?: string;
}

export interface RequestContext {
  targets: readonly Destination[];
  channel?: boolean;
  agent?: string;
  changed?: boolean;
  via?: string;
}

function displayRecipient(row: Recipient, name?: string) {
  if (!row.key.startsWith("connection:")) return row;
  const label = name ?? row.agents[0]?.name ?? row.label;
  return { ...row, label };
}

function destination(locale: LocaleService, rows: readonly Recipient[]) {
  const names = rows.map(row => row.label);
  const last = rows[rows.length - 1];
  const joined = names.join(/^(ja|zh)/.test(locale.messageLocale) ? "、" : ", ");
  if (locale.messageLocale !== "ko-KR") return joined;
  if (last.key.startsWith("connection:")) return attachRecipient(joined, "person");
  // Anthropic ends in a closed syllable in Korean.
  return last.key === "company:anthropic" ? locale.formatMessage("teamAi.consent.closedDestination", { name: joined }) : attachDirection(joined);
}

function notice(locale: LocaleService, rows: readonly Recipient[], request?: RequestContext) {
  const t = locale.formatMessage;
  const to = destination(locale, rows);
  const line = !request ? t("teamAi.consent.destinations", { to })
    : request.via ? t("teamAi.consent.via", { name: request.via, to })
    : request.channel ? t("teamAi.consent.channel", { to })
    : request.agent && !rows[0].key.startsWith("connection:")
      ? t(request.changed ? "teamAi.consent.changed" : "teamAi.consent.dm", { agent: request.agent, to })
      : t("teamAi.consent.send", { to });
  const unknown = rows.some(row => row.companyUnknown);
  return {
    line: unknown ? [line, t("teamAi.consent.unknown")].join(" ") : line,
    router: rows.some(row => row.key === "company:openrouter") ? t("teamAi.consent.router") : null,
    team: t("teamAi.consent.team"),
  };
}

export function needsInboxAnswer(row: Recipient) {
  return canAnswer(row) && row.allowed === null && (!row.key.startsWith("connection:") || row.agents.length > 0);
}

export function canAnswer(row: Recipient) {
  return row.key !== "local" && row.noticeVersion !== null;
}

/** No inference from the display roster. A missing target needs a new read, never a blanket grant. */
function composerCard(data: ConsentRead, request: RequestContext, locale: LocaleService, context: ConsentContext) {
  const t = locale.formatMessage;
  const refresh = { kind: "refresh", line: t("teamAi.consent.refresh") } as const;
  if (!request.targets.length || data.mode === "off") return null;
  if (data.mode === "missing") {
    return context.deviceAllowed ? null : {
      kind: "device" as const, place: "aboveComposer" as const, enterAllows: false,
      line: t("teamAi.consent.legacy", { server: context.server }), detail: t("teamAi.consent.device"),
      allow: t("teamAi.consent.allowSend"), cancel: t("teamAi.consent.cancel"),
    };
  }
  const rows: Recipient[] = [];
  for (const target of request.targets) {
    const row = data.recipients.find(item => item.key === target.key);
    if (!row || (row.key !== "local" && !canAnswer(row))) return refresh;
    if (row.key === "local" || rows.some(item => item.key === row.key)) continue;
    rows.push(displayRecipient(row, target.name ?? (request.targets.length === 1 ? request.agent : undefined)));
  }
  const needed = rows.filter(row => row.allowed !== true);
  if (!needed.length) return null;
  return {
    kind: "ask" as const, place: "aboveComposer" as const, enterAllows: false,
    ...notice(locale, rows, request),
    choices: needed.map(({ key }) => ({ key, allowed: true })),
    names: rows.map(row => row.label),
    more: t("teamAi.consent.details"), detail: t("teamAi.consent.explain"),
    multiple: rows.length > 1 ? t("teamAi.consent.multiple") : null,
    allow: t("teamAi.consent.allowSend"), cancel: t("teamAi.consent.cancel"),
    sent: t("teamAi.consent.sent", { to: destination(locale, rows) }),
  };
}

export function consentModel(data: ConsentRead, locale: LocaleService, context: ConsentContext) {
  const t = locale.formatMessage;
  const admin = context.role === "owner" || context.role === "admin";
  const device = data.mode === "off" || data.mode === "missing";
  const current = data.mode === "missing" ? [] : data.recipients;
  const unanswered = device ? [] : current.filter(needsInboxAnswer);
  const effective = data.mode === "asking" && data.onAt ? t("teamAi.consent.effective", {
    date: locale.formatDate(Date.parse(data.onAt), {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    }),
  }) : null;
  const prompt = unanswered.length ? {
    ...notice(locale, unanswered.map(row => displayRecipient(row))),
    effective, title: t("teamAi.consent.join"),
    recipients: unanswered.map(({ key, noticeVersion }) => ({ key, noticeVersion })),
  } : null;
  function setting(row: Recipient, removed: boolean) {
    const checked = context.pending?.key === row.key ? context.pending.allowed : row.allowed === true;
    return {
      key: row.key, label: row.key === "local" ? t("teamAi.consent.local") : row.label,
      agents: row.agents.map(agent => agent.name),
      warning: row.companyUnknown ? t("teamAi.consent.unknown") : null,
      removed: removed ? t("teamAi.consent.removed") : null,
      toggle: !canAnswer(row) || device ? null : {
        checked, disableOnly: removed, disabled: !!context.pending || (removed && !checked),
      },
    };
  }
  return {
    mode: data.mode, effective,
    composer: (request: RequestContext) => {
      const card = composerCard(data, request, locale, context);
      return card && { ...card, effective };
    },
    join: prompt && { ...prompt, place: "aboveJoin" as const, checked: false },
    inbox: prompt && {
      ...prompt, place: "firstTask" as const, dismissible: false,
      allow: t("teamAi.consent.allow"), decline: t("teamAi.consent.decline"),
    },
    settings: {
      title: t("teamAi.consent.title"),
      summary: device ? t("teamAi.consent.device") : t("teamAi.consent.summary"),
      device: device ? {
        label: t("teamAi.consent.legacy", { server: context.server }), checked: context.deviceAllowed ?? false,
      } : null,
      rows: [
        ...current.filter(row => !device || !canAnswer(row)).map(row => setting(row, false)),
        ...(device ? [] : data.disconnected.map(row => setting(row, true))),
      ],
      unavailable: data.mode === "missing" ? [] : data.unavailable.map(({ slot }) => ({
        text: t("teamAi.consent.unavailable"),
        hint: !admin || slot === null ? null
          : slot === 0 ? t("teamAi.consent.primary") : t("teamAi.consent.backup", { slot: locale.formatNumber(slot) }),
      })),
      withdraw: t("teamAi.consent.withdraw"),
      links: { privacy: t("teamAi.consent.privacy"), terms: t("teamAi.consent.terms"), contact: t("teamAi.consent.contact") },
      schedule: !admin || data.mode === "missing" || data.mode === "on" ? null : {
        label: t(data.mode === "off" ? "teamAi.consent.schedule" : "teamAi.consent.earlier"),
        onAt: data.onAt,
        answered: data.mode === "asking" && data.answeredCount !== undefined
          ? t("teamAi.consent.answered", { count: data.answeredCount }) : null,
      },
    },
  };
}

/** E4 supplies a count, never a list of authors. No assumed message wire field. */
export function replyNotes(locale: LocaleService, omitted?: number | null, firstLocalReply = false) {
  const lines: string[] = [];
  if (firstLocalReply) lines.push(locale.formatMessage("teamAi.consent.localReply"));
  if (omitted != null && Number.isSafeInteger(omitted) && omitted > 0) {
    lines.push(locale.formatMessage("teamAi.consent.omitted", { count: omitted }));
  }
  return lines.length ? { place: "belowReply" as const, lines } : null;
}

/** E4 preview, shared with the web fixture. Ignore missing or malformed counts. */
export function consentReplyNotes(locale: LocaleService, message: Pick<Message, "props">) {
  const count = message.props?.aiConsentOmittedCount;
  return replyNotes(locale, typeof count === "number" ? count : undefined, message.props?.firstLocalReply === true);
}
