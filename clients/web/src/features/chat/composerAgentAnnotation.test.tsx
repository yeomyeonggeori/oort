// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { ComposerAutocompleteList } from "./ComposerAutocompleteList";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { memberCandidates } from "./composerAutocomplete";

// =============================================================================
// AIH-9 (#3439): 멘션 후보의 보조 줄과 작성 중 한 줄. 문장은 코어가 만들고(`aiMention.test.ts`),
// 여기서는 (1) 후보가 그것을 싣는지, (2) 목록이 그리는지, (3) 작성 창이 한 줄을 올리는지 잰다.
// =============================================================================

const VIEWER = "00000000-0000-7000-8000-00000000000a";
const OWNER = "00000000-0000-7000-8000-00000000000b";

function agent(over: Partial<RosterMember> & { handle: string }): RosterMember {
  return {
    id: `id-${over.handle}`,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: over.displayName ?? over.handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const MEMBERS: RosterMember[] = [
  agent({ handle: "intern", displayName: "김인턴", brain: "team_key", callableBy: "everyone" }),
  agent({
    handle: "sj",
    displayName: "지후의 Claude Code",
    brain: "subscription",
    callableBy: "owner_only",
    ownerHumanId: OWNER,
    owner: { id: OWNER, displayName: "지후" },
    hostOnline: false,
  }),
  agent({ handle: "legacy", displayName: "옛 서버 에이전트" }),
  agent({ handle: "hanul", displayName: "하늘", kind: "human" }),
];

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

// 작성 중 한 줄은 코어 사전 키를 화면 언어로 푼다(#6831): 한국어 단정은 한국어 언어 객체로 감싸 그린다.
let koLocale: AppLocale;
beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
});

function mount(node: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(node));
  return host;
}

describe("memberCandidates", () => {
  it("carries the core line, badge and lock for agents only", () => {
    const rows = memberCandidates(koreanFormatMessage, MEMBERS, "", undefined, VIEWER);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("id-intern")?.agent).toEqual({ line: "팀 API 키 · 팀원 누구나", badge: "팀 API 키", locked: false });
    expect(byId.get("id-sj")?.agent).toEqual({
      line: "지후 님의 개인 구독 · 지후 님만 부를 수 있어요 · 맥 꺼짐",
      badge: "지후 님만",
      locked: true,
    });
    // 서버가 쓰는 AI를 말하지 않은 에이전트와 사람은 줄이 없다.
    expect(byId.get("id-legacy")?.agent).toBeUndefined();
    expect(byId.get("id-hanul")?.agent).toBeUndefined();
  });
});

describe("ComposerAutocompleteList with agent annotations", () => {
  function list() {
    return mount(
      createElement(ComposerAutocompleteList, {
        id: "l",
        kind: "mention",
        candidates: memberCandidates(koreanFormatMessage, MEMBERS, "", undefined, VIEWER),
        highlight: 0,
        onChoose: () => undefined,
        testId: "l",
        optionTestId: "o",
      })
    );
  }

  it("draws the second line, the badge and a lock only on the row the viewer cannot call", () => {
    const root = list();
    const options = [...root.querySelectorAll<HTMLElement>("[data-testid='o']")];
    expect(options).toHaveLength(4);
    const sj = options.find((o) => o.textContent?.includes("@sj"));
    expect(sj?.querySelector("[data-testid='mention-agent-line']")?.textContent).toBe(
      "지후 님의 개인 구독 · 지후 님만 부를 수 있어요 · 맥 꺼짐"
    );
    expect(sj?.querySelector("[data-testid='mention-badge']")?.textContent).toBe("지후 님만");
    expect(sj?.querySelector("[data-testid='mention-locked-mark']")).not.toBeNull();
    expect(sj?.hasAttribute("data-locked")).toBe(true);
    const intern = options.find((o) => o.textContent?.includes("@intern"));
    expect(intern?.querySelector("[data-testid='mention-locked-mark']")).toBeNull();
    expect(intern?.hasAttribute("data-locked")).toBe(false);
    const legacy = options.find((o) => o.textContent?.includes("@legacy"));
    expect(legacy?.querySelector("[data-testid='mention-agent-line']")).toBeNull();
  });

  it("keeps the chip in its own column so a long wrapped name cannot push it to another line", () => {
    const long = agent({
      handle: "long",
      displayName: "지후의 아주 긴 이름을 가진 Claude Code 에이전트 (개발팀 공용 아님)",
      brain: "subscription",
      callableBy: "owner_only",
      ownerHumanId: OWNER,
      owner: { id: OWNER, displayName: "지후" },
    });
    mount(
      createElement(ComposerAutocompleteList, {
        id: "l",
        kind: "mention",
        candidates: memberCandidates(koreanFormatMessage, [long], "", undefined, VIEWER),
        highlight: 0,
        onChoose: () => undefined,
        testId: "l",
        optionTestId: "o",
      })
    );
    const option = document.querySelector<HTMLElement>("[data-testid='o']") as HTMLElement;
    const chip = option.querySelector<HTMLElement>("[data-testid='mention-badge']") as HTMLElement;
    const main = option.querySelector<HTMLElement>("[data-testid='mention-agent-main']") as HTMLElement;
    // 칩은 이름을 담은 칸의 자식이 아니라 버튼의 직접 자식(오른쪽 고정 칸)이고 첫 줄에 붙는다.
    expect(chip.parentElement).toBe(option);
    expect(main.parentElement).toBe(option);
    expect(chip.className).toContain("self-start");
    expect(chip.className).toContain("shrink-0");
    expect(main.className).toContain("flex-1");
    expect(main.className).toContain("min-w-0");
    // 이름은 자르지 않는다.
    expect(main.querySelector(".truncate")).toBeNull();
    expect(option.className).not.toContain("flex-wrap");
  });

  it("두 사람이 데려온 같은 비서는 줄의 맨 앞에서 주인으로 갈린다. 주인이 이 대화에 없어도 그렇다 (#8092)", () => {
    const person = (id: string, displayName: string) => ({ ...MEMBERS[3]!, id, kind: "human", displayName, handle: id }) as RosterMember;
    const muse = (id: string, ownerHumanId: string) =>
      ({ ...person(id, "뮤즈"), kind: "agent", handle: `${ownerHumanId}-muse`, ownerHumanId, brain: "external", callableBy: "everyone", executionPlace: "external_connection", classification: "team", classificationStatus: "classified" }) as RosterMember;
    const muses = [muse("m1", "seoyeon"), muse("m2", "doyun")];
    const directory = makeDirectory([person("seoyeon", "이서연"), person("doyun", "박도윤"), ...muses]);
    const lines = memberCandidates(koreanFormatMessage, muses, "뮤즈", undefined, VIEWER, directory).map((row) => [row.lead, row.agent?.line]);
    expect(lines).toEqual([
      ["@seoyeon-muse", "이서연 · 외부 서비스 · 팀원 누구나"],
      ["@doyun-muse", "박도윤 · 외부 서비스 · 팀원 누구나"],
    ]);
  });

  it("stays selectable: a locked row still inserts the handle", () => {
    const chosen: string[] = [];
    mount(
      createElement(ComposerAutocompleteList, {
        id: "l",
        kind: "mention",
        candidates: memberCandidates(koreanFormatMessage, MEMBERS, "sj", undefined, VIEWER),
        highlight: 0,
        onChoose: (c) => chosen.push(c.insert),
        testId: "l",
        optionTestId: "o",
      })
    );
    const option = document.querySelector<HTMLElement>("[data-testid='o']");
    act(() => {
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(chosen).toEqual(["@sj "]);
  });

  it("keeps the narrow list when no row carries a line", () => {
    mount(
      createElement(ComposerAutocompleteList, {
        id: "l",
        kind: "mention",
        candidates: memberCandidates(koreanFormatMessage, [MEMBERS[3]], "", undefined, VIEWER),
        highlight: 0,
        onChoose: () => undefined,
        testId: "l",
        optionTestId: "o",
      })
    );
    expect(document.querySelector("[data-testid='l']")?.className).toContain("w-pane-sm");
  });
});

describe("ThreadComposer one-liner", () => {
  function session(): SessionContextValue {
    return {
      session: {
        accessToken: "a",
        refreshToken: "r",
        member: { id: VIEWER, workspaceId: "w", kind: "human", displayName: "하늘", handle: "hanul" },
      },
      workspaceId: "w",
      realtime: null,
      connStatus: "connected",
      logout: () => undefined,
      replaceSessionMember: () => undefined,
    } as unknown as SessionContextValue;
  }

  function type(root: HTMLElement, value: string) {
    const area = root.querySelector("textarea") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setter?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function open() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return mount(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session() },
            createElement(ThreadComposer, {
              workspaceId: "w",
              channelId: "c",
              rootId: "r",
              directory: makeDirectory(MEMBERS),
              channels: [],
              onSent: vi.fn(),
            })
          )
        ),
      })
    );
  }

  it("warns above the input when the draft calls an agent only someone else may call", () => {
    const root = open();
    expect(root.querySelector("[data-testid='thread-composer-agent-notice']")).toBeNull();
    type(root, "@intern 부탁해요");
    expect(root.querySelector("[data-testid='thread-composer-agent-notice']")).toBeNull();
    type(root, "@sj 배포 요약 부탁해요");
    expect(root.querySelector("[data-testid='thread-composer-agent-notice']")?.textContent).toBe(
      "지후의 Claude Code는 지후 님만 부를 수 있어요. 보내도 답하지 않아요."
    );
    type(root, "배포 요약 부탁해요");
    expect(root.querySelector("[data-testid='thread-composer-agent-notice']")).toBeNull();
  });
});
