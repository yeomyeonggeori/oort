import { describe, expect, it } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import type { RosterMember } from "@momo/core/lib/api";
import { koreanFormatMessage } from "@/testing/koLocale";
import {
  READ_ABSENT,
  READ_LOADING,
  accountsCard,
  activeAgentsList,
  agentsCard,
  externalAgentCount,
  externalCard,
  loginNudge,
  memoryCard,
  teamKeysCard,
} from "./aiHubOverviewModel";

const englishFormatMessage = createLocaleService(
  resolveLocaleContext("en-US", { languages: ["en-US"] })
).formatMessage;

const texts = (card: { chips: { text: string }[] }) => card.chips.map((chip) => chip.text);

function agent(id: string, extra: Partial<RosterMember> = {}): RosterMember {
  return { id, kind: "agent", status: "active", displayName: id, handle: id, ...extra } as unknown as RosterMember;
}
function conn(agentMemberId: string, extra: Partial<HostedAgentConnection> = {}): HostedAgentConnection {
  return { id: `c-${agentMemberId}`, agentMemberId, ...extra } as unknown as HostedAgentConnection;
}

describe("내 AI 계정 카드", () => {
  it("웹에서는 상태 칩을 지어내지 않는다", () => {
    expect(texts(accountsCard({ kind: "web" }, koreanFormatMessage))).toEqual([]);
    expect(loginNudge({ kind: "web" })).toBe(false);
  });

  it("데스크탑은 감지 결과를 그대로 말한다", () => {
    const input = {
      kind: "desktop" as const,
      probes: [
        { id: "claude" as const, installed: true, auth: "logged_in" as const },
        { id: "codex" as const, installed: true, auth: "needs_login" as const },
      ],
    };
    expect(texts(accountsCard(input, koreanFormatMessage))).toEqual(["Claude Code 연결됨", "Codex CLI 다시 인증"]);
    expect(loginNudge(input)).toBe(true);
  });

  it("미설치와 모름은 로그인 필요로 읽지 않고, 개요에서는 말하지 않는다 (#6519 · #8108)", () => {
    const input = {
      kind: "desktop" as const,
      probes: [
        { id: "claude" as const, installed: false, auth: "unknown" as const },
        { id: "codex" as const, installed: true, auth: "unknown" as const },
      ],
    };
    expect(texts(accountsCard(input, koreanFormatMessage))).toEqual([]);
    expect(loginNudge(input)).toBe(false);
  });

  it("영어 화면에서는 내 도구 카드 제목 · 설명 · 상태 칩에 한글이 없다 (#6519)", () => {
    const mixed = accountsCard(
      {
        kind: "desktop",
        probes: [
          { id: "claude", installed: true, auth: "logged_in" },
          { id: "codex", installed: true, auth: "needs_login" },
        ],
      },
      englishFormatMessage
    );
    expect(mixed.title).toBe("My tools");
    expect(mixed.meaning).not.toMatch(/[가-힣]/);
    expect(texts(mixed)).toEqual(["Claude Code Connected", "Codex CLI Sign in again"]);
  });

  it("감지 전에는 「확인하는 중」 칩을 세우지 않는다 (#8108)", () => {
    expect(texts(accountsCard({ kind: "desktop", probes: null }, koreanFormatMessage))).toEqual([]);
  });
});

describe("팀 AI 키 카드", () => {
  it("권한이 없으면 숫자나 상태 대신 운영자 권한 표시를 세운다", () => {
    const card = teamKeysCard({ state: "denied" }, koreanFormatMessage);
    expect(card.chips).toEqual([]);
    expect(card.permission).toBe("operator");
    expect(card.note).toContain("서버 운영자만 팀 API 키 설정을 보고 바꿀 수 있어요");
  });
  it("연결됨과 없음", () => {
    expect(texts(teamKeysCard({ state: "ok", value: { configured: true, format: "anthropic" } }, koreanFormatMessage))).toEqual(["Anthropic 연결됨"]);
    expect(texts(teamKeysCard({ state: "ok", value: { configured: true, format: null } }, koreanFormatMessage))).toEqual(["연결됨"]);
    expect(texts(teamKeysCard({ state: "ok", value: { configured: false, format: null } }, koreanFormatMessage))).toEqual([]);
  });
  it("못 읽으면 없다고 하지 않고 못 읽었다고 한다", () => {
    expect(texts(teamKeysCard({ state: "error" }, koreanFormatMessage))).toEqual(["읽지 못했어요"]);
    expect(texts(teamKeysCard(READ_LOADING, koreanFormatMessage))).toEqual([]);
  });
  it("영어 화면에서는 팀 AI 키 카드의 모든 상태 칩에 한글이 없다", () => {
    expect(texts(teamKeysCard({ state: "error" }, englishFormatMessage))).toEqual(["Could not load"]);
    expect(
      texts(teamKeysCard({ state: "ok", value: { configured: true, format: "anthropic" } }, englishFormatMessage))
    ).toEqual(["Anthropic Connected"]);
  });
});

describe("에이전트 카드", () => {
  const roster = { state: "ok" as const, value: [agent("a"), agent("b"), agent("c")] };

  it("인원 수와 부를 수 있는 사람 수를 칩으로 세지 않는다: 이름 미리보기만 선다 (#8108)", () => {
    for (const connections of [
      { state: "ok" as const, value: [conn("a", { invocationScope: "owner_only", subscriptionHarness: "claude_code" })] },
      { state: "denied" as const },
      READ_LOADING,
    ]) {
      const card = agentsCard({ roster, connections }, koreanFormatMessage);
      expect(card.chips).toEqual([]);
      expect(card.agentPreviews?.map((item) => item.member.id)).toHaveLength(3);
    }
  });

  it("명부를 못 읽으면 못 읽었다고 한다", () => {
    const card = agentsCard({ roster: { state: "error" }, connections: READ_LOADING }, koreanFormatMessage);
    expect(texts(card)).toEqual(["읽지 못했어요"]);
    const enCard = agentsCard({ roster: { state: "error" }, connections: READ_LOADING }, englishFormatMessage);
    expect(texts(enCard)).toEqual(["Could not load"]);
  });
});

describe("활동 중인 에이전트 줄 (머리 카드 공용, #8108)", () => {
  it("일시정지 · 사용 중지한 에이전트와 제외 대상(Hermes)은 빠진다", () => {
    const agents = [
      agent("hermes"),
      agent("helper-a"),
      agent("resting", { paused: true }),
      agent("stopped", { status: "suspended" }),
    ];
    expect(activeAgentsList(agents).map((member) => member.id)).toEqual(["hermes", "helper-a"]);
    expect(activeAgentsList(agents, "HERMES").map((member) => member.id)).toEqual(["helper-a"]);
  });
});

describe("외부 연결 카드", () => {
  const ok = (n: number) => ({ state: "ok" as const, value: n });

  it("읽은 개수는 싣지 않는다: 「들어오는 웹훅 0」 같은 칩이 없다 (#8108)", () => {
    const card = externalCard({ apps: ok(2), incoming: ok(0), outgoing: ok(2), externalAgents: ok(1) }, koreanFormatMessage);
    expect(card.chips).toEqual([]);
    expect(card.permission).toBeNull();
  });

  it("못 읽은 줄만 말하고, 권한이 없으면 워크스페이스 권한 표시를 세운다", () => {
    const card = externalCard(
      { apps: ok(2), incoming: { state: "denied" }, outgoing: { state: "error" }, externalAgents: READ_LOADING },
      koreanFormatMessage
    );
    expect(card.permission).toBe("workspaceAdmin");
    expect(texts(card)).toEqual(["나가는 웹훅 읽지 못했어요"]);
  });

  it("서버가 앱 목록을 싣지 않으면 못 읽었다고 하지 않는다 (#3860)", () => {
    const card = externalCard(
      { apps: READ_ABSENT, incoming: { state: "error" }, outgoing: READ_LOADING, externalAgents: READ_LOADING },
      koreanFormatMessage
    );
    expect(texts(card)).toEqual(["들어오는 웹훅 읽지 못했어요"]);
  });

  it("내 구독 연결은 외부 에이전트로 세지 않는다", () => {
    const live = { status: "active" as const };
    expect(
      externalAgentCount([
        conn("a", { ...live, invocationScope: "owner_only" }),
        conn("b", { ...live, invocationScope: "workspace" }),
        conn("c", live),
        conn("d", { status: "expired" }),
      ])
    ).toBe(2);
  });

  it("영어 화면에서는 외부 연결 카드에 한글이 없다", () => {
    const partial = externalCard(
      { apps: ok(2), incoming: { state: "denied" }, outgoing: { state: "error" }, externalAgents: READ_LOADING },
      englishFormatMessage
    );
    expect(texts(partial)).toEqual(["Outgoing webhooks Could not load"]);
    expect([partial.title, partial.meaning, partial.linkLabel, ...texts(partial)].join(" ")).not.toMatch(/[가-힣]/);
  });
});

function memoryNotice(over: { enabled: boolean; paused: boolean; configured: boolean }): MemoryNotice {
  return {
    enabled: over.enabled,
    paused: over.paused,
    sending: over.enabled && !over.paused && over.configured,
    resetEpoch: 0,
    summary: over.configured
      ? { configured: true, provider: { name: "OpenAI" }, modelId: "gpt-5.4-mini" }
      : { configured: false },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

describe("기억 카드", () => {
  it("서버가 팀 기억을 싣지 않으면 카드를 접는다(null)", () => {
    expect(memoryCard(READ_ABSENT, koreanFormatMessage)).toBeNull();
  });

  it("켜짐 · 멈춤 · 꺼짐 × 요약 있음 · 없음 여섯 조합의 칩과 /ai/memory 링크를 만든다", () => {
    const cases: ReadonlyArray<[{ enabled: boolean; paused: boolean; configured: boolean }, string[]]> = [
      [{ enabled: true, paused: false, configured: true }, ["켜짐"]],
      [{ enabled: true, paused: false, configured: false }, ["켜짐", "새 요약 중지"]],
      [{ enabled: true, paused: true, configured: true }, ["멈춤"]],
      [{ enabled: true, paused: true, configured: false }, ["멈춤"]],
      [{ enabled: false, paused: false, configured: true }, ["꺼짐"]],
      [{ enabled: false, paused: false, configured: false }, ["꺼짐"]],
    ];
    for (const [input, expectedChips] of cases) {
      const card = memoryCard({ state: "ok", value: memoryNotice(input) }, koreanFormatMessage);
      expect(card).not.toBeNull();
      expect(card?.id).toBe("memory");
      expect(card?.title).toBe("기억");
      expect(card?.to).toBe("/ai/memory");
      expect(card?.linkLabel).toBe("기억 열기");
      expect(texts(card!)).toEqual(expectedChips);
    }
  });

  it("로딩 · 읽기 실패 · 권한 없음을 정직하게 구분한다", () => {
    expect(texts(memoryCard(READ_LOADING, koreanFormatMessage)!)).toEqual([]);
    expect(texts(memoryCard({ state: "error" }, koreanFormatMessage)!)).toEqual(["읽지 못했어요"]);
    const denied = memoryCard({ state: "denied" }, koreanFormatMessage)!;
    expect(denied.chips).toEqual([]);
    expect(denied.note).toContain("사람 멤버만");
  });

  it("영어 화면에서는 기억 카드 제목 · 설명 · 칩 · 링크에 한글이 없다", () => {
    const card = memoryCard(
      { state: "ok", value: memoryNotice({ enabled: true, paused: false, configured: false }) },
      englishFormatMessage
    )!;
    expect(card.title).toBe("Memory");
    expect(card.meaning).not.toMatch(/[가-힣]/);
    expect(card.linkLabel).toBe("Open memory");
    expect(texts(card)).toEqual(["On", "New summaries paused"]);
  });
});

describe("영어로 켠 개요 (#6831)", () => {
  it("네 카드의 이름 · 뜻 · 칩 · 권한 안내에 한글이 0이다", () => {
    const ok = (n: number) => ({ state: "ok" as const, value: n });
    const cards = [
      accountsCard({ kind: "web" }, englishFormatMessage),
      teamKeysCard({ state: "denied" }, englishFormatMessage),
      teamKeysCard({ state: "ok", value: { configured: true, format: "openai" } }, englishFormatMessage),
      agentsCard({ roster: { state: "ok", value: [agent("helper")] }, connections: { state: "ok", value: [] } }, englishFormatMessage),
      externalCard({ apps: ok(1), incoming: ok(0), outgoing: ok(0), externalAgents: ok(0) }, englishFormatMessage),
    ];
    const texts = cards.flatMap((card) => [card.title, card.meaning, card.note ?? "", card.linkLabel, ...texts_(card)]);
    expect(cards[1]!.note).toBe("Only server operators can view or change team API key settings. Ask a server operator for help.");
    for (const text of texts) expect(text, text).not.toMatch(/[가-힣]/);
  });
});

function texts_(card: { chips: { text: string }[] }): string[] {
  return card.chips.map((chip) => chip.text);
}
