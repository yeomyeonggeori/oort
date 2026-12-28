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
  invoke: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  // 앱 아이콘을 읽는 길(#8158, `tauriAppIcon.ts`).
  isMacDesktop: () => true,
  invoke: tauri.invoke,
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
import { tooltipTextOf } from "@/design/ui/tooltipTestKit";
import { APP_ICON_LOOK } from "@/features/appIcon/appIconLook";
import { resetAppIconsForTest, wearAppIcon } from "@/features/appIcon/appIconStore";
import type { UpdateState } from "./model";
import { UpdateButton } from "./UpdateButton";
import {
  checkForUpdate,
  resetUpdateStoreForTest,
  seedUpdateStateForTest,
  updateCardDismissed,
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
  resetAppIconsForTest();
  for (const fn of Object.values(tauri)) fn.mockReset();
  tauri.onProgress.mockResolvedValue(() => undefined);
  tauri.invoke.mockResolvedValue(null);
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

/** 줄마다 선 Lucide 그림의 이름. */
const glyphsOf = (lines: Element[]) => lines.map((li) => /\blucide-([\w-]+)/.exec(li.querySelector("svg")?.getAttribute("class") ?? "")?.[1]);
const pill = () => document.querySelector<HTMLButtonElement>('[data-testid="update-pill"]');
const card = () => document.querySelector<HTMLElement>('[data-testid="update-card"]');
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function seed(state: UpdateState) {
  act(() => seedUpdateStateForTest(state));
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
    // 자리와 폭(찾기 칸과 같은 폭, 접으면 44 × 36)은 `WorkspaceRail.multi.browser.test.ts`가 실제 브라우저에서 잰다.
    expect(tooltipTextOf(pill()!)).toBe("0.1.28로 업데이트할 수 있어요. 누르면 받고, 다시 시작할지 물어봐요.");
    expect(pill()?.getAttribute("aria-label")).toBe("업데이트. 0.1.28로 업데이트할 수 있어요. 누르면 받고, 다시 시작할지 물어봐요.");
    expect(document.querySelector('[data-testid="update-badge"]')).toBeNull();
    // 받기 전에는 닫기·나중에 같은 거절 단추가 없다.
    expect(host?.querySelectorAll("button").length).toBe(1);
  });

  it("받는 중: 툴팁이 퍼센트를 말하고, 길이를 모르면 퍼센트가 없다", () => {
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 26, total: 100 });
    expect(tooltipTextOf(pill()!)).toBe("받는 중 26%");
    seed({ kind: "installing", update: UPDATE, downloaded: 26, total: null });
    expect(tooltipTextOf(pill()!)).toBe("받는 중이에요.");
  });

  it("설치 실패: 알약이 남아 다시 확인을 권한다", () => {
    mount();
    seed(installFailed);
    expect(pill()).not.toBeNull();
    expect(tooltipTextOf(pill()!)).toBe("업데이트하지 못했어요. 눌러서 다시 확인해요.");
  });
});

describe("단추 네 상태 × 펼침 · 접음 (#6083, #8126 물음 ③ C)", () => {
  const known: UpdateState = { kind: "installing", update: UPDATE, downloaded: 42, total: 100 };
  const unknown: UpdateState = { kind: "installing", update: UPDATE, downloaded: 42, total: null };
  // 접은 칸에는 하나만 선다(그림, 받는 중이면 퍼센트). 크기를 모르는 받는 중에는 차오를 면도 퍼센트도 없어 도는 표시만이 「새 판 있음」과 가른다.
  it.each([
    ["새 판 있음", "row", { kind: "available", update: UPDATE }, "업데이트", null, /\blucide-arrow-down-to-line\b/, null, "0.1.28로 업데이트할 수 있어요"],
    ["받는 중", "row", known, "받는 중", "42%", /\blucide-arrow-down-to-line\b/, "42/100", "받는 중 42%"],
    ["받는 중(크기 모름)", "row", unknown, "받는 중", null, /\blucide-loader/, null, "받는 중이에요."],
    ["다시 시작 대기", "row", { kind: "installed", update: UPDATE }, "다시 시작", null, /\blucide-refresh-cw\b/, null, "설치를 마쳤어요"],
    ["새 판 있음", "rail", { kind: "available", update: UPDATE }, null, null, /\blucide-arrow-down-to-line\b/, null, "0.1.28로 업데이트할 수 있어요"],
    ["받는 중", "rail", known, null, "42%", null, "42/100", "받는 중 42%"],
    ["받는 중(크기 모름)", "rail", unknown, null, null, /\blucide-loader/, null, "받는 중이에요."],
    ["다시 시작 대기", "rail", { kind: "installed", update: UPDATE }, null, null, /\blucide-refresh-cw\b/, null, "설치를 마쳤어요"],
  ] as const)("%s(%s): 글 · 퍼센트 · 그림 · 차오르는 면 · 낭독 이름", (_name, placement, state, word, amount, icon, fill, spoken) => {
    mount({ placement });
    seed(state as UpdateState);
    expect(byId("update-pill-word")?.textContent ?? null).toBe(word);
    expect(byId("update-pill-amount")?.textContent ?? null).toBe(amount);
    const glyphs = [...(pill()?.querySelectorAll("svg") ?? [])].map((svg) => svg.getAttribute("class") ?? "");
    expect(glyphs).toHaveLength(icon === null ? 0 : 1);
    if (icon !== null) expect(glyphs[0]).toMatch(icon);
    const bar = pill()?.querySelector("progress");
    expect(bar ? `${bar.getAttribute("value")}/${bar.getAttribute("max")}` : null).toBe(fill);
    // 인라인 스타일이 없다(CSP). 접은 칸에는 글이 없으므로 이름이 늘 상태를 말한다.
    expect(pill()?.querySelector("[style]")).toBeNull();
    expect(pill()?.getAttribute("aria-label")).toContain(`업데이트. ${spoken}`);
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
  it("첫 줄은 「새 버전」과 그 판, 새 판의 소식이 있으면 바뀐 점을 세 줄까지, 없으면 그 묶음이 없다 (#6083)", () => {
    const [first, second, ...rest] = RELEASE_NOTE_0_1_47.items;
    const note = { ...RELEASE_NOTE_0_1_47, version: "0.1.28", items: [first, { ...second, kind: "fix" as const }, ...rest] };
    mount({ notes: [note] });
    // 받는 중에 눌러 연다(받기를 새로 시작하지 않는다).
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    act(() => pill()?.click());
    expect(byId("update-card-title")?.textContent).toBe("새 버전 0.1.28");
    const lines = [...(byId("update-card-changes")?.querySelectorAll("li") ?? [])];
    expect(lines.map((li) => li.textContent)).toEqual(note.items.slice(0, 3).map((item) => koreanFormatMessage(item.title)));
    expect(lines.map((li) => li.getAttribute("data-change-kind"))).toEqual(["new", "fix", "new"]);
    expect(glyphsOf(lines)).toEqual(["sparkles", "check", "sparkles"]);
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

  it("새 버전 알약을 누르면 받기를 시작하고 카드의 오른쪽 단추가 받는 중을 말한다", async () => {
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    mount();
    seed({ kind: "available", update: UPDATE });
    await act(async () => {
      pill()?.click();
      await Promise.resolve();
    });
    expect(tauri.install).toHaveBeenCalledTimes(1);
    expect(card()).not.toBeNull();
    expect(byId("update-card-title")?.textContent).toBe("새 버전 0.1.28");
    expect(byId("update-card-subline")?.textContent).toBe("쓰던 글은 그대로 남아요");
    expect(byId("update-card-later")?.textContent).toBe("닫기");
    expect(byId("update-card-wait")?.textContent).toBe("받는 중");
    expect(byId("update-card-wait")?.getAttribute("aria-disabled")).toBe("true");
    // 툴팁은 카드가 열리면 물러난다.
    expect(tooltipTextOf(pill()!)).toBeNull();
  });

  it("차오르는 단추: 길이를 알면 value/max 속성과 퍼센트, 모르면 value 없는 불확정 막대. 받은 용량은 적지 않는다 (#8126)", () => {
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 11_100_000, total: 42_600_000 });
    act(() => pill()?.click());
    const bar = () => byId("update-card-wait")?.querySelector("progress") as HTMLProgressElement;
    expect(bar().getAttribute("value")).toBe("11100000");
    expect(bar().getAttribute("max")).toBe("42600000");
    expect(byId("update-card-wait")?.textContent).toBe("받는 중 26%");
    expect(card()?.textContent).not.toMatch(/MB|→/);
    // CSP: 인라인 스타일이 없다.
    expect(card()?.querySelector("[style]")).toBeNull();
    seed({ kind: "installing", update: UPDATE, downloaded: 3_000_000, total: null });
    expect(bar().hasAttribute("value")).toBe(false);
    expect(byId("update-card-wait")?.textContent).toBe("받는 중");
    expect(card()?.textContent).not.toContain("%");
  });

  it("다 받으면 같은 카드에서 단추만 바뀐다: 머리와 바뀐 점은 그대로, 「닫기 · 받는 중」이 「나중에 · 다시 시작」으로 (#8126)", () => {
    mount({ notes: [{ ...RELEASE_NOTE_0_1_47, version: "0.1.28" }] });
    seed({ kind: "installing", update: UPDATE, downloaded: 9, total: 10 });
    act(() => pill()?.click());
    const still = () => [byId("update-card-title")?.textContent, byId("update-card-subline")?.textContent, byId("update-card-changes")?.textContent];
    const [frame, close, wait, before] = [card(), byId("update-card-later"), byId("update-card-wait"), still()];
    expect(before[2]).toBeTruthy();
    // 퍼센트가 바뀔 때마다 낭독이 다시 읽지 않게, 읽는 줄에는 수가 없다.
    expect(card()?.querySelector("[aria-live]")?.textContent).toContain("받는 중이에요.");
    act(() => wait?.click());
    expect(tauri.relaunch).not.toHaveBeenCalled();
    seed({ kind: "installed", update: UPDATE });
    expect(still()).toEqual(before);
    // 같은 요소가 이어진다: 폭 · 높이의 전이와 초점이 끊기지 않는다.
    expect([card(), byId("update-card-later"), byId("update-card-now")]).toEqual([frame, close, wait]);
    expect([close?.textContent, wait?.textContent]).toEqual(["나중에", "다시 시작"]);
    expect(wait?.hasAttribute("aria-disabled")).toBe(false);
    // 머리의 글이 그대로라, 다 받았다는 말은 이 줄이 낭독에 전한다.
    expect(card()?.querySelector("[aria-live]")?.textContent).toContain("설치를 마쳤어요.");
  });

  it("두 단추는 다른 상태의 긴 글이 설 자리를 미리 잡아 둔다 (#8126)", () => {
    mount();
    const held = () => ["update-card-later", "update-card-wait", "update-card-now"].flatMap((id) => byId(id)?.querySelector("[data-longest]")?.getAttribute("data-longest") ?? []);
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 10 });
    act(() => pill()?.click());
    expect(held()).toEqual(["나중에", "받는 중 100%"]);
    seed({ kind: "installed", update: UPDATE });
    expect(held()).toEqual(["닫기", "받는 중 100%"]);
  });

  it("머리의 그림은 이 맥에서 고른 앱 아이콘을 따라가고, 모르면 처음 아이콘이다 (#8126)", async () => {
    const icon = () => byId("update-card-app-icon")?.getAttribute("src");
    tauri.invoke.mockImplementation(async (command: string) => (command === "app_icon_read" ? "ring" : []));
    mount();
    seed({ kind: "installing", update: UPDATE, downloaded: 1, total: 2 });
    act(() => pill()?.click());
    expect(icon()).toBe(APP_ICON_LOOK.night?.tile);
    await act(async () => {
      await Promise.resolve();
    });
    expect(icon()).toBe(APP_ICON_LOOK.ring?.tile);
    await act(async () => {
      tauri.invoke.mockResolvedValue("made-1");
      await wearAppIcon("made-1");
    });
    // 만든 그림을 못 찾으면 빈 그림이 아니라 처음 아이콘이다.
    expect(icon()).toBe(APP_ICON_LOOK.night?.tile);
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
    expect(byId("update-card-later")?.textContent).toBe("닫기");
    expect(byId("update-card-recheck")?.textContent).toBe("다시 확인");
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

  it("다시 확인하는 동안에도 같은 두 단추가 서고, 새 판을 찾으면 그 자리에서 받는다 (#8126)", async () => {
    let answer: (value: unknown) => void = () => undefined;
    tauri.check.mockImplementation(() => new Promise((done) => (answer = done)));
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    mount();
    seed(installFailed);
    act(() => pill()?.click());
    act(() => byId("update-card-recheck")?.click());
    expect(byId("update-card-title")?.textContent).toBe("새 버전을 찾고 있어요");
    expect(byId("update-card-recheck")?.getAttribute("aria-busy")).toBe("true");
    act(() => byId("update-card-recheck")?.click());
    expect(tauri.check).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer(UPDATE);
      await Promise.resolve();
    });
    expect([byId("update-card-title"), byId("update-card-later"), byId("update-card-install")].map((el) => el?.textContent)).toEqual(["새 버전 0.1.28", "닫기", "지금 받기"]);
    await act(async () => {
      byId("update-card-install")?.click();
      await Promise.resolve();
    });
    expect(tauri.install).toHaveBeenCalledTimes(1);
    expect(byId("update-card-wait")).not.toBeNull();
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
    expect(byId("update-card-title")?.textContent).toBe(korean ? "새 버전 0.1.49" : "New version 0.1.49");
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

  it.each([
    ["아는 이름 셋", ["square-terminal", "qr-code", "flag"], ["square-terminal", "qr-code", "flag"]],
    ["하나만 모름", ["square-terminal", "skull", "flag"], ["square-terminal", "sparkles", "flag"]],
    ["객체에 본디 있는 이름", ["constructor", "__proto__", "toString"], ["sparkles", "sparkles", "sparkles"]],
    ["글자가 아닌 것", [1, null, { name: "flag" }], ["sparkles", "sparkles", "sparkles"]],
    ["짧은 목록", ["bell"], ["bell", "sparkles", "sparkles"]],
    ["배열이 아님", "flag", ["sparkles", "sparkles", "sparkles"]],
    ["없음", undefined, ["sparkles", "sparkles", "sparkles"]],
  ])("그림 이름은 아는 것만 받고, 틀려도 글은 그대로 선다: %s (#8126)", async (_name, icons, drawn) => {
    const group = await openFeed({ v: 1, ko, en, icons }, true);
    const lines = [...(group?.querySelectorAll("li") ?? [])];
    expect(lines.map((li) => li.textContent)).toEqual(ko);
    expect(glyphsOf(lines)).toEqual(drawn);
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
    expect(updateCardDismissed()).toBe(false);
    // 다 받은 뒤에도 같은 자리에 서고(#8126), 누르면 닫은 것이다: 옮겨 간 설정 화면의 단추가 카드를 다시 열지 않는다.
    seed({ kind: "installed", update: UPDATE });
    act(() => byId("update-card-see-all")?.click());
    expect(card()).toBeNull();
    expect(updateCardDismissed()).toBe(true);
  });
});

describe("다시 시작이 실패하면", () => {
  it("설치 상태와 「다시 시작」을 남긴다", async () => {
    tauri.relaunch.mockRejectedValue(new Error("nope"));
    mount();
    seed({ kind: "installed", update: UPDATE });
    await act(async () => {
      byId("update-card-now")?.click();
      await Promise.resolve();
    });
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
    expect(card()?.getAttribute("data-update-state")).toBe("installed");
    expect(byId("update-card-now")?.textContent).toBe("다시 시작");
  });
});
