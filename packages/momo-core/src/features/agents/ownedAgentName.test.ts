import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, type LocaleService } from "../../i18n";
import { assistantOf } from "../hostedAgents/assistantMember";
import { agentInviteSeed, nextAgentInviteDraft, reinvitedAgentDraft, renamedAgentInviteDraft } from "../hostedAgents/agentInvite";
import { nextNumberedIdentity, outsideAgentSeed, type AssistantKind } from "../hostedAgents/externalPresets";
import { subscriptionAgentIdentity } from "../onboarding/aiConnect";
import { defaultAgentHandle } from "../onboarding/subscriptionRegister";
import type { RosterMember } from "../../lib/api";
import { ownedAgentHandle, ownedAgentName } from "./ownedAgentName";

type Format = LocaleService["formatMessage"];
const LOCALES = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "fr-FR", "es-419"] as const;
const say = {} as Record<(typeof LOCALES)[number], Format>;
beforeAll(async () => {
  for (const locale of LOCALES) say[locale] = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) }).formatMessage;
});

const SEOYEON = { displayName: "이서연", handle: "seoyeon" };
const DOYUN = { displayName: "박도윤", handle: "doyun" };
const HANDLE = /^[a-z0-9_-]{2,32}$/;

describe("비서의 처음 이름은 주인의 것이다 (#8092)", () => {
  it.each([
    ["muse", "이서연의 뮤즈", "seoyeon-muse"],
    ["dots", "이서연의 닷츠", "seoyeon-dots"],
    ["grok", "이서연의 그록봇", "seoyeon-grokbot"],
    ["pickle", "이서연의 피클", "seoyeon-pickle"],
  ] as [AssistantKind, string, string][])("%s: %s @%s", (kind, displayName, handle) => {
    expect(outsideAgentSeed(kind, say["ko-KR"], SEOYEON, [])).toEqual({ displayName, handle, number: 1 });
    expect(agentInviteSeed(kind, say["ko-KR"], [], SEOYEON)).toEqual({ displayName, handle });
  });

  it("일곱 언어의 말로 부른다", () => {
    const seoyeon = { displayName: "Seoyeon", handle: "seoyeon" };
    expect(Object.fromEntries(LOCALES.map((locale) => [locale, outsideAgentSeed("muse", say[locale], seoyeon, []).displayName]))).toEqual({
      "ko-KR": "Seoyeon의 뮤즈",
      "en-US": "Seoyeon's Muse",
      "ja-JP": "SeoyeonのMuse",
      "zh-Hans": "Seoyeon 的 Muse",
      "zh-Hant": "Seoyeon 的 Muse",
      "fr-FR": "Muse de Seoyeon",
      "es-419": "Muse de Seoyeon",
    });
  });

  it("두 사람이 저마다 데려오면 이름도 핸들도 다르다. 번호는 정말 겹칠 때만 붙는다", () => {
    const first = outsideAgentSeed("muse", say["ko-KR"], SEOYEON, []);
    const second = outsideAgentSeed("muse", say["ko-KR"], DOYUN, [first]);
    expect(second).toEqual({ displayName: "박도윤의 뮤즈", handle: "doyun-muse", number: 1 });
    expect(outsideAgentSeed("muse", say["ko-KR"], SEOYEON, [first, second])).toEqual({ displayName: "이서연의 뮤즈 2", handle: "seoyeon-muse-2", number: 2 });
  });

  it("서버가 겹친다고 하면 주인의 이름을 지킨 채 다음 번호로 간다", () => {
    const first = outsideAgentSeed("grok", say["ko-KR"], SEOYEON, []);
    const second = nextNumberedIdentity(first, []);
    expect(second).toEqual({ displayName: "이서연의 그록봇 2", handle: "seoyeon-grokbot-2", number: 2 });
    expect(nextNumberedIdentity(second, [])).toEqual({ displayName: "이서연의 그록봇 3", handle: "seoyeon-grokbot-3", number: 3 });
    expect(nextAgentInviteDraft({ displayName: "이서연의 뮤즈", handle: "seoyeon-muse" })).toEqual({ displayName: "이서연의 뮤즈", handle: "seoyeon-muse-2" });
  });

  it("사람이 고친 이름은 그대로 두고, 부르는 이름은 주인의 것으로 남는다", () => {
    const seed = agentInviteSeed("muse", say["ko-KR"], [], SEOYEON);
    expect(renamedAgentInviteDraft(seed, "글동무", [])).toMatchObject({ displayName: "글동무", handle: "seoyeon-muse" });
    expect(renamedAgentInviteDraft(seed, "Seoyeon's Muse ", [])).toMatchObject({ handle: "seoyeon-muse" });
  });

  it("Hermes도 저마다 데려올 수 있어 주인의 것이다. 그 밖의 종류는 지금 그대로다", () => {
    expect(agentInviteSeed("hermes", say["ko-KR"], [], SEOYEON)).toEqual({ displayName: "이서연의 Hermes", handle: "seoyeon-hermes" });
    expect(agentInviteSeed("generic", say["ko-KR"], [], SEOYEON)).toEqual({ displayName: "에이전트", handle: "agent" });
  });

  it("주인의 이름이 붙어도 어느 비서인지 알아본다", () => {
    const agent = (handle: string) =>
      ({ id: handle, workspaceId: "w", kind: "agent", status: "active", displayName: "우리 봇", handle, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1 }) as RosterMember;
    for (const [kind, id] of [["muse", "muse"], ["dots", "dots"], ["grok", "grok"]] as const) {
      const { handle } = outsideAgentSeed(kind, say["ko-KR"], SEOYEON, []);
      expect(assistantOf(agent(handle), say["ko-KR"])?.id).toBe(id);
      expect(assistantOf(agent(`${handle}-2`), say["ko-KR"])?.id).toBe(id);
    }
    expect(assistantOf(agent("seoyeon-muse-writer"), say["ko-KR"])).toBeNull();
  });
});

describe("핸들과 이름의 규칙", () => {
  const LONG = "a".repeat(32);

  it("핸들은 32자를 넘지 않는다. 주인 쪽을 줄이고, 번호가 붙어도 그 안이다", () => {
    for (const kind of ["muse", "dots", "grok", "pickle"] as const) {
      const members: { displayName: string; handle: string }[] = [];
      for (let made = 0; made < 120; made += 1) {
        const seed = outsideAgentSeed(kind, say["ko-KR"], { displayName: "이서연", handle: LONG }, members);
        expect(seed.handle).toMatch(HANDLE);
        members.push(seed);
      }
      expect(new Set(members.map((member) => member.handle)).size).toBe(120);
      expect(members[0]!.handle).toMatch(/^a+-[a-z]+$/);
    }
    // 서버가 겹친다고 할 때마다: 채운 이름 그대로 · 사람이 고친 이름 · 내보내고 다시 데려오는 이름.
    const owner = { displayName: "이서연", handle: LONG };
    const seed = agentInviteSeed("muse", say["ko-KR"], [], owner);
    for (const start of [seed, renamedAgentInviteDraft(seed, "글동무", []), reinvitedAgentDraft({ displayName: "글동무", handle: LONG }, [])]) {
      let draft = start;
      const handles = new Set([draft.handle]);
      for (let turn = 0; turn < 120; turn += 1) {
        draft = nextAgentInviteDraft(draft);
        expect(draft.handle).toMatch(HANDLE);
        handles.add(draft.handle);
      }
      expect(handles.size).toBe(121);
    }
  });

  it("표시 이름은 100자를 넘지 않고, 줄어드는 것은 주인 쪽이다", () => {
    const name = ownedAgentName(say["ko-KR"], { displayName: "가".repeat(100), handle: "x" }, "뮤즈");
    expect([...name]).toHaveLength(100);
    expect(name.endsWith("의 뮤즈")).toBe(true);
    expect(ownedAgentName(say["ko-KR"], { displayName: "  ", handle: "seoyeon" }, "뮤즈")).toBe("seoyeon의 뮤즈");
  });

  it("「○○의 Claude」와 같은 함수다: 규칙이 갈라지지 않는다", () => {
    for (const handle of ["seoyeon", "Seo.Yeon", "a", "", LONG]) {
      const claude = subscriptionAgentIdentity(say["ko-KR"], "claude", { displayName: "이서연", handle }, new Set());
      expect(claude).toEqual({ displayName: "이서연의 Claude", handle: ownedAgentHandle(handle, "claude") });
      expect(defaultAgentHandle("claude", handle)).toBe(claude.handle);
    }
  });
});
