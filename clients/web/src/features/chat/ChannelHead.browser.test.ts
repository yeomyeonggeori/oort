import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { agentLivenessQueryKey } from "@/features/agents/useAgentLiveness";
import { publishStarredChannels } from "@/features/sidebar/starredChannels";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { MemoryRouter } from "react-router-dom";
import { channelLabelParts } from "@momo/core/features/workspace/directory";
import { ChannelHeadFlags, ChannelHeadMark, DmHeadNote, DmNameButton, GroupHeadNote, HeadInfoButton } from "./ChannelHead";
import { DmAgentsButton } from "./DmAgentsPanel";

// =============================================================================
// 대화 머리의 이름 알약: 얼굴 · 점 · 이름 · 표시 · 한 마디의 **자리** (#8126 ④ A, ADR-0189 증보 10).
//
// 부품은 진짜이고(`ChannelHead.tsx`) 바깥 틀은 `ChatShell`의 머리가 찍는 클래스 그대로다(`ChatShell.header.test.ts`가 그 글자를 지킨다). 값은 확정 시안의
// 실측이다: 알약 40, 얼굴 28은 안쪽 6, 이름은 얼굴에서 8, 표시 14는 이름에서 8, 한 마디는 9, 오른쪽 여백 16. 자리는 모두 이웃과의 거리로 잰다(글꼴이
// 달라도 같다). 좁은 판은 대화 옆에 터미널이나 스레드가 섰을 때의 368 · 440이다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const SEOYEON = "00000000-0000-7000-8000-000000000102";
const DOYUN = "00000000-0000-7000-8000-000000000103";
const HERMES = "00000000-0000-7000-8000-000000000301";
const STARRED = "00000000-0000-7000-8000-0000000002aa";
const PLAIN = "00000000-0000-7000-8000-0000000002bb";

const member = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember =>
  ({ id, workspaceId: WS, kind: "human", status: "active", displayName, handle: id.slice(-4), channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, online: true, ...over }) as RosterMember;
const hermes = member(HERMES, "헤르메스", { kind: "agent", online: undefined });
const helper = member("00000000-0000-7000-8000-000000000302", "주간 보고 정리 도우미", { kind: "agent", online: undefined });
const maru = member("00000000-0000-7000-8000-000000000303", "마루", { kind: "agent", online: undefined });
const doyun = member(DOYUN, "박도윤");
const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
  publishStarredChannels([STARRED]);
});
afterAll(() => publishStarredChannels([]));

function html(node: ReactElement): string {
  const client = new QueryClient();
  client.setQueryData(agentLivenessQueryKey(WS, HERMES), { agentMemberId: HERMES, state: "responsive", lastSignalAtMs: Date.now() });
  return renderToStaticMarkup(createElement(LocaleProvider, { locale: ko, children: createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, node))) }));
}

/** 머리 하나. 단추 묶음은 앱의 실제 폭이다: 대화(찾기 · 허들 · ⋮) 121, 채널(멤버가 더 선다) 154. */
const frame = (id: string, mark: string, body: string, tools = 121) =>
  `<section class="pane" id="${id}"><header class="channel-head flex min-w-0 flex-wrap items-center gap-y-1 py-row-fixed"><div class="channel-head-main flex items-center gap-2">${mark}<div class="channel-head-body flex items-center gap-2">${body}</div></div><div class="channel-head-tools flex items-center justify-end gap-2"><div class="tools" data-tools="${tools}"></div></div></header></section>`;

function dm(id: string, peer: RosterMember, channelId = PLAIN, muted = false): string {
  const channel = { id: channelId, workspaceId: WS, kind: "dm", muted, memberIds: [ME, peer.id] } as Channel;
  const directory = makeDirectory([member(ME, "한지후"), peer]);
  return frame(
    id,
    html(createElement(ChannelHeadMark, { channel, directory, selfId: ME, mayAct: true })),
    `<h1 class="channel-head-title flex min-w-0 items-center">${html(createElement(DmNameButton, { peer, label: peer.displayName, mayAct: true, onOpen: () => undefined, children: peer.displayName }))}</h1>${html(createElement(ChannelHeadFlags, { channel }))}${html(createElement(DmHeadNote, { member: peer, mayAct: true }))}`
  );
}
/** 에이전트가 함께 있는 대화(#8126): 이름과 대표 단추. 사람이 하나면 그 사람의 얼굴 · 한 마디, 여럿이면 겹친 얼굴과 「N명」이다. */
function seated(id: string, people: RosterMember[], agents: RosterMember[]): string {
  const channel = { id: PLAIN, workspaceId: WS, kind: "dm", muted: false, dmKey: "admitted:x", memberIds: [ME, ...people, ...agents].map((one) => (typeof one === "string" ? one : one.id)) } as Channel;
  const directory = makeDirectory([member(ME, "한지후"), ...people, ...agents]);
  const parts = channelLabelParts(koreanFormatMessage, channel, directory, ME);
  const name = parts.person
    ? html(createElement(DmNameButton, { peer: parts.person, label: parts.text, mayAct: true, onOpen: () => undefined, children: parts.text }))
    : html(createElement(HeadInfoButton, { channel, directory, name: parts.group!.names, members: [] }));
  const control = createElement(DmAgentsButton, {
    workspaceId: WS, channel, directory, selfId: ME, messages: [], membershipRevision: "", agents,
    onChanged: async () => undefined, onSeedMention: () => undefined, focusComposer: () => undefined, focusMenu: () => undefined,
  });
  return frame(
    id,
    html(createElement(ChannelHeadMark, { channel, directory, selfId: ME, mayAct: true })),
    `<h1 class="channel-head-title flex min-w-0 items-center">${name}</h1>${html(control)}${parts.person ? html(createElement(DmHeadNote, { member: parts.person, mayAct: true })) : ""}${parts.group ? html(createElement(GroupHeadNote, { count: parts.group.count })) : ""}`
  );
}
function group(id: string, muted: boolean, second: RosterMember = doyun, firstName = "이서연"): string {
  const first = member(SEOYEON, firstName);
  const channel = { id: PLAIN, workspaceId: WS, kind: "dm", muted, memberIds: [ME, first.id, second.id] } as Channel;
  const directory = makeDirectory([member(ME, "한지후"), first, second]);
  return frame(
    id,
    html(createElement(ChannelHeadMark, { channel, directory, selfId: ME, mayAct: true })),
    `<h1 class="channel-head-title min-w-0 truncate">${html(createElement(HeadInfoButton, { channel, directory, name: firstName + ", " + second.displayName, members: [] }))}</h1>${html(createElement(ChannelHeadFlags, { channel }))}${html(createElement(GroupHeadNote, { count: 3 }))}`
  );
}
function room(id: string, name: string, topic: string, channelId = STARRED, muted = true): string {
  const channel = { id: channelId, workspaceId: WS, kind: "public", name, muted } as Channel;
  return frame(
    id,
    html(createElement(ChannelHeadMark, { channel, directory: makeDirectory([]), selfId: ME, mayAct: true })),
    `<h1 class="channel-head-title min-w-0 truncate">${html(createElement(HeadInfoButton, { channel, directory: makeDirectory([]), name, members: [] }))}</h1>${html(createElement(ChannelHeadFlags, { channel }))}<div class="channel-head-tail"><span data-topic class="channel-head-topic wide-only ms-px flex-1">${topic}</span></div>`,
    154
  );
}

const classesOf = (markup: string) => [...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);
async function page(sections: string, pane: number): Promise<string> {
  const css = await compileTokensCss([...classesOf(sections), "chat-region"]);
  return `<!doctype html><html lang="ko"><head><style>${css} html, body { margin: 0; } .pane { width: ${pane}px; } .tools { flex: none; width: 121px; height: 40px; } .tools[data-tools="154"] { width: 154px; }</style></head><body class="bg-pane text-ink">${sections}</body></html>`;
}

const MOOD = "점심 먹고 두 시쯤 돌아와서 하나씩 답할게요";
const LONG = "김하늘바람별구름이정답고운사람들모임";

describe.skipIf(ENGINES.length === 0)("이름 알약의 자리와 누르는 면 (실제 엔진)", () => {
  it.each(ENGINES)("%s: 얼굴 28 안쪽 6 · 점은 얼굴의 오른쪽 아래 · 겹친 얼굴 6 · # 18 안쪽 14 · 표시 14 · 한 마디 9 · 오른쪽 여백 16", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const sections = [
        dm("on", member(SEOYEON, "이서연")),
        dm("off", member(SEOYEON, "이서연", { online: false })),
        dm("mood", member(SEOYEON, "이서연", { statusEmoji: "🍜", statusText: "점심" }), STARRED, true),
        dm("agent", hermes),
        group("many", true),
        room("room", "디자인", "앱 화면과 아이콘 이야기"),
      ].join("");
      const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await p.setContent(await page(sections, 1108));
      const read = (id: string) => p.evaluate((name) => {
        const root = document.getElementById(name)!;
        const pill = root.querySelector(".channel-head-main")!.getBoundingClientRect();
        const n = (v: number) => Math.round(v * 100) / 100;
        /** 알약의 왼쪽 위에서 이 상자까지와 크기. */
        const at = (el: Element | null | undefined) => { if (!el) return null; const r = el.getBoundingClientRect(); return [n(r.left - pill.left), n(r.top - pill.top), n(r.width), n(r.height)]; };
        const faces = [...root.querySelectorAll('[data-testid="dm-avatar-face"]')];
        const face = faces[0]?.getBoundingClientRect();
        const dot = root.querySelector('[data-testid="head-peer-dot"]')?.getBoundingClientRect();
        // 이름부터 오른쪽 끝까지, 보이는 것들 사이의 틈.
        const name_ = root.querySelector("h1")!;
        const row = [name_, ...root.querySelectorAll(".channel-head-flag svg"), root.querySelector('[data-testid="channel-head-note"] > *') ?? root.querySelector("[data-topic]")].filter((el): el is Element => el !== null).map((el) => el.getBoundingClientRect());
        return {
          height: n(pill.height), faces: faces.map(at), icon: at(root.querySelector('[data-head-icon=""] svg')), name: n(name_.getBoundingClientRect().left - pill.left),
          dot: dot && face ? [n(dot.width), n(face.right - dot.right), n(face.bottom - dot.bottom)] : null,
          gaps: row.slice(1).map((box, i) => n(box.left - row[i]!.right)), end: n(pill.right - row.at(-1)!.right),
          flags: [...root.querySelectorAll(".channel-head-flag svg")].map((el) => [n(el.getBoundingClientRect().width), n(el.getBoundingClientRect().height)]),
        };
      }, id);
      expect(await read("on")).toEqual({ height: 40, faces: [[6, 6, 28, 28]], icon: null, name: 42, dot: [10, 0, 0], gaps: [], end: 16, flags: [] });
      expect(await read("off")).toMatchObject({ faces: [[6, 6, 28, 28]], name: 42, dot: [8, 0, 0], gaps: [9], end: 16 });
      expect(await read("mood")).toMatchObject({ name: 42, dot: [10, 0, 0], gaps: [8, 8, 9], end: 16, flags: [[14, 14], [14, 14]] });
      // 쉬는 비서는 점이 없다: 상태는 부르거나 일할 때만 말한다(#8092).
      expect(await read("agent")).toMatchObject({ faces: [[6, 6, 28, 28]], name: 42, dot: null, gaps: [], end: 16 });
      expect(await read("many")).toMatchObject({ faces: [[6, 8, 24, 24], [24, 8, 24, 24]], name: 56, dot: null, gaps: [8, 9], end: 16, flags: [[14, 14]] });
      expect(await read("room")).toMatchObject({ height: 40, faces: [], icon: [14, 11, 18, 18], name: 40, gaps: [8, 8, 9], end: 16 });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it.each(ENGINES)("%s: 1:1은 알약 전체가 프로필을 여는 단추이고 초점 고리도 알약에 선다. 채널과 폰 폭의 띠는 아니다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await p.setContent(await page([dm("away", member(SEOYEON, "이서연", { presenceStatus: "away" }), STARRED), room("room", "디자인", "이야기")].join(""), 1108));
      /** 알약의 왼쪽 끝 · 얼굴 · 표시 · 오른쪽 끝에서 눌리는 것이 이름 단추인가. */
      const hits = (id: string) => p.evaluate((name) => {
        const pill = document.getElementById(name)!.querySelector(".channel-head-main")!.getBoundingClientRect();
        return [8, 20, pill.width / 2, pill.width - 8].map((x) => document.elementFromPoint(pill.left + x, pill.top + pill.height / 2)?.closest('[data-testid="dm-profile-trigger"]') !== null && document.elementFromPoint(pill.left + x, pill.top + pill.height / 2) !== null);
      }, id);
      expect(await hits("away")).toEqual([true, true, true, true]);
      expect(await hits("room")).toEqual([false, false, false, false]);
      // 올림 · 누름은 글자가 아니라 알약이 입는다: 이름에서 먼 오른쪽 끝을 가리켜도 채움이 바뀐다.
      const pill = (await p.locator("#away .channel-head-main").boundingBox())!;
      const fill = () => p.evaluate(() => getComputedStyle(document.querySelector("#away .channel-head-main")!).backgroundImage);
      const rest = await fill();
      await p.mouse.move(pill.x + pill.width - 8, pill.y + pill.height / 2);
      const over = await fill();
      await p.mouse.down();
      const down = await fill();
      await p.mouse.up();
      await p.mouse.move(0, 400);
      expect([over === rest, down === rest, down === over, await fill()]).toEqual([false, false, false, rest]);
      await p.keyboard.press("Tab");
      await p.evaluate(() => document.querySelector<HTMLElement>('[data-testid="dm-profile-trigger"]')!.focus());
      const ring = await p.evaluate(() => {
        const button = document.querySelector('[data-testid="dm-profile-trigger"]')!;
        const pill = button.closest(".channel-head-main")!.getBoundingClientRect();
        const after = getComputedStyle(button, "::after");
        return { on: [after.outlineStyle, after.outlineWidth], own: getComputedStyle(button).outlineColor, size: [Number.parseFloat(after.width), Number.parseFloat(after.height)], pill: [pill.width, pill.height] };
      });
      expect(ring.on).toEqual(["solid", "2px"]);
      // 글자 둘레에는 고리가 없다(투명).
      expect(ring.own).toMatch(/, 0\)$/);
      expect(ring.size[0]).toBeCloseTo(ring.pill[0]!, 0);
      expect(ring.size[1]).toBeCloseTo(ring.pill[1]!, 0);
      await p.setViewportSize({ width: 500, height: 900 });
      expect((await hits("away"))[1]).toBe(false);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it.each(ENGINES)("%s: 판 368 ~ 504의 어느 폭에서나 한 줄이고, 짧은 이름은 줄지 않으며, 한 마디는 조각으로 남지 않는다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const sections = [
        dm("mood", member(SEOYEON, "이서연", { statusEmoji: "🍜", statusText: MOOD }), STARRED, true),
        dm("away", member(SEOYEON, "이서연", { presenceStatus: "away" })),
        dm("long", member(SEOYEON, LONG, { presenceStatus: "dnd" })),
        dm("both", member(SEOYEON, LONG, { statusEmoji: "🍜", statusText: MOOD })),
        group("many", true),
        group("crowd", false, doyun, LONG),
        room("room", "디자인", "앱 화면과 아이콘 이야기를 모아 두는 곳"),
      ].join("");
      const p = await browser.newPage({ viewport: { width: 1000, height: 900 } });
      await p.setContent(await page(sections, 368));
      for (let pane = 368; pane <= 504; pane += 8) {
        await p.addStyleTag({ content: `.pane { width: ${pane}px; }` });
        const seen = await p.evaluate(() => Object.fromEntries([...document.querySelectorAll(".pane")].map((root) => {
          const main = root.querySelector(".channel-head-main")!.getBoundingClientRect();
          const tools = root.querySelector(".channel-head-tools")!.getBoundingClientRect();
          const name = root.querySelector("h1 button") ?? root.querySelector("h1")!;
          const note = root.querySelector('[data-testid="channel-head-note"]') ?? root.querySelector(".channel-head-tail")!;
          const text = note.querySelector(":scope > *")!;
          const box = note.getBoundingClientRect(), inner = text.getBoundingClientRect();
          // 눈에 보이는 폭: 둘째 줄로 갔거나 자리에서 물러났으면 0.
          const shown = box.width <= 1 || inner.width === 0 || inner.top >= box.bottom - 1 ? 0 : inner.width;
          return [root.id, { row: Math.abs(main.top - tools.top) < 1, overlap: main.right > tools.left + 0.5, whole: name.scrollWidth <= name.clientWidth, shown, full: shown > 0 && text.scrollWidth <= text.clientWidth + 1, em: Number.parseFloat(getComputedStyle(note).fontSize), rest: main.right - name.getBoundingClientRect().right }];
        })));
        for (const [id, m] of Object.entries(seen)) {
          const at = `${pane} ${id}`;
          expect([at, m.row, m.overlap]).toEqual([at, true, false]);
          if (["mood", "away", "room"].includes(id)) expect([at, m.whole]).toEqual([at, true]);
          // 조각 금지: 안 보이거나, 다 보이거나, 세 글자쯤은 된다.
          expect([at, m.shown === 0 || m.full || m.shown >= 3 * m.em - 0.5]).toEqual([at, true]);
        }
        // 이름까지 길어도 상대가 쓴 긴 상태 글은 48을 지킨다.
        expect(seen.both!.shown).toBeGreaterThanOrEqual(47.5);
        // 내가 읽어야 할 상대의 상태는 좁아도 남는다. 토픽과 「N명」은 판 432 밑에서 물러나고, 물러난 자리는 이름이 쓴다(오른쪽 여백 16만 남는다).
        expect([pane, seen.mood!.shown > 0, seen.away!.full]).toEqual([pane, true, true]);
        expect([pane, seen.room!.shown > 0, seen.many!.shown > 0]).toEqual([pane, pane >= 432, pane >= 432]);
        if (pane < 432) expect(seen.crowd!.rest).toBeCloseTo(16, 1);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it.each(ENGINES)("%s: 이름은 프로필, 대표 얼굴과 수는 에이전트 판만 연다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const yun = member(SEOYEON, "이서연");
      const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await p.setContent(await page([seated("one", [yun], [hermes]), seated("two", [yun], [hermes, maru]), seated("four", [yun], [hermes, maru, helper, member("x4", "모아", { kind: "agent" })]), seated("room", [yun, doyun], [hermes])].join(""), 1108));
      const read = (id: string) => p.evaluate((name) => {
        const root = document.getElementById(name)!;
        const box = (el: Element) => el.getBoundingClientRect();
        const n = (v: number) => Math.round(v * 100) / 100;
        const pill = box(root.querySelector(".channel-head-main")!);
        const button = root.querySelector('[data-testid="dm-agents-trigger"]')!;
        const face = box(button.querySelector('[data-testid="member-avatar"]')!);
        const count = button.querySelector("[data-numeric]")!;
        const hit = (x: number) => document.elementFromPoint(x, pill.top + 20)?.closest("button")?.getAttribute("data-testid") ?? null;
        return {
          height: n(pill.height), text: count.textContent, button: n(box(button).height),
          face: [n(face.left - box(button).left), n(face.width), n(face.height)],
          gap: n(box(count).left - face.right), end: n(box(button).right - box(count).right),
          hits: [hit(pill.left + 3), hit(pill.left + 38), hit(face.left + 5), hit(box(count).left + 1)],
        };
      }, id);
      const seat = { height: 40, button: 28, face: [5, 18, 18], gap: 5, end: 9 };
      const mine = ["dm-profile-trigger", "dm-profile-trigger", "dm-agents-trigger", "dm-agents-trigger"];
      for (const [id, text] of [["one", "1"], ["two", "2"], ["four", "4"]] as const)
        expect(await read(id)).toEqual({ ...seat, text, hits: mine });
      expect((await read("room")).hits).toEqual(["head-info-trigger", "head-info-trigger", ...mine.slice(2)]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it.each(ENGINES)("%s: 좁아지면 사람 이름이 줄고 대표 얼굴과 수는 남는다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const p = await browser.newPage({ viewport: { width: 1000, height: 900 } });
      await p.setContent(await page([seated("short", [member(SEOYEON, "이서연")], [helper]), seated("many", [member(SEOYEON, "김하늘바람별")], [helper, hermes, maru]), seated("long", [member(SEOYEON, LONG)], [helper, hermes])].join(""), 368));
      let squeezed = 0;
      for (let pane = 368; pane <= 640; pane += 8) {
        await p.addStyleTag({ content: `.pane { width: ${pane}px; }` });
        const seen = await p.evaluate(() => [...document.querySelectorAll(".pane")].map((root) => {
          const tag = root.querySelector('[data-testid="dm-agents-trigger"]')!;
          const face = tag.querySelector('[data-testid="member-avatar"]')!;
          const count = tag.querySelector("[data-numeric]")!;
          const person = root.querySelector('[data-testid="dm-profile-trigger"]')!;
          const main = root.querySelector(".channel-head-main")!.getBoundingClientRect(), tools = root.querySelector(".channel-head-tools")!.getBoundingClientRect(), box = tag.getBoundingClientRect();
          return { id: root.id, row: Math.abs(main.top - tools.top) < 1, inside: box.right <= main.right + 0.5, high: box.height,
            face: face.getBoundingClientRect().width, more: count.scrollWidth <= count.clientWidth + 1 && count.getBoundingClientRect().right <= box.right,
            personCut: person.scrollWidth > person.clientWidth + 1 };
        }));
        for (const m of seen) {
          const at = `${pane} ${m.id}`;
          expect([at, m.row, m.inside, m.high, m.face, m.more]).toEqual([at, true, true, 28, 18, true]);
          if (m.personCut) squeezed += 1;
        }
        expect([pane, seen[0]!.personCut]).toEqual([pane, false]);
      }
      expect(squeezed).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 60_000);

  // 통화가 선 폰 폭의 단추 묶음은 186이다. 에이전트 단추가 제목의 바닥을 먹으면 이름이 한 글자도 남지 않는다.
  it.each(ENGINES)("%s: 폰 폭에서 통화가 함께 서도 제목 48은 남고 단추는 위아래 44로 눌린다", async (engine) => {
    const browser = await (await import("playwright"))[engine].launch();
    try {
      const sections = [seated("one", [member(SEOYEON, LONG)], [helper]), seated("many", [member(SEOYEON, LONG), doyun], [helper, hermes, maru])].join("");
      const p = await browser.newPage({ viewport: { width: 320, height: 900 } });
      await p.setContent(await page(sections, 320));
      // 앱에서는 앞에 선 서랍 단추(44)가 줄의 높이를 정한다.
      await p.addStyleTag({ content: ".tools { width: 186px; height: 34px; } .channel-head-main { min-height: 44px; }" });
      for (const width of [320, 360, 390, 430]) {
        await p.setViewportSize({ width, height: 900 });
        await p.addStyleTag({ content: `.pane { width: ${width}px; }` });
        for (const m of await p.evaluate(() => [...document.querySelectorAll(".pane")].map((root) => {
          const button = root.querySelector(".head-agents"), box = button?.getBoundingClientRect(), main = root.querySelector(".channel-head-main")!.getBoundingClientRect();
          const hit = (y: number) => box !== undefined && document.elementFromPoint(box.x + box.width / 2, y)?.closest("button") === button;
          return { id: root.id, title: root.querySelector("h1")!.getBoundingClientRect().width, inside: box === undefined || box.right <= main.right + 0.5, tall: box === undefined || (hit(box.top - 7) && hit(box.bottom + 7)) };
        // 390에서 여럿이면 꼭 47.5다. 수의 폭이 글꼴마다 1~3 달라서 맥 글꼴이 없는 기계의 몫을 남긴다.
        }))) expect([width, m.id, m.title >= 44, m.inside, m.tall]).toEqual([width, m.id, true, true, true]);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
