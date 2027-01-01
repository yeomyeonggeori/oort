import type { LocaleService } from "../../i18n/context";
import { previewJoin, type JoinCompany, type JoinConsents } from "../../lib/api";

export interface JoinChoice {
  companies: JoinCompany[];
  allowed: boolean;
  expanded: boolean;
}

/** The invite is a credential. Keep it out of query keys, persistent state and diagnostics. */
export function watchJoinPreview(base: string, code: string, show: (choice: JoinChoice) => void) {
  if (!code.trim()) return;
  let active = true;
  // Manual entry and preview share the join IP budget. Wait for typing to settle.
  const timer = setTimeout(async () => {
    const companies = await previewJoin(code, base);
    if (active && companies.length) show({ companies, allowed: false, expanded: false });
  }, 300);
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

export function joinNotice(locale: LocaleService, choice: JoinChoice) {
  const t = locale.formatMessage;
  const companies = t("teamAi.consent.companies");
  const [before, after] = t("teamAi.consent.joinNotice", { companies }).split(companies);
  const labels = choice.companies.map(row => row.label).join(/^(ja|zh)/.test(locale.messageLocale) ? "、" : ", ");
  const aiConsents: JoinConsents = {
    locale: locale.messageLocale,
    choices: choice.companies.map(({ key, noticeVersion }) => ({ key, noticeVersion, allowed: choice.allowed })),
  };
  return { title: t("teamAi.consent.join"), before, companies, after, labels, aiConsents };
}
