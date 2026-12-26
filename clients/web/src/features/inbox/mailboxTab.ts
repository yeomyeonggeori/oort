import {
  MAILBOX_FILTERS,
  mailboxFilterLabelKey,
  mailboxPanelId,
  mailboxTabId,
  parseMailboxFilter,
  type MailboxFilter,
} from "@momo/core/features/inbox/mailbox";
import type { FilterTabsSpec, FilterTabText } from "@momo/core/features/common/filterTabs";
import { REMINDER_TAB_KEY } from "@momo/core/features/reminders/model";

/** 메일함의 줄이 아니라 자기 목록을 가진 탭: 「나중에」(리마인더)와 관리자의 「신고」(ADR-0241 D11). */
export type OwnListTab = "reminders" | "reports";

/** 웹 인박스의 탭: 메일함 필터 여섯 + 「나중에」 + 맨 끝의 「신고」. */
export type WebMailboxFilter = MailboxFilter | OwnListTab;

const OWN_LIST_LABELS = { reminders: REMINDER_TAB_KEY, reports: "moderation.desk.tab" } as const;
const isOwnList = (filter: string | null): filter is OwnListTab => filter === "reminders" || filter === "reports";
/** 메일함의 필터. 자기 목록을 가진 탭이면 `null`이다: 메일함의 줄도, 상세도, 「모두 읽음」도 없다. */
export const mailFilterOf = (filter: WebMailboxFilter): MailboxFilter | null => (isOwnList(filter) ? null : filter);

/** 「답글」은 서버 투영에만 있는 종류다: 구 서버에서는 언제나 빈 탭이라 세우지 않는다. */
export function mailboxTabs(
  tasksAvailable: boolean,
  replyAvailable = false,
  reportsAvailable = false
): WebMailboxFilter[] {
  // 승인 원장이 없는 서버에서는 「처리할 일」 탭이 언제나 빈 목록이 된다. 빈
  // 목록은 「처리할 일이 없다」로 읽히는데 우리가 모르는 사실이므로 탭을 세우지 않는다.
  return [
    ...MAILBOX_FILTERS.filter(
      (f) => (f !== "task" || tasksAvailable) && (f !== "reply" || replyAvailable)
    ),
    "reminders",
    ...(reportsAvailable ? (["reports"] as const) : []),
  ];
}

export function parseWebMailboxFilter(
  raw: string | null,
  available: readonly WebMailboxFilter[]
): WebMailboxFilter {
  if (isOwnList(raw) && available.includes(raw)) return raw;
  const parsed = parseMailboxFilter(raw);
  return available.includes(parsed) ? parsed : "all";
}

function labelFor(filter: WebMailboxFilter): FilterTabText {
  return { key: isOwnList(filter) ? OWN_LIST_LABELS[filter] : mailboxFilterLabelKey(filter) };
}
function tabIdFor(filter: WebMailboxFilter): string {
  return isOwnList(filter) ? `inbox-tab-${filter}` : mailboxTabId(filter);
}
function panelIdFor(filter: WebMailboxFilter): string {
  return isOwnList(filter) ? `inbox-panel-${filter}` : mailboxPanelId(filter);
}

export function mailboxTabsSpec(
  values: readonly WebMailboxFilter[]
): FilterTabsSpec<WebMailboxFilter> {
  return {
    label: { key: "inbox.filter.tabsLabel" },
    values,
    labelFor,
    tabId: tabIdFor,
    panelId: panelIdFor,
    testId: tabIdFor,
  };
}

export { tabIdFor as webMailboxTabId, panelIdFor as webMailboxPanelId };
