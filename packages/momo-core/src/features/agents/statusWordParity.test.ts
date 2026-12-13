import { describe, expect, it } from "vitest";
import { createMessageCopy } from "../../testkit/i18n";
import { catalog as enUSMessages } from "../../i18n/generated/en-US";
import { catalog as es419Messages } from "../../i18n/generated/es-419";
import { catalog as frFRMessages } from "../../i18n/generated/fr-FR";
import { catalog as jaJPMessages } from "../../i18n/generated/ja-JP";
import { catalog as koKRMessages } from "../../i18n/generated/ko-KR";
import { catalog as zhHansMessages } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantMessages } from "../../i18n/generated/zh-Hant";
import type { AgentRunStatus, RosterMember } from "../../lib/api";
import { oauthRequestExpiry } from "../hostedAgents/oauthConsent";
import { activityRail } from "./activityRail";
import { agentStateLabel } from "./agentOps";
import { lifecycleLabel, runStatusLabel } from "./hubModel";
import { livenessView } from "./liveness";
import { REQUEST_WORD, requestWord, runPhaseLabel, type RequestWordKey } from "./runPhase";
import { queuedWaitCopy, runStateWord, uncollectedWord } from "./runWaiting";
import { workLogStateLabel, workPhaseLabel } from "./workLog";
import { agentTurnBadgeCopy, turnHubSentence, turnSummary, turnWord } from "./turnCopy";
import type { AgentWorkingSignal, ServerRunFacts } from "./workingSignal";

const LOCALES = [
  { code: "ko-KR", catalog: koKRMessages },
  { code: "en-US", catalog: enUSMessages },
  { code: "ja-JP", catalog: jaJPMessages },
  { code: "zh-Hans", catalog: zhHansMessages },
  { code: "zh-Hant", catalog: zhHantMessages },
  { code: "es-419", catalog: es419Messages },
  { code: "fr-FR", catalog: frFRMessages },
] as const;

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koKRMessages });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enUSMessages });

const NOW = 1_700_000_000_000;

function facts(overrides: Partial<ServerRunFacts> = {}): ServerRunFacts {
  return {
    phase: "queued",
    leaseState: "none",
    queuedAtMs: NOW - 60_000,
    ...overrides,
  };
}

function signal(overrides: Partial<AgentWorkingSignal> = {}): AgentWorkingSignal {
  return {
    memberId: "agent-1",
    channelId: "chan-1",
    state: "working",
    source: "run",
    headlines: [],
    lastActivityAtMs: NOW,
    ...overrides,
  };
}

const nameFor = () => ({ name: "Atlas" });

describe("한 상태 = 한 낱말 (#6524): 7개 언어에서 사이드바 카드 · 채널 줄 · 허브 · 폰 · 멤버 패널이 같은 낱말을 쓴다", () => {
  for (const { code, catalog } of LOCALES) {
    it(`${code}: 승인 필요 · 가져감 · 작업 중이 모든 표면에서 같다`, () => {
      const fm = createMessageCopy({ messageLocale: code, catalog });

      // 승인 필요
      const approval = fm("sidebar.now.awaitingApproval");
      expect(fm("timeline.memberPanel.phaseApproval")).toBe(approval);
      expect(requestWord("approval", fm)).toBe(approval);
      expect(runPhaseLabel(facts({ phase: "awaiting_approval" }), fm)).toBe(approval);
      expect(turnWord("awaiting_approval", undefined, fm)).toBe(approval);
      expect(runStatusLabel("awaiting_approval", fm)).toBe(approval);
      expect(agentTurnBadgeCopy([signal({ state: "awaiting_approval" })], nameFor, fm)?.text).toBe(approval);

      // 가져감
      const claimedFacts = facts({ phase: "claimed", leaseState: "live" });
      const claimed = fm("sidebar.now.claimed");
      expect(fm("timeline.memberPanel.phaseClaimed")).toBe(claimed);
      expect(runPhaseLabel(claimedFacts, fm)).toBe(claimed);
      expect(turnWord("queued", claimedFacts, fm)).toBe(claimed);
      expect(
        agentTurnBadgeCopy([signal({ state: "queued", server: claimedFacts })], nameFor, fm)?.text
      ).toBe(claimed);

      // 작업 중
      const working = fm("sidebar.now.working");
      expect(fm("timeline.memberPanel.phaseWorking")).toBe(working);
      expect(runPhaseLabel(facts({ phase: "running" }), fm)).toBe(working);
      expect(turnWord("working", undefined, fm)).toBe(working);
      expect(agentTurnBadgeCopy([signal({ state: "working" })], nameFor, fm)?.text).toBe(working);

      // 아직 받지 않음 낱말 vs 깨웠지만 안 가져감 짧은 라벨이 같은 카드 안에서 겹치지 않는다
      const uncollected = uncollectedWord(fm);
      const shortWoken = livenessView({ state: "woken_not_collected" }, NOW, fm).short;
      expect(shortWoken).not.toBe(uncollected);
      expect(uncollected.toLowerCase().startsWith(shortWoken.toLowerCase())).toBe(false);
    });
  }

  it("영어 장부(en-US)의 승인 필요 짝(인박스 · 알림 · 승인 카드 · 멤버 패널 · 지금 카드)이 모두 Approval needed다", () => {
    expect(en("sidebar.now.awaitingApproval")).toBe("Approval needed");
    expect(en("timeline.memberPanel.phaseApproval")).toBe("Approval needed");
    expect(en("timeline.agentCard.approvalNeeded")).toBe("Approval needed");
    expect(en("inbox.feedOutcome.approval")).toBe("Approval needed");
    expect(en("notifications.summary.approval")).toBe("Approval needed");
    expect(en("notifications.banner.approvalTitle", { actor: "Atlas" })).toBe("Approval needed · Atlas");
    expect(en("sidebar.now.claimed")).toBe("Picked up");
    expect(en("timeline.memberPanel.phaseClaimed")).toBe("Picked up");
    expect(en("directory.liveness.shortWokenNotCollected")).toBe("Woken, no pickup");
  });
});

describe("한국어 바이트째 일치 (#6524): 사전 전달(ko-KR) = 옮기기 전 고정 문구", () => {
  it("requestWord · runPhaseLabel · runStateWord · turnWord · turnSummary · turnHubSentence · runStatusLabel · lifecycleLabel · oauthRequestExpiry", () => {
    for (const key of Object.keys(REQUEST_WORD) as RequestWordKey[]) {
      expect(requestWord(key, ko)).toBe(requestWord(key));
    }

    const phaseCases: ServerRunFacts[] = [
      facts({ phase: "queued", queuePosition: 2 }),
      facts({ phase: "queued" }),
      facts({ phase: "claimed", leaseState: "live" }),
      facts({ phase: "running" }),
      facts({ phase: "awaiting_approval" }),
      facts({ phase: "paused" }),
      facts({ phase: "succeeded" }),
      facts({ phase: "failed" }),
      facts({ phase: "cancelled" }),
      facts({ phase: "timed_out" }),
      facts({ phase: "timed_out", endReason: "lease_abandoned" }),
      facts({ phase: "failed", endReason: "approval_rejected" }),
      facts({ phase: "timed_out", endReason: "approval_expired" }),
    ];
    for (const f of phaseCases) {
      expect(runPhaseLabel(f, ko)).toBe(runPhaseLabel(f));
    }
    const staleQueued = facts({ phase: "queued", queuedAtMs: NOW - 10 * 60_000 });
    expect(runStateWord(staleQueued, NOW, undefined, ko)).toBe(runStateWord(staleQueued, NOW));

    const koNames = () => ({ name: "김인턴" });
    const turnsCases: AgentWorkingSignal[][] = [
      [signal({ state: "working" })],
      [signal({ state: "awaiting_approval" })],
      [signal({ state: "queued", server: facts({ phase: "queued", queuePosition: 3 }) })],
      [signal({ state: "queued", server: facts({ phase: "claimed", leaseState: "live" }) })],
      [signal({ state: "working" }), signal({ memberId: "agent-2", state: "awaiting_approval" })],
    ];
    for (const turns of turnsCases) {
      expect(agentTurnBadgeCopy(turns, koNames, ko)).toEqual(agentTurnBadgeCopy(turns, koNames));
      expect(turnSummary(turns, koNames, ko)).toBe(turnSummary(turns, koNames));
    }

    expect(turnHubSentence("달무리봇", "working", undefined, ko)).toBe(turnHubSentence("달무리봇", "working"));
    expect(turnHubSentence("달무리봇", "awaiting_approval", undefined, ko)).toBe(turnHubSentence("달무리봇", "awaiting_approval"));
    expect(turnHubSentence("달무리봇", "queued", facts({ phase: "claimed" }), ko)).toBe(
      turnHubSentence("달무리봇", "queued", facts({ phase: "claimed" }))
    );
    expect(turnHubSentence("달무리봇", "queued", facts({ phase: "queued" }), ko)).toBe(
      turnHubSentence("달무리봇", "queued", facts({ phase: "queued" }))
    );

    const statuses: AgentRunStatus[] = [
      "queued", "running", "awaiting_approval", "paused",
      "succeeded", "failed", "cancelled", "timed_out",
    ];
    for (const st of statuses) {
      expect(runStatusLabel(st, ko)).toBe(runStatusLabel(st));
    }

    const activeAgent = { id: "a1", displayName: "달무리봇", handle: "bot", kind: "agent", role: "member", status: "active" } as RosterMember;
    expect(lifecycleLabel(activeAgent, null, false, false, ko)).toBe(lifecycleLabel(activeAgent, null, false, false));
    expect(lifecycleLabel({ ...activeAgent, status: "suspended" }, null, false, false, ko)).toBe(
      lifecycleLabel({ ...activeAgent, status: "suspended" }, null, false, false)
    );
    expect(lifecycleLabel({ ...activeAgent, paused: true }, null, false, false, ko)).toBe(
      lifecycleLabel({ ...activeAgent, paused: true }, null, false, false)
    );
    expect(lifecycleLabel(activeAgent, null, true, false, ko)).toBe(lifecycleLabel(activeAgent, null, true, false));
    expect(lifecycleLabel(activeAgent, null, false, true, ko)).toBe(lifecycleLabel(activeAgent, null, false, true));

    expect(oauthRequestExpiry(1000, 2000, ko)).toEqual(oauthRequestExpiry(1000, 2000));
    expect(oauthRequestExpiry(30_000, 0, ko)).toEqual(oauthRequestExpiry(30_000, 0));
    expect(oauthRequestExpiry(9 * 60_000, 0, ko)).toEqual(oauthRequestExpiry(9 * 60_000, 0));
  });
});

describe("영어 사전 전달 (#6524): 코어 상태 낱말·만료 문장에 한글 0자", () => {
  it("모든 상태 낱말과 만료 문장이 영어로 나오고 한글이 없다", () => {
    for (const key of Object.keys(REQUEST_WORD) as RequestWordKey[]) {
      expect(requestWord(key, en)).not.toMatch(/[가-힣]/);
    }
    const statuses: AgentRunStatus[] = [
      "queued", "running", "awaiting_approval", "paused",
      "succeeded", "failed", "cancelled", "timed_out",
    ];
    for (const st of statuses) {
      expect(runStatusLabel(st, en)).not.toMatch(/[가-힣]/);
    }
    const badge = agentTurnBadgeCopy(
      [signal({ state: "awaiting_approval" }), signal({ memberId: "agent-2", state: "working" })],
      nameFor,
      en
    );
    expect(badge?.text).toBe("Approval needed");
    expect(badge?.label).toBe("Atlas is waiting for approval. 1 agent is working.");
    expect(badge?.label).not.toMatch(/[가-힣]/);

    expect(turnHubSentence("Atlas", "working", undefined, en)).toBe("Agent Atlas is working.");
    expect(turnHubSentence("Atlas", "queued", facts({ phase: "claimed" }), en)).not.toMatch(/[가-힣]/);

    expect(oauthRequestExpiry(1000, 2000, en)).toEqual({ expired: true, label: "Expired" });
    expect(oauthRequestExpiry(30_000, 0, en)).toEqual({ expired: false, label: "Expires in under a minute" });
    expect(oauthRequestExpiry(9 * 60_000, 0, en)).toEqual({ expired: false, label: "Expires in about 9 minutes" });
    expect(oauthRequestExpiry(60_000, 0, en)).toEqual({ expired: false, label: "Expires in about 1 minute" });
  });
});

describe("영어 로케일에서 상태 낱말 함수를 부르는 호출처는 한글 0자 (#6524 r1)", () => {
  const NO_HANGUL = /[가-힣]/;
  const PHASES = [
    "queued", "claimed", "running", "awaiting_approval", "paused",
    "succeeded", "failed", "timed_out", "cancelled",
  ] as const;
  const agent = { id: "a1", kind: "agent", status: "active", displayName: "Atlas", handle: "atlas" } as unknown as RosterMember;

  for (const { code, catalog } of LOCALES) {
    if (code === "ko-KR") continue;
    it(`${code}: 화면 호출처가 부르는 모든 낱말 함수에 사전을 넘기면 한글이 없다`, () => {
      const fm = createMessageCopy({ messageLocale: code, catalog });
      const out: string[] = [];
      for (const phase of PHASES) {
        const f = facts({ phase, queuePosition: 1 });
        out.push(runPhaseLabel(f, fm), runStateWord(f, NOW, undefined, fm), runStateWord(f, NOW + 60 * 60_000, undefined, fm));
        const wait = queuedWaitCopy(fm, { facts: f, nowMs: NOW });
        if (wait) out.push(wait.word);
        out.push(workLogStateLabel({} as never, "live", f, NOW, fm));
      }
      out.push(workPhaseLabel({ terminal: false, runStatus: "awaiting_approval", phase: "queued" } as never, fm));
      out.push(workLogStateLabel({ state: "awaiting_approval" } as never, "live", null, undefined, fm));
      out.push(
        lifecycleLabel(agent, null, false, false, fm),
        lifecycleLabel({ ...agent, paused: true }, null, false, false, fm),
        agentStateLabel(agent, { kind: "unread" }, fm),
        agentStateLabel(agent, { kind: "forbidden" }, fm),
        agentStateLabel(agent, { kind: "pending" }, fm),
        agentStateLabel({ ...agent, status: "suspended" } as RosterMember, { kind: "unread" }, fm),
        fm("directory.hubDetail.status"),
        fm("directory.hubDetail.started"),
        fm("directory.hubDetail.model")
      );
      const rail = activityRail(
        [signal({ state: "awaiting_approval" }), signal({ memberId: "agent-2", state: "queued", server: facts({ phase: "claimed" }) })],
        nameFor,
        NOW,
        { formatMessage: fm }
      );
      expect(rail?.label).toBeDefined();
      out.push(rail?.label ?? "");
      expect(out.filter((s) => NO_HANGUL.test(s)), code).toEqual([]);
    });
  }
});
