// ADR-0201 증보 v2 H2 (#3893): 로스터의 `aliases` 칸 — 읽을 수 없으면 칸만 버리고 멤버는 남긴다.
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { fetchRoster, getRosterMeta } from "./api";

const WS = "00000000-0000-7000-8000-000000000001";

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function row(id: string, over: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "oort 도우미",
    handle: `h-${id}`,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

describe("fetchRoster aliases", () => {
  it("문법 안의 별칭만 정규화해 싣고, 못 읽는 칸은 버리되 멤버는 남긴다", async () => {
    installHost();
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          members: [
            row("a", { aliases: ["OORT", "오르트".normalize("NFD"), "<script>", 7] }),
            row("b", { aliases: "oort" }),
            row("c", { aliases: [] }),
            row("d", {}),
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const roster = await fetchRoster(WS);
    expect(roster.map((member) => member.id)).toEqual(["a", "b", "c", "d"]);
    expect(roster[0]?.aliases).toEqual(["oort", "오르트"]);
    expect("aliases" in (roster[1] ?? {})).toBe(false);
    expect("aliases" in (roster[2] ?? {})).toBe(false);
    expect("aliases" in (roster[3] ?? {})).toBe(false);
  });
});

// #5780: 명부는 사람의 이메일을 이미 싣는다(openapi `RosterMember.email`). 문자열만 남기고 멤버는 버리지 않는다.
describe("fetchRoster email", () => {
  it("문자열 이메일은 그대로 싣고, 못 읽는 값은 칸만 버린다", async () => {
    installHost();
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          members: [
            row("a", { kind: "human", email: "seoyeon@example.com" }),
            row("b", { kind: "human", email: 42 }),
            row("c", { kind: "human" }),
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const roster = await fetchRoster(WS);
    expect(roster.map((member) => member.id)).toEqual(["a", "b", "c"]);
    expect(roster[0]?.email).toBe("seoyeon@example.com");
    expect("email" in (roster[1] ?? {})).toBe(false);
    expect("email" in (roster[2] ?? {})).toBe(false);
  });
});

// #5781: 정지된 사람은 `?include=suspended` 를 단 요청에만 실린다(#5814). 인자는 부르는 쪽이 고른다 — 기본은 달지 않는다.
describe("fetchRoster include=suspended", () => {
  it("includeSuspended 일 때만 쿼리 인자를 단다", async () => {
    installHost();
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ members: [row("a", {}), row("b", { kind: "human", status: "suspended" })] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await fetchRoster(WS);
    const wide = await fetchRoster(WS, { includeSuspended: true });
    expect(urls).toEqual([
      `https://oort.test/v1/workspaces/${WS}/roster`,
      `https://oort.test/v1/workspaces/${WS}/roster?include=suspended`,
    ]);
    expect(wide.map((member) => [member.id, member.status])).toEqual([
      ["a", "active"],
      ["b", "suspended"],
    ]);
  });
});

describe("fetchRoster agentSections · agentOverview (#7482)", () => {
  it("서버가 내려준 다섯 갈래 · 개요 가산 필드를 getRosterMeta로 읽고 section 쿼리를 보낸다", async () => {
    installHost();
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(
        JSON.stringify({
          members: [row("a", { kind: "agent", executionPlace: "local_machine" })],
          agentSections: [
            { section: "local_machine", status: "ok", count: 1, agentMemberIds: ["a"] },
            { section: "our_space", status: "forbidden", count: 0, agentMemberIds: [] },
          ],
          agentOverview: {
            totalCount: 1,
            maxCards: 3,
            items: [{ agentMemberId: "a", group: "mine" }],
            groups: [{ group: "mine", count: 1, agentMemberIds: ["a"] }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const roster = await fetchRoster(WS, { section: "local_machine" });
    expect(urls).toEqual([`https://oort.test/v1/workspaces/${WS}/roster?section=local_machine`]);
    expect(roster[0]?.executionPlace).toBe("local_machine");
    const meta = getRosterMeta(roster);
    expect(meta?.agentSections?.map((s) => [s.section, s.status, s.count])).toEqual([
      ["local_machine", "ok", 1],
      ["our_space", "forbidden", 0],
    ]);
    expect(meta?.agentOverview?.items).toEqual([{ agentMemberId: "a", group: "mine" }]);
  });

  it("classification · classificationStatus는 닫힌 값만 남기고 못 읽는 값은 칸만 버린다 (#7815)", async () => {
    installHost();
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ members: [
        row("a", { classification: "personal", classificationStatus: "classified" }),
        row("b", { classification: "weird", classificationStatus: 123 }),
      ] }), { status: 200, headers: { "content-type": "application/json" } })
    );
    const roster = await fetchRoster(WS);
    expect(roster[0]).toMatchObject({ classification: "personal", classificationStatus: "classified" });
    expect("classification" in (roster[1] ?? {})).toBe(false);
    expect("classificationStatus" in (roster[1] ?? {})).toBe(false);
  });
});
