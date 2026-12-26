import { describe, expect, it } from "vitest";
import { runEmptyState } from "../features/agents/runLedger";
import { WORK_LOG_EMPTY_HEADLINE } from "../features/agents/workLog";
import { DM_APPROVAL_EMPTY_HEADLINE } from "../features/hostedAgents/dmApproval";
import { HOSTED_LIST_EMPTY_HEADLINE } from "../features/hostedAgents/status";
import { BROWSER_EMPTY_HEADLINE, DETAIL_EVIDENCE_EMPTY, DETAIL_HISTORY_EMPTY } from "../features/memory/browser";
import { MISSED_EMPTY_COPY } from "../features/memory/presentation";
import { ADE_DRAWER_EMPTY_HEADLINE } from "../features/work/adeControl";
import { SESSION_LIST_EMPTY } from "../features/workbench/sessionList";
import { catalog as enUS } from "./generated/en-US";
import { catalog as es419 } from "./generated/es-419";
import { catalog as frFR } from "./generated/fr-FR";
import { catalog as jaJP } from "./generated/ja-JP";
import { catalog as koKR } from "./generated/ko-KR";
import { catalog as zhHans } from "./generated/zh-Hans";
import { catalog as zhHant } from "./generated/zh-Hant";

// 빈 화면의 첫 줄 (#8126 8번, 「예약해서 보내기」 문서의 말투 규칙). 문장이 하나면 마침표를 달지 않고, 둘 이상이면 문장마다 단다. 「…없어요.」와
// 「…없어요」가 화면마다 섞여 있었다. 아래에 따로 서는 설명 줄은 여기서 재지 않는다. 새 빈 화면을 만들면 여기에 그 열쇠를 더한다.
const FIRST_LINES: Record<string, readonly string[]> = {
  activity: ["empty.allHeadline", "empty.mineHeadline", "empty.approvalsHeadline", "empty.doneHeadline"],
  aiHub: ["accounts.myAgentsEmpty", "agents.empty", "agents.sectionEmpty", "hero.noAgents"],
  attachments: ["lightbox.emptyTitle"],
  channels: ["browse.emptyHeadline", "browse.noMatch", "memberAdd.emptyWorkspaceHeadline", "memberAdd.noMatchHeadline", "memberPanel.emptyHeadline", "preview.empty"],
  chat: ["shell.empty", "shell.emptyCreate"],
  drafts: ["route.emptyTitle"],
  emoji: ["picker.empty", "picker.teamEmpty"],
  expressions: ["sheet.emptyLegacy"],
  hostedAgents: ["wizard.noChannels"],
  huddles: ["panel.outputEmpty", "mic.empty"],
  inboundWebhooks: ["section.emptyHeadline", "row.deliveriesEmpty"],
  inbox: ["detail.noMessages", "empty.replyHeadline", "empty.dmHeadline", "empty.threadServerHeadline", "empty.threadComposedHeadline", "empty.localWaitingHeadline"],
  memberList: ["empty.headline", "noMatch.headline", "newDm.emptyHeadline"],
  memory: ["browser.empty", "browser.noMatch", "detail.evidenceEmpty", "history.empty", "missed.empty", "timeline.emptyHeadline", "topics.noSummaryHeadline"],
  memoryGrants: ["screen.empty"],
  // 폰의 빈 화면
  mobile: ["addMember.emptyWorkspace", "addMember.noMatch", "convSearch.emptyHeadline", "home.emptyKind", "home.emptyUnread"],
  outboundNotifications: ["deliveries.empty", "scope.noEligibleChannels"],
  releaseNotes: ["page.empty"],
  reminders: ["empty.headline"],
  search: ["noResults.workspace", "noResults.thisDm", "noResults.thisChannel", "noResults.dmNamed", "noResults.channelNamed", "palette.noMessages", "page.idleHeadline", "picker.empty", "state.noResults", "state.noResultsIn"],
  settings: ["agentUsage.empty", "myTheme.empty", "font.listEmpty", "font.searchEmpty", "linkedDevices.empty", "invite.emptyHeadline", "usage.emptyHeadline", "usage.byModelEmpty", "usage.byAgentEmpty", "quota.emptyHeadline", "aiAccounts.emptyLine", "agentCreds.emptyHeadline", "devAccess.listEmptyAll", "devAccess.listEmptyMine", "eventSub.emptyHeadline", "workHost.emptyHeadline", "security.myVaultEmpty", "security.teamVaultEmpty", "thisSetting.shareEmpty"],
  sidebar: ["dms.closedListEmpty", "channels.empty", "list.phoneEmpty", "nameFilter.emptyHeadline", "newDm.empty", "newDm.noMatch"],
  timeline: ["workRecord.emptyOpen", "workRecord.emptyEnded", "workReport.emptyOpen", "workReport.emptyEnded", "decisionStage.empty", "pins.listEmptyHeadline", "thread.empty"],
  work: ["chat.empty", "detail.progressEmpty"],
  workItems: ["empty.mine", "empty.team", "section.relatedRunsEmpty"],
};
/** 사전으로 옮기지 않고 코드에 적힌 첫 줄. */
const IN_CODE = [
  ...([null, "queued", "claimed", "succeeded"] as const).map((phase) => runEmptyState(phase === null ? null : { phase }).headline),
  WORK_LOG_EMPTY_HEADLINE, HOSTED_LIST_EMPTY_HEADLINE, DM_APPROVAL_EMPTY_HEADLINE, BROWSER_EMPTY_HEADLINE, DETAIL_EVIDENCE_EMPTY, DETAIL_HISTORY_EMPTY, ADE_DRAWER_EMPTY_HEADLINE,
  MISSED_EMPTY_COPY, ...Object.values(SESSION_LIST_EMPTY),
];
const KEYS = Object.entries(FIRST_LINES).flatMap(([feature, keys]) => keys.map((key) => `${feature}.${key}`));
const CATALOGS = { "ko-KR": koKR, "en-US": enUS, "ja-JP": jaJP, "zh-Hans": zhHans, "zh-Hant": zhHant, "es-419": es419, "fr-FR": frFR };

/** 낱말 자리와 고르는 가지는 글자 하나로 치고, 남은 글만 잇는다. */
const textOf = (parts: unknown): string => (typeof parts === "string" ? parts : (parts as { type: number; value: string }[]).map((part) => (part.type === 0 ? part.value : "x")).join(""));

/** 끝의 마침표가 문장 수와 맞는가. 문장이 둘 이상이면 끝이 아닌 자리에 마침표가 있다. */
const wellEnded = (text: string) => /[.。]$/.test(text) === /[.。!?！？]\s*\S/.test(text.slice(0, -1));

describe("빈 화면의 첫 줄", () => {
  it("열쇠가 모두 살아 있다", () => {
    expect(KEYS.filter((key) => !(key in koKR) || !(key in enUS))).toEqual([]);
  });

  it.each(Object.entries(CATALOGS))("%s: 한 문장이면 마침표가 없고, 둘 이상이면 끝에도 있다", (_locale, catalog) => {
    const wrong = KEYS.flatMap((key) => {
      const entry = (catalog as Record<string, unknown>)[key];
      if (entry === undefined) return [];
      const text = textOf(entry).trim();
      return wellEnded(text) ? [] : [`${key}: ${text}`];
    });
    expect(wrong).toEqual([]);
  });

  it("코드에 적힌 첫 줄도 같다", () => {
    expect(IN_CODE.filter((text) => !wellEnded(text))).toEqual([]);
  });
});
