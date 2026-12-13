// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Huddle, RosterMember } from "@momo/core/lib/api";
import type { HuddleRecord } from "@momo/core/features/huddles/huddleModel";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import type { Directory } from "@/features/workspace/useWorkspace";
import { publishHuddleChannel, resetHuddleChannelStoreForTest } from "./huddleChannelStore";
import { HuddleRecordRow } from "./HuddleRecordRow";

// #2766 — 기록 글 카드의 세로 구조(시안 19 `.hrec`), 얼굴 겹침 완화(-ms-1), 허들 id 일치, 종료 시 타이머 정리.

const call = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./huddleSession", () => ({ useOptionalHuddleSession: () => call.value }));

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;

beforeAll(async () => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

const CH = "00000000-0000-7000-8000-000000000201";
const HUDDLE_A = "00000000-0000-7000-8000-000000000643";
const HUDDLE_B = "00000000-0000-7000-8000-000000000644";
const MSG = { id: "00000000-0000-7000-8000-000000000701", seq: 10, channelId: CH };

function makeDirectory(count: number): Directory {
  const members: RosterMember[] = [];
  const byId = new Map<string, RosterMember>();
  for (let i = 0; i < count; i += 1) {
    const id = `m${i}`;
    const member = {
      id,
      displayName: i === 0 ? "개설자 테스트 이름" : `팀원 ${i}`,
      kind: "human",
      avatarUrl: null,
    } as unknown as RosterMember;
    members.push(member);
    byId.set(id, member);
  }
  return { members, byId, ambiguousNames: new Set() };
}

function makeHuddle(id: string, count: number): Huddle {
  return {
    id,
    workspaceId: "00000000-0000-7000-8000-000000000001",
    channelId: CH,
    startedBy: "m0",
    startedAtMs: Date.now() - 60_000,
    participants: Array.from({ length: count }, (_, i) => ({
      memberId: `m${i}`,
      displayName: `팀원 ${i}`,
      joinedAtMs: i,
    })),
  } as unknown as Huddle;
}

function makeRecord(overrides: Partial<HuddleRecord> = {}): HuddleRecord {
  return {
    huddleId: HUDDLE_A,
    state: "live",
    startedBy: "m0",
    startedAtMs: Date.now() - 60_000,
    durationSeconds: null,
    participantCount: 2,
    participantIds: ["m0", "m1"],
    ...overrides,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function renderRow(record: HuddleRecord, directory: Directory = makeDirectory(16)) {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(HuddleRecordRow, {
          message: MSG,
          record,
          directory,
        }),
      })
    );
  });
  return host;
}

beforeEach(() => {
  resetHuddleChannelStoreForTest();
  call.value = {
    session: null,
    busy: null,
    startOrJoin: vi.fn(),
  };
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  resetHuddleChannelStoreForTest();
  vi.restoreAllMocks();
});

describe("HuddleRecordRow — 시안 19 세로 카드 · 공용 알약 · 가득 참 · 허들 id 일치 (#2766 · #6447)", () => {
  it("참가 가능한 카드의 참가 단추는 머리와 같은 초록 알약(헤드폰 + 글자, text-meta)이다", () => {
    const startOrJoin = vi.fn();
    call.value = { session: null, busy: null, startOrJoin };
    const huddle = makeHuddle(HUDDLE_A, 2);
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: huddle,
      joined: false,
      offline: false,
    });
    const el = renderRow(makeRecord({ participantCount: 2, participantIds: ["m0", "m1"] }));
    expect(el.querySelector('[data-testid="huddle-record-count"]')?.textContent).toBe("2명 참가 중");

    const footer = el.querySelector('[data-testid="huddle-record-footer"]');
    const join = footer?.querySelector('[data-testid="huddle-record-join"]') as HTMLButtonElement | null;
    expect(join).not.toBeNull();
    expect(join?.textContent).toBe("참가");
    expect(join?.getAttribute("aria-label")).toBe("허들 참가");
    expect(join?.querySelector("svg")).not.toBeNull();
    expect(join?.className).toContain("bg-ok");
    expect(join?.className).toContain("text-surface");
    expect(join?.className).toContain("rounded-button");
    expect(join?.className).toContain("text-meta");
    expect(join?.className).not.toContain("text-code");
    expect(join?.className).toContain("focus-ring-on-primary");
    expect(join?.className).not.toContain("channel-head-join-pill");
    expect(join?.closest(".ms-auto")).not.toBeNull();

    act(() => {
      join?.click();
    });
    expect(startOrJoin).toHaveBeenCalledWith(CH, huddle);
  });

  it("15명 가득 찬 허들: 작은 글은 「15명 · 가득 찼어요」, 잠긴 알약은 머리와 같이 초점이 가고 이유를 읽는다", () => {
    const startOrJoin = vi.fn();
    call.value = { session: null, busy: null, startOrJoin };
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: makeHuddle(HUDDLE_A, 15),
      joined: false,
      offline: false,
    });
    const el = renderRow(makeRecord({ participantCount: 15, participantIds: ["m0", "m1", "m2"] }));
    const card = el.querySelector('[data-testid="huddle-record-card"]') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.className).toContain("flex-col");
    expect(card?.className).toContain("max-w-pane");
    expect(card?.className).toContain("bg-surface");
    expect(card?.className).toContain("gap-2");

    const title = el.querySelector('[data-testid="huddle-record-title"]');
    expect(title?.textContent).toBe("개설자 테스트 이름 님이 허들을 시작했어요");
    expect(title?.className).toContain("break-keep");
    expect(title?.className).not.toContain("truncate");

    expect(el.querySelector('[data-testid="huddle-record-count"]')?.textContent).toBe("15명 · 가득 찼어요");
    expect(el.querySelector('[data-testid="huddle-record-more"]')?.textContent).toBe("+12");

    const footer = el.querySelector('[data-testid="huddle-record-footer"]');
    expect(footer).not.toBeNull();
    const faces = footer?.querySelector('[data-testid="huddle-record-faces"]');
    expect(faces).not.toBeNull();
    const avatars = faces?.querySelectorAll(".ring-surface") ?? [];
    expect(avatars.length).toBe(3);
    expect(avatars[1]?.className).toContain("-ms-1");
    expect(avatars[1]?.className).not.toContain("-ms-2");

    const join = footer?.querySelector('[data-testid="huddle-record-join"]') as HTMLButtonElement | null;
    expect(join).not.toBeNull();
    // 머리의 잠긴 알약과 같은 방식: HTML disabled 대신 aria-disabled로 초점과 이유 낭독을 지킨다.
    expect(join?.disabled).toBe(false);
    expect(join?.getAttribute("aria-disabled")).toBe("true");
    expect(join?.getAttribute("data-huddle-locked")).toBe("true");
    expect(join?.getAttribute("aria-label")).toBe("가득 찼어요");
    expect(join?.querySelector("svg")).not.toBeNull();
    expect(join?.textContent).toBe("가득 찼어요");
    expect(join?.className).toContain("text-meta");
    expect(join?.className).not.toContain("text-code");
    expect(join?.closest(".ms-auto")).not.toBeNull();
    act(() => {
      join?.click();
    });
    expect(startOrJoin).not.toHaveBeenCalled();
  });

  it("참가자 목록에 같은 id가 중복돼도 React 중복 키 경고 없이 얼굴을 그린다", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: null,
      joined: false,
      offline: false,
    });
    const el = renderRow(makeRecord({ participantCount: 2, participantIds: ["m0", "m0"] }));
    expect(el.querySelector('[data-testid="huddle-record-faces"]')?.querySelectorAll(".ring-surface").length).toBe(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("같은 채널의 다른 허들에 참가 중일 때 옛 기록 글이 참가 중으로 표시되지 않는다", () => {
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: makeHuddle(HUDDLE_B, 2),
      joined: true,
      offline: false,
    });
    call.value = {
      session: {
        channelId: CH,
        phase: "joined",
        huddle: makeHuddle(HUDDLE_B, 2),
      },
      busy: null,
      startOrJoin: vi.fn(),
    };
    const el = renderRow(makeRecord({ huddleId: HUDDLE_A }));
    expect(el.querySelector('[data-testid="huddle-record-joined"]')).toBeNull();
    expect(el.querySelector('[data-testid="huddle-record-join"]')).toBeNull();
  });

  it("같은 허들에 참가 중이면 아랫줄 오른쪽에 참가 중 표시가 선다", () => {
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: makeHuddle(HUDDLE_A, 2),
      joined: true,
      offline: false,
    });
    const el = renderRow(makeRecord({ huddleId: HUDDLE_A }));
    expect(el.querySelector('[data-testid="huddle-record-joined"]')?.textContent).toBe("참가 중");
    expect(el.querySelector('[data-testid="huddle-record-join"]')).toBeNull();
  });

  it("live에서 ended로 바뀌면 지난 시간 타이머를 정리하고 한 줄 요약으로 전환한다", () => {
    const clearSpy = vi.spyOn(window, "clearInterval");
    publishHuddleChannel({
      channelId: CH,
      status: "ready",
      active: makeHuddle(HUDDLE_A, 2),
      joined: false,
      offline: false,
    });
    const el = renderRow(makeRecord({ state: "live" }));
    expect(el.querySelector('[data-testid="huddle-record-elapsed"]')).not.toBeNull();

    renderRow(makeRecord({ state: "ended", durationSeconds: 1920, participantCount: 4 }));
    expect(clearSpy).toHaveBeenCalled();
    expect(el.querySelector('[data-testid="huddle-record-elapsed"]')).toBeNull();
    expect(el.querySelector('[data-testid="huddle-record-line"]')?.textContent).toBe(
      "허들 · 32분 · 참가자 4"
    );
  });
});
