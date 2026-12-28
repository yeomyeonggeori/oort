// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});
import type { LocalWorkFacts } from "@momo/core/features/workbench/localWork";
import type { PaneSignal, PaneStatusInput } from "@momo/core/features/workbench/paneStatus";

// 설치를 마친 앱은 다시 시작할지 묻고, 답 없이는 다시 시작하지 않는가 (#8115, owner 2026-12-22). 이 맥에서 도는 작업은 말없이
// 끊지 않는가 (#5661). 실제 저장소 + 실제 카드에 가짜 시계와 가짜 「로컬 작업」 원천을 물린다. 판정은 코어(`localWork.ts`)다.

const tauri = vi.hoisted(() => ({
  check: vi.fn(),
  install: vi.fn(),
  relaunch: vi.fn(),
  onProgress: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  isMacDesktop: () => false,
  appVersion: () => Promise.resolve("0.1.45"),
  desktopUpdater: {
    check: tauri.check,
    install: tauri.install,
    relaunch: tauri.relaunch,
    onProgress: tauri.onProgress,
  },
}));

import { BEFORE_RELAUNCH_EVENT } from "./relaunchFlush";
import { UpdateButton } from "./UpdateButton";
import { UpdateNotice } from "./UpdateNotice";
import {
  RESTART_CUT_TICK_MS,
  checkForUpdate,
  installUpdate,
  resetUpdateStoreForTest,
  seedUpdateStateForTest,
  startUpdateWatch,
  type LocalWorkSource,
} from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPDATE = { version: "0.1.46", currentVersion: "0.1.45", notes: null, publishedAt: null };

const pane = (signal: PaneSignal | null): PaneStatusInput => ({ phase: "running", exitCode: null, exitSignal: null, signal });
const NONE: LocalWorkFacts = { panes: [], workHost: { running: false }, hostSessions: null };

let facts: LocalWorkFacts = NONE;
const source: LocalWorkSource = { refresh: vi.fn(async () => undefined), read: () => facts };

let stop: (() => void) | null = null;
let root: Root | null = null;
let host: HTMLElement | null = null;
let composer: HTMLTextAreaElement | null = null;

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** 새 판을 묻고 받아 설치까지 끝낸다(알약을 누른 것과 같다). */
async function installWith(start: LocalWorkFacts): Promise<void> {
  facts = start;
  stop = startUpdateWatch({ localWork: source });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(UpdateButton)));
  await advance(0);
  await act(async () => {
    await installUpdate();
  });
  await advance(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 11, 3, 0, 0) });
  resetUpdateStoreForTest();
  for (const fn of Object.values(tauri)) fn.mockReset();
  tauri.check.mockResolvedValue(UPDATE);
  tauri.install.mockResolvedValue(undefined);
  tauri.onProgress.mockResolvedValue(() => undefined);
  facts = NONE;
});

afterEach(() => {
  stop?.();
  stop = null;
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  composer?.remove();
  composer = null;
  vi.useRealTimers();
});

function mountCard(): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(UpdateButton)));
}

/** 글을 쓰던 입력창(가짜가 아닌 실제 textarea). */
function typingInComposer(): HTMLTextAreaElement {
  composer = document.createElement("textarea");
  document.body.append(composer);
  composer.focus();
  return composer;
}

/**
 * 키를 브라우저처럼 건넨다: 초점이 있는 요소로 가고, 초점이 단추에 있으면 Enter·Space가 그 단추를 누른다.
 * jsdom은 키보드로 단추를 누르지 않으므로 그 몫을 여기서 한다 — 빼면 「초점이 단추에 가도 아무 일 없음」이 되어 이 시험이 깨질 수 없다.
 */
function pressKey(key: "Enter" | " " | "Escape"): void {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const proceed = target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  if (proceed && key !== "Escape" && target instanceof HTMLButtonElement) target.click();
}

const pillState = () => byId("update-pill")?.getAttribute("data-update-state") ?? null;

const HOUR = 60 * 60 * 1000;
/** 다시 시작할지 묻고 있는 카드. 제목은 받는 중에도 같으므로(#8126) 상태와 단추까지 함께 본다. */
const ASKING = ["installed", "새 버전 0.1.46", "나중에", "다시 시작"];
const asked = () => [byId("update-card")?.getAttribute("data-update-state"), ...["update-card-title", "update-card-later", "update-card-now"].map((id) => byId(id)?.textContent)];
/** 머리의 한 줄이 주의 색과 터미널 그림으로 바뀌었나. */
const warned = () => byId("update-card-subline")?.hasAttribute("data-warn") === true && byId("update-card-subline")?.querySelector(".lucide-square-terminal") !== null;
const subline = () => byId("update-card-subline")?.textContent ?? null;

async function press(id: string): Promise<void> {
  await act(async () => {
    byId(id)?.click();
    await Promise.resolve();
  });
  await advance(50);
}

describe("설치를 마치면 다시 시작할지 묻는다 (#8115)", () => {
  it("도는 작업이 없으면 「나중에 · 다시 시작」을 묻고, 답이 없으면 몇 시간이 지나도 다시 시작하지 않는다", async () => {
    await installWith(NONE);
    expect(asked()).toEqual(ASKING);
    expect(subline()).toBe("쓰던 글은 그대로 남아요");
    // 주 단추 곁에서도 단추로 보인다: 보조 단추의 테두리(#8126).
    expect(byId("update-card-later")?.classList.contains("control-edge")).toBe(true);
    await advance(6 * HOUR);
    expect(tauri.relaunch).not.toHaveBeenCalled();
    expect(asked()).toEqual(ASKING);
  });

  it("도는 작업이 있으면 같은 물음에 끊길 것을 말하고, 작업이 끝나면 그 줄만 걷힌다. 끝나도 스스로 다시 시작하지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working"), pane("waiting-permission")] });
    expect(asked()).toEqual(ASKING);
    expect(subline()).toBe("터미널 2개가 멈춰요");
    expect(warned()).toBe(true);
    expect(byId("update-card-later")).not.toBeNull();

    facts = { ...NONE, panes: [pane("turn-done"), pane("ready")] };
    await advance(RESTART_CUT_TICK_MS);
    expect(subline()).toBe("쓰던 글은 그대로 남아요");
    expect(warned()).toBe(false);
    await advance(6 * HOUR);
    expect(tauri.relaunch).not.toHaveBeenCalled();
  });

  it("모르면(작업 데몬을 못 읽음) 모른다고 말한다", async () => {
    await installWith({ ...NONE, workHost: null });
    expect(subline()).toBe("하던 일이 멈출 수 있어요");
    expect(warned()).toBe(true);
  });

  it("「나중에」는 카드를 닫고 알약만 남긴다. 그동안 작업을 읽지 않고, 다시 열면 그때 도는 작업을 말한다", async () => {
    await installWith(NONE);
    await press("update-card-later");
    await advance(300);
    expect(byId("update-card")).toBeNull();
    expect(byId("update-pill-word")?.textContent).toBe("다시 시작");
    expect(byId("update-pill")?.getAttribute("aria-label")).toBe("업데이트. 설치를 마쳤어요. 다시 시작하면 새 버전으로 열려요.");

    vi.mocked(source.refresh).mockClear();
    facts = { ...NONE, panes: [pane("working")] };
    await advance(3 * HOUR);
    expect(source.refresh).not.toHaveBeenCalled();
    expect(byId("update-card")).toBeNull();

    await press("update-pill");
    expect(asked()).toEqual(ASKING);
    expect(subline()).toBe("터미널 1개가 멈춰요");
    expect(tauri.relaunch).not.toHaveBeenCalled();
  });

  it("끊길 것이 없다고 보이던 사이에 작업이 시작됐으면, 첫 누름은 끊길 것을 보이고 다음 누름이 다시 시작한다", async () => {
    await installWith(NONE);
    facts = { ...NONE, workHost: { running: true }, hostSessions: [{ status: "running" }] };
    await press("update-card-now");
    expect(tauri.relaunch).not.toHaveBeenCalled();
    expect(subline()).toBe("작업 세션 1개가 멈춰요");
    await press("update-card-now");
    expect(tauri.relaunch).toHaveBeenCalledTimes(1);
  });

  it("「다시 시작」은 쓰던 글을 먼저 내린 뒤 한 번만 다시 시작한다", async () => {
    const order: string[] = [];
    const onFlush = () => order.push("flush");
    window.addEventListener(BEFORE_RELAUNCH_EVENT, onFlush);
    tauri.relaunch.mockImplementation(async () => {
      order.push("relaunch");
    });
    await installWith({ ...NONE, panes: [pane(null)] });
    await press("update-card-now");
    await advance(HOUR);
    window.removeEventListener(BEFORE_RELAUNCH_EVENT, onFlush);
    expect(order).toEqual(["flush", "relaunch"]);
  });

  it("설치를 마친 뒤에는 피드를 묻지 않는다: 물음이 「새 버전」으로 돌아가지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    tauri.check.mockClear();
    let result: unknown = null;
    await act(async () => {
      result = await checkForUpdate();
    });
    expect(result).toBe("refused");
    expect(tauri.check).not.toHaveBeenCalled();
    expect(asked()).toEqual(ASKING);
  });

  it("물을 곳이 없을 때 설치가 끝났으면, 알약이 설 때 묻는다", async () => {
    stop = startUpdateWatch({ localWork: source });
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    await act(async () => {
      await installUpdate();
    });
    await advance(6 * HOUR);
    expect(tauri.relaunch).not.toHaveBeenCalled();
    mountCard();
    await advance(50);
    expect(asked()).toEqual(ASKING);
  });

  it("연결 화면 띠만 있는 화면에서도 스스로 다시 시작하지 않고, 도는 작업이 있으면 그렇다고 말한다", async () => {
    stop = startUpdateWatch({ localWork: source });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(createElement(UpdateNotice)));
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    await act(async () => {
      await installUpdate();
    });
    await advance(0);
    const row = byId("connect-update-notice");
    expect(row?.textContent).toContain("설치를 마쳤어요");
    expect(row?.textContent).toContain("지금 다시 시작");
    facts = { ...NONE, panes: [pane("working")] };
    await advance(RESTART_CUT_TICK_MS);
    expect(byId("connect-update-notice")?.textContent).toMatch(/설치를 마쳤어요\.?.*지금 다시 시작하면 끊겨요: 터미널 칸 1개/);
    await advance(6 * HOUR);
    expect(tauri.relaunch).not.toHaveBeenCalled();
  });
});

describe("업데이트 수리 1회차: 설치는 한 번, 저절로 연 카드는 초점을 가져가지 않음 (#5661)", () => {
  it("H1 새 판을 알리는 중의 다시 묻기 답이 받는 중을 덮지 않고, 다시 눌러도 설치는 한 번만 돈다", async () => {
    stop = startUpdateWatch({ localWork: source });
    mountCard();
    await advance(0);
    expect(pillState()).toBe("available");

    let answer: (value: unknown) => void = () => undefined;
    tauri.check.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    // 창으로 돌아와 다시 묻는 중(알약은 그대로 선다) → 「업데이트」를 누른다.
    await act(async () => {
      void checkForUpdate();
      await Promise.resolve();
    });
    expect(pillState()).toBe("available");
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(0);
    expect(pillState()).toBe("installing");

    // 받는 중에 다시 묻기의 답이 도착한다.
    await act(async () => {
      answer(UPDATE);
      await Promise.resolve();
    });
    await advance(0);
    expect(pillState()).toBe("installing");
    expect(byId("update-card")?.getAttribute("data-update-state")).toBe("installing");
    expect([byId("update-card-title")?.textContent, byId("update-card-wait")?.textContent]).toEqual(["새 버전 0.1.46", "받는 중"]);

    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(0);
    expect(tauri.install).toHaveBeenCalledTimes(1);
  });

  it("H1 받는 중에 무엇이 상태를 「새 버전」으로 돌려놓아도 설치는 동시에 둘이 돌지 않는다", async () => {
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    await act(async () => {
      void installUpdate();
      await Promise.resolve();
    });
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    await act(async () => {
      void installUpdate();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tauri.install).toHaveBeenCalledTimes(1);
  });

  it("H2 받기가 끝나 카드가 저절로 열려도 입력창의 초점은 그대로이고, 그때 친 Enter·Space는 다시 시작을 부르지 않는다", async () => {
    facts = { ...NONE, panes: [pane("working")] };
    stop = startUpdateWatch({ localWork: source });
    mountCard();
    await advance(0);
    let finish: (value: unknown) => void = () => undefined;
    tauri.install.mockImplementation(() => new Promise((done) => (finish = done)));
    // 알약을 눌러 받기 시작 → 카드를 닫고 입력창으로 돌아가 글을 쓴다.
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(0);
    act(() => pressKey("Escape"));
    await advance(300);
    expect(byId("update-card")).toBeNull();
    const field = typingInComposer();

    await act(async () => {
      finish(undefined);
      await Promise.resolve();
    });
    await advance(50);
    // 카드는 열렸다(다시 시작할지 묻는다). 초점은 입력창에 남는다.
    expect(asked()).toEqual(ASKING);
    expect(document.activeElement).toBe(field);
    act(() => pressKey("Enter"));
    act(() => pressKey(" "));
    await advance(50);
    expect(tauri.relaunch).not.toHaveBeenCalled();

    // Esc로 닫아도 초점을 알약으로 끌어가지 않는다.
    act(() => pressKey("Escape"));
    await advance(50);
    expect(byId("update-card")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("알약을 눌러 연 카드는 여전히 초점이 카드 안으로 간다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(50);
    expect(byId("update-card")?.contains(document.activeElement)).toBe(true);
  });

});

/** 바깥을 누른다: 브라우저처럼 누른 곳에 `pointerdown`이 가고, 누른 곳이 초점을 받을 수 있으면 초점이 그리로 간다. */
function pressOutside(target: HTMLElement): void {
  target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  if (target.tabIndex >= 0 || target instanceof HTMLTextAreaElement) target.focus();
  else (document.activeElement as HTMLElement | null)?.blur();
  target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
}

describe("업데이트 수리 2회차: 닫은 카드의 초점, 다시 마운트 (#5661)", () => {
  it("H1 길①: 알약으로 연 기다림 카드를 입력창을 눌러 닫으면 초점은 입력창이고, 이어 친 Enter 두 번이 다시 시작을 부르지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    const field = typingInComposer();
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(50);
    expect(byId("update-card")?.contains(document.activeElement)).toBe(true);

    act(() => pressOutside(field));
    await advance(400);
    expect(byId("update-card")).toBeNull();
    expect(document.activeElement).toBe(field);
    act(() => pressKey("Enter"));
    await advance(50);
    act(() => pressKey("Enter"));
    await advance(50);
    act(() => pressKey(" "));
    await advance(50);
    act(() => pressKey(" "));
    await advance(50);
    expect(tauri.relaunch).not.toHaveBeenCalled();
  });

  it("H1 길②: 저절로 열린 카드를 대화의 글(초점을 받지 않는 곳)을 눌러 닫아도 초점은 알약으로 가지 않고, Space 두 번이 다시 시작을 부르지 않는다", async () => {
    const field = typingInComposer();
    const message = document.createElement("p");
    message.textContent = "지난 대화";
    document.body.append(message);
    await installWith({ ...NONE, panes: [pane("working")] });
    expect(asked()).toEqual(ASKING);
    expect(document.activeElement).toBe(field);

    act(() => pressOutside(message));
    await advance(400);
    expect(byId("update-card")).toBeNull();
    expect(document.activeElement).not.toBe(byId("update-pill"));
    act(() => pressKey(" "));
    await advance(50);
    act(() => pressKey(" "));
    await advance(50);
    expect(tauri.relaunch).not.toHaveBeenCalled();
    message.remove();
  });

  it("Esc로 닫으면 연 곳(알약)으로 초점이 돌아간다 — 알약으로 연 카드", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(50);
    act(() => pressKey("Escape"));
    await advance(50);
    expect(document.activeElement).toBe(byId("update-pill"));
  });

  it("사람이 닫은 카드는 알약이 다시 마운트돼도(목록 열 접기·펴기, 설정 화면) 저절로 열리지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    act(() => root?.unmount());
    host?.remove();
    mountCard();
    await advance(50);
    expect(byId("update-card")).toBeNull();
    expect(byId("update-pill")).not.toBeNull();
  });

  it("글을 쓰던 중에 저절로 열린 카드의 「나중에」를 누르면 초점이 쓰던 입력창으로 돌아간다", async () => {
    const field = typingInComposer();
    await installWith(NONE);
    act(() => byId("update-card-later")?.focus());
    await press("update-card-later");
    await advance(300);
    expect(byId("update-card")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("설치가 한 번 실패한 뒤 다시 확인하면 다시 받을 수 있다(설치 잠금이 풀린다)", async () => {
    tauri.install.mockRejectedValueOnce(new Error("signature mismatch"));
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    await act(async () => {
      await installUpdate();
    });
    await act(async () => {
      await checkForUpdate();
    });
    tauri.install.mockImplementation(() => new Promise(() => undefined));
    await act(async () => {
      void installUpdate();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tauri.install).toHaveBeenCalledTimes(2);
  });
});

describe("업데이트 수리 3회차: 다시 시작 단추는 첫 초점을 받지 않음 (#5661)", () => {
  const describedText = () =>
    (byId("update-card")?.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");

  it("H1 Esc 길: 알약으로 연 기다림 카드의 첫 초점은 카드 틀이고, Esc 뒤 Enter 두 번 · Space 두 번이 다시 시작을 부르지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    typingInComposer();
    await act(async () => {
      byId("update-pill")?.click();
      await Promise.resolve();
    });
    await advance(50);
    expect(document.activeElement).toBe(byId("update-card"));
    // 낭독: 카드 이름(앱 업데이트) 뒤에 제목 · 부제 · 단추 이름이 설명으로 읽힌다.
    expect(byId("update-card")?.getAttribute("role")).toBe("dialog");
    for (const said of ["새 버전 0.1.46", "터미널 1개가 멈춰요", "설치를 마쳤어요.", "나중에", "다시 시작"]) expect(describedText()).toContain(said);

    act(() => pressKey("Escape"));
    await advance(400);
    expect(document.activeElement).toBe(byId("update-pill"));
    for (const key of ["Enter", "Enter", " ", " "] as const) {
      act(() => pressKey(key));
      await advance(50);
    }
    expect(tauri.relaunch).not.toHaveBeenCalled();
    // 알약의 Enter는 카드를 열 뿐이고, 초점은 다시 틀이다.
    expect(byId("update-card")).not.toBeNull();
    expect(document.activeElement).toBe(byId("update-card"));
  });

  it("H1 알약 → Enter: 카드가 열리고 초점은 「다시 시작」이 아니라 틀, 다음 Enter도 다시 시작을 부르지 않는다", async () => {
    await installWith({ ...NONE, panes: [pane("working")] });
    act(() => pressKey("Escape"));
    await advance(50);
    act(() => byId("update-pill")?.focus());
    act(() => pressKey("Enter"));
    await advance(50);
    expect(document.activeElement).toBe(byId("update-card"));
    expect(document.activeElement).not.toBe(byId("update-card-now"));
    act(() => pressKey("Enter"));
    await advance(50);
    expect(tauri.relaunch).not.toHaveBeenCalled();
  });

});
