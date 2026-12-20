import { describe, expect, it } from "vitest";
import { judgeAiMemoryStatus } from "@momo/core/features/ai/aiHubMemoryModel";
import type { LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { judgeAiHubAttention, type AiHubAttentionRow } from "./aiHubAttentionModel";

// 「챙길 것」 판정(시안 10 H2, #6742). 기억 판정과 이 기기의 내 도구 감지만으로 줄 목록이 정해진다.

function notice(over: { enabled?: boolean; paused?: boolean; configured: boolean }): Pick<
  MemoryNotice,
  "enabled" | "paused" | "summary"
> {
  return {
    enabled: over.enabled ?? true,
    paused: over.paused ?? false,
    summary: over.configured
      ? { configured: true, provider: { name: "OpenAI", host: "api.openai.com" }, modelId: "gpt-5.4-mini" }
      : { configured: false },
  };
}

const probes = (codexAuth: LocalHarnessProbe["auth"]): LocalHarnessProbe[] => [
  { id: "claude", installed: false, auth: "unknown" },
  { id: "codex", installed: true, auth: codexAuth },
];

const SUMMARY_OPERATOR: AiHubAttentionRow = { kind: "summaryUnset", action: "pickAi" };
const CODEX_EXPIRED: AiHubAttentionRow = { kind: "toolLoginExpired", tool: "codex" };

describe("judgeAiHubAttention — 「챙길 것」 줄 판정", () => {
  it.each([
    // [요약 설정, 도구 로그인, 줄 목록]
    [true, "logged_in", []],
    [true, "needs_login", [CODEX_EXPIRED]],
    [true, "unknown", []],
    [false, "logged_in", [SUMMARY_OPERATOR]],
    [false, "needs_login", [SUMMARY_OPERATOR, CODEX_EXPIRED]],
    [false, "unknown", [SUMMARY_OPERATOR]],
  ] as const)("여섯 조합: 요약 설정 %s × 도구 %s → 표의 줄 목록", (configured, auth, expected) => {
    const rows = judgeAiHubAttention({
      memory: judgeAiMemoryStatus(notice({ configured })),
      isOperator: true,
      tools: { kind: "desktop", probes: probes(auth) },
    });
    expect(rows).toEqual(expected);
  });

  it("운영자가 아니면 요약 줄은 서되 행동은 없다(글만)", () => {
    const rows = judgeAiHubAttention({
      memory: judgeAiMemoryStatus(notice({ configured: false })),
      isOperator: false,
      tools: { kind: "web" },
    });
    expect(rows).toEqual([{ kind: "summaryUnset", action: null }]);
  });

  it("브라우저(web) · 감지 전(null) · 설치 안 됨은 로그인 줄을 세우지 않는다", () => {
    const memory = judgeAiMemoryStatus(notice({ configured: true }));
    expect(judgeAiHubAttention({ memory, isOperator: true, tools: { kind: "web" } })).toEqual([]);
    expect(judgeAiHubAttention({ memory, isOperator: true, tools: { kind: "desktop", probes: null } })).toEqual([]);
    expect(
      judgeAiHubAttention({
        memory,
        isOperator: true,
        tools: { kind: "desktop", probes: [{ id: "codex", installed: false, auth: "needs_login" }] },
      })
    ).toEqual([]);
  });

  it("두 도구가 모두 풀리면 도구마다 한 줄", () => {
    const rows = judgeAiHubAttention({
      memory: null,
      isOperator: true,
      tools: {
        kind: "desktop",
        probes: [
          { id: "claude", installed: true, auth: "needs_login" },
          { id: "codex", installed: true, auth: "needs_login" },
        ],
      },
    });
    expect(rows).toEqual([
      { kind: "toolLoginExpired", tool: "claude" },
      { kind: "toolLoginExpired", tool: "codex" },
    ]);
  });

  it("팀 기억을 못 읽었으면(null) 요약 줄은 서지 않는다", () => {
    expect(judgeAiHubAttention({ memory: null, isOperator: true, tools: { kind: "web" } })).toEqual([]);
  });

  it.each([
    [{ enabled: true, paused: false, configured: false }, true],
    [{ enabled: true, paused: false, configured: true }, false],
    [{ enabled: true, paused: true, configured: false }, false],
    [{ enabled: true, paused: true, configured: true }, false],
    [{ enabled: false, paused: false, configured: false }, false],
    [{ enabled: false, paused: false, configured: true }, false],
  ] as const)("요약 줄은 「기억」 탭의 점 · 기억 화면 머리의 칩과 같은 판정이다 (%o → %s)", (over, expected) => {
    const verdict = judgeAiMemoryStatus(notice(over));
    const hasRow = judgeAiHubAttention({ memory: verdict, isOperator: true, tools: { kind: "web" } }).some(
      (row) => row.kind === "summaryUnset"
    );
    expect(hasRow).toBe(expected);
    expect(verdict.showTabDot).toBe(expected);
    expect(verdict.chips.some((chip) => chip.kind === "summaryPaused")).toBe(expected);
  });
});
