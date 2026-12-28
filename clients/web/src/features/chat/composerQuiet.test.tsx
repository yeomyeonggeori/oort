// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { Composer } from "./Composer";

// =============================================================================
// 에이전트를 태그해도 입력칸은 조용하다 (#8126, ADR-0134 증보 2026-12-28).
//
// 사람을 부르는 글과 에이전트를 부르는 글이 같은 모양이어야 한다. 그래서 무엇이 없는지를 이름으로 세지 않고, 두 글을 썼을 때 화면의
// 뼈대가 같은지를 잰다. 답이 오지 않는다는 경고만 예외다.
// =============================================================================

const ME = "00000000-0000-7000-8000-00000000000a";
const OTHER = "00000000-0000-7000-8000-00000000000b";

function member(over: Partial<RosterMember> & { handle: string }): RosterMember {
  return {
    id: `id-${over.handle}`, workspaceId: "w", kind: "agent", status: "active", displayName: over.handle,
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
  };
}
const COMETTO = member({ handle: "cometto", displayName: "코메토", brain: "team_key", callableBy: "everyone", agentModel: "team-ai-default" });
const DOTS = member({ handle: "dots", displayName: "닷츠", brain: "external", callableBy: "everyone", agentModel: "hosted-agent" });
const LOCKED = member({
  handle: "private", displayName: "지후의 비서", brain: "subscription", callableBy: "owner_only",
  ownerHumanId: OTHER, owner: { id: OTHER, displayName: "지후" },
});
const MEMBERS = [COMETTO, DOTS, LOCKED, member({ handle: "hanul", displayName: "하늘", kind: "human" })];

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
const requests: string[] = [];
beforeAll(async () => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404 });
  });
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: "w", kind: "human", displayName: "윤서", handle: "yunseo" } },
  workspaceId: "w", realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
} as unknown as SessionContextValue;

const sends: { body: string; options: unknown }[] = [];
const directory = makeDirectory(MEMBERS);
const main = (dmAgent: RosterMember | null) =>
  createElement(Composer, {
    workspaceId: "w", channelId: "c", directory, channels: [], channelLabel: "일반", recipient: "place", dmAgent, quote: null,
    onCancelQuote: () => undefined,
    onSend: (body, options) => {
      sends.push({ body, options });
    },
  });
const thread = () => createElement(ThreadComposer, { workspaceId: "w", channelId: "c", rootId: "r", directory, channels: [], onSent: vi.fn() });

async function mount(node: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(SessionProvider, { value: session }, node))),
      })
    );
  });
  return host;
}

async function type(at: HTMLElement, value: string) {
  const area = at.querySelector("textarea") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (let i = 0; i < 3; i += 1) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
}

/** 화면의 뼈대: 태그와 이름표, 그리고 글칸을 뺀 글자. 글칸 안의 글과 그 글의 색 입힌 사본만 뺀다. */
function bones(at: HTMLElement): string[] {
  return [...at.querySelectorAll<HTMLElement>("*")]
    .filter((node) => node.closest("[data-composer-text], textarea, [aria-hidden='true']") === null)
    .map((node) => {
      const own = [...node.childNodes].filter((child) => child.nodeType === 3).map((child) => child.textContent).join("");
      return `${node.tagName}#${node.dataset.testid ?? ""}:${own}`;
    });
}

describe("에이전트를 태그해도 입력칸은 그대로다", () => {
  it.each([
    ["채널", () => main(null)],
    ["1:1", () => main(COMETTO)],
    ["스레드", () => thread()],
  ])("%s: 사람을 부를 때와 뼈대가 같고, 모델을 묻는 요청도 없다", async (_place, node) => {
    const at = await mount(node());
    await type(at, "@hanul 확인해 주세요");
    const quiet = bones(at);
    const before = requests.length;
    expect(quiet.length).toBeGreaterThan(3);
    await type(at, "@cometto 확인해 주세요");
    expect(bones(at)).toEqual(quiet);
    await type(at, "@cometto @dots 확인해 주세요");
    expect(bones(at)).toEqual(quiet);
    expect(at.textContent).not.toMatch(/모델|추론|강도|이번만|team-ai-default|hosted-agent|허락하면/);
    expect(requests.slice(before).filter((url) => /effort-table|allowed-models|\/profile/.test(url))).toEqual([]);
  });

  it("에이전트가 앉은 대화의 빈 칸은 누구에게 가는지만 말한다. 채널과 사람끼리의 대화는 그대로다 (#8097)", async () => {
    const people = makeDirectory([...MEMBERS, member({ id: ME, handle: "me", kind: "human" })]);
    const says = async (kind: Channel["kind"], ...seats: string[]) => {
      const channel = { id: "c", workspaceId: "w", kind, muted: false, memberIds: [ME, ...seats] } as Channel;
      const at = await mount(createElement(Composer, { ...main(null).props, channel, directory: people, channelLabel: "하늘", recipient: "person" }));
      const said = at.querySelector("textarea")?.placeholder;
      act(() => root?.unmount());
      at.remove();
      return said;
    };
    expect(await says("dm", "id-hanul", COMETTO.id)).toBe("하늘에게 메시지 보내기");
    expect(await says("dm", COMETTO.id)).toBe("하늘에게 메시지 보내기");
    expect(await says("dm", "id-hanul")).toMatch(/^하늘에게 메시지 보내기, @/);
    expect(await says("private", "id-hanul", COMETTO.id)).toMatch(/, @/);
  });

  it("보내는 값에 모델을 고른 흔적이 없다", async () => {
    sends.length = 0;
    const at = await mount(main(null));
    await type(at, "@cometto 확인해 주세요");
    await act(async () => {
      (at.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(sends.map((sent) => sent.body)).toEqual(["@cometto 확인해 주세요"]);
    expect(JSON.stringify(sends[0]?.options ?? {})).not.toMatch(/routing|model|effort|tier/i);
  });

  it.each([
    ["채널", () => main(null), "composer-agent-notice"],
    ["스레드", () => thread(), "thread-composer-agent-notice"],
  ])("%s: 답이 오지 않는 에이전트를 부르면 그 한 줄은 남는다", async (_place, node, testId) => {
    const at = await mount(node());
    await type(at, "@private 확인해 주세요");
    expect(at.querySelector(`[data-testid='${testId}']`)?.textContent).toBe("지후의 비서는 지후 님만 부를 수 있어요. 보내도 답하지 않아요.");
  });
});
