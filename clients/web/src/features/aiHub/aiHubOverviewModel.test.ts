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
  agentsCard,
  externalAgentCount,
  externalCard,
  loginNudge,
  memoryCard,
  respondingAgentsList,
  teamKeysCard,
} from "./aiHubOverviewModel";

const englishFormatMessage = createLocaleService(
  resolveLocaleContext("en-US", { languages: ["en-US"] })
).formatMessage;

const texts = (card: { chips: { text: string }[] }) => card.chips.map((chip) => chip.text);

function agent(id: string): RosterMember {
  return { id, kind: "agent", displayName: id, handle: id } as unknown as RosterMember;
}
function conn(agentMemberId: string, extra: Partial<HostedAgentConnection> = {}): HostedAgentConnection {
  return { id: `c-${agentMemberId}`, agentMemberId, ...extra } as unknown as HostedAgentConnection;
}

describe("내 AI 계정 카드", () => {
  it("웹은 로그인을 데스크탑에서 한다고 말하고 상태 칩을 지어내지 않는다", () => {
    expect(texts(accountsCard({ kind: "web" }, koreanFormatMessage))).toEqual(["로그인은 데스크탑 앱에서 해요"]);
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

  it("미설치와 모름은 로그인 필요로 읽지 않고 카드와 같은 낱말(확인 필요)로 말한다 (#6519)", () => {
    const input = {
      kind: "desktop" as const,
      probes: [
        { id: "claude" as const, installed: false, auth: "unknown" as const },
        { id: "codex" as const, installed: true, auth: "unknown" as const },
      ],
    };
    expect(texts(accountsCard(input, koreanFormatMessage))).toEqual(["Claude Code 설치 안 됨", "Codex CLI 확인 필요"]);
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

    const unknown = accountsCard(
      {
        kind: "desktop",
        probes: [
          { id: "claude", installed: false, auth: "unknown" },
          { id: "codex", installed: true, auth: "unknown" },
        ],
      },
      englishFormatMessage
    );
    expect(texts(unknown)).toEqual(["Claude Code Not installed", "Codex CLI Needs check"]);
  });

  it("감지 전에는 확인하는 중이라고만 한다", () => {
    expect(texts(accountsCard({ kind: "desktop", probes: null }, koreanFormatMessage))).toEqual(["확인하는 중이에요"]);
  });

  it("영어 웹 화면과 감지 전 상태에서도 내 도구 칩에 한글이 없다", () => {
    const webEn = accountsCard({ kind: "web" }, englishFormatMessage);
    expect(texts(webEn)).toEqual(["Sign in on the desktop app"]);
    expect(texts(webEn).join(" ")).not.toMatch(/[가-힣]/);

    const loadingEn = accountsCard({ kind: "desktop", probes: null }, englishFormatMessage);
    expect(texts(loadingEn)).toEqual(["Checking"]);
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
    expect(texts(teamKeysCard({ state: "ok", value: { configured: false, format: null } }, koreanFormatMessage))).toEqual(["아직 없어요"]);
  });
  it("못 읽으면 없다고 하지 않고 못 읽었다고 한다", () => {
    expect(texts(teamKeysCard({ state: "error" }, koreanFormatMessage))).toEqual(["읽지 못했어요"]);
    expect(texts(teamKeysCard(READ_LOADING, koreanFormatMessage))).toEqual(["확인하는 중이에요"]);
  });
  it("영어 화면에서는 팀 AI 키 카드의 모든 상태 칩에 한글이 없다", () => {
    expect(texts(teamKeysCard(READ_LOADING, englishFormatMessage))).toEqual(["Checking"]);
    expect(texts(teamKeysCard({ state: "error" }, englishFormatMessage))).toEqual(["Could not load"]);
    expect(texts(teamKeysCard({ state: "ok", value: { configured: false, format: null } }, englishFormatMessage))).toEqual([
      "Not set up",
    ]);
    expect(
      texts(teamKeysCard({ state: "ok", value: { configured: true, format: "anthropic" } }, englishFormatMessage))
    ).toEqual(["Anthropic Connected"]);
  });
});

describe("에이전트 카드", () => {
  const roster = { state: "ok" as const, value: [agent("a"), agent("b"), agent("c")] };

  it("연결 목록으로 누구나 부름과 한 사람만을 센다(시안 10 H2). 맥 꺼짐 칩은 만들지 않는다", () => {
    const input = {
      roster,
      connections: {
        state: "ok" as const,
        value: [conn("a", { invocationScope: "owner_only", subscriptionHarness: "claude_code" }), conn("b", { invocationScope: "workspace" })],
      },
    };
    const koCard = agentsCard(input, koreanFormatMessage);
    expect(koCard.badge).toBe("3명");
    expect(texts(koCard)).toEqual(["팀원 누구나 부를 수 있어요 · 2개", "한 사람만 부를 수 있어요 · 1개"]);

    const enCard = agentsCard(input, englishFormatMessage);
    expect(enCard.badge).toBe("3 agents");
    expect(texts(enCard)).toEqual(["Any teammate can call · 2", "Only one person can call · 1"]);
  });

  it("연결 목록을 못 읽으면 누가 부르는지 모르고, 모두 부름으로 세지 않는다", () => {
    const card = agentsCard({ roster, connections: { state: "denied" } }, koreanFormatMessage);
    expect(texts(card)).toEqual(["쓰는 AI를 확인하지 못했어요 · 3개"]);

    const enCard = agentsCard({ roster, connections: { state: "denied" } }, englishFormatMessage);
    expect(texts(enCard)).toEqual(["AI unknown · 3"]);
    expect(texts(enCard).join(" ")).not.toMatch(/[가-힣]/);
  });

  it("명부를 못 읽으면 인원 숫자를 내지 않는다", () => {
    const card = agentsCard({ roster: { state: "error" }, connections: READ_LOADING }, koreanFormatMessage);
    expect(card.badge).toBeNull();
    expect(texts(card)).toEqual(["읽지 못했어요"]);

    const enCard = agentsCard({ roster: { state: "error" }, connections: READ_LOADING }, englishFormatMessage);
    expect(texts(enCard)).toEqual(["Could not load"]);
  });
});

describe("답하는 에이전트 줄 (머리 카드 공용)", () => {
  it("이름과 쓰는 AI까지만 만들고 모델 이름·키 값은 담지 않으며, 제외 대상(Hermes)을 뺄 수 있다", () => {
    const agents = [agent("hermes"), agent("helper-a"), agent("helper-b")];
    const connections = {
      state: "ok" as const,
      value: [conn("helper-b", { invocationScope: "workspace" })],
    };
    const memberView = respondingAgentsList({
      agents,
      connections,
      formatMessage: koreanFormatMessage,
    });
    expect(memberView.map((item) => item.label)).toEqual([
      "hermes · 팀 API 키",
      "helper-a · 팀 API 키",
      "helper-b · 외부 서비스",
    ]);

    const otherView = respondingAgentsList({
      agents,
      connections,
      excludeAgentId: "hermes",
      formatMessage: koreanFormatMessage,
    });
    expect(otherView.map((item) => item.label)).toEqual([
      "helper-a · 팀 API 키",
      "helper-b · 외부 서비스",
    ]);

    const deniedView = respondingAgentsList({
      agents,
      connections: { state: "denied" },
      formatMessage: koreanFormatMessage,
    });
    expect(deniedView.map((item) => item.label)).toEqual(["hermes", "helper-a", "helper-b"]);
  });
});

describe("외부 연결 카드", () => {
  it("모두 읽었을 때만 합계를 낸다", () => {
    const ok = (n: number) => ({ state: "ok" as const, value: n });
    const card = externalCard({ apps: ok(2), incoming: ok(1), outgoing: ok(2), externalAgents: ok(1) }, koreanFormatMessage);
    expect(card.badge).toBe("6개");
    expect(texts(card)).toEqual(["앱 2", "채널로 들어오는 주소 1", "외부로 보내는 알림 2", "외부 에이전트 연결 1"]);
  });

  it("권한 없음과 못 읽음은 0이 아니고 합계도 막으며 워크스페이스 권한 표시를 세운다", () => {
    const ok = (n: number) => ({ state: "ok" as const, value: n });
    const card = externalCard(
      { apps: ok(2), incoming: { state: "denied" }, outgoing: { state: "error" }, externalAgents: READ_LOADING },
      koreanFormatMessage
    );
    expect(card.badge).toBeNull();
    expect(card.permission).toBe("workspaceAdmin");
    expect(texts(card)).toEqual(["앱 2", "외부로 보내는 알림 읽지 못했어요", "외부 에이전트 연결 확인하는 중이에요"]);
  });

  it("서버가 앱 목록을 싣지 않으면 「앱」 칩이 서지 않고 합계는 나머지 셋으로 낸다 (#3860)", () => {
    const ok = (n: number) => ({ state: "ok" as const, value: n });
    const card = externalCard({ apps: READ_ABSENT, incoming: ok(1), outgoing: ok(2), externalAgents: ok(1) }, koreanFormatMessage);
    // 「읽지 못했어요」가 아니다: 이 서버는 몇 번을 다시 물어도 같은 답을 한다.
    expect(texts(card)).toEqual(["채널로 들어오는 주소 1", "외부로 보내는 알림 2", "외부 에이전트 연결 1"]);
    expect(card.badge).toBe("4개");
  });

  it("앱이 없는 서버에서도 나머지 줄이 못 읽히면 합계를 막는다", () => {
    const card = externalCard(
      { apps: READ_ABSENT, incoming: { state: "error" }, outgoing: READ_LOADING, externalAgents: READ_LOADING },
      koreanFormatMessage
    );
    expect(card.badge).toBeNull();
    expect(texts(card).some((text) => text.startsWith("앱"))).toBe(false);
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

  it("영어 화면에서는 외부 연결 카드의 칩과 배지에 한글이 없다", () => {
    const ok = (n: number) => ({ state: "ok" as const, value: n });
    const full = externalCard(
      { apps: ok(2), incoming: ok(0), outgoing: ok(0), externalAgents: ok(1) },
      englishFormatMessage
    );
    expect(full.badge).toBe("3 items");
    expect(texts(full)).toEqual(["Apps 2", "Incoming addresses 0", "Outgoing notifications 0", "External agent links 1"]);
    expect([full.title, full.meaning, full.badge ?? "", full.linkLabel, ...texts(full)].join(" ")).not.toMatch(
      /[가-힣]/
    );

    const partial = externalCard(
      { apps: ok(2), incoming: { state: "denied" }, outgoing: { state: "error" }, externalAgents: READ_LOADING },
      englishFormatMessage
    );
    expect(texts(partial)).toEqual(["Apps 2", "Outgoing notifications Could not load", "External agent links Checking"]);
    expect(texts(partial).join(" ")).not.toMatch(/[가-힣]/);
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
    expect(texts(memoryCard(READ_LOADING, koreanFormatMessage)!)).toEqual(["확인 중"]);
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
    const texts = cards.flatMap((card) => [card.title, card.meaning, card.badge ?? "", card.note ?? "", card.linkLabel, ...texts_(card)]);
    expect(cards[1]!.note).toBe("Only server operators can view or change team API key settings. Ask a server operator for help.");
    for (const text of texts) expect(text, text).not.toMatch(/[가-힣]/);
  });
});

function texts_(card: { chips: { text: string }[] }): string[] {
  return card.chips.map((chip) => chip.text);
}
