import { describe, expect, it } from "vitest";
import { createMessageCopy } from "../../testkit/i18n";
import { catalog as enUSMessages } from "../../i18n/generated/en-US";
import { catalog as es419Messages } from "../../i18n/generated/es-419";
import { catalog as frFRMessages } from "../../i18n/generated/fr-FR";
import { catalog as jaJPMessages } from "../../i18n/generated/ja-JP";
import { catalog as koKRMessages } from "../../i18n/generated/ko-KR";
import { catalog as zhHansMessages } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantMessages } from "../../i18n/generated/zh-Hant";
import type { AgentRunProgress, AgentRunStatus, RosterMember } from "../../lib/api";
import { oauthRequestExpiry } from "../hostedAgents/oauthConsent";
import { adeItemsFromTurns } from "../work/adeControl";
import { activityRail, RAIL_WORD, railWord, type RailPhase } from "./activityRail";
import { agentStateLabel } from "./agentOps";
import { channelAgentNow } from "./channelAgentNow";
import { lifecycleLabel, runStatusLabel } from "./hubModel";
import { livenessView } from "./liveness";
import { REQUEST_WORD, requestWord, runPhaseLabel, type RequestWordKey } from "./runPhase";
import { queuedWaitCopy, runStateWord, UNCOLLECTED_WORD, uncollectedWord } from "./runWaiting";
import { TRIGGER_CHIP_FACES, triggerChip, triggerChipFaces } from "./triggerChip";
import { workLogStateLabel, workPhaseLabel } from "./workLog";
import {
  activitySuffix,
  agentTurnBadgeCopy,
  TURN_STALE_SENTENCE,
  turnHubSentence,
  turnStaleSentence,
  turnSummary,
  turnWord,
  UNKNOWN_AGENT_NAME,
  unknownAgentName,
} from "./turnCopy";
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

    // #7317: 영어 같은 상태 두 낱말(Running/Working, Completed/Done)을 하나로 통일
    expect(en("sidebar.now.working")).toBe("Working");
    expect(en("timeline.memberPanel.phaseWorking")).toBe("Working");
    expect(en("timeline.requestWord.executing")).toBe("Working");
    expect(en("inbox.feedOutcome.executing")).toBe("Working");
    expect(en("workItems.run.running")).toBe("Working");
    expect(en("timeline.workLog.inProgress")).toBe("Working");
    expect(requestWord("executing", en)).toBe("Working");
    expect(runStatusLabel("running", en)).toBe("Working");

    expect(en("timeline.requestWord.done")).toBe("Done");
    expect(en("inbox.feedOutcome.done")).toBe("Done");
    expect(en("timeline.runPhase.succeeded")).toBe("Done");
    expect(en("timeline.agentCard.turnDone")).toBe("Done");
    expect(en("inbox.feedRun.outcomeSucceeded")).toBe("Done");
    expect(en("timeline.completion.outcomeClean")).toBe("Done");
    expect(runPhaseLabel(facts({ phase: "succeeded" }), en)).toBe("Done");
    expect(runStatusLabel("succeeded", en)).toBe("Done");
  });
});

describe("한국어 바이트째 일치 (#6524 · #7317): 사전 전달(ko-KR) = 옮기기 전 고정 문구", () => {
  it("requestWord · runPhaseLabel · runStateWord · turnWord · turnSummary · turnHubSentence · runStatusLabel · lifecycleLabel · oauthRequestExpiry", () => {
    for (const key of Object.keys(REQUEST_WORD) as RequestWordKey[]) {
      expect(requestWord(key, ko)).toBe(REQUEST_WORD[key]);
    }

    const phaseCases: [ServerRunFacts, string][] = [
      [facts({ phase: "queued", queuePosition: 2 }), "대기 2번째"],
      [facts({ phase: "queued" }), "대기 중"],
      [facts({ phase: "claimed", leaseState: "live" }), "가져감"],
      [facts({ phase: "running" }), "작업 중"],
      [facts({ phase: "awaiting_approval" }), "승인 필요"],
      [facts({ phase: "paused" }), "일시 정지"],
      [facts({ phase: "succeeded" }), "완료"],
      [facts({ phase: "failed" }), "실패"],
      [facts({ phase: "cancelled" }), "취소됨"],
      [facts({ phase: "timed_out" }), "시간 초과"],
      [facts({ phase: "timed_out", endReason: "lease_abandoned" }), "신호 소실"],
      [facts({ phase: "failed", endReason: "approval_rejected" }), "거부"],
      [facts({ phase: "timed_out", endReason: "approval_expired" }), "만료"],
    ];
    for (const [f, expected] of phaseCases) {
      expect(runPhaseLabel(f, ko)).toBe(expected);
    }
    const staleQueued = facts({ phase: "queued", queuedAtMs: NOW - 10 * 60_000 });
    expect(runStateWord(staleQueued, NOW, undefined, ko)).toBe(UNCOLLECTED_WORD);

    const koNames = () => ({ name: "김인턴" });
    expect(agentTurnBadgeCopy([signal({ state: "working" })], koNames, ko)).toEqual({
      text: "작업 중",
      label: "김인턴이 작업 중입니다.",
      state: "working",
    });
    expect(agentTurnBadgeCopy([signal({ state: "awaiting_approval" })], koNames, ko)).toEqual({
      text: "승인 필요",
      label: "김인턴이 승인을 기다립니다.",
      state: "awaiting_approval",
    });
    expect(
      agentTurnBadgeCopy([signal({ state: "queued", server: facts({ phase: "queued", queuePosition: 3 }) })], koNames, ko)?.text
    ).toBe("대기 3번째");
    expect(
      agentTurnBadgeCopy([signal({ state: "queued", server: facts({ phase: "claimed", leaseState: "live" }) })], koNames, ko)?.text
    ).toBe("가져감");
    expect(
      turnSummary(
        [signal({ state: "working" }), signal({ memberId: "agent-2", state: "awaiting_approval" })],
        koNames,
        ko
      )
    ).toBe("김인턴이 승인을 기다립니다. 에이전트 1명이 작업 중입니다.");

    expect(turnHubSentence("달무리봇", "working", undefined, ko)).toBe("달무리봇 에이전트가 작업 중이에요.");
    expect(turnHubSentence("달무리봇", "awaiting_approval", undefined, ko)).toBe("달무리봇 에이전트가 승인을 기다려요.");
    expect(turnHubSentence("달무리봇", "queued", facts({ phase: "claimed" }), ko)).toBe(
      "달무리봇 에이전트가 일을 가져갔어요. 아직 보고는 없어요."
    );
    expect(turnHubSentence("달무리봇", "queued", facts({ phase: "queued" }), ko)).toBe(
      "달무리봇 에이전트가 일을 아직 가져가지 않았어요."
    );

    const statusExpected: Record<AgentRunStatus, string> = {
      queued: "대기 중",
      running: "실행 중",
      awaiting_approval: "승인 필요",
      paused: "일시정지",
      succeeded: "완료",
      failed: "실패",
      cancelled: "취소됨",
      timed_out: "시간 초과",
    };
    for (const [st, expected] of Object.entries(statusExpected) as [AgentRunStatus, string][]) {
      expect(runStatusLabel(st, ko)).toBe(expected);
    }

    const activeAgent = { id: "a1", displayName: "달무리봇", handle: "bot", kind: "agent", role: "member", status: "active" } as RosterMember;
    expect(lifecycleLabel(activeAgent, null, false, false, ko)).toBe("활성");
    expect(lifecycleLabel({ ...activeAgent, status: "suspended" }, null, false, false, ko)).toBe("사용 중지");
    expect(lifecycleLabel({ ...activeAgent, paused: true }, null, false, false, ko)).toBe("일시정지");
    expect(lifecycleLabel(activeAgent, null, true, false, ko)).toBe("상태 확인 중");
    expect(lifecycleLabel(activeAgent, null, false, true, ko)).toBe("상태 확인 실패");

    expect(oauthRequestExpiry(1000, 2000, ko)).toEqual({ expired: true, label: "만료됨" });
    expect(oauthRequestExpiry(30_000, 0, ko)).toEqual({ expired: false, label: "1분 안에 만료" });
    expect(oauthRequestExpiry(9 * 60_000, 0, ko)).toEqual({ expired: false, label: "약 9분 뒤 만료" });
  });

  it("#7317 새 자리(activitySuffix · RAIL_WORD · triggerChip · adeControl · workLog · TURN_STALE_SENTENCE · UNKNOWN_AGENT_NAME)가 기존 한국어와 바이트째 같다", () => {
    expect(turnStaleSentence(ko)).toBe(TURN_STALE_SENTENCE);
    expect(unknownAgentName(ko)).toBe(UNKNOWN_AGENT_NAME);

    for (const phase of Object.keys(RAIL_WORD) as RailPhase[]) {
      expect(railWord(phase, ko)).toBe(RAIL_WORD[phase]);
    }
    expect(triggerChipFaces(ko)).toEqual(TRIGGER_CHIP_FACES);

    expect(activitySuffix({ key: "k", memberId: "a", name: { name: "김인턴" }, state: "awaiting_approval" }, ko)).toBe("이 승인을 기다립니다");
    expect(activitySuffix({ key: "k", memberId: "a", name: { name: "김인턴" }, state: "working" }, ko)).toBe("이 답하는 중");
    expect(activitySuffix({ key: "k", memberId: "a", name: { name: "허미" }, state: "working" }, ko)).toBe("가 답하는 중");
    expect(activitySuffix({ key: "k", memberId: "a", name: { name: "김인턴" }, state: "queued" }, ko)).toBe("이 대기 중");
    expect(
      activitySuffix(
        { key: "k", memberId: "a", name: { name: "김인턴" }, state: "queued", server: facts({ phase: "queued", queuePosition: 2 }) },
        ko
      )
    ).toBe(": 대기 2번째");
    expect(
      activitySuffix(
        { key: "k", memberId: "a", name: { name: "김인턴" }, state: "queued", server: facts({ phase: "queued", queuedAtMs: NOW - 10 * 60_000 }) },
        ko,
        NOW
      )
    ).toBe(": 아직 받지 않았어요");

    const baseRun = {
      id: "r1",
      channelId: "ch1",
      agentMemberId: "a1",
      status: "failed",
      phase: "failed",
      leaseState: "none",
      stepCount: 0,
      ahead: [],
      createdAtMs: NOW - 10 * 60_000,
      updatedAtMs: NOW,
    } as unknown as AgentRunProgress;
    const koWho = (id: string) => ({ name: id === "a1" ? "달무리봇" : "구름봇" });
    expect(triggerChip([baseRun], koWho, NOW, { formatMessage: ko })?.label).toBe("달무리봇 에이전트의 실행이 실패했어요.");
    expect(triggerChip([baseRun, { ...baseRun, id: "r2", agentMemberId: "a2" }], koWho, NOW, { formatMessage: ko })?.label).toBe(
      "달무리봇 외 1명 에이전트의 실행이 실패했어요."
    );
    expect(triggerChip([{ ...baseRun, phase: "timed_out", status: "timed_out" }], koWho, NOW, { formatMessage: ko })?.label).toBe(
      "달무리봇 에이전트의 실행이 시간 초과로 끝났어요."
    );
    expect(triggerChip([{ ...baseRun, phase: "queued", status: "queued" }], koWho, NOW, { formatMessage: ko })?.label).toBe(
      "달무리봇 에이전트가 요청을 가져가지 않았어요."
    );
    expect(triggerChip([{ ...baseRun, phase: "cancelled", status: "cancelled", endReason: "approval_rejected" }], koWho, NOW, { formatMessage: ko })?.label).toBe(
      "달무리봇 에이전트의 요청이 거부됐어요."
    );
    expect(triggerChip([{ ...baseRun, phase: "timed_out", status: "timed_out", endReason: "approval_expired" }], koWho, NOW, { formatMessage: ko })?.label).toBe(
      "달무리봇 에이전트의 요청이 만료됐어요."
    );

    const ade = adeItemsFromTurns(
      [
        signal({ memberId: "a1", state: "queued", server: facts({ phase: "claimed" }) }),
        signal({ memberId: "a2", state: "queued" }),
        signal({ memberId: "a3", state: "working" }),
        signal({ memberId: "a4", state: "awaiting_approval" }),
      ],
      () => ({ name: "" }),
      ko
    );
    expect(ade.map((i) => [i.title, i.detail])).toEqual([
      ["에이전트", "가져감"],
      ["에이전트", "대기 중"],
      ["에이전트", "작업 중"],
      ["에이전트", "승인 필요"],
    ]);

    expect(workLogStateLabel({ state: "working", closed: { runStatus: "succeeded", phase: "done" } } as never, "closed", null, undefined, ko)).toBe("완료");
    expect(workLogStateLabel({ state: "working", closed: { runStatus: "failed", phase: "error" } } as never, "closed", null, undefined, ko)).toBe("실패");
    expect(workLogStateLabel({ state: "working", closed: { runStatus: "cancelled", phase: "done" } } as never, "closed", null, undefined, ko)).toBe("취소됨");
    expect(workLogStateLabel({ state: "working", closed: { runStatus: "timed_out", phase: "done" } } as never, "closed", null, undefined, ko)).toBe("시간 초과");
    expect(workLogStateLabel({ state: "working", closed: { runStatus: "running", phase: "done" } } as never, "closed", null, undefined, ko)).toBe("종료");
    expect(workLogStateLabel({ state: "working" } as never, "quiet", null, undefined, ko)).toBe("조용함");
    expect(workLogStateLabel({ state: "working" } as never, "live", null, undefined, ko)).toBe("작업 중");

    expect(workPhaseLabel({ terminal: true, runStatus: "succeeded", phase: "done" } as never, ko)).toBe("완료");
    expect(workPhaseLabel({ terminal: true, runStatus: "failed", phase: "error" } as never, ko)).toBe("실패");
    expect(workPhaseLabel({ terminal: true, runStatus: "cancelled", phase: "done" } as never, ko)).toBe("취소됨");
    expect(workPhaseLabel({ terminal: true, runStatus: "timed_out", phase: "done" } as never, ko)).toBe("시간 초과");
    expect(workPhaseLabel({ terminal: true, runStatus: "running", phase: "done" } as never, ko)).toBe("종료");
    expect(workPhaseLabel({ terminal: false, runStatus: "paused", phase: "thinking" } as never, ko)).toBe("멈춤");
    expect(workPhaseLabel({ terminal: false, runStatus: "queued", phase: "queued" } as never, ko)).toBe("대기 중");
    expect(workPhaseLabel({ terminal: false, runStatus: "running", phase: "thinking" } as never, ko)).toBe("생각 중");
    expect(workPhaseLabel({ terminal: false, runStatus: "running", phase: "streaming" } as never, ko)).toBe("답을 쓰는 중");
    expect(workPhaseLabel({ terminal: false, runStatus: "running", phase: "tool_call" } as never, ko)).toBe("진행 중");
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
      out.push(rail?.label ?? "", rail?.text ?? "", ...(rail?.agents.map((a) => a.word) ?? []));

      // #7317 새 자리: activitySuffix · RAIL_WORD · channelAgentNow · triggerChip · adeControl · workLog · TURN_STALE_SENTENCE · UNKNOWN_AGENT_NAME
      out.push(turnStaleSentence(fm), unknownAgentName(fm));
      for (const p of Object.keys(RAIL_WORD) as RailPhase[]) {
        out.push(railWord(p, fm));
      }
      for (const face of triggerChipFaces(fm)) {
        out.push(face.word);
      }
      out.push(
        activitySuffix({ key: "k", memberId: "a", name: { name: "Atlas" }, state: "awaiting_approval" }, fm),
        activitySuffix({ key: "k", memberId: "a", name: { name: "Atlas" }, state: "working" }, fm),
        activitySuffix({ key: "k", memberId: "a", name: { name: "Atlas" }, state: "queued" }, fm),
        activitySuffix({ key: "k", memberId: "a", name: { name: "Atlas" }, state: "queued", server: facts({ phase: "queued", queuePosition: 2 }) }, fm),
        activitySuffix({ key: "k", memberId: "a", name: { name: "Atlas" }, state: "queued", server: facts({ phase: "queued", queuedAtMs: NOW - 10 * 60_000 }) }, fm, NOW)
      );
      const baseRun = {
        id: "r1",
        channelId: "chan-1",
        agentMemberId: "a1",
        status: "running",
        phase: "running",
        leaseState: "live",
        stepCount: 0,
        ahead: [],
        createdAtMs: NOW - 10 * 60_000,
        updatedAtMs: NOW,
      } as unknown as AgentRunProgress;
      const chipRuns: Partial<AgentRunProgress>[] = [
        { phase: "queued", status: "queued", createdAtMs: NOW - 1_000 },
        { phase: "claimed", status: "queued" },
        { phase: "running", status: "running" },
        { phase: "awaiting_approval", status: "awaiting_approval" },
        { phase: "paused", status: "paused" },
        { phase: "queued", status: "queued", createdAtMs: NOW - 10 * 60_000 },
        { phase: "timed_out", status: "timed_out" },
        { phase: "timed_out", status: "timed_out", endReason: "lease_abandoned" },
        { phase: "failed", status: "failed" },
        { phase: "cancelled", status: "cancelled", endReason: "approval_rejected" },
        { phase: "timed_out", status: "timed_out", endReason: "approval_expired" },
      ];
      for (const patch of chipRuns) {
        const chip = triggerChip([{ ...baseRun, ...patch }], nameFor, NOW, { formatMessage: fm });
        if (chip) out.push(chip.word, chip.label);
      }
      const multiChip = triggerChip(
        [{ ...baseRun, phase: "failed", status: "failed" }, { ...baseRun, id: "r2", agentMemberId: "a2", phase: "failed", status: "failed" }],
        (id) => ({ name: id === "a1" ? "Atlas" : "Nova" }),
        NOW,
        { formatMessage: fm }
      );
      if (multiChip) out.push(multiChip.word, multiChip.label);

      const nowMap = channelAgentNow([{ ...baseRun, phase: "running" }], "chan-1", NOW, { formatMessage: fm });
      for (const row of nowMap.values()) out.push(row.word);

      for (const item of adeItemsFromTurns(
        [
          signal({ state: "queued", server: facts({ phase: "claimed" }) }),
          signal({ memberId: "a2", state: "queued" }),
          signal({ memberId: "a3", state: "working" }),
          signal({ memberId: "a4", state: "awaiting_approval" }),
        ],
        () => ({ name: "" }),
        fm
      )) {
        out.push(item.title, item.detail ?? "");
      }

      for (const runStatus of ["succeeded", "failed", "cancelled", "timed_out", "running"] as const) {
        out.push(
          workLogStateLabel({ state: "working", closed: { runStatus, phase: runStatus === "failed" ? "error" : "done" } } as never, "closed", null, undefined, fm),
          workPhaseLabel({ terminal: true, runStatus, phase: runStatus === "failed" ? "error" : "done" } as never, fm)
        );
      }
      out.push(
        workLogStateLabel({ state: "working" } as never, "quiet", null, undefined, fm),
        workLogStateLabel({ state: "working" } as never, "live", null, undefined, fm),
        workPhaseLabel({ terminal: false, runStatus: "paused", phase: "thinking" } as never, fm),
        workPhaseLabel({ terminal: false, runStatus: "queued", phase: "queued" } as never, fm),
        workPhaseLabel({ terminal: false, runStatus: "running", phase: "thinking" } as never, fm),
        workPhaseLabel({ terminal: false, runStatus: "running", phase: "streaming" } as never, fm),
        workPhaseLabel({ terminal: false, runStatus: "running", phase: "tool_call" } as never, fm)
      );

      expect(out.filter((s) => NO_HANGUL.test(s)), code).toEqual([]);
    });
  }
});
