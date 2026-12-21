// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  check: vi.fn(),
  install: vi.fn(),
  relaunch: vi.fn(),
  onProgress: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  appVersion: () => Promise.resolve("0.1.27"),
  desktopUpdater: {
    check: tauri.check,
    install: tauri.install,
    relaunch: tauri.relaunch,
    onProgress: tauri.onProgress,
  },
}));

import { RELEASE_NOTE_0_1_47 } from "@momo/core/features/releaseNotes/notes/v0_1_47";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { RELAUNCH_COUNTDOWN_SECONDS, type UpdateState } from "./model";
import { BEFORE_RELAUNCH_EVENT } from "./relaunchFlush";
import { UpdateButton } from "./UpdateButton";
import {
  checkForUpdate,
  installUpdate,
  resetUpdateStoreForTest,
  seedUpdateStateForTest,
} from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPDATE = {
  version: "0.1.28",
  currentVersion: "0.1.27",
  notes: null,
  publishedAt: null,
};

let root: Root | null = null;
let host: HTMLElement | null = null;

let locale: Awaited<ReturnType<typeof koreanLocale>>;

beforeEach(async () => {
  locale = await koreanLocale();
  resetUpdateStoreForTest();
  for (const fn of Object.values(tauri)) fn.mockReset();
  tauri.onProgress.mockResolvedValue(() => undefined);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.useRealTimers();
});

function mount(props: Parameters<typeof UpdateButton>[0] = {}): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(<LocaleContext.Provider value={locale}><UpdateButton {...props} /></LocaleContext.Provider>);
  });
  return host;
}

const pill = () => document.querySelector<HTMLButtonElement>('[data-testid="update-pill"]');
const card = () => document.querySelector<HTMLElement>('[data-testid="update-card"]');
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function seed(state: UpdateState, countdown: number | null = null) {
  act(() => seedUpdateStateForTest(state, countdown));
}

const installFailed: UpdateState = {
  kind: "failed",
  phase: "install",
  messageKey: "settings.updates.installFailed",
  detail: "boom",
  update: null,
};

describe("업데이트 알약: 상태 → UI (owner 결재 2026-10-16)", () => {
  it("없을 때는 아무것도 그리지 않는다: 아직 모름·확인 중·최신·확인 실패(오프라인)", () => {
    mount();
    for (const state of [
      { kind: "idle" },
      { kind: "checking" },
      { kind: "current" },
      { ...installFailed, phase: "check" },
    ] as UpdateState[]) {
      seed(state);
      expect(pill()).toBeNull();
    }
  });

  it("새 버전: 「업데이트」 알약과 해요체 툴팁, 점은 없다", () => {
    mount();
    seed({ kind: "available", update: UPDATE });
    expect(byId("update-pill-word")?.textContent).toBe("업데이트");
    // 연한 신호색 채움이 보조 단추의 회색 채움 · 올림을 덮는다(class 병합에서 회색이 남지 않는다, #6083).
    expect(pill()?.className).toMatch(/\bbg-signal-soft\b/);
    expect(pill()?.className).not.toMatch(/surface-muted|surface-hover/);
    expect(byId("update-pill-tooltip")?.textContent).toBe(
      "0.1.28로 업데이트할 수 있어요. 누르면 받고 다시 시작해요."
    );
    expect(pill()?.getAttribute("aria-describedby")).toBe(byId("update-pill-tooltip")?.id);
    expect(pill()?.getAttribute("aria-label")).toContain("0.1.28로 업데이트할 수 있어요");
    expect(document.querySelector('[data-testid="update-badge"]')).toBeNull();
    // 닫기·나중에 같은 거절 단추는 어디에도 없다.
    expect(host?.querySelectorAll("button").length).toBe(1);
  });

  it("받는 중: 툴팁이 퍼센트를 말하고, 길이를 모르면 퍼센트가 없다", () => {
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 26, total: 100 });
    expect(byId("update-pill-tooltip")?.textContent).toBe("받는 중 26%");
    seed({ kind: "installing", update: UPDATE, downloaded: 26, total: null });
    expect(byId("update-pill-tooltip")?.textContent).toBe("받는 중이에요.");
  });

  it("설치 실패: 알약이 남아 다시 확인을 권한다", () => {
    mount();
    seed(installFailed);
    expect(pill()).not.toBeNull();
    expect(byId("update-pill-tooltip")?.textContent).toBe(
      "업데이트하지 못했어요. 눌러서 다시 확인해요."
    );
  });
});

describe("알약 세 상태 (#6083, 시안 장면 3)", () => {
  // 접힌 레일(수리 1회차)도 같은 세 상태를 아이콘으로 말한다. 크기를 모르는 받는 중은 낱말이 「새 판 있음」과 같은 「업데이트」라
  // 아이콘(도는 표시)만이 둘을 가른다.
  it.each([
    ["새 판 있음", "row", { kind: "available", update: UPDATE }, "업데이트", /\blucide-arrow-down-to-line\b/],
    ["받는 중", "row", { kind: "installing", update: UPDATE, downloaded: 42, total: 100 }, "42%", /\blucide-loader/],
    ["다시 시작 대기", "row", { kind: "installed", update: UPDATE }, "다시 시작", /\blucide-refresh-cw\b/],
    ["새 판 있음", "rail", { kind: "available", update: UPDATE }, "업데이트", /\blucide-arrow-down-to-line\b/],
    ["받는 중", "rail", { kind: "installing", update: UPDATE, downloaded: 42, total: 100 }, "42%", /\blucide-loader/],
    ["받는 중(크기 모름)", "rail", { kind: "installing", update: UPDATE, downloaded: 42, total: null }, "업데이트", /\blucide-loader/],
    ["다시 시작 대기", "rail", { kind: "installed", update: UPDATE }, "다시 시작", /\blucide-refresh-cw\b/],
  ] as const)("%s(%s): 상태마다 다른 글과 아이콘이다", (_name, placement, state, word, icon) => {
    mount({ placement });
    seed(state as UpdateState);
    expect(byId("update-pill-word")?.textContent).toBe(word);
    // 폭을 잡으려고 겹쳐 둔 보이지 않는 낱말 칸(`aria-hidden`) 밖의, 지금 보이는 아이콘 하나.
    const glyphs = [...(pill()?.querySelectorAll("svg") ?? [])].filter((svg) => svg.closest('[aria-hidden="true"]:not(svg)') === null);
    expect(glyphs).toHaveLength(1);
    expect(glyphs[0]?.getAttribute("class")).toMatch(icon);
  });

  it("접힌 레일: 크기를 모르는 받는 중에도 눌러 카드를 다시 열고, 받기를 새로 시작하지 않는다", () => {
    mount({ placement: "rail" });
    seed({ kind: "installing", update: UPDATE, downloaded: 42, total: null });
    act(() => pill()?.click());
    expect(card()?.getAttribute("data-update-state")).toBe("installing");
    expect(tauri.install).not.toHaveBeenCalled();
  });
});

describe("업데이트 카드", () => {
  it("첫 줄은 「지금 판 → 새 판」, 새 판의 소식이 있으면 바뀐 점을 세 줄까지, 없으면 그 묶음이 없다 (#6083)", () => {
    const [first, second, ...rest] = RELEASE_NOTE_0_1_47.items;
    const note = { ...RELEASE_NOTE_0_1_47, version: "0.1.28", items: [first, { ...second, kind: "fix" as const }, ...rest] };
    mount({ notes: [note] });
    // 받는 중에 눌러 연다(받기를 새로 시작하지 않는다).
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    act(() => pill()?.click());
    expect(byId("update-card-title")?.textContent).toBe("0.1.27 → 0.1.28");
    const lines = [...(byId("update-card-changes")?.querySelectorAll("li") ?? [])];
    expect(lines.map((li) => li.textContent)).toEqual(note.items.slice(0, 3).map((item) => koreanFormatMessage(item.title)));
    expect(lines.map((li) => li.getAttribute("data-change-kind"))).toEqual(["new", "fix", "new"]);
    act(() => root?.unmount());
    root = null;
    host?.remove();
    // 이 앱에 새 판의 소식이 없다(실제 업데이트의 보통 경우): 바뀐 점 묶음은 그리지 않는다.
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    act(() => pill()?.click());
    expect(card()).not.toBeNull();
    expect(byId("update-card-changes")).toBeNull();
  });

  it("새 버전 알약을 누르면 받기를 시작하고 카드가 게이지를 보인다", async () => {
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    mount();
    seed({ kind: "available", update: UPDATE });
    await act(async () => {
      pill()?.click();
      await Promise.resolve();
    });
    expect(tauri.install).toHaveBeenCalledTimes(1);
    expect(card()).not.toBeNull();
    expect(byId("update-card-title")?.textContent).toBe("0.1.27 → 0.1.28");
    expect(byId("update-card-subline")?.textContent).toBe("앱은 그대로 쓸 수 있어요");
    // 툴팁은 카드가 열리면 물러난다.
    expect(byId("update-pill-tooltip")).toBeNull();
  });

  it("게이지: 길이를 알면 value/max 속성, 모르면 value 없는 불확정 막대", () => {
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 11_100_000, total: 42_600_000 });
    act(() => pill()?.click());
    const bar = () => card()?.querySelector("progress") as HTMLProgressElement;
    expect(bar().getAttribute("value")).toBe("11100000");
    expect(bar().getAttribute("max")).toBe("42600000");
    expect(card()?.textContent).toContain("11.1 / 42.6 MB");
    expect(card()?.textContent).toContain("26%");
    // CSP: 인라인 스타일이 없다.
    expect(card()?.querySelector("[style]")).toBeNull();
    seed({ kind: "installing", update: UPDATE, downloaded: 3_000_000, total: null });
    expect(bar().hasAttribute("value")).toBe(false);
    expect(card()?.textContent).not.toContain("%");
  });

  it("카드는 롤 dialog 이고 열리면 초점이 카드 안으로 간다", async () => {
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    await act(async () => {
      pill()?.click();
      await Promise.resolve();
    });
    expect(card()?.getAttribute("role")).toBe("dialog");
    expect(card()?.getAttribute("aria-label")).toBe("앱 업데이트");
    expect(card()?.contains(document.activeElement)).toBe(true);
  });

  it("실패: 이유 줄과 「다시 확인」, 누르면 checkForUpdate 를 부른다", async () => {
    tauri.check.mockResolvedValue(null);
    mount();
    seed(installFailed);
    act(() => pill()?.click());
    expect(byId("update-card-title")?.textContent).toBe("업데이트하지 못했어요");
    expect(byId("update-card-subline")?.textContent).toContain("그대로예요");
    await act(async () => {
      byId("update-card-recheck")?.click();
      await Promise.resolve();
    });
    expect(tauri.check).toHaveBeenCalledTimes(1);
  });

  it("다시 확인이 또 실패해도(오프라인) 카드는 열린 채 결과를 보인다", async () => {
    tauri.check.mockRejectedValue(new Error("offline"));
    mount();
    seed(installFailed);
    act(() => pill()?.click());
    await act(async () => {
      await checkForUpdate();
    });
    expect(card()).not.toBeNull();
    expect(byId("update-card-title")?.textContent).toBe("업데이트하지 못했어요");
  });
});

describe("대상 판의 피드 소식", () => {
  const ko = ["첫 소식", "둘째 소식", "셋째 소식"];
  const en = ["First change", "Second change", "Third change"];

  async function openFeed(oortNotes: unknown, korean = false, bundled = false) {
    const version = "0.1.49";
    tauri.check.mockResolvedValue({ ...UPDATE, version, currentVersion: "0.1.48", oortNotes });
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    if (!korean) await locale.setPreference("en-US");
    const notes = bundled ? [{ ...RELEASE_NOTE_0_1_47, version }] : [];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(
      <LocaleContext.Provider value={locale}>
        <MemoryRouter><UpdateButton notes={notes} /></MemoryRouter>
      </LocaleContext.Provider>
    ));
    await act(async () => { await checkForUpdate(); });
    await act(async () => { pill()?.click(); });
    expect(byId("update-card-title")?.textContent).toBe("0.1.48 → 0.1.49");
    return byId("update-card-changes");
  }

  it.each([true, false])("설치된 판에 없는 새 소식 세 줄을 현재 언어로 읽는다 (한국어 %s)", async korean => {
    const group = await openFeed({ v: 1, ko, en }, korean);
    expect(Array.from(group?.querySelectorAll("li") ?? [], li => li.textContent)).toEqual(korean ? ko : en);
    expect(byId("update-card-see-all")).not.toBeNull();
  });

  it("한국어가 없으면 영어를 쓰고, 피드 소식을 같은 판의 묶음보다 먼저 글자로만 그린다", async () => {
    const markup = "<b>News</b> [details](https://example.org)";
    const group = await openFeed({ v: 1, en: [markup, "One\r\nTwo\u202e\u0007!"] }, true, true);
    expect(Array.from(group?.querySelectorAll("li") ?? [], li => li.textContent)).toEqual([markup, "One Two!"]);
    expect(group?.querySelector("li b, li a")).toBeNull();
  });

  it.each([
    ["문자열", JSON.stringify({ v: 1, en })],
    ["null", null],
    ["모르는 판", { v: 2, en }],
    ["배열 아님", { v: 1, en, ko: "소식" }],
    ["문자열 아닌 원소", { v: 1, en, ko: [3] }],
    ["빈 배열", { v: 1, en: [] }],
    ["정리하면 빈 줄", { v: 1, en: ["\u2066"] }],
    ["네 줄", { v: 1, en: [...en, "Fourth"] }],
    ["121자", { v: 1, en: ["가".repeat(121)] }],
    ["4096바이트 초과", { v: 1, en, extra: "가".repeat(1400) }],
  ])("%s이면 같은 판의 묶음이 있어도 바뀐 점과 전체 보기를 모두 생략한다", async (_name, data) => {
    expect(await openFeed(data, false, true)).toBeNull();
    expect(byId("update-card-see-all")).toBeNull();
  });
});

describe("카드의 「전체 보기」 (#6083)", () => {
  it("카드를 닫고 설정의 업데이트 소식으로 간다", () => {
    const note = { ...RELEASE_NOTE_0_1_47, version: "0.1.28" };
    let at = "";
    function Where() {
      const location = useLocation();
      at = location.pathname + location.search;
      return null;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        createElement(MemoryRouter, { initialEntries: ["/channels"] }, createElement(UpdateButton, { notes: [note] }), createElement(Where))
      );
    });
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    act(() => pill()?.click());
    expect(at).toBe("/channels");
    act(() => byId("update-card-see-all")?.click());
    expect(at).toBe("/settings?section=releaseNotes");
    expect(card()).toBeNull();
  });
});

describe("자동 다시 시작 (store 가 시계를 쥔다)", () => {
  async function finishInstall() {
    tauri.check.mockResolvedValue(UPDATE);
    tauri.install.mockResolvedValue(undefined);
    await act(async () => {
      await checkForUpdate();
      await installUpdate();
    });
  }

  it("설치가 끝나면 3초 카운트다운 뒤에 한 번 다시 시작한다", async () => {
    vi.useFakeTimers();
    mount();
    await finishInstall();
    expect(RELAUNCH_COUNTDOWN_SECONDS).toBe(3);
    expect(byId("update-card-title")?.textContent).toBe("곧 다시 시작돼요");
    expect(byId("update-card-subline")?.textContent).toContain("3초 뒤");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(byId("update-card-subline")?.textContent).toContain("2초 뒤");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(tauri.relaunch).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
  });

  it("「지금」은 기다리지 않고 한 번만 다시 시작하고 남은 시계를 치운다", async () => {
    vi.useFakeTimers();
    mount();
    await finishInstall();
    await act(async () => {
      byId("update-card-now")?.click();
      await Promise.resolve();
    });
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
  });

  it("카드를 닫으면 설치 직후 3초 카운트다운도 멈추고 「지금」만 남는다(#5661 수리 3회차: 한 카드에 한 규칙)", async () => {
    vi.useFakeTimers();
    mount();
    await finishInstall();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(tauri.relaunch).not.toHaveBeenCalled();
    act(() => pill()?.click());
    expect(byId("update-card-title")?.textContent).toBe("다시 시작해 주세요");
    expect(byId("update-card-now")).not.toBeNull();
  });

  it("다시 시작하기 전에 쓰던 글을 저장하라는 신호를 먼저, 동기로 보낸다", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const onFlush = () => order.push("flush");
    window.addEventListener(BEFORE_RELAUNCH_EVENT, onFlush);
    tauri.relaunch.mockImplementation(async () => {
      order.push("relaunch");
    });
    mount();
    await finishInstall();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    window.removeEventListener(BEFORE_RELAUNCH_EVENT, onFlush);
    expect(order).toEqual(["flush", "relaunch"]);
  });

  it("다시 시작이 실패하면 설치 상태와 「지금」을 남긴다", async () => {
    vi.useFakeTimers();
    tauri.relaunch.mockRejectedValue(new Error("nope"));
    mount();
    await finishInstall();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(byId("update-card-title")?.textContent).toBe("다시 시작해 주세요");
    expect(byId("update-card-now")).not.toBeNull();
  });
});
