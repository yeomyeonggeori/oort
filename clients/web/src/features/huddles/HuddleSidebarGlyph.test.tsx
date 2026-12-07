// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Huddle } from "@momo/core/lib/api";
import {
  initialHuddleProjection,
  reduceHuddleProjection,
} from "@momo/core/features/huddles/huddleModel";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { publishHuddleChannel, resetHuddleChannelStoreForTest } from "./huddleChannelStore";
import { HuddleSidebarGlyph } from "./HuddleSidebarGlyph";

// #2766 — 사이드바 표지의 정본 우선순위: 내 통화 세션 > 열린 채널의 준비된 투영 > 채널 목록의 active_huddle.

const call = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./huddleSession", () => ({ useOptionalHuddleSession: () => call.value }));

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;

beforeAll(async () => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

const CH_OPEN = "00000000-0000-7000-8000-000000000201";
const CH_OTHER = "00000000-0000-7000-8000-000000000202";
const HUDDLE_ID = "00000000-0000-7000-8000-000000000643";
const STARTED_AT = "2026-12-06T01:02:03.000Z";

function makeHuddle(channelId: string, n: number): Huddle {
  return {
    id: HUDDLE_ID,
    workspaceId: "00000000-0000-7000-8000-000000000001",
    channelId,
    startedBy: "m0",
    startedAtMs: Date.parse(STARTED_AT),
    participants: Array.from({ length: n }, (_, i) => ({
      memberId: `m${i}`,
      displayName: `팀원 ${i + 1}`,
      joinedAtMs: i,
    })),
  } as unknown as Huddle;
}

function makeChannel(id: string, activeCount: number | null): Pick<Channel, "id" | "active_huddle"> {
  return {
    id,
    active_huddle:
      activeCount === null
        ? null
        : {
            huddle_id: HUDDLE_ID,
            started_at: STARTED_AT,
            participant_count: activeCount,
            member_ids: Array.from({ length: Math.min(activeCount, 3) }, (_, i) => `m${i}`),
          },
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(channel: Pick<Channel, "id" | "active_huddle">): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(HuddleSidebarGlyph, { channel }),
      })
    );
  });
  return host;
}

beforeEach(() => {
  resetHuddleChannelStoreForTest();
  call.value = { session: null };
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  resetHuddleChannelStoreForTest();
});

describe("HuddleSidebarGlyph: 실시간 투영 우선순위 (#2766)", () => {
  it("참가 뒤에는 오래된 목록 캐시(1명)보다 통화 세션의 인원(2명)을 먼저 쓴다", () => {
    call.value = {
      session: {
        channelId: CH_OPEN,
        phase: "joined",
        huddle: makeHuddle(CH_OPEN, 2),
      },
    };
    const el = mount(makeChannel(CH_OPEN, 1));
    const glyph = el.querySelector('[data-testid="sidebar-huddle"]');
    expect(glyph).not.toBeNull();
    expect(glyph?.getAttribute("data-joined")).toBe("true");
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')?.textContent).toBe("2");
    expect(glyph?.querySelector(".sr-only")?.textContent).toBe("참가 중 · 2명");
  });

  it("열린 채널의 허들이 끝나면 목록의 오래된 active_huddle이 남아 있어도 표지를 바로 지운다", () => {
    publishHuddleChannel({
      channelId: CH_OPEN,
      status: "ready",
      active: makeHuddle(CH_OPEN, 1),
      joined: false,
      offline: false,
    });
    const el = mount(makeChannel(CH_OPEN, 1));
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')?.textContent).toBe("1");

    // 허들이 끝나 투영이 null이 됐지만 채널 목록(active_huddle)은 아직 재조회 전이다.
    act(() => {
      publishHuddleChannel({
        channelId: CH_OPEN,
        status: "ready",
        active: null,
        joined: false,
        offline: false,
      });
    });
    expect(el.querySelector('[data-testid="sidebar-huddle"]')).toBeNull();
  });

  it("열린 채널의 준비된 투영 인원이 바뀌면 오래된 목록 캐시보다 투영 인원을 따른다", () => {
    publishHuddleChannel({
      channelId: CH_OPEN,
      status: "ready",
      active: makeHuddle(CH_OPEN, 4),
      joined: false,
      offline: false,
    });
    const el = mount(makeChannel(CH_OPEN, 1));
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')?.textContent).toBe("4");
    expect(el.querySelector('[data-testid="sidebar-huddle"]')?.getAttribute("data-joined")).toBeNull();
  });

  it("열려 있지 않은 다른 채널은 목록의 active_huddle 값을 그대로 쓴다", () => {
    publishHuddleChannel({
      channelId: CH_OPEN,
      status: "ready",
      active: null,
      joined: false,
      offline: false,
    });
    const el = mount(makeChannel(CH_OTHER, 3));
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')?.textContent).toBe("3");
    expect(el.querySelector('[data-testid="sidebar-huddle"]')?.getAttribute("data-joined")).toBeNull();
  });

  it("열린 채널 투영이 아직 loading 중이면 목록의 active_huddle로 깜빡임 없이 표시한다", () => {
    publishHuddleChannel({
      channelId: CH_OPEN,
      status: "loading",
      active: null,
      joined: false,
      offline: false,
    });
    const el = mount(makeChannel(CH_OPEN, 2));
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')?.textContent).toBe("2");
  });

  it("참가 중인데 세션 투영이 아직 비어 있으면 7개 언어가 채워진 huddles.control.live로 낭독한다", () => {
    call.value = {
      session: {
        channelId: CH_OTHER,
        phase: "joined",
        huddle: null,
      },
    };
    const el = mount(makeChannel(CH_OTHER, null));
    expect(el.querySelector('[data-testid="sidebar-huddle-count"]')).toBeNull();
    expect(el.querySelector(".sr-only")?.textContent).toBe("통화 중");
  });

  it("한 번 준비된 채널은 다시 읽는 동안(load-started)에도 오래된 목록 값으로 잠깐 돌아가지 않는다 (#6447)", () => {
    let state = initialHuddleProjection(CH_OPEN);
    state = reduceHuddleProjection(state, { type: "load-started", requestId: 1 });
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 1,
      huddle: makeHuddle(CH_OPEN, 1),
    });
    // 허들이 끝나 투영이 null이 됐지만 채널 목록(active_huddle)에는 아직 1명이 남아 있다.
    state = reduceHuddleProjection(state, { type: "huddle-ended", huddleId: HUDDLE_ID });
    publishHuddleChannel({
      channelId: CH_OPEN,
      status: state.status,
      active: state.active,
      joined: false,
      offline: false,
    });
    const el = mount(makeChannel(CH_OPEN, 1));
    expect(el.querySelector('[data-testid="sidebar-huddle"]')).toBeNull();

    // 재동기화 등으로 다시 읽기(load-started)가 진행되는 동안에도 준비된 null을 지켜 목록 값(1)이 깜빡이지 않는다.
    state = reduceHuddleProjection(state, { type: "load-started", requestId: 2 });
    act(() => {
      publishHuddleChannel({
        channelId: CH_OPEN,
        status: state.status,
        refreshing: state.refreshing,
        active: state.active,
        joined: false,
        offline: false,
      });
    });
    expect(state.status).toBe("ready");
    expect(state.refreshing).toBe(true);
    expect(el.querySelector('[data-testid="sidebar-huddle"]')).toBeNull();
  });
});
